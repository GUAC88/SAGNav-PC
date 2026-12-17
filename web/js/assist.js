// Rider needs help (Command Post mode): give the rider's location and it says which SAG to call.
// SAGs are ranked by miles along the course (by road for one that is off it). Nothing is transmitted: the operator makes the call. The rider's location is never sent to the visitor display.
'use strict';

const Assist = (() => {
  // job: { n, at:[lon,lat], name, t, sag: call or null, sent }   road answers are kept apart, they are never saved
  const road = {}, markers = {}, KEEP = 12 * 3600e3, AGAIN = 60e3;
  let asking = false, found = [], seq = 0, drawn = '', menuUntil = 0, editing = 0;
  const jobs = () => S.settings.cpRiders || [];
  const store = (list) => { S.settings.cpRiders = list; saveSettings(); };
  const title = (j) => (j.n > 1 ? 'Rider ' + j.n : 'Rider');
  const busy = (call) => jobs().find(j => j.sag === call);
  const course = (at) => { const c = Routes.spot(at); return c && c.off <= 400 ? Routes.place(c) : ''; };

  // ---------------------------------------------------------------- asking where the rider is
  function ask(v) {
    if (v) CommandPost.closePanels();
    asking = v; found = []; seq++;
    map.getCanvas().style.cursor = v ? 'crosshair' : '';
    $('cp-rider').classList.toggle('on', v);
    $('cp-rider').textContent = v ? 'Cancel' : 'Rider needs help';
    const box = $('cp-ask');
    box.classList.toggle('hidden', !v);
    if (!v) return;
    box.innerHTML = '<label for="as-why"><b>What do they need?</b></label>' + whyMenu('', 'id="as-why"') + '<p><b>Where is the rider?</b></p><p>Click the map, or type it here:</p><div class="cpplace"><input id="as-q" class="keyin" placeholder="Course mile, checkpoint or address" aria-label="Rider location: course mile, checkpoint or address" spellcheck="false"><button id="as-find" class="btn">Find</button></div><div id="as-list" aria-live="polite"></div>' + extras('as-', {});
    $('as-find').onclick = find;
    $('as-q').onkeydown = (e) => { if (e.key === 'Enter') find(); };
    $('as-q').focus();
  }
  // who the rider is and what happened, both optional: they are for the log and can be added later
  const extras = (id, j) => `<div class="cpplace"><input id="${id}bib" class="keyin asbib" placeholder="Rider number" aria-label="Rider number (optional)" maxlength="20" spellcheck="false" value="${esc(j.bib || '')}"><input id="${id}info" class="keyin" placeholder="Details, e.g. broken chain" aria-label="Details (optional)" maxlength="200" value="${esc(j.info || '')}"></div>`;
  async function find() {
    const q = $('as-q').value.trim(), my = ++seq, list = $('as-list');
    if (!q) return $('as-q').focus();
    const mile = q.match(/^(?:course\s+)?(?:mile|mi)?\s*(\d+(?:\.\d+)?|\.\d+)$/i);
    if (mile) {
      const hits = Routes.atMile(+mile[1]);
      if (hits.length && hits.every(h => Geo.dist(h.at, hits[0].at) < 100)) return add(hits[0].at, '');
      if (hits.length) {   // the same mile is a different place on each distance
        list.innerHTML = '<p>Which route?</p>' + hits.map((h, i) => `<div class="cpplace"><button class="btn" data-i="${i}"><i class="rdot" style="background:${h.r.color}"></i> ${esc(h.r.name)}</button></div>`).join('');
        list.querySelectorAll('[data-i]').forEach(el => el.onclick = () => { const h = hits[+el.dataset.i]; add(h.at, '', `${h.r.name}, mile ${(+mile[1]).toFixed(1)}`); });
        return;
      }
      list.innerHTML = `<p>${Routes.list().length ? `The ${Routes.multi() ? 'longest route' : 'course'} is ${(Math.max(...Routes.list().map(r => r.geom.length)) / MI).toFixed(1)} miles long.` : 'Load a route first to use course miles.'}</p>`;
      return;
    }
    list.innerHTML = '<p>Searching…</p>';
    const cps = Routes.checkpoints().filter(c => c.name.toLowerCase().includes(q.toLowerCase())).map(c => ({ name: c.name, sub: 'Checkpoint', lon: c.lon, lat: c.lat }));
    const exact = cps.find(c => c.name.toLowerCase() === q.toLowerCase());
    if (exact) return add([exact.lon, exact.lat], exact.name);
    const more = cps.length ? [] : await Search.find(q);
    if (my !== seq || !asking) return;
    found = [...cps, ...more].slice(0, 6);
    // an address can match the wrong street, so let the operator confirm it
    list.innerHTML = found.length ? '<p>Choose the right one:</p>' + found.map((r, i) => `<div class="cpplace"><button class="btn" data-i="${i}">${esc(r.name)}<span class="hint">${esc([r.sub, course([r.lon, r.lat])].filter(Boolean).join(' · '))}</span></button></div>`).join('')
      : `<p>Nothing found${S.online === false ? ' (no internet, so addresses can\'t be looked up)' : ''}. Click the map instead.</p>`;
    list.querySelectorAll('[data-i]').forEach(el => el.onclick = () => { const r = found[+el.dataset.i]; add([r.lon, r.lat], r.name); });
  }
  function add(at, name, said) {
    const box = asking && $('as-why'), why = box ? box.value : '', bib = box ? $('as-bib').value.trim() : '', info = box ? $('as-info').value.trim() : '';
    ask(false);
    let n = 1; while (jobs().some(j => j.n === n)) n++;
    const j = { n, at: at.map(x => +x.toFixed(6)), name, said, why, bib, info, t: Date.now(), sag: null };
    store([...jobs(), j]);
    CPLog.add({ k: 'help', id: j.t, why, bib, info, where: whereText(j), at: j.at }, j.t);
    sync(); CommandPost.fit(); CommandPost.render();
  }

  // ---------------------------------------------------------------- who is closest
  // Miles along the course. A SAG or rider that is off the course is measured by road instead.
  const OFF = 400, ways = {};
  function alongFrom(at) {   // worked out once per spot
    const g = Routes.net(), key = String(at);
    if (!g) return null;
    if (!ways[key] || ways[key].g !== g) { for (const k of Object.keys(ways)) if (Object.keys(ways).length > 8) delete ways[k]; ways[key] = { g, to: Nav.courseWays(g, at) }; }
    return ways[key].to;
  }
  const onCourse = (p) => { const c = Routes.spot(p); return c && c.off <= OFF ? c : null; };
  function way(at, s, byRoad) {
    const p = [s.lon, s.lat], to = alongFrom(at), a = onCourse(at), b = onCourse(p);
    if (to && a && b) {
      const m = to(p), both = Routes.pair(at, p), gap = both ? both[0] - both[1] : 0;
      // only say which side when the plain course order is also the way to get there
      const side = Math.abs(gap) > 150 && Math.abs(Math.abs(gap) - m) < 150 + m * .05 ? (gap > 0 ? ', behind the rider' : ', past the rider') : '';
      return { m, kind: 'course', side };
    }
    if (byRoad) return { m: byRoad.m, kind: 'road' };
    if (to) return { m: to(p), kind: 'part' };
    return { m: Geo.dist(at, p), kind: 'line' };
  }
  const wayText = (w) => (w.kind === 'course' ? `${fmtDist(w.m)} along the course${w.side}` : w.kind === 'road' ? `${fmtDist(w.m)} by road`
    : w.kind === 'part' ? `about ${fmtDist(w.m)}, part of it off the course` : `${fmtDist(w.m)} in a straight line (no route loaded)`);
  // What the rider needs decides who is suggested. Helpers are recognised by their name on the callsign list.
  const WHY = { '': 'Not sure yet', med: 'Medical response', retire: 'Retiring from the event', mech: 'Mechanical issue' };
  const roleOf = (name) => (/\bmech/i.test(name || '') ? 'mech' : /\b(medic|medical|ems|ambulance|first aid|nurse|doctor)\b/i.test(name || '') ? 'med' : '');
  const whyMenu = (why, attr) => `<select ${attr} aria-label="What does the rider need?">${Object.entries(WHY).map(([k, v]) => `<option value="${k}" ${k === (why || '') ? 'selected' : ''}>${v}</option>`).join('')}</select>`;
  function rank(j) {
    const now = Date.now(), r = road[j.n] && road[j.n].key === String(j.at) ? road[j.n].by : null, want = j.why === 'mech' || j.why === 'med' ? j.why : '';
    const all = Aprs.sags().map(s => ({ s, role: roleOf(Aprs.nameOf(s)), w: way(j.at, s, r && r[s.call]), old: now - s.t >= CommandPost.quietMs(), busy: busy(s.call) })).sort((a, b) => a.w.m - b.w.m);
    const ready = all.filter(x => !x.old && !x.busy), sags = ready.filter(x => !x.role), old = all.filter(x => x.old && !x.busy && !x.role), out = all.filter(x => x.busy);
    let list = sags, note = '';
    if (want) {
      // the right helper comes first even when their position is old: they still have a radio
      const helpers = [...ready.filter(x => x.role === want), ...all.filter(x => x.role === want && x.old && !x.busy)];
      list = [...helpers, ...sags];
      if (!helpers.length) {
        const away = out.find(x => x.role === want), silent = Aprs.missing().find(t => roleOf(t.label) === want);
        note = away ? `${Aprs.nameOf(away.s)} is helping another rider.` : silent ? `${silent.label} has not been heard on APRS yet. Try the radio.`
          : want === 'mech' ? 'No mechanic is on the callsign list. Add one in Settings, like SAG 4 aka Mechanic=N0CALL-5.' : '';
        if (note && sags.length) note += ' The closest SAG is shown instead.';
      }
    }
    list = [...list, ...ready.filter(x => !list.includes(x))];   // a mechanic or medic is kept for last on other calls, but still offered
    return { list, note, old: old.filter(x => !list.includes(x)), busy: out };
  }
  // road distances are only asked for when the course can't answer
  async function roads(j) {
    const key = String(j.at), had = road[j.n], riderOff = !onCourse(j.at);
    const list = Aprs.sags().filter(s => (riderOff || !onCourse([s.lon, s.lat])) && (j.sag ? s.call === j.sag : Date.now() - s.t < CommandPost.quietMs() || roleOf(Aprs.nameOf(s)))).slice(0, 40);
    const who = list.map(s => s.call).join();
    if (had && had.key === key && had.who === who && Date.now() - had.t < AGAIN) return;
    const mine = road[j.n] = { key, who, t: Date.now(), by: had && had.key === key ? had.by : null };
    if (!list.length || S.online === false) { mine.by = null; return; }
    try {
      const r = await Nav.driveTimes(list.map(s => [s.lon, s.lat]), j.at);
      mine.by = {}; list.forEach((s, i) => { if (r[i]) mine.by[s.call] = r[i]; });
    } catch (e) { mine.by = null; console.warn('road distance: ' + e.message); }
    if (road[j.n] === mine) draw();
  }

  // ---------------------------------------------------------------- cards
  const heard = (s) => { const a = Aprs.age(s.t); return a === 'now' ? 'heard just now' : 'heard ' + a + ' ago'; };
  const whereText = (j) => [j.name, j.said || course(j.at)].filter(Boolean).join(', ') || `${j.at[1].toFixed(5)}, ${j.at[0].toFixed(5)}`;
  function card(j) {
    const where = whereText(j);
    const head = `<div class="ashead"><b>${title(j)}${j.bib ? ', number ' + esc(j.bib) : ''}</b><span class="hint">${esc(where)}</span></div>${whyMenu(j.why, `data-why="${j.n}"`)}`
      + (editing === j.n ? extras('ae-', j) + `<div class="cpplace"><button class="btn" data-keep="${j.n}">Save details</button></div>` : `<div class="asinfo">${j.info ? esc(j.info) + ' ' : ''}<button class="aslink" data-edit="${j.n}">${j.bib || j.info ? 'Edit details' : 'Add rider number or details'}</button></div>`)
      + (j.why === 'med' ? `<p><b>If it's serious, call 911.</b> Location: ${j.at[1].toFixed(5)}, ${j.at[0].toFixed(5)}</p>` : '');
    if (j.sag) {
      const s = Aprs.sags().find(x => x.call === j.sag), r = road[j.n] && road[j.n].by, at = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      const who = esc(s ? Aprs.nameOf(s) : j.label || j.sag);
      return `<div class="ascard sent">${head}<div class="assag">${who} is ${j.there ? 'on site' : 'going'}</div><div>${j.there ? `On site ${at(j.there)}` : s ? wayText(way(j.at, s, r && r[s.call])) + ', ' + heard(s) : 'No position heard'} · sent ${at(j.sent)}</div>
        <div class="cpplace">${j.there ? '' : `<button class="btn" data-there="${j.n}" title="Switches by itself when APRS shows them at the rider">On site</button>`}<button class="btn asgo" data-done="${j.n}">Rider is taken care of</button></div><div class="cpplace"><button class="btn" data-change="${j.n}">Send someone else</button></div></div>`;
    }
    const { list, note, old, busy: out } = rank(j), best = list[0];
    const row = (x) => `<div class="cpplace"><button class="btn" data-send="${j.n}" data-call="${esc(x.s.call)}">Send ${esc(Aprs.nameOf(x.s))}<span class="hint">${wayText(x.w)}${x.old ? ', ' + heard(x.s) : ''}</span></button></div>`;
    return `<div class="ascard">${head}` + (note ? `<p>${esc(note)}</p>` : '') + (best
      ? `<div class="assag">Call ${esc(Aprs.nameOf(best.s))}</div><div>${esc(best.s.call)} · ${wayText(best.w)} · ${heard(best.s)}${best.old ? ', so the distance may be wrong' : ''}</div>
        <div class="cpplace"><button class="btn asgo" data-send="${j.n}" data-call="${esc(best.s.call)}">${esc(Aprs.nameOf(best.s))} is going</button><button class="btn" data-done="${j.n}">Cancel</button></div>`
        + (list.length > 1 ? `<p>If there's no answer:</p>${list.slice(1, 3).map(row).join('')}` : '')
      : `<div class="assag">No one is free</div><div>${out.length ? 'Everyone heard lately is helping a rider.' : 'No SAG has been heard lately.'}</div><div class="cpplace"><button class="btn" data-done="${j.n}">Cancel</button></div>`)
      + (old.length && list.length < 2 ? `<p>Position may be out of date:</p>${old.slice(0, 2).map(row).join('')}` : '') + '</div>';
  }
  function draw() {
    if (!CommandPost.on()) return;
    const html = jobs().map(card).join(''), box = $('cp-riders');
    if (html === drawn || Date.now() < menuUntil || (editing && drawn.includes('data-keep') && jobs().some(j => j.n === editing))) return;   // leave the buttons alone unless something changed, and never shut an open menu
    drawn = html; box.innerHTML = html; box.classList.toggle('hidden', !html);
    box.querySelectorAll('[data-send]').forEach(el => el.onclick = () => {
      const s = Aprs.sags().find(x => x.call === el.dataset.call), j = jobs().find(x => x.n === +el.dataset.send), r = road[j.n] && road[j.n].by, t = Date.now();
      CPLog.add({ k: 'sent', id: j.t, who: s ? Aprs.nameOf(s) : el.dataset.call, call: el.dataset.call, note: s ? wayText(way(j.at, s, r && r[s.call])) : '' }, t);
      change(j.n, { sag: el.dataset.call, label: s ? Aprs.nameOf(s) : '', sent: t, there: 0 });
    });
    box.querySelectorAll('[data-why]').forEach(el => {
      el.onfocus = el.onmousedown = () => { menuUntil = Date.now() + 10e3; };
      el.onblur = () => { menuUntil = 0; };
      el.onchange = () => { menuUntil = 0; const j = jobs().find(x => x.n === +el.dataset.why); CPLog.add({ k: 'why', id: j.t, why: el.value }); change(j.n, { why: el.value }); };
    });
    box.querySelectorAll('[data-edit]').forEach(el => el.onclick = () => { editing = +el.dataset.edit; draw(); if ($('ae-bib')) $('ae-bib').focus(); });
    box.querySelectorAll('[data-keep]').forEach(el => {
      const save = () => {
        const n = +el.dataset.keep, j = jobs().find(x => x.n === n), bib = $('ae-bib').value.trim(), info = $('ae-info').value.trim();
        editing = 0; drawn = '';
        if (j && (bib !== (j.bib || '') || info !== (j.info || ''))) { CPLog.add({ k: 'info', id: j.t, bib, info }); change(n, { bib, info }); } else draw();
      };
      el.onclick = save;
      for (const id of ['ae-bib', 'ae-info']) $(id).onkeydown = (e) => { if (e.key === 'Enter') save(); };
    });
    box.querySelectorAll('[data-there]').forEach(el => el.onclick = () => { onSite(jobs().find(x => x.n === +el.dataset.there), Date.now(), true); CommandPost.render(); });
    box.querySelectorAll('[data-change]').forEach(el => el.onclick = () => { const j = jobs().find(x => x.n === +el.dataset.change); CPLog.add({ k: 'change', id: j.t, who: j.label || j.sag, call: j.sag }); change(j.n, { sag: null, there: 0 }); });
    box.querySelectorAll('[data-done]').forEach(el => el.onclick = () => { const n = +el.dataset.done, j = jobs().find(x => x.n === n); CPLog.add(j.sag ? { k: 'done', id: j.t, who: j.label || j.sag, call: j.sag } : { k: 'cancel', id: j.t }); delete road[n]; store(jobs().filter(j => j.n !== n)); sync(); CommandPost.render(); });
  }
  function change(n, what) { if (editing === n) { editing = 0; drawn = ''; } store(jobs().map(j => (j.n === n ? { ...j, ...what } : j))); CommandPost.render(); }

  // ---------------------------------------------------------------- map markers
  function sync() {
    for (const n of Object.keys(markers)) { markers[n].remove(); delete markers[n]; }
    if (!CommandPost.on()) return;
    for (const j of jobs()) {
      const el = document.createElement('div'); el.className = 'asmark'; el.textContent = title(j); el.title = 'Rider needs help. Drag to correct the spot.';
      const m = markers[j.n] = new maplibregl.Marker({ element: el, draggable: true, anchor: 'bottom' }).setLngLat(j.at).addTo(map);
      m.on('dragend', () => { const p = m.getLngLat(); const at = [+p.lng.toFixed(6), +p.lat.toFixed(6)]; CPLog.add({ k: 'moved', id: j.t, where: whereText({ at }), at }); change(j.n, { at, name: '', said: '' }); });
    }
  }
  // called by the board each time it redraws
  // On site: the helper's own APRS position says so. The rider's spot is rarely exact, so a slow or parked helper counts
  // from a little further away than one that may just be driving past.
  const atRider = (j, s) => { const d = Geo.dist(j.at, [s.lon, s.lat]); return d <= 100 || (d <= 250 && !(s.mph > 10)); };
  function onSite(j, t, byHand) {
    const who = j.label || j.sag;
    CPLog.add({ k: 'there', id: j.t, who, call: j.sag, note: byHand ? 'marked by the operator' : 'from APRS' }, t);
    store(jobs().map(x => (x.n === j.n ? { ...x, there: t } : x)));
    if (!byHand) { const text = `${who} is on site with ${title(j).toLowerCase()}`; toast(text); Voice.say(text + '.'); }
  }
  function arrivals() {
    for (const j of jobs()) {
      const s = j.sag && !j.there && Aprs.sags().find(x => x.call === j.sag);
      if (s && atRider(j, s)) onSite(j, Math.max(s.t, j.sent));
    }
  }
  function tick() {
    arrivals();
    for (const j of jobs()) roads(j);
    draw();
  }
  function apply() { ask(false); drawn = ''; sync(); }
  function wire() {
    const now = Date.now(), keep = jobs().filter(j => now - j.t < KEEP);   // a restart keeps open calls, yesterday's are dropped
    if (keep.length !== jobs().length) store(keep);
    $('cp-rider').onclick = () => ask(!asking);
    $('pc-rider').onclick = () => { const p = Search.picked(); if (!p) return; Search.clearPick(); add([p.lon, p.lat], p.name === 'Dropped pin' ? '' : p.name); };
    map.on('click', (e) => { if (asking) add([e.lngLat.lng, e.lngLat.lat], ''); });
    window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && asking) ask(false); });
  }
  return { wire, apply, tick, cancel: () => { if (asking) ask(false); }, asking: () => asking, spots: () => jobs().map(j => j.at), jobs, way, wayText, WHY, helping: (call) => { const j = busy(call); return j ? (j.there ? 'On site with ' : 'Helping ') + title(j).toLowerCase() : ''; } };
})();

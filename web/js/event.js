// Event mode: support vehicles (SAG / sweep) on a bike-event course.
// One tap reverses direction along the same course, checkpoints come from the route file
// and/or are added in the app, and everything is measured in course miles (mile 0 = start)
// so positions are easy to call out on the radio.
'use strict';

const EventMode = (() => {
  let stored = null, fwd = null, rev = null, dir = 1, cps = [], uturnUntil = 0, cpSpoken = {};

  const on = () => !!S.settings.eventMode;
  const L = () => (fwd ? fwd.geom.length : 0);
  // course position (metres from the course start) <-> position along the route being driven
  const toCourse = (a) => (dir > 0 ? a : L() - a);
  const courseNow = () => (S.navigating && S.lastState ? toCourse(S.lastState.progress) : (S.lastFix && fwd ? (Nav.snapGlobal(fwd.geom, [S.lastFix.lon, S.lastFix.lat]) || {}).along : null));
  const mi = (m) => (m / MI).toFixed(1);

  // ---------------------------------------------------------------- checkpoints
  function locate() {
    if (!fwd) return;
    for (const c of cps) { const s = Nav.snapGlobal(fwd.geom, [c.lon, c.lat]); c.along = s ? s.along : 0; c.off = s ? s.d : 1e9; }
    cps.sort((a, b) => a.along - b.along);
  }
  async function save() {
    if (!stored) return;
    stored.checkpoints = cps.map(({ id, name, lon, lat }) => ({ id, name, lon, lat }));
    await Bridge.api.save_route(stored);
    drawLayers(); renderList();
  }
  function fromFile(st, g) {
    // First time a route is opened in event mode: its file waypoints near the course become checkpoints
    const out = [];
    for (const w of st.waypoints || []) {
      const s = Nav.snapGlobal(g, [w.lon, w.lat]);
      if (s && s.d < 250) out.push({ id: uid(), name: (w.name || '').trim() || 'Checkpoint', lon: w.lon, lat: w.lat });
    }
    return out;
  }
  const uid = () => Math.random().toString(36).slice(2, 10);

  async function addCheckpoint(lonlat, name) {
    if (!stored) return toast('Pick a route first');
    const s = Nav.snapGlobal(fwd.geom, lonlat);
    if (!s || s.d > 400) return toast('That spot is not on the course (' + fmtDist(s ? s.d : 0) + ' away)');
    const n = name || 'CP ' + (cps.length + 1);
    cps.push({ id: uid(), name: n, lon: s.pt[0], lat: s.pt[1] });
    locate(); await save();
    toast(`Checkpoint “${n}” added at mile ${mi(s.along)}`);
    return n;
  }
  // A new version of the course. Checkpoints in the new file are the truth, so a moved or renamed stop never
  // shows twice. Only a file without any gets last time's, where they are still on the course.
  async function carryOver(old) {
    const fromNew = cps.length, gone = []; let kept = 0;
    const same = (n, c) => n.name.toLowerCase() === c.name.toLowerCase() || Geo.dist([n.lon, n.lat], [c.lon, c.lat]) < 100;
    for (const c of old) {
      if (fromNew) { if (!cps.some(n => same(n, c))) gone.push(c.name); continue; }
      const s = Nav.snapGlobal(fwd.geom, [c.lon, c.lat]);
      if (s && s.d <= 400) { cps.push({ id: uid(), name: c.name, lon: c.lon, lat: c.lat }); kept++; } else gone.push(c.name);
    }
    locate(); await save();
    return { fromNew, kept, gone };
  }
  function addHere() {
    if (!S.lastFix) return toast('No GPS position yet');
    return addCheckpoint([S.lastFix.lon, S.lastFix.lat]);
  }

  // next checkpoint ahead in the direction we're driving, and the last one behind
  function nextCp(course = courseNow()) {
    if (course == null) return {};
    const ahead = cps.filter(c => (dir > 0 ? c.along > course + 30 : c.along < course - 30));
    const behind = cps.filter(c => (dir > 0 ? c.along <= course + 30 : c.along >= course - 30));
    const next = dir > 0 ? ahead[0] : ahead[ahead.length - 1];
    const prev = dir > 0 ? behind[behind.length - 1] : behind[0];
    return { next, prev, dNext: next ? Math.abs(next.along - course) : null, dPrev: prev ? Math.abs(course - prev.along) : null };
  }
  const endName = () => (dir > 0 ? 'the finish' : 'the start');

  // ---------------------------------------------------------------- direction
  function routeFor(d) {
    if (d > 0) return fwd;
    if (!rev) { rev = Nav.prepare({ ...Nav.reverse(stored), id: stored.id, name: stored.name, added: stored.added }); rev.reversed = true; }
    return rev;
  }

  function setDir(d, announce) {
    if (!fwd || d === dir) return;
    const course = courseNow();
    dir = d;
    const r = routeFor(dir);
    S.route = r;
    if (S.sim) S.sim.d = Math.max(0, L() - S.sim.d); // simulator keeps driving from the same spot
    if (S.navigating) {
      S.tracker = new Nav.Tracker(r);
      if (course != null) { S.tracker.progress = dir > 0 ? course : L() - course; S.tracker.lost = false; }
      S.spoken = {}; S.offAnnounced = false; S.lastState = null;
      uturnUntil = Date.now() + 45000;
      if (S.lastFix) onFix(Object.assign({}, S.lastFix, { t: Date.now() }));
    }
    cpSpoken = {};
    drawRoute(); drawLayers(); renderTurnList(); updatePanel();
    if (announce) {
      const n = nextCp(course);
      const where = n.next ? `${n.next.name}, ${fmtDist(n.dNext, true)}` : `${endName()}, ${fmtDist(course == null ? 0 : (dir > 0 ? L() - course : course), true)}`;
      Voice.say(`Reversing course. ${S.navigating ? 'Make a U-turn when safe. ' : ''}Heading toward ${where}.`, true, true);
    }
  }
  const reverse = () => { if (!fwd) return toast('Pick a route first'); setDir(-dir, true); };

  async function goToCheckpoint(c) {
    if (!c) return;
    const course = courseNow();
    if (course != null) {
      const want = c.along >= course ? 1 : -1;
      if (want !== dir) setDir(want, false);
    }
    if (!S.navigating) await startNav(false);
    const d = course != null ? Math.abs(c.along - course) : null;
    Voice.say(`Heading to ${c.name}${d != null ? ', ' + fmtDist(d, true) + (dir > 0 ? ' up the course' : ' back down the course') : ''}.`, true, true);
  }
  function goToCheckpointByName(q) {
    q = VoiceCmd.numbers(q.toLowerCase()).replace(/\b(\d+)(st|nd|rd|th)\b/, '$1').trim();
    let c = cps.find(x => x.name.toLowerCase() === q) || cps.find(x => x.name.toLowerCase().includes(q));
    if (!c && /^\d+$/.test(q)) c = cps.find(x => new RegExp('\\b' + q + '\\b').test(x.name)) || cps[+q - 1];
    if (!c) { let best = null; for (const x of cps) { const d = PlaceFix.dist(q, x.name); if (!best || d < best.d) best = { x, d }; } if (best && best.d < 0.4) c = best.x; }
    if (!c) return Voice.say(`I couldn't find checkpoint ${q}.`, true, true);
    return goToCheckpoint(c);
  }

  // ---------------------------------------------------------------- hooks from app.js
  function onSelect(st, prepared) {
    stored = st; fwd = prepared; rev = null; dir = 1; cpSpoken = {};
    if (!Array.isArray(st.checkpoints)) {
      st.checkpoints = fromFile(st, prepared.geom);
      if (on()) Bridge.api.save_route(st);
    }
    cps = st.checkpoints.map(c => ({ ...c, id: c.id || uid() }));
    locate(); drawLayers(); renderList(); updatePanel();
  }
  function onClear() { stored = fwd = rev = null; cps = []; drawLayers(); renderList(); updatePanel(); }

  // Called on every GPS fix while navigating
  function onState(st, fix) {
    if (!on() || !fwd) return;
    const course = toCourse(st.progress);
    // U-turn prompt right after reversing, until we're actually pointed the new way
    if (uturnUntil && st.onRoute) {
      const want = Nav.bearingAt(S.route.geom, st.progress);
      const ok = fix.course != null && (fix.speed || 0) > 2 && Math.abs(Geo.angDiff(fix.course, want)) < 60;
      if (ok || Date.now() > uturnUntil) uturnUntil = 0;
      else {
        $('g-arrow').innerHTML = arrowSvg({ type: 'uturn', modifier: 'uturn', angle: -180 });
        $('g-dist').textContent = '';
        $('g-text').textContent = 'Make a U-turn when safe';
        $('g-then').classList.add('hidden');
      }
    }
    if (st.next && st.next.type === 'arrive' && !uturnUntil) $('g-text').textContent = dir > 0 ? 'Finish of the course' : 'Start of the course';
    // checkpoint call-outs
    const n = nextCp(course);
    if (n.next && st.onRoute) {
      const v = Math.max(fix.speed || 0, 8), key = n.next.id + ':' + dir, sp = cpSpoken[key] || (cpSpoken[key] = {});
      if (!sp.far && n.dNext <= MI && n.dNext > 0.4 * MI) { sp.far = true; Voice.say(`${n.next.name} in ${fmtDist(n.dNext, true)}.`); }
      else if (!sp.near && n.dNext <= Math.max(250, v * 20) && n.dNext > 80) { sp.near = sp.far = true; Voice.say(`${n.next.name} ahead, ${fmtDist(n.dNext, true)}.`); }
    }
    for (const c of cps) {
      const key = c.id + ':at';
      if (Math.abs(c.along - course) < 60 && st.onRoute && !cpSpoken[key]) { cpSpoken[key] = true; Voice.say(`Arriving at ${c.name}. Mile ${mi(c.along)}.`, true); }
      else if (Math.abs(c.along - course) > 300) delete cpSpoken[key];
    }
    updatePanel();
  }

  // ---------------------------------------------------------------- map layers
  function addLayers() {
    const empty = { type: 'FeatureCollection', features: [] };
    for (const id of ['checkpoints', 'milemarks']) if (!map.getSource(id)) map.addSource(id, { type: 'geojson', data: empty });
    const font = S.activeSrc === 'offline' ? ['Noto Sans Medium'] : ['Noto Sans Bold'];
    const add = (l) => { if (!map.getLayer(l.id)) map.addLayer(l); };
    add({ id: 'milemarks', type: 'symbol', source: 'milemarks', minzoom: 10,
      filter: ['any', ['>=', ['zoom'], 13], ['==', ['%', ['get', 'mi'], 5], 0]],
      layout: { 'text-field': ['to-string', ['get', 'mi']], 'text-size': 12, 'text-font': font, 'text-allow-overlap': false },
      paint: { 'text-color': '#ffffff', 'text-halo-color': '#0b3d91', 'text-halo-width': 2.2 } });
    add({ id: 'cp-dot', type: 'circle', source: 'checkpoints', paint: {
      'circle-radius': ['case', ['get', 'next'], 13, 10], 'circle-color': ['case', ['get', 'next'], '#ffb020', '#ff7a00'],
      'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } });
    add({ id: 'cp-label', type: 'symbol', source: 'checkpoints', layout: {
      'text-field': ['get', 'label'], 'text-size': 15, 'text-font': font, 'text-offset': [0, 1.3], 'text-anchor': 'top', 'text-allow-overlap': true },
      paint: { 'text-color': '#ffb020', 'text-halo-color': '#000', 'text-halo-width': 2 } });
    drawLayers();
  }
  function drawLayers() {
    if (!map || !map.getSource('checkpoints')) return;
    const show = on() && fwd;
    const n = show ? nextCp() : {};
    map.getSource('checkpoints').setData({ type: 'FeatureCollection', features: show ? cps.map(c => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [c.lon, c.lat] },
      properties: { label: `${c.name} · mi ${mi(c.along)}`, next: !!(n.next && n.next.id === c.id) } })) : [] });
    const marks = [];
    if (show) for (let m = 1; m * MI < L(); m++) marks.push({ type: 'Feature', geometry: { type: 'Point', coordinates: Nav.pointAt(fwd.geom, m * MI) }, properties: { mi: m } });
    map.getSource('milemarks').setData({ type: 'FeatureCollection', features: marks });
  }

  // ---------------------------------------------------------------- panel + drawer list
  function updatePanel() {
    document.body.classList.toggle('event', on());
    if (!on()) return;
    const course = courseNow();
    $('ev-mile').textContent = course != null && fwd ? mi(Math.max(0, Math.min(L(), course))) : '--';
    $('ev-of').textContent = fwd ? 'of ' + mi(L()) + ' mi' : 'no route';
    $('ev-dir').textContent = dir > 0 ? '▶ Forward' : '◀ Reversed';
    $('ev-dir').classList.toggle('rev', dir < 0);
    const n = nextCp(course);
    if (n.next) { $('ev-next').textContent = fmtDist(n.dNext); $('ev-next-lbl').textContent = 'to ' + n.next.name; }
    else if (fwd && course != null) { $('ev-next').textContent = fmtDist(dir > 0 ? L() - course : course); $('ev-next-lbl').textContent = 'to ' + endName(); }
    else { $('ev-next').textContent = '--'; $('ev-next-lbl').textContent = 'next checkpoint'; }
    if (S.navigating) drawLayers();
  }

  function renderList() {
    const box = $('ev-cps'); if (!box) return;
    $('ev-cp-section').classList.toggle('hidden', !on() || !fwd);
    if (!fwd) { box.innerHTML = ''; return; }
    box.innerHTML = cps.length ? cps.map((c, i) => `
      <div class="cpitem" data-i="${i}">
        <div class="cpmi">mi ${mi(c.along)}</div>
        <div class="cpn" title="Click to rename">${esc(c.name)}${c.off > 150 ? ' <span class="hint">(off course)</span>' : ''}</div>
        <button class="btn cp-go" title="Drive to this checkpoint">Go</button>
        <button class="btn cp-del" title="Delete">✕</button>
      </div>`).join('') : '<p class="hint">No checkpoints yet. Add them with the buttons below, or right-click the map on the course and choose “+ Checkpoint”. Waypoints in the route file are picked up automatically.</p>';
    box.querySelectorAll('.cpitem').forEach(el => {
      const c = cps[+el.dataset.i];
      el.querySelector('.cp-go').onclick = () => goToCheckpoint(c);
      el.querySelector('.cpmi').onclick = () => { S.follow = false; $('btn-center').classList.toggle('hidden', !S.navigating); map.flyTo({ center: [c.lon, c.lat], zoom: 16 }); };
      const del = el.querySelector('.cp-del');
      del.onclick = async () => {
        if (del.dataset.armed !== '1') { del.dataset.armed = '1'; del.textContent = 'Delete?'; setTimeout(() => { del.dataset.armed = ''; del.textContent = '✕'; }, 3000); return; }
        cps.splice(cps.indexOf(c), 1); await save();
      };
      const nm = el.querySelector('.cpn');
      nm.onclick = () => {
        nm.textContent = c.name; nm.contentEditable = 'true'; nm.focus(); document.getSelection().selectAllChildren(nm);
        nm.onblur = async () => { nm.contentEditable = 'false'; c.name = nm.textContent.trim() || c.name; await save(); };
        nm.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); nm.blur(); } };
      };
    });
  }

  function setOn(v) {
    S.settings.eventMode = !!v; saveSettings(); segSet('evmode', v ? 'on' : 'off');
    if (v && stored && !stored.checkpoints.length && fwd) { cps = fromFile(stored, fwd.geom); locate(); if (cps.length) save(); }
    if (!v && dir < 0 && fwd) setDir(1, false);
    drawLayers(); renderList(); updatePanel();
  }

  // ---------------------------------------------------------------- voice helpers
  function sayStatus() {
    const course = courseNow();
    if (course == null || !fwd) return Voice.say('No position on the course yet.', true, true);
    const n = nextCp(course);
    let s = `Mile ${mi(course)} of ${mi(L())}, ${dir > 0 ? 'heading forward' : 'heading back toward the start'}.`;
    if (n.next) s += ` ${n.next.name} in ${fmtDist(n.dNext, true)}.`;
    if (n.prev) s += ` ${n.prev.name} is ${fmtDist(n.dPrev, true)} behind.`;
    Voice.say(s, true, true);
  }

  function wire() {
    $('btn-reverse').onclick = reverse;
    $('btn-addcp').onclick = addHere;
    $('ev-add-here').onclick = addHere;
    $('ev-add-pin').onclick = () => { const p = Search.picked(); if (!p) return toast('Right-click (or press and hold) the map on the course to drop a pin first'); addCheckpoint([p.lon, p.lat], p.name && p.name !== 'Dropped pin' && !/^Near /.test(p.name) ? p.name : null).then(() => Search.clearPick()); };
    $('pc-cp').onclick = () => { const p = Search.picked(); if (p) addCheckpoint([p.lon, p.lat]).then((n) => n && Search.clearPick()); };
    $('evmode').querySelectorAll('button').forEach(b => b.onclick = () => setOn(b.dataset.v === 'on'));
    segSet('evmode', on() ? 'on' : 'off');
    window.addEventListener('keydown', (e) => {
      if (!on() || e.target.isContentEditable || /INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) return;
      if (e.key.toLowerCase() === 'r') reverse();
      else if (e.key.toLowerCase() === 'c') addHere();
    });
    updatePanel();
  }

  return { on, setOn, wire, checkpoints: () => cps, carryOver, onSelect, onClear, onState, addLayers, drawLayers, reverse, addHere, addCheckpoint, goToCheckpointByName, sayStatus, nextCp,
    courseOf: (lonlat) => { if (!fwd) return null; const s = Nav.snapGlobal(fwd.geom, lonlat); return s ? { along: s.along, off: s.d } : null; },
    atMile: (m) => (fwd && m * MI <= L() + 1 ? Nav.pointAt(fwd.geom, m * MI) : null),
    geom: () => (fwd ? fwd.geom : null),
    myCourse: courseNow, dir: () => dir, length: L, setDir, refresh: () => { drawLayers(); updatePanel(); } };
})();

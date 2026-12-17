// Command Post mode: a fixed station watching every SAG. A big status board beside the map, alerts when
// a SAG goes quiet, and (only in this mode) APRS received from a radio and a separate visitor display.
'use strict';

const CommandPost = (() => {
  const quiet = {};            // call -> true once we've warned about it
  let marker = null, autofit = true, started = Date.now();
  const on = () => !!S.settings.commandPost;
  const radio = () => Object.assign({ kind: 'off', port: '', baud: '9600', host: '127.0.0.1', tcpPort: 8001, lines: false, sound: '' }, S.settings.cpRadio);
  const radioOn = () => on() && radio().kind !== 'off';
  const quietMin = () => S.settings.cpQuiet || 15;

  // ---------------------------------------------------------------- post location + what distances are measured from
  const post = () => S.settings.cpPost || null;   // remembered; Change location moves it for the next event
  function from() {
    const p = Search.picked();
    if (p) return { at: [p.lon, p.lat], name: 'the pin', pin: true };
    const s = savedAs(post());
    return post() ? { at: post(), name: s ? s.name : 'your location' } : null;
  }
  // Self-spot: the post doesn't move, so it needs no GPS. Press the button, click the map; drag the marker to adjust.
  // Places used for every event can be saved by name and picked with one tap.
  let placing = false, lastName = '';
  const places = () => S.settings.cpPlaces || [];
  const savedAs = (at) => (at ? places().find(p => Geo.dist(p.at, at) < 5) : null);
  function setPost(at) {
    S.settings.cpPost = at.map(x => +x.toFixed(6)); saveSettings();
    place(false); drawPost(); render();
    const known = savedAs(post());
    if (known) { lastName = known.name; toast('Location: ' + known.name); } else askName();
  }
  function place(v) {
    if (v) Assist.cancel();
    placing = v; listing = false; $('cp-events').classList.remove('on');
    map.getCanvas().style.cursor = v ? 'crosshair' : '';
    $('cp-post').classList.toggle('on', v);
    $('cp-post').textContent = v ? 'Cancel' : post() ? 'Change location' : 'Set my location';
    const box = $('cp-place');
    box.classList.toggle('hidden', !v);
    if (!v) return;
    const list = places(), cur = savedAs(post());
    box.innerHTML = (list.length ? '<b>Saved places</b>' + list.map((p, i) => `<div class="cpplace"><button class="btn" data-i="${i}">${p === cur ? '✓ ' : ''}${esc(p.name)}</button><button class="btn cpdel" data-del="${i}" title="Delete this saved place">✕</button></div>`).join('') : '')
      + `<p>${list.length ? 'Or click' : 'Click'} the map where you are, or use Search for an address or grid square.</p>`
      + (post() && !cur ? '<button id="cp-keep" class="btn">Save current location</button>' : '');
    box.querySelectorAll('[data-i]').forEach(el => el.onclick = () => {
      const p = places()[+el.dataset.i]; setPost(p.at); setAuto(true);
    });
    box.querySelectorAll('[data-del]').forEach(el => el.onclick = () => {
      if (el.textContent === '✕') { el.textContent = 'Delete?'; setTimeout(() => { el.textContent = '✕'; }, 3000); return; }
      S.settings.cpPlaces = places().filter((_, i) => i !== +el.dataset.del); saveSettings(); place(true);
    });
    if ($('cp-keep')) $('cp-keep').onclick = () => { place(false); askName(); };
  }
  // offer to save a spot that isn't saved yet; using a name again moves that saved place
  function askName() {
    const box = $('cp-place');
    box.classList.remove('hidden');
    box.innerHTML = '<b>Location set. Save it for next time?</b><div class="cpplace"><input id="cp-name" class="keyin" placeholder="Name, e.g. Finish line" aria-label="Name for this place" maxlength="40" spellcheck="false"><button id="cp-save" class="btn">Save</button><button id="cp-skip" class="btn">No</button></div>';
    $('cp-name').value = lastName;
    const save = () => {
      const name = $('cp-name').value.trim();
      if (!name) return $('cp-name').focus();
      S.settings.cpPlaces = [...places().filter(p => p.name.toLowerCase() !== name.toLowerCase()), { name, at: post() }]
        .sort((x, y) => x.name.localeCompare(y.name, undefined, { numeric: true }));
      saveSettings(); lastName = name; place(false); render(); toast(`Saved “${name}”. Find it under Change location.`);
    };
    $('cp-save').onclick = save;
    $('cp-skip').onclick = () => place(false);
    $('cp-name').onkeydown = (e) => { if (e.key === 'Enter') save(); else if (e.key === 'Escape') place(false); };
  }

  // ---------------------------------------------------------------- saved events: a whole setup, reopened with one tap
  // Only what belongs to the event. Login, keys, GPS, voice and map choices stay as this computer has them.
  const EVENT_KEYS = ['aprsCalls', 'aprsHidden', 'aprsOn', 'aprsScope', 'eventMode', 'cpPost', 'cpTitle', 'cpQuiet', 'cpRadio'];
  const events = () => S.settings.cpEvents || [];
  let listing = false;
  function saveEvent(name) {
    const many = Routes.multi(), data = { route: S.route ? S.route.id : null, routeName: many ? Routes.list().map(r => r.name).join(', ') : S.route ? S.route.name : '', routes: many ? Routes.ids() : undefined };
    for (const k of EVENT_KEYS) if (S.settings[k] !== undefined) data[k] = S.settings[k];
    S.settings.cpEvents = [{ name, saved: Date.now(), data: JSON.parse(JSON.stringify(data)) }, ...events().filter(e => e.name.toLowerCase() !== name.toLowerCase())];
    S.settings.cpEvent = name; saveSettings();
    showEvents(false); toast(`Saved “${name}”. Reopen it any time under Events.`);
  }
  async function openEvent(ev) {
    const data = JSON.parse(JSON.stringify(ev.data));
    showEvents(false);
    for (const k of EVENT_KEYS) { if (data[k] === undefined) delete S.settings[k]; else S.settings[k] = data[k]; }
    S.settings.cpEvent = ev.name; saveSettings();
    EventMode.setOn(!!data.eventMode);
    let note = '';
    const have = (data.routes || []).filter(id => S.routeIndex.some(r => r.id === id)), lost = (data.routes || []).length - have.length;
    S.settings.routesShown = have;
    if (have.length && !have.includes(data.route)) data.route = have[0];
    if (have.length && lost) note = ` ${lost} of its routes ${lost === 1 ? 'was' : 'were'} deleted, so import ${lost === 1 ? 'it' : 'them'} again.`;
    if (data.route && S.routeIndex.some(r => r.id === data.route)) { if (!S.route || S.route.id !== data.route) await selectRoute(data.route); else { await Routes.refresh(); refreshRouteList(); } }
    else {
      if (data.route) note = ` Its route “${data.routeName}” was deleted, so import it again.`;
      clearRoute();
    }
    for (const k of Object.keys(quiet)) delete quiet[k];
    started = Date.now(); checkNet();
    $('cp-title').value = S.settings.cpTitle || ''; $('cp-quiet').value = quietMin();
    const known = savedAs(post()); lastName = known ? known.name : '';
    radioUI(); place(false); drawPost();
    await Promise.all([radioConnect(), Aprs.reload()]);
    setAuto(true); render();
    CPLog.add({ k: 'event', note: ev.name });
    toast(`Opened “${ev.name}”.${note}`);
  }
  // This year's course is a little different: swap the route file and keep everything else
  async function newRoute(files) {
    if (!files.length) return;
    const old = S.route ? EventMode.checkpoints().map(c => ({ ...c })) : [], before = S.route && S.route.geom.length;
    const was = Routes.multi() ? Routes.ids() : [], oldId = S.route && S.route.id, oldName = S.route && S.route.name, oldAll = Routes.checkpoints().map(c => ({ name: c.name, lon: c.lon, lat: c.lat }));
    // with several new files, stay on the distance that was selected: the new one closest in length
    const r = await importFiles(files, true, before ? (l) => l.reduce((a, b) => (Math.abs(b.len - before) < Math.abs(a.len - before) ? b : a)) : null);
    if (!r.id) return;   // importFiles has said what was wrong
    if (r.n === 1 && was.length) await Routes.set(was.map(id => (id === oldId ? r.id : id)));   // the other distances stay
    const { fromNew, kept, gone } = await EventMode.carryOver(old);
    for (const id of r.ids) if (id !== r.id) {   // the other new files get last time's checkpoints too, if they have none
      const st = await Bridge.api.load_route(id), g = Nav.buildGeometry(st.points), near = (w, d) => { const s = Nav.snapGlobal(g, [w.lon, w.lat]); return s && s.d <= d; };
      if ((st.waypoints || []).some(w => near(w, 250))) continue;
      st.checkpoints = oldAll.filter(c => near(c, 400)).map((c, i) => ({ id: 'k' + i, ...c }));
      await Bridge.api.save_route(st); Routes.forget(id);
    }
    await Routes.refresh(); refreshRouteList();
    const ev = events().find(e => e.name === S.settings.cpEvent);
    if (ev) { ev.data.route = S.route.id; ev.data.routes = Routes.multi() ? Routes.ids() : undefined; ev.data.routeName = Routes.multi() ? Routes.list().map(x => x.name).join(', ') : S.route.name; saveSettings(); }
    showEvents(false); setAuto(true); render();
    const mi = (m) => (m / MI).toFixed(1), many = (n) => `${n} checkpoint${n === 1 ? '' : 's'}`;
    const lines = [`${esc(S.route.name)}, ${mi(S.route.geom.length)} miles${before ? ` (was ${mi(before)})` : ''}`,
      fromNew ? `${many(fromNew)} from the new file` : kept ? `No checkpoints in the file, so ${many(kept)} carried over` : 'No checkpoints'];
    if (gone.length) lines.push(`${fromNew ? 'Not in the new file' : 'No longer on the course'}: ${esc(gone.join(', '))}`);
    if (r.n > 1) lines.push(`All ${r.n} routes are on the map: ${esc(Routes.list().map(x => x.name).join(', '))}`);
    else if (was.length) lines.push(`Only ${esc(oldName)} was replaced. To replace every distance, choose all the new files together.`);
    const box = $('cp-place');
    box.classList.remove('hidden');
    box.innerHTML = `<b>${ev ? esc(ev.name) + ': route' : 'Route'} updated</b>${lines.map(l => `<p>${l}</p>`).join('')}<div class="cpplace"><button id="cp-save" class="btn">OK</button></div>`;
    $('cp-save').onclick = () => place(false);
  }
  // An event as a file: the route and its checkpoints travel inside it. The radio port doesn't, every computer has its own.
  async function saveFile(ev) {
    if (!Bridge.api.save_event_file) return toast('Saving to a file needs the updated desktop app');
    const { cpRadio, ...data } = ev.data, known = savedAs(data.cpPost);
    let route = null; const others = [];
    for (const id of data.routes || []) if (id !== data.route) { try { others.push(await Bridge.api.load_route(id)); } catch (e) { console.error(e); } }
    delete data.routes;
    if (data.route) { try { route = await Bridge.api.load_route(data.route); } catch (e) { console.error(e); } }
    const r = await Bridge.api.save_event_file(ev.name, JSON.stringify({ type: 'sagnav-event', version: 1, name: ev.name, saved: ev.saved, data, route, others, place: known ? known.name : '' }));
    if (r.ok) toast('Saved ' + r.path); else if (r.error) toast('Could not save the file: ' + r.error);
  }
  // Check everything from the file before using any of it
  function readEvent(text) {
    const f = JSON.parse(text), d = f.data || {};
    if (f.type !== 'sagnav-event' || typeof f.name !== 'string' || !f.name.trim()) throw new Error('not an event file');
    const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : undefined);
    const num = (v, lim) => typeof v === 'number' && Math.abs(v) <= lim, pt = (p) => Array.isArray(p) && num(p[0], 180) && num(p[1], 90);
    const spots = (l) => (Array.isArray(l) ? l : []).filter(w => w && num(w.lon, 180) && num(w.lat, 90));
    const data = { aprsCalls: str(d.aprsCalls, 5000), cpTitle: str(d.cpTitle, 200), aprsScope: d.aprsScope === 'all' ? 'all' : 'team', aprsOn: !!d.aprsOn, eventMode: !!d.eventMode,
      aprsHidden: Array.isArray(d.aprsHidden) ? d.aprsHidden.filter(c => typeof c === 'string') : undefined,
      cpPost: pt(d.cpPost) ? [d.cpPost[0], d.cpPost[1]] : undefined, cpQuiet: num(d.cpQuiet, 180) && d.cpQuiet >= 2 ? d.cpQuiet : undefined };
    const readRoute = (r) => {
      if (!Array.isArray(r.points) || r.points.length < 2 || !r.points.every(pt)) throw new Error('its route is damaged');
      const route = { ...r, name: str(r.name, 200) || 'Route', source: str(r.source, 200) || '', km: num(r.km, 1e5) ? r.km : null, added: num(r.added, 1e11) ? r.added : Date.now() / 1000,
        waypoints: spots(r.waypoints).map(w => ({ ...w, name: str(w.name, 200) || '' })), id: /^[\w-]{1,40}$/.test(r.id) ? r.id : undefined };
      if (Array.isArray(r.checkpoints)) route.checkpoints = spots(r.checkpoints).map(c => ({ id: str(c.id, 40), name: str(c.name, 200) || 'Checkpoint', lon: c.lon, lat: c.lat }));
      return route;
    };
    const route = f.route ? readRoute(f.route) : null, others = (Array.isArray(f.others) ? f.others : []).filter(Boolean).slice(0, 20).map(readRoute);
    return { name: f.name.trim().slice(0, 60), saved: num(f.saved, 1e14) ? f.saved : Date.now(), data, route, others, place: str(f.place, 40) || '' };
  }
  async function openFile(file) {
    let ev;
    if (!on()) return toast('Turn on Command Post mode (Settings) first, then open the event file');
    try { ev = readEvent(await file.text()); } catch (e) { return toast(`Couldn't open ${file.name}: ${e instanceof SyntaxError ? 'not an event file' : e.message}`); }
    const clash = events().find(e => e.name.toLowerCase() === ev.name.toLowerCase());
    if (!clash) return addEvent(ev);
    const box = $('cp-place');
    place(false); box.classList.remove('hidden');
    box.innerHTML = `<b>You already have “${esc(clash.name)}”</b><div class="cpplace"><button id="cp-save" class="btn">Replace it</button><button id="cp-both" class="btn">Keep both</button><button id="cp-skip" class="btn">Cancel</button></div>`;
    $('cp-save').onclick = () => addEvent(ev);
    $('cp-both').onclick = () => { let n = 2; const base = ev.name; while (events().some(e => e.name.toLowerCase() === ev.name.toLowerCase())) ev.name = `${base} (${n++})`; addEvent(ev); };
    $('cp-skip').onclick = () => place(false);
  }
  async function addEvent({ name, saved, data, route, others, place: spot }) {
    const keep = async (route) => {
      // reuse the route if this computer already has the very same one, and never overwrite a different one
      let mine = null;
      if (route.id && S.routeIndex.some(r => r.id === route.id)) mine = await Bridge.api.load_route(route.id);
      const same = (a, b) => JSON.stringify([a.name, a.points, a.checkpoints]) === JSON.stringify([b.name, b.points, b.checkpoints]);
      if (mine && !same(mine, route)) delete route.id;
      return mine && route.id ? route.id : Bridge.api.save_route(route);
    };
    if (route) {
      data.route = await keep(route); data.routeName = [route, ...others].map(r => r.name).join(', ');
      if (others.length) { data.routes = [data.route]; for (const r of others) data.routes.push(await keep(r)); }
      await refreshRouteList();
    } else { data.route = null; data.routeName = ''; }
    data.cpRadio = radio();
    if (spot && data.cpPost && !places().some(p => p.name.toLowerCase() === spot.toLowerCase()) && !savedAs(data.cpPost)) S.settings.cpPlaces = [...places(), { name: spot, at: data.cpPost }];
    const ev = { name, saved, data: JSON.parse(JSON.stringify(data)) };
    S.settings.cpEvents = [ev, ...events().filter(e => e.name.toLowerCase() !== name.toLowerCase())];
    saveSettings();
    return openEvent(ev);
  }
  function showEvents(v) {
    if (v) Assist.cancel();
    if (placing || !$('cp-place').classList.contains('hidden')) place(false);
    listing = v;
    $('cp-events').classList.toggle('on', v);
    const box = $('cp-place');
    box.classList.toggle('hidden', !v);
    if (!v) return;
    const list = events();
    box.innerHTML = (list.length ? '<b>Open a previous event</b>' + list.map((e, i) => `<div class="cpplace"><button class="btn" data-i="${i}">${esc(e.name)}<span class="hint">${esc([e.data.routeName, 'saved ' + new Date(e.saved).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })].filter(Boolean).join(' · '))}</span></button><button class="btn" data-file="${i}" title="Save this event as a file for another computer">To file</button><button class="btn cpdel" data-del="${i}" title="Delete this saved event">✕</button></div>`).join('') : '')
      + '<div class="cpplace"><button id="cp-openfile" class="btn">Open event file</button></div><p><b>Save this setup</b></p><div class="cpplace"><input id="cp-evname" class="keyin" placeholder="Event name" aria-label="Event name" maxlength="60" spellcheck="false"><button id="cp-save" class="btn">Save</button></div>'
      + '<p class="hint">Keeps the SAG callsigns, every route on the map, location, visitor title, alert time and radio.</p>'
      + `<p><b>Route changed this year?</b></p><button id="cp-newroute" class="btn">Use a new route file${events().some(e => e.name === S.settings.cpEvent) ? ' for ' + esc(S.settings.cpEvent) : ''}</button>`;
    $('cp-openfile').onclick = () => $('cp-eventfile').click();
    box.querySelectorAll('[data-file]').forEach(el => el.onclick = () => saveFile(events()[+el.dataset.file]));
    $('cp-newroute').onclick = () => $('cp-routefile').click();
    $('cp-evname').value = S.settings.cpEvent || S.settings.cpTitle || '';
    const save = () => { const n = $('cp-evname').value.trim(); if (n) saveEvent(n); else $('cp-evname').focus(); };
    $('cp-save').onclick = save;
    $('cp-evname').onkeydown = (e) => { if (e.key === 'Enter') save(); else if (e.key === 'Escape') showEvents(false); };
    box.querySelectorAll('[data-i]').forEach(el => el.onclick = () => openEvent(events()[+el.dataset.i]));
    box.querySelectorAll('[data-del]').forEach(el => el.onclick = () => {
      if (el.textContent === '✕') { el.textContent = 'Delete?'; setTimeout(() => { el.textContent = '✕'; }, 3000); return; }
      S.settings.cpEvents = events().filter((_, i) => i !== +el.dataset.del); saveSettings(); showEvents(true);
    });
  }
  function drawPost() {
    if (marker) { marker.remove(); marker = null; }
    if (!on() || !post()) return;
    const el = document.createElement('div'); el.className = 'cppost'; el.textContent = 'CP'; el.title = 'Your location. Drag to move.';
    marker = new maplibregl.Marker({ element: el, draggable: true }).setLngLat(post()).addTo(map);
    marker.on('dragend', () => { const p = marker.getLngLat(); setPost([p.lng, p.lat]); });
    const known = savedAs(post()); if (known) lastName = known.name;
  }

  // ---------------------------------------------------------------- map view
  function fit() {
    const pts = Aprs.sags().map(s => [s.lon, s.lat]);
    if (post()) pts.push(post());
    pts.push(...Assist.spots());
    if (!Aprs.sags().length) Routes.list().forEach(r => pts.push(...r.geom.pts));   // nobody heard yet: show the course
    if (!pts.length) return;
    const b = new maplibregl.LngLatBounds(); pts.forEach(p => b.extend(p));
    map.fitBounds(b, { padding: 80, maxZoom: 14, bearing: 0, pitch: 0, duration: 800 });
  }
  function setAuto(v) { autofit = v; $('cp-auto').classList.toggle('on', v); if (v) fit(); }
  function keepInView(list) {
    if (!autofit || !list.length || Search.picked() || map.isMoving()) return;
    const b = map.getBounds();
    if (list.some(s => !b.contains([s.lon, s.lat]))) fit();
  }

  // ---------------------------------------------------------------- board
  function whereOnCourse(s) {
    const r = Aprs.rel(s);
    return r && r.mile != null ? `${r.on ? r.on + ', mile' : 'Course mile'} ${r.mile.toFixed(1)}` : r && r.off != null ? `${fmtDist(r.off)} off course` : '';
  }
  function render() {
    if (!on() || !map) return;
    checkNet();
    const list = Aprs.sags(), now = Date.now(), ref = from();
    const rows = list.map(s => { const w = ref && ref.pin ? Assist.way(ref.at, s) : null; return { s, w, d: w ? w.m : ref ? Geo.dist(ref.at, [s.lon, s.lat]) : null, min: (now - s.t) / 60e3 }; });
    if (ref && ref.pin) rows.sort((a, b) => a.d - b.d);   // with a pin down, the closest SAG to send comes first
    const newly = [];
    for (const { s, min } of rows) {
      if (min < quietMin()) { if (quiet[s.call] === 'told') CPLog.add({ k: 'back', who: Aprs.nameOf(s), call: s.call }, s.t); quiet[s.call] = false; continue; }
      // warn once, and not about SAGs that were already quiet when the app opened
      if (!quiet[s.call] && s.t > started) { newly.push(Aprs.nameOf(s)); quiet[s.call] = 'told'; CPLog.add({ k: 'quiet', who: Aprs.nameOf(s), call: s.call, where: whereOnCourse(s), note: `not heard for ${quietMin()} minutes` }); }
      quiet[s.call] = quiet[s.call] || true;
    }
    if (newly.length) {
      const text = `Not heard for ${quietMin()} minutes: ${newly.join(', ')}`;
      toast(text); Voice.say(text.replace(/-/g, ' ') + '.');
    }
    EventClock.draw();
    Assist.tick();   // before the rows, so they show who just arrived
    const isQuiet = (r) => r.min >= quietMin(), missing = Aprs.missing();
    $('cp-sum').textContent = `${rows.length} heard · ${rows.filter(r => r.s.mph && !isQuiet(r)).length} moving · ${rows.filter(isQuiet).length} quiet`
      + (missing.length ? ` · ${missing.length} not heard yet` : '');
    $('cp-ref').textContent = ref ? `Distances are from ${ref.name}.${ref.pin ? ' Closest SAG first.' : ' Right-click the map to find the closest SAG to a spot.'}` : 'Set your location to see how far away each SAG is.';
    $('cp-rows').innerHTML = (rows.map((row) => {
      const { s, d, w } = row, q = isQuiet(row), miles = Reports.milesToday(s.call);
      const help = Assist.helping(s.call), where = [help, whereOnCourse(s), w ? Assist.wayText({ ...w, side: '' }) : d != null ? `${fmtDist(d)} ${Geo.compass(Geo.bearing(ref.at, [s.lon, s.lat]))}` : ''].filter(Boolean).join(' · ');
      return `<div class="cprow ${q ? 'quiet' : ''}" data-call="${esc(s.call)}"><div class="cpname">${esc(Aprs.nameOf(s))}</div><div class="cpdo">${q ? 'Quiet' : s.mph ? s.mph + ' mph' : s.mph === 0 || s.still ? 'Stopped' : ''}</div><div class="cpage">${Aprs.age(s.t)}</div>
        <div class="cpwhere">${where || esc(s.call)}</div><div class="cpmiles">${miles != null ? miles.toFixed(1) + ' mi today' : ''}</div><div class="cpvia">${s.via === 'radio' ? 'radio' : s.via === 'demo' ? 'demo' : 'internet'}</div></div>`;
    }).join('') + missing.map(t => `<div class="cprow none"><div class="cpname">${esc(t.label || t.call)}</div><div class="cpdo"></div><div class="cpage">--</div><div class="cpwhere">Not heard yet</div></div>`).join(''))
      || `<p class="hint">${Aprs.hasTeam() ? 'No SAG positions heard yet.' : 'Add your SAG callsigns in Settings → APRS to see them here.'}</p>`;
    $('cp-rows').querySelectorAll('[data-call]').forEach(el => el.onclick = () => { setAuto(false); Aprs.showStation(el.dataset.call); });
    keepInView(list);
    sendDisplay();
  }
  function tick() {
    if (on()) $('cp-clock').textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  }

  // ---------------------------------------------------------------- online APRS when the radio can't do it
  // No radio: online. Radio: online only while it is disconnected, hears nothing, or misses a SAG. The server is asked
  // for just the listed SAGs, so the connection is nearly idle.
  const radioAt = {}, MISSED = 5 * 60e3;
  let radioUp = false, downAt = Date.now(), radioLast = 0, net = false, spareAt = 0, radioText = '', netText = '';
  const backup = () => S.settings.cpOnline !== false;
  function needNet() {
    const now = Date.now(), since = (t) => now - Math.max(t || 0, started);
    if (!on() || !backup()) return false;
    if (!radioOn()) return true;
    if (!radioUp) return now - downAt > 10e3;
    if (!radioLast) return since(0) > 60e3;
    return Aprs.sags().some(s => since(radioAt[s.call]) > MISSED) || (Aprs.missing().length > 0 && since(0) > MISSED);
  }
  function checkNet() {
    const need = needNet();
    if (need) spareAt = 0; else if (net && on() && backup() && radioOn()) { spareAt = spareAt || Date.now(); if (Date.now() - spareAt < 60e3) return; }   // don't flap
    if (need === net) return;
    net = need; spareAt = 0;
    if (!S.settings.aprsOn) { if (net && radioOn()) toast('Using online APRS to fill in for the radio'); Aprs.connect(); }
    foot();
  }
  function heardRadio(call) { radioAt[call] = radioLast = Date.now(); }
  function onNet(s) { netText = s.text; foot(s.ok); }
  function foot(ok) {
    const online = net || S.settings.aprsOn;
    $('cp-radio').textContent = [radioOn() ? 'Radio: ' + radioText : '', Demo.on() ? 'Demo: the SAGs are simulated' : online ? 'Online APRS: ' + netText : ''].filter(Boolean).join(' · ') || 'No radio, and online APRS is off (Settings)';
    if (ok !== undefined) foot.netOk = ok;
    $('cp-radio').classList.toggle('bad', !(radioOn() && radioUp) && !(online && foot.netOk));
  }

  // ---------------------------------------------------------------- radio (receive only, this mode only)
  async function radioPorts() {
    const ports = await Bridge.api.list_ports(), r = radio();
    $('cpr-port').innerHTML = '<option value="">Choose the radio’s port…</option>' + ports.map(p => `<option value="${esc(p.device)}">${esc(p.device)} — ${esc(p.desc)}</option>`).join('');
    if (r.port && ports.some(p => p.device === r.port)) $('cpr-port').value = r.port;
  }
  async function radioSounds() {
    if (!Bridge.api.radio_sounds) return;
    const list = await Bridge.api.radio_sounds(), r = radio(), here = list.find(d => d.name === r.sound);
    $('cpr-input').innerHTML = '<option value="">Choose the radio’s sound input…</option>' + (r.sound && !here ? `<option value="${esc(r.sound)}">${esc(r.sound)} (not connected)</option>` : '') + list.map(d => `<option value="${esc(d.name)}">${esc(d.name)}</option>`).join('');
    $('cpr-input').value = r.sound || '';
    $('cpr-speaker').classList.toggle('hidden', !(here && here.speaker));
  }
  // peak 1 is as loud as the sound input can go
  function onLevel(peak) {
    const db = 20 * Math.log10(Math.max(peak, 1e-4)), bar = $('cpr-level'), state = peak > 0.95 ? 'loud' : db < -32 ? 'low' : 'good';
    bar.style.width = Math.max(2, Math.min(100, (db + 60) / 60 * 100)) + '%';
    bar.className = state; $('cpr-leveltext').textContent = { loud: 'Too loud', low: 'Quiet', good: 'Good' }[state];
  }
  async function radioConnect() {
    if (!Bridge.api.radio_start) { if (radioOn()) onRadio({ text: 'needs the updated desktop app', ok: false }); return; }
    const r = radio();
    if (!radioOn()) { await Bridge.api.radio_stop(); return onRadio({ text: 'Off', ok: false }); }
    if (r.kind === 'serial' && r.port && S.settings.gps === 'serial' && r.port === S.settings.port) {
      await Bridge.api.radio_stop();
      return onRadio({ text: `${r.port} is your GPS. Choose the radio's port.`, ok: false });
    }
    const res = await Bridge.api.radio_start(r);
    if (res !== 'ok') onRadio({ text: res, ok: false });
  }
  function saveRadio(change) { S.settings.cpRadio = Object.assign(radio(), change); saveSettings(); radioUI(); radioLast = 0; started = Date.now(); Aprs.draw(); return radioConnect(); }
  function radioUI() {
    const r = radio();
    segSet('cpr-kind', r.kind);
    $('cpr-serial').classList.toggle('hidden', r.kind !== 'serial');
    $('cpr-tcp').classList.toggle('hidden', r.kind !== 'tcp');
    $('cpr-sound').classList.toggle('hidden', r.kind !== 'sound');
    $('cpr-baud').value = r.baud; $('cpr-lines').checked = r.lines;
    $('cpr-host').value = r.host; $('cpr-tcpport').value = r.tcpPort;
    if (r.kind === 'serial') radioPorts();
    if (r.kind === 'sound') radioSounds(); else { $('cpr-level').style.width = 0; $('cpr-leveltext').textContent = '–'; }
  }
  function onRadio(msg) {
    if (msg.type === 'rlevel') return onLevel(msg.peak);
    $('cpr-status').textContent = 'Radio: ' + msg.text;
    if (radioUp && !msg.ok) downAt = Date.now();
    radioUp = !!msg.ok; radioText = msg.text; foot(); checkNet();
  }

  // ---------------------------------------------------------------- visitor display (its own window, look only)
  // This page hands Python a snapshot; the visitor window reads it. Nothing ever comes back from that window.
  let showing = false, courseSent = null;
  async function sendDisplay() {
    if (!showing) return;
    const key = Routes.key();
    const state = { title: S.settings.cpTitle || (S.route ? S.route.name : 'SAG map'), source: S.activeSrc, theme: S.activeTheme, post: post(), postName: (savedAs(post()) || {}).name || '',
      checkpoints: S.route && EventMode.on() ? Routes.checkpoints().map(c => ({ name: c.name, lon: c.lon, lat: c.lat })) : [],
      sags: Aprs.sags().map((s, i) => ({ id: s.call, name: Aprs.nameOf(s), lon: s.lon, lat: s.lat, color: Reports.COLORS[i % Reports.COLORS.length],
        trail: s.trail, where: whereOnCourse(s), away: post() ? fmtDist(Geo.dist(post(), [s.lon, s.lat])) : '', moving: !!s.mph, t: s.t })) };
    if (key !== courseSent) { state.course = Routes.snapshot(); state.courseKey = key; courseSent = key; }
    if (!(await Bridge.api.display_update(state))) { showing = false; displayUI(); }   // the window was closed
  }
  function displayUI() { $('cp-display').classList.toggle('on', showing); $('cp-display').textContent = showing ? 'Close visitor display' : 'Visitor display'; }
  async function toggleDisplay() {
    if (!Bridge.api.display_open) return toast('The visitor display needs the updated desktop app');
    if (showing) { showing = false; await Bridge.api.display_close(); return displayUI(); }
    showing = true; courseSent = null;
    await Bridge.api.display_reset();
    await sendDisplay();
    const r = await Bridge.api.display_open($('cp-screen').value);
    if (!r.ok) { showing = false; toast('Visitor display: ' + r.error); }
    else if (!r.fullscreen) toast('Only one screen found. Drag the visitor window to another screen and press F11.');
    displayUI();
  }
  async function listScreens() {
    if (!Bridge.api.display_screens) return;
    const list = await Bridge.api.display_screens();
    $('cp-screen').innerHTML = '<option value="">Automatic: the other screen</option>' + list.map(s => `<option value="${s.i}">Screen ${s.i + 1} (${s.w} × ${s.h})${s.main ? ' — this one' : ''}</option>`).join('');
  }

  // ---------------------------------------------------------------- mode switch
  function apply() {
    document.body.classList.toggle('cp', on());
    $('cp-set').classList.toggle('hidden', !on());
    segSet('cpmode', on() ? 'on' : 'off');
    map.resize(); drawPost(); place(false); Assist.apply();
    if (on()) { S.follow = false; $('btn-center').classList.add('hidden'); render(); listScreens(); }
    Bridge.api.keep_awake(on() || S.navigating);
  }
  async function setOn(v) {
    if (v === on()) return;
    if (v && S.navigating) stopNav();
    if (!v && showing) await toggleDisplay();
    S.settings.commandPost = v; saveSettings();
    started = Date.now();
    apply();
    if (v) { setAuto(true); if (events().length) showEvents(true); else place(!post());   // only when turning the mode on
      if (!S.settings.aprsLogin && radio().kind === 'off') toast('Enter your callsign under APRS in Settings, or choose a radio, to see the SAGs'); }
    await radioConnect(); checkNet();
    Aprs.draw(); EventMode.refresh();
  }

  function wire() {
    $('cpmode').querySelectorAll('button').forEach(b => b.onclick = () => setOn(b.dataset.v === 'on'));
    $('cp-post').onclick = () => place(!placing);
    $('pc-here').onclick = () => { const p = Search.picked(); if (p) { Search.clearPick(); setPost([p.lon, p.lat]); } };
    map.on('click', (e) => { if (placing) setPost([e.lngLat.lng, e.lngLat.lat]); });
    window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && (placing || listing)) place(false); });
    $('cp-eventfile').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) openFile(f); };
    $('cp-routefile').onchange = (e) => { const f = [...e.target.files]; e.target.value = ''; newRoute(f); };
    $('cp-events').onclick = () => showEvents(!listing);
    $('cp-auto').onclick = () => setAuto(!autofit);
    $('cp-display').onclick = toggleDisplay;
    $('cp-title').value = S.settings.cpTitle || '';
    $('cp-title').onchange = (e) => { S.settings.cpTitle = e.target.value.trim(); saveSettings(); sendDisplay(); };
    $('cp-quiet').value = quietMin();
    $('cp-quiet').onchange = (e) => { S.settings.cpQuiet = Math.max(2, Math.min(180, +e.target.value || 15)); e.target.value = S.settings.cpQuiet; saveSettings(); render(); };
    $('cp-online').checked = backup();
    $('cp-online').onchange = (e) => { S.settings.cpOnline = e.target.checked; saveSettings(); checkNet(); };
    $('cpr-kind').querySelectorAll('button').forEach(b => b.onclick = () => saveRadio({ kind: b.dataset.v }));
    $('cpr-port').onchange = (e) => saveRadio({ port: e.target.value });
    $('cpr-baud').onchange = (e) => saveRadio({ baud: e.target.value });
    $('cpr-lines').onchange = (e) => saveRadio({ lines: e.target.checked });
    $('cpr-refresh').onclick = radioPorts;
    $('cpr-input').onchange = (e) => saveRadio({ sound: e.target.value });
    $('cpr-srefresh').onclick = radioSounds;
    $('cpr-host').onchange = (e) => saveRadio({ host: e.target.value.trim() || '127.0.0.1' });
    $('cpr-tcpport').onchange = (e) => saveRadio({ tcpPort: +e.target.value || 8001 });
    map.on('dragstart', () => { if (on()) { $('btn-center').classList.add('hidden'); setAuto(false); } });
    Assist.wire(); radioUI(); apply(); radioConnect(); tick();
    setInterval(tick, 1000); setInterval(render, 5000);
  }
  return { on, newRoute, openFile, changed: () => { if (on()) { render(); sendDisplay(); } }, radioOn, post: () => (on() ? post() : null), placing: () => placing || Assist.asking(), closePanels: () => { if (listing) showEvents(false); else place(false); }, quietMs: () => quietMin() * 60e3, wire, render, fit: () => setAuto(true), manualView: () => { if (on()) setAuto(false); }, onRadio, onNet, heardRadio, netOn: () => net };
})();

// APRS (receive only): positions of the other SAG vehicles from the APRS-IS internet feed.
// Python holds the connection (login with passcode -1, which cannot transmit) and pushes positions here.
'use strict';

const Aprs = (() => {
  const st = {};             // call -> station
  let status = { text: 'Off', ok: false }, filterSent = '', ageTimer = null, clickWired = false;
  const STALE = 30 * 60e3, GONE = 3 * 3600e3;

  // "SAG 1=KJ5ABC-9, SAG 2 = W5XYZ-7, KF5*"  ->  [{call:'KJ5ABC-9', label:'SAG 1'}, ...]
  function team() {
    const isCall = (x) => /^[A-Z0-9]{1,3}\d[A-Z0-9]{0,4}(-\d{1,2})?\*?$/i.test(x) || /^[A-Z0-9-]+\*$/i.test(x);
    return (S.settings.aprsCalls || '').split(/[,;\n]+/).map(s => s.trim()).filter(Boolean).map(s => {
      // "SAG 4 aka Mechanic=KJ5ABC-9" is shown as SAG 4 (Mechanic)
      let aka = '';
      s = s.replace(/\s+a\.?k\.?a\.?\s+([^=]+)/i, (_, x) => { aka = x.trim(); return ''; });
      const named = (t) => (aka ? { ...t, label: t.label ? `${t.label} (${aka})` : aka } : t);
      const [a, b] = s.split('=').map(x => (x || '').trim());
      if (b === undefined || !s.includes('=')) return named({ call: s.toUpperCase().replace(/\s/g, ''), label: '' });
      return named(isCall(b) && !isCall(a) ? { call: b.toUpperCase(), label: a } : { call: a.toUpperCase(), label: b });
    }).filter(t => /^[A-Z0-9*-]+$/.test(t.call));
  }
  const wild = (pat, call) => new RegExp('^' + pat.replace(/[-]/g, '\\-').replace(/\*/g, '.*') + '$').test(call);
  function member(call) { for (const t of team()) if (wild(t.call, call) || (!t.call.includes('-') && !t.call.includes('*') && call.split('-')[0] === t.call)) return t; return null; }

  function buildFilter() {
    const parts = [];
    const calls = team().map(t => t.call);
    if (calls.length) parts.push('b/' + calls.join('/'));
    // All APRS: every station APRS-IS hears inside Oklahoma (area filter: a/north/west/south/east)
    // (not when the internet is only filling in for a radio)
    if (allMode() && (S.settings.aprsOn || !CommandPost.radioOn())) parts.push('a/37.1/-103.1/33.6/-94.4');
    return parts.join(' ');
  }
  const allMode = () => ['all', 'near'].includes(S.settings.aprsScope);

  // positions can come from the internet, or (Command Post mode) from a radio
  const netOn = () => !!S.settings.aprsOn || CommandPost.netOn();
  const active = () => netOn() || CommandPost.radioOn();

  async function connect() {
    if (Demo.on()) return setStatus({ text: 'simulated for the demo', ok: true });
    if (!netOn()) { Bridge.api.aprs_stop && Bridge.api.aprs_stop(); setStatus({ text: 'Off', ok: false }); return; }
    if (!Bridge.native) return setStatus({ text: 'APRS needs the desktop app', ok: false });
    const f = buildFilter();
    if (!f) return setStatus({ text: 'Add SAG callsigns, or turn on All APRS', ok: false });
    filterSent = f;
    const r = await Bridge.api.aprs_start(S.settings.aprsLogin || '', f);
    if (r !== 'ok') setStatus({ text: r, ok: false });
    lookupSags();
  }

  // APRS-IS has no history: a station appears only when it next beacons. aprs.fi (free API key)
  // gives each SAG's last known position right away.
  let lookupTimer = null;
  async function lookupSags() {
    clearTimeout(lookupTimer);
    if (!netOn() || !S.settings.aprsfiKey || !Bridge.api.aprs_lookup) return;
    const calls = team().map(t => t.call).filter(c => !c.includes('*'));
    if (calls.length) {
      const r = await Bridge.api.aprs_lookup(S.settings.aprsfiKey, calls);
      if (r.ok) { for (const m of r.items) if (!st[m.call] || st[m.call].t < m.t) apply(m); drawSoon(); $('aprsfi-status').textContent = `aprs.fi: ${r.items.length} of ${calls.length} SAGs found`; }
      else $('aprsfi-status').textContent = 'aprs.fi: ' + r.error;
    }
    lookupTimer = setTimeout(lookupSags, 3 * 60e3);
  }

  // zoom the map out to show every station heard
  function fitStations() {
    const list = Object.values(st).filter(s => shown(s));
    if (!list.length) return toast(status.ok ? 'No stations heard yet — positions arrive as stations beacon (usually every 10–30 min).' : 'APRS: ' + status.text);
    const b = new maplibregl.LngLatBounds(); list.forEach(s => b.extend([s.lon, s.lat]));
    if (S.lastFix) b.extend([S.lastFix.lon, S.lastFix.lat]);
    S.follow = false; $('btn-center').classList.remove('hidden');
    map.fitBounds(b, { padding: 80, maxZoom: 13, pitch: 0, bearing: 0, duration: 800 });
  }
  // the course changed: widen/move the area filter
  function routeChanged() { if (netOn() && buildFilter() !== filterSent) connect(); }

  // Connected but nothing heard yet (a new install, say): explain the empty map, until the first station appears
  function note() {
    const none = new Set(), empty = netOn() && status.ok && !Demo.on() && !Object.values(st).some(s => shown(s, none))
      && (CommandPost.on() || $('sag-panel').classList.contains('hidden'));   // the open SAG list says it itself
    $('aprs-note').classList.toggle('hidden', !empty);
    if (empty) $('aprs-note').textContent = `APRS is connected. ${allMode() ? 'Stations' : 'SAGs'} appear as they transmit, which can take 10 to 30 minutes.`;
  }
  function setStatus(s) {
    status = s; CommandPost.onNet(s); note();
    $('aprs-status').textContent = 'Status: ' + s.text;
    const chip = $('chip-aprs');
    chip.classList.toggle('hidden', !active());
    const list = map ? Object.values(st).filter(x => shown(x)) : [];
    const bounds = map && map.getBounds();
    const inView = bounds ? list.filter(x => bounds.contains([x.lon, x.lat])).length : 0;
    chip.textContent = s.ok || list.length ? `APRS: ${list.length} heard · ${inView} on screen` : 'APRS: ' + (netOn() ? 'connecting…' : CommandPost.radioOn() ? 'radio' : 'off');
    chip.title = 'Click to zoom out to all APRS stations';
    chip.className = 'chip ' + (active() ? (s.ok || (CommandPost.radioOn() && list.length) ? 'ok' : 'warn') : 'hidden');
  }

  // ---------------------------------------------------------------- packets from Python
  // Python sends one batch a second; redraw at most every 2 s so hundreds of stations stay smooth
  let drawTimer = null, lastDraw = 0;
  function drawSoon() {
    if (drawTimer) return;
    const wait = Math.max(0, 2000 - (Date.now() - lastDraw));
    drawTimer = setTimeout(() => { drawTimer = null; lastDraw = Date.now(); draw(); setStatus(status); }, wait);
  }
  function onAprs(msg) {
    if (msg.type === 'status') return setStatus(msg);
    if (msg.type === 'rstatus' || msg.type === 'rlevel') return CommandPost.onRadio(msg);
    if (msg.type === 'rheard') return CommandPost.heardRadio(msg.call);
    if (msg.type === 'batch') { for (const m of msg.items) { if (m.via === 'radio') CommandPost.heardRadio(m.call); apply(m); } drawSoon(); return; }
    if (msg.type === 'kill') { delete st[msg.call]; drawSoon(); return; }
    if (msg.type === 'pos') { apply(msg); drawSoon(); }
  }
  function apply(msg) {
    if (msg.type === 'kill') { delete st[msg.call]; return; }
    const s = st[msg.call] || (st[msg.call] = { call: msg.call, trail: [] });
    const p = [msg.lon, msg.lat];
    const last = s.trail[s.trail.length - 1];
    s.still = !!last && Geo.dist(last, p) <= 15 && msg.mph == null;   // same spot twice, no speed sent = parked
    if (!last || Geo.dist(last, p) > 15) s.trail.push(p);
    if (s.trail.length > 40) s.trail.shift();
    Object.assign(s, { lat: msg.lat, lon: msg.lon, course: msg.course, mph: msg.mph, sym: msg.sym, comment: msg.comment, t: msg.t, object: msg.object, via: msg.via });
    s.team = member(msg.call) || (msg.from && member(msg.from));
    // saved for mileage reports (but not objects a SAG merely placed on the map)
    if (member(msg.call) || (s.team && !msg.object)) Reports.onStation(msg.call, nameOf(s), msg);
  }

  // ---------------------------------------------------------------- APRS symbols (same icon set as aprs.fi)
  // Each station's symbol ("/>" car, "/k" truck, "/-" house...) becomes a map image on first use.
  // Alternate-table symbols with an overlay letter/number ("S#") get that character drawn on top.
  let sheets = null;
  function loadSheets() {
    if (!sheets) sheets = Promise.all((window.APRS_SHEETS || []).map(src => new Promise(res => {
      const im = new Image(); im.onload = () => res(im); im.onerror = () => res(null); im.src = src;
    })));
    return sheets;
  }
  const symId = (sym) => 'aprs:' + (sym && sym.length >= 2 ? sym.slice(0, 2) : '/.');
  const making = new Set();
  async function makeIcon(id) {
    if (making.has(id)) return;
    making.add(id);
    try {
      const [table, code] = id.slice(5);
      const sh = await loadSheets();
      const cv = document.createElement('canvas'); cv.width = cv.height = 48;
      const g = cv.getContext('2d');
      const cell = (im, ch) => {
        const n = ch.charCodeAt(0) - 33;
        if (!im || n < 0 || n > 95) return false;
        g.drawImage(im, (n % 16) * 48, Math.floor(n / 16) * 48, 48, 48, 0, 0, 48, 48); return true;
      };
      const primary = table === '/';
      if (!cell(sh[primary ? 0 : 1], code)) cell(sh[0], '.');
      if (!primary && table !== '\\' && /[0-9A-Z]/.test(table)) cell(sh[2], table);
      if (map && !map.hasImage(id)) map.addImage(id, g.getImageData(0, 0, 48, 48), { pixelRatio: 2 });
    } finally { making.delete(id); }
  }
  let imgWired = false;
  function wireImages() {
    if (imgWired) return; imgWired = true;
    map.on('styleimagemissing', (e) => { if (e.id && e.id.startsWith('aprs:')) makeIcon(e.id); });
  }

  // ---------------------------------------------------------------- map
  function addLayers() {
    wireImages();
    const empty = { type: 'FeatureCollection', features: [] };
    for (const id of ['aprs', 'aprs-trails']) if (!map.getSource(id)) map.addSource(id, { type: 'geojson', data: empty });
    const font = S.activeSrc === 'offline' ? ['Noto Sans Medium'] : ['Noto Sans Bold'];
    const add = (l) => { if (!map.getLayer(l.id)) map.addLayer(l); };
    add({ id: 'aprs-trails', type: 'line', source: 'aprs-trails', paint: { 'line-color': ['case', ['get', 'team'], '#c084fc', '#8ab4d8'], 'line-width': 3, 'line-opacity': ['case', ['get', 'stale'], 0.25, 0.6], 'line-dasharray': [1, 1.5] } });
    // SAGs get a purple ring behind their APRS symbol so they stand out from everyone else
    add({ id: 'aprs-ring', type: 'circle', source: 'aprs', filter: ['get', 'team'], paint: {
      'circle-radius': 19, 'circle-color': '#a855f7', 'circle-opacity': ['case', ['get', 'stale'], 0.15, 0.35],
      'circle-stroke-color': '#c084fc', 'circle-stroke-width': 3, 'circle-stroke-opacity': ['case', ['get', 'stale'], 0.35, 1] } });
    add({ id: 'aprs-icon', type: 'symbol', source: 'aprs', layout: {
      'icon-image': ['get', 'icon'], 'icon-size': ['case', ['get', 'team'], 1.25, 1], 'icon-allow-overlap': true, 'icon-ignore-placement': true,
      'symbol-sort-key': ['case', ['get', 'team'], 1, 0] },
      paint: { 'icon-opacity': ['case', ['get', 'stale'], 0.45, 1] } });
    add({ id: 'aprs-label', type: 'symbol', source: 'aprs', layout: {
      'text-field': ['get', 'label'], 'text-size': ['case', ['get', 'team'], 15, 12], 'text-font': font, 'text-offset': ['case', ['get', 'team'], ['literal', [0, 1.5]], ['literal', [0, 1.2]]], 'text-anchor': 'top',
      'symbol-sort-key': ['case', ['get', 'team'], 0, 1] },
      paint: { 'text-color': ['case', ['get', 'team'], '#e9d5ff', '#cfe3f5'], 'text-halo-color': '#000', 'text-halo-width': 2, 'text-opacity': ['case', ['get', 'stale'], 0.5, 1] } });
    // tap a station for details (handlers survive style changes, so add them once)
    if (!clickWired) {
      clickWired = true;
      map.on('click', 'aprs-icon', (e) => { const f = e.features[0]; if (f && !CommandPost.placing()) showStation(f.properties.call); });
      map.on('mouseenter', 'aprs-icon', () => map.getCanvas().style.cursor = 'pointer');
      map.on('mouseleave', 'aprs-icon', () => map.getCanvas().style.cursor = '');
    }
    draw();
  }

  const age = (t) => { const m = Math.round((Date.now() - t) / 60e3); return m < 1 ? 'now' : m < 60 ? m + 'm' : Math.floor(m / 60) + 'h' + (m % 60 ? m % 60 : ''); };
  const nameOf = (s) => (s.team && s.team.label ? s.team.label : s.call);

  // ---------------------------------------------------------------- monitor filter (which stations to show)
  const hiddenSet = () => new Set((S.settings.aprsHidden || []).map(c => c.toUpperCase()));
  const shown = (s, hid = hiddenSet()) => !hid.has(s.call.toUpperCase()) && (s.team || allMode() || !team().length);
  // where distances are measured from: our GPS, else the map center
  const here = () => CommandPost.post() || (S.lastFix ? [S.lastFix.lon, S.lastFix.lat] : [map.getCenter().lng, map.getCenter().lat]);
  const byDistance = (list) => { const h = here(); return list.map(s => ({ s, d: Geo.dist(h, [s.lon, s.lat]) })).sort((a, b) => a.d - b.d).map(x => x.s); };
  function setHidden(call, hide) {
    const h = hiddenSet(); call = call.toUpperCase();
    if (hide) h.add(call); else h.delete(call);
    S.settings.aprsHidden = [...h]; saveSettings(); draw(); renderPanel(true);
  }
  function addToTeam(call) {
    const cur = (S.settings.aprsCalls || '').trim();
    S.settings.aprsCalls = (cur ? cur + ', ' : '') + call;
    $('aprs-calls').value = S.settings.aprsCalls; saveSettings();
    for (const s of Object.values(st)) s.team = member(s.call);
    setHidden(call, false); connect();
  }

  function draw() {
    if (!map || !map.getSource('aprs')) return;
    const now = Date.now();
    for (const k of Object.keys(st)) if (now - st[k].t > GONE) delete st[k];
    const hid = hiddenSet();
    const list = Object.values(st).filter(s => shown(s, hid));
    // build any symbols not on the map yet, then draw again with them
    const need = [...new Set(list.map(s => symId(s.sym)))].filter(id => !map.hasImage(id));
    if (need.length) Promise.all(need.map(makeIcon)).then(() => { if (need.some(id => map.hasImage(id))) draw(); });
    map.getSource('aprs').setData({ type: 'FeatureCollection', features: list.map(s => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
      properties: { call: s.call, icon: symId(s.sym), team: !!s.team, stale: now - s.t > STALE, label: `${nameOf(s)}${s.team && s.team.label ? ' (' + s.call + ')' : ''} · ${age(s.t)}` } })) });
    // trails: SAGs always; with All APRS on, only moving stations (keeps the map readable)
    map.getSource('aprs-trails').setData({ type: 'FeatureCollection', features: list.filter(s => s.trail.length > 1 && (s.team || !allMode() || s.mph)).map(s => ({ type: 'Feature',
      geometry: { type: 'LineString', coordinates: s.trail }, properties: { team: !!s.team, stale: now - s.t > STALE } })) });
    renderPanel(); CommandPost.render();
  }

  // ---------------------------------------------------------------- SAG panel
  function rel(s) {
    // position on the course, and how far ahead/behind us along the course (in the direction we're driving)
    if (!EventMode.on()) return null;
    const c = Routes.spot([s.lon, s.lat]);
    if (!c || c.off > 400) return c ? { off: c.off } : null;
    const me = EventMode.myCourse();
    const other = c.r && S.route && c.r.id !== S.route.id, out = { mile: c.along / MI, on: Routes.multi() && c.r ? c.r.name : '' };
    if (me != null && !other) { const d = (c.along - me) * EventMode.dir(); out.ahead = d; }
    return out;
  }
  let filtering = false;
  function renderFilter(box) {
    // every SAG on the list (heard or not) + other stations heard recently, each with a checkbox
    const now = Date.now(), hid = hiddenSet(), rows = [];
    const seen = new Set();
    for (const t of team()) {
      const heard = Object.values(st).filter(s => s.team === t || (s.team && s.team.call === t.call));
      if (heard.length) for (const s of heard) { seen.add(s.call); rows.push({ call: s.call, name: nameOf(s), sub: (t.label ? s.call + ' · ' : '') + 'heard ' + age(s.t), team: true }); }
      else rows.push({ call: t.call, name: t.label || t.call, sub: (t.label ? t.call + ' · ' : '') + 'not heard yet', team: true, pattern: t.call.includes('*') });
    }
    const others = byDistance(Object.values(st).filter(s => !s.team && !seen.has(s.call))).slice(0, 25);
    box.innerHTML = `<div class="hint fhint">Tick the stations to monitor. Unticked ones are hidden from the map, this list and "where are the SAGs".</div>` +
      rows.map(r => `<label class="frow"><input type="checkbox" data-call="${esc(r.call)}" ${hid.has(r.call.toUpperCase()) ? '' : 'checked'}><span><b>${esc(r.name)}</b><br><span class="hint">${esc(r.sub)}</span></span></label>`).join('') +
      (others.length ? `<div class="hint fhint">Other stations heard (nearest first) — tick to add as a SAG:</div>` +
        others.map(s => `<label class="frow"><input type="checkbox" data-add="${esc(s.call)}"><span><b>${esc(s.call)}</b><br><span class="hint">heard ${age(s.t)}${s.comment ? ' · ' + esc(s.comment.slice(0, 40)) : ''}</span></span></label>`).join('') : '') +
      `<div class="row" style="padding:0 10px"><button class="btn" id="f-all">Show all</button><button class="btn" id="f-none">Hide all</button><button class="btn" id="f-done" style="margin-left:auto">Done</button></div>`;
    box.querySelectorAll('input[data-call]').forEach(cb => cb.onchange = () => setHidden(cb.dataset.call, !cb.checked));
    box.querySelectorAll('input[data-add]').forEach(cb => cb.onchange = () => { if (cb.checked) addToTeam(cb.dataset.add); });
    $('f-all').onclick = () => { S.settings.aprsHidden = []; saveSettings(); draw(); renderPanel(true); };
    $('f-none').onclick = () => { S.settings.aprsHidden = rows.map(r => r.call.toUpperCase()); saveSettings(); draw(); renderPanel(true); };
    $('f-done').onclick = () => { filtering = false; renderPanel(); };
  }

  function renderPanel(force) {
    const box = $('sag-list'); if (!box) return;
    const now = Date.now();
    $('sag-panel').classList.toggle('hidden', !active() || !S.settings.sagPanel);
    $('btn-sags').classList.toggle('hidden', !active());
    note();
    $('sag-filter').classList.toggle('on', filtering);
    const nHidden = (S.settings.aprsHidden || []).length;
    $('sag-filter').textContent = nHidden ? `Filter (${nHidden} hidden)` : 'Filter';
    const all = allMode();
    const hid = hiddenSet();
    const allOthers = all ? Object.values(st).filter(s => !s.team && shown(s, hid)) : [];
    $('sag-all').classList.toggle('on', all);
    $('sag-title').textContent = all ? `📡 All APRS (${allOthers.length + Object.values(st).filter(s => s.team).length})` : '📡 SAGs';
    if (filtering) { if (force) renderFilter(box); return; }
    const sags = Object.values(st).filter(s => s.team && shown(s, hid)).sort((a, b) => nameOf(a).localeCompare(nameOf(b), undefined, { numeric: true }));
    // "All APRS": every other station heard in Oklahoma, nearest first (the map shows them all; the list shows the closest 60)
    const others = byDistance(allOthers).slice(0, 60);
    if (!sags.length && !others.length) {
      box.innerHTML = `<div class="hint">${all ? 'No stations heard yet in Oklahoma (they appear as they transmit, which can take 10 to 30 minutes).' : !team().length ? 'Add SAG callsigns in Settings → APRS, or press All APRS.' : nHidden ? 'No monitored SAGs heard yet. Press Filter to choose which to show.' : 'No SAGs heard yet. They appear as they transmit, which can take 10 to 30 minutes.'}</div>`;
      return;
    }
    const more = allOthers.length > others.length ? `<div class="hint" style="padding:6px 14px">Nearest ${others.length} of ${allOthers.length} stations listed — all are on the map.</div>` : '';
    box.innerHTML = [...sags, ...others].map(s => {
      const r = rel(s);
      let where = '';
      if (r && r.mile != null) where = `mile ${r.mile.toFixed(1)}` + (r.ahead != null ? ` · ${fmtDist(Math.abs(r.ahead))} ${r.ahead >= 0 ? 'ahead' : 'behind'}` : '');
      else if (r && r.off != null) where = `${fmtDist(r.off)} off course`;
      if (!where || (!s.team && !(r && r.mile != null))) { const h = here(); where = `${fmtDist(Geo.dist(h, [s.lon, s.lat]))} ${Geo.compass(Geo.bearing(h, [s.lon, s.lat]))}${CommandPost.post() || S.lastFix ? '' : ' of map center'}`; }
      const moving = s.mph ? ` · ${s.mph} mph` : '';
      const note = !s.team && s.comment ? `<div class="sag-c">${esc(s.comment.slice(0, 50))}</div>` : '';
      return `<div class="sag ${now - s.t > STALE ? 'stale' : ''} ${s.team ? '' : 'other'}" data-call="${esc(s.call)}"><div class="sag-n">${esc(nameOf(s))}</div><div class="sag-t">${age(s.t)}</div><div class="sag-w">${where}${moving}</div>${note}</div>`;
    }).join('') + more;
    box.querySelectorAll('.sag').forEach(el => el.onclick = () => showStation(el.dataset.call));
  }
  function showStation(call) {
    const s = st[call]; if (!s) return;
    S.follow = false; $('btn-center').classList.remove('hidden');
    map.flyTo({ center: [s.lon, s.lat], zoom: Math.max(map.getZoom(), 14), duration: 800 });
    const r = rel(s);
    toast(`${nameOf(s)}${s.team && s.team.label ? ' (' + s.call + ')' : ''} · heard ${age(s.t)} ago${s.mph ? ' · ' + s.mph + ' mph' : ''}${r && r.mile != null ? ' · course mile ' + r.mile.toFixed(1) : ''}${s.comment ? ' · ' + s.comment : ''}`);
  }

  // spoken summary: "Where are the SAGs?" / "Where is SAG 2?"
  function sayWhere(q) {
    const sags = Object.values(st).filter(s => s.team && shown(s) && Date.now() - s.t < GONE);
    if (!active()) return Voice.say('APRS is turned off.', true, true);
    let list = sags;
    if (q) {
      const n = q.toLowerCase().replace(/\s+/g, ' ').trim();
      const nn = n.replace(/[\s-]/g, '');
      list = sags.filter(s => nameOf(s).toLowerCase().replace(/[\s-]/g, '').includes(nn) || s.call.toLowerCase().replace(/-/g, '').includes(nn));
      if (!list.length) return Voice.say(`I haven't heard ${q}.`, true, true);
    }
    if (!list.length) return Voice.say('No SAG positions heard yet.', true, true);
    const parts = list.map(s => {
      const r = rel(s), who = nameOf(s).replace(/-/g, ' ');
      const ago = Math.round((Date.now() - s.t) / 60e3);
      let w;
      if (r && r.mile != null) w = `mile ${r.mile.toFixed(1)}` + (r.ahead != null ? `, ${fmtDist(Math.abs(r.ahead), true)} ${r.ahead >= 0 ? 'ahead' : 'behind'}` : '');
      else if (CommandPost.post() || S.lastFix) w = `${fmtDist(Geo.dist(here(), [s.lon, s.lat]), true)} ${Geo.compass(Geo.bearing(here(), [s.lon, s.lat]))}`;
      else w = 'position known';
      return `${who}, ${w}${ago >= 2 ? `, ${ago} minutes ago` : ''}`;
    });
    Voice.say(parts.join('. ') + '.', true, true);
  }

  function wire() {
    window.OKNav.onAprs = onAprs;
    segSet('aprs-on', S.settings.aprsOn ? 'on' : 'off');
    segSet('aprs-scope', allMode() ? 'all' : 'team');
    $('aprs-login').value = S.settings.aprsLogin || '';
    $('aprs-calls').value = S.settings.aprsCalls || '';
    $('aprs-on').querySelectorAll('button').forEach(b => b.onclick = () => { S.settings.aprsOn = b.dataset.v === 'on'; if (S.settings.aprsOn && S.settings.sagPanel == null) S.settings.sagPanel = true; segSet('aprs-on', b.dataset.v); saveSettings(); connect(); draw(); });
    $('aprs-scope').querySelectorAll('button').forEach(b => b.onclick = () => { S.settings.aprsScope = b.dataset.v; segSet('aprs-scope', b.dataset.v); saveSettings(); connect(); });
    $('aprs-login').onchange = (e) => { S.settings.aprsLogin = e.target.value.trim().toUpperCase(); e.target.value = S.settings.aprsLogin; saveSettings(); connect(); };
    $('aprs-calls').onchange = (e) => { S.settings.aprsCalls = e.target.value; saveSettings(); for (const s of Object.values(st)) s.team = member(s.call); connect(); draw(); };
    $('btn-sags').onclick = () => { S.settings.sagPanel = !S.settings.sagPanel; saveSettings(); renderPanel(); };
    $('sag-filter').onclick = () => { filtering = !filtering; renderPanel(true); };
    $('sag-all').onclick = () => {
      S.settings.aprsScope = allMode() ? 'team' : 'all';
      segSet('aprs-scope', S.settings.aprsScope); saveSettings(); connect(); draw(); renderPanel(true);
    };
    $('sag-close').onclick = () => { S.settings.sagPanel = false; saveSettings(); renderPanel(); };
    $('chip-aprs').onclick = fitStations;
    $('aprsfi-key').value = S.settings.aprsfiKey || '';
    $('aprsfi-key').onchange = (e) => { S.settings.aprsfiKey = e.target.value.trim(); saveSettings(); lookupSags(); };
    map.on('moveend', () => setStatus(status));
    clearInterval(ageTimer); ageTimer = setInterval(draw, 30e3);
    setStatus(status); renderPanel();
    // stations heard in the last 3 hours (saved by the app), so the map isn't empty at startup
    if (Bridge.api.aprs_cached && active()) Bridge.api.aprs_cached().then(items => { for (const m of items || []) apply(m); drawSoon(); });
    connect();
  }

  // settings were swapped for another event's: show them and reconnect
  function reload() {
    segSet('aprs-on', S.settings.aprsOn ? 'on' : 'off'); segSet('aprs-scope', allMode() ? 'all' : 'team');
    $('aprs-calls').value = S.settings.aprsCalls || '';
    for (const s of Object.values(st)) s.team = member(s.call);
    draw(); return connect();
  }

  // for the Command Post board
  const byName = (a, b) => nameOf(a).localeCompare(nameOf(b), undefined, { numeric: true });
  const sags = () => { const hid = hiddenSet(); return Object.values(st).filter(s => s.team && shown(s, hid)).sort(byName); };
  const missing = () => { const hid = hiddenSet(), heard = Object.values(st); return team().filter(t => !hid.has(t.call) && !heard.some(s => s.team && s.team.call === t.call)); };

  return { wire, reload, active, sags, missing, team, hasTeam: () => team().length > 0, nameOf, age, rel, showStation, addLayers, draw, renderPanel, routeChanged, sayWhere, connect, count: () => Object.keys(st).length };
})();

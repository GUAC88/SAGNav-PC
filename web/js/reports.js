// SAG mileage + driven-route reports.
// Every position of a SAG on the APRS list (and this vehicle's own GPS) is saved to a file per day.
// Miles are measured from position to position, so a SAG that beacons rarely reads a little low.
'use strict';

const Reports = (() => {
  const ME = 'ME';                       // id used for this vehicle's own GPS
  const STEP = 30;                       // metres: smaller moves are GPS jitter while parked
  const GAP_T = 10 * 60e3, GAP_D = MI;   // silent this long AND moved this far = we don't know the road taken
  const COLORS = ['#d62728', '#1f5fd6', '#178a3a', '#8e3fc9', '#d96a00', '#008b99', '#c2187a', '#6b4a1f', '#4a4f57', '#7a8a00'];
  const pad = (n) => String(n).padStart(2, '0');
  const dayOf = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const hm = (t) => { const d = new Date(t); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };

  // ---------------------------------------------------------------- mileage
  // Feed positions in time order. Gives miles, the driven line, and the stretches with no data.
  function meter() {
    const m = { call: '', name: '', miles: 0, gapMiles: 0, segs: [], gaps: [], times: [], first: null, last: null, n: 0 };
    let anchor = null, lastT = 0, pend = null;
    const tooFar = (d, dt) => d > 55 * Math.max(dt, 0) / 1000 + 800;   // ~120 mph, plus slack for late packets
    const begin = (p) => { m.segs.push([[p.o, p.a]]); m.times.push([p.t]); anchor = p; };
    const heard = (p) => { m.n++; m.last = lastT = p.t; };
    m.add = (p) => {
      if (p.t <= lastT) return;          // older than what we have, or the same report again
      m.name = p.n || m.name; m.call = p.c;
      if (!anchor) { begin(p); m.first = p.t; heard(p); return; }
      const d = Geo.dist([anchor.o, anchor.a], [p.o, p.a]), dt = p.t - lastT;
      if (tooFar(d, dt)) {
        // One wild position is ignored. Two that agree mean the SAG really is there: start a new line, count nothing.
        if (pend && !tooFar(Geo.dist([pend.o, pend.a], [p.o, p.a]), p.t - pend.t)) { begin(p); pend = null; heard(p); }
        else pend = p;
        return;
      }
      pend = null;
      heard(p);
      if (d < STEP) return;
      if (dt > GAP_T && d > GAP_D) { m.gaps.push([[anchor.o, anchor.a], [p.o, p.a]]); m.gapMiles += d / MI; begin(p); }
      else { m.miles += d / MI; m.segs[m.segs.length - 1].push([p.o, p.a]); m.times[m.times.length - 1].push(p.t); anchor = p; }
    };
    m.total = () => m.miles + m.gapMiles;
    m.end = () => (anchor ? [anchor.o, anchor.a] : null);
    return m;
  }
  function measure(points) {
    const by = {};
    for (const p of [...points].sort((a, b) => a.t - b.t)) (by[p.c] || (by[p.c] = meter())).add(p);
    const out = Object.values(by).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    out.forEach((m, i) => { m.color = COLORS[i % COLORS.length]; });
    return out;
  }

  // ---------------------------------------------------------------- recording
  let queue = [], timer = null, today = {}, todayKey = '', lastMe = null;
  function checkDay() { const k = dayOf(Date.now()); if (k !== todayKey) { todayKey = k; today = {}; } }

  function record(p) {
    if (!Bridge.api.track_add) return;
    queue.push(p);
    checkDay();
    if (dayOf(p.t) === todayKey) (today[p.c] || (today[p.c] = meter())).add(p);
    if (!timer) timer = setTimeout(flush, 3000);
  }
  async function flush() {
    clearTimeout(timer); timer = null;
    if (!queue.length) return;
    const send = queue; queue = [];
    try { await Bridge.api.track_add(send); }
    catch (e) { console.error(e); queue = send.concat(queue); timer = setTimeout(flush, 15000); }
  }
  // a SAG position from APRS (called by aprs.js)
  const onStation = (call, name, m) => record({ c: call, n: name, t: Math.round(m.t), a: m.lat, o: m.lon });
  // this vehicle's own GPS (never the simulator)
  function onFix(fix) {
    if (fix.sim || S.settings.trackMe === false || CommandPost.on()) return;
    const p = [fix.lon, fix.lat];
    if (lastMe && (!fix.moving || Geo.dist(lastMe, p) < STEP)) return;
    lastMe = p;
    record({ c: ME, n: S.settings.trackName || 'This vehicle', t: Math.round(fix.t), a: +fix.lat.toFixed(6), o: +fix.lon.toFixed(6) });
  }
  const milesToday = (call) => { checkDay(); return today[call] ? today[call].total() : null; };

  // ---------------------------------------------------------------- drawing (main map and report maps)
  let shownTracks = [];
  const FC = (features) => ({ type: 'FeatureCollection', features });
  function trackData(list) {
    const f = [];
    list.forEach((m, i) => {
      // SAGs on the same road are drawn side by side instead of on top of each other
      const off = (i - (list.length - 1) / 2) * 3;
      const line = (c, gap) => f.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: c }, properties: { color: m.color, off, gap } });
      for (const s of m.segs) if (s.length > 1) line(s, false);
      for (const s of m.gaps) line(s, true);
    });
    return FC(f);
  }
  function endData(list, detail) {
    const f = [];
    for (const m of list) {
      const pt = (c, label) => f.push({ type: 'Feature', geometry: { type: 'Point', coordinates: c }, properties: { color: m.color, label } });
      if (detail) pt(m.segs[0][0], 'Start');
      if (m.end()) pt(m.end(), detail ? 'End' : m.name);
    }
    return FC(f);
  }
  function addTrackLayers(mp, font) {
    for (const id of ['trk-course', 'trk', 'trk-ends']) if (!mp.getSource(id)) mp.addSource(id, { type: 'geojson', data: FC([]) });
    const add = (l) => { if (!mp.getLayer(l.id)) mp.addLayer(l); };
    const round = { 'line-cap': 'round', 'line-join': 'round' };
    add({ id: 'trk-course', type: 'line', source: 'trk-course', layout: round, paint: { 'line-color': '#111', 'line-opacity': 0.28, 'line-width': 12 } });
    add({ id: 'trk-case', type: 'line', source: 'trk', filter: ['!', ['get', 'gap']], layout: round, paint: { 'line-color': '#fff', 'line-width': 6, 'line-offset': ['get', 'off'] } });
    add({ id: 'trk-line', type: 'line', source: 'trk', filter: ['!', ['get', 'gap']], layout: round, paint: { 'line-color': ['get', 'color'], 'line-width': 3.5, 'line-offset': ['get', 'off'] } });
    add({ id: 'trk-gap', type: 'line', source: 'trk', filter: ['get', 'gap'], paint: { 'line-color': ['get', 'color'], 'line-width': 2.5, 'line-dasharray': [2, 2] } });
    add({ id: 'trk-end', type: 'circle', source: 'trk-ends', paint: { 'circle-radius': 6, 'circle-color': ['get', 'color'], 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } });
    add({ id: 'trk-end-lbl', type: 'symbol', source: 'trk-ends', layout: { 'text-field': ['get', 'label'], 'text-size': 15, 'text-font': font,
      'text-variable-anchor': ['top', 'bottom', 'left', 'right'], 'text-radial-offset': 0.8 }, paint: { 'text-color': ['get', 'color'], 'text-halo-color': '#fff', 'text-halo-width': 2 } });
  }
  function addLayers() { addTrackLayers(map, S.activeSrc === 'offline' ? ['Noto Sans Medium'] : ['Noto Sans Bold']); drawShown(); }
  function drawShown() {
    if (!map || !map.getSource('trk')) return;
    map.getSource('trk').setData(trackData(shownTracks));
    map.getSource('trk-ends').setData(endData(shownTracks, false));
  }
  function boundsOf(list) {
    const b = new maplibregl.LngLatBounds();
    for (const m of list) for (const s of [...m.segs, ...m.gaps]) for (const c of s) b.extend(c);
    return b.isEmpty() ? null : b;
  }

  // Pictures for the report: a second, off-screen map in the light style
  async function pictures(views) {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;left:-5000px;top:0;width:1100px;height:720px';
    document.body.appendChild(box);
    const make = (offline) => new Promise((res, rej) => {
      const m = new maplibregl.Map({ container: box, style: offline ? offlineStyle('light') : ONLINE_STYLES.day, center: [-97.5, 35.5], zoom: 6,
        interactive: false, attributionControl: false, fadeDuration: 0, pixelRatio: 1.5, canvasContextAttributes: { preserveDrawingBuffer: true } });
      const t = setInterval(() => { if (document.hidden) return; clearInterval(t); m.remove(); rej(new Error('the map did not load')); }, 15000);   // a hidden window doesn't draw: wait for it
      m.once('style.load', () => { clearInterval(t); addTrackLayers(m, offline ? ['Noto Sans Medium'] : ['Noto Sans Bold']); res(m); });
    });
    let mp, offline = S.offline.available && (S.activeSrc === 'offline' || !(await checkOnline()));
    try {
      try { mp = await make(offline); }
      catch (e) { if (offline || !S.offline.available) throw e; offline = true; mp = await make(true); }
      const out = [];
      for (const v of views) {
        mp.getSource('trk-course').setData(v.course ? FC(v.course.flatMap(c => lineFC(c).features)) : FC([]));
        mp.getSource('trk').setData(trackData(v.list));
        mp.getSource('trk-ends').setData(endData(v.list, v.list.length === 1));
        mp.fitBounds(v.bounds, { padding: 70, maxZoom: 15, duration: 0 });
        await new Promise((res) => { const t = setInterval(() => { if (document.hidden) return; clearInterval(t); res(); }, 20000); mp.once('idle', () => { clearInterval(t); res(); }); mp.triggerRepaint(); });
        out.push(mp.getCanvas().toDataURL('image/jpeg', 0.88));
      }
      return { images: out, credit: 'Map © OpenStreetMap contributors · ' + (offline ? 'Protomaps' : 'OpenFreeMap © OpenMapTiles') };
    } finally { if (mp) mp.remove(); box.remove(); }
  }

  // ---------------------------------------------------------------- report files
  const fmtT = (t, withDay) => new Date(t).toLocaleString([], { ...(withDay ? { month: 'short', day: 'numeric' } : {}), hour: 'numeric', minute: '2-digit' });
  const mi1 = (x) => x.toFixed(1);
  const idOf = (m) => (m.call === ME || m.call.startsWith(ME + '@') ? 'own GPS' : m.call);
  const estimated = (m) => m.gapMiles >= 0.05;

  // the frame every printed report shares
  const page = (title, rng, body) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><style>
body{font:15px/1.45 "Segoe UI",system-ui,sans-serif;color:#16191d;background:#fff;max-width:1000px;margin:0 auto;padding:28px}
h1{font-size:28px;margin:0 0 2px}h2{font-size:21px;margin:0 0 2px}h2 small{color:#5a6470;font-weight:400}p{margin:4px 0 12px}
table{border-collapse:collapse;width:100%;margin:16px 0}th,td{text-align:left;padding:7px 10px;border-bottom:1px solid #d8dde3}th{font-size:13px;color:#5a6470}
tfoot td{font-weight:700;border-bottom:0}.r{text-align:right;font-variant-numeric:tabular-nums}i{display:inline-block;width:14px;height:14px;border-radius:3px;margin-right:8px;vertical-align:-2px}
img{width:100%;border:1px solid #d8dde3}.note{color:#5a6470;font-size:13px}section{margin-top:34px;break-before:page;break-inside:avoid}
button{font:inherit;padding:8px 16px;float:right;cursor:pointer}*{print-color-adjust:exact;-webkit-print-color-adjust:exact}@media print{button{display:none}body{padding:0;max-width:none}}</style></head><body>
<button onclick="print()">Print / save as PDF</button><h1>${esc(title)}</h1><p>${fmtT(rng[0], true)} to ${fmtT(rng[1], true)}</p>
${body}<p class="note">Made with SAG NAV, created by KJ5JDO</p></body></html>`;

  function htmlReport(title, rng, list, opts, pics) {
    const multi = dayOf(rng[0]) !== dayOf(rng[1]), anyGap = list.some(estimated);
    const sum = list.reduce((s, m) => s + m.total(), 0);
    const imgs = [...pics.images];
    const picture = (alt) => `<img src="${imgs.shift()}" alt="${esc(alt)}"><p class="note">${esc(pics.credit)}</p>`;
    const rows = list.map(m => `<tr><td><i style="background:${m.color}"></i>${esc(m.name)}</td><td>${esc(idOf(m))}</td><td class="r"><b>${mi1(m.total())}</b></td>${anyGap ? `<td class="r">${mi1(m.gapMiles)}</td>` : ''}<td>${fmtT(m.first, multi)}</td><td>${fmtT(m.last, multi)}</td><td class="r">${m.n}</td></tr>`).join('');
    const overview = opts.overview ? picture('Map of every route driven') : '';
    const each = opts.each ? list.map(m => `<section><h2><i style="background:${m.color}"></i>${esc(m.name)} <small>${esc(idOf(m))}</small></h2>
      <p><b>${mi1(m.total())} miles</b> · ${fmtT(m.first, multi)} to ${fmtT(m.last, multi)}${estimated(m) ? ` · ${mi1(m.gapMiles)} mi estimated (dashed)` : ''}</p>${m.pic ? picture('Route driven by ' + m.name) : '<p>Did not move in this period.</p>'}</section>`).join('') : '';
    return page(title, rng, Stations.note() + CPLog.hoursLine(multi) + `<table><thead><tr><th>Who</th><th>Callsign</th><th class="r">Miles</th>${anyGap ? '<th class="r">Of which estimated</th>' : ''}<th>First heard</th><th>Last heard</th><th class="r">Positions</th></tr></thead><tbody>${rows}</tbody>
<tfoot><tr><td colspan="2">Total</td><td class="r">${mi1(sum)}</td><td colspan="${anyGap ? 4 : 3}"></td></tr></tfoot></table>${CPLog.answered(list, multi)}${overview}
<p class="note">Miles are measured in straight lines between received positions, so a SAG that beacons rarely on curvy roads will read lower than its odometer.${anyGap ? ' Estimated miles are straight lines (dashed on the maps) across stretches with no positions for over 10 minutes.' : ''}${opts.course && pics.images.length ? ' The wide grey line is the event course.' : ''}${Stations.many() ? ' A position heard by more than one station is counted once.' : ''}</p>
${each}`);
  }
  // a leading = + - @ would run as a formula in Excel
  const csvCell = (v) => { v = String(v); if (/^[=+\-@]/.test(v)) v = "'" + v; return '"' + v.replace(/"/g, '""') + '"'; };
  function csvReport(list) {
    const q = csvCell;
    const t = (x) => q(dayOf(x) + ' ' + hm(x));
    return '﻿' + [['SAG', 'Callsign', 'Miles', 'Of which estimated', 'First heard', 'Last heard', 'Positions'].map(q).join(','),
      ...list.map(m => [q(m.name), q(idOf(m)), m.total().toFixed(2), m.gapMiles.toFixed(2), t(m.first), t(m.last), m.n].join(','))].join('\r\n') + '\r\n';
  }
  function gpxReport(list) {
    const seg = (m) => m.segs.map((s, i) => (s.length < 2 ? '' : '<trkseg>' + s.map((c, j) => `<trkpt lat="${c[1]}" lon="${c[0]}"><time>${new Date(m.times[i][j]).toISOString()}</time></trkpt>`).join('') + '</trkseg>')).join('');
    return '<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="SAG NAV" xmlns="http://www.topografix.com/GPX/1/1">\n'
      + list.map(m => `<trk><name>${esc(m.name)} (${esc(idOf(m))})</name>${seg(m)}</trk>`).join('\n') + '\n</gpx>\n';
  }

  // ---------------------------------------------------------------- drawer
  let result = [], seq = 0;
  const off = new Set();       // SAGs unticked in the list
  const local = (ms) => dayOf(ms) + 'T' + hm(ms);
  const range = () => [new Date($('rp-from').value).getTime(), new Date($('rp-to').value).getTime() + 59999];
  const chosen = () => result.filter(m => !off.has(m.call));
  const ymd = (day) => day.split('-').map(Number);

  let auto = true;             // the times were filled in by the app, not typed
  // the event's own hours that day, if Start event was pressed
  async function useHours(day) {
    if (!Bridge.api.log_load) return false;
    const [y, m, d] = ymd(day), a = new Date(y, m - 1, d).getTime(), next = new Date(y, m - 1, d + 1).getTime();
    const log = [...await Bridge.api.log_load(a, a + 36 * 3600e3), ...Stations.allLog()].filter(e => e.t >= a && e.t < a + 36 * 3600e3);
    // an event starting the next day is not this day's; one that ran past midnight is
    const late = new Set(log.filter(e => e.k === 'start' && e.t >= next).map(e => e.t)), first = Math.min(...late);
    const h = EventClock.hours(log.filter(e => !late.size || e.t < first));
    if (!h) return false;
    const end = h.stop && !h.open ? h.stop : Math.min(Math.max(Date.now(), h.start), next - 60e3);
    $('rp-from').value = local(h.start); $('rp-to').value = local(Math.max(end, h.stop || 0));
    return true;
  }
  async function setDay(day) {
    auto = true;
    const [y, m, d] = ymd(day);
    $('rp-from').value = local(new Date(y, m - 1, d, 0, 0).getTime());
    $('rp-to').value = local(new Date(y, m - 1, d, 23, 59).getTime());
    await useHours(day);
  }
  async function open() {
    if (!Bridge.api.track_days) return toast('Reports need the updated desktop app');
    openDrawer('d-reports');
    await flush(); await CPLog.flush();
    const days = await Bridge.api.track_days(), keep = $('rp-day').value;
    $('rp-day').innerHTML = days.map(d => { const [y, m, n] = ymd(d); return `<option value="${d}">${new Date(y, m - 1, n).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}</option>`; }).join('') || '<option value="">Nothing recorded yet</option>';
    if (days.includes(keep)) { $('rp-day').value = keep; if (auto) await setDay(keep); }
    else if (days.length) await setDay(days[0]);
    if (!$('rp-from').value) await setDay(dayOf(Date.now()));
    $('rp-title').placeholder = S.route ? S.route.name + ' SAG report' : 'SAG mileage report';
    $('rp-course').disabled = !S.route;
    $('rp-course-name').textContent = S.route ? `(${Routes.multi() ? Routes.list().map(r => r.name).join(', ') : S.route.name})` : '(select a route first)';
    load();
  }
  async function load() {
    const [a, b] = range(), my = ++seq;
    if (!(a < b)) { result = []; return render('The end time must be after the start time.'); }
    const pts = await Bridge.api.track_load(a, b);
    if (my !== seq) return;
    result = measure(Stations.tracks(pts, a, b));
    await CPLog.load(a, b);
    if (my !== seq) return;
    Stations.render();
    render();
  }
  // show a period, used when another station's file is for a different day
  async function show(a, b) {
    const [x, y] = range();
    if (!(a < y && b > x)) { if (!await useHours(dayOf(a))) { $('rp-from').value = local(a); $('rp-to').value = local(b); } $('rp-day').value = dayOf(a); auto = true; }
    else if (auto) await useHours(dayOf(x));
    await load();
  }
  function render(msg) {
    const list = chosen();
    $('rp-list').innerHTML = result.length ? result.map(m => `<label class="frow"><input type="checkbox" data-call="${esc(m.call)}" ${off.has(m.call) ? '' : 'checked'}><i class="sw" style="background:${m.color}"></i>
      <span class="rname"><b>${esc(m.name)}</b><br><span class="hint">${esc(idOf(m))} · ${fmtT(m.first)} to ${fmtT(m.last)}${estimated(m) ? ` · ${mi1(m.gapMiles)} mi estimated` : ''}</span></span><b class="rmi">${mi1(m.total())} mi</b></label>`).join('')
      + `<div class="frow rtotal"><b class="rname">Total</b><b class="rmi">${mi1(list.reduce((s, m) => s + m.total(), 0))} mi</b></div>`
      : `<p class="hint">${msg || 'No SAG positions were recorded in this period. SAGs on your callsign list (Settings → APRS) are recorded while this app is running.'}</p>`;
    $('rp-list').querySelectorAll('input').forEach(cb => cb.onchange = () => { if (cb.checked) off.delete(cb.dataset.call); else off.add(cb.dataset.call); render(); });
    $('rp-make').disabled = !list.length;
    if (shownTracks.length) { shownTracks = list; drawShown(); }
    $('rp-show').disabled = !list.length && !shownTracks.length;
    $('rp-show').textContent = shownTracks.length ? 'Hide from map' : 'Show on map';
  }
  function toggleShown() {
    shownTracks = shownTracks.length ? [] : chosen();
    drawShown(); render();
    const b = boundsOf(shownTracks);
    if (b) { CommandPost.manualView(); S.follow = false; $('btn-center').classList.remove('hidden'); map.fitBounds(b, { padding: { top: 80, bottom: 60, left: 60, right: CommandPost.on() ? 60 : 500 }, maxZoom: 15, bearing: 0, pitch: 0, duration: 700 }); }
  }
  async function make() {
    const list = chosen(), btn = $('rp-make');
    if (!list.length) return;
    const opts = { overview: $('rp-overview').checked, each: $('rp-each').checked, course: $('rp-course').checked && !!S.route };
    const rng = range(), title = $('rp-title').value.trim() || $('rp-title').placeholder;
    const course = opts.course ? (Routes.multi() ? Routes.list().map(r => r.geom.pts) : [S.route.geom.pts]) : null;
    btn.disabled = true; btn.textContent = 'Making the maps…'; $('rp-done').textContent = '';
    try {
      const views = [];
      if (opts.overview) { const all = boundsOf(list); if (course) course.flat().forEach(c => all.extend(c)); views.push({ list, bounds: all, course }); }
      for (const m of list) { m.pic = opts.each && m.total() > 0; if (m.pic) views.push({ list: [m], bounds: boundsOf([m]), course }); }
      let pics = { images: [], credit: '' };
      if (views.length) {
        try { pics = await pictures(views); }
        catch (e) { console.error(e); opts.overview = opts.each = false; toast('The maps could not be drawn, so this report has mileage only.'); }
      }
      const r = await Bridge.api.save_report(`${dayOf(rng[0])} ${title}`, { 'report.html': htmlReport(title, rng, list, opts, pics), 'mileage.csv': csvReport(list), 'routes-driven.gpx': gpxReport(list) });
      $('rp-done').textContent = r.ok ? 'Saved in ' + r.folder : 'Could not save the report: ' + r.error;
    } catch (e) { console.error(e); $('rp-done').textContent = 'Report failed: ' + e.message; }
    finally { btn.disabled = false; btn.textContent = 'Create mileage report'; }
  }

  async function wire() {
    $('btn-reports').onclick = () => $('d-reports').classList.contains('open') ? closeDrawers() : open();
    $('rp-day').onchange = (e) => { if (e.target.value) setDay(e.target.value).then(load); };
    $('rp-from').onchange = $('rp-to').onchange = () => { auto = false; load(); };
    $('rp-show').onclick = toggleShown;
    $('rp-make').onclick = make; CPLog.wire(); Stations.wire();
    $('rp-me').checked = S.settings.trackMe !== false;
    $('rp-me').onchange = (e) => { S.settings.trackMe = e.target.checked; saveSettings(); };
    $('rp-myname').value = S.settings.trackName || '';
    $('rp-myname').onchange = (e) => { S.settings.trackName = e.target.value.trim(); saveSettings(); };
    // miles already driven today, so a restart doesn't set the board back to zero
    if (!Bridge.api.track_load) return;
    try {
      checkDay();
      const mid = new Date(); mid.setHours(0, 0, 0, 0);
      for (const m of measure(await Bridge.api.track_load(mid.getTime(), Date.now()))) today[m.call] = m;
    } catch (e) { console.error(e); }
  }
  return { wire, load, show, flush, addLayers, onStation, onFix, milesToday, measure, COLORS, page, csvCell, range, stamp: (t) => dayOf(t) + ' ' + hm(t) };
})();

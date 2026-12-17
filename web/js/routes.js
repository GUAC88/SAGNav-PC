// Several distances of one event on the map at the same time, each in its own color. The selected route is the one
// being driven and edited; the others are shown with it. On roads that several use, their colors run side by side.
'use strict';

const Routes = (() => {
  const COLORS = ['#1f6fff', '#e0218a', '#0b8a3a', '#7a3ff2', '#00a3b4', '#8a4b14', '#111827', '#64748b'];
  const FC = (features) => ({ type: 'FeatureCollection', features }), NEAR = 400;
  const cache = {};       // id -> { name, geom, cps }
  let list = [], net = null, stretches = [], turn = 0;

  const inIndex = (id) => S.routeIndex.some(r => r.id === id);
  const mainId = () => (S.route && S.route.kind !== 'dest' && inIndex(S.route.id) ? S.route.id : null);
  const ticked = () => (S.settings.routesShown || []).filter(inIndex);
  const ids = () => { const t = ticked(), m = mainId(); return m && !t.includes(m) ? [m, ...t] : t; };
  const multi = () => list.length > 1;
  const isMain = (r) => r.id === mainId();

  function set(next) { S.settings.routesShown = next; saveSettings(); return refresh(); }
  async function tick(id, on) {
    const now = ids();
    if (on) return set([...now.filter(x => x !== id), id]);
    const left = now.filter(x => x !== id);
    if (!left.length) return;      // the only one stays
    S.settings.routesShown = left; saveSettings();
    if (id === mainId()) await selectRoute(left[0], false); else await refresh();
  }
  // Only the selected one again, e.g. when the next event has a single course
  async function only() { await set([]); refreshRouteList(); }
  // before the selection moves: the route selected until now stays on the map
  function keepAll() { S.settings.routesShown = ids(); saveSettings(); }

  function colorFor(id, used) {
    const kept = S.settings.routeColors || (S.settings.routeColors = {});
    if (kept[id] && !used.has(kept[id])) return kept[id];
    return (kept[id] = COLORS.find(c => !used.has(c)) || COLORS[used.size % COLORS.length]);
  }
  function checkpointsOf(stored, geom) {
    if (Array.isArray(stored.checkpoints)) return stored.checkpoints;
    return (stored.waypoints || []).filter(w => { const s = Nav.snapGlobal(geom, [w.lon, w.lat]); return s && s.d < 250; })
      .map(w => ({ name: (w.name || '').trim() || 'Checkpoint', lon: w.lon, lat: w.lat }));
  }
  // Load what is missing, work out the colors and shared roads, and draw
  async function refresh() {
    const mine = ++turn, main = mainId(), next = [];
    for (const id of ids()) {
      const isM = id === main && EventMode.geom();
      if (!isM && !cache[id]) {
        try {
          const stored = await Bridge.api.load_route(id), geom = Nav.buildGeometry(stored.points);
          cache[id] = { name: stored.name, geom, cps: checkpointsOf(stored, geom) };
        } catch (e) { console.error(e); continue; }
      }
      next.push(isM ? { id, name: S.route.name, geom: EventMode.geom(), cps: [] } : { id, ...cache[id] });
    }
    if (mine !== turn) return;       // a newer change is already being worked on
    if (main) delete cache[main];    // it can be edited while selected, so read it again later
    next.sort((a, b) => a.geom.length - b.geom.length);
    const used = new Set();
    next.forEach((r) => { r.color = colorFor(r.id, used); used.add(r.color); });
    const same = list.length === next.length && list.every((r, i) => r.geom === next[i].geom);
    list = next;
    if (!same) { net = list.length ? { geoms: list.map(r => r.geom) } : null; stretches = split(); }
    draw(); drawRoute(); legend(); CommandPost.changed();
  }

  // Cut the routes into stretches by who uses the road: [{ who: [0, 2], pts }]. A shared stretch is listed once, with
  // the line of the first route on it, so the colors beside each other never cross.
  function split() {
    if (!multi()) return list.map((r, i) => ({ who: [i], pts: r.geom.pts }));
    const STEP = 60, CELL = 80, SAME = 70, SHORT = 5, cells = new Map(), P = list[0].geom.P;
    const at = list.map(({ geom: g }) => { const n = Math.max(1, Math.ceil(g.length / STEP)), o = []; for (let i = 0; i <= n; i++) { const d = g.length * i / n, [x, y] = P.fwd(Nav.pointAt(g, d)); o.push({ d, x, y }); } return o; });
    const key = (x, y) => Math.floor(x / CELL) + ',' + Math.floor(y / CELL);
    at.forEach((l, i) => l.forEach(p => { const k = key(p.x, p.y); if (!cells.has(k)) cells.set(k, []); cells.get(k).push([i, p]); }));
    const out = [];
    at.forEach((l, i) => {
      let runs = [];
      l.forEach((p, n) => {
        const who = new Set([i]);
        for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (const [j, q] of cells.get(key(p.x + a * CELL, p.y + b * CELL)) || []) if (j !== i && Math.hypot(p.x - q.x, p.y - q.y) < SAME) who.add(j);
        const list = [...who].sort((a, b) => a - b), k = list.join(), last = runs[runs.length - 1];
        if (last && last.k === k) last.b = n; else runs.push({ k, who: list, a: n, b: n });
      });
      // a crossing is not a shared road: very short runs join the one before
      runs = runs.reduce((o, x) => { const last = o[o.length - 1]; if (last && (last.k === x.k || (x.b - x.a < SHORT && x.who.length > last.who.length))) last.b = x.b; else o.push(x); return o; }, []);
      const g = list[i].geom;
      for (const x of runs) {
        if (x.who[0] !== i) continue;
        const from = l[Math.max(0, x.a - 1)].d, to = l[Math.min(l.length - 1, x.b + 1)].d;
        out.push({ who: x.who, pts: [Nav.pointAt(g, from), ...g.pts.filter((_, n) => g.cum[n] > from && g.cum[n] < to), Nav.pointAt(g, to)] });
      }
    });
    return out;
  }
  // What to draw: a white edge, then one lane per route. Lanes sit at `lane` widths from the middle; while the selected
  // route is being driven it is drawn on its own in the middle, and the others go outside it (`out`).
  function lanes(driving) {
    const all = [];
    for (const { who, pts } of stretches) {
      const main = driving && who.some(i => isMain(list[i])), show = main ? who.filter(i => !isMain(list[i])) : who;
      if (!main) all.push({ pts, n: show.length, lane: 0, out: 0, color: multi() ? '#ffffff' : '#0b3d91', top: 0 });
      show.forEach((i, k) => { const side = k % 2 ? 1 : -1; all.push({ pts, n: 1, lane: main ? side * (.5 + Math.floor(k / 2)) : k - (show.length - 1) / 2, out: main ? side : 0, color: multi() ? list[i].color : '#4b9dff', top: 1 }); });
    }
    return all;
  }

  // ---------------------------------------------------------------- where something is
  // { along, off, r }: on the selected route when it is there, otherwise on the nearest of the others
  function spot(at) {
    const main = EventMode.courseOf(at);
    let best = main ? { ...main, r: list.find(isMain) || null } : null;
    if (!multi() || (main && main.off <= NEAR)) return best;
    for (const r of list) if (!isMain(r)) { const s = Nav.snapGlobal(r.geom, at); if (s && (!best || s.d < best.off)) best = { along: s.along, off: s.d, r }; }
    return best;
  }
  const place = (c) => (multi() && c.r ? `${c.r.name}, mile ` : 'course mile ') + (c.along / MI).toFixed(1);
  // both places on one route: how far along each is
  function pair(a, b) {
    for (const r of [...list].sort((x, y) => isMain(y) - isMain(x))) {
      const p = Nav.snapGlobal(r.geom, a), q = Nav.snapGlobal(r.geom, b);
      if (p && q && p.d <= NEAR && q.d <= NEAR) return [p.along, q.along];
    }
    return null;
  }
  const atMile = (m) => list.filter(r => m * MI <= r.geom.length + 1).map(r => ({ r, at: Nav.pointAt(r.geom, m * MI) }));
  // every checkpoint once, the selected route's first
  function checkpoints() {
    const out = EventMode.checkpoints().map(c => ({ name: c.name, lon: c.lon, lat: c.lat }));
    for (const r of list) if (!isMain(r)) for (const c of r.cps) if (!out.some(o => Geo.dist([o.lon, o.lat], [c.lon, c.lat]) < 100)) out.push({ name: c.name, lon: c.lon, lat: c.lat, r });
    return out;
  }

  // ---------------------------------------------------------------- drawing
  const feature = ({ pts, ...properties }) => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: pts }, properties });
  const names = () => FC(stretches.filter(x => x.who.length === 1 && x.pts.length > 1).map(x => feature({ pts: x.pts, name: list[x.who[0]].name, color: list[x.who[0]].color })));
  function addLayers() {
    const font = S.activeSrc === 'offline' ? ['Noto Sans Medium'] : ['Noto Sans Bold'];
    for (const id of ['routes', 'routes-names', 'routes-cps']) if (!map.getSource(id)) map.addSource(id, { type: 'geojson', data: FC([]) });
    const add = (l, before) => { if (!map.getLayer(l.id)) map.addLayer(l, before); };
    const halo = { 'text-color': ['get', 'color'], 'text-halo-color': '#fff', 'text-halo-width': 2.2 };
    const z = (f) => ['interpolate', ['linear'], ['zoom'], 8, f(3, 3), 12, f(5, 5), 16, f(8, 7.5)];   // lane width, half the width of the driven route
    add({ id: 'routes', type: 'line', source: 'routes', layout: { 'line-cap': 'round', 'line-join': 'round', 'line-sort-key': ['get', 'top'] }, paint: { 'line-color': ['get', 'color'],
      'line-width': z((w) => ['+', ['*', w, ['get', 'n']], ['*', 3, ['-', 1, ['get', 'top']]]]),
      'line-offset': z((w, half) => ['+', ['*', w, ['get', 'lane']], ['*', half, ['get', 'out']]]) } }, 'route-done');
    add({ id: 'routes-cps', type: 'circle', source: 'routes-cps', paint: { 'circle-radius': 8, 'circle-color': ['get', 'color'], 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } });
    add({ id: 'routes-cps-l', type: 'symbol', source: 'routes-cps', layout: { 'text-field': ['get', 'label'], 'text-size': 14, 'text-font': font, 'text-offset': [0, 1.1], 'text-anchor': 'top' }, paint: halo });
    add({ id: 'routes-names', type: 'symbol', source: 'routes-names', layout: { 'symbol-placement': 'line', 'symbol-spacing': 320, 'text-field': ['get', 'name'], 'text-size': 15, 'text-font': font, 'text-offset': [0, -1.3], 'text-max-angle': 40 }, paint: halo });
    draw();
  }
  function draw() {
    if (!map || !map.getSource('routes')) return;
    const on = multi(), me = list.find(isMain);
    map.getSource('routes').setData(FC(on ? lanes(S.navigating).map(feature) : []));
    map.getSource('routes-names').setData(on ? names() : FC([]));
    map.getSource('routes-cps').setData(FC(on && EventMode.on() ? checkpoints().filter(c => c.r).map(c => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [c.lon, c.lat] }, properties: { label: c.name, color: c.r.color } })) : []));
    map.setPaintProperty('route-line', 'line-color', on && me ? me.color : '#4b9dff');
  }
  // the selected route is one of the lanes unless it is being driven
  const drawsMain = () => multi() && !S.navigating && !!mainId();

  // ---------------------------------------------------------------- key on the map
  let box = null;
  function legend() {
    if (!box) {
      box = document.createElement('div'); box.id = 'rt-key';
      map.addControl({ onAdd: () => { box.classList.add('maplibregl-ctrl'); return box; }, onRemove() {} }, 'bottom-left');
    }
    box.classList.toggle('hidden', !multi());
    box.innerHTML = list.map(r => `<button data-id="${esc(r.id)}" class="${isMain(r) ? 'sel' : ''}" title="${isMain(r) ? 'The selected route' : 'Select this route'}"><i style="background:${r.color}"></i><span>${esc(r.name)}</span><b>${(r.geom.length / MI).toFixed(0)} mi</b></button>`).join('');
    box.querySelectorAll('button').forEach(b => b.onclick = async () => {
      if (S.navigating) return toast('Stop navigating first, then pick another route');
      if (b.dataset.id !== mainId()) { keepAll(); await selectRoute(b.dataset.id, false); toast('Selected: ' + S.route.name); }
    });
  }

  return { refresh, tick, only, set, ids, forget: (id) => { delete cache[id]; }, multi, spot, place, pair, atMile, checkpoints, addLayers, draw, drawsMain, keepAll,
    net: () => net, list: () => list, color: (id) => (list.find(r => r.id === id) || {}).color,
    key: () => list.map(r => `${r.id}:${r.geom.pts.length}:${r.color}:${r.name}`).join('|') + (multi() ? '+' : ''),
    snapshot: () => ({ routes: list.map(r => ({ name: r.name, color: multi() ? r.color : '#4b9dff', mi: Math.round(r.geom.length / MI) })), lanes: lanes(false) }) };
})();

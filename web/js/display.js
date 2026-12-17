// Visitor display: a look-only map in its own window. It reads the latest snapshot from Python every
// 2 seconds and has no way to change anything in the main window.
'use strict';

(async function () {
  const $ = (id) => document.getElementById(id);
  const ONLINE = { day: 'https://tiles.openfreemap.org/styles/liberty', night: 'https://tiles.openfreemap.org/styles/dark' };
  const FC = (features) => ({ type: 'FeatureCollection', features });
  const line = (c, properties = {}) => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: c }, properties });
  const toBuf = (b64) => { const s = atob(b64), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u.buffer; };

  if (!window.pywebview) await new Promise((res) => window.addEventListener('pywebviewready', res, { once: true }));
  const api = window.pywebview.api;

  // offline Oklahoma map, same files as the main window
  const protocol = new pmtiles.Protocol();
  protocol.add(new pmtiles.PMTiles({ getKey: () => 'oklahoma', getBytes: async (o, l) => ({ data: toBuf(await api.read_range(o, l)) }) }));
  maplibregl.addProtocol('pmtiles', protocol.tile);
  maplibregl.addProtocol('okasset', async (p) => {
    const rel = decodeURIComponent(p.url.replace('okasset://', '')), b64 = await api.read_asset(rel);
    if (!b64) { if (rel.endsWith('.pbf')) return { data: new ArrayBuffer(0) }; throw new Error('missing ' + rel); }
    const buf = toBuf(b64);
    return { data: p.type === 'json' ? JSON.parse(new TextDecoder().decode(buf)) : buf };
  });
  const offlineStyle = (f) => ({ version: 8, glyphs: 'okasset://fonts/{fontstack}/{range}.pbf', sprite: 'okasset://sprites/' + f,
    sources: { protomaps: { type: 'vector', url: 'pmtiles://oklahoma', attribution: '© OpenStreetMap contributors · Protomaps' } },
    layers: basemaps.layers('protomaps', basemaps.namedFlavor(f), { lang: 'en' }) });

  const map = new maplibregl.Map({ container: 'map', style: { version: 8, sources: {}, layers: [] }, center: [-97.5, 35.5], zoom: 6.6,
    interactive: false, attributionControl: { compact: false } });
  let state = null, styleKey = '', course = { routes: [], lanes: [] }, courseKey = null, fitKey = '', postMarker = null;
  const markers = {};

  function setStyle() {
    const theme = state.theme || 'day', key = state.source + theme;
    if (key === styleKey) return;
    styleKey = key;
    document.body.className = theme;
    map.setStyle(state.source === 'offline' ? offlineStyle(theme === 'day' ? 'light' : 'dark') : ONLINE[theme], { diff: false });
    map.once('style.load', () => {
      const font = state.source === 'offline' ? ['Noto Sans Medium'] : ['Noto Sans Bold'];
      for (const id of ['course', 'trails', 'cps']) map.addSource(id, { type: 'geojson', data: FC([]) });
      const round = { 'line-cap': 'round', 'line-join': 'round' };
      // on shared roads every route has its own lane, side by side
      const z = (f) => ['interpolate', ['linear'], ['zoom'], 8, f(4), 12, f(6), 16, f(9)];
      map.addLayer({ id: 'course', type: 'line', source: 'course', layout: { ...round, 'line-sort-key': ['get', 'top'] }, paint: { 'line-color': ['get', 'color'],
        'line-width': z((w) => ['+', ['*', w, ['get', 'n']], ['*', 4, ['-', 1, ['get', 'top']]]]), 'line-offset': z((w) => ['*', w, ['get', 'lane']]) } });
      map.addLayer({ id: 'trails', type: 'line', source: 'trails', layout: round, paint: { 'line-color': ['get', 'color'], 'line-width': 4, 'line-opacity': 0.75 } });
      map.addLayer({ id: 'cps', type: 'circle', source: 'cps', paint: { 'circle-radius': 9, 'circle-color': '#ff7a00', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } });
      map.addLayer({ id: 'cps-l', type: 'symbol', source: 'cps', layout: { 'text-field': ['get', 'name'], 'text-size': 18, 'text-font': font, 'text-offset': [0, 0.9], 'text-anchor': 'top' },
        paint: { 'text-color': theme === 'day' ? '#8a3d00' : '#ffb020', 'text-halo-color': theme === 'day' ? '#fff' : '#000', 'text-halo-width': 2 } });
      draw();
    });
  }
  function pill(text, cls, color) { const el = document.createElement('div'); el.className = 'sag ' + cls; el.textContent = text; if (color) el.style.background = color; return el; }
  function draw() {
    $('title').textContent = state.title || 'SAG NAV';
    const ids = new Set(state.sags.map(s => s.id));
    for (const id of Object.keys(markers)) if (!ids.has(id)) { markers[id].remove(); delete markers[id]; }
    for (const s of state.sags) {
      const m = markers[s.id] || (markers[s.id] = new maplibregl.Marker({ element: pill('', ''), anchor: 'bottom', offset: [0, -12] }).setLngLat([s.lon, s.lat]).addTo(map));
      m.setLngLat([s.lon, s.lat]); m.getElement().textContent = s.name; m.getElement().style.background = s.color;
    }
    if (postMarker) { postMarker.remove(); postMarker = null; }
    if (state.post) postMarker = new maplibregl.Marker({ element: pill('★ Command Post', 'post'), anchor: 'bottom', offset: [0, -12] }).setLngLat(state.post).addTo(map);
    $('side-title').textContent = state.post ? 'Distance from Command Post' + (state.postName ? ` (${state.postName})` : '') : 'SAGs on the course';
    $('side').style.setProperty('--n', Math.max(6, state.sags.length));
    $('list').replaceChildren(...state.sags.map(s => {
      const el = (tag, cls, text) => { const e = document.createElement(tag); e.className = cls; e.textContent = text; return e; };
      const row = el('div', '', ''), dot = el('i', '', ''), min = Math.round((Date.now() - s.t) / 60e3);
      dot.style.background = s.color;
      row.append(dot, el('b', '', s.name), el('span', 'away', s.away || ''),
        el('span', 'more', [s.where, min < 2 ? (s.moving ? 'moving' : 'just heard') : `${min} min ago`].filter(Boolean).join(' · ')));
      return row;
    }));
    $('routes').replaceChildren(...(course.routes.length > 1 ? course.routes : []).map(r => {
      const row = document.createElement('div'), dot = document.createElement('i'), name = document.createElement('b'), mi = document.createElement('span');
      dot.style.background = r.color; name.textContent = r.name; mi.textContent = r.mi + ' mi'; row.append(dot, name, mi); return row;
    }));
    if (!map.getSource('cps')) return;
    map.getSource('course').setData(FC(course.lanes.map(({ pts, ...p }) => line(pts, p))));
    map.getSource('trails').setData(FC(state.sags.filter(s => s.trail.length > 1).map(s => line(s.trail, { color: s.color }))));
    map.getSource('cps').setData(FC(state.checkpoints.map(c => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [c.lon, c.lat] }, properties: { name: c.name } }))));
    fit();
  }
  // Show the whole course and every SAG. Only move when someone would leave the picture or the course changes.
  function fit() {
    const pts = state.sags.map(s => [s.lon, s.lat]);
    if (state.post) pts.push(state.post);
    const all = pts.concat(course.lanes.flatMap(l => l.pts));
    if (!all.length || map.isMoving()) return;
    const key = courseKey + '|' + state.sags.map(s => s.id).sort().join() + '|' + state.post + '|' + innerWidth + 'x' + innerHeight, view = map.getBounds();
    if (key === fitKey && pts.every(p => view.contains(p))) return;
    fitKey = key;
    const b = new maplibregl.LngLatBounds(); all.forEach(p => b.extend(p));
    map.fitBounds(b, { padding: { top: 90, bottom: 60, left: 110, right: 110 }, maxZoom: 14, duration: 1200 });
  }

  async function poll() {
    try {
      const s = await api.poll(courseKey);
      if (s && s.sags) {
        if (s.course) { course = s.course; courseKey = s.courseKey; }
        state = s; setStyle(); draw();
      }
    } catch (e) { console.error(e); }
    setTimeout(poll, 2000);
  }
  const clock = () => { $('clock').textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); };
  clock(); setInterval(clock, 1000);
  window.addEventListener('keydown', (e) => { if (e.key === 'F11') { e.preventDefault(); api.fullscreen(); } });
  window.addEventListener('contextmenu', (e) => e.preventDefault());
  poll();
})();

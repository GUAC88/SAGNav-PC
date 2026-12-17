// OKNav main app: map, GPS, guidance, routes UI.
'use strict';

const OK_BOUNDS = [[-104.6, 32.4], [-92.9, 38.2]];  // Oklahoma with margin (map limit)
const OK_STRICT = [-103.05, 33.6, -94.4, 37.05];     // state bbox, for import warnings
const ONLINE_STYLES = { day: 'https://tiles.openfreemap.org/styles/liberty', night: 'https://tiles.openfreemap.org/styles/dark' };
const MI = 1609.344, FT = 0.3048;

const $ = (id) => document.getElementById(id);
const b64ToBuf = (b64) => { const s = atob(b64), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u.buffer; };

// ===================================================================== native bridge
// Inside the OKNav window, window.pywebview.api is the Python side.
// Opened in a plain browser (for testing), a localStorage stand-in is used.
const Bridge = {
  api: null,
  async init() {
    if (!window.pywebview) await new Promise((res) => { window.addEventListener('pywebviewready', res, { once: true }); setTimeout(res, 1500); });
    this.api = (window.pywebview && window.pywebview.api) || this.shim();
    this.native = !!(window.pywebview && window.pywebview.api);
  },
  shim() {
    const ls = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
    return {
      offline_info: async () => ({ available: false, path: '(desktop app only)' }),
      read_range: async () => { throw new Error('no offline'); }, read_asset: async () => null,
      list_ports: async () => [], gps_start: async () => 'Serial GPS needs the desktop app', gps_stop: async () => 'ok',
      list_routes: async () => Object.values(ls('oknav.routes', {})).map(r => ({ id: r.id, name: r.name, km: r.km, added: r.added, source: r.source })).sort((a, b) => b.added - a.added),
      load_route: async (id) => ls('oknav.routes', {})[id],
      save_route: async (r) => { const all = ls('oknav.routes', {}); r.id = r.id || Math.random().toString(36).slice(2, 14); r.added = r.added || Date.now() / 1000; all[r.id] = r; localStorage.setItem('oknav.routes', JSON.stringify(all)); return r.id; },
      delete_route: async (id) => { const all = ls('oknav.routes', {}); delete all[id]; localStorage.setItem('oknav.routes', JSON.stringify(all)); return 'ok'; },
      load_settings: async () => ls('oknav.settings', {}), save_settings: async (s) => { localStorage.setItem('oknav.settings', JSON.stringify(s)); return 'ok'; },
      keep_awake: async () => 'ok',
      toggle_fullscreen: async () => { document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen(); },
    };
  },
};

// ===================================================================== state
const S = {
  settings: { mapSrc: 'auto', theme: 'auto', gps: 'off', port: '', baud: '9600', simMph: 45, muted: false, voice: '', northUp: false },
  offline: { available: false },
  online: null,          // last connectivity result
  activeSrc: null,       // 'online' | 'offline'
  activeTheme: null,
  route: null,           // prepared route being previewed / navigated
  tracker: null,
  navigating: false,
  follow: true,
  lastFix: null,
  lastState: null,
  spoken: {},            // maneuver index -> {far, near, now}
  offAnnounced: false,
  sim: null,
  geoWatch: null,
  routeIndex: [],
};

// ===================================================================== map
let map, vehicle;

function offlineStyle(flavor) {
  return {
    version: 8,
    glyphs: 'okasset://fonts/{fontstack}/{range}.pbf',
    sprite: 'okasset://sprites/' + flavor,
    sources: { protomaps: { type: 'vector', url: 'pmtiles://oklahoma', attribution: '© OpenStreetMap contributors · Protomaps' } },
    layers: basemaps.layers('protomaps', basemaps.namedFlavor(flavor), { lang: 'en' }),
  };
}

// ---------- imagery / third-party map styles (online only)
let libertyCache = null;
async function labelOverlay(hidden) {
  // Street + place labels from OpenFreeMap drawn on top of imagery. Also supplies road
  // data for street-name lookup. hidden = load the data but draw nothing (provider has its own labels).
  if (!libertyCache) libertyCache = await (await fetch(ONLINE_STYLES.day)).json();
  const L = libertyCache;
  const layers = L.layers.filter(l => l.type === 'symbol' && ['transportation_name', 'place'].includes(l['source-layer'])).map(l => {
    const c = JSON.parse(JSON.stringify(l));
    c.paint = Object.assign({}, c.paint, { 'text-color': '#ffffff', 'text-halo-color': '#000000', 'text-halo-width': 1.6 });
    if (hidden) Object.assign(c.paint, { 'text-opacity': 0, 'icon-opacity': 0 });
    return c;
  });
  const vec = Object.fromEntries(Object.entries(L.sources).filter(([, s]) => s.type === 'vector'));
  return { glyphs: L.glyphs, sprite: L.sprite, sources: vec, layers };
}

async function googleSession(mapType, layerTypes) {
  const key = S.settings.googleKey;
  if (!key) throw new Error('Add your Google Maps API key in Settings');
  const cacheKey = mapType + (layerTypes || []).join();
  const c = (S.settings.googleSessions || {})[cacheKey];
  if (c && c.expiry * 1000 > Date.now() + 3600e3 && c.key === key) return c.session;
  const body = { mapType, language: 'en-US', region: 'US' };
  if (layerTypes) body.layerTypes = layerTypes;
  const r = await fetch('https://tile.googleapis.com/v1/createSession?key=' + encodeURIComponent(key), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) throw new Error('Google: ' + ((j.error && j.error.message) || r.status));
  S.settings.googleSessions = Object.assign({}, S.settings.googleSessions, { [cacheKey]: { session: j.session, expiry: +j.expiry, key } });
  saveSettings();
  return j.session;
}

async function rasterStyle(kind, theme) {
  const raster = (id, tiles, max, attribution) => ({ id, src: { type: 'raster', tiles: [tiles], tileSize: 256, maxzoom: max, attribution } });
  const az = (ts) => `https://atlas.microsoft.com/map/tile?api-version=2024-04-01&tilesetId=${ts}&zoom={z}&x={x}&y={y}&tileSize=256&language=en-US&subscription-key=${encodeURIComponent(S.settings.azureKey || '')}`;
  let bases = [], overlay = 'labels';
  switch (kind) {
    case 'usgs':
      bases = [raster('usgs', 'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}', 16, 'USGS The National Map')]; break;
    case 'google-road': case 'google-sat': case 'google-hybrid': {
      const sess = kind === 'google-road' ? await googleSession('roadmap') : kind === 'google-sat' ? await googleSession('satellite') : await googleSession('satellite', ['layerRoadmap']);
      bases = [raster('google', `https://tile.googleapis.com/v1/2dtiles/{z}/{x}/{y}?session=${sess}&key=${encodeURIComponent(S.settings.googleKey)}`, 22, 'Map data © Google')];
      overlay = kind === 'google-sat' ? 'labels' : 'hidden'; break;
    }
    case 'azure-road': case 'azure-hybrid':
      if (!S.settings.azureKey) throw new Error('Add your Azure Maps (Bing) key in Settings');
      bases = kind === 'azure-road'
        ? [raster('azure', az(theme === 'night' ? 'microsoft.base.darkgrey' : 'microsoft.base.road'), 22, '© Microsoft, TomTom')]
        : [raster('azure', az('microsoft.imagery'), 19, '© Microsoft, TomTom, Vexcel'), raster('azure-lbl', az('microsoft.base.hybrid.road'), 22, '')];
      overlay = 'hidden'; break;
  }
  const ov = await labelOverlay(overlay === 'hidden');
  const style = { version: 8, glyphs: ov.glyphs, sprite: ov.sprite, sources: { ...ov.sources }, layers: [] };
  for (const b of bases) { style.sources[b.id] = b.src; style.layers.push({ id: b.id, type: 'raster', source: b.id }); }
  style.layers.push(...ov.layers);
  return style;
}

function registerProtocols() {
  // Offline vector tiles: PMTiles read byte ranges straight from disk through Python.
  class BridgeSource {
    getKey() { return 'oklahoma'; }
    async getBytes(offset, length) { return { data: b64ToBuf(await Bridge.api.read_range(offset, length)) }; }
  }
  const protocol = new pmtiles.Protocol();
  protocol.add(new pmtiles.PMTiles(new BridgeSource()));
  maplibregl.addProtocol('pmtiles', protocol.tile);
  // Offline fonts + sprites
  maplibregl.addProtocol('okasset', async (params) => {
    const rel = decodeURIComponent(params.url.replace('okasset://', ''));
    const b64 = await Bridge.api.read_asset(rel);
    if (!b64) { if (rel.endsWith('.pbf')) return { data: new ArrayBuffer(0) }; throw new Error('missing ' + rel); }
    const buf = b64ToBuf(b64);
    if (params.type === 'json') return { data: JSON.parse(new TextDecoder().decode(buf)) };
    return { data: buf };
  });
}

function isDaytime(lat = 35.5, lon = -97.5, date = new Date()) {
  const r = Math.PI / 180, d = date.getTime() / 86400000 - 10957.5;
  const g = (357.529 + 0.98560028 * d) * r, q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * r, e = (23.439 - 0.00000036 * d) * r;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L)) / r, dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = (18.697374558 + 24.06570982441908 * d) % 24;
  const ha = (gmst * 15 + lon - ra) * r;
  const alt = Math.asin(Math.sin(lat * r) * Math.sin(dec) + Math.cos(lat * r) * Math.cos(dec) * Math.cos(ha)) / r;
  return alt > -4;
}

async function checkOnline() {
  if (!navigator.onLine) return false;
  try {
    const c = new AbortController(); const t = setTimeout(() => c.abort(), 4000);
    await fetch(ONLINE_STYLES.day + '?ping=' + Date.now(), { mode: 'no-cors', cache: 'no-store', signal: c.signal });
    clearTimeout(t); return true;
  } catch { return false; }
}

async function applyMapStyle(force) {
  const st = S.settings;
  if (st.mapSrc !== 'offline') S.online = await checkOnline();
  let src;
  if (st.mapSrc === 'online') src = 'online';
  else if (st.mapSrc === 'offline') src = S.offline.available ? 'offline' : 'online';
  else src = S.online ? 'online' : (S.offline.available ? 'offline' : 'online');
  const p = S.lastFix ? [S.lastFix.lon, S.lastFix.lat] : [map.getCenter().lng, map.getCenter().lat];
  const theme = st.theme === 'auto' ? (isDaytime(p[1], p[0]) ? 'day' : 'night') : st.theme;
  document.body.classList.toggle('day', theme === 'day');
  document.body.classList.toggle('night', theme === 'night');

  const chip = $('chip-map');
  chip.textContent = 'Map: ' + (src === 'online' ? 'Online' : 'Offline') + (src === 'online' && !S.online ? ' (no signal!)' : '');
  chip.className = 'chip ' + (src === 'online' && !S.online ? 'bad' : src === 'offline' ? 'warn' : 'ok');

  const kind = src === 'online' ? (st.mapStyle || 'standard') : 'offline';
  if (!force && src === S.activeSrc && theme === S.activeTheme && kind === S.activeKind) return;
  S.activeSrc = src; S.activeTheme = theme; S.activeKind = kind;
  let style;
  if (src === 'offline') style = offlineStyle(theme === 'day' ? 'light' : 'dark');
  else if (kind === 'standard') style = ONLINE_STYLES[theme];
  else {
    try { style = await rasterStyle(kind, theme); }
    catch (e) { toast(e.message + ' — using the standard map'); style = ONLINE_STYLES[theme]; S.activeKind = 'standard'; }
    const names = { usgs: 'USGS Satellite', 'google-road': 'Google', 'google-sat': 'Google Satellite', 'google-hybrid': 'Google Hybrid', 'azure-road': 'Bing/Azure', 'azure-hybrid': 'Bing/Azure Hybrid' };
    if (S.activeKind !== 'standard') chip.textContent = 'Map: ' + names[kind];
  }
  map.setStyle(style, { diff: false });
  map.once('style.load', addOverlayLayers);
}

function addOverlayLayers() {
  const empty = { type: 'FeatureCollection', features: [] };
  for (const id of ['route-todo', 'route-done', 'maneuvers', 'rejoin', 'waypoints']) if (!map.getSource(id)) map.addSource(id, { type: 'geojson', data: empty });
  const add = (l) => { if (!map.getLayer(l.id)) map.addLayer(l); };
  add({ id: 'route-done', type: 'line', source: 'route-done', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#8a8f98', 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 3, 16, 9], 'line-opacity': 0.7 } });
  add({ id: 'route-casing', type: 'line', source: 'route-todo', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#0b3d91', 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 6, 16, 15] } });
  add({ id: 'route-line', type: 'line', source: 'route-todo', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#4b9dff', 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 3.5, 16, 10] } });
  add({ id: 'rejoin', type: 'line', source: 'rejoin', paint: { 'line-color': '#ffb020', 'line-width': 4, 'line-dasharray': [2, 2] } });
  add({ id: 'maneuvers', type: 'circle', source: 'maneuvers', paint: {
    'circle-radius': ['case', ['get', 'next'], 9, 5], 'circle-color': ['case', ['get', 'next'], '#1db954', '#ffffff'],
    'circle-stroke-color': '#0b3d91', 'circle-stroke-width': 2 }, minzoom: 11 });
  add({ id: 'waypoints', type: 'circle', source: 'waypoints', paint: { 'circle-radius': 6, 'circle-color': '#ff5fa2', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } });
  add({ id: 'waypoint-labels', type: 'symbol', source: 'waypoints', layout: { 'text-field': ['get', 'name'], 'text-size': 13, 'text-offset': [0, 1.2], 'text-anchor': 'top',
    'text-font': S.activeSrc === 'offline' ? ['Noto Sans Medium'] : ['Noto Sans Regular'] }, paint: { 'text-color': '#ff5fa2', 'text-halo-color': '#000', 'text-halo-width': 1.5 } });
  Routes.addLayers();
  Reports.addLayers();
  EventMode.addLayers();
  Aprs.addLayers();
  drawRoute();
}

function lineFC(coords) { return { type: 'FeatureCollection', features: coords.length > 1 ? [{ type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: {} }] : [] }; }

function drawRoute() {
  if (!map.getSource('route-todo')) return;
  const r = S.route;
  if (!r) {
    for (const id of ['route-todo', 'route-done', 'maneuvers', 'rejoin', 'waypoints']) map.getSource(id).setData({ type: 'FeatureCollection', features: [] });
    return;
  }
  if (Routes.drawsMain()) for (const id of ['route-todo', 'route-done']) map.getSource(id).setData(lineFC([]));
  const g = r.geom, prog = S.navigating && S.lastState ? S.lastState.progress : 0;
  if (prog > 0) {
    const cut = Nav.pointAt(g, prog), k = S.tracker.idx;
    map.getSource('route-done').setData(lineFC([...g.pts.slice(0, k + 1), cut]));
    map.getSource('route-todo').setData(lineFC([cut, ...g.pts.slice(k + 1)]));
  } else if (!Routes.drawsMain()) {
    map.getSource('route-done').setData(lineFC([]));
    map.getSource('route-todo').setData(lineFC(g.pts));
  }
  const nextI = S.lastState && S.navigating ? S.lastState.nextIndex : -1;
  map.getSource('maneuvers').setData({ type: 'FeatureCollection', features: r.maneuvers
    .map((m, i) => ({ m, i })).filter(({ m, i }) => m.type !== 'depart' && (!S.navigating || i >= nextI))
    .map(({ m, i }) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: Nav.pointAt(g, m.dist) }, properties: { next: i === nextI } })) });
  // in event mode the checkpoints replace the file's waypoint dots
  map.getSource('waypoints').setData({ type: 'FeatureCollection', features: (EventMode.on() ? [] : r.waypoints || []).map(w => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [w.lon, w.lat] }, properties: { name: w.name || '' } })) });
}

function makeVehicle() {
  const el = document.createElement('div');
  el.className = 'vehicle';
  el.innerHTML = '<svg viewBox="0 0 46 46"><circle cx="23" cy="23" r="21" fill="#2f8cff33"/><path d="M23 5 L37 38 L23 30 L9 38 Z" fill="#2f8cff" stroke="#fff" stroke-width="3" stroke-linejoin="round"/></svg>';
  return new maplibregl.Marker({ element: el, rotationAlignment: 'map', pitchAlignment: 'map' });
}

// ===================================================================== formatting + icons
function fmtDist(m, forSpeech) {
  if (m < 0.1 * MI) {
    const ft = m / FT;
    const r = ft < 100 ? Math.max(10, Math.round(ft / 10) * 10) : Math.round(ft / 50) * 50;
    return forSpeech ? `${r} feet` : `${r} ft`;
  }
  const mi = m / MI;
  if (forSpeech) {
    if (mi < 0.2) return Math.round(m / FT / 100) * 100 + ' feet';
    if (Math.abs(mi - 0.25) < 0.06) return 'a quarter mile';
    if (Math.abs(mi - 0.5) < 0.08) return 'a half mile';
    if (Math.abs(mi - 0.75) < 0.08) return 'three quarters of a mile';
    if (Math.abs(mi - 1) < 0.1) return '1 mile';
    return (mi < 10 ? mi.toFixed(1) : Math.round(mi)) + ' miles';
  }
  return (mi < 10 ? mi.toFixed(1) : Math.round(mi)) + ' mi';
}
const fmtClock = (d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const fmtDur = (s) => s < 3600 ? Math.round(s / 60) + ' min' : Math.floor(s / 3600) + ' h ' + Math.round((s % 3600) / 60) + ' m';

function arrowSvg(m, color = '#fff') {
  const wrap = (inner) => `<svg viewBox="0 0 100 100">${inner}</svg>`;
  if (m.type === 'arrive') return wrap(`<path d="M30 92 V12" stroke="${color}" stroke-width="8" stroke-linecap="round"/><path d="M34 14 H78 L68 30 L78 46 H34 Z" fill="${color}"/>`);
  if (m.type === 'note') return wrap(`<circle cx="50" cy="50" r="38" fill="none" stroke="${color}" stroke-width="8"/><rect x="45" y="44" width="10" height="30" fill="${color}"/><circle cx="50" cy="31" r="6" fill="${color}"/>`);
  if (m.type === 'roundabout' || m.type === 'rotary') return wrap(`<circle cx="50" cy="42" r="20" fill="none" stroke="${color}" stroke-width="8"/><path d="M50 92 V62" stroke="${color}" stroke-width="8" stroke-linecap="round"/>`);
  if (m.type === 'uturn' || m.modifier === 'uturn') {
    const left = (m.angle || -180) <= 0;
    const d = left ? 'M64 92 V45 A16 16 0 0 0 32 45 V62' : 'M36 92 V45 A16 16 0 0 1 68 45 V62';
    const tip = left ? 32 : 68;
    return wrap(`<path d="${d}" fill="none" stroke="${color}" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/><path d="M${tip - 13} 60 L${tip + 13} 60 L${tip} 78 Z" fill="${color}"/>`);
  }
  const th = (m.type === 'depart' ? 0 : m.angle || 0) * Math.PI / 180;
  const ex = 50 + 28 * Math.sin(th), ey = 52 - 28 * Math.cos(th);
  const tx = ex + 16 * Math.sin(th), ty = ey - 16 * Math.cos(th);
  const b1 = [ex + 14 * Math.cos(th), ey + 14 * Math.sin(th)], b2 = [ex - 14 * Math.cos(th), ey - 14 * Math.sin(th)];
  const stem = m.type === 'depart' ? `M50 92 L50 ${ey}` : `M50 92 L50 52 L${ex} ${ey}`;
  return wrap(`<path d="${stem}" fill="none" stroke="${color}" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/><path d="M${tx} ${ty} L${b1[0]} ${b1[1]} L${b2[0]} ${b2[1]} Z" fill="${color}" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>`);
}

// ===================================================================== street names from the map
// For turns found from line shape, read the road name at the turn from the rendered map.
const ROAD_LAYERS = new Set(['transportation_name', 'transportation', 'roads']);
function roadName(p) {
  const name = p['name:en'] || p.name || p['pmap:name'] || '';
  let ref = p.ref || '';
  if (ref && p.network) {
    if (/interstate/.test(p.network)) ref = 'I-' + ref.replace(/^I[- ]?/, '');
    else if (/us-highway|US:US/.test(p.network)) ref = 'US-' + ref.replace(/^US[- ]?/, '');
    else if (/us-state|US:OK/.test(p.network)) ref = 'SH-' + ref.replace(/^(OK|SH)[- ]?/, '');
  }
  if (name && ref && !name.includes(ref)) return `${name} (${ref.split(';')[0]})`;
  return name || ref.split(';')[0];
}
function roadFeatures() {
  const style = map.getStyle(); if (!style) return [];
  const out = [];
  for (const [id, src] of Object.entries(style.sources)) {
    if (src.type !== 'vector') continue;
    for (const sl of ROAD_LAYERS) { try { out.push(...map.querySourceFeatures(id, { sourceLayer: sl })); } catch { /* layer not in source */ } }
  }
  return out;
}
function lookupStreet(m, g, feats) {
  if (m.streetFixed || m.type === 'arrive' || m.type === 'note' || (m.tries || 0) > 8) return;
  const at = Nav.pointAt(g, m.dist + 30), outB = Nav.bearingAt(g, m.dist + 40);
  if (!map.getBounds().contains(at)) return;
  m.tries = (m.tries || 0) + 1;
  feats = feats || roadFeatures();
  let best = null;
  for (const f of feats) {
    const name = roadName(f.properties);
    if (!name) continue;
    const lines = f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.type === 'MultiLineString' ? f.geometry.coordinates : [];
    const P = Geo.projector(at[1]);
    for (const ln of lines) for (let i = 0; i < ln.length - 1; i++) {
      const a = ln[i], b = ln[i + 1], e = 0.0006; // quick box reject (~60 m)
      if (at[0] < Math.min(a[0], b[0]) - e || at[0] > Math.max(a[0], b[0]) + e || at[1] < Math.min(a[1], b[1]) - e || at[1] > Math.max(a[1], b[1]) + e) continue;
      const pr = Geo.projectSeg(at, ln[i], ln[i + 1], P);
      if (pr.d > 40) continue;
      const diff = Math.abs(Geo.angDiff(Geo.bearing(ln[i], ln[i + 1]), outB)) % 180;
      const align = Math.min(diff, 180 - diff);
      const score = align + pr.d;
      if (align < 30 && (!best || score < best.score)) best = { score, name };
    }
  }
  if (best) { m.street = best.name; m.streetFixed = true; }
}

// ===================================================================== voice
// Voices: "piper:<model>" = natural neural voice (offline, via Python), "win:<name>" = Windows built-in.
const PIPER_LABELS = {
  'en_GB-alan-medium': 'Alan — British male (butler)', 'en_GB-northern_english_male-medium': 'Northern English male',
  'en_US-ryan-medium': 'Ryan — American male', 'en_US-lessac-medium': 'Lessac — American female', 'en_US-amy-medium': 'Amy — American female',
};
const LINUX = /Linux/.test(navigator.userAgent);
if (LINUX) document.querySelector('#gps-src [data-v=windows]').textContent = 'gpsd';
const Voice = {
  winVoice: null, piper: [],
  async init() {
    this.piper = Bridge.native ? await Bridge.api.tts_voices() : [];
    const load = () => {
      const win = speechSynthesis.getVoices().filter(v => v.lang.startsWith('en'));
      const opts = [
        ...this.piper.map(p => `<option value="piper:${p}">★ ${PIPER_LABELS[p] || p} (natural)</option>`),
        ...win.map(v => `<option value="win:${v.name}">${v.name} (${LINUX ? 'Linux' : 'Windows'})</option>`),
      ];
      $('voice').innerHTML = opts.join('');
      if (!S.settings.voice || !opts.some(o => o.includes(`"${S.settings.voice}"`))) {
        S.settings.voice = this.piper.includes('en_GB-alan-medium') ? 'piper:en_GB-alan-medium' : this.piper.length ? 'piper:' + this.piper[0] : win.length ? 'win:' + win[0].name : '';
      }
      $('voice').value = S.settings.voice;
      if (S.settings.voice.startsWith('piper:')) Bridge.api.tts_preload(S.settings.voice.slice(6));
      this.winVoice = win.find(v => 'win:' + v.name === S.settings.voice) || null;
    };
    load(); speechSynthesis.onvoiceschanged = load;
  },
  clean(text) {
    return text.replace(/\bSt\b/g, 'Street').replace(/\bAve\b/g, 'Avenue').replace(/\bRd\b/g, 'Road')
      .replace(/\bDr\b/g, 'Drive').replace(/\bBlvd\b/g, 'Boulevard').replace(/\bHwy\b/g, 'Highway').replace(/\bPkwy\b/g, 'Parkway')
      .replace(/\bI-(\d+)/g, 'I $1').replace(/\bUS-(\d+)/g, 'U.S. $1').replace(/\bSH-(\d+)/g, 'State Highway $1')
      .replace(/\bNE\b/g, 'Northeast').replace(/\bNW\b/g, 'Northwest').replace(/\bSE\b/g, 'Southeast').replace(/\bSW\b/g, 'Southwest')
      .replace(/\bN\b/g, 'North').replace(/\bS\b/g, 'South').replace(/\bE\b/g, 'East').replace(/\bW\b/g, 'West').replace(/[()]/g, ',');
  },
  say(text, urgent, force) {
    if ((S.settings.muted && !force) || !text) return;
    const t = this.clean(text), v = S.settings.voice || '';
    if (v.startsWith('piper:')) { Bridge.api.tts_speak(t, v.slice(6), !!urgent, S.settings.voiceRate || 1.0); return; }
    if (urgent) speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(t);
    if (this.winVoice) u.voice = this.winVoice;
    u.rate = S.settings.voiceRate || 1.0;
    speechSynthesis.speak(u);
  },
  stop() { speechSynthesis.cancel(); if (Bridge.native) Bridge.api.tts_stop(); },
  // Personality: "standard" or "butler"
  p(key, a = {}) {
    const butler = S.settings.persona === 'butler';
    const h = butler && S.settings.honorific ? ', ' + S.settings.honorific : '';
    const hr = new Date().getHours(), tod = hr < 12 ? 'morning' : hr < 18 ? 'afternoon' : 'evening';
    const P = butler ? {
      greet: `Good ${tod}${h}. Navigation systems are online.`,
      start: `Very good${h}. Setting course for ${a.dest}. ${a.mi} miles, arriving at approximately ${a.eta}. ${a.first}.`,
      arrive: `We have arrived${h}.`, off: `It appears we have left the route${h}.`, back: 'Back on course.',
      reroute: 'Recalculating.', yes: `Yes${h}?`, nope: `My apologies${h}, I didn't catch that.`, ok: `Right away${h}.`,
      stopped: `Navigation ended${h}.`, noroute: `I'm afraid there's no route selected${h}.`,
      remain: `${a.mi} miles remaining${h}. We should arrive at about ${a.eta}.`,
      searching: `Searching for ${a.q}.`, notfound: `I'm sorry${h}, I couldn't find ${a.q}.`,
      noinet: `I'm afraid I need an internet connection to plot a new course${h}.`,
    } : {
      greet: '', start: `Starting route to ${a.dest}. ${a.mi} miles. ${a.first}.`,
      arrive: 'You have arrived at your destination.', off: 'You are off route. Return to the route.', back: 'Back on route.',
      reroute: 'Rerouting.', yes: 'Yes?', nope: "Sorry, I didn't catch that.", ok: 'OK.', stopped: 'Navigation ended.',
      noroute: 'No route is selected.', remain: `${a.mi} miles remaining. Arriving at ${a.eta}.`,
      searching: `Searching for ${a.q}.`, notfound: `Couldn't find ${a.q}.`, noinet: 'An internet connection is needed to calculate a new route.',
    };
    return P[key];
  },
};

// ===================================================================== GPS
const GPS = {
  async set(mode) {
    this.stopAll();
    S.settings.gps = mode; saveSettings();
    $('serial-opts').classList.toggle('hidden', mode !== 'serial');
    $('sim-opts').classList.toggle('hidden', mode !== 'sim');
    segSet('gps-src', mode);
    if (mode === 'serial') { await refreshPorts(); setGpsChip('GPS: choose port', 'warn'); }
    else if (mode === 'windows') this.startWindows();
    else if (mode === 'sim') this.startSim();
    else setGpsChip('GPS: off', '');
  },
  stopAll() {
    Bridge.api.gps_stop();
    if (S.geoWatch != null) { navigator.geolocation.clearWatch(S.geoWatch); S.geoWatch = null; }
    if (S.sim) { clearInterval(S.sim.timer); S.sim = null; }
  },
  startWindows() {
    if (LINUX) { setGpsChip('GPS: waiting…', 'warn'); Bridge.api.gps_start('gpsd', 0); return; }   // gpsd shares one GPS between programs
    if (!navigator.geolocation) return setGpsChip('GPS: unavailable', 'bad');
    setGpsChip('GPS: waiting…', 'warn');
    S.geoWatch = navigator.geolocation.watchPosition((pos) => {
      const c = pos.coords;
      onFix({ lat: c.latitude, lon: c.longitude, speed: c.speed, course: Number.isFinite(c.heading) ? c.heading : null, acc: c.accuracy, t: pos.timestamp });
    }, (err) => {
      setGpsChip('GPS: ' + (err.code === 1 ? 'permission denied' : 'no fix'), 'bad');
      $('gps-status').textContent = err.code === 1 ? 'Turn on Windows Settings → Privacy & security → Location, and allow desktop apps.' : err.message;
    }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
  },
  startSim() {
    if (!S.route) { setGpsChip('GPS: sim (pick a route)', 'warn'); $('gps-status').textContent = 'Choose a route in Routes, then press Start or Simulate.'; return; }
    const startAt = S.lastState && S.navigating ? S.lastState.progress : 0;
    S.sim = { d: startAt, timer: setInterval(() => {
      const g = S.route.geom, v = S.settings.simMph * 0.44704;
      // slow down for sharp turns like a real driver
      const nm = S.route.maneuvers.find(m => m.dist > S.sim.d && m.type !== 'depart');
      const near = nm && nm.dist - S.sim.d < 60 && Math.abs(nm.angle || 0) > 45;
      const spd = near ? Math.min(v, 9) : v;
      S.sim.d = Math.min(g.length, S.sim.d + spd);
      const p = Nav.pointAt(g, S.sim.d);
      onFix({ lat: p[1], lon: p[0], speed: S.sim.d >= g.length ? 0 : spd, course: Nav.bearingAt(g, S.sim.d), acc: 5, t: Date.now(), sim: true });
    }, 1000) };
    setGpsChip('GPS: simulating', 'ok');
  },
};

function setGpsChip(text, cls) { const c = $('chip-gps'); c.textContent = text; c.className = 'chip ' + (cls || ''); }

async function refreshPorts() {
  const ports = await Bridge.api.list_ports();
  $('ser-port').innerHTML = ports.length ? ports.map(p => `<option value="${p.device}">${p.device} — ${p.desc}</option>`).join('') : '<option value="">No serial ports found</option>';
  if (S.settings.port && ports.some(p => p.device === S.settings.port)) $('ser-port').value = S.settings.port;
  $('ser-baud').value = S.settings.baud;
}

// Called from Python with serial GPS data
window.OKNav = {
  onNativeGps(msg) {
    if (msg.type === 'fix') onFix(msg);
    else if (msg.type === 'nofix') setGpsChip(`GPS: no fix (${msg.sats || 0} sats)`, 'warn');
    else if (msg.type === 'status') { $('gps-status').textContent = msg.text; if (/error/i.test(msg.text)) setGpsChip('GPS: error', 'bad'); }
  },
};

// ===================================================================== core fix handler
let lastStreetLookup = 0, lastFixAt = 0;
function onFix(fix) {
  if (fix.speed == null && S.lastFix) { const dt = (fix.t - S.lastFix.t) / 1000; if (dt > 0) fix.speed = Geo.dist([S.lastFix.lon, S.lastFix.lat], [fix.lon, fix.lat]) / dt; }
  // Heading: only trust it while moving (> ~3 mph). Parked, GPS drift of a few feet makes a
  // random "course" that would spin the arrow and map, so we hold the last good heading instead.
  const moving = fix.sim || (fix.speed || 0) > 1.5;
  if (moving) {
    if (fix.course == null || !Number.isFinite(fix.course)) {
      const ref = S.headingFrom;
      fix.course = ref && Geo.dist(ref, [fix.lon, fix.lat]) > 5 ? Geo.bearing(ref, [fix.lon, fix.lat]) : S.heading;
    }
    if (fix.course != null && Number.isFinite(fix.course)) S.heading = fix.course;
    if (!S.headingFrom || Geo.dist(S.headingFrom, [fix.lon, fix.lat]) > 5) S.headingFrom = [fix.lon, fix.lat];
  } else {
    S.headingFrom = null;
  }
  fix.course = S.heading != null ? S.heading : null;
  fix.moving = moving;
  S.lastFix = fix; lastFixAt = Date.now();
  Reports.onFix(fix);
  if (!fix.sim) setGpsChip(`GPS: ${fix.sats ? fix.sats + ' sats' : 'fix'} ±${Math.round((fix.acc || 0) / FT)} ft`, 'ok');

  $('s-speed').textContent = fix.speed != null ? Math.round(fix.speed / 0.44704) : '--';
  vehicle.setLngLat([fix.lon, fix.lat]).addTo(map);

  let pos = [fix.lon, fix.lat];
  if (S.navigating && S.tracker) {
    const st = S.tracker.update(fix);
    S.lastState = st;
    if (st.onRoute && st.distToRoute < 25) pos = st.snapped; // snap marker onto route line
    vehicle.setLngLat(pos);
    updateGuidance(st, fix);
    EventMode.onState(st, fix);
    Search.maybeReroute(st, fix);
    drawRoute();
    if (Date.now() - lastStreetLookup > 1500) {
      lastStreetLookup = Date.now();
      const ms = S.route.maneuvers;
      const todo = ms.slice(Math.max(0, st.nextIndex - 1), st.nextIndex + 3).filter(m => !m.streetFixed && m.dist - st.progress < 2500);
      if (todo.length) { const feats = roadFeatures(); todo.forEach(m => lookupStreet(m, S.route.geom, feats)); }
    }
  }
  vehicle.setRotation(fix.course || 0);
  if (S.follow && !CommandPost.on()) followCamera(pos, fix);
  if (Date.now() - lastPanelAt > 3000) { lastPanelAt = Date.now(); if (!S.navigating) EventMode.refresh(); Aprs.renderPanel(); }
}
let lastPanelAt = 0;

function followCamera(pos, fix) {
  const mph = (fix.speed || 0) / 0.44704;
  const zoom = S.navigating ? (mph > 60 ? 15 : mph > 40 ? 15.6 : mph > 20 ? 16.3 : 16.8) : Math.max(map.getZoom(), 14);
  // Heading up whenever following GPS (with or without a route). Only turn the map while moving
  // faster than ~3 mph: a stopped receiver's heading wanders and would spin the map.
  const headingUp = !S.settings.northUp;
  // fix.course is the held heading from onFix, so the vehicle arrow always points straight up
  const bearing = headingUp ? (fix.course != null ? fix.course : map.getBearing()) : 0;
  const h = map.getContainer().clientHeight;
  map.easeTo({ center: pos, zoom, bearing, pitch: S.navigating && headingUp ? 50 : 0,
    offset: headingUp ? [0, h * (S.navigating ? 0.22 : 0.15)] : [0, 0], duration: 950, easing: (t) => t });
}

// ===================================================================== guidance
function updateGuidance(st, fix) {
  const r = S.route, m = st.next, d = st.distToNext;
  const card = $('guidance');
  card.classList.remove('hidden');
  $('g-arrow').innerHTML = arrowSvg(m);
  $('g-dist').textContent = m.type === 'depart' ? '' : fmtDist(d);
  $('g-text').textContent = Nav.instruction(m);
  const v = Math.max(fix.speed || 0, 8);
  card.classList.toggle('now', d < Math.max(60, v * 6) && m.type !== 'depart');
  card.classList.toggle('soon', d < Math.max(250, v * 15));
  const a = st.after;
  if (a && a.dist - m.dist < 400 && m.type !== 'depart') { $('g-then').classList.remove('hidden'); $('g-then').innerHTML = 'Then ' + arrowSvg(a) + ' ' + Nav.instruction(a); }
  else $('g-then').classList.add('hidden');

  $('s-remain').textContent = (st.remaining / MI).toFixed(st.remaining < 10 * MI ? 1 : 0);
  $('s-eta').textContent = fmtClock(new Date(Date.now() + st.etaSec * 1000));
  $('s-eta-lbl').textContent = 'arrival · ' + fmtDur(st.etaSec);

  // off route
  const off = $('offroute');
  if (st.offRoute) {
    const near = Nav.snapGlobal(r.geom, [fix.lon, fix.lat]);
    off.classList.remove('hidden');
    off.textContent = `Off route — route is ${fmtDist(near.d)} ${Geo.compass(Geo.bearing([fix.lon, fix.lat], near.pt))}`;
    map.getSource('rejoin') && map.getSource('rejoin').setData(lineFC([[fix.lon, fix.lat], near.pt]));
    if (!S.offAnnounced) { Voice.say(Voice.p('off'), true); S.offAnnounced = true; }
  } else {
    if (S.offAnnounced) { Voice.say(Voice.p('back'), true); S.offAnnounced = false; }
    off.classList.add('hidden');
    map.getSource('rejoin') && map.getSource('rejoin').setData(lineFC([]));
  }

  // arrival
  if (st.arrived && !S.spoken.arrived) {
    S.spoken.arrived = true;
    $('arrived').classList.remove('hidden');
    Voice.say(Voice.p('arrive'), true);
    setTimeout(() => $('arrived').classList.add('hidden'), 8000);
  }
  if (st.offRoute || m.type === 'depart') { highlightTurn(st.nextIndex); return; }

  // voice prompts: far / near / now
  const sp = S.spoken[st.nextIndex] || (S.spoken[st.nextIndex] = {});
  const prev = r.maneuvers[st.nextIndex - 1];
  const gap = prev ? m.dist - prev.dist : m.dist;
  const farT = v > 22 ? 2 * MI : v > 15 ? MI : 0.5 * MI;
  const nearT = Math.max(150, v * 15), nowT = Math.max(25, v * 4.5);
  const text = Nav.instruction(m);
  const then = a && a.dist - m.dist < 200 ? ', then ' + Nav.instruction(a).replace(/^(\w)/, (c) => c.toLowerCase()) : '';
  if (m.type === 'arrive') {
    if (!sp.near && d < nearT) { sp.near = true; Voice.say(`In ${fmtDist(d, true)}, you will arrive at your destination.`); }
  } else if (!sp.now && d <= nowT) { sp.now = sp.near = sp.far = true; Voice.say(text + then, true); }
  else if (!sp.near && d <= nearT && d > nowT * 1.5) { sp.near = sp.far = true; Voice.say(`In ${fmtDist(d, true)}, ${lc(text)}${then}`); }
  else if (!sp.far && d <= farT && d > nearT * 2 && gap > farT * 0.6) { sp.far = true; Voice.say(`In ${fmtDist(d, true)}, ${lc(text)}`); }
  highlightTurn(st.nextIndex);
}
const lc = (s) => s.charAt(0).toLowerCase() + s.slice(1);

// ===================================================================== navigation control
async function startNav(simulate) {
  if (!S.route) return toast('Pick a route first');
  if (CommandPost.on()) return toast('Turn off Command Post mode (Settings) to navigate');
  closeDrawers();
  S.tracker = new Nav.Tracker(S.route);
  S.navigating = true; S.follow = true; S.spoken = {}; S.offAnnounced = false; S.lastState = null;
  $('btn-stop').classList.remove('hidden');
  $('btn-center').classList.add('hidden');
  Bridge.api.keep_awake(true);
  if (simulate || S.settings.gps === 'sim') await GPS.set('sim');
  else if (S.settings.gps === 'off') { toast('No GPS source selected — open Settings to choose one'); openDrawer('d-settings'); }
  const first = S.route.maneuvers[0];
  if (S.lastFix || simulate) {
    map.jumpTo({ center: S.lastFix ? [S.lastFix.lon, S.lastFix.lat] : S.route.geom.pts[0], zoom: 16 });
    setTimeout(() => lookupStreet(first, S.route.geom), 1500);
  }
  const etaS = S.route.geom.length / 20;
  Voice.say(Voice.p('start', { dest: S.route.name.replace(/^To: /, ''), mi: (S.route.geom.length / MI).toFixed(1), eta: fmtClock(new Date(Date.now() + etaS * 1000)), first: Nav.instruction(first) }), true);
  renderTurnList();
}

function stopNav() {
  S.navigating = false; S.tracker = null; S.lastState = null;
  if (S.sim) GPS.set('off');
  $('btn-stop').classList.add('hidden');
  $('guidance').classList.add('hidden'); $('offroute').classList.add('hidden');
  ['s-remain', 's-eta'].forEach(id => $(id).textContent = '--'); $('s-eta-lbl').textContent = 'arrival';
  Bridge.api.keep_awake(CommandPost.on());
  Voice.stop();
  map.easeTo({ pitch: 0, bearing: 0, offset: [0, 0] });
  drawRoute(); renderTurnList(); EventMode.refresh();
}

// ===================================================================== routes UI
async function refreshRouteList() {
  S.routeIndex = await Bridge.api.list_routes();
  const sel = S.route && S.route.id, shown = Routes.ids(), many = S.routeIndex.length > 1;
  $('route-list').innerHTML = (many ? `<p class="hint">Tick every distance in your event to see them together.</p>${Routes.multi() ? '<button id="rt-only" class="btn">Show only the selected one</button>' : ''}` : '') + (S.routeIndex.length ? S.routeIndex.map(r => `
    <div class="ritem ${r.id === sel ? 'sel' : ''}" data-id="${r.id}">${many ? `<input type="checkbox" aria-label="Show ${esc(r.name)} on the map" ${shown.includes(r.id) ? 'checked' : ''}>` : ''}${Routes.multi() && Routes.color(r.id) ? `<i class="rdot" style="background:${Routes.color(r.id)}"></i>` : ''}<div class="rn">${esc(r.name)}</div><div class="rk">${r.km ? (r.km / 1.609344).toFixed(1) + ' mi' : ''}</div></div>`).join('')
    : '<p class="hint">No routes yet. Import a file to get started.</p>');
  if ($('rt-only')) $('rt-only').onclick = Routes.only;
  $('route-list').querySelectorAll('.ritem').forEach(el => {
    el.onclick = () => { if (Routes.multi() && Routes.ids().includes(el.dataset.id)) Routes.keepAll(); selectRoute(el.dataset.id); };
    const cb = el.querySelector('input');
    if (cb) { cb.onclick = (e) => e.stopPropagation(); cb.onchange = async () => { await Routes.tick(el.dataset.id, cb.checked); refreshRouteList(); }; }
  });
}
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function selectRoute(id, fit = true) {
  if (S.navigating) stopNav();
  const stored = await Bridge.api.load_route(id);
  S.route = Nav.prepare(stored);
  EventMode.onSelect(stored, S.route);
  await Routes.refresh();
  Aprs.routeChanged();
  S.settings.lastRoute = id; saveSettings();
  drawRoute();
  if (fit) overview();
  $('route-detail').classList.remove('hidden');
  $('rd-name').textContent = S.route.name;
  const turns = S.route.maneuvers.filter(m => !['depart', 'arrive'].includes(m.type)).length;
  $('rd-meta').textContent = `${(S.route.geom.length / MI).toFixed(1)} mi · ${turns} turns · ${stored.source === 'osrm' ? 'road-snapped (street names)' : 'from file: ' + (stored.source || '')}`;
  const w = [];
  if (stored.outside > 0.5) w.push(`Most of this route (${Math.round(stored.outside * 100)}%) is outside Oklahoma, so the offline map won't cover it.`);
  if (stored.sparse && stored.source !== 'osrm') w.push('This file only has waypoints, not a road-following line. When you are online, press <b>Snap to roads</b> for accurate turns.');
  $('rd-warn').innerHTML = w.join('<br>'); $('rd-warn').classList.toggle('hidden', !w.length);
  $('rd-snap').classList.toggle('hidden', stored.source === 'osrm');
  renderTurnList();
  refreshRouteList();
}

function clearRoute() {
  S.route = null; EventMode.onClear(); Routes.refresh(); drawRoute(); $('route-detail').classList.add('hidden'); refreshRouteList();
}

function renderTurnList() {
  if (!S.route) return;
  const ms = S.route.maneuvers, nextI = S.navigating && S.lastState ? S.lastState.nextIndex : -1;
  $('rd-turns').innerHTML = ms.map((m, i) => `<li data-i="${i}" class="${i < nextI ? 'passed' : i === nextI ? 'next' : ''}">${arrowSvg(m, 'currentColor')}<span>${esc(Nav.instruction(m))}</span><span class="td">${fmtDist(m.dist)}</span></li>`).join('');
  $('rd-turns').querySelectorAll('li').forEach(li => li.onclick = () => {
    const m = ms[+li.dataset.i]; S.follow = false; $('btn-center').classList.toggle('hidden', !S.navigating);
    map.flyTo({ center: Nav.pointAt(S.route.geom, m.dist), zoom: 17, duration: 800 });
    map.once('idle', () => { lookupStreet(m, S.route.geom); li.querySelector('span').textContent = Nav.instruction(m); });
  });
}
let lastHighlight = -1;
function highlightTurn(i) { if (i !== lastHighlight) { lastHighlight = i; if ($('d-routes').classList.contains('open')) renderTurnList(); } }

async function importFiles(files, stay, pick) {
  const stations = files.filter(f => /\.sagstation$/i.test(f.name));
  if (stations.length) { openDrawer('d-reports'); await Stations.add(stations); return { n: 0, id: null, ids: [] }; }
  const event = files.find(f => /\.sagevent$/i.test(f.name));
  if (event) { await CommandPost.openFile(event); return { n: 0, id: null, ids: [] }; }
  let n = 0, lastId = null; const ids = [], parsed = [], used = {};
  for (const f of files) {
    try { const l = await Parsers.parseFile(f); parsed.push([f, l]); for (const r of l) used[r.name] = (used[r.name] || 0) + 1; }
    catch (e) { console.error(e); toast(`Couldn't read ${f.name}: ${e.message}`); }
  }
  // the routes this one will be shown beside count too
  if (parsed.length === 1 && Routes.multi()) for (const r of Routes.list()) if (!stay || !S.route || r.id !== S.route.id) used[r.name] = (used[r.name] || 0) + 1;
  for (const [f, routes] of parsed) {
    try {
      if (!routes.length) { toast(`${f.name}: no route line found`); continue; }
      for (const r of routes) {
        const g = Nav.buildGeometry(r.points);
        // files of one event often all carry the same name inside, so use the file's own name instead
        if (used[r.name] > 1) { const file = f.name.replace(/\.[^.]+$/, ''); r.name = routes.length > 1 ? `${file} (${(g.length / MI).toFixed(0)} mi)` : file; }
        const outside = r.points.filter(p => p[0] < OK_STRICT[0] || p[0] > OK_STRICT[2] || p[1] < OK_STRICT[1] || p[1] > OK_STRICT[3]).length / r.points.length;
        const spacing = g.length / Math.max(1, g.pts.length - 1);
        lastId = await Bridge.api.save_route({ name: r.name, points: g.pts.map(p => [+p[0].toFixed(6), +p[1].toFixed(6)]), turnPoints: r.turnPoints, waypoints: r.waypoints,
          km: g.length / 1000, source: f.name, outside, sparse: !!r.sparse || spacing > 600 });
        ids.push({ id: lastId, len: g.length }); n++;
      }
    } catch (e) { console.error(e); toast(`Couldn't read ${f.name}: ${e.message}`); }
  }
  if (n) {
    toast(`Imported ${n} route${n > 1 ? 's' : ''}`); S.routeIndex = await Bridge.api.list_routes();
    // several at once are the distances of one event: show them all. One more joins the ones already shown.
    if (n > 1) { S.settings.routesShown = ids.map(r => r.id); lastId = (pick ? pick(ids) : ids.reduce((a, b) => (b.len > a.len ? b : a))).id; }
    else if (!stay && Routes.multi()) S.settings.routesShown = [...Routes.ids(), lastId];
    await selectRoute(lastId); if (!stay) openDrawer('d-routes');
  }
  return { n, id: lastId, ids: ids.map(r => r.id) };
}

async function snapCurrent() {
  if (!S.route) return;
  if (!(await checkOnline())) return toast('Snap to roads needs an internet connection');
  const btn = $('rd-snap'); btn.disabled = true;
  try {
    const stored = await Bridge.api.load_route(S.route.id);
    const { route, maxDeviation } = await Nav.snapToRoads(stored, (p) => btn.textContent = `Snapping… ${p}%`);
    route.outside = stored.outside;
    const id = await Bridge.api.save_route(route);
    await selectRoute(id);
    toast(maxDeviation > 250 ? `Snapped. Warning: in places it differs from the original by ${fmtDist(maxDeviation)} — check the line on the map.` : 'Snapped to roads ✓ (saved as a new route)');
  } catch (e) { toast('Snap failed: ' + e.message); }
  btn.disabled = false; btn.textContent = '🛣 Snap to roads';
}

function overview() {
  if (!S.route) return;
  S.follow = false;
  if (S.navigating) $('btn-center').classList.remove('hidden');
  const b = new maplibregl.LngLatBounds();
  for (const g of Routes.multi() ? Routes.list().map(r => r.geom) : [S.route.geom]) g.pts.forEach(p => b.extend(p));
  map.fitBounds(b, { padding: { top: 140, bottom: 60, left: $('d-routes').classList.contains('open') ? 470 : 60, right: 90 }, bearing: 0, pitch: 0, duration: 700, maxZoom: 16 });
}

// ===================================================================== small UI helpers
let toastTimer;
function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.remove('hidden'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), 4500); }
function openDrawer(id) { closeDrawers(id); $(id).classList.add('open'); if (id === 'd-routes') renderTurnList(); }
function closeDrawers(except) { document.querySelectorAll('.drawer').forEach(d => d.id !== except && d.classList.remove('open')); }
function segSet(id, v) { $(id).querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === v)); }
function saveSettings() { Bridge.api.save_settings(S.settings); }

function wireUI() {
  $('btn-routes').onclick = () => $('d-routes').classList.contains('open') ? closeDrawers() : openDrawer('d-routes');
  $('btn-settings').onclick = () => $('d-settings').classList.contains('open') ? closeDrawers() : openDrawer('d-settings');
  $('chip-gps').onclick = $('chip-map').onclick = () => openDrawer('d-settings');
  document.querySelectorAll('.close').forEach(b => b.onclick = () => closeDrawers());
  $('btn-stop').onclick = stopNav;
  $('btn-help').onclick = async () => { if (!Bridge.api.open_manual || !(await Bridge.api.open_manual())) toast('The manual was not found (web\\manual\\manual.html)'); };
  $('btn-mute').onclick = () => { S.settings.muted = !S.settings.muted; $('btn-mute').textContent = S.settings.muted ? '🔇' : '🔊'; if (S.settings.muted) Voice.stop(); saveSettings(); };
  $('btn-zoomin').onclick = () => { map.zoomIn(); };
  $('btn-zoomout').onclick = () => { map.zoomOut(); };
  $('btn-orient').onclick = () => { S.settings.northUp = !S.settings.northUp; $('btn-orient').textContent = S.settings.northUp ? 'N' : '⬆'; saveSettings(); if (S.settings.northUp) map.easeTo({ bearing: 0, pitch: 0, offset: [0, 0] }); else if (S.follow && S.lastFix) followCamera([S.lastFix.lon, S.lastFix.lat], S.lastFix); };
  $('btn-overview').onclick = overview;
  $('btn-center').onclick = recenter;
  $('btn-full').onclick = () => Bridge.api.toggle_fullscreen();

  $('file-in').onchange = (e) => { importFiles([...e.target.files]); e.target.value = ''; };
  $('rd-start').onclick = () => startNav(false);
  $('rd-sim').onclick = () => startNav(true);
  $('rd-reverse').onclick = async () => { const s = await Bridge.api.load_route(S.route.id); const id = await Bridge.api.save_route(Nav.reverse(s)); await selectRoute(id); toast('Reversed copy saved'); };
  $('rd-delete').onclick = async () => {
    const b = $('rd-delete');
    const used = (S.settings.cpEvents || []).find(e => [e.data.route, ...(e.data.routes || [])].includes(S.route.id));
    if (used) return toast(`The saved event “${used.name}” uses this route. Delete that event first (Command Post → Events).`);
    if (b.dataset.armed !== '1') { b.dataset.armed = '1'; b.textContent = 'Tap again to delete'; setTimeout(() => { b.dataset.armed = ''; b.textContent = 'Delete'; }, 3000); return; }
    b.dataset.armed = ''; b.textContent = 'Delete';
    if (S.navigating) stopNav();
    const left = Routes.ids().filter(x => x !== S.route.id);
    await Bridge.api.delete_route(S.route.id);
    if (left.length) { S.settings.routesShown = left; S.routeIndex = await Bridge.api.list_routes(); await selectRoute(left[0]); } else clearRoute();
  };
  $('rd-rename').onclick = () => {
    const h = $('rd-name'); h.contentEditable = 'true'; h.focus(); document.getSelection().selectAllChildren(h);
    const done = async () => { h.contentEditable = 'false'; const s = await Bridge.api.load_route(S.route.id); s.name = h.textContent.trim() || s.name; S.route.name = s.name; await Bridge.api.save_route(s); await Routes.refresh(); refreshRouteList(); };
    h.onblur = done; h.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); h.blur(); } };
  };
  $('rd-snap').onclick = snapCurrent;

  $('gps-src').querySelectorAll('button').forEach(b => b.onclick = () => GPS.set(b.dataset.v));
  $('ser-refresh').onclick = refreshPorts;
  $('ser-connect').onclick = async () => {
    S.settings.port = $('ser-port').value; S.settings.baud = $('ser-baud').value; saveSettings();
    if (!S.settings.port) return toast('Plug in the GPS and press ↻');
    const r = await Bridge.api.gps_start(S.settings.port, +S.settings.baud);
    if (r !== 'ok') toast(r); else setGpsChip('GPS: connecting…', 'warn');
  };
  $('sim-spd').oninput = (e) => { S.settings.simMph = +e.target.value; $('sim-spd-lbl').textContent = e.target.value; saveSettings(); };
  $('map-src').querySelectorAll('button').forEach(b => b.onclick = () => { S.settings.mapSrc = b.dataset.v; segSet('map-src', b.dataset.v); saveSettings(); applyMapStyle(); });
  $('theme').querySelectorAll('button').forEach(b => b.onclick = () => { S.settings.theme = b.dataset.v; segSet('theme', b.dataset.v); saveSettings(); applyMapStyle(); });
  const styleUI = () => { const v = S.settings.mapStyle || 'standard'; $('key-google').classList.toggle('hidden', !v.startsWith('google')); $('key-azure').classList.toggle('hidden', !v.startsWith('azure')); };
  $('map-style').value = S.settings.mapStyle || 'standard'; styleUI();
  $('google-key').value = S.settings.googleKey || ''; $('azure-key').value = S.settings.azureKey || '';
  $('map-style').onchange = (e) => { S.settings.mapStyle = e.target.value; styleUI(); saveSettings(); applyMapStyle(true); };
  $('google-key').onchange = (e) => { S.settings.googleKey = e.target.value.trim(); S.settings.googleSessions = {}; saveSettings(); applyMapStyle(true); };
  $('azure-key').onchange = (e) => { S.settings.azureKey = e.target.value.trim(); saveSettings(); applyMapStyle(true); };
  $('voice').onchange = (e) => { S.settings.voice = e.target.value; if (e.target.value.startsWith('piper:')) Bridge.api.tts_preload(e.target.value.slice(6));Voice.winVoice = speechSynthesis.getVoices().find(v => 'win:' + v.name === e.target.value) || null; saveSettings(); };
  $('voice-test').onclick = () => Voice.say((S.settings.persona === 'butler' ? Voice.p('greet') + ' ' : '') + 'In a half mile, turn right onto North Lincoln Boulevard.', true, true);
  segSet('persona', S.settings.persona || 'standard');
  $('persona').querySelectorAll('button').forEach(b => b.onclick = () => { S.settings.persona = b.dataset.v; segSet('persona', b.dataset.v); saveSettings(); });
  $('honorific').value = S.settings.honorific ?? 'sir';
  $('honorific').onchange = (e) => { S.settings.honorific = e.target.value; saveSettings(); };
  $('voice-rate').value = S.settings.voiceRate || 1; $('voice-rate').oninput = (e) => { S.settings.voiceRate = +e.target.value; saveSettings(); };

  // drag & drop import
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; $('drop').classList.remove('hidden'); });
  window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop').classList.add('hidden'); } });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => { e.preventDefault(); dragDepth = 0; $('drop').classList.add('hidden'); importFiles([...e.dataTransfer.files]); });

  window.addEventListener('keydown', (e) => {
    if (e.target.isContentEditable || /INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) return;
    if (e.key === ' ') { e.preventDefault(); recenter(); }
    else if (e.key === '+' || e.key === '=') map.zoomIn();
    else if (e.key === '-') map.zoomOut();
    else if (e.key.toLowerCase() === 'm') $('btn-mute').click();
    else if (e.key.toLowerCase() === 'o') overview();
    else if (e.key === 'F11') { e.preventDefault(); Bridge.api.toggle_fullscreen(); }
    else if (e.key === 'Escape') { closeDrawers(); $('search').classList.add('hidden'); }
  });

  // user panning breaks follow mode
  map.on('dragstart', () => { S.follow = false; $('btn-center').classList.remove('hidden'); });
}

function recenter() {
  if (CommandPost.on()) return CommandPost.fit();
  S.follow = true; $('btn-center').classList.add('hidden');
  if (S.lastFix) followCamera(S.navigating && S.lastState && S.lastState.onRoute ? S.lastState.snapped : [S.lastFix.lon, S.lastFix.lat], S.lastFix);
}

// ===================================================================== startup
(async function main() {
  await Bridge.init();
  Object.assign(S.settings, await Bridge.api.load_settings());
  S.offline = await Bridge.api.offline_info();
  registerProtocols();

  if (!document.createElement('canvas').getContext('webgl2')) {   // say why, instead of an empty window
    const d = document.createElement('div');
    d.id = 'no-graphics'; d.style.cssText = 'position:fixed;inset:0;z-index:999;display:grid;place-items:center;padding:40px;background:#fff;color:#111;font-size:20px;text-align:center';
    d.textContent = "SAG NAV can't draw the map because this computer's graphics driver isn't working. Install or update the graphics driver, restart the computer, then open SAG NAV again.";
    document.body.append(d);
  }
  map = new maplibregl.Map({
    container: 'map', style: { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#1b2027' } }] },
    center: [-97.5, 35.5], zoom: 6.6, maxBounds: OK_BOUNDS, attributionControl: { compact: true }, fadeDuration: 0,
  });
  map.addControl(new maplibregl.ScaleControl({ unit: 'imperial' }), 'bottom-left');
  vehicle = makeVehicle();
  wireUI();
  Search.wire();
  await Voice.init();
  VoiceCmd.init();
  EventMode.wire();
  await Demo.prepare();
  await Reports.wire();
  Aprs.wire();
  CommandPost.wire();
  if (S.settings.persona === 'butler') setTimeout(() => Voice.say(Voice.p('greet')), 3500);

  segSet('map-src', S.settings.mapSrc); segSet('theme', S.settings.theme);
  $('btn-mute').textContent = S.settings.muted ? '🔇' : '🔊';
  $('btn-orient').textContent = S.settings.northUp ? 'N' : '⬆';
  $('sim-spd').value = S.settings.simMph; $('sim-spd-lbl').textContent = S.settings.simMph;
  $('offline-info').innerHTML = S.offline.available
    ? `Offline Oklahoma map installed (${S.offline.mb} MB).`
    : `Offline map not installed yet. Run <b>${LINUX ? 'install-linux.sh' : 'Get Offline Map.bat'}</b> in the app folder (one-time download).`;

  await applyMapStyle(true);
  setInterval(() => applyMapStyle(false), 30000); // re-check connectivity and day/night
  window.addEventListener('online', () => applyMapStyle(false));
  window.addEventListener('offline', () => applyMapStyle(false));

  await refreshRouteList();
  if (S.settings.lastRoute && S.routeIndex.some(r => r.id === S.settings.lastRoute)) await selectRoute(S.settings.lastRoute, true);
  Demo.start();
  const gpsMode = S.settings.gps === 'sim' ? 'off' : S.settings.gps;
  await GPS.set(gpsMode);
  if (gpsMode === 'serial' && S.settings.port) $('ser-connect').click();

  // GPS watchdog
  setInterval(() => { if (S.settings.gps !== 'off' && lastFixAt && Date.now() - lastFixAt > 5000) setGpsChip('GPS: signal lost', 'bad'); }, 2000);
  if (!S.routeIndex.length) openDrawer('d-routes');
})();

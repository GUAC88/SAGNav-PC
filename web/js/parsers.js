// Route file import: GPX, TCX, KML, KMZ, GeoJSON, CSV.
// Each parser returns [{ name, points: [[lon,lat],...], turnPoints: [{lon,lat,name,desc}], waypoints: [...] }]
'use strict';

const Parsers = (() => {
  const xml = (text) => {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.querySelector('parsererror')) throw new Error('Not valid XML');
    return doc;
  };
  // namespace-agnostic element helpers
  const all = (el, tag) => Array.from(el.getElementsByTagNameNS('*', tag));
  const first = (el, tag) => el.getElementsByTagNameNS('*', tag)[0] || null;
  const txt = (el, tag) => { const e = first(el, tag); return e ? e.textContent.trim() : ''; };
  const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
  const validPt = (lon, lat) => lon !== null && lat !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;

  // ------------------------------------------------------------- GPX
  function gpx(text, fileName) {
    const d = xml(text);
    const out = [];
    const wpts = all(d, 'wpt').map(w => ({
      lon: num(w.getAttribute('lon')), lat: num(w.getAttribute('lat')), name: txt(w, 'name'), desc: txt(w, 'desc') || txt(w, 'cmt'),
    })).filter(w => validPt(w.lon, w.lat));

    for (const trk of all(d, 'trk')) {
      const pts = [];
      for (const p of all(trk, 'trkpt')) {
        const lon = num(p.getAttribute('lon')), lat = num(p.getAttribute('lat'));
        if (validPt(lon, lat)) pts.push([lon, lat]);
      }
      if (pts.length > 1) out.push({ name: txt(trk, 'name') || fileName, points: pts, turnPoints: [], waypoints: wpts });
    }
    for (const rte of all(d, 'rte')) {
      const pts = [], turns = [];
      for (const p of all(rte, 'rtept')) {
        const lon = num(p.getAttribute('lon')), lat = num(p.getAttribute('lat'));
        if (!validPt(lon, lat)) continue;
        pts.push([lon, lat]);
        const name = txt(p, 'name'), desc = txt(p, 'desc') || txt(p, 'cmt');
        if (name || desc) turns.push({ lon, lat, name, desc });
        // Garmin route extensions carry the road-following shape points
        for (const rpt of all(p, 'rpt')) {
          const a = num(rpt.getAttribute('lon')), b = num(rpt.getAttribute('lat'));
          if (validPt(a, b)) pts.push([a, b]);
        }
      }
      if (pts.length > 1) out.push({ name: txt(rte, 'name') || fileName, points: pts, turnPoints: turns, waypoints: wpts, sparse: true });
    }
    if (!out.length && wpts.length > 1) {
      out.push({ name: fileName + ' (waypoints)', points: wpts.map(w => [w.lon, w.lat]), turnPoints: wpts, waypoints: wpts, sparse: true });
    }
    return out;
  }

  // ------------------------------------------------------------- TCX (Garmin courses)
  function tcx(text, fileName) {
    const d = xml(text);
    const out = [];
    const blocks = [...all(d, 'Course'), ...all(d, 'Activity')];
    for (const c of blocks) {
      const pts = [];
      for (const tp of all(c, 'Trackpoint')) {
        const lat = num(txt(tp, 'LatitudeDegrees')), lon = num(txt(tp, 'LongitudeDegrees'));
        if (validPt(lon, lat)) pts.push([lon, lat]);
      }
      const turns = all(c, 'CoursePoint').map(cp => ({
        lat: num(txt(cp, 'LatitudeDegrees')), lon: num(txt(cp, 'LongitudeDegrees')),
        name: txt(cp, 'Name'), desc: txt(cp, 'Notes') || txt(cp, 'PointType'),
      })).filter(t => validPt(t.lon, t.lat));
      if (pts.length > 1) out.push({ name: txt(c, 'Name') || fileName, points: pts, turnPoints: turns, waypoints: [] });
    }
    return out;
  }

  // ------------------------------------------------------------- KML
  function parseCoordString(s) {
    const pts = [];
    for (const tok of s.trim().split(/\s+/)) {
      const [lon, lat] = tok.split(',').map(num);
      if (validPt(lon, lat)) pts.push([lon, lat]);
    }
    return pts;
  }
  function kml(text, fileName) {
    const d = xml(text);
    const out = [], wpts = [];
    for (const pm of all(d, 'Placemark')) {
      const name = txt(pm, 'name');
      for (const ls of all(pm, 'LineString')) {
        const pts = parseCoordString(txt(ls, 'coordinates'));
        if (pts.length > 1) out.push({ name: name || fileName, points: pts, turnPoints: [], waypoints: wpts });
      }
      for (const tr of all(pm, 'Track')) { // gx:Track
        const pts = all(tr, 'coord').map(c => c.textContent.trim().split(/\s+/).map(num)).filter(p => validPt(p[0], p[1])).map(p => [p[0], p[1]]);
        if (pts.length > 1) out.push({ name: name || fileName, points: pts, turnPoints: [], waypoints: wpts });
      }
      const pt = first(pm, 'Point');
      if (pt) {
        const p = parseCoordString(txt(pt, 'coordinates'))[0];
        if (p) wpts.push({ lon: p[0], lat: p[1], name, desc: txt(pm, 'description').replace(/<[^>]+>/g, ' ').trim() });
      }
    }
    // Google My Maps "directions" layers are split into many short legs: merge consecutive touching legs
    const merged = [];
    for (const r of out) {
      const prev = merged[merged.length - 1];
      if (prev && Geo.dist(prev.points[prev.points.length - 1], r.points[0]) < 30) {
        prev.points.push(...r.points.slice(1));
        prev.legs = (prev.legs || 1) + 1;
      } else merged.push(r);
    }
    for (const m of merged) if (m.legs > 1) m.name += ` (${m.legs} legs)`;
    if (!merged.length && wpts.length > 1) merged.push({ name: fileName + ' (placemarks)', points: wpts.map(w => [w.lon, w.lat]), turnPoints: wpts, waypoints: wpts, sparse: true });
    return merged;
  }

  // ------------------------------------------------------------- KMZ (zip containing doc.kml)
  async function kmz(buf, fileName) {
    const u8 = new Uint8Array(buf), dv = new DataView(buf);
    let eocd = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('KMZ is not a valid zip file');
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    for (let n = 0; n < count; n++) {
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
      const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), commentLen = dv.getUint16(p + 32, true);
      const local = dv.getUint32(p + 42, true);
      const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nameLen));
      p += 46 + nameLen + extraLen + commentLen;
      if (!/\.kml$/i.test(name)) continue;
      const lNameLen = dv.getUint16(local + 26, true), lExtra = dv.getUint16(local + 28, true);
      const data = u8.subarray(local + 30 + lNameLen + lExtra, local + 30 + lNameLen + lExtra + csize);
      let raw;
      if (method === 0) raw = data;
      else if (method === 8) raw = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
      else throw new Error('Unsupported KMZ compression');
      return kml(new TextDecoder().decode(raw), fileName);
    }
    throw new Error('No .kml inside KMZ');
  }

  // ------------------------------------------------------------- GeoJSON
  function geojson(text, fileName) {
    const g = JSON.parse(text);
    const feats = g.type === 'FeatureCollection' ? g.features : g.type === 'Feature' ? [g] : [{ type: 'Feature', geometry: g, properties: {} }];
    const out = [], wpts = [];
    for (const f of feats) {
      const geom = f.geometry; if (!geom) continue;
      const name = (f.properties && (f.properties.name || f.properties.title)) || fileName;
      const clean = (cs) => cs.map(c => [num(c[0]), num(c[1])]).filter(c => validPt(c[0], c[1]));
      if (geom.type === 'LineString') out.push({ name, points: clean(geom.coordinates), turnPoints: [], waypoints: wpts });
      else if (geom.type === 'MultiLineString') out.push({ name, points: clean(geom.coordinates.flat()), turnPoints: [], waypoints: wpts });
      else if (geom.type === 'Point') wpts.push({ lon: geom.coordinates[0], lat: geom.coordinates[1], name, desc: (f.properties && f.properties.description) || '' });
    }
    return out.filter(r => r.points.length > 1);
  }

  // ------------------------------------------------------------- CSV (lat/lon columns)
  function csv(text, fileName) {
    const lines = text.split(/\r?\n/).filter(l => l.trim());
    const head = lines[0].toLowerCase().split(/[,;\t]/).map(s => s.trim().replace(/"/g, ''));
    let la = head.findIndex(h => /^(lat|latitude|y)$/.test(h)), lo = head.findIndex(h => /^(lon|lng|long|longitude|x)$/.test(h));
    let start = 1;
    if (la < 0 || lo < 0) { la = 0; lo = 1; start = 0; } // assume "lat,lon" without header
    const nameCol = head.findIndex(h => /^(name|desc|description|note|instruction)$/.test(h));
    const pts = [], turns = [];
    for (const l of lines.slice(start)) {
      const c = l.split(/[,;\t]/).map(s => s.trim().replace(/"/g, ''));
      const lat = num(c[la]), lon = num(c[lo]);
      if (!validPt(lon, lat)) continue;
      pts.push([lon, lat]);
      if (nameCol >= 0 && c[nameCol]) turns.push({ lon, lat, name: c[nameCol], desc: '' });
    }
    return pts.length > 1 ? [{ name: fileName, points: pts, turnPoints: turns, waypoints: [] }] : [];
  }

  async function parseFile(file) {
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    const base = file.name.replace(/\.[^.]+$/, '');
    if (ext === 'kmz') return kmz(await file.arrayBuffer(), base);
    const text = await file.text();
    switch (ext) {
      case 'gpx': return gpx(text, base);
      case 'tcx': return tcx(text, base);
      case 'kml': return kml(text, base);
      case 'geojson': case 'json': return geojson(text, base);
      case 'csv': case 'txt': return csv(text, base);
    }
    // sniff
    const t = text.trimStart();
    if (t.startsWith('{')) return geojson(text, base);
    if (/<gpx[\s>]/i.test(t)) return gpx(text, base);
    if (/<kml[\s>]/i.test(t)) return kml(text, base);
    if (/<TrainingCenterDatabase/i.test(t)) return tcx(text, base);
    return csv(text, base);
  }

  return { parseFile };
})();

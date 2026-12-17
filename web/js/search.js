// Search: addresses/places (online), Oklahoma towns, saved routes, coordinates and Maidenhead grid squares (offline).
'use strict';

const Search = (() => {
  let places = null, timer = null, seq = 0, marker = null, picked = null, lastReroute = 0;

  async function loadPlaces() {
    if (places) return places;
    try { const b64 = await Bridge.api.read_asset('places_ok.json'); places = b64 ? JSON.parse(new TextDecoder().decode(b64ToBuf(b64))) : []; }
    catch { places = []; }
    return places;
  }

  const here = () => S.lastFix ? [S.lastFix.lon, S.lastFix.lat] : [map.getCenter().lng, map.getCenter().lat];

  // ---------- offline parsers
  function parseCoords(q) {
    const m = q.trim().toUpperCase().match(/^(-?\d+(?:\.\d+)?)\s*°?\s*([NS])?[\s,]+(-?\d+(?:\.\d+)?)\s*°?\s*([EW])?$/);
    if (!m) return null;
    let a = +m[1], b = +m[3];
    if (m[2] === 'S') a = -Math.abs(a); if (m[4] === 'W') b = -Math.abs(b);
    if (!m[4] && b > 0 && a < 0) [a, b] = [b, a];          // "-97.5, 35.4" (lon,lat)
    if (!m[4] && b > 90 && Math.abs(a) <= 90) b = -b;        // "35.4, 97.5" (assume western hemisphere)
    if (Math.abs(a) > 90 || Math.abs(b) > 180) return null;
    return { name: `${a.toFixed(5)}, ${b.toFixed(5)}`, sub: 'Coordinates', lon: b, lat: a };
  }
  function parseGrid(q) {
    const g = q.trim();
    if (!/^[A-R]{2}\d{2}([A-X]{2}(\d{2})?)?$/i.test(g)) return null;
    const u = g.toUpperCase();
    let lon = (u.charCodeAt(0) - 65) * 20 - 180, lat = (u.charCodeAt(1) - 65) * 10 - 90;
    lon += +u[2] * 2; lat += +u[3];
    let w = 2, h = 1;
    if (u.length >= 6) { lon += (u.charCodeAt(4) - 65) * (5 / 60); lat += (u.charCodeAt(5) - 65) * (2.5 / 60); w = 5 / 60; h = 2.5 / 60; }
    if (u.length >= 8) { lon += +u[6] * (0.5 / 60); lat += +u[7] * (0.25 / 60); w = 0.5 / 60; h = 0.25 / 60; }
    return { name: 'Grid ' + u, sub: 'Maidenhead grid square (center)', lon: lon + w / 2, lat: lat + h / 2 };
  }
  async function offlineMatches(q) {
    const s = q.trim().toLowerCase(); if (s.length < 2) return [];
    const out = [];
    for (const [name, lat, lon, area] of await loadPlaces()) {
      const n = name.toLowerCase();
      const score = n === s ? 0 : n.startsWith(s) ? 1 : n.includes(' ' + s) ? 2 : -1;
      if (score >= 0) out.push({ name, sub: 'Town, Oklahoma', lon, lat, score: score - area / 1000 });
    }
    out.sort((a, b) => a.score - b.score);
    const res = out.slice(0, 5);
    for (const r of S.routeIndex) if (r.name.toLowerCase().includes(s)) res.push({ name: r.name, sub: 'Saved route', routeId: r.id });
    if (S.route) for (const w of S.route.waypoints || []) if ((w.name || '').toLowerCase().includes(s)) res.push({ name: w.name, sub: 'Waypoint on ' + S.route.name, lon: w.lon, lat: w.lat });
    return res;
  }

  // ---------- online
  async function photon(q) {
    const p = here();
    const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=8&lang=en&bbox=${OK_STRICT.join(',')}&lat=${p[1]}&lon=${p[0]}`;
    const c = new AbortController(); const t = setTimeout(() => c.abort(), 6000);
    const j = await (await fetch(url, { signal: c.signal })).json(); clearTimeout(t);
    return j.features.map(f => {
      const a = f.properties;
      const street = [a.housenumber, a.street].filter(Boolean).join(' ');
      const name = (/^\d+$/.test(a.name || '') && street) || a.name || street || a.city || '?';
      const sub = [a.name && street && name !== street ? street : '', a.city || a.county, a.postcode].filter(Boolean).join(', ');
      return { name, sub, lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] };
    });
  }
  async function nominatim(q) {
    const j = await Bridge.api.geocode(q.includes('OK') || /oklahoma/i.test(q) ? q : q + ', Oklahoma');
    if (!Array.isArray(j)) return [];
    return j.map(r => ({ name: r.name || r.display_name.split(',')[0], sub: r.display_name.split(',').slice(1, 4).join(',').trim(), lon: +r.lon, lat: +r.lat }));
  }

  // ---------- UI
  function render(items, note) {
    const p = here();
    $('search-results').innerHTML = items.map((r, i) => {
      const d = r.lon != null ? fmtDist(Geo.dist(p, [r.lon, r.lat])) : '';
      return `<div class="sres" data-i="${i}"><div><div class="sn">${esc(r.name)}</div><div class="ss">${esc(r.sub || '')}</div></div><div class="sd">${d}</div></div>`;
    }).join('') + (note ? `<div class="hint snote">${note}</div>` : '');
    $('search-results').querySelectorAll('.sres').forEach(el => el.onclick = () => pick(items[+el.dataset.i]));
  }

  async function run(q, hard) {
    const my = ++seq;
    const exact = [parseCoords(q), parseGrid(q)].filter(Boolean);
    const off = await offlineMatches(q);
    render([...exact, ...off], S.online === false ? 'Offline — showing towns, saved routes and coordinates only.' : 'Searching…');
    if (S.online === false || q.trim().length < 3) { if (my === seq && S.online !== false) render([...exact, ...off]); return; }
    let on = [];
    try { on = await photon(q); } catch { /* fall through */ }
    if ((hard || !on.length) && my === seq) { try { on = on.length ? on : await nominatim(q); } catch { /* ignore */ } }
    if (my !== seq) return;
    render([...exact, ...on, ...off], on.length || exact.length || off.length ? '' : 'No results in Oklahoma.');
  }

  function open() {
    $('search').classList.remove('hidden'); closeDrawers();
    const i = $('search-in'); i.focus(); i.select();
    if (i.value) run(i.value);
  }
  function close() { $('search').classList.add('hidden'); }

  function pick(r, noFly) {
    close();
    if (r.routeId) { selectRoute(r.routeId); openDrawer('d-routes'); return; }
    picked = r; setTimeout(CommandPost.render);   // closest SAG first, right away
    if (!marker) { const el = document.createElement('div'); el.className = 'pin'; el.innerHTML = '<svg viewBox="0 0 30 40"><path d="M15 39 C15 39 2 22 2 14 A13 13 0 0 1 28 14 C28 22 15 39 15 39 Z" fill="#e5383b" stroke="#fff" stroke-width="2.5"/><circle cx="15" cy="14" r="5" fill="#fff"/></svg>'; marker = new maplibregl.Marker({ element: el, anchor: 'bottom' }); }
    marker.setLngLat([r.lon, r.lat]).addTo(map);
    if (!noFly) {
      S.follow = false; $('btn-center').classList.remove('hidden');
      map.flyTo({ center: [r.lon, r.lat], zoom: Math.max(map.getZoom(), 15), pitch: 0, bearing: 0, duration: 900 });
    }
    const p = S.lastFix ? [S.lastFix.lon, S.lastFix.lat] : null;
    const dist = p ? `${fmtDist(Geo.dist(p, [r.lon, r.lat]))} ${Geo.compass(Geo.bearing(p, [r.lon, r.lat]))} of you` : '';
    $('pc-name').textContent = r.name;
    $('pc-sub').dataset.dist = dist;
    $('pc-sub').textContent = [r.sub, dist].filter(Boolean).join(' · ');
    $('placecard').classList.remove('hidden');
  }
  function clearPick() { picked = null; $('placecard').classList.add('hidden'); if (marker) marker.remove(); CommandPost.render(); }

  async function navigate() {
    if (!picked) return;
    if (!(await checkOnline())) return toast('No internet — routes to a new place can only be calculated online. Import a route, or try again when you have signal.');
    const from = here(), to = [picked.lon, picked.lat];
    if (!S.lastFix) toast('No GPS position yet — routing from the map center');
    const btn = $('pc-go'); btn.disabled = true; btn.textContent = 'Calculating…';
    try {
      const r = await Nav.routeTo(from, to, 'To: ' + picked.name);
      const id = await Bridge.api.save_route(r);
      clearPick();
      await refreshRouteList();
      await selectRoute(id, false);
      startNav(false);
    } catch (e) { toast('Routing failed: ' + e.message); }
    btn.disabled = false; btn.textContent = '▶ Navigate here';
  }

  // Automatic reroute for routes made from search (destination known)
  async function maybeReroute(st, fix) {
    const r = S.route;
    if (!r || r.kind !== 'dest' || !st.offRoute || !r.dest || Date.now() - lastReroute < 20000 || S.online === false) return;
    lastReroute = Date.now();
    try {
      Voice.say(Voice.p('reroute'), true);
      const nr = await Nav.routeTo([fix.lon, fix.lat], r.dest, r.name);
      nr.id = r.id; nr.added = r.added;
      await Bridge.api.save_route(nr);
      if (!S.navigating) return;
      S.route = Nav.prepare(nr);
      S.tracker = new Nav.Tracker(S.route); S.spoken = {}; S.offAnnounced = false;
      drawRoute(); renderTurnList();
      Voice.say(Nav.instruction(S.route.maneuvers[1] || S.route.maneuvers[0]));
    } catch (e) { toast('Reroute failed: ' + e.message); }
  }

  function wire() {
    $('btn-search').onclick = open;
    $('search-close').onclick = close;
    $('search-in').oninput = (e) => { clearTimeout(timer); const q = e.target.value; if (!q.trim()) { $('search-results').innerHTML = ''; return; } timer = setTimeout(() => run(q), 350); };
    $('search-in').onkeydown = (e) => {
      if (e.key === 'Enter') { clearTimeout(timer); run(e.target.value, true); }
      if (e.key === 'Escape') close();
    };
    $('pc-go').onclick = navigate;
    // pin drop: right-click / two-finger tap, or press-and-hold on touch
    map.on('contextmenu', (e) => dropPin(e.lngLat));
    let holdTimer = null, holdStart = null;
    map.on('touchstart', (e) => {
      if (e.originalEvent.touches.length !== 1) { clearTimeout(holdTimer); return; }
      holdStart = e.point;
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => { S.follow = false; $('btn-center').classList.remove('hidden'); dropPin(e.lngLat); }, 600);
    });
    map.on('touchmove', (e) => { if (holdStart && Math.hypot(e.point.x - holdStart.x, e.point.y - holdStart.y) > 12) clearTimeout(holdTimer); });
    map.on('touchend', () => clearTimeout(holdTimer));
    map.on('touchcancel', () => clearTimeout(holdTimer));
    $('pc-close').onclick = clearPick;
    window.addEventListener('keydown', (e) => {
      if ((e.key === '/' || (e.ctrlKey && e.key.toLowerCase() === 'f')) && !/INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) { e.preventDefault(); open(); }
    });
  }

  // ---------- dropped pin (right-click, or press-and-hold on a touchscreen)
  async function dropPin(ll) {
    const r = { name: 'Dropped pin', sub: `${ll.lat.toFixed(5)}, ${ll.lng.toFixed(5)}`, lon: ll.lng, lat: ll.lat };
    pick(r, true);
    // Name it: nearby road from the map (works offline), then a real address if online
    try {
      const p = [ll.lng, ll.lat], P = Geo.projector(ll.lat);
      let road = '', bestD = 60;
      for (const f of roadFeatures()) {
        const nm = roadName(f.properties); if (!nm) continue;
        const lines = f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.type === 'MultiLineString' ? f.geometry.coordinates : [];
        for (const ln of lines) for (let i = 0; i < ln.length - 1; i++) { const d = Geo.projectSeg(p, ln[i], ln[i + 1], P).d; if (d < bestD) { bestD = d; road = nm; } }
      }
      if (road && picked === r) { r.name = 'Near ' + road; $('pc-name').textContent = r.name; }
      if (S.online !== false) {
        const j = await (await fetch(`https://photon.komoot.io/reverse?lon=${ll.lng}&lat=${ll.lat}&lang=en&limit=1`)).json();
        const a = j.features && j.features[0] && j.features[0].properties;
        if (a && picked === r) {
          const street = [a.housenumber, a.street].filter(Boolean).join(' ');
          r.name = a.housenumber ? street : (a.name || street || r.name);
          $('pc-name').textContent = r.name;
          $('pc-sub').textContent = [a.city || a.county, r.sub, $('pc-sub').dataset.dist].filter(Boolean).join(' · ');
        }
      }
    } catch { /* keep the coordinates as the name */ }
  }

  // Best single match for a spoken destination
  async function best(q) {
    const exact = parseCoords(q) || parseGrid(q.replace(/\s+/g, ''));
    if (exact) return exact;
    if (S.online !== false) {
      try { const r = await photon(q); if (r.length) return r[0]; } catch { /* try next */ }
      try { const r = await nominatim(q); if (r.length) return r[0]; } catch { /* try next */ }
    }
    return (await offlineMatches(q)).find(r => r.lon != null) || null;
  }
  // Every likely match, for a person to choose from
  async function find(q) {
    const exact = [parseCoords(q), parseGrid(q.replace(/\s+/g, ''))].filter(Boolean);
    if (exact.length) return exact;
    let on = [];
    if (S.online !== false) {
      try { on = await photon(q); } catch { /* try next */ }
      if (!on.length) { try { on = await nominatim(q); } catch { /* offline list below */ } }
    }
    return [...on, ...(await offlineMatches(q)).filter(r => r.lon != null)];
  }
  async function navigateTo(r) { pick(r); await navigate(); }

  return { wire, open, maybeReroute, parseGrid, parseCoords, best, find, navigateTo, dropPin, hasPin: () => !!picked, goPin: () => navigate(), offlineMatches: (q) => offlineMatches(q),
    places: loadPlaces, picked: () => picked, clearPick };
})();

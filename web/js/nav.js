// Geometry, maneuver detection and route tracking.
'use strict';

const Geo = (() => {
  const R = 6371008.8, rad = Math.PI / 180, deg = 180 / Math.PI;
  function dist(a, b) {
    const dLat = (b[1] - a[1]) * rad, dLon = (b[0] - a[0]) * rad;
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }
  function bearing(a, b) {
    const y = Math.sin((b[0] - a[0]) * rad) * Math.cos(b[1] * rad);
    const x = Math.cos(a[1] * rad) * Math.sin(b[1] * rad) - Math.sin(a[1] * rad) * Math.cos(b[1] * rad) * Math.cos((b[0] - a[0]) * rad);
    return (Math.atan2(y, x) * deg + 360) % 360;
  }
  const angDiff = (a, b) => ((b - a + 540) % 360) - 180; // signed, -180..180
  // Local planar projection (metres) around a reference latitude
  function projector(lat0) {
    const kx = Math.cos(lat0 * rad) * R * rad, ky = R * rad;
    return { fwd: (p) => [p[0] * kx, p[1] * ky], inv: (x) => [x[0] / kx, x[1] / ky] };
  }
  // Project point p onto segment a-b; returns {t, d, pt}
  function projectSeg(p, a, b, P) {
    const pp = P.fwd(p), aa = P.fwd(a), bb = P.fwd(b);
    const dx = bb[0] - aa[0], dy = bb[1] - aa[1], L2 = dx * dx + dy * dy;
    let t = L2 ? ((pp[0] - aa[0]) * dx + (pp[1] - aa[1]) * dy) / L2 : 0;
    t = Math.max(0, Math.min(1, t));
    const q = [aa[0] + t * dx, aa[1] + t * dy];
    return { t, d: Math.hypot(pp[0] - q[0], pp[1] - q[1]), pt: P.inv(q) };
  }
  const compass = (b) => ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'][Math.round(b / 45) % 8];
  return { dist, bearing, angDiff, projector, projectSeg, compass, rad, deg };
})();

const Nav = (() => {
  // ------------------------------------------------------------ route building
  function simplify(pts, tol, P) {
    if (pts.length < 3) return pts;
    const xy = pts.map(P.fwd), keep = new Uint8Array(pts.length);
    keep[0] = keep[pts.length - 1] = 1;
    const stack = [[0, pts.length - 1]];
    while (stack.length) {
      const [s, e] = stack.pop();
      let maxD = 0, idx = -1;
      const [ax, ay] = xy[s], [bx, by] = xy[e], dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy) || 1e-9;
      for (let i = s + 1; i < e; i++) {
        const d = Math.abs(dy * xy[i][0] - dx * xy[i][1] + bx * ay - by * ax) / L;
        if (d > maxD) { maxD = d; idx = i; }
      }
      if (maxD > tol && idx > 0) { keep[idx] = 1; stack.push([s, idx], [idx, e]); }
    }
    return pts.filter((_, i) => keep[i]);
  }

  function buildGeometry(rawPts) {
    const pts = [];
    for (const p of rawPts) if (!pts.length || Geo.dist(pts[pts.length - 1], p) > 1) pts.push(p);
    const lat0 = pts.reduce((s, p) => s + p[1], 0) / pts.length;
    const P = Geo.projector(lat0);
    const simp = simplify(pts, 4, P);
    const cum = [0];
    for (let i = 1; i < simp.length; i++) cum.push(cum[i - 1] + Geo.dist(simp[i - 1], simp[i]));
    return { pts: simp, cum, length: cum[cum.length - 1], P };
  }

  function segIndexAt(g, d) {
    let lo = 0, hi = g.cum.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (g.cum[m] <= d) lo = m; else hi = m; }
    return lo;
  }
  function pointAt(g, d) {
    d = Math.max(0, Math.min(g.length, d));
    const i = segIndexAt(g, d), segL = g.cum[i + 1] - g.cum[i];
    const t = segL ? (d - g.cum[i]) / segL : 0;
    const a = g.pts[i], b = g.pts[i + 1] || a;
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  }
  function turnAngle(g, d, w) {
    const a = pointAt(g, d - w), m = pointAt(g, d), b = pointAt(g, d + w);
    if (Geo.dist(a, m) < w * 0.4 || Geo.dist(m, b) < w * 0.4) return 0;
    return Geo.angDiff(Geo.bearing(a, m), Geo.bearing(m, b));
  }
  const bearingAt = (g, d) => Geo.bearing(pointAt(g, d - 15), pointAt(g, d + 15));

  function classify(angle) {
    const a = Math.abs(angle), side = angle < 0 ? 'left' : 'right';
    if (a >= 160) return { type: 'uturn', modifier: 'uturn' };
    if (a >= 120) return { type: 'turn', modifier: 'sharp ' + side };
    if (a >= 50) return { type: 'turn', modifier: side };
    return { type: 'turn', modifier: 'slight ' + side };
  }

  // Find turns from the shape of the line. A real turn is concentrated at one spot
  // (same angle at a 25 m and an 80 m window); a road curve grows with the window.
  function detectManeuvers(g, turnPoints) {
    const cand = [];
    for (let i = 1; i < g.pts.length - 1; i++) {
      const d = g.cum[i];
      const a25 = turnAngle(g, d, 25);
      if (Math.abs(a25) < 28) continue;
      const a80 = turnAngle(g, d, 80);
      if (Math.abs(a25) >= 0.65 * Math.abs(a80) || Math.abs(a25) >= 100) cand.push({ d, angle: a25 });
    }
    const merged = [];
    for (const c of cand) {
      const prev = merged[merged.length - 1];
      if (prev && c.d - prev.d < 35) { if (Math.abs(c.angle) > Math.abs(prev.angle)) Object.assign(prev, c); }
      else merged.push({ ...c });
    }
    const ms = [{ dist: 0, type: 'depart', modifier: 'straight', angle: 0, bearing: bearingAt(g, 15) }];
    for (const m of merged) ms.push({ dist: m.d, angle: m.angle, ...classify(m.angle) });

    // Attach names/notes from the file's turn points (GPX rtept, TCX CoursePoint...)
    let from = 0;
    for (const tp of turnPoints || []) {
      const s = snapGlobal(g, [tp.lon, tp.lat], from);
      if (!s || s.d > 120) continue;
      from = s.i;
      const near = ms.filter(m => m.type !== 'depart').reduce((best, m) => (Math.abs(m.dist - s.along) < (best ? Math.abs(best.dist - s.along) : 1e9) ? m : best), null);
      const label = tp.desc && tp.desc !== tp.name ? (tp.name ? tp.name + ' — ' + tp.desc : tp.desc) : tp.name;
      if (near && Math.abs(near.dist - s.along) < 75) near.note = label;
      else if (s.along > 20 && s.along < g.length - 20) ms.push({ dist: s.along, type: 'note', modifier: 'straight', angle: 0, note: label });
    }
    ms.push({ dist: g.length, type: 'arrive', modifier: 'straight', angle: 0 });
    ms.sort((a, b) => a.dist - b.dist);
    return ms;
  }

  // nearest point on route, searching segments from index `from`
  function snapGlobal(g, p, from = 0, to = g.pts.length - 1) {
    let best = null;
    for (let i = Math.max(0, from); i < Math.min(to, g.pts.length - 1); i++) {
      const r = Geo.projectSeg(p, g.pts[i], g.pts[i + 1], g.P);
      if (!best || r.d < best.d) best = { i, d: r.d, pt: r.pt, along: g.cum[i] + r.t * (g.cum[i + 1] - g.cum[i]) };
    }
    return best;
  }

  // ------------------------------------------------------------ text
  function instruction(m) {
    const onto = m.street ? (m.type === 'depart' ? ' on ' : ' onto ') + m.street : '';
    let s;
    switch (m.type) {
      case 'depart': s = 'Head ' + Geo.compass(m.bearing || 0) + onto; break;
      case 'arrive': s = 'Arrive at destination'; break;
      case 'uturn': s = 'Make a U-turn' + onto; break;
      case 'note': s = m.note; break;
      case 'merge': s = 'Merge' + (m.modifier && m.modifier !== 'straight' ? ' ' + m.modifier : '') + onto; break;
      case 'on ramp': s = 'Take the ramp' + (m.modifier && /left|right/.test(m.modifier) ? ' on the ' + m.modifier.replace('slight ', '').replace('sharp ', '') : '') + onto; break;
      case 'off ramp': s = 'Take the exit' + (m.modifier && /left/.test(m.modifier) ? ' on the left' : '') + onto; break;
      case 'fork': s = 'Keep ' + (m.modifier || '').replace('slight ', '') + ' at the fork' + onto; break;
      case 'roundabout': case 'rotary': s = 'At the roundabout, take the ' + ordinal(m.exit || 1) + ' exit' + onto; break;
      case 'continue': case 'new name': s = 'Continue' + (m.modifier && m.modifier !== 'straight' ? ' ' + m.modifier : '') + onto; break;
      default: {
        const mod = m.modifier || 'straight';
        if (mod === 'straight') s = 'Continue straight' + onto;
        else if (mod.startsWith('slight')) s = 'Bear ' + mod.replace('slight ', '') + onto;
        else s = 'Turn ' + mod + onto;
      }
    }
    if (m.note && m.type !== 'note') s += ' (' + m.note + ')';
    return s;
  }
  const ordinal = (n) => n + (['th', 'st', 'nd', 'rd'][(n % 100 - 20) % 10] || ['th', 'st', 'nd', 'rd'][n % 100] || 'th');

  // ------------------------------------------------------------ tracking
  class Tracker {
    constructor(route) {
      this.r = route; this.g = route.geom;
      this.progress = 0; this.idx = 0; this.offCount = 0; this.lost = true; this.offRoute = false;
      this.avgSpeed = null;
    }
    update(fix) {
      const g = this.g, p = [fix.lon, fix.lat], spd = fix.speed;
      if (spd != null) this.avgSpeed = this.avgSpeed == null ? spd : this.avgSpeed * 0.9 + spd * 0.1;
      const moving = spd != null && spd > 2.5 && fix.course != null;
      const tol = Math.max(40, (fix.acc || 10) * 1.5);

      const score = (i) => {
        const r = Geo.projectSeg(p, g.pts[i], g.pts[i + 1], g.P);
        const along = g.cum[i] + r.t * (g.cum[i + 1] - g.cum[i]);
        let s = r.d;
        if (moving) { const diff = Math.abs(Geo.angDiff(fix.course, Geo.bearing(g.pts[i], g.pts[i + 1]))); s += diff > 100 ? 80 : diff / 100 * 25; }
        if (!this.lost && along < this.progress - 40) s += 40;
        return { i, d: r.d, s, pt: r.pt, along };
      };
      let best = null;
      const scan = (a, b) => { for (let i = a; i < b; i++) { const c = score(i); if (!best || c.s < best.s) best = c; } };
      if (!this.lost) {
        const lo = segIndexAt(g, Math.max(0, this.progress - 200));
        const hi = segIndexAt(g, this.progress + Math.max(600, (spd || 0) * 25 + 300)) + 1;
        scan(lo, Math.min(hi, g.pts.length - 1));
      }
      if (this.lost || !best || best.d > tol) {
        const local = best; best = null;
        scan(0, g.pts.length - 1);
        if (local && local.s <= best.s + 5) best = local;
      }
      if (best && best.d <= tol) {
        this.lost = false; this.offCount = 0; this.offRoute = false;
        this.idx = best.i; this.progress = best.along;
      } else {
        this.offCount++;
        if (this.offCount >= 3) this.offRoute = true;
      }
      const ms = this.r.maneuvers;
      let ni = ms.findIndex(m => m.dist > this.progress + 8 && m.type !== 'depart');
      if (ni < 0) ni = ms.length - 1;
      if (this.progress < 30 && !this.offRoute) ni = 0; // still at start: show "Head north on..."
      const next = ms[ni];
      const remaining = Math.max(0, g.length - this.progress);
      const spdForEta = Math.max(this.avgSpeed || 0, 11); // never assume slower than ~25 mph
      return {
        onRoute: !this.offRoute, offRoute: this.offRoute, lost: this.lost,
        progress: this.progress, snapped: best ? best.pt : p, distToRoute: best ? best.d : null,
        nearest: best, nextIndex: ni, next, distToNext: Math.max(0, next.dist - this.progress),
        after: ms[ni + 1], remaining, etaSec: remaining / spdForEta,
        arrived: !this.offRoute && remaining < 40 && this.progress > 0,
      };
    }
  }

  // ------------------------------------------------------------ prepare a stored route
  function prepare(stored) {
    const geom = buildGeometry(stored.points);
    let maneuvers;
    if (stored.maneuvers && stored.maneuvers.length) {
      maneuvers = stored.maneuvers.map(m => ({ ...m }));
    } else {
      maneuvers = detectManeuvers(geom, stored.turnPoints);
    }
    return { ...stored, geom, maneuvers };
  }

  function reverse(stored) {
    return { ...stored, id: undefined, added: undefined, name: stored.name + ' (reversed)', points: stored.points.slice().reverse(),
      turnPoints: (stored.turnPoints || []).slice().reverse(), maneuvers: null, source: (stored.source || '') + ' reversed' };
  }

  // ------------------------------------------------------------ online road snapping (OSRM)
  // Re-routes along roads through points sampled from the imported line, giving
  // real street names and ramp/merge/roundabout instructions.
  async function snapToRoads(stored, onProgress) {
    const g = buildGeometry(stored.points);
    const auto = detectManeuvers(g, []);
    const marks = new Set([0, g.length]);
    for (let d = 0; d < g.length; d += 1200) marks.add(d);
    for (const m of auto) { marks.add(Math.max(0, m.dist - 60)); marks.add(Math.min(g.length, m.dist + 60)); }
    const ds = [...marks].sort((a, b) => a - b).filter((d, i, a) => i === 0 || d - a[i - 1] > 40);
    const wps = ds.map(d => pointAt(g, d));
    const { coords, maneuvers, ng } = await osrmRoute(wps, onProgress);
    // Sanity check: how far does the snapped route stray from the original?
    let maxDev = 0;
    for (let d = 0; d < g.length; d += 250) { const s = snapGlobal(ng, pointAt(g, d)); if (s) maxDev = Math.max(maxDev, s.d); }
    onProgress && onProgress(100);
    return {
      route: { name: stored.name + ' (road-snapped)', points: coords, turnPoints: stored.turnPoints || [], waypoints: stored.waypoints || [],
        maneuvers, source: 'osrm', km: ng.length / 1000 },
      maxDeviation: maxDev,
    };
  }

  // Route by road from a start point to a destination (online)
  async function routeTo(from, to, name) {
    const { coords, maneuvers, ng } = await osrmRoute([from, to]);
    return { name, points: coords, turnPoints: [], waypoints: [{ lon: to[0], lat: to[1], name }], maneuvers, source: 'osrm', km: ng.length / 1000, kind: 'dest', dest: to };
  }

  // Distances along the course from one spot. Where the course meets itself (a loop, an out-and-back, a crossing) you can
  // change from one part to the other, so the answer is the real shortest way that stays on the course.
  function courseWays(g, p) {
    const STEP = 50, NEAR = 45;
    let m = g.mesh;
    if (!m) {
      // g is one course, or { geoms: [...] } for an event with several that share roads
      const xy = [], of = [], gap = [], cells = new Map(), next = [], geoms = g.geoms || [g], P = geoms[0].P;
      geoms.forEach((c, r) => { const k = Math.max(1, Math.ceil(c.length / STEP)); gap.push(c.length / k); for (let i = 0; i <= k; i++) { xy.push(P.fwd(pointAt(c, c.length * i / k))); of.push(r); } });
      const n = xy.length - 1;
      const cell = (i) => [Math.floor(xy[i][0] / NEAR), Math.floor(xy[i][1] / NEAR)];
      for (let i = 0; i <= n; i++) { const k = cell(i).join(); if (cells.has(k)) cells.get(k).push(i); else cells.set(k, [i]); }
      for (let i = 0; i <= n; i++) {
        const e = [], [cx, cy] = cell(i);
        if (i && of[i - 1] === of[i]) e.push([i - 1, gap[of[i]]]);
        if (i < n && of[i + 1] === of[i]) e.push([i + 1, gap[of[i]]]);
        for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (const j of cells.get(x + ',' + y) || []) {
          const d = Math.hypot(xy[i][0] - xy[j][0], xy[i][1] - xy[j][1]);
          if ((of[i] !== of[j] || Math.abs(i - j) > 3) && d <= NEAR) e.push([j, d]);
        }
        next.push(e);
      }
      m = g.mesh = { xy, next, P };
    }
    const off = (q) => { const [x, y] = m.P.fwd(q); return m.xy.map(a => Math.hypot(a[0] - x, a[1] - y)); };
    // places on the course this spot could belong to: the nearest one, and others about as near
    const close = (d) => { const min = d.reduce((a, b) => Math.min(a, b), Infinity); return d.map((v, i) => (v <= min + NEAR ? i : -1)).filter(i => i >= 0); };
    const cost = new Float64Array(m.xy.length).fill(Infinity), heap = [];
    const push = (c, i) => { let k = heap.push([c, i]) - 1; while (k && heap[(k - 1) >> 1][0] > heap[k][0]) { const u = (k - 1) >> 1; [heap[u], heap[k]] = [heap[k], heap[u]]; k = u; } };
    const pop = () => {
      const top = heap[0], end = heap.pop();
      if (heap.length) { heap[0] = end; for (let k = 0; ;) { let s = k; for (const c of [2 * k + 1, 2 * k + 2]) if (c < heap.length && heap[c][0] < heap[s][0]) s = c; if (s === k) break; [heap[s], heap[k]] = [heap[k], heap[s]]; k = s; } }
      return top;
    };
    const d0 = off(p);
    for (const i of close(d0)) { cost[i] = d0[i]; push(d0[i], i); }
    while (heap.length) { const [c, i] = pop(); if (c > cost[i]) continue; for (const [j, d] of m.next[i]) if (c + d < cost[j]) { cost[j] = c + d; push(c + d, j); } }
    return (q) => { const d = off(q); return Math.min(Geo.dist(p, q) < 100 ? Geo.dist(p, q) : Infinity, ...close(d).map(i => cost[i] + d[i])); };
  }

  // Drive time and distance from each place to one destination: [{sec, m} or null, ...]
  async function driveTimes(from, to) {
    const c = new AbortController(), t = setTimeout(() => c.abort(), 6000);
    try {
      const res = await fetch('https://router.project-osrm.org/table/v1/driving/' + [...from, to].map(p => p[0].toFixed(5) + ',' + p[1].toFixed(5)).join(';')
        + `?sources=${from.map((_, i) => i).join(';')}&destinations=${from.length}&annotations=duration,distance`, { signal: c.signal });
      if (!res.ok) throw new Error('routing server error ' + res.status);
      const j = await res.json();
      if (j.code !== 'Ok' || !j.distances) throw new Error('routing failed: ' + j.code);
      return from.map((_, i) => (j.durations[i][0] != null && j.distances[i][0] != null ? { sec: j.durations[i][0], m: j.distances[i][0] } : null));
    } finally { clearTimeout(t); }
  }

  // OSRM driving route through waypoints (chunked); maneuvers with street names
  async function osrmRoute(wps, onProgress) {
    const CH = 60, coords = [], maneuvers = [];
    let base = 0;
    for (let s = 0; s < wps.length - 1; s += CH - 1) {
      const chunk = wps.slice(s, s + CH);
      onProgress && onProgress(Math.round(100 * s / wps.length));
      const url = 'https://router.project-osrm.org/route/v1/driving/' + chunk.map(p => p[0].toFixed(6) + ',' + p[1].toFixed(6)).join(';') +
        '?overview=full&geometries=geojson&steps=true&continue_straight=true';
      const res = await fetch(url);
      if (!res.ok) throw new Error('Routing server error ' + res.status + (res.status === 429 ? ' (rate limited, try again in a minute)' : ''));
      const j = await res.json();
      if (j.code !== 'Ok') throw new Error('Routing failed: ' + j.code);
      const rt = j.routes[0];
      const gc = rt.geometry.coordinates;
      coords.push(...(coords.length ? gc.slice(1) : gc));
      let acc = base;
      rt.legs.forEach((leg, li) => {
        leg.steps.forEach((st) => {
          const t = st.maneuver.type;
          const firstDepart = t === 'depart' && s === 0 && li === 0;
          const lastArrive = t === 'arrive' && s + CH >= wps.length && li === rt.legs.length - 1;
          const skip = (t === 'depart' && !firstDepart) || (t === 'arrive' && !lastArrive) ||
            (t === 'continue' && (st.maneuver.modifier || 'straight') === 'straight') || t === 'notification';
          if (!skip) {
            const street = st.name || st.ref || '';
            const mod = st.maneuver.modifier || 'straight';
            const ang = { 'uturn': 180, 'sharp right': 135, 'right': 90, 'slight right': 30, 'straight': 0, 'slight left': -30, 'left': -90, 'sharp left': -135 }[mod] || 0;
            maneuvers.push({
              dist: acc, type: t === 'end of road' ? 'turn' : t, modifier: mod, angle: ang, street,
              exit: st.maneuver.exit, bearing: st.maneuver.bearing_after, streetFixed: true,
            });
          }
          acc += st.distance;
        });
      });
      base += rt.distance;
      if (s + CH < wps.length) await new Promise(r => setTimeout(r, 400)); // be polite to the public demo server
    }
    // Recompute maneuver distances against our own geometry so they line up with tracking
    const ng = buildGeometry(coords);
    let from = 0;
    for (const m of maneuvers) {
      if (m.type === 'arrive') { m.dist = ng.length; continue; }
      const scale = ng.length / (base || 1);
      const s = snapGlobal(ng, pointAt(ng, m.dist * scale), Math.max(0, from - 5));
      if (s) { m.dist = s.along; from = s.i; }
    }
    return { coords, maneuvers, ng };
  }

  return { buildGeometry, detectManeuvers, prepare, reverse, instruction, Tracker, pointAt, bearingAt, snapToRoads, routeTo, driveTimes, courseWays, snapGlobal };
})();

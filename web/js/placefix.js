// Snap a misheard spoken place name to the closest real Oklahoma town ("tell equa" -> Tahlequah).
'use strict';

const PlaceFix = (() => {
  // Rough "sounds like" spelling: c/k/q -> k, ph -> f, z -> s, silent h, all vowels alike, no doubles.
  function sound(s) {
    let t = s.toLowerCase().replace(/[^a-z]/g, '');
    t = t.replace(/ph/g, 'f').replace(/ck/g, 'k').replace(/qu/g, 'kw').replace(/q/g, 'k').replace(/x/g, 'ks')
      .replace(/c(?=[eiy])/g, 's').replace(/c/g, 'k').replace(/z/g, 's').replace(/gh/g, 'g').replace(/wh/g, 'w')
      .replace(/dg/g, 'j').replace(/tch/g, 'ch');
    t = t[0] + t.slice(1).replace(/([aeiouy])h/g, '$1').replace(/h$/, '');
    t = t.replace(/[aeiouy]+/g, 'a').replace(/(.)\1+/g, '$1');
    return t;
  }
  function lev(a, b) {
    const m = a.length, n = b.length; if (!m) return n; if (!n) return m;
    let prev = Array.from({ length: n + 1 }, (_, j) => j), cur = new Array(n + 1);
    for (let i = 1; i <= m; i++) {
      cur[0] = i;
      for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      [prev, cur] = [cur, prev];
    }
    return prev[n];
  }
  const norm = (s) => s.toLowerCase().replace(/[^a-z]/g, '');
  function dist(q, name) {
    const a = norm(q), b = norm(name), sa = sound(q), sb = sound(name);
    const spell = lev(a, b) / Math.max(a.length, b.length);
    const snd = lev(sa, sb) / Math.max(sa.length, sb.length, 3);
    return Math.min(spell, snd * 0.9);
  }

  let index = null;
  function build(places) { index = places.map(([name, lat, lon, area]) => ({ name, lat, lon, area: area || 0, n: norm(name) })); }

  // Returns {name, lat, lon, score} if q is very likely a town name, else null
  function match(q, places) {
    if (!index || index.length !== places.length) build(places);
    const s = q.toLowerCase().replace(/^(the )?(city|town) of /, '').replace(/,? (oklahoma|ok)$/, '').trim();
    if (!s || /\d/.test(s) || s.split(/\s+/).length > 3 || norm(s).length < 3 || BLOCK.test(s)) return null;
    let best = null;
    for (const p of index) {
      if (Math.abs(p.n.length - norm(s).length) > 6) continue;
      const d = dist(s, p.name) - Math.min(0.06, Math.log10(1 + p.area) * 0.02); // favour real towns over hamlets
      if (!best || d < best.d) best = { ...p, d };
    }
    if (!best) return null;
    const limit = norm(s).length <= 4 ? 0.2 : 0.36;
    if (best.d > limit) return null;
    // strong = trust it outright; weak = use only if a normal search finds nothing that looks like what was said
    return { name: best.name, lat: best.lat, lon: best.lon, score: +best.d.toFixed(3), strong: best.d <= 0.12 };
  }
  // Words that mean "a place/business", not a town
  const BLOCK = /^(my|the|a|an|nearest|closest) |\b(home|house|hospital|hotel|motel|station|store|walmart|area|checkpoint|check point|rest|stop|gas|church|school|park|lake|airport|mall|restaurant|depot|office|shop|market|bank|clinic|pharmacy|center|centre|camp|start|finish|sag|aid|food|road|street|avenue|highway|exit|pin|marker|there|here|it|that|this)\b/;
  // Does a search result look like what was said? (to decide whether to prefer a weak town match)
  function resembles(q, name) {
    const a = norm(q), b = norm(name || '');
    return !!a && (b.includes(a) || a.includes(b) || dist(q, name) <= 0.3);
  }

  return { match, sound, dist, resembles };
})();

// Demo: simulated SAGs on a sample course, for showing the app to people. Only runs in the demo version, which has
// its own data folder and never connects to the APRS network or a radio.
'use strict';

const Demo = (() => {
  const FAST = 3;   // the SAGs move this many times faster than they say, so people can see it happen
  let active = false, g = null, sags = [];
  const M = (x) => x * MI;
  async function prepare() {
    active = !!(Bridge.api.demo && await Bridge.api.demo());
    if (!active) return;
    g = Nav.prepare(await Bridge.api.load_route('demo-ride')).geom;
    const end = g.length / MI;
    sags = [
      { call: 'N0CALL-1', name: 'SAG 1', a: M(1), dir: 1, mph: 22, lo: 0.3, hi: end * .45 },
      { call: 'N0CALL-2', name: 'SAG 2', a: M(6), dir: 1, mph: 18, lo: end * .35, hi: end * .75 },
      { call: 'N0CALL-3', name: 'SAG 3', a: M(end - 1), dir: -1, mph: 25, lo: end * .6, hi: end - .2 },
      { call: 'N0CALL-4', name: 'Sweep', a: M(0.2), dir: 1, mph: 9, lo: 0.1, hi: end * .9 },
      { call: 'N0CALL-5', name: 'SAG 4 (Mechanic)', a: M(end * .5), dir: 1, mph: 20, lo: end * .3, hi: end * .8 }];
    // the morning so far, so Reports has something to show
    const pts = [], now = Date.now();
    for (let t = now - 75 * 60e3; t < now; t += 30e3) for (const s of sags) { step(s, 30); const p = Nav.pointAt(g, s.a); pts.push({ c: s.call, n: s.name, t, a: +p[1].toFixed(5), o: +p[0].toFixed(5) }); }
    await Bridge.api.track_add(pts);
    // and one rider call already dealt with
    const t0 = now - 42 * 60e3, at = Nav.pointAt(g, M(4.6)).map(x => +x.toFixed(6)), sag = { who: 'SAG 1', call: 'N0CALL-1' }, e = (min, k, more) => ({ t: t0 + min * 60e3, k, id: t0, ...more });
    await Bridge.api.log_add([e(0, 'help', { why: 'retire', where: 'course mile 4.6', at }), e(1, 'sent', { ...sag, note: '1.8 mi along the course, behind the rider' }), e(7, 'there', sag), e(19, 'done', sag)]);
    const b = document.createElement('div'); b.id = 'demo-tag'; b.textContent = `DEMO: simulated SAGs, ${FAST}× speed`; document.body.append(b);
    document.body.classList.add('demo');
  }
  function step(s, sec) {
    const job = Assist.jobs().find(j => j.sag === s.call), far = s.mph * .44704 * sec;
    s.still = false;
    if (job) {   // sent to a rider: drive there and wait
      const c = EventMode.courseOf(job.at), left = c ? c.along - s.a : 0;
      if (Math.abs(left) <= far) { s.a += left; s.still = true; } else { s.dir = Math.sign(left); s.a += s.dir * far; }
      return;
    }
    s.a += s.dir * far;
    if (s.a > M(s.hi)) { s.a = M(s.hi); s.dir = -1; } else if (s.a < M(s.lo)) { s.a = M(s.lo); s.dir = 1; }
  }
  function send() {
    const t = Date.now();
    OKNav.onAprs({ type: 'batch', items: sags.map(s => {
      const p = Nav.pointAt(g, s.a), mph = s.still ? 0 : Math.round(s.mph + Math.sin(t / 9000 + s.a) * 2);
      return { type: 'pos', call: s.call, from: s.call, object: false, lon: +p[0].toFixed(5), lat: +p[1].toFixed(5), mph, course: (Nav.bearingAt(g, s.a) + (s.dir < 0 ? 180 : 0)) % 360, sym: '/>', comment: '', t, via: 'demo' };
    }) });
  }
  function start() {
    if (!active) return;
    send();
    setInterval(() => { for (const s of sags) step(s, 2 * FAST); send(); }, 2000);
  }
  return { prepare, start, on: () => active };
})();

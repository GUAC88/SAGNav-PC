// Several control stations at one event: each saves its recorded positions and log to a file, and any of them adds the
// others' files to make the combined reports. Added files are only used for reports; they never change this station's own records.
'use strict';

const Stations = (() => {
  const EXT = '.sagstation', SAME = 90e3;   // the same position again within this long is the same packet
  let others = [];         // { id, name, from, to, tracks, log, shift, matched }
  const many = () => others.length > 0;
  const myName = () => S.settings.stationName || 'This station';
  function myId() { if (!S.settings.stationId) { S.settings.stationId = Math.random().toString(36).slice(2, 12); saveSettings(); } return S.settings.stationId; }
  const spot = (p) => `${p.c}|${p.a.toFixed(4)}|${p.o.toFixed(4)}`;

  // ---------------------------------------------------------------- this station's file
  async function save() {
    const name = $('st-name').value.trim(), [a, b] = Reports.range();
    if (!name) { toast('Type this station’s name first, like Control 1'); return $('st-name').focus(); }
    if (!(a < b)) return toast('The end time must be after the start time');
    await Reports.flush(); await CPLog.flush();
    const [tracks, log] = await Promise.all([Bridge.api.track_load(a, b), Bridge.api.log_load(a, b)]);
    if (!tracks.length && !log.length) return toast('Nothing was recorded in this period');
    const r = await Bridge.api.save_event_file(`${Reports.stamp(a).slice(0, 10)} ${name}`, JSON.stringify({ type: 'sagnav-station', version: 1, id: myId(), station: name, saved: Date.now(), from: a, to: b, tracks, log }), EXT);
    if (r.ok) toast('Saved ' + r.path); else if (r.error) toast('Could not save the file: ' + r.error);
  }

  // ---------------------------------------------------------------- the others' files
  // Check everything from a file before using any of it
  function read(text) {
    const f = JSON.parse(text), str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : ''), num = (v, lim) => typeof v === 'number' && Math.abs(v) <= lim;
    if (!f || f.type !== 'sagnav-station' || !Array.isArray(f.tracks) || !Array.isArray(f.log)) throw new Error('not a station file');
    const id = /^\w{1,20}$/.test(f.id) ? f.id : '', name = str(f.station, 40).trim();
    if (!id || !name) throw new Error('not a station file');
    const tracks = f.tracks.filter(p => p && typeof p.c === 'string' && num(p.t, 1e14) && num(p.a, 90) && num(p.o, 180))
      .map(p => ({ c: p.c === 'ME' ? 'ME@' + id : p.c.slice(0, 20), n: str(p.n, 80), t: p.t, a: p.a, o: p.o }));
    const log = f.log.filter(e => e && typeof e.k === 'string' && num(e.t, 1e14)).map(e => ({ t: e.t, k: e.k.slice(0, 20), id: e.id ? id + ':' + String(e.id).slice(0, 20) : undefined,
      why: ['med', 'retire', 'mech'].includes(e.why) ? e.why : '', bib: str(e.bib, 20), info: str(e.info, 200), who: str(e.who, 80), call: str(e.call, 20), where: str(e.where, 200), note: str(e.note, 300),
      at: Array.isArray(e.at) && num(e.at[0], 180) && num(e.at[1], 90) ? [e.at[0], e.at[1]] : undefined }));
    const times = [...tracks, ...log].reduce((r, x) => [Math.min(r[0], x.t), Math.max(r[1], x.t)], [Infinity, -Infinity]);
    return { id, name, from: num(f.from, 1e14) ? f.from : times[0], to: num(f.to, 1e14) ? f.to : times[1], tracks, log };
  }
  async function add(files) {
    let added = 0;
    for (const file of files) {
      try {
        const f = read(await file.text());
        if (f.id === myId()) { toast(`${f.name} is this station’s own file. Its records are already here.`); continue; }
        others = [...others.filter(o => o.id !== f.id), f].sort((x, y) => x.name.localeCompare(y.name, undefined, { numeric: true })); added++;
      } catch (e) { toast(`Couldn't open ${file.name}: ${e instanceof SyntaxError ? 'not a station file' : e.message}`); }
    }
    if (!added) return;
    await Reports.show(others[others.length - 1].from, others[others.length - 1].to);
    toast(`Added ${added} station${added === 1 ? '' : 's'}. Both reports now cover ${others.length + 1} stations.`);
  }

  // ---------------------------------------------------------------- putting them together
  // How far another laptop's clock is off: both heard the same packets, so compare the times of positions each has only once
  function clock(own, theirs) {
    const once = (list) => { const m = new Map(); for (const p of list) { const k = spot(p); m.set(k, m.has(k) ? null : p.t); } return m; };
    const a = once(own), diffs = [];
    for (const [k, t] of once(theirs)) if (t !== null && a.get(k)) diffs.push(a.get(k) - t);
    if (diffs.length < 5) return { shift: 0, matched: diffs.length };
    const mid = diffs.sort((x, y) => x - y)[diffs.length >> 1], agree = diffs.filter(d => Math.abs(d - mid) < 30e3).length;
    return { shift: Math.abs(mid) > 15e3 && agree > diffs.length / 2 ? mid : 0, matched: diffs.length };   // a few seconds is only the internet being slower than radio
  }
  function tracks(own, a, b) {
    if (!many()) return own;
    const names = {}; for (const p of own) if (p.n) names[p.c] = p.n;   // this station's names win
    let pool = [...own];
    for (const o of others) {
      Object.assign(o, clock(pool, o.tracks));
      for (const p of o.tracks) { const t = p.t + o.shift; if (t >= a && t <= b) pool.push({ ...p, t, n: names[p.c] || p.n }); }
      for (const p of o.tracks) if (!names[p.c]) names[p.c] = p.n;
    }
    const seen = new Map();
    return pool.sort((x, y) => x.t - y.t).filter(p => { const k = spot(p), last = seen.get(k); seen.set(k, p.t); return last === undefined || p.t - last > SAME; });
  }
  // call after tracks(), which works out the clocks
  function log(own, a, b) {
    if (!many()) return own;
    const all = own.map(e => ({ ...e, st: myName() }));
    for (const o of others) for (const e of o.log) { const t = e.t + (o.shift || 0); if (t >= a && t <= b) all.push({ ...e, t, st: o.name }); }
    return all.sort((x, y) => x.t - y.t);
  }
  // every added log entry, whatever the period: used to find the event's hours
  const allLog = () => others.flatMap(o => o.log.map(e => ({ ...e, t: e.t + (o.shift || 0), st: o.name })));
  const off = (o) => { const s = Math.round(Math.abs(o.shift) / 1000); return o.shift ? `clock was ${s < 90 ? s + ' seconds' : Math.round(s / 60) + ' minutes'} ${o.shift > 0 ? 'behind' : 'ahead'}, corrected` : ''; };
  const note = () => (many() ? `<p>Combined from ${[myName(), ...others.map(o => o.name)].map(esc).join(', ')}.</p>` : S.settings.stationName ? `<p>Recorded by ${esc(S.settings.stationName)}.</p>` : '');

  function render() {
    $('st-list').innerHTML = others.map(o => `<div class="frow"><span class="rname"><b>${esc(o.name)}</b><br><span class="hint">${esc([`${o.tracks.length.toLocaleString()} positions`, `${o.log.filter(e => e.k === 'help').length} rider calls`, off(o)].filter(Boolean).join(' · '))}</span></span><button class="btn" data-del="${o.id}" title="Take this station out of the reports">✕</button></div>`).join('');
    $('st-list').querySelectorAll('[data-del]').forEach(el => el.onclick = () => { others = others.filter(o => o.id !== el.dataset.del); Reports.load(); });
  }
  function wire() {
    $('st-name').value = S.settings.stationName || '';
    $('st-name').onchange = (e) => { S.settings.stationName = e.target.value.trim(); saveSettings(); if (many()) Reports.load(); };
    $('st-save').onclick = save;
    $('st-add').onclick = () => $('st-file').click();
    $('st-file').onchange = (e) => { const f = [...e.target.files]; e.target.value = ''; add(f); };
  }
  return { wire, add, tracks, log, allLog, many, note, render, EXT };
})();

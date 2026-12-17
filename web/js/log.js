// Command post log: rider calls and responses, SAGs going quiet and coming back, events opened.
// Written to disk as it happens (one file per day), and made into its own report, apart from the mileage report.
'use strict';

const CPLog = (() => {
  let queue = [], timer = null, list = [];
  // e: { k: kind, id: which rider call, who/call: the SAG, where, at: [lon,lat], note }
  function add(e, t = Date.now()) {
    if (!Bridge.api.log_add) return;
    queue.push({ t: Math.round(t), ...e }); flush();
  }
  async function flush() {
    clearTimeout(timer); timer = null;
    if (!queue.length) return;
    const send = queue; queue = [];
    try { await Bridge.api.log_add(send); }
    catch (e) { console.error(e); queue = send.concat(queue); timer = setTimeout(flush, 15000); }
  }
  const WORDS = { help: 'Rider needs help', why: 'Reason changed', info: 'Details added', sent: 'Help sent', change: 'Taken off the call', moved: 'Rider location corrected', there: 'On site', done: 'Rider taken care of', cancel: 'Call canceled',
    quiet: 'SAG went quiet', back: 'SAG heard again', event: 'Event opened', start: 'Event started', stop: 'Event stopped' };
  const OURS = ['event', 'start', 'stop'];   // things the control operator did
  const time = (t, day) => new Date(t).toLocaleString([], { ...(day ? { month: 'short', day: 'numeric' } : {}), hour: 'numeric', minute: '2-digit' });
  const took = (ms) => { const m = Math.round(ms / 60e3); return m < 1 ? 'under 1 min' : m < 60 ? m + ' min' : `${Math.floor(m / 60)} h ${m % 60} min`; };

  // one line per rider call, put together from its log entries
  function calls(log) {
    const by = new Map();
    for (const e of log) {
      if (e.k === 'help') by.set(e.id, { n: by.size + 1, t: e.t, st: e.st, why: e.why || '', bib: e.bib || '', info: e.info || '', where: e.where, at: e.at });
      const c = e.id && by.get(e.id);
      if (!c) continue;
      if (e.k === 'sent') { c.who = e.who; c.call = e.call; c.sent = e.t; c.first = c.first || e.t; c.there = null; }
      else if (e.k === 'change') { c.who = ''; c.sent = c.there = null; }
      else if (e.k === 'why') c.why = e.why;
      else if (e.k === 'info') { c.bib = e.bib || ''; c.info = e.info || ''; }
      else if (e.k === 'moved') { c.where = e.where; c.at = e.at; }
      else if (e.k === 'there') c.there = e.t;
      else if (e.k === 'done') c.done = e.t;
      else if (e.k === 'cancel') c.cancel = e.t;
    }
    const cs = [...by.values()];
    // two stations may both have logged one rider: point it out, the operators know whether it is
    cs.forEach((c, i) => { const twin = cs.slice(0, i).find(x => x.st !== c.st && c.t - x.t < 20 * 60e3 && x.at && c.at && Geo.dist(x.at, c.at) < 500); if (twin) c.twin = twin.n; });
    return cs;
  }
  const state = (c) => (c.cancel ? 'Canceled' : c.done ? 'Taken care of' : c.there ? 'On site' : c.sent ? 'Help on the way' : 'Waiting for help');
  const callOf = (cs, log, e) => { const h = e.id && log.find(x => x.k === 'help' && x.id === e.id); return h ? cs.find(x => x.t === h.t && x.st === h.st) : null; };
  const rider = (c) => `Rider ${c.n}${c.bib ? `, number ${c.bib}` : ''}`;
  const need = (why) => (why && Assist.WHY[why]) || 'Not given';
  const reason = (c) => need(c.why) + (c.info ? ': ' + c.info : '');
  // every log line answers who, what, when, where and why; what a line doesn't say itself comes from its rider call
  function five(e, cs) {
    const c = callOf(cs, list, e), sag = e.who && e.call && e.who !== e.call ? `${e.who} (${e.call})` : e.who || '';
    return { who: [sag, c ? rider(c) : ''].filter(Boolean).join(' → ') || (OURS.includes(e.k) ? e.st || S.settings.stationName || 'Control' : ''),
      what: (WORDS[e.k] || e.k) + (OURS.includes(e.k) && e.note ? ': ' + e.note : ''), where: e.where || (c && c.where) || '',
      why: c ? (e.k === 'help' || e.k === 'why' ? need(e.why) + (e.info ? ': ' + e.info : '') : reason(c)) : e.k === 'quiet' ? e.note || '' : '', note: c ? e.note || '' : '' };
  }

  async function load(a, b) {
    list = [];
    if (Bridge.api.log_load && a < b) { await flush(); list = Stations.log(await Bridge.api.log_load(a, b), a, b).sort((x, y) => x.t - y.t); }
    const cs = calls(list), box = $('rl-list');
    box.innerHTML = list.length ? `<p><b>${cs.length} rider call${cs.length === 1 ? '' : 's'}</b></p>` + cs.map(c => `<div class="frow"><span class="rname"><b>${esc(rider(c))}${c.who ? ': ' + esc(c.who) : ''}</b><br><span class="hint">${time(c.t)} · ${esc(reason(c))} · ${esc(c.where || '')} · ${state(c)}${c.done ? ' in ' + took(c.done - c.t) : ''}${c.st ? ' · ' + esc(c.st) : ''}${c.twin ? ` · may be the same as Rider ${c.twin}` : ''}</span></span></div>`).join('')
      : '<p class="hint">Nothing logged in this period. Rider calls are logged in Command Post mode.</p>';
    $('rl-make').disabled = !list.length;
  }

  function html(title, rng) {
    const many = Stations.many(), cs = calls(list), multi = new Date(rng[0]).toDateString() !== new Date(rng[1]).toDateString();
    const after = (t, from) => (t ? `${time(t, multi)}<br><small>${took(t - from)}</small>` : '');
    const avg = (f) => { const v = cs.map(f).filter(x => x != null); return v.length ? took(v.reduce((a, b) => a + b, 0) / v.length) : null; };
    const sums = [['help was sent', avg(c => (c.first ? c.first - c.t : null))], ['help reached the rider', avg(c => (c.there ? c.there - c.t : null))], ['the rider was taken care of', avg(c => (c.done ? c.done - c.t : null))]].filter(x => x[1]);
    return Reports.page(title, rng, Stations.note() + hoursLine(multi) + `<h2>Rider calls: ${cs.length}</h2>` + (cs.length ? `<p>${Object.keys(Assist.WHY).map(k => [need(k), cs.filter(c => (c.why || '') === k).length]).filter(x => x[1]).map(([a, b]) => `${a}: ${b}`).join(' · ')}</p>` : '')
      + (cs.length ? `<table><thead><tr>${many ? '<th>Station</th>' : ''}<th>Who</th><th>Why</th><th>Where</th><th>When</th><th>Who went</th><th>Sent</th><th>On site</th><th>Finished</th><th>What happened</th></tr></thead><tbody>${cs.map(c => `<tr>${many ? `<td>${esc(c.st || '')}</td>` : ''}<td>${esc(rider(c))}</td><td>${esc(reason(c))}</td><td>${esc(c.where || '')}</td><td>${time(c.t, multi)}</td><td>${esc(c.who || '')}</td><td>${after(c.sent, c.t)}</td><td>${after(c.there, c.t)}</td><td>${after(c.done || c.cancel, c.t)}</td><td>${state(c)}${c.twin ? `<br><small>May be the same as Rider ${c.twin}</small>` : ''}</td></tr>`).join('')}</tbody></table>
        ${cs.some(c => c.twin) ? '<p class="note">“May be the same” means two stations logged a rider within 20 minutes and about a quarter mile of each other. Both are counted above.</p>' : ''}
        ${sums.length ? `<p><b>Average time from the report until:</b> ${sums.map(([a, b]) => `${a}, ${b}`).join(' · ')}</p>` : ''}
        <p class="note">The minutes are counted from when the rider was reported. “On site” comes from the vehicle's APRS positions, so it can be a few minutes late, unless the operator marked it. It is blank if neither happened.</p>` : '<p>No rider calls in this period.</p>')
      + `<h2>Full log</h2><table><thead><tr><th>When</th>${many ? '<th>Station</th>' : ''}<th>Who</th><th>What</th><th>Where</th><th>Why</th></tr></thead><tbody>${list.map(e => { const f = five(e, cs); return `<tr><td>${time(e.t, multi)}</td>${many ? `<td>${esc(e.st || '')}</td>` : ''}<td>${esc(f.who)}</td><td>${esc(f.what)}${f.note ? `<br><small>${esc(f.note)}</small>` : ''}</td><td>${esc(f.where)}</td><td>${esc(f.why)}</td></tr>`; }).join('')}</tbody></table>`);
  }
  const hoursLine = (multi) => EventClock.line(list, t => time(t, multi));
  // for the mileage report: the rider calls each SAG answered, which is why it drove where it did
  function answered(sags, multi) {
    const cs = calls(list).filter(c => c.who && !c.cancel), rows = cs.filter(c => sags.some(m => m.call === c.call));
    if (!rows.length) return '';
    return `<h2>Rider calls answered</h2><table><thead><tr><th>Who</th><th>What</th><th>When</th><th>Where</th><th>Why</th></tr></thead><tbody>${rows.map(c => `<tr><td>${esc(c.who)}</td><td>Went to ${esc(rider(c))}. ${state(c)}.</td><td>${time(c.sent, multi)}${c.done ? ` to ${time(c.done)}` : ''}</td><td>${esc(c.where || '')}</td><td>${esc(reason(c))}</td></tr>`).join('')}</tbody></table>`;
  }
  function csv() {
    const cs = calls(list), q = Reports.csvCell;
    return '\ufeff' + [['When', 'Who', 'What', 'Where', 'Why', 'Note', 'Rider', 'Rider number', 'SAG', 'Callsign', 'Latitude', 'Longitude', ...(Stations.many() ? ['Station'] : [])].map(q).join(','),
      ...list.map(e => { const f = five(e, cs), c = callOf(cs, list, e), at = e.at || (c && c.at); return [Reports.stamp(e.t), f.who, f.what, f.where, f.why, f.note, c ? 'Rider ' + c.n : '', c ? c.bib : '', e.who || '', e.call || ''].map(q).concat(at ? [at[1], at[0]] : ['', ''], Stations.many() ? [q(e.st || '')] : []).join(','); })].join('\r\n') + '\r\n';
  }
  async function make() {
    const rng = Reports.range(), btn = $('rl-make'), title = (S.settings.cpEvent || (S.route && S.route.name) || 'SAG') + ' command post log';
    btn.disabled = true; $('rl-done').textContent = '';
    try {
      await load(...rng);
      const r = await Bridge.api.save_report(`${Reports.stamp(rng[0]).slice(0, 10)} ${title}`, { 'report.html': html(title, rng), 'command-post-log.csv': csv() });
      $('rl-done').textContent = r.ok ? 'Saved in ' + r.folder : 'Could not save the report: ' + r.error;
    } catch (e) { console.error(e); $('rl-done').textContent = 'Report failed: ' + e.message; }
    finally { btn.disabled = !list.length; }
  }
  return { add, load, flush, answered, hoursLine, wire: () => { $('rl-make').onclick = make; } };
})();

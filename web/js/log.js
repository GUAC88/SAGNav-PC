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
  const WORDS = { help: 'Rider needs help', why: 'Need changed', sent: 'Help sent', change: 'Taken off the call', moved: 'Rider location corrected', there: 'On site', done: 'Rider taken care of', cancel: 'Call canceled',
    quiet: 'SAG went quiet', back: 'SAG heard again', event: 'Event opened' };
  const time = (t, day) => new Date(t).toLocaleString([], { ...(day ? { month: 'short', day: 'numeric' } : {}), hour: 'numeric', minute: '2-digit' });
  const took = (ms) => { const m = Math.round(ms / 60e3); return m < 1 ? 'under 1 min' : m < 60 ? m + ' min' : `${Math.floor(m / 60)} h ${m % 60} min`; };

  // one line per rider call, put together from its log entries
  function calls(log) {
    const by = new Map();
    for (const e of log) {
      if (e.k === 'help') by.set(e.id, { n: by.size + 1, t: e.t, why: e.why || '', where: e.where, at: e.at });
      const c = e.id && by.get(e.id);
      if (!c) continue;
      if (e.k === 'sent') { c.who = e.who; c.sent = e.t; c.first = c.first || e.t; c.there = null; }
      else if (e.k === 'change') { c.who = ''; c.sent = c.there = null; }
      else if (e.k === 'why') c.why = e.why;
      else if (e.k === 'moved') { c.where = e.where; c.at = e.at; }
      else if (e.k === 'there') c.there = e.t;
      else if (e.k === 'done') c.done = e.t;
      else if (e.k === 'cancel') c.cancel = e.t;
    }
    return [...by.values()];
  }
  const state = (c) => (c.cancel ? 'Canceled' : c.done ? 'Taken care of' : c.there ? 'On site' : c.sent ? 'Help on the way' : 'Waiting for help');
  const riderOf = (cs, log, e) => { if (!e.id) return ''; const h = log.find(x => x.k === 'help' && x.id === e.id), c = h && cs.find(x => x.t === h.t); return c ? 'Rider ' + c.n : 'Rider'; };
  const need = (why) => (why && Assist.WHY[why]) || 'Not given';
  const detail = (e) => [e.k === 'help' || e.k === 'why' ? need(e.why) : '', e.who && e.call && e.who !== e.call ? `${e.who} (${e.call})` : e.who || '', e.where || '', e.note || ''].filter(Boolean).join(' · ');

  async function load(a, b) {
    list = [];
    if (Bridge.api.log_load && a < b) { await flush(); list = (await Bridge.api.log_load(a, b)).sort((x, y) => x.t - y.t); }
    const cs = calls(list), box = $('rl-list');
    box.innerHTML = list.length ? `<p><b>${cs.length} rider call${cs.length === 1 ? '' : 's'}</b></p>` + cs.map(c => `<div class="frow"><span class="rname"><b>Rider ${c.n}${c.who ? ': ' + esc(c.who) : ''}</b><br><span class="hint">${time(c.t)} · ${need(c.why)} · ${esc(c.where || '')} · ${state(c)}${c.done ? ' in ' + took(c.done - c.t) : ''}</span></span></div>`).join('')
      : '<p class="hint">Nothing logged in this period. Rider calls are logged in Command Post mode.</p>';
    $('rl-make').disabled = !list.length;
  }

  function html(title, rng) {
    const cs = calls(list), multi = new Date(rng[0]).toDateString() !== new Date(rng[1]).toDateString();
    const after = (t, from) => (t ? `${time(t, multi)}<br><small>${took(t - from)}</small>` : '');
    const avg = (f) => { const v = cs.map(f).filter(x => x != null); return v.length ? took(v.reduce((a, b) => a + b, 0) / v.length) : null; };
    const sums = [['help was sent', avg(c => (c.first ? c.first - c.t : null))], ['help reached the rider', avg(c => (c.there ? c.there - c.t : null))], ['the rider was taken care of', avg(c => (c.done ? c.done - c.t : null))]].filter(x => x[1]);
    return Reports.page(title, rng, `<h2>Rider calls: ${cs.length}</h2>` + (cs.length ? `<p>${Object.keys(Assist.WHY).map(k => [need(k), cs.filter(c => (c.why || '') === k).length]).filter(x => x[1]).map(([a, b]) => `${a}: ${b}`).join(' · ')}</p>` : '')
      + (cs.length ? `<table><thead><tr><th>Rider</th><th>Need</th><th>Where</th><th>Reported</th><th>Who went</th><th>Sent</th><th>On site</th><th>Finished</th><th>Result</th></tr></thead><tbody>${cs.map(c => `<tr><td>${c.n}</td><td>${need(c.why)}</td><td>${esc(c.where || '')}</td><td>${time(c.t, multi)}</td><td>${esc(c.who || '')}</td><td>${after(c.sent, c.t)}</td><td>${after(c.there, c.t)}</td><td>${after(c.done || c.cancel, c.t)}</td><td>${state(c)}</td></tr>`).join('')}</tbody></table>
        ${sums.length ? `<p><b>Average time from the report until:</b> ${sums.map(([a, b]) => `${a}, ${b}`).join(' · ')}</p>` : ''}
        <p class="note">The minutes are counted from when the rider was reported. “On site” comes from the vehicle's APRS positions, so it can be a few minutes late, unless the operator marked it. It is blank if neither happened.</p>` : '<p>No rider calls in this period.</p>')
      + `<h2>Full log</h2><table><thead><tr><th>Time</th><th>What happened</th><th>Rider</th><th>Details</th></tr></thead><tbody>${list.map(e => `<tr><td>${time(e.t, multi)}</td><td>${esc(WORDS[e.k] || e.k)}</td><td>${riderOf(cs, list, e)}</td><td>${esc(detail(e))}</td></tr>`).join('')}</tbody></table>`);
  }
  function csv() {
    const cs = calls(list), q = Reports.csvCell;
    return '\ufeff' + [['Time', 'What happened', 'Rider', 'Need', 'Who', 'Callsign', 'Where', 'Note', 'Latitude', 'Longitude'].map(q).join(','),
      ...list.map(e => [q(Reports.stamp(e.t)), q(WORDS[e.k] || e.k), q(riderOf(cs, list, e)), q(e.k === 'help' || e.k === 'why' ? need(e.why) : ''), q(e.who || ''), q(e.call || ''), q(e.where || ''), q(e.note || ''), e.at ? e.at[1] : '', e.at ? e.at[0] : ''].join(','))].join('\r\n') + '\r\n';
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
  return { add, load, wire: () => { $('rl-make').onclick = make; } };
})();

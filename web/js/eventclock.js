// Start event / Stop event on the Command Post board, pressed when the radio net opens and closes.
// Both are written to the log, and the reports then cover exactly those hours.
'use strict';

const EventClock = (() => {
  const hm = (t) => new Date(t).toLocaleString([], { ...(new Date(t).toDateString() === new Date().toDateString() ? {} : { month: 'short', day: 'numeric' }), hour: 'numeric', minute: '2-digit' });
  const ran = (ms) => { const m = Math.max(0, Math.floor(ms / 60e3)); return m < 60 ? m + ' min' : `${Math.floor(m / 60)} h ${m % 60} min`; };
  const run = () => S.settings.cpRun || null;        // { t, name } while an event is running; survives a restart
  const name = () => S.settings.cpEvent || S.settings.cpTitle || (S.route && S.route.name) || '';
  let asking = false, stopped = null, drawn = '';

  function log(k, label, t) {
    const at = CommandPost.post(), p = at && (S.settings.cpPlaces || []).find(x => Geo.dist(x.at, at) < 5);
    CPLog.add({ k, note: label, where: at ? (p ? p.name : 'Command post') : '', at: at || undefined }, t);
  }
  function start() {
    const t = Date.now();
    S.settings.cpRun = { t, name: name() }; saveSettings();
    stopped = null; log('start', name(), t); draw();
    toast('Event started at ' + hm(t));
  }
  function stop() {
    const r = run(), t = Date.now();
    if (!r) return;
    S.settings.cpRun = null; saveSettings();
    asking = false; stopped = { t, from: r.t }; log('stop', r.name, t); draw();
  }
  function draw() {
    if (!CommandPost.on()) return;
    const r = run(), open = Assist.jobs().length;
    const html = !r ? (stopped ? `<span><b>Event stopped</b> ${hm(stopped.t)}<br><span class="hint">Ran ${ran(stopped.t - stopped.from)}</span></span><button class="btn evgo" data-do="reports">Make reports</button><button class="btn" data-do="start">Start again</button>`
      : '<span class="hint">Press when the net opens. Reports will cover the event’s hours.</span><button class="btn evgo" data-do="start">Start event</button>')
      : asking ? `<span><b>Stop the event?</b>${open ? `<br><span class="hint">${open} rider call${open === 1 ? ' is' : 's are'} still open.</span>` : ''}</span><button class="btn evstop" data-do="stop">Stop event</button><button class="btn" data-do="keep">Keep going</button>`
      : `<span><b>Event running</b> ${ran(Date.now() - r.t)}<br><span class="hint">Started ${hm(r.t)}</span></span><button class="btn" data-do="ask">Stop event</button>`;
    if (html === drawn) return;
    drawn = html;
    const box = $('cp-run'), act = { start, stop, ask: () => { asking = true; draw(); }, keep: () => { asking = false; draw(); }, reports: () => { if (!$('d-reports').classList.contains('open')) $('btn-reports').click(); } };
    box.innerHTML = html; box.classList.toggle('going', !!r);
    box.querySelectorAll('[data-do]').forEach(el => el.onclick = () => act[el.dataset.do]());
  }

  // The event's hours from log entries: first start to last stop, over every station. stop is null if nobody pressed it.
  function hours(entries) {
    const by = {};
    for (const e of [...entries].sort((a, b) => a.t - b.t)) {
      if (e.k !== 'start' && e.k !== 'stop') continue;
      const runs = by[e.st || ''] || (by[e.st || ''] = []), last = runs[runs.length - 1];
      if (e.k === 'start') { if (!last || last.stop) runs.push({ start: e.t, stop: null }); } else if (last && !last.stop) last.stop = e.t;
    }
    let all = Object.values(by).flat();
    const real = all.filter(r => !r.stop || r.stop - r.start >= 120e3);   // started and stopped within 2 minutes: pressed by mistake
    if (real.length) all = real;
    if (!all.length) return null;
    return { start: Math.min(...all.map(r => r.start)), stop: all.some(r => r.stop) ? Math.max(...all.map(r => r.stop || 0)) : null, open: all.some(r => !r.stop) };
  }
  function line(entries, time) {
    const h = hours(entries);
    return !h ? '' : `<p><b>${h.stop && !h.open ? `Event ran from ${time(h.start)} to ${time(h.stop)}</b> (${ran(h.stop - h.start)})` : `Event started ${time(h.start)}</b>`}</p>`;
  }
  return { draw, hours, line, run };
})();

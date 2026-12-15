// Voice commands: push-to-talk or wake word, recognized offline by Vosk in the Python side.
'use strict';

const VoiceCmd = (() => {
  let listening = false, armedUntil = 0, available = false;

  // ---------- spoken numbers -> digits ("twenty three hundred" -> 2300, "twenty third" -> 23rd)
  const UNITS = { zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
    thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
  const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
  const ORD = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, eleventh: 11, twelfth: 12,
    thirteenth: 13, fourteenth: 14, fifteenth: 15, sixteenth: 16, seventeenth: 17, eighteenth: 18, nineteenth: 19, twentieth: 20, thirtieth: 30,
    fortieth: 40, fiftieth: 50, sixtieth: 60, seventieth: 70, eightieth: 80, ninetieth: 90, hundredth: 100 };
  const suffix = (n) => (n % 100 >= 11 && n % 100 <= 13) ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th');
  function numbers(text) {
    const toks = text.split(/\s+/), out = [];
    let groups = [], cur = null, last = '';
    const flush = () => { if (cur !== null) groups.push(cur); cur = null; if (groups.length) out.push(groups.join('')); groups = []; last = ''; };
    for (const t of toks) {
      if (t in UNITS) {
        if (cur !== null && (last === 'unit' || (last === 'tens' && UNITS[t] >= 10) || last === 'teen')) { groups.push(cur); cur = 0; }
        cur = (cur || 0) + UNITS[t]; last = UNITS[t] >= 10 ? 'teen' : 'unit';
      } else if (t in TENS) {
        if (cur !== null && (last === 'unit' || last === 'tens' || last === 'teen')) { groups.push(cur); cur = 0; }
        cur = (cur || 0) + TENS[t]; last = 'tens';
      } else if ((t === 'hundred' || t === 'thousand') && cur !== null) {
        cur *= t === 'hundred' ? 100 : 1000; last = 'scale';
      } else if (t in ORD) {
        let n = ORD[t];
        if (n === 100) n = (cur || 1) * 100;
        else if (cur !== null && ((last === 'tens' && n < 10) || (last === 'scale' && n < 100))) n += cur;
        else if (cur !== null) groups.push(cur);
        const pre = n >= 100 ? '' : groups.join('');
        out.push(pre + n + suffix(n));
        cur = null; groups = []; last = '';
      } else if (t === 'and' && cur !== null) {
        // "one hundred and five"
      } else { flush(); out.push(t); }
    }
    flush();
    return out.join(' ');
  }

  // ---------- commands
  const say = (k, a) => Voice.say(Voice.p(k, a), true, true);
  const ALIASES = { 'okc': 'Oklahoma City', 'o k c': 'Oklahoma City', 'okay city': 'Oklahoma City', 'okay c': 'Oklahoma City', 'ok city': 'Oklahoma City',
    'the city': 'Oklahoma City', 't town': 'Tulsa', 'tee town': 'Tulsa', 'ba': 'Broken Arrow', 'b a': 'Broken Arrow' };
  async function handle(raw) {
    const text = numbers(raw.toLowerCase().replace(/[^\w\s'-]/g, ' ').replace(/\s+/g, ' ').trim());
    showHeard('“' + text + '”', true);
    let m;
    if (/\b(navigate|take me|go|drive|route)\b.*\b(pin|marker|there|that)\b$/.test(text)) {
      if (!Search.hasPin()) return Voice.say('There is no pin on the map. Right-click or press and hold the map to drop one.', true, true);
      return Search.goPin();
    }
    if (EventMode.on() && (m = text.match(/^(?:please )?(?:navigate|take me|go|drive|head|get me)(?: back)? to (?:the )?(?:check ?point|cp|stop|rest stop|aid station) (.+)$/))) {
      return EventMode.goToCheckpointByName(m[1]);
    }
    if ((m = text.match(/\bwhere(?: is|'s| are| was)? (?:the )?(sags?|sag (?:wagons?|vehicles?|trucks?)|support(?: vehicles?)?|everybody|everyone|team)\b(?! ?\d)/))) return Aprs.sayWhere('');
    if ((m = text.match(/\bwhere(?: is|'s)? (.+)$/)) && S.settings.aprsOn && !/\b(i|we|am|are)\b/.test(m[1])) return Aprs.sayWhere(m[1].replace(/^the /, ''));
    if (EventMode.on()) {
      if (/\b(reverse|turn (?:around|back)|go back|head back|about face|other way|opposite direction)\b/.test(text)) return EventMode.reverse();
      if (/\b(add|mark|drop|new|set|save)\b.*\b(check ?point|cp)\b|\bmark (?:this|it|here)\b|^at a check ?point$/.test(text)) return EventMode.addHere();
      if (/\b(what mile|which mile|mile marker|what's my mile|course status|status|where am i on the course|next check ?point|how far to (?:the )?(?:next )?check ?point)\b/.test(text)) return EventMode.sayStatus();
    }
    if ((m = text.match(/^(?:please )?(?:navigate|take me|go|drive|directions|get me|route me|set (?:a )?course)(?: to| for)? (.+)$/))) {
      let q = m[1].replace(/^the /, '').replace(/\s+(?:please|now)$/, '');
      q = ALIASES[q] || q;
      // A misheard town name? ("tell equa" -> Tahlequah)
      const fix = PlaceFix.match(q, await Search.places());
      const town = fix && { name: fix.name, sub: 'Town, Oklahoma', lon: fix.lon, lat: fix.lat };
      say('searching', { q: fix && fix.strong ? fix.name : q });
      if (!(await checkOnline())) {
        const off = (await Search.offlineMatches(q)).find(r => r.routeId);
        if (off) { await selectRoute(off.routeId); startNav(false); return; }
        return say('noinet');
      }
      if (fix && fix.strong) return Search.navigateTo(town);
      const r = await Search.best(q);
      if (town && (!r || !PlaceFix.resembles(q, r.name))) return Search.navigateTo(town);
      if (!r) return say('notfound', { q });
      return Search.navigateTo(r);
    }
    if (/\b(stop|dop|top|stopped|cancel|end|and|exit|quit)\b.*\b(navigation|navigating|route|guidance|trip)\b|^(stop|cancel)$/.test(text)) {
      if (S.navigating) { stopNav(); say('stopped'); } else say('ok'); return;
    }
    if (/^(start|begin|resume)\b.*\b(route|navigation|trip)\b|^let's go$/.test(text)) { if (!S.route) return say('noroute'); return startNav(false); }
    if (/\bsimulat/.test(text)) { if (!S.route) return say('noroute'); return startNav(true); }
    if (/\b(unmute|voice on|sound on|speak)\b/.test(text)) { if (S.settings.muted) $('btn-mute').click(); return say('ok'); }
    if (/\b(mute|quiet|silence|shut up|voice off)\b/.test(text)) { say('ok'); setTimeout(() => { if (!S.settings.muted) $('btn-mute').click(); }, 900); return; }
    if (/\b(how far|how long|distance|eta|arrive|arrival|time left|remaining)\b/.test(text)) {
      if (!S.navigating || !S.lastState) return say('noroute');
      return say('remain', { mi: (S.lastState.remaining / MI).toFixed(1), eta: fmtClock(new Date(Date.now() + S.lastState.etaSec * 1000)) });
    }
    if (/\b(repeat|say again|what's next|whats next|next turn|what now|instruction)\b/.test(text)) {
      if (!S.navigating || !S.lastState) return say('noroute');
      const st = S.lastState; return Voice.say(`In ${fmtDist(st.distToNext, true)}, ${lc(Nav.instruction(st.next))}.`, true, true);
    }
    if (/\bwhere am i\b|\bwhere are we\b|\bcurrent location\b/.test(text)) return whereAmI();
    if (/\bzoom in\b|\bcloser\b/.test(text)) { map.zoomIn(); return; }
    if (/\bzoom out\b|\bfarther\b|\bfurther\b/.test(text)) { map.zoomOut(); return; }
    if (/\b(overview|whole route|show (?:the |me the )?route|entire route)\b/.test(text)) { overview(); return; }
    if (/\b(re-?center|center|follow me|my location)\b/.test(text)) { recenter(); return; }
    if (/\bsatellite\b/.test(text)) { setStyle(/google/.test(text) ? 'google-hybrid' : /bing|azure/.test(text) ? 'azure-hybrid' : 'usgs'); return say('ok'); }
    if (/\b(standard|normal|regular|street) map\b|\bmap view\b/.test(text)) { setStyle(/google/.test(text) ? 'google-road' : 'standard'); return say('ok'); }
    if (/\bnight mode\b|\bdark mode\b/.test(text)) { setTheme('night'); return say('ok'); }
    if (/\bday mode\b|\blight mode\b/.test(text)) { setTheme('day'); return say('ok'); }
    if (/\b(recalculate|reroute|re-route|new route)\b/.test(text)) {
      if (S.route && S.route.kind === 'dest' && S.lastFix) { S.lastState && (S.lastState.offRoute = true); Search.maybeReroute({ offRoute: true }, S.lastFix); return; }
      return say('noroute');
    }
    if (/\b(thank you|thanks)\b/.test(text)) return Voice.say(S.settings.persona === 'butler' ? `My pleasure${S.settings.honorific ? ', ' + S.settings.honorific : ''}.` : "You're welcome.", true, true);
    if (/\b(hello|hi|hey|good (?:morning|afternoon|evening))\b/.test(text) && text.split(' ').length <= 3) return say('greet');
    say('nope');
  }

  function setStyle(v) { S.settings.mapStyle = v; $('map-style').value = v; $('map-style').onchange({ target: $('map-style') }); }
  function setTheme(v) { S.settings.theme = v; segSet('theme', v); saveSettings(); applyMapStyle(); }

  async function whereAmI() {
    if (!S.lastFix) return Voice.say('I have no GPS position yet.', true, true);
    const p = [S.lastFix.lon, S.lastFix.lat];
    // nearest town
    let near = null;
    try {
      const b64 = await Bridge.api.read_asset('places_ok.json');
      const list = b64 ? JSON.parse(new TextDecoder().decode(b64ToBuf(b64))) : [];
      for (const [name, lat, lon] of list) { const d = Geo.dist(p, [lon, lat]); if (!near || d < near.d) near = { name, d, b: Geo.bearing([lon, lat], p) }; }
    } catch { /* ignore */ }
    // road under us
    let road = '';
    const feats = roadFeatures();
    let bestD = 40;
    const P = Geo.projector(p[1]);
    for (const f of feats) {
      const nm = roadName(f.properties); if (!nm) continue;
      const lines = f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.type === 'MultiLineString' ? f.geometry.coordinates : [];
      for (const ln of lines) for (let i = 0; i < ln.length - 1; i++) { const d = Geo.projectSeg(p, ln[i], ln[i + 1], P).d; if (d < bestD) { bestD = d; road = nm; } }
    }
    let s = road ? `We are on ${road}` : 'We are';
    if (near) s += near.d < 1500 ? ` in ${near.name}` : ` ${fmtDist(near.d, true)} ${Geo.compass(near.b)} of ${near.name}`;
    Voice.say(s + '.', true, true);
  }

  // ---------- recognizer events from Python
  function onVoice(msg) {
    const mode = S.settings.voiceCtl || 'off';
    if (msg.type === 'listening') { listening = msg.on; $('btn-mic').classList.toggle('live', msg.on && mode === 'wake'); return; }
    if (msg.type === 'error') { toast(msg.text); return; }
    const wake = (S.settings.wakeWord || 'jarvis').toLowerCase().trim();
    const armed = Date.now() < armedUntil;
    if (msg.type === 'partial') {
      if (msg.thinking) { armedUntil = Math.max(armedUntil, Date.now() + 12000); showHeard('…'); return; } // Whisper is working on it
      if (armed) showHeard(msg.text);
      return;
    }
    if (msg.type !== 'final') return;
    // Whisper only runs when we were armed or the wake word was heard, so its text is always meant for us
    const text = msg.text.toLowerCase().replace(/[.,!?;:]/g, ' ').replace(/\s+/g, ' ').trim();
    const re = new RegExp('^(?:.*?\\b)?(?:hey |ok |okay )?' + wake.replace(/[^a-z ]/g, '') + "(?:'s)?\\b");
    const mm = text.match(re);
    if (armed || msg.engine === 'whisper') {
      const rest = mm ? text.slice(mm[0].length).trim() : text;
      if (rest.length > 2) { disarm(); return handle(rest); }
      if (mm) { arm(); say('yes'); } else if (armed) disarm();
      return;
    }
    if (mode === 'wake' && mm) {
      const rest = text.slice(mm[0].length).trim();
      if (rest.length > 2) return handle(rest);
      arm(); say('yes');
    }
  }

  function arm() {
    armedUntil = Date.now() + 8000; $('btn-mic').classList.add('armed'); showHeard('Listening…');
    if (Bridge.api.listen_arm) Bridge.api.listen_arm(9);
    const check = () => { if (!armedUntil) return; if (Date.now() >= armedUntil) disarm(); else setTimeout(check, 500); };
    setTimeout(check, 8100);
  }
  function disarm() {
    armedUntil = 0; $('btn-mic').classList.remove('armed');
    if (Bridge.api.listen_arm) Bridge.api.listen_arm(0);
    if (S.settings.voiceCtl !== 'wake') setTimeout(() => { if (!armedUntil) Bridge.api.listen_stop(); }, 300);
    setTimeout(() => { if (!armedUntil) $('heard').classList.add('hidden'); }, 2500);
  }
  function showHeard(t, done) { $('heard').classList.remove('hidden'); $('heard').classList.toggle('idle', !!done); $('heard-text').textContent = t; }

  async function pushToTalk() {
    if (!available) return toast('Voice commands need the speech model (speech folder).');
    Voice.stop();
    if (Date.now() < armedUntil) { disarm(); return; }
    const r = await Bridge.api.listen_start();
    if (r !== 'ok') return toast(r);
    arm();
  }

  async function setMode(mode) {
    S.settings.voiceCtl = mode; saveSettings(); segSet('voicectl', mode);
    $('btn-mic').classList.toggle('hidden', mode === 'off' || !available);
    if (mode === 'wake') {
      const r = await Bridge.api.listen_start();
      $('voicectl-info').textContent = r === 'ok' ? `Always listening for “${S.settings.wakeWord || 'jarvis'}”. Example: “${S.settings.wakeWord || 'Jarvis'}, take me to Stillwater.” Speech stays on this laptop.` : r;
    } else {
      Bridge.api.listen_stop();
      $('voicectl-info').textContent = mode === 'ptt' ? 'Press 🎤 (or the V key), then speak. Speech stays on this laptop.' : '';
    }
  }

  async function init() {
    available = Bridge.native && await Bridge.api.speech_available();
    window.OKNav.onVoice = onVoice;
    $('voicectl').querySelectorAll('button').forEach(b => b.onclick = () => setMode(b.dataset.v));
    $('wakeword').value = S.settings.wakeWord || 'jarvis';
    $('wakeword').onchange = (e) => {
      S.settings.wakeWord = e.target.value.trim().toLowerCase() || 'jarvis'; saveSettings();
      if (Bridge.api.listen_config) Bridge.api.listen_config(S.settings.wakeWord, S.settings.speechQuality || 'fast');
      if (S.settings.voiceCtl === 'wake') setMode('wake');
    };
    $('btn-mic').onclick = pushToTalk;
    const cfg = async () => {
      if (!Bridge.api.listen_config) return;
      const r = await Bridge.api.listen_config(S.settings.wakeWord || 'jarvis', S.settings.speechQuality || 'fast');
      const has = r && r.whisper && r.whisper.length;
      $('speechq-info').textContent = has ? 'Whisper speech recognition ✓ (understands Oklahoma town names). Best is more accurate but takes ~4 s to answer.'
        : 'Basic recognition only. For much better accuracy (town names): pip install faster-whisper, then run tools\\get_whisper.ps1';
    };
    segSet('speechq', S.settings.speechQuality || 'fast');
    $('speechq').querySelectorAll('button').forEach(b => b.onclick = () => { S.settings.speechQuality = b.dataset.v; segSet('speechq', b.dataset.v); saveSettings(); cfg(); });
    if (Bridge.native) cfg();
    window.addEventListener('keydown', (e) => { if (e.key.toLowerCase() === 'v' && !/INPUT|SELECT|TEXTAREA/.test(e.target.tagName) && !e.target.isContentEditable && S.settings.voiceCtl !== 'off') pushToTalk(); });
    if (!available) { $('voicectl-info').textContent = 'Speech model not installed.'; segSet('voicectl', 'off'); return; }
    await setMode(S.settings.voiceCtl || 'ptt');
  }

  return { init, handle, numbers };
})();

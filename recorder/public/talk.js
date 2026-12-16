'use strict';
// Talk: hold the button (or the space bar) to transmit into the room. The microphone is turned into
// 8 kHz 16-bit audio and sent to hamVCR every 100 ms; hamVCR hands it to DVSwitch and the AMBE chip.
// Shown only when the owner turned Talk on in Settings. Browsers give a page the microphone only on a
// secure address, so on http the button opens the https dashboard (port 8074) instead.
(function () {
  const $ = (id) => document.getElementById(id);
  const box = $('talkBox'), btn = $('talkBtn'), msg = $('talkMsg'), txt = $('talkText');
  const secure = window.isSecureContext;
  let st = null; // /api/talk
  let holding = false, keyed = false, ctx = null, stream = null, node = null, src = null;
  let pending = [], sending = false, total = 0;
  const httpsUrl = () => `https://${location.hostname}:${(+location.port || 80) + 1}${location.pathname}`;

  function show(t) {
    st = t;
    box.hidden = !t || t.enabled === false;
    if (box.hidden) return;
    if (!secure) {
      btn.disabled = false;
      txt.textContent = 'Talk';
      msg.innerHTML = `The microphone needs the secure page: <a href="${httpsUrl()}">open it here</a> (accept the certificate warning once).`;
      return;
    }
    if (holding) return;
    btn.disabled = !t.can;
    txt.textContent = 'Hold to talk';
    msg.innerHTML = t.can ? (t.signedIn === false ? 'Sign in under <a href="/settings">Settings</a> to talk.' : 'Hold the button or the space bar. Let go to listen.') : escapeHtml(t.reason || '');
  }
  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  async function api(path, data, raw) {
    const r = await fetch(path, raw
      ? { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: data, credentials: 'same-origin' }
      : data === undefined ? { cache: 'no-store', credentials: 'same-origin' } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), credentials: 'same-origin' });
    if (r.status === 204) return {};
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
    return j;
  }
  const refresh = () => api('/api/talk').then(show).catch(() => {});

  // ---- microphone -> 8 kHz Int16
  const WORKLET = `class Tap extends AudioWorkletProcessor { process(i) { const c = i[0] && i[0][0]; if (c) this.port.postMessage(c.slice(0)); return true; } } registerProcessor('hv-tap', Tap);`;
  let acc = 0, accN = 0, step = 6, frac = 0;
  let out = [];
  function feed(f32) {
    // box-filter down to 8 kHz: average each `step` input samples (cuts what can't be sent anyway)
    for (let i = 0; i < f32.length; i++) {
      acc += f32[i]; accN++;
      frac += 1;
      if (frac >= step) {
        frac -= step;
        const v = Math.max(-1, Math.min(1, acc / accN));
        out.push(v < 0 ? v * 32768 : v * 32767);
        acc = 0; accN = 0;
      }
    }
    if (out.length >= 800) { // 100 ms
      const pcm = new Int16Array(out);
      out = [];
      if (keyed) { pending.push(pcm); pump(); }
    }
  }
  async function pump() {
    if (sending) return;
    sending = true;
    while (pending.length && keyed) {
      const n = pending.reduce((a, b) => a + b.length, 0);
      const all = new Int16Array(n);
      let o = 0;
      for (const p of pending) { all.set(p, o); o += p.length; }
      pending = [];
      total += n;
      try { await api('/api/talk/audio', new Uint8Array(all.buffer), true); } catch (e) { stop(e.message); break; }
    }
    sending = false;
  }
  async function mic() {
    if (ctx) { if (ctx.state === 'suspended') await ctx.resume(); return; }
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    ctx = new AudioContext();
    step = ctx.sampleRate / 8000;
    await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' })));
    src = ctx.createMediaStreamSource(stream);
    node = new AudioWorkletNode(ctx, 'hv-tap');
    node.port.onmessage = (e) => feed(e.data);
    src.connect(node);
  }

  let t0 = 0, clock = 0;
  async function start() {
    if (holding || btn.disabled) return;
    if (!secure) { location.href = httpsUrl(); return; }
    holding = true;
    btn.classList.add('on');
    txt.textContent = 'Keying…';
    try {
      await mic();
      if (!holding) return; // let go while the microphone was starting
      out = []; pending = []; total = 0;
      await api('/api/talk', { action: 'start' });
      keyed = true;
      t0 = Date.now();
      txt.textContent = 'Talking 0 s';
      msg.textContent = 'On the air. Let go to listen.';
      clock = setInterval(() => { txt.textContent = `Talking ${Math.round((Date.now() - t0) / 1000)} s`; if (Date.now() - t0 > (st?.maxSeconds || 180) * 1000) stop(`Cut off after ${st?.maxSeconds || 180} s.`); }, 500);
      if (!holding) stop();
    } catch (e) {
      stop(e.name === 'NotAllowedError' ? 'The browser blocked the microphone. Allow it for this page and try again.' : e.message);
    }
  }
  async function stop(why) {
    const was = keyed;
    holding = false; keyed = false;
    clearInterval(clock);
    btn.classList.remove('on');
    if (was) {
      // what is already captured still goes out, then hamVCR unkeys
      if (out.length) { pending.push(new Int16Array(out)); out = []; }
      const rest = pending; pending = [];
      if (rest.length) {
        const n = rest.reduce((a, b) => a + b.length, 0), all = new Int16Array(n);
        let o = 0; for (const p of rest) { all.set(p, o); o += p.length; }
        await api('/api/talk/audio', new Uint8Array(all.buffer), true).catch(() => {});
      }
      await api('/api/talk', { action: 'stop' }).catch(() => {});
    }
    txt.textContent = 'Hold to talk';
    if (why) msg.textContent = why;
    setTimeout(refresh, 600);
  }

  btn.addEventListener('pointerdown', (e) => { if (e.button === 0) { btn.setPointerCapture?.(e.pointerId); start(); } });
  btn.addEventListener('pointerup', () => holding && stop());
  btn.addEventListener('pointercancel', () => holding && stop());
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
  btn.addEventListener('keydown', (e) => { if ((e.key === 'Enter') && !e.repeat) { e.preventDefault(); start(); } });
  btn.addEventListener('keyup', (e) => { if (e.key === 'Enter' && holding) stop(); });
  // space bar anywhere (not while typing)
  const typing = (t) => t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
  document.addEventListener('keydown', (e) => { if (e.code === 'Space' && !e.repeat && !box.hidden && secure && !typing(e.target)) { e.preventDefault(); start(); } });
  document.addEventListener('keyup', (e) => { if (e.code === 'Space' && holding && !typing(e.target)) { e.preventDefault(); stop(); } });
  window.addEventListener('blur', () => holding && stop());
  document.addEventListener('visibilitychange', () => document.hidden && holding && stop());

  // shown when /api/status says Talk is on; kept fresh every 5 s while visible
  fetch('/api/status', { cache: 'no-store' }).then((r) => r.json()).then((s) => { if (s.talk) refresh(); else show(null); }).catch(() => {});
  setInterval(() => { if (!document.hidden && !holding) fetch('/api/status', { cache: 'no-store' }).then((r) => r.json()).then((s) => (s.talk ? refresh() : show(null))).catch(() => {}); }, 5000);
  window.hamvcrTalk = { state: () => ({ holding, keyed, total }) };
})();

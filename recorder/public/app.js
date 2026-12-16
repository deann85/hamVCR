(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const PLAY = '<svg viewBox="0 0 24 24"><path d="M7 4.5v15l13-7.5z"/></svg>';
  const PAUSE = '<svg viewBox="0 0 24 24"><path d="M6 4h4v16H6zM14 4h4v16h-4z"/></svg>';
  const today = () => new Date().toISOString().slice(0, 10);
  const pad = (n) => String(n).padStart(2, '0');
  const hhmm = (t) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  const hhmmss = (t) => { const d = new Date(t); return `${hhmm(t)}:${pad(d.getSeconds())}`; };
  const dur = (s) => (s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}:${pad(Math.round(s % 60))}`);
  const tgHue = (tg) => (Number(tg) * 47) % 360;
  const where = (r) => (r.room ? r.room.replace(/^[A-Z]{2}-/, '') : 'TG ' + r.tg);

  let state = { day: today(), q: '', stream: '', recs: [], net: null, playing: null, streams: [] };
  const isMain = (d) => !d.stream; // events for stream 1 have stream 0 (older recorders: none)

  /* clock */
  function tick() {
    const d = new Date();
    $('clockUtc').textContent = d.toISOString().slice(11, 19);
    $('clockLocal').textContent = `${pad(d.getHours())}:${pad(d.getMinutes())} local`;
    const mins = d.getHours() * 60 + d.getMinutes();
    $('nowLine').style.left = `${(mins / 1440) * 100}%`;
    $('nowLine').hidden = state.day !== today();
  }
  setInterval(tick, 1000); tick();

  /* meter bars */
  const BARS = 48;
  $('meter').innerHTML = '<i></i>'.repeat(BARS);
  const bars = [...$('meter').children];
  const levels = new Array(BARS).fill(4);
  function pushLevel(rms) {
    const pct = Math.max(4, Math.min(100, (Math.log10(Math.max(1, rms)) / 4) * 130));
    levels.shift(); levels.push(pct);
    bars.forEach((b, i) => (b.style.height = levels[i] + '%'));
  }

  /* status */
  function renderNet(net) {
    state.net = net;
    $('netLed').className = 'led ' + (net.link === 'refused' ? 'offline' : net.link || '');
    $('netText').textContent = net.link === 'disconnected' ? `Disconnected${net.lastRoom?.label ? ' · was ' + net.lastRoom.label : ''}` : `${net.mode} · ${net.network}${net.link === 'online' ? '' : ' · ' + net.link}`;
    $('net').title = net.link === 'disconnected' ? 'Not linked to any room. Click to reconnect or pick a room.' : net.linkNote ? `Not linked: ${net.linkNote}. Click to change room.` : 'Click to change room';
    $('tgRow').innerHTML = net.room ? `<span class="tgchip">${esc(net.room)}</span>` : (net.talkgroups || []).map((t) => `<span class="tgchip">TG ${t}</span>`).join('');
    if (state.air) $('tgRow').insertAdjacentHTML('beforeend', '<span class="tgchip air" title="allstarVCR plays what hamVCR hears on the node\'s radio">Also on the radio</span>');
    if (net.setup) {
      $('netText').textContent = 'Not set up yet';
      $('idleTitle').innerHTML = 'Welcome! <a href="/settings">Open Settings</a> to choose what to record';
      return;
    }
    $('idleTitle').textContent = net.link === 'disconnected' ? 'Disconnected: not recording any room' : net.room ? `Recording the ${net.room} reflector` : net.talkgroups?.length ? `Recording ${net.talkgroups.length} talkgroup${net.talkgroups.length > 1 ? 's' : ''} on ${net.network}` : `Recording ${net.network}`;
  }
  function renderCompanions(c) {
    if (!c?.allstarvcr || document.getElementById('asvLink')) return;
    const a = document.createElement('a');
    a.id = 'asvLink';
    a.className = 'pill companion';
    a.href = `${location.protocol}//${location.hostname}:${c.allstarvcr.port}/`;
    a.textContent = 'AllStar ↗';
    a.title = 'allstarVCR on this computer';
    document.querySelector('.gear').before(a);
  }
  function renderLast(r) {
    if (!r) return;
    $('lastHeard').innerHTML = `Last heard <b>${esc(r.call)}</b>${r.name ? ' ' + esc(r.name) : ''} on ${esc(where(r))} · ${hhmmss(r.start)} · ${dur(r.secs)}`;
  }

  let liveTimer = null;
  function onAir(t) {
    $('heroIdle').hidden = true; $('heroLive').hidden = false; $('hero').classList.add('live'); $('recDot').classList.add('on');
    $('liveCall').textContent = t.call; $('liveName').textContent = t.name || '';
    $('liveTg').textContent = state.net?.room ? state.net.room.replace(/^[A-Z]{2}-/, '') : 'TG ' + t.tg;
    clearInterval(liveTimer);
    liveTimer = setInterval(() => ($('liveTimer').textContent = ((Date.now() - t.start) / 1000).toFixed(1) + 's'), 100);
    document.title = `● ${t.call} · hamVCR`;
  }
  function offAir() {
    $('heroIdle').hidden = false; $('heroLive').hidden = true; $('hero').classList.remove('live'); $('recDot').classList.remove('on');
    clearInterval(liveTimer); document.title = 'hamVCR';
    levels.fill(4); bars.forEach((b) => (b.style.height = '4%'));
  }

  /* extra streams: one small card each, under the main (stream 1) panel */
  const streamName = (k) => state.streams.find((x) => x.k === k)?.name || `Stream ${k + 1}`;
  const sTimers = {};
  function renderStreams(list) {
    if (!Array.isArray(list)) return;
    state.streams = list;
    const extra = list.filter((x) => x.k > 0);
    document.querySelector('#heroIdle .eyebrow').textContent = extra.length ? `Listening · ${list[0]?.name || 'Stream 1'}` : 'Listening';
    const box = $('streamsLive');
    box.hidden = !extra.length;
    const sel = $('streamSel');
    sel.hidden = list.length < 2;
    const want = '<option value="">All streams</option>' + list.map((x) => `<option value="${x.k}">${esc(x.name)}</option>`).join('');
    if (sel.dataset.v !== want) { sel.innerHTML = want; sel.dataset.v = want; sel.value = state.stream; }
    for (const x of extra) {
      let card = box.querySelector(`[data-k="${x.k}"]`);
      if (!card) {
        box.insertAdjacentHTML('beforeend', `<div class="card scard" data-k="${x.k}"><div class="sname"><span class="led"></span><span class="nm"></span></div><div class="snet"></div><div class="sair"></div><button class="slisten" type="button" aria-pressed="false">Listen</button></div>`);
        card = box.lastElementChild;
      }
      const n = x.net || {};
      card.querySelector('.nm').textContent = x.name;
      card.querySelector('.led').className = 'led ' + (n.link === 'refused' ? 'offline' : n.link || '');
      card.querySelector('.snet').textContent = `${n.mode || '—'} · ${n.room || (n.talkgroups?.length ? n.talkgroups.map((t) => 'TG ' + t).join(', ') : n.network || '')}${n.link && n.link !== 'online' ? ' · ' + n.link : ''}`;
      card.title = n.linkNote || '';
      if (x.onAir) streamTalk({ stream: x.k, ...x.onAir });
      else if (!card.classList.contains('live')) streamIdle(x.k, x.lastHeard);
    }
  }
  function streamTalk(t) {
    const card = $('streamsLive').querySelector(`[data-k="${t.stream}"]`);
    if (!card) return;
    card.classList.add('live');
    const air = card.querySelector('.sair');
    clearInterval(sTimers[t.stream]);
    const draw = () => { air.innerHTML = `<b>● ${esc(t.call)}</b> ${esc(t.name || '')} · ${((Date.now() - t.start) / 1000).toFixed(0)}s`; };
    draw(); sTimers[t.stream] = setInterval(draw, 500);
  }
  function streamIdle(k, last) {
    const card = $('streamsLive').querySelector(`[data-k="${k}"]`);
    if (!card) return;
    card.classList.remove('live');
    clearInterval(sTimers[k]);
    const air = card.querySelector('.sair');
    if (last) air.innerHTML = `Last heard <b>${esc(last.call)}</b> · ${hhmm(last.start)} · ${dur(last.secs)}`;
    else if (!air.textContent || air.textContent.startsWith('●')) air.textContent = 'Waiting for the next transmission';
  }
  $('streamsLive').addEventListener('click', (e) => {
    const b = e.target.closest('.slisten');
    if (b) toggleLive(+b.closest('.scard').dataset.k);
  });
  $('streamSel').addEventListener('change', (e) => { state.stream = e.target.value; load(); });

  /* recordings */
  async function load() {
    const r = await fetch(`/api/recordings?day=${state.day}&q=${encodeURIComponent(state.q)}&stream=${state.stream}`).then((x) => x.json());
    state.recs = r.recordings;
    renderStats(r.stats); renderRows(); renderStrip();
  }
  function renderStats(s) {
    $('sTx').textContent = s.transmissions;
    $('sAir').textContent = s.airtime < 3600 ? Math.round(s.airtime / 60) + 'm' : (s.airtime / 3600).toFixed(1) + 'h';
    $('sSta').textContent = s.stations;
    $('sTop').innerHTML = s.top[0] ? `${esc(s.top[0].call)} <span class="dim">${esc(s.top[0].name || '')} · ${dur(s.top[0].secs)}</span>` : '—';
  }
  function waveHtml(w) { return (w || []).map((v) => `<i style="height:${Math.max(6, v)}%"></i>`).join(''); }
  function renderRows() {
    const show = $('showKer').checked;
    const list = state.recs.filter((r) => show || !r.kerchunk);
    $('empty').hidden = list.length > 0;
    let lastHour = null;
    let html = '';
    for (const r of list) {
      const h = new Date(r.start).getHours();
      if (h !== lastHour) { html += `<div class="hour">${pad(h)}:00</div>`; lastHour = h; }
      const flags = (r.silent ? '<span class="flag silent" title="The decoder produced almost no audio">NO AUDIO</span> ' : '') + (r.kerchunk ? '<span class="flag ker">KERCHUNK</span>' : '');
      html += `<div class="row${state.playing === r.id ? ' playing' : ''}" data-id="${esc(r.id)}">
        <button class="play" type="button" aria-label="Play ${esc(r.call)}">${state.playing === r.id && !$('audio').paused ? PAUSE : PLAY}</button>
        <span class="t">${hhmmss(r.start)}</span>
        <span class="c">${esc(r.call)}<small>${r.name ? esc(r.name) + ' · ' : ''}<span class="tgchip">${esc(where(r))}</span>${state.streams.length > 1 ? `<span class="stchip">${esc(streamName(r.stream || 0))}</span>` : ''}</small></span>
        <span class="wave">${waveHtml(r.wave)}</span>
        <span class="flags">${flags}</span>
        <span class="d">${dur(r.secs)}</span></div>`;
    }
    $('rows').innerHTML = html;
  }
  function renderStrip() {
    const strip = $('strip');
    strip.querySelectorAll('.tx').forEach((n) => n.remove());
    for (const r of state.recs) {
      if (r.kerchunk) continue;
      const d = new Date(r.start);
      const startMin = d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
      const el = document.createElement('div');
      el.className = 'tx';
      el.style.left = (startMin / 1440) * 100 + '%';
      el.style.width = Math.max(0.15, (r.secs / 60 / 1440) * 100) + '%';
      el.style.background = `hsl(${tgHue(r.tg)} 90% 62%)`;
      el.title = `${r.call} ${r.name || ''} · ${where(r)} · ${hhmmss(r.start)} · ${dur(r.secs)}`;
      el.dataset.id = r.id;
      strip.appendChild(el);
    }
  }

  /* days */
  async function loadDays() {
    const days = await fetch('/api/days').then((x) => x.json());
    const list = Object.keys(days).sort().reverse();
    if (!list.includes(today())) list.unshift(today());
    $('day').innerHTML = list.map((d) => `<option value="${d}"${d === state.day ? ' selected' : ''}>${d === today() ? 'Today' : d} (${days[d] || 0})</option>`).join('');
  }

  /* player */
  const audio = $('audio');
  function play(id) {
    const r = state.recs.find((x) => x.id === id);
    if (!r) return;
    if (state.playing === id) { audio.paused ? audio.play() : audio.pause(); return; }
    state.playing = id;
    audio.src = '/rec/' + r.file; audio.play();
    $('player').hidden = false;
    $('pCall').textContent = r.call;
    $('pMeta').textContent = `${r.name || ''} · ${where(r)} · ${hhmmss(r.start)}`;
    $('pWave').innerHTML = waveHtml(r.wave) + '<div class="pprog" id="pProg"></div>';
    $('pDl').href = '/rec/' + r.file;
    renderRows();
  }
  audio.addEventListener('timeupdate', () => {
    const p = audio.duration ? audio.currentTime / audio.duration : 0;
    const prog = document.getElementById('pProg'); if (prog) prog.style.width = p * 100 + '%';
    $('pTime').textContent = `${Math.floor(audio.currentTime / 60)}:${pad(Math.floor(audio.currentTime % 60))}`;
  });
  const syncBtn = () => { $('pPlay').innerHTML = audio.paused ? PLAY : PAUSE; renderRows(); };
  audio.addEventListener('play', syncBtn); audio.addEventListener('pause', syncBtn);
  audio.addEventListener('ended', () => { // auto-advance to the next (older) transmission
    const vis = state.recs.filter((r) => $('showKer').checked || !r.kerchunk);
    const i = vis.findIndex((r) => r.id === state.playing);
    if (i >= 0 && i + 1 < vis.length) play(vis[i + 1].id); else syncBtn();
  });
  $('pPlay').addEventListener('click', () => (audio.paused ? audio.play() : audio.pause()));
  $('pWave').addEventListener('click', (e) => {
    const b = e.currentTarget.getBoundingClientRect();
    if (audio.duration) audio.currentTime = ((e.clientX - b.left) / b.width) * audio.duration;
  });
  $('rows').addEventListener('click', (e) => { const row = e.target.closest('.row'); if (row) play(row.dataset.id); });
  $('strip').addEventListener('click', (e) => { const tx = e.target.closest('.tx'); if (tx) play(tx.dataset.id); });

  /* live listening: raw 8 kHz PCM over a streaming fetch, scheduled with Web Audio */
  let liveCtl = null;
  async function startLive(k = 0) {
    const ctx = new AudioContext();
    const ctl = new AbortController();
    liveCtl = { ctx, ctl };
    let at = 0;
    let carry = new Uint8Array(0);
    try {
      const res = await fetch(`/api/live?stream=${k}`, { signal: ctl.signal });
      const reader = res.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const buf = new Uint8Array(carry.length + value.length);
        buf.set(carry); buf.set(value, carry.length);
        const n = buf.length >> 1;
        carry = buf.slice(n * 2);
        const pcm = new Int16Array(buf.buffer, 0, n);
        const ab = ctx.createBuffer(1, n, 8000);
        const ch = ab.getChannelData(0);
        for (let i = 0; i < n; i++) ch[i] = pcm[i] / 32768;
        const src = ctx.createBufferSource();
        src.buffer = ab; src.connect(ctx.destination);
        const now = ctx.currentTime;
        if (at < now + 0.05) at = now + 0.25; // jitter buffer after a gap
        src.start(at); at += ab.duration;
      }
    } catch { /* stopped */ }
  }
  function stopLive() { if (liveCtl) { liveCtl.ctl.abort(); liveCtl.ctx.close(); liveCtl = null; } }
  let liveK = null; // which stream is playing (one at a time)
  function showLive() {
    $('listenBtn').setAttribute('aria-pressed', String(liveK === 0));
    $('listenText').textContent = liveK === 0 ? 'Listening…' : 'Listen live';
    for (const b of document.querySelectorAll('.slisten')) {
      const on = liveK === +b.closest('.scard').dataset.k;
      b.setAttribute('aria-pressed', String(on));
      b.textContent = on ? 'Listening…' : 'Listen';
    }
  }
  function toggleLive(k) {
    const was = liveK;
    stopLive(); liveK = null;
    if (was !== k) { liveK = k; startLive(k); }
    showLive();
  }
  $('listenBtn').addEventListener('click', () => toggleLive(0));

  /* filters */
  let qTimer;
  $('q').addEventListener('input', (e) => { clearTimeout(qTimer); qTimer = setTimeout(() => { state.q = e.target.value; load(); }, 200); });
  $('day').addEventListener('change', (e) => { state.day = e.target.value; load(); tick(); });
  $('showKer').addEventListener('change', renderRows);

  /* events */
  function connect() {
    const es = new EventSource('/api/events');
    es.addEventListener('talk', (e) => { const d = JSON.parse(e.data); isMain(d) ? onAir(d) : streamTalk(d); });
    es.addEventListener('level', (e) => { const d = JSON.parse(e.data); if (isMain(d)) pushLevel(d.rms); });
    es.addEventListener('end', (e) => { const d = JSON.parse(e.data || '{}'); isMain(d) ? offAir() : streamIdle(d.stream, null); });
    es.addEventListener('recording', (e) => {
      const r = JSON.parse(e.data);
      if (r.stream) streamIdle(r.stream, r); else renderLast(r);
      if (state.day === today()) { load(); loadDays(); }
    });
    es.addEventListener('status', (e) => { const d = JSON.parse(e.data); renderNet(d.net); renderStreams(d.streams); });
  }

  fetch('/api/status').then((x) => x.json()).then((s) => { state.air = !!s.air; renderNet(s.net); renderStreams(s.streams); renderCompanions(s.companions); renderLast(s.lastHeard); if (s.onAir) onAir(s.onAir); });
  loadDays(); load(); connect();
})();

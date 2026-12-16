'use strict';
// Rooms page: browse every list and switch rooms with one click ("Listen"). Signing in is the same
// password as Settings; the change is saved to the settings and applied, then we wait for the link.
(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const MODE = { 'DMR-BM': 'DMR', 'DMR-TGIF': 'DMR', YSF: 'YSF', P25: 'P25', NXDN: 'NXDN', DSTAR: 'DSTAR', M17: 'M17' };
  const MODE_NAME = { DMR: 'DMR', YSF: 'Fusion', P25: 'P25', NXDN: 'NXDN', DSTAR: 'D-STAR', M17: 'M17' };
  let s = null; // GET /api/settings
  let view = null;
  let busy = false;
  let pending = null; // a Listen waiting for sign-in

  async function api(path, data, timeoutMs) {
    const opt = data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) };
    const r = await fetch(path, { ...opt, credentials: 'same-origin', cache: 'no-store', signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
    return j;
  }
  function status(text, kind) { const el = $('rpStatus'); el.textContent = text || ''; el.className = 'rp-status' + (kind ? ' ' + kind : ''); }
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  let lastNet = null;
  function renderNow(net) {
    if (!net) return;
    lastNet = net;
    $('rpLed').className = 'led ' + (net.link === 'refused' ? 'offline' : net.link || '');
    // Disconnect / Reconnect: the main room only (extra streams have their own on/off in Settings)
    const b = $('rpLink');
    b.hidden = !!net.setup || !s?.configured || (net.link !== 'disconnected' && !s?.room && !net.room && !net.talkgroups?.length);
    if (net.link === 'disconnected') {
      const last = s?.room?.label || net.lastRoom?.label || '';
      b.textContent = last ? `Reconnect to ${last}` : 'Reconnect';
      b.className = 'rp-link connect';
      b.title = 'Link to the room again';
      $('rpNow').innerHTML = `<b>Disconnected</b> <span class="dim">· not linked to any room${last ? ` (last: ${esc(last)})` : ''}</span>`;
      return;
    }
    b.textContent = 'Disconnect';
    b.className = 'rp-link';
    b.title = 'Leave this room: hamVCR stops linking to it until you reconnect or pick another room';
    const where = net.setup ? 'Not set up yet' : net.room || (net.talkgroups?.length ? net.talkgroups.map((t) => 'TG ' + t).join(', ') : net.network);
    $('rpNow').innerHTML = net.setup ? 'Not set up yet: <a href="/settings">open Settings</a>' : `Listening to <b>${esc(where)}</b> <span class="dim">(${esc(net.mode)}${net.link && net.link !== 'online' ? ' · ' + esc(net.link) : ''})</span>`;
  }
  function renderRecent() {
    const rec = (s?.authed && s.settings?.recent) || [];
    const cur = key(s?.room);
    const chips = rec.filter((r) => key(r) !== cur).slice(0, 7);
    $('rpRecent').hidden = !chips.length;
    $('rpRecent').innerHTML = '<span class="dim small">Recent:</span>' + chips.map((r, i) => `<button type="button" data-r="${i}" title="Listen to ${esc(r.label)} again">${esc(r.label)}</button>`).join('');
    $('rpRecent').onclick = (e) => { const b = e.target.closest('[data-r]'); if (b) listen(chips[+b.dataset.r]); };
  }
  const key = (r) => (r ? [r.mode, r.tg, r.room, r.reflector, r.module, r.host].join('|') : '');

  function isCurrent(list, r) {
    const c = s?.room;
    if (!c || c.mode !== MODE[list] || s?.disconnected) return false;
    if (c.mode === 'DMR') return String(c.tg) === String(r.id);
    if (c.mode === 'YSF') return c.room === r.name;
    if (c.mode === 'P25' || c.mode === 'NXDN') return String(c.reflector) === String(r.id);
    if (c.mode === 'DSTAR') return c.reflector === r.id;
    if (c.mode === 'M17') return c.host === r.host && (!r.port || +c.port === +r.port);
    return false;
  }

  function showModule(list) {
    const m = MODE[list];
    const box = $('rpModule');
    box.hidden = m !== 'DSTAR' && m !== 'M17';
    if (box.hidden) return;
    const cur = s?.room?.mode === m ? s.room.module : m === 'DSTAR' ? 'C' : 'A';
    $('rpModuleSel').value = cur || (m === 'DSTAR' ? 'C' : 'A');
    $('rpModuleHelp').textContent = m === 'DSTAR' ? 'Most D-STAR nets are on module C.' : 'Most M17 reflectors use module A for their main room.';
  }

  function bodyFor(list, r) {
    const mode = MODE[list];
    const module = $('rpModuleSel').value;
    if (mode === 'DMR') {
      const name = String(r.desc || '').split(' · ')[0];
      return { mode, list, tg: +r.id, label: `TG ${r.id}${name ? ' ' + name : ''}`.slice(0, 60) };
    }
    if (mode === 'YSF') return { mode, room: r.name, label: r.name };
    if (mode === 'P25' || mode === 'NXDN') return { mode, reflector: +r.id, label: `${mode} ${r.id}${r.desc ? ' ' + r.desc : ''}`.slice(0, 60) };
    if (mode === 'DSTAR') return { mode, reflector: r.id, module, label: `${r.id} ${module}` };
    return { mode, host: r.host, port: +r.port || 17000, module, reflector: r.name, label: `${r.name} ${module}` };
  }

  /** Wait until hamvcr-apply has done the request made at `requested` (the box's clock). */
  async function applied(requested) {
    for (const end = Date.now() + 150000; Date.now() < end;) {
      await wait(1500);
      const g = await api('/api/settings', undefined, 5000).catch(() => null);
      if (g?.result && g.result.at >= requested) return g.result;
    }
    return null;
  }

  async function setLink(connect) {
    if (busy) return;
    if (!s?.authed) { pending = { link: connect }; showGate(); return; }
    busy = true;
    const btns = [...document.querySelectorAll('.rb-pick, .rp-recent button, #rpLink')];
    btns.forEach((x) => (x.disabled = true));
    const label = s?.room?.label || lastNet?.lastRoom?.label || 'the room';
    try {
      status(connect ? `Reconnecting to ${label}…` : 'Disconnecting…', 'busy');
      const r = await api('/api/settings/link', { connect });
      if (r.tune && r.tune.until > Date.now()) {
        const t = new Date(r.tune.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        status(connect ? `Saved. A schedule (${r.tune.label || 'from allstarVCR'}) has the receiver until ${t}; it comes back to ${label} after that.` : `Saved. A schedule (${r.tune.label || 'from allstarVCR'}) has the receiver until ${t}; hamVCR disconnects when it ends.`, 'ok');
        return;
      }
      const res = await applied(r.requested);
      if (!res) { status('Saved, but nothing applied it yet. Is hamvcr-apply.path running? (systemctl status hamvcr-apply.path)', 'err'); return; }
      if (!res.ok) { status(`Not done: ${res.message}`, 'err'); return; }
      let net = null;
      for (const end = Date.now() + (connect ? 60000 : 20000); Date.now() < end;) {
        await wait(2000);
        const st = await api('/api/status', undefined, 5000).catch(() => null);
        if (!st?.net) continue;
        net = st.net;
        renderNow(net);
        if (connect ? net.link === 'online' || net.link === 'refused' : net.link === 'disconnected') break;
      }
      await refresh();
      if (lastNet) renderNow(lastNet);
      if (!connect) status(net?.link === 'disconnected' ? 'Disconnected. hamVCR is not linked to any room and records nothing until you reconnect or pick a room.' : 'Disconnected; the dashboard catches up in a few seconds.', 'ok');
      else if (net?.link === 'online') status(`Linked to ${label} again.`, 'ok');
      else if (net?.link === 'refused') status(`${label} refused the link: ${net.linkNote || 'ask its owner why'}.`, 'err');
      else status(`Reconnecting${net?.linkNote ? ': ' + net.linkNote : '. It can take up to a minute; the light turns green when it links.'}`, 'err');
    } catch (e) {
      if (e.status === 403) { s.authed = false; pending = { link: connect }; showGate(); status(''); }
      else status(e.message, 'err');
    } finally {
      busy = false;
      btns.forEach((x) => (x.disabled = false));
    }
  }
  $('rpLink').addEventListener('click', () => setLink(lastNet?.link === 'disconnected'));

  async function listen(b) {
    if (busy) return;
    if (!s?.authed) { pending = b; showGate(); return; }
    busy = true;
    document.querySelectorAll('.rb-pick, .rp-recent button, #rpLink').forEach((x) => (x.disabled = true));
    try {
      status(`Switching to ${b.label}…`, 'busy');
      const r = await api('/api/settings/room', b);
      if (r.tune && r.tune.until > Date.now()) {
        status(`Saved. A schedule (${r.tune.label || 'from allstarVCR'}) has the receiver until ${new Date(r.tune.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}; ${b.label} starts after that.`, 'ok');
        return;
      }
      // 1. hamvcr-apply rewrites DVSwitch's files and restarts it (the box's clock, like Settings)
      const res = await applied(r.requested);
      if (!res) { status('Saved, but nothing applied it yet. Is hamvcr-apply.path running? (systemctl status hamvcr-apply.path)', 'err'); return; }
      if (!res.ok) { status(`Not switched: ${res.message}`, 'err'); return; }
      // 2. wait for the link to come up on the new room
      status(`Connecting to ${b.label}…`, 'busy');
      let net = null;
      for (const end = Date.now() + 60000; Date.now() < end;) {
        await wait(2000);
        const st = await api('/api/status', undefined, 5000).catch(() => null);
        if (!st?.net) continue;
        net = st.net;
        renderNow(net);
        if (net.mode.replace('-', '') === b.mode && (net.link === 'online' || net.link === 'refused')) break;
      }
      await refresh();
      if (net?.link === 'online' && net.mode.replace('-', '') === b.mode) status(`Listening to ${b.label}. New recordings are filed under it.`, 'ok');
      else if (net?.link === 'refused') status(`${b.label} refused the link: ${net.linkNote || 'ask its owner why'}.`, 'err');
      else status(`Switched, but not linked yet${net?.linkNote ? ': ' + net.linkNote : '. It can take up to a minute; the light turns green when it links.'}`, 'err');
    } catch (e) {
      if (e.status === 403) { s.authed = false; pending = b; showGate(); status(''); }
      else status(e.message, 'err');
    } finally {
      busy = false;
      document.querySelectorAll('.rb-pick, .rp-recent button, #rpLink').forEach((x) => (x.disabled = false));
    }
  }

  function showGate() {
    $('rpGate').hidden = false;
    $('rpGateMsg').textContent = s?.configured ? 'Sign in with your hamVCR Settings password to switch rooms.' : 'Set a password in Settings first; then you can switch rooms from here.';
    $('rpPw').hidden = $('rpGateBtn').hidden = !s?.configured;
    if (s?.configured) $('rpPw').focus();
  }
  $('rpGate').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/login', { password: $('rpPw').value });
      $('rpPw').value = '';
      $('rpGate').hidden = true;
      await refresh();
      if (pending) { const b = pending; pending = null; if ('link' in b) setLink(b.link); else listen(b); }
    } catch (err) { $('rpGateMsg').textContent = err.message; }
  });

  async function refresh() {
    s = await api('/api/settings').catch(() => s);
    renderRecent();
    if (view) view.redraw();
  }

  (async () => {
    await refresh();
    api('/api/status').then((st) => renderNow(st.net)).catch(() => {});
    const r = await fetch('/api/rooms', { cache: 'no-store' }).then((x) => x.json()).catch(() => ({ lists: {} }));
    const lists = Object.entries(r.lists || {});
    let start = new URLSearchParams(location.search).get('list');
    if (!r.lists?.[start]) {
      // open on the mode being listened to
      const m = s?.room?.mode;
      start = m === 'DMR' ? (/tgif/i.test(s?.settings?.dmr?.server || '') ? 'DMR-TGIF' : 'DMR-BM') : m && r.lists?.[m] ? m : lists[0]?.[0];
    }
    if (!lists.length) return;
    view = window.hamvcrRooms.browser($('rooms'), {
      lists, start, pickLabel: 'Listen', isCurrent, onShow: showModule,
      onPick: (list, row) => listen(bodyFor(list, row)),
    });
  })();
})();

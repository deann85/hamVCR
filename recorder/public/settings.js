'use strict';
const $ = (id) => document.getElementById(id);
const form = $('form');
let state = null;
let creating = false;
let changingPw = false;

async function api(path, data, timeoutMs) {
  const opt = data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) };
  const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
  const r = await fetch(path, { ...opt, credentials: 'same-origin', cache: 'no-store', signal });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

function msg(el, text, kind) { el.textContent = text || ''; el.className = 'msg' + (kind ? ' ' + kind : ''); }

function get(obj, key) { return key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj); }
function set(obj, key, val) {
  const ks = key.split('.');
  let o = obj;
  for (const k of ks.slice(0, -1)) o = o[k] ||= {};
  o[ks.at(-1)] = val;
}

function showGate() {
  $('gate').hidden = false;
  form.hidden = true;
  $('logoutBtn').hidden = !state?.authed;
  creating = !state.configured || changingPw;
  $('gateTitle').textContent = changingPw ? 'Change password' : creating ? 'Create a settings password' : 'Sign in';
  $('gateText').textContent = changingPw ? 'Choose a new settings password (8 characters or more).'
    : creating ? (state.canCreate ? 'First time here. Choose a password (8 characters or more) that you will use to change settings.' : 'Open this page from a computer on the same home network as the recorder to set it up.')
      : 'Enter the settings password for this recorder.';
  $('gatePw2Wrap').hidden = !creating;
  $('gatePw2').required = creating;
  $('gatePw').autocomplete = creating ? 'new-password' : 'current-password';
  $('gateBtn').textContent = creating ? 'Save password' : 'Sign in';
  $('gateBtn').disabled = creating && !state.canCreate && !changingPw;
  $('gatePw').focus();
}

function fill() {
  const s = state.settings || {};
  for (const el of form.elements) {
    if (!el.name || el.type === 'radio') continue;
    if (el.type === 'checkbox') { el.checked = el.name === 'talk.enabled' ? get(s, el.name) !== false : !!get(s, el.name); continue; }
    let v = get(s, el.name);
    if (el.name === 'dmr.password') v = '';
    if (Array.isArray(v)) v = v.join(', ');
    if (el.tagName === 'SELECT' && v !== undefined && ![...el.options].some((o) => o.value === String(v))) el.add(new Option(String(v), String(v)));
    el.value = v ?? (el.tagName === 'SELECT' ? el.value : '');
  }
  $('dmrPw').placeholder = s.dmr?.passwordSet ? 'Saved (leave blank to keep)' : '';
  const pick = s.source === 'm17' ? 'M17' : s.mode || (state.dvswitch ? 'DMR' : 'M17');
  form.querySelector(`input[name=pick][value="${pick}"]`).checked = true;
  form.querySelector(`input[name=dec][value="${s.decoder?.type || 'software'}"]`).checked = true;
  for (const r of form.querySelectorAll('input[name=pick]')) if (r.value !== 'M17') r.disabled = !state.dvswitch;
  $('dvMissing').hidden = state.dvswitch;
  $('dstarMissing').hidden = state.dstar !== false;
  $('c2Missing').hidden = state.codec2;
  const sel = $('devSel');
  const cur = s.decoder?.device;
  sel.replaceChildren(...[...new Set([...(state.devices || []), ...(cur ? [cur] : [])])].map((d) => new Option(d.replace('/dev/serial/by-id/', ''), d)));
  if (!sel.options.length) sel.add(new Option('No USB serial device found: plug the stick in and reload', ''));
  if (cur) sel.value = cur;
  $('devNote').textContent = state.devices?.length ? 'Names under /dev/serial/by-id stay the same after a reboot.' : '';
  streams.render(s.streams || []);
  sync();
}

function sync() {
  const pick = form.querySelector('input[name=pick]:checked')?.value;
  const dec = form.querySelector('input[name=dec]:checked')?.value;
  for (const p of form.querySelectorAll('[data-mode]')) p.hidden = p.dataset.mode !== pick;
  for (const p of form.querySelectorAll('[data-dec]')) p.hidden = p.dataset.dec !== dec;
  for (const p of form.querySelectorAll('[data-for=dv]')) p.hidden = pick === 'M17';
  $('decoderCard').hidden = pick === 'M17' || pick === 'P25';
  // D-STAR: only with a real AMBE chip for now (the built-in decoder sounds robotic, md380-emu can't).
  const chip = ['stick', 'ambeserver'];
  for (const r of form.querySelectorAll('input[name=dec]')) r.disabled = pick === 'DSTAR' && !chip.includes(r.value);
  if (pick === 'DSTAR' && !chip.includes(dec)) {
    form.querySelector('input[name=dec][value=stick]').checked = true;
    for (const p of form.querySelectorAll('[data-dec]')) p.hidden = p.dataset.dec !== 'stick';
  }
}

function collect() {
  const out = {};
  const pick = form.querySelector('input[name=pick]:checked').value;
  for (const el of form.elements) {
    if (!el.name || el.type === 'radio' || el.closest('[hidden]')) continue;
    if (el.type === 'checkbox') { set(out, el.name, el.checked); continue; }
    let v = el.value.trim();
    if (el.inputMode === 'numeric' && v !== '' && el.name !== 'dmr.talkgroups') v = Number(v);
    set(out, el.name, v);
  }
  out.call = String(out.call || '').toUpperCase();
  if (pick === 'M17') {
    out.source = 'm17';
    out.m17 = { ...out.m17, reflector: String(out.m17?.reflector || '').toUpperCase(), module: String(out.m17?.module || '').toUpperCase() };
  } else {
    out.source = 'dvswitch';
    out.mode = pick;
    if (pick === 'DSTAR') out.dstar = { reflector: String(out.dstar?.reflector || '').toUpperCase(), module: String(out.dstar?.module || '').toUpperCase() };
    out.decoder = pick === 'P25' ? { type: 'software' } : { type: form.querySelector('input[name=dec]:checked').value, ...(out.decoder || {}) };
  }
  out.streams = streams.collect();
  return out;
}

// More streams: up to three extra rooms recorded at the same time (streams.mjs on the recorder).
// Their fields have no name attribute, so the main form's fill()/collect() never touch them.
const streams = (() => {
  const MAX = 3;
  const MODES = [['DMR', 'DMR'], ['YSF', 'System Fusion'], ['P25', 'P25'], ['NXDN', 'NXDN'], ['M17', 'M17']];
  const BROWSE = { DMR: 'DMR-BM', YSF: 'YSF', P25: 'P25', NXDN: 'NXDN', M17: 'M17' };
  const box = $('streamRows');
  const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const f = (row, k) => row.querySelector(`[data-k="${k}"]`);
  function rowHtml(st, i) {
    const m = st.mode || 'YSF';
    const v = (x) => esc(x ?? '');
    return `<div class="stream${st.enabled === false ? ' off' : ''}">
      <div class="shead"><b>Stream ${i + 2}</b>
        <label class="check"><input type="checkbox" data-k="enabled"${st.enabled === false ? '' : ' checked'}> <span>On</span></label>
        <button type="button" class="btn rm" data-act="rm">Remove</button></div>
      <div class="grid">
        <label>Mode <select data-k="mode">${MODES.map(([val, txt]) => `<option value="${val}"${val === m ? ' selected' : ''}>${txt}</option>`).join('')}</select></label>
        <label class="wide">Label <input data-k="name" maxlength="40" placeholder="e.g. Tennessee net" value="${v(st.name)}"></label>
      </div>
      <div class="grid panel" data-sm="DMR"><label class="wide">Talkgroups <input data-k="dmr.talkgroups" class="mono" placeholder="3147, 31470" value="${v((st.dmr?.talkgroups || []).join(', '))}"><small>On the DMR server set up above</small></label>
        <label>Hotspot number <input data-k="ssid" inputmode="numeric" class="mono" placeholder="${91 + i}" value="${v(st.ssid)}"><small>1-99, one per DMR connection</small></label></div>
      <div class="grid panel" data-sm="YSF"><label class="wide">Room name <input data-k="ysf.reflector" class="mono" maxlength="16" spellcheck="false" placeholder="US-America-Link" value="${v(st.ysf?.reflector)}"></label></div>
      <div class="grid panel" data-sm="P25"><label>Reflector number <input data-k="p25.reflector" inputmode="numeric" class="mono" placeholder="10200" value="${v(st.p25?.reflector)}"></label></div>
      <div class="grid panel" data-sm="NXDN"><label>Reflector number <input data-k="nxdn.reflector" inputmode="numeric" class="mono" placeholder="65000" value="${v(st.nxdn?.reflector)}"></label></div>
      <div class="grid panel" data-sm="M17"><label>Reflector <input data-k="m17.reflector" class="mono up" spellcheck="false" placeholder="M17-M17" value="${v(st.m17?.reflector)}"></label>
        <label class="wide">Address <input data-k="m17.host" class="mono" spellcheck="false" placeholder="m17.openquad.net" value="${v(st.m17?.host)}"></label>
        <label>Port <input data-k="m17.port" inputmode="numeric" class="mono" placeholder="17000" value="${v(st.m17?.port)}"></label>
        <label>Module <input data-k="m17.module" maxlength="1" class="mono up" placeholder="A" value="${v(st.m17?.module)}"></label></div>
      <div class="row"><button type="button" class="btn browse" data-act="browse">Browse</button></div>
    </div>`;
  }
  function syncRow(row) {
    const m = f(row, 'mode').value;
    for (const p of row.querySelectorAll('[data-sm]')) p.hidden = p.dataset.sm !== m;
    row.classList.toggle('off', !f(row, 'enabled').checked);
    const b = row.querySelector('[data-act=browse]');
    b.textContent = m === 'DMR' ? 'Browse talkgroups' : m === 'YSF' ? 'Browse rooms' : 'Browse reflectors';
  }
  function renumber() {
    [...box.children].forEach((row, i) => { row.querySelector('.shead b').textContent = `Stream ${i + 2}`; });
    $('addStream').hidden = box.children.length >= MAX;
  }
  function add(st) {
    box.insertAdjacentHTML('beforeend', rowHtml(st || {}, box.children.length));
    syncRow(box.lastElementChild);
    renumber();
  }
  function render(list) {
    box.innerHTML = '';
    (list || []).slice(0, MAX).forEach((st) => add(st));
    renumber();
  }
  function collect() {
    return [...box.children].map((row) => {
      const val = (k) => (f(row, k)?.value ?? '').trim();
      const st = { enabled: f(row, 'enabled').checked, name: val('name'), mode: val('mode') };
      if (st.mode === 'DMR') { st.dmr = { talkgroups: val('dmr.talkgroups') }; if (val('ssid')) st.ssid = Number(val('ssid')); }
      if (st.mode === 'YSF') st.ysf = { reflector: val('ysf.reflector') };
      if (st.mode === 'P25') st.p25 = { reflector: Number(val('p25.reflector')) };
      if (st.mode === 'NXDN') st.nxdn = { reflector: Number(val('nxdn.reflector')) };
      if (st.mode === 'M17') st.m17 = { reflector: val('m17.reflector').toUpperCase(), host: val('m17.host'), port: Number(val('m17.port')) || 17000, module: val('m17.module').toUpperCase() };
      return st;
    });
  }
  function browse(row) {
    const m = f(row, 'mode').value;
    const put = (k, v) => { const el = f(row, k); if (el) el.value = v; };
    const lists = m === 'DMR' ? [['DMR-BM', 'BrandMeister'], ['DMR-TGIF', 'TGIF']] : [[BROWSE[m], m === 'YSF' ? 'Fusion rooms' : `${m} reflectors`]];
    const start = m === 'DMR' && /tgif/i.test(form.elements['dmr.server']?.value || '') ? 'DMR-TGIF' : lists[0][0];
    const dlg = $('roomsDlg');
    $('roomsDlgTitle').textContent = `Stream ${[...box.children].indexOf(row) + 2}: ${m === 'DMR' ? 'add a talkgroup' : 'pick a room'}`;
    const view = window.hamvcrRooms.browser($('roomsBox'), {
      lists, start, pickLabel: m === 'DMR' ? 'Add' : 'Use',
      onPick: (_list, r) => {
        if (m === 'DMR') {
          const tgs = String(f(row, 'dmr.talkgroups').value || '').split(/[\s,]+/).filter(Boolean);
          if (!tgs.includes(String(r.id))) tgs.push(String(r.id));
          put('dmr.talkgroups', tgs.join(', '));
        } else if (m === 'YSF') put('ysf.reflector', r.name);
        else if (m === 'P25') put('p25.reflector', r.id);
        else if (m === 'NXDN') put('nxdn.reflector', r.id);
        else if (m === 'M17') { put('m17.reflector', r.name); put('m17.host', r.host); put('m17.port', String(r.port || 17000)); if (!f(row, 'm17.module').value) put('m17.module', 'A'); }
        if (!f(row, 'name').value) put('name', r.desc || r.name);
        dlg.close();
      },
    });
    dlg.showModal();
    view.focus();
  }
  box.addEventListener('change', (e) => { const row = e.target.closest('.stream'); if (row) syncRow(row); });
  box.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const row = b.closest('.stream');
    if (b.dataset.act === 'rm') { row.remove(); renumber(); }
    if (b.dataset.act === 'browse') browse(row);
  });
  $('addStream').addEventListener('click', () => add({ mode: 'YSF' }));
  return { render, collect };
})();

let poll = null;
function watchApply(since) {
  clearInterval(poll);
  let last = null, busy = false;
  const deadline = Date.now() + 150000; // by the clock, so a hung request can't keep it waiting
  poll = setInterval(async () => {
    if (busy) return; // one question at a time
    busy = true;
    try {
      const s = await api('/api/settings', undefined, 5000);
      last = s;
      if (s.result && s.result.at > since) {
        clearInterval(poll);
        msg($('saveMsg'), s.result.ok ? `Applied: ${s.result.message}. Recording restarts in a few seconds.` : `Not applied: ${s.result.message}`, s.result.ok ? 'ok' : 'err');
        $('saveBtn').disabled = false;
        return;
      }
    } catch { /* recorder restarting, or no answer within 5 s */ } finally { busy = false; }
    if (Date.now() > deadline) {
      clearInterval(poll);
      msg($('saveMsg'), last?.pending
        ? 'Saved, but nothing picked it up. Check that hamvcr-apply.path is running (systemctl status hamvcr-apply.path).'
        : 'Saved, but applying gave no answer. See journalctl -u hamvcr-apply for why.', 'err');
      $('saveBtn').disabled = false;
    }
  }, 1500);
}

async function load() {
  state = await api('/api/settings');
  if (!state.authed || changingPw) return showGate();
  $('gate').hidden = true;
  form.hidden = false;
  $('logoutBtn').hidden = false;
  fill();
}

$('gateForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pw = $('gatePw').value;
  if (creating && pw !== $('gatePw2').value) return msg($('gateMsg'), 'The two passwords are different.', 'err');
  $('gateBtn').disabled = true;
  try {
    await api(creating ? '/api/settings/password' : '/api/login', { password: pw });
    $('gatePw').value = $('gatePw2').value = '';
    msg($('gateMsg'), '');
    if (changingPw) { changingPw = false; msg($('saveMsg'), 'Password changed.', 'ok'); }
    await load();
  } catch (err) {
    msg($('gateMsg'), err.message, 'err');
  } finally {
    $('gateBtn').disabled = false;
  }
});

form.addEventListener('change', (e) => { if (e.target.type === 'radio') sync(); });
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  $('saveBtn').disabled = true;
  msg($('saveMsg'), 'Saving…', 'busy');
  try {
    const r = await api('/api/settings', collect());
    const since = (r.requested || Date.now()) - 1; // the box's clock: a browser clock running ahead hid real results
    msg($('saveMsg'), 'Saved. Applying…', 'busy');
    watchApply(since);
  } catch (err) {
    msg($('saveMsg'), err.message, 'err');
    $('saveBtn').disabled = false;
  }
});
$('pwBtn').addEventListener('click', () => { changingPw = true; showGate(); });
$('logoutBtn').addEventListener('click', async () => { await api('/api/logout', {}).catch(() => {}); location.reload(); });

load().catch((e) => { document.querySelector('main').textContent = 'Could not load settings: ' + e.message; });

// Browse buttons: pick a room from the lists (rooms.js) instead of typing it.
(function () {
  const dlg = $('roomsDlg');
  const field = (name) => form.elements[name];
  const put = (name, value) => {
    const el = field(name);
    if (!el) return;
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const LISTS = {
    DMR: [['DMR-BM', 'BrandMeister'], ['DMR-TGIF', 'TGIF']],
    YSF: [['YSF', 'Fusion rooms']],
    P25: [['P25', 'P25 reflectors']],
    NXDN: [['NXDN', 'NXDN reflectors']],
    DSTAR: [['DSTAR', 'D-STAR reflectors']],
    M17: [['M17', 'M17 reflectors']],
  };
  const TITLE = { DMR: 'Add a DMR talkgroup', YSF: 'Pick a Fusion room', P25: 'Pick a P25 reflector', NXDN: 'Pick an NXDN reflector', DSTAR: 'Pick a D-STAR reflector', M17: 'Pick an M17 reflector' };
  function pick(mode, list, r) {
    if (mode === 'DMR') {
      const tgs = String(field('dmr.talkgroups').value || '').split(/[\s,]+/).filter(Boolean);
      if (!tgs.includes(r.id)) tgs.push(r.id);
      put('dmr.talkgroups', tgs.join(', '));
    } else if (mode === 'YSF') put('ysf.reflector', r.name);
    else if (mode === 'P25') put('p25.reflector', r.id);
    else if (mode === 'NXDN') put('nxdn.reflector', r.id);
    else if (mode === 'DSTAR') {
      put('dstar.reflector', r.id);
      if (!field('dstar.module').value) put('dstar.module', 'C');
    } else if (mode === 'M17') {
      put('m17.reflector', r.name);
      put('m17.host', r.host);
      put('m17.port', String(r.port || 17000));
      if (!field('m17.module').value) put('m17.module', 'A');
    }
    dlg.close();
    msg($('saveMsg'), `${r.name}${r.desc ? ` (${r.desc})` : ''} filled in. Press Save & apply to use it (or use Listen on the Rooms page to switch in one click).`, 'ok');
  }
  document.querySelectorAll('[data-rooms]').forEach((b) => b.addEventListener('click', () => {
    const mode = b.dataset.rooms;
    const start = mode === 'DMR' && /tgif/i.test(field('dmr.server').value || '') ? 'DMR-TGIF' : LISTS[mode][0][0];
    $('roomsDlgTitle').textContent = TITLE[mode];
    const view = window.hamvcrRooms.browser($('roomsBox'), { lists: LISTS[mode], start, onPick: (list, r) => pick(mode, list, r), pickLabel: mode === 'DMR' ? 'Add' : 'Use' });
    dlg.showModal();
    view.focus();
  }));
  $('roomsClose').addEventListener('click', () => dlg.close());
})();

// AMBEserver "Test connection": asks the chip for its product id (no change to the chip).
$('ambeTest').addEventListener('click', async () => {
  const host = form.elements['decoder.host'].value.trim();
  const port = Number(form.elements['decoder.port'].value.trim() || 2460);
  const msg = $('ambeMsg');
  msg.className = 'small';
  msg.textContent = `Asking ${host || '…'}:${port}…`;
  $('ambeTest').disabled = true;
  try {
    const r = await api('/api/settings/ambe-test', { host, port }, 8000);
    msg.className = 'small ' + (r.ok ? 'ok' : 'err');
    msg.textContent = r.ok ? `Found it: ${r.product} answered in ${r.ms} ms.` : r.error;
  } catch (e) {
    msg.className = 'small err';
    msg.textContent = e.message;
  } finally { $('ambeTest').disabled = false; }
});

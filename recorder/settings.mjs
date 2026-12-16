// hamVCR settings API: owner password, read/save /etc/hamvcr/hamvcr.json, ask root to apply it.
// The recorder never runs anything as root: it writes the settings file and touches
// <data>/apply.request; the hamvcr-apply.path unit (root) notices and runs apply.mjs,
// which writes <data>/apply.result for the page to show.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { validate, withTune } from './apply.mjs';
import { parseTune, readTune } from './tune.mjs';
import { validateStreams, MAX_EXTRA } from './streams.mjs';
import { probeAmbeServer } from './ambe.mjs';

const SESSION_HOURS = 12;
const sessions = new Map(); // sha256(token) -> expiry; kept in <data>/sessions.json so a restart after Apply keeps you signed in
let sessionFile = null;
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
function loadSessions(file) {
  sessionFile = file;
  try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))) if (v > Date.now()) sessions.set(k, v); } catch { /* none */ }
}
function saveSessions() {
  if (!sessionFile) return;
  const now = Date.now();
  for (const [k, v] of sessions) if (v < now) sessions.delete(k);
  try { fs.writeFileSync(sessionFile, JSON.stringify(Object.fromEntries(sessions)), { mode: 0o600 }); } catch { /* read-only */ }
}
const tries = new Map(); // ip -> [timestamps]

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 32);
  return `scrypt$${salt.toString('hex')}$${h.toString('hex')}`;
}
function checkPassword(pw, stored) {
  const [kind, salt, h] = (stored || '').split('$');
  if (kind !== 'scrypt' || !salt || !h) return false;
  const got = crypto.scryptSync(pw, Buffer.from(salt, 'hex'), 32);
  return crypto.timingSafeEqual(got, Buffer.from(h, 'hex'));
}

function ip(req) { return (req.socket.remoteAddress || '').replace(/^::ffff:/, ''); }
/** Private, loopback, link-local or CGNAT/VPN-overlay (100.64/10) address: same rule as allstarVCR's netguard. */
export function isLan(addr) {
  let a = String(addr || '').toLowerCase();
  if (a.startsWith('::ffff:')) a = a.slice(7);
  if (a === '::1' || a.startsWith('127.')) return true;
  if (/^10\./.test(a) || /^192\.168\./.test(a) || /^172\.(1[6-9]|2\d|3[01])\./.test(a)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a)) return true;
  if (/^169\.254\./.test(a)) return true;
  return /^f[cd][0-9a-f]{2}:/.test(a) || /^fe[89ab][0-9a-f]:/.test(a);
}

/** IPv6 address -> 8 numbers, or null. Handles "::", zone ids and an embedded IPv4 tail. */
function v6(addr) {
  let a = String(addr || '').toLowerCase().split('%')[0];
  if (!a.includes(':')) return null;
  const m4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a);
  if (m4) a = a.slice(0, m4.index) + ((+m4[1] << 8) | +m4[2]).toString(16) + ':' + ((+m4[3] << 8) | +m4[4]).toString(16);
  const [head, tail] = a.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail ? tail.split(':') : [];
  if (a.split('::').length > 2) return null;
  const fill = a.includes('::') ? 8 - h.length - t.length : 0;
  const parts = [...h, ...Array(fill).fill('0'), ...t];
  if (parts.length !== 8 || parts.some((x) => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  return parts.map((x) => parseInt(x, 16));
}
const TUNNEL = /^(wg|tun|tap|ppp|tailscale|zt|ipsec|gre|sit)/i;

/**
 * A visitor on the same home network reaching us over IPv6: phones and PCs on Wi-Fi get global IPv6
 * addresses from the router, so the box's own address isn't "private" even though both are at home.
 * True when the remote IPv6 address is in the same subnet (at least /64) as the local address, on a
 * real network card, not a tunnel (a 44Net or VPN subnet is shared with strangers). IPv6 only: a
 * public IPv4 subnet (a server's /24 at a hosting company) is shared with strangers too.
 */
export function sameLink(local, remote, ifaces = os.networkInterfaces()) {
  const l = v6(local), r = v6(remote);
  if (!l || !r) return false;
  for (const [name, list] of Object.entries(ifaces || {})) {
    if (TUNNEL.test(name)) continue;
    for (const i of list || []) {
      if (i.family !== 'IPv6' && i.family !== 6) continue;
      if (i.internal) continue;
      const a = v6(i.address);
      if (!a || a.some((x, k) => x !== l[k])) continue;
      const bits = Math.max(64, Math.min(128, +String(i.cidr || '').split('/')[1] || 64));
      for (let b = 0; b < bits; b++) {
        const k = b >> 4, bit = 15 - (b & 15);
        if (((l[k] >> bit) & 1) !== ((r[k] >> bit) & 1)) return false;
      }
      return true;
    }
  }
  return false;
}
/** From this computer's home network: a private address, or a neighbour on the same IPv6 subnet. */
export function fromHome(req) {
  const local = req.socket.localAddress, remote = req.socket.remoteAddress;
  return isLan(remote) || sameLink(local, remote);
}

/** The signed-in session's token, or null (talk.mjs uses it to tell talkers apart). */
export function sessionOf(req) { return token(req); }
function token(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)hv_session=([a-f0-9]{64})/);
  if (!m) return null;
  const exp = sessions.get(sha(m[1]));
  if (!exp || exp < Date.now()) { sessions.delete(sha(m[1])); return null; }
  return m[1];
}
function login(res) {
  const t = crypto.randomBytes(32).toString('hex');
  sessions.set(sha(t), Date.now() + SESSION_HOURS * 3600e3);
  saveSessions();
  res.setHeader('Set-Cookie', `hv_session=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_HOURS * 3600}`);
}
function limited(req) {
  const a = ip(req);
  const now = Date.now();
  const list = (tries.get(a) || []).filter((t) => now - t < 5 * 60e3);
  list.push(now);
  tries.set(a, list);
  return list.length > 10;
}

function body(req) {
  return new Promise((resolve, reject) => {
    let n = 0;
    const parts = [];
    req.on('data', (c) => { n += c.length; if (n > 64 * 1024) { reject(new Error('too big')); req.destroy(); } else parts.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

/** What the page may see: everything except secrets. */
/** Extra streams from the Settings page: numbers as numbers, talkgroups as a list, letters upper-case. */
export function normalizeStreams(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, MAX_EXTRA).map((x) => {
    const s = { enabled: x?.enabled !== false, name: String(x?.name || '').trim().slice(0, 40), mode: String(x?.mode || '').toUpperCase() };
    if (s.mode === 'DMR') {
      s.dmr = { talkgroups: String(x.dmr?.talkgroups ?? '').split(/[\s,]+/).filter(Boolean).map(Number) };
      if (x.ssid !== undefined && x.ssid !== '') s.ssid = +x.ssid;
    }
    if (s.mode === 'YSF') s.ysf = { reflector: String(x.ysf?.reflector || '').trim() };
    if (s.mode === 'P25') s.p25 = { reflector: +x.p25?.reflector };
    if (s.mode === 'NXDN') s.nxdn = { reflector: +x.nxdn?.reflector };
    if (s.mode === 'M17') s.m17 = { host: String(x.m17?.host || '').trim(), port: +x.m17?.port || 17000, module: String(x.m17?.module || '').trim().toUpperCase(), reflector: String(x.m17?.reflector || '').trim() };
    return s;
  });
}

function publicView(c) {
  const v = JSON.parse(JSON.stringify(c));
  delete v.adminHash;
  if (v.dmr) { v.dmr.passwordSet = !!v.dmr.password; delete v.dmr.password; }
  return v;
}

function serialDevices() {
  try {
    const byId = '/dev/serial/by-id';
    const ids = fs.existsSync(byId) ? fs.readdirSync(byId).map((n) => path.join(byId, n)) : [];
    const raw = fs.readdirSync('/dev').filter((n) => /^tty(USB|ACM)\d+$/.test(n)).map((n) => '/dev/' + n);
    return [...ids, ...raw];
  } catch { return []; }
}

/** The room a config listens to, in /api/tune's shape (null for several DMR talkgroups or none). */
export function roomOf(c) {
  if (!c) return null;
  if (c.source === 'm17') {
    const m = c.m17 || {};
    if (!m.host || !m.module) return null;
    return { mode: 'M17', host: m.host, port: +m.port || 17000, module: m.module, reflector: m.reflector || '', label: `${m.reflector || m.host} ${m.module}` };
  }
  if (c.mode === 'DMR') {
    const tgs = c.dmr?.talkgroups || [];
    return tgs.length === 1 ? { mode: 'DMR', tg: +tgs[0], label: `TG ${tgs[0]}` } : null;
  }
  if (c.mode === 'YSF' && c.ysf?.reflector) return { mode: 'YSF', room: c.ysf.reflector, label: c.ysf.reflector };
  if ((c.mode === 'P25' || c.mode === 'NXDN') && c[c.mode.toLowerCase()]?.reflector) {
    const r = +c[c.mode.toLowerCase()].reflector;
    return { mode: c.mode, reflector: r, label: `${c.mode} ${r}` };
  }
  if (c.mode === 'DSTAR' && c.dstar?.reflector) return { mode: 'DSTAR', reflector: c.dstar.reflector, module: c.dstar.module, label: `${c.dstar.reflector} ${c.dstar.module}` };
  return null;
}
const roomKey = (r) => [r.mode, r.tg, r.room, r.reflector, r.module, r.host, r.port].join('|');

/**
 * One-click room change (Rooms page "Listen"): the owner's settings move to that room and apply.
 * Only the room (and the mode, if it differs) changes; servers, passwords and the decoder stay.
 */
export function switchRoom(c, b, now = Date.now()) {
  const bad = (m, status = 400) => { throw Object.assign(new Error(m), { status }); };
  let t;
  try { t = parseTune({ ...b, id: 'room', minutes: 1 }, now); } catch (e) { bad(e.message); }
  if (t.mode === 'DMR') {
    const server = String(c.dmr?.server || '');
    if (!server) bad('Set up DMR in Settings first (server, DMR ID and password); then talkgroups switch with one click.', 409);
    if (b.list === 'DMR-TGIF' && !/tgif/i.test(server)) bad(`That is a TGIF talkgroup, but your DMR server is ${server}. Pick it from the BrandMeister list, or change the server in Settings.`, 409);
    if (b.list === 'DMR-BM' && /tgif/i.test(server)) bad(`That is a BrandMeister talkgroup, but your DMR server is ${server} (TGIF). Pick it from the TGIF list, or change the server in Settings.`, 409);
  }
  const next = { ...withTune(c, { ...t, until: Infinity }), disconnected: false };
  try { validate(next); } catch (e) { bad(`Can't switch to that from here: ${e.message}. Finish setting up ${t.mode === 'DSTAR' ? 'D-STAR' : t.mode} in Settings first.`, 409); }
  const room = roomOf(next);
  if (room && t.label) room.label = t.label;
  const seen = new Set();
  next.recent = [room, roomOf(c), ...(Array.isArray(c.recent) ? c.recent : [])]
    .filter((r) => r && !seen.has(roomKey(r)) && seen.add(roomKey(r)))
    .slice(0, 8);
  return { next, room };
}

/**
 * Returns a request handler for /api/settings* (true if handled).
 * opts: { configFile, dataDir, json(res, obj, code) }
 */
export function settingsApi({ configFile, dataDir, json }) {
  const resultFile = path.join(dataDir, 'apply.result');
  const requestFile = path.join(dataDir, 'apply.request');
  loadSessions(path.join(dataDir, 'sessions.json'));
  const load = () => readJson(configFile, {});
  const save = (c) => {
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile + '.tmp', JSON.stringify(c, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(configFile + '.tmp', configFile);
  };

  return async function handle(req, res, p) {
    if (!p.startsWith('/api/settings') && p !== '/api/login' && p !== '/api/logout') return false;
    const c = load();
    const authed = !!token(req);
    const post = req.method === 'POST';
    if (post && !/^application\/json/.test(req.headers['content-type'] || '')) { json(res, { error: 'JSON only' }, 415); return true; }

    if (p === '/api/settings' && req.method === 'GET') {
      json(res, {
        configured: !!c.adminHash,
        authed,
        canCreate: !c.adminHash && fromHome(req),
        settings: authed ? publicView(c) : null,
        room: c.adminHash ? roomOf(c) : null,
        disconnected: c.disconnected === true, // what the dashboard already shows; the Rooms page marks it
        tune: (() => { const t = readTune(dataDir); return t ? { label: t.label, until: t.until } : null; })(),
        result: c.adminHash ? readJson(resultFile, null) : null, // no secrets in it; readable while the recorder restarts
        pending: authed && fs.existsSync(requestFile),
        devices: authed ? serialDevices() : [],
        dvswitch: fs.existsSync('/opt/Analog_Bridge/Analog_Bridge') && fs.existsSync('/opt/MMDVM_Bridge/MMDVM_Bridge'),
        dstar: fs.existsSync('/usr/bin/ircddbgatewayd'),
        codec2: ['/usr/bin/c2dec', '/usr/local/bin/c2dec'].some((f) => fs.existsSync(f)),
      });
      return true;
    }

    if (p === '/api/login' && post) {
      if (limited(req)) { json(res, { error: 'Too many tries. Wait five minutes.' }, 429); return true; }
      const b = await body(req).catch(() => ({}));
      if (!c.adminHash || !checkPassword(String(b.password || ''), c.adminHash)) { json(res, { error: 'Wrong password' }, 403); return true; }
      login(res);
      json(res, { ok: true });
      return true;
    }
    if (p === '/api/logout' && post) {
      const t = token(req);
      if (t) { sessions.delete(sha(t)); saveSessions(); }
      res.setHeader('Set-Cookie', 'hv_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      json(res, { ok: true });
      return true;
    }

    if (p === '/api/settings/password' && post) {
      const b = await body(req).catch(() => ({}));
      const pw = String(b.password || '');
      if (pw.length < 8) { json(res, { error: 'Use at least 8 characters.' }, 400); return true; }
      if (c.adminHash) {
        if (!authed) { json(res, { error: 'Sign in first.' }, 403); return true; }
      } else if (!fromHome(req)) {
        json(res, { error: 'Create the password from your home network.' }, 403); return true;
      }
      c.adminHash = hashPassword(pw);
      save(c);
      sessions.clear();
      login(res);
      json(res, { ok: true });
      return true;
    }

    if (p === '/api/settings' && post) {
      if (!authed) { json(res, { error: 'Sign in first.' }, 403); return true; }
      let b;
      try { b = await body(req); } catch { json(res, { error: 'Bad request' }, 400); return true; }
      const next = { ...c, ...b, adminHash: c.adminHash };
      next.call = String(next.call || '').trim().toUpperCase();
      next.allowPublic = next.allowPublic === true;
      next.disconnected = false; // Save & apply links to the room it saves
      next.talk = { enabled: next.talk?.enabled !== false }; // on unless switched off; offered only with an AMBE chip
      if (next.dmrId !== undefined && next.dmrId !== '') next.dmrId = +next.dmrId;
      if (next.dmr) {
        next.dmr = { ...(c.dmr || {}), ...b.dmr };
        if (!b.dmr?.password) next.dmr.password = c.dmr?.password || ''; // blank box = keep the saved one
        delete next.dmr.passwordSet;
        next.dmr.port = +next.dmr.port || 62031;
        next.dmr.talkgroups = String(next.dmr.talkgroups ?? '').split(/[\s,]+/).filter(Boolean).map(Number);
      }
      if (next.m17) { next.m17.module = String(next.m17.module || 'A').toUpperCase(); next.m17.port = +next.m17.port || 17000; }
      if (next.decoder?.port) next.decoder.port = +next.decoder.port;
      if (next.decoder?.baud) next.decoder.baud = +next.decoder.baud;
      if (b.streams !== undefined) next.streams = normalizeStreams(b.streams);
      try { validate(next); validateStreams(next); } catch (e) { json(res, { error: e.message }, 400); return true; }
      save(next);
      const requested = Date.now(); // this box's clock, so the page never compares against its own
      fs.writeFileSync(requestFile, String(requested));
      json(res, { ok: true, requested, settings: publicView(next) });
      return true;
    }

    if (p === '/api/settings/room' && post) {
      if (!authed) { json(res, { error: 'Sign in first.' }, 403); return true; }
      let b;
      try { b = await body(req); } catch { json(res, { error: 'Bad request' }, 400); return true; }
      let out;
      try { out = switchRoom(c, b); } catch (e) { json(res, { error: e.status ? e.message : 'Bad request' }, e.status || 400); return true; }
      save(out.next);
      const requested = Date.now();
      fs.writeFileSync(requestFile, String(requested));
      const tune = readTune(dataDir);
      json(res, { ok: true, requested, room: out.room, recent: out.next.recent, ...(tune ? { tune: { label: tune.label, until: tune.until } } : {}) });
      return true;
    }

    // "Test connection" for an AMBEserver (Settings): ask its chip for the product id.
    if (p === '/api/settings/ambe-test' && post) {
      if (!authed) { json(res, { error: 'Sign in first.' }, 403); return true; }
      const b = await body(req).catch(() => ({}));
      const host = String(b.host || '').trim();
      const port = +b.port || 2460;
      if (!/^[A-Za-z0-9]([A-Za-z0-9.:-]{0,252})$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) { json(res, { ok: false, error: 'Type the AMBEserver address and port first.' }, 400); return true; }
      json(res, await probeAmbeServer(host, port));
      return true;
    }

    // Disconnect / Reconnect: leave the room (the main stream's network programs stop) or link to it again.
    if (p === '/api/settings/link' && post) {
      if (!authed) { json(res, { error: 'Sign in first.' }, 403); return true; }
      let b;
      try { b = await body(req); } catch { json(res, { error: 'Bad request' }, 400); return true; }
      if (typeof b.connect !== 'boolean') { json(res, { error: 'connect: true or false' }, 400); return true; }
      if (b.connect) { try { validate({ ...c, disconnected: false }); } catch (e) { json(res, { error: `Can't reconnect: ${e.message}. Fix it in Settings.` }, 409); return true; } }
      const next = { ...c, disconnected: !b.connect };
      save(next);
      const requested = Date.now();
      fs.writeFileSync(requestFile, String(requested));
      const tune = readTune(dataDir);
      json(res, { ok: true, requested, disconnected: next.disconnected, room: roomOf(next), ...(tune ? { tune: { label: tune.label, until: tune.until } } : {}) });
      return true;
    }

    json(res, { error: 'Not found' }, 404);
    return true;
  };
}

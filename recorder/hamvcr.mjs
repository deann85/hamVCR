#!/usr/bin/env node
// hamVCR recorder (prototype): listens to DVSwitch Analog_Bridge's USRP audio, cuts it into one
// Opus clip per transmission (call sign, name, talkgroup from the metadata), and serves a live
// dashboard. No npm dependencies: Node 18+ and ffmpeg (libopus).
//
// USRP (DVSwitch): 32-byte header "USRP" + seq, memory, keyup, talkgroup, type, mpxid, reserved
// (int32 each; keyup/talkgroup big-endian; type arrives little-endian from Analog_Bridge),
// then 320 bytes of 8 kHz signed 16-bit little-endian audio for voice (type 0), or TLV for
// text (type 2). TLV tag 8 (SET_INFO): [2..4] source DMR ID, [9..11] destination TG,
// [12] slot, [13] colour code, [14..] call sign (NUL-terminated, or JSON).

import dgram from 'node:dgram';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CFG = {
  usrpPort: +(process.env.HAMVCR_USRP_PORT || 40001),
  httpPort: +(process.env.HAMVCR_HTTP_PORT || 8080),
  dataDir: process.env.HAMVCR_DATA || '/var/lib/hamvcr',
  idsFile: process.env.HAMVCR_IDS || '/var/lib/mmdvm/DMRIds.dat',
  mmdvmIni: process.env.HAMVCR_MMDVM_INI || '/opt/MMDVM_Bridge/MMDVM_Bridge.ini',
  mmdvmLogDir: process.env.HAMVCR_MMDVM_LOG || '/var/log/mmdvm',
  hostsFile: process.env.HAMVCR_DMR_HOSTS || '/var/lib/mmdvm/DMR_Hosts.txt',
  minSeconds: 0.6, // shorter = kerchunk (kept, flagged)
};
const REC_DIR = path.join(CFG.dataDir, 'recordings');
const INDEX = path.join(CFG.dataDir, 'index.jsonl');
fs.mkdirSync(REC_DIR, { recursive: true });

/* ---------------- lookups ---------------- */

const ids = new Map(); // DMR ID -> { call, name }
const callNames = new Map(); // CALL -> name
function loadIds() {
  try {
    for (const line of fs.readFileSync(CFG.idsFile, 'utf8').split('\n')) {
      const m = line.match(/^(\d+)\s+(\S+)\s*(.*)$/);
      if (!m) continue;
      const rec = { call: m[2].toUpperCase(), name: m[3].trim() };
      ids.set(+m[1], rec);
      if (rec.name && !callNames.has(rec.call)) callNames.set(rec.call, rec.name);
    }
    log(`loaded ${ids.size} DMR IDs`);
  } catch (e) {
    log('no DMR ID file: ' + e.message);
  }
}

function readIni(file) {
  const out = {};
  let sec = '';
  try {
    for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
      const line = raw.trim();
      if (!line || line[0] === '#' || line[0] === ';') continue;
      const s = line.match(/^\[(.+)\]$/);
      if (s) { sec = s[1]; out[sec] = out[sec] || {}; continue; }
      const kv = line.match(/^([^=]+)=(.*)$/);
      if (kv && sec) out[sec][kv[1].trim()] = kv[2].trim();
    }
  } catch { /* missing */ }
  return out;
}

function networkInfo() {
  const ini = readIni(CFG.mmdvmIni);
  const info = { mode: '—', network: '—', server: '', talkgroups: [], call: ini.General?.Callsign || '' };
  if (ini['DMR Network']?.Enable === '1') {
    info.mode = 'DMR';
    info.server = ini['DMR Network'].Address || '';
    const opts = ini['DMR Network'].Options || '';
    const ts = opts.match(/TS[12]=([\d,]+)/g) || [];
    info.talkgroups = ts.flatMap((t) => t.split('=')[1].split(',')).filter(Boolean).map(Number);
    info.network = hostName(info.server) || info.server;
  } else if (ini['System Fusion Network']?.Enable === '1') {
    info.mode = 'YSF';
    info.room = ysfRoom();
    info.network = info.room || "System Fusion";
  } else if (ini['P25 Network']?.Enable === '1') {
    info.mode = 'P25'; info.network = 'P25';
  } else if (ini['NXDN Network']?.Enable === '1') {
    info.mode = 'NXDN'; info.network = 'NXDN';
  } else if (ini['D-Star Network']?.Enable === '1') {
    info.mode = 'D-STAR'; info.network = 'D-STAR';
  }
  info.link = info.mode === 'YSF' ? (info.room ? 'online' : 'offline') : linkState();
  return info;
}

/** The YSF reflector YSFGateway last linked to (from its log), e.g. "GB-CQ-UK". */
function ysfRoom() {
  try {
    const files = fs.readdirSync(CFG.mmdvmLogDir).filter((f) => /^YSFGateway-\d{4}-\d\d-\d\d\.log$/.test(f)).sort();
    const f = files.at(-1);
    if (!f) return '';
    const lines = fs.readFileSync(path.join(CFG.mmdvmLogDir, f), 'utf8').split('\n').slice(-300).reverse();
    for (const l of lines) {
      const m = l.match(/Linked to (.+?)\s*$/);
      if (m) return m[1].trim();
      if (/Unlinking|Unlinked/i.test(l)) return '';
    }
  } catch { /* none */ }
  return '';
}

let hostsCache = null;
function hostName(addr) {
  if (!hostsCache) {
    hostsCache = new Map();
    try {
      for (const l of fs.readFileSync(CFG.hostsFile, 'utf8').split('\n')) {
        const p = l.trim().split(/\s+/);
        if (p.length >= 3 && !p[0].startsWith('#')) hostsCache.set(p[2], p[0].replace(/_/g, ' '));
      }
    } catch { /* none */ }
  }
  return hostsCache.get(addr);
}

function linkState() {
  // Newest MMDVM_Bridge log line about the network decides "online".
  try {
    const files = fs.readdirSync(CFG.mmdvmLogDir).filter((f) => /^MMDVM_Bridge-\d{4}-\d\d-\d\d\.log$/.test(f)).sort();
    const f = files.at(-1);
    if (!f) return 'unknown';
    const lines = fs.readFileSync(path.join(CFG.mmdvmLogDir, f), 'utf8').split('\n').slice(-400).reverse();
    for (const l of lines) {
      if (/Logged into the master successfully|Linked to/i.test(l)) return 'online';
      if (/login to the master has failed|Closing DMR Network|connection lost|is not responding/i.test(l)) return 'offline';
    }
  } catch { /* none */ }
  return 'unknown';
}

/* ---------------- recordings index ---------------- */

let index = [];
try {
  index = fs.readFileSync(INDEX, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
} catch { /* first run */ }

function addToIndex(rec) {
  index.push(rec);
  fs.appendFileSync(INDEX, JSON.stringify(rec) + '\n');
}

/* ---------------- live state ---------------- */

const sse = new Set(); // dashboard event streams
const live = new Set(); // raw PCM listeners
let pendingMeta = null; // last SET_INFO, applied to the next/current transmission
let cur = null; // transmission being recorded
let lastHeard = null;

function send(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sse) res.write(msg);
}

function who(meta) {
  const src = meta?.src || 0;
  const byId = ids.get(src);
  let call = (meta?.call || '').trim().toUpperCase();
  let name = '';
  if (call.startsWith('{')) {
    try { const j = JSON.parse(call); call = (j.call || '').toUpperCase(); name = j.name || ''; } catch { /* plain */ }
  }
  if (!call && byId) call = byId.call;
  if (!name) name = byId?.name || callNames.get(call) || '';
  return { src, call: call || (src ? String(src) : 'UNKNOWN'), name, tg: meta?.tg || 0, slot: meta?.slot || 0 };
}

function startTx() {
  const w = who(pendingMeta);
  cur = { ...w, start: Date.now(), last: Date.now(), chunks: [], samples: 0, peak: 0, sumsq: 0, bucket: [], peaks: [] };
  send('talk', { call: cur.call, name: cur.name, tg: cur.tg, src: cur.src, start: cur.start });
}

function addAudio(buf) {
  if (!cur) startTx();
  cur.last = Date.now();
  cur.chunks.push(buf);
  let pk = 0;
  let ss = 0;
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const v = buf.readInt16LE(i);
    const a = v < 0 ? -v : v;
    if (a > pk) pk = a;
    ss += v * v;
  }
  const n = buf.length / 2;
  cur.samples += n;
  cur.sumsq += ss;
  if (pk > cur.peak) cur.peak = pk;
  cur.peaks.push(pk); // one per 20 ms frame
  if (cur.peaks.length % 5 === 0) send('level', { rms: Math.round(Math.sqrt(ss / n)), peak: pk, secs: +(cur.samples / 8000).toFixed(1) });
  for (const res of live) res.write(buf);
}

function endTx() {
  if (!cur) return;
  const tx = cur;
  cur = null;
  pendingMeta = null;
  const secs = tx.samples / 8000;
  const day = new Date(tx.start);
  const ymd = day.toISOString().slice(0, 10);
  const hms = day.toISOString().slice(11, 19).replace(/:/g, '');
  const safeCall = tx.call.replace(/[^A-Z0-9-]/gi, '') || 'UNKNOWN';
  const rel = `${ymd}/${hms}-${safeCall}.ogg`;
  const rms = Math.sqrt(tx.sumsq / Math.max(1, tx.samples));
  const net = networkInfo();
  const rec = {
    id: `${tx.start}-${tx.src}`,
    start: tx.start,
    secs: +secs.toFixed(1),
    src: tx.src,
    call: tx.call,
    name: tx.name,
    tg: tx.tg,
    slot: tx.slot,
    mode: net.mode,
    room: net.room || '',
    file: rel,
    peak: tx.peak,
    rms: Math.round(rms),
    kerchunk: secs < CFG.minSeconds,
    silent: tx.peak < 600, // decoder gave (almost) nothing: worth flagging
    wave: downsample(tx.peaks, 72),
  };
  lastHeard = rec;
  fs.mkdirSync(path.join(REC_DIR, ymd), { recursive: true });
  const ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 's16le', '-ar', '8000', '-ac', '1', '-i', 'pipe:0',
    '-af', 'highpass=f=150,lowpass=f=3600', '-c:a', 'libopus', '-b:a', '16k', '-application', 'voip', '-y', path.join(REC_DIR, rel)]);
  ff.on('error', (e) => log('ffmpeg: ' + e.message));
  ff.on('close', (code) => {
    if (code !== 0) { log(`ffmpeg exit ${code} for ${rel}`); return; }
    addToIndex(rec);
    send('recording', rec);
    log(`saved ${rel} ${rec.secs}s peak ${rec.peak}${rec.silent ? ' (SILENT)' : ''}`);
  });
  ff.stdin.end(Buffer.concat(tx.chunks));
  send('end', { call: tx.call, secs: rec.secs });
}

function downsample(arr, n) {
  if (!arr.length) return [];
  const out = [];
  const step = arr.length / n;
  for (let i = 0; i < n; i++) {
    const a = Math.floor(i * step);
    const b = Math.max(a + 1, Math.floor((i + 1) * step));
    let m = 0;
    for (let j = a; j < b && j < arr.length; j++) if (arr[j] > m) m = arr[j];
    out.push(Math.min(100, Math.round((m / 32767) * 100 * 2.5)));
  }
  return out;
}

// End a transmission if the frames stop without an unkey packet.
setInterval(() => { if (cur && Date.now() - cur.last > 1500) endTx(); }, 250);

/* ---------------- USRP listener ---------------- */

const sock = dgram.createSocket('udp4');
sock.on('message', (d) => {
  if (d.length < 32 || d.toString('ascii', 0, 4) !== 'USRP') return;
  const keyup = d.readInt32BE(12);
  const type = d.readInt32LE(20);
  const p = d.subarray(32);
  if (type === 2 && p.length >= 14 && p[0] === 8) {
    pendingMeta = {
      src: (p[2] << 16) | (p[3] << 8) | p[4],
      tg: (p[9] << 16) | (p[10] << 8) | p[11],
      slot: p[12],
      call: p.subarray(14).toString('utf8').split('\0')[0],
    };
    if (cur && (!cur.src || cur.src === pendingMeta.src)) Object.assign(cur, who(pendingMeta));
    return;
  }
  if (type === 0) {
    if (p.length === 320) addAudio(Buffer.from(p));
    if (!keyup && cur) endTx();
  }
});
sock.on('error', (e) => { log('USRP socket: ' + e.message); process.exit(1); });
sock.bind(CFG.usrpPort, '127.0.0.1', () => log(`listening for USRP on 127.0.0.1:${CFG.usrpPort}`));

/* ---------------- HTTP ---------------- */

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.ogg': 'audio/ogg', '.json': 'application/json' };

function json(res, obj, code = 200) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function serveFile(req, res, file, cache) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); res.end('Not found'); return; }
    const type = MIME[path.extname(file)] || 'application/octet-stream';
    const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
    if (range) {
      const start = range[1] ? +range[1] : 0;
      const end = range[2] ? Math.min(+range[2], st.size - 1) : st.size - 1;
      res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 });
      fs.createReadStream(file, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes', 'Cache-Control': cache || 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });
}

function stats(day) {
  const list = index.filter((r) => new Date(r.start).toISOString().slice(0, 10) === day && !r.kerchunk);
  const calls = new Map();
  let secs = 0;
  for (const r of list) {
    secs += r.secs;
    const c = calls.get(r.call) || { call: r.call, name: r.name, secs: 0, n: 0 };
    c.secs += r.secs; c.n++;
    calls.set(r.call, c);
  }
  const top = [...calls.values()].sort((a, b) => b.secs - a.secs).slice(0, 5);
  return { transmissions: list.length, airtime: Math.round(secs), stations: calls.size, top };
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  if (p === '/api/status') {
    return json(res, { net: networkInfo(), onAir: cur ? { call: cur.call, name: cur.name, tg: cur.tg, start: cur.start } : null, lastHeard, listeners: live.size, now: Date.now() });
  }
  if (p === '/api/recordings') {
    const day = url.searchParams.get('day') || new Date().toISOString().slice(0, 10);
    const q = (url.searchParams.get('q') || '').trim().toUpperCase();
    let list = index.filter((r) => new Date(r.start).toISOString().slice(0, 10) === day);
    if (q) list = list.filter((r) => r.call.includes(q) || (r.name || '').toUpperCase().includes(q) || String(r.tg) === q.replace(/^TG/, ''));
    return json(res, { day, recordings: list.slice().reverse(), stats: stats(day) });
  }
  if (p === '/api/days') {
    const days = {};
    for (const r of index) { const d = new Date(r.start).toISOString().slice(0, 10); days[d] = (days[d] || 0) + 1; }
    return json(res, days);
  }
  if (p === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write('retry: 3000\n\n');
    sse.add(res);
    if (cur) res.write(`event: talk\ndata: ${JSON.stringify({ call: cur.call, name: cur.name, tg: cur.tg, src: cur.src, start: cur.start })}\n\n`);
    req.on('close', () => sse.delete(res));
    return;
  }
  if (p === '/api/live') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Sample-Rate': '8000' });
    live.add(res);
    req.on('close', () => live.delete(res));
    return;
  }
  if (p.startsWith('/rec/')) {
    const rel = decodeURIComponent(p.slice(5));
    if (rel.includes('..')) { res.writeHead(400); return res.end(); }
    return serveFile(req, res, path.join(REC_DIR, rel), 'public, max-age=86400');
  }
  const file = path.join(HERE, 'public', p === '/' ? 'index.html' : p);
  if (!file.startsWith(path.join(HERE, 'public'))) { res.writeHead(400); return res.end(); }
  return serveFile(req, res, file);
});
server.listen(CFG.httpPort, () => log(`dashboard on http://0.0.0.0:${CFG.httpPort}/`));

setInterval(() => send('status', { net: networkInfo(), listeners: live.size }), 15000);
setInterval(() => { for (const res of sse) res.write(': ping\n\n'); }, 20000);

function log(m) { console.log(new Date().toISOString(), m); }
loadIds();

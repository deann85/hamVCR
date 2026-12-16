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
import https from 'node:https';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startM17 } from './m17.mjs';
import { settingsApi, isLan, sameLink, roomOf, sessionOf, fromHome } from './settings.mjs';
import { TalkOut, talkApi, talkCheck, talkOffered } from './talk.mjs';
import { vocoderState } from './ambe.mjs';
import { tuneApi, readTune } from './tune.mjs';
import { AirOut, airApi } from './air.mjs';
import { withTune } from './apply.mjs';
import { dstarLinkFrom } from './links.mjs';
import { roomLists, LISTS } from './rooms.mjs';
import { recordingGain, applyGain, LiveAgc } from './level.mjs';
import { extraStreams, usrpPort, DVS_DIR, DVS_LOG } from './streams.mjs';

let air = null; // "Play on the radio" (air.mjs), created once the data folder is known
let vocoder = { vocoder: 'unknown' }; // which vocoder Analog_Bridge picked (ambe.mjs), checked every 15 s

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Settings file (written by the Settings page / installer); environment variables override it.
const CONFIG_FILE = process.env.HAMVCR_CONFIG || '/etc/hamvcr/hamvcr.json';
let SETTINGS = {};
try { SETTINGS = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { /* defaults */ }
// A scheduled tune (tune.mjs) points the receiver elsewhere for a while; hamvcr-apply restarts us for it.
const TUNE = readTune(process.env.HAMVCR_DATA || '/var/lib/hamvcr');
SETTINGS = withTune(SETTINGS, TUNE);
const CFG = {
  source: process.env.HAMVCR_SOURCE || SETTINGS.source || 'dvswitch', // dvswitch | m17
  m17: { call: SETTINGS.call, host: 'm17.openquad.net', port: 17000, module: 'A', reflector: 'M17-M17', ...(SETTINGS.m17 || {}) },
  usrpPort: +(process.env.HAMVCR_USRP_PORT || 40001),
  httpPort: +(process.env.HAMVCR_HTTP_PORT || SETTINGS.httpPort || 8073), // allstarVCR has 8080
  dataDir: process.env.HAMVCR_DATA || '/var/lib/hamvcr',
  idsFile: process.env.HAMVCR_IDS || '/var/lib/mmdvm/DMRIds.dat',
  mmdvmIni: process.env.HAMVCR_MMDVM_INI || '/opt/MMDVM_Bridge/MMDVM_Bridge.ini',
  mmdvmLogDir: process.env.HAMVCR_MMDVM_LOG || '/var/log/mmdvm',
  ircLogDir: process.env.HAMVCR_IRC_LOG || '/var/log/ircddbgateway', // D-STAR gateway (ircDDBGateway)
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

/* ---------------- streams ---------------- */

// Stream 1 (k = 0) is the main one: Settings, Rooms and schedules move it, DVSwitch's own services
// feed it. Extra streams (k = 1..3, streams.mjs) run their own DVSwitch copies or an M17 client.
const configured = !!SETTINGS.call;
class Channel {
  constructor(k, spec) {
    this.k = k;
    this.spec = spec; // extra streams: { mode, name, dmr, ysf, p25, nxdn, m17 }
    this.name = (spec?.name || '').trim() || `Stream ${k + 1}`;
    this.mmdvmIni = k ? `${DVS_DIR}/${k}/MMDVM_Bridge.ini` : CFG.mmdvmIni;
    this.logDir = k ? `${DVS_LOG}/${k}` : CFG.mmdvmLogDir;
    this.units = k ? [`hamvcr-dvs-mmdvm@${k}`, `hamvcr-dvs-ab@${k}`] : ['mmdvm_bridge', 'analog_bridge'];
    this.m17 = null;
    this.down = ''; // why DVSwitch isn't running, for the dashboard
    this.cur = null; // transmission being recorded
    this.pendingMeta = null; // last SET_INFO, applied to the next/current transmission
    this.carry = Buffer.alloc(0);
    this.agc = new LiveAgc();
    this.live = new Set(); // raw PCM listeners
    this.lastHeard = null;
  }
  get isM17() { return this.k ? this.spec.mode === 'M17' : CFG.source === 'm17'; }
}
const channels = [new Channel(0, null), ...(configured ? extraStreams(SETTINGS).map((s) => new Channel(s.k, s)) : [])];
const main = channels[0];
const multi = channels.length > 1;
const chan = (k) => channels.find((c) => c.k === +k) || null;

const DISCONNECTED = SETTINGS.disconnected === true; // the owner pressed Disconnect (a scheduled tune clears it)
function networkInfo(ch = main) {
  if (!ch.k && DISCONNECTED && configured) {
    const r = roomOf(SETTINGS);
    return { mode: r ? (r.mode === 'DSTAR' ? 'D-STAR' : r.mode) : '—', network: 'Disconnected', room: '', server: '', talkgroups: [], call: SETTINGS.call || '', link: 'disconnected', lastRoom: r, linkNote: 'Not linked to any room. Press Reconnect, or Listen on the Rooms page.' };
  }
  if (ch.m17) return ch.m17.info();
  if (!configured && !process.env.HAMVCR_SOURCE) return { mode: '—', network: 'Not set up yet', server: '', talkgroups: [], call: '', link: 'unknown', setup: true };
  const ini = readIni(ch.mmdvmIni);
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
    info.room = ysfRoom(ch.logDir);
    info.network = info.room || "System Fusion";
  } else if (ini['P25 Network']?.Enable === '1') {
    info.mode = 'P25'; info.network = 'P25';
    if (ch.k) { info.room = `P25 ${ch.spec.p25?.reflector}`; info.network = info.room; }
  } else if (ini['NXDN Network']?.Enable === '1') {
    info.mode = 'NXDN'; info.network = 'NXDN';
    if (ch.k) { info.room = `NXDN ${ch.spec.nxdn?.reflector}`; info.network = info.room; }
  } else if (ini['D-Star Network']?.Enable === '1') {
    info.mode = 'D-STAR';
    info.room = SETTINGS.dstar?.reflector ? `${SETTINGS.dstar.reflector} ${SETTINGS.dstar.module || ''}`.trim() : '';
    info.network = info.room || 'D-STAR';
  }
  if (info.mode === 'D-STAR') Object.assign(info, dstarLink());
  else info.link = info.mode === 'YSF' ? (info.room ? 'online' : 'offline') : linkState(ch.logDir);
  // DVSwitch not running at all beats anything the logs say (they may be from before it stopped).
  if (ch.down) Object.assign(info, { link: 'offline', linkNote: ch.down });
  return info;
}

/**
 * Is DVSwitch running? Checked every 15 s. Its services all require netcheck, which tests the internet
 * with wget: when that fails nothing starts, and the dashboard should say so rather than show a room.
 */
function checkDvswitch() {
  if (!configured) return;
  if (!main.isM17) vocoder = vocoderState(process.env.HAMVCR_AB_LOG || '/var/log/dvswitch');
  for (const ch of channels) {
    if (ch.isM17 || (!ch.k && DISCONNECTED)) { ch.down = ''; continue; }
    const units = ch.k ? ch.units : [...ch.units, 'netcheck'];
    execFile('systemctl', ['is-active', ...units], { timeout: 5000 }, (_err, out) => {
      const [mb, ab, nc] = String(out || '').trim().split('\n');
      if (mb === 'active' && ab === 'active') { ch.down = ''; return; }
      ch.down = ch.k
        ? `this stream's DVSwitch copy is not running (MMDVM_Bridge ${mb || '?'}, Analog_Bridge ${ab || '?'}): see  systemctl status ${ch.units[0]}`
        : nc === 'failed'
          ? "DVSwitch did not start: its internet check (netcheck) failed. Check the internet connection and that wget is installed (sudo apt install wget), then Save & apply in Settings. (On a phone hotspot or router whose IPv6 doesn't reach the internet, Save & apply now makes this computer prefer IPv4 by itself; if it still fails, add the line  precedence ::ffff:0:0/96 100  to /etc/gai.conf.)"
          : `DVSwitch is not running (MMDVM_Bridge ${mb || '?'}, Analog_Bridge ${ab || '?'}): see  systemctl status mmdvm_bridge`;
    });
  }
}
setInterval(checkDvswitch, 15000).unref();
setTimeout(checkDvswitch, 3000).unref();

/** The YSF reflector YSFGateway last linked to (from its log), e.g. "GB-CQ-UK". */
function ysfRoom(logDir) {
  try {
    const files = fs.readdirSync(logDir).filter((f) => /^YSFGateway-\d{4}-\d\d-\d\d\.log$/.test(f)).sort();
    const f = files.at(-1);
    if (!f) return '';
    const lines = tail(path.join(logDir, f), 65536).split('\n').slice(-300).reverse();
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

function linkState(logDir) {
  // Newest MMDVM_Bridge log line about the network decides "online".
  try {
    const files = fs.readdirSync(logDir).filter((f) => /^MMDVM_Bridge-\d{4}-\d\d-\d\d\.log$/.test(f)).sort();
    const f = files.at(-1);
    if (!f) return 'unknown';
    const lines = tail(path.join(logDir, f), 65536).split('\n').slice(-400).reverse();
    for (const l of lines) {
      if (/Logged into the master successfully|Linked to/i.test(l)) return 'online';
      if (/login to the master has failed|Closing DMR Network|connection lost|is not responding/i.test(l)) return 'offline';
    }
  } catch { /* none */ }
  return 'unknown';
}

function dstarLink() {
  // The gateway starts a new log each day (UTC), and a link made yesterday is only in yesterday's
  // file: look back through the last week, newest first, reading only the end of each.
  try {
    const files = fs.readdirSync(CFG.ircLogDir).filter((f) => /^ircDDBGateway-\d{4}-\d\d-\d\d\.log$/.test(f)).sort().slice(-7).reverse();
    for (const f of files) {
      const st = dstarLinkFrom(tail(path.join(CFG.ircLogDir, f), 65536));
      if (st.link !== 'unknown') return st;
    }
  } catch { /* no gateway log */ }
  return { link: 'unknown' };
}

function tail(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** allstarVCR on the same computer (AllStar all-in-one): the dashboard links to it. */
function companions() {
  if (!fs.existsSync('/opt/allstarvcr')) return {};
  let port = 8080;
  try {
    const m = fs.readFileSync('/opt/allstarvcr/.env', 'utf8').match(/^(?:APP_PORT|PORT)\s*=\s*(\d+)/m); // only the port is read
    if (m) port = +m[1];
  } catch { /* not readable: assume the default */ }
  return { allstarvcr: { port } };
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

const talkEvent = (ch) => ({ stream: ch.k, call: ch.cur.call, name: ch.cur.name, tg: ch.cur.tg, src: ch.cur.src, start: ch.cur.start });
function startTx(ch) {
  const w = who(ch.pendingMeta);
  ch.cur = { ...w, start: Date.now(), last: Date.now(), chunks: [], samples: 0, peak: 0, sumsq: 0, bucket: [], peaks: [] };
  ch.agc.reset();
  send('talk', talkEvent(ch));
}

/** Any PCM chunk size in; 320-byte (20 ms) frames out, so levels and waveforms stay even. */
function feedPcm(ch, buf) {
  ch.carry = ch.carry.length ? Buffer.concat([ch.carry, buf]) : buf;
  while (ch.carry.length >= 320) { addAudio(ch, Buffer.from(ch.carry.subarray(0, 320))); ch.carry = ch.carry.subarray(320); }
}

function addAudio(ch, buf) {
  if (!ch.cur) startTx(ch);
  const cur = ch.cur;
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
  if (cur.peaks.length % 5 === 0) send('level', { stream: ch.k, rms: Math.round(Math.sqrt(ss / n)), peak: pk, secs: +(cur.samples / 8000).toFixed(1) });
  if (ch === main) air?.audio(buf, pk); // to the AllStar node's radio, when that is turned on (stream 1 only)
  if (ch.live.size) {
    const out = ch.agc.process(buf, pk); // listeners hear it at a normal level
    for (const res of ch.live) res.write(out);
  }
}

function endTx(ch) {
  if (ch === main) air?.end();
  if (!ch.cur) return;
  const tx = ch.cur;
  ch.cur = null;
  ch.pendingMeta = null;
  const secs = tx.samples / 8000;
  const day = new Date(tx.start);
  const ymd = day.toISOString().slice(0, 10);
  const hms = day.toISOString().slice(11, 19).replace(/:/g, '');
  const safeCall = tx.call.replace(/[^A-Z0-9-]/gi, '') || 'UNKNOWN';
  const rel = `${ymd}/${hms}-${safeCall}.ogg`;
  const rms = Math.sqrt(tx.sumsq / Math.max(1, tx.samples));
  const net = networkInfo(ch);
  const rec = {
    id: `${tx.start}-${tx.src || tx.call}`,
    start: tx.start,
    secs: +secs.toFixed(1),
    src: tx.src,
    call: tx.call,
    name: tx.name,
    tg: tx.tg,
    slot: tx.slot,
    mode: net.mode,
    room: net.room || '',
    ...(ch === main && TUNE?.label ? { net: TUNE.label } : {}),
    ...(ch.k ? { stream: ch.k, streamName: ch.name } : {}),
    file: rel,
    peak: tx.peak,
    rms: Math.round(rms),
    kerchunk: secs < CFG.minSeconds,
    silent: tx.peak < 600, // decoder gave (almost) nothing: worth flagging
    wave: downsample(tx.peaks, 72),
  };
  ch.lastHeard = rec;
  fs.mkdirSync(path.join(REC_DIR, ymd), { recursive: true });
  const pcm = Buffer.concat(tx.chunks);
  // Up to a normal level (decoders and stations differ a lot); peak and rms above stay the decoder's own.
  const gain = recordingGain(tx.peaks);
  applyGain(pcm, gain);
  rec.gain = +gain.toFixed(2);
  const out = path.join(REC_DIR, rel);
  let enc;
  if (ENCODER === 'opusenc') {
    voiceFilter(pcm);
    const where = rec.room || (rec.tg ? `TG ${rec.tg}` : rec.mode);
    enc = spawn('opusenc', ['--quiet', '--raw', '--raw-rate', '8000', '--raw-chan', '1', '--raw-bits', '16', '--raw-endianness', '0',
      '--bitrate', '16', '--speech', '--artist', rec.call, '--title', `${rec.call} on ${where}`, '--date', day.toISOString().slice(0, 19) + 'Z', '-', out]);
  } else {
    enc = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 's16le', '-ar', '8000', '-ac', '1', '-i', 'pipe:0',
      '-af', 'highpass=f=150,lowpass=f=3600', '-c:a', 'libopus', '-b:a', '16k', '-application', 'voip', '-y', out]);
  }
  enc.on('error', (e) => log(`${ENCODER}: ${e.message}`));
  enc.on('close', (code) => {
    if (code !== 0) { log(`${ENCODER} exit ${code} for ${rel}`); return; }
    addToIndex(rec);
    send('recording', rec);
    log(`saved ${rel} ${rec.secs}s peak ${rec.peak}${rec.silent ? ' (SILENT)' : ''}`);
  });
  enc.stdin.on('error', () => { /* encoder died; logged above */ });
  enc.stdin.end(pcm);
  send('end', { stream: ch.k, call: tx.call, secs: rec.secs });
}

/** opus-tools (small) if installed, else ffmpeg. Both use libopus; same 16 kbit/s voice files. */
const ENCODER = ['/usr/bin/opusenc', '/usr/local/bin/opusenc'].some((f) => fs.existsSync(f)) ? 'opusenc' : 'ffmpeg';

/** In place: 150 Hz high-pass then 3.6 kHz low-pass (RBJ biquads, 8 kHz), as ffmpeg's filters did. */
function voiceFilter(buf) {
  const coef = (type, f) => {
    const w = (2 * Math.PI * f) / 8000;
    const cos = Math.cos(w);
    const alpha = Math.sin(w) / (2 * Math.SQRT1_2);
    const a0 = 1 + alpha;
    const b = type === 'hp' ? [(1 + cos) / 2, -(1 + cos), (1 + cos) / 2] : [(1 - cos) / 2, 1 - cos, (1 - cos) / 2];
    return [b[0] / a0, b[1] / a0, b[2] / a0, (-2 * cos) / a0, (1 - alpha) / a0];
  };
  const stages = [coef('hp', 150), coef('lp', 3600)].map((c) => ({ c, x1: 0, x2: 0, y1: 0, y2: 0 }));
  for (let i = 0; i + 1 < buf.length; i += 2) {
    let v = buf.readInt16LE(i);
    for (const s of stages) {
      const [b0, b1, b2, a1, a2] = s.c;
      const y = b0 * v + b1 * s.x1 + b2 * s.x2 - a1 * s.y1 - a2 * s.y2;
      s.x2 = s.x1; s.x1 = v; s.y2 = s.y1; s.y1 = y;
      v = y;
    }
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v))), i);
  }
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
setInterval(() => { for (const ch of channels) if (ch.cur && Date.now() - ch.cur.last > 1500) endTx(ch); }, 250);

/* ---------------- sources: M17 clients and USRP from DVSwitch ---------------- */

function startM17For(ch, opts) {
  ch.m17 = startM17(opts, {
    audio: (buf, meta) => {
      if (!ch.cur) ch.pendingMeta = { src: 0, tg: 0, slot: 0, call: meta.call };
      else if (ch.cur.call !== meta.call.toUpperCase()) { endTx(ch); ch.pendingMeta = { src: 0, tg: 0, slot: 0, call: meta.call }; }
      feedPcm(ch, buf);
    },
    end: () => { ch.carry = Buffer.alloc(0); endTx(ch); },
    log: (m) => log(ch.k ? `[${ch.name}] ${m}` : m),
  });
}

function listenUsrp(ch) {
  const port = ch.k ? usrpPort(ch.k) : CFG.usrpPort;
  const sock = dgram.createSocket('udp4');
  sock.on('message', (d) => {
    if (d.length < 32 || d.toString('ascii', 0, 4) !== 'USRP') return;
    const keyup = d.readInt32BE(12);
    const type = d.readInt32LE(20);
    const p = d.subarray(32);
    if (type === 2 && p.length >= 14 && p[0] === 8) {
      ch.pendingMeta = {
        src: (p[2] << 16) | (p[3] << 8) | p[4],
        tg: (p[9] << 16) | (p[10] << 8) | p[11],
        slot: p[12],
        call: p.subarray(14).toString('utf8').split('\0')[0],
      };
      if (ch.cur && (!ch.cur.src || ch.cur.src === ch.pendingMeta.src)) Object.assign(ch.cur, who(ch.pendingMeta));
      return;
    }
    if (type === 0) {
      if (p.length === 320) addAudio(ch, Buffer.from(p));
      if (!keyup && ch.cur) endTx(ch);
    }
  });
  sock.on('error', (e) => { log(`USRP socket ${port}: ${e.message}`); process.exit(1); });
  sock.bind(port, '127.0.0.1', () => log(`listening for USRP on 127.0.0.1:${port}${ch.k ? ` (${ch.name})` : ''}`));
}

for (const ch of channels) {
  if (!ch.k && DISCONNECTED && configured) {
    log('disconnected by the owner: not linking to any room');
    if (!ch.isM17) listenUsrp(ch); // keeps the port; DVSwitch is stopped so nothing arrives
  } else if (ch.isM17) {
    const opts = ch.k ? { ...ch.spec.m17, call: SETTINGS.call, reflector: ch.spec.m17.reflector || ch.spec.m17.host } : CFG.m17;
    if (!opts.call) log('M17 needs a call sign: open Settings');
    else startM17For(ch, opts);
  } else {
    listenUsrp(ch);
  }
}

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

const rooms = roomLists({ mmdvmDir: process.env.HAMVCR_MMDVM_DIR || '/var/lib/mmdvm', cacheDir: CFG.dataDir });
let settingsHandler = null;
let tuneHandler = null;
let airHandler = null;
let talkHandler = null;
const talk = new TalkOut({ log, port: +(process.env.HAMVCR_TALK_PORT || 40002) }); // tests point it elsewhere
const talkNow = () => talkCheck({
  cfg: SETTINGS, configured, disconnected: DISCONNECTED, vocoder, down: main.down, tuning: !!(TUNE && +TUNE.until > Date.now()),
  receiving: main.cur && Date.now() - main.cur.last < 1500 ? main.cur.call || 'Someone' : '',
});
air = new AirOut({ dataDir: CFG.dataDir, log }); // at start-up, so a restart keeps playing on the radio
const handler = async (req, res) => {
  // Like allstarVCR: only answer on this computer's local-network addresses, so recordings and live
  // audio aren't on the internet when the box has a public address (VPS, 44Net), unless Settings allow it.
  // A phone on the home Wi-Fi often comes in over IPv6 with global addresses at both ends: same subnet = home.
  if (!SETTINGS.allowPublic && !isLan(req.socket.localAddress) && !sameLink(req.socket.localAddress, req.socket.remoteAddress)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('hamVCR only answers on your local network. To open it from outside, tick "Allow access from outside my local network" in hamVCR Settings.\n');
  }
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  settingsHandler ||= settingsApi({ configFile: CONFIG_FILE, dataDir: CFG.dataDir, json });
  airHandler ||= airApi({ air, tokenFile: process.env.HAMVCR_API_TOKEN || '/etc/hamvcr/api-token', json });
  tuneHandler ||= tuneApi({ configFile: CONFIG_FILE, dataDir: CFG.dataDir, tokenFile: process.env.HAMVCR_API_TOKEN || '/etc/hamvcr/api-token', json });
  talkHandler ||= talkApi({ talk, session: sessionOf, fromHome, check: talkNow, json });
  try {
    if (await talkHandler(req, res, p)) return;
    if (await tuneHandler(req, res, p)) return;
    if (await airHandler(req, res, p)) return;
    if (await settingsHandler(req, res, p)) return;
  } catch (e) {
    log('settings: ' + e.message);
    if (!res.headersSent) json(res, { error: 'Could not save: ' + e.message }, 500);
    return;
  }
  if (p === '/api/rooms') {
    // What each mode can connect to (public lists, no settings needed): the Rooms page and Settings' Browse.
    const list = url.searchParams.get('list');
    if (!list) return json(res, { lists: LISTS });
    try { return json(res, await rooms(list)); } catch (e) { return json(res, { error: e.message }, LISTS[list] ? 502 : 400); }
  }
  if (p === '/rooms') return serveFile(req, res, path.join(HERE, 'public', 'rooms.html'));
  if (p === '/api/status') {
    // net / onAir / lastHeard / listeners: stream 1, as before (allstarVCR's Digital voice card reads them).
    const onAir = (ch) => (ch.cur ? { call: ch.cur.call, name: ch.cur.name, tg: ch.cur.tg, start: ch.cur.start } : null);
    return json(res, {
      net: networkInfo(), tune: TUNE && +TUNE.until > Date.now() ? { label: TUNE.label, mode: TUNE.mode, until: TUNE.until } : null, companions: companions(), air: air?.enabled || false,
      talk: talkOffered(SETTINGS) ? { ...talkNow(), keyed: talk.keyed } : null,
      onAir: onAir(main), lastHeard: main.lastHeard, listeners: main.live.size, now: Date.now(),
      streams: channels.map((ch) => ({ k: ch.k, name: ch.name, net: networkInfo(ch), onAir: onAir(ch), lastHeard: ch.lastHeard, listeners: ch.live.size })),
    });
  }
  if (p === '/api/recordings') {
    const day = url.searchParams.get('day') || new Date().toISOString().slice(0, 10);
    const q = (url.searchParams.get('q') || '').trim().toUpperCase();
    let list = index.filter((r) => new Date(r.start).toISOString().slice(0, 10) === day);
    const st = url.searchParams.get('stream');
    if (st !== null && st !== '') list = list.filter((r) => (r.stream || 0) === +st);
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
    for (const ch of channels) if (ch.cur) res.write(`event: talk\ndata: ${JSON.stringify(talkEvent(ch))}\n\n`);
    req.on('close', () => sse.delete(res));
    return;
  }
  if (p === '/api/live') {
    const ch = chan(url.searchParams.get('stream') || 0);
    if (!ch) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Sample-Rate': '8000' });
    ch.live.add(res);
    req.on('close', () => ch.live.delete(res));
    return;
  }
  if (p.startsWith('/rec/')) {
    const rel = decodeURIComponent(p.slice(5));
    if (rel.includes('..')) { res.writeHead(400); return res.end(); }
    return serveFile(req, res, path.join(REC_DIR, rel), 'public, max-age=86400');
  }
  const file = path.join(HERE, 'public', p === '/' ? 'index.html' : p === '/settings' ? 'settings.html' : p);
  if (!file.startsWith(path.join(HERE, 'public'))) { res.writeHead(400); return res.end(); }
  return serveFile(req, res, file);
};
const server = http.createServer(handler);
server.listen(CFG.httpPort, () => log(`dashboard on http://0.0.0.0:${CFG.httpPort}/ (encoder: ${ENCODER})`));
// The same dashboard over https (self-signed), on the next port: browsers only give a page the
// microphone (Talk) on a secure page. The certificate is made once, in the data folder.
const HTTPS_PORT = +(process.env.HAMVCR_HTTPS_PORT || SETTINGS.httpsPort || CFG.httpPort + 1);
try {
  const tls = selfSigned(path.join(CFG.dataDir, 'tls'));
  if (tls) {
    https.createServer(tls, handler).on('error', (e) => log(`https on ${HTTPS_PORT}: ${e.message}`))
      .listen(HTTPS_PORT, () => log(`dashboard also on https://0.0.0.0:${HTTPS_PORT}/ (for Talk)`));
  }
} catch (e) { log(`no https: ${e.message}`); }

/** key + cert for https, made with openssl the first time (10 years, this computer's names and addresses). */
function selfSigned(dir) {
  const key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem');
  if (!fs.existsSync(key) || !fs.existsSync(cert)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const names = new Set(['DNS:localhost', `DNS:${os.hostname()}`, `DNS:${os.hostname()}.local`, 'IP:127.0.0.1']);
    for (const list of Object.values(os.networkInterfaces())) for (const i of list || []) if (!i.internal && (i.family === 'IPv4' || i.family === 4)) names.add(`IP:${i.address}`);
    try {
      execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '3650',
        '-subj', `/CN=hamVCR ${os.hostname()}`, '-addext', `subjectAltName=${[...names].join(',')}`, '-keyout', key, '-out', cert], { stdio: 'ignore' });
      fs.chmodSync(key, 0o600);
    } catch (e) { log(`no https: openssl could not make a certificate (${e.message})`); return null; }
  }
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

setInterval(() => send('status', { net: networkInfo(), listeners: main.live.size, streams: channels.map((ch) => ({ k: ch.k, name: ch.name, net: networkInfo(ch), listeners: ch.live.size })) }), 15000);
setInterval(() => { for (const res of sse) res.write(': ping\n\n'); }, 20000);

function log(m) { console.log(new Date().toISOString(), m); }
loadIds();

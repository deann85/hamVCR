#!/usr/bin/env node
// hamvcr-apply (installed as /usr/sbin/hamvcr-apply): turns /etc/hamvcr/hamvcr.json into DVSwitch settings and (re)starts the right
// services. Runs as root, started by hamvcr-apply.path when the Settings page asks for it
// (it touches /var/lib/hamvcr/apply.request), or by hand: `hamvcr-apply`.
//   --render-only   write the .ini files but do not touch services (Docker uses this)
//   --print         show what would change, write nothing
// Every value is checked before it goes into an .ini file; a bad value stops the whole apply.

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { ensureIpv4 } from './ipv4pref.mjs';
import { extraStreams, validateStreams, renderStream, streamUnits, ALL_STREAM_UNITS, DVS_DIR, DVS_LOG } from './streams.mjs';

const CONFIG = process.env.HAMVCR_CONFIG || '/etc/hamvcr/hamvcr.json';
const RESULT = (process.env.HAMVCR_DATA || '/var/lib/hamvcr') + '/apply.result';
const TUNE = (process.env.HAMVCR_DATA || '/var/lib/hamvcr') + '/tune.json';
const args = new Set(process.argv.slice(2));
const RENDER_ONLY = args.has('--render-only');
const DRY = args.has('--print');

const ROOT = process.env.HAMVCR_DVS_ROOT || ''; // tests point this at a copy of /opt
const F = {
  mmdvm: ROOT + '/opt/MMDVM_Bridge/MMDVM_Bridge.ini',
  dvswitch: ROOT + '/opt/MMDVM_Bridge/DVSwitch.ini',
  ab: ROOT + '/opt/Analog_Bridge/Analog_Bridge.ini',
  ysf: ROOT + '/opt/YSFGateway/YSFGateway.ini',
  p25: ROOT + '/opt/P25Gateway/P25Gateway.ini',
  nxdn: ROOT + '/opt/NXDNGateway/NXDNGateway.ini',
  irc: ROOT + '/etc/ircddbgateway', // D-STAR gateway (ircDDBGateway): plain key=value, no sections
};
// Analog_Bridge's AMBE_AUDIO ports must mirror DVSwitch.ini for the chosen mode.
const PORTS = { DMR: [31103, 31100], YSF: [35103, 35100], P25: [34103, 34100], NXDN: [33103, 33100], DSTAR: [32103, 32100] };
const AMBE = { DMR: 'DMR', YSF: 'YSFN', P25: 'P25', NXDN: 'NXDN', DSTAR: 'DSTAR' };
const GATEWAY = { YSF: 'ysfgateway', P25: 'p25gateway', NXDN: 'nxdngateway', DSTAR: 'ircddbgatewayd' };
// D-STAR reflectors: REF (DPlus), XRF (DExtra), DCS, XLX; three digits, then the module letter.
export const DSTAR_RE = /^(REF|XRF|DCS|XLX)\d{3}$/;

class Bad extends Error {}
function need(ok, msg) { if (!ok) throw new Bad(msg); }
const isHost = (s) => typeof s === 'string' && /^[A-Za-z0-9]([A-Za-z0-9.-]{0,252})$/.test(s);
const isInt = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;
const plain = (s, max) => typeof s === 'string' && s.length <= max && !/[\r\n\0]/.test(s);

export const DSTAR_NEEDS_STICK = 'D-STAR needs a USB AMBE stick (ThumbDV, DVstick 30, DV3000U) or an AMBEserver for now: the built-in decoder makes D-STAR sound robotic';

export function validate(c) {
  need(/^[A-Z0-9]{3,8}$/.test(c.call || ''), 'Call sign: 3 to 8 letters and numbers');
  need(['dvswitch', 'm17'].includes(c.source), 'Source must be dvswitch or m17');
  if (c.source === 'm17') {
    const m = c.m17 || {};
    need(isHost(m.host), 'M17 reflector address');
    need(isInt(+m.port, 1, 65535), 'M17 port');
    need(/^[A-Z]$/.test(m.module || ''), 'M17 module: one letter A-Z');
    return;
  }
  need(['DMR', 'YSF', 'P25', 'NXDN', 'DSTAR'].includes(c.mode), 'Mode must be DMR, YSF, P25, NXDN or DSTAR');
  need(isInt(c.dmrId, 1000000, 9999999), 'DMR ID: 7 digits (get one free at radioid.net)');
  need(c.ssid === undefined || c.ssid === null || c.ssid === '' || isInt(+c.ssid, 1, 99), 'Hotspot SSID: 1-99 or empty');
  need(plain(c.location || '', 40) && plain(c.description || '', 40), 'Location/description: one line, 40 characters');
  if (c.mode === 'DMR') {
    const d = c.dmr || {};
    need(isHost(d.server), 'DMR server address');
    need(isInt(+d.port, 1, 65535), 'DMR server port');
    need(plain(d.password || '', 64), 'DMR password: one line');
    need(Array.isArray(d.talkgroups) && d.talkgroups.length <= 30 && d.talkgroups.every((t) => isInt(+t, 1, 99999999)), 'Talkgroups: numbers, up to 30');
  }
  if (c.mode === 'YSF') need(/^[A-Za-z0-9][A-Za-z0-9 _.\-]{0,15}$/.test(c.ysf?.reflector || ''), 'YSF room name, e.g. US-America-Link');
  if (c.mode === 'P25') need(isInt(+c.p25?.reflector, 1, 65535), 'P25 reflector number');
  if (c.mode === 'NXDN') need(isInt(+c.nxdn?.reflector, 1, 65535), 'NXDN reflector number');
  if (c.mode === 'DSTAR') {
    need(DSTAR_RE.test(c.dstar?.reflector || ''), 'D-STAR reflector, e.g. REF001, XRF757, DCS001 or XLX307');
    need(/^[A-Z]$/.test(c.dstar?.module || ''), 'D-STAR module: one letter A-Z');
    // D-STAR uses the older AMBE (2400 bit/s). Analog_Bridge's built-in decoder technically decodes it,
    // but it sounds robotic, and md380-emu only knows AMBE+2: until the software sound gets better,
    // D-STAR needs a real AMBE chip (a USB stick here, or one on another computer via AMBEserver).
    need(['stick', 'ambeserver'].includes(c.decoder?.type), DSTAR_NEEDS_STICK);
    need(c.call.length <= 7, 'D-STAR call signs are at most 7 characters');
  }
  const dec = c.decoder || { type: 'software' };
  need(['software', 'stick', 'ambeserver', 'md380'].includes(dec.type), 'Decoder type');
  if (dec.type === 'stick') {
    need(/^\/dev\/[A-Za-z0-9_\/.\-]+$/.test(dec.device || ''), 'USB stick device, e.g. /dev/ttyUSB0');
    need(isInt(+dec.baud || 460800, 9600, 3000000), 'USB stick baud rate');
  }
  if (dec.type === 'ambeserver') { need(isHost(dec.host), 'AMBEserver address'); need(isInt(+dec.port, 1, 65535), 'AMBEserver port'); }
  if (dec.type === 'md380') need(c.mode !== 'P25', 'md380-emu decodes AMBE only (not P25); pick software for P25');
}

/**
 * A tune (recorder/tune.mjs, <data>/tune.json) over the owner's settings: for a scheduled net,
 * follow another talkgroup / room / reflector / M17 module until `until`. Everything else (call,
 * DMR ID, server, password, decoder) stays the owner's. Returns the settings to apply.
 */
export const TUNE_MODES = ['DMR', 'YSF', 'P25', 'NXDN', 'DSTAR', 'M17'];
export function withTune(c, t, now = Date.now()) {
  if (!t || !(+t.until > now) || !TUNE_MODES.includes(t.mode)) return c;
  c = { ...c, disconnected: false }; // a scheduled net connects even when the owner pressed Disconnect
  if (t.mode === 'M17') return { ...c, source: 'm17', m17: { ...(c.m17 || {}), host: t.host, port: +t.port || 17000, module: String(t.module || '').toUpperCase(), reflector: t.reflector || t.host } };
  const out = { ...c, source: 'dvswitch', mode: t.mode };
  if (t.mode === 'DMR') out.dmr = { ...(c.dmr || {}), talkgroups: [+t.tg] };
  if (t.mode === 'YSF') out.ysf = { ...(c.ysf || {}), reflector: String(t.room || '') };
  if (t.mode === 'P25') out.p25 = { ...(c.p25 || {}), reflector: +t.reflector };
  if (t.mode === 'NXDN') out.nxdn = { ...(c.nxdn || {}), reflector: +t.reflector };
  if (t.mode === 'DSTAR') out.dstar = { reflector: String(t.reflector || '').toUpperCase(), module: String(t.module || '').toUpperCase() };
  return out;
}

/**
 * Edit an .ini in place: keeps comments and layout, un-comments "# Key=" lines, adds missing keys.
 * inline: the file allows "key = value ; comment" (DVSwitch's own files). MMDVM-style files do not,
 * so there a ";" is part of the value (passwords can contain one).
 */
export function setIni(text, changes, inline = false) {
  const lines = text.split('\n');
  const esc = (k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const [sec, kv] of Object.entries(changes)) {
    let start = lines.findIndex((l) => l.trim().toLowerCase() === `[${sec}]`.toLowerCase());
    if (start < 0) { lines.push('', `[${sec}]`); start = lines.length - 1; }
    let end = lines.findIndex((l, i) => i > start && /^\s*\[.+\]/.test(l));
    if (end < 0) end = lines.length;
    for (const [key, val] of Object.entries(kv)) {
      const re = new RegExp(`^(\\s*)([#;]\\s*)?${esc(key)}(\\s*=\\s*)` + (inline ? '([^;]*?)(\\s*;.*)?$' : '(.*?)()$'), 'i');
      let hit = -1;
      for (let i = start + 1; i < end; i++) {
        const m = lines[i].match(re);
        if (m && !m[2]) { hit = i; break; } // a live key wins
        if (m && hit < 0) hit = i; // else the first commented-out one
      }
      if (hit >= 0) {
        const m = lines[hit].match(re);
        const head = `${m[1]}${key}${m[3]}${val}`;
        const comment = (m[5] || '').trim();
        const col = comment ? lines[hit].length - m[5].length + (m[5].length - m[5].trimStart().length) : 0;
        lines[hit] = comment ? head + ' '.repeat(Math.max(1, col - head.length)) + comment : head;
      } else {
        let at = end;
        while (at > start + 1 && lines[at - 1].trim() === '') at--;
        lines.splice(at, 0, inline ? `${key} = ${val}` : `${key}=${val}`);
        end++;
      }
    }
  }
  return lines.join('\n');
}

/** Edit a plain key=value file (ircDDBGateway's /etc/ircddbgateway): replaces keys, adds missing ones. */
export function setKv(text, kv) {
  const lines = text.split('\n');
  for (const [key, val] of Object.entries(kv)) {
    const i = lines.findIndex((l) => l.startsWith(key + '='));
    if (i >= 0) lines[i] = `${key}=${val}`;
    else {
      let at = lines.length;
      while (at > 0 && lines[at - 1] === '') at--;
      lines.splice(at, 0, `${key}=${val}`);
    }
  }
  return lines.join('\n');
}

function edit(file, changes, out) {
  const before = fs.readFileSync(file, 'utf8');
  const after = setIni(before, changes, file === F.ab || file === F.dvswitch);
  if (after !== before) out.push({ file, after });
}

function plan(c) {
  const out = [];
  const mode = c.mode;
  const fullId = c.ssid ? c.dmrId * 100 + +c.ssid : c.dmrId;
  const on = (m) => (mode === m ? '1' : '0');
  edit(F.mmdvm, {
    General: { Callsign: c.call, Id: String(fullId) },
    Info: { Location: c.location || '', Description: c.description || 'hamVCR listen-only recorder' },
    DMR: { Enable: on('DMR') },
    'DMR Network': mode === 'DMR'
      ? { Enable: '1', Address: c.dmr.server, Port: String(+c.dmr.port), Password: c.dmr.password || 'passw0rd', Options: `TS2=${c.dmr.talkgroups.map(Number).join(',')};DIAL=0;VOICE=0;TIMER=0` }
      : { Enable: '0' },
    'System Fusion': { Enable: on('YSF') },
    'System Fusion Network': { Enable: on('YSF') },
    P25: { Enable: on('P25') },
    'P25 Network': { Enable: on('P25') },
    NXDN: { Enable: on('NXDN') },
    'NXDN Network': { Enable: on('NXDN') },
    'D-Star': { Enable: on('DSTAR'), Module: 'B' },
    'D-Star Network': mode === 'DSTAR' ? { Enable: '1', GatewayAddress: '127.0.0.1', GatewayPort: '20010', LocalPort: '20011' } : { Enable: '0' },
  }, out);
  const dec = c.decoder || { type: 'software' };
  const [tx, rx] = PORTS[mode];
  const dv3000 = dec.type === 'stick'
    ? { address: dec.device, baud: String(+dec.baud || 460800), serial: 'true' }
    : dec.type === 'ambeserver'
      ? { address: dec.host, rxPort: String(+dec.port), serial: 'false' }
      : { address: '127.0.0.1', rxPort: '2460', serial: 'false' }; // nothing there: software fallback
  edit(F.ab, {
    GENERAL: { useEmulator: dec.type === 'md380' ? 'true' : 'false', decoderFallBack: 'true', exportMetadata: 'true' },
    // txTg: what Talk sends to on DMR (the one talkgroup; talk.mjs refuses DMR with several)
    AMBE_AUDIO: { txPort: String(tx), rxPort: String(rx), ambeMode: AMBE[mode], gatewayDmrId: String(c.dmrId), ...(mode === 'DMR' && (c.dmr?.talkgroups || []).length === 1 ? { txTg: String(+c.dmr.talkgroups[0]), txTs: '2' } : {}) },
    USRP: { address: '127.0.0.1', txPort: '40001', rxPort: '40002' },
    DV3000: dv3000,
  }, out);
  if (mode === 'YSF' && fs.existsSync(F.ysf)) edit(F.ysf, { General: { Callsign: c.call, Id: String(c.dmrId) }, Network: { Startup: c.ysf.reflector } }, out);
  if (mode === 'P25' && fs.existsSync(F.p25)) edit(F.p25, { General: { Callsign: c.call }, Network: { Startup: String(+c.p25.reflector) } }, out);
  if (mode === 'DSTAR') {
    // Listen-only: one homebrew repeater (MMDVM_Bridge, module B) linked to the reflector at startup.
    // No APRS beacon, no remote control, echo, info or DTMF; ircDDB off (reflectors don't need it).
    const before = fs.readFileSync(F.irc, 'utf8');
    const after = setKv(before, {
      gatewayType: '0', gatewayCallsign: c.call, gatewayAddress: '127.0.0.1', hbAddress: '127.0.0.1', hbPort: '20010',
      repeaterCall1: c.call, repeaterBand1: 'B', repeaterType1: '0', repeaterAddress1: '127.0.0.1', repeaterPort1: '20011',
      reflector1: `${c.dstar.reflector.padEnd(7, ' ')}${c.dstar.module}`, atStartup1: '1', reconnect1: '0',
      ircddbEnabled: '0', aprsEnabled: '0', remoteEnabled: '0', echoEnabled: '0', infoEnabled: '0', dtmfEnabled: '0', dratsEnabled: '0',
      ccsEnabled: '0', dextraEnabled: '1', dcsEnabled: '1', xlxEnabled: '1', dplusEnabled: '1', dplusLogin: c.call.padEnd(8, ' '), language: '0', logEnabled: '0',
    });
    if (after !== before) out.push({ file: F.irc, after });
  }
  if (mode === 'NXDN' && fs.existsSync(F.nxdn)) edit(F.nxdn, { General: { Callsign: c.call }, Network: { Startup: String(+c.nxdn.reflector) } }, out);
  return out;
}

function units(c) {
  const run = new Set();
  if (c.source === 'dvswitch') {
    run.add('mmdvm_bridge').add('analog_bridge');
    if (GATEWAY[c.mode]) run.add(GATEWAY[c.mode]);
    if (c.decoder?.type === 'md380') run.add('md380-emu');
  }
  const all = ['mmdvm_bridge', 'analog_bridge', 'ysfgateway', 'p25gateway', 'nxdngateway', 'ircddbgatewayd', 'md380-emu'];
  return { start: [...run], stop: all.filter((u) => !run.has(u)) };
}

function systemctl(...a) {
  try { execFileSync('systemctl', a, { stdio: 'ignore' }); return true; } catch { return false; }
}
/** systemctl is-active / is-enabled for many units in one call: one answer per unit, in order. */
function states(verb, units) {
  let out = '';
  try { out = execFileSync('systemctl', [verb, ...units], { encoding: 'utf8' }); } catch (e) { out = String(e.stdout || ''); }
  const lines = out.split('\n');
  return units.map((_, i) => (lines[i] || '').trim());
}
const enabled = (u) => { try { return execFileSync('systemctl', ['is-enabled', u + '.service'], { encoding: 'utf8' }).trim() === 'enabled'; } catch { return false; } };
const installed = (u) => { try { execFileSync('systemctl', ['cat', u + '.service'], { stdio: 'ignore' }); return true; } catch { return false; } };

let streamsResult = null; // what applyStreams() did, added to every report
function report(r) {
  if (streamsResult) {
    r = { ...r, streams: streamsResult.streams };
    if (streamsResult.message) r.message = `${r.message}. ${streamsResult.message}`;
  }
  if (DRY) { console.log(JSON.stringify(r, null, 2)); return; }
  try { fs.writeFileSync(RESULT, JSON.stringify({ ...r, at: Date.now() })); } catch { /* no data dir */ }
  console.log(r.ok ? `applied: ${r.message}` : `NOT applied: ${r.message}`);
}

/** The stock DVSwitch files (as installed, before hamVCR's edits for the main stream). */
function stockFiles() {
  const rd = (f) => { try { return fs.readFileSync(fs.existsSync(f + '.hamvcr-orig') ? f + '.hamvcr-orig' : f, 'utf8'); } catch { return null; } };
  return { mmdvm: rd(F.mmdvm), dvswitch: rd(F.dvswitch), ab: rd(F.ab), ysf: rd(F.ysf), p25: rd(F.p25), nxdn: rd(F.nxdn) };
}

/**
 * Extra streams (streams.mjs): write each one's files to DVS_DIR/k and run its template units; stop
 * the units of streams that are gone. Uses the owner's settings, never a scheduled tune (that moves
 * the main stream only). Returns { message, streams: [{ k, mode, ok, message }] }.
 */
export function applyStreams(home) {
  const want = home.call ? extraStreams(home) : [];
  try { validateStreams(home); } catch (e) {
    if (!(e instanceof Error)) throw e;
    // Bad extra streams never stop the main one: leave them as they were and say why.
    return { message: `Extra streams not changed: ${e.message}`, streams: [] };
  }
  const out = [];
  const run = new Set();
  const restart = new Set();
  const stock = stockFiles();
  const dvs = want.some((s) => s.mode !== 'M17');
  if (dvs && (!stock.mmdvm || !stock.ab || !stock.dvswitch)) {
    return { message: 'Extra streams need DVSwitch (MMDVM_Bridge and Analog_Bridge): run  sudo hamvcr-setup dvswitch', streams: want.map((s) => ({ k: s.k, mode: s.mode, ok: s.mode === 'M17' })) };
  }
  for (const s of want) {
    if (s.mode === 'M17') { out.push({ k: s.k, mode: s.mode, ok: true }); continue; }
    const need = { YSF: 'ysf', P25: 'p25', NXDN: 'nxdn' }[s.mode];
    if (need && !stock[need]) { out.push({ k: s.k, mode: s.mode, ok: false, message: `${s.mode} gateway is not installed` }); continue; }
    const { files } = renderStream(home, s, stock);
    const dir = `${DVS_DIR}/${s.k}`;
    const logDir = `${DVS_LOG}/${s.k}`;
    let changed = false;
    if (!DRY) {
      fs.mkdirSync(dir, { recursive: true });
      fs.mkdirSync(logDir, { recursive: true });
      // The streams' programs run as hamvcr and write their logs; the recorder reads them. umask can make
      // new folders 0750 root, which hamvcr can't pass through: set the modes outright.
      for (const d of [DVS_DIR, dir, DVS_LOG, logDir]) fs.chmodSync(d, 0o755);
      try { execFileSync('chown', ['hamvcr:hamvcr', logDir]); } catch { /* no hamvcr user (tests) */ }
      for (const [name, text] of Object.entries(files)) {
        const f = `${dir}/${name}`;
        let before = null;
        try { before = fs.readFileSync(f, 'utf8'); } catch { /* new */ }
        if (before === text) continue;
        fs.writeFileSync(f + '.tmp', text, { mode: 0o640 }); // the DMR password is in MMDVM_Bridge.ini
        try { execFileSync('chown', ['root:hamvcr', f + '.tmp']); } catch { /* tests */ }
        fs.renameSync(f + '.tmp', f);
        changed = true;
      }
    }
    for (const u of streamUnits(s)) { run.add(u); if (changed) restart.add(u); }
    out.push({ k: s.k, mode: s.mode, ok: true });
  }
  if (!DRY && !RENDER_ONLY) {
    // One systemctl call for all 15 possible units (each call costs time on a Raspberry Pi).
    const svc = ALL_STREAM_UNITS.map((u) => u + '.service');
    const isOn = new Map(states('is-enabled', svc).map((v, i) => [ALL_STREAM_UNITS[i], v === 'enabled']));
    const isUp = new Map(states('is-active', svc).map((v, i) => [ALL_STREAM_UNITS[i], v === 'active']));
    const enabled = (u) => isOn.get(u);
    const active = (u) => isUp.get(u);
    const stop = ALL_STREAM_UNITS.filter((u) => !run.has(u) && (enabled(u) || active(u)));
    if (stop.length) { systemctl('disable', ...stop.map((u) => u + '.service')); systemctl('stop', '--no-block', ...stop.map((u) => u + '.service')); }
    const start = [...run];
    const off = start.filter((u) => !enabled(u));
    if (off.length) systemctl('enable', ...off.map((u) => u + '.service'));
    const kick = start.filter((u) => restart.has(u) || !active(u));
    if (kick.length) systemctl('restart', '--no-block', ...kick.map((u) => u + '.service'));
  }
  const n = out.filter((s) => s.ok).length;
  return { message: want.length ? `${n} extra stream${n === 1 ? '' : 's'} running` : '', streams: out };
}

function main() {
  // a request that arrives while we work re-triggers the path unit, so clear it first
  if (!DRY) { try { fs.unlinkSync((process.env.HAMVCR_DATA || '/var/lib/hamvcr') + '/apply.request'); } catch { /* none */ } }
  let c;
  try { c = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch (e) { return report({ ok: false, message: `cannot read ${CONFIG}: ${e.message}` }); }
  let tune = null;
  try { tune = JSON.parse(fs.readFileSync(TUNE, 'utf8')); } catch { /* none */ }
  const home = c;
  try { streamsResult = applyStreams(home); } catch (e) { streamsResult = { message: `Extra streams failed: ${e.message}`, streams: [] }; }
  c = withTune(c, tune);
  const tuneId = c !== home ? String(tune.id || '') : '';
  // Disconnect (dashboard / Rooms page): leave the room. The network programs of the main stream stop;
  // the room stays in the settings, and Listen / Reconnect brings it back. Extra streams are left alone.
  if (c.disconnected === true && !tuneId) {
    if (DRY) return report({ ok: true, disconnected: true, message: 'dry run: disconnected', units: units({ source: 'none' }) });
    if (!RENDER_ONLY) {
      const stop = units({ source: 'none' }).stop.filter(installed);
      const off = stop.filter(enabled);
      if (off.length) systemctl('disable', ...off);
      if (stop.length) systemctl('stop', '--no-block', ...stop);
      systemctl('restart', '--no-block', 'hamvcr');
    }
    return report({ ok: true, disconnected: true, message: 'Disconnected: not linked to any room. Press Reconnect, or Listen on the Rooms page, to link again' });
  }
  try { validate(c); } catch (e) {
    if (!(e instanceof Bad)) throw e;
    if (!tuneId) {
      // Set up before D-STAR needed a stick: don't leave the robotic-sounding D-STAR running.
      if (e.message === DSTAR_NEEDS_STICK && home.source === 'dvswitch' && home.mode === 'DSTAR' && !DRY && !RENDER_ONLY) {
        const stop = units({ source: 'none' }).stop.filter(installed);
        const off = stop.filter(enabled);
        if (off.length) systemctl('disable', ...off);
        if (stop.length) systemctl('stop', '--no-block', ...stop);
        return report({ ok: false, message: `D-STAR is switched off: ${e.message}. Plug a stick in and pick it under Voice decoder, or choose another mode.` });
      }
      return report({ ok: false, message: e.message });
    }
    // A scheduled tune that doesn't fit these settings (e.g. DMR on an M17-only box): stay on the owner's.
    report({ ok: false, tune: tuneId, message: `Could not tune: ${e.message}` });
    return;
  }
  let changes = [];
  if (c.source === 'dvswitch') {
    if (!fs.existsSync(F.mmdvm) || !fs.existsSync(F.ab)) return report({ ok: false, message: 'DVSwitch is not installed (MMDVM_Bridge / Analog_Bridge missing). Run the installer with DMR/YSF/P25/NXDN, or pick M17.' });
    if (c.mode === 'DSTAR' && !fs.existsSync(F.irc)) return report({ ok: false, ...(tuneId ? { tune: tuneId } : {}), message: 'D-STAR needs the ircDDBGateway package: run  sudo hamvcr-setup dvswitch  (or reinstall hamVCR from allstarVCR Add-ons).' });
    changes = plan(c);
  }
  if (DRY) return report({ ok: true, message: 'dry run', files: changes.map((x) => x.file), units: units(c) });
  for (const { file, after } of changes) {
    if (!fs.existsSync(file + '.hamvcr-orig')) fs.copyFileSync(file, file + '.hamvcr-orig'); // first edit: keep the stock file
    fs.writeFileSync(file + '.tmp', after);
    fs.renameSync(file + '.tmp', file);
  }
  const u = units(c);
  // DVSwitch only starts after its internet check; on a network whose IPv6 goes nowhere that check
  // hangs. Prefer IPv4 there (only changes /etc/gai.conf when IPv6 fails and IPv4 works).
  const v4 = c.source === 'dvswitch' && !RENDER_ONLY ? ensureIpv4() : null;
  if (!RENDER_ONLY) {
    // --no-block: queue the stops and restarts and answer now. A program slow to stop (systemd waits
    // up to 90 s each) used to hold the answer back, and the Settings page waited forever.
    // enable/disable reload systemd, about 11 s each on a Raspberry Pi: only change what differs, in one call.
    const stop = u.stop.filter(installed);
    const start = u.start.filter(installed);
    const off = stop.filter(enabled);
    const on = start.filter((s) => !enabled(s));
    if (off.length) systemctl('disable', ...off);
    if (on.length) systemctl('enable', ...on);
    if (stop.length) systemctl('stop', '--no-block', ...stop);
    if (start.length) systemctl('restart', '--no-block', ...start);
    systemctl('restart', '--no-block', 'hamvcr');
  }
  const what = c.source === 'm17' ? `M17 ${c.m17.reflector || c.m17.host} module ${c.m17.module}` : `${c.mode === 'DSTAR' ? `D-STAR ${c.dstar.reflector} ${c.dstar.module}` : c.mode} via DVSwitch, ${c.decoder?.type || 'software'} decoder`;
  const note = v4?.action === 'set' ? `; ${v4.message}` : '';
  report({ ok: true, ...(tuneId ? { tune: tuneId } : {}), message: `${tuneId ? `Tuned for ${tune.label || 'a schedule'}: ` : ''}${what}; ${changes.length} file(s) updated${note}`, files: changes.map((x) => x.file), units: u, ...(v4 ? { ipv4: v4.action } : {}) });
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('hamvcr-apply')) {
  try { main(); } catch (e) {
    // Anything unexpected still gets an answer to the Settings page (and a nonzero exit for the journal).
    report({ ok: false, message: `applying failed: ${e.message}` });
    process.exitCode = 1;
  }
}

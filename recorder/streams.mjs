// hamVCR extra streams: record up to MAX_EXTRA more rooms at the same time as the main one.
//
// The main stream is the one Settings, the Rooms page and schedules control (DVSwitch's own
// services, /opt/... files, USRP on 40001). Each extra stream k (1..3) is a second, third and fourth
// copy of the DVSwitch chain: MMDVM_Bridge + Analog_Bridge (+ the mode's gateway), started by the
// hamvcr-dvs-*@k template units from their own files in DVS_DIR/k, with every port moved up by
// k*100 so nothing clashes, sending its audio to the recorder on USRP port 40001 + k*100.
// M17 needs no DVSwitch: an extra M17 stream is one more reflector client inside the recorder.
//
// Extra streams use the built-in software decoder: a USB AMBE stick can only serve one program,
// and it stays with the main stream. That also means no D-STAR on extra streams (see validate()).

import { setIni } from './apply.mjs';

export const MAX_EXTRA = 3;
export const EXTRA_MODES = ['DMR', 'YSF', 'P25', 'NXDN', 'M17'];
export const DVS_DIR = process.env.HAMVCR_DVS_DIR || '/etc/hamvcr-dvs'; // root-owned: root's programs read these
export const DVS_LOG = process.env.HAMVCR_DVS_LOG || '/var/log/hamvcr-dvs';
const GATEWAY = { YSF: 'ysf', P25: 'p25', NXDN: 'nxdn' };

/** The recorder's USRP port for a stream: 40001 for the main one, 40101, 40201, 40301 for extras. */
export const usrpPort = (k) => 40001 + 100 * k;
const shift = (port, k) => String(+port + 100 * k);

const isHost = (s) => typeof s === 'string' && /^[A-Za-z0-9]([A-Za-z0-9.-]{0,252})$/.test(s);
const isInt = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;
class Bad extends Error {}
const need = (ok, msg) => { if (!ok) throw new Bad(msg); };

/** The extra streams that are switched on, numbered 1..3 in the order they are listed. */
export function extraStreams(c) {
  return (Array.isArray(c?.streams) ? c.streams : []).slice(0, MAX_EXTRA).map((s, i) => ({ ...s, k: i + 1 })).filter((s) => s && s.enabled !== false);
}

/** BrandMeister & co. need a different ID per connection: the main stream's ID + a hotspot number. */
export function dmrIdFor(c, s) {
  const ssid = +s.ssid || 90 + s.k; // 91, 92, 93 unless the stream says otherwise
  return c.dmrId * 100 + ssid;
}

const label = (s) => `Stream ${s.k + 1}`;

/** Checks the extra streams against the main settings (call, DMR ID, DMR server come from there). */
export function validateStreams(c) {
  const list = Array.isArray(c.streams) ? c.streams : [];
  need(list.length <= MAX_EXTRA, `At most ${MAX_EXTRA} extra streams (${MAX_EXTRA + 1} in all)`);
  const ssids = new Set([c.ssid ? +c.ssid : 0]);
  for (const s of extraStreams(c)) {
    const L = label(s);
    need(EXTRA_MODES.includes(s.mode), `${L}: mode must be DMR, Fusion (YSF), P25, NXDN or M17 (D-STAR needs the AMBE stick, which stays with stream 1)`);
    need(s.name === undefined || (typeof s.name === 'string' && s.name.length <= 40 && !/[\r\n\0<>]/.test(s.name)), `${L}: name, one line of up to 40 characters`);
    if (s.mode === 'M17') {
      const m = s.m17 || {};
      need(isHost(m.host), `${L}: M17 reflector address`);
      need(isInt(+m.port || 17000, 1, 65535), `${L}: M17 port`);
      need(/^[A-Z]$/.test(m.module || ''), `${L}: M17 module, one letter A-Z`);
      continue;
    }
    need(isInt(c.dmrId, 1000000, 9999999), `${L}: needs the DMR ID in Settings (DVSwitch uses it for every mode)`);
    if (s.mode === 'DMR') {
      need(isHost(c.dmr?.server), `${L}: set up DMR for stream 1 first (server and password are shared)`);
      need(Array.isArray(s.dmr?.talkgroups) && s.dmr.talkgroups.length >= 1 && s.dmr.talkgroups.length <= 30 && s.dmr.talkgroups.every((t) => isInt(+t, 1, 99999999)), `${L}: talkgroups, numbers, up to 30`);
      need(s.ssid === undefined || s.ssid === '' || isInt(+s.ssid, 1, 99), `${L}: hotspot number 1-99`);
      const id = dmrIdFor(c, s) % 100;
      need(!ssids.has(id), `${L}: hotspot number ${id} is already used by another stream; each DMR connection needs its own`);
      ssids.add(id);
    }
    if (s.mode === 'YSF') need(/^[A-Za-z0-9][A-Za-z0-9 _.\-]{0,15}$/.test(s.ysf?.reflector || ''), `${L}: Fusion room name, e.g. US-America-Link`);
    if (s.mode === 'P25') need(isInt(+s.p25?.reflector, 1, 65535), `${L}: P25 reflector number`);
    if (s.mode === 'NXDN') need(isInt(+s.nxdn?.reflector, 1, 65535), `${L}: NXDN reflector number`);
  }
}

/** Every *port key in DVSwitch.ini (all sections), moved up by k*100. Keeps comments and layout. */
export function shiftDvswitchIni(text, k, logDir) {
  return text.split('\n').map((line) => {
    const m = line.match(/^(\s*)(txPort|rxPort|RemotePort|txWidePort|quantarPort)(\s*=\s*)(\d+)(.*)$/i);
    if (m) return `${m[1]}${m[2]}${m[3]}${shift(m[4], k)}${m[5]}`;
    const l = line.match(/^(\s*logFilePath\s*=\s*)(\S+)(.*)$/i);
    if (l) return `${l[1]}${logDir}/${l[2].split('/').pop()}${l[3]}`;
    return line;
  }).join('\n');
}

const AB_PORTS = { DMR: [31103, 31100], YSF: [35103, 35100], P25: [34103, 34100], NXDN: [33103, 33100] };
const AMBE = { DMR: 'DMR', YSF: 'YSFN', P25: 'P25', NXDN: 'NXDN' };

/**
 * The files for extra stream s (from the stock DVSwitch files in `stock`), and which gateway it needs.
 * stock: { mmdvm, dvswitch, ab, ysf, p25, nxdn } file texts. Returns { files: {name: text}, gateway }.
 */
export function renderStream(c, s, stock) {
  const k = s.k;
  const logDir = `${DVS_LOG}/${k}`;
  const mode = s.mode;
  const on = (m) => (mode === m ? '1' : '0');
  const files = {};
  files['MMDVM_Bridge.ini'] = setIni(stock.mmdvm, {
    General: { Callsign: c.call, Id: String(mode === 'DMR' ? dmrIdFor(c, s) : c.dmrId) },
    Info: { Location: c.location || '', Description: s.name || c.description || 'hamVCR listen-only recorder' },
    Log: { FilePath: logDir, FileRoot: 'MMDVM_Bridge', DisplayLevel: '0' },
    DMR: { Enable: on('DMR') },
    'DMR Network': mode === 'DMR'
      ? { Enable: '1', Address: c.dmr.server, Port: String(+c.dmr.port || 62031), Local: shift(62032, k), Password: c.dmr.password || 'passw0rd', Options: `TS2=${s.dmr.talkgroups.map(Number).join(',')};DIAL=0;VOICE=0;TIMER=0` }
      : { Enable: '0', Local: shift(62032, k) },
    'System Fusion': { Enable: on('YSF') },
    'System Fusion Network': { Enable: on('YSF'), LocalPort: shift(3200, k), GatewayPort: shift(4200, k) },
    P25: { Enable: on('P25') },
    'P25 Network': { Enable: on('P25'), GatewayPort: shift(42020, k), LocalPort: shift(32010, k) },
    NXDN: { Enable: on('NXDN') },
    'NXDN Network': { Enable: on('NXDN'), LocalPort: shift(14021, k), GatewayPort: shift(14020, k) },
    'D-Star': { Enable: '0' },
    'D-Star Network': { Enable: '0', GatewayPort: shift(20010, k), LocalPort: shift(20011, k) },
  });
  files['DVSwitch.ini'] = shiftDvswitchIni(stock.dvswitch, k, logDir);
  const [tx, rx] = AB_PORTS[mode];
  files['Analog_Bridge.ini'] = setIni(stock.ab.replace(/^(\s*include\s*=\s*).*$/m, '$1dvsm.macro'), {
    GENERAL: { useEmulator: 'false', decoderFallBack: 'true', exportMetadata: 'true', pcmPort: shift(2222, k), logLevel: '2' },
    AMBE_AUDIO: { txPort: shift(tx, k), rxPort: shift(rx, k), ambeMode: AMBE[mode], gatewayDmrId: String(c.dmrId) },
    USRP: { address: '127.0.0.1', txPort: String(usrpPort(k)), rxPort: String(usrpPort(k) + 1) },
    DV3000: { address: '127.0.0.1', rxPort: '2460', serial: 'false' }, // nothing there: software decoder
  }, true);
  files['dvsm.macro'] = '[MACROS]\n'; // no DTMF macros: they would switch the main stream's mode
  if (mode === 'YSF') {
    files['YSFGateway.ini'] = setIni(stock.ysf, {
      General: { Callsign: c.call, Id: String(c.dmrId), RptPort: shift(3200, k), LocalPort: shift(4200, k), Daemon: '0' },
      Log: { FilePath: logDir, FileRoot: 'YSFGateway', DisplayLevel: '0' },
      'aprs.fi': { Enable: '0' },
      Network: { Startup: s.ysf.reflector },
      'YSF Network': { Port: shift(42000, k) },
      'FCS Network': { Port: shift(42001, k) },
      'Mobile GPS': { Enable: '0' },
      'Remote Commands': { Port: shift(6073, k) },
    });
  }
  if (mode === 'P25') {
    files['P25Gateway.ini'] = setIni(stock.p25, {
      General: { Callsign: c.call, RptPort: shift(32010, k), LocalPort: shift(42020, k), Daemon: '0' },
      Log: { FilePath: logDir, FileRoot: 'P25Gateway', DisplayLevel: '0' },
      Voice: { Enabled: '0' }, // spoken link announcements: not wanted on a recording (and no ./Audio here)
      Network: { Port: shift(42010, k), Startup: String(+s.p25.reflector) },
      'Remote Commands': { Port: shift(6074, k) },
    });
  }
  if (mode === 'NXDN') {
    files['NXDNGateway.ini'] = setIni(stock.nxdn, {
      General: { Callsign: c.call, RptPort: shift(14021, k), LocalPort: shift(14020, k), Daemon: '0' },
      Log: { FilePath: logDir, FileRoot: 'NXDNGateway', DisplayLevel: '0' },
      Voice: { Enabled: '0' }, // spoken link announcements: not wanted on a recording (and no ./Audio here)
      'aprs.fi': { Enable: '0' },
      Network: { Port: shift(14050, k), Startup: String(+s.nxdn.reflector) },
      'Mobile GPS': { Enable: '0' },
      'Remote Commands': { Port: shift(6075, k) },
    });
  }
  return { files, gateway: GATEWAY[mode] || null };
}

/** systemd units for extra stream k (template instances), M17 runs inside the recorder. */
export function streamUnits(s) {
  if (s.mode === 'M17') return [];
  const u = [`hamvcr-dvs-mmdvm@${s.k}`, `hamvcr-dvs-ab@${s.k}`];
  const g = GATEWAY[s.mode];
  if (g) u.push(`hamvcr-dvs-${g}gw@${s.k}`);
  return u;
}
export const ALL_STREAM_UNITS = [1, 2, 3].flatMap((k) => ['mmdvm', 'ab', 'ysfgw', 'p25gw', 'nxdngw'].map((n) => `hamvcr-dvs-${n}@${k}`));

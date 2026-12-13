// hamVCR M17 source: joins an M17 reflector module listen-only (LSTN), decodes the Codec 2
// voice with c2dec (from the codec2 package, no AMBE needed), and hands 8 kHz PCM to the recorder.
//
// Reflector protocol (mrefd): UDP, default port 17000.
//   LSTN  magic(4) + our callsign (6 bytes base-40) + module letter   -> ACKN / NACK
//   PING  from reflector every few seconds; we answer PONG + our callsign
//   DISC  to leave
//   "M17 " stream frames, 54 bytes: streamID 4-5, DST 6-11, SRC 12-17, TYPE 18-19, META 20-33,
//         frame number 34-35 (0x8000 = last), payload 36-51 (Codec 2), CRC 52-53.
//   TYPE bits 1-2: 2 = voice 3200 (two 8-byte frames), 3 = voice 1600 + data (one 8-byte frame).

import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import { spawn } from 'node:child_process';

const B40 = ' ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-/.';

export function encodeCall(call) {
  const s = call.toUpperCase().slice(0, 9);
  let v = 0n;
  for (let i = s.length - 1; i >= 0; i--) {
    const k = B40.indexOf(s[i]);
    v = v * 40n + BigInt(k < 0 ? 0 : k);
  }
  const b = Buffer.alloc(6);
  for (let i = 5; i >= 0; i--) { b[i] = Number(v & 0xffn); v >>= 8n; }
  return b;
}

export function decodeCall(buf) {
  let v = 0n;
  for (let i = 0; i < 6; i++) v = (v << 8n) | BigInt(buf[i]);
  if (v === 0xffffffffffffn) return 'ALL';
  if (v >= 262144000000000n) return ''; // reserved range
  let s = '';
  while (v > 0n) { s += B40[Number(v % 40n)]; v /= 40n; }
  return s.trim();
}

/**
 * Start listening. hooks: { audio(buf, meta), end(), log(msg) }.
 * Returns { info() } for the dashboard (reflector, module, link state).
 */
export function startM17(opts, hooks) {
  const call = (opts.call || 'N0CALL').toUpperCase();
  const me = encodeCall(call);
  const module = (opts.module || 'A').toUpperCase().slice(0, 1);
  const port = +opts.port || 17000;
  const state = { reflector: opts.reflector || opts.host, module, link: 'connecting', lastPing: 0, addr: null };
  const sock = dgram.createSocket('udp4');
  const decoders = {}; // mode -> c2dec process
  let stream = null; // { id, src, dst, mode, last }

  function decoder(mode) {
    if (decoders[mode]) return decoders[mode];
    const p = spawn('c2dec', [mode, '-', '-']);
    p.stdout.on('data', (d) => { if (stream) hooks.audio(d, { call: stream.src, mode: 'M17', tg: 0, room: `${state.reflector} ${module}` }); });
    p.on('error', (e) => hooks.log('c2dec: ' + e.message + ' (install the codec2 package)'));
    p.on('close', () => { delete decoders[mode]; });
    decoders[mode] = p;
    return p;
  }

  function send(buf) { if (state.addr) sock.send(buf, port, state.addr); }

  async function connect() {
    try {
      const { address } = await dns.lookup(opts.host, { family: 4 });
      state.addr = address;
      send(Buffer.concat([Buffer.from('LSTN'), me, Buffer.from(module)]));
      state.link = 'connecting';
    } catch (e) {
      hooks.log(`M17: cannot resolve ${opts.host}: ${e.message}`);
      state.link = 'offline';
    }
  }

  function finish() {
    if (!stream) return;
    stream = null;
    // let the decoder flush the last frame before closing the transmission
    setTimeout(() => { if (!stream) hooks.end(); }, 120);
  }

  sock.on('message', (d, rinfo) => {
    if (rinfo.address !== state.addr) return;
    const magic = d.toString('ascii', 0, 4);
    if (magic === 'ACKN') { if (state.link !== 'online') hooks.log(`M17: listening on ${state.reflector} module ${module}`); state.link = 'online'; state.lastPing = Date.now(); return; }
    if (magic === 'NACK') { hooks.log('M17: reflector refused LSTN (NACK)'); state.link = 'refused'; return; }
    if (magic === 'PING') { state.lastPing = Date.now(); state.link = 'online'; send(Buffer.concat([Buffer.from('PONG'), me])); return; }
    if (magic === 'DISC') { state.link = 'offline'; hooks.log('M17: reflector disconnected us'); return; }
    if (magic !== 'M17 ' || d.length < 54) return;
    const id = d.readUInt16BE(4);
    const type = d.readUInt16BE(18);
    const fn = d.readUInt16BE(34);
    const dt = (type >> 1) & 3;
    if (dt !== 2 && dt !== 3) return; // data-only stream
    const mode = dt === 2 ? '3200' : '1600';
    if (!stream || stream.id !== id) {
      if (stream) finish();
      stream = { id, src: decodeCall(d.subarray(12, 18)) || 'UNKNOWN', dst: decodeCall(d.subarray(6, 12)), mode, last: Date.now() };
    }
    stream.last = Date.now();
    const payload = d.subarray(36, 52);
    decoder(mode).stdin.write(mode === '3200' ? payload : payload.subarray(0, 8));
    if (fn & 0x8000) finish();
  });

  sock.on('error', (e) => hooks.log('M17 socket: ' + e.message));
  sock.bind(0, () => connect());

  // keepalive and re-link: reflectors drop clients they have not heard PONG from in ~30 s
  setInterval(() => {
    if (stream && Date.now() - stream.last > 1000) finish();
  }, 250);
  setInterval(() => {
    if (state.link !== 'online' || Date.now() - state.lastPing > 30000) {
      if (state.link === 'online') hooks.log('M17: no PING for 30 s, relinking');
      state.link = state.link === 'refused' ? 'refused' : 'connecting';
      connect();
    }
  }, 10000);

  function stop() {
    send(Buffer.concat([Buffer.from('DISC'), me]));
  }
  process.once('SIGTERM', () => { stop(); setTimeout(() => process.exit(0), 200); });
  process.once('SIGINT', () => { stop(); setTimeout(() => process.exit(0), 200); });

  return {
    info: () => ({ mode: 'M17', network: `${state.reflector} ${module}`, room: `${state.reflector} ${module}`, server: opts.host, talkgroups: [], call, link: state.link === 'online' ? 'online' : state.link === 'connecting' ? 'unknown' : 'offline' }),
  };
}

// hamVCR "on the air": sends what hamVCR hears to a local AllStar node, so the node's radio plays it.
// Off unless a program on this computer turns it on (allstarVCR's "Play on the radio"), with the API
// token. One way only: hamVCR never transmits into the digital network.
//
//   GET  /api/air   { enabled, port, keyed }
//   POST /api/air   { enabled: true|false, port: 1024-65535 }   (Authorization: Bearer <api token>)
//
// Audio goes to 127.0.0.1:<port> as USRP frames (what AllStarLink's chan_usrp takes: 32-byte header,
// then 160 samples of 8 kHz 16-bit PCM). Each transmission keys up, and a frame with keyup 0 unkeys.
// A transmission longer than MAX_SECONDS is cut off (the radio unkeys) until it ends.

import fs from 'node:fs';
import path from 'node:path';
import dgram from 'node:dgram';
import { LiveAgc } from './level.mjs';
import { authed, body } from './tune.mjs';

export const MAX_SECONDS = 180;
const IDLE_MS = 1500; // no audio this long: unkey even if the end never came
const AIR_TARGET = 12000; // about -9 dBFS: comfortable for a radio, room for the limiter

/** One USRP frame: header (big-endian fields, type 0 = voice) and optional PCM. */
export function usrpFrame(seq, keyup, pcm) {
  const h = Buffer.alloc(32);
  h.write('USRP', 0, 'ascii');
  h.writeUInt32BE(seq >>> 0, 4);
  h.writeInt32BE(keyup ? 1 : 0, 12);
  return pcm ? Buffer.concat([h, pcm]) : h;
}

export class AirOut {
  constructor({ dataDir, log = () => {}, send, now = () => Date.now() }) {
    this.file = dataDir ? path.join(dataDir, 'air.json') : null;
    this.log = log;
    this.now = now;
    this.agc = new LiveAgc({ target: AIR_TARGET });
    this.seq = 0;
    this.keyed = false;
    this.cut = false;
    this.lastAudio = 0;
    this.state = { enabled: false, port: 0 };
    try { const s = JSON.parse(fs.readFileSync(this.file, 'utf8')); if (s.enabled && valid(s.port)) this.state = { enabled: true, port: +s.port }; } catch { /* off */ }
    this.sendRaw = send || ((buf, port) => {
      this.sock ||= dgram.createSocket('udp4').on('error', (e) => this.log('air: ' + e.message));
      this.sock.send(buf, port, '127.0.0.1');
    });
    this.timer = setInterval(() => { if (this.keyed && this.now() - this.lastAudio > IDLE_MS) this.end(); }, 500);
    this.timer.unref?.();
  }

  get enabled() { return this.state.enabled; }

  /** A 20 ms frame (320 bytes) heard, with its peak. */
  audio(pcm, pk) {
    if (!this.state.enabled) return;
    const t = this.now();
    this.lastAudio = t;
    if (!this.keyed) { this.keyed = true; this.cut = false; this.start = t; this.agc.reset(); }
    if (this.cut) return;
    if (t - this.start > MAX_SECONDS * 1000) {
      this.cut = true;
      this.unkey();
      this.log(`air: transmission longer than ${MAX_SECONDS} s, radio unkeyed until it ends`);
      return;
    }
    this.sendRaw(usrpFrame(this.seq++, true, this.agc.process(pcm, pk)), this.state.port);
  }

  /** The transmission ended. */
  end() {
    if (!this.keyed) return;
    if (!this.cut) this.unkey();
    this.keyed = false;
    this.cut = false;
  }

  unkey() {
    for (let i = 0; i < 3; i++) this.sendRaw(usrpFrame(this.seq++, false), this.state.port); // UDP: say it more than once
  }

  set({ enabled, port }) {
    if (enabled && !valid(port)) throw Object.assign(new Error('port: 1024-65535'), { status: 400 });
    if (!enabled) this.end();
    this.state = enabled ? { enabled: true, port: +port } : { enabled: false, port: 0 };
    if (this.file) {
      fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.state));
      fs.renameSync(this.file + '.tmp', this.file);
    }
    this.log(enabled ? `air: on, audio to the AllStar node on 127.0.0.1:${port}` : 'air: off');
    return this.view();
  }

  view() { return { ...this.state, keyed: this.keyed && !this.cut }; }
}

function valid(port) { return Number.isInteger(+port) && +port >= 1024 && +port <= 65535; }

/** The /api/air handler; true when it answered. */
export function airApi({ air, tokenFile, json }) {
  return async function handle(req, res, p) {
    if (p !== '/api/air') return false;
    if (!authed(req, tokenFile)) { json(res, { error: 'Not allowed: send the hamVCR API token.' }, 401); return true; }
    if (req.method === 'GET') { json(res, air.view()); return true; }
    if (req.method === 'POST') {
      let b;
      try { b = await body(req); } catch { json(res, { error: 'Bad request' }, 400); return true; }
      try { json(res, air.set({ enabled: b.enabled === true, port: b.port })); } catch (e) { json(res, { error: e.message }, e.status || 400); }
      return true;
    }
    json(res, { error: 'Method not allowed' }, 405);
    return true;
  };
}

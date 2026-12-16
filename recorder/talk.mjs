// hamVCR Talk: the owner transmits into the room from the dashboard (hold to talk), through DVSwitch.
//
// The browser sends its microphone as 8 kHz 16-bit PCM; we pace it out as USRP frames (20 ms each) to
// Analog_Bridge's USRP port (127.0.0.1:40002), which encodes it with the AMBE chip and hands it to
// MMDVM_Bridge (or ircDDBGateway for D-STAR) to send into the room.
//
// Off unless the owner turns it on in Settings, and only with a real AMBE chip (USB stick or AMBEserver)
// in use: DMR, Fusion, NXDN and D-STAR. Not while someone else is talking in the room, at most
// MAX_SECONDS at a time, one talker at a time, signed in to Settings and from the home network.
//
//   GET  /api/talk                 { can, reason, keyed, mine, maxSeconds }
//   POST /api/talk {action}        'start' | 'stop'
//   POST /api/talk/audio           raw s16le 8 kHz mono (application/octet-stream), at most 2 s a request

import dgram from 'node:dgram';
import crypto from 'node:crypto';
import { usrpFrame } from './air.mjs';

export const MAX_SECONDS = 180;
export const TALK_PORT = 40002; // Analog_Bridge [USRP] rxPort (apply.mjs writes it)
const FRAME = 320; // 160 samples
const PREBUFFER = 5 * FRAME; // 100 ms before the first frame goes out: rides over the browser's jitter
const IDLE_MS = 1500; // no audio this long (browser gone): unkey
const MAX_QUEUE = 2 * 8000 * 2; // 2 s

/** Talk is offered only with an AMBE chip (USB stick or AMBEserver), on unless the owner switched it off. */
export const hasAmbe = (cfg) => ['stick', 'ambeserver'].includes(cfg.decoder?.type);
export const talkOffered = (cfg) => hasAmbe(cfg) && cfg.talk?.enabled !== false;

/** Can the owner talk now? { can, reason } (reason: why not, in plain words). */
export function talkCheck({ cfg, configured, disconnected, vocoder, down, receiving, tuning }) {
  const no = (reason) => ({ can: false, reason });
  if (!configured) return no('Set up hamVCR first (Settings).');
  if (cfg.talk?.enabled === false) return no('Talk is switched off in Settings.');
  // Schedules (allstarVCR's Digital voice schedules, /api/tune) only ever listen and record.
  if (tuning) return no('A scheduled recording is using the receiver. Talk comes back when it ends.');
  if (disconnected) return no('Not linked to a room. Reconnect first.');
  if (cfg.source === 'm17') return no("Talking on M17 isn't built yet.");
  if (cfg.mode === 'P25') return no("Talking on P25 isn't built yet.");
  if (!hasAmbe(cfg)) return no('Talking needs an AMBE chip: a USB AMBE stick (ThumbDV, DVstick 30, DV3000U) or an AMBEserver. Pick it under Voice decoder in Settings.');
  if (cfg.mode === 'DMR' && (cfg.dmr?.talkgroups || []).length !== 1) return no('On DMR, talking needs exactly one talkgroup (the one you talk on). Pick one on the Rooms page.');
  if (down) return no('DVSwitch is not running.');
  if (vocoder?.vocoder !== 'hardware') {
    const where = cfg.decoder.type === 'ambeserver' ? `the AMBEserver at ${cfg.decoder.host}:${cfg.decoder.port}` : `the USB stick (${cfg.decoder.device})`;
    return no(vocoder?.vocoder === 'software'
      ? `DVSwitch could not use ${where}${vocoder.note ? ` (${vocoder.note})` : ''}, so talking is off. Check it, then Save & apply in Settings.`
      : `Checking ${where}…`);
  }
  if (receiving) return no(`${receiving} is talking. Wait for them to finish.`);
  return { can: true, reason: '' };
}

export class TalkOut {
  constructor({ port = TALK_PORT, send, log = () => {}, now = () => Date.now(), tick = true } = {}) {
    this.port = port;
    this.log = log;
    this.now = now;
    this.seq = 0;
    this.owner = null;
    this.queue = Buffer.alloc(0);
    this.flowing = false;
    this.sendRaw = send || ((buf) => {
      this.sock ||= dgram.createSocket('udp4').on('error', (e) => this.log('talk: ' + e.message));
      this.sock.send(buf, this.port, '127.0.0.1');
    });
    if (tick) { this.timer = setInterval(() => this.tick(), 20); this.timer.unref?.(); }
  }

  get keyed() { return !!this.owner; }

  /** Key up for `owner` (a session id). Throws when someone else holds it. */
  start(owner) {
    if (this.owner && this.owner !== owner) throw Object.assign(new Error('Someone else is talking from hamVCR right now.'), { status: 409 });
    if (this.owner === owner) return;
    this.owner = owner;
    this.started = this.lastAudio = this.now();
    this.queue = Buffer.alloc(0);
    this.flowing = false;
    this.ending = false;
    this.log('talk: keyed up');
  }

  /** Microphone audio from the owner. */
  audio(owner, pcm) {
    if (this.owner !== owner || this.ending) throw Object.assign(new Error('Not talking: press Talk first.'), { status: 409 });
    if (pcm.length % 2) pcm = pcm.subarray(0, pcm.length - 1);
    this.lastAudio = this.now();
    this.queue = Buffer.concat([this.queue, pcm]);
    if (this.queue.length > MAX_QUEUE) this.queue = this.queue.subarray(this.queue.length - MAX_QUEUE); // fell behind: drop the oldest
  }

  /** Let go: what is queued still goes out, then unkey. */
  stop(owner) {
    if (owner && this.owner !== owner) return;
    if (this.owner) this.ending = true;
  }

  /** Every 20 ms: one frame out while keyed. */
  tick() {
    if (!this.owner) return;
    const t = this.now();
    if (t - this.started > MAX_SECONDS * 1000) { this.log(`talk: longer than ${MAX_SECONDS} s, unkeyed`); return this.unkey(); }
    if (!this.ending && t - this.lastAudio > IDLE_MS) { this.log('talk: no audio from the browser, unkeyed'); return this.unkey(); }
    if (!this.flowing && this.queue.length < PREBUFFER && !this.ending) return;
    this.flowing = true;
    if (this.queue.length >= FRAME) {
      this.sendRaw(usrpFrame(this.seq++, true, this.queue.subarray(0, FRAME)));
      this.queue = this.queue.subarray(FRAME);
    } else if (this.ending) {
      this.unkey();
    } else {
      this.sendRaw(usrpFrame(this.seq++, true, Buffer.alloc(FRAME))); // the browser is late: silence keeps it keyed
    }
  }

  unkey() {
    for (let i = 0; i < 3; i++) this.sendRaw(usrpFrame(this.seq++, false));
    this.owner = null;
    this.ending = false;
    this.queue = Buffer.alloc(0);
    this.log('talk: unkeyed');
  }

  view(owner) { return { keyed: this.keyed, mine: !!owner && this.owner === owner, maxSeconds: MAX_SECONDS }; }
}

/**
 * The /api/talk handler; true when it answered.
 * opts: { talk, session(req) -> id or null, fromHome(req), check() -> {can, reason}, json }
 */
export function talkApi({ talk, session, fromHome, check, json }) {
  const readRaw = (req, max) => new Promise((resolve, reject) => {
    if (+req.headers['content-length'] > max) return reject(Object.assign(new Error('Too much audio at once.'), { status: 413 }));
    const parts = [];
    let n = 0;
    req.on('data', (c) => { n += c.length; if (n > max) { reject(Object.assign(new Error('too big'), { status: 413 })); req.destroy(); } else parts.push(c); });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
  return async function handle(req, res, p) {
    if (p !== '/api/talk' && p !== '/api/talk/audio') return false;
    const who = session(req);
    const id = who ? crypto.createHash('sha256').update(who).digest('hex').slice(0, 16) : null;
    if (req.method === 'GET' && p === '/api/talk') { json(res, { ...check(), ...talk.view(id), signedIn: !!who }); return true; }
    if (req.method !== 'POST') { json(res, { error: 'Method not allowed' }, 405); return true; }
    if (!who) { json(res, { error: 'Sign in (Settings password) to talk.' }, 403); return true; }
    if (!fromHome(req)) { json(res, { error: 'Talking only works from your home network (or your VPN).' }, 403); return true; }
    try {
      if (p === '/api/talk/audio') {
        if (!/^application\/octet-stream/.test(req.headers['content-type'] || '')) { json(res, { error: 'audio only' }, 415); return true; }
        const pcm = await readRaw(req, 2 * 8000 * 2);
        talk.audio(id, pcm);
        res.writeHead(204).end();
        return true;
      }
      if (!/^application\/json/.test(req.headers['content-type'] || '')) { json(res, { error: 'JSON only' }, 415); return true; }
      const b = JSON.parse((await readRaw(req, 1024)).toString('utf8') || '{}');
      if (b.action === 'start') {
        const c = check();
        if (!c.can) { json(res, { error: c.reason }, 409); return true; }
        talk.start(id);
      } else if (b.action === 'stop') talk.stop(id);
      else { json(res, { error: 'action: start or stop' }, 400); return true; }
      json(res, { ok: true, ...talk.view(id) });
    } catch (e) {
      if (e.status === 413) res.setHeader('Connection', 'close');
      json(res, { error: e.status ? e.message : 'Bad request' }, e.status || 400);
    }
    return true;
  };
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import http from 'node:http';
import { TalkOut, talkCheck, talkApi, talkOffered, MAX_SECONDS } from './talk.mjs';
import { parseProdId, probeAmbeServer, vocoderFrom, PRODID } from './ambe.mjs';

/** A stand-in AMBEserver: answers the product-id question like a DV3000 (AMBE3000R). */
function fakeAmbeServer(reply = true) {
  const s = dgram.createSocket('udp4');
  s.on('message', (m, r) => {
    if (!reply) return;
    if (m.equals(PRODID)) { const id = Buffer.from('AMBE3000R\0'); const h = Buffer.from([0x61, 0, id.length + 1, 0x00, 0x30]); s.send(Buffer.concat([h, id]), r.port, r.address); }
    else s.send(Buffer.from('nope'), r.port, r.address);
  });
  return new Promise((res) => s.bind(0, '127.0.0.1', () => res(s)));
}

const ok = { cfg: { call: 'N0DEMO', source: 'dvswitch', mode: 'YSF', decoder: { type: 'ambeserver', host: '192.168.1.50', port: 2460 }, talk: { enabled: true } }, configured: true, disconnected: false, vocoder: { vocoder: 'hardware' }, down: '', receiving: '' };

test('talkCheck: only with Talk on, linked, an AMBE chip really in use, nobody else talking', () => {
  assert.deepEqual(talkCheck(ok), { can: true, reason: '' });
  const why = (o) => talkCheck({ ...ok, ...o }).reason;
  assert.match(why({ cfg: { ...ok.cfg, talk: { enabled: false } } }), /switched off/);
  assert.equal(talkCheck({ ...ok, cfg: { ...ok.cfg, talk: undefined } }).can, true); // on by default with an AMBE chip
  assert.match(why({ tuning: true }), /scheduled recording/);
  assert.match(why({ disconnected: true }), /Not linked/);
  assert.match(why({ cfg: { ...ok.cfg, decoder: { type: 'software' } } }), /needs an AMBE chip/);
  assert.match(why({ cfg: { ...ok.cfg, source: 'm17' } }), /M17/);
  assert.match(why({ cfg: { ...ok.cfg, mode: 'P25' } }), /P25/);
  assert.match(why({ cfg: { ...ok.cfg, mode: 'DMR', dmr: { talkgroups: [91, 3100] } } }), /exactly one talkgroup/);
  assert.equal(talkCheck({ ...ok, cfg: { ...ok.cfg, mode: 'DMR', dmr: { talkgroups: [3100] } } }).can, true);
  assert.match(why({ vocoder: { vocoder: 'software', note: 'DV3000 not found at 192.168.1.50:2460 (Reset failed)' } }), /could not use the AMBEserver at 192\.168\.1\.50:2460 \(DV3000 not found/);
  assert.match(why({ vocoder: { vocoder: 'unknown' } }), /Checking/);
  assert.match(why({ receiving: 'N1DEMO' }), /N1DEMO is talking/);
  assert.match(why({ down: 'x' }), /not running/);
});

test('talkOffered: only with a stick or AMBEserver, unless switched off', () => {
  assert.equal(talkOffered({ decoder: { type: 'stick' } }), true);
  assert.equal(talkOffered({ decoder: { type: 'ambeserver' }, talk: { enabled: true } }), true);
  assert.equal(talkOffered({ decoder: { type: 'ambeserver' }, talk: { enabled: false } }), false);
  assert.equal(talkOffered({ decoder: { type: 'software' } }), false);
  assert.equal(talkOffered({}), false);
});

test('TalkOut: prebuffers, paces 20 ms frames with keyup, silence when the browser is late, unkeys after the last audio', () => {
  let t = 0;
  const sent = [];
  const tk = new TalkOut({ send: (b) => sent.push(b), now: () => t, tick: false });
  tk.start('a');
  assert.throws(() => tk.start('b'), /Someone else/);
  tk.audio('a', Buffer.alloc(320 * 3, 1)); // 60 ms: below the prebuffer
  tk.tick();
  assert.equal(sent.length, 0);
  tk.audio('a', Buffer.alloc(320 * 3, 2));
  for (let i = 0; i < 7; i++) { t += 20; tk.tick(); }
  assert.equal(sent.length, 7);
  assert.ok(sent.every((b) => b.toString('ascii', 0, 4) === 'USRP' && b.readInt32BE(12) === 1 && b.length === 352));
  assert.equal(sent[5].readUInt8(32), 2);
  assert.equal(sent[6].readUInt8(32), 0); // late browser: silence, still keyed
  tk.stop('a');
  t += 20; tk.tick();
  assert.equal(tk.keyed, false);
  const tail = sent.slice(-3);
  assert.ok(tail.every((b) => b.length === 32 && b.readInt32BE(12) === 0));
  assert.throws(() => tk.audio('a', Buffer.alloc(320)), /press Talk/);
});

test('TalkOut: browser gone or too long: unkeyed', () => {
  let t = 0;
  const sent = [];
  const tk = new TalkOut({ send: (b) => sent.push(b), now: () => t, tick: false });
  tk.start('a'); tk.audio('a', Buffer.alloc(3200));
  t = 2000; tk.tick();
  assert.equal(tk.keyed, false);
  tk.start('a');
  for (t = 2000; t < 2000 + MAX_SECONDS * 1000 + 1100; t += 1000) { tk.audio('a', Buffer.alloc(320)); tk.tick(); }
  assert.equal(tk.keyed, false);
});

test('AMBE: product id, vocoder from the Analog_Bridge log, AMBEserver test', async () => {
  assert.equal(parseProdId(Buffer.concat([Buffer.from([0x61, 0, 11, 0, 0x30]), Buffer.from('AMBE3000R\0')])), 'AMBE3000R');
  assert.equal(parseProdId(Buffer.from('nope')), null);
  assert.deepEqual(vocoderFrom('M: x Connecting to DV3000 hardware......\nI: 2026-12-16 00:00:00.000 Using hardware AMBE vocoder\n'), { vocoder: 'hardware' });
  assert.deepEqual(vocoderFrom('W: 2026-12-15 02:34:46.317 DV3000 not found at 127.0.0.1:2460 (Reset failed)\nW: 2026-12-15 02:34:47.355 Using software OP25 IMBE/AMBE vocoder\n'), { vocoder: 'software', note: 'DV3000 not found at 127.0.0.1:2460 (Reset failed)' });
  // the newest start wins
  assert.equal(vocoderFrom('Using software OP25 IMBE/AMBE vocoder\nUsing hardware AMBE vocoder\n').vocoder, 'hardware');
  const srv = await fakeAmbeServer();
  const r = await probeAmbeServer('127.0.0.1', srv.address().port);
  assert.equal(r.ok, true);
  assert.equal(r.product, 'AMBE3000R');
  srv.close();
  const quiet = await fakeAmbeServer(false);
  const q = await probeAmbeServer('127.0.0.1', quiet.address().port, 400);
  assert.equal(q.ok, false);
  assert.match(q.error, /No answer/);
  quiet.close();
});

test('/api/talk: signed in, home network, check first; audio reaches the USRP port', async () => {
  const rx = dgram.createSocket('udp4');
  const frames = [];
  rx.on('message', (m) => frames.push(m));
  await new Promise((r) => rx.bind(0, '127.0.0.1', r));
  const talk = new TalkOut({ port: rx.address().port });
  let can = { can: true, reason: '' };
  const json = (res, o, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  const h = talkApi({ talk, session: (req) => (req.headers.cookie === 'hv_session=demo' ? 'demo' : null), fromHome: () => true, check: () => can, json });
  const srv = http.createServer((req, res) => h(req, res, new URL(req.url, 'http://x').pathname)).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const u = `http://127.0.0.1:${srv.address().port}`;
  const post = (p, body, type = 'application/json', cookie = 'hv_session=demo') => fetch(u + p, { method: 'POST', headers: { 'Content-Type': type, cookie }, body });
  try {
    assert.equal((await post('/api/talk', '{"action":"start"}', 'application/json', '')).status, 403);
    can = { can: false, reason: 'Talking is off.' };
    const r1 = await post('/api/talk', '{"action":"start"}');
    assert.equal(r1.status, 409);
    assert.equal((await r1.json()).error, 'Talking is off.');
    can = { can: true, reason: '' };
    assert.equal((await post('/api/talk/audio', Buffer.alloc(320), 'application/octet-stream')).status, 409); // not keyed
    assert.equal((await post('/api/talk', '{"action":"start"}')).status, 200);
    const tone = Buffer.alloc(8000 * 2 / 2); // 0.5 s
    for (let i = 0; i < tone.length / 2; i++) tone.writeInt16LE(Math.round(8000 * Math.sin(i / 8000 * 2 * Math.PI * 800)), i * 2);
    assert.equal((await post('/api/talk/audio', tone, 'application/octet-stream')).status, 204);
    assert.equal((await post('/api/talk/audio', Buffer.alloc(70000), 'application/octet-stream')).status, 413);
    await post('/api/talk', '{"action":"stop"}');
    await new Promise((r) => setTimeout(r, 900));
    const voice = frames.filter((f) => f.length === 352);
    assert.ok(voice.length >= 24 && voice.length <= 26, `voice frames ${voice.length}`);
    assert.ok(voice.every((f) => f.readInt32BE(12) === 1));
    assert.ok(frames.slice(-3).every((f) => f.length === 32 && f.readInt32BE(12) === 0));
    const g = await (await fetch(u + '/api/talk', { headers: { cookie: 'hv_session=demo' } })).json();
    assert.equal(g.keyed, false);
  } finally { srv.close(); rx.close(); clearInterval(talk.timer); talk.sock?.close(); }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AirOut, usrpFrame, MAX_SECONDS } from './air.mjs';

const pcm = (v) => { const b = Buffer.alloc(320); for (let i = 0; i < 160; i++) b.writeInt16LE(v, i * 2); return b; };

test('USRP frame: header with big-endian keyup, voice type 0, PCM after', () => {
  const f = usrpFrame(7, true, pcm(100));
  assert.equal(f.length, 352);
  assert.equal(f.toString('ascii', 0, 4), 'USRP');
  assert.equal(f.readUInt32BE(4), 7);
  assert.equal(f.readInt32BE(12), 1);
  assert.equal(f.readInt32LE(20), 0);
  assert.equal(usrpFrame(8, false).length, 32);
});

test('off by default; on: keys, boosts quiet audio, unkeys at the end; remembers across restarts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-'));
  const sent = [];
  const a = new AirOut({ dataDir: dir, send: (b, port) => sent.push({ b, port }) });
  a.audio(pcm(1000), 1000);
  assert.equal(sent.length, 0);
  assert.throws(() => a.set({ enabled: true, port: 80 }), /port/);
  a.set({ enabled: true, port: 34101 });
  for (let i = 0; i < 10; i++) a.audio(pcm(1000), 1000);
  assert.equal(sent.length, 10);
  assert.ok(sent.every((x) => x.port === 34101 && x.b.readInt32BE(12) === 1));
  assert.ok(sent[9].b.readInt16LE(32) > 1000, 'quiet audio brought up');
  a.end();
  assert.equal(sent.length, 13);
  assert.ok(sent.slice(10).every((x) => x.b.length === 32 && x.b.readInt32BE(12) === 0));
  const b = new AirOut({ dataDir: dir, send: () => {} });
  assert.deepEqual(b.view(), { enabled: true, port: 34101, keyed: false });
  b.set({ enabled: false });
  assert.equal(new AirOut({ dataDir: dir, send: () => {} }).enabled, false);
  clearInterval(a.timer); clearInterval(b.timer);
});

test(`a transmission over ${MAX_SECONDS} s unkeys the radio until it ends`, () => {
  let t = 0;
  const sent = [];
  const a = new AirOut({ send: (b) => sent.push(b), now: () => t });
  a.set({ enabled: true, port: 34101 });
  a.audio(pcm(5000), 5000);
  t = (MAX_SECONDS + 1) * 1000;
  a.audio(pcm(5000), 5000);
  a.audio(pcm(5000), 5000);
  assert.equal(sent.filter((b) => b.length > 32).length, 1);
  assert.equal(sent.filter((b) => b.length === 32).length, 3);
  a.end(); // already unkeyed: nothing more
  assert.equal(sent.length, 4);
  a.audio(pcm(5000), 5000); // next transmission keys again
  assert.equal(sent.at(-1).readInt32BE(12), 1);
  clearInterval(a.timer);
});

import test from 'node:test';
import assert from 'node:assert';
import { recordingGain, applyGain, LiveAgc, TARGET, MAX_GAIN } from './level.mjs';

const tone = (amp, frames = 50) => {
  const b = Buffer.alloc(320 * frames);
  for (let i = 0; i < b.length / 2; i++) b.writeInt16LE(Math.round(amp * Math.sin(i / 3)), i * 2);
  return b;
};
const peakOf = (b) => { let p = 0; for (let i = 0; i < b.length; i += 2) p = Math.max(p, Math.abs(b.readInt16LE(i))); return p; };

test('levels: a quiet transmission is brought up, a loud one left alone', () => {
  const quiet = Array(200).fill(3000); // quiet: peak about -21 dBFS
  assert.ok(Math.abs(recordingGain(quiet) - TARGET / 3000) < 0.01);
  assert.strictEqual(recordingGain(Array(200).fill(2000)), MAX_GAIN); // the user's level: the full x10
  assert.strictEqual(recordingGain(Array(200).fill(32767)), 1); // never turned down
  assert.strictEqual(recordingGain(Array(200).fill(100)), MAX_GAIN); // noise: capped
  assert.strictEqual(recordingGain([]), 1);
  const spiky = Array(200).fill(3000); spiky[5] = 32767; // one click doesn't stop the boost
  assert.strictEqual(recordingGain(spiky), recordingGain(quiet));
});

test('levels: gain never clips, it rounds off', () => {
  const b = applyGain(tone(10000, 2), 10);
  assert.ok(peakOf(b) <= 32767);
  assert.ok(peakOf(b) > 26000);
  const q = applyGain(tone(2000, 2), TARGET / 2000);
  assert.ok(Math.abs(peakOf(q) - TARGET) < 500);
});

test('levels: live AGC settles near the target and does not change its input', () => {
  const agc = new LiveAgc();
  const frame = tone(2000, 1);
  const copy = Buffer.from(frame);
  let out;
  for (let i = 0; i < 100; i++) out = agc.process(frame, 2000);
  assert.deepStrictEqual(frame, copy);
  assert.ok(peakOf(out) > TARGET * 0.85 && peakOf(out) <= 32767, String(peakOf(out)));
  for (let i = 0; i < 10; i++) out = agc.process(tone(30000, 1), 30000); // a loud station: down fast
  assert.ok(agc.gain < 1.2, String(agc.gain));
});

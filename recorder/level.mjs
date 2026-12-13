// hamVCR audio levels: decoders give very different levels (an AMBE stream can peak at -24 dBFS or at
// full scale, station to station), so recordings are brought up to a normal level after each
// transmission and live audio gets a smooth automatic gain. Only ever boosts, with a ceiling, so
// background noise and kerchunks aren't blown up, and a soft limiter instead of clipping.

export const TARGET = 22000; // about -3.5 dBFS
export const MAX_GAIN = 10; // +20 dB at most
const KNEE = 26000;

/** Gain for a whole transmission from its 20 ms frame peaks: the loud part (98th percentile) to TARGET. */
export function recordingGain(framePeaks, { target = TARGET, maxGain = MAX_GAIN } = {}) {
  const loud = framePeaks.filter((p) => p > 0).sort((a, b) => a - b);
  if (!loud.length) return 1;
  const ref = loud[Math.min(loud.length - 1, Math.floor(loud.length * 0.98))];
  return Math.max(1, Math.min(maxGain, target / Math.max(1, ref)));
}

/** Applies gain to 16-bit little-endian PCM in place, with a soft knee above KNEE instead of clipping. */
export function applyGain(buf, gain) {
  if (gain === 1) return buf;
  for (let i = 0; i + 1 < buf.length; i += 2) {
    let y = buf.readInt16LE(i) * gain;
    const a = y < 0 ? -y : y;
    if (a > KNEE) y = Math.sign(y) * Math.min(32767, KNEE + (a - KNEE) * 0.2);
    buf.writeInt16LE(Math.round(y), i);
  }
  return buf;
}

/** Live listening: follows the level (fast up, slower down) and eases the gain, frame by frame. */
export class LiveAgc {
  constructor({ target = TARGET, maxGain = MAX_GAIN } = {}) {
    this.target = target;
    this.maxGain = maxGain;
    this.reset();
  }

  reset() {
    this.env = this.target / 4; // start at about x4 until the station's level is known
    this.gain = 4;
  }

  /** One frame in (not changed), the boosted copy out; pk is the frame's peak. */
  process(buf, pk) {
    this.env = Math.max(pk, this.env * 0.985);
    const want = Math.max(1, Math.min(this.maxGain, this.target / Math.max(1, this.env)));
    this.gain += (want - this.gain) * (want < this.gain ? 0.5 : 0.1); // turn down quickly, up gently
    return applyGain(Buffer.from(buf), this.gain);
  }
}

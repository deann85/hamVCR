// AMBE vocoder helpers: is there a real AMBE chip (USB stick or AMBEserver), and does an AMBEserver answer?
//
// An AMBEserver is a small program next to an AMBE stick (often on a Raspberry Pi) that passes the stick's
// DV3000 packets over UDP, usually port 2460. hamVCR treats every stick as such a network device when it
// is not plugged into this computer: on the home network that is the Pi's LAN address; over WireGuard or
// 44Net it is the Pi's tunnel address. AMBEserver has no password, so it must stay on the home network or
// inside the tunnel, never open to the internet.

import dgram from 'node:dgram';
import fs from 'node:fs';
import path from 'node:path';

// DV3000 packet: 0x61, length (2 bytes, big-endian), type (0 = control), then fields. 0x30 = product id.
export const PRODID = Buffer.from([0x61, 0x00, 0x01, 0x00, 0x30]);

/** The product id in a DV3000 answer ("AMBE3000R"), or null when the packet isn't one. */
export function parseProdId(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 6 || buf[0] !== 0x61 || buf[3] !== 0x00 || buf[4] !== 0x30) return null;
  const len = buf.readUInt16BE(1);
  return buf.subarray(5, Math.min(buf.length, 4 + len)).toString('latin1').split('\0')[0].trim() || null;
}

/**
 * Ask an AMBEserver for its chip's product id. Resolves { ok, product, ms } or { ok: false, error }.
 * Harmless while Analog_Bridge uses the server: a product-id question changes nothing on the chip.
 */
export function probeAmbeServer(host, port, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const fam = /:/.test(host) ? 'udp6' : 'udp4';
    const sock = dgram.createSocket(fam);
    const t0 = Date.now();
    let done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); try { sock.close(); } catch { /* closed */ } resolve(r); };
    const timer = setTimeout(() => finish({ ok: false, error: `No answer from ${host}:${port} in ${Math.round(timeoutMs / 1000)} s. Is AMBEserver running there, with the stick plugged in, and is UDP port ${port} open between the two computers?` }), timeoutMs);
    sock.on('message', (m) => {
      const product = parseProdId(m);
      if (product) finish({ ok: true, product, ms: Date.now() - t0 });
      else finish({ ok: false, error: `${host}:${port} answered, but not like an AMBE chip. Is that the AMBEserver port?` });
    });
    sock.on('error', (e) => finish({ ok: false, error: e.code === 'ENOTFOUND' ? `Can't find ${host}` : e.message }));
    sock.send(PRODID, +port, host, (e) => { if (e) finish({ ok: false, error: e.code === 'ENOTFOUND' ? `Can't find ${host}` : e.message }); });
  });
}

/**
 * Which vocoder Analog_Bridge picked when it last started, from its log (/var/log/dvswitch):
 * 'hardware' (a real AMBE chip), 'software' (none found: it fell back), or 'unknown'.
 */
export function vocoderFrom(text) {
  const lines = String(text).split('\n').reverse();
  for (const l of lines) {
    if (/Using hardware AMBE vocoder/.test(l)) return { vocoder: 'hardware' };
    if (/Using software OP25 IMBE\/AMBE vocoder/.test(l)) {
      // the reason is just above it ("DV3000 not found at ...")
      const i = lines.indexOf(l);
      const why = lines.slice(i + 1, i + 6).find((x) => /DV3000 (not found|did not reset)|no response from DV3000/.test(x));
      return { vocoder: 'software', note: why ? why.replace(/^\w: \S+ \S+ /, '').trim() : '' };
    }
  }
  return { vocoder: 'unknown' };
}
export function vocoderState(logDir = '/var/log/dvswitch') {
  try {
    const files = fs.readdirSync(logDir).filter((f) => /^Analog_Bridge(-\d{4}-\d\d-\d\d)?\.log$/.test(f))
      .map((f) => ({ f, t: fs.statSync(path.join(logDir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
    for (const { f } of files.slice(0, 3)) {
      const fd = fs.openSync(path.join(logDir, f), 'r');
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 512 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      fs.closeSync(fd);
      const st = vocoderFrom(buf.toString('utf8'));
      if (st.vocoder !== 'unknown') return st;
    }
  } catch { /* no log */ }
  return { vocoder: 'unknown' };
}

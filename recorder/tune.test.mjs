// node --test recorder/
import test from 'node:test';
import assert from 'node:assert';
import { parseTune } from './tune.mjs';
import { withTune, validate } from './apply.mjs';

const home = {
  call: 'N0DEMO', source: 'dvswitch', mode: 'DMR', dmrId: 3100000,
  dmr: { server: 'dmr.example.net', port: 62031, password: 'x', talkgroups: [91] },
  m17: { host: 'm17.example.net', port: 17000, module: 'A' },
};

test('parseTune checks every field and sets until', () => {
  const t = parseTune({ id: 'sched-1', label: 'Tuesday net', mode: 'dmr', tg: '31665', minutes: 60 }, 1000);
  assert.deepStrictEqual({ ...t, by: undefined }, { id: 'sched-1', label: 'Tuesday net', mode: 'DMR', tg: 31665, until: 1000 + 3600_000, at: 1000, by: undefined });
  assert.throws(() => parseTune({ id: 'a b', mode: 'DMR', tg: 1, minutes: 5 }), /id/);
  assert.throws(() => parseTune({ id: 'a', mode: 'TETRA', minutes: 5 }), /mode/);
  assert.throws(() => parseTune({ id: 'a', mode: 'DMR', tg: 'x', minutes: 5 }), /talkgroup/);
  assert.throws(() => parseTune({ id: 'a', mode: 'DMR', tg: 9, minutes: 0 }), /minutes/);
  assert.throws(() => parseTune({ id: 'a', mode: 'YSF', room: 'bad\nroom', minutes: 5 }), /room/);
  assert.throws(() => parseTune({ id: 'a', mode: 'M17', host: 'x;rm', module: 'C', minutes: 5 }), /M17/);
  assert.strictEqual(parseTune({ id: 'a', mode: 'M17', host: 'm17.example.net', module: 'c', minutes: 5 }).module, 'C');
});

test('withTune changes only the network, and only until it ends', () => {
  const t = parseTune({ id: 'a', mode: 'DMR', tg: 3100, minutes: 30 });
  const c = withTune(home, t);
  assert.deepStrictEqual(c.dmr, { ...home.dmr, talkgroups: [3100] });
  assert.strictEqual(c.dmr.password, 'x');
  validate(c);
  assert.strictEqual(withTune(home, { ...t, until: Date.now() - 1 }), home);
  const y = withTune(home, parseTune({ id: 'b', mode: 'YSF', room: 'US-America-Link', minutes: 30 }));
  assert.strictEqual(y.mode, 'YSF');
  assert.strictEqual(y.ysf.reflector, 'US-America-Link');
  validate(y);
  const m = withTune(home, parseTune({ id: 'c', mode: 'M17', host: 'm17.example.net', module: 'C', minutes: 30 }));
  assert.strictEqual(m.source, 'm17');
  assert.strictEqual(m.m17.module, 'C');
  validate(m);
  // DMR on an M17-only box: the tune can't apply (validate says why).
  assert.throws(() => validate(withTune({ call: 'N0DEMO', source: 'm17', m17: home.m17 }, t)), /DMR ID/);
});

test('D-STAR: reflector + module; a stick or AMBEserver only', async () => {
  const { setKv } = await import('./apply.mjs');
  const t = parseTune({ id: 'd', mode: 'dstar', reflector: 'xlx307', module: 'd', minutes: 30 });
  assert.deepStrictEqual([t.reflector, t.module], ['XLX307', 'D']);
  assert.throws(() => parseTune({ id: 'd', mode: 'DSTAR', reflector: 'ABC123', module: 'C', minutes: 5 }), /D-STAR reflector/);
  assert.throws(() => parseTune({ id: 'd', mode: 'DSTAR', reflector: 'REF001', module: '1', minutes: 5 }), /module/);
  const soft = withTune(home, t);
  assert.deepStrictEqual(soft.dstar, { reflector: 'XLX307', module: 'D' });
  assert.throws(() => validate(soft), /needs a USB AMBE stick/);
  assert.throws(() => validate({ ...soft, decoder: { type: 'software' } }), /needs a USB AMBE stick/);
  assert.throws(() => validate({ ...soft, decoder: { type: 'md380' } }), /needs a USB AMBE stick/);
  validate(withTune({ ...home, decoder: { type: 'stick', device: '/dev/ttyUSB0', baud: 460800 } }, t));
  validate({ ...soft, decoder: { type: 'ambeserver', host: 'h', port: 2460 } });
  assert.throws(() => validate({ ...home, call: 'N0DEMO12', mode: 'DSTAR', dstar: { reflector: 'REF001', module: 'C' }, decoder: { type: 'ambeserver', host: 'h', port: 2460 } }), /at most 7/);
  // ircDDBGateway's file: keys replaced in place, missing ones added before the trailing blank lines.
  assert.strictEqual(setKv('a=1\nreflector1=\nb=2\n', { reflector1: 'XLX307 D', aprsEnabled: '0' }), 'a=1\nreflector1=XLX307 D\nb=2\naprsEnabled=0\n');
});

test('D-STAR link state from the ircDDBGateway log', async () => {
  const { dstarLinkFrom } = await import('./links.mjs');
  const log = (...l) => l.map((x) => `M: 2026-12-13 20:00:00: ${x}`).join('\n');
  assert.deepStrictEqual(dstarLinkFrom(log('Linking KO4DDG B at startup to REF058 C', 'D-Plus link to REF058 C established')), { link: 'online' });
  assert.deepStrictEqual(dstarLinkFrom(log('D-Plus link to REF058 C established', 'DCS link to XLX307 D has failed, relinking')).link, 'offline');
  assert.deepStrictEqual(dstarLinkFrom(log('DCS link to XLX307 D has failed, relinking', 'DCS link to XLX307 D established')).link, 'online');
  const r = dstarLinkFrom(log('D-Plus NAK message received from REF058 C'));
  assert.strictEqual(r.link, 'refused');
  assert.match(r.linkNote, /registered/);
  assert.strictEqual(dstarLinkFrom(log('DExtra link to XRF757 A was refused')).linkNote, 'the reflector refused the link');
  assert.deepStrictEqual(dstarLinkFrom(log('D-Plus link to REF001 C established', 'Linking KO4DDG B at startup to REF058 C')), { link: 'linking' });
  assert.deepStrictEqual(dstarLinkFrom(log('D-Plus link to REF001 C established', 'Starting the ircDDB Gateway thread')), { link: 'linking' });
  assert.deepStrictEqual(dstarLinkFrom(''), { link: 'unknown' });
});

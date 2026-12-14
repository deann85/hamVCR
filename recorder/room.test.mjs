import { test } from 'node:test';
import assert from 'node:assert/strict';
import { switchRoom, roomOf } from './settings.mjs';

const base = {
  call: 'N0DEMO', source: 'dvswitch', mode: 'YSF', dmrId: 3100000, adminHash: 'x',
  ysf: { reflector: 'XX-WORLDLINK' },
  dmr: { server: '3102.master.brandmeister.network', port: 62031, password: 'secret', talkgroups: [91, 3147] },
  decoder: { type: 'stick', device: '/dev/ttyUSB0', baud: 460800 },
};

test('switching to a D-STAR reflector keeps decoder, DMR and password; records recent', () => {
  const { next, room } = switchRoom(base, { mode: 'DSTAR', reflector: 'ref030', module: 'c', label: 'REF030 C' });
  assert.equal(next.mode, 'DSTAR');
  assert.deepEqual(next.dstar, { reflector: 'REF030', module: 'C' });
  assert.deepEqual(next.decoder, base.decoder);
  assert.equal(next.dmr.password, 'secret');
  assert.equal(next.adminHash, 'x');
  assert.equal(room.label, 'REF030 C');
  assert.deepEqual(next.recent.map((r) => r.label), ['REF030 C', 'XX-WORLDLINK']);
});

test('DMR switch listens to just that talkgroup; wrong network is refused', () => {
  const { next } = switchRoom({ ...base, mode: 'DMR' }, { mode: 'DMR', tg: 3147, list: 'DMR-BM', label: 'TG 3147 Tennessee' });
  assert.deepEqual(next.dmr.talkgroups, [3147]);
  assert.throws(() => switchRoom(base, { mode: 'DMR', tg: 31665, list: 'DMR-TGIF' }), /TGIF talkgroup/);
  assert.throws(() => switchRoom({ ...base, dmr: undefined }, { mode: 'DMR', tg: 91 }), (e) => e.status === 409 && /Set up DMR/.test(e.message));
});

test('M17 switch, bad input, and recent list de-duplicated and capped', () => {
  let c = base;
  for (const room of ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'A']) c = switchRoom(c, { mode: 'YSF', room: `US-ROOM-${room}` }).next;
  assert.equal(c.recent.length, 8);
  assert.equal(c.recent[0].room, 'US-ROOM-A');
  assert.equal(new Set(c.recent.map((r) => r.room)).size, 8);
  const { next } = switchRoom(c, { mode: 'M17', host: 'm17.example.org', port: 17000, module: 'a', reflector: 'M17-XXX' });
  assert.equal(next.source, 'm17');
  assert.deepEqual(roomOf(next), { mode: 'M17', host: 'm17.example.org', port: 17000, module: 'A', reflector: 'M17-XXX', label: 'M17-XXX A' });
  assert.throws(() => switchRoom(base, { mode: 'YSF', room: '' }), (e) => e.status === 400);
  assert.throws(() => switchRoom(base, { mode: 'DSTAR', reflector: 'REF030', module: 'C', label: 'x' }) && switchRoom({ ...base, decoder: { type: 'md380' } }, { mode: 'DSTAR', reflector: 'REF030', module: 'C' }), (e) => e.status === 409);
  // D-STAR without an AMBE stick is locked out (the built-in decoder sounds robotic)
  assert.throws(() => switchRoom({ ...base, decoder: { type: 'software' } }, { mode: 'DSTAR', reflector: 'REF030', module: 'C' }), (e) => e.status === 409 && /USB AMBE stick/.test(e.message));
});

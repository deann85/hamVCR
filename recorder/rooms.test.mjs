import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseYsf, parseNumbered, parseDstar, parseM17, parseTalkgroups, roomLists } from './rooms.mjs';

test('room lists: host file formats', () => {
  assert.deepStrictEqual(parseYsf('# c\n00008;XX-WORLDLINK;World link;94.72.113.36;42000;000;\nbad line\n'), [{ id: 'XX-WORLDLINK', name: 'XX-WORLDLINK', desc: 'World link', host: '94.72.113.36', port: 42000 }]);
  assert.deepStrictEqual(parseNumbered('# x\n10200\t44.15.64.11\t41000\n208-10100\tdv.example\t41000\n0\tx\t1\n').map((r) => r.id), ['10200']);
  const d = parseDstar([['REF', 'REF001\t104.237.157.7\nDCS001\t1.2.3.4\n'], ['DCS', 'DCS001\t5.252.227.231\n'], ['XLX', '#\n307;1.2.3.4;4004\n']]);
  assert.deepStrictEqual(d.map((r) => r.id), ['DCS001', 'REF001', 'XLX307']);
  assert.strictEqual(parseM17('URF018 189.44.229.62 17000\n')[0].desc, 'URF (multi-mode, takes M17)');
  assert.deepStrictEqual(parseM17('M17-002 89.240.4.99 17000\nfoo bar\nM17-M17 m17.example 17001\n'), [
    { id: 'M17-002', name: 'M17-002', desc: '', host: '89.240.4.99', port: 17000 },
    { id: 'M17-M17', name: 'M17-M17', desc: '', host: 'm17.example', port: 17001 },
  ]);
  assert.deepStrictEqual(parseTalkgroups('{"93":"North America","91":"World-wide","x":"no"}', 'DMR-BM').map((r) => `${r.name} ${r.desc}`), ['91 World-wide', '93 North America']);
  const tgif = parseTalkgroups(JSON.stringify([{ id: '101', name: 'Tac-101', description: Buffer.from('<p>For&nbsp;everyone</p>').toString('base64') }]), 'DMR-TGIF');
  assert.deepStrictEqual(tgif, [{ id: '101', name: '101', desc: 'Tac-101 · For everyone', host: '', port: null }]);
  assert.deepStrictEqual(parseTalkgroups('not json', 'DMR-BM'), []);
});

test('room lists: online lists are cached and fall back to the old copy', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-'));
  let calls = 0;
  let t = 1e12;
  const ok = async () => { calls++; return { ok: true, status: 200, text: async () => 'M17-002 89.240.4.99 17000\n' }; };
  const rooms = roomLists({ mmdvmDir: dir, cacheDir: dir, fetchImpl: ok, now: () => t });
  assert.strictEqual((await rooms('M17')).items.length, 1);
  await rooms('M17');
  assert.strictEqual(calls, 1); // second time from the cache
  const down = roomLists({ mmdvmDir: dir, cacheDir: dir, fetchImpl: async () => { throw new Error('offline'); }, now: () => Date.now() + 2 * 86400e3 });
  const old = await down('M17');
  assert.strictEqual(old.items.length, 1);
  assert.match(old.note, /Could not refresh/);
  const missing = await down('YSF');
  assert.deepStrictEqual(missing.items, []);
  assert.match(missing.note, /YSFHosts.txt is not on this computer/);
  await assert.rejects(down('NOPE'), /Unknown list/);
});

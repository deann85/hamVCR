import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { switchRoom, settingsApi } from './settings.mjs';
import { withTune } from './apply.mjs';

const base = {
  call: 'N0DEMO', source: 'dvswitch', mode: 'YSF', dmrId: 3100000, adminHash: 'x',
  ysf: { reflector: 'XX-WORLDLINK' }, decoder: { type: 'software' }, disconnected: true,
};

test('Listen on a room connects again', () => {
  assert.equal(switchRoom(base, { mode: 'YSF', room: 'US-DEMO' }).next.disconnected, false);
});

test('a scheduled tune connects for its time, then the owner is disconnected again', () => {
  const now = Date.now();
  assert.equal(withTune(base, { mode: 'YSF', room: 'US-NET', until: now + 60e3 }, now).disconnected, false);
  assert.equal(withTune(base, { mode: 'YSF', room: 'US-NET', until: now - 1 }, now).disconnected, true);
});

test('hamvcr-apply --print: disconnected stops every network program of the main stream', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-'));
  fs.writeFileSync(path.join(dir, 'hamvcr.json'), JSON.stringify(base));
  const out = JSON.parse(execFileSync(process.execPath, [new URL('./apply.mjs', import.meta.url).pathname, '--print'], { env: { ...process.env, HAMVCR_CONFIG: path.join(dir, 'hamvcr.json'), HAMVCR_DATA: dir, HAMVCR_DVS_ROOT: dir }, encoding: 'utf8' }).split('\n').filter((l) => !/^(applied|NOT)/.test(l)).join('\n'));
  assert.equal(out.disconnected, true);
  assert.deepEqual(out.units.start, []);
  assert.ok(out.units.stop.includes('mmdvm_bridge') && out.units.stop.includes('ysfgateway') && out.units.stop.includes('ircddbgatewayd'));
});

test('POST /api/settings/link: signed in only, saves the flag and asks for an apply; Save & apply connects', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-'));
  const configFile = path.join(dir, 'hamvcr.json');
  fs.writeFileSync(configFile, JSON.stringify({ ...base, adminHash: undefined, disconnected: false }));
  const json = (res, o, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  const handle = settingsApi({ configFile, dataDir: dir, json });
  const srv = http.createServer((req, res) => handle(req, res, new URL(req.url, 'http://x').pathname)).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = srv.address().port;
  let cookie = '';
  const post = async (p, b) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie }, body: JSON.stringify(b) });
    const sc = r.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    return { status: r.status, body: await r.json() };
  };
  try {
    assert.equal((await post('/api/settings/link', { connect: false })).status, 403);
    assert.equal((await post('/api/settings/password', { password: 'demo-pass-1' })).status, 200);
    assert.equal((await post('/api/settings/link', { connect: 'no' })).status, 400);
    const r = await post('/api/settings/link', { connect: false });
    assert.equal(r.status, 200);
    assert.equal(r.body.disconnected, true);
    assert.equal(r.body.room.label, 'XX-WORLDLINK');
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).disconnected, true);
    assert.ok(fs.existsSync(path.join(dir, 'apply.request')));
    const g = await (await fetch(`http://127.0.0.1:${port}/api/settings`, { headers: { cookie } })).json();
    assert.equal(g.disconnected, true);
    // reconnect refused when the settings can't link (D-STAR without a stick)
    const c = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    fs.writeFileSync(configFile, JSON.stringify({ ...c, mode: 'DSTAR', dstar: { reflector: 'REF001', module: 'C' } }));
    const bad = await post('/api/settings/link', { connect: true });
    assert.equal(bad.status, 409);
    assert.match(bad.body.error, /AMBE/);
    fs.writeFileSync(configFile, JSON.stringify(c));
    assert.equal((await post('/api/settings/link', { connect: true })).body.disconnected, false);
    await post('/api/settings/link', { connect: false });
    const { adminHash, ...rest } = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    assert.equal((await post('/api/settings', rest)).status, 200);
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).disconnected, false);
  } finally { srv.close(); }
});

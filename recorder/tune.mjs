// hamVCR tune API: lets a scheduler on this computer (allstarVCR's Scheduler) point the recorder at
// another network for a while: a DMR talkgroup, a Fusion room, a P25/NXDN reflector, a D-STAR
// reflector module or an M17 module.
// The owner's settings are never changed; the tune lives in <data>/tune.json, hamvcr-apply merges it
// over them (apply.mjs withTune), and it ends by itself at `until` even if the scheduler is gone.
//
//   GET    /api/tune          { tune: {...} | null, applied: <last apply.result> }
//   POST   /api/tune          { id, label, mode, tg | room | reflector [+module for DSTAR] | host+port+module, minutes }
//   DELETE /api/tune?id=<id>  back to the owner's settings (only if that tune is still the active one)
//
// Every call needs "Authorization: Bearer <token>", the token in /etc/hamvcr/api-token (created by
// the package, readable by root and the hamvcr user; allstarVCR's add-on helper copies it as root).
// Applying restarts the recorder, so POST answers 202 at once; poll GET for `applied.tune === id`.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { validate, withTune, TUNE_MODES, DSTAR_RE } from './apply.mjs';

const MAX_MINUTES = 24 * 60;
const isHost = (s) => typeof s === 'string' && /^[A-Za-z0-9]([A-Za-z0-9.-]{0,252})$/.test(s);

export function readTune(dataDir) {
  try {
    const t = JSON.parse(fs.readFileSync(path.join(dataDir, 'tune.json'), 'utf8'));
    return t && +t.until > Date.now() ? t : null;
  } catch {
    return null;
  }
}

/** Checks a request body; returns the tune to save or throws with a message for the scheduler's log. */
export function parseTune(b, now = Date.now()) {
  const bad = (m) => { throw Object.assign(new Error(m), { status: 400 }); };
  const id = String(b.id || '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) bad('id: 1-64 letters, digits, - or _');
  const mode = String(b.mode || '').toUpperCase();
  if (!TUNE_MODES.includes(mode)) bad(`mode: one of ${TUNE_MODES.join(', ')}`);
  const minutes = +b.minutes;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_MINUTES) bad(`minutes: 1 to ${MAX_MINUTES}`);
  const label = String(b.label || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 60);
  const t = { id, label, mode, until: now + minutes * 60_000, at: now, by: String(b.by || '').replace(/[^A-Za-z0-9 ._-]/g, '').slice(0, 30) };
  if (mode === 'DMR') { t.tg = +b.tg; if (!Number.isInteger(t.tg) || t.tg < 1 || t.tg > 99999999) bad('DMR talkgroup: a number'); }
  if (mode === 'YSF') { t.room = String(b.room || '').trim(); if (!/^[A-Za-z0-9][A-Za-z0-9 _.\-]{0,15}$/.test(t.room)) bad('Fusion room name, e.g. US-America-Link'); }
  if (mode === 'P25' || mode === 'NXDN') { t.reflector = +b.reflector; if (!Number.isInteger(t.reflector) || t.reflector < 1 || t.reflector > 65535) bad(`${mode} reflector number`); }
  if (mode === 'DSTAR') {
    t.reflector = String(b.reflector || '').trim().toUpperCase();
    t.module = String(b.module || '').trim().toUpperCase();
    if (!DSTAR_RE.test(t.reflector)) bad('D-STAR reflector, e.g. REF001, XRF757, DCS001 or XLX307');
    if (!/^[A-Z]$/.test(t.module)) bad('D-STAR module: one letter A-Z');
  }
  if (mode === 'M17') {
    t.host = String(b.host || '').trim();
    t.port = +b.port || 17000;
    t.module = String(b.module || '').toUpperCase();
    if (!isHost(t.host)) bad('M17 reflector address');
    if (!Number.isInteger(t.port) || t.port < 1 || t.port > 65535) bad('M17 port');
    if (!/^[A-Z]$/.test(t.module)) bad('M17 module: one letter A-Z');
    if (b.reflector) t.reflector = String(b.reflector).replace(/[^A-Za-z0-9 _.-]/g, '').slice(0, 20);
  }
  return t;
}

function readToken(file) {
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; }
}
export function authed(req, tokenFile) {
  const want = readToken(tokenFile);
  const m = /^Bearer ([A-Za-z0-9]{32,128})$/.exec(req.headers.authorization || '');
  if (!want || !m) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function body(req) {
  return new Promise((resolve, reject) => {
    let n = 0; const parts = [];
    req.on('data', (c) => { n += c.length; if (n > 8192) { reject(new Error('too big')); req.destroy(); } else parts.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

/**
 * The /api/tune handler. Returns true when it answered. Also ends an expired tune on its own
 * (checked every 30 s), so the recorder goes back to the owner's settings on time.
 */
export function tuneApi({ dataDir, configFile, tokenFile = '/etc/hamvcr/api-token', json }) {
  const file = path.join(dataDir, 'tune.json');
  const requestApply = () => fs.writeFileSync(path.join(dataDir, 'apply.request'), String(Date.now()));
  const applied = () => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'apply.result'), 'utf8')); } catch { return null; } };
  const end = () => { fs.rmSync(file, { force: true }); requestApply(); };

  const sweep = () => {
    try {
      const t = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!(+t.until > Date.now())) end();
    } catch { /* no tune */ }
  };
  sweep();
  setInterval(sweep, 30_000).unref();

  return async function handle(req, res, p) {
    if (p !== '/api/tune') return false;
    if (!authed(req, tokenFile)) { json(res, { error: 'Not allowed: send the hamVCR API token.' }, 401); return true; }
    if (req.method === 'GET') { json(res, { tune: readTune(dataDir), applied: applied() }); return true; }
    if (req.method === 'DELETE') {
      const id = new URL(req.url, 'http://x').searchParams.get('id') || '';
      const t = readTune(dataDir);
      if (!t) { json(res, { ok: true, message: 'Not tuned; nothing to end' }); return true; }
      if (id && t.id !== id) { json(res, { ok: true, message: `Another schedule (${t.label || t.id}) has the recorder now; left it` }); return true; }
      end();
      json(res, { ok: true, message: 'Back to the owner\'s settings' });
      return true;
    }
    if (req.method === 'POST') {
      let t;
      try { t = parseTune(await body(req)); } catch (e) { json(res, { error: e.status ? e.message : 'Bad request' }, 400); return true; }
      let home = {};
      try { home = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { /* not set up */ }
      try { validate(withTune(home, t)); } catch (e) { json(res, { error: `Can't tune with this hamVCR's settings: ${e.message}` }, 409); return true; }
      fs.writeFileSync(file + '.tmp', JSON.stringify(t), { mode: 0o640 });
      fs.renameSync(file + '.tmp', file);
      requestApply();
      json(res, { ok: true, tune: t, message: 'Tuning; hamVCR restarts its receiver in a few seconds' }, 202);
      return true;
    }
    json(res, { error: 'Method not allowed' }, 405);
    return true;
  };
}

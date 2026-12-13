// hamVCR room lists: what each mode can connect to, for the Rooms page and the Settings "Browse" buttons.
//
// Fusion, P25, NXDN and D-STAR come from the host files DVSwitch keeps up to date in /var/lib/mmdvm
// (its daily job). DMR talkgroups (BrandMeister, TGIF) and M17 reflectors (the M17 Project's list)
// are fetched and kept for a day in the data folder, so they still show when the internet is down.
import fs from 'node:fs';
import path from 'node:path';

export const LISTS = {
  YSF: 'System Fusion rooms',
  P25: 'P25 reflectors',
  NXDN: 'NXDN reflectors',
  DSTAR: 'D-STAR reflectors',
  M17: 'M17 reflectors',
  'DMR-BM': 'DMR talkgroups: BrandMeister',
  'DMR-TGIF': 'DMR talkgroups: TGIF',
};

const ONLINE = {
  M17: 'https://m17-project.github.io/hostfiles/M17Hosts.txt',
  'DMR-BM': 'https://api.brandmeister.network/v2/talkgroup',
  'DMR-TGIF': 'https://api.tgif.network/dmr/talkgroups/json',
};
const DAY = 24 * 3600e3;
const MAX_BYTES = 4 << 20;

const lines = (text) => String(text || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
const clean = (s, n = 80) => String(s ?? '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

/** YSFHosts.txt: id;name;description;address;port;count;... -> the name is what YSFGateway's Startup takes. */
export function parseYsf(text) {
  return lines(text).map((l) => l.split(';')).filter((f) => f.length >= 5 && /^[A-Za-z0-9][A-Za-z0-9 _.\-]{0,15}$/.test(f[1].trim()))
    .map((f) => ({ id: f[1].trim(), name: f[1].trim(), desc: clean(f[2]), host: f[3].trim(), port: +f[4] || null }));
}

/** P25Hosts / NXDNHosts: number<TAB>address<TAB>port. Only plain numbers (what the gateways' Startup takes). */
export function parseNumbered(text) {
  return lines(text).map((l) => l.split(/\s+/)).filter((f) => f.length >= 2 && /^\d{1,5}$/.test(f[0]) && +f[0] >= 1 && +f[0] <= 65535)
    .map((f) => ({ id: String(+f[0]), name: String(+f[0]), desc: '', host: f[1], port: +f[2] || null }));
}

/** DPlus/DCS/DExtra_Hosts: NAME<TAB>address; XLXHosts: 001;address;port. */
export function parseDstar(files) {
  const out = [];
  for (const [prefix, text] of files) {
    for (const l of lines(text)) {
      if (prefix === 'XLX') {
        const f = l.split(';');
        if (/^\d{3}$/.test(f[0])) out.push({ id: `XLX${f[0]}`, name: `XLX${f[0]}`, desc: 'XLX (any call sign)', host: f[1] || '', port: null });
      } else {
        const f = l.split(/\s+/);
        if (new RegExp(`^${prefix}\\d{3}$`).test(f[0])) out.push({ id: f[0], name: f[0], desc: prefix === 'REF' ? 'DPlus (registered call signs only)' : prefix === 'DCS' ? 'DCS (any call sign)' : 'DExtra (any call sign)', host: f[1] || '', port: null });
      }
    }
  }
  const seen = new Set();
  return out.filter((r) => !seen.has(r.id) && seen.add(r.id)).sort((a, b) => a.id.localeCompare(b.id));
}

/** M17Hosts.txt: M17-XXX (or URFxxx, multi-mode reflectors that take M17 too) address port. */
export function parseM17(text) {
  return lines(text).map((l) => l.split(/\s+/)).filter((f) => f.length >= 2 && /^(M17-[A-Z0-9]{3}|URF[A-Z0-9]{3})$/.test(f[0]))
    .map((f) => ({ id: f[0], name: f[0], desc: f[0].startsWith('URF') ? 'URF (multi-mode, takes M17)' : '', host: f[1], port: +f[2] || 17000 }));
}

/** BrandMeister: {"91":"World-wide",...}. TGIF: [{id,name,description(base64)}]. */
export function parseTalkgroups(json, net) {
  let d;
  try { d = typeof json === 'string' ? JSON.parse(json) : json; } catch { return []; }
  const rows = net === 'DMR-BM'
    ? Object.entries(d || {}).map(([id, name]) => ({ id, name: clean(name) }))
    : (Array.isArray(d) ? d : []).map((t) => {
      let desc = '';
      try { desc = clean(Buffer.from(String(t.description || ''), 'base64').toString('utf8')); } catch { /* not base64 */ }
      return { id: String(t.id), name: clean(t.name), desc };
    });
  // Shown as the number (what goes in Talkgroups), with the talkgroup's name as its description.
  return rows.filter((r) => /^\d{1,8}$/.test(r.id))
    .map((r) => ({ id: r.id, name: r.id, desc: clean([r.name, r.desc].filter(Boolean).join(' · '), 120), host: '', port: null }))
    .sort((a, b) => +a.id - +b.id);
}

/**
 * rooms(list) -> { list, title, source, updated, items, note? }. opts: mmdvmDir, cacheDir, fetch.
 */
export function roomLists({ mmdvmDir = '/var/lib/mmdvm', cacheDir, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const pending = new Map();
  const read = (f) => { try { return fs.readFileSync(path.join(mmdvmDir, f), 'utf8'); } catch { return null; } };
  const mtime = (f) => { try { return fs.statSync(path.join(mmdvmDir, f)).mtimeMs; } catch { return null; } };

  async function online(list) {
    const file = path.join(cacheDir, `rooms-${list}.cache`);
    let st = null;
    try { st = fs.statSync(file); } catch { /* none yet */ }
    if (st && now() - st.mtimeMs < DAY) return { text: fs.readFileSync(file, 'utf8'), updated: st.mtimeMs };
    if (!pending.has(list)) {
      pending.set(list, (async () => {
        try {
          const r = await fetchImpl(ONLINE[list], { headers: { 'User-Agent': 'hamVCR (+https://hamvcr.com)' }, signal: AbortSignal.timeout(15000) });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const text = await r.text();
          if (text.length > MAX_BYTES) throw new Error('list too large');
          fs.mkdirSync(cacheDir, { recursive: true });
          fs.writeFileSync(file + '.tmp', text);
          fs.renameSync(file + '.tmp', file);
          return { text, updated: now() };
        } finally { pending.delete(list); }
      })());
    }
    try { return await pending.get(list); } catch (e) {
      if (st) return { text: fs.readFileSync(file, 'utf8'), updated: st.mtimeMs, note: `Could not refresh (${e.message}); showing the copy from ${new Date(st.mtimeMs).toISOString().slice(0, 10)}.` };
      throw new Error(`Could not download the list: ${e.message}`);
    }
  }

  return async function rooms(list) {
    if (!LISTS[list]) throw new Error('Unknown list');
    const base = { list, title: LISTS[list] };
    const local = (f, parse) => {
      const text = read(f);
      if (text == null) return { ...base, source: f, updated: null, items: [], note: `${f} is not on this computer: DVSwitch (Settings: DMR, Fusion, P25, NXDN or D-STAR) brings it and keeps it up to date.` };
      return { ...base, source: `${mmdvmDir}/${f}`, updated: mtime(f), items: parse(text) };
    };
    if (list === 'YSF') return local('YSFHosts.txt', parseYsf);
    if (list === 'P25') return local('P25Hosts.txt', parseNumbered);
    if (list === 'NXDN') return local('NXDNHosts.txt', parseNumbered);
    if (list === 'DSTAR') {
      const files = [['REF', 'DPlus_Hosts.txt'], ['DCS', 'DCS_Hosts.txt'], ['XRF', 'DExtra_Hosts.txt'], ['XLX', 'XLXHosts.txt']].map(([p, f]) => [p, read(f), f]);
      if (files.every(([, t]) => t == null)) return local('DPlus_Hosts.txt', () => []);
      return { ...base, source: `${mmdvmDir}/DPlus, DCS, DExtra and XLX host files`, updated: Math.max(...files.map(([, , f]) => mtime(f) || 0)) || null, items: parseDstar(files.filter(([, t]) => t != null)) };
    }
    const got = await online(list);
    const items = list === 'M17' ? parseM17(got.text) : parseTalkgroups(got.text, list);
    return { ...base, source: ONLINE[list], updated: got.updated, items, ...(got.note ? { note: got.note } : {}) };
  };
}

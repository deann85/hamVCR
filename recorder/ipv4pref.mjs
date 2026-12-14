// Prefer IPv4 when this network's IPv6 doesn't reach the internet.
//
// DVSwitch's services all wait for its internet check (netcheck: wget https://google.com/robots.txt).
// On a phone hotspot or a home router (T-Mobile Home Internet and others) the computer gets a public
// IPv6 address, but IPv6 traffic goes nowhere: wget tries IPv6 first, hangs, the check fails and
// DVSwitch never starts. Adding "precedence ::ffff:0:0/96 100" to /etc/gai.conf makes programs try
// IPv4 first. hamvcr-apply (root) calls ensureIpv4() before it starts DVSwitch; it only changes
// gai.conf when IPv6 really fails and IPv4 really works, and keeps a copy of the old file.

import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

export const GAI = process.env.HAMVCR_GAI || '/etc/gai.conf';
export const GAI_LINE = 'precedence ::ffff:0:0/96  100';
const PROBE = 'https://google.com/robots.txt'; // what DVSwitch's netcheck fetches

/** Does gai.conf already prefer IPv4 (an active, uncommented line)? */
export function hasPref(text) {
  return /^[ \t]*precedence[ \t]+::ffff:0:0\/96[ \t]+100[ \t]*$/m.test(text || '');
}

/** gai.conf text with the IPv4 line added (once). */
export function addPref(text) {
  if (hasPref(text)) return text;
  const t = text || '';
  return `${t}${t && !t.endsWith('\n') ? '\n' : ''}\n# Added by hamVCR: prefer IPv4. This network's IPv6 did not reach the internet,\n# so DVSwitch's internet check hung. Delete these two lines to undo.\n${GAI_LINE}\n`;
}

/** A public IPv6 address (not loopback, link-local fe80::/10 or private fc00::/7)? Only then is IPv6 tried at all. */
export function hasPublicV6(ifaces = os.networkInterfaces()) {
  for (const list of Object.values(ifaces || {})) {
    for (const a of list || []) {
      if (a.internal || (a.family !== 'IPv6' && a.family !== 6)) continue;
      const first = parseInt(String(a.address).split(':')[0] || '0', 16);
      if ((first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00 || a.address === '::1') continue;
      return true;
    }
  }
  return false;
}

/** The decision, separate from the probing (tested). */
export function decide({ publicV6, already, v6ok, v4ok }) {
  if (already) return 'already';
  if (!publicV6) return 'no-ipv6';
  if (v6ok) return 'ipv6-works';
  if (!v4ok) return 'offline'; // neither works: gai.conf is not the problem
  return 'set';
}

function reach(flag) {
  try {
    execFileSync('wget', [flag, '-q', '--spider', '--tries=1', '--timeout=6', PROBE], { stdio: 'ignore', timeout: 15000 });
    return true;
  } catch { return false; }
}

/**
 * Checks and, when IPv6 fails but IPv4 works, writes gai.conf. Returns { action, message }.
 * Never throws: a problem here must not stop the apply.
 */
export function ensureIpv4({ dry = false } = {}) {
  try {
    let text = '';
    try { text = fs.readFileSync(GAI, 'utf8'); } catch { /* no file yet: fine */ }
    const already = hasPref(text);
    const publicV6 = !already && hasPublicV6();
    const v6ok = !already && publicV6 && reach('-6');
    const v4ok = !already && publicV6 && !v6ok && reach('-4');
    const action = decide({ publicV6, already, v6ok, v4ok });
    if (action !== 'set' || dry) return { action };
    if (fs.existsSync(GAI) && !fs.existsSync(GAI + '.before-hamvcr')) fs.copyFileSync(GAI, GAI + '.before-hamvcr');
    fs.writeFileSync(GAI + '.tmp', addPref(text), { mode: 0o644 });
    fs.renameSync(GAI + '.tmp', GAI);
    return { action, message: "this network's IPv6 doesn't reach the internet, so this computer now prefers IPv4 (/etc/gai.conf)" };
  } catch (e) {
    return { action: 'error', message: `could not check IPv6: ${e.message}` };
  }
}

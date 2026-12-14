import test from 'node:test';
import assert from 'node:assert';
import { hasPref, addPref, hasPublicV6, decide, GAI_LINE } from './ipv4pref.mjs';

const debianGai = '# Configuration for getaddrinfo(3).\n#\n#precedence ::ffff:0:0/96  100\n#scopev4 ::ffff:169.254.0.0/112  2\n';

test('ipv4pref: a commented-out line does not count, an active one does', () => {
  assert.equal(hasPref(debianGai), false);
  assert.equal(hasPref(''), false);
  assert.equal(hasPref(debianGai + '\nprecedence ::ffff:0:0/96  100\n'), true);
  assert.equal(hasPref('precedence ::ffff:0:0/96 100'), true);
  assert.equal(hasPref('  precedence\t::ffff:0:0/96\t100  \n'), true);
});

test('ipv4pref: the line is added once, the rest of the file kept', () => {
  const once = addPref(debianGai);
  assert.ok(once.startsWith(debianGai));
  assert.ok(once.includes('\n' + GAI_LINE + '\n'));
  assert.equal(hasPref(once), true);
  assert.equal(addPref(once), once);
  assert.equal(hasPref(addPref('')), true);
  assert.ok(addPref('no newline').startsWith('no newline\n'));
});

test('ipv4pref: only a public IPv6 address makes IPv6 matter', () => {
  const v6 = (address) => ({ eth0: [{ family: 'IPv4', address: '192.168.12.109', internal: false }, { family: 'IPv6', address, internal: false }] });
  assert.equal(hasPublicV6(v6('2607:fb90:4286:fa7d::1')), true); // T-Mobile
  assert.equal(hasPublicV6(v6('2600:1004:b35f:7c9b::2')), true); // Verizon hotspot
  assert.equal(hasPublicV6(v6('fe80::130f:dedd:733a:2c31')), false); // link-local
  assert.equal(hasPublicV6(v6('fdfe:5e6c:2e69:98de::1')), false); // private (ULA)
  assert.equal(hasPublicV6({ lo: [{ family: 'IPv6', address: '::1', internal: true }] }), false);
  assert.equal(hasPublicV6({ eth0: [{ family: 6, address: '2001:db8::5', internal: false }] }), true); // older Node: family as a number
});

test('ipv4pref: gai.conf changes only when IPv6 fails and IPv4 works', () => {
  assert.equal(decide({ already: true, publicV6: true, v6ok: false, v4ok: true }), 'already');
  assert.equal(decide({ already: false, publicV6: false, v6ok: false, v4ok: true }), 'no-ipv6');
  assert.equal(decide({ already: false, publicV6: true, v6ok: true, v4ok: true }), 'ipv6-works');
  assert.equal(decide({ already: false, publicV6: true, v6ok: false, v4ok: false }), 'offline');
  assert.equal(decide({ already: false, publicV6: true, v6ok: false, v4ok: true }), 'set');
});

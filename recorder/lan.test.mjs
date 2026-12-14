import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sameLink, isLan } from './settings.mjs';

const ifaces = {
  lo: [{ address: '::1', family: 'IPv6', internal: true, cidr: '::1/128' }],
  wlan0: [
    { address: '10.223.223.140', family: 'IPv4', internal: false, cidr: '10.223.223.140/24' },
    { address: '2600:1004:b35f:7c9b:47e6:1c9f:3604:c225', family: 'IPv6', internal: false, cidr: '2600:1004:b35f:7c9b:47e6:1c9f:3604:c225/64' },
  ],
  wg44: [
    { address: '44.27.143.217', family: 'IPv4', internal: false, cidr: '44.27.143.217/24' },
    { address: '2001:db8:44::217', family: 'IPv6', internal: false, cidr: '2001:db8:44::217/64' },
  ],
};
const node = '2600:1004:b35f:7c9b:47e6:1c9f:3604:c225';

test('a phone on the same Wi-Fi over IPv6 is home', () => {
  assert.equal(sameLink(node, '2600:1004:b35f:7c9b:706b:1162:13fd:7bd1', ifaces), true);
  assert.equal(sameLink(`::ffff:${'10.223.223.140'}`, '::ffff:10.223.223.20', ifaces), false); // IPv4 is isLan's job
  assert.equal(isLan('10.223.223.20'), true);
});

test('another IPv6 network, a tunnel subnet, or public IPv4 neighbours are not', () => {
  assert.equal(sameLink(node, '2600:1004:b35f:7c9a::1', ifaces), false);
  assert.equal(sameLink(node, '2a00:1450:4001:80b::200e', ifaces), false);
  assert.equal(sameLink('2001:db8:44::217', '2001:db8:44::9', ifaces), false); // wg44
  assert.equal(sameLink('44.27.143.217', '44.27.143.9', ifaces), false);
  assert.equal(sameLink('2600:1004:b35f:7c9b::dead', '2600:1004:b35f:7c9b::1', ifaces), false); // not one of our addresses
  assert.equal(sameLink(node, 'garbage', ifaces), false);
  assert.equal(sameLink('2600:1004:b35f:7c9b:0:0:0:1', '2600:1004:b35f:7c9b::2', { eth0: [{ address: '2600:1004:b35f:7c9b::1', family: 'IPv6', cidr: '2600:1004:b35f:7c9b::1/64' }] }), true);
});

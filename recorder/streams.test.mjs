import test from 'node:test';
import assert from 'node:assert/strict';
import { extraStreams, validateStreams, renderStream, streamUnits, dmrIdFor, usrpPort, shiftDvswitchIni, MAX_EXTRA } from './streams.mjs';
import { normalizeStreams } from './settings.mjs';

const stock = {
  mmdvm: '[General]\nCallsign=N0CALL\nId=1234567\n\n[Log]\nFilePath=/var/log/mmdvm\nFileRoot=MMDVM_Bridge\n\n[DMR Network]\nEnable=0\nAddress=x\nPort=62031\nLocal=62032\nPassword=passw0rd\n\n[System Fusion Network]\nEnable=0\nLocalPort=3200\nGatewayPort=4200\n',
  dvswitch: '[DMR]\naddress = 127.0.0.1             ; to\ntxPort = 31100                  ; Port\nrxPort = 31103                  ; Port\n[YSF]\ntxPort = 35100\nrxPort = 35103\ntxWidePort = 35105\nRemotePort = 6073\n[QUANTAR]\nquantarPort = 1994\nlogFilePath = /var/log/dvswitch/Quantar_Bridge.log\n',
  ab: 'include = dvsm.macro\n[GENERAL]\nuseEmulator = false ; x\npcmPort = 2222 ; x\n[AMBE_AUDIO]\ntxPort = 35103 ; x\nrxPort = 35100 ; x\nambeMode = YSFN ; x\n[USRP]\ntxPort = 40001 ; x\nrxPort = 40002 ; x\n[DV3000]\naddress = /dev/ttyUSB0\nserial = true\n',
  ysf: '[General]\nCallsign=N0CALL\nRptPort=3200\nLocalPort=4200\n[Log]\nFilePath=/var/log/mmdvm\n[Network]\nStartup=GB-CQ-UK\n[YSF Network]\nPort=42000\n[FCS Network]\nPort=42001\n[Remote Commands]\nPort=6073\n',
  p25: '[General]\nRptPort=32010\nLocalPort=42020\n[Network]\nPort=42010\n[Remote Commands]\nPort=6074\n',
  nxdn: '[General]\nRptPort=14021\nLocalPort=14020\n[Network]\nPort=14050\n[Remote Commands]\nPort=6075\n',
};
const home = { call: 'N0DEMO', source: 'dvswitch', mode: 'YSF', dmrId: 3100001, ssid: 98, ysf: { reflector: 'GB-CQ-UK' }, dmr: { server: '3102.master.brandmeister.network', port: 62031, password: 'pw;1', talkgroups: [91] } };

test('extra streams: numbered 1..3 by position, switched-off ones skipped', () => {
  const c = { ...home, streams: [{ mode: 'YSF', ysf: { reflector: 'A' } }, { mode: 'P25', enabled: false, p25: { reflector: 10200 } }, { mode: 'NXDN', nxdn: { reflector: 65000 } }] };
  assert.deepEqual(extraStreams(c).map((s) => [s.k, s.mode]), [[1, 'YSF'], [3, 'NXDN']]);
  assert.equal(usrpPort(0), 40001);
  assert.equal(usrpPort(3), 40301);
  assert.equal(MAX_EXTRA, 3);
});

test('validateStreams: modes, DMR needs a server and its own hotspot number', () => {
  validateStreams({ ...home, streams: [{ mode: 'YSF', ysf: { reflector: 'US-America-Link' } }, { mode: 'M17', m17: { host: 'm17.example.org', port: 17000, module: 'C' } }] });
  assert.throws(() => validateStreams({ ...home, streams: [{ mode: 'DSTAR' }] }), /mode must be/);
  assert.throws(() => validateStreams({ ...home, streams: [1, 2, 3, 4].map(() => ({ mode: 'YSF', ysf: { reflector: 'A' } })) }), /At most 3/);
  assert.throws(() => validateStreams({ ...home, streams: [{ mode: 'YSF', ysf: { reflector: '' } }] }), /Stream 2: Fusion room/);
  assert.throws(() => validateStreams({ ...home, dmr: undefined, streams: [{ mode: 'DMR', dmr: { talkgroups: [3100] } }] }), /set up DMR/);
  // main uses SSID 98: a stream asking for 98 clashes; the default 91, 92 don't
  assert.throws(() => validateStreams({ ...home, streams: [{ mode: 'DMR', ssid: 98, dmr: { talkgroups: [3100] } }] }), /already used/);
  validateStreams({ ...home, streams: [{ mode: 'DMR', dmr: { talkgroups: [3100] } }, { mode: 'DMR', dmr: { talkgroups: [91] } }] });
  assert.equal(dmrIdFor(home, { k: 2 }), 310000192);
});

test('DVSwitch.ini: every port moved up by k*100, comments kept, log moved', () => {
  const out = shiftDvswitchIni(stock.dvswitch, 2, '/var/log/hamvcr-dvs/2');
  assert.match(out, /^txPort = 31300                  ; Port$/m);
  assert.match(out, /^rxPort = 35303$/m);
  assert.match(out, /^txWidePort = 35305$/m);
  assert.match(out, /^RemotePort = 6273$/m);
  assert.match(out, /^quantarPort = 2194$/m);
  assert.match(out, /^logFilePath = \/var\/log\/hamvcr-dvs\/2\/Quantar_Bridge.log$/m);
  assert.match(out, /^address = 127.0.0.1/m);
});

test('renderStream: YSF stream 1 gets its own ports, room, log and USRP port, software decoder', () => {
  const [s] = extraStreams({ ...home, streams: [{ mode: 'YSF', name: 'America', ysf: { reflector: 'US-AMERICA' } }] });
  const { files, gateway } = renderStream(home, s, stock);
  assert.equal(gateway, 'ysf');
  assert.match(files['MMDVM_Bridge.ini'], /^LocalPort=3300$/m);
  assert.match(files['MMDVM_Bridge.ini'], /^GatewayPort=4300$/m);
  assert.match(files['MMDVM_Bridge.ini'], /^FilePath=\/var\/log\/hamvcr-dvs\/1$/m);
  assert.match(files['MMDVM_Bridge.ini'], /^Callsign=N0DEMO$/m);
  assert.match(files['YSFGateway.ini'], /^Startup=US-AMERICA$/m);
  assert.match(files['YSFGateway.ini'], /^RptPort=3300$/m);
  assert.match(files['YSFGateway.ini'], /^Port=42100$/m);
  assert.match(files['YSFGateway.ini'], /^Port=6173$/m);
  assert.match(files['Analog_Bridge.ini'], /^txPort = 40101 /m);
  assert.match(files['Analog_Bridge.ini'], /^txPort = 35203 /m);
  assert.match(files['Analog_Bridge.ini'], /^pcmPort = 2322 /m);
  assert.match(files['Analog_Bridge.ini'], /^serial = false/m);
  assert.match(files['Analog_Bridge.ini'], /^address = 127.0.0.1/m);
  assert.equal(files['dvsm.macro'], '[MACROS]\n');
  assert.deepEqual(streamUnits(s), ['hamvcr-dvs-mmdvm@1', 'hamvcr-dvs-ab@1', 'hamvcr-dvs-ysfgw@1']);
});

test('renderStream: DMR stream signs in with its own ID and talkgroups, keeps the password as is', () => {
  const [, s] = extraStreams({ ...home, streams: [{ mode: 'YSF', ysf: { reflector: 'A' } }, { mode: 'DMR', dmr: { talkgroups: [3147, 31470] } }] });
  const { files, gateway } = renderStream(home, s, stock);
  assert.equal(gateway, null);
  assert.match(files['MMDVM_Bridge.ini'], /^Id=310000192$/m);
  assert.match(files['MMDVM_Bridge.ini'], /^Options=TS2=3147,31470;DIAL=0;VOICE=0;TIMER=0$/m);
  assert.match(files['MMDVM_Bridge.ini'], /^Local=62232$/m);
  assert.match(files['MMDVM_Bridge.ini'], /^Password=pw;1$/m);
  assert.match(files['Analog_Bridge.ini'], /^ambeMode = DMR /m);
  assert.match(files['Analog_Bridge.ini'], /^txPort = 31303 /m);
  assert.deepEqual(streamUnits(s), ['hamvcr-dvs-mmdvm@2', 'hamvcr-dvs-ab@2']);
  assert.deepEqual(streamUnits({ k: 3, mode: 'M17' }), []);
});

test('Settings page input is normalised', () => {
  const [a, b, c] = normalizeStreams([
    { mode: 'dmr', name: ' TN ', dmr: { talkgroups: '3147, 31470' }, ssid: '95' },
    { mode: 'M17', m17: { host: 'm17.example.org', port: '', module: 'c' }, enabled: false },
    { mode: 'P25', p25: { reflector: '10200' } },
  ]);
  assert.deepEqual(a, { enabled: true, name: 'TN', mode: 'DMR', dmr: { talkgroups: [3147, 31470] }, ssid: 95 });
  assert.deepEqual(b.m17, { host: 'm17.example.org', port: 17000, module: 'C', reflector: '' });
  assert.equal(b.enabled, false);
  assert.deepEqual(c.p25, { reflector: 10200 });
  assert.equal(normalizeStreams([1, 2, 3, 4, 5].map(() => ({ mode: 'YSF' }))).length, 3);
});

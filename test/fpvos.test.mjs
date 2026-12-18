import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseFpvosBundle, FPVOS_AR9311, matchesFpvosAr9311 } from '../devices/fpvos-ar9311.js';
import { prepareFirmware, evaluateSelection, flashFirmware } from '../flasher.js';
import { profileForDevice, getProfile } from '../devices/index.js';
import { CMD, crc32, Session, encodeFrame, TimeoutError } from '../transports/ascent.js';
import { storedZip } from './fixtures.mjs';
import { FPVOS_P1_AIR, parseP1Bundle } from '../devices/fpvos-p1-air.js';
import { parseP1GndBundle, FPVOS_P1_GND } from '../devices/fpvos-p1-gnd.js';
import { fpvosCommit, p1RootIssues } from '../devices/p1-root.js';
import { FPVOS_P1_AIO, parseP1AioBundle } from '../devices/fpvos-p1-aio.js';
import { WebSerialLink } from '../transports/web-serial.js';
import { FPVOS_REBOOT_VERIFY, FPVOS_INSTALL } from '../stages/fpvos.js';
import { FPVOS_STEADYDIGITAL, parseFpvosBundle as parseSteadyDigitalBundle } from '../devices/fpvos-steadydigital.js';

const sha = (b) => createHash('sha256').update(b).digest('hex');
function bundle(kind = 0, board = 485) {
  const payloads = kind === 0 ? [Buffer.from('kernel'), Buffer.from('dtb'), Buffer.from('root')]
    : [Buffer.alloc(0x600000), Buffer.alloc(0x60000)];
  const h = Buffer.alloc(512);
  h.write('FPVOSUP1');
  [1, board, 512 + payloads.reduce((n, p) => n + p.length, 0), payloads.length].forEach((n, i) => h.writeUInt32LE(n, 8 + i * 4));
  h.write('development', 24); h.writeUInt32LE(kind, 88);
  payloads.forEach((p, i) => {
    const o = 96 + 104 * i;
    h.write((board === 485 ? ['kernel.img', 'ascent-gnd485.dtb', 'rootfs.cpio.uboot']
      : board === 21316 ? ['kernel.img', 'skyzone-steadydigital.dtb', 'rootfs.squashfs']
        : board === 1345405257 ? ['kernel.img', 'betafpv-p1-aio.dtb', 'rootfs.squashfs']
          : ['kernel.img', 'betafpv-p1-air.dtb', 'rootfs.squashfs'])[i], o);
    h.writeUInt32LE(p.length, o + 32); h.write(sha(p), o + 36);
  });
  h.writeUInt32LE(crc32(h), 508);
  return Buffer.concat([h, ...payloads]);
}
function fixHeader(b) { b.fill(0, 508, 512); b.writeUInt32LE(crc32(b.subarray(0, 512)), 508); return b; }
const info = { name: 'fpvOS updater', hardware: 'Gnd485', serial: 'fpvos-ar9311', status: 0, maxChunk: 1024,
  firmware: 'fpvOS unsigned development updates', detail: 'clean RAM mode' };
const p1Info = { ...info, hardware: 'P1_SKY', serial: 'fpvos-p1-air', sdk: '2026.11.beta1+gee0531f0' };
const aioInfo = { ...info, hardware: 'P1_AIO', serial: 'fpvos-p1-aio' };

test('P1 board contents select its profile regardless of filename, with shared USB IDs', async () => {
  const image = await prepareFirmware(new File([bundle(0, 1345409867)], 'renamed-vrx.fwu'));
  assert.equal(image.parsed.profileId, 'fpvos-p1-air');
  assert.deepEqual(image.parsed.errors, []);
  assert.equal(profileForDevice(p1Info, FPVOS_AR9311.meta.usb[0]), FPVOS_P1_AIR);
  assert.equal(profileForDevice(info, FPVOS_P1_AIR.meta.usb[0]), FPVOS_AR9311);
  assert.equal(evaluateSelection({ info: p1Info, profile: FPVOS_P1_AIR, image }).canFlash, true);
  assert.equal(evaluateSelection({ info, profile: FPVOS_AR9311, image }).canFlash, false);
  for (const change of [{ hardware: 'Gnd485' }, { serial: 'fpvos-ar9311' }, { name: 'P1_SKY' }, { status: -1 }]) {
    assert.equal(profileForDevice({ ...p1Info, ...change }), null);
  }
  assert.ok((await parseFpvosBundle(image.bytes)).errors.length);
  assert.ok((await parseP1Bundle(bundle())).errors.length);
  const zipped = await prepareFirmware(new File([storedZip([['release/p1.fwu', image.bytes]])], 'p1.zip'));
  assert.equal(zipped.parsed.profileId, 'fpvos-p1-air');
  const mixed = new File([storedZip([['p1.fwu', image.bytes], ['vrx.fwu', bundle()]])], 'mixed.zip');
  await assert.rejects(prepareFirmware(mixed, { profile: FPVOS_P1_AIR }), /multiple/);
});

test('P1 rejects restore/root-only bundles, VRX component names, corruption and P1 capacity overflow', async () => {
  for (const edit of [
    (b) => b.writeUInt32LE(1, 88), (b) => b.writeUInt32LE(2, 88),
    (b) => b.writeUInt32LE(2, 20), (b) => b.write('ascent-gnd485.dtb', 200),
    (b) => b.write('rootfs.cpio.uboot', 304), (b) => b.writeUInt32LE(65537, 232),
    (b) => b.writeUInt32LE(8388609, 336), (b) => b.writeUInt32LE(6291457, 128),
    (b) => b[512] ^= 1, (b) => b[92] = 1,
  ]) {
    const b = bundle(0, 1345409867); edit(b);
    assert.ok((await parseP1Bundle(fixHeader(b))).errors.length);
  }
});

test('P1 installs once and verifies postboot hash; a VRX recovery identity never receives a bundle', async () => {
  const image = await prepareFirmware(new File([bundle(0, 1345409867)], 'p1.fwu'));
  for (const opts of [{}, { lostEnd: true }, { wrongHash: true }, { cleanInfo: info }]) {
    const session = fakeSession(image, { unitInfo: p1Info, ...opts });
    const result = flashFirmware(session, FPVOS_P1_AIR, image, { info: p1Info });
    if (opts.wrongHash || opts.cleanInfo) await assert.rejects(result, /update mode|SHA-256|identity/);
    else assert.equal((await result).firmware, image.parsed.sha256);
    assert.equal(session.calls.filter((c) => c === CMD.FILE_START).length, opts.cleanInfo ? 0 : 1);
    assert.equal(session.calls.filter((c) => c === CMD.FILE_END).length, opts.cleanInfo ? 0 : 1);
  }
});

test('fpvOS versions name their commit', () => {
  assert.equal(fpvosCommit('2026.11.beta1+gee0531f0'), 'ee0531f0');
  assert.equal(fpvosCommit('2026.11.beta1+g70b18057-hudexpo'), '70b18057');
  assert.equal(fpvosCommit('2026.11-3-g215bf29'), '215bf29');
  assert.equal(fpvosCommit('2026.11-3-g215bf29-dirty'), '215bf29');
  for (const sdk of ['development', '', undefined, '2026.11.beta1', 'gee0531f0']) assert.equal(fpvosCommit(sdk), null);
  assert.deepEqual(p1RootIssues({ sdk: '2026.11.beta1+g215bf295' }), []);
  assert.deepEqual(p1RootIssues({ sdk: '2026.11.beta1+g8f40bc87-dirty' }), []);
  // a release built on its tag reports the tag alone: 2026.12 on carries the root on flash
  for (const sdk of ['2026.12.alpha1', '2026.12.alpha3', '2026.12.beta1', '2026.12.beta1.1', '2026.12', '2027.01.alpha1'])
    assert.deepEqual(p1RootIssues({ sdk }), [], sdk);
  for (const sdk of ['2026.11.beta1', '2026.10.beta4.1', '2026.12.alpha3-dirty', '2026.12.alpha3+gdeadbeef', '2026.1'])
    assert.equal(p1RootIssues({ sdk })[0]?.level, 'error', sdk);
});

test('a P1 on fpvOS from before the root moved to flash is stopped before anything is sent, unless ?dev', async () => {
  const air = await prepareFirmware(new File([bundle(0, 1345409867)], 'p1.fwu'));
  const g = bundle(0, 1345406788); g.fill(0, 200, 232); g.write('p1-gnd.dtb', 200);
  const gnd = await prepareFirmware(new File([fixHeader(g)], 'gnd.fwu'));
  assert.deepEqual(gnd.parsed.errors, []);
  const gndInfo = { ...info, hardware: 'P1_GND', serial: 'fpvos-p1-gnd', firmware: '5'.repeat(64), detail: 'normal mode' };
  for (const [profile, image, unit] of [[FPVOS_P1_AIR, air, p1Info], [FPVOS_P1_GND, gnd, gndInfo]]) {
    assert.equal(evaluateSelection({ info: { ...unit, sdk: '2026.11.beta1+gee0531f0' }, profile, image }).canFlash, true);
    // the bench unit of 2026-12-09: a build from before 215bf29, its recovery from 255c30b
    for (const sdk of ['2026.11.beta1+g70b18057-hudexpo', '2026.11.beta1+g255c30bf', 'development', undefined]) {
      const old = { ...unit, sdk };
      const plan = evaluateSelection({ info: old, profile, image });
      assert.equal(plan.canFlash, false);
      assert.match(plan.issues.find((i) => i.level === 'error').text, /^This unit needs to be installed from its stock firmware: switch it back to stock in Configuration/);
      const dev = evaluateSelection({ info: old, profile, image, developer: true });
      assert.equal(dev.canFlash, true);
      assert.ok(dev.issues.some((i) => i.level === 'warn' && /215bf29/.test(i.text)));
    }
  }
  // the unit's own recovery, after the clean restart, is what installs: an old one stops the flash there
  const old = { sdk: '2026.11.beta1+g255c30bf' };
  let session = fakeSession(air, { unitInfo: p1Info, cleanInfo: old });
  await assert.rejects(flashFirmware(session, FPVOS_P1_AIR, air, { info: p1Info }), /needs to be installed from its stock firmware/);
  assert.equal(session.calls.filter((c) => c === CMD.FILE_START).length, 0);
  session = fakeSession(air, { unitInfo: p1Info, cleanInfo: old });
  await assert.rejects(flashFirmware(session, FPVOS_P1_AIR, air, { info: { ...p1Info, ...old } }), /validated image/);
  assert.equal(session.calls.length, 0);
  session = fakeSession(air, { unitInfo: { ...p1Info, ...old } });
  assert.equal((await flashFirmware(session, FPVOS_P1_AIR, air, { info: { ...p1Info, ...old }, developer: true })).firmware, air.parsed.sha256);
});

test('shared USB reconnect rejects the other board before allowing further commands', async () => {
  const original = globalThis.navigator;
  const old = { getInfo: () => FPVOS_P1_AIR.meta.usb[0] };
  const wrong = { getInfo: old.getInfo, identity: info };
  const right = { getInfo: old.getInfo, identity: p1Info };
  let ports = [wrong];
  const opened = [];
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { serial: { getPorts: async () => ports } } });
  try {
    const link = new WebSerialLink(old);
    link.open = async () => { opened.push(link.port); };
    link.close = async () => { if (link.port === wrong) ports = [right]; };
    await link.reopen({ timeoutMs: 3000, acceptDevice: async () => FPVOS_P1_AIR.meta.identity.matches(link.port.identity) });
    assert.deepEqual(opened, [wrong, right]);
    assert.equal(link.port, right);
  } finally { Object.defineProperty(globalThis, 'navigator', { configurable: true, value: original }); }
});

test('shared USB reconnect prefers the original port and does not guess among other units', async () => {
  const original = globalThis.navigator;
  const first = {}, second = {}, stale = {};
  for (const p of [first, second, stale]) p.getInfo = () => FPVOS_P1_AIR.meta.usb[0];
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { serial: { getPorts: async () => [first, second] } } });
  try {
    for (const current of [second, stale]) {
      const link = new WebSerialLink(current);
      const opened = [];
      link.open = async () => { opened.push(link.port); };
      link.close = async () => {};
      const result = link.reopen({ timeoutMs: 10 });
      if (current === stale) { await assert.rejects(result, /did not come back/); assert.deepEqual(opened, []); }
      else { await result; assert.deepEqual(opened, [second]); }
    }
  } finally { Object.defineProperty(globalThis, 'navigator', { configurable: true, value: original }); }
});

test('AR9311 bundles validate lengths, ordered components, CRC and SHA without signatures or version ordering', async () => {
  for (const kind of [0, 1]) {
    const b = bundle(kind), parsed = await parseFpvosBundle(b);
    assert.deepEqual(parsed.errors, []); assert.equal(parsed.sha256, sha(b)); assert.equal(parsed.kind, kind);
    const image = await prepareFirmware(new File([b], 'renamed.fwu'));
    assert.equal(image.parsed.profileId, 'fpvos-ar9311');
    assert.equal(evaluateSelection({ info, profile: FPVOS_AR9311, image }).canFlash, true);
  }
});

test('bundle parser rejects corruption, other boards, root-only policy, malformed manifests and trailing bytes', async () => {
  const cases = [Buffer.alloc(8), bundle().subarray(0, 511), Buffer.concat([bundle(), Buffer.of(1)])];
  for (const edit of [(b) => b[512] ^= 1, (b) => b.writeUInt32LE(486, 12), (b) => b.writeUInt32LE(1, 20),
    (b) => b.writeUInt32LE(2, 88), (b) => b[92] = 1, (b) => b[196] = 1,
    (b) => b.writeUInt32LE(0xffffffff, 128), (b) => b.write('rootfs.ubi', 96), (b) => b.fill(65, 24, 88)]) {
    const b = bundle(); edit(b); cases.push(fixHeader(b));
  }
  const badCrc = bundle(); badCrc[508] ^= 1; cases.push(badCrc);
  for (const b of cases) assert.ok((await parseFpvosBundle(b)).errors.length);
});

test('fpvOS service identity excludes stock-kernel backend and incomplete stock identities cannot bootstrap', async () => {
  assert.equal(profileForDevice(info, FPVOS_AR9311.meta.usb[0]), FPVOS_AR9311);
  for (const change of [{ serial: 'fpvos-ar9311-vendor' }, { hardware: 'Gnd486' }, { name: 'Ascent_VRX' }, { status: -1 }]) {
    assert.equal(matchesFpvosAr9311({ ...info, ...change }), false);
  }
  const image = await prepareFirmware(new File([bundle()], 'fpvos-ar9311.fwu'));
  assert.equal(evaluateSelection({ info: { name: 'Ascent_VRX' }, profile: getProfile('ascent-vrx'), image }).canFlash, false);
});

function fakeSession(image, opts = {}) {
  const unitInfo = opts.unitInfo ?? info;
  const calls = []; let installed = false, received = 0;
  const session = { calls, reset() {}, attach() {}, deviceInfo: async () => installed
    ? opts.after ?? { ...unitInfo, firmware: opts.wrongHash ? '0'.repeat(64) : image.parsed.sha256 }
    : { ...unitInfo, maxChunk: 128, ...opts.cleanInfo },
    link: { closed: Promise.resolve(), close: async () => {}, reopen: async () => {} },
    async request(cmd, payload) {
      calls.push(cmd);
      if (cmd === CMD.REMOTE_UPGRADE) received = 0;
      if (cmd === CMD.FILE_END && opts.lostEnd) throw new TimeoutError();
      const p = Buffer.alloc(cmd === CMD.FILE_END || cmd === CMD.FILE_DATA ? 80 : cmd === CMD.UPGRADE_STATUS ? 72 : 68);
      if (cmd === CMD.REBOOT) p.write('OK', 4);
      if (cmd === CMD.SET_LOCATION) {
        session.location = payload;
        if (opts.noLocation) { p.writeInt32LE(-1, 0); p.write('location not kept on this unit', 4); }
      }
      if (cmd === CMD.SET_TIME) {
        session.time = payload;
        if (opts.noTime) throw new Error(`The unit does not know SET_TIME.`);
        p.write('set, and kept by the battery clock', 4);
      }
      if (cmd === CMD.FILE_DATA || cmd === CMD.FILE_END) {
        const dataN = calls.filter((c) => c === CMD.FILE_DATA).length;
        const stalled = opts.stall && cmd === CMD.FILE_DATA && dataN >= opts.stall.at
          && dataN < opts.stall.at + opts.stall.then.length;
        if (stalled) {
          const step = opts.stall.then[dataN - opts.stall.at];
          if (step === 'timeout') throw new TimeoutError('The unit did not answer FILE_DATA.');
          if (step === 'crc') {
            p.writeUInt32LE(payload?.length ?? 0, 0); p.writeUInt32LE(received, 4); p.writeUInt32LE(image.bytes.length, 8);
            p.writeInt32LE(-1, 12); p.write('CRC mismatch', 16);
            return { crcOk: true, payload: p };
          }
        }
        received += payload?.length ?? 0;
        p.writeUInt32LE(payload?.length ?? 0, 0); p.writeUInt32LE(received + (opts.badCount ? 1 : 0), 4); p.writeUInt32LE(image.bytes.length, 8);
        p.write(cmd === CMD.FILE_END ? 'transfer verified; query status' : 'OK', 16);
      }
      if (cmd === CMD.UPGRADE_STATUS) { p.writeUInt32LE(100, 0); p.writeInt32LE(opts.state ?? 4, 4); installed = true; }
      return { crcOk: !opts.badCrc, payload: p };
    } };
  return session;
}

test('fpvOS transfer requires installed state 4 and a matching postboot SHA; verify-only is not success', async () => {
  const image = await prepareFirmware(new File([bundle()], 'fpvos.fwu'));
  for (const opts of [{}, { lostEnd: true }, { state: 2 }, { state: -2 }, { wrongHash: true }]) {
    const session = fakeSession(image, opts);
    const promise = flashFirmware(session, FPVOS_AR9311, image, { info });
    if (opts.state || opts.wrongHash) await assert.rejects(promise, /not installed|installation failed|SHA-256|update mode/);
    else assert.equal((await promise).firmware, image.parsed.sha256);
    assert.equal(session.calls.filter((c) => c === CMD.FILE_DATA).length, Math.ceil(image.bytes.length / 128));
    assert.equal(session.calls.filter((c) => c === CMD.FILE_END).length, 1);
    if (opts.state) assert.equal(session.calls.filter((c) => c === CMD.REBOOT).length, 1);
  }
});

test('the verify stage names an update-mode reboot apart from an unverified package hash', async () => {
  const image = await prepareFirmware(new File([bundle()], 'fpvos.fwu'));
  // the package was written but never activated: the unit comes back in its update mode
  await assert.rejects(flashFirmware(fakeSession(image, { wrongHash: true }), FPVOS_AR9311, image, { info }),
    /rebooted into update mode/);
  // the same mismatch on a unit that rebooted normally: the classic hash error
  await assert.rejects(flashFirmware(fakeSession(image, { after: { ...info, detail: 'normal mode', firmware: '0'.repeat(64) } }), FPVOS_AR9311, image, { info }),
    /SHA-256 was not verified/);
});

test('damaged replies, bad byte counts and wrong recovery identities never trigger installation', async () => {
  const image = await prepareFirmware(new File([bundle()], 'fpvos.fwu'));
  for (const opts of [{ badCrc: true }, { badCount: true }, { cleanInfo: { serial: 'fpvos-ar9311-vendor' } },
    { cleanInfo: { detail: 'OK' } }, { cleanInfo: { maxChunk: 0 } }]) {
    const session = fakeSession(image, opts);
    await assert.rejects(flashFirmware(session, FPVOS_AR9311, image, { info }));
    assert.ok(!session.calls.includes(CMD.FILE_END));
  }
});

test('cancellation never finalizes a transfer; cancellation after finalization still verifies installation', async () => {
  const image = await prepareFirmware(new File([bundle()], 'fpvos.fwu'));
  for (const cancelAt of [CMD.FILE_DATA, CMD.FILE_END]) {
    const session = fakeSession(image), controller = new AbortController(), request = session.request.bind(session);
    session.request = async (...args) => { const f = await request(...args); if (args[0] === cancelAt) controller.abort(); return f; };
    const result = flashFirmware(session, FPVOS_AR9311, image, { info, signal: controller.signal });
    if (cancelAt === CMD.FILE_DATA) {
      await assert.rejects(result, /Cancelled/); assert.ok(!session.calls.includes(CMD.FILE_END));
    } else assert.equal((await result).firmware, image.parsed.sha256);
  }
});

test('fpvOS strict session ignores bad CRC and request-type replies', async () => {
  const link = { write: async (b) => {
    const seq = new DataView(b.buffer).getUint32(24, true);
    const bad = encodeFrame({ cmd: CMD.FIND_DEVICE, seq, type: 2 }); bad[32] ^= 1;
    link.onBytes(bad);
    link.onBytes(encodeFrame({ cmd: CMD.FIND_DEVICE, seq, type: 1 }));
    link.onBytes(encodeFrame({ cmd: CMD.FIND_DEVICE, seq, type: 2, payload: Uint8Array.of(42) }));
  } };
  const session = new Session(link, () => {}, FPVOS_AR9311.transport);
  assert.deepEqual((await session.request(CMD.FIND_DEVICE)).payload, Uint8Array.of(42));
});

test('archives accept one fwu but never guess between install and restore bundles', async () => {
  const image = await prepareFirmware(new File([storedZip([['fpvos.fwu', bundle()]])], 'release.zip'));
  assert.equal(image.parsed.profileId, 'fpvos-ar9311');
  await assert.rejects(prepareFirmware(new File([storedZip([['a.fwu', bundle()], ['b.fwu', bundle()]])], 'ambiguous.zip')), /multiple update/);
});

test('original-stock restoration verifies stock boot; a missing postboot device never reports success', async () => {
  const stock = { name: 'Ascent_VRX', firmware: 'Ascent_G_Gnd_18_21_10', hardware: 'FPV-Ascent-Gnd-485-V1.2-1.0', serial: '2614', status: 0 };
  for (const after of [stock, info, { ...stock, hardware: 'FPV-Ascent-Sky-482-V1.3-1.0' }, null]) {
    const runtime = {};
    const ctx = { profile: FPVOS_AR9311, image: { parsed: { kind: 1 } }, runtime, step() {},
      session: { request: async () => ({ crcOk: true, payload: Buffer.alloc(68) }),
        link: { closed: Promise.resolve(), reopen: async () => {} }, reset() {}, attach() {},
        deviceInfo: async () => { if (!after) throw new Error('device missing'); return after; } } };
    if (after === stock) {
      await FPVOS_REBOOT_VERIFY(ctx); assert.equal(runtime.postflashVerified, true);
    } else {
      await assert.rejects(FPVOS_REBOOT_VERIFY(ctx)); assert.notEqual(runtime.postflashVerified, true);
    }
  }
});

test('after a flash the goggle gets this computer\'s time zone, once it runs fpvOS; never a failed flash', async () => {
  const image = await prepareFirmware(new File([bundle()], 'fpvos.fwu'));
  const where = { tz: 'CET-1CEST,M3.5.0,M10.5.0/3', zone: 'Europe/Paris', country: 'FR' };
  const td = new TextDecoder(), text = (p, a, b) => td.decode(p.subarray(a, b)).replace(/\0+$/, '');
  {
    const logs = [], session = fakeSession(image);
    await flashFirmware(session, FPVOS_AR9311, image, { info, location: where, now: () => 1795000000123, log: (m, l = 'info') => logs.push(`${l} ${m}`) });
    assert.deepEqual(session.calls.slice(-2), [CMD.SET_LOCATION, CMD.SET_TIME]);
    assert.equal(new DataView(session.time.buffer, session.time.byteOffset, 8).getBigUint64(0, true), 1795000000123n);
    assert.ok(logs.some((l) => /clock to 2026-11-18T.*kept by the battery clock/.test(l)), logs.join('\n'));
    assert.deepEqual([text(session.location, 0, 64), text(session.location, 64, 128), text(session.location, 128)], [where.tz, where.zone, where.country]);
    assert.ok(logs.some((l) => /time zone Europe\/Paris/.test(l)), logs.join('\n'));
  }
  // the SteadyDigital's flash runs the same steps
  assert.deepEqual(getProfile('fpvos-steadydigital').stages.postflash, FPVOS_AR9311.stages.postflash);
  const logs = [], older = fakeSession(image, { noLocation: true, noTime: true });
  assert.equal((await flashFirmware(older, FPVOS_AR9311, image, { info, location: where, log: (m, l = 'info') => logs.push(`${l} ${m}`) })).firmware, image.parsed.sha256);
  assert.ok(logs.some((l) => /^warn the goggle did not take .*location not kept/.test(l)), logs.join('\n'));
  assert.ok(logs.some((l) => /^warn the goggle did not take this computer's time: .*SET_TIME/.test(l)), logs.join('\n'));
  const off = fakeSession(image);
  await flashFirmware(off, FPVOS_AR9311, image, { info, location: false });
  assert.ok(!off.calls.includes(CMD.SET_LOCATION) && !off.calls.includes(CMD.SET_TIME));
});

test('air units are not given a location', () => {
  for (const id of ['ascent-air', 'fpvos-p1-air']) assert.ok(!getProfile(id).stages.postflash.some((s) => s.name === 'SEND_LOCATION'), id);
});

test('SteadyDigital: the .fwu fpvOS builds (rootfs.squashfs) selects and passes its profile; the old cpio root does not', async () => {
  const sdInfo = { ...info, hardware: 'SteadyDigital', serial: 'fpvos-steadydigital' };
  const image = await prepareFirmware(new File([bundle(0, 21316)], 'fpvos-steadydigital.fwu'));
  assert.equal(image.parsed.profileId, 'fpvos-steadydigital');
  assert.deepEqual(image.parsed.errors, []);
  assert.deepEqual(image.parsed.sections.map((s) => s.name), ['kernel.img', 'skyzone-steadydigital.dtb', 'rootfs.squashfs']);
  assert.equal(evaluateSelection({ info: sdInfo, profile: FPVOS_STEADYDIGITAL, image }).canFlash, true);
  const cpio = fixHeader(bundle(0, 21316));
  cpio.fill(0, 96 + 104 * 2, 96 + 104 * 2 + 32); cpio.write('rootfs.cpio.gz', 96 + 104 * 2); fixHeader(cpio);
  assert.ok((await parseSteadyDigitalBundle(cpio)).errors.length);
  const big = bundle(0, 21316);
  big.writeUInt32LE(25165825, 96 + 104 * 2 + 32); fixHeader(big);
  assert.ok((await parseSteadyDigitalBundle(big)).errors.length);
  assert.ok((await parseFpvosBundle(bundle(0, 21316))).errors.length);
});

// fpvOS 215bf29 on: the P1 Air's and the P1 ground units' root is the squashfs
// the unit mounts from flash. The older bundles (rootfs.cpio.gz) are refused:
// the recovery this page loads no longer installs them.
test('P1 Air and P1 ground bundles take rootfs.squashfs; the old cpio root is refused', async () => {
  const name = (b, at, text) => { b.fill(0, at, at + 32); b.write(text, at); };
  const gnd = (root) => { const b = bundle(0, 1345406788); name(b, 96 + 104, 'p1-gnd.dtb'); name(b, 96 + 104 * 2, root); return fixHeader(b); };
  const air = (root) => { const b = bundle(0, 1345409867); name(b, 96 + 104 * 2, root); return fixHeader(b); };
  assert.deepEqual((await parseP1Bundle(air('rootfs.squashfs'))).errors, []);
  assert.deepEqual((await parseP1GndBundle(gnd('rootfs.squashfs'))).errors, []);
  assert.ok((await parseP1Bundle(air('rootfs.cpio.gz'))).errors.length);
  assert.ok((await parseP1GndBundle(gnd('rootfs.cpio.gz'))).errors.length);
});

// The P1 AIO: its own board, not the P1 Air's (a NOR, bank 1's partitions),
// updated in place and verified by the hash its boot record carries.
test('P1 AIO bundles select its profile only, within bank 1 partitions', async () => {
  const image = await prepareFirmware(new File([bundle(0, 1345405257)], 'p1.fwu'));
  assert.equal(image.parsed.profileId, 'fpvos-p1-aio');
  assert.deepEqual(image.parsed.errors, []);
  assert.equal(profileForDevice(aioInfo, FPVOS_P1_AIO.meta.usb[0]), FPVOS_P1_AIO);
  assert.equal(evaluateSelection({ info: aioInfo, profile: FPVOS_P1_AIO, image }).canFlash, true);
  // an Air bundle never goes to an AIO, nor an AIO bundle to an Air
  const air = await prepareFirmware(new File([bundle(0, 1345409867)], 'air.fwu'));
  assert.equal(evaluateSelection({ info: aioInfo, profile: FPVOS_P1_AIO, image: air }).canFlash, false);
  assert.equal(evaluateSelection({ info: p1Info, profile: FPVOS_P1_AIR, image }).canFlash, false);
  assert.ok((await parseP1Bundle(bundle(0, 1345405257))).errors.length);
  for (const edit of [
    (b) => b.writeUInt32LE(1, 88), (b) => b.write('betafpv-p1-air.dtb', 200), (b) => b.write('rootfs.cpio.gz', 304),
    (b) => b.writeUInt32LE(0x3a0001, 128), (b) => b.writeUInt32LE(0x40001, 232), (b) => b.writeUInt32LE(0x830001, 336),
    (b) => b[512] ^= 1,
  ]) {
    const b = bundle(0, 1345405257); edit(b);
    assert.ok((await parseP1AioBundle(fixHeader(b))).errors.length);
  }
  for (const change of [{ hardware: 'P1_SKY' }, { serial: 'fpvos-p1-air' }, { status: -1 }]) {
    assert.notEqual(profileForDevice({ ...aioInfo, ...change }), FPVOS_P1_AIO);
  }
});

test('P1 AIO installs once and verifies the postboot hash', async () => {
  const image = await prepareFirmware(new File([bundle(0, 1345405257)], 'p1-aio.fwu'));
  for (const opts of [{}, { lostEnd: true }, { wrongHash: true }, { state: -1 }]) {
    const session = fakeSession(image, { unitInfo: aioInfo, ...opts });
    const result = flashFirmware(session, FPVOS_P1_AIO, image, { info: aioInfo });
    if (opts.wrongHash || opts.state) await assert.rejects(result, /update mode|SHA-256|installation failed|not installed/);
    else assert.equal((await result).firmware, image.parsed.sha256);
    assert.equal(session.calls.filter((c) => c === CMD.FILE_START).length, 1);
  }
});

// FPVOS_AIO_FWU=path/to/fpvos-p1-aio.fwu: the bundle fpvOS's build made
test('a built P1 AIO bundle passes the page checks', { skip: !process.env.FPVOS_AIO_FWU }, async () => {
  const { readFileSync } = await import('node:fs');
  const image = await prepareFirmware(new File([readFileSync(process.env.FPVOS_AIO_FWU)], 'fpvos-p1-aio.fwu'));
  assert.equal(image.parsed.profileId, 'fpvos-p1-aio');
  assert.deepEqual(image.parsed.errors, []);
});

// A unit just booted answers late: the first answer of a P1 Air after an
// install came ~4 s after the ask, once the asker had given up and the port
// had been opened again (Windows, 12-16). That answer is the unit's identity.
test('a late answer to an earlier FIND_DEVICE answers the next one', async () => {
  const sent = [];
  const link = { write: async (b) => { sent.push(new DataView(b.buffer, b.byteOffset).getUint32(24, true)); } };
  const logs = [];
  const session = new Session(link, (m) => logs.push(m), FPVOS_AR9311.transport);
  await assert.rejects(session.deviceInfo({ timeoutMs: 50 }), TimeoutError);
  const late = sent[0];
  const next = session.deviceInfo({ timeoutMs: 3000 });
  await new Promise((r) => setTimeout(r, 20));
  const payload = new Uint8Array(512); new TextEncoder().encodeInto('fpvOS updater', payload.subarray(36));
  link.onBytes(encodeFrame({ cmd: CMD.FIND_DEVICE, seq: late, type: 2, payload }));
  assert.equal((await next).name, 'fpvOS updater');
  assert.ok(!logs.some((m) => /ignored FIND_DEVICE/.test(m)), logs.join('\n'));
  // Another command's late answer is still not taken for it.
  const third = session.deviceInfo({ timeoutMs: 100 });
  link.onBytes(encodeFrame({ cmd: CMD.FILE_DATA, seq: late, type: 2 }));
  link.onBytes(encodeFrame({ cmd: CMD.FIND_DEVICE, seq: 999999, type: 2, payload }));
  await assert.rejects(third, TimeoutError);
});

test('after the restart the reconnect waits 10 s for each port to answer', async () => {
  const asked = [];
  const ctx = { profile: FPVOS_P1_AIR, image: { parsed: { kind: 0, sha256: 'abc' } }, runtime: {}, step() {},
    session: { request: async () => ({ crcOk: true, payload: Buffer.alloc(68) }), reset() {}, attach() {},
      link: { closed: Promise.resolve(), reopen: async ({ acceptDevice }) => { await acceptDevice(); } },
      deviceInfo: async (o) => { asked.push(o.timeoutMs); return { name: 'x' }; } } };
  await assert.rejects(FPVOS_REBOOT_VERIFY(ctx));
  assert.equal(asked[0], 10000);
});

test('fpvOS install: a status not answered is asked for again; a unit silent for a minute is given up on', async (t) => {
  const status = (percent, state) => { const p = new Uint8Array(72); const v = new DataView(p.buffer); v.setInt32(0, percent, true); v.setInt32(4, state, true); return { crcOk: true, payload: p }; };
  const run = (answers) => {
    const asked = [], logs = [];
    const ctx = { profile: { transport: { timeouts: { install: 600000, poll: 0 } } }, runtime: {}, step() {}, report: { log: (m) => logs.push(m) },
      session: { request: async (cmd, payload, options) => { asked.push(options ?? null); const a = answers.shift(); if (a instanceof Error) throw a; return a; } } };
    return { ctx, asked, logs };
  };
  // writing, one reply lost, then done: the install goes on to its end
  const late = run([status(40, 3), new TimeoutError('The unit did not answer UPGRADE_STATUS.'), status(100, 4)]);
  await FPVOS_INSTALL(late.ctx);
  assert.equal(late.ctx.runtime.installComplete, true);
  assert.equal(late.asked.length, 3);
  // the status question is resent like any other that changes nothing (never retryMs 0)
  assert.ok(late.asked.every((o) => !o || o.retryMs !== 0));
  assert.match(late.logs.join('|'), /asking again/);
  // another error is not waited through
  const lost = run([status(40, 3), new Error('Writing to the unit failed')]);
  await assert.rejects(FPVOS_INSTALL(lost.ctx), /Writing to the unit failed/);
  // silent for a minute: given up on
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const silent = run([status(40, 3)]);
  silent.ctx.session.request = async () => { if (silent.asked.push(1) === 1) return status(40, 3); t.mock.timers.tick(8000); throw new TimeoutError('The unit did not answer UPGRADE_STATUS.'); };
  await assert.rejects(FPVOS_INSTALL(silent.ctx), TimeoutError);
  assert.ok(silent.asked.length >= 8 && silent.asked.length <= 10, `${silent.asked.length} tries`);
});

test('a mid-transfer stall feeds the stuck chunk and resumes without a restart', async () => {
  const image = await prepareFirmware(new File([bundle()], 'fpvos.fwu'));
  // A killed write left the unit's reader waiting for the tail of chunk 3: the
  // first resend completes that shifted read (CRC mismatch), the second lands
  // on a clean frame boundary, and the bundle resumes from chunk 4.
  const session = fakeSession(image, { stall: { at: 3, then: ['timeout', 'crc'] } });
  const result = await flashFirmware(session, FPVOS_AR9311, image, { info });
  assert.equal(result.firmware, image.parsed.sha256);
  assert.equal(session.calls.filter((c) => c === CMD.FILE_DATA).length, Math.ceil(image.bytes.length / 128) + 2);
  assert.equal(session.calls.filter((c) => c === CMD.REMOTE_UPGRADE).length, 1);
  assert.equal(session.calls.filter((c) => c === CMD.FILE_START).length, 1);
});

test('a receiver that stops answering mid-bundle is reset and the bundle restarts', async () => {
  const image = await prepareFirmware(new File([bundle()], 'fpvos.fwu'));
  const session = fakeSession(image, { stall: { at: 3, then: ['timeout', 'timeout', 'timeout'] } });
  const result = await flashFirmware(session, FPVOS_AR9311, image, { info });
  assert.equal(result.firmware, image.parsed.sha256);
  assert.equal(session.calls.filter((c) => c === CMD.REMOTE_UPGRADE).length, 2);
  assert.equal(session.calls.filter((c) => c === CMD.FILE_START).length, 2);
  assert.equal(session.calls.filter((c) => c === CMD.FILE_END).length, 1);
});

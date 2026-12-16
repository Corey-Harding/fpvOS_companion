import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { P1HidRecovery, P1_RAM_FILES, P1_GND_RAM_FILES, P1_STOCK_VERSIONS, P1_GND_STOCK_VERSIONS, P1_AUTO, P1_AUTO_V2_FIRST, enterP1Bootloader, sha256 } from '../transports/p1-hid.js';
import { loadP1Recovery, loadP1GndRecovery, prepareP1Recovery, prepareP1GndRecovery, prepareSteadyDigitalRecovery } from '../stages/p1-bootstrap.js';
import { crc32 } from '../checksum.js';
const TABLE = 0x2ffbf290, MAGIC = 0x2ffbf378, CALLBACK = 0x2ffbf330;
class FakeHid extends EventTarget {
  constructor(variant = 'v1') {
    super(); this.variant = variant; this.env = {};
    this.layout = variant === 'v2'
      ? { magic: 0x2febebd0, table: 0x2febeae8, callback: 0x2febeb88, command: 0x2fe651d8, callbacks: [0x2fe85898, 0, 0, 0, 0x2fe85bd8, 0x2fe85da0, 0], fingerprints: [0x2fe85bd8, 0x2fe85da0, 0x2fe651d8, 0x2fe84fa0] }
      : { magic: MAGIC, table: TABLE, callback: CALLBACK, command: 0x2ff65e98, callbacks: [0x2ff86448, 0, 0, 0, 0x2ff86788, 0x2ff86950, 0], fingerprints: [0x2ff86788, 0x2ff86950, 0x2ff65e98, 0x2ff85b50] }; this.vendorId = 0x1d6b; this.productId = 0x0100; this.productName = 'USB download gadget';
    this.collections = [{ usagePage: 0xff00, usage: 1, inputReports: [{ reportId: 4 }], outputReports: [{ reportId: 2 }] }];
    this.opened = false; this.memory = new Map(); this.writes = []; this.commands = []; this.frames = []; this.corruptCrc = false;
    this.put(this.layout.magic, Uint8Array.of(255, 85, 255, 170, 65, 82, 84, 79));
    const table = new Uint8Array(168), v = new DataView(table.buffer);
    for (let i = 0; i < 7; i++) {
      v.setBigUint64(i * 24, BigInt(i >= 4 ? i : 0), true);
      v.setBigUint64(i * 24 + 16, BigInt(this.layout.callbacks[i]), true);
    }
    this.put(this.layout.table, table);
  }
  put(a, data) { data.forEach((b, i) => this.memory.set(a + i, b)); }
  get(a, n) { return Uint8Array.from({ length: n }, (_, i) => this.memory.get(a + i) ?? 0); }
  async fingerprints() {
    return Promise.all(this.layout.fingerprints.map(async (address, i) => {
      const b = new Uint8Array(64).fill(i + 1); this.put(address, b);
      return { address, size: 64, sha256: await sha256(b) };
    }));
  }
  async open() { this.opened = true; }
  async close() { this.opened = false; }
  async sendReport(id, data) {
    const p = new Uint8Array(data.length + 1); p[0] = id; p.set(data, 1); this.frames.push(p);
    // lazyCommands: the 1.0.44 loader runs a command a moment later, from a
    // buffer the next frame overwrites (reads are answered at once)
    if (this.pendingCommand) { this.lostCommands = (this.lostCommands ?? 0) + 1; this.pendingCommand = null; }
    if (id !== this.memory.get(this.layout.magic)) return; // Legacy mode cannot deliver browser reads.
    const v = new DataView(p.buffer), kind = v.getUint16(36, true), body = p.slice(48), b = new DataView(body.buffer);
    if (kind === 4) {
      if (body.length === 16) {
        assert.equal(new TextDecoder().decode(body.slice(0, 4)), 'uftr');
        this.transfer = { address: Number(b.getBigUint64(8, true)), size: b.getUint32(4, true), offset: 0 };
      } else {
        assert.ok(this.transfer); const t = this.transfer;
        // the v2 loader commits one 64-byte packet per frame: 48 header + 15 data
        if (this.variant === 'v2') assert.ok(body.length <= 15, `v2 write frame of ${body.length} bytes`);
        assert.ok(t.offset + body.length <= t.size);
        // longCommandsLost (1.0.44 from a Mac): a multi-packet frame lands garbled
        this.put(t.address + t.offset, this.longCommandsLost && body.length > 15 ? body.map((x) => x ^ 0x5a) : body);
        this.writes.push({ address: t.address + t.offset, bytes: body.length }); t.offset += body.length;
        if (t.offset === t.size) this.transfer = null;
        this.onWrite?.();
      }
    } else if (kind === 5) {
      const address = Number(b.getBigUint64(8, true)), n = b.getUint32(4, true);
      if (id !== 4 || this.dropReplies) return;
      if (this.pendingCrc && address === this.pendingCrc.dest && --this.pendingCrc.reads < 0) { this.put(this.pendingCrc.dest, this.pendingCrc.result); this.pendingCrc = null; }
      assert.ok(n <= 16);
      const reply = new Uint8Array(48 + n), r = new DataView(reply.buffer);
      reply.set(this.get(this.layout.magic, 8)); r.setUint32(20, 1, true); reply[28] = 1;
      r.setUint16(36, 2, true); r.setUint16(38, 12, true); r.setUint32(40, n, true); reply.set(this.get(address, n), 48);
      if (this.malformed) r.setUint32(40, n + 1, true);
      const e = new Event('inputreport'); Object.assign(e, { device: this, reportId: reply[0], data: new DataView(reply.buffer, 1) });
      queueMicrotask(() => this.dispatchEvent(e));
    } else if (kind === 6) {
      const command = new TextDecoder().decode(body); this.commands.push(command);
      assert.equal(new DataView(this.get(this.layout.callback, 8).buffer).getBigUint64(0, true), BigInt(this.layout.command));
      if (this.variant === 'v2') { assert.ok(command.length <= 15, `v2 command too long: ${command}`); this.run(command); return; }
      // longCommandsLost: a command frame of more than one 64-byte packet does nothing
      if (this.longCommandsLost && p.length > 64) return;
      if (this.lazyCommands && !command.startsWith('setenv')) {
        const pending = this.pendingCommand = { command };
        setTimeout(() => { if (this.pendingCommand === pending) { this.pendingCommand = null; this.v1(command); } }, 10);
        return;
      }
      this.v1(command);
    } else throw new Error(`Unexpected operation ${kind}`);
  }
  v1(command) {
    if (/^(mw|set |run |bootm \$)/.test(command) || /^crc32 \$/.test(command)) { this.run(command); return; }
    {
      if (command.startsWith('crc32 ')) {
        const [, a, n, dest] = command.split(' '); const result = new Uint8Array(4);
        new DataView(result.buffer).setUint32(0, (crc32(this.get(parseInt(a, 16), parseInt(n, 16))) ^ (this.corruptCrc ? 1 : 0)) >>> 0);
        // slowCrc: U-Boot still checksumming while that many reads of the result come in
        if (this.slowCrc) this.pendingCrc = { dest: parseInt(dest, 16), result, reads: this.slowCrc };
        else this.put(parseInt(dest, 16), result);
      } else assert.equal(command, 'setenv bootm_boot_mode nosec; setenv fdt_high ffffffffffffffff; setenv initrd_high ffffffffffffffff; bootm 24400000 26000000 22080000');
    }
  }
  // The v2 loader's U-Boot, as far as the recovery uses it: variables, run, crc32, bootm.
  run(line) {
    const expand = (t) => t.replace(/\$\{(\w+)\}|\$(\w+)/g, (_, a, b) => this.env[a ?? b] ?? '');
    const [verb, ...rest] = line.split(' ');
    if (verb === 'set' || verb === 'setenv') { this.env[rest[0]] = expand(rest.slice(1).join(' ')); return; }
    if (verb === 'run') { this.run(this.env[rest[0]]); return; }
    const args = expand(rest.join(' ')).split(' ');
    if (verb === 'crc32') {
      const result = new Uint8Array(4), [a, n, dest] = args.map((x) => parseInt(x, 16));
      new DataView(result.buffer).setUint32(0, (crc32(this.get(a, n)) ^ (this.corruptCrc ? 1 : 0)) >>> 0);
      this.put(dest, result);
    } else if (verb === 'mw' || verb === 'mw.l') {
      const [a, v] = args.map((x) => parseInt(x, 16)), w = new Uint8Array(4);
      new DataView(w.buffer).setUint32(0, v, true); this.put(a, w);
    } else if (verb === 'bootm') this.booted = { args, env: { ...this.env } };
    else throw new Error(`Unexpected v2 command ${line}`);
  }
}
async function identified(options = {}) {
  const device = new FakeHid(options.stockVersion?.startsWith('2.') ? 'v2' : 'v1'), fingerprints = await device.fingerprints();
  const link = new P1HidRecovery(device, { readTimeout: 20, commandPause: 0, ...options });
  await link.open(); await link.identify(fingerprints); return { device, link, fingerprints };
}
const fetchAssets = async (url) => new Response(await fs.readFile(new URL('../assets/p1-updater/browser-v1/' + new URL(url).pathname.split('/').pop(), import.meta.url)));

test('stock entry sends only the nine-byte reboot request and closes serial', async () => {
  const events = [];
  const port = { getInfo: () => ({ usbVendorId: 0x1d6b, usbProductId: 0x0101 }),
    open: async () => events.push('open'), close: async () => events.push('close'),
    writable: { getWriter: () => ({ write: async (b) => events.push(Buffer.from(b).toString('hex')), releaseLock: () => events.push('release') }) } };
  await enterP1Bootloader(port); assert.deepEqual(events, ['open', 'aa05001d0000ccebaa', 'release', 'close']);
  port.getInfo = () => ({ usbVendorId: 0x1d75, usbProductId: 0x0101 });
  await assert.rejects(enterP1Bootloader(port), /stock P1/); assert.equal(events.length, 4);
});
// A stock port that can be watched: deaf to the first `deaf` requests (still
// starting), then it restarts and leaves USB (its reading fails).
function stockPort(deaf) {
  const sent = [];
  let ctrl;
  return { sent,
    getInfo: () => ({ usbVendorId: 0x1d6b, usbProductId: 0x0101 }),
    open: async function () {
      this.readable = new ReadableStream({ start: (c) => { ctrl = c; } });
      this.writable = new WritableStream({ write: (b) => {
        sent.push(Buffer.from(b).toString('hex'));
        if (sent.length > deaf) setTimeout(() => ctrl.error(new Error('The device has been lost.')), 5);
      } });
    },
    close: async () => {} };
}
test('stock still starting: the restart request is sent again until the unit leaves USB', async () => {
  const port = stockPort(2), log = [];
  await enterP1Bootloader(port, { everyMs: 30, log: (l) => log.push(l) });
  assert.deepEqual(port.sent, Array(3).fill('aa05001d0000ccebaa'));
  assert.ok(log.some((l) => /restarted after 3 restart requests/.test(l)));
});
test('stock that never restarts: a bounded number of requests, then advice', async () => {
  const port = stockPort(Infinity);
  await assert.rejects(enterP1Bootloader(port, { everyMs: 10, tries: 4 }), /did not restart after 4 requests.*fully started/);
  assert.equal(port.sent.length, 4);
});
// Windows in the desktop app: a removed COM port's reading only times out, so
// the unit leaving USB is the port's disconnect event (or a write that fails).
// write: 'ok', 'hangs' (never completes) or 'fails' (at once); leaves: the
// port's disconnect event that long after the first request, or never.
function windowsStockPort({ leaves = 'event', write = 'ok', leaveAfterMs = 5, failAfter = Infinity } = {}) {
  const sent = [];
  const port = Object.assign(new EventTarget(), { sent,
    getInfo: () => ({ usbVendorId: 0x1d6b, usbProductId: 0x0101 }),
    open: async function () {
      this.readable = new ReadableStream({ start: () => {} });   // never ends
      this.writable = new WritableStream({ write: (b) => {
        if (leaves === 'write' && sent.length >= 1) throw new Error('The semaphore timeout period has expired.');
        if (sent.length >= failAfter) throw new Error('The semaphore timeout period has expired.');
        sent.push(Buffer.from(b).toString('hex'));
        if (leaves === 'event' && sent.length === 1) setTimeout(() => { const e = new Event('disconnect'); Object.defineProperty(e, 'target', { value: port }); port.dispatchEvent(e); }, leaveAfterMs);
        if (write === 'hangs') return new Promise(() => {});
        if (write === 'fails') throw new Error('A device attached to the system is not functioning.');
      } });
    },
    close: async () => {} });
  return port;
}
test('Windows: the port leaving the system is the unit restarting, its reading still open', async () => {
  const port = windowsStockPort();
  await enterP1Bootloader(port, { everyMs: 200, tries: 3 });
  assert.deepEqual(port.sent, ['aa05001d0000ccebaa']);
});
test('Windows: a write failing after the first request is the unit restarting', async () => {
  const port = windowsStockPort({ leaves: 'write' }), log = [];
  await enterP1Bootloader(port, { everyMs: 20, tries: 3, log: (l) => log.push(l) });
  assert.deepEqual(port.sent, ['aa05001d0000ccebaa']);
  assert.ok(log.some((l) => /stopped taking writes.*restarting/.test(l)));
});
test('Windows: a first request whose write hangs, the unit leaving USB, is the restart', async () => {
  const port = windowsStockPort({ write: 'hangs', leaveAfterMs: 1500 }), log = [];
  const started = Date.now();
  await enterP1Bootloader(port, { everyMs: 4000, tries: 3, log: (l) => log.push(l) });
  assert.ok(Date.now() - started < 4000, 'it waited for the write to time out');
  assert.deepEqual(port.sent, ['aa05001d0000ccebaa']);
  assert.ok(log.some((l) => /left USB to restart/.test(l)));
});
test('Windows: a first request whose write fails, the unit leaving USB just after, is the restart', async () => {
  const port = windowsStockPort({ write: 'fails', leaveAfterMs: 800 }), log = [];
  await enterP1Bootloader(port, { everyMs: 4000, tries: 3, leaveMs: 3000, log: (l) => log.push(l) });
  assert.ok(log.some((l) => /left USB to restart.*failed: A device attached/.test(l)));
});
test('a first request whose write fails, the unit staying on USB, is an error', async () => {
  const port = windowsStockPort({ write: 'fails', leaves: 'never' });
  await assert.rejects(enterP1Bootloader(port, { everyMs: 4000, tries: 3, leaveMs: 300 }), /A device attached/);
});
test('a first request that cannot be written is still an error', async () => {
  const port = windowsStockPort({ leaves: 'write' });
  port.open = async function () {
    this.readable = new ReadableStream({ start: () => {} });
    this.writable = new WritableStream({ write: () => { throw new Error('Access is denied.'); } });
  };
  await assert.rejects(enterP1Bootloader(port, { everyMs: 20, tries: 3 }), /Access is denied/);
});
test('wrong HID interface is rejected before opening or modifying RAM', async () => {
  const d = new FakeHid(); d.collections = [];
  await assert.rejects(new P1HidRecovery(d).open(), /supported bootloader/);
  assert.equal(d.opened, false); assert.equal(d.writes.length, 0);
});
test('unknown bootloader stops after the single reversible protocol probe', async () => {
  const d = new FakeHid(), fingerprints = await d.fingerprints(); d.put(fingerprints[0].address, Uint8Array.of(99));
  const link = new P1HidRecovery(d, { readTimeout: 20 }); await link.open();
  try { await assert.rejects(link.identify(fingerprints), /Unsupported P1 bootloader version/);
    assert.deepEqual(d.writes, [{ address: MAGIC, bytes: 1 }]); assert.equal(d.commands.length, 0);
  } finally { await link.close(); }
});
test('malformed dispatch table never enables the command callback', async () => {
  const d = new FakeHid(), fp = await d.fingerprints(); d.put(TABLE + 8, Uint8Array.of(1));
  const link = new P1HidRecovery(d); await link.open();
  try { await assert.rejects(link.identify(fp), /dispatch table/); assert.ok(d.writes.every(w => w.address === MAGIC)); }
  finally { await link.close(); }
});
test('bounded RAM uploads split a 16-byte tail and require every verified image before boot', async () => {
  const { device, link } = await identified();
  try {
    await assert.rejects(link.boot(), /All P1 recovery images/);
    for (const name of Object.keys(P1_RAM_FILES)) await link.upload(name, new Uint8Array(976).fill(0x31));
    assert.ok(device.writes.some(w => w.bytes === 8));
    await link.boot(); assert.equal(device.commands.filter(c => c.includes('bootm 244')).length, 1);
    await assert.rejects(link.write(0, new Uint8Array(1)), /out-of-range/);
    await assert.rejects(link.read(0x0a106138, 4), /approved RAM/);
    assert.ok(device.frames.every(p => [4, 5, 6].includes(new DataView(p.buffer).getUint16(36, true))));
  } finally { await link.close(); }
});
test('a checksum mismatch prevents boot and cannot reuse an earlier verification', async () => {
  const { device, link } = await identified();
  try {
    for (const name of Object.keys(P1_RAM_FILES)) await link.upload(name, new Uint8Array(32));
    device.corruptCrc = true;
    await assert.rejects(link.upload('kernel.img', new Uint8Array(32)), /checksum mismatch/);
    await assert.rejects(link.boot(), /verified/); assert.ok(!device.commands.some(c => c.includes('bootm 244')));
  } finally { await link.close(); }
});
test('a checksum still running is waited for, not taken for a mismatch', async () => {
  const { device, link } = await identified();
  try {
    device.slowCrc = 3;
    await link.upload('kernel.img', new Uint8Array(4096).fill(7));
    assert.ok(link.loaded.has('kernel.img'));
  } finally { await link.close(); }
});
test('1.0.44: a command goes alone and is given time to run, or it is lost', async () => {
  const device = new FakeHid('v1'), fingerprints = await device.fingerprints();
  device.lazyCommands = true;
  const lost = new P1HidRecovery(device, { readTimeout: 20, commandPause: 0 });
  try {
    await lost.open();
    await assert.rejects(lost.identify(fingerprints), /does not run commands sent from here/);
    assert.ok(device.lostCommands >= 1);
  } finally { await lost.close(); }
  const { device: d2, link } = await identified({ commandPause: 30 });
  try {
    d2.lazyCommands = true;
    await link.upload('kernel.img', new Uint8Array(2048).fill(3));
    assert.ok(link.loaded.has('kernel.img'));
    assert.equal(d2.lostCommands ?? 0, 0);
  } finally { await link.close(); }
});
test('1.0.44 that runs only one-packet commands: found before the upload, then checked and booted with short ones', async () => {
  const device = new FakeHid('v1'), fingerprints = await device.fingerprints();
  device.longCommandsLost = true;
  const link = new P1HidRecovery(device, { readTimeout: 20, commandPause: 0 });
  try {
    await link.open(); await link.identify(fingerprints);
    assert.equal(link.short, true); assert.equal(link.writeChunk, 15);
    assert.match(link.diagnostics(), /long command \(two USB packets\): did not run[\s\S]*one-packet command: ran[\s\S]*set and \$q: ran/);
    for (const name of Object.keys(P1_RAM_FILES)) await link.upload(name, new Uint8Array(1500).fill(9));
    await link.boot();
    assert.deepEqual(device.booted.args, ['24400000', '26000000', '22080000']);
    assert.equal(device.booted.env.bootm_boot_mode, 'nosec');
    assert.equal(device.booted.env.fdt_high, 'ffffffffffffffff');
    assert.equal(device.booted.env.bootargs, undefined);   // v1 keeps U-Boot's own
    assert.ok(device.commands.every((c) => c.length <= 15 || !/^(set|crc32 \$|bootm \$|mw )/.test(c)));
  } finally { await link.close(); }
});
test('1.0.44 that runs no command: stops before anything is loaded', async () => {
  const device = new FakeHid('v1'), fingerprints = await device.fingerprints();
  device.longCommandsLost = true; device.v1 = () => {};
  const link = new P1HidRecovery(device, { readTimeout: 20, commandPause: 0 });
  try {
    await link.open();
    await assert.rejects(link.identify(fingerprints), /does not run commands sent from here; nothing was loaded/);
    assert.ok(!device.writes.some((w) => w.address === P1_RAM_FILES['kernel.img'][0]));
  } finally { await link.close(); }
});
test('a real mismatch: the log names where RAM first differs from the file', async () => {
  const { device, link } = await identified();
  try {
    const bytes = Uint8Array.from({ length: 4000 }, (_, i) => i & 255);
    const kernel = P1_RAM_FILES['kernel.img'][0];
    device.onWrite = () => { if (device.memory.has(kernel + 2500)) device.memory.set(kernel + 2500, 0xee); };
    await assert.rejects(link.upload('kernel.img', bytes), /checksum mismatch/);
    const trace = link.diagnostics();
    const [, good, bad] = /first difference is within bytes (\d+)\.\.(\d+) of 4000/.exec(trace).map(Number);
    assert.ok(good <= 2500 && 2500 < bad && bad - good <= 64, trace);
    assert.match(trace, /RAM checksum [0-9a-f]{8}, expected [0-9a-f]{8}/);
  } finally { await link.close(); }
});
test('cancellation during an upload never issues a boot command', async () => {
  const controller = new AbortController(), { device, link } = await identified({ signal: controller.signal });
  device.onWrite = () => controller.abort();
  try { await assert.rejects(link.upload('kernel.img', new Uint8Array(2000)), /cancelled/);
    assert.ok(!device.commands.some(c => c.includes('bootm 244')));
  } finally { await link.close(); }
});
test('missing and malformed replies fail closed', async () => {
  const { device, link } = await identified();
  try { device.malformed = true; await assert.rejects(link.read(TABLE, 8), /Malformed/);
    device.malformed = false; device.dropReplies = true; await assert.rejects(link.read(TABLE, 8), /No compatible/);
  } finally { await link.close(); }
});
test('preparation can resume after a verified RAM adaptation without repeating the probe', async () => {
  const { device, link, fingerprints } = await identified(); await link.close();
  const probes = device.writes.filter(w => w.address === MAGIC).length;
  const next = new P1HidRecovery(device); await next.open();
  try { await next.identify(fingerprints); assert.equal(device.writes.filter(w => w.address === MAGIC).length, probes); }
  finally { await next.close(); }
});
test('all pinned recovery assets load and initramfs forces independent recovery', async () => {
  const { files } = await loadP1Recovery({ fetcher: fetchAssets });
  assert.equal(files.length, 3); const initrd = files.find(f => f.name === 'recovery-initrd.img').bytes;
  const v = new DataView(initrd.buffer); assert.equal(v.getUint32(0), 0x27051956);
  assert.equal(v.getUint32(24), crc32(initrd.subarray(64)));
  const archive = gunzipSync(initrd.subarray(64)).toString();
  assert.match(archive, /if false; then/); assert.doesNotMatch(archive, /if \/usr\/sbin\/ar9311-nandctl boot/);
  assert.match(archive, /: > \/run\/fpvos-clean-boot/);
});
test('tampered manifest or recovery binary stops before opening a device', async () => {
  for (const bad of ['manifest.json', 'kernel.img', 'recovery-initrd.img']) {
    const d = new FakeHid(); let opens = 0; d.open = async () => { opens++; };
    const fetcher = async (url) => { const r = await fetchAssets(url); if (!new URL(url).pathname.endsWith(bad)) return r;
      const bytes = new Uint8Array(await r.arrayBuffer()); bytes[bytes.length - 1] ^= 1; return new Response(bytes); };
    await assert.rejects(prepareP1Recovery(d, { stockVersion: '1.0.44', fetcher }), /SHA-256 mismatch/); assert.equal(opens, 0);
  }
});
test('oversized and truncated downloads are rejected', async () => {
  await assert.rejects(loadP1Recovery({ fetcher: async () => new Response(new Uint8Array(8193)) }), /size limit/);
  await assert.rejects(loadP1Recovery({ fetcher: async (url) => new URL(url).pathname.endsWith('kernel.img') ? new Response(new Uint8Array(1)) : fetchAssets(url) }), /size\/SHA-256/);
});

test('each listed v2 release uses only its own verified RAM layout', async () => {
  for (const stockVersion of ['2.0.5', '2.0.6', '2.1.2']) {
    const { device, link } = await identified({ stockVersion });
    try {
      assert.deepEqual(device.writes.slice(0, 2), [{ address: 0x2febebd0, bytes: 1 }, { address: 0x2febeb88, bytes: 8 }]);
      await assert.rejects(link.read(TABLE, 8), /approved RAM/);
      await assert.rejects(link.write(CALLBACK, new Uint8Array(8)), /out-of-range/);
      for (const name of Object.keys(P1_RAM_FILES)) await link.upload(name, new Uint8Array(976).fill(0x32));
      assert.ok(device.writes.filter(w => w.address >= 0x22080000).every(w => w.bytes <= 15), 'v2 images go in 15-byte frames');
      assert.ok(device.commands.every(c => c.length <= 15), 'v2 commands stay within 15 characters');
      await link.boot();
      assert.deepEqual(device.booted.args, ['24400000', '26000000', '22080000']);
      const { env } = device.booted;
      assert.equal(env.bootargs, 'console=ttyS0,1152000 mem=128M rdinit=/init maxcpus=1 nr_cpus=1 clk_ignore_unused');
      assert.equal(env.fdt_high, 'ffffffffffffffff'); assert.equal(env.initrd_high, 'ffffffffffffffff'); assert.equal(env.bootm_boot_mode, 'nosec');
    } finally { await link.close(); }
  }
});
test('unsupported or missing stock selection never opens a device or fetches assets', async () => {
  for (const stockVersion of [undefined, '', '2.0.7', '2.2.0', '__proto__']) {
    const d = new FakeHid(); let fetches = 0;
    await assert.rejects(prepareP1Recovery(d, { stockVersion, fetcher: () => { fetches++; } }), /supported stock/);
    assert.equal(fetches, 0); assert.equal(d.opened, false); assert.equal(d.writes.length, 0);
  }
});
test('wrong policy is rejected before the initial RAM probe', async () => {
  const d = new FakeHid('v2'); const fps = await d.fingerprints();
  const link = new P1HidRecovery(d, { stockVersion: '1.0.44' }); await link.open();
  try { await assert.rejects(link.identify(fps), /fingerprint policy/); assert.equal(d.frames.length, 0); }
  finally { await link.close(); }
});
test('a failed version-specific probe does not try another bootloader layout', async () => {
  const d = new FakeHid('v2'), policyDevice = new FakeHid();
  const fps = await policyDevice.fingerprints();
  const link = new P1HidRecovery(d, { stockVersion: '1.0.44', readTimeout: 20 }); await link.open();
  try {
    await assert.rejects(link.identify(fps), /No compatible/);
    // the same one-byte probe of the chosen layout is retried; no other address, layout or command is ever used
    assert.ok(d.writes.length >= 1 && d.writes.every((w) => w.address === MAGIC && w.bytes === 1), JSON.stringify(d.writes));
    assert.equal(d.commands.length, 0); assert.equal(link.verified, false);
    assert.match(link.diagnostics(), /probe 4\/4 sent/);
  } finally { await link.close(); }
});

test('bundled recovery names its exact, unpatched corresponding source commit', async () => {
  const { manifest } = await loadP1Recovery({ fetcher: fetchAssets });
  assert.match(manifest.source_commit, /^[0-9a-f]{40}$/);
  assert.equal(manifest.source_patch, undefined);
  const readme = await fs.readFile(new URL('../assets/p1-updater/README.txt', import.meta.url), 'utf8');
  assert.ok(readme.includes(`Commit: ${manifest.source_commit}`));
});

// A host that needs more than one probe, or a fresh HID handle, still reaches the
// verified bootloader; the fingerprints and dispatch table gate everything after.
test('a slow host: the probe is retried until the bootloader answers, and the trace says so', async () => {
  const d = new FakeHid('v2'); const fps = await d.fingerprints();
  d.dropReplies = true;
  const send = d.sendReport.bind(d);
  d.sendReport = async (...a) => { await send(...a); if (d.frames.length >= 6) d.dropReplies = false; };   // first read, probe 1, its read, then probe 2
  const link = new P1HidRecovery(d, { stockVersion: '2.1.2', readTimeout: 60 }); await link.open();
  try {
    await link.identify(fps);
    assert.equal(link.verified, true);
    assert.match(link.diagnostics(), /probe 2\/4 sent/);
    assert.doesNotMatch(link.diagnostics(), /reopening/);
  } finally { await link.close(); }
});
test('a stale handle: the device is reopened once and then answers', async () => {
  const d = new FakeHid('v2'); const fps = await d.fingerprints();
  d.dropReplies = true;
  const open = d.open.bind(d); let opens = 0;
  d.open = async () => { await open(); if (++opens === 2) d.dropReplies = false; };
  const link = new P1HidRecovery(d, { stockVersion: '2.1.2', readTimeout: 60 }); await link.open();
  try {
    await link.identify(fps);
    assert.equal(link.verified, true);
    assert.match(link.diagnostics(), /reopening the HID handle/);
  } finally { await link.close(); }
});
test('a bootloader that never answers fails with advice, after bounded retries and without a command', async () => {
  const d = new FakeHid('v2'); const fps = await d.fingerprints();
  d.dropReplies = true;
  const link = new P1HidRecovery(d, { stockVersion: '2.1.2', readTimeout: 30 }); await link.open();
  try {
    await assert.rejects(link.identify(fps), /No compatible P1 bootloader reply after 4 probes.*Quit the browser completely.*power-cycle/s);
    assert.equal(d.commands.length, 0); assert.equal(link.verified, false);
  } finally { await link.close(); }
});
test('the trace names the device, its reports and every timeout, and is bounded', async () => {
  const d = new FakeHid('v2'); const fps = await d.fingerprints();
  const link = new P1HidRecovery(d, { stockVersion: '2.1.2', readTimeout: 20 }); await link.open();
  await link.identify(fps).catch(() => {});
  const text = link.diagnostics();
  assert.match(text, /opened 1d6b:100 "USB download gadget"/);
  assert.match(text, /"in":\[4\],"out":\[2\]/);
  assert.match(text, /timed out after/);
  assert.match(text, /reports received: \d+/);
  for (let i = 0; i < 1000; i++) link.note('x');
  assert.ok(link.diag.length <= 200);
  await link.close();
});
test('a failed SteadyDigital preparation writes the HID trace into the log, before any RAM write', async () => {
  const d = new FakeHid('v2'); d.dropReplies = true;
  const lines = [];
  d.productName = 'USB download gadget';
  await assert.rejects(prepareSteadyDigitalRecovery(d, { fetcher: async (url) => new Response(await fs.readFile(new URL('../assets/steadydigital-updater/browser-v1/' + new URL(url).pathname.split('/').pop(), import.meta.url))),
    log: (m) => lines.push(m), readTimeout: 20 }), /No compatible SteadyDigital bootloader reply/);
  assert.ok(lines.some((l) => /HID diagnostics/.test(l)), 'trace logged');
  assert.equal(d.writes.filter((w) => w.address !== d.layout.magic).length, 0);
});

// Detection ('auto'): the v1 probe first, the v2 one only once v1 got no reply.
const V1_MAGIC = MAGIC, V2_MAGIC = 0x2febebd0;
async function autoPolicy(device) {
  await device.fingerprints();   // the device's own code, where its layout keeps it
  return { v1: await new FakeHid('v1').fingerprints(), v2: await new FakeHid('v2').fingerprints() };
}
test('auto: a v1 loader is found by the v1 probe and never sent the v2 one', async () => {
  const device = new FakeHid('v1'), link = new P1HidRecovery(device, { stockVersion: 'auto', readTimeout: 20, commandPause: 0 });
  const logs = []; link.log = (t) => logs.push(t);
  await link.open();
  try {
    await link.identify(await autoPolicy(device));
    assert.equal(link.bootloader, 'v1'); assert.equal(link.writeChunk, 960);
    assert.ok(!device.writes.some(w => w.address === V2_MAGIC), 'no v2 probe on a v1 loader');
    assert.deepEqual(device.writes[0], { address: V1_MAGIC, bytes: 1 });
    assert.match(logs.join('\n'), /Detected and verified the P1 stock 1\.0\.44 bootloader/);
  } finally { await link.close(); }
});
test('auto: a v2 loader gets the v1 probes first, then is found by the v2 probe and booted the v2 way', async () => {
  const device = new FakeHid('v2'), link = new P1HidRecovery(device, { stockVersion: 'auto', readTimeout: 20, commandPause: 0 });
  await link.open();
  try {
    await link.identify(await autoPolicy(device));
    assert.equal(link.bootloader, 'v2'); assert.equal(link.writeChunk, 15);
    const firstV2 = device.writes.findIndex(w => w.address === V2_MAGIC);
    assert.ok(firstV2 > 0, 'the v2 probe was sent');
    assert.ok(device.writes.slice(0, firstV2).every(w => w.address === V1_MAGIC && w.bytes === 1), 'only v1 probes before it');
    assert.equal(device.writes.slice(0, firstV2).length, 4, 'every v1 attempt, so a slow v1 loader is never sent the v2 probe');
    assert.match(link.diagnostics(), /trying the v1 .*\n(.*\n)*.*trying the v2/);
    for (const name of Object.keys(P1_RAM_FILES)) await link.upload(name, new Uint8Array(976).fill(0x33));
    assert.ok(device.writes.filter(w => w.address >= 0x22080000).every(w => w.bytes <= 15));
    await link.boot(); assert.deepEqual(device.booted.args, ['24400000', '26000000', '22080000']);
  } finally { await link.close(); }
});
test('auto: a loader adapted by an earlier try is found by reading, with no new probe', async () => {
  const device = new FakeHid('v2'), policy = await autoPolicy(device);
  const first = new P1HidRecovery(device, { stockVersion: 'auto', readTimeout: 20 }); await first.open();
  await first.identify(policy); await first.close();
  const probes = device.writes.filter(w => w.address === V1_MAGIC || w.address === V2_MAGIC).length;
  const next = new P1HidRecovery(device, { stockVersion: 'auto', readTimeout: 20 }); await next.open();
  try {
    await next.identify(policy); assert.equal(next.bootloader, 'v2');
    assert.equal(device.writes.filter(w => w.address === V1_MAGIC || w.address === V2_MAGIC).length, probes);
  } finally { await next.close(); }
});
test('auto: a loader answering neither probe fails naming both, with no command and no other write', async () => {
  const device = new FakeHid('v2'), policy = await autoPolicy(device); device.dropReplies = true;
  const link = new P1HidRecovery(device, { stockVersion: 'auto', readTimeout: 20 }); await link.open();
  try {
    await assert.rejects(link.identify(policy), /tried the stock 1\.0\.44 and stock 2\.x bootloaders/);
    assert.ok(device.writes.every(w => (w.address === V1_MAGIC || w.address === V2_MAGIC) && w.bytes === 1));
    assert.equal(device.commands.length, 0);
  } finally { await link.close(); }
});
// Ground units (P1_AUTO_V2_FIRST): the v2 probe first, the v1 one only once v2 got no reply.
// The P1 HD VRX's ground stock 2.1.4 loader: a v2 loader that goes silent for good
// once it has had a v1 probe (2026-12-16).
function silencedByV1Probe(device) {
  const send = device.sendReport.bind(device);
  device.sendReport = async (...a) => { await send(...a); if (device.writes.some(w => w.address === V1_MAGIC)) device.dropReplies = true; };
  return device;
}
test('ground units probe v2 first: a 2.x loader is found with no v1 probe at all', async () => {
  const device = new FakeHid('v2'), link = new P1HidRecovery(device, { stockVersion: P1_AUTO_V2_FIRST, readTimeout: 20, commandPause: 0 });
  const logs = []; link.log = (t) => logs.push(t);
  await link.open();
  try {
    await link.identify(await autoPolicy(device));
    assert.equal(link.bootloader, 'v2'); assert.equal(link.writeChunk, 15);
    assert.deepEqual(device.writes[0], { address: V2_MAGIC, bytes: 1 });
    assert.ok(!device.writes.some(w => w.address === V1_MAGIC), 'no v1 probe on a v2 loader');
    assert.match(logs.join('\n'), /Detected and verified the P1 stock 2\.x bootloader/);
  } finally { await link.close(); }
});
test('ground units probe v2 first: a loader silenced by the v1 probe (ground 2.1.4) is still found', async () => {
  const policy = await autoPolicy(new FakeHid('v2'));
  // the air unit's order leaves it silent
  const air = silencedByV1Probe(new FakeHid('v2')); await air.fingerprints();
  const first = new P1HidRecovery(air, { stockVersion: P1_AUTO, readTimeout: 20 }); await first.open();
  try { await assert.rejects(first.identify(policy), /No compatible P1 bootloader reply/); } finally { await first.close(); }
  // the ground order reaches it before any v1 probe
  const gnd = silencedByV1Probe(new FakeHid('v2')); await gnd.fingerprints();
  const link = new P1HidRecovery(gnd, { stockVersion: P1_AUTO_V2_FIRST, readTimeout: 20 }); await link.open();
  try { await link.identify(policy); assert.equal(link.bootloader, 'v2'); } finally { await link.close(); }
});
test('ground units probe v2 first: a v1 loader gets every v2 probe, then is found by the v1 one', async () => {
  const device = new FakeHid('v1'), link = new P1HidRecovery(device, { stockVersion: P1_AUTO_V2_FIRST, readTimeout: 20, commandPause: 0 });
  await link.open();
  try {
    await link.identify(await autoPolicy(device));
    assert.equal(link.bootloader, 'v1');
    const firstV1 = device.writes.findIndex(w => w.address === V1_MAGIC);
    assert.equal(firstV1, 4, 'every v2 attempt, then the v1 probe');
    assert.ok(device.writes.slice(0, firstV1).every(w => w.address === V2_MAGIC && w.bytes === 1));
    assert.match(link.diagnostics(), /trying the v2 .*\n(.*\n)*.*trying the v1/);
  } finally { await link.close(); }
});
test('the air unit detects v1 first, every ground unit v2 first', async () => {
  const { FPVOS_P1_AIR: air } = await import('../devices/fpvos-p1-air.js');
  const { FPVOS_P1_GND: gnd } = await import('../devices/fpvos-p1-gnd.js');
  assert.equal(air.meta.preparation.stockVersion, P1_AUTO);
  assert.equal(gnd.meta.preparation.stockVersion, P1_AUTO_V2_FIRST);
});
test('auto: a policy missing either bootloader is rejected before any probe', async () => {
  const device = new FakeHid('v1'), { v1 } = await autoPolicy(device);
  const link = new P1HidRecovery(device, { stockVersion: 'auto' }); await link.open();
  try { await assert.rejects(link.identify({ v1 }), /fingerprint policy/); assert.equal(device.frames.length, 0); }
  finally { await link.close(); }
});

// ---- P1 ground units (VR04 goggles, P1 HD VRX): the P1's bootloaders, their own recovery set
const autoPolicyFor = async (device) => Object.fromEntries(Object.entries(await autoPolicy(device)).map(([id, fingerprints]) => [id, { fingerprints }]));
const fetchGndAssets = async (url) => new Response(await fs.readFile(new URL('../assets/p1-gnd-updater/browser-v1/' + new URL(url).pathname.split('/').pop(), import.meta.url)));
test('ground stock 2.0.8 and 2.1.4 are v2 bootloaders; each P1 kind lists its own versions', async () => {
  assert.deepEqual(P1_STOCK_VERSIONS, ['1.0.44', '2.0.5', '2.0.6', '2.1.2']);
  assert.deepEqual(P1_GND_STOCK_VERSIONS, ['1.0.44', '2.0.5', '2.0.6', '2.0.8', '2.1.4']);
  for (const stockVersion of ['2.0.8', '2.1.4']) {
    const { device, link } = await identified({ stockVersion, ramFiles: P1_GND_RAM_FILES });
    try { assert.equal(link.bootloader, 'v2'); assert.deepEqual(device.writes.slice(0, 2), [{ address: 0x2febebd0, bytes: 1 }, { address: 0x2febeb88, bytes: 8 }]); }
    finally { await link.close(); }
  }
});
test('the ground recovery set has one device tree, for any ground unit, and forces independent recovery', async () => {
  const { manifest, files } = await loadP1GndRecovery({ fetcher: fetchGndAssets });
  assert.equal(manifest.board_id, 1345406788);
  assert.deepEqual(files.map(f => f.name), ['kernel.img', 'betafpv-p1-gnd.dtb', 'recovery-initrd.img']);
  assert.deepEqual(Object.keys(manifest.files).sort(), ['betafpv-p1-gnd.dtb', 'kernel.img', 'recovery-initrd.img']);
  // the tree names no unit: the recovery tells itself apart
  const dtb = Buffer.from(files[1].bytes).toString('latin1');
  assert.ok(dtb.includes('betafpv,p1-gnd\0'));
  assert.ok(!dtb.includes('betafpv,p1-goggle') && !dtb.includes('betafpv,p1-nano-vrx'));
  const archive = gunzipSync(files[2].bytes.subarray(64)).toString();
  assert.match(archive, /if false; then/); assert.doesNotMatch(archive, /if \/usr\/sbin\/ar9311-nandctl boot/);
  assert.match(manifest.source_commit, /^[0-9a-f]{40}$/);
});
test('preparing a ground unit loads the one ground recovery and nothing of the air unit', async () => {
  const device = new FakeHid('v2'), logs = [];
  const assets = { manifest: { bootloaders: await autoPolicyFor(device) },
    files: ['kernel.img', 'betafpv-p1-gnd.dtb', 'recovery-initrd.img'].map((name, i) => ({ name, bytes: new Uint8Array(100 + i).fill(0x40 + i) })) };
  await prepareP1GndRecovery(device, { stockVersion: 'auto', assets, log: (m) => logs.push(m), readTimeout: 20, commandPause: 0 });
  assert.deepEqual(device.booted.args, ['24400000', '26000000', '22080000']);
  assert.deepEqual([...device.get(0x22080000, 4)], [0x41, 0x41, 0x41, 0x41], 'the device tree is in RAM');
  assert.ok(logs.some((m) => m.includes('Verified betafpv-p1-gnd.dtb')));
  // another board's tree is not one of this recovery's RAM files
  for (const other of ['betafpv-p1-air.dtb', 'betafpv-p1-goggle.dtb', 'betafpv-p1-nano-vrx.dtb']) {
    const bad = new FakeHid('v2');
    await assert.rejects(prepareP1GndRecovery(bad, { stockVersion: 'auto', readTimeout: 20, commandPause: 0,
      assets: { manifest: { bootloaders: await autoPolicyFor(bad) }, files: [{ name: other, bytes: new Uint8Array(8) }] } }), /Invalid P1 recovery image/);
    assert.equal(bad.booted, undefined);
  }
});

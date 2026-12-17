// The P1 AIO's loader steps (recipes/p1-aio-loader.js) against the Flasher
// Companion's Rust they port (companion-loader-reference.txt): the same RAM
// start, command for command; back to stock and the crash log on a U-Boot
// stand-in that runs the commands on a simulated flash and RAM.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { crc32 } from '../checksum.js';
import { loadAssets, tailFor, headFor } from '../recipes/p1-aio.js';
import {
  unpacked, ramImages, startFromRam, backToStock, crashLog, textOf, fpvosToLoader, frame, AioLoader,
  CRASH_COMMAND, SAYS_CRASHING, SCRATCH,
} from '../recipes/p1-aio-loader.js';
import { loaderCommand, loaderEntry, SAYS_HELD, SAYS_RESTART } from '../recipes/p1-aio-recipe.js';
import { makeKernel } from './fixtures/p1-aio/make-kernel.mjs';

const root = new URL('../', import.meta.url);
const fixture = (n) => new Uint8Array(fs.readFileSync(new URL(`test/fixtures/p1-aio/${n}`, root)));
const assets = await loadAssets(async (name) => new Response(fs.readFileSync(new URL(`assets/p1-aio-installer/${name}`, root))));
const refLines = fs.readFileSync(new URL('test/fixtures/p1-aio/companion-loader-reference.txt', root), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
const { kernel, dtb } = makeKernel();
const unit2 = fixture('stock-2.1.2-gpt-primary-unit2.bin');

// A recorder like the Rust one: reads of the scratch word after a crc32
// answer the kernel's checksum, the device tree's address its magic.
function recorder(crc) {
  const log = [];
  let last = '';
  return {
    log,
    async command(t) { log.push(`cmd ${t}`); last = t; },
    async read(addr, size) {
      log.push(`read ${addr.toString(16)} ${size}`);
      if (addr === 0x22080000) return Uint8Array.of(0xd0, 0x0d, 0xfe, 0xed);
      if (last.startsWith('crc32')) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, crc); return b; }
      return new Uint8Array(size);
    },
    async poke(w) { log.push(`poke ${Array.from(w, (b) => b.toString(16).padStart(2, '0')).join('')}`); },
    async load(name, addr, data) { log.push(`load ${name} ${addr.toString(16)} ${data.length}`); },
  };
}

test('the kernel unpacks as the Companion unpacks it', () => {
  const k = unpacked(kernel);
  assert.equal(`unpacked ${k.len} ${k.crc.toString(16).padStart(8, '0')} ${k.imageSize.toString(16)}`, refLines[0]);
  assert.equal(k.logAddr, null);   // not a known kernel
  const { kernel: kt, dtb: dt } = ramImages(kernel, dtb);
  assert.equal(kt.length, kernel.length);
  assert.equal(dt.length, 0x800);
  const bad = Uint8Array.from(kernel); bad[0x80 + 7 + 4 + 100] ^= 0;   // stored block: still fine
  assert.doesNotThrow(() => unpacked(bad));
  const broken = Uint8Array.from(kernel); broken[0x80] = 0;
  assert.throws(() => unpacked(broken), /cannot be unpacked/);
});

test('the RAM start sends the Companion\'s commands, in its order, for each bank', async () => {
  const k = unpacked(kernel);
  const want = { 1: [], 0: [] };
  let bank = null;
  for (const l of refLines.slice(1)) {
    const m = /^bank (\d)$/.exec(l);
    if (m) { bank = m[1]; continue; }
    if (/^(loader-command|crash-command) /.test(l)) break;
    want[bank].push(l);
  }
  for (const b of [1, 0]) {
    const u = recorder(k.crc);
    await startFromRam(u, { kernel, dtb: dtb.subarray(0, 0x800), bank: b });
    assert.deepEqual(u.log, want[b], `bank ${b}`);
  }
});

test('stock\'s loader entry and fpvOS\'s crash are the Companion\'s commands', () => {
  const ref = (key) => refLines.find((l) => l.startsWith(key)).slice(key.length);
  assert.equal(loaderCommand('sync && PATH=/sbin:/usr/sbin:/bin:/usr/bin /etc/fb_reboot 9311', 1), ref('loader-command 1 '));
  assert.equal(loaderCommand('sync && PATH=/sbin:/usr/sbin:/bin:/usr/bin /etc/fb_reboot 9311', 0), ref('loader-command 0 '));
  assert.equal(CRASH_COMMAND, ref('crash-command '));
  // the restart may take the session: both lines said is the loader on its way
  assert.doesNotThrow(() => loaderEntry({ error: new Error('lost') }, [SAYS_HELD, SAYS_RESTART]));
  assert.throws(() => loaderEntry({ error: new Error('lost') }, [SAYS_HELD]), /lost/);
  assert.throws(() => loaderEntry({ value: { exitStatus: 1, text: 'fpvOS: STOP: the spare bank does not hold this app\'s kernel.img: install fpvOS first\n' } }, []), /spare bank does not hold/);
});

// ------------------------------------------------------ a U-Boot stand-in --
function uboot({ flash, lose = () => false }) {
  const ram = new Map();   // 4 KiB pages
  const page = (a) => { const p = a >>> 12; if (!ram.has(p)) ram.set(p, new Uint8Array(4096)); return ram.get(p); };
  const wr = (a, bytes) => { for (let i = 0; i < bytes.length; i++) page(a + i)[(a + i) & 4095] = bytes[i]; };
  const rd = (a, n) => { const o = new Uint8Array(n); for (let i = 0; i < n; i++) o[i] = page(a + i)[(a + i) & 4095]; return o; };
  const env = {};
  const sent = [];
  let rc = 0;
  const expand = (t) => t.replace(/\$\{(\w)\}|\$(\w|\?)/g, (_, a, b) => (b === '?' ? rc.toString(16) : env[a ?? b] ?? ''));
  const le = (n) => Uint8Array.of(n & 255, n >>> 8 & 255, n >>> 16 & 255, n >>> 24 & 255);
  const exec = (line) => {
    const [cmd, ...args] = line.trim().split(/\s+/);
    const x = (s) => parseInt(s, 16);
    if (cmd === 'set') { env[args[0]] = expand(args.slice(1).join(' ')); return; }
    const a = expand(args.join(' ')).split(/\s+/).filter(Boolean);
    sent.push(`${cmd} ${a.join(' ')}`.trim());
    rc = 0;
    if (cmd === 'run') { exec(env[a[0]]); return; }
    if (cmd === 'mw') { wr(x(a[0]), le(x(a[1]))); return; }
    if (cmd === 'mw.l') { for (let i = 0; i < x(a[2]); i++) wr(x(a[0]) + 4 * i, le(x(a[1]))); return; }
    if (cmd === 'cp.l') { wr(x(a[1]), a[0] === 'a106138' ? le(0x202) : rd(x(a[0]), 4)); return; }
    if (cmd === 'crc32') { const c = crc32(rd(x(a[0]), x(a[1]))); wr(x(a[2]), Uint8Array.of(c >>> 24, c >>> 16 & 255, c >>> 8 & 255, c & 255)); return; }
    if (cmd === 'sf' && a[0] === 'probe') return;
    if (cmd === 'sf' && a[0] === 'read') { wr(x(a[1]), flash.subarray(x(a[2]), x(a[2]) + x(a[3]))); return; }
    if (cmd === 'sf' && a[0] === 'erase') { flash.fill(0xff, x(a[1]), x(a[1]) + x(a[2])); return; }
    rc = 1;
  };
  return {
    sent, wr,
    async command(t) { assert.ok(t.length <= 15, t); if (!lose(t)) exec(t); },
    async read(addr, size) { return rd(addr, size); },
    async poke(w) { wr(SCRATCH, Uint8Array.from(w)); },
    async load(name, addr, data) { wr(addr, data); },
  };
}

// A unit's 32 MiB of flash: GPT record 0 in the gpt partition, and fpvOS's
// record (when installed) in the flash's last 64 KiB, as the installer writes.
function flashOf({ fpvos }) {
  const f = new Uint8Array(0x2000000).fill(0xff);
  f.set(unit2, 0x90000);
  if (fpvos) f.set(tailFor(unit2, assets), 0x1ff0000 + 0xb000);
  return f;
}

test('back to stock from the loader erases fpvOS\'s record and nothing else', async () => {
  const flash = flashOf({ fpvos: true });
  const before = Uint8Array.from(flash);
  const u = uboot({ flash });
  assert.match(await backToStock(u, { assets, check: true, wait: async () => {} }), /starts fpvOS\. Nothing was erased/);
  assert.deepEqual(flash, before);
  assert.ok(!u.sent.some((c) => c.startsWith('sf erase')));
  assert.match(await backToStock(u, { assets, wait: async () => {} }), /boot record is erased/);
  const erases = u.sent.filter((c) => c.startsWith('sf erase'));
  assert.deepEqual(erases, ['sf erase 1ff0000 10000']);
  assert.ok(flash.subarray(0x1ff0000).every((b) => b === 0xff));
  assert.deepEqual(flash.subarray(0, 0x1ff0000), before.subarray(0, 0x1ff0000));
  // and again: nothing left to erase
  assert.match(await backToStock(u, { assets, wait: async () => {} }), /already starts stock/);
});

// A unit whose stock runs from bank 1: stock's record at the flash's end,
// fpvOS's in the gpt partition. The erase's address is a variable the read of
// the flash's end set last.
test('back to stock on a bank-1 unit erases the gpt partition, and nothing when the address did not arrive', async () => {
  const bank1 = () => { const f = new Uint8Array(0x2000000).fill(0xff); f.set(assets.tail1, 0x1ffb000); f.set(headFor(assets.tail1, assets), 0x90000); return f; };
  const flash = bank1(), before = Uint8Array.from(flash);
  let seen = 0;
  const u = uboot({ flash, lose: (t) => t === 'set o 90000' && ++seen === 2 });   // the erase's own
  await assert.rejects(backToStock(u, { assets, wait: async () => {} }), /did not take the erase's address.*Nothing was erased/);
  assert.ok(!u.sent.some((c) => c.startsWith('sf erase')));
  assert.deepEqual(flash, before);
  const v = uboot({ flash });
  assert.match(await backToStock(v, { assets, wait: async () => {} }), /boot record is erased/);
  assert.deepEqual(v.sent.filter((c) => c.startsWith('sf erase')), ['sf erase 90000 10000']);
  assert.deepEqual(flash.subarray(0x1ff0000), before.subarray(0x1ff0000));
});

test('a record that is not fpvOS\'s is never erased', async () => {
  const flash = flashOf({ fpvos: true });
  flash[0x1ff0000 + 0xb000 + 0xe00 + 0x40] ^= 1;   // an entry of fpvOS's record
  const u = uboot({ flash });
  await assert.rejects(backToStock(u, { assets, wait: async () => {} }), /not erasing anything/);
  assert.ok(!u.sent.some((c) => c.startsWith('sf erase')));
  const other = flashOf({ fpvos: false });
  other.fill(0x11, 0x1ff0000, 0x1ff0100);
  const v = uboot({ flash: other });
  await assert.rejects(backToStock(v, { assets, wait: async () => {} }), /something other than a boot record/);
  assert.ok(!v.sent.some((c) => c.startsWith('sf erase')));
});

test('the crash log: printk\'s text runs, read from RAM', async () => {
  const u = uboot({ flash: new Uint8Array(16) });
  const log = new Uint8Array(0x20000);
  const put = (at, s) => log.set(new TextEncoder().encode(s), at);
  put(16, 'Booting Linux on physical CPU 0x0');
  put(80, 'Kernel panic - not syncing: VFS');
  put(200, 'ab');
  u.wr(0x20976000, log);
  assert.deepEqual(await crashLog(u, 0x20976000), ['Booting Linux on physical CPU 0x0', 'Kernel panic - not syncing: VFS']);
  assert.deepEqual(textOf(Uint8Array.of(0x41, 0x42, 0x43, 0x44, 0)), ['ABCD']);
});

test('fpvOS to the loader: crashes until the loader is on USB, and only on fpvOS', async () => {
  let crashes = 0;
  const log = [];
  await fpvosToLoader({ loader: async () => crashes >= 2, crash: async () => { crashes++; return [SAYS_CRASHING]; }, pause: async () => {} }, (l) => log.push(l));
  assert.equal(crashes, 2);
  await assert.rejects(fpvosToLoader({ loader: async () => false, crash: async () => ['not fpvOS on a P1 AIO: nothing done'], pause: async () => {} }), /did not say it is fpvOS/);
  await assert.rejects(fpvosToLoader({ loader: async () => false, crash: async () => { throw new Error('no answer from 192.168.2.1:22'); }, pause: async () => {} }), /could not be reached/);
  let n = 0;
  await assert.rejects(fpvosToLoader({ loader: async () => false, crash: async () => { n++; return [SAYS_CRASHING]; }, pause: async () => {} }), /after 4 crashes/);
  assert.equal(n, 4);
});

// The frames on the wire: a fake loader on the usb io.
test('loader frames: report byte 255, data 15 bytes a frame', async () => {
  const out = [];
  const replies = [];
  const io = { out: async (f) => out.push(...f), next: async () => replies.shift(), drain: () => {} };
  const l = new AioLoader(io);
  const f = frame(6, new TextEncoder().encode('sf probe'));
  assert.equal(f[0], 255);
  assert.deepEqual([...f.subarray(1, 8)], [85, 255, 170, 65, 82, 84, 79]);
  await l.writeRaw(0x24400000, new Uint8Array(31));
  assert.deepEqual(out.map((p) => p.length - 48), [16, 15, 15, 1]);   // the setup, then 15 at most
  // a loader that answers otherwise is refused before anything is written
  out.length = 0;
  replies.push(new Uint8Array(56));
  await assert.rejects(l.verify(), /did not answer as the P1 AIO/);
  assert.equal(out.length, 1);   // the one read
  await assert.rejects(l.command('sf probe'), /not verified/);
});

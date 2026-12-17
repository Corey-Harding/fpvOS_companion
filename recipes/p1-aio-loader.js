// The P1 AIO through stock's U-Boot USB loader (1d6b:0100), in the desktop
// app: start the fpvOS on its spare bank from RAM, read the kernel's log after
// a failed start, and erase fpvOS's boot record so stock boots again. A port
// of the Flasher Companion's aio_ram.rs and its loader (loader.rs, the AIO
// layout), itself the AIO RAM kit's aio-ram.py, which has run on a unit: the
// same frames, the same U-Boot commands in the same order
// (test/p1-aio-loader.test.mjs). The RAM start sends no flash command; back
// to stock sends `sf probe`, two `sf read`s and one `sf erase` of the 64 KiB
// that hold fpvOS's record and nothing else.
//
// The loader is driven on the app's `usb` module (its HID interface's
// interrupt endpoints, claimed from the system), not WebHID: a recipe needs
// no chooser, and the AIO's frames carry report byte 255.
import { crc32 } from '../checksum.js';
import { tailFor, headFor, splValid, generation, RECORD0_SIZE, TAIL_SIZE } from './p1-aio.js';

export const LOADER_USB = Object.freeze({ vendorId: 0x1d6b, productId: 0x0100 });
export const SCRATCH = 0x24bff000;
export const KERNEL_ADDR = 0x24400000;
export const DTB_ADDR = 0x22080000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (b) => Array.from(b, (n) => n.toString(16).padStart(2, '0')).join('');
const h = (n) => n.toString(16);
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const be32 = (b) => (b[0] << 24 | b[1] << 16 | b[2] << 8 | b[3]) >>> 0;
const le32 = (b) => (b[0] | b[1] << 8 | b[2] << 16 | b[3] << 24) >>> 0;

// ------------------------------------------------------------------- lz4 --
// Just enough LZ4 for the AIO's kernel: the frame fpvOS's post-image.sh
// makes (independent blocks of up to 4 MiB) inside its uImage.
function lz4Block(src, out, limit) {
  const bad = () => new Error('the kernel\'s LZ4 data is damaged');
  const start = out.length;
  let i = 0;
  const length = (n) => {
    if (n === 15) {
      for (;;) {
        if (i >= src.length) throw bad();
        const b = src[i++]; n += b;
        if (b !== 255) break;
      }
    }
    return n;
  };
  for (;;) {
    if (i >= src.length) throw bad();
    const token = src[i++];
    const lit = length(token >> 4);
    if (i + lit > src.length) throw bad();
    for (let k = 0; k < lit; k++) out.push(src[i + k]);
    i += lit;
    if (i === src.length) break;   // the last sequence has literals only
    if (i + 2 > src.length) throw bad();
    const off = src[i] | src[i + 1] << 8;
    i += 2;
    const n = length(token & 15) + 4;
    if (off === 0 || off > out.length - start) throw bad();
    const from = out.length - off;
    for (let k = 0; k < n; k++) out.push(out[from + k]);
    if (out.length - start > limit) throw bad();
  }
}

export function lz4Unframe(src) {
  const bad = (what) => new Error(`the kernel's LZ4 frame is damaged (${what})`);
  const u32At = (at) => (at + 4 <= src.length ? le32(src.subarray(at, at + 4)) : null);
  if (u32At(0) !== 0x184d2204) throw bad('no LZ4 frame');
  if (src.length < 7) throw bad('header');
  const flg = src[4], bd = src[5];
  if (flg >> 6 !== 1 || flg & 1 || bd & 0x8f) throw bad('an unsupported LZ4 frame');
  const max = 1 << (8 + 2 * ((bd >> 4) & 7));
  const blockSums = (flg & 0x10) !== 0;
  let i = 6 + (flg & 0x08 ? 8 : 0) + 1;
  const out = [];
  for (;;) {
    const word = u32At(i);
    if (word == null) throw bad('truncated');
    i += 4;
    if (word === 0) break;
    const n = word & 0x7fffffff;
    if (i + n > src.length) throw bad('truncated');
    const data = src.subarray(i, i + n);
    if (word & 0x80000000) for (const b of data) out.push(b);
    else lz4Block(data, out, max);
    i += n + (blockSums ? 4 : 0);
  }
  return Uint8Array.from(out);
}

// ---------------------------------------------------------------- kernel --
const IMAGE_ADDR = 0x20200000;   // where `bootm loados` unpacks the kernel
const LOG_LEN = 0x20000;         // printk's buffer
// (Image length, size in memory, __log_buf - _text) from System.map: fpvOS's
// p1-aio kernel 6.18.36 of 2026-11-30 and 2026-12-01 (p1-aio at 172ae455).
const KNOWN_LOGS = Object.freeze([[7780452, 0x7c0000, 0x7768f8]]);

// The kernel as `bootm loados` must leave it: its length and CRC-32, and
// where its log is when this kernel is a known one.
export function unpacked(kernel) {
  if (kernel.length < 0x80) throw new Error('The kernel is truncated.');
  const payload = be32(kernel.subarray(0x4c, 0x50));
  if (0x80 + payload > kernel.length) throw new Error('The kernel is truncated.');
  let image;
  try { image = lz4Unframe(kernel.subarray(0x80, 0x80 + payload)); } catch (e) { throw new Error(`The kernel cannot be unpacked: ${e.message}.`); }
  if (image.length < 64 || String.fromCharCode(...image.subarray(56, 60)) !== 'ARM\x64') throw new Error('The kernel is not an arm64 Linux image.');
  const v = new DataView(image.buffer, image.byteOffset, image.byteLength);
  const imageSize = Number(v.getBigUint64(16, true));
  const known = KNOWN_LOGS.find(([len, size]) => len === image.length && size === imageSize);
  return { len: image.length, crc: crc32(image), imageSize, logAddr: known ? IMAGE_ADDR + known[2] : null };
}

// The kernel and device tree of the AIO's .fwu (or of its bundle's padded
// images): kernel.img as the build makes it (an "OTRA" header, a uImage,
// rounded up to 512 bytes) and the tree at its own length.
export function ramImages(kernelImg, dtbImg) {
  const bad = (what) => new Error(`The AIO's fpvOS has no usable ${what}.`);
  const k = kernelImg;
  if (k.length < 0x80 || String.fromCharCode(...k.subarray(0, 4)) !== 'OTRA' || !same(k.subarray(0x40, 0x44), [0x27, 0x05, 0x19, 0x56])) throw bad('kernel');
  const klen = Math.ceil((0x80 + be32(k.subarray(0x4c, 0x50))) / 512) * 512;
  if (klen > k.length) throw bad('kernel');
  const d = dtbImg;
  if (d.length < 8 || !same(d.subarray(0, 4), [0xd0, 0x0d, 0xfe, 0xed])) throw bad('device tree');
  const dlen = be32(d.subarray(4, 8));
  if (dlen > d.length) throw bad('device tree');
  return { kernel: k.subarray(0, klen), dtb: d.subarray(0, dlen) };
}

// ---------------------------------------------------------------- loader --
// The P1 AIO's stock 2.1.2 U-Boot loader, at relocation base 0x2fe6e000:
// report byte 255, 15-byte frames both ways, short commands.
const BASE = 0x2fe6e000;
export const AIO_LAYOUT = Object.freeze({
  report: 255, magic: BASE + 444336, table: BASE + 444104, callback: BASE + 444264, command: BASE + 132912,
  callbacks: Object.freeze([BASE + 248296, 0, 0, 0, BASE + 249128, BASE + 249584, 0]),
  fingerprints: Object.freeze([
    [BASE + 249128, '4424c6e18b88cd4f4ca7f8165df6b8f5ebe0785ace4a8503b35f4f57e6fc70ec'],
    [BASE + 249584, '3814e960cd09ae28c8068889bd13c5c4a75cac9a5dff409164a9921168d90fdb'],
    [BASE + 132912, 'd5e7caa635ba5af4b785d0e665f8ddeccadd6c2f7e3afaa483725954a328992e'],
    [BASE + 246000, 'fa1863401a64e73cb609ac67db1e64163a8998c6d83c7672557afcec67709910'],
  ]),
  chunk: 15,
});
const MAGIC = Uint8Array.of(4, 85, 255, 170, 65, 82, 84, 79);

export function frame(kind, body, first = AIO_LAYOUT.report) {
  const p = new Uint8Array(48 + body.length), v = new DataView(p.buffer);
  p.set(MAGIC); p[0] = first;
  v.setUint32(16, p.length, true); v.setUint32(20, 1, true); p[28] = 1;
  v.setUint16(36, kind, true); v.setUint16(38, 12, true); v.setUint32(40, body.length, true); p.set(body, 48);
  return p;
}
const setup = (tag, count, address) => {
  const p = new Uint8Array(16), v = new DataView(p.buffer);
  p.set(new TextEncoder().encode(tag)); v.setUint32(4, count, true); v.setBigUint64(8, BigInt(address), true);
  return p;
};
const sha256 = async (b) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', b)));

// The loader on the app's `usb` module. send(frames[]) and the packets read
// come from `io` ({ out(frames), next(timeoutMs) }), so tests stand in for it.
export class AioLoader {
  constructor(io, { log = () => {}, commandPause = 200 } = {}) {
    this.io = io; this.log = log; this.commandPause = commandPause; this.verified = false;
  }

  // Open the loader on USB: its HID interface claimed from the system, its
  // IN endpoint read into a queue. Waits up to `waitMs` for it to appear.
  static async open(app, { waitMs = 60000, log = () => {}, wait = sleep } = {}) {
    const until = Date.now() + waitMs;
    let dev = null;
    for (;;) {
      dev = (await app.usb.list()).find((d) => d.vendorId === LOADER_USB.vendorId && d.productId === LOADER_USB.productId);
      if (dev || Date.now() >= until) break;
      await wait(500);
    }
    if (!dev) throw new Error('The AIO\'s USB loader (1d6b:0100) did not appear. Unplug the AIO for five seconds: it starts stock.');
    if (app.os === 'windows') {
      const r = await app.driver.prepare(LOADER_USB.vendorId, LOADER_USB.productId);
      if (r.installed) {
        log('WinUSB is bound to the USB loader.');
        dev = (await app.usb.list()).find((d) => d.vendorId === LOADER_USB.vendorId && d.productId === LOADER_USB.productId) ?? dev;
      }
    }
    const iface = (dev.interfaces ?? []).find((i) => i.class === 3);
    const epIn = iface?.endpoints.find((e) => e.kind === 'interrupt' && e.address & 0x80);
    const epOut = iface?.endpoints.find((e) => e.kind === 'interrupt' && !(e.address & 0x80));
    if (!epIn || !epOut) throw new Error('The USB loader has no HID interface with interrupt endpoints.');
    const handle = await app.usb.open(dev.key);
    await app.usb.claim(handle, iface.number);
    const queue = [];
    let waiter = null, ended = null;
    await app.usb.listen(handle, epIn.address, 64, {
      onData: (p) => { if (waiter) { const w = waiter; waiter = null; w.resolve(p); } else queue.push(p); },
      onEnd: (why) => { ended = why || 'the loader left USB'; waiter?.reject(new Error(`The USB loader stopped answering (${ended}).`)); waiter = null; },
    });
    const io = {
      out: async (frames) => { for (let i = 0; i < frames.length; i += 512) await app.usb.out(handle, epOut.address, frames.slice(i, i + 512)); },
      next: (timeoutMs) => {
        if (queue.length) return Promise.resolve(queue.shift());
        if (ended) return Promise.reject(new Error(`The USB loader stopped answering (${ended}).`));
        return new Promise((resolve, reject) => {
          const t = setTimeout(() => { waiter = null; reject(new Error('No reply from the USB loader.')); }, timeoutMs);
          waiter = { resolve: (p) => { clearTimeout(t); resolve(p); }, reject: (e) => { clearTimeout(t); reject(e); } };
        });
      },
      drain: () => { queue.length = 0; },
      close: () => app.usb.close(handle),
    };
    return new AioLoader(io, { log });
  }

  close() { return this.io.close?.(); }

  async send(kind, body) { await this.io.out([frame(kind, body)]); }

  async readRaw(address, size) {
    const out = new Uint8Array(size);
    for (let off = 0; off < size;) {
      const count = Math.min(AIO_LAYOUT.chunk, size - off);
      this.io.drain?.();
      await this.send(5, setup('ufgt', count, address + off));
      const p = await this.io.next(1500);
      const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
      if (p.length !== 48 + count || !same(p.subarray(1, 8), MAGIC.subarray(1)) || v.getUint16(36, true) !== 2 || v.getUint32(40, true) !== count) {
        throw new Error('Malformed reply from the USB loader.');
      }
      out.set(p.subarray(48), off);
      off += count;
    }
    return out;
  }

  // One frame of setup, then the data 15 bytes a frame (never 16: a 16-byte
  // body is read as a transfer setup), in batches. progress(done, total).
  async writeRaw(address, data, progress = () => {}) {
    const frames = [frame(4, setup('uftr', data.length, address))];
    const ends = [0];
    for (let off = 0; off < data.length;) {
      let c = Math.min(AIO_LAYOUT.chunk, data.length - off);
      if (c === 16) c = 8;
      frames.push(frame(4, data.subarray(off, off + c)));
      off += c; ends.push(off);
    }
    for (let i = 0; i < frames.length; i += 512) {
      await this.io.out(frames.slice(i, i + 512));
      const done = ends[Math.min(i + 511, ends.length - 1)];
      if (data.length > 4096) progress(done, data.length);
    }
  }

  // The loader answers as the AIO's (its magic, never patched); then the four
  // fingerprints and the dispatch table; then the command callback. Nothing is
  // written to RAM if any check fails.
  async verify() {
    const L = AIO_LAYOUT;
    let m;
    try { m = await this.readRaw(L.magic, 8); } catch { m = null; }
    if (!m || m[0] !== L.report || !same(m.subarray(1), MAGIC.subarray(1))) {
      throw new Error('The USB loader did not answer as the P1 AIO\'s stock 2.1.2 loader. Unplug the AIO for five seconds: it starts stock.');
    }
    for (const [address, want] of L.fingerprints) {
      if (await sha256(await this.readRaw(address, 64)) !== want) {
        throw new Error('Unsupported bootloader: it answers like the P1 AIO stock 2.1.2 one, but its code does not match; nothing was written. Unplug the AIO for five seconds.');
      }
    }
    const table = await this.readRaw(L.table, 168), v = new DataView(table.buffer);
    for (let i = 0; i < 7; i++) {
      const kind = v.getBigUint64(i * 24, true), zero = v.getBigUint64(i * 24 + 8, true), ptr = v.getBigUint64(i * 24 + 16, true);
      if (kind !== BigInt(i >= 4 ? i : 0) || zero !== 0n || !(ptr === BigInt(L.callbacks[i]) || i === 6 && ptr === BigInt(L.command))) {
        throw new Error('Unrecognized bootloader dispatch table; nothing was written.');
      }
    }
    const cb = new Uint8Array(8); new DataView(cb.buffer).setBigUint64(0, BigInt(L.command), true);
    await this.writeRaw(L.callback, cb);
    if (!same(await this.readRaw(L.callback, 8), cb)) throw new Error('RAM callback verification failed; nothing was written.');
    this.verified = true;
    this.log('The USB loader is the P1 AIO\'s stock 2.1.2 one (4 fingerprints + dispatch table).');
  }

  #need() { if (!this.verified) throw new Error('internal: the loader is not verified'); }

  // The sequences' interface: command, read, poke, load.
  async command(text) {
    this.#need();
    if (text.length > 15) throw new Error(`internal: command too long (${text})`);
    await this.send(6, new TextEncoder().encode(text));
    await sleep(this.commandPause);
  }
  async read(address, size) {
    this.#need();
    if (address < 0x20000000 || address + size > 0x30000000) throw new Error(`internal: read outside RAM (0x${h(address)})`);
    return this.readRaw(address, size);
  }
  async poke(word) { this.#need(); await this.writeRaw(SCRATCH, Uint8Array.from(word)); }
  async load(name, address, data, progress = () => {}) {
    this.#need();
    await this.writeRaw(address, data, progress);
    await this.poke([0, 0, 0, 0]);
    for (const c of [`set a ${h(address)}`, `set n ${h(data.length)}`, `set s ${h(SCRATCH)}`, 'crc32 $a $n $s']) await this.command(c);
    const got = be32(await this.read(SCRATCH, 4)), want = crc32(data);
    if (got !== want) throw new Error(`The ${name} did not arrive whole in RAM (checksum ${got.toString(16).padStart(8, '0')}, expected ${want.toString(16).padStart(8, '0')}). Nothing was started. Unplug the AIO for five seconds: it starts stock.`);
    this.log(`${name}: verified in RAM (CRC32 ${want.toString(16).padStart(8, '0')}).`);
  }
}

// ------------------------------------------------------------- sequences --
// Written against u = { command, read, poke, load }: the loader, or a U-Boot
// stand-in in the tests.
const run = async (u, list) => { for (const c of list) await u.command(c); };

// The installed unit's kernel line, less mtdparts=: the root is the squashfs
// on fpvOS's bank, userapp1 (mtdblock17), or userapp0 on a bank-1 unit.
export const flashRootArgs = (bank) =>
  `console=ttyS0,1152000 earlycon loglevel=4 mem=128M clk_ignore_unused root=/dev/mtdblock${16 + (bank === 1 ? 1 : 0)} rootfstype=squashfs rootwait ro`;

// A long value, built up in 15-character commands.
async function setWords(u, v, text) {
  let first = true;
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const pieces = [word.slice(0, 6)];
    for (let i = 6; i < word.length; i += 5) pieces.push(word.slice(i, i + 5));
    for (let n = 0; n < pieces.length; n++) {
      if (first) { await u.command(`set ${v} ${pieces[n]}`); first = false; }
      else if (n === 0) await u.command(`set ${v} $${v} ${pieces[n]}`);
      else await u.command(`set ${v} \${${v}}${pieces[n]}`);
    }
  }
}

async function status(u) {
  await u.poke([0xee, 0xee, 0xee, 0xee]);
  await u.command(`mw ${h(SCRATCH)} $?`);
  return le32(await u.read(SCRATCH, 4));
}

// The boot-request word (0x0a106138): 3 asks the SPL for this loader; the
// kernel's boot guard counts failed boots in it. 0x202 makes a first crash or
// hang come back here, the dead kernel's log still in RAM.
async function bootWord(u) {
  await u.poke([0xee, 0xee, 0xee, 0xee]);
  await run(u, ['set b a106138', `set c ${h(SCRATCH)}`, 'cp.l $b $c 1']);
  return le32(await u.read(SCRATCH, 4));
}

async function crcAt(u, v, len) {
  await u.poke([0, 0, 0, 0]);
  await run(u, [`set s ${h(len)}`, `set c ${h(SCRATCH)}`, `crc32 $${v} $s $c`]);
  return be32(await u.read(SCRATCH, 4));
}

// A variable's value, as U-Boot holds it: a "set" that was lost leaves the old one.
async function valueOf(u, v) {
  await u.poke([0xee, 0xee, 0xee, 0xee]);
  await u.command(`mw ${h(SCRATCH)} $${v}`);
  return le32(await u.read(SCRATCH, 4));
}

async function checked(u, cmd, what, log) {
  log(`U-Boot: ${what}`);
  await u.command(cmd);
  const rc = await status(u);
  if (rc !== 0) {
    const silent = rc === 0xeeeeeeee ? ' (the command channel did not answer)' : '';
    throw new Error(`"${what}" failed in U-Boot (return code 0x${h(rc)})${silent}. Nothing was written to the flash. Unplug the AIO for five seconds: it starts stock.`);
  }
}

// Load the kernel and device tree, set the installed unit's kernel line, run
// `bootm` a stage at a time, checking each; then the crash trap, and start.
// Sends no flash command.
export async function startFromRam(u, { kernel, dtb, bank, log = () => {}, progress = () => {} }) {
  const k = unpacked(kernel);
  await u.load('kernel', KERNEL_ADDR, kernel, (d, t) => progress('kernel', d, t));
  await u.load('device tree', DTB_ADDR, dtb, (d, t) => progress('device tree', d, t));
  await setWords(u, 'x', flashRootArgs(bank));
  await run(u, [
    'set bootargs $x',
    'set H ffffffff', 'set H $H$H', 'set fdt_high $H',
    'set A setenv', 'set i initrd_hi', 'set c $A $i', 'set c ${c}gh $H', 'run c',
    'set B bootm_', 'set C boot_', 'set D mode', 'set E nosec',
    'set c $A $B$C', 'set c $c$D $E', 'run c',
    'set a 24400000', 'set r -', 'set f 22080000',
  ]);
  log(`boot-request word before bootm: 0x${h(await bootWord(u))}`);
  await run(u, ['set k bootm', 'set k $k start', 'set k $k $a $r', 'set k $k $f', 'set i ramdisk', 'set j bootm $i', 'set j $j $a']);
  await checked(u, 'run k', 'bootm start $a $r $f', log);
  await checked(u, 'bootm loados $a', 'bootm loados $a', log);
  await u.command(`set d ${h(IMAGE_ADDR)}`);
  const got = await crcAt(u, 'd', k.len);
  if (got !== k.crc) {
    throw new Error(`The kernel did not unpack correctly in RAM (checksum ${got.toString(16).padStart(8, '0')}, expected ${k.crc.toString(16).padStart(8, '0')}). Nothing was started. Unplug the AIO for five seconds: it starts stock.`);
  }
  log(`the kernel unpacked correctly at 0x${h(IMAGE_ADDR)}`);
  await checked(u, 'run j', 'bootm ramdisk $a', log);
  await checked(u, 'bootm fdt $a', 'bootm fdt $a', log);
  await checked(u, 'bootm prep $a', 'bootm prep $a', log);
  if (!same(await u.read(DTB_ADDR, 4), [0xd0, 0x0d, 0xfe, 0xed])) {
    throw new Error('No device tree at its address after "bootm prep". Nothing was started. Unplug the AIO for five seconds: it starts stock.');
  }
  log(`boot-request word after prep: 0x${h(await bootWord(u))}`);
  await u.command('mw a106138 202');
  log(`crash trap set; boot-request word now 0x${h(await bootWord(u))} (0x202 expected)`);
  log('starting the kernel (bootm go)');
  await u.command('bootm go $a');
  return k;
}

// ---- back to stock: the two record areas, each read whole as its 64 KiB --
const TAIL_OFF = 0x1ff0000, AREA_LEN = 0x10000, TAIL_RAM = 0x24c00000, RECORD_OFF = 0xb000;
const HEAD_OFF = 0x90000, HEAD_RAM = TAIL_RAM + 0x20000;
const USED = 13 * 128, ENTRIES = 128 * 128, STAMP = 76;
const ones = (n) => crc32(new Uint8Array(n).fill(0xff));

async function crcOf(u, addr, len) { await u.command(`set e ${h(addr)}`); return crcAt(u, 'e', len); }

async function readArea(u, off, ram) {
  await run(u, [`set d ${h(ram)}`, 'mw.l $d 0 4000', `set o ${h(off)}`, `set l ${h(AREA_LEN)}`, 'set k sf read', 'set k $k $d $o', 'set k $k $l', 'run k']);
  const rc = await status(u);
  if (rc !== 0) throw new Error(`"sf read" failed in U-Boot (return code 0x${h(rc)}). Nothing was erased.`);
}

async function entriesAt(u, addr) {
  const entries = new Uint8Array(ENTRIES);
  entries.set(await u.read(addr, USED));
  return (await crcOf(u, addr, ENTRIES)) === crc32(entries) ? entries : null;
}

const stamped = (s) => s.length === STAMP && String.fromCharCode(...s.subarray(0, 8)) === 'FPVOSHA1'
  && s.subarray(8, 72).every((b) => (b >= 48 && b <= 57) || (b >= 97 && b <= 102))
  && le32(s.subarray(72)) === crc32(s.subarray(0, 72));
const stampOrBlank = (s) => s.every((b) => b === 0xff) || stamped(s);

// { kind: 'blank' | 'record' | 'other', image, alone }
async function tailArea(u) {
  await readArea(u, TAIL_OFF, TAIL_RAM);
  if (await crcOf(u, TAIL_RAM, AREA_LEN) === ones(AREA_LEN)) return { kind: 'blank' };
  const at = TAIL_RAM + RECORD_OFF;
  const stamp = await u.read(at, STAMP);
  const gap = await crcOf(u, at + STAMP, 0xe00 - STAMP) === ones(0xe00 - STAMP);
  const alone = await crcOf(u, TAIL_RAM, RECORD_OFF) === ones(RECORD_OFF) && stampOrBlank(stamp) && gap;
  const entries = await entriesAt(u, at + 0xe00);
  if (!entries) return { kind: 'other' };
  const image = new Uint8Array(TAIL_SIZE).fill(gap ? 0xff : 0);
  image.set(stamp);
  image.set(entries, 0xe00);
  image.set(await u.read(TAIL_RAM + AREA_LEN - 0x200, 0x200), 0xe00 + ENTRIES);
  return { kind: 'record', image, alone };
}

async function headArea(u) {
  await readArea(u, HEAD_OFF, HEAD_RAM);
  if (await crcOf(u, HEAD_RAM, AREA_LEN) === ones(AREA_LEN)) return { kind: 'blank' };
  const stamp = await u.read(HEAD_RAM + RECORD0_SIZE, STAMP);
  const after = RECORD0_SIZE + STAMP;
  const alone = stampOrBlank(stamp) && await crcOf(u, HEAD_RAM + after, AREA_LEN - after) === ones(AREA_LEN - after);
  const entries = await entriesAt(u, HEAD_RAM + 0x400);
  if (!entries) return { kind: 'other' };
  const image = new Uint8Array(TAIL_SIZE).fill(0xff);
  image.set(await u.read(HEAD_RAM, 0x400));
  image.set(entries, 0x400);
  return { kind: 'record', image, alone };
}

const sameArea = (a, b) => a.kind === b.kind && (a.kind !== 'record' || a.alone === b.alone && same(a.image, b.image));

// Which record is fpvOS's ('tail' | 'head'), null when stock is selected by a
// valid record and the other place is blank; throws for anything else.
export function fpvosRecord(head, tail, a) {
  if (head.kind === 'other') throw new Error('The gpt partition holds something other than a boot record');
  if (tail.kind === 'other') throw new Error('The end of the flash holds something other than a boot record');
  if (head.kind === 'blank' && tail.kind === 'blank') throw new Error('The AIO has no boot record at all');
  if (tail.kind === 'blank') {
    const r0 = head.image;
    if (splValid(r0.subarray(0x200, 0x400), r0.subarray(0x400, RECORD0_SIZE), false)) return null;
    throw new Error('GPT record 0 is not whole, and there is no other');
  }
  if (head.kind === 'blank') {
    const t = tail.image;
    if (splValid(t.subarray(TAIL_SIZE - 0x200), t.subarray(0xe00, TAIL_SIZE - 0x200), true)) return null;
    throw new Error('GPT record 1 is not whole, and there is no other');
  }
  const r0 = head.image, t = tail.image;
  const h0 = r0.subarray(0x200, 0x400), h1 = t.subarray(TAIL_SIZE - 0x200);
  if (!splValid(h0, r0.subarray(0x400, RECORD0_SIZE), false) || !splValid(h1, t.subarray(0xe00, TAIL_SIZE - 0x200), true)) {
    throw new Error('One of the AIO\'s two boot records is not whole');
  }
  const made = (f) => { try { return f(); } catch { return null; } };
  const tailMade = made(() => tailFor(r0.subarray(0, RECORD0_SIZE), a));
  if (tail.alone && generation(h1) > generation(h0) && tailMade && same(tailMade.subarray(0xe00), t.subarray(0xe00))) return 'tail';
  const headMade = made(() => headFor(t, a));
  if (head.alone && generation(h0) > generation(h1) && headMade && same(headMade.subarray(0, RECORD0_SIZE), r0.subarray(0, RECORD0_SIZE))) return 'head';
  throw new Error('The AIO\'s two boot records are not stock\'s and the one fpvOS makes from it');
}

// From the loader: erase fpvOS's boot record, so the SPL boots stock's bank.
// `check` only reports. Resolves with what is now true, for the user.
export async function backToStock(u, { assets, check = false, log = () => {}, wait = sleep }) {
  await u.command('sf probe');
  let rc = await status(u);
  if (rc !== 0) throw new Error(`"sf probe" failed in U-Boot (return code 0x${h(rc)}). Nothing was erased.`);
  const head = await headArea(u), tail = await tailArea(u);
  let which;
  try { which = fpvosRecord(head, tail, assets); } catch (e) { throw new Error(`${e.message}: not erasing anything. Send the log.`); }
  if (which == null) {
    log('one whole boot record, stock\'s, and the other place erased: no fpvOS boot record');
    return 'The AIO has no fpvOS boot record: it already starts stock. Unplug it for five seconds.';
  }
  const [off, what] = which === 'tail' ? [TAIL_OFF, 'the last 64 KiB of the flash'] : [HEAD_OFF, 'the gpt partition'];
  log(`found fpvOS's boot record in ${what} (the AIO starts fpvOS); stock's is ${which === 'tail' ? 'GPT record 0, in the gpt partition' : 'GPT record 1, at the end of the flash'}, whole`);
  if (check) return 'The AIO has fpvOS\'s boot record: it starts fpvOS. Nothing was erased.';
  log(`erasing ${what} (0x${h(off)}, 0x${h(AREA_LEN)})`);
  await run(u, [`set o ${h(off)}`, `set l ${h(AREA_LEN)}`]);
  // $o still holds the last area read (the end of the flash) if its "set" was
  // lost: the erase would then take the other record, stock's. Read both back.
  const [o, l] = [await valueOf(u, 'o'), await valueOf(u, 'l')];
  if (o !== off || l !== AREA_LEN) {
    throw new Error(`U-Boot did not take the erase's address (it holds 0x${h(o)}, 0x${h(l)}; 0x${h(off)}, 0x${h(AREA_LEN)} expected). Nothing was erased. Run it again.`);
  }
  await u.command('sf erase $o $l');
  await wait(3000);
  rc = await status(u);
  if (rc !== 0) throw new Error(`"sf erase" failed in U-Boot (return code 0x${h(rc)}). Run it again; the log says what the flash holds.`);
  const headNow = await headArea(u), tailNow = await tailArea(u);
  const [erased, kept, was] = which === 'tail' ? [tailNow, headNow, head] : [headNow, tailNow, tail];
  if (erased.kind !== 'blank') throw new Error('fpvOS\'s boot record does not read back erased. Run it again.');
  let still;
  try { still = fpvosRecord(headNow, tailNow, assets); } catch { still = 'bad'; }
  if (!sameArea(kept, was) || still !== null) {
    throw new Error('Stock\'s boot record does not read back as it was. Do not unplug the AIO: save the log and send it.');
  }
  log('erased and read back blank; stock\'s boot record reads back whole');
  return 'fpvOS\'s boot record is erased. Unplug the AIO for five seconds: it starts stock.';
}

// printk's buffer: records of text between binary ids, the printable runs.
export function textOf(raw) {
  const lines = [];
  let cur = [];
  for (const b of [...raw, 0]) {
    if ((b >= 32 && b < 127) || b === 9) cur.push(b);
    else { if (cur.length >= 4) lines.push(String.fromCharCode(...cur)); cur = []; }
  }
  return lines;
}

// After a failed start caught by the trap: the dead kernel's log, still in RAM.
export async function crashLog(u, logAddr, progress = () => {}) {
  const raw = new Uint8Array(LOG_LEN);
  for (let off = 0; off < LOG_LEN;) {
    const n = Math.min(LOG_LEN - off, 15 * 256);
    raw.set(await u.read(logAddr + off, n), off);
    off += n;
    progress(off, LOG_LEN);
  }
  return textOf(raw);
}

// ------------------------------------------------------- fpvOS → loader --
// fpvOS's updater returns to stock itself, but an older one refuses a unit it
// does not know. Such an fpvOS has no command that starts the USB loader; its
// boot guard does: three crashes in a row start the loader instead of fpvOS.
// So the recipe logs in to fpvOS over its USB network (192.168.2.1,
// root/root, on the computer's own network: ssh 2), checks it is fpvOS on a
// P1 AIO, and has the kernel crash until the loader appears. A crash writes
// nothing: fpvOS runs from RAM.
export const SAYS_CRASHING = 'fpvOS P1 AIO: its kernel crashes now, on purpose';
export const CRASH_COMMAND = 'PATH=/sbin:/usr/sbin:/bin:/usr/bin; '
  + "tr '\\000' '\\n' < /proc/device-tree/compatible | grep -qx 'betafpv,p1-aio' && [ -s /etc/fpvos-version ] || "
  + "{ echo 'not fpvOS on a P1 AIO: nothing done'; exit 3; }; "
  + "echo 'fpvOS P1 AIO: its kernel crashes now, on purpose'; sync; sleep 1; echo c > /proc/sysrq-trigger";
const CRASHES = 4;

// reach: { loader(): bool, crash(): lines (throws when unreachable), pause(ms) }
export async function fpvosToLoader(reach, log = () => {}) {
  for (let round = 1; round <= CRASHES; round++) {
    if (await reach.loader()) { log('the USB loader is on USB'); return; }
    log(`crash ${round}: logging in to fpvOS at 192.168.2.1:22`);
    let lines;
    try { lines = await reach.crash(); } catch (e) {
      throw new Error(`fpvOS could not be reached over its USB network (${e.message}). Nothing was changed: the unit still runs fpvOS.`);
    }
    for (const l of lines) log(`fpvOS: ${l}`);
    if (!lines.some((l) => l.trim() === SAYS_CRASHING)) {
      throw new Error('The unit at 192.168.2.1 did not say it is fpvOS on a P1 AIO: nothing was done to it. Send the log.');
    }
    log(`crash ${round}: the kernel crashed; waiting for the unit to restart`);
    await reach.pause(10000);
    for (let waited = 10000; waited < 25000; waited += 3000) {
      if (await reach.loader()) { log(`the USB loader is on USB, after ${round} crash(es)`); return; }
      await reach.pause(3000);
    }
  }
  if (await reach.loader()) return;
  throw new Error(`The USB loader did not appear after ${CRASHES} crashes. Nothing was written: the unit still starts fpvOS. Send the log.`);
}

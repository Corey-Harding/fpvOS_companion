// Back to stock on a VRX running fpvOS from Caddx's own image: the LZO chunks,
// the stock system's fingerprint as the unit's updater computes it, and the
// kernel/DTB restoration bundle (stages/vrx-stock-restore.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { lzo1xDecompress } from '../lzo.js';
import { parseVrx } from '../devices/ascent-vrx.js';
import { vrxStockRestore, stockRoot, unitStockRoot } from '../stages/vrx-stock-restore.js';
import { crc32 } from '../checksum.js';
import { CMD } from '../transports/ascent.js';
import { TEST_VRX_KEY, signVrx } from './fixtures.mjs';

const sha = (b) => createHash('sha256').update(b).digest('hex');

test('LZO1X: liblzo\'s output decodes exactly; a damaged stream is refused', () => {
  const packed = new Uint8Array(fs.readFileSync(new URL('./fixtures/lzo1x-sample.lzo', import.meta.url)));
  const out = lzo1xDecompress(packed, 278264);
  assert.equal(sha(out), '75298d248d0afa81f99274677346ff9dc7c8eef4ddaa060d611630837f180ba8');
  assert.throws(() => lzo1xDecompress(packed.subarray(0, packed.length - 3), 278264), /LZO stream damaged/);
  assert.throws(() => lzo1xDecompress(packed, 278263), /LZO stream damaged/);
});

// literals only: 0, its length, the bytes, the end marker
function lzoLiterals(data) {
  const rest = data.length - 18, z = Math.floor((rest - 1) / 255);
  return Uint8Array.from([0, ...new Array(z).fill(0), rest - 255 * z, ...data, 0x11, 0, 0]);
}

const PEB = 0x20000, VID = 2048, DATA = 4096, LEB = PEB - DATA;
function ubiHeader(magic, fill) {
  const h = new Uint8Array(64), v = new DataView(h.buffer);
  h.set(Buffer.from(magic)); h[4] = 1; fill(v, h);
  v.setUint32(60, (crc32(h.subarray(0, 60)) ^ 0xffffffff) >>> 0);
  return h;
}
function peb(vol, lnum, sqnum, data) {
  const b = new Uint8Array(PEB).fill(0xff);
  b.set(ubiHeader('UBI#', (v) => { v.setUint32(16, VID); v.setUint32(20, DATA); }));
  b.set(ubiHeader('UBI!', (v, h) => { h[5] = 1; v.setUint32(8, vol); v.setUint32(12, lnum); v.setBigUint64(24, BigInt(sqnum)); }), VID);
  b.set(data, DATA);
  return b;
}

// A Caddx-like VRX image: kernel, dtb and userapp0 (UBI with a SquashFS),
// each one LZO chunk, signed with the test key.
function caddxImage({ kernel, dtb, squashfs }) {
  const ubi = new Uint8Array(4 * PEB).fill(0xff);
  ubi.set(peb(0, 1, 7, squashfs.subarray(LEB)), 0);
  ubi.set(peb(0, 0, 3, squashfs.subarray(0, LEB)), PEB);
  ubi.set(peb(0, 1, 2, new Uint8Array(LEB)), 2 * PEB);   // an older copy of block 1
  const parts = [['kernel', 0xb40000, 0x600000, kernel], ['dtb', 0x1140000, 0x60000, dtb], ['userapp0', 0x11a0000, 0x1500000, ubi]];
  const chunks = parts.map(([, , , d]) => lzoLiterals(d));
  const table = 0x2a0 + 0x100, segs = table + parts.length * 52, start = segs + parts.length * 32;
  const bytes = new Uint8Array(start + chunks.reduce((n, c) => n + c.length, 0));
  const v = new DataView(bytes.buffer);
  const u64 = (o, n) => v.setBigUint64(o, BigInt(n), true);
  bytes.set(Buffer.from('ASW\0')); v.setUint32(4, 5, true);
  [18, 21, 10].forEach((n, i) => v.setUint32(8 + i * 4, n, true));
  bytes.set(Buffer.from('OTRA'), 0x80); v.setUint16(0x84, 0x0101, true); bytes[0x86] = bytes[0x87] = 2;
  v.setUint16(0x8a, 32, true); v.setUint16(0x8c, 256, true);
  u64(0x90, bytes.length - 0x2a0); v.setUint32(0x9c, 0x100, true);
  v.setUint16(0xa0, parts.length, true); v.setUint16(0xa2, parts.length, true);
  let at = start;
  parts.forEach(([name, flash, size, data], i) => {
    const o = table + i * 52;
    bytes.set(Buffer.from(name), o); u64(o + 32, flash); u64(o + 40, size); v.setUint32(o + 48, 1, true);
    const s = segs + i * 32;
    u64(s, at - 0x80); u64(s + 8, flash); u64(s + 16, chunks[i].length); u64(s + 24, data.length);
    bytes.set(chunks[i], at); at += chunks[i].length;
  });
  return signVrx(bytes);
}

test('a Caddx VRX image: its stock system\'s fingerprint and a kernel/DTB restoration bundle', async () => {
  const kernel = randomBytes(5000), dtb = randomBytes(300);
  const squashfs = new Uint8Array(LEB + 777);
  squashfs.set(randomBytes(squashfs.length)); squashfs.set(Buffer.from('hsqs'));
  new DataView(squashfs.buffer).setBigUint64(40, BigInt(squashfs.length), true);
  const bytes = caddxImage({ kernel, dtb, squashfs });
  const parsed = await parseVrx(bytes, 'Ascent_G_Gnd_18_21_10.img', { publicKey: TEST_VRX_KEY });
  assert.deepEqual(parsed.errors, []);
  // a missing block is refused
  const half = new Uint8Array(2 * PEB).fill(0xff); half.set(peb(0, 0, 1, squashfs.subarray(0, LEB)));
  assert.throws(() => stockRoot(half), /missing a block/);
  const r = await vrxStockRestore(bytes, parsed);
  assert.equal(r.version, '18.21.10');
  assert.equal(r.fingerprint, sha(squashfs));   // the newer copy of block 1
  const b = r.bundle, v = new DataView(b.buffer, b.byteOffset);
  assert.equal(Buffer.from(b.subarray(0, 8)).toString(), 'FPVOSUP1');
  assert.deepEqual([v.getUint32(12, true), v.getUint32(16, true), v.getUint32(20, true), v.getUint32(88, true)], [485, 512 + 0x600000 + 0x60000, 2, 1]);
  assert.equal(Buffer.from(b.subarray(24, 44)).toString(), 'Caddx stock 18.21.10');
  const header = b.slice(0, 512); new DataView(header.buffer).setUint32(508, 0, true);
  assert.equal(crc32(header), v.getUint32(508, true));
  const k = b.subarray(512, 512 + 0x600000);
  assert.deepEqual(k.subarray(0, 5000), new Uint8Array(kernel));
  assert.ok(k.subarray(5000).every((x) => x === 0xff));
  assert.equal(Buffer.from(b.subarray(96 + 36, 96 + 100)).toString(), sha(k));
  assert.deepEqual(b.subarray(512 + 0x600000, 512 + 0x600000 + 300), new Uint8Array(dtb));
});

test('the unit\'s stock system: 64 hex characters, or why not', async () => {
  const reply = (status, text) => {
    const p = new Uint8Array(68); new DataView(p.buffer).setInt32(0, status, true); p.set(Buffer.from(text), 4);
    return { request: async (cmd) => { assert.equal(cmd, CMD.STOCK_ROOT); return { payload: p }; } };
  };
  assert.equal(await unitStockRoot(reply(0, 'ab'.repeat(32))), 'ab'.repeat(32));
  await assert.rejects(unitStockRoot(reply(-1, 'not available on this unit')), /not available/);
});

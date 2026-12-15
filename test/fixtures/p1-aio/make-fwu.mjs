// A synthetic P1 AIO .fwu (valid header, hashes and CRC; pseudo-random
// images of odd lengths), the same bytes every time: the recipe's tests and
// the Companion's Rust (for the reference hashes) both make bundles from it.
import { crc32 } from '../../../checksum.js';
import { createHash } from 'node:crypto';

export function makeFwu(label = '2026.12.test') {
  const names = ['kernel.img', 'betafpv-p1-aio.dtb', 'rootfs.squashfs'];
  const lengths = [0x123457, 0x9a31, 0x2f0001];
  let seed = 0x1234567;
  const images = lengths.map((n) => Uint8Array.from({ length: n }, () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed >>> 24;
  }));
  const total = 512 + lengths.reduce((a, b) => a + b, 0);
  const b = new Uint8Array(total);
  const v = new DataView(b.buffer);
  b.set(new TextEncoder().encode('FPVOSUP1'));
  v.setUint32(8, 1, true); v.setUint32(12, 1345405257, true); v.setUint32(16, total, true); v.setUint32(20, 3, true);
  b.set(new TextEncoder().encode(label), 24);
  let o = 512;
  images.forEach((img, i) => {
    const at = 96 + i * 104;
    b.set(new TextEncoder().encode(names[i]), at);
    v.setUint32(at + 32, img.length, true);
    b.set(new TextEncoder().encode(createHash('sha256').update(img).digest('hex')), at + 36);
    b.set(img, o); o += img.length;
  });
  v.setUint32(508, crc32(b.subarray(0, 512)), true);
  return b;
}

if (process.argv[2]) (await import('node:fs')).writeFileSync(process.argv[2], makeFwu());

// Back to stock on a VRX running fpvOS, from Caddx's own VRX image: its stock
// kernel and device tree, as a kernel/DTB restoration bundle (kind 1) for the
// fpvOS updater, which writes nothing else. The kernel must be the one of the
// stock system still kept on the VRX: the page compares that system's
// fingerprint (STOCK_ROOT, the SHA-256 of its SquashFS) with the image's own
// before it offers the restore.
import { lzo1xDecompress } from '../lzo.js';
import { crc32 } from '../checksum.js';
import { CMD } from '../transports/ascent.js';

// The stock systems of Caddx's VRX releases (UBI volume 0 of userapp0, cut at
// the SquashFS's bytes_used): what a VRX on fpvOS reports for each, with the
// build date its /etc/app.version gives. Caddx published 17.5.8 twice, with
// different systems and kernels: the version alone does not say which.
export const VRX_STOCK_ROOTS = Object.freeze({
  '8be9f28a1e0d26e8f8ccca3d721ac863c75f26ec0f261a67a40c71f9ac1012a5': { version: '19.1.1', built: '2026-11-18' },
  '5badd2d1b56064ee2bc2bfdbdae7450fa8c8fefb21daa17a82864ac02044f553': { version: '18.21.10', built: '2026-08-14' },
  '65ecb4824e8cf0b497f504a39117d00ea18a5108285f032c65dc2e078f1f18b9': { version: '17.5.8', built: '2026-05-13' },
  'f5348a8537d1ca4b24807bbe88bd4d9eb8220dbd0bd52dd17fa5368c3f0136cc': { version: '17.5.8', built: '2026-04-20' },
  'b76427f86a9800ee3428bee38d48a9e32fef8e169e8543fdf94a7eb35ff128a5': { version: '16.5.7', built: '2026-01-22' },
});

const PEB = 0x20000;
const KERNEL = { name: 'kernel', file: 'kernel.img', size: 0x600000 };
const DTB = { name: 'dtb', file: 'ascent-gnd485.dtb', size: 0x60000 };
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (bytes) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));

// A partition as the image writes it: its chunks decompressed in place, the
// rest erased (0xff). null when the image has no data for it.
export function partitionData(bytes, parsed, name) {
  const part = parsed.sections.find((s) => s.name === name);
  if (!part) return null;
  const out = new Uint8Array(part.length).fill(0xff);
  let any = false;
  for (const s of parsed.segments) {
    if (s.flashOffset < part.flashOffset || s.flashOffset + s.rawLength > part.flashOffset + part.length) continue;
    out.set(lzo1xDecompress(bytes.subarray(s.offset, s.offset + s.length), s.rawLength), s.flashOffset - part.flashOffset);
    any = true;
  }
  return any ? out : null;
}

// UBI volume 0's SquashFS, as the updater's stock-root assembles it from the
// unit's stock bank (backends/ascent-vrx/stock-root.h).
export function stockRoot(ubi) {
  const v = new DataView(ubi.buffer, ubi.byteOffset, ubi.byteLength);
  const crcOk = (o) => (crc32(ubi.subarray(o, o + 60)) ^ 0xffffffff) >>> 0 === v.getUint32(o + 60);
  const erased = (o, n) => ubi.subarray(o, o + n).every((b) => b === 0xff);
  const blocks = new Map();
  let geometry = null;
  for (let at = 0; at + PEB <= ubi.length; at += PEB) {
    if (erased(at, 64)) continue;
    if (String.fromCharCode(...ubi.subarray(at, at + 4)) !== 'UBI#' || ubi[at + 4] !== 1 || !crcOk(at)) throw new Error('The image\'s stock system is not UBI.');
    const vid = v.getUint32(at + 16), data = v.getUint32(at + 20);
    if (geometry && (geometry[0] !== vid || geometry[1] !== data)) throw new Error('The image\'s stock system has mixed UBI geometry.');
    geometry = [vid, data];
    const h = at + vid;
    if (erased(h, 64)) continue;
    if (String.fromCharCode(...ubi.subarray(h, h + 4)) !== 'UBI!' || ubi[h + 4] !== 1 || !crcOk(h)) throw new Error('The image\'s stock system has a damaged UBI header.');
    if (v.getUint32(h + 8) !== 0) continue;
    const lnum = v.getUint32(h + 12), seq = v.getBigUint64(h + 24);
    if (!blocks.has(lnum) || blocks.get(lnum).seq < seq) blocks.set(lnum, { seq, data: ubi.subarray(at + data, at + PEB) });
  }
  const first = blocks.get(0)?.data;
  if (!first || String.fromCharCode(...first.subarray(0, 4)) !== 'hsqs') throw new Error('The image has no stock system (no SquashFS in UBI volume 0).');
  const leb = first.length;
  const used = Number(new DataView(first.buffer, first.byteOffset).getBigUint64(40, true));
  if (used < 96 || used > Math.floor(ubi.length / PEB) * leb) throw new Error('The image\'s stock system has a bad size.');
  const out = new Uint8Array(used);
  for (let l = 0; l * leb < used; l++) {
    const b = blocks.get(l);
    if (!b) throw new Error('The image\'s stock system is missing a block.');
    out.set(b.data.subarray(0, Math.min(leb, used - l * leb)), l * leb);
  }
  return out;
}

// The kind-1 bundle fpvOS's tools/fpvos-update/package.py makes from
// full-partition backups, made from the image instead.
async function restoreBundle(kernel, dtb, label) {
  const header = new Uint8Array(512);
  const v = new DataView(header.buffer);
  header.set(new TextEncoder().encode('FPVOSUP1'));
  v.setUint32(8, 1, true);
  v.setUint32(12, 485, true);
  v.setUint32(16, 512 + kernel.length + dtb.length, true);
  v.setUint32(20, 2, true);
  header.set(new TextEncoder().encode(label), 24);
  v.setUint32(88, 1, true);
  const parts = [[KERNEL.file, kernel], [DTB.file, dtb]];
  for (const [i, [name, data]] of parts.entries()) {
    const at = 96 + 104 * i;
    header.set(new TextEncoder().encode(name), at);
    v.setUint32(at + 32, data.length, true);
    header.set(new TextEncoder().encode(await sha256(data)), at + 36);
  }
  v.setUint32(508, crc32(header) >>> 0, true);
  const out = new Uint8Array(512 + kernel.length + dtb.length);
  out.set(header); out.set(kernel, 512); out.set(dtb, 512 + kernel.length);
  return out;
}

// What a Caddx VRX image gives back: its version, its stock system's
// fingerprint, and the restoration bundle of its kernel and device tree.
export async function vrxStockRestore(bytes, parsed) {
  if (parsed.errors?.length) throw new Error(parsed.errors[0]);
  const kernel = partitionData(bytes, parsed, KERNEL.name), dtb = partitionData(bytes, parsed, DTB.name);
  const root = partitionData(bytes, parsed, 'userapp0') ?? partitionData(bytes, parsed, 'userapp1');
  if (!kernel || !dtb || !root || kernel.length !== KERNEL.size || dtb.length !== DTB.size) {
    throw new Error('This Caddx VRX image has no stock kernel, device tree or system to go back to.');
  }
  const version = parsed.versionText;
  return { version, fingerprint: await sha256(stockRoot(root)), bundle: await restoreBundle(kernel, dtb, `Caddx stock ${version}`) };
}

// The unit's own stock system: its fingerprint, or why it has none to give
// (an fpvOS from before STOCK_ROOT does not know the request).
export async function unitStockRoot(session) {
  const f = await session.request(CMD.STOCK_ROOT, new Uint8Array(0), { timeoutMs: 30000, retryMs: 0 });
  const v = new DataView(f.payload.buffer, f.payload.byteOffset, f.payload.byteLength);
  const status = f.payload.length >= 4 ? v.getInt32(0, true) : -1;
  const text = new TextDecoder().decode(f.payload.subarray(4, 68)).replace(/\0.*$/s, '');
  if (status !== 0 || !/^[0-9a-f]{64}$/.test(text)) throw new Error(text || `status ${status}`);
  return text;
}

// The BETAFPV P1 AIO's install from stock firmware: what the recipe
// (p1-aio-recipe.js) sends. Stock 2.1.2 is reached over its own USB network,
// and fpvOS's installer runs there with the install bundle on its standard
// input. A port of the Flasher Companion's aio.rs, aio_bundle.rs and
// aio_gpt.rs, byte for byte (test/p1-aio-recipe.test.mjs): it ships with the
// page, so a new stock layout or installer is a site deploy, not an app update.
//
// The bundle (fpvos-p1-aio-install.tar, as fpvOS's post-image.sh packs it):
// the .fwu's three images padded to 4 KiB with 0xff, the installer's files
// (assets/p1-aio-installer/), the boot record for this unit and the SHA-256
// of the stock record it was made from, and a SHA256SUMS. Before each step
// the unit's records are read (READ_COMMAND, read only) and the boot record
// is made from them: every unit's GPT differs from stock's only in its GUIDs
// and CRCs, and anything else refuses the unit with nothing written.
import { crc32 } from '../checksum.js';
import { parseFpvosBundle } from '../devices/fpvos-bundle.js';

// The AIO's .fwu as every page path checks it (the profile's image parser
// too): fpvOS's backends/p1-aio/profile.json; limits: the bank-1 partitions
// (kernel1, dtb1, userapp1).
export const P1_AIO_BOARD = 1345405257;   // 0x50314149 "P1AI"
export const parseP1AioBundle = (bytes) => parseFpvosBundle(bytes, {
  board: P1_AIO_BOARD, boardName: 'BETAFPV P1 AIO / P1_AIO', maxSize: 16777216,
  names: ['kernel.img', 'betafpv-p1-aio.dtb', 'rootfs.squashfs'],
  limits: [0x3a0000, 0x40000, 0x830000],
});

const DIR = 'fpvos-p1-aio-install';
const SECTOR = 4096;

const te = new TextEncoder();
const td = new TextDecoder();
const hex = (b) => Array.from(b, (n) => n.toString(16).padStart(2, '0')).join('');
export const sha256 = async (b) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', b)));
const concat = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const firstDiff = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return i; return -1; };
const le32 = (b, at) => (b[at] | b[at + 1] << 8 | b[at + 2] << 16 | b[at + 3] << 24) >>> 0;
const putLe32 = (b, at, v) => { b[at] = v & 255; b[at + 1] = v >>> 8 & 255; b[at + 2] = v >>> 16 & 255; b[at + 3] = v >>> 24 & 255; };

// ----------------------------------------------------------------- assets --
// The installer's files and stock's records, the site's (byte-exact).
export const ASSET_NAMES = Object.freeze({
  installSh: 'install.sh', procMtd: 'proc-mtd.expected', readme: 'README.txt',
  record0: 'stock-2.1.2-gpt-primary.bin', tail: 'gpt-tail.bin',
  record0u: 'stock-2.1.2-gpt-primary-updater.bin', tailu: 'gpt-tail-updater.bin',
  tail1: 'stock-2.1.2-gpt-backup-bank1.bin', head1: 'gpt-head.bin',
});

export async function loadAssets(fetchAsset = (name) => fetch(new URL(`../assets/p1-aio-installer/${name}`, import.meta.url))) {
  const out = {};
  for (const [k, name] of Object.entries(ASSET_NAMES)) {
    const r = await fetchAsset(name);
    if (!r.ok) throw new Error(`The P1 AIO installer's ${name} could not be loaded (${r.status}).`);
    out[k] = new Uint8Array(await r.arrayBuffer());
  }
  for (const k of ['installSh', 'procMtd', 'readme']) {
    // stock's shell reads "set -eu\r" as an unknown option and stops
    if (out[k].includes(13)) throw new Error(`The P1 AIO installer's ${ASSET_NAMES[k]} has CRLF line ends.`);
  }
  return Object.freeze(out);
}

// -------------------------------------------------------------------- gpt --
export const RECORD0_SIZE = 34 * 512;
export const TAIL_SIZE = 0x5000;
const ENTRIES = 128, ENTRY = 128, USED = 13;
const R0_HDR = 512, R0_ENTRIES = 1024;
const RECORD_AT = 0xe00, TAIL_HDR = RECORD_AT + ENTRIES * ENTRY;

// What reads, on stock, the bank it runs from (the kernel's command line),
// record 0 (the gpt partition, mtd4) and the flash's last 0x5000 bytes
// (record 1), as `od`'s hex.
export const READ_COMMAND = 'PATH=/sbin:/usr/sbin:/bin:/usr/bin; '
  + "echo '== cmdline'; cat /proc/cmdline; "
  + "echo '== gpt0'; dd if=/dev/mtd4 bs=512 count=34 2>/dev/null | od -A x -t x1; "
  + "echo '== tail'; dd if=/dev/mtd0 bs=4096 skip=8187 count=5 2>/dev/null | od -A x -t x1; "
  + "echo '== end'";

// What a refused unit is, for a bug report (read only).
export const DIAG_COMMAND = 'PATH=/sbin:/usr/sbin:/bin:/usr/bin; '
  + "echo '== version'; cat /usr/usrdata/sdk_version.json 2>&1; uname -a; "
  + "echo '== cmdline'; cat /proc/cmdline; "
  + "echo '== mtd'; cat /proc/mtd; "
  + "echo '== partitions: name, first 16 bytes, lines holding a GPT header'; "
  + 'for d in /sys/class/mtd/mtd*[0-9]; do n=${d##*mtd}; [ $n != 0 ] || continue; '
  + 'echo "mtd$n $(cat $d/name) $(cat $d/offset 2>/dev/null) $(dd if=/dev/mtd$n bs=16 count=1 2>/dev/null | od -A n -t x1) efi=$(grep -c \'EFI PART\' /dev/mtd$n 2>/dev/null)"; done; '
  + "echo '== gpt partition (mtd4)'; dd if=/dev/mtd4 2>/dev/null | od -A x -t x1; "
  + "echo '== flash end (mtd0, last 0x5000 bytes)'; dd if=/dev/mtd0 bs=4096 skip=8187 count=5 2>/dev/null | od -A x -t x1; "
  + "echo '== end'";

// The bytes `od -A x -t x1` printed: "*" folds lines repeating the one before;
// the end offset comes alone, last. Anything else is refused.
export function fromOd(text) {
  const out = [];
  let last = [], folded = false;
  for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
    if (line === '*') { folded = true; continue; }
    const fields = line.split(/\s+/);
    if (!/^[0-9a-fA-F]+$/.test(fields[0])) throw new Error(`unexpected output: "${line}"`);
    const offset = parseInt(fields[0], 16);
    const bytes = fields.slice(1).map((f) => {
      if (!/^[0-9a-fA-F]{2}$/.test(f)) throw new Error(`unexpected output: "${line}"`);
      return parseInt(f, 16);
    });
    if (folded) {
      if (!last.length || offset < out.length || (offset - out.length) % last.length) throw new Error(`the output skips to offset 0x${offset.toString(16)}`);
      while (out.length < offset) out.push(...last);
      folded = false;
    }
    if (offset !== out.length) throw new Error(`the output skips to offset 0x${offset.toString(16)}`);
    if (!bytes.length) return Uint8Array.from(out);
    out.push(...bytes);
    last = bytes;
  }
  throw new Error(`the output ends early, after ${out.length} bytes`);
}

// What READ_COMMAND printed: { stockBank, record0, tail }.
export function readOf(text) {
  const lines = text.split('\n');
  const section = (name) => {
    const at = lines.findIndex((l) => l.trim() === `== ${name}`);
    if (at < 0) throw new Error(`the unit's answer has no "${name}" part`);
    const rest = [];
    for (const l of lines.slice(at + 1)) { if (l.trimStart().startsWith('== ')) break; rest.push(`${l}\n`); }
    return rest.join('');
  };
  try { section('end'); } catch { throw new Error('the unit\'s answer ends early'); }
  const cmdline = section('cmdline');
  const on0 = cmdline.includes('root=/dev/mtdblock16 '), on1 = cmdline.includes('root=/dev/mtdblock17 ');
  if (on0 === on1) throw new Error(`stock runs from neither bank 0 nor bank 1 (its command line: ${cmdline.trim()})`);
  let record0, tail;
  try { record0 = fromOd(section('gpt0')); } catch (e) { throw new Error(`GPT record 0: ${e.message}`); }
  try { tail = fromOd(section('tail')); } catch (e) { throw new Error(`the flash's end: ${e.message}`); }
  if (record0.length !== RECORD0_SIZE || tail.length !== TAIL_SIZE) {
    throw new Error(`${record0.length} and ${tail.length} bytes read, not ${RECORD0_SIZE} and ${TAIL_SIZE}`);
  }
  return { stockBank: on0 ? 0 : 1, record0, tail };
}

const headerCrc = (h) => { const c = Uint8Array.from(h.subarray(0, 92)); c.fill(0, 16, 20); return crc32(c); };

function masked(record, leftovers) {
  const m = Uint8Array.from(record);
  for (const [at, n] of [[R0_HDR + 16, 4], [R0_HDR + 56, 16], [R0_HDR + 88, 4]]) m.fill(0, at, at + n);
  for (let i = 0; i < USED; i++) {
    const at = R0_ENTRIES + i * ENTRY;
    m.fill(0, at + 16, at + 32);
    if (leftovers) m.fill(0, at + 124, at + 128);
  }
  return m;
}

function maskedTail(tail) {
  const m = Uint8Array.from(tail);
  for (const [at, n] of [[TAIL_HDR + 16, 4], [TAIL_HDR + 56, 16], [TAIL_HDR + 88, 4]]) m.fill(0, at, at + n);
  for (let i = 0; i < USED; i++) {
    const at = RECORD_AT + i * ENTRY;
    m.fill(0, at + 16, at + 32);
    m.fill(0, at + 124, at + 128);
  }
  return m;
}

// Whether record 0 is in the form stock's updater writes (GUIDs aside).
export const updaterForm = (record, a) => record.length === RECORD0_SIZE && same(masked(record, true), masked(a.record0u, true));

// The flash's last 0x5000 bytes that select bank 1 on the unit whose record 0
// is `record`: throws (nothing to write) unless it is stock 2.1.2's, the
// factory's or its updater's, GUIDs aside, and whole.
export function tailFor(record, a) {
  if (record.length !== RECORD0_SIZE) throw new Error(`${record.length} bytes read, not ${RECORD0_SIZE}`);
  const at = firstDiff(masked(record, false), masked(a.record0, false));
  const u = firstDiff(masked(record, true), masked(a.record0u, true));
  if (at >= 0 && u >= 0) {
    throw new Error(`it is not stock 2.1.2's layout: it differs at byte 0x${at.toString(16)} (GUIDs aside), and at 0x${u.toString(16)} from the one stock's updater writes`);
  }
  const updater = at >= 0;
  if (headerCrc(record.subarray(R0_HDR)) !== le32(record, R0_HDR + 16)) throw new Error('its header\'s CRC does not hold');
  if (crc32(record.subarray(R0_ENTRIES, R0_ENTRIES + ENTRIES * ENTRY)) !== le32(record, R0_HDR + 88)) throw new Error('its entries\' CRC does not hold');
  const tail = Uint8Array.from(updater ? a.tailu : a.tail);
  if (tail.length !== TAIL_SIZE) throw new Error('the installer\'s boot record template is damaged');
  tail.set(record.subarray(R0_HDR + 56, R0_HDR + 72), TAIL_HDR + 56);
  for (let i = 0; i < USED; i++) {
    const t = RECORD_AT + i * ENTRY, r = R0_ENTRIES + i * ENTRY;
    tail.set(record.subarray(r + 16, r + 32), t + 16);
    if (updater) tail.set(record.subarray(r + 124, r + 128), t + 124);
  }
  putLe32(tail, TAIL_HDR + 88, crc32(tail.subarray(RECORD_AT, TAIL_HDR)));
  putLe32(tail, TAIL_HDR + 16, headerCrc(tail.subarray(TAIL_HDR)));
  return tail;
}

// The gpt partition's first 0x5000 bytes that select bank 0 on a unit whose
// stock runs from bank 1 by record 1 (in `tail`, the flash's last 0x5000).
export function headFor(tail, a) {
  if (tail.length !== TAIL_SIZE) throw new Error(`${tail.length} bytes read, not ${TAIL_SIZE}`);
  const at = firstDiff(maskedTail(tail), maskedTail(a.tail1));
  if (at >= 0) throw new Error(`it is not that layout: the flash's last 0x5000 bytes differ at byte 0x${at.toString(16)} (GUIDs aside)`);
  if (headerCrc(tail.subarray(TAIL_HDR)) !== le32(tail, TAIL_HDR + 16)) throw new Error('its header\'s CRC does not hold');
  if (crc32(tail.subarray(RECORD_AT, TAIL_HDR)) !== le32(tail, TAIL_HDR + 88)) throw new Error('its entries\' CRC does not hold');
  const head = Uint8Array.from(a.head1);
  if (head.length !== TAIL_SIZE) throw new Error('the installer\'s boot record template is damaged');
  head.set(tail.subarray(TAIL_HDR + 56, TAIL_HDR + 72), R0_HDR + 56);
  for (let i = 0; i < USED; i++) {
    const h = R0_ENTRIES + i * ENTRY, t = RECORD_AT + i * ENTRY;
    head.set(tail.subarray(t + 16, t + 32), h + 16);
    head.set(tail.subarray(t + 124, t + 128), h + 124);
  }
  putLe32(head, R0_HDR + 88, crc32(head.subarray(R0_ENTRIES, R0_ENTRIES + ENTRIES * ENTRY)));
  putLe32(head, R0_HDR + 16, headerCrc(head.subarray(R0_HDR)));
  return head;
}

// Would stock 2.1.2's SPL take this record? Its signature, its header's CRC,
// its own LBA (1 for record 0; the last usable LBA + 0x21 for record 1) and
// its entries' CRC. `header`: the header sector; `entries`: its 128 entries.
export function splValid(header, entries, backup) {
  if (header.length < 92 || entries.length !== ENTRIES * ENTRY) return false;
  const v = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const lba = v.getBigUint64(24, true), lastUsable = v.getBigUint64(48, true);
  return td.decode(header.subarray(0, 8)) === 'EFI PART'
    && headerCrc(header) === le32(header, 16)
    && lba === (backup ? (lastUsable + 0x21n) & 0xffffffffffffffffn : 1n)
    && le32(header, 80) === ENTRIES && le32(header, 84) === ENTRY
    && crc32(entries) === le32(header, 88);
}

// The generation the SPL compares two valid records by (the higher wins).
export const generation = (header) => le32(header, 20);

// A unit fpvOS can go on: { fpvosBank, recordName, record, stockName, stock }.
export function unitOf(read, a) {
  if (read.stockBank === 0) {
    let tail;
    try { tail = tailFor(read.record0, a); } catch (e) { throw new Error(`GPT record 0 is not stock 2.1.2's: ${e.message}`); }
    return { fpvosBank: 1, recordName: 'gpt-tail.bin', record: tail, stockName: 'gpt0.sha256', stock: read.record0 };
  }
  let head;
  try { head = headFor(read.tail, a); } catch (e) { throw new Error(`GPT record 1 is not a bank-1 stock 2.1.2 unit's: ${e.message}`); }
  return { fpvosBank: 0, recordName: 'gpt-head.bin', record: head, stockName: 'gpt1.sha256', stock: read.tail };
}

// -------------------------------------------------------------------- tar --
// A ustar header as GNU tar writes it with --format=ustar --owner=0 --group=0
// --numeric-owner --mtime=@0 (fpvOS's post-image.sh).
function header(name, mode, size, dir) {
  const h = new Uint8Array(512);
  const put = (at, s) => h.set(te.encode(s), at);
  put(0, name);
  put(100, `${mode.toString(8).padStart(7, '0')}\0`);
  put(108, '0000000\0');
  put(116, '0000000\0');
  put(124, `${size.toString(8).padStart(11, '0')}\0`);
  put(136, '00000000000\0');
  put(156, dir ? '5' : '0');
  put(257, 'ustar\x0000');
  h.fill(32, 148, 156);
  const sum = h.reduce((n, b) => n + b, 0);
  put(148, `${sum.toString(8).padStart(6, '0')}\0 `);
  return h;
}

const pad = (image) => {
  const out = new Uint8Array(Math.ceil(image.length / SECTOR) * SECTOR).fill(0xff);
  out.set(image);
  return out;
};

// The .fwu's images, padded (kernel, dtb, root).
export function imagesOf(fwu, sections) {
  return sections.map((s) => pad(fwu.subarray(s.offset, s.offset + s.length)));
}

// The install bundle: images, this unit's boot record (or the reference
// unit's, for the build's own bundle), the installer's files.
export async function bundleTar({ images: [kernel, dtb, root], unit, assets: a }) {
  const u = unit ?? { recordName: 'gpt-tail.bin', record: a.tail, stockName: 'gpt0.sha256', stock: a.record0 };
  const gpt0 = te.encode(`${await sha256(u.stock)}\n`);
  const summed = [
    ['kernel.img', kernel], ['betafpv-p1-aio.dtb', dtb], ['rootfs.squashfs', root],
    [u.recordName, u.record], [u.stockName, gpt0], ['install.sh', a.installSh], ['proc-mtd.expected', a.procMtd],
  ];
  let sums = '';
  for (const [n, b] of summed) sums += `${await sha256(b)}  ${n}\n`;
  // sorted by name, as --sort=name; the modes are the build's files'
  const files = [
    ['README.txt', 0o644, a.readme],
    ['SHA256SUMS', 0o644, te.encode(sums)],
    ['betafpv-p1-aio.dtb', 0o755, dtb],
    [u.recordName, 0o644, u.record],
    [u.stockName, 0o644, gpt0],
    ['install.sh', 0o755, a.installSh],
    ['kernel.img', 0o644, kernel],
    ['proc-mtd.expected', 0o644, a.procMtd],
    ['rootfs.squashfs', 0o644, root],
  ];
  const parts = [header(`${DIR}/`, 0o755, 0, true)];
  for (const [name, mode, data] of files) {
    parts.push(header(`${DIR}/${name}`, mode, data.length, false), data);
    if (data.length % 512) parts.push(new Uint8Array(512 - data.length % 512));
  }
  // two zero blocks, then GNU tar's padding to a 10 KiB record
  let size = parts.reduce((n, p) => n + p.length, 0) + 1024;
  parts.push(new Uint8Array(1024 + (Math.ceil(size / 10240) * 10240 - size)));
  return concat(parts);
}

// --------------------------------------------------------------- commands --
export const STEPS = Object.freeze(['check', 'bank1', 'select', 'install']);
export const SAYS_REBOOT = 'fpvOS: restarting the AIO';
const SELECTED = 'fpvOS: selected.';
const WRITTEN = 'fpvOS: bank ? written and verified.';

// The command run on the unit, with the bundle on its standard input.
// `install` is the installer's bank1 then, only if that ended well, select;
// then stock restarts itself, detached three seconds so every line arrives.
export function command(step) {
  if (!STEPS.includes(step)) throw new Error(`No such P1 AIO step: ${step}`);
  const run = (arg) => `sh ${DIR}/install.sh ${arg}`;
  const steps = step === 'install'
    ? `${run('bank1')} && ${run('select')} && echo '${SAYS_REBOOT}' && sync && { (sleep 3; PATH=/sbin:/usr/sbin:/bin:/usr/bin reboot) </dev/null >/dev/null 2>&1 & }`
    : run(step);
  return `cd /tmp && rm -rf ${DIR} && tar -xf - && ${steps}`;
}

// Does the installer's line start with `done`? '?' is the bank, 0 or 1.
export const says = (l, done) => ['0', '1'].some((bank) => l.trimStart().startsWith(done.replace('?', bank)));

export const doneLines = (step) => ({
  check: ['fpvOS: all checks pass; nothing written.'],
  bank1: [WRITTEN],
  select: [SELECTED],
  install: [WRITTEN, SELECTED, SAYS_REBOOT],
})[step];

// Why the installer stopped: its "STOP:" line and the one after it.
export function stopReason(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const i = lines.findIndex((l) => l.includes('STOP:'));
  if (i < 0) return `The installer stopped: ${lines.at(-1) ?? 'no output'}`;
  const why = lines[i].split('STOP:').slice(1).join('STOP:').trim();
  const then = (lines[i + 1] ?? '').replace(/^(fpvOS:)+/, '').trim();
  return `The installer stopped: ${why}. ${then}`.trim();
}

// How a run ended: throws unless it exited 0 and said it was done. The whole
// install ends with a restart that usually takes the session along: once
// everything down to the restart was said, a lost session is the install done.
export function outcome(step, result, lines) {
  const saidAll = (text) => doneLines(step).every((d) => text.some((l) => says(l, d)));
  if (step === 'install' && saidAll(lines)) return;
  if (result.error) throw result.error;
  const out = result.value;
  if (out.exitStatus !== 0) throw new Error(stopReason(out.text));
  if (!saidAll(out.text.split('\n'))) {
    const last = out.text.split('\n').map((l) => l.trim()).filter(Boolean).at(-1) ?? 'none';
    throw new Error(`The installer ended without saying it was done (exit status 0, last line: "${last}"). Treat the step as not done. Send the log.`);
  }
}

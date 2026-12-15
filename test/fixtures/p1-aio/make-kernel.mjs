// A synthetic P1 AIO kernel.img as fpvOS's build lays it out ("OTRA" header,
// a uImage header, an LZ4 frame of an arm64 Image; rounded up to 512 bytes)
// and a device tree header: the same bytes every time, for the loader tests
// and the Companion's Rust (the reference command log).
export function makeKernel() {
  const image = new Uint8Array(70000);
  let seed = 7;
  for (let i = 0; i < image.length; i++) { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; image[i] = (seed >>> 16) % 7; }
  const v = new DataView(image.buffer);
  v.setBigUint64(16, 0x7c0000n, true);            // size in memory
  image.set([0x41, 0x52, 0x4d, 0x64], 56);        // "ARM\x64"
  // an LZ4 frame: one stored block, one compressed block (literals "abc", a
  // match of 9 at offset 3, then "X"), the end mark
  const compressed = [0x35, 0x61, 0x62, 0x63, 3, 0, 0x10, 0x58];
  const frame = [0x04, 0x22, 0x4d, 0x18, 0x60, 0x70, 0x73];
  const word = (n) => [n & 255, n >>> 8 & 255, n >>> 16 & 255, n >>> 24 & 255];
  frame.push(...word((image.length | 0x80000000) >>> 0), ...image);
  frame.push(...word(compressed.length), ...compressed, 0, 0, 0, 0);
  const total = Math.ceil((0x80 + frame.length) / 512) * 512;
  const k = new Uint8Array(total);
  k.set([0x4f, 0x54, 0x52, 0x41]);                // "OTRA"
  k.set([0x27, 0x05, 0x19, 0x56], 0x40);          // uImage magic
  new DataView(k.buffer).setUint32(0x4c, frame.length);   // payload, big-endian
  k.set(frame, 0x80);
  const dtb = new Uint8Array(0x900);
  dtb.set([0xd0, 0x0d, 0xfe, 0xed, 0, 0, 0x08, 0x00]);    // totalsize 0x800
  return { kernel: k, dtb };
}

if (process.argv[2]) {
  const fs = await import('node:fs');
  const { kernel, dtb } = makeKernel();
  fs.writeFileSync(`${process.argv[2]}/kernel.img`, kernel);
  fs.writeFileSync(`${process.argv[2]}/dtb`, dtb);
}

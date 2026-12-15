// LZO1X decompression, for the chunks of Caddx's OTRA images (liblzo's
// lzo1x_decompress_safe, as the Linux kernel's lib/lzo has it): every read
// and write is bounds-checked, and a stream that does not end exactly at its
// end marker with the expected size is refused.
export function lzo1xDecompress(src, size) {
  const out = new Uint8Array(size);
  let ip = 0, op = 0, t = 0, next = 0, state = 0, m = 0;
  const fail = (why) => { throw new Error(`LZO stream damaged: ${why}`); };
  const byte = () => { if (ip >= src.length) fail('input overrun'); return src[ip++]; };
  const run = (base) => { let n = 0; while (src[ip] === 0) { n += 255; ip++; if (ip >= src.length) fail('input overrun'); } return n + base + byte(); };
  const literals = (n) => {
    if (ip + n > src.length) fail('input overrun');
    if (op + n > size) fail('output overrun');
    out.set(src.subarray(ip, ip + n), op); ip += n; op += n;
  };
  const copy = (from, n) => {
    if (from < 0) fail('lookbehind overrun');
    if (op + n > size) fail('output overrun');
    for (let i = 0; i < n; i++) out[op++] = out[from++];
  };
  if (src.length && src[0] > 17) {
    ip = 1; t = src[0] - 17;
    if (t < 4) { state = next = t; literals(t); }
    else { literals(t); state = 4; }
  }
  for (;;) {
    t = byte();
    if (t < 16) {
      if (state === 0) {
        if (t === 0) t = run(15);
        literals(t + 3); state = 4; continue;
      }
      next = t & 3;
      if (state !== 4) { m = op - 1 - (t >> 2) - (byte() << 2); copy(m, 2); }
      else { m = op - 0x801 - (t >> 2) - (byte() << 2); copy(m, 3); }
    } else if (t >= 64) {
      next = t & 3;
      m = op - 1 - ((t >> 2) & 7) - (byte() << 3);
      copy(m, (t >> 5) + 1);
    } else if (t >= 32) {
      t = (t & 31) + 2;
      if (t === 2) t = run(31) + 2;
      const d = byte() | byte() << 8;
      next = d & 3;
      copy(op - 1 - (d >> 2), t);
    } else {
      m = op - ((t & 8) << 11);
      t = (t & 7) + 2;
      if (t === 2) t = run(7) + 2;
      const d = byte() | byte() << 8;
      next = d & 3;
      m -= d >> 2;
      if (m === op) {
        if (t !== 3 || op !== size || ip !== src.length) fail(op !== size ? 'wrong size' : 'trailing data');
        return out;
      }
      copy(m - 0x4000, t);
    }
    state = next;
    literals(next);
  }
}

// The DVR's software H.265 decoder: FFmpeg's HEVC decoder in WebAssembly
// (export/hevc/, built by export/hevc-wasm/build.sh), for where the browser's
// own decoder refuses a recording. On a Mac, Chrome's <video> and WebCodecs
// both use VideoToolbox, which rejects any H.265 picture with radio damage
// and every picture after it that depends on it; the receivers record one key
// picture then intra refresh, so one damaged key picture and nothing plays.
// FFmpeg's decoder shows what it has, damaged or not, and the picture heals
// as the refresh sweeps over it.
//
// One picture out for every picture in, in order: a picture the decoder
// drops (nothing to show yet, or no way to show it) is the one before it
// again (black before the first). So the export keeps its count and timing.
//
// No browser-only APIs: the export worker, the preview worker and the Node
// tests share it. toVideoFrame() makes a WebCodecs VideoFrame where there is
// one.

const BLACK_Y = 16, GRAY_C = 128;

export class SoftHevc {
  // fetchWasm() -> the decoder's .wasm bytes
  static async load(fetchWasm, moduleUrl = new URL('./hevc/hevc-dec.js', import.meta.url).href) {
    const { default: create } = await import(moduleUrl);
    const m = await create({ wasmBinary: await fetchWasm(), print: () => {}, printErr: () => {} });
    return new SoftHevc(m);
  }
  constructor(m) {
    this.m = m;
    this.pending = [];   // the times of pictures sent and not out yet, in order
    this.last = null;    // the last picture out: {width, height, data}
    this.errors = 0;     // pictures the decoder found damaged or refused
    this.opened = false;
    this.buf = 0; this.bufSize = 0;   // the input buffer, kept from one open to the next
  }
  // rec: a recording (mp4-demux.js): its hvcC and size
  open(rec) {
    const p = this.m._malloc(rec.description.length);
    this.m.HEAPU8.set(rec.description, p);
    const r = this.m._hd_open(p, rec.description.length);
    this.m._free(p);
    if (r < 0) throw new Error(`The software H.265 decoder did not start (${r})`);
    this.width = rec.width;
    this.height = rec.height;
    this.pending = [];
    this.last = null;
    this.errors = 0;
    this.opened = true;
  }
  // One picture (its MP4 sample) at us microseconds: the pictures that came
  // out, [{timestamp, width, height, data (I420), damaged, repeated}].
  decode(data, us) {
    if (data.length > this.bufSize) {
      if (this.buf) this.m._free(this.buf);
      this.bufSize = data.length + (data.length >> 1) + 4096;
      this.buf = this.m._malloc(this.bufSize);
    }
    this.m.HEAPU8.set(data, this.buf);
    this.pending.push(us);
    if (this.m._hd_send(this.buf, data.length, us) < 0) this.errors++;
    return this.#receive();
  }
  // The end: what the decoder still holds, then a repeat for each picture
  // that never came out.
  flush() {
    this.m._hd_flush();
    const out = this.#receive();
    while (this.pending.length) out.push(this.#repeat(this.pending.shift()));
    return out;
  }
  close() {
    if (this.buf) this.m._free(this.buf);
    this.buf = 0; this.bufSize = 0;
    this.m._hd_close();
    this.opened = false;
    this.pending = [];
  }
  #receive() {
    const out = [];
    for (;;) {
      const r = this.m._hd_receive();
      if (r === 0) break;
      if (r < 0) { this.errors++; if (r === -2) throw new Error('Only 8-bit 4:2:0 H.265 recordings can be decoded here'); break; }
      const ts = this.m._hd_pts();
      const width = this.m._hd_width(), height = this.m._hd_height();
      if (!this.pending.includes(ts)) continue;   // not one of ours (cannot happen with the MP4's times)
      // the pictures before it that never came out: the last one again
      while (this.pending.length && this.pending[0] !== ts) out.push(this.#repeat(this.pending.shift()));
      this.pending.shift();
      const n = width * height * 3 / 2, at = this.m._hd_out();
      const pic = { timestamp: ts, width, height, data: this.m.HEAPU8.slice(at, at + n), damaged: !!this.m._hd_corrupt(), repeated: false };
      if (pic.damaged) this.errors++;
      this.last = pic;
      out.push(pic);
    }
    return out;
  }
  #repeat(ts) {
    if (!this.last) {
      const w = this.width, h = this.height, data = new Uint8Array(w * h * 3 / 2);
      data.fill(BLACK_Y, 0, w * h);
      data.fill(GRAY_C, w * h);
      this.last = { timestamp: ts, width: w, height: h, data, damaged: true, repeated: true };
    }
    return { ...this.last, timestamp: ts, repeated: true };
  }
}

// A picture as a WebCodecs VideoFrame (it copies the data).
export function toVideoFrame(pic, duration) {
  return new VideoFrame(pic.data, {
    format: 'I420', codedWidth: pic.width, codedHeight: pic.height, timestamp: pic.timestamp,
    ...(duration ? { duration } : {}),
  });
}

// Whether this browser's own H.265 decoding is the kind that refuses damaged
// pictures (VideoToolbox: Chrome, Edge and Safari on macOS). There the
// software decoder is used from the start.
export function strictHevc() {
  const ua = globalThis.navigator?.userAgent || '';
  return /Mac OS X|Macintosh/.test(ua) && !/iPhone|iPad/.test(ua);
}

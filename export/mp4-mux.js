// A plain MP4 with one video track, written as it goes: ftyp, then mdat (its
// 64-bit size patched at the end), then moov - the layout the receiver's
// export writes (minimp4, non-sequential). Pictures are never held: each is
// written when it comes, and only the index (12 bytes a picture) is kept.
//
// The sink: {write(bytes, position), close()}; position is where the bytes
// go (the mdat size is written again at the end). A FileSystemWritableFileStream
// takes that as write({type:'write', position, data}); memorySink() keeps it
// in Blob parts for browsers without one.

const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u16 = (n) => [(n >> 8) & 255, n & 255];
const u64 = (n) => [...u32(Math.floor(n / 2 ** 32)), ...u32(n >>> 0)];
const str = (s) => [...s].map((c) => c.charCodeAt(0));
function box(type, ...parts) {
  const body = parts.flat(Infinity);
  return [...u32(8 + body.length), ...str(type), ...body];
}
const full = (type, version, flags, ...parts) => box(type, version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255, ...parts);
const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].flatMap(u32);

export class Mp4Writer {
  // codec: 'avc' | 'hevc'; description: the avcC/hvcC payload
  // (VideoEncoder's decoderConfig.description); timescale of the durations.
  constructor(sink, { width, height, codec, timescale = 90000 }) {
    this.sink = sink;
    this.width = width;
    this.height = height;
    this.codec = codec;
    this.timescale = timescale;
    this.sizes = [];
    this.durations = [];
    this.keys = [];
    this.offsets = [];
    this.description = null;
    const ftyp = box('ftyp', str('isom'), u32(0x200), str('isom'), str('iso2'), str(codec === 'hevc' ? 'hvc1' : 'avc1'), str('mp41'));
    // mdat with a 64-bit size, set at finish().
    const mdat = [...u32(1), ...str('mdat'), ...u64(0)];
    this.mdatAt = ftyp.length;
    this.position = 0;
    this.pending = this.put(Uint8Array.from([...ftyp, ...mdat]));
  }
  async put(bytes) {
    const at = this.position;
    this.position += bytes.length;
    await this.sink.write(bytes, at);
  }
  // One coded picture (an EncodedVideoChunk's bytes, length-prefixed NALs as
  // WebCodecs gives them with an avc/hevc format), its duration in timescale units.
  async add(bytes, duration, key, description) {
    if (description && !this.description) this.description = new Uint8Array(description);
    if (!this.sizes.length && !key) throw new Error('Encoder did not start with a key picture');
    await this.pending;
    this.offsets.push(this.position);
    this.sizes.push(bytes.length);
    this.durations.push(duration);
    this.keys.push(key);
    this.pending = this.put(bytes);
    await this.pending;
  }
  async finish() {
    await this.pending;
    if (!this.description) throw new Error('Encoder gave no decoder configuration');
    const mdatSize = this.position - this.mdatAt;
    await this.sink.write(Uint8Array.from(u64(mdatSize)), this.mdatAt + 8);
    await this.put(Uint8Array.from(this.moov()));
    await this.sink.close();
    return this.position;
  }
  moov() {
    const n = this.sizes.length;
    const total = this.durations.reduce((a, b) => a + b, 0);
    const long = total > 0xffffffff;
    const w = this.width, h = this.height;
    const times = long ? [...u64(0), ...u64(0)] : [...u32(0), ...u32(0)];
    const dur = long ? u64(total) : u32(total);
    const v = long ? 1 : 0;
    const mvhd = full('mvhd', v, 0, times, u32(this.timescale), dur, u32(0x10000), u16(0x100), u16(0), u32(0), u32(0),
      MATRIX, new Array(24).fill(0), u32(2));
    const tkhd = full('tkhd', v, 3, times, u32(1), u32(0), dur, u32(0), u32(0), u16(0), u16(0), u16(0), u16(0),
      MATRIX, u32(w << 16), u32(h << 16));
    const mdhd = full('mdhd', v, 0, times, u32(this.timescale), dur, u16(0x55c4), u16(0));
    const hdlr = full('hdlr', 0, 0, u32(0), str('vide'), u32(0), u32(0), u32(0), str('fpvOS Companion'), 0);
    const entry = box(this.codec === 'hevc' ? 'hvc1' : 'avc1', new Array(6).fill(0), u16(1), new Array(16).fill(0),
      u16(w), u16(h), u32(0x480000), u32(0x480000), u32(0), u16(1), new Array(32).fill(0), u16(0x18), u16(0xffff),
      box(this.codec === 'hevc' ? 'hvcC' : 'avcC', [...this.description]));
    const stsd = full('stsd', 0, 0, u32(1), entry);
    // stts: runs of equal durations.
    const runs = [];
    for (const d of this.durations) {
      if (runs.length && runs[runs.length - 1][1] === d) runs[runs.length - 1][0]++;
      else runs.push([1, d]);
    }
    const stts = full('stts', 0, 0, u32(runs.length), runs.map(([c, d]) => [...u32(c), ...u32(d)]));
    const keyNumbers = [];
    this.keys.forEach((k, i) => { if (k) keyNumbers.push(i + 1); });
    const stss = full('stss', 0, 0, u32(keyNumbers.length), keyNumbers.map(u32));
    const stsz = full('stsz', 0, 0, u32(0), u32(n), this.sizes.map(u32));
    // One picture a chunk: every picture's offset (co64 past 4 GiB).
    const stsc = full('stsc', 0, 0, u32(1), u32(1), u32(1), u32(1));
    const big = this.position > 0xffffffff - 1e6 || this.offsets.some((o) => o > 0xffffffff);
    const stco = big ? full('co64', 0, 0, u32(n), this.offsets.map(u64)) : full('stco', 0, 0, u32(n), this.offsets.map(u32));
    const stbl = box('stbl', stsd, stts, stss, stsc, stsz, stco);
    const vmhd = full('vmhd', 0, 1, u16(0), u16(0), u16(0), u16(0));
    const dinf = box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1)));
    const minf = box('minf', vmhd, dinf, stbl);
    const mdia = box('mdia', mdhd, hdlr, minf);
    const trak = box('trak', tkhd, mdia);
    return box('moov', mvhd, trak);
  }
}

// A sink that keeps the file in memory, for browsers that cannot write a
// chosen file as it goes: blob() is the finished file.
export function memorySink() {
  const parts = [];
  let patch = null;
  return {
    async write(bytes, position) {
      const total = parts.reduce((a, p) => a + p.length, 0);
      if (position === total) parts.push(new Uint8Array(bytes));
      else patch = { bytes: new Uint8Array(bytes), position };
    },
    async close() {},
    blob(type = 'video/mp4') {
      if (patch) {
        // The only write that goes back: the mdat size, in the first part.
        let at = 0;
        for (const p of parts) {
          if (patch.position >= at && patch.position + patch.bytes.length <= at + p.length) {
            p.set(patch.bytes, patch.position - at);
            break;
          }
          at += p.length;
        }
      }
      return new Blob(parts, { type });
    },
  };
}

// A sink over a FileSystemWritableFileStream (showSaveFilePicker).
export function fileSink(writable) {
  return {
    write: (bytes, position) => writable.write({ type: 'write', position, data: bytes }),
    close: () => writable.close(),
  };
}

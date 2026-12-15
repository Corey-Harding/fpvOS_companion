// A plain MP4 with one video track (and the data tracks copied beside it), written as it goes: ftyp, then mdat (its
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
    this.data = [];     // data tracks: {handlerName, stsd, timescale, sizes, durations, offsets}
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
  // A data track copied from a recording (the unified recording's gyro,
  // metadata, overlay): its stsd box as it was, 'meta' handler with nmhd, as
  // players pass over. Returns the track to give addDataSample().
  addDataTrack({ handlerName = '', stsd, timescale }) {
    const t = { handlerName, stsd: [...stsd], timescale, sizes: [], durations: [], offsets: [] };
    this.data.push(t);
    return t;
  }
  async addDataSample(track, bytes, duration) {
    await this.pending;
    track.offsets.push(this.position);
    track.sizes.push(bytes.length);
    track.durations.push(duration);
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
    const sum = (a) => a.reduce((x, y) => x + y, 0);
    const total = sum(this.durations);
    // the movie's timescale is the video's; each track's duration in it
    const movieOf = (t) => Math.round(sum(t.durations) * this.timescale / t.timescale);
    const movie = Math.max(total, ...this.data.map(movieOf));
    const long = movie > 0xffffffff;
    const w = this.width, h = this.height;
    const times = long ? [...u64(0), ...u64(0)] : [...u32(0), ...u32(0)];
    const v = long ? 1 : 0;
    const d = (x) => (long ? u64(x) : u32(x));
    const big = this.position > 0xffffffff - 1e6;
    const chunkOffsets = (offsets) => (big || offsets.some((o) => o > 0xffffffff)
      ? full('co64', 0, 0, u32(offsets.length), offsets.map(u64)) : full('stco', 0, 0, u32(offsets.length), offsets.map(u32)));
    const sttsOf = (durations) => {
      const runs = [];
      for (const x of durations) {
        if (runs.length && runs[runs.length - 1][1] === x) runs[runs.length - 1][0]++;
        else runs.push([1, x]);
      }
      return full('stts', 0, 0, u32(runs.length), runs.map(([c, x]) => [...u32(c), ...u32(x)]));
    };
    const dinf = box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1)));
    // One sample a chunk: every sample's offset (co64 past 4 GiB).
    const stsc = full('stsc', 0, 0, u32(1), u32(1), u32(1), u32(1));
    const mvhd = full('mvhd', v, 0, times, u32(this.timescale), d(movie), u32(0x10000), u16(0x100), u16(0), u32(0), u32(0),
      MATRIX, new Array(24).fill(0), u32(2 + this.data.length));
    const tkhd = full('tkhd', v, 3, times, u32(1), u32(0), d(total), u32(0), u32(0), u16(0), u16(0), u16(0), u16(0),
      MATRIX, u32(w << 16), u32(h << 16));
    const mdhd = full('mdhd', v, 0, times, u32(this.timescale), d(total), u16(0x55c4), u16(0));
    const hdlr = full('hdlr', 0, 0, u32(0), str('vide'), u32(0), u32(0), u32(0), str('fpvOS Companion'), 0);
    const entry = box(this.codec === 'hevc' ? 'hvc1' : 'avc1', new Array(6).fill(0), u16(1), new Array(16).fill(0),
      u16(w), u16(h), u32(0x480000), u32(0x480000), u32(0), u16(1), new Array(32).fill(0), u16(0x18), u16(0xffff),
      box(this.codec === 'hevc' ? 'hvcC' : 'avcC', [...this.description]));
    const stsd = full('stsd', 0, 0, u32(1), entry);
    const keyNumbers = [];
    this.keys.forEach((k, i) => { if (k) keyNumbers.push(i + 1); });
    const stss = full('stss', 0, 0, u32(keyNumbers.length), keyNumbers.map(u32));
    const stsz = full('stsz', 0, 0, u32(0), u32(n), this.sizes.map(u32));
    const stbl = box('stbl', stsd, sttsOf(this.durations), stss, stsc, stsz, chunkOffsets(this.offsets));
    const vmhd = full('vmhd', 0, 1, u16(0), u16(0), u16(0), u16(0));
    const minf = box('minf', vmhd, dinf, stbl);
    const mdia = box('mdia', mdhd, hdlr, minf);
    const trak = box('trak', tkhd, mdia);
    const dataTraks = this.data.map((t, k) => {
      const tdur = sum(t.durations);
      const tl = tdur > 0xffffffff || long, tv = tl ? 1 : 0;
      const tt = tl ? [...u64(0), ...u64(0)] : [...u32(0), ...u32(0)];
      const td = (x) => (tl ? u64(x) : u32(x));
      return box('trak',
        full('tkhd', tv, 1, tt, u32(2 + k), u32(0), td(movieOf(t)), u32(0), u32(0), u16(0), u16(0), u16(0), u16(0), MATRIX, u32(0), u32(0)),
        box('mdia',
          full('mdhd', tv, 0, tt, u32(t.timescale), td(tdur), u16(0x55c4), u16(0)),
          full('hdlr', 0, 0, u32(0), str('meta'), u32(0), u32(0), u32(0), str(t.handlerName), 0),
          box('minf', full('nmhd', 0, 0), dinf,
            box('stbl', t.stsd, sttsOf(t.durations), stsc, full('stsz', 0, 0, u32(0), u32(t.sizes.length), t.sizes.map(u32)),
              chunkOffsets(t.offsets)))));
    });
    return box('moov', mvhd, trak, ...dataTraks);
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

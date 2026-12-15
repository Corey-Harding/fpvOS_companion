// A recording's MP4 index, read from a Blob (a File) without loading it: the
// boxes are walked with small reads, and only moov is read whole. As
// kestrel-gnd's dvr/export_source.cpp takes a recording: one video track,
// H.265 or H.264, no reordering (no ctts), timing without gaps; and the
// unified recording's data tracks beside it (gyro, metadata, HUD overlay),
// whose samples are read one at a time with Blob.slice.

const text = (b, at) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);

async function bytes(blob, at, n) {
  return new Uint8Array(await blob.slice(at, at + n).arrayBuffer());
}

// The top-level boxes: [{type, at, size, header}].
export async function topBoxes(blob) {
  const out = [];
  for (let at = 0; at < blob.size;) {
    if (blob.size - at < 8) throw new Error('Truncated MP4 box');
    const b = await bytes(blob, at, 16);
    const v = new DataView(b.buffer);
    let size = v.getUint32(0), header = 8;
    if (size === 1) {
      size = Number(v.getBigUint64(8));
      header = 16;
    } else if (size === 0) size = blob.size - at;
    if (size < header || at + size > blob.size) throw new Error('Invalid MP4 box bounds');
    out.push({ type: text(b, 4), at, size, header });
    at += size;
  }
  return out;
}

// Child boxes of b[from, to).
function* children(b, from, to) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let at = from; at + 8 <= to;) {
    let size = v.getUint32(at), header = 8;
    if (size === 1) { size = Number(v.getBigUint64(at + 8)); header = 16; }
    else if (size === 0) size = to - at;
    if (size < header || at + size > to) throw new Error('Invalid MP4 box bounds');
    yield { type: text(b, at + 4), at, size, body: at + header, end: at + size };
    at += size;
  }
}
const find = (b, box, type) => {
  for (const c of children(b, box.body, box.end)) if (c.type === type) return c;
  return null;
};
const path = (b, box, ...types) => types.reduce((x, t) => x && find(b, x, t), box);

// The codec string WebCodecs takes, from the decoder configuration.
function avcCodec(c) {
  const h = (n) => n.toString(16).padStart(2, '0');
  return `avc1.${h(c[1])}${h(c[2])}${h(c[3])}`;
}
function hevcCodec(c) {
  // ISO/IEC 14496-15 E.3: hvc1.<profile space><profile idc>.<compat flags,
  // bit-reversed, hex>.<tier><level>.<constraint bytes, trailing zeros dropped>
  const space = ['', 'A', 'B', 'C'][c[1] >> 6];
  const tier = (c[1] >> 5) & 1, profile = c[1] & 31;
  let compat = ((c[2] << 24) | (c[3] << 16) | (c[4] << 8) | c[5]) >>> 0, reversed = 0;
  for (let i = 0; i < 32; i++) { reversed = (reversed << 1) | (compat & 1); compat >>>= 1; }
  const constraints = [...c.subarray(6, 12)];
  while (constraints.length && !constraints[constraints.length - 1]) constraints.pop();
  return [`hvc1`, `${space}${profile}`, (reversed >>> 0).toString(16), `${tier ? 'H' : 'L'}${c[12]}`,
    ...constraints.map((x) => x.toString(16).toUpperCase())].join('.');
}

// A track's sample table: {offset, size, dts (ticks), duration (ticks), key}[].
// video: the video's rules (no zero or over-a-second durations, a picture at
// least a NAL's length); data tracks take any duration (a change-only track
// has gaps) and any size.
function sampleTable(b, stbl, blob, timescale, { video = false } = {}) {
  const v = new DataView(b.buffer);
  const table = (type) => find(b, stbl, type);
  const stsz = table('stsz'), stsc = table('stsc'), stts = table('stts');
  const stco = table('stco'), co64 = table('co64'), stss = table('stss');
  if (!stsz || !stsc || !stts || !(stco || co64)) throw new Error('Invalid MP4 sample index');
  const fixed = v.getUint32(stsz.body + 4);
  const count = v.getUint32(stsz.body + 8);
  if ((video && !count) || count > 4000000) throw new Error('Invalid MP4 sample count');
  const sizeOf = (i) => fixed || v.getUint32(stsz.body + 12 + 4 * i);
  const chunks = v.getUint32((stco || co64).body + 4);
  const chunkOffset = (i) => co64 ? Number(v.getBigUint64(co64.body + 8 + 8 * i)) : v.getUint32(stco.body + 8 + 4 * i);
  const groups = v.getUint32(stsc.body + 4);
  const group = (i) => ({ first: v.getUint32(stsc.body + 8 + 12 * i), per: v.getUint32(stsc.body + 12 + 12 * i) });
  if (count && (!groups || group(0).first !== 1)) throw new Error('Invalid MP4 sample index');

  const samples = new Array(count);
  let sample = 0, g = 0;
  for (let chunk = 0; chunk < chunks && sample < count; chunk++) {
    if (g + 1 < groups && chunk + 1 === group(g + 1).first) g++;
    const per = group(g).per;
    if (!per) throw new Error('Empty MP4 chunk');
    let offset = chunkOffset(chunk);
    for (let j = 0; j < per && sample < count; j++, sample++) {
      const size = sizeOf(sample);
      if ((video && size < 4) || size > 16 << 20 || offset + size > blob.size) throw new Error('Invalid MP4 sample bounds');
      samples[sample] = { offset, size, dts: 0, duration: 0, key: !stss };
      offset += size;
    }
  }
  if (sample !== count) throw new Error('Incomplete MP4 index');
  const runs = v.getUint32(stts.body + 4);
  let dts = 0;
  sample = 0;
  for (let r = 0; r < runs; r++) {
    const n = v.getUint32(stts.body + 8 + 8 * r), d = v.getUint32(stts.body + 12 + 8 * r);
    for (let j = 0; j < n && sample < count; j++, sample++) {
      if (video && (!d || d > timescale)) throw new Error('Unsupported frame duration');
      samples[sample].dts = dts;
      samples[sample].duration = d;
      dts += d;
    }
  }
  if (sample !== count) throw new Error('Invalid MP4 timing');
  if (stss) {
    const n = v.getUint32(stss.body + 4);
    for (let i = 0; i < n; i++) {
      const k = v.getUint32(stss.body + 8 + 4 * i) - 1;
      if (k >= 0 && k < count) samples[k].key = true;
    }
  }
  return { samples, end: dts, hasSync: !!stss };
}

// A NUL-terminated string at b[at], and where it ends.
function cstring(b, at, end) {
  let s = '';
  while (at < end && b[at]) s += String.fromCharCode(b[at++]);
  return { s, next: at + 1 };
}

// The unified recording's data tracks (docs-notes/kestrel-mp4-format.md),
// found by sample entry and mime, not by track ID: 'gpmd' (GPMF gyro and
// accelerometer), 'mett' application/vnd.fpvos.meta+json (header + readings),
// 'mett' application/vnd.fpvos.overlay (the HUD as pixel layers).
export const MIME_META = 'application/vnd.fpvos.meta+json';
export const MIME_OVERLAY = 'application/vnd.fpvos.overlay';
function dataTrack(b, trak, blob) {
  const v = new DataView(b.buffer);
  const mdhd = path(b, trak, 'mdia', 'mdhd'), hdlr = path(b, trak, 'mdia', 'hdlr');
  const tkhd = find(b, trak, 'tkhd');
  const stbl = path(b, trak, 'mdia', 'minf', 'stbl');
  const stsd = stbl && find(b, stbl, 'stsd');
  if (!mdhd || !hdlr || !stbl || !stsd) return null;
  const entry = [...children(b, stsd.body + 8, stsd.end)][0];
  if (!entry) return null;
  let kind = null, mime = '';
  if (entry.type === 'gpmd') kind = 'gpmf';
  else if (entry.type === 'mett') {
    // SampleEntry (6 reserved, u16 data_reference_index), content_encoding, mime_format
    const enc = cstring(b, entry.body + 8, entry.end);
    mime = cstring(b, enc.next, entry.end).s;
    kind = mime === MIME_META ? 'meta' : mime === MIME_OVERLAY ? 'overlay' : null;
  }
  if (!kind) return null;
  const timescale = b[mdhd.body] === 1 ? v.getUint32(mdhd.body + 20) : v.getUint32(mdhd.body + 12);
  if (!timescale) throw new Error(`Invalid ${kind} track timescale`);
  const { samples, end, hasSync } = sampleTable(b, stbl, blob, timescale);
  const id = tkhd ? v.getUint32(tkhd.body + (b[tkhd.body] === 1 ? 20 : 12)) : 0;
  return {
    kind, id, mime, timescale, samples, durationTicks: end, hasSync,
    handler: text(b, hdlr.body + 8), handlerName: cstring(b, hdlr.body + 24, hdlr.end).s,
    stsd: b.slice(stsd.at, stsd.end),   // copied as it is into exports that keep the track
  };
}

// The recording: {width, height, codec ('hevc' | 'avc'), codecString,
// description (the avcC/hvcC payload), lengthSize, timescale, count,
// durationUs, samples: {offset, size, dts (ticks), duration (ticks), key}[],
// tracks: {gpmf, meta, overlay}: a data track (dataTrack()) or null},
// with fragmented: true (and no samples) for a recording its receiver has not
// finished (a power cut: the receiver makes it plain at its next start).
// Tracks it does not know (another 'meta' track, a timecode) are passed
// over; audio is refused as before.
export async function readRecording(blob) {
  const top = await topBoxes(blob);
  if (top.some((b) => b.type === 'moof')) return { fragmented: true };
  const moovBox = top.find((b) => b.type === 'moov');
  if (!moovBox) throw new Error('Recording has no index (moov): not a finished recording');
  if (moovBox.size > 256 << 20) throw new Error('Recording index too large');
  const b = await bytes(blob, moovBox.at, moovBox.size);
  const moov = { body: moovBox.header, end: moovBox.size };
  const traks = [...children(b, moov.body, moov.end)].filter((c) => c.type === 'trak');
  const handlerOf = (t) => { const h = path(b, t, 'mdia', 'hdlr'); return h ? text(b, h.body + 8) : ''; };
  const videos = traks.filter((t) => handlerOf(t) === 'vide');
  if (traks.some((t) => handlerOf(t) === 'soun') || videos.length > 1)
    throw new Error('Export needs a recording with one video track and no audio');
  if (!videos.length) throw new Error('Recording has no video track');
  const trak = videos[0];
  const v = new DataView(b.buffer);
  const mdhd = path(b, trak, 'mdia', 'mdhd');
  if (!mdhd) throw new Error('Recording has no video track');
  const timescale = b[mdhd.body] === 1 ? v.getUint32(mdhd.body + 20) : v.getUint32(mdhd.body + 12);
  const stbl = path(b, trak, 'mdia', 'minf', 'stbl');
  if (!stbl) throw new Error('Recording has no sample table');
  if (find(b, stbl, 'ctts')) throw new Error('Export does not support reordered video');
  const stsd = find(b, stbl, 'stsd');
  const entry = [...children(b, stsd.body + 8, stsd.end)][0];
  if (!entry) throw new Error('Recording has no sample description');
  const width = v.getUint16(entry.body + 24), height = v.getUint16(entry.body + 26);
  let codec, config;
  for (const c of children(b, entry.body + 78, entry.end)) {
    if (c.type === 'hvcC') { codec = 'hevc'; config = b.slice(c.body, c.end); }
    if (c.type === 'avcC') { codec = 'avc'; config = b.slice(c.body, c.end); }
  }
  if (!codec) throw new Error(`Unsupported video codec (${entry.type}): recordings are H.265 or H.264`);
  if (!width || !height || width > 4096 || height > 2304 || width % 2 || height % 2)
    throw new Error('Unsupported recording dimensions');
  const lengthSize = codec === 'hevc' ? (config[21] & 3) + 1 : (config[4] & 3) + 1;
  const codecString = codec === 'hevc' ? hevcCodec(config) : avcCodec(config);

  const { samples, end: dts } = sampleTable(b, stbl, blob, timescale, { video: true });
  const count = samples.length;
  if (!samples[0].key) throw new Error('Recording does not start at a keyframe');

  const tracks = { gpmf: null, meta: null, overlay: null };
  for (const t of traks) {
    if (t === trak || handlerOf(t) === 'vide') continue;
    const d = dataTrack(b, t, blob);
    if (d && !tracks[d.kind]) tracks[d.kind] = d;
  }
  return {
    fragmented: false, width, height, codec, codecString, description: config, lengthSize, timescale, count,
    durationUs: Math.round(dts * 1e6 / timescale), samples, bytes: blob.size, tracks,
  };
}

// One sample of a data track, its bytes (Blob.slice: nothing else read).
export async function readSample(blob, track, i) {
  const s = track.samples[i];
  return bytes(blob, s.offset, s.size);
}
// A data track sample's time, microseconds.
export const trackUs = (track, i) => Math.floor(track.samples[i].dts * 1e6 / track.timescale);

// A sample's time, microseconds (dvr::ExportSource::sample: ticks * 1e6 / timescale, floored).
export const sampleUs = (rec, i) => Math.floor(rec.samples[i].dts * 1e6 / rec.timescale);
// Its duration at 90 kHz, cumulative boundaries rounded (export_source.cpp's ticks).
export function sampleTicks90k(rec, i) {
  const s = rec.samples[i], t = rec.timescale;
  return Math.floor(((s.dts + s.duration) * 90000 + t / 2) / t) - Math.floor((s.dts * 90000 + t / 2) / t);
}

// A key picture at or before sample i.
export function keyBefore(rec, i) {
  while (i > 0 && !rec.samples[i].key) i--;
  return i;
}

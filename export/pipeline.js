// A recording with its HUD burned in, in the browser: kestrel-export's loop
// (kestrel-gnd app/ascent_export.cpp) with WebCodecs in place of the
// receiver's decoder, GE2D and encoder. Each picture is decoded, drawn, the
// HUD of its time drawn over it - a unified recording's overlay layers
// (overlay.js), or for a recording from before them the receiver's renderer
// from the .telemetry.jsonl sidecar (hud.js) - encoded
// and written out (mp4-mux.js) before the next few are read: nothing but the
// index is kept, so a recording of any length goes through.

import { readRecording, sampleUs, sampleTicks90k, keyBefore } from './mp4-demux.js';
import { TelemetryReader } from './telemetry.js';
import { Mp4Writer } from './mp4-mux.js';
import { toVideoFrame, strictHevc } from './hevc.js';
import { OverlayReader } from './overlay.js';
import { writeTracks } from './tracks.js';

// Where a recording's HUD comes from: 'overlay' (the unified recording's
// overlay track), 'telemetry' (the wasm renderer and a sidecar, recordings
// from before), or null (none: exported clean).
export const hudSource = (rec, telemetry) => (rec?.tracks?.overlay ? 'overlay' : telemetry ? 'telemetry' : null);

// The encoders to try, by output codec, first supported wins (High / Main
// profile at a level that takes 1080p60).
const ENCODERS = {
  avc: ['avc1.640033', 'avc1.64002a', 'avc1.4d0033', 'avc1.42e033'],
  hevc: ['hvc1.1.6.L153.B0', 'hvc1.1.6.L150.B0', 'hvc1.1.6.L123.B0', 'hev1.1.6.L153.B0'],
};

export function hasWebCodecs() {
  return typeof VideoDecoder === 'function' && typeof VideoEncoder === 'function' && typeof VideoFrame === 'function';
}

// What this browser can do with rec: {decode: bool, encoders: {avc, hevc}: config|null}.
export async function capabilities(rec, { bitrate = 0 } = {}) {
  const out = { decode: false, encoders: { avc: null, hevc: null } };
  if (!hasWebCodecs()) return out;
  try {
    const d = await VideoDecoder.isConfigSupported(decoderConfig(rec));
    out.decode = !!d.supported;
  } catch { /* unsupported */ }
  for (const codec of ['avc', 'hevc']) {
    for (const c of ENCODERS[codec]) {
      try {
        const config = encoderConfig(rec, codec, c, bitrate || defaultBitrate(rec, codec));
        const r = await VideoEncoder.isConfigSupported(config);
        if (r.supported) { out.encoders[codec] = config; break; }
      } catch { /* next */ }
    }
  }
  return out;
}

export function decoderConfig(rec) {
  return {
    codec: rec.codecString, description: rec.description, codedWidth: rec.width, codedHeight: rec.height,
    optimizeForLatency: true,
  };
}
export function frameRate(rec) {
  return Math.min(240, Math.max(1, Math.round(rec.count * 1e6 / rec.durationUs)));
}
// The recording's own rate, at least the receiver export's 8 Mbit/s (HEVC);
// H.264 half again over it, for the same look.
export function defaultBitrate(rec, codec) {
  const source = rec.bytes * 8 / (rec.durationUs / 1e6);
  const base = Math.max(8e6, Math.min(60e6, source));
  return Math.round(codec === 'hevc' ? base : base * 1.5);
}
function encoderConfig(rec, codec, codecString, bitrate) {
  const c = {
    codec: codecString, width: rec.width, height: rec.height, bitrate, framerate: frameRate(rec),
    bitrateMode: 'variable', latencyMode: 'quality', hardwareAcceleration: 'no-preference',
  };
  if (codec === 'avc') c.avc = { format: 'avc' };
  else c.hevc = { format: 'hevc' };
  return c;
}

const later = () => new Promise((r) => setTimeout(r, 0));

// The pictures a trim keeps: [first, end) sample indexes, the pictures
// starting in [startUs, endUs), and the key picture decoding starts from.
export function trimRange(rec, startUs = 0, endUs = Infinity) {
  let first = 0;
  while (first < rec.count - 1 && sampleUs(rec, first) < startUs) first++;
  let end = first + 1;
  while (end < rec.count && sampleUs(rec, end) < endUs) end++;
  return { from: keyBefore(rec, first), first, end };
}

// Where the software decoder starts for picture `first`: the receivers record
// one key picture, then intra refresh, which heals a picture started from
// anywhere within a second (FFmpeg's pictures are then byte for byte those
// of a decode from the key picture). So REFRESH_S before it, not from the
// key picture minutes earlier.
export const REFRESH_S = 2;
export function softStart(rec, first, seconds = REFRESH_S) {
  return Math.max(keyBefore(rec, first), first - Math.ceil(seconds * frameRate(rec)));
}

// The browser's decoder (WebCodecs) or the software one (hevc.js, H.265
// only), behind the same few calls; pictures come out as VideoFrames, in
// order, through onFrame.
function hardwareDecoder(rec, onFrame, onError) {
  const d = new VideoDecoder({ output: onFrame, error: onError });
  d.configure(decoderConfig(rec));
  return {
    kind: 'hardware',
    get queued() { return d.decodeQueueSize; },
    decode(data, us, durationUs, key) {
      d.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: us, duration: durationUs, data }));
    },
    flush: () => d.flush(),
    close() { if (d.state !== 'closed') d.close(); },
  };
}
function softwareDecoder(soft, rec, onFrame) {
  soft.open(rec);
  const durations = new Map();
  const emit = (pics) => {
    for (const p of pics) { onFrame(toVideoFrame(p, durations.get(p.timestamp))); durations.delete(p.timestamp); }
  };
  return {
    kind: 'software',
    queued: 0,
    decode(data, us, durationUs) { durations.set(us, durationUs); emit(soft.decode(data, us)); },
    async flush() { emit(soft.flush()); },
    close() { soft.close(); },
  };
}

// Exports video (a Blob/File) and its telemetry sidecar to sink with the HUD
// drawn by hud (a Hud). options: {codec ('avc'|'hevc'), encoder (a config
// from capabilities()), withHud (false: the video alone, re-encoded),
// settings (the receiver's settings file text, or null), vector, startUs and
// endUs (the part kept; it starts at 0 in the copy), onProgress(fraction,
// picture, of), signal (AbortSignal), software (() => a SoftHevc, for H.265
// the browser's decoder refuses), decode ('auto', 'hardware' or 'software'),
// onDecoder(kind, why): the decoder used, said when it changes}.
// A unified recording (rec.tracks) draws its overlay track and needs neither
// hud nor telemetry; its data tracks are carried into the copy (tracks.js).
// Returns {bytes, pictures, seconds, decoder, tracks: {kept, dropped}}.
//
// H.265 is decoded in software from the start where the browser's decoder
// refuses damaged pictures (macOS), else by the browser's decoder, and in
// software from where that one fails (an error, or pictures lost): the
// pictures not encoded yet are decoded again.
export async function exportRecording({ video, telemetry, hud, sink, codec = 'avc', encoder = null, withHud = true,
  settings = null, vector = false, startUs = 0, endUs = Infinity, onProgress = () => {}, signal = null, recording = null,
  software = null, decode = 'auto', onDecoder = () => {} }) {
  const started = Date.now();
  const rec = recording || await readRecording(video);
  if (rec.fragmented) throw new Error('This recording was not finished (power cut?): put the card back in the receiver once, it repairs it at start');
  const source = withHud ? hudSource(rec, telemetry) : null;
  if (withHud && !source) throw new Error('Recorded HUD data is missing (no overlay track, no .telemetry.jsonl beside the recording)');
  const ov = source === 'overlay' ? new OverlayReader(video, rec.tracks.overlay) : null;
  const wasm = source === 'telemetry';
  const tr = wasm ? await new TelemetryReader(telemetry).open() : null;
  if (wasm) await hud.start(rec.width, rec.height, { settings, vector });
  const { from, first, end } = trimRange(rec, startUs, endUs);
  const keep = end - first, shift = sampleUs(rec, first);
  const config = encoder || (await capabilities(rec)).encoders[codec];
  if (!config) throw new Error(`This browser cannot encode ${codec === 'hevc' ? 'H.265' : 'H.264'} video`);

  const W = rec.width, H = rec.height;
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d', { alpha: false });
  const overlay = new OffscreenCanvas(W, H);
  const octx = overlay.getContext('2d');
  const mux = new Mp4Writer(sink, { width: W, height: H, codec, timescale: 90000 });

  let failure = null;
  const fail = (e) => { failure = failure || e; };
  const decoded = [];       // VideoFrames, in order (no reordering)
  const encoded = [];       // [chunk, metadata]
  const ticksOf = new Map(); // timestamp -> 90 kHz duration

  const canSoft = rec.codec === 'hevc' && !!software;
  let hwFailure = null;
  const onFrame = (f) => decoded.push(f);
  let decoder;
  const useSoftware = async (why) => {
    decoder?.close();
    decoder = softwareDecoder(await software(), rec, onFrame);
    onDecoder('software', why);
  };
  let hwOk = decode !== 'software' && hasWebCodecs();
  if (hwOk && (decode === 'auto' && canSoft && strictHevc())) hwOk = false;
  if (hwOk) {
    try { hwOk = !!(await VideoDecoder.isConfigSupported(decoderConfig(rec))).supported; } catch { hwOk = false; }
  }
  if (hwOk) {
    decoder = hardwareDecoder(rec, onFrame, (e) => { hwFailure = hwFailure || e; });
    onDecoder('hardware');
  } else if (canSoft) {
    await useSoftware(decode === 'software' ? 'asked for' : strictHevc() ? 'this browser refuses damaged H.265 pictures' : 'this browser cannot decode H.265');
  } else {
    throw new Error(`This browser cannot decode this recording's ${rec.codec === 'hevc' ? 'H.265' : 'H.264'} video`);
  }
  const enc = new VideoEncoder({ output: (chunk, meta) => encoded.push([chunk, meta]), error: fail });
  enc.configure(config);
  const gop = frameRate(rec);

  // decoded: pictures out of the decoder (from `start`); done: those encoded
  let start = decoder.kind === 'software' ? softStart(rec, first) : from;
  let next = start, seen = 0, done = 0, written = 0, flushed = false;
  // The browser's decoder failed: the software one, from where the pictures
  // not encoded yet heal
  const fallBack = async (why) => {
    for (const f of decoded.splice(0)) f.close();
    await useSoftware(why);
    start = softStart(rec, first + done);
    next = start; seen = 0; flushed = false; hwFailure = null;
  };
  const hwCheck = async () => {
    if (!hwFailure || decoder.kind !== 'hardware') return;
    const e = hwFailure;
    if (!canSoft) { fail(e); return; }
    await fallBack(`the browser's decoder failed (${e?.message || e})`);
  };
  const check = () => {
    if (failure) throw failure instanceof Error ? failure : new Error(String(failure));
    if (signal?.aborted) throw new Error('Export canceled');
  };
  const drainEncoded = async () => {
    while (encoded.length) {
      const [chunk, meta] = encoded.shift();
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      const ticks = ticksOf.get(chunk.timestamp) ?? Math.round((chunk.duration || 0) * 0.09);
      ticksOf.delete(chunk.timestamp);
      await mux.add(bytes, ticks, chunk.type === 'key', meta?.decoderConfig?.description);
      written++;
    }
  };
  const compose = async () => {
    while (decoded.length) {
      const frame = decoded.shift();
      const us = frame.timestamp;
      seen++;
      // before the trim's start, or encoded before a fallback: decoded only to reach it
      if (start + seen - 1 < first + done) { frame.close(); continue; }
      try {
        if (wasm) {
          hud.sample(await tr.at(us));
          const px = hud.frame(us);
          if (px) octx.putImageData(new ImageData(new Uint8ClampedArray(px), W, H), 0, 0);
        }
        if (ov) await ov.at(us);
        ctx.drawImage(frame, 0, 0, W, H);
      } finally {
        frame.close();
      }
      if (wasm) ctx.drawImage(overlay, 0, 0);
      if (ov) ov.state.draw(ctx);
      const out = new VideoFrame(canvas, { timestamp: us - shift, duration: frame.duration ?? undefined });
      enc.encode(out, { keyFrame: done % gop === 0 });
      out.close();
      done++;
      onProgress(done / keep, done, keep);
    }
  };
  try {
    while (done < keep) {
      check();
      // Keep a few pictures in flight each way, no more.
      await hwCheck();
      while (next < end && decoder.queued < 3 && next - start - seen < 16) {
        const s = rec.samples[next];
        const data = new Uint8Array(await video.slice(s.offset, s.offset + s.size).arrayBuffer());
        const us = sampleUs(rec, next);
        ticksOf.set(us - shift, sampleTicks90k(rec, next));
        try {
          decoder.decode(data, us, Math.round(s.duration * 1e6 / rec.timescale), s.key);
        } catch (e) {
          if (decoder.kind !== 'hardware') throw e;
          hwFailure = hwFailure || e;
          break;
        }
        next++;
      }
      await hwCheck();
      if (next === end && decoder.queued === 0 && !decoded.length && done < keep) {
        // The decoder's last pictures out (flush only at the end: after one
        // it wants a key picture).
        if (flushed) {
          if (decoder.kind === 'hardware' && canSoft) { await fallBack(`the browser's decoder lost pictures (${done} of ${keep})`); continue; }
          throw new Error(`Decoder lost pictures (${done} of ${keep})`);
        }
        try { await decoder.flush(); } catch (e) { if (decoder.kind !== 'hardware') throw e; hwFailure = hwFailure || e; }
        flushed = true;
        await hwCheck();
      }
      await compose();
      if (enc.encodeQueueSize > 4) await later();
      await drainEncoded();
      if (!decoded.length) await later();
      if (tr?.error) throw new Error(`Recorded HUD data is damaged: ${tr.error}`);
    }
    check();
    await enc.flush();
    await drainEncoded();
    check();
    if (wasm && !hud.hadHud()) throw new Error('Recording contains no usable HUD snapshots');
    if (written !== keep) throw new Error(`Encoder lost pictures (${written} of ${keep})`);
    const tracks = await writeTracks(mux, rec, video, { first, end, burned: !!ov, signal });
    if (ov?.error) tracks.dropped.push({ kind: 'overlay', why: `some overlay samples were damaged and passed over (${ov.error})` });
    const bytes = await mux.finish();
    return { bytes, pictures: written, seconds: (Date.now() - started) / 1000, decoder: decoder.kind, tracks };
  } finally {
    for (const f of decoded) f.close();
    decoder.close();
    if (enc.state !== 'closed') enc.close();
    if (wasm) hud.close();
  }
}

// The exported file's name, as the receiver names its exports
// (export_job.cpp: <recording>-hud-XXXXXX.mp4; here without the random part).
export const exportName = (name, { withHud = true, trimmed = false } = {}) =>
  `${name.replace(/\.mp4$/i, '').slice(0, 180)}${withHud ? '-hud' : ''}${trimmed ? '-cut' : ''}${!withHud && !trimmed ? '-copy' : ''}.mp4`;

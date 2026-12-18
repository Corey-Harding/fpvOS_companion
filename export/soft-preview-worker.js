// The DVR preview where the browser cannot play a recording (soft-player.js):
// its pictures decoded in software (hevc.js), off the page's thread, and
// handed over as VideoFrames.
//
//   {type: 'open', file}         -> {type: 'ready', count, durationUs} | {type: 'error', message}
//                                   (file: a Blob, or port-file.js's portFile() of
//                                   a recording still on the receiver)
//   {type: 'show', us, gen}      -> the picture at us: one {type: 'frame', frame, us, gen}
//   {type: 'play', us, gen}      -> the pictures from us on, one 'frame' each, at
//                                   most AHEAD not taken back yet ('took')
//   {type: 'took'}               a frame shown or dropped: room for another
//   {type: 'pause'}              no more frames
// A command stops the one before it (gen tells their frames apart). A
// picture anywhere is reached by decoding from REFRESH_S before it (the
// receivers' intra refresh heals it by then: pipeline.js's softStart).
import { readRecording, sampleUs } from './mp4-demux.js';
import { SoftHevc, toVideoFrame } from './hevc.js';
import { softStart } from './pipeline.js';
import { openPortFile } from './port-file.js';

const AHEAD = 4;
// A jump decodes from this long before (the export's 2 s are for certain;
// the receivers' refresh has healed the picture well within one).
const PREVIEW_REFRESH_S = 1;
let rec = null, file = null, soft = null;
let job = 0;          // the command running: newer ones end it
let inFlight = 0;
let wake = null;      // resolves when a frame is taken back
let opened = Promise.resolve();   // the recording being opened: commands wait for it

const fetchWasm = async () => {
  const r = await fetch(new URL('./hevc/hevc-dec.wasm', import.meta.url));
  if (!r.ok) throw new Error(`Cannot load the software H.265 decoder (${r.status})`);
  return new Uint8Array(await r.arrayBuffer());
};
// A turn for the messages waiting (a newer command, frames taken back),
// without a timer's minimum delay.
const channel = new MessageChannel();
const turns = [];
channel.port1.onmessage = () => turns.shift()?.();
const yieldNow = () => new Promise((r) => { turns.push(r); channel.port2.postMessage(0); });
// The picture shown at us: the last one starting at or before it.
function indexAt(us) {
  let lo = 0, hi = rec.count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (sampleUs(rec, mid) <= us) lo = mid; else hi = mid - 1;
  }
  return lo;
}
// A picture's bytes, read with the ones after it in one go (the pictures
// lie one after the other in the file): a few reads a second, not one a
// picture.
const BLOCK = 4 << 20;
// From the receiver (a recording not copied yet): a smaller block, the first
// picture sooner over the USB network.
const REMOTE_BLOCK = 1 << 20;
let block = null;   // {start, bytes}
async function sample(i) {
  const s = rec.samples[i];
  if (!block || s.offset < block.start || s.offset + s.size > block.start + block.bytes.length) {
    const start = s.offset, end = Math.min(file.size, Math.max(s.offset + s.size, start + (file.port ? REMOTE_BLOCK : BLOCK)));
    block = { start, bytes: new Uint8Array(await file.slice(start, end).arrayBuffer()) };
  }
  return block.bytes.subarray(s.offset - block.start, s.offset - block.start + s.size);
}
// Decodes from where picture `target` heals up to it; returns its picture,
// or null when a newer command came.
async function reach(target, mine) {
  if (mine !== job) return null;
  soft.open(rec);
  let last = null;
  for (let i = softStart(rec, target, PREVIEW_REFRESH_S); i <= target; i++) {
    const bytes = await sample(i);
    if (mine !== job) return null;   // the decoder is a newer command's now
    for (const p of soft.decode(bytes, sampleUs(rec, i))) last = p;
    if ((i & 7) === 0) { await yieldNow(); if (mine !== job) return null; }
  }
  return last;
}
function send(pic, gen) {
  const frame = toVideoFrame(pic);
  inFlight++;
  self.postMessage({ type: 'frame', frame, us: pic.timestamp, gen, repeated: pic.repeated }, [frame]);
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'took') { inFlight = Math.max(0, inFlight - 1); wake?.(); return; }
    if (data.type === 'open') {
      job++;
      file?.close?.();
      file = openPortFile(data.file);
      block = null;
      rec = null;
      opened = (async () => {
        const r = await readRecording(file);
        if (r.codec !== 'hevc') throw new Error('only H.265 recordings are decoded in software');
        soft ??= await SoftHevc.load(fetchWasm);
        rec = r;
      })();
      await opened;
      self.postMessage({ type: 'ready', count: rec.count, durationUs: rec.durationUs });
      return;
    }
    const mine = ++job;
    await opened.catch(() => {});
    if (!rec || mine !== job) return;
    if (data.type === 'pause') return;
    const target = indexAt(data.us);
    const first = await reach(target, mine);
    if (!first) return;
    send(first, data.gen);
    if (data.type !== 'play') return;
    for (let i = target + 1; i < rec.count; i++) {
      while (inFlight >= AHEAD) {
        await new Promise((r) => { wake = r; });
        wake = null;
        if (mine !== job) return;
      }
      const bytes = await sample(i);
      if (mine !== job) return;
      for (const p of soft.decode(bytes, sampleUs(rec, i))) send(p, data.gen);
      await yieldNow();
      if (mine !== job) return;
    }
    for (const p of soft.flush()) send(p, data.gen);
    self.postMessage({ type: 'end', gen: data.gen });
  } catch (e) {
    self.postMessage({ type: 'error', message: e?.message || String(e) });
  }
};

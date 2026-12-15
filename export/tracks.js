// The unified recording's data tracks, carried into an export (mp4-mux.js's
// data tracks): the export keeps every picture's time (only the pictures are
// coded again), so the tracks line up as they did.
//   - the whole recording: each track's samples copied as they are;
//   - a cut: the gyro's rows inside it in one-second GPMF samples, the JSON
//     track's header and the readings' state at its start then the readings
//     inside, the overlay's sync sample before its start joined up to it then
//     the samples inside; all starting at 0 as the video does;
//   - the overlay is left out when the HUD is drawn into the pictures.
// A track that cannot be carried is left out, and said (notes).

import { readSample } from './mp4-demux.js';
import { readGpmf, cutGpmf } from './gpmf.js';
import { readAllSamples, cutMeta } from './meta.js';
import { joinOverlaySamples, FLAG_SYNC } from './overlay.js';

export const TRACK_LABEL = { gpmf: 'gyro', meta: 'metadata', overlay: 'HUD overlay' };
const EMPTY_SYNC = Uint8Array.from([1, FLAG_SYNC, 0, 0]);   // no layers

// Writes the tracks of rec (read from blob) for the pictures [first, end) to
// mux. burned: the HUD is drawn into the pictures. Returns {kept: [kind],
// dropped: [{kind, why}]}.
export async function writeTracks(mux, rec, blob, { first = 0, end = rec.count, burned = false, signal = null } = {}) {
  const kept = [], dropped = [];
  const tracks = rec.tracks || {};
  const whole = first === 0 && end === rec.count;
  const last = rec.samples[rec.count - 1];
  const fromV = rec.samples[first].dts, toV = end < rec.count ? rec.samples[end].dts : last.dts + last.duration;
  for (const kind of ['gpmf', 'meta', 'overlay']) {
    const t = tracks[kind];
    if (!t) continue;
    if (kind === 'overlay' && burned) { dropped.push({ kind, why: 'drawn into the pictures' }); continue; }
    if (signal?.aborted) throw new Error('Export canceled');
    try {
      const ticks = (v) => Math.round(v * t.timescale / rec.timescale);
      const from = ticks(fromV), to = ticks(toV);
      const samples = whole ? null : await cut(kind, t, blob, from, to);
      const out = mux.addDataTrack({ handlerName: t.handlerName, stsd: t.stsd, timescale: t.timescale });
      if (whole) {
        for (let i = 0; i < t.samples.length; i++) await mux.addDataSample(out, await readSample(blob, t, i), t.samples[i].duration);
      } else {
        for (const s of samples) await mux.addDataSample(out, s.bytes, s.duration);
      }
      kept.push(kind);
    } catch (e) {
      if (signal?.aborted) throw e;
      dropped.push({ kind, why: e.message });
    }
  }
  return { kept, dropped };
}

// A track's samples for a copy of [from, to) (its own ticks): [{bytes, duration}].
async function cut(kind, t, blob, from, to) {
  if (kind === 'gpmf') {
    const gp = await readGpmf(blob, t);
    const fromUs = from * 1e6 / t.timescale, toUs = to * 1e6 / t.timescale;
    const parts = cutGpmf(gp, fromUs, toUs);
    let at = 0;
    return parts.map((p, k) => {
      // durations on cumulative boundaries: they add up to the cut's length
      const next = k + 1 === parts.length ? to - from : Math.round((k + 1) * t.timescale);
      const d = next - at; at = next;
      return { bytes: p.bytes, duration: Math.max(1, d) };
    });
  }
  if (kind === 'meta') return cutMeta(await readAllSamples(blob, t), t, from, to);
  // overlay: the state at the cut's start as one sync sample, then the samples inside
  const s = t.samples;
  let c = -1;
  while (c + 1 < s.length && s[c + 1].dts <= from) c++;
  const out = [];
  const nextStart = (i) => (i + 1 < s.length ? Math.min(s[i + 1].dts, to) : to);
  if (c < 0) out.push({ bytes: EMPTY_SYNC, duration: (s.length ? Math.min(s[0].dts, to) : to) - from });
  else {
    let k = c;
    const head = async (i) => new Uint8Array(await blob.slice(s[i].offset, s[i].offset + Math.min(2, s[i].size)).arrayBuffer());
    while (k > 0) {
      const h = await head(k);
      if (h[0] === 1 && (h[1] & FLAG_SYNC)) break;
      k--;
    }
    const parts = [];
    for (let i = k; i <= c; i++) if (s[i].size) parts.push(await readSample(blob, t, i));
    out.push({ bytes: parts.length ? joinOverlaySamples(parts) : EMPTY_SYNC, duration: nextStart(c) - from });
  }
  for (let i = c + 1; i < s.length && s[i].dts < to; i++) out.push({ bytes: await readSample(blob, t, i), duration: nextStart(i) - s[i].dts });
  return out.map((x) => ({ ...x, duration: Math.max(1, x.duration) }));
}

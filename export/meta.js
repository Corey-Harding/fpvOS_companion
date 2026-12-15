// The unified recording's JSON track (application/vnd.fpvos.meta+json,
// docs-notes/kestrel-mp4-format.md "Track 4"): one UTF-8 JSON object a
// sample; sample 0 the header (build, start time, receiver, settings, HUD,
// air unit, IMU, tracks), later ones the readings that changed since the one
// before (flight.*, link.*, vrx.*, video.*, text, msp). Nothing here renders
// from it: it is shown (the header) and exported (CSV).

import { readSample } from './mp4-demux.js';

const decode = (b) => JSON.parse(new TextDecoder().decode(b));

// Every sample's bytes, read in a few large reads (the samples sit in
// one-second runs between the video's): [{i, bytes}] in sample order.
export async function readAllSamples(blob, track, { gap = 256 << 10, span = 8 << 20 } = {}) {
  const order = track.samples.map((s, i) => ({ ...s, i })).filter((s) => s.size).sort((a, b) => a.offset - b.offset);
  const out = new Array(track.samples.length);
  for (let k = 0; k < order.length;) {
    const from = order[k].offset;
    let to = from + order[k].size, j = k + 1;
    while (j < order.length && order[j].offset - to <= gap && order[j].offset + order[j].size - from <= span) {
      to = Math.max(to, order[j].offset + order[j].size); j++;
    }
    const b = new Uint8Array(await blob.slice(from, to).arrayBuffer());
    for (; k < j; k++) out[order[k].i] = b.subarray(order[k].offset - from, order[k].offset - from + order[k].size);
  }
  return out.map((bytes, i) => ({ i, bytes: bytes ?? new Uint8Array(0) }));
}

// The header alone (sample 0), or null when it is not one.
export async function readHeader(blob, track) {
  if (!track?.samples.length) return null;
  try {
    const h = decode(await readSample(blob, track, 0));
    return h && h.format === 'fpvos.recording' ? h : null;
  } catch { return null; }
}

// The whole track: {header, readings: [{us, data}]} (data as recorded: what changed).
export async function readMeta(blob, track) {
  const all = await readAllSamples(blob, track);
  let header = null;
  const readings = [];
  for (const { i, bytes } of all) {
    if (!bytes.length) continue;
    let j;
    try { j = decode(bytes); } catch { continue; }   // a damaged sample is passed over
    const us = track.samples[i].dts * 1e6 / track.timescale;
    if (i === 0 && j?.format === 'fpvos.recording') header = j;
    else readings.push({ us, data: j });
  }
  return { header, readings };
}

// Readings flattened ("text.clock", "flight.alt"), msp left out (raw FC
// replies, not readings).
function flatten(o, prefix, out) {
  for (const [k, v] of Object.entries(o)) {
    if (!prefix && k === 'msp') continue;
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out);
    else out[key] = v;
  }
  return out;
}
// The state after applying a change ({text: {...}} merged a key at a time).
export function applyReading(state, data) {
  for (const [k, v] of Object.entries(data)) {
    if (k === 'msp') continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && state[k] && typeof state[k] === 'object' && !Array.isArray(state[k]))
      state[k] = { ...state[k], ...v };
    else state[k] = v;
  }
  return state;
}

// The readings as CSV: t_s, then a column per reading (sorted), a row per
// sample, each value carried forward until it changes.
export function readingsCsv(readings) {
  const rows = readings.map((r) => ({ us: r.us, f: flatten(r.data, '', {}) }));
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r.f)))].sort();
  const cell = (v) => {
    if (v === undefined || v === null) return '';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const cur = {};
  const lines = [['t_s', ...cols].map(cell).join(',')];
  for (const r of rows) {
    Object.assign(cur, r.f);
    lines.push([(r.us / 1e6).toFixed(3), ...cols.map((c) => cell(cur[c]))].join(','));
  }
  return lines.join('\n') + '\n';
}

// What the recording details show from the header: [[label, text]].
export function headerFacts(h) {
  if (!h) return [];
  const out = [];
  if (h.build) out.push(['Build', String(h.build)]);
  if (h.clock_valid && h.started) {
    const t = new Date(h.started);
    out.push(['Started', Number.isFinite(t.getTime()) ? t.toLocaleString() : String(h.started)]);
  }
  // receiver.board: the build's. Before 2026-12-15 kestrel-gnd named every
  // AR9311 receiver's build "ascent", whichever unit recorded; it is "ar9311".
  const rx = h.receiver && typeof h.receiver === 'object'
    ? Object.entries(h.receiver).filter(([, x]) => x != null && typeof x !== 'object')
      .map(([k, x]) => (k === 'board' && x === 'ascent' ? 'ar9311' : x)).join(' · ')
    : '';
  if (rx) out.push(['Receiver', rx]);
  const air = h.air && typeof h.air === 'object' ? h.air : null;
  if (air) {
    const parts = [air.model, air.sensor, air.radiofw && `radio ${air.radiofw}`, air.camera_angle != null && `camera ${air.camera_angle}°`,
      air.readout_us && `readout ${(air.readout_us / 1000).toFixed(2)} ms`, air.exposure_us && `exposure ${(air.exposure_us / 1000).toFixed(2)} ms`]
      .filter(Boolean);
    if (parts.length) out.push(['Air unit', parts.join(' · ')]);
  }
  const hud = h.hud && typeof h.hud === 'object' ? Object.entries(h.hud).filter(([, v]) => v != null).map(([k, v]) => `${k} ${v}`).join(' · ') : '';
  if (hud) out.push(['HUD', hud]);
  if (h.imu?.source) out.push(['IMU', [h.imu.source, h.imu.rate_hz && `${h.imu.rate_hz} Hz`].filter(Boolean).join(' · ')]);
  return out;
}

// ------------------------------------------------------------------- a cut --
// The track for a copy of [fromTicks, toTicks) (the track's timescale),
// starting at 0: the header (cut said in it, the start time moved), then at
// one tick the state the readings had reached, then the readings inside,
// their msp times moved too. [{bytes, duration}].
export function cutMeta(all, track, fromTicks, toTicks) {
  const enc = (o) => new TextEncoder().encode(JSON.stringify(o));
  const samples = track.samples;
  let header = null;
  const state = {};
  const inside = [];
  const fromUs = fromTicks * 1e6 / track.timescale;
  for (const { i, bytes } of all) {
    if (!bytes.length) continue;
    let j;
    try { j = decode(bytes); } catch { continue; }
    if (i === 0 && j?.format === 'fpvos.recording') { header = j; continue; }
    const t = samples[i].dts;
    if (t <= fromTicks) applyReading(state, j);
    else if (t < toTicks) inside.push({ t, j });
  }
  const out = [];
  const h = { ...(header || { format: 'fpvos.recording', version: 1 }) };
  if (h.clock_valid && h.started) {
    const t = Date.parse(h.started);
    if (Number.isFinite(t)) h.started = new Date(t + fromUs / 1000).toISOString();
  }
  h.cut = { from_us: Math.round(fromUs) };
  const shift = (j) => {
    if (!Array.isArray(j.msp)) return j;
    return { ...j, msp: j.msp.map((m) => (Array.isArray(m) && typeof m[0] === 'number' ? [Math.round(m[0] - fromUs), ...m.slice(1)] : m)) };
  };
  const span = toTicks - fromTicks;
  const first = Object.keys(state).length ? { t: fromTicks + 1, j: state } : null;
  // a reading one tick in folds into that state
  if (first && inside.length && inside[0].t <= fromTicks + 1) applyReading(state, inside.shift().j);
  const list = [{ t: fromTicks, j: h }, ...(first ? [first] : []), ...inside.map((x) => ({ t: x.t, j: shift(x.j) }))];
  list.forEach((x, k) => {
    const end = k + 1 < list.length ? list[k + 1].t : fromTicks + span;
    out.push({ bytes: enc(x.j), duration: Math.max(1, end - x.t) });
  });
  return out;
}

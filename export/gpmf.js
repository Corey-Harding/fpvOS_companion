// GPMF (GoPro's open KLV metadata format), as the unified recording's gyro
// track carries it (docs-notes/kestrel-mp4-format.md, "Track 2"; written by
// kestrel_remux.py's gpmf_sample and the receivers): one sample per second of
// video, DEVC { DVID, DVNM, STRM { STMP, TSMP, STNM, SIUN, SCAL, GYRO s[n][3] },
// STRM { ..., ACCL s[n][3] } }. Read here into rows with times, written back
// (for a cut copy), and turned into Gyroflow's .gcsv.

import { readSample } from './mp4-demux.js';

const ascii = (b, at, n) => String.fromCharCode(...b.subarray(at, at + n));
// 'c' strings: UTF-8 as kestrel_remux.py writes them ("m/s²"), else Latin-1 as GoPro's.
function text(b) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { return String.fromCharCode(...b); }
}
// Bytes of one value of each GPMF type (0: nested).
const TYPE_SIZE = { b: 1, B: 1, c: 1, s: 2, S: 2, l: 4, L: 4, f: 4, F: 4, j: 8, J: 8, d: 8, q: 4, Q: 8 };

// The KLV items of b[from, to): {key, type ('' nested), size, repeat, at (data), len}.
export function* klv(b, from = 0, to = b.length) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let at = from; at + 8 <= to;) {
    const key = ascii(b, at, 4);
    const t = b[at + 4], size = b[at + 5], repeat = v.getUint16(at + 6);
    const len = size * repeat;
    if (at + 8 + len > to) throw new Error(`GPMF item ${key} runs past its container`);
    yield { key, type: t ? String.fromCharCode(t) : '', size, repeat, at: at + 8, len };
    at += 8 + ((len + 3) & ~3);
  }
}

// An item's values: numbers (or bigints for J/j) in one flat array; strings for 'c'.
function values(b, it) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (it.type === 'c') return text(b.subarray(it.at, it.at + it.len)).replace(/\0+$/, '');
  const one = TYPE_SIZE[it.type];
  if (!one) return null;
  const out = [];
  for (let at = it.at; at + one <= it.at + it.len; at += one) {
    switch (it.type) {
      case 'b': out.push(v.getInt8(at)); break;
      case 'B': out.push(v.getUint8(at)); break;
      case 's': out.push(v.getInt16(at)); break;
      case 'S': out.push(v.getUint16(at)); break;
      case 'l': out.push(v.getInt32(at)); break;
      case 'L': out.push(v.getUint32(at)); break;
      case 'f': out.push(v.getFloat32(at)); break;
      case 'd': out.push(v.getFloat64(at)); break;
      case 'j': out.push(Number(v.getBigInt64(at))); break;
      case 'J': out.push(Number(v.getBigUint64(at))); break;
      default: out.push(null);
    }
  }
  return out;
}

// One GPMF sample: {devices: [{id, name, streams: [{key, name, unit, scal
// (number[]), stmp (us or null), tsmp, axes, rows (Int16Array or number[],
// n * axes)}]}]}.
export function parseSample(b) {
  const devices = [];
  for (const dev of klv(b)) {
    if (dev.key !== 'DEVC' || dev.type) continue;
    const d = { id: null, name: '', streams: [] };
    for (const it of klv(b, dev.at, dev.at + dev.len)) {
      if (it.key === 'DVID') d.id = values(b, it)?.[0] ?? null;
      else if (it.key === 'DVNM') d.name = values(b, it);
      else if (it.key === 'STRM' && !it.type) {
        const s = { key: '', type: '', name: '', unit: '', scal: [1], stmp: null, tsmp: 0, axes: 0, rows: [] };
        for (const x of klv(b, it.at, it.at + it.len)) {
          if (x.key === 'STMP') s.stmp = values(b, x)[0];
          else if (x.key === 'TSMP') s.tsmp = values(b, x)[0];
          else if (x.key === 'STNM') s.name = values(b, x);
          else if (x.key === 'SIUN' || x.key === 'UNIT') s.unit = values(b, x);
          else if (x.key === 'SCAL') s.scal = values(b, x);
          else if (TYPE_SIZE[x.type] && x.size >= TYPE_SIZE[x.type] && !['DVID', 'TICK', 'TOCK', 'TMPC', 'ORIN', 'ORIO', 'MTRX'].includes(x.key)) {
            // the stream's data: the one numeric item left (GYRO, ACCL, ...)
            s.key = x.key; s.type = x.type;
            s.axes = x.size / TYPE_SIZE[x.type];
            s.rows = x.type === 's' ? Int16Array.from(values(b, x)) : values(b, x);
          }
        }
        if (s.key) d.streams.push(s);
      }
    }
    devices.push(d);
  }
  return { devices };
}

// The whole track: {device, samples (GPMF samples), streams: {GYRO, ACCL, ...:
// {key, name, unit, scal, axes, count, raw (Int16Array, count * axes),
// t (Float64Array, us on the MP4 timeline), stmp: [first, last]}}}.
// A row's time: its sample's STMP (the time of its first value) and the
// rows spread evenly up to the next sample's STMP; the last sample's at the
// stream's mean rate. A sample without STMP: its MP4 time.
export async function readGpmf(blob, track) {
  const per = [];
  let device = null;
  for (let i = 0; i < track.samples.length; i++) {
    const s = track.samples[i];
    if (!s.size) continue;
    const p = parseSample(await readSample(blob, track, i));
    const d = p.devices[0];
    if (!d) continue;
    device ??= { id: d.id, name: d.name };
    per.push({ us: s.dts * 1e6 / track.timescale, endUs: (s.dts + s.duration) * 1e6 / track.timescale, streams: d.streams });
  }
  const streams = {};
  for (const key of [...new Set(per.flatMap((p) => p.streams.map((s) => s.key)))]) {
    const parts = per.map((p) => ({ ...p, s: p.streams.find((x) => x.key === key) })).filter((p) => p.s);
    const first = parts[0].s;
    const axes = first.axes;
    const count = parts.reduce((a, p) => a + p.s.rows.length / axes, 0);
    const raw = new Int16Array(count * axes), t = new Float64Array(count);
    const starts = parts.map((p) => p.s.stmp ?? p.us);
    const n = parts.map((p) => p.s.rows.length / axes);
    // the mean spacing, from the first STMP to the last over the rows between
    const spanRows = n.slice(0, -1).reduce((a, b) => a + b, 0);
    const mean = parts.length > 1 && spanRows ? (starts[starts.length - 1] - starts[0]) / spanRows
      : n[0] ? (parts[0].endUs - starts[0]) / n[0] : 0;
    let at = 0;
    parts.forEach((p, k) => {
      const step = k + 1 < parts.length && n[k] ? (starts[k + 1] - starts[k]) / n[k] : mean;
      raw.set(p.s.rows, at * axes);
      for (let j = 0; j < n[k]; j++) t[at + j] = starts[k] + j * step;
      at += n[k];
    });
    streams[key] = {
      key, name: first.name, unit: first.unit, scal: first.scal, axes, count, raw, t,
      stmp: [starts[0], starts[starts.length - 1]], tsmp: parts[parts.length - 1].s.tsmp,
    };
  }
  return { device, samples: per.length, streams };
}

// A value in its unit: raw / SCAL (one SCAL for all axes, or one an axis).
export const scaled = (st, row, axis) => st.raw[row * st.axes + axis] / (st.scal.length > 1 ? st.scal[axis] : st.scal[0]);

// ----------------------------------------------------------------- writing --
function item(key, type, size, repeat, data) {
  const len = size * repeat, out = new Uint8Array(8 + ((len + 3) & ~3));
  for (let i = 0; i < 4; i++) out[i] = key.charCodeAt(i);
  out[4] = type ? type.charCodeAt(0) : 0;
  out[5] = size;
  out[6] = repeat >> 8; out[7] = repeat & 255;
  out.set(data.subarray(0, len), 8);
  return out;
}
const cat = (parts) => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
const nested = (key, parts) => { const body = cat(parts); return item(key, '', 1, body.length, body); };
const str = (key, s) => { const b = new TextEncoder().encode(s); return item(key, 'c', b.length, 1, b); };
function num(key, type, list) {
  const one = TYPE_SIZE[type], b = new Uint8Array(one * list.length), v = new DataView(b.buffer);
  list.forEach((x, i) => {
    if (type === 's') v.setInt16(i * one, x);
    else if (type === 'L') v.setUint32(i * one, x);
    else if (type === 'J') v.setBigUint64(i * one, BigInt(Math.round(x)));
  });
  return item(key, type, one, list.length, b);
}
function rowsItem(key, rows, axes) {
  const b = new Uint8Array(rows.length * 2), v = new DataView(b.buffer);
  rows.forEach((x, i) => v.setInt16(i * 2, x));
  return item(key, 's', 2 * axes, rows.length / axes, b);
}

// One sample as kestrel_remux.py's gpmf_sample writes it: device {id, name},
// streams [{key, name, unit, scal, axes, stmp (us), tsmp, rows (int16, n*axes)}].
export function writeSample(device, streams) {
  return nested('DEVC', [
    num('DVID', 'L', [device.id ?? 1]),
    str('DVNM', device.name || 'fpvOS kestrel-air'),
    ...streams.map((s) => nested('STRM', [
      num('STMP', 'J', [s.stmp]),
      num('TSMP', 'L', [s.tsmp]),
      str('STNM', s.name),
      str('SIUN', s.unit),
      num('SCAL', 's', s.scal),
      rowsItem(s.key, s.rows, s.axes),
    ])),
  ]);
}

// The rows of gp (readGpmf) whose times fall in [fromUs, toUs), in
// one-second samples of a copy starting at fromUs: [{bytes, durationUs}].
export function cutGpmf(gp, fromUs, toUs) {
  const out = [];
  const keys = Object.keys(gp.streams);
  const at = Object.fromEntries(keys.map((k) => [k, lowerBound(gp.streams[k].t, fromUs)]));
  const tsmp = Object.fromEntries(keys.map((k) => [k, 0]));
  for (let s = 0; s < toUs - fromUs; s += 1e6) {
    const lo = fromUs + s, hi = Math.min(toUs, lo + 1e6);
    const streams = keys.map((k) => {
      const st = gp.streams[k];
      const a = at[k];
      let b = a;
      while (b < st.count && st.t[b] < hi) b++;
      at[k] = b;
      tsmp[k] += b - a;
      return { key: k, name: st.name, unit: st.unit, scal: st.scal, axes: st.axes,
        stmp: Math.round((b > a ? st.t[a] : lo) - fromUs), tsmp: tsmp[k], rows: st.raw.subarray(a * st.axes, b * st.axes) };
    });
    out.push({ bytes: writeSample(gp.device || {}, streams), durationUs: hi - lo });
  }
  return out;
}
function lowerBound(t, x) {
  let lo = 0, hi = t.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (t[m] < x) lo = m + 1; else hi = m; }
  return lo;
}

// ------------------------------------------------------------------- .gcsv --
// Gyroflow's CSV (docs.gyroflow.xyz, "gcsv"): t in us, the raw int16 values
// with gscale (rad/s a unit) and ascale (g a unit). The values are in the
// camera's axes already (x right, y down, z forward, the camera angle applied
// by the writer), so the orientation is XYZ. header: the JSON track's header.
const G = 9.80665;
export function gcsv(gp, header = {}, { videoName = '' } = {}) {
  const gyro = gp.streams.GYRO;
  if (!gyro) throw new Error('No gyroscope data in this recording');
  const accel = gp.streams.ACCL && gp.streams.ACCL.count === gyro.count ? gp.streams.ACCL : null;
  const one = (s) => (s.scal.length > 1 ? null : s.scal[0]);
  if (!one(gyro) || (accel && !one(accel))) throw new Error('Per-axis GPMF scales are not supported in .gcsv');
  const air = header?.air || {}, imu = header?.imu || {};
  const angle = air.camera_angle ?? imu.camera_angle ?? null;
  const lines = [
    'GYROFLOW IMU LOG',
    'version,1.3',
    'id,fpvos_kestrel_air',
    'orientation,XYZ',
    `note,fpvOS recording; camera axes x right y down z forward${angle != null ? `; camera angle ${angle} (applied)` : ''}${air.model ? `; air ${String(air.model).replace(/,/g, ' ')}` : ''}`,
  ];
  if (header?.build) lines.push(`fwversion,${String(header.build).replace(/,/g, ' ')}`);
  if (header?.clock_valid && header.started) {
    const t = Date.parse(header.started);
    if (Number.isFinite(t)) lines.push(`timestamp,${Math.floor(t / 1000)}`);
  }
  lines.push('vendor,fpvOS');
  if (videoName) lines.push(`videofilename,${videoName}`);
  if (air.readout_us) lines.push(`frame_readout_time,${(air.readout_us / 1000).toFixed(3)}`, 'frame_readout_direction,0');
  lines.push('tscale,0.000001', `gscale,${1 / one(gyro)}`);
  if (accel) lines.push(`ascale,${1 / (one(accel) * G)}`);
  lines.push(accel ? 't,gx,gy,gz,ax,ay,az' : 't,gx,gy,gz');
  for (let i = 0; i < gyro.count; i++) {
    const g = gyro.raw.subarray(i * 3, i * 3 + 3);
    let row = `${Math.round(gyro.t[i])},${g[0]},${g[1]},${g[2]}`;
    if (accel) { const a = accel.raw.subarray(i * 3, i * 3 + 3); row += `,${a[0]},${a[1]},${a[2]}`; }
    lines.push(row);
  }
  return lines.join('\n') + '\n';
}

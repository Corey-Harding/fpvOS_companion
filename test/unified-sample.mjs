// A unified recording made from the H.265 sample (docs-notes/kestrel-mp4-format.md):
// its pictures as they are, then a GPMF gyro track, an overlay track and a
// JSON track, all synthetic but written as the spec says, for the tests and
// the browser check. Runs in Node and in the browser (no fs here).
//
//   node test/unified-sample.mjs   writes test/fixtures/export/fpvOS_20261214_170000.mp4
//
// The overlay, at 1920x1080 (times in seconds):
//   0    sync: layer 1 (z 2, 300x100 at 100,800) red left half, blue right half at alpha 128;
//        layer 2 (z 1, 1920x60 at 0,0) white, opacity 128, tint (255, 64, 64);
//        layer 3 (z 3, 64x64 at 900,500) green with an 8 px transparent border
//   0.5  layer 3 moved by (100, -50)
//   1.0  layer 1's left half yellow (one image rect)
//   1.5  layer 2 hidden
//   2.0  sync: every layer again, with its offset, opacity and visibility
//   2.5  layer 2 shown, opaque, untinted
import { readRecording, sampleTicks90k } from '../export/mp4-demux.js';
import { Mp4Writer, memorySink } from '../export/mp4-mux.js';
import { OP, encodeOverlaySample } from '../export/overlay.js';
import { writeSample } from '../export/gpmf.js';

export const UNIFIED = 'fpvOS_20261214_170000.mp4';
const TS = 90000;

const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const str = (s) => [...new TextEncoder().encode(s)];
const box = (type, body) => [...u32(8 + body.length), ...str(type), ...body];
export const stsdOf = (entry) => Uint8Array.from(box('stsd', [0, 0, 0, 0, ...u32(1), ...entry]));
export const gpmdEntry = () => box('gpmd', [0, 0, 0, 0, 0, 0, 0, 1]);
export const mettEntry = (mime) => box('mett', [0, 0, 0, 0, 0, 0, 0, 1, 0, ...str(mime), 0]);

// A layer's pixels: ARGB8888 little-endian (bytes B, G, R, A), from (x, y) => [r, g, b, a].
export function argb(w, h, f) {
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const [r, g, b, a] = f(x, y), i = (y * w + x) * 4;
    out[i] = b; out[i + 1] = g; out[i + 2] = r; out[i + 3] = a;
  }
  return out;
}
const L1 = (yellow) => argb(300, 100, (x) => (x < 150 ? (yellow ? [255, 255, 0, 255] : [255, 0, 0, 255]) : [0, 0, 255, 128]));
const L2 = () => argb(1920, 60, () => [255, 255, 255, 255]);
const L3 = () => argb(64, 64, (x, y) => (x < 8 || y < 8 || x >= 56 || y >= 56 ? [0, 0, 0, 0] : [0, 255, 0, 255]));

// The overlay's samples: [{t (seconds), sync, records}].
export function overlayScript() {
  const define = (layer, z, w, h, x, y) => ({ layer, op: OP.DEFINE, z, blend: 0, w, h, x, y });
  const image = (layer, x, y, w, h, px) => ({ layer, op: OP.IMAGE, rects: [{ x, y, w, h, argb: px }] });
  return [
    { t: 0, sync: true, records: [
      define(1, 2, 300, 100, 100, 800), image(1, 0, 0, 300, 100, L1(false)),
      define(2, 1, 1920, 60, 0, 0), image(2, 0, 0, 1920, 60, L2()), { layer: 2, op: OP.OPACITY, opacity: 128, tint: [255, 64, 64] },
      define(3, 3, 64, 64, 900, 500), image(3, 0, 0, 64, 64, L3())] },
    { t: 0.5, records: [{ layer: 3, op: OP.OFFSET, dx: 100, dy: -50 }] },
    { t: 1.0, records: [image(1, 0, 0, 150, 100, argb(150, 100, () => [255, 255, 0, 255]))] },
    { t: 1.5, records: [{ layer: 2, op: OP.SHOW, visible: false }] },
    { t: 2.0, sync: true, records: [
      define(1, 2, 300, 100, 100, 800), image(1, 0, 0, 300, 100, L1(true)),
      define(2, 1, 1920, 60, 0, 0), image(2, 0, 0, 1920, 60, L2()), { layer: 2, op: OP.OPACITY, opacity: 128, tint: [255, 64, 64] },
      { layer: 2, op: OP.SHOW, visible: false },
      define(3, 3, 64, 64, 900, 500), image(3, 0, 0, 64, 64, L3()), { layer: 3, op: OP.OFFSET, dx: 100, dy: -50 }] },
    { t: 2.5, records: [{ layer: 2, op: OP.SHOW, visible: true }, { layer: 2, op: OP.OPACITY, opacity: 255, tint: [255, 255, 255] }] },
  ];
}
// The composite expected at a time, at a few points: [[x, y, [r, g, b] over black]].
export function expectedAt(t) {
  const out = [];
  const tint = t < 2.5;
  // layer 2 (white, opacity 128 tinted (255, 64, 64) until 2.5; hidden 1.5..2.5)
  const strip = t >= 1.5 && t < 2.5 ? [0, 0, 0] : tint ? [128, 32, 32] : [255, 255, 255];
  out.push([10, 10, strip]);
  // layer 1: left half red, yellow from 1.0; right half blue at alpha 128
  out.push([150, 850, t < 1 ? [255, 0, 0] : [255, 255, 0]]);
  out.push([350, 850, [0, 0, 128]]);
  // layer 3: at (900, 500), moved to (1000, 450) from 0.5; its middle green, its border clear
  const [x3, y3] = t < 0.5 ? [900, 500] : [1000, 450];
  out.push([x3 + 32, y3 + 32, [0, 255, 0]]);
  out.push([x3 + 2, y3 + 2, [0, 0, 0]]);
  if (t >= 0.5) out.push([900 + 32, 500 + 32, [0, 0, 0]]);
  return out;
}

// The JSON track's header and readings.
export const HEADER = {
  format: 'fpvos.recording', version: 1, build: 'fpvOS 2026.12.beta1-7-gabc1234', started: '2026-12-14T17:00:00.000Z', clock_valid: true,
  receiver: { board: 'ascent-vrx' }, settings: 'format: 1\nbf_osd: 1\nhud_style: canopy\n',
  hud: { style: 'canopy', layout: 'default', bf_osd: 1, dynamic: 1, scale: 100, theme: 'dark' },
  air: { model: 'Ascent Lite', sensor: 'IMX415', readout_us: 15230, exposure_us: 8000, modes: '1080p60', radiofw: '1.4.2', run: 7, camera_angle: 180 },
  imu: { source: 'camera', rate_hz: 1000, axes: 'camera: x right, y down, z forward (OpenCV)', camera_angle: 180, bias_rad_s: [0.001, -0.002, 0.0005] },
  tracks: { video: 1, gpmf: 2, overlay: 3, meta: 4 },
};
export function readingsScript() {
  const out = [];
  for (let i = 1; i < 30; i++) {
    const r = { 'flight.alt_m': i, 'link.rssi_dbm': -60 - (i % 5) };
    if (i % 10 === 0) r.text = { clock: `17:00:0${i / 10}` };
    if (i === 15) r.msp = [[1500000, 102, '0a0b0c']];
    out.push({ t: i / 10, data: r });
  }
  return out;
}

// The gyro: 1 kHz, gyro x = sin(2 pi t) rad/s, z = 0.5 rad/s; accel 1 g down (-y).
export const GYRO_SCAL = 939, ACCL_SCAL = 104;
export function gpmfSamples(seconds = 3) {
  const out = [];
  let tsmp = 0;
  for (let s = 0; s < seconds; s++) {
    const g = [], a = [];
    for (let j = 0; j < 1000; j++) {
      const t = s + j / 1000 + 0.0005;
      g.push(Math.round(Math.sin(2 * Math.PI * t) * GYRO_SCAL), 0, Math.round(0.5 * GYRO_SCAL));
      a.push(0, Math.round(-9.80665 * ACCL_SCAL), 0);
    }
    tsmp += 1000;
    const st = (key, name, unit, scal, rows) => ({ key, name, unit, scal: [scal], axes: 3, stmp: s * 1e6 + 500, tsmp, rows });
    out.push(writeSample({ id: 1, name: 'fpvOS kestrel-air' }, [
      st('GYRO', 'Gyroscope (x right, y down, z forward)', 'rad/s', GYRO_SCAL, g),
      st('ACCL', 'Accelerometer (x right, y down, z forward)', 'm/s²', ACCL_SCAL, a)]));
  }
  return out;
}

// The unified file's bytes, from the H.265 sample's bytes.
export async function makeUnified(videoBytes, { overlay = true, gpmf = true, meta = true } = {}) {
  const src = new Blob([videoBytes]);
  const rec = await readRecording(src);
  const sink = memorySink();
  const mux = new Mp4Writer(sink, { width: rec.width, height: rec.height, codec: rec.codec, timescale: TS });
  for (let i = 0; i < rec.count; i++) {
    const s = rec.samples[i];
    await mux.add(new Uint8Array(await src.slice(s.offset, s.offset + s.size).arrayBuffer()), sampleTicks90k(rec, i), s.key, i ? null : rec.description);
  }
  const total = rec.samples.reduce((a, _, i) => a + sampleTicks90k(rec, i), 0);
  const durations = (times) => times.map((t, k) => (k + 1 < times.length ? times[k + 1] : total) - t);
  if (gpmf) {
    const t = mux.addDataTrack({ handlerName: 'fpvOS GPMF', stsd: stsdOf(gpmdEntry()), timescale: TS });
    for (const b of gpmfSamples(Math.round(total / TS))) await mux.addDataSample(t, b, TS);
  }
  if (overlay) {
    const t = mux.addDataTrack({ handlerName: 'fpvOS overlay', stsd: stsdOf(mettEntry('application/vnd.fpvos.overlay')), timescale: TS });
    const script = overlayScript(), times = script.map((x) => Math.round(x.t * TS));
    const d = durations(times);
    for (let k = 0; k < script.length; k++) await mux.addDataSample(t, await encodeOverlaySample(script[k].records, { sync: !!script[k].sync }), d[k]);
  }
  if (meta) {
    const t = mux.addDataTrack({ handlerName: 'fpvOS meta', stsd: stsdOf(mettEntry('application/vnd.fpvos.meta+json')), timescale: TS });
    const list = [{ t: 0, data: HEADER }, ...readingsScript()], times = list.map((x) => Math.round(x.t * TS));
    const d = durations(times);
    for (let k = 0; k < list.length; k++) await mux.addDataSample(t, new TextEncoder().encode(JSON.stringify(list[k].data)), d[k]);
  }
  await mux.finish();
  return new Uint8Array(await sink.blob().arrayBuffer());
}

if (typeof process !== 'undefined' && import.meta.url === `file://${process.argv[1]}`) {
  const { readFile, writeFile } = await import('node:fs/promises');
  const dir = new URL('./fixtures/export/', import.meta.url);
  const bytes = await makeUnified(await readFile(new URL('fpvOS_20261214_143000.mp4', dir)));
  await writeFile(new URL(UNIFIED, dir), bytes);
  console.log(`${UNIFIED}: ${bytes.length} bytes`);
}

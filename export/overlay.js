// The unified recording's HUD overlay track (application/vnd.fpvos.overlay,
// docs-notes/kestrel-mp4-format.md "Track 3"): the HUD as the pilot saw it,
// as pixel layers, composited here with no HUD logic. A sample is one
// frame's changes, little-endian:
//
//   u8 version (1), u8 flags (1: sync, every layer's define and full image),
//   u16 count, then count records: u8 layer id, u8 op, the op's payload:
//     1 define   u8 z, u8 blend (0: straight-alpha over), u16 w, h, x, y
//     2 image    u16 n, n x {u16 x, y, w, h, u32 len, deflate(ARGB8888 rows)}
//     3 offset   i16 dx, dy
//     4 opacity  u8 opacity, u8 r, g, b (255, 255, 255: no tint)
//     5 show     u8 visible
//
// Read as: ARGB8888 is a little-endian 32-bit 0xAARRGGBB (LVGL's
// lv_color32_t: bytes B, G, R, A), straight alpha; deflate is zlib (RFC 1950,
// DecompressionStream('deflate')); a layer is placed at (x + dx, y + dy) on
// the video; a sync sample drops the layers it does not define; a define
// (re)creates its layer: transparent, offset 0, opacity 255, no tint,
// visible (so a sync sample repeats offset, opacity and show where they are
// not those). As the receiver's writer (kestrel-gnd dvr/overlay_track.hpp)
// has it, with LVGL's rules where a canvas allows: the tint rounded
// ((c * t + 127) / 255), a layer at opacity 2 or less not drawn.

import { readSample } from './mp4-demux.js';

export const OP = { DEFINE: 1, IMAGE: 2, OFFSET: 3, OPACITY: 4, SHOW: 5 };
export const FLAG_SYNC = 1;

async function inflate(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}
async function deflate(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

// A sample's records, payloads parsed (images still deflated):
// {version, sync, records: [{layer, op, ...}], end (bytes used)}.
export function parseOverlaySample(b) {
  if (b.length < 4) throw new Error('Overlay sample too short');
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const version = b[0];
  if (version !== 1) throw new Error(`Unsupported overlay sample version ${version}`);
  const sync = !!(b[1] & FLAG_SYNC), count = v.getUint16(2, true);
  const records = [];
  let at = 4;
  const need = (n) => { if (at + n > b.length) throw new Error('Overlay sample truncated'); };
  for (let k = 0; k < count; k++) {
    need(2);
    const layer = b[at], op = b[at + 1];
    at += 2;
    if (op === OP.DEFINE) {
      need(10);
      records.push({ layer, op, z: b[at], blend: b[at + 1], w: v.getUint16(at + 2, true), h: v.getUint16(at + 4, true),
        x: v.getUint16(at + 6, true), y: v.getUint16(at + 8, true) });
      at += 10;
    } else if (op === OP.IMAGE) {
      need(2);
      const n = v.getUint16(at, true);
      at += 2;
      const rects = [];
      for (let i = 0; i < n; i++) {
        need(12);
        const r = { x: v.getUint16(at, true), y: v.getUint16(at + 2, true), w: v.getUint16(at + 4, true), h: v.getUint16(at + 6, true) };
        const len = v.getUint32(at + 8, true);
        at += 12;
        need(len);
        r.data = b.subarray(at, at + len);
        at += len;
        rects.push(r);
      }
      records.push({ layer, op, rects });
    } else if (op === OP.OFFSET) {
      need(4);
      records.push({ layer, op, dx: v.getInt16(at, true), dy: v.getInt16(at + 2, true) });
      at += 4;
    } else if (op === OP.OPACITY) {
      need(4);
      records.push({ layer, op, opacity: b[at], tint: [b[at + 1], b[at + 2], b[at + 3]] });
      at += 4;
    } else if (op === OP.SHOW) {
      need(1);
      records.push({ layer, op, visible: !!b[at] });
      at += 1;
    } else {
      // records carry no length: one not known stops the sample
      throw new Error(`Unknown overlay op ${op} (layer ${layer})`);
    }
  }
  return { version, sync, records, end: at };
}

// Records (as parseOverlaySample gives them, images as {x, y, w, h, argb}
// raw rows or data already deflated) into a sample's bytes.
export async function encodeOverlaySample(records, { sync = false } = {}) {
  const parts = [];
  const u16 = (n) => [n & 255, (n >> 8) & 255];
  const i16 = (n) => u16(n & 0xffff);
  for (const r of records) {
    const head = [r.layer, r.op];
    if (r.op === OP.DEFINE) parts.push(Uint8Array.from([...head, r.z, r.blend ?? 0, ...u16(r.w), ...u16(r.h), ...u16(r.x), ...u16(r.y)]));
    else if (r.op === OP.IMAGE) {
      parts.push(Uint8Array.from([...head, ...u16(r.rects.length)]));
      for (const q of r.rects) {
        const data = q.data ?? await deflate(q.argb);
        const len = data.length;
        parts.push(Uint8Array.from([...u16(q.x), ...u16(q.y), ...u16(q.w), ...u16(q.h), len & 255, (len >> 8) & 255, (len >> 16) & 255, (len >>> 24) & 255]), data);
      }
    } else if (r.op === OP.OFFSET) parts.push(Uint8Array.from([...head, ...i16(r.dx), ...i16(r.dy)]));
    else if (r.op === OP.OPACITY) parts.push(Uint8Array.from([...head, r.opacity, ...(r.tint ?? [255, 255, 255])]));
    else if (r.op === OP.SHOW) parts.push(Uint8Array.from([...head, r.visible ? 1 : 0]));
    else throw new Error(`Unknown overlay op ${r.op}`);
  }
  if (records.length > 0xffff) throw new Error('Too many overlay records for one sample');
  const body = new Uint8Array(4 + parts.reduce((a, p) => a + p.length, 0));
  body.set([1, sync ? FLAG_SYNC : 0, ...u16(records.length)]);
  let at = 4;
  for (const p of parts) { body.set(p, at); at += p.length; }
  return body;
}

// Samples joined into one (their records in order), flagged sync: for a cut
// copy's first sample, from the sync sample before the cut to the one at it.
export function joinOverlaySamples(samples) {
  const parsed = samples.map((s) => ({ s, p: parseOverlaySample(s) }));
  const count = parsed.reduce((a, x) => a + x.p.records.length, 0);
  if (count > 0xffff) throw new Error('Too many overlay records to join');
  const body = new Uint8Array(4 + parsed.reduce((a, x) => a + x.p.end - 4, 0));
  body.set([1, FLAG_SYNC, count & 255, count >> 8]);
  let at = 4;
  for (const { s, p } of parsed) { body.set(s.subarray(4, p.end), at); at += p.end - 4; }
  return body;
}

// The layers' state: apply() samples in order, draw() them onto a canvas,
// composite() them onto RGBA pixels (no canvas: the tests, a check).
export class OverlayState {
  constructor() { this.layers = new Map(); this.version = 0; }
  reset() { this.layers.clear(); this.version++; }
  async apply(bytes) {
    const p = parseOverlaySample(bytes);
    if (p.sync) {
      const defined = new Set(p.records.filter((r) => r.op === OP.DEFINE).map((r) => r.layer));
      for (const id of [...this.layers.keys()]) if (!defined.has(id)) this.layers.delete(id);
    }
    for (const r of p.records) {
      let L = this.layers.get(r.layer);
      if (r.op === OP.DEFINE) {
        // (re)created: its canvas kept when the size is the same
        const canvas = L && L.w === r.w && L.h === r.h ? L.canvas : null;
        L = { id: r.layer, z: r.z, blend: r.blend, x: r.x, y: r.y, w: r.w, h: r.h, dx: 0, dy: 0, opacity: 255, tint: [255, 255, 255],
          visible: true, px: new Uint8ClampedArray(r.w * r.h * 4), canvas, dirty: true };
        this.layers.set(r.layer, L);
        continue;
      }
      if (!L) continue;   // a change to a layer not defined (a sample lost): passed over
      if (r.op === OP.IMAGE) {
        for (const q of r.rects) await this.#blit(L, q);
        L.dirty = true;
      } else if (r.op === OP.OFFSET) { L.dx = r.dx; L.dy = r.dy; }
      else if (r.op === OP.OPACITY) {
        if (r.tint.some((c, i) => c !== L.tint[i])) L.dirty = true;
        L.opacity = r.opacity; L.tint = r.tint;
      } else if (r.op === OP.SHOW) L.visible = r.visible;
    }
    this.version++;
    return p;
  }
  async #blit(L, q) {
    const rows = await inflate(q.data);
    if (rows.length !== q.w * q.h * 4) throw new Error(`Overlay image of layer ${L.id}: ${rows.length} bytes for ${q.w}x${q.h}`);
    // ARGB8888 little-endian (B, G, R, A) to RGBA, clipped to the layer
    for (let y = 0; y < q.h; y++) {
      const ly = q.y + y;
      if (ly >= L.h) break;
      for (let x = 0; x < q.w; x++) {
        const lx = q.x + x;
        if (lx >= L.w) break;
        const s = (y * q.w + x) * 4, d = (ly * L.w + lx) * 4;
        L.px[d] = rows[s + 2]; L.px[d + 1] = rows[s + 1]; L.px[d + 2] = rows[s]; L.px[d + 3] = rows[s + 3];
      }
    }
  }
  // Visible layers, bottom first (z, then id).
  ordered() {
    return [...this.layers.values()].filter((L) => L.visible && L.opacity > 2 && L.w && L.h).sort((a, b) => a.z - b.z || a.id - b.id);
  }
  // A layer's pixels with its tint multiplied in.
  static pixels(L) {
    if (L.tint.every((c) => c === 255)) return L.px;
    const out = new Uint8ClampedArray(L.px);
    for (let i = 0; i < out.length; i += 4) {
      for (let c = 0; c < 3; c++) out[i + c] = Math.floor((out[i + c] * L.tint[c] + 127) / 255);
    }
    return out;
  }
  // Onto a 2D context (the video already drawn, or a clear overlay canvas).
  draw(ctx) {
    const make = (w, h) => (typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(w, h)
      : Object.assign(document.createElement('canvas'), { width: w, height: h }));
    for (const L of this.ordered()) {
      if (!L.canvas || L.dirty) {
        L.canvas ??= make(L.w, L.h);
        L.canvas.getContext('2d').putImageData(new ImageData(OverlayState.pixels(L), L.w, L.h), 0, 0);
        L.dirty = false;
      }
      ctx.save();
      ctx.globalAlpha = L.opacity / 255;
      ctx.globalCompositeOperation = 'source-over';
      ctx.drawImage(L.canvas, L.x + L.dx, L.y + L.dy);
      ctx.restore();
    }
  }
  // Onto RGBA pixels W x H (straight alpha, source-over), as draw() does.
  composite(dst, W, H) {
    for (const L of this.ordered()) {
      const px = OverlayState.pixels(L), op = L.opacity / 255;
      const ox = L.x + L.dx, oy = L.y + L.dy;
      for (let y = Math.max(0, -oy); y < L.h && oy + y < H; y++) {
        for (let x = Math.max(0, -ox); x < L.w && ox + x < W; x++) {
          const s = (y * L.w + x) * 4, d = ((oy + y) * W + ox + x) * 4;
          const sa = px[s + 3] / 255 * op;
          if (!sa) continue;
          const da = dst[d + 3] / 255, oa = sa + da * (1 - sa);
          for (let c = 0; c < 3; c++) dst[d + c] = Math.round((px[s + c] * sa + dst[d + c] * da * (1 - sa)) / oa);
          dst[d + 3] = Math.round(oa * 255);
        }
      }
    }
    return dst;
  }
}

// The track read for any time: at(us) brings the state to the last sample at
// or before us, going on from where it is when that is nearer than the
// sync sample before it, else from that sync sample.
export class OverlayReader {
  constructor(blob, track) {
    this.blob = blob;
    this.track = track;
    this.state = new OverlayState();
    this.at_ = -1;            // the last sample applied
    this.flags = new Uint8Array(track.samples.length);   // 0 unknown, 1 not sync, 2 sync
    this.error = '';
  }
  // The last sample starting at or before ticks, or -1.
  index(ticks) {
    const s = this.track.samples;
    let lo = 0, hi = s.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (s[m].dts <= ticks) lo = m + 1; else hi = m; }
    return lo - 1;
  }
  async isSync(i) {
    if (!this.flags[i]) {
      const s = this.track.samples[i];
      if (this.track.hasSync) this.flags[i] = s.key ? 2 : 1;
      else {
        const head = s.size >= 2 ? new Uint8Array(await this.blob.slice(s.offset, s.offset + 2).arrayBuffer()) : [0, 0];
        this.flags[i] = head[0] === 1 && (head[1] & FLAG_SYNC) ? 2 : 1;
      }
    }
    return this.flags[i] === 2;
  }
  async at(us) {
    const target = this.index(Math.floor(us * this.track.timescale / 1e6));
    if (target === this.at_) return this.state;
    if (target < 0) { this.state.reset(); this.at_ = -1; return this.state; }
    // the sync sample at or before target (not looking past where it is)
    let sync = target;
    const floor = target > this.at_ ? this.at_ + 1 : 0;
    while (sync > floor && !await this.isSync(sync)) sync--;
    let from;
    if (target > this.at_ && (sync === floor && !await this.isSync(sync))) from = this.at_ + 1;
    else { from = sync; this.state.reset(); }
    for (let i = from; i <= target; i++) {
      const s = this.track.samples[i];
      if (!s.size) continue;
      try { await this.state.apply(await readSample(this.blob, this.track, i)); } catch (e) { this.error ||= e.message; }
    }
    this.at_ = target;
    return this.state;
  }
}

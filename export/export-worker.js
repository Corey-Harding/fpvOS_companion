// The export, off the page's thread: the receiver's HUD renderer, WebCodecs
// (or the software H.265 decoder, hevc.js) and the muxer, writing to a file
// the page picked (or into memory).
import { Hud } from './hud.js';
import { SoftHevc } from './hevc.js';
import { exportRecording } from './pipeline.js';
import { fileSink, memorySink } from './mp4-mux.js';

const fetchAsset = async (f) => {
  const r = await fetch(new URL(`./hud/${f}`, import.meta.url));
  if (!r.ok) throw new Error(`Cannot load the HUD's ${f} (${r.status})`);
  return new Uint8Array(await r.arrayBuffer());
};
let hud = null;
let soft = null;
const software = async () => (soft ??= await SoftHevc.load(async () => {
  const r = await fetch(new URL('./hevc/hevc-dec.wasm', import.meta.url));
  if (!r.ok) throw new Error(`Cannot load the software H.265 decoder (${r.status})`);
  return new Uint8Array(await r.arrayBuffer());
}));
let abort = null;

self.onmessage = async ({ data }) => {
  if (data.type === 'cancel') { abort?.abort(); return; }
  if (data.type !== 'export') return;
  abort = new AbortController();
  let writable = null;
  try {
    // the receiver's renderer only for a recording from before the overlay track
    if (data.withHud !== false && data.hudSource !== 'overlay') hud = hud || await Hud.load(fetchAsset);
    let sink;
    if (data.handle) {
      writable = await data.handle.createWritable();
      sink = fileSink(writable);
    } else sink = memorySink();
    let last = 0;
    const result = await exportRecording({
      video: data.video, telemetry: data.telemetry, hud, sink, codec: data.codec, encoder: data.encoder,
      settings: data.settings, signal: abort.signal, withHud: data.withHud !== false,
      startUs: data.startUs ?? 0, endUs: data.endUs ?? Infinity,
      software, decode: data.decode || 'auto',
      onDecoder: (kind, why) => self.postMessage({ type: 'decoder', id: data.id, kind, why }),
      onProgress: (fraction, picture, of) => {
        const now = Date.now();
        if (now - last > 150 || picture === of) { last = now; self.postMessage({ type: 'progress', id: data.id, fraction, picture, of }); }
      },
    });
    writable = null;
    self.postMessage({ type: 'done', ...result, id: data.id, blob: data.handle ? null : sink.blob() });
  } catch (e) {
    if (writable) { try { await writable.abort(); } catch { /* gone */ } }
    self.postMessage({ type: 'error', id: data.id, message: e?.message || String(e) });
  }
};

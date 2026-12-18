// The receiver's DVR card over its USB network: kestrel-gnd's web server
// (web/webstream.cpp) on a receiver whose USB is also a network adapter (the
// Ascent VRX Pro: CDC-NCM beside the serial port, the receiver at
// 192.168.3.1, fpvOS S30usbgadget). Some 14 MB/s where the serial link gives
// 0.6, and nothing lost.
//
//   GET /api/recordings -> {card?, free?, total?, "recordings": [{name, size,
//                           mtime, duration, recording, playable, telemetry?}]}
//   GET /dvr/<name>      (Range) a recording, or its .mp4.telemetry.jsonl
//   DELETE /dvr/<name>   a recording, with its thumbnail and HUD data
//                        (200; 409 while it is being written; 404)
//   GET /thumb/<name>    its thumbnail (JPEG; 202 + Retry-After while the
//                        receiver makes it)
//
// The page is on another origin (localhost, GitHub Pages): kestrel-gnd allows
// the Companion's origins (CORS).
//
// What the VRX Pro does (kestrel-gnd b02e3a57, from a Mac): the first request
// after an idle spell takes 3 to 9 s, the next ones a few ms; about a third of
// the reads have their last few KB come 10 to 25 s late. So the list waits
// long for its answer, and a read is ended only when nothing has come for a
// while, then asked again from the byte it got to.
//
// Reads are scheduled per receiver (Lanes): at most LANES requests at once,
// as many as a browser opens to one host (Chrome and WebKit: six over
// HTTP/1.1; a seventh would wait inside the browser, unseen, its stall timer
// running). A copy takes all but one of them (COPY_LANES), so what the
// editor asks while a copy runs (the index, a picture to show) never waits
// behind it: 'now' reads go before 'copy' reads. Measured from a Mac on a P1
// Nano VRX (kestrel-gnd's sender thread, 2026-12-18): see copies.js.
//
// No browser-only APIs: the page and the Node tests share it.

export const DEFAULT_HOST = 'http://192.168.3.1';
export const LIST_TIMEOUT_MS = 20000;
export const PIECE = 4 << 20;          // bytes a request asks for at most
export const LANES = 6;                // requests at once, a receiver
export const COPY_LANES = LANES - 1;   // of them, a copy's
const STALL_MS = 5000;                 // nothing came for this long: asked again
// The VRX Pro's USB network goes silent now and then, both ways, for a
// moment or for 15 s and more, with nothing in either side's log (a fault of
// its NCM link with macOS): a request then fails at once ("Failed to fetch")
// or stalls. So a read asks again, waiting longer each time (WAIT_MS doubling
// up to WAIT_MAX_MS), and gives up only once GIVE_UP_MS have passed with no
// byte coming.
const GIVE_UP_MS = 90000;
const WAIT_MS = 250, WAIT_MAX_MS = 4000;
const pause = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done);
});

// A receiver's requests, LANES at once: a turn is waited for (in order,
// 'now' before 'copy'), the request made, then the turn handed back.
// take(priority, signal) -> release(); a copy holds at most COPY_LANES.
export class Lanes {
  constructor(lanes = LANES, copyLanes = COPY_LANES) {
    this.lanes = lanes;
    this.copyLanes = Math.max(1, Math.min(lanes, copyLanes));
    this.busy = 0;
    this.copying = 0;
    this.waiting = { now: [], copy: [] };
  }
  take(priority = 'now', signal = null) {
    return new Promise((resolve, reject) => {
      const w = { priority, resolve, reject, signal };
      if (signal) {
        if (signal.aborted) { reject(new Error('Copy canceled')); return; }
        w.onAbort = () => {
          const q = this.waiting[priority], i = q.indexOf(w);
          if (i >= 0) { q.splice(i, 1); reject(new Error('Copy canceled')); }
        };
        signal.addEventListener('abort', w.onAbort);
      }
      this.waiting[priority === 'copy' ? 'copy' : 'now'].push(w);
      this.#next();
    });
  }
  #next() {
    while (this.busy < this.lanes) {
      let w = this.waiting.now.shift();
      if (!w && this.copying < this.copyLanes) w = this.waiting.copy.shift();
      if (!w) return;
      w.signal?.removeEventListener('abort', w.onAbort);
      const copy = w.priority === 'copy';
      this.busy++;
      if (copy) this.copying++;
      let done = false;
      w.resolve(() => {
        if (done) return;
        done = true;
        this.busy--;
        if (copy) this.copying--;
        this.#next();
      });
    }
  }
}
const lanesByHost = new Map();
export const lanesFor = (host) => {
  if (!lanesByHost.has(host)) lanesByHost.set(host, new Lanes());
  return lanesByHost.get(host);
};

async function get(url, { headers = {}, timeoutMs = LIST_TIMEOUT_MS, method = 'GET' } = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    return await fetch(url, { headers, method, signal: ctl.signal, cache: 'no-store', credentials: 'omit' });
  } finally {
    clearTimeout(t);
  }
}

// The card's recordings and their HUD data, or null when the receiver's web
// server is not there or does not let this page read it:
//   files: [{name, size, mtime}], the recordings and HUD data to read;
//   recordings: [{name, size, mtime, duration, recording, telemetry}], all of
//     them, the one being written included;
//   card: false when the receiver has no card in it (kestrel-gnd a4efa991);
//   free, total: the card's space in bytes, where kestrel-gnd says.
export async function listHttp(host = DEFAULT_HOST, { timeoutMs = LIST_TIMEOUT_MS } = {}) {
  let j;
  try {
    const r = await get(`${host}/api/recordings`, { timeoutMs });
    if (!r.ok) return null;
    j = await r.json();
  } catch { return null; }   // unreachable, refused by CORS, not kestrel-gnd
  if (!Array.isArray(j?.recordings)) return null;
  const files = [], recordings = [];
  for (const rec of j.recordings) {
    if (typeof rec?.name !== 'string' || !/\.mp4$/.test(rec.name) || !Number.isFinite(rec.size)) continue;
    const entry = { name: rec.name, size: rec.size, mtime: rec.mtime || 0, duration: Number(rec.duration) || 0,
      recording: !!rec.recording, telemetry: 0 };
    recordings.push(entry);
    if (rec.recording) continue;   // being written: no index yet
    files.push({ name: rec.name, size: rec.size, mtime: rec.mtime || 0 });
    const sidecar = `${rec.name}.telemetry.jsonl`;
    if (Number.isFinite(rec.telemetry) && rec.telemetry > 0) entry.telemetry = rec.telemetry;
    else if (rec.telemetry === undefined) {
      // an older kestrel-gnd that does not say: asked
      entry.telemetry = await headSize(`${host}/dvr/${encodeURIComponent(sidecar)}`);
    }
    if (entry.telemetry > 0) files.push({ name: sidecar, size: entry.telemetry, mtime: rec.mtime || 0 });
  }
  const space = (v) => (Number.isFinite(v) && v >= 0 ? v : null);
  const card = j.card !== false;
  return { files, recordings, host, card, free: card ? space(j.free) : null, total: card ? space(j.total) : null };
}
// A recording deleted from the card, with its thumbnail and HUD data
// (kestrel-gnd removes them with it). Throws, saying why, when it is not.
export async function deleteHttp(host, name) {
  let r;
  try {
    r = await get(`${host}/dvr/${encodeURIComponent(name)}`, { method: 'DELETE' });
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? 'the receiver did not answer' : 'the receiver could not be reached, or does not allow deleting from this page');
  }
  if (r.ok) return;
  if (r.status === 409) throw new Error('it is being recorded');
  if (r.status === 404) throw new Error('it is not on the card any more');
  const why = (await r.text().catch(() => '')).trim();
  throw new Error(`the receiver answered ${r.status}${why ? ` (${why})` : ''}`);
}

// Where a recording's thumbnail is (an <img> needs no CORS).
export const thumbUrl = (host, name) => `${host}/thumb/${encodeURIComponent(name)}`;

async function headSize(url) {
  try {
    const r = await get(url, { method: 'HEAD', timeoutMs: LIST_TIMEOUT_MS });
    return r.ok ? Number(r.headers.get('content-length')) || 0 : 0;
  } catch { return 0; }
}

// One file on the card, read like a Blob (size, slice(a, b).arrayBuffer(),
// what mp4-demux.js and telemetry.js use: 'now' reads) and by
// read(offset, length, {priority}) (a copy's: 'copy').
export class HttpFile {
  constructor(host, { name, size, mtime = 0 }) {
    this.host = host;
    this.name = name;
    this.size = size;
    this.lastModified = mtime * 1000;
    this.url = `${host}/dvr/${encodeURIComponent(name)}`;
    this.stallMs = STALL_MS;
    this.giveUpMs = GIVE_UP_MS;
    this.waitMs = WAIT_MS;
    this.piece = PIECE;
    this.lanes = lanesFor(host);
    this.log = null;   // (message) for a read asked again
  }
  async read(offset, length, { signal = null, priority = 'now' } = {}) {
    const end = Math.min(this.size, offset + length);
    const out = new Uint8Array(Math.max(0, end - offset));
    let at = 0, since = Date.now(), wait = this.waitMs;
    while (at < out.length) {
      if (signal?.aborted) throw new Error('Copy canceled');
      const from = at;
      let why;
      try {
        at = await this.#piece(out, offset, at, Math.min(out.length, at + this.piece), signal, priority);
      } catch (e) {
        if (/being recorded|answered 4\d\d|canceled/.test(e.message)) throw new Error(`${this.name} not read over the USB network: ${e.message}`);
        why = e.message;
      }
      if (at > from) { since = Date.now(); wait = this.waitMs; continue; }
      if (Date.now() - since >= this.giveUpMs) {
        throw new Error(`${this.name} not read over the USB network: ${why || 'nothing came'}, for ${Math.round((Date.now() - since) / 1000)} s`);
      }
      this.log?.(`${this.name} at ${offset + at}: ${why || 'nothing came'}, asking again`);
      await pause(wait, signal);
      wait = Math.min(WAIT_MAX_MS, wait * 2);
    }
    return out;
  }
  // One request for out[at, stop): streamed into out; returns how far it got
  // (a request that stalls is dropped, keeping what came).
  // A turn of this receiver's lanes is waited for first: the stall timer
  // runs only once the request is made.
  async #piece(out, offset, at, stop, signal, priority) {
    const release = await this.lanes.take(priority, signal);
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    signal?.addEventListener('abort', onAbort);
    let timer;
    const stalled = () => { clearTimeout(timer); timer = setTimeout(() => ctl.abort(), this.stallMs); };
    try {
      stalled();
      const r = await fetch(this.url, { headers: { Range: `bytes=${offset + at}-${offset + stop - 1}` }, signal: ctl.signal,
        cache: 'no-store', credentials: 'omit' });
      if (r.status === 409) throw new Error(`${this.name} is being recorded`);
      if (r.status !== 206 && !(r.status === 200 && offset + at === 0 && offset + stop === this.size)) throw new Error(`the receiver answered ${r.status}`);
      const reader = r.body.getReader();
      try {
        for (;;) {
          stalled();
          const { done, value } = await reader.read();
          if (done) break;
          const n = Math.min(value.length, stop - at);
          out.set(value.subarray(0, n), at);
          at += n;
          if (at >= stop) break;
        }
      } catch (e) {
        if (signal?.aborted) throw new Error('Copy canceled');
        return at;   // stalled or cut: what came is kept
      } finally {
        reader.cancel().catch(() => {});
      }
      return at;
    } catch (e) {
      if (signal?.aborted) throw new Error('Copy canceled');
      if (e.name === 'AbortError') throw new Error(`nothing came for ${Math.round(this.stallMs / 1000)} s`);
      throw e;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      release();
    }
  }
  slice(start = 0, end = this.size) {
    const a = Math.max(0, Math.min(start, this.size)), b = Math.max(a, Math.min(end, this.size));
    return { size: b - a, arrayBuffer: async () => (await this.read(a, b - a)).buffer };
  }
}

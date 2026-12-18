// The DVR preview played in software (soft-preview-worker.js): the
// recording's pictures drawn on a canvas in place of the <video> the browser
// could not play, with the same few calls the editor uses on the video
// (currentTime, paused, play, pause, seek) and onFrame(us) for the HUD.
// Pictures come as fast as the decoder makes them: played in time when it
// keeps up, else as they come (slower than real time), never skipped
// mid-decode.
import { portFile } from './port-file.js';

export class SoftPlayer {
  constructor(canvas, { onFrame = () => {}, onState = () => {}, onError = () => {} } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.onFrame = onFrame;
    this.onState = onState;
    this.onError = onError;
    this.worker = new Worker(new URL('./soft-preview-worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = ({ data }) => this.#message(data);
    this.worker.onerror = (e) => this.onError(e.message || 'the software decoder stopped');
    this.gen = 0;
    this.us = 0;              // the time of the picture shown
    this.paused = true;
    this.queue = [];          // frames waiting for their time, while playing
    this.clock = null;        // {wall, us}: when playing started, and from where
    this.shown = 0;           // pictures shown while playing (for the rate)
    this.since = 0;
    this.fps = 0;
    this.durationUs = 0;
    this.endUs = Infinity;    // playing stops here (the trim's end)
    this.ready = new Promise((ok, no) => { this.readyOk = ok; this.readyNo = no; });
    this.raf = 0;
  }
  // file: a Blob, or a Blob-like the page reads for the worker (a recording
  // still on the receiver: port-file.js).
  open(file) {
    if (typeof Blob !== 'undefined' && file instanceof Blob) this.worker.postMessage({ type: 'open', file });
    else {
      const f = portFile(file);
      this.worker.postMessage({ type: 'open', file: f }, [f.port]);
    }
    return this.ready;
  }
  get currentTime() { return this.us / 1e6; }
  seek(seconds) {
    this.us = Math.max(0, Math.min(this.durationUs, Math.round(seconds * 1e6)));
    this.#drop();
    this.worker.postMessage({ type: this.paused ? 'show' : 'play', us: this.us, gen: ++this.gen });
    if (!this.paused) this.clock = null;
  }
  play() {
    if (!this.paused) return;
    this.paused = false;
    this.#drop();
    this.clock = null;
    this.shown = 0; this.since = performance.now();
    this.worker.postMessage({ type: 'play', us: this.us, gen: ++this.gen });
    this.#tick();
    this.onState();
  }
  pause() {
    if (this.paused) return;
    this.paused = true;
    this.worker.postMessage({ type: 'pause' });
    this.gen++;
    this.#drop();
    cancelAnimationFrame(this.raf);
    this.onState();
  }
  destroy() {
    this.paused = true;
    cancelAnimationFrame(this.raf);
    this.#drop();
    this.worker.terminate();
  }
  #drop() {
    for (const f of this.queue) { f.frame.close(); this.worker.postMessage({ type: 'took' }); }
    this.queue = [];
  }
  #message(data) {
    if (data.type === 'ready') { this.durationUs = data.durationUs; this.readyOk(data); return; }
    if (data.type === 'error') { this.readyNo(new Error(data.message)); this.onError(data.message); return; }
    if (data.type === 'end') { if (data.gen === this.gen) { this.endAt = true; } return; }
    if (data.type !== 'frame') return;
    if (data.gen !== this.gen) { data.frame.close(); this.worker.postMessage({ type: 'took' }); return; }
    if (this.paused) { this.#show(data.frame, data.us); return; }
    this.queue.push({ frame: data.frame, us: data.us });
  }
  #show(frame, us) {
    this.ctx.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
    frame.close();
    this.worker.postMessage({ type: 'took' });
    this.us = us;
    this.drawn = (this.drawn || 0) + 1;
    this.onFrame(us);
    if (this.paused) this.onState();
  }
  #tick() {
    if (this.paused) return;
    this.raf = requestAnimationFrame(() => this.#tick());
    if (!this.queue.length) {
      // the decoder behind: the clock waits for it
      if (this.clock && this.endAt) { this.endAt = false; this.pause(); }
      else if (this.clock) this.clock = null;
      return;
    }
    const now = performance.now();
    this.clock ??= { wall: now, us: this.queue[0].us };
    const due = this.clock.us + (now - this.clock.wall) * 1000;
    // the latest picture due; the ones before it are dropped
    let pick = null;
    while (this.queue.length && this.queue[0].us <= due) {
      if (pick) { pick.frame.close(); this.worker.postMessage({ type: 'took' }); }
      pick = this.queue.shift();
    }
    if (!pick) return;
    if (pick.us >= this.endUs) {
      pick.frame.close();
      this.worker.postMessage({ type: 'took' });
      this.pause();
      this.seek(this.endUs / 1e6);
      return;
    }
    this.#show(pick.frame, pick.us);
    this.shown++;
    const t = (now - this.since) / 1000;
    if (t > 1) this.fps = this.shown / t;
    this.onState();
  }
}

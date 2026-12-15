// The timeline's filmstrip (export-view.js), as QuickTime's: a thumbnail of
// the recording at evenly spaced times. Taken by a hidden <video> where the
// browser decodes the recording; where it refuses (macOS and damaged H.265,
// a Chromium without H.265), by the software decoder in its own worker
// (soft-preview-worker.js), one picture at a time.
//
//   const stop = filmstrip(file, durationUs, count, (i, picture) => draw it);
//   stop();   // no more thumbnails (another recording, another width)
//
// Each picture handed over is good only during the call (a <video> or a
// VideoFrame closed after it). Thumbnail i is the picture at
// (i + 0.5) / count of the recording.
export function filmstrip(file, durationUs, count, onThumb) {
  let stopped = false;
  const times = Array.from({ length: count }, (_, i) => (i + 0.5) / count * durationUs);
  (async () => {
    let done = 0;
    try { done = await viaVideo(file, times, onThumb, () => stopped); } catch { /* refused: software for the rest */ }
    if (!stopped && done < count) await viaSoftware(file, times, done, onThumb, () => stopped).catch(() => {});
  })();
  return () => { stopped = true; };
}

// How many thumbnails were taken before the <video> gave up (or all).
async function viaVideo(file, times, onThumb, stopped) {
  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'auto';
  video.src = URL.createObjectURL(file);
  let done = 0;
  try {
    await event(video, 'loadeddata');
    for (; done < times.length; done++) {
      if (stopped()) return times.length;
      video.currentTime = times[done] / 1e6;
      await event(video, 'seeked');
      onThumb(done, video);
    }
    return done;
  } catch { return done; } finally {
    URL.revokeObjectURL(video.src);
    video.removeAttribute('src');
    video.load();
  }
}
function event(video, name) {
  return new Promise((ok, fail) => {
    const off = () => { video.removeEventListener(name, yes); video.removeEventListener('error', no); };
    const yes = () => { off(); ok(); };
    const no = () => { off(); fail(new Error(video.error?.message || 'the browser cannot decode it')); };
    video.addEventListener(name, yes);
    video.addEventListener('error', no);
  });
}

async function viaSoftware(file, times, from, onThumb, stopped) {
  const worker = new Worker(new URL('./soft-preview-worker.js', import.meta.url), { type: 'module' });
  let waiting = null;
  worker.onmessage = ({ data }) => waiting?.(data);
  const next = (want) => new Promise((ok, fail) => {
    waiting = (data) => {
      if (data.type === 'error') { waiting = null; fail(new Error(data.message)); return; }
      if (data.type === 'frame' && data.gen !== want) { data.frame.close(); worker.postMessage({ type: 'took' }); return; }
      if (data.type === (want ? 'frame' : 'ready')) { waiting = null; ok(data); }
    };
  });
  try {
    const ready = next(0);
    worker.postMessage({ type: 'open', file });
    await ready;
    for (let i = from; i < times.length && !stopped(); i++) {
      const got = next(i + 1);
      worker.postMessage({ type: 'show', us: times[i], gen: i + 1 });
      // a picture the decoder gave nothing for: that thumbnail stays empty
      const late = new Promise((ok) => setTimeout(() => ok(null), 15000));
      const data = await Promise.race([got, late]);
      if (!data) { waiting = null; continue; }
      const { frame } = data;
      try { if (!stopped()) onThumb(i, frame); } finally { frame.close(); worker.postMessage({ type: 'took' }); }
    }
  } finally { worker.terminate(); }
}

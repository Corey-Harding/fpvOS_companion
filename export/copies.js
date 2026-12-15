// A recording copied from the receiver to this computer, for the preview and
// the export (WebCodecs runs in a worker, and plays files, not URLs on the
// receiver): in the origin's private file system where there is one, else in
// memory. remote is read like receiver-http.js's HttpFile: name, size,
// lastModified, read(offset, length).

export async function copyToComputer(remote, { onProgress = () => {}, signal = null, chunk = 1 << 20, ahead = 4 } = {}) {
  let writable = null, handle = null;
  try {
    const root = await navigator.storage?.getDirectory?.();
    if (root) {
      const dir = await root.getDirectoryHandle('dvr-copies', { create: true });
      handle = await dir.getFileHandle(remote.name, { create: true });
      writable = await handle.createWritable();
    }
  } catch { writable = null; }
  const parts = [];
  // AHEAD reads in flight, written in order: one waiting out a pause of the
  // USB network (receiver-http.js) does not hold up the others.
  const starts = [];
  for (let at = 0; at < remote.size; at += chunk) starts.push(at);
  // One failing stops the others (a cancel too).
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  signal?.addEventListener('abort', stop);
  const read = (at) => remote.read(at, Math.min(chunk, remote.size - at), { signal: ctl.signal });
  const inFlight = starts.slice(0, ahead).map(read);
  inFlight.forEach((p) => p.catch(() => {}));   // awaited in order below
  try {
    for (let i = 0; i < starts.length; i++) {
      if (signal?.aborted) throw new Error('Copy canceled');
      const bytes = await inFlight[i];
      if (i + ahead < starts.length) { inFlight[i + ahead] = read(starts[i + ahead]); inFlight[i + ahead].catch(() => {}); }
      if (writable) await writable.write(bytes); else parts.push(bytes);
      inFlight[i] = null;
      onProgress(Math.min(remote.size, starts[i] + chunk), remote.size);
    }
    if (writable) { await writable.close(); writable = null; return await handle.getFile(); }
    return new File(parts, remote.name, { type: remote.name.endsWith('.mp4') ? 'video/mp4' : 'application/json',
      lastModified: remote.lastModified });
  } finally {
    stop();
    signal?.removeEventListener('abort', stop);
    if (writable) { try { await writable.abort(); } catch { /* gone */ } }
  }
}

// Copies kept from before (the private file system), removed but for keep.
export async function forgetCopies(keep = []) {
  try {
    const root = await navigator.storage?.getDirectory?.();
    const dir = root && await root.getDirectoryHandle('dvr-copies', { create: true });
    if (!dir) return;
    for await (const name of dir.keys()) if (!keep.includes(name)) await dir.removeEntry(name);
  } catch { /* nothing kept */ }
}

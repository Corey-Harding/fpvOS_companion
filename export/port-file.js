// A file a worker reads through the page: the page keeps the file (a
// recording still on the receiver, export/receiver-http.js's HttpFile, read
// by the page's own lanes) and answers the worker's reads over a
// MessagePort; the worker reads it like a Blob (size, slice(a, b)
// .arrayBuffer()), as mp4-demux.js and the preview worker do.
//
//   page:    worker.postMessage({ type: 'open', file: portFile(remote) }, [that.port])
//   worker:  const file = openPortFile(data.file)   // a Blob passes as it is
//
// No browser-only APIs beyond MessageChannel (Node has it too).

// {port, size, name, lastModified}: posted with port in the transfer list.
export function portFile(file) {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = async ({ data }) => {
    if (data?.type === 'close') { port1.close(); return; }
    const { id, start, end } = data;
    try {
      const buffer = await file.slice(start, end).arrayBuffer();
      port1.postMessage({ id, buffer }, [buffer]);
    } catch (e) {
      port1.postMessage({ id, error: e?.message || String(e) });
    }
  };
  return { port: port2, size: file.size, name: file.name, lastModified: file.lastModified ?? 0 };
}

export class PortFile {
  constructor({ port, size, name = '', lastModified = 0 }) {
    this.port = port;
    this.size = size;
    this.name = name;
    this.lastModified = lastModified;
    this.asked = new Map();
    this.next = 0;
    port.onmessage = ({ data }) => {
      const w = this.asked.get(data.id);
      if (!w) return;
      this.asked.delete(data.id);
      if (data.error) w.reject(new Error(data.error)); else w.resolve(data.buffer);
    };
  }
  slice(start = 0, end = this.size) {
    const a = Math.max(0, Math.min(start, this.size)), b = Math.max(a, Math.min(end, this.size));
    return {
      size: b - a,
      arrayBuffer: () => new Promise((resolve, reject) => {
        const id = ++this.next;
        this.asked.set(id, { resolve, reject });
        this.port.postMessage({ id, start: a, end: b });
      }),
    };
  }
  close() {
    for (const w of this.asked.values()) w.reject(new Error('closed'));
    this.asked.clear();
    this.port.postMessage({ type: 'close' });
    this.port.close();
  }
}

// A worker's file from what it was posted: a Blob as it is, a port's as a PortFile.
export const openPortFile = (f) => (f && f.port && !(typeof Blob !== 'undefined' && f instanceof Blob) ? new PortFile(f) : f);

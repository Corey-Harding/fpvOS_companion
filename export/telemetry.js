// A recording's telemetry sidecar (<recording>.mp4.telemetry.jsonl), read as
// kestrel-gnd's dvr::TelemetryReader reads it (dvr/telemetry_track.cpp): a
// header line, then one JSON line per change, "snapshot" (the whole state, at
// least every 2 s) or "update" (what changed), each at its t_us on the
// recording's clock. Read sequentially from a Blob in chunks; snapshots'
// byte offsets are kept as it goes, so a jump back restarts at the closest.

export const GRID_CELLS = 53 * 20;
const MAX_LINE = 32768;
const CHUNK = 1 << 20;

export const telemetryName = (video) => `${video}.telemetry.jsonl`;

function unhex(s) {
  if (typeof s !== 'string' || s.length > 16384 || s.length % 2) throw new Error('Invalid recorded HUD size');
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) {
    const n = parseInt(s.substr(i * 2, 2), 16);
    if (Number.isNaN(n) || !/^[0-9a-f]{2}$/.test(s.substr(i * 2, 2))) throw new Error('Invalid recorded HUD encoding');
    out[i] = n;
  }
  return out;
}

// One state: {values: Map, text: Map, grid: Uint16Array, hud: Uint8Array}.
function emptyState() {
  return { values: new Map(), text: new Map(), grid: new Uint16Array(GRID_CELLS), hud: new Uint8Array(0) };
}
function copyState(s) {
  return { values: new Map(s.values), text: new Map(s.text), grid: s.grid, hud: s.hud };
}
// telemetry_track.cpp apply().
export function apply(state, j, full) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('Invalid telemetry state');
  const s = full ? emptyState() : copyState(state);
  if (j.values !== undefined) {
    if (typeof j.values !== 'object' || Array.isArray(j.values)) throw new Error('Invalid telemetry readings');
    for (const [k, v] of Object.entries(j.values)) {
      if (v === null) s.values.delete(k);
      else if (typeof v === 'boolean') s.values.set(k, v ? 1 : 0);
      else if (typeof v === 'number' && Number.isFinite(v)) s.values.set(k, v);
      else throw new Error('Invalid telemetry number');
    }
  }
  if (j.text !== undefined) {
    for (const [k, v] of Object.entries(j.text)) {
      if (v === null) s.text.delete(k);
      else s.text.set(k, String(v));
    }
  }
  if (j.grid !== undefined) {
    if (!Array.isArray(j.grid) || j.grid.length !== GRID_CELLS) throw new Error('Invalid OSD canvas');
    s.grid = Uint16Array.from(j.grid);
  }
  if (j.grid_updates !== undefined) {
    if (!Array.isArray(j.grid_updates)) throw new Error('Invalid OSD updates');
    s.grid = new Uint16Array(s.grid);
    for (const [i, glyph] of j.grid_updates) {
      if (!(i >= 0 && i < GRID_CELLS) || !(glyph >= 0 && glyph <= 65535)) throw new Error('Invalid OSD update bounds');
      s.grid[i] = glyph;
    }
  }
  if (j.hud_v1 !== undefined) s.hud = unhex(j.hud_v1);
  return s;
}

export class TelemetryReader {
  constructor(blob) {
    this.blob = blob;
    this.index = [];        // [t_us, byte offset] of snapshots
    this.current = null;    // {id, us, state}
    this.nextEntry = null;
    this.error = '';
    this.ids = 0;
  }
  // Reads the header; throws when the file is not a telemetry sidecar this reads.
  async open() {
    this.offset = 0;
    this.buffer = new Uint8Array(0);
    this.bufferAt = 0;
    const header = await this.line();
    if (header === null) throw new Error('Missing telemetry header');
    const j = JSON.parse(header.text);
    if (j.format !== 'kestrel.telemetry' || j.version !== 1 || j.timebase !== 'mp4_microseconds' || j.hud_codec !== 1)
      throw new Error('Unsupported telemetry format');
    this.dataOffset = this.offset;
    this.haveLine = false;
    this.lastUs = 0;
    this.eof = false;
    await this.advance();
    return this;
  }
  // The next complete line, or null at the end (an incomplete last line - a
  // power cut - is never applied).
  async line() {
    for (;;) {
      const start = this.offset - this.bufferAt;
      const nl = this.buffer.indexOf(10, start);
      if (nl >= 0) {
        const text = new TextDecoder().decode(this.buffer.subarray(start, nl));
        const at = this.offset;
        this.offset = this.bufferAt + nl + 1;
        return { text, at };
      }
      if (this.buffer.length - start > MAX_LINE) throw new Error('Telemetry entry too large');
      const from = this.bufferAt + this.buffer.length;
      if (from >= this.blob.size) return null;
      const more = new Uint8Array(await this.blob.slice(from, from + CHUNK).arrayBuffer());
      const keep = this.buffer.subarray(start);
      const joined = new Uint8Array(keep.length + more.length);
      joined.set(keep);
      joined.set(more, keep.length);
      this.buffer = joined;
      this.bufferAt = this.offset;
    }
  }
  // TelemetryReader::next().
  async advance() {
    const l = await this.line();
    if (!l) { this.eof = true; this.nextEntry = null; return false; }
    const j = JSON.parse(l.text);
    const us = j.t_us;
    if (!Number.isInteger(us) || us < 0 || us > 86400e6 || (this.haveLine && us < this.lastUs))
      throw new Error('Invalid telemetry order');
    const full = j.type === 'snapshot';
    if ((!this.haveLine && !full) || (!full && j.type !== 'update')) throw new Error('Telemetry requires a snapshot');
    const base = this.current ? this.current.state : emptyState();
    this.nextEntry = { id: ++this.ids, us, state: apply(base, j.data, full) };
    this.lastUs = us;
    this.haveLine = true;
    if (full && (!this.index.length || this.index[this.index.length - 1][0] < us)) this.index.push([us, l.at]);
    return true;
  }
  async seekBack(us) {
    let at = this.dataOffset;
    for (const [t, offset] of this.index) if (t <= us) at = offset;
    this.offset = at;
    this.buffer = new Uint8Array(0);
    this.bufferAt = at;
    this.current = null;
    this.nextEntry = null;
    this.haveLine = false;
    this.eof = false;
    await this.advance();
  }
  // TelemetryReader::at(): the state at us, or null when there is none fresh
  // enough (2.5 s) - a missing tail never shows old readings as current.
  async at(us) {
    if (this.error) return null;
    try {
      if (this.current && us < this.current.us) await this.seekBack(us);
      while (this.nextEntry && this.nextEntry.us <= us) {
        this.current = this.nextEntry;
        this.nextEntry = null;
        if (!this.eof) await this.advance();
      }
      if (this.current && us - this.current.us <= 2500000) return this.current;
      return null;
    } catch (e) {
      this.error = e.message;
      return null;
    }
  }
}

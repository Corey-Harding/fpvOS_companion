// The receiver's HUD renderer (export/hud/kestrel-hud-web.wasm, built from
// kestrel-gnd by export/wasm/build.sh) and the assets it draws with.
// Works in a page, a worker and Node (tests): load(fetchAsset) takes how to
// read a file of export/hud/.

const ASSET_ROOT = '/hud';

export class Hud {
  static async load(fetchAsset, moduleUrl = new URL('./hud/kestrel-hud-web.js', import.meta.url).href) {
    const { default: createHudModule } = await import(moduleUrl);
    const wasm = await fetchAsset('kestrel-hud-web.wasm');
    const m = await createHudModule({ wasmBinary: wasm, print: () => {}, printErr: () => {} });
    const manifest = new TextDecoder().decode(await fetchAsset('MANIFEST')).split('\n').filter(Boolean);
    return new Hud(m, manifest, fetchAsset);
  }
  constructor(m, manifest, fetchAsset) {
    this.m = m;
    this.manifest = manifest;
    this.fetchAsset = fetchAsset;
    this.loaded = new Set();
    this.open = m.cwrap('kx_open', 'number', ['number', 'number', 'string', 'string', 'number']);
    this.frameFn = m.cwrap('kx_frame', 'number', ['number']);
    this.sampleFn = m.cwrap('kx_sample', null,
      ['number', 'number', 'number', 'number', 'number', 'number', 'number', 'number', 'number', 'number', 'number']);
    this.noSample = m.cwrap('kx_no_sample', null, []);
    this.errorFn = m.cwrap('kx_error', 'string', []);
    this.pixelsFn = m.cwrap('kx_pixels', 'number', []);
    this.hadHudFn = m.cwrap('kx_had_hud', 'number', []);
    this.closeFn = m.cwrap('kx_close', null, []);
    this.grid = m._malloc(53 * 20 * 2);
    this.hudBuffer = m._malloc(16384);
    this.width = 0;
    this.height = 0;
  }
  // The files of a profile (WxH) and the shared glyph atlases, into the
  // module's file system, once.
  async fetchProfile(profile) {
    const FS = this.m.FS;
    const wanted = this.manifest.filter((f) => f.startsWith(`${profile}/`) || f.startsWith('menu-fonts/'));
    await Promise.all(wanted.filter((f) => !this.loaded.has(f)).map(async (f) => {
      const data = await this.fetchAsset(f);
      const dir = `${ASSET_ROOT}/${f.slice(0, f.lastIndexOf('/'))}`;
      FS.mkdirTree(dir);
      FS.writeFile(`${ASSET_ROOT}/${f}`, data);
      this.loaded.add(f);
    }));
  }
  // A session for width x height (1920x1080 or 1280x720), drawn as the
  // receiver draws it with its settings file's text (null: its defaults).
  async start(width, height, { settings = null, vector = false } = {}) {
    const profile = `${width}x${height}`;
    if (!this.manifest.some((f) => f.startsWith(`${profile}/`)))
      throw new Error('Export supports 720p and 1080p recordings');
    await this.fetchProfile(profile);
    let settingsPath = '-';
    if (settings) {
      settingsPath = '/settings.conf';
      this.m.FS.writeFile(settingsPath, settings);
    }
    if (this.open(width, height, `${ASSET_ROOT}/${profile}`, settingsPath, vector ? 1 : 0))
      throw new Error(this.errorFn());
    this.width = width;
    this.height = height;
    this.sampleId = null;
  }
  // The telemetry entry for the next picture ({id, us, state}, null: none).
  sample(entry) {
    if (!entry) { this.noSample(); return; }
    const { id, us, state } = entry;
    const m = this.m;
    if (state.hud.length > 16384) throw new Error('Invalid recorded HUD size');
    m.HEAPU8.set(state.hud, this.hudBuffer);
    m.HEAPU16.set(state.grid, this.grid >> 1);
    const value = (k) => state.values.get(k) ?? 0;
    const clock = state.text.has('clock') ? state.text.get('clock') : null;
    const clockPtr = clock === null ? 0 : m.stringToNewUTF8(clock);
    try {
      this.sampleFn(id, us, this.hudBuffer, state.hud.length, this.grid, value('osd.fresh') ? 1 : 0,
        value('motion.dx'), value('motion.dy'), value('motion.bank_rad'), Math.trunc(value('link.warning')), clockPtr);
    } finally {
      if (clockPtr) m._free(clockPtr);
    }
  }
  // Draws the overlay at us. Returns the RGBA pixels (a view into the
  // module's memory, valid until the next call) when they changed, else null.
  frame(us) {
    const r = this.frameFn(us);
    if (r < 0) throw new Error(this.errorFn());
    if (!r) return null;
    const p = this.pixelsFn();
    return new Uint8ClampedArray(this.m.HEAPU8.buffer, p, this.width * this.height * 4);
  }
  hadHud() { return !!this.hadHudFn(); }
  close() { this.closeFn(); }
}

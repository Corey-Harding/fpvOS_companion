// fpvOS Companion desktop app (desktop/ in this repository): the page's side of
// the app's native modules. A classic script, loaded before the page's own
// modules; in a browser (no FPVOS_DESKTOP) it does nothing. It is the site's,
// so it updates with every deploy: the app only says what it offers
// (FPVOS_DESKTOP: version, os, module versions, allowed USB ids, secret
// names) and carries bytes.
//
//   fpvosDesktop       the app: { version, os, modules, needs(), usb, driver,
//                      net, ssh } for the page's recipes (desktop-*.js)
//   navigator.serial   Web Serial on the `serial` module (ports, a chooser,
//                      connect/disconnect events polled once a second)
//   navigator.hid      WebHID on the `usb` module, for the devices the app
//                      allows (the stock Artosyn bootloader): reports as
//                      interrupt transfers, as Linux hidraw passes them
//   fpvosDesktop.devices  what Connect would offer, as a list the page
//                      draws itself (no chooser): list() and take()
//
// WKWebView and WebKitGTK have no Web Serial or WebHID; WebView2's are
// replaced too, so every system runs the same path.
(() => {
  const given = globalThis.FPVOS_DESKTOP;
  if (typeof given !== 'object' || !given || window.top !== window || globalThis.fpvosDesktop) return;

  const core = () => {
    const c = window.__TAURI__?.core;
    if (!c) throw new DOMException('The app bridge is not ready.', 'InvalidStateError');
    return c;
  };
  const invoke = (cmd, args, options) => core().invoke(cmd, args, options);
  const failure = (e, name = 'NetworkError') => (e instanceof DOMException ? e : new DOMException(String(e?.message ?? e), name));
  const bytesOf = (chunk) => (chunk instanceof Uint8Array ? chunk
    : ArrayBuffer.isView(chunk) ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      : new Uint8Array(chunk));
  // A channel message: bytes (ArrayBuffer, or an array of numbers) or a JSON
  // control object.
  const fromChannel = (m) => (m instanceof ArrayBuffer ? { bytes: new Uint8Array(m) }
    : Array.isArray(m) ? { bytes: Uint8Array.from(m) }
      : typeof m === 'string' ? JSON.parse(m) : m);
  const hex4 = (n) => (n ?? 0).toString(16).padStart(4, '0');
  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(k) ?? '[]'); } catch { return []; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private */ } },
  };
  // Event targets that bubble a device's event to its navigator object, with
  // event.target the device (as Web Serial and WebHID do).
  const fire = (on, type, target, extra = {}) => {
    for (const t of on) {
      const ev = new Event(type);
      Object.defineProperty(ev, 'target', { value: target });
      for (const [k, v] of Object.entries(extra)) Object.defineProperty(ev, k, { value: v });
      t.dispatchEvent(ev);
      const handler = t[`on${type}`];
      if (typeof handler === 'function') handler.call(t, ev);
    }
  };

  // The app rejects with its message as a plain string.
  const failed = (e) => (e instanceof Error ? e : new Error(String(e?.message ?? e)));
  const call = (cmd, args, options) => invoke(cmd, args, options).catch((e) => { throw failed(e); });
  const channel = (onMessage) => {
    const ch = new (core().Channel)();
    ch.onmessage = (m) => onMessage(fromChannel(m));
    return ch;
  };
  const batchBody = (packets) => {
    const body = new Uint8Array(packets.reduce((n, p) => n + 2 + p.length, 0));
    let o = 0;
    for (const p of packets) {
      if (p.length > 0xffff) throw new RangeError('A packet is at most 65535 bytes.');
      body[o] = p.length & 255; body[o + 1] = p.length >> 8; body.set(p, o + 2); o += 2 + p.length;
    }
    return body;
  };

  // ----------------------------------------------------------- modules --
  const modules = Object.freeze({ ...(given.modules ?? {}) });
  // The usb module has answered once: on macOS its first call asks for
  // administrator access, so nothing lists USB devices by itself before.
  let usbStarted = false;
  const started = (r) => { usbStarted = true; return r; };
  const usb = Object.freeze({
    // [{ key, vendorId, productId, productName, serialNumber, interfaces:
    //   [{ number, class, subclass, protocol, endpoints: [{ address, kind,
    //   maxPacketSize }] }] }], the allowed devices present. On macOS the
    //   first call asks for administrator access (the root helper).
    list: () => call('usb_list').then(started),
    // On macOS: the administrator prompt now, before a recipe's step starts.
    ready: () => call('usb_ready').then(started),
    open: (key) => call('usb_open', { key }),
    claim: (handle, iface) => call('usb_claim', { handle, interface: iface }),
    release: (handle, iface) => call('usb_release', { handle, interface: iface }),
    // setup: { requestType, request, value, index }
    controlIn: async (handle, setup, length) => new Uint8Array(await call('usb_control_in', { handle, setup, length })),
    controlOut: (handle, setup, data = new Uint8Array()) =>
      call('usb_control_out', bytesOf(data), { headers: { 'x-device': String(handle), 'x-setup': JSON.stringify(setup) } }),
    // One packet or an array of them, each its own transfer, in order.
    out: (handle, endpoint, data) => (Array.isArray(data)
      ? call('usb_out', batchBody(data.map(bytesOf)), { headers: { 'x-device': String(handle), 'x-endpoint': String(endpoint), 'x-batch': '1' } })
      : call('usb_out', bytesOf(data), { headers: { 'x-device': String(handle), 'x-endpoint': String(endpoint) } })),
    // Every packet read from an IN endpoint to onData, until close (or the
    // device goes: onEnd with why).
    listen: (handle, endpoint, size, { onData, onEnd = () => {} }) => call('usb_listen', {
      handle, endpoint, size,
      onData: channel((m) => (m.bytes ? onData(m.bytes) : 'end' in m && onEnd(m.end))),
    }),
    close: (handle) => call('usb_close', { handle }),
  });
  const serialModule = Object.freeze({
    // Every serial port with its USB ids ({ path, usbVendorId, usbProductId,
    // serialNumber, product, manufacturer }): what a recipe watches for.
    list: () => call('serial_list'),
  });
  const driver = Object.freeze({
    // Windows: WinUSB on the device (once per PC, a UAC prompt). Resolves
    // { installed, present }; elsewhere nothing to do.
    prepare: (vendorId, productId) => call('driver_prepare', { vendorId, productId }),
  });
  const net = Object.freeze({
    // link: { vendorId, productId, local: [a,b,c,d], prefix, remote: [...],
    // port, connectTimeoutMs }. Resolves { write(bytes), close(), link }.
    async connect(link, { onData = () => {}, onClose = () => {} } = {}) {
      let described = '';
      const id = await call('net_connect', {
        link,
        onEvent: channel((m) => {
          if (m.bytes) onData(m.bytes);
          else if ('link' in m) described = m.link;
          else if ('closed' in m) onClose(m.closed);
        }),
      });
      return {
        get link() { return described; },
        write: (data) => call('net_write', bytesOf(data), { headers: { 'x-conn': String(id) } }),
        close: () => call('net_close', { id }),
      };
    },
  });
  const ssh = Object.freeze({
    // A command on the unit over `net` (link) or, ssh 2, on a host the
    // app allows on this computer's own network (system: { host, port }):
    // { link | system, user, password | secret, command, input (bytes, its
    // standard input), onEvent } with events { link } { hostKey } { sent }
    // { line } { quiet }. Resolves { exitStatus, text }. `secret` names one
    // of the app's (fpvosDesktop.secrets).
    async exec({ link = null, system = null, user, password = null, secret = null, command, input = null, onEvent = () => {} }) {
      const inputId = input ? await call('blob_put', bytesOf(input)) : null;
      return call('ssh_exec', {
        exec: { link, system, user, password, secret, command },
        input: inputId,
        onEvent: channel((m) => { if (!m.bytes) onEvent(m); }),
      });
    },
  });

  const app = Object.freeze({
    version: given.version ?? '0',
    os: given.os ?? '',
    modules,
    secrets: Object.freeze([...(given.secrets ?? [])]),
    usbIds: Object.freeze([...(given.usb ?? [])]),
    netIds: Object.freeze([...(given.net ?? [])]),
    // What `wanted` ({ module: version }) this app lacks: [] when it has it all.
    needs: (wanted = {}) => Object.entries(wanted).filter(([m, v]) => !((modules[m] ?? 0) >= v)).map(([m, v]) => `${m} ${v}`),
    rawHid: modules.usb >= 1,
    serial: serialModule, usb, driver, net, ssh,
    // the page's device list (below, with navigator.serial)
    get devices() { return devices; },
  });
  Object.defineProperty(globalThis, 'fpvosDesktop', { value: app, enumerable: false });

  // ------------------------------------------------------------- chooser --
  // The device chooser Chrome shows for requestPort/requestDevice, in the
  // page's own window. items() is polled while it is open, so a unit that
  // comes up (a bootloader appearing) shows up in the list.
  function choose(title, items) {
    return new Promise((resolve, reject) => {
      const host = document.createElement('div');
      const root = host.attachShadow({ mode: 'closed' });
      root.innerHTML = `<style>
        dialog { background: #0b2a3b; color: #fff; border: 1px solid #2f4b5e; border-radius: 10px; padding: 18px 20px;
          width: min(460px, calc(100vw - 32px)); font: 500 14px/1.45 Chakra, system-ui, -apple-system, sans-serif; }
        dialog::backdrop { background: rgb(0 0 0 / 55%); }
        h2 { margin: 0 0 12px; font-size: 16px; font-weight: 600; }
        ul { list-style: none; margin: 0 0 14px; padding: 0; max-height: 280px; overflow: auto; border: 1px solid #2f4b5e; border-radius: 6px; min-height: 64px; }
        li { padding: 8px 10px; cursor: pointer; border-bottom: 1px solid #1d3a4c; }
        li:last-child { border-bottom: 0; }
        li[aria-selected=true] { background: #134a63; }
        li small { display: block; color: #8c9eb3; font-family: ui-monospace, Menlo, monospace; font-size: 12px; }
        .empty { color: #8c9eb3; padding: 20px 10px; text-align: center; cursor: default; }
        .row { display: flex; justify-content: flex-end; gap: 10px; }
        button { font: inherit; padding: 7px 18px; border-radius: 6px; border: 1px solid #2f4b5e; background: transparent; color: #fff; cursor: pointer; }
        button.go { background: #b3ff00; color: #06202f; border-color: #b3ff00; font-weight: 600; }
        button:disabled { opacity: .4; cursor: default; }
      </style>
      <dialog><h2></h2><ul></ul><div class="row"><button class="no">Cancel</button><button class="go" disabled>Connect</button></div></dialog>`;
      const dialog = root.querySelector('dialog'), list = root.querySelector('ul'), go = root.querySelector('.go');
      root.querySelector('h2').textContent = title;
      let shown = [], picked = null, timer = 0, done = false;
      const finish = (v) => {
        if (done) return; done = true; clearTimeout(timer);
        dialog.close(); host.remove(); resolve(v);
      };
      const draw = () => {
        list.replaceChildren(...(shown.length ? shown.map((it) => {
          const li = document.createElement('li');
          li.textContent = it.label;
          const small = document.createElement('small'); small.textContent = it.detail; li.append(small);
          li.setAttribute('aria-selected', String(picked?.id === it.id));
          li.onclick = () => { picked = it; draw(); };
          li.ondblclick = () => finish(it.value);
          return li;
        }) : [Object.assign(document.createElement('li'), { className: 'empty', textContent: 'Looking for devices…' })]));
        go.disabled = !picked;
      };
      const refresh = async () => {
        try { shown = await items(); } catch (e) {
          if (e?.fatal && !done) { done = true; clearTimeout(timer); dialog.close(); host.remove(); reject(e); return; }
          shown = []; list.title = String(e?.message ?? e);
        }
        if (done) return;
        if (picked && !shown.some((s) => s.id === picked.id)) picked = null;
        if (!picked && shown.length === 1) picked = shown[0];
        draw();
        timer = setTimeout(refresh, 1000);
      };
      root.querySelector('.no').onclick = () => finish(null);
      go.onclick = () => finish(picked?.value ?? null);
      dialog.addEventListener('cancel', (e) => { e.preventDefault(); finish(null); });
      (document.body ?? document.documentElement).append(host);
      dialog.showModal();
      draw();
      refresh();
    });
  }

  // desktopAuto (the app only; Chrome ignores it): a page that knows the
  // device it waits for (the unit, back under its next USB id) gets it with
  // no chooser, once exactly one matches; several open the chooser; none
  // within `ms` is the chooser closed with nothing (NotFoundError). An error
  // marked `fatal` (Windows refused the driver) ends the wait with it.
  // `later()` may push the end out (a device that just got its driver is
  // still coming back on USB).
  async function waitForOne(items, ms, later = () => 0) {
    const until = Date.now() + ms;
    for (;;) {
      const found = await items().catch((e) => { if (e?.fatal) throw e; return []; });
      if (found.length) return found.length === 1 ? found[0] : 'several';
      if (Date.now() >= Math.max(until, later())) return null;
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  // -------------------------------------------------------------- serial --
  const serialTarget = new EventTarget();
  const serialPorts = new Map();        // path -> SerialPort, kept while present
  const GRANTED = 'fpvos-desktop.serial-granted';
  const identity = (i) => `${hex4(i.usbVendorId)}:${hex4(i.usbProductId)}:${i.serialNumber ?? ''}`;
  const granted = new Set(store.get(GRANTED));
  const matches = (i, filters) => !filters?.length || filters.some((f) =>
    (f.usbVendorId == null || f.usbVendorId === i.usbVendorId) && (f.usbProductId == null || f.usbProductId === i.usbProductId));

  class SerialPort extends EventTarget {
    #info; #id = 0; #readable = null; #writable = null; #reader = null;
    constructor(info) { super(); this.#info = info; this.onconnect = null; this.ondisconnect = null; }
    get info() { return this.#info; }
    getInfo() {
      const i = this.#info;
      return i.usbVendorId == null ? {} : { usbVendorId: i.usbVendorId, usbProductId: i.usbProductId };
    }
    get readable() { return this.#readable; }
    get writable() { return this.#writable; }
    async open({ baudRate } = {}) {
      if (this.#id) throw new DOMException('The port is already open.', 'InvalidStateError');
      if (!Number.isInteger(baudRate) || baudRate <= 0) throw new TypeError('baudRate is required.');
      let control;
      const channel = new (core().Channel)();
      this.#readable = new ReadableStream({
        start: (c) => { control = c; },
        cancel: () => { this.#readable = null; },
      });
      channel.onmessage = (m) => {
        const msg = fromChannel(m);
        if (msg.bytes) { try { control.enqueue(msg.bytes); } catch { /* cancelled */ } return; }
        if ('lost' in msg) this.#lost(control, msg.lost);
      };
      try {
        this.#id = await invoke('serial_open', { path: this.#info.path, baudRate, onData: channel });
      } catch (e) { this.#readable = null; throw failure(e); }
      const id = this.#id;
      this.#writable = new WritableStream({
        write: async (chunk) => {
          try { await invoke('serial_write', bytesOf(chunk), { headers: { 'x-port': String(id) } }); } catch (e) { throw failure(e); }
        },
        close: () => { this.#writable = null; },
        abort: () => { this.#writable = null; },
      });
      this.#reader = control;
    }
    #lost(control, why) {
      try { control.error(new DOMException(`The device has been lost. ${why ?? ''}`.trim(), 'NetworkError')); } catch { /* done */ }
      this.#readable = null;
      this.#writable = null;
      const id = this.#id; this.#id = 0;
      if (id) invoke('serial_close', { id }).catch(() => {});
    }
    async setSignals({ dataTerminalReady, requestToSend, break: brk } = {}) {
      if (!this.#id) throw new DOMException('The port is not open.', 'InvalidStateError');
      await invoke('serial_signals', { id: this.#id, dtr: dataTerminalReady ?? null, rts: requestToSend ?? null, brk: brk ?? null }).catch((e) => { throw failure(e); });
    }
    async getSignals() {
      return { dataCarrierDetect: false, clearToSend: true, ringIndicator: false, dataSetReady: true };
    }
    async close() {
      const id = this.#id; this.#id = 0;
      try { this.#reader?.close(); } catch { /* cancelled or errored */ }
      this.#readable = null; this.#writable = null; this.#reader = null;
      if (id) await invoke('serial_close', { id }).catch(() => {});
    }
    async forget() {
      granted.delete(identity(this.#info)); store.set(GRANTED, [...granted]);
      await this.close();
    }
  }

  // One object per port while it stays the same device on the same path.
  const portFor = (i) => {
    const p = serialPorts.get(i.path);
    return p && identity(p.info) === identity(i) ? p : new SerialPort(i);
  };
  let polling = null, primed = false;   // ports there at load are no connect event
  function pollSerial() {
    polling ??= (async () => {
      try {
        const now = new Map((await invoke('serial_list')).map((i) => [i.path, portFor(i)]));
        for (const [path, p] of serialPorts) {
          if (now.get(path) === p) continue;
          serialPorts.delete(path);
          if (granted.has(identity(p.info))) fire([p, serialTarget], 'disconnect', p);
        }
        for (const [path, p] of now) {
          if (serialPorts.get(path) === p) continue;
          serialPorts.set(path, p);
          if (primed && granted.has(identity(p.info))) fire([p, serialTarget], 'connect', p);
        }
        primed = true;
      } catch { /* the bridge is not up yet */ } finally { polling = null; }
    })();
    return polling;
  }

  // What Connect offers: the serial ports matching `filters`, then the USB
  // devices of `desktopUsb` (units with no serial port: in their USB loader),
  // those only when `withUsb` (a chooser the user opened) or the usb module
  // already answered (macOS: its administrator prompt only when asked for).
  async function serialChoices(filters, desktopUsb, withUsb) {
    await pollSerial();
    const list = await invoke('serial_list');
    const ports = list.filter((i) => i.usbVendorId != null && matches(i, filters)).map((i) => ({
      id: i.path,
      label: i.product || i.manufacturer || 'USB serial device',
      detail: `${i.path.replace(/^\/dev\//, '')}  ${hex4(i.usbVendorId)}:${hex4(i.usbProductId)}`,
      value: { path: i.path, info: i },
    }));
    if (!desktopUsb.length || !(withUsb || usbStarted || app.os !== 'macos')) return ports;
    const devices = await usb.list().catch(() => []);
    return [...ports, ...devices.flatMap((d) => desktopUsb.filter((e) => e.vendorId === d.vendorId && e.productId === d.productId).map((e) => ({
      id: `usb ${d.key} ${e.label}`,
      label: e.label,
      detail: `USB ${hex4(d.vendorId)}:${hex4(d.productId)}${d.productName ? `  ${d.productName}` : ''}`,
      value: { usb: { desktopUsb: e, device: d } },
    })))];
  }
  // A choice taken, as requestPort resolves it: the port, allowed from now
  // on (getPorts lists it), or { desktopUsb, device } for a USB device.
  function takeChoice(value) {
    if (value?.usb) return value.usb;
    granted.add(identity(value.info)); store.set(GRANTED, [...granted]);
    const p = portFor(value.info);
    serialPorts.set(value.path, p);
    return p;
  }
  // The page's own device list (the app only): list() gives what Connect
  // would offer, each { id, kind ('serial' or 'usb'), label, detail,
  // usbVendorId, usbProductId, productName, usb (the desktopUsb entry) },
  // and take(item) what requestPort would resolve for it. usbListed: USB
  // devices are in the list (on macOS once the usb module answered, after
  // its administrator prompt: fpvosDesktop.usb.ready()).
  const choices = new Map();   // id -> value, from the last list()
  const devices = Object.freeze({
    get usbListed() { return usbStarted || app.os !== 'macos'; },
    async list({ filters = [], desktopUsb = [] } = {}) {
      const found = await serialChoices(filters, desktopUsb, false);
      choices.clear();
      return found.map((c) => {
        choices.set(c.id, c.value);
        const i = c.value.info, d = c.value.usb?.device;
        return Object.freeze({ id: c.id, kind: d ? 'usb' : 'serial', label: c.label, detail: c.detail,
          usbVendorId: i?.usbVendorId ?? d?.vendorId, usbProductId: i?.usbProductId ?? d?.productId,
          productName: i?.product ?? d?.productName ?? '', usb: c.value.usb?.desktopUsb ?? null });
      });
    },
    take(item) {
      const value = choices.get(item?.id ?? item);
      if (!value) throw new DOMException('That device is no longer connected.', 'NotFoundError');
      return takeChoice(value);
    },
  });

  const serial = Object.assign(serialTarget, {
    onconnect: null,
    ondisconnect: null,
    async getPorts() {
      await pollSerial();
      return [...serialPorts.values()].filter((p) => granted.has(identity(p.info)));
    },
    // desktopUsb (the app only; Chrome ignores it): [{ vendorId, productId,
    // label, ...}] also listed, for a unit with no serial port (in its USB
    // loader); picking one resolves { desktopUsb: entry, device }.
    async requestPort({ filters = [], desktopUsb = [], desktopAuto = 0 } = {}) {
      await pollSerial();
      const listPorts = () => serialChoices(filters, desktopUsb, true);
      const one = desktopAuto > 0 ? await waitForOne(listPorts, desktopAuto) : 'several';
      const port = one === 'several' ? await choose('Select the serial port of your device', listPorts) : one?.value ?? null;
      if (!port) throw new DOMException('No port selected by the user.', 'NotFoundError');
      return takeChoice(port);
    },
  });
  Object.defineProperty(navigator, 'serial', { value: serial, configurable: true, enumerable: true });
  setInterval(pollSerial, 1000);
  pollSerial();

  // ----------------------------------------------------------------- hid --
  // Top-level collections of a HID report descriptor, as WebHID reports them
  // (usagePage, usage, and the report ids of each kind).
  function collectionsOf(desc) {
    const out = []; let top = null, depth = 0, reportId = 0, usagePage = 0, usages = [];
    const stack = [];
    for (let i = 0; i < desc.length;) {
      const b = desc[i];
      if (b === 0xfe) { i += 3 + (desc[i + 1] ?? 0); continue; }   // long item
      const size = [0, 1, 2, 4][b & 3], type = (b >> 2) & 3, tag = b >> 4;
      let v = 0;
      for (let k = 0; k < size; k++) v |= (desc[i + 1 + k] ?? 0) << (8 * k);
      v >>>= 0;
      i += 1 + size;
      if (type === 1) {                 // global
        if (tag === 0) usagePage = v;
        else if (tag === 8) reportId = v;
        else if (tag === 10) stack.push([usagePage, reportId]);
        else if (tag === 11 && stack.length) [usagePage, reportId] = stack.pop();
      } else if (type === 2) {          // local
        if (tag === 0) usages.push(size === 4 ? v : (usagePage << 16) | v);
      } else if (type === 0) {          // main
        if (tag === 10) {
          if (depth === 0) {
            const u = usages[0] ?? 0;
            top = { usagePage: u >>> 16, usage: u & 0xffff, type: v, children: [], inputReports: [], outputReports: [], featureReports: [] };
            out.push(top);
          }
          depth++;
        } else if (tag === 12) {
          depth = Math.max(0, depth - 1);
          if (depth === 0) top = null;
        } else if (top && (tag === 8 || tag === 9 || tag === 11)) {
          const list = top[tag === 8 ? 'inputReports' : tag === 9 ? 'outputReports' : 'featureReports'];
          if (!list.some((r) => r.reportId === reportId)) list.push({ reportId, items: [] });
        }
        usages = [];
      }
    }
    return out;
  }

  const hidTarget = new EventTarget();
  const hidDevices = new Map();          // key -> HIDDevice, while present
  let hidStarted = false;                // the usb module is up (macOS: after the prompt)
  // Windows: WinUSB goes on each allowed device before it is first opened
  // (open under the system's HID driver, its handle would not survive the
  // switch). Devices whose driver is done, and a refusal (the UAC prompt
  // declined), which stops the asking until the next requestDevice.
  const hidDriverReady = new Set();
  let hidDriverError = null;
  // When WinUSB last went on a device: Windows then sets it up again, which
  // takes a while the first time, so a wait for it runs at least this long
  // after.
  let hidDriverInstalled = 0;
  const DRIVER_SETTLE_MS = 45000;

  // A device's HID interface: its number, interrupt IN (and its size) and
  // OUT endpoints. No OUT endpoint: reports go as SET_REPORT requests.
  const hidInterface = (d) => {
    for (const i of d.interfaces ?? []) {
      if (i.class !== 3) continue;
      const ins = i.endpoints.find((e) => e.kind === 'interrupt' && e.address & 0x80);
      const outs = i.endpoints.find((e) => e.kind === 'interrupt' && !(e.address & 0x80));
      if (ins) return { number: i.number, in: ins.address, inSize: ins.maxPacketSize, out: outs?.address ?? null };
    }
    return null;
  };

  // Reports are written behind: sendReport queues one and returns, and the
  // queue goes to the app in batches (one call for up to BATCH reports or
  // BATCH_BYTES), in order, each still its own interrupt transfer. A failed
  // write fails the next sendReport (or close). The device sees the same
  // transfers, in the same order, as with one awaited call each; only the
  // host's waits go. The page is held back once BATCH_BYTES are waiting: a
  // sendReport then returns within about two batches' time (a second or two
  // at interrupt speed), as a page's per-report deadline expects; the P1's
  // 1.0.44 loader takes 1008-byte reports, so a count alone would not do.
  const BATCH = 512, BATCH_BYTES = 32768;

  class HIDDevice extends EventTarget {
    #info; #iface; #handle; #listening = false; #readEnd = null; #usesIds; #queue = []; #queued = 0; #flushing = null; #error = null;
    constructor(info, iface, handle, descriptor) {
      super();
      this.#info = info; this.#iface = iface; this.#handle = handle;
      this.oninputreport = null;
      this.collections = collectionsOf(descriptor);
      this.#usesIds = this.collections.some((c) => [...c.inputReports, ...c.outputReports, ...c.featureReports].some((r) => r.reportId));
    }
    get vendorId() { return this.#info.vendorId; }
    get productId() { return this.#info.productId; }
    get productName() { return this.#info.productName; }
    get opened() { return this.#listening; }
    // the app only: why its reading of the device stopped, or null
    get desktopReadEnd() { return this.#readEnd; }
    async open() {
      if (this.#listening) throw new DOMException('The device is already open.', 'InvalidStateError');
      try {
        this.#handle ??= await usb.open(this.#info.key);
        await usb.claim(this.#handle, this.#iface.number);
        await usb.listen(this.#handle, this.#iface.in, this.#iface.inSize || 64, {
          onData: (p) => {
            const [reportId, body] = this.#usesIds ? [p[0] ?? 0, p.subarray(1)] : [0, p];
            fire([this], 'inputreport', this, { device: this, reportId, data: new DataView(body.buffer, body.byteOffset, body.byteLength) });
          },
          // the reading stopped (the device went, or its pipe kept failing):
          // writes still go while the handle is open; replies stop coming
          onEnd: (why) => { this.#readEnd = String(why ?? 'ended'); console.warn(`USB reading stopped: ${this.#readEnd}`); },
        });
      } catch (e) { throw failure(e, 'NotAllowedError'); }
      this.#listening = true;
    }
    // Closing stops the reading and gives the interface back to the
    // system; the next open takes a new handle.
    async close() {
      await this.#flushing;
      const handle = this.#handle;
      this.#listening = false; this.#readEnd = null; this.#handle = null; this.#queue = []; this.#queued = 0; this.#error = null;
      if (handle != null) await usb.close(handle).catch(() => {});
    }
    async forget() { await this.close(); grantedHid.delete(this); }
    async #flush() {
      while (this.#queue.length && !this.#error) {
        let n = 0, bytes = 0;
        while (n < this.#queue.length && n < BATCH && (n === 0 || bytes + this.#queue[n].packet.length <= BATCH_BYTES)) bytes += this.#queue[n++].packet.length;
        const batch = this.#queue.splice(0, n);
        this.#queued -= bytes;
        try {
          if (this.#iface.out != null) await usb.out(this.#handle, this.#iface.out, batch.map((b) => b.packet));
          else for (const b of batch) {
            await usb.controlOut(this.#handle, { requestType: 0x21, request: 9, value: 0x200 | b.reportId, index: this.#iface.number }, b.packet);
          }
        } catch (e) { this.#error = failure(e); this.#queue = []; this.#queued = 0; }
      }
      this.#flushing = null;
    }
    async sendReport(reportId, data) {
      if (!this.#listening) throw new DOMException('The device must be opened first.', 'InvalidStateError');
      const body = bytesOf(data);
      const packet = new Uint8Array(body.length + (reportId ? 1 : 0));
      if (reportId) packet[0] = reportId;
      packet.set(body, reportId ? 1 : 0);
      if (this.#error) { const e = this.#error; this.#error = null; throw e; }
      this.#queue.push({ reportId, packet });
      this.#queued += packet.length;
      this.#flushing ??= this.#flush();
      // Hold the page back once a batch is waiting, as a write would.
      if (this.#queue.length >= BATCH || this.#queued >= BATCH_BYTES) await this.#flushing;
    }
    async sendFeatureReport() { throw new DOMException('Feature reports are not supported here.', 'NotSupportedError'); }
    async receiveFeatureReport() { throw new DOMException('Feature reports are not supported here.', 'NotSupportedError'); }
  }

  const hidMatches = (d, filters) => !filters?.length || filters.some((f) =>
    (f.vendorId == null || f.vendorId === d.vendorId) && (f.productId == null || f.productId === d.productId)
    && ((f.usagePage == null && f.usage == null) || d.collections.some((c) =>
      (f.usagePage == null || f.usagePage === c.usagePage) && (f.usage == null || f.usage === c.usage))));

  // A device seen for the first time is opened (not claimed: the system
  // keeps it) to read its report descriptor, as WebHID gives it.
  async function hidDeviceFor(info) {
    const iface = hidInterface(info);
    if (!iface) return null;
    const handle = await usb.open(info.key);
    let descriptor = new Uint8Array();
    try {
      descriptor = await usb.controlIn(handle, { requestType: 0x81, request: 6, value: 0x2200, index: iface.number }, 4096);
    } catch { /* no descriptor: no collections */ }
    return new HIDDevice(info, iface, handle, descriptor);
  }

  let hidPolling = null;
  function pollHid() {
    if (!hidStarted) return Promise.resolve([]);
    hidPolling ??= (async () => {
      try {
        const list = await usb.list();
        const keys = new Set(list.map((i) => i.key));
        for (const key of hidDriverReady) if (!keys.has(key)) hidDriverReady.delete(key);
        for (const [key, d] of hidDevices) {
          if (keys.has(key)) continue;
          hidDevices.delete(key);
          d.close().catch(() => {});
          fire([hidTarget], 'disconnect', hidTarget, { device: d });
        }
        for (const i of list) {
          if (hidDevices.has(i.key)) continue;
          // A bootloader that came up after requestDevice started (a unit
          // restarting into it) gets its driver here, the moment it is seen.
          if (app.os === 'windows' && !hidDriverReady.has(i.key)) {
            if (hidDriverError) continue;
            try {
              const r = await driver.prepare(i.vendorId, i.productId);
              if (!r.present) continue;
              if (r.installed) { hidDriverInstalled = Date.now(); continue; }   // back on USB under WinUSB: listed afresh next time
              hidDriverReady.add(i.key);
            } catch (e) {
              hidDriverError = Object.assign(failure(e, 'NotAllowedError'), { fatal: true });
              continue;
            }
          }
          const d = await hidDeviceFor(i).catch(() => null);
          if (d) hidDevices.set(i.key, d);
        }
      } catch { /* keep what was known */ } finally { hidPolling = null; }
      return [...hidDevices.values()];
    })();
    return hidPolling;
  }
  const grantedHid = new Set();

  const hid = Object.assign(hidTarget, {
    onconnect: null,
    ondisconnect: null,
    async getDevices() {
      return (await pollHid()).filter((d) => grantedHid.has(d));
    },
    async requestDevice({ filters = [], desktopAuto = 0 } = {}) {
      // The usb module, started the first time (on macOS: its administrator
      // prompt). On Windows each allowed device gets WinUSB as it is seen
      // (pollHid: a UAC prompt, once per PC), also one that comes up while
      // this waits. An error there is the page's to show.
      try {
        await usb.list();
      } catch (e) { throw failure(e, 'NotAllowedError'); }
      hidStarted = true;
      hidDriverError = null;
      const listHid = async () => {
        const found = (await pollHid())
          .filter((d) => hidMatches(d, filters))
          .map((d) => ({ id: d, label: d.productName || 'USB HID device', detail: `${hex4(d.vendorId)}:${hex4(d.productId)}`, value: d }));
        if (!found.length && hidDriverError) throw hidDriverError;
        return found;
      };
      const one = desktopAuto > 0 ? await waitForOne(listHid, desktopAuto, () => hidDriverInstalled && hidDriverInstalled + DRIVER_SETTLE_MS) : 'several';
      const picked = one === 'several' ? await choose('Select the USB download gadget', listHid) : one?.value ?? null;
      if (!picked) return [];
      grantedHid.add(picked);
      return [picked];
    },
  });
  Object.defineProperty(navigator, 'hid', { value: hid, configurable: true, enumerable: true });
  setInterval(() => { if (grantedHid.size) pollHid(); }, 1000);

  // ---------------------------------------------------------------- links --
  // Links off the flasher's pages open in the system browser: this window
  // only shows the flasher (main.rs refuses other navigations too).
  const ours = (url) => url.origin === location.origin && url.pathname.startsWith(location.pathname.replace(/[^/]*$/, ''))
    || /^https:\/\/gehee\.github\.io\/fpvOS_(webapp|flasher)\//.test(url.href);
  document.addEventListener('click', (e) => {
    const a = e.target?.closest?.('a[href]');
    if (!a || e.defaultPrevented) return;
    const url = new URL(a.href, location.href);
    if (!/^https?:$/.test(url.protocol) || (ours(url) && a.target !== '_blank') || a.hasAttribute('download')) return;
    e.preventDefault();
    invoke('open_external', { url: url.href }).catch(() => {});
  }, true);
  const openWindow = window.open;
  window.open = (url, ...rest) => {
    try {
      const u = new URL(url, location.href);
      if (/^https?:$/.test(u.protocol)) { invoke('open_external', { url: u.href }).catch(() => {}); return null; }
    } catch { /* not a URL */ }
    return openWindow.call(window, url, ...rest);
  };
})();

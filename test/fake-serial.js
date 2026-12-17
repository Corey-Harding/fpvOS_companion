// A fake navigator.serial with a simulated Ascent device behind it, injected into
// the page by browser-check.mjs before app.js runs. It mimics how Chrome
// behaves: a reboot errors the readable stream, fires "disconnect", and the
// unit comes back as a new SerialPort with a "connect" event.
//
// window.__fake = { regrant: false } makes the rebooted unit missing from
// getPorts(), as when Chrome does not keep the permission.

(() => {
  const params = new URLSearchParams(location.search);
  const readyAt = Date.now() + Number(params.get('startupDelay') ?? 0);
  const type = params.get('device') ?? 'air';
  const rejectData = params.has('rejectData');
  const installFailure = params.has('installFailure');
  const VID = type === 'air' ? 0x1d76 : 0x1d75;
  // p1gnd: a P1 ground unit on fpvOS's updater; vrxpro: a VRX Pro running fpvOS from its card
  let custom = type === 'fpvos' || type === 'p1' || type === 'p1gnd' || type === 'vrxpro';
  const stockP1 = type === 'p1stock' || type === 'sdstock';   // a stock P1 / SteadyDigital on its Sirius serial port, not yet fpvOS
  const stockPid = type === 'sdstock' ? 0x0210 : 0x0101;
  const name = type === 'air' ? 'Ascent_H_Sky' : type === 'vrx' ? 'Ascent_VRX' : 'Ascent_VRX_Pro';
  const factory = { name, serial: 'FAKE0001', hardware: type === 'air' ? 'FPV-Ascent-Sky-482-V1.3-1.0'
    : type === 'vrx' ? 'FPV-Ascent-Gnd-485-V1.2-1.0' : 'HW_V1.0' };
  // ?installed=SHA256: an fpvOS updater that reports the bundle it installed
  let firmware = params.get('installed')
    ?? `${type === 'air' ? 'Ascent_H_Sky' : 'Ascent_G_Gnd'}_${params.get('fw') ?? (type === 'air' ? '18_21_10' : '17_5_3')}`;
  const staged = new Map();
  const fake = window.__fake = Object.assign({ regrant: true, bootMs: 600, log: [] }, window.__fake || {});
  // ?openFails=N: after the user picks a port again, it fails to open N times
  // (held by something else), then opens
  fake.openFailsLeft = Number(params.get('openFails') ?? 0);
  fake.starts = []; fake.rebootPayloads = [];
  const serial = new EventTarget();
  let A = null;   // protocol module, loaded on first use
  let granted = [];
  let device = null;

  function fire(type, port) {
    const ev = new Event(type);
    Object.defineProperty(ev, 'target', { value: port });
    serial.dispatchEvent(ev);
  }

  class FakePort extends EventTarget {
    constructor(dev) { super(); this.dev = dev; this.readable = null; this.writable = null; }

    getInfo() {
      if (this.dev.stockP1) return { usbVendorId: 0x1d6b, usbProductId: stockPid };
      // an fpvOS P1 in bridge mode: the running AR8030's ids, the serial port kept
      if (this.dev.custom && type === 'p1' && this.dev.mode === 'bridge') return { usbVendorId: 0x1d6b, usbProductId: 0x8030 };
      if (this.dev.custom && type === 'vrxpro') return { usbVendorId: 0x1d77, usbProductId: 0xa4a2 };
      return this.dev.custom ? { usbVendorId: 0x1d6b, usbProductId: 0x0104 } : { usbVendorId: VID, usbProductId: 0x0101 };
    }

    async open() {
      fake.opens = (fake.opens ?? 0) + 1;
      if (!this.dev.present || this.dev.port !== this) throw new DOMException('Failed to open serial port.', 'NetworkError');
      if (fake.requested && fake.openFailsLeft > 0) { fake.openFailsLeft--; throw new DOMException('Failed to open serial port.', 'NetworkError'); }
      if (this.readable) throw new DOMException('The port is already open.', 'InvalidStateError');
      A = A || await import('/transports/ascent.js');
      this.readable = new ReadableStream({ start: (c) => { this.ctrl = c; } });
      this.writable = new WritableStream({
        write: (chunk) => {
          if (!this.dev.present) throw new DOMException('The device has been lost.', 'NetworkError');
          this.dev.receive(chunk);
        },
      });
    }

    async close() {
      this.readable = null;
      this.writable = null;
    }

    lose() {
      try { this.ctrl?.error(new DOMException('The device has been lost.', 'NetworkError')); } catch { /* closed */ }
      this.readable = null;
      this.writable = null;
    }
  }

  class FakeUnit {
    constructor(mode) {
      this.mode = mode;
      this.answers = 0;
      this.custom = custom;
      this.stockP1 = stockP1;
      this.present = true;
      this.port = new FakePort(this);
      this.parser = null;
      this.status = 0;
    }

    send(f, payload = new Uint8Array(0)) {
      const out = A.encodeFrame({ cmd: f.cmd, seq: f.seq, payload, type: 2 });
      setTimeout(() => { try { this.port.ctrl?.enqueue(out); } catch { /* lost */ } }, 2);
    }

    struct(size, fill) {
      const p = new Uint8Array(size);
      const v = new DataView(p.buffer);
      fill((off, n) => v.setInt32(off, n, true), (off, s) => p.set(new TextEncoder().encode(s), off));
      return p;
    }

    receive(bytes) {
      // A stock P1 speaks U-Boot's raw USB protocol, not our frames: capture the
      // restart command enterP1Bootloader writes, the way detection relies on.
      // ?p1Deaf=N: stock still starting, it ignores the first N; then it restarts (leaves USB)
      if (this.stockP1) {
        fake.p1Restarts = (fake.p1Restarts ?? 0) + 1;
        if (fake.p1Restarts <= Number(params.get('p1Deaf') ?? 0)) return;
        fake.p1RebootRaw = Array.from(bytes);
        setTimeout(() => { this.present = false; this.port.lose(); fire('disconnect', this.port); }, 50);
        return;
      }
      this.parser = this.parser || new A.FrameParser({ maxPayload: 4 << 20 });
      for (const f of this.parser.push(bytes)) {
        fake.log.push(`${this.mode} ${A.cmdName(f.cmd)} seq ${f.seq} crc ${f.crcOk}`);
        this.handle(f);
      }
    }

    handle(f) {
      const C = A.CMD;
      if (f.cmd === C.FIND_DEVICE) {
        if (Date.now() < readyAt) return;
        if (this.custom) return this.send(f, this.struct(300, (i32, str) => {
          // ?p1Version=V&p1Temp=C: a P1 updater that reports its image's version and SoC temperature
          // (by default a build with the root on flash: fpvOS refuses the others' bundles)
          i32(0, 1 << 20); str(4, type === 'p1' && params.get('p1Version') || (type === 'p1' || type === 'p1gnd' ? '2026.11.beta1+gee0531f0' : 'development')); str(36, 'fpvOS updater');
          // ?unitTree=: the updater's device tree after the name (fpvOS from 12-17)
          if (type === 'p1gnd' && params.get('unitTree')) str(68, params.get('unitTree'));
          // (window.__fake.temp changes it while the page runs; ?unitTemp=C on a P1 ground unit too)
          const temp = fake.temp ?? Number(params.get(type === 'p1' ? 'p1Temp' : 'unitTemp') || 0);
          if ((type === 'p1' || type === 'p1gnd') && temp) i32(100, temp);
          str(104, /^[a-f0-9]{64}$/.test(firmware) ? firmware : 'fpvOS unsigned development updates');
          str(168, type === 'p1' ? 'fpvos-p1-air' : type === 'p1gnd' ? 'fpvos-p1-gnd' : type === 'vrxpro' ? 'fpvos-ascent-vrx-pro' : 'fpvos-ar9311'); str(200, type === 'p1' ? 'P1_SKY' : type === 'p1gnd' ? 'P1_GND' : type === 'vrxpro' ? 'ASCENT_VRX_PRO' : 'Gnd485'); str(236, { clean: 'clean RAM mode', bridge: 'bridge mode' }[this.mode] ?? 'normal mode');
        }));
        const current = this.mode === 'unlocked' && !params.has('unlockFails') ? 'Ascent_G_Gnd_0_0_0' : firmware;
        // ?airFpvos=VERSION: an air unit on fpvOS's updater (its version in the
        // SDK field), which keeps the unit's identity in update mode too
        // ?installsFpvos=VERSION: one once an image is installed (restarted into)
        const airFpvos = type === 'air' && !fake.stockBooted && (params.get('airFpvos') || fake.fpvosInstalled);
        const airClean = type === 'air' && this.mode === 'clean' && !airFpvos;
        return this.send(f, this.struct(300, (i32, str) => {
          i32(0, 1 << 20); str(4, airFpvos || (airClean ? '' : current.split('_').slice(-3).join('.'))); str(36, airClean ? 'Ascent' : factory.name); i32(100, airClean ? 0 : 51);
          str(104, current); str(168, airClean || type === 'vrx' && this.mode !== 'normal' ? '' : factory.serial);
          str(200, airClean ? 'FPV-Edu-Sky-V0.0-0.0' : type === 'vrx' && this.mode !== 'normal' ? 'FPV-Ascent-Gnd-485-V0.0-0.0' : factory.hardware);
          if (this.mode === 'unbridging' && ++this.answers > Number(params.get('modeLag'))) this.mode = 'normal';
          str(236, airFpvos ? ({ clean: 'clean RAM mode', bridge: 'bridge mode', unbridging: 'bridge mode' }[this.mode] ?? 'normal mode') : 'OK');
        }));
      }
      if (f.cmd === C.REBOOT) {
        const request = new TextDecoder().decode(f.payload).replace(/\0.*$/s, '');
        // fpvOS's updater on an air unit: "stock", the other bank's stock from
        // 2026.11 on; ?airOtherBank=fpvos: an fpvOS update wrote over it
        if (type === 'air' && params.get('airFpvos') && !fake.stockBooted && request === 'stock') {
          const m = /^(\d{4})\.(\d{1,2})/.exec(params.get('airFpvos'));
          const why = !m || +m[1] * 12 + +m[2] <= 2026 * 12 + 10 ? 'stock return unsupported or preparation failed'
            : params.get('airOtherBank') === 'fpvos' ? 'no stock firmware: the other bank holds fpvOS' : null;
          this.send(f, this.struct(68, (i32, str) => { i32(0, why ? -1 : 0); str(4, why ?? 'rebooting into stock firmware'); }));
          fake.rebootPayloads.push(request);
          if (!why) { fake.stockBooted = true; reboot('normal'); }
          return;
        }
        // fpvOS's updater on an air unit: its device modes (fpvOS_usb), each a new
        // USB device; ?refuseMode=1 refuses them
        if (type === 'air' && params.get('airFpvos') && ['bridge', 'normal', 'reboot'].includes(request)
          || type === 'p1' && ['bridge', 'normal'].includes(request)) {
          const refused = params.has('refuseMode') || request === 'bridge' && this.mode !== 'normal';
          this.send(f, this.struct(68, (i32, str) => { i32(0, refused ? -1 : 0); str(4, refused ? 'bridge mode unsupported or failed to start' : 'OK'); }));
          fake.rebootPayloads.push(request);
          // ?modeLag=N: back from bridge, the unit still says bridge for N answers
          if (!refused) reboot(request === 'bridge' ? 'bridge' : this.mode === 'bridge' && params.get('modeLag') ? 'unbridging' : 'normal');
          return;
        }
        this.send(f, this.custom ? this.struct(68, (i32, str) => { i32(0,0); str(4, type === 'p1' && request === 'clean' ? 'rebooting into clean RAM mode' : 'OK'); }) : undefined);
        fake.rebootPayloads.push(request);
        if (this.custom && request === 'clean') { if (type === 'p1') return reboot('clean'); this.mode = 'clean'; return; }
        let mode = request === 'clean' ? 'clean' : 'normal';
        if (request === 'normal' && staged.has('/factory/sirius-clean-system-flag')) {
          const flag = new TextDecoder().decode(staged.get('/factory/sirius-clean-system-flag'));
          const scriptPath = /^web:(\/usrdata\/fpvos-unlock-[a-f0-9]{32}\.sh)\n$/.exec(flag)?.[1];
          if (flag === 'web:/usrdata/fpvos-bootstrap.sh\n' && staged.has('/usrdata/fpvos-update') && staged.has('/usrdata/fpvos-bootstrap.sh')) {
            custom = true; mode = 'clean'; fake.bootstrap = true;
            staged.delete('/usrdata/fpvos-update'); staged.delete('/usrdata/fpvos-bootstrap.sh');
          } else mode = scriptPath && staged.has(scriptPath) ? 'unlocked' : 'clean';
          staged.delete('/factory/sirius-clean-system-flag'); staged.delete(scriptPath);
        }
        return reboot(mode);
      }
      if (f.cmd === C.REMOTE_UPGRADE) {
        this.file = null;
        return this.send(f, this.struct(68, (i32, str) => { i32(0, 0); str(4, 'OK'); }));
      }
      if (f.cmd === C.FILE_START) {
        const v = new DataView(f.payload.buffer, f.payload.byteOffset);
        this.file = { md5: new TextDecoder().decode(f.payload.subarray(0, 32)), length: v.getInt32(64, true), parts: [], got: 0 };
        fake.remotePath = new TextDecoder().decode(f.payload.subarray(72, 200)).replace(/\0.*$/s, '');
        this.file.path = fake.remotePath;
        fake.starts.push(fake.remotePath);
        return this.send(f, this.struct(68, (i32, str) => { i32(0, 0); str(4, 'OK'); }));
      }
      if (f.cmd === C.FILE_DATA) {
        this.file.parts.push(f.payload);
        this.file.got += f.payload.length;
        if (!this.file.path.endsWith('.img')) {
          const all = new Uint8Array(this.file.got); let offset = 0;
          for (const p of this.file.parts) { all.set(p, offset); offset += p.length; }
          staged.set(this.file.path, all);
        }
        return this.send(f, this.struct(80, (i32, str) => {
          i32(0, type === 'air' ? 0 : f.payload.length); i32(4, this.file.got); i32(8, this.file.length);
          i32(12, rejectData ? -1 : 0); str(16, rejectData ? 'write failed' : 'OK');
        }));
      }
      if (f.cmd === C.FILE_END) {
        const all = new Uint8Array(this.file.got);
        let o = 0;
        for (const p of this.file.parts) { all.set(p, o); o += p.length; }
        const ok = A.md5hex(all) === this.file.md5;
        fake.md5ok = ok;
        if (this.custom) {
          crypto.subtle.digest('SHA-256', all).then((digest) => {
            this.nextFirmware = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2,'0')).join('');
            this.send(f, this.struct(80, (i32, str) => {
              i32(4,this.file.got); i32(8,this.file.length); i32(12,ok?0:-1); str(16,ok?'transfer verified; query status':'md5 fail');
            }));
          });
          return;
        }
        this.nextFirmware = this.file.path.slice(this.file.path.lastIndexOf('/') + 1).replace(/\.img$/, '');
        if (params.has('enforceRollback') && this.mode !== 'unlocked') {
          const have = firmware.split('_').slice(-3).map(Number), want = this.nextFirmware.split('_').slice(-3).map(Number);
          for (let i = 0; i < 3; i++) if (want[i] !== have[i]) { this.rollbackRejected = want[i] < have[i]; break; }
        }
        return this.send(f, this.struct(80, (i32, str) => { i32(12, ok ? 0 : -1); str(16, ok ? 'OK' : 'md5 fail'); }));
      }
      if (f.cmd === C.UPGRADE_STATUS) {
        const failed = installFailure || this.rollbackRejected;
        this.status = Math.min(100, this.status + 25);
        this.send(f, this.struct(72, (i32, str) => {
          i32(0, failed ? 0 : this.status); i32(4, failed ? -6 : this.custom ? this.status === 100 ? 4 : 3 : 0);
          if (!failed) str(8, 'WRITING');
        }));
        if (!failed && this.status >= 100) {
          firmware = this.nextFirmware;
          if (type === 'air') {
            if (params.get('installsFpvos')) fake.fpvosInstalled = params.get('installsFpvos');
            const lite = firmware === 'Ascent_H_Sky_18_21_10';
            Object.assign(factory, { name: lite ? 'Ascent_lite' : 'Ascent_H_Sky', serial: lite ? '1_FAKE0001' : 'FAKE0001',
              hardware: `FPV-Ascent-Sky-482-V1.3-${lite ? '1.1' : '1.0'}` });
          }
          if (!this.custom) setTimeout(() => reboot('normal'), 50);
        }
        return undefined;
      }
      // an fpvOS goggle's clock and zone (the P1 ground units keep the time
      // on a battery clock; ?noBatteryClock for one that does not)
      if ((f.cmd === C.SET_LOCATION || f.cmd === C.SET_TIME) && this.custom && this.mode === 'normal') {
        (fake.clockRequests ??= []).push(f.cmd);
        if (f.cmd === C.SET_TIME) fake.clockSet = Number(new DataView(f.payload.buffer, f.payload.byteOffset, 8).getBigUint64(0, true));
        return this.send(f, this.struct(68, (i32, str) => {
          i32(0, 0); str(4, f.cmd === C.SET_TIME ? params.get('noBatteryClock') ? 'set until power-off: no battery clock' : 'set, and kept by the battery clock' : 'OK');
        }));
      }
      // an fpvOS goggle's settings (hud-config.js), as kestrel-gnd keeps them;
      // ?noConfig for an fpvOS too old to know them, ?configRefuse=TEXT for a
      // change it refuses with that reason
      if ((f.cmd === C.GET_CONFIG || f.cmd === C.SET_CONFIG) && this.custom && this.mode === 'normal' && !params.has('noConfig')) {
        const cfg = fake.config ??= { left: { big: 'voltage', small: 'current', small2: 'none', bar1: 'cell', bar2: 'sag', row1: 'flight', row2: 'receiver' },
          right: { big: 'speed', small: 'distance', small2: 'snr', bar1: 'rc', bar2: 'video', row1: 'air_unit', row2: 'video_link' } };
        const defaults = { canopy_left_big: 'voltage', canopy_left_small: 'current', canopy_left_small2: 'none', canopy_left_bar1: 'cell',
          canopy_left_bar2: 'sag', canopy_left_row1: 'flight', canopy_left_row2: 'receiver', canopy_right_big: 'speed',
          canopy_right_small: 'distance', canopy_right_small2: 'snr', canopy_right_bar1: 'rc', canopy_right_bar2: 'video',
          canopy_right_row1: 'air_unit', canopy_right_row2: 'video_link' };
        if (f.cmd === C.SET_CONFIG) {
          const text = new TextDecoder().decode(f.payload);
          (fake.configSets ??= []).push(text);
          const refuse = params.get('configRefuse');
          if (!refuse) for (const line of text.split('\n')) {
            const m = /^canopy_(left|right)_(\w+): (\w+)$/.exec(line);
            if (m) cfg[m[1]][m[2]] = m[3] === 'default' ? defaults[`canopy_${m[1]}_${m[2]}`] : m[3];
          }
          return this.send(f, this.struct(68, (i32, str) => { i32(0, refuse ? -1 : 0); str(4, refuse || 'OK'); }));
        }
        const text = ['format: 1', ...['left', 'right'].flatMap((side) => Object.entries(cfg[side]).map(([spot, id]) => `canopy_${side}_${spot}: ${id}`)),
          'fields.figure: voltage,current,speed,distance,snr,altitude,link_quality,rssi,battery_percent,satellites,flight_timer',
          'fields.track: cell,sag,rc,video,battery', 'fields.row: flight,receiver,air_unit,video_link', ''].join('\n');
        const body = new TextEncoder().encode(text), out = new Uint8Array(4 + body.length);
        out.set(body, 4);
        return this.send(f, out);
      }
      // ?stockRoot=SHA256: a VRX on fpvOS that reports the stock system it keeps
      if (f.cmd === C.STOCK_ROOT && this.custom && params.get('stockRoot')) {
        return this.send(f, this.struct(68, (i32, str) => { i32(0, 0); str(4, params.get('stockRoot')); }));
      }
      return this.send({ ...f, cmd: C.UNKNOWN });
    }
  }

  function reboot(mode) {
    setTimeout(() => {
      const old = device;
      old.present = false;
      old.port.lose();
      granted = granted.filter((p) => p !== old.port);
      fire('disconnect', old.port);
      setTimeout(() => {
        device = new FakeUnit(mode);
        fake.mode = mode;
        if (fake.regrant) {
          granted.push(device.port);
          fire('connect', device.port);
        }
      }, fake.bootMs);
    }, 20);
  }

  // The Flasher Companion app's hand-off: the unit leaves its stock port and
  // its fpvOS installer comes up on fpvOS's USB id, a port this page was
  // allowed before (the app holds it; the page must leave it alone).
  // The cable pulled: the unit gone, and not back.
  fake.unplug = () => {
    const old = device;
    old.present = false;
    old.port.lose();
    granted = granted.filter((p) => p !== old.port);
    fire('disconnect', old.port);
  };
  // Another unit plugged in beside the first: a port this page was allowed
  // before, on fpvOS (the first stays as it is).
  fake.another = () => {
    const unit = new FakeUnit('normal');
    unit.custom = true;
    unit.stockP1 = false;
    granted.push(unit.port);
    fire('connect', unit.port);
  };
  fake.installerUp = () => {
    const old = device;
    old.present = false;
    granted = granted.filter((p) => p !== old.port);
    fire('disconnect', old.port);
    const unit = new FakeUnit('normal');
    unit.custom = true;
    unit.stockP1 = false;
    device = unit;
    granted.push(unit.port);
    fake.opens = 0;
    fire('connect', unit.port);
  };

  // ?airMode=bridge|clean: an fpvOS air unit found in that device mode
  device = new FakeUnit(params.get('airMode') ?? 'normal');
  granted = [device.port];
  fake.mode = device.mode;

  serial.getPorts = async () => granted.slice();
  serial.requestPort = async () => {
    fake.requested = (fake.requested || 0) + 1;
    if (!granted.includes(device.port)) granted.push(device.port);
    return device.port;
  };
  Object.defineProperty(navigator, 'serial', { value: serial, configurable: true });
})();

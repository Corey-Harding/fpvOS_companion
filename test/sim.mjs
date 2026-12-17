// A fake Ascent device behind a fake link, for the Node tests. It plays the
// updater's side as the PC tool expects it; what the real unit does beyond
// that is unknown, so keep this simple.

import { createHash } from 'node:crypto';
import {
  CMD, FrameParser, encodeFrame, sleep,
} from '../transports/ascent.js';
import { firmwareVersion, compareVersions } from '../firmware.js';

const te = new TextEncoder();
const td = new TextDecoder();

function struct(size, fill) {
  const p = new Uint8Array(size);
  const v = new DataView(p.buffer);
  fill({
    i32: (off, n) => v.setInt32(off, n, true),
    str: (off, s) => p.set(te.encode(s), off),
  });
  return p;
}

export class SimUnit {
  constructor(opts = {}) {
    this.opts = {
      firmware: 'Ascent_H_Sky_18_21_10',
      name: 'Ascent_H_Sky',
      hardware: 'HW_V1.0',
      serial: 'SIM0001',
      bootMs: 50,
      installSteps: 5,
      dropReply: new Set(),      // commands whose first reply is lost
      junk: false,               // send noise before replies
      split: 0,                  // deliver replies in pieces of this size
      badMd5: false,
      installFirmware: true,
      ...opts,
    };
    this.mode = 'normal';
    this.present = true;
    this.link = null;
    this.parser = new FrameParser({ maxPayload: 4 << 20 });
    this.file = null;
    this.received = [];          // commands seen
    this.status = 0;
    this.staged = new Map();
    this.starts = [];
  }

  receive(bytes) {
    for (const f of this.parser.push(bytes)) {
      if (!f.crcOk) throw new Error(`sim: bad CRC from host on ${f.cmd}`);
      this.received.push(f.cmd);
      this.handle(f);
    }
  }

  reply(f, payload = new Uint8Array(0)) {
    if (this.opts.dropReply.has(f.cmd)) {
      this.opts.dropReply.delete(f.cmd);
      return;
    }
    let out = encodeFrame({ cmd: f.cmd, seq: f.seq, payload, type: 2 });
    if (this.opts.junk) out = Uint8Array.from([...te.encode('junk\n'), ...out]);
    const link = this.link;
    const n = this.opts.split || out.length;
    // one reply after another, as a serial port sends them
    this.sending = (this.sending ?? Promise.resolve()).then(() => sleep(1)).then(async () => {
      for (let i = 0; i < out.length; i += n) {
        link?.deliver(out.slice(i, i + n));
        await sleep(0);
      }
    });
  }

  handle(f) {
    switch (f.cmd) {
      case CMD.FIND_DEVICE:
        const info = this.mode === 'unlocked' ? { ...this.opts, firmware: 'Ascent_G_Gnd_0_0_0', serial: '', hardware: 'FPV-Ascent-Gnd-485-V0.0-0.0', sdk: '0.0.0' }
          : this.mode === 'clean' ? { ...this.opts, ...this.opts.cleanInfo } : this.opts;
        return this.reply(f, struct(300, ({ i32, str }) => {
          i32(0, 1 << 20);
          str(4, info.sdk ?? 'v1.0');
          str(36, info.name);
          i32(100, info.cpuTemp ?? 48);
          str(104, info.firmware);
          str(168, info.serial);
          str(200, info.hardware);
          i32(232, info.status ?? 0); str(236, info.detail ?? 'OK');
        }));
      case CMD.REBOOT: {
        this.reply(f);
        const mode = td.decode(f.payload).replace(/\0+$/, '');
        let next = mode === 'clean' ? 'clean' : 'normal';
        if (mode === 'normal' && this.staged.has('/factory/sirius-clean-system-flag')) {
          const flag = td.decode(this.staged.get('/factory/sirius-clean-system-flag'));
          const scriptPath = /^web:(\/usrdata\/fpvos-unlock-[a-f0-9]{32}\.sh)\n$/.exec(flag)?.[1];
          const script = scriptPath && this.staged.get(scriptPath);
          this.staged.delete('/factory/sirius-clean-system-flag');
          if (scriptPath) this.staged.delete(scriptPath);
          next = script && td.decode(script).includes('APP_VERSION=0.0.0') && !this.opts.unlockFails ? 'unlocked' : 'clean';
        }
        return this.reboot(next);
      }
      case CMD.REMOTE_UPGRADE:
        if (this.mode !== 'clean' && this.mode !== 'unlocked' && !this.opts.allowNormalPrepare) return undefined;
        this.file = null;
        return this.reply(f, struct(68, ({ i32, str }) => { i32(0, 0); str(4, 'OK'); }));
      case CMD.FILE_START: {
        const p = f.payload;
        const v = new DataView(p.buffer, p.byteOffset);
        const s = (off, len) => td.decode(p.subarray(off, off + len)).replace(/\0.*$/s, '');
        this.file = { md5: s(0, 64), length: v.getInt32(64, true), path: s(72, 128), local: s(200, 128), chunks: [] };
        this.starts.push(this.file.path);
        return this.reply(f, struct(68, ({ i32, str }) => {
          i32(0, this.opts.rejectStaging && !this.file.path.endsWith('.img') ? -1 : 0); str(4, 'OK');
        }));
      }
      case CMD.FILE_DATA: {
        this.file.chunks.push(f.payload);
        const cur = this.file.chunks.reduce((n, c) => n + c.length, 0);
        if (!this.file.path.endsWith('.img')) this.staged.set(this.file.path, new Uint8Array(Buffer.concat(this.file.chunks)));
        return this.reply(f, struct(80, ({ i32, str }) => {
          i32(0, this.opts.dataAckLength ?? f.payload.length); i32(4, this.opts.badDataCount ? cur + 1 : cur);
          i32(8, this.file.length + (this.opts.badDataTotal ? 1 : 0)); i32(12, this.opts.rejectData ? -1 : 0); str(16, this.opts.rejectData ? 'write failed' : 'OK');
        }));
      }
      case CMD.FILE_END: {
        const data = Buffer.concat(this.file.chunks);
        this.file.data = data;
        const md5 = createHash('md5').update(data).digest('hex');
        const ok = !this.opts.badMd5 && md5 === this.file.md5 && data.length === this.file.length;
        this.rollbackRejected = this.opts.enforceRollback && compareVersions(firmwareVersion(this.file.path.replace(/\.img$/, '')),
          this.mode === 'unlocked' ? [0, 0, 0] : firmwareVersion(this.opts.firmware)) < 0;
        return this.reply(f, struct(80, ({ i32, str }) => {
          i32(8, data.length); i32(12, ok ? 0 : -1); str(16, ok ? 'OK' : 'md5 check fail');
        }));
      }
      case CMD.UPGRADE_STATUS: {
        this.status = Math.min(100, this.status + Math.ceil(100 / this.opts.installSteps));
        this.reply(f, struct(72, ({ i32, str }) => {
          i32(0, this.rollbackRejected ? 0 : this.opts.installPercent ?? this.status); i32(4, this.rollbackRejected ? -6 : this.opts.installStatus ?? 0);
          str(8, this.opts.installDetail ?? (this.status >= 100 ? 'SUCCESS' : 'WRITING'));
        }));
        // goneAt: its cable pulled at that percent, never back
        if (this.opts.goneAt && this.status >= this.opts.goneAt) { this.present = false; setTimeout(() => this.link?.lost(), 5); return undefined; }
        if (this.status >= 100 && !this.rollbackRejected && !(this.opts.installStatus < 0)) {
          if (this.opts.installFirmware) this.opts.firmware = this.file.path.slice(this.file.path.lastIndexOf('/') + 1).replace(/\.img$/, '');
          setTimeout(() => this.reboot('normal'), 20);
        }
        return undefined;
      }
      // An fpvOS goggle's settings for the configurator (hud-config.js), as
      // kestrel-gnd keeps them: only when opts.config (its "current") is set.
      case CMD.GET_CONFIG:
        if (this.opts.config == null) return this.reply({ ...f, cmd: CMD.UNKNOWN });
        return this.reply(f, Uint8Array.from([0, 0, 0, 0, ...te.encode(this.opts.config)]));
      case CMD.SET_CONFIG: {
        if (this.opts.config == null) return this.reply({ ...f, cmd: CMD.UNKNOWN });
        this.configSet = td.decode(f.payload);
        const refuse = this.opts.configRefuse?.(this.configSet);
        if (!refuse) {
          for (const line of this.configSet.split('\n')) {
            const m = /^(canopy_\w+): (\w+)$/.exec(line);
            if (!m) continue;
            const value = m[2] === 'default' ? this.opts.configDefaults?.[m[1]] ?? m[2] : m[2];
            this.opts.config = this.opts.config.replace(new RegExp(`^${m[1]}: .*$`, 'm'), `${m[1]}: ${value}`);
          }
        }
        return this.reply(f, struct(68, ({ i32, str }) => { i32(0, refuse ? -1 : 0); str(4, refuse || 'OK'); }));
      }
      default:
        return this.reply({ ...f, cmd: CMD.UNKNOWN });
    }
  }

  reboot(mode) {
    setTimeout(() => {
      this.present = false;
      this.link?.lost();
      setTimeout(() => { this.mode = mode; this.present = true; }, this.opts.bootMs);
    }, 10);
  }
}

export class SimLink {
  constructor(unit) {
    this.unit = unit;
    this.onBytes = null;
    this.onClose = null;
    this.closed = Promise.resolve();
    this.isOpen = false;
  }

  async open() {
    if (!this.unit.present) throw new Error('sim: no device');
    this.isOpen = true;
    this.unit.link = this;
    this.unit.parser.reset();
    this.closed = new Promise((r) => { this.markClosed = r; });
  }

  deliver(bytes) { if (this.isOpen) this.onBytes?.(bytes); }

  lost() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.markClosed();
    this.onClose?.();
  }

  async write(bytes) {
    if (!this.isOpen) throw new Error('sim: port closed');
    this.unit.receive(bytes);
  }

  async close() { this.lost(); }

  async reopen({ timeoutMs = 5000 } = {}) {
    await this.close();
    const deadline = Date.now() + Math.min(timeoutMs, this.unit.opts.reopenCapMs ?? Infinity);
    while (Date.now() < deadline) {
      try { return await this.open(); } catch { await sleep(10); }
    }
    throw new Error('sim: the unit did not come back');
  }
}

export async function openSimulatedDevice(profile, opts = {}, log) {
  const unit = new SimUnit(opts), link = new SimLink(unit);
  await link.open();
  const session = profile.transport.protocol.createSession(link, log, profile.transport);
  return { unit, link, session, info: await session.deviceInfo() };
}

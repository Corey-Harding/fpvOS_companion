// fpvOS uses the same framing, but different ACK text, completion and reboot rules.
import { CMD, cmdName, rebootPayload, encodeFileStart, parseFileAck, parseUpgradeStatus,
  sendFileChunks, sleep, withTimeout, TimeoutError, LinkLostError } from '../transports/ascent.js';
import { AR9311_BOOTSTRAP } from './ar9311-bootstrap.js';

async function control(ctx, cmd, payload) {
  const f = await ctx.session.request(cmd, payload, { retryMs: 0, timeoutMs: 30000 });
  const detail = f.payload.length >= 4 ? new TextDecoder().decode(f.payload.subarray(4, 68)).replace(/\0.*$/s, '') : '';
  if (!f.crcOk || f.payload.length !== 68) {
    throw new Error(`fpvOS ${cmdName(cmd)} reply damaged (${f.crcOk ? `${f.payload.length} bytes` : 'bad CRC'}).`);
  }
  const status = new DataView(f.payload.buffer, f.payload.byteOffset).getInt32(0, true);
  // the unit's own reason, e.g. "clean-mode preparation failed" or "invalid size or destination"
  if (status !== 0) throw new Error(`fpvOS refused ${cmdName(cmd)} (status ${status}): ${detail || 'no reason given'}.`);
  return detail;
}

export const RECONNECT_ASK_MS = 10000;

async function reconnect(ctx, usb = ctx.profile.meta.usb, matches = ctx.profile.meta.identity.matches) {
  const { session, profile } = ctx;
  await withTimeout(session.link.closed, profile.transport.timeouts.reboot, 'fpvOS did not disconnect for reboot.');
  session.reset();
  await session.link.reopen({ timeoutMs: profile.transport.timeouts.normalBoot, filters: usb,
    acceptDevice: async () => {
      session.reset();
      session.attach(session.link);
      // 10 s: a unit just booted can take ~4 s to answer, and a shorter wait
      // closed the port before it did, again and again (a P1 Air, Windows).
      return matches(await session.deviceInfo({ timeoutMs: RECONNECT_ASK_MS }));
    },
    acceptPort: (info) => usb.some((u) => u.usbVendorId === info.usbVendorId && u.usbProductId === info.usbProductId) });
  session.attach(session.link);
  return session.deviceInfo({ timeoutMs: 15000 });
}

export async function FPVOS_PREPARE(ctx) {
  if (ctx.plan.bootstrapSelected) await AR9311_BOOTSTRAP(ctx);
  ctx.step('clean', 0.02, 'Preparing fpvOS RAM recovery');
  const detail = await control(ctx, CMD.REBOOT, rebootPayload('clean'));
  const info = detail.startsWith('rebooting into ') ? await reconnect(ctx) : await ctx.session.deviceInfo();
  if (!ctx.profile.meta.identity.matches(info) || info.detail !== 'clean RAM mode') throw new Error('fpvOS clean recovery identity was not verified.');
  // the recovery that installs: a P1's from before the root moved to flash refuses the bundle
  const refused = ctx.profile.meta.installIssues?.(info, { developer: !!ctx.options.developer }).find((i) => i.level === 'error');
  if (refused) throw new Error(refused.text);
  ctx.runtime.updateInfo = info;
  ctx.runtime.updateVerified = true;
  if (!Number.isInteger(info.maxChunk) || info.maxChunk < 1) throw new Error('Invalid recovery transfer chunk limit.');
  ctx.runtime.chunkSize = Math.min(info.maxChunk, ctx.profile.transport.maxChunk);
}

// A serial-port reconfiguration mid-transfer (on Linux, ModemManager's AT probe
// does exactly this a few seconds after the port appears) kills the in-flight
// bulk writes: the unit's reader stays stuck waiting for the lost tail of a
// chunk and the page's request times out. Resending the stuck chunk feeds that
// read — the shifted completion earns a CRC-mismatch reply and the receiver's
// frame scanner drops the leftover bytes — and one more send then lands on a
// clean frame boundary and is written, so the bundle resumes seamlessly. A
// receiver that stops answering at all is reset with REMOTE_UPGRADE and the
// bundle restarts from its start.
const STALL_FEEDS = 2;
const STALL_RESTARTS = 2;

function isStallFailure(e) {
  return e instanceof TimeoutError || /rejected or miscounted chunk/.test(e?.message || '');
}

async function resumeStalledChunk(ctx, off) {
  const part = ctx.image.bytes.subarray(off, Math.min(off + ctx.runtime.chunkSize, ctx.image.bytes.length));
  for (let feed = 0; feed < STALL_FEEDS; feed++) {
    try {
      const f = await ctx.session.request(CMD.FILE_DATA, part, { timeoutMs: 20000, retryMs: 0 });
      const ack = parseFileAck(f.payload);
      if (f.crcOk && ack.status === 0 && ack.detail === 'OK' && ack.length === part.length
        && ack.cursize === off + part.length && ack.totalsize === ctx.image.bytes.length) return off + part.length;
    } catch (e) {
      if (e instanceof LinkLostError) throw e;
    }
    // A rejected or unanswered feed is the stuck read completing over shifted
    // bytes; give the receiver a beat to drop the garbage, then send it again.
    await sleep(750);
  }
  return null;
}

export async function FPVOS_TRANSFER(ctx) {
  await control(ctx, CMD.REMOTE_UPGRADE);
  ctx.checkCancelled();
  const legacy = ctx.runtime.updateInfo.name === 'fpvOS AR9311 updater';
  const fileStart = encodeFileStart({ md5hex: ctx.image.md5, length: ctx.image.bytes.length,
    remotePath: legacy ? '/tmp/pc/fpvos-ar9311.fwu' : '/tmp/pc/fpvos.fwu', localPath: '/fpvos-flasher/fpvos.fwu' });
  await control(ctx, CMD.FILE_START, fileStart);
  let off = 0;
  for (let restarts = 0; ; ) {
    try {
      await sendFileChunks(ctx.session, { bytes: ctx.image.bytes, chunkSize: ctx.runtime.chunkSize,
        fromOffset: off, timeoutMs: ctx.profile.transport.timeouts.data, signal: ctx.signal, strictCrc: true,
        onChunk: ({ sent }) => { off = sent; ctx.step('upload', 0.08 + 0.72 * sent / ctx.image.bytes.length, 'Sending fpvOS bundle'); } });
      break;
    } catch (e) {
      if (e instanceof LinkLostError || !isStallFailure(e) || restarts >= STALL_RESTARTS) throw e;
      restarts++;
      ctx.report.log(`The unit stalled mid-bundle at byte ${off} (${e.message}); resending the chunk.`, 'warn');
      const resumed = await resumeStalledChunk(ctx, off);
      if (resumed != null) { off = resumed; continue; }
      ctx.report.log('The receiver stopped answering the resend; restarting the bundle transfer.', 'warn');
      await control(ctx, CMD.REMOTE_UPGRADE);
      ctx.checkCancelled();
      await control(ctx, CMD.FILE_START, fileStart);
      off = 0;
    }
  }
  ctx.checkCancelled();
  ctx.runtime.updateTriggered = true;
  // Single-shot: the ACK is not installation completion and may be lost after writes begin.
  let f;
  try {
    f = await ctx.session.request(CMD.FILE_END, undefined, { timeoutMs: 120000, retryMs: 0 });
  } catch (e) {
    if (!(e instanceof TimeoutError)) throw e;
    ctx.report.log('Finalization ACK was lost; querying installation status without resending FileEnd.', 'warn');
    return;
  }
  const ack = parseFileAck(f.payload);
  if (!f.crcOk || f.payload.length !== 80 || ack.status !== 0
    || ack.cursize !== ctx.image.bytes.length || ack.totalsize !== ctx.image.bytes.length) throw new Error(`fpvOS rejected bundle finalization: ${ack.detail || 'invalid ACK'}`);
}

export const QUIET_INSTALL_MS = 60000;
export async function FPVOS_INSTALL(ctx) {
  const deadline = Date.now() + ctx.profile.transport.timeouts.install;
  // A status asked for and not answered is asked for again (it changes nothing
  // on the unit), and a unit silent while it writes is waited for: one late
  // reply used to end the install as failed, with the unit left writing and
  // never told to restart. Silent for a minute, it is given up on.
  let quiet = 0;
  for (;;) {
    let f;
    try {
      f = await ctx.session.request(CMD.UPGRADE_STATUS);
    } catch (e) {
      if (!(e instanceof TimeoutError)) throw e;
      quiet ||= Date.now();
      if (Date.now() - quiet >= QUIET_INSTALL_MS || Date.now() >= deadline) throw e;
      ctx.report.log('no installation status from the unit yet; asking again', 'warn');
      continue;
    }
    quiet = 0;
    const s = parseUpgradeStatus(f.payload);
    if (!f.crcOk || f.payload.length !== 72 || !Number.isInteger(s.percent) || s.percent < 0 || s.percent > 100) throw new Error('Invalid fpvOS installation status.');
    if (s.status < 0) throw new Error(`fpvOS installation failed (${s.status}): ${s.detail}`);
    if (s.status === 4 && s.percent === 100) { ctx.runtime.installComplete = true; return; }
    if (s.status !== 3) throw new Error(`fpvOS has not installed the bundle (state ${s.status}): ${s.detail}`);
    if (Date.now() >= deadline) throw new Error('fpvOS installation timed out; retain power and inspect recovery status.');
    ctx.step('install', 0.8 + 0.18 * s.percent / 100, s.detail);
    await sleep(ctx.profile.transport.timeouts.poll);
  }
}

export async function FPVOS_REBOOT_VERIFY(ctx) {
  ctx.step('restart', 0.98, 'Rebooting and verifying installed firmware');
  await control(ctx, CMD.REBOOT, rebootPayload('reboot'));
  const after = await reconnect(ctx, ctx.image.parsed.kind === 1 ? [{ usbVendorId: 0x1d75, usbProductId: 0x0101 }] : ctx.profile.meta.usb,
    ctx.image.parsed.kind === 1 ? (info) => info.name === 'Ascent_VRX' : ctx.profile.meta.identity.matches);
  if (ctx.image.parsed.kind === 1) {
    // Restoration keeps the stock root and data. No package hash is reported by stock.
    if (after.name !== 'Ascent_VRX' || !/^Ascent_G_Gnd_\d+_\d+_\d+$/.test(after.firmware)
      || !/^FPV-Ascent-Gnd-485-V\d+\.\d+-\d+\.\d+$/.test(after.hardware)
      || !after.serial || after.status !== 0) throw new Error('Original-stock restoration completed, but stock boot identity was not verified.');
  } else if (!ctx.profile.meta.identity.matches(after) || after.firmware !== ctx.image.parsed.sha256) {
    throw new Error(ctx.profile.meta.identity.matches(after) && after.detail === 'clean RAM mode'
      ? 'The unit rebooted into update mode: the installed package was not activated. Connect and install it again; if it happens again, power-cycle the unit and retry.'
      : 'fpvOS installed package SHA-256 was not verified after reboot.');
  }
  ctx.runtime.finalInfo = after;
  ctx.runtime.postflashVerified = true;
}

// The standard Ascent VRX (AR9311, Gnd485) talking to the fpvOS update service
// (USB 1d6b:0104) on fpvOS's own kernel; not the stock-kernel root-only profile.
// fpvOS need not be installed first: from stock firmware, an fpvOS .fwu picked
// for the Ascent VRX profile uploads the RAM updater (stages/ar9311-bootstrap.js)
// and continues here; a VRX running fpvOS serves the same service (inittab).
// It installs a full fpvOS bundle or restores the original kernel/DTB.
// The VRX Pro (RK3568) would need a profile of its own; none is written yet.
import { ASCENT_TRANSPORT, ASCENT_PROTOCOL, deviceModeOf } from '../transports/ascent.js';
import { defineDevice, fpvosVersion } from './common.js';
import { FPVOS_PREPARE, FPVOS_TRANSFER, FPVOS_INSTALL, FPVOS_REBOOT_VERIFY } from '../stages/fpvos.js';
import { SEND_LOCATION } from '../stages/location.js';

import { parseFpvosBundle as parseBundle, bundleForBoard } from './fpvos-bundle.js';
export { isFpvosBundle } from './fpvos-bundle.js';

export const parseFpvosBundle = (bytes) => parseBundle(bytes, {
  board: 485, boardName: 'fpvOS AR9311 / Gnd485', restore: true, maxSize: 21757952,
  names: ['kernel.img', 'ascent-gnd485.dtb', 'rootfs.cpio.uboot'],
  limits: [0x600000, 0x60000, 0x1000000],
});

export const matchesFpvosAr9311 = (info) => ['fpvOS updater', 'fpvOS AR9311 updater'].includes(info.name)
  && info.hardware === 'Gnd485' && info.serial === 'fpvos-ar9311' && info.status === 0;

export const FPVOS_AR9311 = defineDevice({
  meta: {
    // fpvOS and its recovery answer SSH here (root/root): fpvos-diag's report
    diagnostics: Object.freeze({ host: '192.168.3.1' }),
    id: 'fpvos-ar9311', name: 'Ascent VRX · fpvOS', models: ['Ascent VRX · fpvOS'],
    ground: true,   // a receiver or goggles: Configuration and the Gallery are for it
    // fpvOS's serial port, and in bridge mode (fpvOS_usb) the AR8030's boot ROM,
    // then the running chip, the serial port kept with the updater on it
    usb: [{ usbVendorId: 0x1d6b, usbProductId: 0x0104 }, { usbVendorId: 0x4152, usbProductId: 0x8030 },
      { usbVendorId: 0x1d6b, usbProductId: 0x8030 }],
    deviceVersion: () => null,
    // normal and bridge mode where the updater names its mode (fpvOS from
    // 2026.11 with fpvOS_usb); bridge lasts until the VRX restarts
    deviceModes: (info) => deviceModeOf(info) !== null,
    bridgeKept: false,
    // stock's system stays on its bank, but fpvOS's kernel and device tree
    // replaced the shared ones and no copy is kept: a restoration bundle
    // from backups of those partitions (tools/fpvos-update --vendor-restore)
    stockReturn: 'restore',
    describe: (info) => ({ model: 'Caddx Ascent VRX', fpvos: true, firmware: fpvosVersion(info) }),
    identity: { matches: matchesFpvosAr9311, normalMatches: (a, b) => matchesFpvosAr9311(a) && matchesFpvosAr9311(b) },
    image: { pattern: /\.fwu$/i, detect: (b) => bundleForBoard(b, 485), parse: parseFpvosBundle,
      columns: ['Component', 'Size', 'Offset', 'Update flag'],
      checks: (p) => [['Bundle SHA-256', p.sha256 ?? ''], ['Operation', p.kind === 1 ? 'Restore original stock kernel/DTB' : 'Install fpvOS']] },
    notices: { flash: 'Keep external DC power connected. Shared kernel/DTB writes are not power-loss atomic. Keep original partition backups and a working U-Boot RAM recovery path. Back to stock: choose Caddx\'s VRX image of the stock version it ran before fpvOS; its kernel and device tree are restored.' },
  },
  transport: Object.freeze({ ...ASCENT_TRANSPORT, strictReplies: true,
    protocol: Object.freeze({ createSession: ASCENT_PROTOCOL.createSession, deviceMode: ASCENT_PROTOCOL.deviceMode }),
    timeouts: Object.freeze({ ...ASCENT_TRANSPORT.timeouts, connect: 30000, install: 15 * 60000 }) }),
  stages: { preflash: [FPVOS_PREPARE], flash: [FPVOS_TRANSFER, FPVOS_INSTALL], postflash: [FPVOS_REBOOT_VERIFY, SEND_LOCATION] },
});

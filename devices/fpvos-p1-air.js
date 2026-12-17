// P1 source firmware, independent recovery and browser-only stock preparation.
import { ASCENT_TRANSPORT, ASCENT_PROTOCOL, deviceModeOf } from '../transports/ascent.js';
import { defineDevice, fpvosVersion } from './common.js';
import { p1RootIssues } from './p1-root.js';
import { FPVOS_PREPARE, FPVOS_TRANSFER, FPVOS_INSTALL, FPVOS_REBOOT_VERIFY } from '../stages/fpvos.js';
import { parseFpvosBundle, bundleForBoard } from './fpvos-bundle.js';
import { enterP1Bootloader, prepareP1Recovery, loadP1Recovery, P1_STOCK_USB, P1_HID_FILTER, P1_STOCK_VERSIONS, P1_AUTO } from '../stages/p1-bootstrap.js';
import { loadP1AirBootstrap, stageP1Installer, P1_SSH_SECRET } from '../stages/p1-ssh-bootstrap.js';

export const parseP1Bundle = (bytes) => parseFpvosBundle(bytes, {
  board: 1345409867, boardName: 'BETAFPV P1 Air / P1_SKY', maxSize: 16777216,
  // fpvOS's backends/p1-air/profile.json: the root is the squashfs the unit
  // mounts from flash (the bundle volume of the installed bank), since 215bf29
  names: ['kernel.img', 'betafpv-p1-air.dtb', 'rootfs.squashfs'],
  limits: [6291456, 65536, 8388608],
});

export const matchesFpvosP1Air = (info) => info.name === 'fpvOS updater'
  && info.hardware === 'P1_SKY' && info.serial === 'fpvos-p1-air' && info.status === 0;


export const FPVOS_P1_AIR = defineDevice({
  meta: {
    // fpvOS and its recovery answer SSH here (root/root): fpvos-diag's report
    diagnostics: Object.freeze({ host: '192.168.2.1' }),
    id: 'fpvos-p1-air', name: 'BETAFPV P1 Air · fpvOS',
    models: ['BETAFPV P1 Air · Stock', 'BETAFPV P1 Air · fpvOS'],
    // fpvOS's serial port, and in bridge mode (fpvOS_usb) the AR8030's boot ROM,
    // then the running chip, the serial port kept with the updater on it
    usb: [{ usbVendorId: 0x1d6b, usbProductId: 0x0104 }, { usbVendorId: 0x4152, usbProductId: 0x8030 },
      { usbVendorId: 0x1d6b, usbProductId: 0x8030 }],
    deviceVersion: () => null,
    describe: (info) => ({ model: 'BETAFPV P1 Air', fpvos: true, firmware: fpvosVersion(info) }),
    // normal and bridge mode where the updater names its mode; bridge mode is
    // not saved on the P1 (no SAVED_MODE in fpvOS_usb's p1-air board): a restart
    // brings it back in normal mode
    deviceModes: (info) => deviceModeOf(info) !== null,
    bridgeKept: false,
    // stock stays on the other bank: the updater's "stock" request selects it
    // and restarts (fpvos-update nand stock)
    stockReturn: 'bank',
    preparation: Object.freeze({ enterBootloader: enterP1Bootloader, loadRecovery: prepareP1Recovery, loadAssets: loadP1Recovery,
      // the desktop app first tries the installer over stock's USB network and
      // SSH (stages/p1-ssh-bootstrap.js: every stock release has the clean
      // mode it uses), and takes the bootloader steps when stock refuses it
      // or does not answer
      ssh: Object.freeze({ loadAssets: loadP1AirBootstrap, stage: stageP1Installer, secret: P1_SSH_SECRET,
        modules: Object.freeze({ net: 1, ssh: 1 }), passwordLabel: 'Stock\'s root password (BETAFPV\'s)' }),
      serialFilter: P1_STOCK_USB, hidFilter: P1_HID_FILTER, stockVersions: P1_STOCK_VERSIONS,
      // found by probing (1.0.44 has the v1 bootloader, 2.x the v2 one), v1 first
      stockVersion: P1_AUTO,
      ui: Object.freeze({ name: 'BETAFPV P1 Air', title: 'Stock BETAFPV P1 Air',
        confirm: 'This is a standard P1 Air on stock firmware 1.0.44, 2.0.5, 2.0.6 or 2.1.2.',
        ask: 'Prepare this unit in the browser and install fpvOS? Supported: a standard P1 Air on stock firmware 1.0.44, 2.0.5, 2.0.6 or 2.1.2, kept on external power throughout; the page detects which from its bootloader. Not for a P1 AIO, which is its own choice. Nothing is written to flash yet; the bootloader is checked first.',
        restart: '1. Restart stock P1', load: '2. Load P1 recovery', serialName: 'P1 Air' }) }),
    // a unit on fpvOS from before the root moved to flash: its recovery refuses these bundles
    installIssues: p1RootIssues,
    identity: { matches: matchesFpvosP1Air, normalMatches: (a, b) => matchesFpvosP1Air(a) && matchesFpvosP1Air(b) },
    image: { pattern: /\.fwu$/i, detect: (b) => bundleForBoard(b, 1345409867), parse: parseP1Bundle,
      columns: ['Component', 'Size', 'Offset', 'Update flag'],
      checks: (p) => [['Bundle SHA-256', p.sha256 ?? ''], ['Operation', 'Install fpvOS']] },
    notices: { flash: 'Keep external power connected. fpvOS goes on the bank stock is not on, so stock still starts if the update fails; calibration and settings are kept. Unsigned development firmware.' },
  },
  transport: Object.freeze({ ...ASCENT_TRANSPORT, strictReplies: true,
    protocol: Object.freeze({ createSession: ASCENT_PROTOCOL.createSession, deviceMode: ASCENT_PROTOCOL.deviceMode }),
    timeouts: Object.freeze({ ...ASCENT_TRANSPORT.timeouts, connect: 30000, install: 15 * 60000 }) }),
  stages: { preflash: [FPVOS_PREPARE], flash: [FPVOS_TRANSFER, FPVOS_INSTALL], postflash: [FPVOS_REBOOT_VERIFY] },
});

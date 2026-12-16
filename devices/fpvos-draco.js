// HGLRC Draco GND (AR9311) running the fpvOS update service (USB 1d6b:0104),
// either installed fpvOS or the clean RAM recovery. Same framing and service
// as the SteadyDigital profile; the board reports hardware "DRACO_VRX" and
// serial "fpvos-draco" to FIND_DEVICE (fpvOS's br-external/package/fpvos-update/
// backends/draco/profile.json).
//
// A full fpvOS .fwu (board 1146241871) installs on the bank that does not hold
// stock and keeps the stock bank selected while writing, so a power cut still
// boots stock. Factory calibration, the environment, U-Boot and the stock bank
// are never written.
//
// A stock unit enumerates as an Artosyn Sirius composite gadget (1d6b:0210),
// not on this service. Connect recognises that port and prepares the unit from
// the browser (the Sirius reboot packet into the U-Boot download gadget, then
// the fpvOS RAM recovery over WebHID - the same v2 bootloader the SteadyDigital
// uses, with the Draco's own fingerprint hashes); once it runs fpvOS or the
// clean recovery, this profile installs from there.
import { ASCENT_TRANSPORT, ASCENT_PROTOCOL, deviceModeOf } from '../transports/ascent.js';
import { defineDevice, fpvosVersion } from './common.js';
import { FPVOS_PREPARE, FPVOS_TRANSFER, FPVOS_INSTALL, FPVOS_REBOOT_VERIFY } from '../stages/fpvos.js';
import { SEND_LOCATION } from '../stages/location.js';
import { enterDracoBootloader, prepareDracoRecovery, loadDracoRecovery, DRACO_STOCK_USB, P1_HID_FILTER } from '../stages/p1-bootstrap.js';
import { parseFpvosBundle as parseBundle, bundleForBoard } from './fpvos-bundle.js';

export const parseFpvosBundle = (bytes) => parseBundle(bytes, {
  board: 1146241871, boardName: 'fpvOS HGLRC Draco', maxSize: 33554432,
  // fpvOS's backends/draco/profile.json: kernel, device tree and the squashfs
  // root the unit mounts from flash (UBI in the installed bank), up to 24 MiB.
  names: ['kernel.img', 'hglrc-draco.dtb', 'rootfs.squashfs'],
  limits: [6291456, 61440, 25165824],
});

export const matchesFpvosDraco = (info) => info.name === 'fpvOS updater'
  && info.hardware === 'DRACO_VRX' && info.serial === 'fpvos-draco' && info.status === 0;

export const FPVOS_DRACO = defineDevice({
  meta: {
    // fpvOS and its recovery answer SSH here (root/root): fpvos-diag's report
    diagnostics: Object.freeze({ host: '192.168.3.1' }),
    id: 'fpvos-draco', name: 'HGLRC Draco GND · fpvOS', models: ['HGLRC Draco GND · fpvOS'],
    // fpvOS's serial port, and in bridge mode (fpvOS_usb) the AR8030's boot ROM,
    // then the running chip, the serial port kept with the updater on it
    usb: [{ usbVendorId: 0x1d6b, usbProductId: 0x0104 }, { usbVendorId: 0x4152, usbProductId: 0x8030 },
      { usbVendorId: 0x1d6b, usbProductId: 0x8030 }],
    deviceVersion: () => null,
    // normal and bridge mode where the updater names its mode (fpvOS from
    // 2026.11 with fpvOS_usb); bridge lasts until the unit restarts
    deviceModes: (info) => deviceModeOf(info) !== null,
    // stock stays on the other bank: the updater's "stock" request selects it
    // and restarts (fpvos-update nand stock)
    stockReturn: 'bank',
    // stock stays on the other bank; the recovery install never writes it
    preparation: Object.freeze({ enterBootloader: enterDracoBootloader, loadRecovery: prepareDracoRecovery, loadAssets: loadDracoRecovery,
      serialFilter: DRACO_STOCK_USB, hidFilter: P1_HID_FILTER, stockVersions: Object.freeze(['2.1.2']),
      stockVersion: '2.1.2',
      ui: Object.freeze({ name: 'HGLRC Draco', title: 'Stock HGLRC Draco GND',
        confirm: 'This is an HGLRC Draco GND on its stock firmware.',
        ask: 'Prepare this unit in the browser and install fpvOS? Keep external power connected throughout. Nothing is written to flash yet; the bootloader is checked first, and stock stays in its bank.',
        restart: '1. Restart stock Draco', load: '2. Load Draco recovery', serialName: 'Draco' }) }),
    describe: (info) => ({ model: 'HGLRC Draco GND', fpvos: true, firmware: fpvosVersion(info) }),
    identity: { matches: matchesFpvosDraco, normalMatches: (a, b) => matchesFpvosDraco(a) && matchesFpvosDraco(b) },
    image: { pattern: /\.fwu$/i, detect: (b) => bundleForBoard(b, 1146241871), parse: parseFpvosBundle,
      columns: ['Component', 'Size', 'Offset', 'Update flag'],
      checks: (p) => [['Bundle SHA-256', p.sha256 ?? ''], ['Operation', 'Install fpvOS (on the bank not holding stock; stock kept)']] },
    notices: { flash: 'A stock unit is prepared from this page first (Connect, then the two steps in the Device panel); an fpvOS or clean-recovery unit installs directly. Keep external power connected throughout. The install writes the bank that does not hold stock and keeps the stock bank selected while writing, so a power cut still boots stock; factory calibration, the environment, U-Boot and the stock bank are never written. Settings and pairing are preserved. Unsigned development firmware; keep a verified backup and a working U-Boot RAM recovery path.' },
  },
  transport: Object.freeze({ ...ASCENT_TRANSPORT, strictReplies: true,
    protocol: Object.freeze({ createSession: ASCENT_PROTOCOL.createSession, deviceMode: ASCENT_PROTOCOL.deviceMode }),
    timeouts: Object.freeze({ ...ASCENT_TRANSPORT.timeouts, connect: 30000, install: 15 * 60000 }) }),
  stages: { preflash: [FPVOS_PREPARE], flash: [FPVOS_TRANSFER, FPVOS_INSTALL], postflash: [FPVOS_REBOOT_VERIFY, SEND_LOCATION] },
});
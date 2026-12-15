// Caddx Ascent VRX Pro (RK3568) running fpvOS from its SD card: fpvOS's
// updater on its USB serial port (1d77:a4a2, fpvOS's backends/serial
// ascent-vrx-pro profile). Nothing is installed from this page - the VRX Pro
// installs fpvOS by flashing its SD card - so this profile is the unit's
// settings in Configuration: its device mode (bridge mode puts its AR8030 on USB for another
// device, fpvOS_usb) and Sync time (its time zone, and its clock, kept by the
// battery-backed pcf8563 the updater sets through S36rtc).
import { ASCENT_TRANSPORT, ASCENT_PROTOCOL, deviceModeOf } from '../transports/ascent.js';
import { defineDevice, fpvosVersion } from './common.js';

export const matchesFpvosVrxPro = (info) => info.name === 'fpvOS updater'
  && info.hardware === 'ASCENT_VRX_PRO' && info.status === 0;

const nothing = () => false;

export const FPVOS_VRX_PRO = defineDevice({
  meta: {
    id: 'fpvos-vrx-pro', name: 'Ascent VRX Pro · fpvOS', models: ['Caddx Ascent VRX Pro · fpvOS'],
    ground: true,   // a receiver or goggles: Configuration and the Gallery are for it
    // fpvOS's serial port, and in bridge mode (fpvOS_usb) the AR8030's boot ROM,
    // then the running chip, the serial port kept with the updater on it
    usb: [{ usbVendorId: 0x1d77, usbProductId: 0xa4a2 }, { usbVendorId: 0x4152, usbProductId: 0x8030 },
      { usbVendorId: 0x1d6b, usbProductId: 0x8030 }],
    deviceVersion: () => null,
    describe: (info) => ({ model: 'Caddx Ascent VRX Pro', fpvos: true, firmware: fpvosVersion(info) }),
    deviceModes: (info) => deviceModeOf(info) !== null,
    // no saved mode on the VRX Pro (fpvOS_usb boards/ascent-vrx-pro): it
    // starts in normal mode again
    bridgeKept: false,
    // stock stays on the unit's flash: without the card, it starts stock
    stockReturn: 'card',
    // its clock and time zone, from Configuration (no install sends them here)
    clock: true,
    // installed from an SD card, not from this page
    installs: false,
    identity: { matches: matchesFpvosVrxPro, normalMatches: (a, b) => matchesFpvosVrxPro(a) && matchesFpvosVrxPro(b) },
    image: { pattern: /^$/, detect: nothing, parse: async () => ({ errors: ['The VRX Pro installs fpvOS from an SD card.'], warnings: [], sections: [] }),
      columns: ['Component', 'Size', 'Offset', 'Update flag'], checks: () => [] },
    notices: {},
  },
  transport: Object.freeze({ ...ASCENT_TRANSPORT, strictReplies: true,
    protocol: Object.freeze({ createSession: ASCENT_PROTOCOL.createSession, deviceMode: ASCENT_PROTOCOL.deviceMode }) }),
  stages: { preflash: [], flash: [], postflash: [] },
});

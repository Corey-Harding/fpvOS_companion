// BETAFPV P1 AIO: the P1 Air's board on a 32 MiB SPI NOR, running fpvOS from
// the NOR's bank 1 with stock on bank 0 (fpvOS board/p1-aio). Its updater
// (USB 1d6b:0104, hardware "P1_AIO", serial "fpvos-p1-aio") rewrites bank 1 in
// place, fpvOS running from RAM, and its "stock" request selects bank 0 again.
//
// Updates and the return to stock here. On its stock firmware an AIO is a
// stock P1 over USB (the Sirius serial port, 1d6b:0101), so Connect offers it
// with the other stock P1s. Its preparation is a recipe
// (recipes/p1-aio-recipe.js): in the fpvOS Companion desktop app the page runs
// it on the app's modules, over the AIO's own USB network and its USB loader,
// with this page's firmware (its catalog's fpvos-p1-aio .fwu). A browser
// cannot reach that network: there the unit goes to the Flasher Companion.
//
// An update erases the boot record that selects bank 1 first, so a power cut
// at any point boots stock; stock's bank, U-Boot and the factory partition are
// never written. Not run on hardware.
import { ASCENT_TRANSPORT, ASCENT_PROTOCOL } from '../transports/ascent.js';
import { defineDevice, fpvosVersion } from './common.js';
import { FPVOS_PREPARE, FPVOS_TRANSFER, FPVOS_INSTALL, FPVOS_REBOOT_VERIFY } from '../stages/fpvos.js';
import { bundleForBoard } from './fpvos-bundle.js';
import { P1_STOCK_USB } from '../transports/p1-hid.js';
import { parseP1AioBundle, P1_AIO_BOARD as BOARD } from '../recipes/p1-aio.js';
import { P1_AIO_RECIPE } from '../recipes/p1-aio-recipe.js';

export { parseP1AioBundle };

export const matchesFpvosP1Aio = (info) => info.name === 'fpvOS updater'
  && info.hardware === 'P1_AIO' && info.serial === 'fpvos-p1-aio' && info.status === 0;

export const FPVOS_P1_AIO = defineDevice({
  meta: {
    // fpvOS answers SSH here (root/root): fpvos-diag's report
    diagnostics: Object.freeze({ host: '192.168.2.1' }),
    id: 'fpvos-p1-aio', name: 'BETAFPV P1 AIO · fpvOS', models: ['BETAFPV P1 AIO · fpvOS'],
    usb: [{ usbVendorId: 0x1d6b, usbProductId: 0x0104 }],
    deviceVersion: () => null,
    describe: (info) => ({ model: 'BETAFPV P1 AIO', fpvos: true, firmware: fpvosVersion(info) }),
    // stock stays on bank 0: the updater's "stock" request selects it and
    // restarts (fpvos-update nand stock)
    stockReturn: 'bank',
    // in the desktop app, when the updater refuses: the recipe's way, through
    // the USB loader
    stockRecipe: 'fpvos-loader-stock',
    preparation: Object.freeze({ recipe: P1_AIO_RECIPE, companion: true, serialFilter: P1_STOCK_USB,
      ui: Object.freeze({ name: 'BETAFPV P1 AIO', title: 'Stock BETAFPV P1 AIO',
        confirm: 'This is a P1 AIO (the all-in-one board) on stock firmware 2.1.2.',
        // the desktop app's recipe panel
        recipeIntro: 'fpvOS goes onto the AIO\'s spare flash bank over the AIO\'s own USB network, then the AIO is switched '
          + 'to it and restarts on fpvOS. Stock stays on its own bank.',
        // there is no fpvOS Companion app for this system (Linux, ChromeOS)
        noCompanion: 'fpvOS goes onto a stock P1 AIO with the fpvOS Companion app, which has builds for macOS '
          + 'and Windows only: there is no way to do it from this browser. Run the app on a Mac or a Windows PC once; '
          + 'after that, updates work from this page on any computer.',
        // why the app, in the app's download panel; then what it asks for, after its first step
        appWhy: 'fpvOS goes onto a stock P1 AIO over the AIO\'s own USB network, which a browser cannot reach',
        appNote: 'When it asks which unit this is, choose BETAFPV P1 AIO. It asks for the AIO\'s stock root password '
          + '(BETAFPV\'s), installs fpvOS on the AIO\'s spare flash bank and then switches to it; stock stays on its own bank.' }) }),
    identity: { matches: matchesFpvosP1Aio, normalMatches: (a, b) => matchesFpvosP1Aio(a) && matchesFpvosP1Aio(b) },
    image: { pattern: /\.fwu$/i, detect: (b) => bundleForBoard(b, BOARD), parse: parseP1AioBundle,
      columns: ['Component', 'Size', 'Offset', 'Update flag'],
      checks: (p) => [['Bundle SHA-256', p.sha256 ?? ''], ['Operation', 'Install fpvOS']] },
    notices: { flash: 'Keep external power connected. fpvOS is rewritten on its own bank, so stock still starts if the update fails; calibration is kept. Unsigned development firmware.' },
  },
  transport: Object.freeze({ ...ASCENT_TRANSPORT, strictReplies: true,
    protocol: Object.freeze({ createSession: ASCENT_PROTOCOL.createSession, deviceMode: ASCENT_PROTOCOL.deviceMode }),
    // a NOR erases slowly: about 14 MiB of bank 1 at 4 KiB sectors
    timeouts: Object.freeze({ ...ASCENT_TRANSPORT.timeouts, connect: 30000, install: 15 * 60000 }) }),
  stages: { preflash: [FPVOS_PREPARE], flash: [FPVOS_TRANSFER, FPVOS_INSTALL], postflash: [FPVOS_REBOOT_VERIFY] },
});

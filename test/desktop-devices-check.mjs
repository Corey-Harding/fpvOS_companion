// The desktop app's device list (fpvosDesktop.devices, app.js renderDevices):
// no chooser for Connect, the units on USB listed on the page instead. On a
// fake macOS app whose USB devices the check plugs in and out:
//   - nothing plugged in: the list says so, and USB is not listed (no
//     administrator prompt) until asked for
//   - a stock P1 (Sirius): listed, never connected by itself (it asks which
//     unit); its row asks, then the chosen unit's install
//   - one SteadyDigital on stock, in the Flasher: connected by itself, once
//   - one fpvOS unit: connected by itself, and not again once that failed
//   - two units: neither connected by itself
//   - the plug opens the same list as a menu; Escape closes it
//   - "Look for it": the USB access asked for, then a unit in its bootloader
//     listed, its row asking which unit it is
//
//   CHROME=/path/to/chrome node test/desktop-devices-check.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser } from './browser-harness.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-devices-check-'));

// A Mac: serial ports from window.__ports (the check sets them), USB devices
// (the bootloader) only once usb_ready or usb_list ran.
const FAKE_APP = `(() => {
  const LOADER = { vendorId: 0x1d6b, productId: 0x0100 };
  Object.defineProperty(globalThis, 'FPVOS_DESKTOP', { value: Object.freeze({ version: '1.2.6', os: 'macos',
    modules: { serial: 1, usb: 1, driver: 1, net: 1, ssh: 2 }, usb: [LOADER], net: [], secrets: [] }) });
  const calls = window.__calls = [];
  window.__ports = JSON.parse(sessionStorage.getItem('ports') ?? '[]');
  const info = { key: '1-4', ...LOADER, productName: 'USB download gadget', serialNumber: '', interfaces: [] };
  window.__TAURI__ = { core: { Channel: class { onmessage = null; }, invoke: async (cmd, args) => {
    calls.push(cmd);
    switch (cmd) {
      case 'serial_list': return window.__ports;
      case 'usb_ready': return null;
      case 'usb_list': return [info];
      case 'serial_open': throw 'the fake port is busy';
      default: throw 'unexpected ' + cmd;
    }
  } } };
})();`;

const SIRIUS = { path: '/dev/cu.usbmodem1101', usbVendorId: 0x1d6b, usbProductId: 0x0101, serialNumber: '', product: 'Sirius', manufacturer: '' };
const STEADY = { path: '/dev/cu.usbmodem2101', usbVendorId: 0x1d6b, usbProductId: 0x0210, serialNumber: '', product: 'Sirius', manufacturer: '' };
const FPVOS = { path: '/dev/cu.usbmodem3101', usbVendorId: 0x1d6b, usbProductId: 0x0104, serialNumber: 'fpvos-p1-gnd', product: 'P1 ground unit - fpvOS', manufacturer: 'fpvOS' };

const failures = [];
const check = (ok, what) => { if (!ok) failures.push(what); };
const harness = await openBrowser({ root, out });
const { cdp, evaluate: js, until, click } = harness;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const count = async (cmd) => js(`window.__calls.filter((c) => c === ${JSON.stringify(cmd)}).length`);
// the units in the select beside Connect (its name, before ' · ')
const rows = () => js(`[...document.querySelector('#device-select').options].filter((o) => o.value && o.value !== '__usb').map((o) => o.text.split(' · ')[0])`);
const listed = (n) => `!document.querySelector('#device-select').hidden && [...document.querySelector('#device-select').options].filter((o) => o.value && o.value !== '__usb').length === ${n}`;
// choose an option of the select, as the user does
const choose = (value) => js(`(() => { const s = document.querySelector('#device-select'); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change')); })()`);

let runs = 0;
async function page(hash, ports) {
  runs += 1;
  await cdp('Page.navigate', { url: `${harness.origin}/?run=${runs}#nothing` });
  await until(`document.readyState === 'complete'`, 10000, 'blank load');
  await js(`sessionStorage.setItem('ports', ${JSON.stringify(JSON.stringify(ports))}); localStorage.clear()`);   // no unit allowed before
  await cdp('Page.navigate', { url: `${harness.origin}/?run=${runs}b${hash}` });
  await until(`document.readyState === 'complete' && !!globalThis.fpvosDesktop?.devices && !document.querySelector('#header-connect').hidden`, 10000, `page ${hash}`);
}

try {
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_APP });

  // nothing plugged in: said, no USB listing (no administrator prompt)
  await page('#flasher', []);
  await until(`/No unit/.test(document.querySelector('#device-select').selectedOptions[0]?.text) && document.querySelector('#header-connect').disabled`, 5000, 'empty select said, Connect off');
  check(await count('usb_list') === 0 && await count('usb_ready') === 0, 'USB listed before it was asked for (an administrator prompt on macOS)');
  check(await js(`[...document.querySelector('#device-select').options].some((o) => o.value === '__usb')`), 'no way to look for a unit in its bootloader');
  check(await js(`document.querySelectorAll('.device-list, .device-row').length === 0`), 'units listed somewhere besides the select');
  await harness.screenshot('devices-empty');

  // a stock P1 plugged in: listed within a second or two, never connected by itself
  await js(`window.__ports = [${JSON.stringify(SIRIUS)}]`);
  await until(listed(1), 4000, 'stock P1 listed');
  check(JSON.stringify(await rows()) === JSON.stringify(['BETAFPV Stock']), `stock P1 row: ${await rows()}`);
  await sleep(2500);
  check(!await js(`document.querySelector('#unit-choice').open`), 'a stock P1 asked which unit by itself');
  check(await js(`document.querySelector('#flow').hidden && document.querySelector('#device').hidden`), 'a stock P1 connected by itself');
  await harness.screenshot('devices-stock-p1');
  check(!await js(`document.querySelector('#header-connect').disabled`), 'Connect off with a unit in the select');
  // Connect: which unit, then that unit's install
  await click('#header-connect');
  await until(`document.querySelector('#unit-choice').open`, 5000, 'which unit, from the row');
  await js(`[...document.querySelectorAll('#unit-choice-options button')].find((b) => /P1 HD VRX/.test(b.textContent)).click()`);
  await until(`!document.querySelector('#device').hidden && document.querySelector('#device-title').textContent === 'Install fpvOS' && /P1 HD VRX/.test(document.querySelector('#from-sub').textContent)`, 5000, 'the chosen unit\'s install');
  check(await js(`document.querySelector('#device-select').disabled && !document.querySelector('#device-select').hidden`), 'the select open to change during an install');

  // one SteadyDigital on stock, in the Flasher: its install card by itself, once
  await page('#flasher', [STEADY]);
  await until(`!document.querySelector('#device').hidden && document.querySelector('#device-title').textContent === 'Install fpvOS' && /SteadyDigital/.test(document.querySelector('#from-sub').textContent)`, 6000, 'one stock unit connected by itself');
  // home: a stock unit is not taken to the Flasher by itself
  await page('#home', [STEADY]);
  await until(listed(1), 4000, 'the select lists it on home');
  await sleep(2500);
  check(await js(`document.body.dataset.view === 'home' && document.querySelector('#flow').hidden && document.querySelector('#device').hidden`), 'home: a stock unit connected by itself');
  await harness.screenshot('devices-home');

  // one fpvOS unit: connected by itself (the fake port refuses), and not again
  await page('#home', [FPVOS]);
  await until(`window.__calls.includes('serial_open')`, 6000, 'one fpvOS unit connected by itself');
  await until(`!document.querySelector('#header-connect').disabled`, 8000, 'the failed open settled');
  const opens = await count('serial_open');
  await sleep(3000);
  check(await count('serial_open') === opens, 'the same unit connected by itself again after it failed');
  await harness.screenshot('devices-fpvos-failed');
  check(JSON.stringify(await rows()) === JSON.stringify(['P1 ground unit - fpvOS']), `fpvOS row: ${await rows()}`);
  check(!await js(`document.querySelector('#header-connect').hasAttribute('data-connected')`) && await js(`document.querySelector('#header-connect .label').textContent`) === 'Connect', 'Connect says connected after a failed open');

  // two units: neither by itself; Connect opens the one chosen
  await page('#flasher', [FPVOS, SIRIUS]);
  await until(listed(2), 4000, 'two listed');
  await sleep(2500);
  check(await count('serial_open') === 0, 'one of two units connected by itself');
  await harness.screenshot('devices-two');
  const stockId = await js(`[...document.querySelector('#device-select').options].find((o) => /Stock/.test(o.text)).value`);
  await choose(stockId);
  await sleep(1200);   // a poll redraws the select: the choice stays
  check(await js(`document.querySelector('#device-select').value`) === stockId, 'the choice did not stay through a poll');
  await click('#header-connect');
  await until(`document.querySelector('#unit-choice').open`, 5000, 'Connect opened the chosen (stock) unit');
  check(await count('serial_open') === 0, 'Connect opened the other unit');
  await js(`document.querySelector('#unit-choice button[value=cancel]')?.click() ?? document.querySelector('#unit-choice').close()`);

  // a unit in its bootloader: listed once USB access is asked for; its row asks which unit
  await page('#flasher', []);
  await until(`[...document.querySelector('#device-select').options].some((o) => o.value === '__usb')`, 4000, 'look-for-it option');
  await choose('__usb');
  await until(`window.__calls.includes('usb_ready') && ${listed(1)}`, 5000, 'the bootloader listed');
  check(JSON.stringify(await rows()) === JSON.stringify(['A unit in its USB bootloader']), `loader row: ${await rows()}`);
  check(!await js(`[...document.querySelector('#device-select').options].some((o) => o.value === '__usb')`), 'still asks for USB access after it was given');
  await sleep(2000);
  check(!await js(`document.querySelector('#unit-choice').open`), 'a unit in its bootloader asked which unit by itself');
  await click('#header-connect');
  await until(`document.querySelector('#unit-choice').open && /bootloader/.test(document.querySelector('#unit-choice-text').textContent)`, 5000, 'which unit, from the loader row');
} catch (e) {
  failures.push(e.message);
} finally {
  await harness.close();
}
for (const p of harness.problems ?? []) if (!/fake port is busy|NetworkError|Could not open/.test(p)) failures.push(`page: ${p}`);
if (failures.length) { console.log(`FAIL\n${failures.join('\n')}\nscreens: ${out}`); process.exit(1); }
console.log('PASS');

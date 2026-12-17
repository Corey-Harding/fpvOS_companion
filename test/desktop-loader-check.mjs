// The desktop app on Windows with a unit already in its USB bootloader
// (1d6b:0100, the same for every P1-family unit): its row in the plug's
// device list (no chooser) asks which unit it is, and never takes it for a P1 AIO by itself. A P1 goes on with its stock
// install from loading the recovery (no restart, no stock port); the P1 AIO
// gets its recipe. The real page and desktop-shim.js run in headless Chrome
// against a fake app (FPVOS_DESKTOP and __TAURI__).
//
//   CHROME=/path/to/chrome node test/desktop-loader-check.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser } from './browser-harness.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-loader-check-'));
const fwu = path.join(out, 'p1-gnd.fwu');
fs.writeFileSync(fwu, new Uint8Array(64));

// A Windows PC with the bootloader on USB, already under WinUSB.
const FAKE_APP = `(() => {
  const LOADER = { vendorId: 0x1d6b, productId: 0x0100 };
  Object.defineProperty(globalThis, 'FPVOS_DESKTOP', { value: Object.freeze({ version: '1.2.1', os: 'windows',
    modules: { serial: 1, usb: 1, driver: 1, net: 1, ssh: 2 }, usb: [LOADER], net: [], secrets: [] }) });
  const calls = window.__calls = [];
  const info = { key: '1-4', ...LOADER, productName: 'USB download gadget', serialNumber: '', interfaces: [{ number: 0, class: 3,
    subclass: 0, protocol: 0, endpoints: [{ address: 0x81, kind: 'interrupt', maxPacketSize: 64 }, { address: 1, kind: 'interrupt', maxPacketSize: 64 }] }] };
  const descriptor = [0x06, 0x00, 0xff, 0x09, 0x01, 0xa1, 0x01, 0x15, 0x00, 0x26, 0xff, 0x00, 0x75, 0x08, 0x95, 0x40,
    0x09, 0x01, 0x81, 0x02, 0x09, 0x01, 0x91, 0x02, 0xc0];
  window.__TAURI__ = { core: { Channel: class { onmessage = null; }, invoke: async (cmd, args) => {
    calls.push(cmd);
    switch (cmd) {
      case 'serial_list': return [];
      case 'usb_ready': return null;   // the page asks for USB access before the restart
      case 'usb_list': return [info];
      case 'driver_prepare': return { installed: false, present: true };
      case 'usb_open': return 1;
      case 'usb_control_in': return descriptor;
      case 'usb_claim': case 'usb_release': case 'usb_close': return null;
      case 'usb_listen': return 1;
      case 'usb_out': throw 'the fake bootloader does not answer';
      default: throw 'unexpected ' + cmd;
    }
  } } };
})();`;

const failures = [];
const check = (ok, what) => { if (!ok) failures.push(what); };
const harness = await openBrowser({ root, out });
const { cdp, evaluate: js, until, click } = harness;

let runs = 0;
async function pickLoader() {
  runs += 1;
  await cdp('Page.navigate', { url: `${harness.origin}/?run=${runs}#flasher` });
  await until(`document.readyState === 'complete' && !!globalThis.fpvosDesktop && !!document.querySelector('#header-connect')`, 10000, 'page loaded');
  await until(`[...document.querySelector('#device-select').options].some((o) => /USB bootloader/.test(o.text))`, 5000, 'the bootloader in the select');
  await js(`(() => { const s = document.querySelector('#device-select'); s.value = [...s.options].find((o) => /USB bootloader/.test(o.text)).value; s.dispatchEvent(new Event('change')); })()`);
  await click('#header-connect');
  await until(`document.querySelector('#unit-choice').open`, 5000, 'unit question shown');
  return js(`[...document.querySelectorAll('#unit-choice-options button')].map((b) => b.textContent)`);
}

try {
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_APP });

  // 1. A P1 HD VRX in its bootloader: asked, then its install from the recovery
  const options = await pickLoader();
  for (const name of ['BETAFPV P1 Air', 'BETAFPV VR04 HD FPV Goggles', 'BETAFPV VR04 HD Pro FPV Goggles',
    'BETAFPV P1 HD VRX (Standard or Nano)', 'Skyzone SteadyDigital', 'BETAFPV P1 AIO']) check(options.includes(name), `no choice for ${name}: ${options}`);
  await js(`[...document.querySelectorAll('#unit-choice-options button')].find((b) => /P1 HD VRX/.test(b.textContent)).click()`);
  await until(`!document.querySelector('#device').hidden && document.querySelector('#device-title').textContent === 'Install fpvOS' && /P1 HD VRX/.test(document.querySelector('#from-sub').textContent) && /USB bootloader/.test(document.querySelector('#from-name').textContent)`, 5000, 'VRX card shown');
  const { root: doc } = await cdp('DOM.getDocument');
  const { nodeId } = await cdp('DOM.querySelector', { nodeId: doc.nodeId, selector: '#file' });
  await cdp('DOM.setFileInputFiles', { nodeId, files: [fwu] });
  await until(`!document.querySelector('#flash').disabled`, 3000, 'Install ready'); await click('#flash');
  await until(`document.querySelector('#flow-list li[data-state="done"] .detail')?.textContent === 'Already in its bootloader'`, 15000, 'restart skipped');
  await until(`window.__calls.includes('usb_claim') || document.querySelector('#flow-list li[data-state="failed"]')`, 30000, 'recovery load started');
  const calls = await js('window.__calls');
  check(!calls.includes('serial_open'), 'a stock port was opened for a unit already in its bootloader');
  check(calls.includes('usb_open'), 'the bootloader was never opened for the recovery');

  // 2. The P1 AIO, chosen: its recipe, as before
  await pickLoader();
  await js(`[...document.querySelectorAll('#unit-choice-options button')].find((b) => b.textContent === 'BETAFPV P1 AIO').click()`);
  await until(`document.querySelector('#recipe').open && /AIO/.test(document.querySelector('#recipe').textContent)`, 5000, 'AIO recipe shown');
  check(await js(`document.querySelector('#flow-list').hidden || !/Already in its bootloader/.test(document.body.textContent)`), 'the AIO went into the stock flow');

  // 3. Cancelled: nothing starts
  await pickLoader();
  await js(`document.querySelector('#unit-choice').close('cancel')`);
  await new Promise((r) => setTimeout(r, 500));
  check(await js(`document.querySelector('#flow-list').hidden && !document.querySelector('#recipe').open`), 'something started after Cancel');
} catch (e) {
  failures.push(e.message);
} finally {
  await harness.close();
}
for (const p of harness.problems ?? []) if (!/usb_out|fake bootloader|did not answer|NetworkError/.test(p)) failures.push(`page: ${p}`);
if (failures.length) { console.log(`FAIL\n${failures.join('\n')}\nscreens: ${out}`); process.exit(1); }
console.log('PASS');

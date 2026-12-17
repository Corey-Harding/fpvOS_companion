// The desktop app on Windows with a unit already in its USB bootloader
// (1d6b:0100, the same for every P1-family unit): Connect asks which unit it
// is, and never takes it for a P1 AIO by itself. A P1 goes on with its stock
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

// The shim's own chooser, in its closed shadow root: its Connect button.
let lastError = '';
async function chooserConnect() {
  await until(`[...document.querySelectorAll('body > div')].some((d) => d.shadowRoot === null)`, 5000, 'chooser shown');
  for (let i = 0; i < 20; i++) {
    const { root: doc } = await cdp('DOM.getDocument', { depth: -1, pierce: true });
    const isGo = (n) => { const a = n.attributes ?? []; for (let i = 0; i < a.length; i += 2) if (a[i] === 'class' && a[i + 1] === 'go') return true; return false; };
    const find = (n) => (n.nodeName === 'BUTTON' && isGo(n) ? n
      : [...(n.children ?? []), ...(n.shadowRoots ?? [])].map(find).find(Boolean));
    const go = find(doc);
    if (go) {
      const { model } = await cdp('DOM.getBoxModel', { nodeId: go.nodeId }).catch((e) => { lastError = e.message; return {}; });
      const q = model?.content;
      if (q) {
        const point = { x: (q[0] + q[4]) / 2, y: (q[1] + q[5]) / 2 };
        await new Promise((r) => setTimeout(r, 300));   // the single device picked
        await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
        await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
        return;
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const { root: doc } = await cdp('DOM.getDocument', { depth: -1, pierce: true });
  const names = []; const walk = (n, d) => { if (n.nodeName === 'DIALOG' || n.nodeName === 'BUTTON' || n.shadowRoots) names.push(d + n.nodeName + ' ' + (n.attributes ?? []).join(',')); [...(n.children ?? []), ...(n.shadowRoots ?? [])].forEach((c) => walk(c, d + ' ')); };
  walk(doc, '');
  throw new Error('the chooser\'s Connect button was not found: ' + names.slice(-12).join(' | ') + ' ' + lastError + ' calls ' + await js('JSON.stringify(window.__calls)'));
}

let runs = 0;
async function pickLoader() {
  runs += 1;
  await cdp('Page.navigate', { url: `${harness.origin}/?run=${runs}#flasher` });
  await until(`document.readyState === 'complete' && !!globalThis.fpvosDesktop && !!document.querySelector('#header-connect')`, 10000, 'page loaded');
  await click('#header-connect');
  await chooserConnect();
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
  await until(`/P1 HD VRX/.test(document.querySelector('#flow-title').textContent) && !document.querySelector('#flow-list').hidden`, 5000, 'VRX flow shown');
  const { root: doc } = await cdp('DOM.getDocument');
  const { nodeId } = await cdp('DOM.querySelector', { nodeId: doc.nodeId, selector: '#flow-file' });
  await cdp('DOM.setFileInputFiles', { nodeId, files: [fwu] });
  await click('#flow-go');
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

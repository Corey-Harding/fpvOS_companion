// The desktop app's WebHID on Windows (desktop-shim.js): the bootloader only
// works for the app under WinUSB, so the shim puts WinUSB on it (the UAC
// prompt) before it first opens it, also when it comes up after
// requestDevice started (a unit restarting into it), as the stock install's
// "Load the recovery" step does. The shim runs here against a fake app.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SHIM = readFileSync(new URL('../desktop-shim.js', import.meta.url), 'utf8');
const LOADER = { vendorId: 0x1d6b, productId: 0x0100 };
const FILTER = { ...LOADER, usagePage: 0xff00, usage: 1 };
// usage page 0xff00, usage 1, one 64-byte input and output report
const DESCRIPTOR = [0x06, 0x00, 0xff, 0x09, 0x01, 0xa1, 0x01, 0x15, 0x00, 0x26, 0xff, 0x00, 0x75, 0x08, 0x95, 0x40,
  0x09, 0x01, 0x81, 0x02, 0x09, 0x01, 0x91, 0x02, 0xc0];
const loaderInfo = (key) => ({
  key, ...LOADER, productName: 'USB download gadget', serialNumber: '',
  interfaces: [{ number: 0, class: 3, subclass: 0, protocol: 0, endpoints: [
    { address: 0x81, kind: 'interrupt', maxPacketSize: 64 }, { address: 0x01, kind: 'interrupt', maxPacketSize: 64 }] }],
});

// A Windows PC: the bootloader appears after `appearAfter` usb_list calls,
// under the system's HID driver; driver_prepare switches it to WinUSB (or
// fails, as a declined UAC prompt does).
// `backAfterMs`: after the install the device is off USB that long, as
// Windows sets it up again under WinUSB.
function windowsPc({ appearAfter = 0, refuse = false, winusb = false, backAfterMs = 0 } = {}) {
  const calls = [];
  let lists = 0, driver = winusb ? 'WinUSB' : 'HidUsb', installedAt = 0;
  const present = () => lists > appearAfter && Date.now() >= installedAt + backAfterMs;
  const invoke = async (cmd, args = {}) => {
    calls.push({ cmd, args, driver, present: present() });
    switch (cmd) {
      case 'usb_list': lists += 1; return present() ? [loaderInfo('1-4')] : [];
      case 'driver_prepare':
        if (!present()) return { installed: false, present: false };
        if (driver === 'WinUSB') return { installed: false, present: true };
        if (refuse) throw 'The driver was not installed: the administrator prompt was declined.';
        driver = 'WinUSB';
        installedAt = Date.now();
        return { installed: true, present: true };
      case 'usb_open': return 7;
      case 'usb_control_in': return DESCRIPTOR;
      case 'usb_close': return null;
      case 'serial_list': return [];
      default: throw new Error(`unexpected ${cmd}`);
    }
  };
  return { calls, invoke };
}

function loadShim(pc) {
  const intervals = [];
  const ctx = {
    FPVOS_DESKTOP: { version: '1.2.1', os: 'windows', modules: { serial: 1, usb: 1, driver: 1 }, usb: [LOADER], net: [], secrets: [] },
    __TAURI__: { core: { invoke: pc.invoke, Channel: class { onmessage = null; } } },
    navigator: {},
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { addEventListener: () => {}, createElement: () => { throw new Error('no chooser in this test'); } },
    location: { origin: 'https://gehee.github.io', pathname: '/fpvOS_companion/', href: 'https://gehee.github.io/fpvOS_companion/' },
    setTimeout, clearTimeout,
    setInterval: (f, ms) => { intervals.push([f, ms]); return intervals.length; },
    EventTarget, Event, DOMException, URL, Uint8Array, ArrayBuffer, DataView, Promise, Map, Set, JSON, Object, Error,
  };
  ctx.window = ctx; ctx.globalThis = ctx; ctx.window.top = ctx; ctx.window.open = () => null;
  vm.runInNewContext(SHIM, ctx);
  return ctx;
}

test('a bootloader that comes up while requestDevice waits gets WinUSB before it is opened', async () => {
  const pc = windowsPc({ appearAfter: 3 });
  const page = loadShim(pc);
  const devices = await page.navigator.hid.requestDevice({ filters: [FILTER], desktopAuto: 20000 });
  assert.equal(devices.length, 1);
  assert.equal(devices[0].productName, 'USB download gadget');
  const prepares = pc.calls.filter((c) => c.cmd === 'driver_prepare');
  assert.ok(prepares.some((c) => c.present && c.driver === 'HidUsb'), 'WinUSB was never installed on the bootloader');
  const opens = pc.calls.filter((c) => c.cmd === 'usb_open');
  assert.ok(opens.length >= 1);
  assert.ok(opens.every((c) => c.driver === 'WinUSB'), 'the bootloader was opened under the system\'s HID driver');
  // not asked about before it was there (no prompt for a device not present)
  assert.ok(prepares.every((c) => c.present));
});

test('a bootloader already on WinUSB is opened with no prompt', async () => {
  const pc = windowsPc({ winusb: true });
  const page = loadShim(pc);
  const devices = await page.navigator.hid.requestDevice({ filters: [FILTER], desktopAuto: 20000 });
  assert.equal(devices.length, 1);
  assert.ok(pc.calls.filter((c) => c.cmd === 'driver_prepare').every((c) => c.driver === 'WinUSB'));
});

test('a declined driver prompt ends the wait with its error, asked once', async () => {
  const pc = windowsPc({ appearAfter: 1, refuse: true });
  const page = loadShim(pc);
  const started = Date.now();
  await assert.rejects(page.navigator.hid.requestDevice({ filters: [FILTER], desktopAuto: 20000 }),
    (e) => e.name === 'NotAllowedError' && /declined/.test(e.message));
  assert.ok(Date.now() - started < 10000, 'it waited out the whole minute');
  assert.equal(pc.calls.filter((c) => c.cmd === 'driver_prepare' && c.present).length, 1);
  assert.equal(pc.calls.filter((c) => c.cmd === 'usb_open').length, 0);
});

test('a bootloader that is still coming back after its driver install is waited for, past the wait asked for', async () => {
  const pc = windowsPc({ appearAfter: 1, backAfterMs: 3000 });
  const page = loadShim(pc);
  const devices = await page.navigator.hid.requestDevice({ filters: [FILTER], desktopAuto: 1500 });
  assert.equal(devices.length, 1);
  assert.ok(pc.calls.filter((c) => c.cmd === 'usb_open').every((c) => c.driver === 'WinUSB'));
});

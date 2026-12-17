// The desktop app's install over stock's USB network for a stock P1 ground
// unit (stages/p1-ssh-bootstrap.js, app.js sshInstaller): the real page
// and desktop-shim.js in headless Chrome, against a fake macOS app whose
// ssh_exec answers as stock would.
//   - staged: the installer goes as the command's input with the app's
//     secret, the unit is told to restart, the bootloader is never used (its
//     step hidden), and the install goes on at the installer's port
//     (1d6b:0104); one another program holds is said on the card
//   - stock refuses (an untested version): nothing restarted over SSH, the
//     bootloader steps instead
//   - an app with no built-in password (a development build): the card asks
//     for it; left empty, the bootloader steps
//
//   CHROME=/path/to/chrome node test/desktop-ssh-check.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser } from './browser-harness.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-ssh-check-'));
const fwu = path.join(out, 'p1-gnd.fwu');
fs.writeFileSync(fwu, new Uint8Array(64));

const SIRIUS = { path: '/dev/cu.usbmodem1101', usbVendorId: 0x1d6b, usbProductId: 0x0101, serialNumber: '', product: 'Sirius', manufacturer: '' };
const FPVOS = { path: '/dev/cu.usbmodem3101', usbVendorId: 0x1d6b, usbProductId: 0x0104, serialNumber: 'fpvos-p1-gnd', product: 'P1 ground unit - fpvOS [bootstrap]', manufacturer: 'fpvOS' };

// A Mac with a stock P1 ground unit. sessionStorage 'fake': { secrets, answer }
// (answer: the staging command's last line). After the restart command the
// stock port goes and the installer's comes.
const FAKE_APP = `(() => {
  const fake = JSON.parse(sessionStorage.getItem('fake') ?? '{}');
  Object.defineProperty(globalThis, 'FPVOS_DESKTOP', { value: Object.freeze({ version: '1.2.7', os: fake.os ?? 'macos',
    modules: { serial: 1, usb: 1, driver: 1, net: 1, ssh: 2 }, usb: [{ vendorId: 0x1d6b, productId: 0x0100 }], net: [{ vendorId: 0x1d6b, productId: 0x0101 }], secrets: fake.secrets ?? [] }) });
  const calls = window.__calls = [], execs = window.__execs = [], blobs = new Map();
  window.__ports = [${JSON.stringify(SIRIUS)}];
  window.__TAURI__ = { core: { Channel: class { onmessage = null; }, invoke: async (cmd, args) => {
    calls.push(cmd);
    switch (cmd) {
      case 'serial_list': return window.__ports;
      case 'usb_ready': return null;
      // Windows: WinUSB on stock's USB network (fake.driver: what the app says)
      case 'driver_prepare': window.__driver = [args.vendorId, args.productId]; return fake.driver ?? { installed: true, present: true };
      case 'usb_list': return [];
      case 'blob_put': { const id = blobs.size + 1; blobs.set(id, args.length ?? args.byteLength ?? 0); return id; }
      case 'ssh_exec': {
        const e = args.exec;
        execs.push({ command: e.command, user: e.user, secret: e.secret, password: e.password, remote: e.link?.remote, input: args.input ? blobs.get(args.input) : 0 });
        args.onEvent.onmessage?.({ hostKey: 'fake' });
        if (/reboot/.test(e.command) && fake.reboot) throw fake.reboot;   // the link gone since the staging
        if (/reboot/.test(e.command)) { window.__ports = []; setTimeout(() => { window.__ports = [${JSON.stringify(FPVOS)}]; }, 300); return { exitStatus: 0, text: '' }; }
        // the check (no input), then the staging (the installer as input);
        // a P1 Air answers at its first address (2.x: .99), as a ground unit at .100
        const last = fake.answer ?? 'STAGED', stock = 'STOCK ' + (/P1_SKY/.test(e.command) ? 'P1_SKY 2.1.2.rel V1.0' : 'P1_GND_COMMON 2.1.4.rel -') + '\\n';
        if (/^REFUSED/.test(last)) return { exitStatus: 3, text: stock + last + '\\n' };
        if (!args.input) return { exitStatus: 0, text: stock + 'CHECKED\\n' };
        return { exitStatus: last === 'STAGED' ? 0 : 3, text: stock + 'CHECKED\\n' + last + '\\n' };
      }
      case 'serial_open': throw 'the fake port is busy';
      default: throw 'unexpected ' + cmd;
    }
  } } };
})();`;

const failures = [];
const check = (ok, what) => { if (!ok) failures.push(what); };
const harness = await openBrowser({ root, out });
const { cdp, evaluate: js, until, click } = harness;
const step = (id) => js(`(() => { const li = [...document.querySelectorAll('#flow-list li')][${JSON.stringify(id)}]; return li ? { state: li.dataset.state, label: li.querySelector('.label').textContent, detail: li.querySelector('.detail').textContent } : null; })()`);

let runs = 0;
async function card(fake, unit = 'P1 HD VRX') {
  runs += 1;
  await cdp('Page.navigate', { url: `${harness.origin}/?run=${runs}#nothing` });
  await until(`document.readyState === 'complete'`, 10000, 'blank load');
  await js(`sessionStorage.setItem('fake', ${JSON.stringify(JSON.stringify(fake))}); localStorage.clear()`);
  await cdp('Page.navigate', { url: `${harness.origin}/?run=${runs}b#flasher` });
  await until(`document.readyState === 'complete' && !!globalThis.fpvosDesktop?.devices`, 10000, 'page loaded');
  await until(`[...document.querySelector('#device-select').options].some((o) => /Stock/.test(o.text))`, 5000, 'stock P1 listed');
  await js(`document.querySelector('#header-connect').click()`);
  await until(`document.querySelector('#unit-choice').open`, 5000, 'which unit');
  await js(`[...document.querySelectorAll('#unit-choice-options button')].find((b) => b.textContent.includes(${JSON.stringify(unit)})).click()`);
  await until(`!document.querySelector('#device').hidden && document.querySelector('#device-title').textContent === 'Install fpvOS' && document.querySelector('#from-sub').textContent.includes(${JSON.stringify(unit)})`, 5000, 'install card');
  const { root: doc } = await cdp('DOM.getDocument');
  const { nodeId } = await cdp('DOM.querySelector', { nodeId: doc.nodeId, selector: '#file' });
  await cdp('DOM.setFileInputFiles', { nodeId, files: [fwu] });
}

try {
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_APP });

  // 1. staged with the app's secret: no bootloader, on to the installer's port
  await card({ secrets: ['betafpv-p1-stock-root'] });
  check((await step(0))?.label === 'Send the fpvOS installer over USB', `first step: ${JSON.stringify(await step(0))}`);
  check(await js(`document.querySelector('#flow-password-row').hidden`), 'asked for a password the app has');
  await harness.screenshot('ssh-ready');
  await until(`!document.querySelector('#flash').disabled`, 3000, 'Install ready'); await click('#flash');
  await until(`(window.__calls.includes('serial_open') && !window.__ports.some((p) => p.usbProductId === 0x0101)) || document.querySelector('#flow-list li[data-state="failed"]')`, 20000, 'on to the installer');
  await harness.screenshot('ssh-staged');
  const execs = await js('window.__execs');
  check(execs.length === 3, `ssh commands: ${execs.length}`);
  const stockLine = await js(`[...document.querySelectorAll('#log > *')].map((e) => e.textContent).find((t) => /stock firmware P1_GND_COMMON/.test(t)) ?? ''`);
  check(/: stock firmware P1_GND_COMMON 2\.1\.4\.rel, read from the unit at 192\.168\.3\.100$/.test(stockLine), `stock version in the log: ${JSON.stringify(stockLine)}`);
  check(execs[0]?.secret === 'betafpv-p1-stock-root' && execs[0]?.user === 'root' && JSON.stringify(execs[0]?.remote) === '[192,168,3,100]', `login: ${JSON.stringify(execs[0])}`);
  check(!execs[0]?.input && /echo CHECKED$/.test(execs[0]?.command), `the check first, with no input: ${execs[0]?.input}`);
  check(execs[1]?.input > 1_400_000 && /STAGED/.test(execs[1]?.command), `staging command: input ${execs[1]?.input}`);
  check(/reboot/.test(execs[2]?.command ?? ''), 'no restart');
  check((await step(0))?.state === 'done', `ssh step: ${JSON.stringify(await step(0))}`);
  const restart = await step(1);
  check(restart?.state === 'done' && /fpvOS installer/.test(restart.label), `restart step: ${JSON.stringify(restart)}`);
  check(!await js(`[...document.querySelectorAll('#flow-list .label')].some((l) => /Load the recovery/.test(l.textContent))`), 'the recovery load shown though not needed');
  // the installer's port held by another program (the fake's is busy): the card says so
  await until(`/another program has its port open/.test(document.querySelector('#flow-list li[data-state="active"] .detail')?.textContent ?? '')`, 10000, 'busy port said');
  await harness.screenshot('ssh-port-busy');
  const calls = await js('window.__calls');
  check(!calls.includes('usb_open') && !calls.includes('usb_listen'), 'the bootloader was used after staging');

  // 2. stock refuses: the bootloader steps
  await card({ secrets: ['betafpv-p1-stock-root'], answer: 'REFUSED: stock version not tested for this install: 2.0.8.rel' });
  await until(`!document.querySelector('#flash').disabled`, 3000, 'Install ready'); await click('#flash');
  await until(`/Not used/.test(document.querySelector('#flow-list li .detail').textContent) && document.querySelectorAll('#flow-list li[data-state="todo"]').length < 5`, 15000, 'bootloader steps after a refusal');
  await harness.screenshot('ssh-refused');
  const refused = await step(0);
  check(/2\.0\.8\.rel/.test(refused?.detail ?? ''), `refusal detail: ${JSON.stringify(refused)}`);
  check(!(await js('window.__execs')).some((e) => /reboot/.test(e.command)), 'restarted over SSH after a refusal');
  await until(`document.querySelector('#flow-list li:nth-child(2)').dataset.state !== 'todo'`, 10000, 'restart step started');

  // 3. no built-in password: asked; left empty, the bootloader steps without SSH
  await card({ secrets: [] });
  check(await js(`document.querySelector('#flow-password-row').checkVisibility()`), 'no password field without a built-in password');
  await harness.screenshot('ssh-password');
  await until(`!document.querySelector('#flash').disabled`, 3000, 'Install ready'); await click('#flash');
  await until(`/no stock root password/.test(document.querySelector('#flow-list li .detail').textContent)`, 10000, 'no password: not used');
  check((await js('window.__execs')).length === 0, 'SSH tried without a password');

  // 4. a stock P1 Air on the same port: its own installer, staged the same way
  await card({ secrets: ['betafpv-p1-stock-root'] }, 'P1 Air');
  check((await step(0))?.label === 'Send the fpvOS installer over USB', `P1 Air first step: ${JSON.stringify(await step(0))}`);
  await until(`!document.querySelector('#flash').disabled`, 3000, 'P1 Air Install ready'); await click('#flash');
  await until(`window.__calls.includes('serial_open') || document.querySelector('#flow-list li[data-state="failed"]')`, 20000, 'P1 Air on to the installer');
  await harness.screenshot('ssh-p1-air-staged');
  const air = await js('window.__execs');
  check(air.length === 3 && /"P1_SKY"/.test(air[1]?.command) && /'"2\.1\.2\.rel"'/.test(air[1]?.command) && !/P1_GND_COMMON/.test(air[1]?.command), `P1 Air staging command: ${air.length} ${air[1]?.command?.slice(0, 80)}`);
  check(air.every((x) => JSON.stringify(x.remote) === '[192,168,3,99]'), `P1 Air at stock 2.x's address: ${air.map((x) => x.remote).join(' ')}`);
  const airLine = await js(`[...document.querySelectorAll('#log > *')].map((e) => e.textContent).find((t) => /stock firmware P1_SKY/.test(t)) ?? ''`);
  check(/P1 Air: stock firmware P1_SKY 2\.1\.2\.rel \(hardware V1\.0\), read from the unit at 192\.168\.3\.99$/.test(airLine), `P1 Air stock version in the log: ${JSON.stringify(airLine)}`);
  check(air[1]?.input > 1_000_000 && /reboot/.test(air[2]?.command ?? ''), `P1 Air staged and restarted: input ${air[1]?.input}`);
  check((await step(1))?.state === 'done' && /fpvOS installer/.test((await step(1))?.label), `P1 Air restart step: ${JSON.stringify(await step(1))}`);

  // 5. Windows: WinUSB goes on stock's USB network before any SSH (its own
  // RNDIS driver holds it otherwise), as the P1 AIO's recipe does
  await card({ secrets: ['betafpv-p1-stock-root'], os: 'windows' }, 'P1 Air');
  await until(`!document.querySelector('#flash').disabled`, 3000, 'Windows Install ready'); await click('#flash');
  await until(`window.__calls.includes('serial_open') || document.querySelector('#flow-list li[data-state="failed"]')`, 20000, 'Windows on to the installer');
  const win = await js('window.__calls');
  check(win.includes('driver_prepare') && win.indexOf('driver_prepare') < win.indexOf('ssh_exec'), `WinUSB before SSH: ${win.join(' ')}`);
  check(JSON.stringify(await js('window.__driver')) === JSON.stringify([0x1d6b, 0x0101]), `WinUSB on 1d6b:0101: ${JSON.stringify(await js('window.__driver'))}`);
  check((await js('window.__execs')).length === 3, `Windows ssh commands: ${(await js('window.__execs')).length}`);
  // the network not there: the bootloader steps, no SSH
  await card({ secrets: ['betafpv-p1-stock-root'], os: 'windows', driver: { installed: false, present: false } }, 'P1 Air');
  await until(`!document.querySelector('#flash').disabled`, 3000, 'Windows Install ready (no network)'); await click('#flash');
  await until(`/Not used: stock's USB network \\(1D6B:0101\\) is not on USB/.test(document.querySelector('#flow-list li .detail').textContent)`, 10000, 'no network on Windows: not used');
  check((await js('window.__execs')).length === 0, 'SSH tried without the USB network');

  // 6. staged, but the restart never reaches stock: said as it is (the installer
  // is on the unit and starts at its next start), and no bootloader steps
  await card({ secrets: ['betafpv-p1-stock-root'], reboot: 'no answer from 192.168.3.100:22' });
  await until(`!document.querySelector('#flash').disabled`, 3000, 'Install ready (no restart)'); await click('#flash');
  await until(`document.querySelector('#flow-list li[data-state="failed"]')`, 30000, 'the restart that never got there fails the step');
  const unsent = await js(`({ detail: document.querySelector('#flow-list li[data-state="failed"] .detail').textContent, result: document.querySelector('#flow-result').textContent, calls: window.__calls, execs: window.__execs.length })`);
  check(/could not be told to restart/.test(unsent.detail), `restart not sent, step: ${unsent.detail}`);
  check(/installer is on the unit and starts by itself/.test(unsent.result) && !/Nothing was written/.test(unsent.result), `restart not sent, advice: ${unsent.result}`);
  check(!unsent.calls.includes('usb_open') && unsent.execs === 5, `restart not sent: ${unsent.execs} ssh commands, ${unsent.calls.join(' ')}`);
} catch (e) {
  failures.push(e.message);
} finally {
  await harness.close();
}
for (const p of harness.problems ?? []) if (!/fake port|busy|NetworkError|unexpected usb|bootloader/.test(p)) failures.push(`page: ${p}`);
if (failures.length) { console.log(`FAIL\n${failures.join('\n')}\nscreens: ${out}`); process.exit(1); }
console.log('PASS');

// The BETAFPV P1 AIO's recipe for the desktop app: how a stock AIO gets fpvOS
// (and back), on the app's modules. It is the profile's preparation stage
// (devices/fpvos-p1-aio.js, preparation.recipe): in the app the page runs it;
// in a browser the unit goes to the Flasher Companion.
//
//   check, install        over stock's USB network (RNDIS 1d6b:0101, the
//                         app's TCP stack) and SSH: p1-aio.js's installer
//   ram-boot              start the fpvOS on the spare bank from RAM, stock
//                         still selected: SSH to stock's USB loader, then the
//                         loader (usb) (p1-aio-loader.js)
//   loader-stock          in the loader: erase fpvOS's boot record
//   loader-log            in the loader after a failed start: the kernel's log
//   fpvos-loader-stock    on an fpvOS whose updater refuses the return to
//                         stock: to the loader by crashes (ssh 2), then
//                         loader-stock
import {
  parseP1AioBundle, loadAssets, imagesOf, bundleTar, unitOf, readOf, updaterForm, sha256, command, outcome, stopReason,
  READ_COMMAND, DIAG_COMMAND,
} from './p1-aio.js';
import {
  AioLoader, LOADER_USB, startFromRam, backToStock, crashLog, unpacked, ramImages, fpvosToLoader,
  CRASH_COMMAND, SAYS_CRASHING,
} from './p1-aio-loader.js';

export const STOCK_USB = Object.freeze({ vendorId: 0x1d6b, productId: 0x0101 });
export const FPVOS_USB = Object.freeze({ vendorId: 0x1d6b, productId: 0x0104 });
export const SECRET = 'betafpv-p1-stock-root';
const USER = 'root';
const DIR = 'fpvos-p1-aio-install';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TO_STOCK = 'Unplug the AIO and its power for five seconds: it starts stock.';

// The step texts, as the panel says them.
export const STEP_TEXT = Object.freeze({
  driver: 'Installing the USB driver for the AIO\'s network (once on this PC)',
  connect: 'Connecting to the AIO',
  send: 'Sending the installer',
  check: 'Checking the AIO',
  write: 'Writing fpvOS to the spare bank',
  switch: 'Switching the AIO to fpvOS',
  reboot: 'Restarting the AIO into its USB loader',
  verify: 'Verifying the USB loader',
  load: 'Loading fpvOS into RAM',
  boot: 'Starting fpvOS',
  erase: 'Erasing fpvOS\'s boot record',
  log: 'Reading the kernel\'s log',
});

// ------------------------------------------------------------ the parts --
const ctxOf = (step, { app, fwu = null, password = null, assets = null, askedLoader = false, onUpdate = () => {}, wait = sleep }) => {
  const status = (s) => onUpdate({ status: s });
  const stepTo = (s) => onUpdate({ step: s, text: STEP_TEXT[s] ?? s });
  return { step, app, fwu, password, assets, askedLoader, onUpdate, wait, status, stepTo };
};

const authOf = (c) => {
  if (c.password) return { password: c.password };
  if (c.app.secrets.includes(SECRET)) return { secret: SECRET };
  throw new Error('Enter stock\'s root password first.');
};

async function firmware(c) {
  if (!c.fwu) throw new Error('Choose the AIO\'s fpvOS (.fwu) first.');
  const parsed = await parseP1AioBundle(c.fwu);
  if (parsed.errors.length) throw new Error(parsed.errors.join(' '));
  c.status(`fpvOS ${parsed.versionText} (SHA-256 ${parsed.sha256})`);
  const [k, d] = parsed.sections;
  // ram(): the kernel and device tree a RAM start loads (the loader steps)
  return { parsed, images: imagesOf(c.fwu, parsed.sections), ram: () => ramImages(c.fwu.subarray(k.offset, k.offset + k.length), c.fwu.subarray(d.offset, d.offset + d.length)) };
}

async function windowsDriver(c, ids) {
  if (c.app.os !== 'windows') return;
  c.stepTo('driver');
  const ready = await c.app.driver.prepare(ids.vendorId, ids.productId);
  if (!ready.present) throw new Error('No stock P1 AIO network (USB 1D6B:0101) found. Is the AIO plugged in and on stock firmware?');
  if (ready.installed) c.status('WinUSB is bound to the AIO\'s USB network.');
}

// A command on stock over its USB network. Stock answers at .99, some units
// at .100, and only once fully started: nothing is sent before the
// connection is made, so keep trying.
const ADDRESSES = Object.freeze([[192, 168, 3, 99], [192, 168, 3, 100]]);
const ROUNDS = 3;
const notReached = (m) => /^no answer from/.test(m) || /refused the connection$/.test(m);
const linkTo = (remote) => ({ ...STOCK_USB, local: [192, 168, 3, 50], prefix: 24, remote, port: 22, connectTimeoutMs: 10000 });

function onStock(c) {
  const auth = authOf(c);
  let tries = 0;
  return async (cmd, input, onLine) => {
    let last = '';
    for (let round = 0; round < ROUNDS; round++) {
      for (const remote of ADDRESSES) {
        tries++;
        try {
          return await c.app.ssh.exec({
            link: linkTo(remote), user: USER, ...auth, command: cmd, input,
            onEvent: (e) => {
              if ('link' in e && tries === 1) c.status(e.link);
              else if ('hostKey' in e) { c.status(`Connected (host key SHA256 ${e.hostKey}).`); if (input) c.stepTo('send'); }
              else if ('sent' in e && input) c.onUpdate({ progress: { name: 'bundle', done: e.sent, total: input.length } });
              else if ('line' in e) onLine(e.line);
              else if ('quiet' in e) c.status(`no output for ${e.quiet} s: the unit is still working`);
            },
          });
        } catch (e) {
          const m = String(e?.message ?? e);
          if (!notReached(m)) throw new Error(m);
          c.status(`${m}; nothing was sent (try ${tries} of ${ROUNDS * ADDRESSES.length})`);
          if (m.includes('refused')) await c.wait(3000);
          last = m;
        }
      }
    }
    throw new Error(`The AIO's stock firmware did not accept a connection at 192.168.3.99 or 192.168.3.100 over USB in ${ROUNDS * ADDRESSES.length} tries (last: ${last}). Nothing was sent. Is it on stock firmware and fully started? Unplug it, plug it back in, wait 30 s, and retry.`);
  };
}

// Read the unit's records (read only) and make its bundle; a unit refused
// is read for the log, and nothing is written.
async function bundleForUnit(c, run, images) {
  c.stepTo('connect');
  c.status('Connecting to the AIO over USB...');
  const read = await run(READ_COMMAND, null, () => {});
  let unit;
  try {
    if (read.exitStatus !== 0) throw new Error(`The AIO's boot records could not be read (exit status ${read.exitStatus})`);
    let r;
    try { r = readOf(read.text); } catch (e) { throw new Error(`The AIO's boot records could not be read: ${e.message}`); }
    try { unit = unitOf(r, c.assets); } catch (e) { throw new Error(`The AIO's ${e.message}`); }
  } catch (why) {
    c.status('What the unit answered:');
    for (const l of read.text.split('\n')) c.status(`gpt ${l}`);
    c.status('Reading what this unit is, for the log (read only):');
    const lines = [];
    try { await run(DIAG_COMMAND, null, (l) => lines.push(`diag ${l}`)); } catch (d) { lines.push(`the unit's state could not be read: ${d.message}`); }
    lines.forEach(c.status);
    throw new Error(`${why.message}. Nothing was written. Send the log.`);
  }
  c.status(unit.fpvosBank === 1
    ? `Stock runs from bank 0 (GPT record 0: SHA-256 ${await sha256(unit.stock)}, stock 2.1.2's layout, ${updaterForm(unit.stock, c.assets) ? 'as stock\'s own updater writes it' : 'as the factory writes it'}): fpvOS goes to bank 1`
    : `Stock runs from bank 1 (GPT record 1: SHA-256 ${await sha256(unit.stock)}, a bank-1 stock 2.1.2 unit's layout): fpvOS goes to bank 0`);
  return { unit, tar: await bundleTar({ images, unit, assets: c.assets }) };
}

// ------------------------------------------------- the installer's steps --
async function installerStep(c) {
  const { images } = await firmware(c);
  await windowsDriver(c, STOCK_USB);
  const run = onStock(c);
  const { tar } = await bundleForUnit(c, run, images);
  c.status(`running on the unit: ${command(c.step)}`);
  const lines = [];
  let result;
  try {
    result = { value: await run(command(c.step), tar, (l) => {
      lines.push(l);
      if (l.startsWith('fpvOS: checking')) c.stepTo('check');
      else if (l.startsWith('fpvOS: writing ')) c.stepTo('write');
      else if (l.includes('selecting it')) c.stepTo('switch');
      c.status(l);
    }) };
  } catch (e) { result = { error: e }; }
  outcome(c.step, result, lines);
  if (result.value) c.status(`the installer exited with status ${result.value.exitStatus}`);
  return c.step === 'check'
    ? 'The AIO passed every check; nothing was written. Install fpvOS when you are ready.'
    : 'fpvOS is installed and the AIO restarts on it. Press Connect to update it, or for its Tools.';
}

// ------------------------------------------------------ the loader steps --
// What stock runs to go to its USB loader (its own fb_reboot), after the
// installer's checks and each image compared with its partition on the
// spare bank: nothing is written.
const TO_LOADER = 'sync && PATH=/sbin:/usr/sbin:/bin:/usr/bin /etc/fb_reboot 9311';
export const SAYS_HELD = 'fpvOS: the spare bank holds this image';
export const SAYS_RESTART = 'fpvOS: restarting into the USB loader';

export function loaderCommand(then, fpvosBank) {
  const [k, d, r] = fpvosBank === 0 ? [12, 14, 16] : [13, 15, 17];
  return `cd /tmp && rm -rf ${DIR} && tar -xf - && sh ${DIR}/install.sh check && cd ${DIR} && `
    + `for p in 'kernel.img ${k}' 'betafpv-p1-aio.dtb ${d}' 'rootfs.squashfs ${r}'; do set -- $p; `
    + 'n=$(( $(wc -c < $1) / 4096 )); '
    + '[ "$(dd if=/dev/mtd$2 bs=4096 count=$n 2>/dev/null | md5sum | cut -d\' \' -f1)" = "$(md5sum < $1 | cut -d\' \' -f1)" ] '
    + "|| { echo \"fpvOS: STOP: the spare bank does not hold this app's $1: install fpvOS first\"; echo 'fpvOS: Nothing was written.'; exit 1; }; "
    + `done && echo '${SAYS_HELD}' && echo '${SAYS_RESTART}' && ${then}`;
}

// The restart usually takes the session along: once both lines were said, a
// lost session is the loader on its way.
export function loaderEntry(result, lines) {
  const said = (w) => lines.some((l) => l.trim() === w);
  if (said(SAYS_HELD) && said(SAYS_RESTART)) return;
  if (result.error) throw result.error;
  throw new Error(stopReason(result.value.text));
}

async function openLoader(c, waitMs) {
  c.stepTo('verify');
  c.status('Waiting for the AIO\'s USB loader (1d6b:0100)…');
  const loader = await AioLoader.open(c.app, { waitMs, log: c.status, wait: c.wait });
  try { await loader.verify(); } catch (e) { await loader.close(); throw e; }
  return loader;
}

// What USB shows: fpvOS (its updater's serial port), the loader, stock (its
// serial port), or nothing of the AIO.
async function seen(app) {
  const ports = await app.serial.list().catch(() => []);
  const has = (ids) => ports.some((p) => p.usbVendorId === ids.vendorId && p.usbProductId === ids.productId);
  if (has(FPVOS_USB)) return 'fpvos';
  if ((await app.usb.list().catch(() => [])).some((d) => d.vendorId === LOADER_USB.vendorId && d.productId === LOADER_USB.productId)) return 'loader';
  if (has(STOCK_USB)) return 'stock';
  return 'none';
}

async function readKernelLog(c, loader, k) {
  if (k.logAddr == null) {
    throw new Error('This page does not know where this fpvOS kernel keeps its log (a kernel newer than the page): a newer page reads it.');
  }
  c.stepTo('log');
  c.status('Reading the kernel\'s log from RAM (128 KiB, about a minute)…');
  const lines = await crashLog(loader, k.logAddr, (done, total) => c.onUpdate({ progress: { name: 'kernel log', done, total } }));
  if (!lines.some((l) => l.includes('Linux version') || l.includes('Booting Linux'))) {
    c.status('No Linux boot messages in it: the kernel printed nothing, or RAM did not survive the reset.');
  }
  for (const l of lines) c.status(`kernel: ${l}`);
  return lines.length;
}

async function ramBoot(c) {
  const fw = await firmware(c);
  const { images } = fw, ram = fw.ram();
  const k = unpacked(ram.kernel);
  await c.app.usb.ready?.();   // on macOS: the administrator prompt, before anything starts
  await windowsDriver(c, STOCK_USB);
  const run = onStock(c);
  const { unit, tar } = await bundleForUnit(c, run, images);
  const lines = [];
  let result;
  try { result = { value: await run(loaderCommand(TO_LOADER, unit.fpvosBank), tar, (l) => { lines.push(l); c.status(l); }) }; } catch (e) { result = { error: e }; }
  loaderEntry(result, lines);
  c.stepTo('reboot');
  const loader = await openLoader(c, 60000);
  try {
    c.stepTo('load');
    await startFromRam(loader, { ...ram, bank: unit.fpvosBank, log: c.status,
      progress: (name, done, total) => c.onUpdate({ progress: { name, done, total } }) });
  } catch (e) {
    throw new Error(/Unplug/.test(e.message) ? e.message : `${e.message} Nothing was written to the flash. ${TO_STOCK}`);
  } finally { await loader.close(); }
  c.stepTo('boot');
  c.status('The kernel is started. Watching USB for fpvOS (up to 3 minutes)…');
  const start = Date.now();
  let gone = false, said = 0;
  while (Date.now() - start < 180000) {
    const settled = gone || Date.now() - start > 10000;   // the loader stays listed a moment
    const now = await seen(c.app);
    if (now === 'fpvos') {
      c.status('fpvOS is on USB (1d6b:0104).');
      return 'fpvOS started from RAM with its files read from the spare bank. Stock is still selected: a power cycle starts stock. Press Connect for its updater.';
    }
    if (now === 'loader' && settled) {
      c.status('The USB loader came back: fpvOS crashed or hung, and the trap caught it.');
      let n;
      try {
        const again = await openLoader(c, 10000);
        try { n = await readKernelLog(c, again, k); } finally { await again.close(); }
      } catch (e) {
        throw new Error(`fpvOS did not start, and its kernel log could not be read (${e.message}). Save the log and send it. ${TO_STOCK}`);
      }
      throw new Error(`fpvOS did not start: its kernel log (${n} lines) is in this log. Save the log and send it. ${TO_STOCK}`);
    }
    if (now === 'stock' && settled) throw new Error('The AIO came back on stock: fpvOS\'s kernel reset without tripping the trap. Nothing was changed. Save the log and send it.');
    if (now === 'none') gone = true;
    const secs = Math.floor((Date.now() - start) / 1000);
    if (secs >= said + 15) { said = secs; c.status(`${secs} s: nothing on USB yet (fpvOS takes a while to start)`); }
    await c.wait(500);
  }
  throw new Error(`Nothing appeared on USB within 3 minutes of starting fpvOS. Nothing was written to the flash. Save the log and send it. ${TO_STOCK}`);
}

async function loaderStock(c) {
  const assets = c.assets;
  await c.app.usb.ready?.();
  const loader = await openLoader(c, 5000);
  try {
    c.stepTo('erase');
    return await backToStock(loader, { assets, log: c.status, wait: c.wait });
  } finally { await loader.close(); }
}

async function loaderLog(c) {
  const ram = (await firmware(c)).ram();
  const k = unpacked(ram.kernel);
  await c.app.usb.ready?.();
  const loader = await openLoader(c, 5000);
  try {
    const n = await readKernelLog(c, loader, k);
    return `The kernel's log (${n} lines) is in this log: save it and send it. ${TO_STOCK}`;
  } finally { await loader.close(); }
}

// From fpvOS. askedLoader: the page's updater session asked fpvOS for the
// loader (REBOOT "loader", where its fpvOS has it), so it is awaited first;
// then the crashes.
async function fpvosLoaderStock(c) {
  await c.app.usb.ready?.();   // on macOS: the administrator prompt, first
  c.stepTo('connect');
  const loaderPresent = async () => (await c.app.usb.list()).some((d) => d.vendorId === LOADER_USB.vendorId && d.productId === LOADER_USB.productId);
  if (c.askedLoader) {
    c.status('fpvOS was asked to restart into the USB loader; waiting for it (up to 90 s)');
    const until = Date.now() + 90000;
    while (Date.now() < until && !await loaderPresent()) await c.wait(2000);
    if (!await loaderPresent()) c.status('the USB loader did not appear within 90 s; trying the crashes');
  }
  const reach = {
    loader: loaderPresent,
    pause: (ms) => c.wait(ms),
    async crash() {
      // fpvOS starts its SSH some seconds after it is on USB
      const until = Date.now() + 150000;
      for (;;) {
        const lines = [];
        try {
          await c.app.ssh.exec({
            system: { host: [192, 168, 2, 1], port: 22, connectTimeoutMs: 3000 }, user: 'root', password: 'root', command: CRASH_COMMAND,
            onEvent: (e) => { if ('line' in e) lines.push(e.line); else if ('hostKey' in e) c.status(`fpvOS's SSH: host key SHA256 ${e.hostKey}`); },
          });
          return lines;
        } catch (e) {
          // the crash ends the session as it is
          if (lines.length) return lines;
          const m = String(e?.message ?? e);
          if (!/^no answer from/.test(m) || Date.now() >= until) throw new Error(m);
          if (await loaderPresent()) return [SAYS_CRASHING];
          await c.wait(2000);
        }
      }
    },
  };
  await fpvosToLoader(reach, c.status);
  c.stepTo('reboot');
  return loaderStock(c);
}

// ---------------------------------------------------------- the recipe --
// steps: what the panel offers. modules: what each needs of the app;
// fwu / password: what the panel must give it. `more`: offered under "More".
export const P1_AIO_RECIPE = Object.freeze({
  id: 'p1-aio',
  // what Connect's device list shows in the app besides serial ports: the AIO
  // in its USB loader, which has none
  usb: Object.freeze([Object.freeze({ ...LOADER_USB, label: 'A unit in its USB bootloader (P1, P1 AIO, SteadyDigital)' })]),
  password: Object.freeze({ secret: SECRET, label: 'Stock\'s root password (BETAFPV\'s)' }),
  steps: Object.freeze([
    { id: 'check', label: 'Check the AIO', modules: { driver: 1, net: 1, ssh: 1 }, fwu: true, password: true },
    { id: 'install', label: 'Install fpvOS', primary: true, modules: { driver: 1, net: 1, ssh: 1 }, fwu: true, password: true },
    { id: 'ram-boot', label: 'Start fpvOS from RAM', more: true, modules: { usb: 1, driver: 1, net: 1, ssh: 1, serial: 1 }, fwu: true, password: true,
      note: 'Starts the fpvOS already on the spare bank once, from RAM, through the USB loader; stock stays selected.' },
    { id: 'loader-stock', label: 'Back to stock (unit in its USB loader)', more: true, modules: { usb: 1, driver: 1 },
      note: 'Erases fpvOS\'s boot record from the USB loader, so stock starts.' },
    { id: 'loader-log', label: 'Read the kernel\'s log (unit in its USB loader)', more: true, modules: { usb: 1, driver: 1 }, fwu: true,
      note: 'After a RAM start that failed: the log of the fpvOS kernel that was started.' },
    { id: 'fpvos-loader-stock', label: 'Back to stock from fpvOS, through the USB loader', more: true, modules: { usb: 1, driver: 1, ssh: 2 },
      note: 'For an fpvOS whose updater refuses the return to stock: crashes its kernel until the USB loader starts, then erases fpvOS\'s boot record.' },
  ].map(Object.freeze)),
  // A step's need of the app: [] when it has everything.
  missing: (app, id) => app?.needs?.(P1_AIO_RECIPE.steps.find((s) => s.id === id)?.modules ?? {}) ?? ['the desktop app'],
  async run(id, options) {
    const c = ctxOf(id, options);
    const missing = P1_AIO_RECIPE.missing(c.app, id);
    if (missing.length) throw new Error(`This needs a newer fpvOS Companion app (it lacks ${missing.join(', ')}).`);
    c.assets ??= await loadAssets();
    if (id === 'check' || id === 'install' || id === 'bank1' || id === 'select') return installerStep(c);
    if (id === 'ram-boot') return ramBoot(c);
    if (id === 'loader-stock') return loaderStock(c);
    if (id === 'loader-log') return loaderLog(c);
    if (id === 'fpvos-loader-stock') return fpvosLoaderStock(c);
    throw new Error(`No such P1 AIO step: ${id}`);
  },
});

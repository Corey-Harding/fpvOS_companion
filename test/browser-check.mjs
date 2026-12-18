#!/usr/bin/env node
// Runs the page in headless Chrome against fake-serial.js and flashes an
// image through the real UI: bare image, archive and reselect paths, plus
// profile mismatch / unsupported device checks. No physical USB access.
//   node test/browser-check.mjs [IMG] [OUTDIR]
// CHROME=/path/to/chromium selects a browser; VRX_IMG adds signed stock VRX flows;
// ONLY=exportView,unifiedRecording runs only those scenarios.
// Defaults to a synthetic air image. Screenshots go to OUTDIR (a temp dir by default).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import http from 'node:http';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { airImage, vrxImage, storedZip } from './fixtures.mjs';
import { openBrowser, PUBLIC_ASSETS } from './browser-harness.mjs';
import { crc32 } from '../checksum.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = process.argv[3] ?? fs.mkdtempSync(path.join(os.tmpdir(), 'flasher-check-'));
fs.mkdirSync(out, { recursive: true });
const img = process.argv[2] ? path.resolve(process.argv[2]) : path.join(out, 'Ascent_H_Sky_18_21_10.img');
if (!process.argv[2]) fs.writeFileSync(img, airImage());
if (!fs.existsSync(img)) { console.error('usage: browser-check.mjs [IMG] [OUTDIR]'); process.exit(2); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fake = fs.readFileSync(path.join(root, 'test/fake-serial.js'), 'utf8');

async function connectedPage(query = '') {
  await cdp('Page.navigate', { url: `${base}${query}` });
  await until("document.readyState === 'complete' && document.querySelector('#unit-info') && !document.querySelector('#unit-info').hidden", 10000, 'auto-connect');
  await js("document.querySelector('#image-details').open = true");   // a chosen file's details
}

// Configuration opens on the unit's own tab: open the HUD layout, its second.
async function toHud() {
  await until("document.body.dataset.view === 'configure' && !document.querySelector('#tab-hud').hidden && !document.querySelector('#config-tabs').hidden", 10000, 'the HUD layout tab');
  await js("document.querySelector('#tab-hud').click()");
}

// A stock unit from Connect: the unit card, ready to start (its checklist once started).
async function stockCard(query, unitName) {
  await cdp('Page.navigate', { url: `${base}${query}` });
  await until("document.readyState === 'complete' && !document.querySelector('#header-connect').hidden", 10000, 'stock page');
  await js("document.querySelector('#header-connect').click()");
  if (unitName) {
    await until("document.querySelector('#unit-choice').open", 3000, 'which stock P1');
    await js(`[...document.querySelectorAll('#unit-choice-options button')].find((b) => b.textContent === ${JSON.stringify(unitName)}).click()`);
  }
  await until("!document.querySelector('#device').hidden && document.querySelector('#device-title').textContent === 'Install fpvOS'", 3000, 'install card');
}

// the test catalog lists no P1 Air release: the card asks for a local file
async function flowFile(file) {
  if (!await js("document.querySelector('#flash').disabled && /choose a file/i.test(document.querySelector('#hint').textContent)")) throw new Error('With no release listed, the card must ask for the unit\'s file.');
  const { root: doc } = await cdp('DOM.getDocument');
  const { nodeId } = await cdp('DOM.querySelector', { nodeId: doc.nodeId, selector: '#file' });
  await cdp('DOM.setFileInputFiles', { nodeId, files: [file] });
}

async function p1PreparationControls() {
  console.log('--- P1 install card: steps run on their own, a chooser is a button in its row, cancel');
  await stockCard('?device=p1stock', 'BETAFPV P1 Air');
  // nothing happens before the one button
  if (await js("Array.isArray(window.__fake.p1RebootRaw)")) throw new Error('The unit was restarted before Install was pressed.');
  if (!await js("document.querySelector('#flow').checkVisibility() === false && /stock firmware/i.test(document.querySelector('#from-name').textContent)")) throw new Error('The card must start as the unit card, stock firmware on the left.');
  await flowFile(p1Fwu);
  await until("!document.querySelector('#flash').disabled && /Install fpvOS/.test(document.querySelector('#flash').textContent)", 3000, 'Install for the file');
  await shot('p1-ready-card');
  await js(`navigator.hid.requestDevice = () => new Promise(resolve => { window.resolveP1Chooser = resolve; });
    document.querySelector('#flash').click();`);
  // once started: the checklist, every step on its own
  await until("!document.querySelector('#flow-list').hidden && document.querySelector('#device').hidden", 3000, 'the checklist');
  // step 1 runs by itself, then step 2 waits for its chooser behind a button in its row
  await until("Array.isArray(window.__fake.p1RebootRaw) && document.querySelector('#flow-list li:nth-child(1)').dataset.state === 'done'", 8000, 'step 1 done');
  await until("document.querySelector('#flow-list li:nth-child(2)').dataset.state === 'active' && document.querySelector('#flow-list li:nth-child(2) button.pick')", 8000, 'step 2 asks for the device');
  if (!await js("document.querySelector('#flow-exit').disabled && document.querySelector('#flow-go').textContent === 'Cancel'")) throw new Error('A running install must offer Cancel and not leave.');
  await js("document.querySelector('#flow-list li:nth-child(2) button.pick').click()");
  await until("typeof window.resolveP1Chooser === 'function'", 3000, 'HID chooser requested');
  await js("window.resolveP1Chooser([])");
  // nothing selected: the step keeps its button
  await until("/No device selected/.test(document.querySelector('#flow-list li:nth-child(2)').textContent) && document.querySelector('#flow-list li:nth-child(2) button.pick')", 3000, 'no device: ask again');
  // Cancel ends the waiting step
  await js("document.querySelector('#flow-go').click()");
  await until("document.querySelector('#flow-list li:nth-child(2)').dataset.state === 'failed' && !document.querySelector('#flow-list li:nth-child(2) button.pick')", 3000, 'cancel ends the step');
  if (!await js("/power/.test(document.querySelector('#flow-result').textContent) && document.querySelector('#flow-go').textContent === 'Back to all devices' && !document.querySelector('#flow-links').hidden")) throw new Error('A failed step must say what to do next and offer the log.');
  await shot('p1-flow-failed');
}

async function steadyDigitalStockDetection() {
  console.log('--- SteadyDigital stock detection from Connect, the same card as the P1');
  await cdp('Page.navigate', { url: `${base}?device=sdstock` });
  await until("document.readyState === 'complete' && !document.querySelector('#header-connect').hidden", 10000, 'stock SteadyDigital page');
  const fail = [];
  if (!await js("document.querySelector('#unit-info').hidden")) fail.push('stock SteadyDigital auto-connected as a device');
  if (!await js("document.querySelector('#flow').hidden")) fail.push('install card shown before a stock SteadyDigital was found');
  // the stock Sirius port belongs to the SteadyDigital and the Draco alike: the user says which
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-choice').open", 3000, 'which stock Sirius unit');
  const offered = String(await js("[...document.querySelectorAll('#unit-choice-options button')].map((b) => b.textContent).join('|')"));
  if (offered !== 'HGLRC Draco|Skyzone SteadyDigital') fail.push(`wrong stock Sirius choices: ${offered}`);
  if (await js("Array.isArray(window.__fake.p1RebootRaw)")) fail.push('a reboot was sent before the unit was chosen');
  await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => b.textContent === 'Skyzone SteadyDigital').click()");
  await until("!document.querySelector('#device').hidden && document.querySelector('#device-title').textContent === 'Install fpvOS'", 3000, 'install card');
  if (!await js("/Skyzone SteadyDigital/.test(document.querySelector('#from-sub').textContent) && !/P1/.test(document.querySelector('#device').textContent)")) fail.push('card names the wrong board');
  await flowFile(p1Fwu);
  await until("!document.querySelector('#flash').disabled", 3000, 'Install for the file');
  await js("navigator.hid.requestDevice = () => new Promise(() => {}); document.querySelector('#flash').click()");
  await until("/Skyzone SteadyDigital/.test(document.querySelector('#flow-title').textContent)", 3000, 'the checklist');
  await until("Array.isArray(window.__fake.p1RebootRaw)", 8000, 'restart sent');
  if (String(await js("window.__fake.p1RebootRaw")) !== String([0xaa, 5, 0, 0x1d, 0, 0, 0xcc, 0xeb, 0xaa])) fail.push('wrong SteadyDigital restart bytes');
  await until("document.querySelector('#flow-list li:nth-child(1)').dataset.state === 'done' && document.querySelector('#flow-list li:nth-child(2)').dataset.state === 'active'", 8000, 'steps walked');
  await shot('sd-flow');
  return fail;
}

async function preparationBlockedOffLinux(linuxUA) {
  console.log('--- off Linux/ChromeOS, stock preparation goes to the fpvOS Companion app (macOS, Windows)');
  const fail = [];
  const uas = {
    macOS: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36',
    Windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36',
  };
  try {
    for (const [os, ua] of Object.entries(uas)) {
      await cdp('Emulation.setUserAgentOverride', { userAgent: ua });
      await cdp('Page.navigate', { url: `${base}?device=sdstock` });
      await until("document.readyState === 'complete' && !document.querySelector('#header-connect').hidden", 10000, `stock page (${os} UA)`);
      await js("document.querySelector('#header-connect').click()");
      await until("document.querySelector('#unit-choice').open", 3000, `which stock Sirius unit (${os})`);
      await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => b.textContent === 'Skyzone SteadyDigital').click()");
      await until("!document.querySelector('#recovery-app').hidden && document.querySelector('#recovery-app').open", 3000, `recovery app panel (${os})`);
      if (!await js(`document.querySelector('#recovery-os').textContent === ${JSON.stringify(os)}`)) fail.push(`${os}: the panel does not name ${os}`);
      if (os === 'macOS') {
        // the Terminal command fetches the app (no quarantine): the latest release's zip,
        // or ./recovery-app/'s when the page is served from localhost, as here
        if (await js("document.querySelector('#recovery-terminal').hidden")) fail.push('macOS: no Terminal command');
        if (!await js("/(releases\\/download\\/desktop-v[\\w.-]+|recovery-app)\\/fpvOS-Companion-macOS\\.zip'/.test(document.querySelector('#recovery-command').textContent)")) fail.push('macOS: the command does not fetch the app zip');
      } else if (!await js("document.querySelector('#recovery-terminal').hidden")) fail.push(`${os}: a Terminal command shown`);
      if (!await js("/Download/.test(document.querySelector('#recovery-download').textContent)")) fail.push(`${os}: no download button`);
      // the app does the bootloader step: the page must not start preparation or send a reboot
      if (!await js("document.querySelector('#flow-list').hidden")) fail.push(`${os}: the browser install card opened`);
      if (await js("Array.isArray(window.__fake.p1RebootRaw)")) fail.push(`${os}: a reboot was sent`);
      await shot(`recovery-app-${os}`);
      // the app starts the unit's installer, on fpvOS's USB id: the page must
      // not open it (the app could not reach the unit)
      if (!await js("document.body.textContent.includes('this page holds no port of the unit')")) fail.push(`${os}: no word that the page let go of the unit`);
      await js('window.__fake.installerUp()');
      await new Promise((r) => setTimeout(r, 1500));
      if (await js('window.__fake.opens')) fail.push(`${os}: the page opened the Companion's installer port`);
    }
  } finally {
    await cdp('Emulation.setUserAgentOverride', { userAgent: linuxUA });
  }
  return fail;
}

// A stock P1 AIO: Connect offers it with the other stock P1s; the Flasher
// Companion installs it, on every system (no browser path), and where there is
// no app (Linux) the page says so and does nothing to the unit.
async function p1AioStock(linuxUA) {
  console.log('--- stock P1 AIO: the fpvOS Companion app, never the browser preparation');
  const fail = [];
  const pick = async (os) => {
    await cdp('Page.navigate', { url: `${base}?device=p1stock` });
    await until("document.readyState === 'complete' && !document.querySelector('#header-connect').hidden", 10000, `stock P1 page (${os})`);
    await js("document.querySelector('#header-connect').click()");
    await until("document.querySelector('#unit-choice').open", 3000, `which stock P1 (${os})`);
    await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => b.textContent === 'BETAFPV P1 AIO').click()");
  };
  try {
    await cdp('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36' });
    await pick('macOS');
    await until("!document.querySelector('#recovery-app').hidden && document.querySelector('#recovery-app').open", 3000, 'Companion panel for the AIO');
    if (!await js("/P1 AIO/.test(document.querySelector('#recovery-summary').textContent)")) fail.push('AIO: the panel does not name the P1 AIO');
    if (!await js("/choose BETAFPV P1 AIO/.test(document.querySelector('#recovery-os-note').textContent)")) fail.push('AIO: the panel does not say what to choose in the app');
    if (!await js("/own USB network/.test(document.querySelector('#recovery-why').textContent) && !/bootloader/.test(document.querySelector('#recovery-why').textContent)")) fail.push('AIO: the panel gives the bootloader as the reason');
    if (!await js("document.querySelector('#flow-list').hidden")) fail.push('AIO: the browser install card opened');
    if (await js("Array.isArray(window.__fake.p1RebootRaw)")) fail.push('AIO: a reboot was sent');
    await shot('p1-aio-companion');
  } finally {
    await cdp('Emulation.setUserAgentOverride', { userAgent: linuxUA });
  }
  await pick('Linux');
  await until("document.querySelector('#ask').open", 3000, 'no-app notice for the AIO (Linux)');
  if (!await js("/fpvOS Companion app/.test(document.querySelector('#ask-text').textContent) && /macOS/.test(document.querySelector('#ask-text').textContent)")) fail.push('AIO on Linux: the notice does not send to the app');
  if (!await js("document.querySelector('#ask-ok').textContent.trim() !== ''")) fail.push('AIO on Linux: the notice has a blank button');
  await shot('p1-aio-linux');
  await js("document.querySelector('#ask-ok')?.click()");
  await new Promise((r) => setTimeout(r, 500));
  if (!await js("document.querySelector('#flow').hidden && document.querySelector('#recovery-app').hidden")) fail.push('AIO on Linux: a preparation or app panel opened');
  if (await js("Array.isArray(window.__fake.p1RebootRaw)")) fail.push('AIO on Linux: a reboot was sent');
  return fail;
}

async function p1StockDetection() {
  console.log('--- P1 stock detection from Connect');
  await cdp('Page.navigate', { url: `${base}?device=p1stock` });
  await until("document.readyState === 'complete' && !document.querySelector('#header-connect').hidden", 10000, 'stock page');
  const fail = [];
  // a stock P1 is offered by Connect but must not auto-connect as a device
  if (!await js("document.querySelector('#unit-info').hidden")) fail.push('stock P1 auto-connected as a device');
  if (!await js("document.querySelector('#flow').hidden")) fail.push('install card shown before a stock P1 was found');
  await js("document.querySelector('#header-connect').click()");
  // every stock P1 has the same port: the air unit or a ground unit, a recovery each
  await until("document.querySelector('#unit-choice').open", 3000, 'which stock P1');
  const offered = String(await js("[...document.querySelectorAll('#unit-choice-options button')].map((b) => b.textContent).join('|')"));
  if (offered !== 'BETAFPV P1 Air|BETAFPV P1 AIO|BETAFPV VR04 HD FPV Goggles|BETAFPV VR04 HD Pro FPV Goggles|BETAFPV P1 HD VRX (Standard or Nano)') fail.push(`wrong stock P1 choices: ${offered}`);
  if (await js("Array.isArray(window.__fake.p1RebootRaw)")) fail.push('a reboot was sent before the unit was chosen');
  await shot('p1-stock-choice');
  await js("document.querySelector('#unit-choice-options button').click()");
  await until("!document.querySelector('#device').hidden && document.querySelector('#device-title').textContent === 'Install fpvOS'", 3000, 'install card');
  // the unit card takes the page: no device list, no Connect; one main button
  if (!await js("document.querySelector('#start').hidden && document.querySelector('#header-connect').hidden")) fail.push('the install card did not take the page');
  if (!await js("/P1 Air/.test(document.querySelector('#from-sub').textContent) && document.querySelectorAll('#flow-list li').length === 5")) fail.push('card unit or steps wrong');
  if (!await js("/stock firmware 1\\.0\\.44/.test(document.querySelector('#hint').textContent)")) fail.push('card lacks the supported-version scope');
  if (!await js("(() => { const b = document.querySelector('#flash').getBoundingClientRect(), c = document.querySelector('#device').getBoundingClientRect(); return Math.abs((b.left + b.right) / 2 - (c.left + c.right) / 2) < 2; })()")) fail.push('the Install button is not centered');
  if (await js("Array.isArray(window.__fake.p1RebootRaw)")) fail.push('a reboot was sent before Install');
  await shot('p1-stock-detection');
  await js("document.querySelector('#card-exit').click()");
  if (!await js("document.querySelector('#flow').hidden && document.querySelector('#device').hidden && !document.querySelector('#header-connect').hidden")) fail.push('All devices did not leave the card');
  // the same port as a ground unit: cancelling the choice does nothing; a ground unit gets its own wording
  await cdp('Page.navigate', { url: `${base}?device=p1stock` });
  await until("document.readyState === 'complete' && !document.querySelector('#header-connect').hidden", 10000, 'stock page again');
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-choice').open", 3000, 'which stock P1 (cancel)');
  // Cancel, and Connect again at once: the cancelled question's close event
  // comes a moment after it closed, and must not answer the next question
  await js("document.querySelector('#unit-choice button[value=cancel]').click(); document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-choice').open", 3000, 'which stock P1 (ground)');
  await new Promise((r) => setTimeout(r, 200));   // the cancelled question's close event delivered
  if (!await js("document.querySelector('#unit-choice').open")) fail.push('the question asked again closed by itself (the cancelled one\'s close event answered it)');
  if (await js("document.querySelector('#ask').open || !document.querySelector('#flow').hidden || Array.isArray(window.__fake.p1RebootRaw)")) fail.push('a cancelled choice still opened the card');
  await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => /P1 HD VRX/.test(b.textContent)).click()");
  await until("!document.querySelector('#device').hidden && document.querySelector('#device-title').textContent === 'Install fpvOS'", 3000, 'ground unit card');
  if (!await js("/P1 HD VRX \\(Standard or Nano\\)/.test(document.querySelector('#from-sub').textContent)")) fail.push('card does not name the ground unit');
  // the unit's own bundle, alone and picked, never the first one listed (the goggles')
  const sub = String(await js("[...document.querySelectorAll('#release option')].map((o) => o.value).join('|') + ' ' + document.querySelector('#release').value"));
  if (sub !== 'test-units/vrx test-units/vrx') fail.push(`ground unit card takes another bundle: ${sub}`);
  await shot('p1-gnd-detection');
  // and the goggles Pro its own
  await cdp('Page.navigate', { url: `${base}?device=p1stock` });
  await until("document.readyState === 'complete' && !document.querySelector('#header-connect').hidden", 10000, 'stock page (Pro)');
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-choice').open", 3000, 'which stock P1 (Pro)');
  await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => /VR04 HD Pro/.test(b.textContent)).click()");
  await until("!document.querySelector('#device').hidden && document.querySelector('#device-title').textContent === 'Install fpvOS'", 3000, 'goggles Pro card');
  const pro = String(await js("[...document.querySelectorAll('#release option')].map((o) => o.value).join('|') + ' ' + document.querySelector('#release').value"));
  if (!/^(test-units\/[a-z0-9-]+) \1$/.test(pro) || /vrx$/.test(pro)) fail.push(`goggles Pro card takes another bundle: ${pro}`);
  return fail;
}

async function scenario(name, query, { reselect, file = img, source = img, profile = 'ascent-air', unlock = false, bootstrap = false, sentAs = null }) {
  console.log(`--- ${name}`);
  await connectedPage(query);
  if (profile === 'fpvos-p1-air') {
    if (!await js("document.querySelector('#flow').hidden")) throw new Error('The install card must not show for a connected unit.');
  }
  await chooseFile(file);
  await until("!document.querySelector('#file-info').hidden && /[0-9a-f]{32}/.test(document.querySelector('#file-meta').innerText)", 30000, 'image parsed');
  const shown = await js("[...document.querySelectorAll('#file-meta dt')].find(e => e.textContent === 'MD5').nextElementSibling.textContent");
  const expectedMd5 = createHash('md5').update(fs.readFileSync(source)).digest('hex');
  if (shown !== expectedMd5) throw new Error(`${name}: page shows md5 ${shown}, image is ${expectedMd5}`);
  if (!await js(`document.querySelector('#profile-hint').textContent.includes(${JSON.stringify(profile === 'ascent-vrx' ? 'Ascent VRX · Stock' : profile === 'fpvos-ar9311' ? 'Ascent VRX · fpvOS' : profile === 'fpvos-p1-air' ? 'BETAFPV P1 Air · fpvOS' : 'Ascent Lite')})`)) {
    throw new Error(`${name}: wrong detected hardware profile`);
  }
  await until("!document.querySelector('#flash').disabled", 5000, 'flash enabled');
  if (sentAs && !await js(`document.querySelector('#checks').textContent.includes(${JSON.stringify(`sent as ${sentAs}`)}) && !/may refuse it/.test(document.querySelector('#checks').textContent)`)) {
    throw new Error(`${name}: the checks do not say the image is sent as ${sentAs}: ${await js("document.querySelector('#checks').textContent")}`);
  }
  if (unlock) {
    if (await js("document.querySelector('#unlock-before-flash').disabled")) throw new Error('unlock unavailable');
    if (!await js("document.querySelector('#unlock-before-flash').checked")) throw new Error('downgrade did not auto-select unlock');
  }
  await shot(`${name}-ready`);
  await js("document.querySelector('#flash').click()");
  await until("document.querySelector('#ask').open", 3000, 'confirm dialog');
  const notice = await js("document.querySelector('#ask-text').textContent");
  if (profile === 'ascent-vrx' && !/external DC power/.test(notice)) throw new Error('VRX confirmation lacks its power/update policy');
  if (unlock && !/0\.0\.0/.test(notice)) throw new Error('unlock confirmation lacks the version overlay policy');
  if (bootstrap && !/RAM updater/.test(notice)) throw new Error('bootstrap confirmation lacks its experimental preparation policy');
  await shot(`${name}-confirm`);
  await js("document.querySelector('#ask-ok').click()");
  let reselects = 0;
  const t0 = Date.now();
  while (await js("document.querySelector('#result').hidden")) {
    if (Date.now() - t0 > 120000) throw new Error('flash did not finish');
    if (reselect && !(await js("document.querySelector('#reselect').hidden"))) {
      if (reselects === 0) await shot(`${name}-reselect`);
      await js("document.querySelector('#reselect').click()");
      reselects++;
    }
    await sleep(200);
  }
  await js("document.querySelector('#log-panel').open = true");
  await shot(`${name}-done`);
  const r = await js(`({
    result: document.querySelector('#result').textContent,
    ok: document.querySelector('#result').dataset.ok,
    md5ok: window.__fake.md5ok,
    remotePath: window.__fake.remotePath,
    mode: window.__fake.mode,
    requested: window.__fake.requested || 0,
    cmds: window.__fake.log.filter(l => !/FILE_DATA|UPGRADE_STATUS/.test(l)),
    starts: window.__fake.starts, reboots: window.__fake.rebootPayloads,
  })`);
  console.log(`${r.result} (${reselects} port reselections)`);
  const fail = [];
  if (r.ok !== 'true') fail.push(`result: ${r.result}`);
  if (!r.md5ok) fail.push('unit md5 check failed');
  if (r.mode !== 'normal') fail.push(`unit ends in ${r.mode} mode`);
  if (reselect && r.requested < (bootstrap ? 1 : 2)) fail.push(`missing port reselection (${r.requested})`);
  if (!reselect && r.requested) fail.push('asked for the port without need');
  const expectedName = sentAs ?? (profile === 'fpvos-p1-air' ? 'fpvos.fwu' : path.basename(source));
  if (r.remotePath !== `/tmp/pc/${expectedName}`) fail.push(`wrong remote filename: ${r.remotePath}`);
  if (unlock && (r.starts.length !== 3 || r.reboots[0] !== 'normal' || r.cmds.filter(c => /FILE_END/.test(c)).length !== 1)) fail.push('unlock staging/reboot/update trigger order was wrong');
  if (bootstrap && (r.starts.length !== 4 || r.starts[0] !== '/usrdata/fpvos-update' || r.starts[1] !== '/usrdata/fpvos-bootstrap.sh'
    || r.reboots[0] !== 'normal' || r.cmds.filter(c => /FILE_END/.test(c)).length !== 1)) fail.push('bootstrap staging/reboot/update trigger order was wrong');
  return fail;
}

// A unit an earlier attempt left in update mode: named as such, no install
// offered, and told to power-cycle it.
async function leftInUpdateMode(name, query, model) {
  console.log(`--- ${name}`);
  await connectedPage(query);
  const r = await js(`({ title: document.querySelector('#header-unit-name').firstChild.textContent,
    firmware: document.querySelector('#firmware').hidden, hint: document.querySelector('#hint').textContent,
    status: document.querySelector('#unit-status').textContent })`);
  console.log(`${r.title}: ${r.status}`);
  const fail = [];
  if (r.title !== `${model}, in update mode`) fail.push(`${name}: title ${r.title}`);
  if (!r.firmware) fail.push(`${name}: an install is offered`);
  if (!/Unplug it and its power/.test(r.hint)) fail.push(`${name}: no power-cycle advice: ${r.hint}`);
  return fail;
}

// The port picked again keeps failing to open (another tab or program holds
// it): the page says so where it is seen, offers the pick again, and goes on
// once the port opens.
async function pickedPortBusy() {
  const fail = await scenario('picked port busy', '?regrant=0&openFails=8', { reselect: true });
  const log = await js("document.querySelector('#log').innerText");
  if (!/does not open: Failed to open serial port\. Close any other flasher tab or program/.test(log)) fail.push('picked port busy: no visible reason in the log');
  if (await js('window.__fake.requested') < 3) fail.push('picked port busy: the pick was not offered again');
  return fail;
}

// The cable pulled while the release downloads: the page says so when the
// download ends, sends nothing, and is no longer connected to a unit that is gone.
async function unpluggedDuringDownload() {
  console.log('--- firmware choice: unplugged during the download');
  const fail = [];
  await connectedPage();
  await until("document.querySelector('#flash').textContent === 'Install fpvOS test-new'", 5000, 'latest release selected');
  await js(`(() => { const f = window.fetch; window.__hold = new Promise((r) => { window.__release = r; });
    window.fetch = async (...a) => { const u = String(a[0] && a[0].url ? a[0].url : a[0]); if (u.includes('firmware/') && !u.includes('catalog')) await window.__hold; return f(...a); }; })()`);
  await js("document.querySelector('#flash').click()");
  await until("document.querySelector('#flash').textContent === 'Downloading…'", 5000, 'download started');
  await js('window.__fake.unplug()');
  await new Promise((r) => setTimeout(r, 300));
  await js('window.__release()');
  await until("!document.querySelector('#result').hidden", 10000, 'download ended');
  const r = await js(`({ text: document.querySelector('#result').textContent, ok: document.querySelector('#result').dataset.ok,
    plug: document.querySelector('#header-connect').title, ask: document.querySelector('#ask').open })`);
  if (!/unplugged during the download: nothing was sent/.test(r.text) || r.ok !== 'false') fail.push(`unplugged during the download: ${r.text}`);
  if (r.plug !== 'Connect') fail.push(`unplugged during the download: still shown as connected (${r.plug})`);
  if (r.ask) fail.push('unplugged during the download: the install was still offered');
  return fail;
}

// The unit card's own file is another unit's no longer: a card opened for the
// next unit starts at its latest release.
async function flowFileNotCarriedOver() {
  console.log('--- unit card: a file chosen for one unit is not the next unit\'s');
  const fail = [];
  await cdp('Page.navigate', { url: `${base}?device=p1stock&carried` });
  await until("document.readyState === 'complete' && !document.querySelector('#header-connect').hidden", 10000, 'stock page');
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-choice').open", 3000, 'which stock P1');
  await js("document.querySelector('#unit-choice-options button').click()");
  await until("!document.querySelector('#flow-list').hidden", 3000, 'install card');
  const { root: doc } = await cdp('DOM.getDocument');
  const { nodeId } = await cdp('DOM.querySelector', { nodeId: doc.nodeId, selector: '#file' });
  await cdp('DOM.setFileInputFiles', { nodeId, files: [p1Fwu] });
  await until("document.querySelector('#release').value === 'file'", 3000, 'the file chosen on the card');
  await js("document.querySelector('#flow-exit').click(); document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-choice').open", 3000, 'which stock P1 (again)');
  await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => /P1 HD VRX/.test(b.textContent)).click()");
  await until("!document.querySelector('#flow-list').hidden", 3000, 'ground unit card');
  const now = await js("document.querySelector('#release').value");
  if (now === 'file') fail.push('the earlier unit\'s file is still chosen on the next unit\'s card');
  if (await js("[...document.querySelector('#release').options].some((o) => o.value === 'file')")) fail.push('the earlier unit\'s file is still offered on the next unit\'s card');
  return fail;
}

// A release installed, and the unit back answering as stock: no "runs fpvOS".
// The test releases are named like none with fpvOS's own updater (which would
// say its device mode), so no telling either way: no failure claimed.
async function catalogInstallStillStock() {
  console.log('--- firmware choice: installed, but the unit comes back on stock');
  const fail = [];
  await connectedPage();
  await until("document.querySelector('#flash').textContent === 'Install fpvOS test-new'", 5000, 'latest release selected');
  await js("document.querySelector('#flash').click()");
  await until("document.querySelector('#ask').open", 10000, 'install confirm');
  await js("document.querySelector('#ask-ok').click()");
  await until("!document.querySelector('#result').hidden", 120000, 'install finished');
  const r = await js("({ ok: document.querySelector('#result').dataset.ok, text: document.querySelector('#result').textContent })");
  console.log(r.text);
  if (r.ok !== 'true' || /runs fpvOS|not fpvOS/.test(r.text) || !/cannot tell/.test(r.text)) fail.push(`still-stock install result: ${r.text}`);
  return fail;
}

// The firmware choice: published releases newest first, an older one installed
// from the list (downloaded, checked against its MD5, one confirmation), then a
// local file joins the list.
async function vrxProCard() {
  console.log('--- the VRX Pro SD card image: the catalog\'s, not the built-in one');
  const fail = [];
  await cdp('Page.navigate', { url: base });
  await until("document.readyState === 'complete' && document.querySelector('a.vrxpro-card').textContent.includes('test-new')", 5000, 'card link from the catalog');
  const hrefs = await js("[...document.querySelectorAll('a.vrxpro-card')].map(a => a.href)");
  const want = `${base}firmware/test-new/fpvos-vrx-pro/fpvos-vrxpro-test-new.img.xz`;
  if (hrefs.length !== 2 || hrefs.some((h) => h !== want)) fail.push(`VRX Pro card links: ${hrefs.join(', ')}`);
  return fail;
}

async function catalogInstall() {
  console.log('--- firmware choice: an older release, then a local file');
  const fail = [];
  await connectedPage('?installsFpvos=test-old');
  await until("document.querySelector('#flash').textContent === 'Install fpvOS test-new'", 5000, 'latest release selected');
  const options = await js("[...document.querySelectorAll('#release option')].map(o => o.textContent).join('|')");
  if (options !== `fpvOS test-new · latest|fpvOS test-old|fpvOS-vrxpro-abc1234.img.xz · test|fpvOS-old-Ascent_H_Sky.img · test|${buildImg} · test`) fail.push(`release list: ${options}`);
  if (!await js("document.querySelector('#header-unit-name').firstChild.textContent === 'Caddx Ascent Lite'")) fail.push('device name');
  if (!await js("document.querySelector('#start').hidden && document.querySelector('#developer').hidden && document.querySelector('#image-details').hidden")) fail.push('connect panel, developer section or image details shown');
  await shot('install-ready');
  await js("document.querySelector('#release-button').click()");
  if (await js("document.querySelector('#release-list').hidden")) fail.push('firmware list did not open');
  await shot('install-list-open');
  await js("document.querySelector('#release-list li[data-value=\"test-old\"]').click()");
  if (!await js("document.querySelector('#release-list').hidden && document.querySelector('#release').value === 'test-old'")) fail.push('firmware list did not pick and close');
  if (!await js("document.querySelector('#flash').textContent === 'Install fpvOS test-old'")) fail.push('older release not selected');
  await js("document.querySelector('#flash').click()");
  await until("document.querySelector('#ask').open", 10000, 'install confirm');
  if (!await js("document.querySelector('#ask-title').textContent === 'Install fpvOS test-old on your Caddx Ascent Lite?'")) fail.push('install confirm title');
  await shot('install-confirm');
  await js("document.querySelector('#ask-ok').click()");
  await until("!document.querySelector('#result').hidden", 120000, 'install finished');
  const r = await js(`({ ok: document.querySelector('#result').dataset.ok, text: document.querySelector('#result').textContent,
    md5ok: window.__fake.md5ok, remotePath: window.__fake.remotePath, mode: window.__fake.mode,
    hidden: document.querySelector('#flash').hidden, hint: document.querySelector('#hint').textContent })`);
  await shot('install-done');
  console.log(r.text);
  if (r.ok !== 'true' || !/runs fpvOS test-old/.test(r.text)) fail.push(`install result: ${r.text}`);
  if (!r.md5ok) fail.push('unit md5 check failed');
  if (r.mode !== 'normal') fail.push(`unit ends in ${r.mode} mode`);
  if (r.remotePath !== '/tmp/pc/Ascent_H_Sky_18_21_10.img') fail.push(`wrong remote filename: ${r.remotePath}`);
  if (!r.hidden || !/unplug/.test(r.hint)) fail.push('install offered again after success');
  // a local file joins the list and becomes the selection
  await chooseFile(img);
  await until("document.querySelector('#release').value === 'file' && document.querySelector('#flash').textContent === 'Flash this file' && !document.querySelector('#flash').disabled", 10000, 'local file selected');
  if (!await js(`[...document.querySelectorAll('#release option')].pop().textContent === ${JSON.stringify(`Local file: ${path.basename(img)}`)}`)) fail.push('local file not in the list');
  if (await js("document.querySelector('#image-details').hidden")) fail.push('local file details hidden');
  await shot('install-local-file');
  // a VRX has no published image here: nothing to install until a test build or a file is chosen
  await connectedPage('?device=vrx');
  await until("/choose a test build/i.test(document.querySelector('#hint').textContent)", 5000, 'no-release hint');
  if (!await js("document.querySelector('#flash').disabled")) fail.push('install offered without an image');
  // a unit on fpvOS shows fpvOS's version, not the stock name it reports for the PC tool
  await connectedPage('?airFpvos=2026.10.beta4-42-g3a8bff1');
  if (!await js("document.querySelector('#header-unit-firmware').textContent === 'Runs fpvOS 2026.10.beta4-42-g3a8bff1'")) fail.push(`fpvOS version: ${await js("document.querySelector('#header-unit-firmware').textContent")}`);
  // on stock's updater: its real name, hardware and serial, not the stock SDK it reports for the PC tool
  const dts = await js("[...document.querySelectorAll('#unit-info dt')].map((d) => d.textContent).join()");
  if (dts !== 'Device,Hardware,Serial' || await js("document.querySelector('#unit-more').hidden") || await js("document.querySelector('#hint').textContent")) fail.push(`fpvOS unit details or hint: ${dts}`);
  await shot('fpvos-unit');
  // fpvOS's updater in RAM reports the fpvOS it was built from: not the unit's firmware
  await connectedPage('?airFpvos=2026.11.beta1&airMode=clean');
  if (!await js("document.querySelector('#header-unit-firmware').textContent === 'Running the fpvOS updater temporarily'")) fail.push(`updater line: ${await js("document.querySelector('#header-unit-firmware').textContent")}`);
  if (!await js("/running the fpvOS updater temporarily/.test(document.querySelector('#hint').textContent)")) fail.push(`updater hint: ${await js("document.querySelector('#hint').textContent")}`);
  // ?dev shows the developer section
  await connectedPage('?dev');
  if (await js("document.querySelector('#developer').hidden")) fail.push('developer section hidden with ?dev');
  return fail;
}

// Test builds from test-firmware/: fetched when chosen, shown with every check of
// a local file (an unversioned name warns), and flashed as one.
async function testBuilds() {
  console.log('--- test builds from test-firmware/');
  const fail = [];
  await connectedPage();
  await until("document.querySelector('#release-list li[data-value^=\"test:\"]')", 5000, 'test builds listed');
  await js(`document.querySelector('#release-button').click(); document.querySelector('#release-list li[data-value="test:fpvOS-old-Ascent_H_Sky.img"]').click()`);
  await until("document.querySelector('#flash').textContent === 'Flash this file' && !document.querySelector('#flash').disabled", 10000, 'unversioned test build loaded');
  if (!await js("/file name has no version/.test(document.querySelector('#checks').textContent)")) fail.push('no version warning for an unversioned test build');
  if (await js("document.querySelector('#image-details').hidden")) fail.push('test build details hidden');
  await js(`document.querySelector('#release-button').click(); document.querySelector('#release-list li[data-value="test:${build}/${buildImg}"]').click()`);
  await until(`document.querySelector('#file-name').textContent === ${JSON.stringify(buildImg)} && !document.querySelector('#flash').disabled`, 10000, 'test build loaded');
  if (await js("/file name has no version/.test(document.querySelector('#checks').textContent)")) fail.push('version warning for a versioned test build');
  if (!await js(`document.querySelector('#release-list li[data-value="test:${build}/${buildImg}"] small')?.textContent === ${JSON.stringify(build)}`)) fail.push('build folder not under the test build name');
  // a long name is cut short in the button, its tag and the arrow stay whole
  if (!await js("(() => { const b = document.querySelector('#release-button'), t = b.querySelector('.tag'); return b.scrollWidth <= b.clientWidth && t && t.getBoundingClientRect().right <= b.getBoundingClientRect().right - 40; })()")) fail.push('test build name overflows the firmware button');
  await shot('test-build');
  await js("document.querySelector('#flash').click()");
  await until("document.querySelector('#ask').open", 10000, 'test build confirm');
  await js("document.querySelector('#ask-ok').click()");
  await until("!document.querySelector('#result').hidden", 120000, 'test build flashed');
  const r = await js("({ ok: document.querySelector('#result').dataset.ok, text: document.querySelector('#result').textContent, remotePath: window.__fake.remotePath })");
  if (r.ok !== 'true') fail.push(`test build flash: ${r.text}`);
  if (r.remotePath !== '/tmp/pc/Ascent_H_Sky_18_21_10.img') fail.push(`wrong remote filename: ${r.remotePath}`);
  // every test build is listed whatever is connected (its checks say whether the unit takes it)
  await connectedPage('?device=vrx');
  const listed = await js("[...document.querySelectorAll('#release option')].filter(o => o.value.startsWith('test:')).length");
  if (listed !== 3) fail.push(`a VRX lists ${listed} of the 3 test builds`);
  // a build copied in while the page is open shows when the page comes back to the front
  listing('test-root.html', [...testRoot, 'fpvOS-new-Ascent_H_Sky.img']);
  await js("window.dispatchEvent(new Event('focus'))");
  await until(`document.querySelector('#release option[value="test:fpvOS-new-Ascent_H_Sky.img"]')`, 5000, 'new test build listed');
  listing('test-root.html', testRoot);
  return fail;
}

// A device with a bundle per unit (the P1 ground units, which look the same
// over USB): the Flasher asks which unit it is, then lists that unit's images
// alone and picks its newest; closed unanswered, every unit's, none picked.
async function unitChoice() {
  console.log('--- firmware choice: a bundle per unit, the unit asked');
  const fail = [];
  const listed = () => js("[...document.querySelectorAll('#release option')].map(o => `${o.value}=${o.textContent}`).join('|')");
  await connectedPage('?device=p1gnd');
  await until("document.querySelector('#unit-choice').open", 5000, 'which ground unit');
  const asked = await js("[...document.querySelectorAll('#unit-choice-options button')].map((b) => b.textContent).join('|')");
  if (asked !== 'VR04 HD FPV Goggles|VR04 HD Pro FPV Goggles|P1 HD VRX (Standard or Nano)') fail.push(`units asked: ${asked}`);
  await shot('unit-choice');
  await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => /P1 HD VRX/.test(b.textContent)).click()");
  await until("!document.querySelector('#unit-choice').open && document.querySelector('#release').value === 'test-units/vrx'", 3000, 'the VRX\'s image picked');
  // the releases (the test-firmware/ builds this harness serves are listed for any unit)
  const options = String(await listed()).split('|').filter((o) => !o.startsWith('test:')).join('|');
  if (options !== 'test-units/vrx=fpvOS test-units · P1 HD VRX (Standard or Nano) · latest') fail.push(`another unit's image listed: ${options}`);
  const picked = await js("({ text: document.querySelector('#flash').textContent, off: document.querySelector('#flash').disabled })");
  if (picked.text !== 'Install fpvOS test-units · P1 HD VRX (Standard or Nano)' || picked.off) fail.push(`unit pick: ${JSON.stringify(picked)}`);
  // the button shows the release's name whole, its tags under it
  const name = await js("(() => { const n = document.querySelector('#release-button .name'); return { w: n.getBoundingClientRect().width, cut: n.scrollWidth > n.clientWidth + 1, text: n.textContent }; })()");
  if (name.w < 100 || name.cut) fail.push(`release name squeezed in the button: ${JSON.stringify(name)}`);
  await shot('unit-chosen');
  // asked once per connection: closed unanswered, every unit's image, none picked
  await connectedPage('?device=p1gnd&again');
  await until("document.querySelector('#unit-choice').open", 5000, 'which ground unit, again');
  await js("document.querySelector('#unit-choice').close('cancel')");
  await until("!document.querySelector('#unit-choice').open", 2000, 'closed');
  await new Promise((r) => setTimeout(r, 300));
  const all = await listed();
  if (!all.startsWith('=Choose the firmware for your unit|test-units/goggles=') || !all.includes('test-units/vrx=')) fail.push(`closed unanswered: ${all}`);
  if (await js("document.querySelector('#unit-choice').open")) fail.push('asked again in the same connection');
  // unplugged, another ground unit connected, the question closed unanswered:
  // the first unit's bundle is not left chosen for it
  await connectedPage('?device=p1gnd&next');
  await until("document.querySelector('#unit-choice').open", 5000, 'which ground unit, before the next');
  await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => /P1 HD VRX/.test(b.textContent)).click()");
  await until("document.querySelector('#release').value === 'test-units/vrx'", 3000, 'the VRX\'s image picked (next)');
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#header-connect').title === 'Connect'", 3000, 'disconnected');
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-choice').open", 5000, 'which ground unit, the next one');
  await js("document.querySelector('#unit-choice').close('cancel')");
  await until("!document.querySelector('#unit-choice').open", 2000, 'closed (next unit)');
  await new Promise((r) => setTimeout(r, 300));
  const carried = await js("({ value: document.querySelector('#release').value, text: document.querySelector('#flash').textContent })");
  if (carried.value !== '' || /P1 HD VRX/.test(carried.text)) fail.push(`the unit before's bundle is still chosen for the next unit: ${JSON.stringify(carried)}`);
  // the unit said to be a P1 HD VRX: a file whose device tree is the goggles' is refused
  await connectedPage('?device=p1gnd&file');
  await until("document.querySelector('#unit-choice').open", 5000, 'which ground unit, for a file');
  await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => /P1 HD VRX/.test(b.textContent)).click()");
  await until("document.querySelector('#release').value === 'test-units/vrx'", 3000, 'the VRX\'s image picked (file)');
  await chooseFile(gogglesFwu);
  await until("/not for this unit/.test(document.querySelector('#checks').textContent)", 10000, 'the goggles\' file refused on a P1 HD VRX').catch(async (e) => fail.push(`${e.message.split(';')[0]}: ${await js("document.querySelector('#checks').textContent")}`));
  if (!await js("document.querySelector('#flash').disabled")) fail.push('a goggles file can be installed on a unit said to be a P1 HD VRX');
  // an fpvOS updater that says which unit it is (its device tree): not asked,
  // its own bundle chosen, the other units' not listed, another unit's file refused
  await connectedPage('?device=p1gnd&unitTree=betafpv%2Cp1-nano-vrx');
  await until("document.querySelector('#release').value === 'test-units/vrx'", 5000, 'the VRX\'s image picked, unasked')
    .catch((e) => fail.push(e.message.split(';')[0]));
  await new Promise((r) => setTimeout(r, 500));
  if (await js("document.querySelector('#unit-choice').open")) fail.push('asked which unit, though the unit said');
  const own = String(await listed()).split('|').filter((o) => !o.startsWith('test:')).join('|');
  if (own !== 'test-units/vrx=fpvOS test-units · P1 HD VRX (Standard or Nano) · latest') fail.push(`the unit said, listed: ${own}`);
  if (!/the unit says it is the P1 HD VRX/.test(await js("document.querySelector('#log').textContent"))) fail.push('not logged which unit it said');
  await chooseFile(gogglesFwu);
  await until("/not for this unit/.test(document.querySelector('#checks').textContent)", 10000, 'the goggles\' file refused on a unit that says P1 HD VRX')
    .catch((e) => fail.push(e.message.split(';')[0]));
  // the RAM recovery's tree (any ground unit) says nothing: asked
  await connectedPage('?device=p1gnd&unitTree=betafpv%2Cp1-gnd');
  await until("document.querySelector('#unit-choice').open", 5000, 'which ground unit, on the recovery\'s tree')
    .catch((e) => fail.push(e.message.split(';')[0]));
  await js("document.querySelector('#unit-choice').open && document.querySelector('#unit-choice').close('cancel')");
  return fail;
}

// A stock unit's card waiting for its Install: another unit plugged in beside
// it (one this page was allowed before) is not connected under the card.
async function stockCardKept() {
  console.log('--- install card: another unit plugged in does not connect under it');
  const fail = [];
  await stockCard('?device=p1stock&kept', 'BETAFPV P1 Air');
  const before = await js("({ opens: window.__fake.opens ?? 0, flash: document.querySelector('#flash').textContent })");
  await js('window.__fake.another()');
  await new Promise((r) => setTimeout(r, 1500));
  const after = await js("({ opens: window.__fake.opens ?? 0, flash: document.querySelector('#flash').textContent, plug: document.querySelector('#header-connect').title, list: !document.querySelector('#flow-list').hidden })");
  if (after.opens !== before.opens || after.plug !== 'Connect') fail.push(`another unit was connected under a ready stock card: ${JSON.stringify(after)}`);
  if (after.flash !== before.flash || !after.list) fail.push(`the stock card changed: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
  return fail;
}

// Questions share one dialog: a second one asked while the first is open waits
// for it (it used to write over it, and one click answered both). And the
// temperature read again under an install's question leaves its Install working.
async function oneQuestion() {
  console.log('--- one question at a time; an install confirmed across a temperature reading');
  const fail = [];
  await connectedPage('?airFpvos=2026.11.beta1%2Bg304b4c79');
  await js("document.querySelector('#stock-switch').click()");
  await until("document.querySelector('#ask').open", 3000, 'stock question');
  await js("document.querySelector('#mode-bridge').click()");
  await new Promise((r) => setTimeout(r, 400));
  const first = await js("document.querySelector('#ask-title').textContent");
  if (first !== 'Switch to stock firmware?') fail.push(`a second question wrote over the open one: ${first}`);
  await js("document.querySelector('#ask-cancel').click()");
  await until("document.querySelector('#ask').open && /^Switch to bridge mode/.test(document.querySelector('#ask-title').textContent)", 3000, 'the second question, once the first was answered')
    .catch((e) => fail.push(e.message.split(';')[0]));
  await js("document.querySelector('#ask').open && document.querySelector('#ask-cancel').click()");

  await connectedPage('?device=p1&p1Temp=53');
  await chooseFile(p1Fwu);
  await until("!document.querySelector('#flash').disabled", 10000, 'P1 file ready');
  await js("document.querySelector('#flash').click()");
  await until("document.querySelector('#ask').open", 3000, 'install question');
  await js('window.__fake.temp = 61');
  await new Promise((r) => setTimeout(r, 12000));   // a temperature reading comes every 10 s
  await js("document.querySelector('#ask-ok').click()");
  await until("!document.querySelector('#progress').hidden || !document.querySelector('#result').hidden", 5000, 'the install starts once confirmed')
    .catch(() => fail.push('Install confirmed after a temperature reading did nothing'));
  await until("!document.querySelector('#result').hidden", 120000, 'install finished (one question)').catch((e) => fail.push(e.message.split(';')[0]));
  return fail;
}

// An fpvOS P1: the version and SoC temperature its updater reports, the bundle
// it installed, and its device modes (bridge mode not kept across a restart).
async function p1OnFpvos() {
  console.log('--- P1 on fpvOS: version, installed bundle, temperature, device modes');
  const fail = [];
  const rows = "Object.fromEntries([...document.querySelectorAll('#unit-info dt')].map(d => [d.textContent, d.nextElementSibling.textContent]))";
  // an updater from before: no version, no temperature
  await connectedPage('?device=p1&p1Version=development');
  // fpvOS's updater reports placeholders: no Device details; what it runs is in the top bar
  let info = await js(rows);
  if (Object.keys(info).length || !await js("document.querySelector('#unit-more').hidden") || await js("document.querySelector('#header-unit-firmware').textContent") !== 'Runs fpvOS') fail.push(`older P1 updater: ${JSON.stringify(info)}`);
  // its fpvOS is too old to take these bundles: the check links to the way back to stock
  await chooseFile(p1Fwu);
  await until("document.querySelector('#checks a.check-action')", 10000, 'stock link in the checks');
  if (!await js("/needs to be installed from its stock firmware/.test(document.querySelector('#checks').textContent) && document.querySelector('#flash').disabled")) fail.push(`old P1 check: ${await js("document.querySelector('#checks').textContent")}`);
  await shot('p1-old-stock-link');
  await js("document.querySelector('#checks a.check-action').click()");
  await until("document.body.dataset.view === 'flasher' && !document.querySelector('#stock-return').hidden && !document.querySelector('#stock-return').closest('[hidden]')", 5000, 'the stock link shows the Flasher\'s stock row');
  const hash = 'ab'.repeat(32);
  await connectedPage(`?device=p1&p1Version=2026.10.beta4-23-g1234567&p1Temp=53&installed=${hash}`);
  info = await js(rows);
  if (Object.keys(info).length || await js("document.querySelector('#header-unit-firmware').textContent") !== 'Runs fpvOS 2026.10.beta4-23-g1234567') fail.push(`P1: ${JSON.stringify(info)}`);
  // its temperature beside its name, read again while the page is idle
  if (await js("[...document.querySelectorAll('#header-unit-name .temp')].map((t) => t.textContent + t.dataset.level).join()") !== '53 °Cok') fail.push('P1 temperature not beside its name');
  await js('window.__fake.temp = 91');
  await until("document.querySelector('#header-unit-name .temp')?.textContent === '91 °C' && document.querySelector('#header-unit-name .temp').dataset.level === 'warm'", 15000, 'temperature read again');
  await shot('p1-temperature');
  if (!await js("!document.querySelector('#unit-settings').hidden && !document.querySelector('#device-mode').hidden")) fail.push('no device mode switch for the P1');
  if (!await js("document.querySelector('#mode-normal').getAttribute('aria-checked') === 'true'")) fail.push('P1 normal mode not shown');
  await js("document.querySelector('#mode-bridge').click()");
  await until("document.querySelector('#ask').open", 3000, 'P1 bridge confirm');
  if (await js("/after a power cycle/.test(document.querySelector('#ask-text').textContent)")) fail.push('P1 bridge confirm says it is kept');
  await js("document.querySelector('#ask-ok').click()");
  await until("!document.querySelector('#start').hidden && /until it restarts/.test(document.querySelector('#start-note').textContent)", 5000, 'P1 bridge done');
  // back under the running AR8030's USB ids, the page connects to it again
  await until("!document.querySelector('#device').hidden && document.querySelector('#mode-bridge').getAttribute('aria-checked') === 'true'", 10000, 'P1 in bridge mode');
  if (!await js("/until it restarts$/.test(document.querySelector('#device-mode-note').textContent)")) fail.push('P1 bridge note');
  await shot('p1-bridge');
  await js("document.querySelector('#mode-normal').click()");
  await until("document.querySelector('#ask').open", 3000, 'P1 normal confirm');
  await js("document.querySelector('#ask-ok').click()");
  await until("!document.querySelector('#device').hidden && document.querySelector('#mode-normal').getAttribute('aria-checked') === 'true'", 10000, 'P1 back in normal mode');
  if (String(await js('window.__fake.rebootPayloads')) !== 'bridge,normal') fail.push(`P1 mode requests: ${await js('window.__fake.rebootPayloads')}`);
  return fail;
}

// fpvOS's device modes on an air unit: normal -> bridge -> normal through the
// switch (the unit re-enumerates each time), a unit found in update mode, a
// refused switch, and none of it on stock's updater.
async function deviceModes() {
  console.log('--- Device modes: bridge and back, update mode, refusal, stock');
  const fail = [];
  const q = '?airFpvos=2026.10.beta5&modeLag=3';
  // firmware before persistent bridge mode: no switch (the Unit tab has only the way back to stock)
  await connectedPage('?airFpvos=2026.10.beta4-44-g4372d89-dirty');
  if (!await js("document.querySelector('#device-mode').hidden")) fail.push('device mode switch shown on beta4-44');
  const flip = async (to, text) => {
    await js(`document.querySelector('#mode-${to}').click()`);
    await until("document.querySelector('#ask').open", 3000, `${to} confirm`);
    if (!await js(`document.querySelector('#ask-title').textContent === 'Switch to ${to} mode?'`)) fail.push(`${to} confirm title`);
    await js("document.querySelector('#ask-ok').click()");
    await until(text ? `!document.querySelector('#start').hidden && document.querySelector('#start-note').textContent.includes(${JSON.stringify(text)})`
      : `window.__fake.rebootPayloads.includes('${to}')`, 5000, `${to} done`);
  };
  await connectedPage(q);
  // in Configuration, with the unit's other settings
  if (!await js("!document.querySelector('#unit-settings').hidden && !document.querySelector('#device-mode').hidden")) fail.push('device mode not in Configuration');
  await js("location.hash = '#configure'");
  if (!await js("document.querySelector('#mode-normal').getAttribute('aria-checked') === 'true' && /^Normal:/.test(document.querySelector('#device-mode-note').textContent)")) fail.push('normal mode not shown');
  await shot('device-mode-normal');
  await flip('bridge', 'is in bridge mode');
  await shot('device-mode-switched');
  // the unit comes back (in bridge mode) and the page connects to it again
  await until("!document.querySelector('#device').hidden && document.querySelector('#mode-bridge').getAttribute('aria-checked') === 'true'", 10000, 'bridge unit');
  if (!await js("!document.querySelector('#bridge-note').hidden && document.querySelector('#firmware').hidden && /^Bridge: its radio is on USB/.test(document.querySelector('#device-mode-note').textContent)")) fail.push('bridge mode card');
  await shot('device-mode-bridge');
  await flip('normal', '');
  await until("!document.querySelector('#device').hidden && document.querySelector('#mode-normal').getAttribute('aria-checked') === 'true'", 10000, 'normal unit');
  if (!await js("document.querySelector('#start-note').hidden")) fail.push('a note after switching back to normal');
  if (String(await js('window.__fake.rebootPayloads')) !== 'bridge,normal') fail.push(`mode requests: ${await js('window.__fake.rebootPayloads')}`);
  // found in update mode: one button out, no confirmation
  await connectedPage(`${q}&airMode=clean`);
  if (!await js("!document.querySelector('#update-mode').hidden && document.querySelector('#stock-return').hidden && document.querySelector('#unit-settings').hidden && !!document.querySelector('#config-restart')")) fail.push('update mode notice');
  await shot('device-mode-update');
  await js("document.querySelector('#mode-restart').click()");
  await until("document.querySelector('#start-note').textContent.includes('restarting normally')", 5000, 'restart');
  if (String(await js('window.__fake.rebootPayloads')) !== 'reboot') fail.push('restart request');
  // a refused switch keeps the unit and says why
  await connectedPage(`${q}&refuseMode=1`);
  await js("document.querySelector('#mode-bridge').click()");
  await until("document.querySelector('#ask').open", 3000, 'refused confirm');
  await js("document.querySelector('#ask-ok').click()");
  await until("document.querySelector('#device-mode-note').hasAttribute('data-error')", 5000, 'refusal shown');
  if (!await js("/refused bridge mode/.test(document.querySelector('#device-mode-note').textContent) && !document.querySelector('#device').hidden")) fail.push('refusal');
  // stock's updater has no modes
  await connectedPage();
  if (!await js("document.querySelector('#stock-return').hidden && document.querySelector('#update-mode').hidden && document.querySelector('#unit-settings').hidden")) fail.push('device modes shown for stock');
  return fail;
}

// The VRX Pro on fpvOS: no install here (an SD card), its Tools open with
// Clock, Device mode and how stock comes back; bridge mode not kept.
async function vrxProTools() {
  console.log('--- VRX Pro on fpvOS: Tools only (clock, device mode), no install');
  const fail = [];
  await connectedPage('?device=vrxpro');
  const s = await js(`({ name: document.querySelector('#header-unit-name').firstChild.textContent, firmware: !document.querySelector('#firmware').hidden,
    note: !document.querySelector('#installs-elsewhere').hidden, stockRow: !document.querySelector('#stock-return').hidden,
    clock: !document.querySelector('#clock').hidden, modes: !document.querySelector('#device-mode').hidden,
    stock: document.querySelector('#stock-return-note').textContent, switch: !document.querySelector('#stock-switch').hidden })`);
  if (s.name !== 'Caddx Ascent VRX Pro' || s.firmware || !s.note || !s.stockRow || !s.clock || !s.modes || s.switch
    || !/SD card/.test(s.stock)) fail.push(`VRX Pro: ${JSON.stringify(s)}`);
  await shot('vrx-pro-tools');
  await js("document.querySelector('#sync-time').click()");
  await until("/^Set [0-9].* · kept by the battery clock$/.test(document.querySelector('#clock-note').textContent)", 8000, 'VRX Pro clock set');
  if (String(await js('window.__fake.clockRequests')) !== '200,201') fail.push('VRX Pro clock requests');
  return fail;
}

// Sync time: on an fpvOS goggle, the zone then the clock, and what the unit
// did with it; not on stock, not on an air unit.
async function syncTime() {
  console.log('--- Sync time: an fpvOS goggle, one with no battery clock, stock, an air unit');
  const fail = [];
  await connectedPage('?device=fpvos');
  await js("location.hash = '#configure'");
  // a goggle opens on its Unit tab (the clock there), the first; the HUD layout is the second
  if (await js("document.querySelector('#tab-unit').getAttribute('aria-selected') !== 'true' || document.querySelector('#unit-settings').hidden || !document.querySelector('#hud-layout').hidden || document.querySelector('#tab-unit').nextElementSibling !== document.querySelector('#tab-hud')")) fail.push('goggle: not on the Unit tab, first');
  if (await js("document.querySelector('#clock').hidden || document.querySelector('#unit-settings').hidden || !document.querySelector('#hud-layout').hidden")) fail.push('no Sync time on an fpvOS goggle');
  const before = Date.now();
  await js("document.querySelector('#sync-time').click()");
  await until("/^Set [0-9].* · kept by the battery clock$/.test(document.querySelector('#clock-note').textContent)", 8000, 'clock set');
  const sent = await js('({ cmds: window.__fake.clockRequests, at: window.__fake.clockSet })');
  if (String(sent.cmds) !== '200,201' || !(sent.at >= before - 1000 && sent.at <= Date.now() + 1000)) fail.push(`clock requests: ${JSON.stringify(sent)}`);
  await shot('sync-time');
  await connectedPage('?device=fpvos&noBatteryClock=1');
  await js("document.querySelector('#sync-time').click()");
  await until("/until it is switched off$/.test(document.querySelector('#clock-note').textContent)", 8000, 'no battery clock note');
  await connectedPage('?device=vrx');
  if (!await js("document.querySelector('#clock').hidden")) fail.push('Sync time on stock');
  await connectedPage('?airFpvos=2026.11.beta1%2Bg304b4c79');
  if (!await js("document.querySelector('#clock').hidden")) fail.push('Sync time on an air unit');
  return fail;
}

// The Companion's home page and its Configuration: the Canopy HUD layout read
// from an fpvOS goggle, changed and saved back; its refusal; an fpvOS too old
// to know it; a unit not on fpvOS; a stock unit's install handed to the Flasher.
async function configuration() {
  console.log('--- Companion: home, Configuration (HUD layout), the Flasher from a stock unit');
  const fail = [];
  await cdp('Page.navigate', { url: `${base}?device=fpvos#home` });
  await until("document.readyState === 'complete' && document.body.dataset.view === 'home' && document.querySelector('#header-unit-firmware').textContent.startsWith('Runs ')", 10000, 'home, connected');
  if (await js("[...document.querySelectorAll('main > [data-view]')].filter((v) => !v.hidden).map((v) => v.id).join()") !== 'home') fail.push('home: other views shown');
  if (await js("document.querySelector('.experimental').checkVisibility()")) fail.push('home: the Experimental note shows');
  // the unit and Disconnect in the top bar, nowhere else
  const top = await js("({ name: document.querySelector('#header-unit-name').firstChild.textContent, firmware: document.querySelector('#header-unit-firmware').textContent, button: document.querySelector('#header-connect .label').textContent, strip: !!document.querySelector('#home-connect, #home-disconnect') })");
  if (top.name !== 'Caddx Ascent VRX' || !/^Runs fpvOS/.test(top.firmware) || top.button !== 'Disconnect' || top.strip) fail.push(`home: top bar ${JSON.stringify(top)}`);
  await shot('companion-home');
  const cards = () => js("['go-configure', 'go-flasher', 'go-gallery'].filter((id) => document.getElementById(id).checkVisibility()).join()");
  if (await cards() !== 'go-configure,go-flasher,go-gallery') fail.push(`home, fpvOS receiver: cards ${await cards()}`);
  // an air unit on fpvOS: Configuration (its Unit tab) and the Flasher; a unit on stock: only the Flasher
  for (const [query, want] of [['?airFpvos=2026.11.beta1', 'go-configure,go-flasher'], ['?device=air', 'go-flasher'], ['?device=vrx', 'go-flasher']]) {
    await cdp('Page.navigate', { url: `${base}${query}#home` });
    await until("document.readyState === 'complete' && document.body.dataset.view === 'home' && document.querySelector('#header-unit-firmware').textContent.startsWith('Runs ')", 10000, `home, ${query}`);
    if (await cards() !== want) fail.push(`home, ${query}: cards ${await cards()}`);
  }
  await cdp('Page.navigate', { url: `${base}?device=fpvos#home` });
  await until("document.readyState === 'complete' && document.body.dataset.view === 'home' && document.querySelector('#header-unit-firmware').textContent.startsWith('Runs ')", 10000, 'home, connected again');
  // Configuration and the Gallery: closed by Disconnect, their cards gone, never opened with no unit
  await js("location.hash = '#configure'");
  await until("document.body.dataset.view === 'configure'", 3000, 'Configuration, connected');
  // nothing to say above the settings: no empty top panel
  await until("document.querySelector('#config-start').hidden && !document.querySelector('#unit-settings').hidden", 5000, 'Configuration: no empty top panel');
  await js("document.querySelector('#header-connect').click()");
  await until("document.body.dataset.view === 'home' && location.hash === '#home'", 3000, 'Disconnect closes Configuration');
  await js("location.hash = '#configure'");
  await until("document.body.dataset.view === 'home' && location.hash === '#home'", 3000, 'Configuration opened with no unit');
  // another address than the page's own (?device=fpvos#home): the same one only moves to its anchor, no reload
  await cdp('Page.navigate', { url: `${base}?device=fpvos&again#home` });
  await until("document.readyState === 'complete' && document.querySelector('#header-unit-firmware').textContent.startsWith('Runs ')", 10000, 'home, connected for the Gallery');
  await js("location.hash = '#gallery'");
  await until("document.body.dataset.view === 'gallery'", 3000, 'the Gallery, connected');
  await js("document.querySelector('#header-connect').click()");
  await until("document.body.dataset.view === 'home' && location.hash === '#home'", 3000, 'Disconnect closes the Gallery');
  if (!await js("document.querySelector('#go-gallery').hidden && document.querySelector('#go-configure').hidden")) fail.push('home, disconnected: the Gallery or Configuration card shows');
  await js("location.hash = '#gallery'");
  await until("document.body.dataset.view === 'home' && location.hash === '#home'", 3000, 'the Gallery opened with no unit');
  await cdp('Page.navigate', { url: `${base}?device=fpvos#home` });
  await until("document.readyState === 'complete' && document.body.dataset.view === 'home' && document.querySelector('#header-unit-firmware').textContent.startsWith('Runs ')", 10000, 'home, connected once more');
  // the supported devices, from the home page, also with a unit connected
  await js("document.querySelector('.home-links a[href=\"#supported\"]').click()");
  await until("document.body.dataset.view === 'flasher' && !document.querySelector('#start').hidden && document.querySelector('#header-connect .label').textContent === 'Disconnect'", 3000, 'supported devices');
  if (!await js("document.querySelector('.experimental').checkVisibility()")) fail.push('Flasher: no Experimental note');
  await js("location.hash = '#home'");
  await js("location.hash = '#configure'");
  await toHud();
  await until("document.body.dataset.view === 'configure' && !document.querySelector('#hud-editor').hidden", 8000, 'HUD layout read');
  if (await js("document.querySelector('#hud-canopy_right_big').value") !== 'speed') fail.push('HUD: not the goggle\'s layout');
  await js(`for (const [k, v] of [['canopy_right_big', 'altitude'], ['canopy_left_bar2', 'none']]) {
    const e = document.getElementById('hud-' + k); e.value = v; e.dispatchEvent(new Event('change')); }`);
  if (await js("document.querySelector('#hud-note').textContent") !== '2 changes not saved yet') fail.push('HUD: changes not counted');
  await shot('configuration-hud');
  await js("document.querySelector('#hud-save').click()");
  await until("/^Saved/.test(document.querySelector('#hud-note').textContent)", 8000, 'HUD saved');
  if (String(await js('window.__fake.configSets')) !== 'format: 1\ncanopy_left_bar2: none\ncanopy_right_big: altitude\n') fail.push('HUD: wrong SET_CONFIG');
  await cdp('Page.navigate', { url: `${base}?device=fpvos&configRefuse=no%20room#configure` });
  await toHud();
  await until("!document.querySelector('#hud-editor').hidden", 10000, 'HUD layout read (refusal)');
  await js("const e = document.getElementById('hud-canopy_left_big'); e.value = 'speed'; e.dispatchEvent(new Event('change')); document.querySelector('#hud-save').click()");
  await until("document.querySelector('#hud-note').textContent === 'Not saved: no room'", 8000, 'HUD refusal shown');
  await cdp('Page.navigate', { url: `${base}?device=fpvos&noConfig#configure` });
  await toHud();
  await until("/too old/.test(document.querySelector('#hud-note').textContent)", 10000, 'older fpvOS');
  await cdp('Page.navigate', { url: `${base}?device=vrx#configure` });
  await until("/does not run fpvOS/.test(document.querySelector('#config-why').textContent)", 10000, 'stock unit: no settings');
  if (!await js("document.querySelector('#hud-layout').hidden")) fail.push('HUD layout on stock');
  // nothing connected: no Configuration; Connect from home sends a stock unit's install to the Flasher
  await cdp('Page.navigate', { url: `${base}?device=sdstock#configure` });
  await until("document.readyState === 'complete' && document.body.dataset.view === 'home' && !document.querySelector('#header-connect').hidden", 10000, 'Configuration with no unit: home');
  if (!await js("document.querySelector('#go-configure').hidden && document.querySelector('#go-gallery').hidden")) fail.push('home, disconnected: Configuration or Gallery card shows');
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-choice').open", 3000, 'which stock Sirius unit');
  await js("[...document.querySelectorAll('#unit-choice-options button')].find((b) => b.textContent === 'Skyzone SteadyDigital').click()");
  await until("location.hash === '#flasher' && !document.querySelector('#flow').hidden", 5000, 'stock unit: its install in the Flasher');
  // a stock P1 from home: the Flasher's page first, and the question of which unit asked on it
  await cdp('Page.navigate', { url: `${base}?device=p1stock&fromhome#home` });
  await until("document.readyState === 'complete' && document.body.dataset.view === 'home' && !document.querySelector('#header-connect').hidden", 10000, 'home, a stock P1');
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-choice').open", 3000, 'which stock P1, from home');
  if (!await js("location.hash === '#flasher' && document.body.dataset.view === 'flasher'")) fail.push('stock P1 from home: the unit is asked about before the Flasher is open');
  await shot('p1-stock-choice-from-home');
  return fail;
}

// A receiver's web server on another port, answering as kestrel-gnd's does
// (export/receiver-http.js): /api/recordings, /dvr/<name> with Range, CORS
// for this page's origin only (preflight with Chrome's private network
// header), the sample recordings (export/wasm/make_sample.sh) on its card.
const NO_HOST = 'http://127.0.0.1:9';
// A flat PNG, for the thumbnails (an <img> takes it whatever the URL says).
function flatPng(w, h, [r, g, b]) {
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => [r, g, b]).flat())]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
}

// Beyond the samples: two short broken recordings to delete (the second's
// delete fails), and one being written. Thumbnails: 202 + Retry-After the
// first time each is asked (kestrel-gnd making it), then the picture; the
// most asked for at once is kept (thumbsAtOnce).
// slowMs: a read of more than 64 KB from a file's start (a copy's, not the
// index's or the preview's) answered that late, for the editor to be seen
// open before the copy is done.
async function receiverServer({ noCard = false, slowMs = 60 } = {}) {
  const files = noCard ? new Map() : new Map(EXPORT_FIXTURES.map((n, i) => [n, { bytes: fs.readFileSync(path.join(root, 'test/fixtures/export', n)), mtime: 1797258600 + (i >> 1) * 1800 }]));
  const DEL1 = 'fpvOS_20261201_110000.mp4', DEL2 = 'fpvOS_20261201_100000.mp4', NOW = 'fpvOS_20261214_160000.mp4';
  if (!noCard) for (const n of [DEL1, DEL2]) files.set(n, { bytes: Buffer.alloc(4096, 1), mtime: 1796112000 });
  const seen = [], thumbAsked = new Set();
  const stats = { thumbsAtOnce: 0, thumbs: 0, deleted: [] };
  let thumbsNow = 0;
  const png = flatPng(32, 18, [40, 120, 160]);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    seen.push(`${req.method} ${url.pathname}${req.headers.range ? ` ${req.headers.range}` : ''}`);
    if (req.headers.origin === harness.origin) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
    }
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, DELETE');
      res.setHeader('Access-Control-Allow-Headers', 'Range');
      if (req.headers['access-control-request-private-network']) res.setHeader('Access-Control-Allow-Private-Network', 'true');
      return res.end();
    }
    if (url.pathname === '/api/recordings') {
      const recordings = [...files].filter(([n]) => n.endsWith('.mp4')).map(([name, f]) => ({ name, size: f.bytes.length, mtime: f.mtime,
        duration: 3, recording: false, playable: true, telemetry: files.get(`${name}.telemetry.jsonl`)?.bytes.length ?? 0 }));
      if (!noCard) recordings.push({ name: NOW, size: 52428800, mtime: 1797264000, duration: 12, recording: true, playable: false, telemetry: 0 });
      res.setHeader('Content-Type', 'application/json');
      const used = [...files.values()].reduce((n, f) => n + f.bytes.length, 0);
      return res.end(JSON.stringify(noCard ? { card: false, free: 0, total: 0, recordings }
        : { card: true, free: 32e9 - 5e9 - used, total: 32e9, recordings }));
    }
    if (url.pathname.startsWith('/thumb/')) {
      const name = decodeURIComponent(url.pathname.slice(7));
      if (!files.has(name)) { res.statusCode = 404; return res.end(); }
      stats.thumbs++;
      stats.thumbsAtOnce = Math.max(stats.thumbsAtOnce, ++thumbsNow);
      return setTimeout(() => {
        thumbsNow--;
        if (!thumbAsked.has(name)) { thumbAsked.add(name); res.writeHead(202, { 'Retry-After': '1', 'Content-Length': 0 }); return res.end(); }
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length });
        res.end(png);
      }, 150);
    }
    if (req.method === 'DELETE') {
      const name = decodeURIComponent(url.pathname.slice(5));
      if (!url.pathname.startsWith('/dvr/') || !files.has(name)) { res.statusCode = 404; return res.end('not found\n'); }
      if (name === DEL2) { res.statusCode = 500; return res.end('Read-only file system\n'); }
      files.delete(name); files.delete(`${name}.telemetry.jsonl`);
      stats.deleted.push(name);
      return setTimeout(() => res.end(JSON.stringify({ deleted: name })), 100);
    }
    const f = url.pathname.startsWith('/dvr/') && files.get(decodeURIComponent(url.pathname.slice(5)));
    if (!f) { res.statusCode = 404; return res.end('not found\n'); }
    res.setHeader('Accept-Ranges', 'bytes');
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    const a = m ? Number(m[1]) : 0, b = m ? Math.min(Number(m[2]), f.bytes.length - 1) : f.bytes.length - 1;
    if (m) { res.statusCode = 206; res.setHeader('Content-Range', `bytes ${a}-${b}/${f.bytes.length}`); }
    res.setHeader('Content-Length', b - a + 1);
    // each read a little late, for the copy's progress to be seen
    setTimeout(() => res.end(req.method === 'HEAD' ? undefined : f.bytes.subarray(a, b + 1)), !m ? 0 : a === 0 && b - a + 1 > 65536 ? slowMs : 60);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { host: `http://127.0.0.1:${server.address().port}`, seen, stats, files, DEL1, DEL2, NOW,
    close: () => { server.closeAllConnections(); server.close(); } };
}

// The Gallery's list across a delete and another unit: the recordings left
// after a delete still get their length and format read; a unit unplugged and
// another plugged in, its card is read anew (not the list of the one before).
async function galleryUnits() {
  console.log('--- Companion: Gallery, the list after a delete, and another unit\'s card');
  const fail = [];
  const HEVC = 'fpvOS_20261214_143000.mp4', AVC = 'fpvOS_20261214_150000.mp4', OTHER = 'fpvOS_20270102_090000.mp4';
  const rx = await receiverServer();
  try {
    await cdp('Page.navigate', { url: `${base}?dvrHost=${encodeURIComponent(rx.host)}&device=fpvos#home` });
    await until("document.readyState === 'complete' && !document.querySelector('#go-gallery').hidden", 10000, 'page (gallery units)');
    await js("document.querySelector('#go-gallery').click()");
    // deleted as soon as the list is there, before the others' details are read
    await until("document.querySelectorAll('.dvr-card').length === 5", 10000, 'the receiver\'s list');
    await js(`import('/export/export-view.js').then((m) => { m.deleteByName(${JSON.stringify(rx.DEL1)}); })`);
    await until("document.querySelector('#ask').open", 3000, 'delete question');
    await js("document.querySelector('#ask-ok').click()");
    await until(`!document.querySelector('.dvr-card[data-name="${rx.DEL1}"]')`, 5000, 'deleted');
    await until("/1080p60 H.265/.test(document.querySelector('#export-list').textContent) && /720p60 H.264/.test(document.querySelector('#export-list').textContent)", 10000,
      'the recordings left after a delete have their format').catch((e) => fail.push(`${e.message.split(';')[0]}: ${rx.seen.length} requests`));
    // another unit: this one unplugged, the next one's card holds one other recording
    await js("document.querySelector('#header-connect').click()");
    await until("document.querySelector('#header-connect').title === 'Connect' && document.body.dataset.view !== 'gallery'", 5000, 'unplugged: out of the Gallery');
    const one = rx.files.get(AVC);
    rx.files.clear();
    rx.files.set(OTHER, one);
    await js("document.querySelector('#header-connect').click()");
    await until("document.querySelector('#header-connect').title !== 'Connect' && !document.querySelector('#go-gallery').hidden", 10000, 'the next unit connected');
    await js("location.hash = '#home'");
    await until("document.body.dataset.view === 'home'", 3000, 'home');
    await js("document.querySelector('#go-gallery').click()");
    await until(`document.body.dataset.view === 'gallery' && !!document.querySelector('.dvr-card[data-name="${OTHER}"]')`, 10000, 'the next unit\'s card listed')
      .catch((e) => fail.push(e.message.split(';')[0]));
    const cards = await js("[...document.querySelectorAll('.dvr-card')].map((c) => c.dataset.name)");
    if (cards.includes(HEVC) || cards.includes(AVC)) fail.push(`the unit before's recordings are still listed: ${cards.join(' ')}`);
  } finally { rx.close(); }
  return fail;
}

// DVR: the receiver's card over its USB network listed; one clicked, copied
// with its progress, opened in the editor, trimmed to its middle second and
// exported with its HUD (WebCodecs, the receiver's HUD in WebAssembly), read
// back; the other exported without the HUD. Then a folder's recordings, and
// no receiver answering.
async function exportView() {
  console.log('--- Companion: Gallery, the list, a copy, the editor, export');
  const fail = [];
  const HEVC = 'fpvOS_20261214_143000.mp4', AVC = 'fpvOS_20261214_150000.mp4';
  const dvr = (code) => js(`import('/export/export-view.js').then(async (m) => ${code})`);
  const readBack = (out) => `(async () => { const o = ${out}; const d = await import('/export/mp4-demux.js');
    const rec = o.blob && await d.readRecording(o.blob); return { ok: o.ok, message: o.message, count: rec && rec.count, width: rec && rec.width, us: rec && rec.durationUs }; })()`;
  const rx = await receiverServer({ slowMs: 2500 });
  try {
    await cdp('Page.navigate', { url: `${base}?dvrHost=${encodeURIComponent(rx.host)}#home` });
    await until("document.readyState === 'complete'", 10000, 'page');
    if (await js("document.querySelector('#go-gallery .function-name').textContent") !== 'Gallery') fail.push('home: no Gallery card');
    await js("document.querySelector('#go-gallery').click()");
    await until("document.body.dataset.view === 'gallery' && location.hash === '#gallery' && document.title === 'Gallery · fpvOS Companion' && /1080p60 H.265/.test(document.querySelector('#export-list').textContent) && /720p60 H.264/.test(document.querySelector('#export-list').textContent)", 10000, 'receiver\'s recordings listed');
    const card = (n) => `document.querySelector('.dvr-card[data-name="${n}"]')`;
    const listed = await js(`({ source: document.querySelector('#export-source').textContent, cards: [...document.querySelectorAll('.dvr-card')].map((c) => c.dataset.name),
      space: document.querySelector('#dvr-space').hidden ? null : document.querySelector('#dvr-space').textContent,
      now: { badge: !!${card(rx.NOW)}.querySelector('.dvr-badge.rec'), trash: !!${card(rx.NOW)}.querySelector('.dvr-trash') },
      hud: !!${card(HEVC)}.querySelector('.dvr-badge:not(.rec)'), trash: !!${card(HEVC)}.querySelector('.dvr-trash') })`);
    if (listed.source !== 'On the receiver · USB network' || listed.cards.join() !== [rx.NOW, AVC, HEVC, rx.DEL1, rx.DEL2].join()) fail.push(`DVR: gallery ${JSON.stringify(listed)}`);
    if (!/^[\d.]+ GB free of 32\.00 GB$/.test(listed.space ?? '')) fail.push(`DVR: space "${listed.space}"`);
    if (!listed.now.badge || listed.now.trash || !listed.hud || !listed.trash) fail.push(`DVR: badges and trash ${JSON.stringify(listed)}`);
    // the thumbnails: 202 at first, asked again, then shown; a few at a time
    await until(`[${JSON.stringify(AVC)}, ${JSON.stringify(HEVC)}, ${JSON.stringify(rx.DEL1)}, ${JSON.stringify(rx.DEL2)}].every((n) => document.querySelector('.dvr-card[data-name="' + n + '"] .dvr-thumb img'))`, 15000, 'thumbnails');
    if (rx.stats.thumbsAtOnce > 3 || rx.stats.thumbs !== 8) fail.push(`DVR thumbnails: ${JSON.stringify(rx.stats)}`);
    await shot('dvr-list');
    // the 1080p one clicked: copied (its progress seen), then the editor
    await js(`${card(rx.NOW)}.click()`);
    if (await js("document.querySelector('#dvr-list-panel').hidden")) fail.push('DVR: the recording being written opened');
    await js(`${card(HEVC)}.click()`);
    await until("!document.querySelector('#dvr-copy-panel').hidden && /elapsed/.test(document.querySelector('#dvr-copy-time').textContent)", 5000, 'copy shown');
    await shot('dvr-copy');
    await until("!document.querySelector('#dvr-edit-panel').hidden && document.querySelector('#export-name').textContent === " + JSON.stringify(HEVC), 30000, 'opened, editor');
    // opened before it is copied: its index read by ranges, played in software
    // from the receiver, the copy's progress under it, the export waiting for it
    const early = await js(`({ copying: !document.querySelector('#dvr-bg-copy').hidden, line: document.querySelector('#dvr-bg-copy').textContent,
      go: document.querySelector('#export-go').disabled, sub: document.querySelector('#export-go-sub').textContent,
      facts: document.querySelector('#export-facts').textContent })`);
    if (!early.copying || !/^Copying to this computer: \d+%/.test(early.line) || !early.go || !/^Once copied/.test(early.sub) || !/1920×1080/.test(early.facts)) {
      fail.push(`DVR: not opened early ${JSON.stringify(early)}`);
    }
    await until("import('/export/export-view.js').then((m) => m.previewState().mode === 'software' && m.previewState().drawn > 0 && m.previewState().copying !== null)", 8000, 'its first picture, from the receiver, before the copy');
    await shot('dvr-open-early');
    // copied: the browser's own player, from the copy, the export offered
    await until("document.querySelector('#dvr-bg-copy').hidden && import('/export/export-view.js').then((m) => m.previewState().mode === 'video')", 15000, 'copied, played from the copy');
    if (!rx.seen.some((l) => new RegExp(`^GET /dvr/${HEVC}.telemetry.jsonl bytes=0-`).test(l)) || !rx.seen.some((l) => new RegExp(`^GET /dvr/${HEVC} bytes=0-`).test(l))) {
      fail.push(`DVR: not copied by ranges (${rx.seen.join('; ')})`);
    }
    // the editor's controls: switches and segmented buttons, no checkboxes or drop-downs
    const kinds = await js(`({ hud: document.querySelector('#dvr-hud').getAttribute('role'), bf: document.querySelector('#export-bf').getAttribute('role'),
      boxes: document.querySelectorAll('#dvr-edit-panel input[type=checkbox], #dvr-edit-panel select').length })`);
    if (kinds.hud !== 'switch' || kinds.bf !== 'switch' || kinds.boxes) fail.push(`DVR controls: ${JSON.stringify(kinds)}`);
    // the timeline's filmstrip: thumbnails drawn along it (not the empty track)
    await until(`(() => { const c = document.querySelector('#dvr-tl-strip'); if (!c.width) return false;
      const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let lit = 0;
      for (let i = 3; i < px.length; i += 4 * 97) lit += px[i] > 0; return lit > px.length / (4 * 97) * 0.9; })()`, 15000, 'filmstrip');
    // one timeline: the end handle dragged to the middle moves the trim's end, and the player shows that picture
    await until("import('/export/export-view.js').then((m) => m.previewState().mode !== null)", 8000, 'preview ready');
    await js(`(() => { const bar = document.querySelector('#dvr-timeline'), h = document.querySelector('#dvr-handle-end'), box = bar.getBoundingClientRect(), hb = h.getBoundingClientRect();
      const at = (x) => ({ clientX: x, clientY: hb.top + hb.height / 2, bubbles: true, pointerId: 7, button: 0 });
      h.dispatchEvent(new PointerEvent('pointerdown', at(hb.left + 4)));
      bar.dispatchEvent(new PointerEvent('pointermove', at(box.left + box.width / 2)));
      bar.dispatchEvent(new PointerEvent('pointerup', at(box.left + box.width / 2))); })()`);
    const dragged = await js(`({ end: Number(document.querySelector('#dvr-end').value), kept: document.querySelector('#dvr-kept').textContent })`);
    if (Math.abs(dragged.end - 1.5) > 0.1 || !/^Keeps 0:01\.5/.test(dragged.kept)) fail.push(`DVR timeline: end handle ${JSON.stringify(dragged)}`);
    await until("import('/export/export-view.js').then((m) => Math.abs(m.previewState().seconds - 1.48) < 0.05)", 5000, 'the end handle\'s picture shown');
    await dvr('m.editCurrent({ startUs: 1000000, endUs: 2000000 })');
    await until("/Keeps 0:01.0/.test(document.querySelector('#dvr-kept').textContent) && (document.querySelectorAll('#export-codec button:not([hidden])').length > 0 || /cannot/.test(document.querySelector('#export-preview-note').textContent))", 8000, 'trim shown');
    await new Promise((r) => setTimeout(r, 800));
    await shot('dvr-edit');
    const note = await js("document.querySelector('#export-preview-note').textContent");
    if (/cannot/.test(note)) {
      // A browser without H.265 decoding (Chromium without proprietary codecs): said so, nothing to export.
      console.log(`    (no H.265 here: ${note})`);
      if (!await js("document.querySelector('#export-go').disabled")) fail.push('Export: offered without a decoder');
    } else {
      if (await js("document.querySelector('#export-go').textContent") !== 'Export' || await js("document.querySelector('#export-go').title") !== 'Saves fpvOS_20261214_143000-hud-cut.mp4') fail.push('DVR: export button');
      await js("window.__revoked = []; URL.revokeObjectURL = ((was) => (u) => { window.__revoked.push(u); was.call(URL, u); })(URL.revokeObjectURL)");
      const r = await dvr(readBack('await m.exportSelected()'));
      if (!r.ok || r.count !== 60 || r.width !== 1920 || r.us !== 1000000) fail.push(`Export, trimmed: ${JSON.stringify(r)}`);
      const firstLink = await js("document.querySelector('a.export-save')?.href ?? ''");
      await shot('dvr-exported');
      // back to the list, the other one, without its HUD
      await js("document.querySelector('#dvr-back-list').click()");
      await until("!document.querySelector('#dvr-list-panel').hidden", 3000, 'back to the list');
      if (await dvr(`m.openByName(${JSON.stringify(AVC)})`) !== true) fail.push('DVR: the 720p one not opened');
      await dvr('m.editCurrent({ hud: false })');
      await until("document.querySelectorAll('#export-codec button:not([hidden])').length > 0 && !document.querySelector('#export-go').disabled", 8000, '720p ready');
      const r2 = await dvr(readBack('await m.exportSelected()'));
      if (!r2.ok || r2.count !== 120 || r2.width !== 1280 || !/-copy\.mp4/.test(r2.message)) fail.push(`Export, no HUD: ${JSON.stringify(r2)}`);
      // the export before is let go once there is a new one (each is a whole recording in memory)
      if (!firstLink || !(await js('window.__revoked')).includes(firstLink)) fail.push(`Export: the earlier export's link is still held (${firstLink})`);
      await js("document.querySelector('#dvr-back-list').click()");
    }
    // deleting one: its trash, the confirmation (Cancel keeps it), then gone
    await until("!document.querySelector('#dvr-list-panel').hidden", 3000, 'the list, to delete');
    await js(`${card(AVC)}.querySelector('.dvr-trash').click()`);
    await until("document.querySelector('#ask').open", 3000, 'delete confirmation');
    const asked = await js("document.querySelector('#ask-text').textContent");
    if (asked !== `Delete ${AVC} (0.2 MB) from the receiver? This can't be undone.`) fail.push(`DVR delete asks: "${asked}"`);
    await js("document.querySelector('#ask-cancel').click()");
    await new Promise((r) => setTimeout(r, 300));
    if (rx.stats.deleted.length || !await js(`!!${card(AVC)}`)) fail.push('DVR: deleted though cancelled');
    await js(`${card(AVC)}.querySelector('.dvr-trash').click()`);
    await until("document.querySelector('#ask').open", 3000, 'delete confirmation again');
    await js("document.querySelector('#ask-ok').click()");
    await until(`!${card(AVC)} && /^1 recording deleted\.$/.test(document.querySelector('#dvr-delete-note').textContent)`, 5000, 'one deleted');
    if (rx.stats.deleted.join() !== AVC) fail.push(`DVR delete: ${rx.stats.deleted}`);
    // select mode: two, one confirmation, one after the other; the second fails
    await js("document.querySelector('#dvr-select').click()");
    for (const n of [rx.DEL1, rx.DEL2]) await js(`${card(n)}.click()`);
    const sel = await js(`({ label: document.querySelector('#dvr-delete-selected').textContent, boxes: document.querySelectorAll('.dvr-check').length,
      nowBox: !!${card(rx.NOW)}.querySelector('.dvr-check') })`);
    if (sel.label !== 'Delete 2 recordings (0.0 MB)' || sel.boxes !== 3 || sel.nowBox) fail.push(`DVR select: ${JSON.stringify(sel)}`);
    await js("document.querySelector('#dvr-delete-selected').click()");
    await until("document.querySelector('#ask').open && /^Delete 2 recordings \\(/.test(document.querySelector('#ask-text').textContent)", 3000, 'selection confirmation');
    await js("document.querySelector('#ask-ok').click()");
    await until(`/^1 deleted\. ${rx.DEL2.replace(/\./g, '\\.')} was not deleted: the receiver answered 500 \\(Read-only file system\\)\.$/.test(document.querySelector('#dvr-delete-note').textContent)`, 5000, 'selection deleted, one failing');
    if (await js(`!!${card(rx.DEL1)} || !${card(rx.DEL2)}`)) fail.push('DVR select: the cards after');
    if (rx.files.has(rx.DEL1) || !rx.files.has(rx.DEL2)) fail.push('DVR select: the card on the receiver');
    await shot('dvr-gallery');
    // a folder's recordings, picked on this computer: no copy, straight to the editor
    await dvr(`{
      const get = async (n) => new File([await (await fetch('/test/fixtures/export/' + n)).blob()], n);
      m.openFiles(await Promise.all(${JSON.stringify(EXPORT_FIXTURES)}.map(get)), 'Fixtures');
    }`);
    await until("document.querySelector('#export-source').textContent === 'Fixtures' && /720p60 H.264/.test(document.querySelector('#export-list').textContent)", 8000, 'folder listed');
    await js("document.querySelector('#export-list .dvr-card').click()");
    await until("!document.querySelector('#dvr-edit-panel').hidden", 5000, 'a folder\'s recording in the editor');
    // A recording whose key picture came damaged (a SteadyDigital's first
    // second; the HUD data borrowed from a sample): where the browser's
    // decoder refuses it (macOS, a Chromium without H.265), played and
    // exported in software (export/hevc.js, FFmpeg's decoder); where it plays
    // it, the software player forced, as on a decoder error.
    const SD = 'fpvOS_19691231_190330.mp4';
    await dvr(`{
      const get = async (u, n) => new File([await (await fetch(u)).blob()], n);
      m.openFiles([await get('/test/fixtures/export/sd-damaged.mp4', ${JSON.stringify(SD)}),
        await get('/test/fixtures/export/fpvOS_20261214_143000.mp4.telemetry.jsonl', ${JSON.stringify(`${SD}.telemetry.jsonl`)})], 'Damaged');
    }`);
    await until("document.querySelector('#export-source').textContent === 'Damaged' && document.querySelectorAll('.dvr-card').length === 1", 8000, 'damaged recording listed');
    await js("document.querySelector('#export-list .dvr-card').click()");
    await until("!document.querySelector('#dvr-edit-panel').hidden && document.querySelectorAll('#export-codec button:not([hidden])').length > 0", 8000, 'damaged recording in the editor');
    await new Promise((r) => setTimeout(r, 1500));
    const played = await dvr('m.previewState().mode');
    if (played !== 'software') await dvr('m.previewInSoftware()');
    await until("import('/export/export-view.js').then((m) => m.previewState().mode === 'software' && m.previewState().drawn >= 1)", 15000, 'played in software');
    const before = await dvr('m.previewState().drawn');
    await dvr('m.previewSeek(0.8)');
    await until(`import('/export/export-view.js').then((m) => m.previewState().drawn > ${before} && Math.abs(m.previewState().seconds - 0.8) < 0.02)`, 10000, 'a jump in software');
    if (!/^0:00\.8 \/ 0:01\.0/.test(await js("document.querySelector('#dvr-time').textContent"))) fail.push('DVR software: the time shown after a jump');
    await dvr('m.previewSeek(0)');
    await new Promise((r) => setTimeout(r, 800));
    const atStart = await dvr('m.previewState().drawn');
    await dvr('m.previewPlay()');
    await until(`import('/export/export-view.js').then((m) => m.previewState().paused && m.previewState().drawn > ${atStart + 10})`, 15000, 'played to its end in software');
    await shot('dvr-software');
    const sw = await dvr(readBack("await m.exportSelected('software')"));
    if (!sw.ok || sw.count !== 60 || sw.width !== 1920 || !/decoded in software/.test(sw.message)) fail.push(`DVR software export: ${JSON.stringify(sw)}`);
    console.log(`    (the <video> ${played === 'software' ? 'refused it' : 'played it: software forced'})`);
    if (await dvr('m.previewState().note')) fail.push('DVR software: a note shown about it');
  } finally { rx.close(); }
  // a receiver with no card in it: said, no space shown
  const empty = await receiverServer({ noCard: true });
  try {
    await cdp('Page.navigate', { url: `${base}?dvrHost=${encodeURIComponent(empty.host)}#gallery` });
    await until("/has no card in it/.test(document.querySelector('#export-receiver').textContent)", 10000, 'DVR: no card');
    if (!await js("document.querySelector('#dvr-space').hidden && document.querySelector('#dvr-select').hidden && /No card in the receiver/.test(document.querySelector('#export-list').textContent)")) {
      fail.push('DVR: no card, space or Select shown');
    }
  } finally { empty.close(); }
  // no receiver answering: said, with Refresh and the folder
  await cdp('Page.navigate', { url: `${base}?dvrHost=${NO_HOST}#dvr` });
  await until("document.body.dataset.view === 'gallery' && location.hash === '#gallery'", 8000, 'an old #dvr link opens the Gallery');
  await until("/No receiver answered at 127\\.0\\.0\\.1:9/.test(document.querySelector('#export-receiver').textContent) && !document.querySelector('#export-refresh').disabled", 25000, 'DVR: no receiver');
  return fail;
}

// A unified recording (one MP4: video, GPMF gyro, HUD overlay layers, JSON;
// test/unified-sample.mjs): the HUD and Gyro badges, the overlay drawn over
// the preview at a jump (its layers' pixels where the script puts them), the
// details (the JSON header, the gyro, Gyroflow-ready), the .gcsv and CSV,
// exported with the overlay drawn in and trimmed (the gyro and metadata
// kept, the overlay not), and whole without it (every track kept).
async function unifiedRecording() {
  console.log('--- Companion: Gallery, a unified recording (overlay, gyro, metadata tracks)');
  const fail = [];
  const NAME = 'fpvOS_20261214_170000.mp4';
  const dvr = (code) => js(`import('/export/export-view.js').then(async (m) => ${code})`);
  await cdp('Page.navigate', { url: `${base}?dvrHost=${NO_HOST}#gallery` });
  await until("document.readyState === 'complete' && document.body.dataset.view === 'gallery'", 10000, 'gallery');
  await dvr(`m.openFiles([new File([await (await fetch('/test/fixtures/export/${NAME}')).blob()], '${NAME}')], 'Unified')`);
  await until(`/1080p60 H.265/.test(document.querySelector('#export-list').textContent)`, 8000, 'unified recording listed');
  const badges = await js("[...document.querySelectorAll('.dvr-card .dvr-badge')].map((b) => b.textContent).join()");
  if (badges !== 'HUD,Gyro') fail.push(`unified: badges "${badges}"`);
  await js("document.querySelector('#export-list .dvr-card').click()");
  await until("!document.querySelector('#dvr-edit-panel').hidden && !document.querySelector('#dvr-details').hidden && /samples at/.test(document.querySelector('#dvr-gyro').textContent)", 8000, 'unified recording in the editor');
  const d = await dvr('m.details()');
  const facts = Object.fromEntries(d.facts);
  if (!/^Recorded as the goggles drew it/.test(d.hudSub) || d.bfShown || await js("document.querySelector('#dvr-hud').getAttribute('aria-checked')") !== 'true') fail.push(`unified: HUD switch ${JSON.stringify(d)}`);
  if (facts.Build !== 'fpvOS 2026.12.beta1-7-gabc1234' || !facts.Started || !/^Ascent Lite · IMX415/.test(facts['Air unit'] || '') || facts.Receiver !== 'ascent-vrx') fail.push(`unified: facts ${JSON.stringify(d.facts)}`);
  if (!/^format: 1\nbf_osd: 1/.test(d.settings || '') || !d.readings) fail.push(`unified: settings/readings ${JSON.stringify(d)}`);
  if (!/^3,000 samples at 1000 Hz, with the accelerometer\. This MP4 is Gyroflow-ready/.test(d.gyro || '')) fail.push(`unified: gyro "${d.gyro}"`);
  // the overlay over the preview, at 1.2 s: layer 1's left half yellow, layer 3 moved, layer 2 tinted at half opacity
  await until("import('/export/export-view.js').then((m) => m.previewState().mode !== null)", 8000, 'unified preview ready');
  await dvr('m.previewSeek(1.2)');
  const px = `(() => { const c = document.querySelector('#export-overlay').getContext('2d');
    const at = (x, y) => [...c.getImageData(x, y, 1, 1).data];
    return { strip: at(10, 10), l1: at(150, 850), l1b: at(350, 850), l3: at(1032, 482), l3was: at(932, 532), clear: at(960, 700) }; })()`;
  // Canvas compositing can round a full-intensity channel down by one (254 where
  // 255 was drawn): poll with the same <=2 tolerance the pixel assertions below
  // already use, not exact equality.
  await until(`(() => { const p = ${px}; const near = (v, w) => Math.abs(v - w) <= 2; return near(p.l1[0], 255) && near(p.l1[1], 255) && near(p.l1[3], 255) && near(p.l3[1], 255) && near(p.l3was[3], 0); })()`, 8000, 'overlay drawn at 1.2 s');
  const p = await js(px);
  const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 2);
  if (!near(p.strip, [255, 64, 64, 128]) || !near(p.l1b, [0, 0, 255, 128]) || !near(p.clear, [0, 0, 0, 0])) fail.push(`unified: overlay pixels ${JSON.stringify(p)}`);
  await new Promise((r) => setTimeout(r, 400));
  await shot('dvr-unified');
  // back to 1.7 s: layer 2 hidden
  await dvr('m.previewSeek(1.7)');
  await until(`(() => { const p = ${px}; const near = (v, w) => Math.abs(v - w) <= 2; return near(p.strip[3], 0) && near(p.l1[1], 255); })()`, 8000, 'overlay at 1.7 s (layer 2 hidden)');
  // the gyro as .gcsv, the readings as CSV
  const g = await dvr('m.gyroText()');
  const lines = g.trim().split('\n'), head = lines.indexOf('t,gx,gy,gz,ax,ay,az');
  if (lines[0] !== 'GYROFLOW IMU LOG' || !lines.includes('frame_readout_time,15.230') || lines.length - head - 1 !== 3000) fail.push(`unified: gcsv (${lines.slice(0, 16).join(' | ')})`);
  const csv = await dvr('m.readingsCsvText()');
  if (!csv.startsWith('t_s,flight.alt_m,link.rssi_dbm,text.clock\n0.100,1,-61,')) fail.push(`unified: CSV "${csv.slice(0, 80)}"`);
  // exported trimmed, the overlay drawn in: the gyro and metadata kept
  await dvr('m.editCurrent({ startUs: 1200000, endUs: 2400000 })');
  await until("document.querySelectorAll('#export-codec button:not([hidden])').length > 0 && !document.querySelector('#export-go').disabled", 8000, 'unified export ready');
  if (await js("document.querySelector('#export-go').title") !== 'Saves fpvOS_20261214_170000-hud-cut.mp4') fail.push('unified: export name');
  const readTracks = (out) => `(async () => { const o = ${out}; const d = await import('/export/mp4-demux.js');
    const rec = o.blob && await d.readRecording(o.blob);
    return { ok: o.ok, message: o.message, count: rec && rec.count, us: rec && rec.durationUs,
      tracks: rec && Object.entries(rec.tracks).filter(([, t]) => t).map(([k, t]) => k + ':' + t.samples.length).join(),
      note: document.querySelector('#export-result .export-tracks')?.textContent || '' }; })()`;
  const cut = await dvr(readTracks('await m.exportSelected()'));
  if (!cut.ok || cut.count !== 72 || cut.us !== 1200000 || cut.tracks !== 'gpmf:2,meta:13' || cut.note !== 'Kept in it: gyro, metadata (Gyroflow-ready). HUD overlay not kept: drawn into the pictures.') fail.push(`unified: cut export ${JSON.stringify(cut)}`);
  await shot('dvr-unified-exported');
  // whole, without the HUD: every track kept as it was
  await dvr('m.editCurrent({ hud: false, startUs: 0, endUs: 3000000 })');
  await until("!document.querySelector('#export-go').disabled", 8000, 'unified whole ready');
  const whole = await dvr(readTracks('await m.exportSelected()'));
  if (!whole.ok || whole.count !== 180 || whole.tracks !== 'gpmf:3,meta:30,overlay:6' || !/-copy\.mp4/.test(whole.message)) fail.push(`unified: whole export ${JSON.stringify(whole)}`);
  return fail;
}

// The way back to stock, the Flasher card's last row: the Lite's bank switch on fpvOS from
// 2026.11.beta1 (refused when an fpvOS update wrote over the stock bank, with
// Caddx's update as the way instead), the reflash note on older fpvOS, the
// restoration note on the standard VRX, nothing on stock.
async function stockReturn() {
  console.log('--- Back to stock: the Lite bank switch, its refusal, older fpvOS, the VRX');
  const fail = [];
  const card = () => js(`({ shown: document.body.dataset.view === 'flasher' && !document.querySelector('#stock-return').hidden && !document.querySelector('#stock-return').closest('[hidden]'),
    note: document.querySelector('#stock-return-note').textContent, button: !document.querySelector('#stock-switch').hidden,
    modes: !document.querySelector('#device-mode').hidden })`);
  await connectedPage('?airFpvos=2026.10.beta4-113-g304b4c7');
  let c = await card();
  if (!c.shown || c.button || !/^Not available: flash a stock image instead$/.test(c.note)) fail.push(`older fpvOS stock card: ${JSON.stringify(c)}`);
  const q = '?airFpvos=2026.11.beta1%2Bg304b4c79';
  await connectedPage(q);
  c = await card();
  if (!c.shown || !c.button || !c.modes || !/^Kept on the other bank/.test(c.note)) fail.push(`Lite stock card: ${JSON.stringify(c)}`);
  await shot('stock-return-lite');
  const press = async () => {
    await js("document.querySelector('#stock-switch').click()");
    await until("document.querySelector('#ask').open", 3000, 'stock confirm');
    if (!await js("document.querySelector('#ask-title').textContent === 'Switch to stock firmware?'")) fail.push('stock confirm title');
    await js("document.querySelector('#ask-ok').click()");
  };
  await press();
  await until("!document.querySelector('#start').hidden && document.querySelector('#start-note').textContent.includes('restarting into its stock firmware')", 5000, 'stock switch');
  if (String(await js('window.__fake.rebootPayloads')) !== 'stock') fail.push(`stock requests: ${await js('window.__fake.rebootPayloads')}`);
  await shot('stock-return-switched');
  // an fpvOS update wrote over the stock bank: refused, said in a dialog that
  // offers Caddx's update; closed, the note says it in red and the switch goes
  const refused = async () => {
    await connectedPage(`${q}&airOtherBank=fpvos`);
    await press();
    await until("document.querySelector('#ask').open && document.querySelector('#ask-title').textContent === 'No stock firmware on the other bank'", 5000, 'stock refusal dialog');
    if (!await js("/the other bank holds fpvOS/.test(document.querySelector('#ask-text').textContent) && /Caddx's Ascent air unit update/.test(document.querySelector('#ask-text').textContent) && document.querySelector('#ask-ok').textContent === 'Flash stock firmware'")) fail.push(`stock refusal dialog: ${await js("document.querySelector('#ask-text').textContent")}`);
  };
  await refused();
  await shot('stock-return-refused-dialog');
  await js("document.querySelector('#ask').close('cancel')");
  await until("!document.querySelector('#ask').open", 3000, 'refusal dialog closed');
  if (!await js("(() => { const n = document.querySelector('#stock-return-note'); const red = getComputedStyle(n).color; n.removeAttribute('data-error'); const plain = getComputedStyle(n).color; n.setAttribute('data-error', ''); return red !== plain; })()")) fail.push('stock refusal note not shown as an error');
  if (!await js("document.querySelector('#stock-return-note').hasAttribute('data-error') && /No stock firmware on the other bank/.test(document.querySelector('#stock-return-note').textContent) && /Caddx's Ascent air unit update/.test(document.querySelector('#stock-return-note').textContent) && document.querySelector('#stock-switch').hidden && document.body.dataset.view === 'flasher'")) fail.push(`stock refusal note: ${await js("document.querySelector('#stock-return-note').textContent")}`);
  await shot('stock-return-refused');
  // Flash stock firmware: the Flasher, with the file chooser asked for
  await refused();
  await js("document.querySelector('#file').click = () => { window.__fileAsked = true; }");
  await js("document.querySelector('#ask-ok').click()");
  await until("document.body.dataset.view === 'flasher' && window.__fileAsked === true", 5000, 'Flash stock firmware: the Flasher and its file chooser');
  // the standard VRX on fpvOS: no switch, how to restore
  await connectedPage('?device=fpvos');
  c = await card();
  if (!c.shown || c.button || !c.modes || !/^Not available: flash a stock image instead$/.test(c.note)) fail.push(`VRX stock card: ${JSON.stringify(c)}`);
  await shot('stock-return-vrx');
  // stock: nothing
  await connectedPage();
  if (!await js("document.querySelector('#stock-return').hidden")) fail.push('stock card shown on stock firmware');
  return fail;
}

async function looks() {
  console.log('--- looks: dark, phone width, an unsupported L_Gnd image');
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1, mobile: true });
  await connectedPage();
  const bad = path.join(out, 'Ascent_L_Gnd_17_5_8.img');
  fs.writeFileSync(bad, airImage([17, 5, 8], 1));
  await chooseFile(bad);
  await until("document.querySelectorAll('#checks li[data-level=error]').length > 0", 5000, 'error shown');
  const disabled = await js("document.querySelector('#flash').disabled");
  const overflow = await js('document.documentElement.scrollWidth > window.innerWidth');
  await shot('looks-dark-phone-bad-image');
  const fail = [];
  if (!disabled) fail.push('flash enabled for an unsupported ground image');
  if (overflow) fail.push('horizontal scroll at 390 px');
  return fail;
}

async function rejectedProfile(name, query, file) {
  console.log(`--- ${name}`);
  await connectedPage(query);
  await chooseFile(file);
  await until("document.querySelectorAll('#checks li[data-level=error]').length > 0", 10000, 'profile mismatch');
  await shot(name);
  const disabled = await js("document.querySelector('#flash').disabled");
  const commands = await js('window.__fake.log');
  return disabled && commands.every((c) => /FIND_DEVICE/.test(c)) ? [] : [`${name}: mismatch allowed a flash`];
}

// Back to stock on a VRX running fpvOS, from Caddx's VRX image: offered when
// the image's stock system is the one the VRX keeps; the right version named
// when not; a newer fpvOS asked for when the VRX cannot tell.
async function caddxRestore(vrx) {
  console.log('--- a VRX on fpvOS back to stock from Caddx\'s image');
  const fail = [];
  const { parseVrx } = await import('../devices/ascent-vrx.js');
  const { vrxStockRestore } = await import('../stages/vrx-stock-restore.js');
  const bytes = new Uint8Array(fs.readFileSync(vrx));
  const own = (await vrxStockRestore(bytes, await parseVrx(bytes))).fingerprint;
  const text = () => js("document.querySelector('#device').textContent");
  await connectedPage(`?device=fpvos&stockRoot=${own}`);
  await chooseFile(vrx);
  await until("document.querySelector('#device').textContent.includes('Back to stock') && !document.querySelector('#flash').disabled", 15000, 'restore offered');
  await shot('caddx-restore-ready');
  const other = own === '65ecb4824e8cf0b497f504a39117d00ea18a5108285f032c65dc2e078f1f18b9'
    ? '5badd2d1b56064ee2bc2bfdbdae7450fa8c8fefb21daa17a82864ac02044f553' : '65ecb4824e8cf0b497f504a39117d00ea18a5108285f032c65dc2e078f1f18b9';
  await connectedPage(`?device=fpvos&stockRoot=${other}`);
  await chooseFile(vrx);
  await until("/This VRX keeps stock [0-9.]+ \\(built [0-9-]+\\), not/.test(document.querySelector('#device').textContent)", 15000, 'wrong version named');
  if (!await js("document.querySelector('#flash').disabled")) fail.push('restore offered for another stock version');
  await shot('caddx-restore-wrong-version');
  // Caddx published 17.5.8 twice: the other build is named by its date
  const builds = ['65ecb4824e8cf0b497f504a39117d00ea18a5108285f032c65dc2e078f1f18b9', 'f5348a8537d1ca4b24807bbe88bd4d9eb8220dbd0bd52dd17fa5368c3f0136cc'];
  if (builds.includes(own)) {
    await connectedPage(`?device=fpvos&stockRoot=${builds.find((b) => b !== own)}`);
    await chooseFile(vrx);
    await until("/another build of stock 17\\.5\\.8 than this file.*built 2026-0[45]-/.test(document.querySelector('#device').textContent)", 15000, 'other 17.5.8 build named');
    await shot('caddx-restore-other-build');
  }
  await connectedPage('?device=fpvos');
  await chooseFile(vrx);
  await until("document.querySelector('#device').textContent.includes('install the latest fpvOS first')", 15000, 'older fpvOS');
  if (!/install the latest fpvOS first/.test(await text())) fail.push('older fpvOS');
  return fail;
}

async function offlineArchive(bundle) {
  console.log('--- mixed archive with no device connected');
  await connectedPage();
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-status').dataset.kind === 'idle'", 5000);
  await chooseFile(bundle);
  await until("document.querySelector('#checks').textContent.includes('different hardware')", 10000, 'ambiguous bundle rejected');
  if (!await js("document.querySelector('#flash').disabled")) return ['flash enabled while disconnected'];
  await shot('offline-archive');
  return [];
}

async function failedTransfer(install = false) {
  console.log(install ? '--- negative install status with empty detail fails immediately' : '--- failed chunk releases the device');
  await connectedPage(`?${install ? 'installFailure' : 'rejectData'}=1`);
  await chooseFile(img);
  await until("!document.querySelector('#flash').disabled", 10000);
  await js("document.querySelector('#flash').click()");
  await until("document.querySelector('#ask').open", 3000);
  await js("document.querySelector('#ask-ok').click()");
  await until("!document.querySelector('#result').hidden", 10000);
  const ok = await js(`document.querySelector('#result').dataset.ok === 'false'
    && document.querySelector('#result').textContent.includes(${JSON.stringify(install ? 'update failure (status -6)' : 'rejected or miscounted chunk')})
    && document.querySelector('#unit-status').dataset.kind === 'idle'
    && document.querySelector('#flash').disabled
    && ${install ? "window.__fake.log.filter(c => /UPGRADE_STATUS/.test(c)).length === 1" : "!window.__fake.log.some(c => /FILE_END/.test(c))"}`);
  await shot(install ? 'failed-install-disconnected' : 'failed-chunk-disconnected');
  return ok ? [] : ['failed transfer/install did not stop/release the updater session'];
}

async function failedUnlock(file) {
  console.log('--- unlock verification blocks firmware upload');
  await connectedPage('?device=vrx&fw=18_21_10&unlockFails=1');
  await chooseFile(file);
  await until("!document.querySelector('#flash').disabled", 10000);
  await js("document.querySelector('#unlock-before-flash').checked = true; document.querySelector('#unlock-before-flash').dispatchEvent(new Event('change')); document.querySelector('#flash').click()");
  await until("document.querySelector('#ask').open", 3000);
  await js("document.querySelector('#ask-ok').click()");
  await until("!document.querySelector('#result').hidden", 10000);
  const ok = await js("document.querySelector('#result').dataset.ok === 'false' && window.__fake.starts.length === 2 && !window.__fake.log.some(c => /FILE_END/.test(c))");
  return ok ? [] : ['failed unlock proof allowed firmware upload'];
}

async function unlockSelection(file, invalidFile) {
  console.log('--- automatic unlock selection, manual override and context reset');
  const failures = [];
  const selected = () => js("document.querySelector('#unlock-before-flash').checked");
  const loaded = (name = path.basename(file)) => until(`document.querySelector('#file-name').textContent === ${JSON.stringify(name)}
    && !document.querySelector('#file-meta').hidden && [...document.querySelectorAll('#file-meta dt')].some(e => e.textContent === 'MD5')
    && !document.querySelector('#file-status').textContent`, 10000, 'valid image loaded');
  const anotherFile = path.join(out, 'reselected-vrx.img');
  fs.copyFileSync(file, anotherFile);
  await connectedPage('?device=vrx&fw=18_21_10');
  if (await selected()) failures.push('unlock selected without an image');
  await chooseFile(file); await loaded();
  if (!await selected()) failures.push('older image did not select unlock');
  await js("document.querySelector('#unlock-before-flash').click(); document.querySelector('#verbose').click()");
  if (await selected()) failures.push('manual disable was overwritten');
  await chooseFile(anotherFile); await loaded(path.basename(anotherFile));
  if (!await selected()) failures.push('new file selection did not restore automatic unlock');
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-status').dataset.kind === 'idle'", 5000);
  if (await selected()) failures.push('unlock remained selected while disconnected');
  await js("document.querySelector('#header-connect').click()");
  await until("document.querySelector('#unit-status').dataset.kind === 'ok'", 10000); await loaded(path.basename(anotherFile));
  if (!await selected()) failures.push('reconnection did not re-evaluate the existing image');
  for (const fw of ['17_5_8', '16_5_7', '19_0_0']) {
    await connectedPage(`?device=vrx&fw=${fw}`);
    await chooseFile(file); await loaded();
    if (await selected() !== (fw === '19_0_0')) failures.push(`wrong automatic selection for current ${fw}`);
    if (fw === '17_5_8') {
      await js("document.querySelector('#unlock-before-flash').click(); document.querySelector('#verbose').click()");
      if (!await selected()) failures.push('manual enable was overwritten');
    }
  }
  await chooseFile(invalidFile);
  await until("document.querySelector('#checks').textContent.includes('RSA signature')", 10000);
  if (await selected()) failures.push('invalid image auto-selected unlock');
  if (!await js("window.__fake.log.every(c => /FIND_DEVICE/.test(c))")) failures.push('selection tests wrote to the device');
  return failures;
}

// a zip shaped like the vendor's download, and an .img.xz
const zip = path.join(out, 'Firmware_V18.21.10.zip');
execFileSync('python3', ['-c', `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('Firmware_V18.21.10/Readme.txt', 'read me')
    z.writestr('Firmware_V18.21.10/Ascent_G_Gnd_18_21_10.img', b'ground' * 1000)
    z.write(sys.argv[2], 'Firmware_V18.21.10/' + sys.argv[3])
`, zip, img, path.basename(img)]);
const xzFile = path.join(out, `${path.basename(img)}.xz`);
fs.writeFileSync(xzFile, execFileSync('xz', ['-c', '-6', img], { maxBuffer: 1 << 30 }));
const syntheticVrx = path.join(out, 'Ascent_G_Gnd_17_5_8.img');
fs.writeFileSync(syntheticVrx, vrxImage());
const syntheticBundle = path.join(out, 'synthetic-mixed.zip');
fs.writeFileSync(syntheticBundle, storedZip([[path.basename(img), fs.readFileSync(img)], [path.basename(syntheticVrx), fs.readFileSync(syntheticVrx)]]));
const fwu = path.join(out, 'fpvos.fwu');
const fwuHeader = Buffer.alloc(512), fwuParts = ['kernel','dtb','root'].map((s) => Buffer.from(s));
fwuHeader.write('FPVOSUP1'); [1,485,525,3].forEach((n,i) => fwuHeader.writeUInt32LE(n,8+i*4)); fwuHeader.write('browser-test',24);
fwuParts.forEach((p,i) => { const at=96+104*i; fwuHeader.write(['kernel.img','ascent-gnd485.dtb','rootfs.cpio.uboot'][i],at);
  fwuHeader.writeUInt32LE(p.length,at+32); fwuHeader.write(createHash('sha256').update(p).digest('hex'),at+36); });
fwuHeader.writeUInt32LE(crc32(fwuHeader),508); fs.writeFileSync(fwu,Buffer.concat([fwuHeader,...fwuParts]));

const p1Fwu = path.join(out, 'fpvos-p1-air.fwu');
const p1Header = Buffer.from(fwuHeader);
p1Header.writeUInt32LE(1345409867, 12);
['kernel.img', 'betafpv-p1-air.dtb', 'rootfs.squashfs'].forEach((name, i) => {
  const at = 96 + 104 * i; p1Header.fill(0, at, at + 32); p1Header.write(name, at);
});
p1Header.fill(0, 508); p1Header.writeUInt32LE(crc32(p1Header), 508);
fs.writeFileSync(p1Fwu, Buffer.concat([p1Header, ...fwuParts]));

// a P1 ground bundle whose device tree is the VR04 HD goggles'
const gogglesFwu = path.join(out, 'fpvos-vr04-hd.fwu');
{
  const parts = [Buffer.from('kernel'), Buffer.from('tree betafpv,p1-goggle\0 end'), Buffer.from('root')];
  const h = Buffer.from(fwuHeader);
  h.writeUInt32LE(1345406788, 12);
  h.writeUInt32LE(512 + parts.reduce((n, p) => n + p.length, 0), 16);
  ['kernel.img', 'p1-gnd.dtb', 'rootfs.squashfs'].forEach((name, i) => {
    const at = 96 + 104 * i; h.fill(0, at, at + 104); h.write(name, at);
    h.writeUInt32LE(parts[i].length, at + 32); h.write(createHash('sha256').update(parts[i]).digest('hex'), at + 36);
  });
  h.fill(0, 508); h.writeUInt32LE(crc32(h), 508);
  fs.writeFileSync(gogglesFwu, Buffer.concat([h, ...parts]));
}

// two published releases for the firmware choice: the synthetic air image
const catalog = path.join(out, 'catalog.json');
const published = (release) => ({ release, images: [{ devices: ['ascent-air'], file: `${release}/air.img`,
  name: 'Ascent_H_Sky_18_21_10.img', size: fs.statSync(img).size, md5: createHash('md5').update(fs.readFileSync(img)).digest('hex') }] });
// and one for the P1 ground units, an image per unit (never downloaded here)
const units = { release: 'test-units', images: [['goggles', 'VR04 HD FPV Goggles'], ['goggles-pro', 'VR04 HD Pro FPV Goggles'], ['vrx', 'P1 HD VRX (Standard or Nano)']]
  .map(([unit, unitName]) => ({ devices: ['fpvos-p1-gnd'], unit, unitName, file: `test-units/fpvos-p1-gnd/${unit}/fpvos.fwu`, name: 'fpvos.fwu', size: 1, md5: '0'.repeat(32) })) };
// the newest release also lists the VRX Pro's SD card, which the page links
// (resolved against the catalog) in place of the one index.html names
const withCard = { ...published('test-new'), cards: [{ device: 'fpvos-vrx-pro', file: 'test-new/fpvos-vrx-pro/fpvos-vrxpro-test-new.img.xz', name: 'fpvos-vrxpro-test-new.img.xz', size: 1048576, sha256: 'a'.repeat(64) }] };
fs.writeFileSync(catalog, JSON.stringify({ releases: [units, withCard, published('test-old')] }));
// test builds in test-firmware/, as python3 -m http.server lists them: a build
// folder with an air image and a note, a goggle image and an unversioned air image
const listing = (name, links) => {
  fs.writeFileSync(path.join(out, name), `<html><body><ul>${links.map((l) => `<li><a href="${l}">${l}</a></li>`).join('')}</ul></body></html>`);
  return path.join(out, name);
};
const build = '2026-11-06-fpvOS-abc1234', buildImg = 'fpvOS-abc1234-Ascent_H_Sky_18_21_10.img';
const testRoot = [`${build}/`, 'fpvOS-vrxpro-abc1234.img.xz', 'fpvOS-old-Ascent_H_Sky.img', '?C=N;O=D'];
const EXPORT_FIXTURES = ['fpvOS_20261214_143000.mp4', 'fpvOS_20261214_150000.mp4'].flatMap((f) => [f, `${f}.telemetry.jsonl`]);
const harness = await openBrowser({ root, out, extra: { 'firmware/catalog.json': catalog,
  ...Object.fromEntries(EXPORT_FIXTURES.map((f) => [`test/fixtures/export/${f}`, path.join(root, 'test/fixtures/export', f)])),
  'test/fixtures/export/sd-damaged.mp4': path.join(root, 'test/fixtures/export/sd-damaged.mp4'),
  'test/fixtures/export/fpvOS_20261214_170000.mp4': path.join(root, 'test/fixtures/export/fpvOS_20261214_170000.mp4'),
  'firmware/test-new/air.img': img, 'firmware/test-old/air.img': img,
  'test-firmware/': listing('test-root.html', testRoot), 'test-firmware/fpvOS-new-Ascent_H_Sky.img': img,
  [`test-firmware/${build}/`]: listing('test-build.html', [buildImg, 'notes.txt', '../']),
  [`test-firmware/${build}/${buildImg}`]: img, 'test-firmware/fpvOS-old-Ascent_H_Sky.img': img } });
const { cdp, evaluate: js, until, screenshot: shot, chooseFile, problems } = harness;
const base = `${harness.origin}/`;
let failures = [];
try {
  for (const name of PUBLIC_ASSETS) {
    const response = await fetch(`${base}${name}`);
    if (!response.ok) throw new Error(`Missing public asset: ${name}`);
    const data = Buffer.from(await response.arrayBuffer());
    if (name.startsWith('assets/p1-updater/browser-v1/')
      && !data.equals(fs.readFileSync(path.join(root, name)))) throw new Error('P1 recovery asset differs from the repository.');
  }
  for (const name of ['test/fake-serial.js', 'test/browser-harness.mjs', 'transports/node-serial.mjs', '.git/config']) {
    if ((await fetch(`${base}${name}`)).status !== 404) throw new Error(`Private asset served: ${name}`);
  }
  await cdp('Page.addScriptToEvaluateOnNewDocument', {
    // the Flasher's view of the Companion, unless the address names another
    source: `if (!location.hash) history.replaceState(null, '', location.pathname + location.search + '#flasher');\n`
      + `window.__fake = { regrant: !location.search.includes('regrant=0') };\n${fake}`,
  });
  // The stock-preparation gate (prepare-support.js) is OS-gated, and this check
  // may run on any host. Pin a Linux UA so the stock-detection scenarios test the
  // supported path deterministically; the gate itself is covered separately.
  const LINUX_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';
  await cdp('Emulation.setUserAgentOverride', { userAgent: LINUX_UA });
  // ONLY=exportView,unifiedRecording runs those scenarios alone
  const ONLY = { exportView, unifiedRecording, configuration, unitChoice, flowFileNotCarriedOver, oneQuestion, stockCardKept, galleryUnits };
  if (process.env.ONLY) {
    for (const n of process.env.ONLY.split(',')) {
      if (!ONLY[n]) throw new Error(`ONLY: no scenario ${n} (${Object.keys(ONLY).join(', ')})`);
      failures.push(...await ONLY[n]());
    }
  } else {
  await p1PreparationControls();
  failures.push(...await p1StockDetection());
  failures.push(...await flowFileNotCarriedOver());
  failures.push(...await steadyDigitalStockDetection());
  failures.push(...await preparationBlockedOffLinux(LINUX_UA));
  failures.push(...await p1AioStock(LINUX_UA));
  failures.push(...await scenario('kept', '?fw=17_5_3', { reselect: false }));
  failures.push(...await scenario('zip', '', { reselect: false, file: zip }));
  failures.push(...await scenario('xz', '', { reselect: false, file: xzFile }));
  failures.push(...await scenario('stock-18.21.17', '?fw=18_21_17', { reselect: false, sentAs: 'Ascent_H_Sky_18_21_17.img' }));
  failures.push(...await scenario('lost', '?regrant=0', { reselect: true }));
  failures.push(...await pickedPortBusy());
  failures.push(...await leftInUpdateMode('lite left in update mode', '?airMode=clean', 'Caddx Ascent Lite or Lite+'));
  failures.push(...await leftInUpdateMode('vrx left in update mode', '?device=vrx&airMode=clean', 'Caddx Ascent VRX'));
  failures.push(...await scenario('stock-to-fpvos', '?device=vrx&fw=18_21_10', { reselect: true, file:fwu, source:fwu, profile:'ascent-vrx', bootstrap:true }));
  failures.push(...await scenario('fpvos-update', '?device=fpvos', { reselect:false, file:fwu, source:fwu, profile:'fpvos-ar9311' }));
  failures.push(...await scenario('p1-update', '?device=p1&startupDelay=8000', { reselect:false, file:p1Fwu, source:p1Fwu, profile:'fpvos-p1-air' }));
  failures.push(...await scenario('p1-reselect', '?device=p1&regrant=0', { reselect:true, file:p1Fwu, source:p1Fwu, profile:'fpvos-p1-air' }));
  failures.push(...await rejectedProfile('p1-rejects-vrx', '?device=p1', fwu));
  failures.push(...await rejectedProfile('fpvos-vrx-rejects-p1', '?device=fpvos', p1Fwu));
  failures.push(...await rejectedProfile('vrx-rejects-air', '?device=vrx', img));
  failures.push(...await rejectedProfile('pro-rejects-air', '?device=pro', img));
  failures.push(...await rejectedProfile('vrx-rejects-untrusted-signature', '?device=vrx', syntheticVrx));
  failures.push(...await offlineArchive(syntheticBundle));
  failures.push(...await failedTransfer());
  failures.push(...await failedTransfer(true));
  if (process.env.VRX_IMG) {
    const vrx = path.resolve(process.env.VRX_IMG);
    const bundle = path.join(out, 'mixed-hardware.zip');
    fs.writeFileSync(bundle, storedZip([[path.basename(img), fs.readFileSync(img)], [path.basename(vrx), fs.readFileSync(vrx)]]));
    failures.push(...await scenario('vrx-mixed-zip', '?device=vrx', { reselect: false, file: bundle, source: vrx, profile: 'ascent-vrx' }));
    failures.push(...await scenario('vrx-lost', '?device=vrx&regrant=0', { reselect: true, file: vrx, source: vrx, profile: 'ascent-vrx' }));
    failures.push(...await unlockSelection(vrx, syntheticVrx));
    failures.push(...await scenario('vrx-unlock-downgrade', '?device=vrx&fw=18_21_10&enforceRollback=1', { reselect: false, file: vrx, source: vrx, profile: 'ascent-vrx', unlock: true }));
    failures.push(...await failedUnlock(vrx));
    failures.push(...await rejectedProfile('air-rejects-vrx', '', vrx));
    failures.push(...await caddxRestore(vrx));
  }
  failures.push(...await catalogInstall());
  failures.push(...await vrxProCard());
  failures.push(...await unitChoice());
  failures.push(...await oneQuestion());
  failures.push(...await stockCardKept());
  failures.push(...await unpluggedDuringDownload());
  failures.push(...await catalogInstallStillStock());
  failures.push(...await testBuilds());
  failures.push(...await deviceModes());
  failures.push(...await stockReturn());
  failures.push(...await syncTime());
  failures.push(...await vrxProTools());
  failures.push(...await configuration());
  failures.push(...await exportView());
  failures.push(...await galleryUnits());
  failures.push(...await unifiedRecording());
  failures.push(...await p1OnFpvos());
  failures.push(...await looks());
  }
} catch (e) {
  failures.push(e.message);
}
failures.push(...problems);
console.log(`screenshots: ${out}`);
console.log(failures.length ? `FAIL\n  ${failures.join('\n  ')}` : 'PASS');
// in GitHub Actions, each failure as an annotation on the run
if (process.env.GITHUB_ACTIONS) for (const f of failures) console.log(`::error title=browser-check::${String(f).replace(/%/g, '%25').replace(/\r?\n/g, '%0A')}`);
await harness.close();
process.exit(failures.length ? 1 : 0);

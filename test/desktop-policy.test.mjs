// The desktop app's bounds (desktop/src/policy.rs, its capability) against
// what this page asks of it: a unit the page knows and the app refuses would
// only show in the app ("not a unit this app opens"), a release later.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PROFILES, CONNECT_FILTERS } from '../devices/index.js';
import { P1_STOCK_USB, STEADYDIGITAL_STOCK_USB } from '../transports/p1-hid.js';
import { BOOTSTRAP_USB } from '../stages/ar9311-bootstrap.js';
import { P1_SSH_BOARDS, P1_STOCK_NET_USB } from '../stages/p1-ssh-bootstrap.js';
import { STOCK_USB, SECRET } from '../recipes/p1-aio-recipe.js';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const policy = read('../desktop/src/policy.rs');
const hex4 = (n) => n.toString(16).padStart(4, '0');
// the (vendor, product, what) rows of a `pub const NAME: &[(u16, u16, &str)]`
function ids(name) {
  const body = new RegExp(`pub const ${name}: &\\[\\(u16, u16, &str\\)\\] = &\\[([\\s\\S]*?)\\n\\];`).exec(policy)?.[1];
  assert.ok(body, `policy.rs has no ${name}`);
  return [...body.matchAll(/\(0x([0-9a-f]{4}), 0x([0-9a-f]{4}),/g)].map((m) => `${m[1]}:${m[2]}`);
}

test('every serial port the page opens is one the app opens', () => {
  const app = ids('SERIAL');
  const page = [...PROFILES.flatMap((p) => p.meta.usb), ...CONNECT_FILTERS, P1_STOCK_USB, STEADYDIGITAL_STOCK_USB, ...BOOTSTRAP_USB,
    { usbVendorId: 0x1d75, usbProductId: 0x0101 }]   // stages/fpvos.js: the Ascent VRX back on stock
    .map((u) => `${hex4(u.usbVendorId)}:${hex4(u.usbProductId)}`);
  assert.ok(page.length >= 8);
  for (const id of new Set(page)) assert.ok(app.includes(id), `the page opens ${id}; desktop/src/policy.rs SERIAL does not list it`);
  // and nothing the page has no use for: the U-Boot loader is `usb`'s, not a serial port
  for (const id of app) assert.ok(page.includes(id), `policy.rs SERIAL lists ${id}, which no profile uses`);
  assert.ok(!app.includes('1d6b:0100'));
});

test('the stock passwords: named by the page only where the app sends them', () => {
  const row = new RegExp(`SecretUse \\{ name: "${SECRET}", usb: \\(0x([0-9a-f]{4}), 0x([0-9a-f]{4})\\), remotes: &\\[([^\\]]*(?:\\], \\[[^\\]]*)*)\\]\\], port: (\\d+), user: "(\\w+)" \\}`).exec(policy);
  assert.ok(row, `policy.rs has no bounds for ${SECRET}`);
  const usb = `${row[1]}:${row[2]}`, remotes = [...row[3].matchAll(/(\d+), (\d+), (\d+), (\d+)/g)].map((m) => m.slice(1).join('.'));
  assert.equal(Number(row[4]), 22);
  assert.equal(row[5], 'root');
  for (const u of [P1_STOCK_NET_USB, STOCK_USB]) assert.equal(`${hex4(u.vendorId)}:${hex4(u.productId)}`, usb);
  assert.ok(ids('NET').includes(usb));
  // every address the page tries a stock unit at (the P1 AIO's are the same two, recipes/p1-aio-recipe.js)
  const tried = Object.values(P1_SSH_BOARDS).flatMap((b) => b.remotes.map((r) => r.join('.')));
  assert.ok(tried.length >= 2);
  for (const r of tried) assert.ok(remotes.includes(r), `the page tries stock at ${r}; policy.rs does not send the passwords there`);
  const aio = read('../recipes/p1-aio-recipe.js');
  for (const m of aio.matchAll(/\[192, 168, 3, (\d+)\]/g)) if (m[1] !== '50') assert.ok(remotes.includes(`192.168.3.${m[1]}`), `the AIO recipe tries 192.168.3.${m[1]}`);
  // never fpvOS's own address on the computer's network
  assert.ok(!remotes.includes('192.168.2.1'));
});

test('the app\'s commands: the site, and no page on this computer by default', () => {
  const urls = JSON.parse(read('../desktop/capabilities/default.json')).remote.urls;
  assert.deepEqual(urls, ['https://gehee.github.io/*']);
});

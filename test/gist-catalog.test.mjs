// A test catalog from a gist (gist-catalog.js): which ids and addresses name
// a gist, what a gist's catalog.json may offer, GitHub's API mocked (no
// network here), the download checks, and tools/make-gist-catalog.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from '../checksum.js';
import { airImage } from './fixtures.mjs';
import { P1_GND_UNITS } from '../devices/fpvos-p1-gnd.js';
import { parseGistRef, chosenGist, remember, gistCatalog, readGist, verifyDownload, testWarning, REMEMBER_KEY } from '../gist-catalog.js';

const ID = 'aa5a315d61ae9438b18d';
const ID32 = '090332ace9401a4c851fda9fb496fafa';
const REV = 'dd4745fb46c2e58cb7f7b085b6c9c5c1a6b7464b';
const md5 = (b) => createHash('md5').update(b).digest('hex');
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

test('a gist id, or any of its addresses, names the gist', () => {
  const at = (id, revision = null) => ({ id, revision });
  assert.deepEqual(parseGistRef(ID), at(ID));
  assert.deepEqual(parseGistRef(` ${ID32.toUpperCase()} `), at(ID32));
  assert.deepEqual(parseGistRef(`${ID}/${REV}`), at(ID, REV));
  assert.deepEqual(parseGistRef(`https://gist.github.com/gehee/${ID32}`), at(ID32));
  assert.deepEqual(parseGistRef(`https://gist.github.com/gehee/${ID32}/`), at(ID32));
  assert.deepEqual(parseGistRef(`https://gist.github.com/gehee/${ID32}/${REV}`), at(ID32, REV));
  assert.deepEqual(parseGistRef(`https://gist.github.com/gehee/${ID32}#file-catalog-json`), at(ID32));
  assert.deepEqual(parseGistRef(`https://gist.github.com/${ID}`), at(ID));
  assert.deepEqual(parseGistRef(`https://api.github.com/gists/${ID}/${REV}`), at(ID, REV));
  // a raw address's hash may be a blob's: the gist's latest
  assert.deepEqual(parseGistRef(`https://gist.githubusercontent.com/gehee/${ID32}/raw/${REV}/catalog.json`), at(ID32));
  assert.deepEqual(parseGistRef(`https://gist.githubusercontent.com/gehee/${ID32}/raw/catalog.json`), at(ID32));
  assert.deepEqual(parseGistRef('1234567'), at('1234567'));   // the old numeric ids
  for (const bad of ['', '  ', 'nope', 'zz5a315d61ae9438b18d', `${ID}/main`, `${ID}/${REV}/x`, 'https://github.com/gehee/fpvOS',
    `https://example.com/gehee/${ID}`, `https://gist.github.com/gehee`, 'javascript:alert(1)', null, undefined]) {
    assert.equal(parseGistRef(bad), null, String(bad));
  }
});

function storage(values = {}) {
  const m = new Map(Object.entries(values));
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m };
}

test('the address chooses the gist, else what this browser was asked to remember', () => {
  const kept = storage({ [REMEMBER_KEY]: ID32 });
  assert.equal(chosenGist('', storage()), null);
  assert.deepEqual(chosenGist(`?gist=${ID}`, kept), { ref: { id: ID, revision: null }, remembered: false, given: ID });
  assert.deepEqual(chosenGist('?dev', kept), { ref: { id: ID32, revision: null }, remembered: true, given: ID32 });
  // a ?gist= that is no gist is said, not ignored for the remembered one
  assert.deepEqual(chosenGist('?gist=oops', kept), { ref: null, remembered: false, given: 'oops' });
  assert.equal(chosenGist('?gist=', storage()), null);
  // the address naming the remembered gist: said to be remembered too
  assert.equal(chosenGist(`?gist=https://gist.github.com/x/${ID32}`, kept).remembered, true);
  const s = storage();
  remember(s, { id: ID, revision: REV });
  assert.equal(s.getItem(REMEMBER_KEY), `${ID}/${REV}`);
  remember(s, null);
  assert.equal(s.getItem(REMEMBER_KEY), null);
  // storage refused (a locked-down profile): nothing remembered, nothing thrown
  const refusing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  assert.equal(chosenGist('', refusing), null);
  remember(refusing, { id: ID, revision: null });
});

// a gist as the API lists it: { name: bytes }, every file at a raw_url of its blob
const raw = (name) => `https://gist.githubusercontent.com/gehee/${ID}/raw/${sha256(name).slice(0, 40)}/${name}`;
function apiGist(files, { truncated = new Set(), extra = {} } = {}) {
  return {
    id: ID, html_url: `https://gist.github.com/gehee/${ID}`, description: 'fpvOS test images', updated_at: '2026-12-14T10:00:00Z',
    owner: { login: 'gehee' }, history: [{ version: REV }], truncated: false, ...extra,
    files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, {
      filename: name, raw_url: raw(name), size: bytes.length, truncated: truncated.has(name) || bytes.length > 1000,
      content: truncated.has(name) || bytes.length > 1000 ? '' : bytes.toString('utf8'),
    }])),
  };
}
const air = Buffer.from(airImage());
const airEntry = (over = {}) => ({ devices: ['ascent-air'], file: 'Ascent_H_Sky_18_21_10.img', name: 'Ascent_H_Sky_18_21_10.img',
  size: air.length, md5: md5(air), sha256: sha256(air), ...over });

test('a gist\'s catalog: its files by name, at their raw addresses, sizes as listed', () => {
  const gist = apiGist({ 'Ascent_H_Sky_18_21_10.img': air });
  const { releases, problems } = gistCatalog(gist, { releases: [{ release: '2026.12.test1', images: [airEntry()] }] });
  assert.deepEqual(problems, []);
  assert.deepEqual(releases, [{ release: '2026.12.test1', images: [{ ...airEntry(), file: raw('Ascent_H_Sky_18_21_10.img'), test: { gist: ID, owner: null } }] }]);
  // an https address of the catalog's own (a host that allows CORS) stays
  const own = 'https://raw.githubusercontent.com/gehee/builds/main/air.img';
  assert.equal(gistCatalog(gist, { releases: [{ release: 'r', images: [airEntry({ file: own })] }] }).releases[0].images[0].file, own);
});

test('a gist\'s catalog offers only what a published one can', () => {
  const gist = apiGist({ 'Ascent_H_Sky_18_21_10.img': air });
  const offered = (image) => gistCatalog(gist, { releases: [{ release: 'r', images: [image] }] });
  const refused = (image, why) => {
    const { releases, problems } = offered(image);
    assert.deepEqual(releases, [], JSON.stringify(image));
    assert.match(problems.join(' '), why);
  };
  refused(airEntry({ devices: ['some-other-board'] }), /no device "some-other-board"/);
  refused(airEntry({ md5: undefined }), /no MD5/);
  refused(airEntry({ md5: 'abc' }), /no MD5/);
  refused(airEntry({ sha256: 'xyz' }), /sha256 is not one/);
  refused(airEntry({ size: 0 }), /no size/);
  refused(airEntry({ size: air.length + 1 }), /bytes in the gist, but catalog.json says/);   // a stale catalog
  refused(airEntry({ name: '../etc/passwd' }), /no valid file name/);
  refused(airEntry({ file: 'missing.img' }), /not a file of this gist/);
  refused(airEntry({ file: 'http://example.com/air.img' }), /not an https address/);
  refused(airEntry({ file: 'https://github.com/gehee/fpvOS/releases/download/2026.12.beta1/air.img' }), /GitHub release asset.*Add the file to the gist/);
  refused(airEntry({ file: 'https://release-assets.githubusercontent.com/github-production-release-asset/1/2' }), /release asset/);
  // a device the page knows stays, one it does not is said
  const mixed = offered(airEntry({ devices: ['ascent-air', 'nope'] }));
  assert.deepEqual(mixed.releases[0].images[0].devices, ['ascent-air']);
  assert.match(mixed.problems[0], /no device "nope"/);
  // no redirect to another catalog, no cards, no catalog at all
  assert.match(gistCatalog(gist, { catalog: 'https://example.com/catalog.json' }).problems[0], /points at another catalog/);
  assert.match(gistCatalog(gist, []).problems[0], /not a catalog/);
  assert.match(gistCatalog(gist, { releases: [{ release: 'bad name', images: [airEntry()] }] }).problems[0], /without a valid name/);
  const card = gistCatalog(gist, { releases: [{ release: 'r', images: [airEntry()], cards: [{ device: 'fpvos-vrx-pro', file: 'x', name: 'x', size: 1, sha256: 'a'.repeat(64) }] }] });
  assert.equal(card.releases[0].cards, undefined);
  assert.match(card.problems[0], /SD card images are not linked/);
});

// GitHub, mocked: answers by URL, records what was asked
function mockFetch(routes) {
  const asked = [];
  const fetch = async (url) => {
    asked.push(String(url));
    const r = routes[String(url)];
    if (!r) return new Response('not found', { status: 404 });
    if (r instanceof Error) throw r;
    const { status = 200, body, headers = {} } = typeof r === 'function' ? r() : r;
    return new Response(typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body), { status, headers });
  };
  return { fetch, asked };
}

test('readGist: the API\'s listing, and catalog.json inline or from its raw address when cut', async () => {
  const catalog = { releases: [{ release: '2026.12.test1', images: [airEntry()] }] };
  const text = JSON.stringify(catalog);
  const gist = apiGist({ 'catalog.json': Buffer.from(text), 'Ascent_H_Sky_18_21_10.img': air });
  const m = mockFetch({ [`https://api.github.com/gists/${ID}`]: { body: gist } });
  const info = await readGist({ id: ID, revision: null }, { fetch: m.fetch });
  assert.deepEqual(m.asked, [`https://api.github.com/gists/${ID}`]);   // nothing downloaded yet
  assert.equal(info.owner, 'gehee');
  assert.equal(info.revision, REV);
  assert.equal(info.pinned, false);
  assert.equal(info.description, 'fpvOS test images');
  assert.deepEqual(info.problems, []);
  assert.deepEqual(info.releases[0].images[0].test, { gist: ID, owner: 'gehee' });
  assert.equal(info.releases[0].images[0].file, raw('Ascent_H_Sky_18_21_10.img'));

  // over about 1 MB the API cuts the content: it is read from raw_url
  const cut = apiGist({ 'catalog.json': Buffer.from(text), 'Ascent_H_Sky_18_21_10.img': air }, { truncated: new Set(['catalog.json']) });
  const m2 = mockFetch({ [`https://api.github.com/gists/${ID}/${REV}`]: { body: cut }, [raw('catalog.json')]: { body: text } });
  const pinned = await readGist({ id: ID, revision: REV }, { fetch: m2.fetch });
  assert.deepEqual(m2.asked, [`https://api.github.com/gists/${ID}/${REV}`, raw('catalog.json')]);
  assert.equal(pinned.pinned, true);
  assert.equal(pinned.releases.length, 1);
});

test('readGist: what goes wrong is said in a sentence', async () => {
  const ref = { id: ID, revision: null };
  const url = `https://api.github.com/gists/${ID}`;
  const fails = async (routes, why) => assert.rejects(readGist(ref, { fetch: mockFetch(routes).fetch }), why);
  await fails({}, /no public gist/);
  await fails({ [url]: new TypeError('Failed to fetch') }, /GitHub could not be reached/);
  await fails({ [url]: { status: 403, body: { message: 'API rate limit exceeded' }, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1797309824' } } },
    /60 gist reads an hour.*Try again after/);
  await fails({ [url]: { status: 500, body: {} } }, /GitHub answered 500/);
  await fails({ [url]: { body: apiGist({ 'README.md': Buffer.from('hi') }) } }, /has no catalog.json.*make-gist-catalog/);
  await fails({ [url]: { body: apiGist({ 'catalog.json': Buffer.from('{oops') }) } }, /not valid JSON/);
  const cut = apiGist({ 'catalog.json': Buffer.from('{}') }, { truncated: new Set(['catalog.json']) });
  await fails({ [url]: { body: cut } }, /could not be downloaded \(GitHub answered 404\)/);
  // nothing installable: refused with every reason
  const onlyAssets = { releases: [{ release: 'r', images: [airEntry({ file: 'https://github.com/gehee/fpvOS/releases/download/r/air.img' })] }] };
  await fails({ [url]: { body: apiGist({ 'catalog.json': Buffer.from(JSON.stringify(onlyAssets)) }) } }, /lists nothing this page can install.*release asset/);
});

test('a download is checked against its catalog: cut short, wrong size, wrong SHA-256', async () => {
  const bytes = new Uint8Array(air);
  await verifyDownload(bytes, { size: bytes.length, sha256: sha256(air) });
  await verifyDownload(bytes, { size: bytes.length });   // a published catalog lists no sha256
  await assert.rejects(verifyDownload(bytes.subarray(0, 100), { size: bytes.length }), /stopped short: 100 of/);
  await assert.rejects(verifyDownload(new Uint8Array([...bytes, 0]), { size: bytes.length }), /not the \d+ its catalog lists/);
  const changed = Uint8Array.from(bytes);
  changed[changed.length - 1] ^= 1;
  await assert.rejects(verifyDownload(changed, { size: bytes.length, sha256: sha256(air) }), /not the one its catalog lists \(SHA-256/);
  await assert.rejects(verifyDownload(bytes, { sha256: sha256(air) }, null), /cannot check the image's SHA-256/);
});

test('the warning before a test image names the gist and its owner', () => {
  assert.match(testWarning({ test: { gist: ID, owner: 'gehee' } }), new RegExp(`gehee's gist ${ID}, not an fpvOS release`));
});

// a P1 ground unit's bundle, its unit named by its device tree (as catalog-units.test.mjs)
function p1GndBundle(compatible, release) {
  const tree = Buffer.concat([Buffer.from('\xd0\x0d\xfe\xed', 'latin1'), Buffer.from(`${compatible}\0artosyn,proxima-9311\0`)]);
  const payloads = [Buffer.from('kernel'), tree, Buffer.from('root')];
  const h = Buffer.alloc(512);
  h.write('FPVOSUP1');
  [1, 1345406788, 512 + payloads.reduce((n, p) => n + p.length, 0), payloads.length].forEach((n, i) => h.writeUInt32LE(n, 8 + i * 4));
  h.write(release, 24);
  payloads.forEach((p, i) => {
    const o = 96 + 104 * i;
    h.write(['kernel.img', 'p1-gnd.dtb', 'rootfs.squashfs'][i], o);
    h.writeUInt32LE(p.length, o + 32); h.write(sha256(p), o + 36);
  });
  h.writeUInt32LE(crc32(h), 508);
  return Buffer.concat([h, ...payloads]);
}

test('make-gist-catalog: the Pages format, named as gist files, read back by the page', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gist-catalog-'));
  const tool = fileURLToPath(new URL('../tools/make-gist-catalog.mjs', import.meta.url));
  const release = '2026.12.beta2+g1234567';
  const files = Object.fromEntries(P1_GND_UNITS.map((u) => [`fpvos-${u.id}-${release.replace('+', '-')}.fwu`, p1GndBundle(u.compatible, release)]));
  for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), bytes);
  const out = path.join(dir, 'gist');
  const run = (...args) => execFileSync(process.execPath, [tool, '--out', out, ...args], { cwd: dir, stdio: 'pipe', encoding: 'utf8' });
  const said = run(...Object.keys(files));
  assert.match(said, /Nothing was published/);
  assert.match(said, /gh gist create/);
  const catalog = JSON.parse(fs.readFileSync(path.join(out, 'catalog.json'), 'utf8'));
  // the release is the version the bundles carry; one image per unit, by its gist file name
  assert.deepEqual(catalog.releases.map((r) => r.release), [release]);
  assert.deepEqual(catalog.releases[0].images, P1_GND_UNITS.map((u) => {
    const name = `fpvos-${u.id}-${release.replace('+', '-')}.fwu`, bytes = files[name];
    return { devices: ['fpvos-p1-gnd'], unit: u.id, unitName: u.name, file: name, name: 'fpvos.fwu', size: bytes.length, md5: md5(bytes), sha256: sha256(bytes) };
  }));
  // what the page makes of it, from a gist holding these files
  const gist = apiGist({ 'catalog.json': Buffer.from(JSON.stringify(catalog)), ...files });
  const read = gistCatalog(gist, catalog);
  assert.deepEqual(read.problems, []);
  assert.deepEqual(read.releases[0].images.map((i) => [i.unit, i.file]), P1_GND_UNITS.map((u) => [u.id, raw(`fpvos-${u.id}-${release.replace('+', '-')}.fwu`)]));

  // a second release goes first, the first stays
  fs.writeFileSync(path.join(dir, 'Ascent_H_Sky_18_21_10.img'), air);
  run('--release', 'air-test', 'Ascent_H_Sky_18_21_10.img');
  const two = JSON.parse(fs.readFileSync(path.join(out, 'catalog.json'), 'utf8'));
  assert.deepEqual(two.releases.map((r) => r.release), ['air-test', release]);
  assert.deepEqual(two.releases[0].images, [airEntry()]);

  // refused: no one version to name it by, a file the page does not flash, two images for one unit
  const fails = (args, why) => assert.throws(() => run(...args), (e) => why.test(String(e.stderr)));
  const [first] = Object.keys(files);
  fails(['Ascent_H_Sky_18_21_10.img', first], /several versions \(18\.21\.10, 2026.*name the release with --release/);
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'hello');
  fails(['--release', 'x', 'notes.txt'], /not a firmware image/);
  fs.copyFileSync(path.join(dir, first), path.join(dir, 'again.fwu'));
  fails([first, 'again.fwu'], /a second image for fpvos-p1-gnd/);
});

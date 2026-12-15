// companion/<release>.json, the file the Flasher Companion reads to find its
// page and catalog (tools/companion-pages.mjs, run by pages.yml).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plan, write } from '../tools/companion-pages.mjs';
import { RECOVERY_APP_RELEASE } from '../prepare-support.js';

const BASE = 'https://gehee.github.io/fpvOS_flasher/';

function site() {
  const dir = mkdtempSync(join(tmpdir(), 'companion-pages-'));
  const put = (page, catalog) => {
    mkdirSync(join(dir, page, 'firmware'), { recursive: true });
    writeFileSync(join(dir, page, 'firmware', 'catalog.json'), JSON.stringify(catalog));
  };
  put('.', { releases: [{ release: 'live', images: [] }] });
  put('preview1', { catalog: 'https://gist.githubusercontent.com/gehee/x/raw/catalog.json' });
  put('preview', { releases: [{ release: 'rc', images: [{ file: 'rc/a.fwu' }] }] });
  return dir;
}
const read = (dir, release) => JSON.parse(readFileSync(join(dir, 'companion', `${release}.json`), 'utf8'));

test("each page's release gets that page's catalog with the page", () => {
  const dir = site();
  write(dir, BASE, [
    { dir: '.', release: 'flasher-companion-v0.1.1', how: 'latest' },
    { dir: 'preview1', release: 'flasher-companion-v0.1.2-preview1', how: 'named' },
    { dir: 'preview', release: 'flasher-companion-v0.2.0-alpha1', how: 'named' },
  ]);
  assert.deepEqual(read(dir, 'flasher-companion-v0.1.1'), { page: BASE, releases: [{ release: 'live', images: [] }] });
  assert.deepEqual(read(dir, 'flasher-companion-v0.1.2-preview1'), {
    page: `${BASE}preview1/`,
    catalog: 'https://gist.githubusercontent.com/gehee/x/raw/catalog.json',
  });
  assert.equal(read(dir, 'flasher-companion-v0.2.0-alpha1').page, `${BASE}preview/`);
});

test("a page that names the latest release takes it from the live page", () => {
  const dir = site();
  write(dir, BASE, [
    { dir: '.', release: 'flasher-companion-v0.1.2', how: 'latest' },
    { dir: 'preview1', release: 'flasher-companion-v0.1.2', how: 'named' },
  ]);
  assert.equal(read(dir, 'flasher-companion-v0.1.2').page, `${BASE}preview1/`);
  // the other order too
  const dir2 = site();
  write(dir2, BASE, [
    { dir: 'preview1', release: 'flasher-companion-v0.1.2', how: 'named' },
    { dir: '.', release: 'flasher-companion-v0.1.2', how: 'latest' },
  ]);
  assert.equal(read(dir2, 'flasher-companion-v0.1.2').page, `${BASE}preview1/`);
});

test('a release two pages name stops the deploy', () => {
  assert.throws(
    () => plan(BASE, [
      { dir: 'preview', release: 'flasher-companion-v0.1.2', how: 'named' },
      { dir: 'preview1', release: 'flasher-companion-v0.1.2', how: 'named' },
    ]),
    /named by two pages/,
  );
});

test('no release, no file; odd names refused', () => {
  const dir = site();
  assert.deepEqual(write(dir, BASE, [{ dir: 'preview', release: '', how: 'named' }]), []);
  assert.equal(existsSync(join(dir, 'companion')), false);
  for (const release of ['../x', 'flasher-companion-v1/../../x', 'other-v1', 'flasher-companion-v']) {
    assert.throws(() => plan(BASE, [{ dir: 'preview', release, how: 'named' }]), /bad Companion release/, release);
  }
  assert.throws(() => plan(BASE, [{ dir: '../x', release: 'flasher-companion-v1', how: 'named' }]), /bad page folder/);
});

test("this commit's release is one the tool takes, or the fpvOS Companion app's, which the workflow skips", () => {
  if (/^desktop-v/.test(RECOVERY_APP_RELEASE)) {
    // pages.yml's named() passes on flasher-companion-v* names only
    assert.throws(() => plan(BASE, [{ dir: 'preview1', release: RECOVERY_APP_RELEASE, how: 'named' }]), /bad Companion release/);
  } else if (RECOVERY_APP_RELEASE) {
    assert.equal(plan(BASE, [{ dir: 'preview1', release: RECOVERY_APP_RELEASE, how: 'named' }]).length, 1);
  }
});

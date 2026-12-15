#!/usr/bin/env node
// Writes companion/<release>.json into the built site for each page's Flasher
// Companion release: that page's firmware/catalog.json with the page added,
//   {"page": "https://gehee.github.io/fpvOS_companion/preview1/", ...the catalog}
// The app reads its own release's file at start (the Companion's src/page.rs):
// it takes its firmware from that catalog and sends the unit back to that page.
// So the page that names a release owns that build, and moving a page's tag to
// a commit naming another release moves the app with no new build.
//
//   node tools/companion-pages.mjs SITE_DIR BASE_URL ENTRY...
// ENTRY is DIR:RELEASE:HOW, DIR the page's folder in SITE_DIR ('.' for the
// live page), RELEASE its Companion release tag (empty: none), HOW 'named'
// (the commit's RECOVERY_APP_RELEASE) or 'latest' (the live page, which names
// none and links the latest release). A release named by two pages is an
// error: the app can belong to one page only. A page's name beats the live
// page's 'latest'.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const RELEASE = /^flasher-companion-v[0-9A-Za-z][0-9A-Za-z.+-]*$/;
const DIR = /^(\.|[a-z0-9]+)$/;

export function plan(base, entries) {
  if (!/^https:\/\/.+\/$/.test(base)) throw new Error(`bad base URL ${base}`);
  const owner = new Map();
  for (const e of entries) {
    if (!e.release) continue;
    if (!RELEASE.test(e.release)) throw new Error(`bad Companion release ${JSON.stringify(e.release)} for ${e.dir}`);
    if (!DIR.test(e.dir)) throw new Error(`bad page folder ${e.dir}`);
    if (e.how !== 'named' && e.how !== 'latest') throw new Error(`bad entry kind ${e.how}`);
    const page = e.dir === '.' ? base : `${base}${e.dir}/`;
    const had = owner.get(e.release);
    if (!had || (had.how === 'latest' && e.how === 'named')) {
      owner.set(e.release, { ...e, page });
    } else if (e.how === 'named' && had.how === 'named') {
      throw new Error(`${e.release} is named by two pages, ${had.page} and ${page}: the app can follow one`);
    }
  }
  return [...owner.values()];
}

export function write(site, base, entries) {
  const out = [];
  for (const o of plan(base, entries)) {
    const catalog = join(site, o.dir, 'firmware', 'catalog.json');
    if (!existsSync(catalog)) {
      out.push(`${o.release}: ${o.page} has no firmware/catalog.json, no file`);
      continue;
    }
    const c = JSON.parse(readFileSync(catalog, 'utf8'));
    if (c === null || typeof c !== 'object' || Array.isArray(c)) throw new Error(`${catalog} is not a catalog`);
    delete c.page;
    mkdirSync(join(site, 'companion'), { recursive: true });
    writeFileSync(join(site, 'companion', `${o.release}.json`), JSON.stringify({ page: o.page, ...c }));
    out.push(`${o.release}: ${o.page} (${o.how})`);
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [site, base, ...args] = process.argv.slice(2);
  const entries = args.map((a) => {
    const [dir, release, how] = a.split(':');
    return { dir, release, how };
  });
  for (const line of write(site, base, entries)) console.log(line);
}

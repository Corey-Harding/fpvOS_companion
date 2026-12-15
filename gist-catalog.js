// A test catalog from a public GitHub gist: firmware to try, or to hand to
// testers, before any release or Pages deploy. The Flasher reads it in place
// of firmware/catalog.json when the address says ?gist=<id or gist URL> (a
// choice remembered on this browser before is used too, until its banner's
// button drops it).
//
// The gist holds catalog.json, in the Pages catalog's format
// (tools/make-catalog.mjs, tools/make-gist-catalog.mjs), and usually the
// images it lists. Read once, from GitHub's gist API (no sign-in, CORS for
// any page, 60 reads an hour per network): https://api.github.com/gists/<id>.
// The API cuts a file's content past about 1 MB (an image's always), so every
// file is taken from its raw_url: gist.githubusercontent.com, which serves a
// 20 MB .fwu whole with access-control-allow-origin: *, at the blob of that
// revision (the address never changes under the page).
//
// An image's file is the name of a file of the gist, or an https URL of its
// own on a host that allows CORS. GitHub release assets do not
// (github.com's redirect and release-assets.githubusercontent.com send no
// CORS header): neither a browser nor the desktop app's page can read them,
// so the catalog is refused there rather than failing at Install.
//
// What the gist can offer is what a published catalog can: images for this
// page's own device profiles, each with its size and MD5 (and, from
// make-gist-catalog, its SHA-256), checked once downloaded and again by the
// page's own image checks before anything is flashed. Nothing here is
// trusted for more than a published catalog is; the page warns before
// installing from it.
import { PROFILES } from './devices/index.js';

export const GIST_API = 'https://api.github.com/gists/';
// where the choice is remembered, only when asked to
export const REMEMBER_KEY = 'fpvos-test-gist';

const ID = /^(?:[0-9a-f]{20,32}|\d{1,12})$/i;
const REVISION = /^[0-9a-f]{40}$/i;
const KNOWN = new Set(PROFILES.map((p) => p.meta.id));

// A gist id, or a gist's address, to { id, revision } (revision: a 40-hex
// version of the gist, or null for its latest), or null when it is neither:
//   0123456789abcdef0123, <id>/<revision>
//   https://gist.github.com/<owner>/<id>[/<revision>]
//   https://gist.githubusercontent.com/<owner>/<id>/raw/[<hash>/]<file> (its latest)
//   https://api.github.com/gists/<id>[/<revision>]
export function parseGistRef(input) {
  const text = String(input ?? '').trim().replace(/[#?].*$/, '').replace(/\/+$/, '');
  if (!text) return null;
  let parts;
  if (/^https?:\/\//i.test(text)) {
    let url;
    try { url = new URL(text); } catch { return null; }
    const path = url.pathname.split('/').filter(Boolean);
    if (url.hostname === 'gist.github.com') parts = path.length >= 2 && ID.test(path[1]) ? path.slice(1, 3) : path.slice(0, 2);
    // a raw address's hash may be a file's blob, not a revision: the latest
    else if (url.hostname === 'gist.githubusercontent.com') parts = path[2] === 'raw' ? [path[1]] : null;
    else if (url.hostname === 'api.github.com' && path[0] === 'gists') parts = path.slice(1, 3);
    else return null;
  } else {
    parts = text.split('/');
    if (parts.length > 2) return null;
  }
  const [id, revision = null] = parts ?? [];
  if (!ID.test(id ?? '')) return null;
  if (revision != null && !REVISION.test(revision)) return null;
  return { id: id.toLowerCase(), revision: revision?.toLowerCase() ?? null };
}

export const refText = (ref) => (ref.revision ? `${ref.id}/${ref.revision}` : ref.id);

// The gist to read: the address's ?gist=, else the one this browser was asked
// to remember. { ref, remembered, given } or null; given is the raw value of a
// ?gist= that is not a gist (shown as an error, never ignored silently).
export function chosenGist(search, storage) {
  let kept = null;
  try { kept = storage?.getItem(REMEMBER_KEY) ?? null; } catch { /* storage refused */ }
  const keptRef = kept ? parseGistRef(kept) : null;
  const asked = new URLSearchParams(search).get('gist');
  if (asked != null && asked.trim()) {
    const ref = parseGistRef(asked);
    return { ref, remembered: !!ref && !!keptRef && refText(ref) === refText(keptRef), given: asked };
  }
  return keptRef ? { ref: keptRef, remembered: true, given: kept } : null;
}

export function remember(storage, ref) {
  try {
    if (ref) storage?.setItem(REMEMBER_KEY, refText(ref));
    else storage?.removeItem(REMEMBER_KEY);
  } catch { /* storage refused: the address still says it */ }
}

class GistError extends Error {}

// Reads the gist and its catalog: { id, revision, owner, description, updated,
// htmlUrl, apiUrl, releases, problems }. releases as the page's catalog holds
// them, every file an absolute URL, every image marked test: { gist, owner };
// problems: what was left out, and why. Throws a GistError with a sentence
// for the page when there is no catalog to show.
export async function readGist(ref, { fetch = globalThis.fetch, api = GIST_API } = {}) {
  const apiUrl = `${api}${refText(ref)}`;
  let r;
  try {
    r = await fetch(apiUrl, { headers: { accept: 'application/vnd.github+json' }, cache: 'no-cache' });
  } catch (e) {
    throw new GistError(`GitHub could not be reached (${e.message}). Check the internet connection.`);
  }
  if (r.status === 404) throw new GistError(`There is no public gist ${refText(ref)}${ref.revision ? ' at that revision' : ''}.`);
  if ((r.status === 403 || r.status === 429) && r.headers.get('x-ratelimit-remaining') === '0') {
    const reset = Number(r.headers.get('x-ratelimit-reset'));
    const at = reset ? ` after ${new Date(reset * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ' in an hour';
    throw new GistError(`GitHub allows 60 gist reads an hour from this network without signing in, and they are used up. Try again${at}.`);
  }
  if (!r.ok) throw new GistError(`GitHub answered ${r.status} for gist ${refText(ref)}.`);
  const gist = await r.json();
  const file = gist?.files?.['catalog.json'];
  if (!file) {
    throw new GistError(`Gist ${refText(ref)} has no catalog.json${gist?.truncated ? ' among the files GitHub lists (over 300 files: it lists the first ones only)' : ''}. `
      + 'Make one with tools/make-gist-catalog.mjs.');
  }
  let text = file.truncated || typeof file.content !== 'string' ? null : file.content;
  if (text == null) {
    const raw = await fetch(file.raw_url, { cache: 'no-cache' }).catch((e) => { throw new GistError(`catalog.json could not be downloaded (${e.message}).`); });
    if (!raw.ok) throw new GistError(`catalog.json could not be downloaded (GitHub answered ${raw.status}).`);
    text = await raw.text();
  }
  let catalog;
  try { catalog = JSON.parse(text); } catch (e) { throw new GistError(`The gist's catalog.json is not valid JSON (${e.message}).`); }
  const owner = gist.owner?.login ?? null;
  const out = gistCatalog(gist, catalog, { test: { gist: gist.id ?? ref.id, owner } });
  if (!out.releases.length) throw new GistError(`The gist's catalog.json lists nothing this page can install: ${out.problems.join(' ') || 'no release'}`);
  return {
    id: gist.id ?? ref.id, revision: ref.revision ?? gist.history?.[0]?.version ?? null, pinned: !!ref.revision, owner,
    description: gist.description || '', updated: gist.updated_at ?? null, htmlUrl: gist.html_url ?? `https://gist.github.com/${ref.id}`,
    apiUrl, ...out,
  };
}

const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const RELEASE_ASSET = /^https:\/\/(github\.com\/[^/]+\/[^/]+\/releases\/download\/|(objects|release-assets)\.githubusercontent\.com\/)/;

// The gist's files ({ name: { raw_url, size } }) and its catalog.json to the
// releases this page can offer, with each file resolved: pure, for tests.
export function gistCatalog(gist, catalog, { test = { gist: gist?.id ?? null, owner: null } } = {}) {
  const problems = [];
  const files = gist?.files ?? {};
  if (catalog === null || typeof catalog !== 'object' || Array.isArray(catalog)) return { releases: [], problems: ['catalog.json is not a catalog.'] };
  if (typeof catalog.catalog === 'string' && !catalog.releases) {
    return { releases: [], problems: ['catalog.json points at another catalog: a gist\'s catalog must list its images itself.'] };
  }
  if (!Array.isArray(catalog.releases)) return { releases: [], problems: ['catalog.json has no "releases" list.'] };
  // a file of the gist (its raw_url, size) or a URL of the catalog's own
  const resolve = (where, file, size) => {
    if (typeof file !== 'string' || !file) { problems.push(`${where}: no file.`); return null; }
    if (Object.hasOwn(files, file)) {
      const f = files[file];
      if (typeof f?.raw_url !== 'string' || !/^https:\/\//.test(f.raw_url)) { problems.push(`${where}: GitHub gave no address for ${file}.`); return null; }
      if (Number.isFinite(f.size) && f.size !== size) {
        problems.push(`${where}: ${file} is ${f.size} bytes in the gist, but catalog.json says ${size}. Make catalog.json again for the files in the gist.`);
        return null;
      }
      return f.raw_url;
    }
    let url;
    try { url = new URL(file); } catch {
      problems.push(`${where}: ${file} is not a file of this gist${gist?.truncated ? ' (GitHub lists only the first 300 files)' : ''}.`);
      return null;
    }
    if (url.protocol !== 'https:') { problems.push(`${where}: ${file} is not an https address.`); return null; }
    if (RELEASE_ASSET.test(url.href)) {
      problems.push(`${where}: ${url.pathname.split('/').pop()} is a GitHub release asset, which a browser cannot download (GitHub sends no CORS header for them). Add the file to the gist instead.`);
      return null;
    }
    return url.href;
  };
  const releases = [];
  for (const r of catalog.releases) {
    if (!r || typeof r.release !== 'string' || !/^[\w.+-]+$/.test(r.release)) { problems.push(`A release without a valid name (${JSON.stringify(r?.release ?? null)}) was left out.`); continue; }
    const images = [];
    for (const [n, i] of (Array.isArray(r.images) ? r.images : []).entries()) {
      const where = `${r.release}, image ${i?.name ?? n + 1}`;
      if (!i || typeof i !== 'object') { problems.push(`${where}: not an image.`); continue; }
      const devices = (Array.isArray(i.devices) ? i.devices : []).filter((d) => {
        if (KNOWN.has(d)) return true;
        problems.push(`${where}: this page has no device ${JSON.stringify(d)}.`);
        return false;
      });
      if (!devices.length) { problems.push(`${where}: no device of this page, left out.`); continue; }
      if (typeof i.name !== 'string' || !/^[\w.+-]+$/.test(i.name)) { problems.push(`${where}: no valid file name.`); continue; }
      if (!Number.isSafeInteger(i.size) || i.size <= 0) { problems.push(`${where}: no size.`); continue; }
      const md5 = typeof i.md5 === 'string' ? i.md5.toLowerCase() : '';
      if (!HEX32.test(md5)) { problems.push(`${where}: no MD5, which the page checks the download against.`); continue; }
      const sha256 = typeof i.sha256 === 'string' ? i.sha256.toLowerCase() : null;
      if (sha256 != null && !HEX64.test(sha256)) { problems.push(`${where}: its sha256 is not one.`); continue; }
      if (i.unit != null && (typeof i.unit !== 'string' || !/^[\w-]+$/.test(i.unit))) { problems.push(`${where}: its unit is not one.`); continue; }
      const file = resolve(where, i.file, i.size);
      if (!file) continue;
      images.push({ devices, ...(i.unit && { unit: i.unit, unitName: typeof i.unitName === 'string' ? i.unitName : i.unit }),
        file, name: i.name, size: i.size, md5, ...(sha256 && { sha256 }), test });
    }
    // SD card images (cards) are not linked from a test catalog: the landing's link stays the published one
    if (Array.isArray(r.cards) && r.cards.length) problems.push(`${r.release}: its SD card images are not linked from a test catalog.`);
    if (images.length) releases.push({ release: r.release, images });
    else problems.push(`${r.release}: nothing to offer, left out.`);
  }
  return { releases, problems };
}

const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');

// A downloaded image against what its catalog says: its size (a download cut
// short, a gist file GitHub truncated) and, where listed, its SHA-256. The
// MD5 is checked by the page once the image is opened (app.js loadFile).
export async function verifyDownload(bytes, { size, sha256 } = {}, subtle = globalThis.crypto?.subtle) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (size && data.length !== size) {
    throw new Error(data.length < size
      ? `The download stopped short: ${data.length} of ${size} bytes. Try again.`
      : `The download is ${data.length} bytes, not the ${size} its catalog lists.`);
  }
  if (sha256) {
    if (!subtle) throw new Error('This browser cannot check the image\'s SHA-256 here (it needs a secure page: https or localhost).');
    const got = hex(await subtle.digest('SHA-256', data));
    if (got !== sha256.toLowerCase()) throw new Error(`The downloaded image is not the one its catalog lists (SHA-256 ${got.slice(0, 12)}…, not ${sha256.slice(0, 12)}…).`);
  }
}

// What the page says before installing from a test catalog.
export function testWarning(entry) {
  const from = entry.test?.owner ? `${entry.test.owner}'s gist ${entry.test.gist}` : `gist ${entry.test?.gist ?? ''}`;
  return `This is a test image from ${from}, not an fpvOS release: it may never have run on a unit like yours. `
    + 'Install it only if you know who made it and are ready to recover the unit by hand.';
}

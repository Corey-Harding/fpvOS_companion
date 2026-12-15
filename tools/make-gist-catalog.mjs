#!/usr/bin/env node
// Builds catalog.json for a test gist: the images given, checked as the page
// checks them, listed in the Pages catalog's format (tools/make-catalog.mjs)
// with each file named as it will be in the gist, plus its SHA-256. The page
// resolves those names through GitHub's gist API at the gist's latest
// revision (gist-catalog.js), so the catalog needs no address and can be
// made before the gist exists.
//   node tools/make-gist-catalog.mjs [--release NAME] [--out DIR] IMAGE...
// --release: the release's name in the firmware choice (default: the version
// the images carry, when they agree). --out: where catalog.json goes (default
// the current folder); a catalog.json already there keeps its other releases,
// after this one (the newest first). Every device the page has a profile for
// is listed, proven on hardware or not: these are test images.
// It writes catalog.json and prints how to publish it; it never publishes or
// pushes anything itself.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { prepareFirmware } from '../flasher.js';

export async function gistCatalogImages(sources) {
  const images = [];
  for (const source of sources) {
    const bytes = fs.readFileSync(source);
    const name = path.basename(source);
    if (!/^[\w.+-]+$/.test(name)) throw new Error(`${source}: a gist file name of letters, digits, . _ + - only`);
    const image = await prepareFirmware(new File([bytes], name));
    const { parsed } = image;
    if (!image.md5 || !parsed.profileId) throw new Error(`${source}: ${parsed.errors.join(' ') || 'not an image this page flashes'}`);
    const devices = [parsed.profileId];
    // a stock-to-fpvOS VRX bundle installs on stock VRXs too (make-catalog.mjs)
    if (parsed.profileId === 'fpvos-ar9311' && parsed.kind === 0) devices.push('ascent-vrx');
    const unit = parsed.unit ?? null;
    if (images.some((i) => i.file === name)) throw new Error(`${source}: a second file named ${name} (a gist's files share one folder)`);
    if (images.some((i) => i.devices.some((d) => devices.includes(d)) && (!unit || !i.unit || i.unit === unit.id))) {
      throw new Error(`${source}: a second image for ${devices.join(', ')}${unit ? ` (${unit.name})` : ''}`);
    }
    images.push({ devices, ...(unit && { unit: unit.id, unitName: unit.name }), file: name,
      // the name the page gives the download: what the unit is sent (fpvos.fwu)
      name: parsed.remoteName ?? name, size: bytes.length, md5: image.md5,
      sha256: createHash('sha256').update(bytes).digest('hex'), version: parsed.versionText || null });
  }
  return images;
}

async function main(argv) {
  const args = [...argv];
  const option = (flag) => {
    const i = args.indexOf(flag);
    return i < 0 ? null : args.splice(i, 2)[1];
  };
  let release = option('--release');
  const out = option('--out') ?? '.';
  if (!args.length || args.some((a) => a.startsWith('--')) || (release != null && !/^[\w.+-]+$/.test(release))) {
    console.error('usage: make-gist-catalog.mjs [--release NAME] [--out DIR] IMAGE...');
    return 2;
  }
  const images = await gistCatalogImages(args);
  const versions = [...new Set(images.map((i) => i.version))];
  if (!release) {
    if (versions.length !== 1 || !versions[0] || !/^[\w.+-]+$/.test(versions[0])) {
      console.error(`The images carry ${versions.length > 1 ? `several versions (${versions.join(', ')})` : 'no version'}: name the release with --release.`);
      return 2;
    }
    release = versions[0];
  }
  for (const i of images) {
    console.log(`${i.file}: ${i.devices.join(', ')}${i.unit ? ` (${i.unitName})` : ''}, ${i.size} bytes, md5 ${i.md5}`);
    delete i.version;
  }
  fs.mkdirSync(out, { recursive: true });
  const list = path.join(out, 'catalog.json');
  const had = fs.existsSync(list) ? JSON.parse(fs.readFileSync(list, 'utf8')) : null;
  const others = Array.isArray(had?.releases) ? had.releases.filter((r) => r.release !== release) : [];
  const catalog = { releases: [{ release, images }, ...others] };
  fs.writeFileSync(list, `${JSON.stringify(catalog, null, 2)}\n`);
  console.log(`${list}: ${catalog.releases.map((r) => r.release).join(', ')}`);
  const files = images.map((i) => i.file);
  console.log(`
Nothing was published. To share it (gh refuses binary files, so the images go in with git):
  gh gist create ${path.relative(process.cwd(), list) || 'catalog.json'} --desc "fpvOS ${release} test images"   # prints https://gist.github.com/<id>
  git clone https://gist.github.com/<id>.git gist && cp ${files.map((f) => JSON.stringify(f)).join(' ')} gist/
  git -C gist add . && git -C gist commit -m "${release}" && git -C gist push
Then open the Companion with ?gist=<id>, or give <id> under Test images. To update it, run this again, copy
catalog.json and the new images into gist/, commit and push: the page reads the gist's latest revision.`);
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main(process.argv.slice(2));

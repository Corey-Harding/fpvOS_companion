# Test images from a gist

The Flasher can install from a **test catalog** kept in a public GitHub gist, in place of the
published releases (`firmware/catalog.json`, which the Pages deploy builds). Use it to try a new
build, or to hand it to testers, with no deploy.

## Choosing a gist

- **A link:** `https://gehee.github.io/fpvOS_companion/?gist=<id>#flasher`. The value may also be
  a gist address (`https://gist.github.com/<owner>/<id>`), or `<id>/<revision>` to pin the
  version of the gist that was tested.
- **The page:** the Flasher's **Test images** box takes an id or an address. It puts `?gist=` in
  the address, so the link can be copied. Ticking **Remember on this browser** keeps the choice in
  this browser's storage. While a choice is remembered, the banner says so.
- **The desktop app** shows the same page, so it works the same way: use the Test images box, or
  `--page 'https://gehee.github.io/fpvOS_companion/?gist=<id>'`.

While a test catalog is in use, a **Test images** banner sits at the top of the Flasher. It names
the gist, its owner and its revision, and offers **Use the published catalog** to go back. That
button also forgets a remembered choice. In the firmware list, each release is marked
**test image**.

## What a gist holds

```
catalog.json                            the catalog, made by tools/make-gist-catalog.mjs
fpvos-p1-air-2026.12.beta2.fwu          the images it lists, by these file names
fpvos-vr04-hd-2026.12.beta2.fwu
...
```

`catalog.json` has the Pages catalog's format. In each image, `file` is the name of a file in the
gist. `sha256` is added:

```json
{
  "releases": [
    {
      "release": "2026.12.beta2+g1234567",
      "images": [
        { "devices": ["fpvos-p1-air"], "file": "fpvos-p1-air-2026.12.beta2.fwu", "name": "fpvos.fwu",
          "size": 8787349, "md5": "…", "sha256": "…" },
        { "devices": ["fpvos-p1-gnd"], "unit": "goggles", "unitName": "VR04 HD FPV Goggles",
          "file": "fpvos-vr04-hd-2026.12.beta2.fwu", "name": "fpvos.fwu", "size": 18826777, "md5": "…", "sha256": "…" }
      ]
    }
  ]
}
```

### Where images may live, and why

The page reads the gist from `https://api.github.com/gists/<id>`. That API needs no sign-in,
allows any page (CORS), and allows 60 reads an hour per network. For files over about 1 MB, the
API sends only a cut-off part of the content. So the page downloads every file from its
`raw_url` on `gist.githubusercontent.com` instead. That host serves a 20 MB `.fwu` whole, with
`access-control-allow-origin: *`. Each `raw_url` points to the file's content at that revision,
so it never changes under the page.

- **A file in the gist: yes.** This is the normal case. Secret gists work too: anyone with the
  id can read them.
- **Another `https` address: yes, if its host allows CORS.** For example
  `raw.githubusercontent.com`.
- **A GitHub release asset: no.** github.com's redirect and `release-assets.githubusercontent.com`
  send no CORS header, so neither Chrome nor the desktop app's page can read them. The page leaves
  such entries out and says why. This is also why the Pages deploy copies release images next to
  the page.

### What the page checks

- A test catalog can offer only what a published one can: images for this page's own device
  profiles, each with a valid size and MD5. It cannot point to another catalog, and it links no
  SD card images. Anything else is left out, and the log says why.
- Before Install, a file's size in the gist must match the catalog. A mismatch means the catalog
  is stale.
- After the download, the size and the SHA-256 must match. A cut-short download or a replaced
  file is refused.
- Once the image is opened, its MD5 must match. Then come the page's usual checks: the image's own
  checksums, and that it is for the connected unit's board and profile.
- Before installing a test image, the page shows a warning that names the gist and its owner. The
  install card for a stock unit, and the desktop app's recipe, show it before they start.

## Making one

```bash
node tools/make-gist-catalog.mjs --out gist-out path/to/*.fwu
gh gist create gist-out/catalog.json --desc "fpvOS 2026.12.beta2 test images"   # prints the gist's address
git clone https://gist.github.com/<id>.git gist && cp path/to/*.fwu gist/
git -C gist add . && git -C gist commit -m 2026.12.beta2 && git -C gist push
```

The helper checks each image as the page does and writes `catalog.json`. It takes the release
name from the images' version unless you pass `--release`. It never publishes anything. Use git to
add the images, because `gh gist create` refuses binary files.

To update the gist, run the helper again on the new images, copy `catalog.json` and the images
into the clone, then commit and push. A plain `?gist=<id>` link follows the gist's latest
revision. A `?gist=<id>/<revision>` link stays on that revision.

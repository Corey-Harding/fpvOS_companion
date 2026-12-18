# fpvOS Companion

**<https://gehee.github.io/fpvOS_companion/>**

> **Experimental: use it at your own risk.** Flashing can leave a device that
> has to be recovered by hand.

A web app for fpvOS units over USB, in Chrome or Edge on a desktop computer.
There is nothing to install. Its home page offers its functions, each a view
of the same page (the address's `#`), over one connection to the unit:

- **Configuration** (`#configure`): the settings of goggles and receivers
  running fpvOS, read from the unit and sent back. First, the Canopy HUD
  layout: what each spot of the HUD shows, or nothing (`hud-config.js`).
- **Flasher** (`#flasher`): installs, updates and returns to stock. The page
  checks the image, then talks to the updater already on the device, which
  does the flashing itself. The rest of this file is mostly about it.

A later function (exporting DVR video with the HUD drawn in, say) is one more
card on the home page and one more `data-view` section in `index.html`.

Flashing the fpvOS air image? Follow
[fpvOS's install guide](https://github.com/gehee/fpvOS/blob/main/docs/INSTALL.md#flash-the-air-unit-optional).

## Supported devices

✅ supported and tested on hardware from that OS · ☑️ supported, not yet tested
on hardware from that OS · ❌ not supported. Every path also runs in the
simulated tests (Node and headless Chrome, on Linux in CI).

### Ratings

The page rates each device out of 4, as a gauge beside it (its word on hover,
the key under **What the ratings mean**):

1. **Experimental**: not yet run on a unit, or install, update and return to
   stock not all checked on hardware.
2. **Boots**: install, update and return to stock checked on hardware, with
   video. Known issues may be open.
3. **Tested**: as Boots, and no open issue affects video, display or install.
4. **Proven**: as Tested, on several units and across releases with no fix of
   its own.

A device-specific bug that breaks video, display or install takes a device down
a level until its fix is checked on hardware.

| Device | Rating |
| --- | --- |
| Ascent Lite, Ascent Lite+ | 4 Proven |
| Ascent VRX Pro | 4 Proven (from an SD card, not this page) |
| BETAFPV P1 Air | 3 Tested; some older units may have issues |
| Skyzone SteadyDigital | 3 Tested |
| Ascent VRX | 2 Boots |
| BETAFPV P1 HD VRX (Standard, Nano), VR04 HD and HD Pro goggles | 2 Boots |
| HGLRC Draco VRX | 2 Boots |
| BETAFPV P1 AIO | 1 Experimental |

Ratings set 2026-12-06. Where a hardware check behind a rating left no stock
version or host OS, the tables below keep ☑️ for it.

### Stock → fpvOS

One row per stock version: check your unit's stock version against it. A
version not listed is not supported (the Ascent Lite's stock updater takes the
image without a version check, so other Lite versions may work).

| Device | Stock version | Linux | macOS | Windows | Notes |
| --- | --- | --- | --- | --- | --- |
| Ascent Lite | 17.5.3 | ☑️ | ☑️ | ☑️ | |
| | 18.21.10 | ✅ | ✅ | ✅ | Linux, macOS and Windows: stock → fpvOS 2026.10.beta4-99 (test build), 2026-11-23 |
| Ascent Lite+ | 18.21.10 | ✅ | ✅ | ✅ | Linux, macOS and Windows: stock → fpvOS 2026.10.beta4-99 (test build), 2026-11-23; keeps its serial number |
| Ascent VRX | 17.5.3 | ☑️ | ☑️ | ☑️ | checked on hardware (rated Boots); stock version and host OS not recorded |
| | 17.5.8 | ☑️ | ☑️ | ☑️ | |
| | 18.21.10 | ☑️ | ☑️ | ☑️ | |
| BETAFPV P1 Air | 1.0.44 | ✅ | ✅ | ✅ | Linux: flashed by gehee (Linux Chromium, 2026-11-03), and again from this page 2026-11-23 (Linux Chromium), its bootloader detected with no version to pick. Windows (app 0.4.2) and macOS (app 0.4.5): through the fpvOS Recovery app, 2026-11-23, its bootloader detected the same way |
| | 2.0.5 | ☑️ | ❌ | ❌ | bootloader checked offline only; needs a P1 build with the U-Boot bank-selection fix |
| | 2.0.6 | ☑️ | ❌ | ❌ | bootloader checked offline only; needs the bank-selection fix |
| | 2.1.2 | ✅ | ✅ | ✅ | Linux: flashed by mh1412 (PR #2), and again from this page 2026-11-23 (Linux Chromium), its bootloader detected with no version to pick. macOS and Windows: through the fpvOS Recovery app, 2026-11-23 (Windows again with app 0.4.1; that time the unit needed a manual restart before the flasher could connect); fpvOS went to the bank stock was not running from, stock 2.1.2 kept on the other |
| BETAFPV VR04 HD FPV Goggles | 1.0.44, 2.0.5, 2.0.6, 2.1.4 | ☑️ | ☑️ | ☑️ | checked on hardware (rated Boots); stock version and host OS not recorded. The bootloaders are the P1 Air's two |
| BETAFPV VR04 HD Pro FPV Goggles | 1.0.44, 2.0.5, 2.0.6, 2.1.4 | ☑️ | ☑️ | ☑️ | checked on hardware (rated Boots); stock version and host OS not recorded; the same recovery; its own bundle, `fpvos-vr04-hd-pro`: stock programs a GM8773C bridge over I2C, which sends the panel its init, where the VR04 HD's panel takes it from the SoC. Its display driver was written from the stock firmware alone;  the USB-C DisplayPort output is not driven. `fpvos-vr04-hd` is expected to show no picture on it |
| BETAFPV P1 HD VRX (Standard) | 2.0.8, 2.1.4 | ☑️ | ☑️ | ☑️ | verified through the Nano, the same board and stock firmware (one stock product, `P1_GND_VRX`); the same recovery; its bundle is `fpvos-p1-hd-vrx`, shared with the Nano |
| BETAFPV P1 HD VRX (Nano) | 2.0.8, 2.1.4 | ☑️ | ☑️ | ☑️ | verified: installed from /preview1/ (2026.12.beta1-fe529882) and released as 2026.11.beta1; the same recovery; its bundle is `fpvos-p1-hd-vrx` |
| Skyzone SteadyDigital | SD10P_V2.0.0B03 | ✅ | ✅ | ✅ | macOS (2026-11-22) and Windows (2026-11-23) through the fpvOS Recovery app: stock → recovery → install, display and video working; fpvOS goes to the bank stock is not running from, stock kept on the other |
| HGLRC Draco VRX | 2.1.2 | ✅ | ☑️ | ☑️ | Linux: stock → recovery → install from this page 2026-12-15, display and video working at 1080p60; fpvOS goes to the bank stock is not running from, stock kept on the other. The same v2 bootloader and Sirius port as the SteadyDigital's |

A Lite was flashed to fpvOS beta3 on hardware (2026-10-08), but its stock
version and host OS were not recorded.

The P1 Air, SteadyDigital and Draco first install starts with a one-time preparation
over WebHID that works **only on Linux and ChromeOS**: macOS and Windows cannot
send the stock bootloader's reports (confirmed on a SteadyDigital, 2026-11-20;
the P1 has the same loader). On macOS and Windows the page hands that step to
the **fpvOS Recovery** app instead (from
[fpvOS_recovery](https://github.com/gehee/fpvOS_recovery)): on macOS through a
one-line Terminal command, on Windows as one `.exe` that installs its USB driver
itself. The app only uses the unit's memory; the page then installs as usual.

### fpvOS → fpvOS (updates)

| Device | How | Linux | macOS | Windows | Notes |
| --- | --- | --- | --- | --- | --- |
| Ascent Lite / Lite+ | fpvOS `.img` through the unit's updater | ☑️ | ☑️ | ☑️ | host OS not recorded |
| Ascent VRX | `.fwu` through fpvOS recovery | ☑️ | ☑️ | ☑️ | checked on hardware (rated Boots); host OS not recorded |
| BETAFPV P1 Air | `.fwu` through fpvOS recovery | ☑️ | ☑️ | ☑️ | the 2026-11-03 install ran this step on Linux; checked on hardware since (rated Tested), host OS not recorded |
| BETAFPV VR04 goggles / P1 HD VRX | `.fwu` through fpvOS recovery | ☑️ | ☑️ | ☑️ | checked on hardware (rated Boots); host OS not recorded |
| Skyzone SteadyDigital | `.fwu` through fpvOS recovery | ☑️ | ☑️ | ☑️ | checked on hardware (rated Tested); host OS not recorded |
| HGLRC Draco VRX | `.fwu` through fpvOS recovery | ✅ | ☑️ | ☑️ | Linux: re-flashed repeatedly from this page, 2026-12-15 (rated Boots); macOS and Windows not recorded |

Stock → stock (Ascent signed upgrades, the unlocked VRX downgrade to 17.5.8)
works on any OS and was hardware-tested; host OS not recorded.

**Not supported:** VRX Pro (it boots fpvOS from an SD card, see the
[install guide](https://github.com/gehee/fpvOS/blob/main/docs/INSTALL.md)),
Avatar, L_Gnd and the P1 goggles.

### AR9311 custom firmware

On a standard VRX on a supported stock version, pick a full `fpvos-ar9311.fwu`.
The page loads a RAM updater, reboots into it and installs; **when asked, select
this unit's new USB port**, with other VRXs unplugged. A unit already on fpvOS
updates through its built-in recovery. Keep external DC power connected: the
kernel/DTB writes are not power-loss safe. A restoration `.fwu` puts the stock
kernel/DTB back from the unit's original backups. See
[AR9311 fpvOS recovery service](docs/architecture.md#ar9311-fpvos-recovery-service).

### BETAFPV P1 Air, Skyzone SteadyDigital and HGLRC Draco VRX

1. On stock, click **Connect** and pick the unit's Sirius port. The page
   recognises it and offers to prepare it; the SteadyDigital and the Draco
   share that port, so the page asks which unit is connected. For the P1 the
   page finds which bootloader it has, 1.0.44's or 2.x's, by probing the
   1.0.44 one first.
2. It restarts the unit into its USB download mode; click **2. Load P1 recovery** (or **SteadyDigital recovery**, **Draco recovery**) and
   pick the **USB download gadget**. The page checks the bootloader and loads
   the fpvOS recovery into RAM; nothing is written to flash yet.
3. In recovery, pick the unit's serial port and its `.fwu` (`fpvos-p1-air.fwu`,
   the `skyzone-steadydigital-flash` build or the Draco's `fpvos-draco` build).
   The page installs it, reboots and checks the running package's SHA-256.

The **VR04 HD FPV Goggles and the P1 HD VRX (Standard and Nano)** go the same way. A stock P1 ground unit
has the P1 Air's Sirius port and the same USB download gadget, and the two
kinds have different recoveries, so Connect asks one thing: P1 Air, or VR04
goggles or P1 HD VRX. Which ground unit it is is not asked: they share one
recovery. They share one fpvOS image too, in a bundle per unit for its device
tree (a panel, an HDMI output, or a panel behind a bridge): `fpvos-vr04-hd-<version>.fwu`,
`fpvos-p1-hd-vrx-<version>.fwu` (the P1 HD VRX, Standard and Nano) or
`fpvos-vr04-hd-pro-<version>.fwu` (the VR04 HD Pro FPV Goggles). Pick the one for the unit; the recovery
takes any of them, and a wrong one leaves the unit with no picture.
See the [P1 ground recovery guide](assets/p1-gnd-updater/README.txt).

Once on fpvOS, Connect reaches the unit directly. Stock bank, factory
calibration and settings are kept. A unit stuck in USB download mode is
power-cycled back to stock. Keep external power connected. Linux may need a USB
permission rule: see the [P1 recovery guide](assets/p1-updater/README.txt) and
the [P1 firmware README](https://github.com/gehee/fpvOS/blob/main/br-external/board/p1-air/README.md#persistent-installation-and-usb-recovery).

## Use

1. Plug in the device (**a standard VRX needs external DC power too**), click
   **Connect** and pick its port.
2. The page shows the device and what it runs. **Install fpvOS <release>**
   downloads the image published for it, checks it and asks once before
   flashing. Every device the page installs gets one; its rating says how far
   it is proven.

To flash your own file, open **More options**, drop an image or an archive
holding one (the vendor's `.zip` works as is), read the checks and click
**Flash this file**. An older standard VRX image turns on **Unlock before
flashing** by itself ([VRX preparation](docs/architecture.md#vrx-preparation)).
`?dev` in the address adds developer options.

Close the vendor's PC tool and any serial terminal first: only one program can
open the port. On Linux your user needs `/dev/ttyACM*` access (the `dialout`
group). Firefox and Safari have no Web Serial.

### Local copy and test builds

Web Serial needs a secure page, which `http://localhost` is:

```bash
mkdir -p test-firmware   # optional: builds to offer
tools/fetch-releases.sh  # optional: the published releases, as on Pages
python3 -m http.server 8000 --bind 127.0.0.1
```

Every image or archive in `test-firmware/` (git-ignored) shows up as a **test
build**, re-read on Connect and when the page comes back to the front. From
another computer, tunnel the port so the page stays on localhost:

```bash
ssh -N -L 8000:localhost:8000 user@build-host
```

## Configuration

Connect (the Flasher's own connection code) opens the unit. Its **Unit**
settings: **Clock** (Sync time: this computer's time zone and clock, on fpvOS
goggles and receivers) and **Device mode** (normal, or bridge: its radio on
USB for another device), on fpvOS units that have them. The Flasher keeps the
way back to stock under Tools, and says when a unit in bridge mode has to be
switched back here first. On fpvOS goggles
and receivers (kestrel-gnd running, normal mode) the page reads their
settings and shows the **Canopy HUD layout** editor: a preview of both blades
and a picker per spot. **Save to goggle** sends only the changed spots; the
goggle applies them at once and keeps them, or refuses the change with its
reason. Over the updater session: `GET_CONFIG` (203) answers `format: 1` and
`canopy_<left|right>_<spot>: <field>` lines plus the fields it takes,
`SET_CONFIG` (204) sends the changes (`default` for a spot back at its
default). An fpvOS too old to know them is told to update; a stock unit found
from Configuration goes to the Flasher to install fpvOS first.

## Gallery

**Gallery** (`#gallery`; an old `#dvr` link still opens it) shows the recordings on the fpvOS receiver's card over its
USB network (or on the card, or a folder, on this computer) as a gallery:
thumbnails, the card's space, delete one or a selection. One clicked is
copied here, then opens in the editor: played with its HUD, trimmed, HUD on or
off, Betaflight's OSD, and exported, re-encoded as H.264 or H.265 with the HUD
drawn in, and saved on this computer. The HUD is drawn by the receiver's own renderer (kestrel-gnd's LVGL
UI, compiled to WebAssembly in `export/hud/`); decoding and encoding use
WebCodecs, so it needs a recent Chrome, Edge or Safari; H.265 the browser
refuses (macOS, with any radio damage) is decoded by FFmpeg's decoder in
WebAssembly (`export/hevc/`, LGPL-2.1). The receiver's card is
read over its USB network (the VRX Pro: kestrel-gnd's web server at
192.168.3.1, from kestrel-gnd b02e3a57, some 14 MB/s). Design, formats and
limits: [docs/EXPORT.md](docs/EXPORT.md).

## What the page checks

- Archives: `.zip` (zip64 too), `.xz`, `.gz`, `.tar` and any nesting; their
  integrity checks are verified. From an archive it picks the connected unit's
  image, the newest if there are several.
- Air images: board, payload CRC-32, sizes and partition bounds.
- Standard VRX stock images: layout, SHA-256 and the pinned VRX RSA key.
- fpvOS bundles: board, the bundle header and its SHA-256, checked again after
  reboot.
- Transfers: whole-file MD5 and an acknowledgment for every chunk; the unit's
  identity before upload and after reboot.
- After a flash, an fpvOS goggle gets this computer's time zone and country if
  its time zone is not set.

Cancel stops the transfer only before the install starts. Updates are not
atomic A/B swaps: keep power connected.

## Development

Static ES modules, no build step. Node 22+, Python 3, `xz`, `tar` and
Chrome/Chromium run the tests:

```sh
node --test test/*.test.mjs test/test.mjs
python3 tools/package-p1-recovery.py --check
python3 tools/package-p1-gnd-recovery.py --check
node test/browser-check.mjs
```

`CHROME` picks the browser. Stock-fixture checks are optional: `ASCENT_IMG`,
`VRX_IMG` (stock `Ascent_G_Gnd_17_5_8.img`) and `VENDOR_ZIP`. Hardware tools
(`test/flash-node.mjs`, `test/hardware-browser.mjs`) are explicit and not in
CI; keep their output under `.local/`. See [Architecture](docs/architecture.md)
for the device-module contract.

### Deploy

A push to `main` runs the tests. GitHub Pages publishes the commit the `live`
tag points to at the root, the `preview` tag at `/preview/` and the `alpha` tag
at `/alpha/` (same origin, so the same browser permissions); every deploy
rebuilds them all.

```bash
git tag -f preview COMMIT && git push -f origin preview
```

```bash
git tag -f live COMMIT && git push -f origin live
```

```bash
git tag -f alpha COMMIT && git push -f origin alpha
```

`git push origin --delete preview` takes the preview down, and the same for
`alpha`. `/alpha/` is for a branch under test: it lists the fpvOS releases, and
first the files its commit names in `tools/alpha-firmware.json`, if it has one
(the format of `tools/preview-firmware.json`). The `github-pages` environment
must allow the `alpha` tag (Settings > Environments). A tagged commit publishes
with its own copy of the workflow: one from before `/alpha/` drops that page
until the workflow is run by hand from `main` (`gh workflow run pages.yml --ref main`).

## License

GPLv3, as fpvOS ([LICENSE](LICENSE)). The Chakra Petch fonts in `fonts/` are
under the SIL Open Font License ([fonts/OFL.txt](fonts/OFL.txt)).

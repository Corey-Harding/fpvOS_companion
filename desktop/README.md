# fpvOS Companion desktop app

The Companion in a window, with native USB modules under it. The window
shows the Companion's own page from the site
(<https://gehee.github.io/fpvOS_companion/>, or a preview under it), and
everything that decides what to do with a device is the page's, served by
GitHub Pages and updated with each deploy:

- `desktop-shim.js` (a classic script in `index.html`; nothing in a browser):
  Web Serial and WebHID on the modules, the device chooser (for a unit coming
  back mid-install), `fpvosDesktop.devices` (Connect's list, which the page
  draws itself: no chooser), and `globalThis.fpvosDesktop` with the modules for
  recipes. On macOS units in their USB loader are listed only once the user asks
  (the administrator prompt)
- `recipes/*.js`: how a target is flashed with the modules. A profile carries
  its recipe as its preparation stage (`meta.preparation.recipe`); in the app
  the page shows the recipe's steps (`desktop-recipe.js`), in a browser the
  unit goes to the Flasher Companion. The P1 AIO's
  (`recipes/p1-aio-recipe.js`): install and check over its USB network
  (`p1-aio.js`, with `assets/p1-aio-installer/`); start fpvOS from RAM, back
  to stock and the kernel's log through its USB loader (`p1-aio-loader.js`);
  and back to stock from an fpvOS whose updater refuses it (the Tools'
  "Through the USB loader")
- the device profiles, the bootloader protocol (`transports/p1-hid.js`), the
  recovery images, the catalog: as in Chrome

The app carries bytes, within limits it sets itself (`src/policy.rs`):

| Module | Gives the page | Bounded by |
| --- | --- | --- |
| `serial` 1 | the computer's serial ports | |
| `usb` 1 | list (with no rights: on macOS the administrator prompt comes at the first open, or `usb.ready()`), open, claim an interface (taking it from the system's driver), control, bulk and interrupt transfers, IN endpoints streamed | the USB ids in `policy::USB` (the Artosyn bootloader `1d6b:0100`); on macOS the root helper serves only those |
| `driver` 1 | Windows: WinUSB on such a device, or on a network gadget's RNDIS function (one UAC prompt, once per PC) | `policy::USB` and `policy::NET` |
| `net` 1 | TCP to a unit over its USB network, on the app's own TCP stack (no system setup, no admin rights) | `policy::NET` (stock P1's RNDIS `1d6b:0101`); private addresses on one subnet; the stack has no route off the cable |
| `ssh` 2 | a command on the unit over `net`, standard input streamed, its lines back; 2: also to a host on the computer's own network | as `net`, or a host in `policy::SYSTEM_SSH` (fpvOS on a P1's USB network, `192.168.2.1:22`); passwords typed by the user, or a secret the app holds by name (`betafpv-p1-stock-root`), whose value never reaches the page |

The app injects only `FPVOS_DESKTOP` (its version, OS, module versions, the
allowed ids and its secrets' names). A recipe says which module versions it
needs (`fpvosDesktop.needs({ ssh: 1 })`) and asks for a newer app when they are
missing. So a new target, a new stock version or an installer fix is a site
deploy; a new app is needed for a new module, a module version, a USB id or a
secret.

The P1 AIO's USB network and Windows' WinUSB binding are in `src/engine`,
moved from the Flasher Companion (fpvOS_flasher_app dcdb19b) so this crate
builds from this repository alone: `rndis` (a userspace RNDIS host on rusb's
vendored libusb), `net` (one TCP connection over it, smoltcp), `ssh` (libssh2)
and, on Windows, `win` (SetupAPI's device list and the libwdi helper, built by
`windows/build-winusb-helper.sh`).

## Layout

- `src/main.rs`: the window, the page it may show, the module commands, `FPVOS_DESKTOP`
- `src/policy.rs`: the allowed USB ids (serial ports too), the link addresses, the secrets and where each may be sent
- `src/scramble.rs`: the stock passwords are not plain text in the executable (`tools/no-plain-passwords.sh` checks a build)
- `src/serial.rs`: serial ports (list with USB ids, open, write, signals; reads stream to the page on a channel)
- `src/usb.rs`: the `usb` module on libusb
- `src/helper.rs`: the `usb` backend: in process, or on macOS (not root) the same code run as root by `--usb-helper`, after one administrator prompt, over a Unix socket in a private folder; it exits when the app goes
- `src/driver.rs`: the `driver` module (Windows' WinUSB through `engine::win` and the libwdi helper)
- `src/net.rs`: the `net` and `ssh` modules on `engine::rndis`, `net` and `ssh`
- `src/engine/`: the RNDIS host, the userspace TCP stack, SSH, and Windows' device list and WinUSB binding
- `windows/build-winusb-helper.sh`: the libwdi helper (`fpvos-winusb.exe`), cross-built with MinGW-w64
- `capabilities/default.json`: the commands are granted to the Companion's site only; any other site opens in the system browser. A checkout served on this computer gets them when the app is started on it with `--page` (that one address and port, nothing else on localhost)
- `shim/index.html`: the page shown when the site cannot be reached

Connect's device list shows serial ports and, in the app, the units a recipe
reaches without one (`recipe.usb`: a P1 in its USB loader, for the AIO's
tools); picking one opens the recipe's panel.

## Linux

The AppImage and the .deb (`.github/workflows/desktop.yml`, Ubuntu 22.04) run
the same page in WebKitGTK. The `usb` and `net` modules open their devices
through libusb, which needs `linux/60-fpvos-companion.rules` (installed by the
.deb; for the AppImage, copy it to `/etc/udev/rules.d/`): it gives the user at
the computer the ids in `policy.rs`. Serial ports need the `dialout` group.

WebKitGTK has no WebCodecs, so the page's export of video says to use Chrome
there; Chrome on Linux also has WebHID and Web Serial of its own, so the app
is for the modules a browser lacks (the P1 AIO's USB network, SSH).

## Run

```bash
cargo run                                          # the live page
cargo run -- --page https://gehee.github.io/fpvOS_companion/preview/
python3 tools/dev-server.py &     # from the repo root: this checkout's page, never cached
cargo run -- --page http://127.0.0.1:8781/
```

### A test catalog (a gist)

```bash
fpvos-companion --gist <id>             # the page on that gist's catalog (also <id>/<revision>)
open 'fpvos-companion://gist/<id>'       # a link: the app asks first, then shows it
```

`--gist` and the link take a gist id (and a revision) only, never a page
address (`src/gist.rs`). A link opened while the app runs, or a second start
with `--gist`, goes to the open window (the single-instance plugin), which
keeps the USB devices. The system knows the `fpvos-companion` scheme from:

- **macOS:** the app's Info.plist, once the app has started from where it
  stays. A copy run from a temporary folder (the page's Terminal one-liner)
  is forgotten when the folder goes: keep the app in Applications for links.
- **Windows:** setup.exe registers it; the zip's app registers itself (per
  user) on every start.
- **Linux:** the .deb's desktop entry; the AppImage registers itself (in
  `~/.local/share/applications`) on every start.

The page must carry `desktop-shim.js`: a page from before it gets no USB here.
A checkout served locally has no `firmware/catalog.json` (Pages builds it), so
choose an image file. Debug builds run `FPVOS_DESKTOP_EVAL` in the page four
seconds after it loads; `__TAURI__.core.invoke('desktop_log', {text})` prints
to the terminal.

## Build

Everything is in this repository and on crates.io. `.cargo/config.toml` builds
libssh2 with the ssh-rsa host key stock's dropbear needs (a test checks it).
Build-time environment:

- `FPVOS_BETAFPV_STOCK_PASSWORDS`: BETAFPV's root passwords for stock P1 firmware, comma-separated (stock 1.0.44's is not 2.x's), tried in turn: the `betafpv-p1-stock-root` secret; without it the page asks the user for them
- `FPVOS_WINUSB_HELPER` (Windows): the libwdi helper, else `windows/out/fpvos-winusb.exe` from `windows/build-winusb-helper.sh` (needs `x86_64-w64-mingw32-gcc`); without one `driver` fails with a message

Bundles (`.app`/`.dmg`, NSIS, AppImage/deb) need the Tauri CLI,
`cargo install tauri-cli --version '^2'`; then on each system:

```bash
cargo tauri build
```

GitHub Actions builds both (`.github/workflows/desktop.yml`: run by hand for
artifacts, or a `desktop-v<version>` tag for a release): the macOS `.app`
zipped with the app at its top level, ad-hoc signed, and the Windows exe with
the helper inside, zipped and as an NSIS installer.

The Windows exe also cross-builds from a Mac (no installer):
`RUSTC=~/.rustup/toolchains/stable-aarch64-apple-darwin/bin/rustc ~/.rustup/toolchains/stable-aarch64-apple-darwin/bin/cargo build --release --target x86_64-pc-windows-gnu`.

## Status

Checked on macOS 27, no unit attached:
- the page loads with the shim and every module;
- the policy refuses an unlisted device, and SSH to a host off the USB link;
- the root helper answers its protocol and exits with the app;
- the P1 AIO recipe runs in the app down to opening the USB network.

The recipe's bundles, boot records and commands are the Companion's byte for
byte (`test/p1-aio-recipe.test.mjs`); its loader steps send the Companion's
U-Boot commands in its order, and back to stock erases only fpvOS's record on
a simulated U-Boot (`test/p1-aio-loader.test.mjs`). The Windows exe cross-builds. The page's
tests and its headless-Chrome check pass.

Not yet run on hardware:
- serial transfers to a unit;
- the preparation through `usb` (and through the root helper on macOS);
- WinUSB binding on Windows;
- the P1 AIO install, and its loader steps (the loader on `usb` writes about
  8 KiB/s: a RAM start loads its ~3.6 MB kernel in about 7 minutes).

Still to do:

- Signing and notarization; Tauri's signed updater for the app itself

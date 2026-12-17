#!/bin/bash
# The Windows app, cross-built on macOS or Linux: the libwdi helper
# (windows/build-winusb-helper.sh), then the exe with it inside, zipped with
# WebView2Loader.dll and the license texts as fpvOS-Companion-win.zip in OUT
# (default desktop/dist).
#   desktop/tools/build-windows.sh
# Needs MinGW-w64 (x86_64-w64-mingw32-gcc) and Rust's x86_64-pc-windows-gnu
# target: the runner's image on .56 has both (desktop/ci/Dockerfile). On a Mac
# the rustup toolchain is used (Homebrew's cargo has no Windows std).
# FPVOS_BETAFPV_STOCK_PASSWORDS (comma-separated), when set, is built in (policy::secret),
# scrambled: checked below.
set -euo pipefail
DESKTOP=$(cd "$(dirname "$0")/.." && pwd)
OUT=${OUT:-$DESKTOP/dist}
TARGET=x86_64-pc-windows-gnu
cd "$DESKTOP"

if [ "$(uname)" = Darwin ]; then
  S=$HOME/.rustup/toolchains/stable-aarch64-apple-darwin
  export RUSTC=$S/bin/rustc
  CARGO=$S/bin/cargo
else
  CARGO=cargo
fi

# Debian's MinGW defaults to win32 threads; the helper is built with posix
# ones, as Homebrew's MinGW and the Companion's workflow build it.
command -v x86_64-w64-mingw32-gcc-posix >/dev/null && export CC=${CC:-x86_64-w64-mingw32-gcc-posix}
[ -s windows/out/fpvos-winusb.exe ] && [ -z "${REBUILD_HELPER:-}" ] || windows/build-winusb-helper.sh
export FPVOS_WINUSB_HELPER=$DESKTOP/windows/out/fpvos-winusb.exe

# (A Mac's release build prints a rust-objcopy abort: harmless, the build
# still succeeds.)
"$CARGO" build --release --locked --target $TARGET
EXE=target/$TARGET/release/fpvos-companion.exe
tools/no-plain-passwords.sh "$EXE"

STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
cp "$EXE" "$STAGE/fpvOS Companion.exe"
# The GNU target links WebView2's loader as a DLL (the MSVC target links it in,
# but OpenSSL cannot be built for MSVC off Windows): it goes beside the exe,
# from the webview2-com-sys crate the build used, as Tauri documents for GNU
# builds. Microsoft allows apps to ship it. The zip must be extracted first.
WV=$(sed -n '/^name = "webview2-com-sys"$/{n;s/^version = "\(.*\)"$/\1/p;}' Cargo.lock)
cp "$(ls -d "${CARGO_HOME:-$HOME/.cargo}"/registry/src/*/webview2-com-sys-"$WV"/x64/WebView2Loader.dll | head -1)" "$STAGE/"
cp ../LICENSE "$STAGE/LICENSE.txt"
cp windows/libwdi/COPYING-LGPL "$STAGE/LICENSE-libwdi.txt" 2>/dev/null \
  || curl -fsSL https://raw.githubusercontent.com/pbatard/libwdi/v1.5.1/COPYING-LGPL -o "$STAGE/LICENSE-libwdi.txt"
LIBUSB=$(ls -d "${CARGO_HOME:-$HOME/.cargo}"/registry/src/*/libusb1-sys-*/libusb/COPYING | sort -V | tail -1)
cp "$LIBUSB" "$STAGE/LICENSE-libusb.txt"
mkdir -p "$OUT"
rm -f "$OUT/fpvOS-Companion-win.zip"
(cd "$STAGE" && zip -q -X -r "$OUT/fpvOS-Companion-win.zip" .)
unzip -l "$OUT/fpvOS-Companion-win.zip"

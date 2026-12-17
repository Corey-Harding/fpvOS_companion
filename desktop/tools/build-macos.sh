#!/bin/bash
# The macOS app: "fpvOS Companion.app" (Tauri's bundle, ad-hoc signed, the
# license inside), zipped with the app at the top level as the page's Terminal
# one-liner needs, as fpvOS-Companion-macOS.zip in OUT (default desktop/dist).
#   desktop/tools/build-macos.sh
# Needs the Tauri CLI (cargo install tauri-cli --version '^2').
# FPVOS_BETAFPV_STOCK_PASSWORDS (comma-separated), when set, is built in (policy::secret),
# scrambled: checked below.
set -euo pipefail
DESKTOP=$(cd "$(dirname "$0")/.." && pwd)
OUT=${OUT:-$DESKTOP/dist}
cd "$DESKTOP"
[ "$(uname)" = Darwin ] || { echo "the macOS app builds on a Mac" >&2; exit 1; }

cargo tauri build --bundles app -- --locked
APP="target/release/bundle/macos/fpvOS Companion.app"
tools/no-plain-passwords.sh "$APP/Contents/MacOS/fpvos-companion"
cp ../LICENSE "$APP/Contents/Resources/LICENSE.txt"
codesign --force --deep --sign - "$APP"
codesign --verify --strict "$APP"
mkdir -p "$OUT"
rm -f "$OUT/fpvOS-Companion-macOS.zip"
ditto -c -k --keepParent "$APP" "$OUT/fpvOS-Companion-macOS.zip"
ls -la "$OUT/fpvOS-Companion-macOS.zip"

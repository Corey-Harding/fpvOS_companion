#!/bin/sh
# Builds export/hud/ (the receiver's HUD as WebAssembly, and the assets it
# draws with) from a kestrel-gnd checkout, in Docker:
#   export/wasm/build.sh KESTREL_GND_DIR LVGL_DIR UI_SRC_DIR
# LVGL_DIR: LVGL at the commit kestrel-gnd's ui_lvgl/CMakeLists.txt pins.
# UI_SRC_DIR: ChakraPetch-SemiBold.ttf and background.png, as kestrel-gnd's
# KESTREL_UI_FONT / KESTREL_UI_BACKGROUND.
# Assets come from kestrel-gnd's own bake tools, built natively in its
# kg-lead-pc image; the module from emscripten/emsdk.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=$(cd "$here/.." && pwd)/hud
kg=$(cd "$1" && pwd); lvgl=$(cd "$2" && pwd); uisrc=$(cd "$3" && pwd)
work=${WORK:-$here/.build}
mkdir -p "$work/native" "$work/wasm" "$out"
docker run --rm -v "$kg:/src:ro" -v "$lvgl:/lvgl:ro" -v "$uisrc:/ui-src:ro" -v "$work/native:/b" \
  ${KG_IMAGE:-kg-lead-pc:latest} sh -ec 'cd /b
    cmake -S /src -B . -G Ninja -DKESTREL_LVGL_TOOLS_ONLY=ON -DKESTREL_LVGL_SOURCE_DIR=/lvgl \
      -DKESTREL_GND_GIT_HASH_FALLBACK=export -DKESTREL_UI_FONT=/ui-src/ChakraPetch-SemiBold.ttf \
      -DKESTREL_UI_BACKGROUND=/ui-src/background.png >cmake.log
    ninja kestrel-ui-profiles >ninja.log 2>&1 || ninja >ninja.log 2>&1'
docker run --rm -v "$kg:/src:ro" -v "$lvgl:/lvgl:ro" -v "$here:/w:ro" -v "$work/wasm:/b" \
  ${EMSDK_IMAGE:-emscripten/emsdk:4.0.10-arm64} sh -ec 'cd /b
    emcmake cmake -S /w -B . -G "Unix Makefiles" -DCMAKE_BUILD_TYPE=Release -DKESTREL_GND_DIR=/src \
      -DKESTREL_LVGL_SOURCE_DIR=/lvgl >cmake.log
    make -j8 kestrel-hud-web >make.log 2>&1 || { grep -B2 -A6 error make.log | head -60; exit 1; }'
cp "$work/wasm/kestrel-hud-web.js" "$work/wasm/kestrel-hud-web.wasm" "$out/"
# Only what an export draws with: the canopy's wings, its font, the
# Betaflight glyphs (per profile), and the shared glyph atlases. Not the idle
# screen's scenes (a recording plays with no idle screen).
a=$work/native/ui-assets
for p in 1280x720 1920x1080; do
  mkdir -p "$out/$p"
  for f in canopy-left.kui canopy-right.kui canopy-font.kuf canopy-font-OFL.txt betaflight.kui; do
    cp "$a/$p/$f" "$out/$p/$f"
  done
done
mkdir -p "$out/menu-fonts"
cp "$a"/menu-fonts/* "$out/menu-fonts/"
( cd "$kg" && git rev-parse HEAD ) > "$out/SOURCE" 2>/dev/null || echo unknown > "$out/SOURCE"
( cd "$out" && find . -type f ! -name MANIFEST | sed 's|^\./||' | sort ) > "$out/MANIFEST"
echo "export/hud: $(cat "$out/SOURCE")"

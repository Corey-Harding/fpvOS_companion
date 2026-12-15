#!/bin/sh
# The WebAssembly HUD against the same code built natively (kestrel-gnd's
# kg-lead-pc image), on the sample recording: the overlay after 1 s must be
# the same bytes. export/wasm/parity.sh KESTREL_GND_DIR LVGL_DIR
set -eu
here=$(cd "$(dirname "$0")" && pwd); root=$(cd "$here/../.." && pwd)
kg=$(cd "$1" && pwd); lvgl=$(cd "$2" && pwd)
work=${WORK:-$here/.build}/parity; mkdir -p "$work"
cp "$root/test/fixtures/export/fpvOS_20261214_143000.mp4"* "$work/"
docker run --rm -v "$kg:/src:ro" -v "$lvgl:/lvgl:ro" -v "$here:/w:ro" -v "$root/export/hud:/hud:ro" -v "$work:/b" \
  ${KG_IMAGE:-kg-lead-pc:latest} sh -ec 'cd /b
    mkdir -p build && cd build
    [ -f build.ninja ] || cmake -S /src -B . -G Ninja -DKESTREL_LVGL_TOOLS_ONLY=ON -DKESTREL_LVGL_SOURCE_DIR=/lvgl \
      -DKESTREL_GND_GIT_HASH_FALLBACK=parity >/dev/null
    ninja kg_lvgl_view >/dev/null
    c++ -std=c++17 -O2 -I/src -I/w/parity -I/src/ui_lvgl -I/lvgl -o /b/parity /w/parity/parity.cpp /w/hud_export.cpp \
      /src/dvr/telemetry_track.cpp ui_lvgl/libkg_lvgl_view.a ui_lvgl/libkg_lvgl_core.a libkg_ui.a $(find . -name liblvgl.a | head -1) -lpthread
    cd /b && ./parity /hud/1920x1080 fpvOS_20261214_143000.mp4 1000000 16666 native.rgba'
node --input-type=module -e "
import { readFile, writeFile } from 'node:fs/promises';
import { Hud } from '$root/export/hud.js';
import { TelemetryReader } from '$root/export/telemetry.js';
const hud = await Hud.load(async (f) => new Uint8Array(await readFile('$root/export/hud/' + f)));
await hud.start(1920, 1080);
const tr = await new TelemetryReader(new Blob([await readFile('$work/fpvOS_20261214_143000.mp4.telemetry.jsonl')])).open();
let px; for (let us = 0; us <= 1000000; us += 16666) { hud.sample(await tr.at(us)); px = hud.frame(us) || px; }
const native = await readFile('$work/native.rgba');
let diff = 0; for (let i = 0; i < native.length; i++) if (native[i] !== px[i]) diff++;
console.log(diff ? 'DIFFERENT: ' + diff + ' bytes differ' : 'SAME: the WebAssembly HUD matches the native build byte for byte');
process.exit(diff ? 1 : 0);"

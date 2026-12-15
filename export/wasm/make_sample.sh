#!/bin/sh
# Makes test/fixtures/export/ (a sample recording and its telemetry sidecar)
# with make_sample.cpp over a kestrel-gnd checkout, in its kg-lead-pc image:
#   export/wasm/make_sample.sh KESTREL_GND_DIR [SECONDS]
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
kg=$(cd "$1" && pwd); seconds=${2:-3}
work=${WORK:-$here/.build}/sample; mkdir -p "$work" "$root/test/fixtures/export"
# The video: a moving test card, 1080p60 H.265 with no B-frames (a receiver's
# stream has no reordering), and a 720p60 H.264 one for the other codec.
ffmpeg -loglevel error -y -f lavfi -i "testsrc2=size=1920x1080:rate=60:duration=$seconds" \
  -c:v libx265 -preset fast -x265-params "bframes=0:keyint=60:log-level=error" -b:v 2M -f hevc "$work/in.h265"
ffmpeg -loglevel error -y -f lavfi -i "testsrc2=size=1280x720:rate=60:duration=2" \
  -c:v libx264 -preset fast -bf 0 -g 60 -b:v 1M -f h264 "$work/in.h264"
docker run --rm -v "$kg:/src:ro" -v "$here:/w:ro" -v "$work:/b" ${KG_IMAGE:-kg-lead-pc:latest} sh -ec '
  cd /src
  ui=$(sed -n "/set(KESTREL_UI_SRC/,/)/p" ui/sources.cmake | tr " ()" "\n\n\n" | grep "^ui/.*\.cpp$")
  c++ -std=c++17 -O1 -I/src -o /b/make_sample /w/make_sample.cpp $ui base/settings.cpp region/zones.cpp \
    region/zones_data.cpp region/fpv_rules.cpp ui_lvgl/hud_protocol.cpp dvr/telemetry_track.cpp dvr/mp4.cpp -lpthread
  cd /b && rm -f fpvOS_*
  ./make_sample in.h265 fpvOS_20261214_143000.mp4 60 hevc 1920 1080 && ./make_sample in.h264 fpvOS_20261214_150000.mp4 60 avc 1280 720'
for f in fpvOS_20261214_143000 fpvOS_20261214_150000; do
  cp "$work/$f.mp4" "$work/$f.mp4.telemetry.jsonl" "$root/test/fixtures/export/"
done
ls -la "$root/test/fixtures/export"

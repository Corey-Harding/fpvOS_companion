#!/bin/sh
# Builds export/hevc/ (the DVR's software H.265 decoder: FFmpeg's HEVC
# decoder alone, as WebAssembly) from an FFmpeg source tree, in Docker:
#   export/hevc-wasm/build.sh FFMPEG_DIR
# FFmpeg 7.1.1 (ffmpeg-7.1.1.tar.xz from ffmpeg.org, sha256
# 733984395e0dbbe5c046abda2dc49a5544e7e0e1e2366bba849222ae9e3a03b1),
# configured LGPL (no --enable-gpl): the decoder, its parser and libavutil,
# no assembly, no threads (no SharedArrayBuffer needed), wasm SIMD.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=$(cd "$here/.." && pwd)/hevc
ff=$(cd "$1" && pwd)
work=${WORK:-$here/.build}
mkdir -p "$work" "$out"
docker run --rm -v "$ff:/ffmpeg:ro" -v "$here:/w:ro" -v "$work:/b" \
  ${EMSDK_IMAGE:-emscripten/emsdk:4.0.10-arm64} sh -ec '
    mkdir -p /b/ff && cd /b/ff
    if [ ! -f libavcodec/libavcodec.a ]; then
      emconfigure /ffmpeg/configure --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=emnm \
        --target-os=none --arch=x86_32 --enable-cross-compile --disable-asm --disable-inline-asm --disable-x86asm \
        --disable-runtime-cpudetect --disable-autodetect --disable-everything --disable-programs --disable-doc \
        --disable-network --disable-pthreads --disable-w32threads --disable-os2threads --disable-debug --disable-stripping \
        --disable-avdevice --disable-avformat --disable-avfilter --disable-swscale --disable-swresample --disable-postproc \
        --enable-decoder=hevc --enable-parser=hevc \
        --extra-cflags="-O3 -msimd128" --extra-ldflags="-O3" >configure.log 2>&1 || { tail -30 configure.log; exit 1; }
      make -j8 libavcodec/libavcodec.a libavutil/libavutil.a >make.log 2>&1 || { grep -B2 -A8 -i error make.log | head -60; exit 1; }
    fi
    emcc -O3 -msimd128 -I. -I/ffmpeg /w/hevc_dec.c libavcodec/libavcodec.a libavutil/libavutil.a -o /b/hevc-dec.js \
      -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createHevcDecoder -sENVIRONMENT=web,worker,node \
      -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=64MB -sFILESYSTEM=0 -sSTACK_SIZE=1MB \
      -sEXPORTED_FUNCTIONS=_malloc,_free,_hd_open,_hd_close,_hd_send,_hd_flush,_hd_receive,_hd_out,_hd_width,_hd_height,_hd_pts,_hd_corrupt \
      -sEXPORTED_RUNTIME_METHODS=HEAPU8'
cp "$work/hevc-dec.js" "$work/hevc-dec.wasm" "$out/"
echo "FFmpeg $(cat "$ff/RELEASE" 2>/dev/null || echo unknown), LGPL-2.1-or-later: libavcodec (HEVC decoder and parser), libavutil" > "$out/SOURCE"

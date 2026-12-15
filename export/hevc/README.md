# The DVR's software H.265 decoder

`hevc-dec.wasm` / `hevc-dec.js`: FFmpeg's HEVC decoder (libavcodec, with its
parser and libavutil), unmodified, compiled to WebAssembly by
`export/hevc-wasm/build.sh` around `export/hevc-wasm/hevc_dec.c`. Used by
`export/hevc.js` where the browser's own decoder refuses a recording.

- FFmpeg 7.1.1, `ffmpeg-7.1.1.tar.xz` from https://ffmpeg.org/releases/
  (sha256 `733984395e0dbbe5c046abda2dc49a5544e7e0e1e2366bba849222ae9e3a03b1`).
- Configured without `--enable-gpl` or any non-free part: LGPL version 2.1 or
  later (`COPYING.LGPLv2.1`). Its source is at the address above; the build
  script and the wrapper here make the same files from it.

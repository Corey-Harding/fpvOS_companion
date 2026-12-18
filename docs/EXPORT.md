# Gallery: recordings with the HUD drawn in

The Companion's **Gallery** view (`#gallery`, formerly DVR: `#dvr` still opens it) lists the recordings on the fpvOS
receiver's card, over its USB network (or in a folder on this computer), plays one with its
HUD, and writes a copy with the HUD burned in, on the user's
computer, in the browser. It replaces the export the AR9311 receivers (Caddx
Ascent VRX, BETAFPV P1 VRX, Skyzone SteadyDigital) do on board
(kestrel-gnd `app/ascent_export.cpp`), which is slow, holds the receiver's
decoder, and is limited by its hardware.

Where the HUD comes from depends on the recording:

- **Unified recordings** (one MP4, no sidecar; see "The unified recording"
  below): the receiver records the HUD as **pixel layers** in an overlay
  track, and the Companion only composites them (`export/overlay.js`). No HUD
  logic, no renderer: a change to the HUD engine on the receiver needs no
  change here.
- **Recordings from before** (video + `.telemetry.jsonl` sidecar): drawn by
  **the receiver's own renderer**, kestrel-gnd's LVGL UI (`ui/`, `ui_lvgl/`:
  the Model, Controller, `InlineHud`, `View`, the canopy, ARENA, the
  Betaflight OSD grid) compiled to WebAssembly. For the same inputs it draws
  the same pixels as the receiver: `export/wasm/parity.sh` builds the same
  code natively and compares the overlays byte for byte. This path stays for
  those recordings only.
- A unified recording with no overlay track (overlay off on the receiver, or
  a remuxed one) is played and exported clean.

## Using it

1. Companion → **Gallery** shows every recording, newest first: with the receiver
   plugged in over USB, its card as a gallery (thumbnail, date and time,
   length, format, size, a HUD badge when it has HUD data (an overlay track
   or a sidecar), a Gyro badge when it has a gyro track, a Recording badge
   on the one being written, which cannot be opened or deleted), the card's
   free and total space above it, and **Refresh list** looks for it again.
   - **Delete**: the trash on a card, confirmed ("This can't be undone"),
     deletes the recording from the receiver with its thumbnail and HUD
     data. **Select** shows checkboxes, then **Delete N recordings (size)**
     deletes them one after another after one confirmation, saying which
     failed and why. The
   receiver's first answer can take some seconds ("Looking for the
   receiver…"). Without the receiver: take the microSD card out and **Open a folder** (the card's root,
   where the receiver writes `fpvOS_<date>_<time>.mp4`), or **Pick files**
   (recordings and their `.telemetry.jsonl`).
2. Click a recording. One on the receiver opens as soon as its HUD data is
   copied and its index read (a second or so, whatever its length): the
   editor shows its length, timeline and HUD, and plays it in software
   straight from the receiver, the pictures shown read by ranges. Meanwhile
   it is copied to this computer behind the editor (into the browser's
   private storage for this page; one copy kept at a time), its progress
   under the player (percent, size, rate, time left). Once copied it plays
   in the browser's own player from where it was, the filmstrip and the gyro
   are read, and Export is offered (until then it says "Once copied"). A
   folder's opens at once.
3. The editor: it plays with its HUD over it, a settings sheet beside it.
   - **One timeline** under the player, as in QuickTime: a play button
     (and Space), a filmstrip of the recording's pictures along it
     (`filmstrip.js`: a hidden `<video>`, or the software decoder where the
     browser refuses the recording), the playhead, and the trim's two handles
     framing the part kept, the rest dimmed. Dragging a handle moves that end and shows its picture in the
     player; dragging anywhere else moves the playhead inside the part kept;
     arrow keys move a focused handle a picture (a second with Shift). Start
     and End can also be typed, in seconds; playing stops at the end.
   - Switches for the **HUD** (off: the video alone, re-encoded; a recording
     without HUD data is always so) and the **Betaflight OSD**; segmented
     buttons for the format (H.264, plays everywhere, or H.265, smaller) and
     the quality (Compact, Original, High); and the receiver's settings file
     for its UI preferences. For a unified recording the Betaflight OSD and
     settings rows are hidden: the overlay is what the goggles drew, as
     chosen on the receiver.
   - **Recording** details, for a unified recording: from its JSON track's
     header the build, the start time (only when the receiver's clock was
     set), the receiver, the air unit (model, sensor, radio firmware, camera
     angle, readout and exposure time), the HUD settings, the IMU, and the
     receiver's settings text (folded). **Gyro**: the sample count and rate,
     "This MP4 is Gyroflow-ready", and **Save .gcsv**. **Flight data**:
     **Save CSV** of the recorded readings.
   - **Export** (the file is named `-hud` with the HUD, `-cut` when trimmed,
     `-copy` for neither; the button's tooltip says it): choose where to save
     it (Chrome, Edge), or it is downloaded when done (Safari). While it runs
     the button is the progress bar, disabled: filled to the part done, the
     percentage over the time left, and Cancel under it.
   **← All recordings** goes back to the list.

A trim starts decoding at the key picture before its start (one a second on
the receivers) and keeps the pictures that start inside it; the copy starts
at 0.

## The receiver's card over its USB network

The receiver's USB is also a network adapter (the Ascent VRX Pro: CDC-NCM
beside the serial port, the receiver at 192.168.3.1, fpvOS `S30usbgadget`;
macOS, Windows 10+ and Linux take it without a driver). The page reads the
card from kestrel-gnd's web server there (`export/receiver-http.js`), nothing
over the serial link (it gave 0.6 MB/s at best on a VRX Pro, and lost
bytes):

- `GET /api/recordings` lists the recordings, each with `telemetry`, its HUD
  data's size in bytes (0 for none; from a kestrel-gnd that does not say, a
  HEAD asks). The one being written is left out.
- `GET /dvr/<name>` with Range reads a recording or its
  `.mp4.telemetry.jsonl`, 4 MiB a request at most (see "Reads" below).
- `GET /thumb/<name>`: its thumbnail, made by the receiver on demand (202
  with `Retry-After: 1` until it is ready, which an `<img>` sees as an
  error). The page shows a gray card meanwhile and asks again a second later,
  three at a time at most, 30 times at most each.
- `DELETE /dvr/<name>`: the recording, its thumbnail and HUD data (200; 409
  for the one being written; 404 gone already, taken as deleted). After
  deleting, the page reads the list again for the card's space only.
- `card`, `free` and `total` in `/api/recordings` (kestrel-gnd a4efa991):
  the card's space in bytes; the line is hidden while kestrel-gnd does not
  send them. `card: false` (free and total 0): the page says the receiver
  has no card in it.
- kestrel-gnd (from b02e3a57) sends CORS headers for the Companion's origins
  only, the page being on another one (localhost, GitHub Pages):
  `Access-Control-Allow-Origin` the request's, `Vary: Origin`, Range allowed
  and Content-Range exposed, a preflight answered with Chrome's
  `Access-Control-Allow-Private-Network`. An older kestrel-gnd does not, and
  the page finds no receiver. Deleting needs `DELETE` in the preflight's
  allowed methods (a later kestrel-gnd); until then Chrome refuses it and
  the page says the receiver does not allow deleting from this page.

What the VRX Pro does, and the page allows for: the first request after an
idle spell takes 3 to 9 s, so the list waits 20 s for its answer; about a
third of the reads have their last few KB come 10 to 25 s late, so a read
is ended only when nothing has come for 8 s, then asked again from the byte
it got to (six requests in a row bringing nothing stop the copy, saying
so). The copy screen says when the receiver is slow to answer. Where no
receiver answers, the page says so, with Refresh and Open a folder.
`?dvrHost=` points it at another address (the browser check's server).

### Reads

All of a receiver's requests go through its lanes (`Lanes` in
`receiver-http.js`): six at once, as many as a browser opens to one host over
HTTP/1.1 (a seventh would wait inside the browser, unseen, while its stall
timer runs). A copy (`copies.js`) reads 4 MiB pieces, five in flight, written
in order; the sixth lane is kept for the editor (the index, the pictures
shown while copying), whose reads also go before any copy read still
waiting. A read that stalls is asked again from the exact byte it got to.

Measured on a P1 Nano VRX from a Mac, a 440 MB recording (364 s), over its
USB network (CDC-NCM):

- before (kestrel-gnd reading 64 KiB a turn on its one thread; this page
  copying with four 1 MiB reads, then opening): copied in 63 s (6.7 MB/s),
  the preview only then; kestrel-gnd's CPU from 15 to 35-48 % of its two
  cores, the screen's late pictures from 1.5 to 4-8 %;
- the USB network's round trip grows from 1 ms to some 18 ms under load,
  which holds one connection with a small send buffer to a few MB/s;
  kestrel-gnd on the Nano alone serves ~15 MB/s from the card;
- after (kestrel-gnd's sender thread, dvr-web-speed 119a1463; these lanes):
  copied in 37 s from Node (11.5 MB/s), 42 s in Chrome (10.6 MB/s); in
  Chrome the editor open 1.1 s after the click and the first picture drawn
  (software, from the receiver) at 3.5 s, whatever the length;
  kestrel-gnd's CPU 30-38 % while copying, about half as much a megabyte;
  the screen's late pictures still 3-9 % while copying (0.7-2 % idle), with
  the camera brought back into step a few times: the USB network's own work
  (the NCM gadget, TCP), not the sender, which runs at nice 10. A rate cap on
  the receiver would trade copy speed for it; not done.

The served page on `https://` reading `http://192.168.3.1` is mixed content:
Chrome allows it only through its local network access permission, other
browsers likely not at all; `http://localhost` is not affected.

## When the browser cannot decode a recording

On a Mac, Chrome's `<video>` and WebCodecs (and Safari's) decode H.265 with
VideoToolbox, which refuses any picture with radio damage and every picture
that depends on it, and the `<video>` then stops for good
(`PIPELINE_ERROR_DECODE`). The receivers record one key picture, then intra
refresh: a damaged key picture and nothing plays. A Chromium without H.265
cannot decode it at all.

So the Gallery has its own decoder: FFmpeg's HEVC decoder in WebAssembly
(`export/hevc/`, 1.1 MB, LGPL-2.1; built by `export/hevc-wasm/build.sh` from
FFmpeg 7.1.1, see `export/hevc/README.md`), behind `export/hevc.js`. It shows
damaged pictures as the ffmpeg tool does (its pictures are byte for byte
those of `ffmpeg -threads 1`), and the picture heals as the refresh sweeps
over it. One picture comes out for every picture in: one the decoder drops is
the one before it again, so the export keeps its count and timing. No
threads (no SharedArrayBuffer, no special headers), wasm SIMD.

- **Export** (`pipeline.js`): H.265 is decoded in software from the start on
  macOS, and wherever the browser has no H.265 decoder; elsewhere by
  WebCodecs, and in software from where that fails (an error, or pictures
  lost), going on from the picture after the last one encoded. The progress
  says "decoding in software", and so does the result.
- **Preview** (`soft-player.js`, `soft-preview-worker.js`): when the `<video>`
  fails, the pictures are decoded in software in a worker and drawn on a
  canvas in its place, from the time it had reached, with the same HUD, the
  trim's end kept, on the same timeline, without a word about it. It plays as fast as
  it decodes (pictures dropped to keep time when it is faster). An H.264
  recording the browser cannot play says so.
- **Starting anywhere**: decoding from the one key picture would take minutes
  to reach a late picture. Started anywhere, FFmpeg's pictures are those of a
  decode from the start after 41 pictures (a SteadyDigital recording, its
  refresh period), so the export starts 2 s before the trim's start and a
  preview jump 1 s before the picture asked for.

Measured on a Mac (Apple silicon, Chrome 156) with a SteadyDigital recording
(1080p60 Main, 4 slices a picture, its key picture damaged): decoding alone
64 pictures/s (Node); the export with the HUD, H.264 out, 70 pictures/s (1.2×
real time), the whole 79 s without the HUD at 59 pictures/s; the preview
plays in real time drawing 54 of the 60 pictures a second, and a jump takes
1 s.

## The unified recording

Receivers write one MP4 with extra tracks and no sidecar (format spec:
fpvOS `docs-notes/kestrel-mp4-format.md`, reference remuxer
`docs-notes/ref/kestrel_remux.py`). `export/mp4-demux.js` finds the tracks by
sample entry and mime, never by track ID, and reads their samples with
`Blob.slice`:

| Track | Sample entry | Read by | Used for |
| --- | --- | --- | --- |
| video | `hvc1` / `avc1` (`vide`) | `mp4-demux.js` | played and exported as before (its IMU SEI are gone) |
| gyro | `gpmd` (GPMF) | `gpmf.js` | the Gyro row, `.gcsv`; carried into exports |
| HUD overlay | `mett`, `application/vnd.fpvos.overlay` | `overlay.js` | drawn over the preview and into exports with the HUD |
| metadata | `mett`, `application/vnd.fpvos.meta+json` | `meta.js` | the details (header), CSV; carried into exports |

Other tracks (another `meta`, a timecode) are passed over; audio and a
second video track are still refused. An unfinished recording (fragmented:
`moof`) is still refused as before.

- **Overlay** (`overlay.js`): each sample is one frame's changes (define,
  image rects deflated with zlib and inflated with
  `DecompressionStream('deflate')`, offset, opacity + tint, show). The layers
  are drawn in z order (then id) at `(x + dx, y + dy)` with their opacity as
  `globalAlpha` and the tint multiplied into their pixels; a layer's canvas is
  made again only when its pixels or tint change. Seeking goes back to the
  sync sample at or before the time (the track's `stss` when it has one, else
  each sample's flags byte, read once and kept) and applies forward; playing
  applies only the next samples. The preview draws on the overlay canvas over
  the `<video>` (or the software player), again only when the layers change;
  the export draws on the picture's canvas before encoding.
- **Gyro** (`gpmf.js`): the GPMF exactly as `kestrel_remux.py`'s
  `gpmf_sample` writes it (DEVC, DVID, DVNM, STRM with STMP, TSMP, STNM,
  SIUN, SCAL, GYRO / ACCL `s[n][3]`). A row's time is its sample's STMP and
  the rows spread evenly to the next sample's STMP (the last sample at the
  mean rate). `.gcsv` (Gyroflow 1.3): `t` in µs on the video's timeline, the
  raw int16 values with `gscale` = 1 / SCAL (rad/s) and `ascale` = 1 / (SCAL
  × g), orientation `XYZ` (the values are in the camera's axes already),
  `frame_readout_time` from the header's `air.readout_us`, the camera angle
  in the note, `timestamp` from `started` when the clock was valid.
- **Metadata** (`meta.js`): sample 0 the header, then the readings that
  changed. The CSV has a column per reading (`text.*` flattened, `msp` left
  out), a row per sample, each value carried forward.

### Exports keep the data tracks

The export re-encodes the pictures in every case (also `-copy`, the video
alone), but keeps each picture's time, so the data tracks still line up.
The choice: **copy them into the export**, not drop them (`export/tracks.js`,
`Mp4Writer.addDataTrack`; the tracks are written after the video in the
same `mdat`, with their own `stsd` and handler name as they were):

- the whole recording (`-copy`, `-hud`): each sample as it was, same times;
- a cut (`-cut`, `-hud-cut`): the gyro's rows inside the cut in one-second
  GPMF samples, STMP moved to the copy's timeline; the JSON header with
  `cut: {from_us}` and `started` moved by the cut, at one tick the readings'
  state at the cut's start, then the readings inside (their `msp` times
  moved); the overlay's sync sample before the cut joined with the samples up
  to the cut into one sync sample at 0, then the samples inside;
- with the HUD drawn in, the overlay track is left out (it is in the pixels).

The result says what was kept ("Kept in it: gyro, metadata
(Gyroflow-ready)") and what was not, and why. A track that cannot be carried
(damaged) is left out with its reason; the export itself goes on. Note that
a copy with the HUD drawn in still carries the gyro: Gyroflow would then move
the HUD with the picture, so stabilize the recording itself or a copy
without the HUD.

### What was removed, what remains

- Removed for unified recordings: the sidecar, the wasm HUD module (not even
  loaded: the export worker loads it only for a sidecar recording), the
  Betaflight OSD switch and the settings file (the overlay is pixels).
- Remains for recordings from before: everything below (sidecar,
  `telemetry.js`, `hud.js` and `export/hud/`), unchanged.

## What a recording is (before the unified recording)

An AR9311 receiver (kestrel-gnd `dvr/stream_recorder.cpp`) writes:

- `fpvOS_YYYYMMDD_HHMMSS.mp4`: one H.265 video track (`hvc1`), muxed by
  minimp4 (`dvr/camera_track.cpp`): fragmented while recording (a power cut
  loses a second at most), made plain when it stops (ftyp, mdat, moov at the
  end), 90 kHz timescale, every picture its own duration, no reordering (no
  `ctts`), no audio. 1080p60 normally; the stream's SPS gives the size, so a
  720p air unit gives 720p.
- `fpvOS_YYYYMMDD_HHMMSS.mp4.telemetry.jsonl` beside it
  (`dvr/telemetry_track.cpp`): a header line
  `{"format":"kestrel.telemetry","version":1,"timebase":"mp4_microseconds","hud_codec":1}`,
  then one JSON line per change at the picture's time `t_us`: a `snapshot`
  (the whole state, at least every 2 s) or an `update` (what changed). The
  state is `values` (numbers: `osd.fresh`, `motion.dx/dy/bank_rad`,
  `link.warning`, the flight's and link's readings), `text` (`clock`, FC and
  VTX names), `grid` (the 53×20 Betaflight OSD glyphs, `grid_updates` for
  changes) and `hud_v1`: hex of the HUD's IPC encoding
  (`ui_lvgl/hud_protocol.cpp`, `HudData`: the panels, metrics, ARENA's
  panels, and since the canopy's spots each spot's `canopy::PanelContent`;
  older recordings decode through `legacy_content`). The receiver records it
  from the same `Controller::hud_data()` it draws live (`app/recorded_hud.hpp`).

The VRX Pro (GLES HUD) records no telemetry: its recordings are listed with
no HUD data and cannot be exported with one.

## Pipeline

```text
File (card or folder; File System Access API, <input type=file> fallback)
 ├─ export/mp4-demux.js     moov only, read with Blob.slice: samples' offsets, sizes, 90 kHz times;
 │                          the unified recording's data tracks by sample entry + mime
 ├─ export/overlay.js       unified: the overlay layers (or, from before:)
 ├─ export/telemetry.js     the sidecar, read in 1 MiB chunks; snapshots indexed for going back
 └─ export/pipeline.js      in a Worker (export/export-worker.js), a few pictures in flight:
      VideoDecoder (H.265/H.264, the recording's hvcC/avcC)
        → OffscreenCanvas: the picture, then the HUD overlay over it
            unified: export/overlay.js, the recorded layers in z order
            before:  export/hud.js → export/hud/kestrel-hud-web.wasm (the receiver's View, its assets in MEMFS)
        → VideoEncoder (H.264 High or H.265 Main, a key picture each second)
        → export/mp4-mux.js: ftyp, mdat (64-bit size patched at the end), moov; co64 past 4 GiB;
            after the pictures, the data tracks (export/tracks.js: copied, or cut)
        → FileSystemWritableFileStream (written as it goes), or Blob parts (download at the end)
```

Per picture, as `kestrel-export` does: the telemetry state at the picture's
time (none if the last entry is over 2.5 s old; a snapshot stored empty
because it failed while recording keeps the last one shown), the HUD decoded
again only when its bytes change, LVGL's clock at 1 s + the picture's time,
`View::update`, `lv_refr_now`. The Model is set up the same way:
`GalleryPlayback`, HUD shown, playback controls hidden, playing.

Nothing but the index is held: pictures are read, decoded, drawn, encoded and
written a few at a time, so a recording of any length goes through. Memory is
the index (12 bytes a picture), a handful of decoded pictures, and the HUD
module (128 MB of WebAssembly memory, its assets included).

The preview plays the recording in a `<video>` and draws the HUD for each
shown picture's media time (`requestVideoFrameCallback`) on a canvas over it.

## Matches the on-board export

- The HUD: the same code, byte-identical overlays (parity.sh), the same
  sample selection and freshness rules, the same refusals (720p and 1080p
  only, reordered video, missing/damaged telemetry, a recording with no usable
  HUD snapshot).
- Timing: every picture keeps its recorded duration (90 kHz ticks, rounded
  on cumulative boundaries as `ExportSource` does); a key picture each second
  (the receiver's GOP is the frame rate).
- The name: `<recording>-hud.mp4` (the receiver adds 6 random characters).
- Output is plain MP4, one video track, no audio (with a unified
  recording's data tracks beside it, see above).

## Differences and what is missing

- **Encoder**: the receiver writes H.265 at 8 Mbit/s. Here H.264 is the
  default (plays everywhere), H.265 where the browser can encode it. The
  bitrate defaults to the recording's own (at least 8 Mbit/s; H.264 1.5×
  that); "Higher" and "Smaller file" scale it.
- **UI preferences**: the receiver passes its settings file, so its UI
  preferences (SHOW BETAFLIGHT OSD, the clock, HUD reactivity, UI scale, ...)
  apply. The receiver's card does not carry that file: here the receiver's defaults
  apply unless its settings file is picked; Betaflight OSD has its own switch.
  The HUD's own look (theme, text scale, layout, ARENA) is in the recording
  and needs nothing.
- **Colour**: the browser converts the decoded picture to RGB for the canvas
  and back to YUV for the encoder; the receiver composes in YUV (GE2D).
  Expect at most a slight shift in saturation.
- **HUD style VECTOR**: the module can draw it (`Hud.start(..., {vector:
  true})`), but the view does not offer it; the receivers ship the canopy.
- **Audio**: recordings have none, so exports have none.
- **Speed**: about 2–4× real time for 1080p60 on an Apple Silicon Mac in
  Chrome (the sample: 3 s in 1.2–1.4 s), against well under real time on the
  receiver.
- **Unfinished recordings** (fragmented: the receiver lost power while
  recording) are refused with a note: the receiver repairs them at its next
  start (`dvr_recover.cpp`); this page does not.
- Speed changes and several ranges: not yet.
- **VRX Pro** recordings: no telemetry, see above.

## Browsers

| Browser | Plays/decodes H.265 | Encodes | Writes as it goes | Works |
| --- | --- | --- | --- | --- |
| Chrome / Edge, desktop (macOS, Windows with HEVC hardware) | yes (hardware) | H.264, H.265 (where hardware has it) | yes (`showSaveFilePicker`) | yes |
| Chrome / Edge, Linux | usually no (no HEVC decoder) | H.264 | yes | H.264 recordings only |
| Safari 17+ (macOS) | yes | H.264, H.265 | no (download at the end: the whole file in memory) | yes, smaller files |
| Firefox | no H.265 in WebCodecs | H.264 | no | no (AR9311 recordings are H.265) |

Only the built-in browser pane (Chromium, macOS) has been checked end to end
so far; the table's other rows are from the browsers' documentation.

## Building the HUD module

`export/hud/` is built from a kestrel-gnd checkout and committed (as
`assets/` is): its `SOURCE` names the kestrel-gnd commit, `MANIFEST` its files.

```bash
export/wasm/build.sh KESTREL_GND_DIR LVGL_DIR UI_SRC_DIR
```

- `KESTREL_GND_DIR`: kestrel-gnd (built from the `hud-config` branch).
- `LVGL_DIR`: LVGL at the commit `ui_lvgl/CMakeLists.txt` pins
  (7f07a129e8d7).
- `UI_SRC_DIR`: `ChakraPetch-SemiBold.ttf` and `background.png`, as
  kestrel-gnd's `KESTREL_UI_FONT` / `KESTREL_UI_BACKGROUND`.

It runs two Docker images: kestrel-gnd's `kg-lead-pc` (its own asset bake
tools, natively: the canopy's wings, fonts, Betaflight glyphs; not the idle
screen's scenes, which a recording never shows) and `emscripten/emsdk:4.0.10`
(`export/wasm/CMakeLists.txt`: kestrel-gnd's `ui/sources.cmake` and
`ui_lvgl/` as they are, plus `export/wasm/hud_export.cpp`, the export's
drawing half with a C API). `export/wasm/shim/` declares the Linux headers the
receiver's code includes for its framebuffer, input and shared buffers, none
of which an export reaches.

Licences: kestrel-gnd and this app are GPL-3.0; LVGL is MIT; the fonts are
OFL (their notice is in `export/hud/*/canopy-font-OFL.txt`). The MP4 muxer
and demuxer are this repository's own.

## Tests

- `node --test test/export.test.mjs`: the demuxer and telemetry reader on the
  sample recordings, the muxer (read back, and by ffprobe where installed),
  and the WebAssembly HUD (both blades drawn, the middle clear, no telemetry
  draws nothing, an empty snapshot keeps the last, a settings file turns the
  Betaflight OSD on, 720p's profile).
- the same file: a trim's range (`trimRange`) and the names of the copies;
  a long serial reply in 64-byte reads (the frame parser).
- the same file, the card over the USB network against a local server that
  answers as kestrel-gnd's does: listed with its HUD data (from the list's
  `telemetry`, and from HEAD for an older one), read by ranges byte for
  byte, a recording being written left out, a missing file said, no server
  is null; a list answered 3 s late; reads whose last 4 KB never come (each
  goes on from the byte it got to, none asking more than a piece); a receiver
  that stops answering, a copy canceled; the card's space and the recording
  being written in the list (no space said: none; no card: said, no
  space); deleting (gone with its
  HUD data, 409 while recording, 404, a 500 with the receiver's reason, no
  receiver).
- `node --test test/receiver-reads.test.mjs`: the lanes (six at once, a copy
  five, the editor's reads first, a canceled wait); a copy against a slow
  local receiver (five copy reads at once, never more than six, the
  editor's small reads meanwhile not waiting behind it); a worker's file
  read through the page (`port-file.js`), errors said; a recording's index
  read by ranges through it (a few small reads, not the file).
- `test/browser-check.mjs` → `exportView()`: a receiver web server on another
  port allowing only the page's origin (CORS, preflight), the samples on its
  card: the Gallery card on the home page, the gallery (the order, the space, the
  Recording and HUD badges, no trash on the one being written; thumbnails
  answered 202 first, then shown, eight requests for four, three at once at
  most; the one being written does not open), one clicked: its HUD data
  copied with its progress, then the editor before the recording is copied
  (its facts from the index, its first picture drawn in software from the
  receiver, the copy's progress under it, Export waiting "Once copied"),
  then copied (the browser's own player, from the copy), the editor, trimmed to its middle second and
  exported with its HUD (60 pictures, 1.0 s); the other exported without the
  HUD (120); read back (skipped with a note in a Chromium without H.265);
  deleting one (the confirmation's words, Cancel keeps it, OK deletes it);
  select mode (no checkbox on the one being written, the button's count and
  size, one confirmation, the second delete failing with its reason said and
  its card kept); a folder's recording straight to the editor; a receiver
  with no card (said, no space, no Select); no receiver answering.
- the same file, the software H.265 decoder: a clean recording and a damaged
  one (`sd-damaged.mp4`: a SteadyDigital's first second, its key picture
  damaged) picture for picture as FFmpeg decodes them; a picture the decoder
  drops repeated, the count and times kept; where decoding starts, and
  started there the pictures those of a decode from the start; the export's
  switch with WebCodecs played by stand-ins (the browser's decoder failing
  at its 30th picture: every picture encoded once, in order; no H.265 decoder
  at all: software from the start; H.264: said; software asked for).
- `test/browser-check.mjs` → `exportView()`, the damaged recording: played in
  software (the `<video>` refuses it on macOS; forced where it plays it), a
  jump, played to its end, exported with its HUD in software (60 pictures).
- `export/wasm/parity.sh KESTREL_GND_DIR LVGL_DIR`: WebAssembly against
  native, byte for byte.
- `test/export.test.mjs`, the unified recording (`unified:` tests): the
  committed synthetic recording is what `test/unified-sample.mjs` makes; its
  tracks found by sample entry and mime, the video byte for byte the
  sample's, an unknown mime passed over; the JSON header, readings, details
  and CSV; the overlay decoded and composited (z order, offset, opacity,
  tint, hidden, a sync sample dropping layers, refusals) while playing and
  at jumps either way, samples joined; the synthetic gyro (count, scale,
  times, `.gcsv`); `sd-unified.mp4` (a SteadyDigital flight remuxed by
  `kestrel_remux.py`, 122 MB, not committed: `SD_UNIFIED=path`, skipped when
  absent): 79 GPMF samples, 78 283 rows, SCAL 939 / 104, STMP 8 132 to
  78 000 641 µs, 992.6 Hz, the header; the tracks carried into exports (whole
  byte for byte, ffprobe; cut and re-timed; the overlay left out when drawn
  in); an export with WebCodecs stand-ins drawing the layers on each picture.
- `test/browser-check.mjs` → `unifiedRecording()` (`ONLY=unifiedRecording`
  runs it alone, `ONLY=exportView,unifiedRecording` both): the HUD and Gyro
  badges, the HUD switch and no Betaflight OSD row, the details, the overlay's
  pixels on the preview canvas at 1.2 s and at 1.7 s after a jump back, the
  `.gcsv` and CSV, exported trimmed with the HUD (72 pictures, gyro and
  metadata kept, the overlay not) and whole without it (all three kept).

`test/fixtures/export/fpvOS_20261214_170000.mp4` is the unified sample:
the H.265 sample's pictures as they are, with a synthetic GPMF track (1 kHz,
3 s), an overlay track (three layers: a sync sample at 0 and 2 s, a move, an
image change, a hide, a show; see `test/unified-sample.mjs`) and a JSON
track (a full header, readings every 0.1 s). `node test/unified-sample.mjs`
makes it again. It will be joined by a fixture from the receiver's own
overlay writer once one exists.

The sample recordings (`test/fixtures/export/`) are made by
`export/wasm/make_sample.sh KESTREL_GND_DIR`: a moving test card from ffmpeg
(1080p60 H.265 and 720p60 H.264, no B-frames), muxed by the receiver's
minimp4 as `CameraTrack` does, with a telemetry sidecar written by the
receiver's `TelemetryWriter` from its `Controller::hud_data()` on a simulated
flight. A real recording from a receiver's card should be checked too before
this ships.

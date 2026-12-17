// Export (export/): the recording's index, its telemetry, the muxer, and the
// receiver's HUD renderer (WebAssembly) on the sample recordings that
// export/wasm/make_sample.sh makes with kestrel-gnd's own code.
// The WebCodecs half runs in a browser: test/browser-check.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readRecording, sampleUs, sampleTicks90k } from '../export/mp4-demux.js';
import { TelemetryReader, apply, GRID_CELLS } from '../export/telemetry.js';
import { Mp4Writer, memorySink } from '../export/mp4-mux.js';
import { Hud } from '../export/hud.js';
import { exportName, trimRange } from '../export/pipeline.js';

const fixture = (name) => new URL(`./fixtures/export/${name}`, import.meta.url);
const blob = async (name) => new Blob([await readFile(fixture(name))]);
const HEVC = 'fpvOS_20261214_143000.mp4', AVC = 'fpvOS_20261214_150000.mp4';

test('a receiver recording\'s index: H.265 1080p60, as the receiver muxed it', async () => {
  const rec = await readRecording(await blob(HEVC));
  assert.equal(rec.fragmented, false);
  assert.equal(rec.codec, 'hevc');
  assert.match(rec.codecString, /^hvc1\.1\.6\.L\d+\.[0-9A-F]+/);
  assert.deepEqual([rec.width, rec.height, rec.timescale, rec.count], [1920, 1080, 90000, 180]);
  assert.equal(rec.durationUs, 3000000);
  assert.equal(rec.samples[0].key, true);
  assert.equal(rec.samples.filter((s) => s.key).length, 3);   // keyint 60
  assert.equal(sampleUs(rec, 1), 16666);
  assert.equal(sampleTicks90k(rec, 1), 1500);
  // Pictures are length-prefixed NALs that fill each sample exactly.
  const bytes = new Uint8Array(await readFile(fixture(HEVC)));
  for (const s of rec.samples.slice(0, 5)) {
    let at = s.offset;
    while (at < s.offset + s.size) {
      const n = (bytes[at] << 24 | bytes[at + 1] << 16 | bytes[at + 2] << 8 | bytes[at + 3]) >>> 0;
      at += 4 + n;
    }
    assert.equal(at, s.offset + s.size);
  }
});

test('an H.264 720p recording reads too', async () => {
  const rec = await readRecording(await blob(AVC));
  assert.equal(rec.codec, 'avc');
  assert.match(rec.codecString, /^avc1\.[0-9a-f]{6}$/);
  assert.deepEqual([rec.width, rec.height, rec.count], [1280, 720, 120]);
});

test('a recording still fragmented (power cut) or not an MP4 is refused or flagged', async () => {
  const moof = new Uint8Array([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0,
    0, 0, 0, 8, 109, 111, 111, 102]);
  assert.deepEqual(await readRecording(new Blob([moof])), { fragmented: true });
  await assert.rejects(readRecording(new Blob([new Uint8Array(40)])), /MP4|moov/);
});

test('telemetry: header, snapshots and updates, freshness, going back', async () => {
  const tr = await new TelemetryReader(await blob(`${HEVC}.telemetry.jsonl`)).open();
  const first = await tr.at(0);
  assert.equal(first.us, 0);
  assert.equal(first.state.grid.length, GRID_CELLS);
  assert.ok(first.state.hud.length > 100);
  assert.equal(String.fromCharCode(...first.state.grid.slice(55, 67)), 'FPVOS SAMPLE');
  const later = await tr.at(2500000);
  assert.ok(later.us <= 2500000 && later.us > 2400000);
  assert.ok(tr.index.length >= 2, 'snapshots indexed');
  const back = await tr.at(100000);
  assert.ok(back.us <= 100000);
  assert.equal(tr.error, '');
  // 2.5 s after the last entry there is nothing (TelemetryReader::at).
  assert.equal(await tr.at(3000000 + 2600000), null);
});

test('telemetry: a damaged or foreign sidecar is refused', async () => {
  await assert.rejects(new TelemetryReader(new Blob(['{"format":"other"}\n'])).open(), /Unsupported telemetry format/);
  const header = '{"format":"kestrel.telemetry","hud_codec":1,"timebase":"mp4_microseconds","version":1}\n';
  const tr = await new TelemetryReader(new Blob([header, '{"t_us":0,"type":"update","data":{}}\n'])).open().catch((e) => e);
  assert.match(String(tr.message || tr), /snapshot/);
  // A last line cut short (power cut) is never applied.
  const cut = await new TelemetryReader(new Blob([header,
    '{"t_us":0,"type":"snapshot","data":{"values":{"a":1}}}\n{"t_us":5,"type":"update","data":{"values":{"a":2}'])).open();
  assert.equal((await cut.at(10)).state.values.get('a'), 1);
  assert.throws(() => apply({}, { hud_v1: 'zz' }, true), /Invalid recorded HUD/);
});

test('the muxer writes an MP4 the demuxer (and ffprobe, where there is one) reads back', async () => {
  const sink = memorySink();
  const avcC = Uint8Array.from([1, 0x64, 0, 0x28, 0xff, 0xe1, 0, 4, 0x67, 0x64, 0, 0x28, 1, 0, 4, 0x68, 0xee, 0x3c, 0x80]);
  const mux = new Mp4Writer(sink, { width: 1920, height: 1080, codec: 'avc' });
  for (let i = 0; i < 10; i++) await mux.add(Uint8Array.from([0, 0, 0, 2, i ? 0x41 : 0x65, i]), i === 9 ? 1499 : 1500, i % 5 === 0, i ? null : avcC);
  const size = await mux.finish();
  const file = sink.blob();
  assert.equal(file.size, size);
  const rec = await readRecording(file);
  assert.deepEqual([rec.width, rec.height, rec.count, rec.codecString], [1920, 1080, 10, 'avc1.640028']);
  assert.deepEqual(rec.samples.map((s) => s.key), [true, false, false, false, false, true, false, false, false, false]);
  assert.equal(rec.samples[9].duration, 1499);
  assert.deepEqual(rec.description, avcC);
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height,nb_frames', '-of', 'csv=p=0', '-'],
    { input: Buffer.from(await file.arrayBuffer()) });
  if (!probe.error) assert.equal(probe.stdout.toString().trim(), 'h264,1920,1080,10');
});

test('the receiver\'s HUD, compiled to WebAssembly, draws the recorded HUD', async () => {
  const hud = await Hud.load(async (f) => new Uint8Array(await readFile(new URL(`../export/hud/${f}`, import.meta.url))));
  await hud.start(1920, 1080);
  const tr = await new TelemetryReader(await blob(`${HEVC}.telemetry.jsonl`)).open();
  let px = null;
  for (let us = 0; us <= 1000000; us += 16666) {
    hud.sample(await tr.at(us));
    px = hud.frame(us) || px;
  }
  assert.ok(hud.hadHud());
  const alpha = (x, y) => px[(y * 1920 + x) * 4 + 3];
  const covered = (x0, y0, x1, y1) => {
    let n = 0;
    for (let y = y0; y < y1; y += 4) for (let x = x0; x < x1; x += 4) n += alpha(x, y) > 0;
    return n;
  };
  assert.ok(covered(0, 780, 500, 1060) > 1000, 'left blade drawn');
  assert.ok(covered(1420, 780, 1920, 1060) > 1000, 'right blade drawn');
  assert.equal(covered(600, 300, 1300, 700), 0, 'the middle stays clear');
  // No sample: nothing (a recording's stretch with no telemetry).
  hud.sample(null);
  const blank = hud.frame(1016666) || px;
  assert.equal(blank.some((v, i) => i % 4 === 3 && v), false);
  // A snapshot stored empty (it failed while recording) keeps the last one shown.
  const last = await tr.at(1000000);
  hud.sample({ id: 999999, us: 1033332, state: { ...last.state, hud: new Uint8Array(0) } });
  const kept = hud.frame(1033332);
  assert.ok(kept && kept.some((v, i) => i % 4 === 3 && v));
  hud.close();
  // A receiver settings file is taken (Betaflight OSD on): the OSD's text appears.
  await hud.start(1920, 1080, { settings: 'bf_osd: 1\n' });
  const tr2 = await new TelemetryReader(await blob(`${HEVC}.telemetry.jsonl`)).open();
  let withOsd = null;
  for (let us = 0; us <= 200000; us += 16666) { hud.sample(await tr2.at(us)); withOsd = hud.frame(us) || withOsd; }
  let top = 0;
  for (let y = 40; y < 140; y += 2) for (let x = 60; x < 700; x += 2) top += withOsd[(y * 1920 + x) * 4 + 3] > 0;
  assert.ok(top > 100, 'Betaflight OSD line drawn');
  hud.close();
});

test('720p uses its own profile; other sizes are refused', async () => {
  const hud = await Hud.load(async (f) => new Uint8Array(await readFile(new URL(`../export/hud/${f}`, import.meta.url))));
  await hud.start(1280, 720);
  hud.close();
  await assert.rejects(hud.start(640, 480), /720p and 1080p/);
});

test('exports are named as the receiver names them', () => {
  assert.equal(exportName('fpvOS_20261214_143000.mp4'), 'fpvOS_20261214_143000-hud.mp4');
  assert.equal(exportName('a.mp4', { trimmed: true }), 'a-hud-cut.mp4');
  assert.equal(exportName('a.mp4', { withHud: false, trimmed: true }), 'a-cut.mp4');
  assert.equal(exportName('a.mp4', { withHud: false }), 'a-copy.mp4');
});

test('a trim: the pictures kept, decoded from the key picture before them', async () => {
  const rec = await readRecording(await blob(HEVC));   // 180 pictures at 60 a second, a key picture every 60
  assert.deepEqual(trimRange(rec), { from: 0, first: 0, end: 180 });
  // 1.0 s to 2.0 s: pictures 60 to 119, 60 a key picture
  assert.deepEqual(trimRange(rec, 1000000, 2000000), { from: 60, first: 60, end: 120 });
  // 1.5 s to the end: decoding starts at the key picture before (60)
  assert.deepEqual(trimRange(rec, 1500000), { from: 60, first: 90, end: 180 });
  // a start past the end keeps the last picture
  assert.deepEqual(trimRange(rec, 9e9), { from: 120, first: 179, end: 180 });
});

// -------------------------------------------------- the serial frame parser --
import { CMD, FrameParser, encodeFrame } from '../transports/ascent.js';

test('a long reply in USB-sized reads: parsed whole, without copying it at every read', () => {
  const payload = new Uint8Array(60 * 1024).map((_, i) => i * 7);
  const frame = encodeFrame({ cmd: CMD.GET_CONFIG, seq: 9, payload, type: 2 });
  const p = new FrameParser();
  const started = Date.now();
  const got = [];
  for (let i = 0; i < frame.length; i += 64) got.push(...p.push(frame.subarray(i, i + 64)));
  assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
  assert.equal(got.length, 1);
  assert.equal(got[0].crcOk, true);
  assert.deepEqual(got[0].payload, payload);
  assert.equal(p.buffered, 0);
  // and a frame after it, split across the same read
  const two = new Uint8Array([...frame.subarray(frame.length - 10), ...encodeFrame({ cmd: CMD.GET_CONFIG, seq: 10, payload: new Uint8Array(4), type: 2 })]);
  const q = new FrameParser();
  q.push(frame.subarray(0, frame.length - 10));
  assert.equal(q.buffered, frame.length - 10);
  assert.deepEqual(q.push(two).map((f) => f.seq), [9, 10]);
});

// ------------------------------------------- the card over the USB network --
// kestrel-gnd's web server (export/receiver-http.js), played by a local one
// that answers as it does: /api/recordings, /dvr/<name> with Range, CORS.
import { createServer } from 'node:http';
import { listHttp, HttpFile, PIECE, deleteHttp } from '../export/receiver-http.js';
import { copyToComputer } from '../export/copies.js';

async function dvrCard() {
  const files = new Map();
  for (const [i, n] of [HEVC, AVC].flatMap((f) => [f, `${f}.telemetry.jsonl`]).entries()) {
    files.set(n, { bytes: new Uint8Array(await readFile(fixture(n))), mtime: 1797258600 + (i >> 1) * 1800 });
  }
  files.set('.hidden.mp4', { bytes: new Uint8Array(4), mtime: 0 });
  files.set('notes.txt', { bytes: new Uint8Array(4), mtime: 0 });
  return files;
}


// listDelay: the list answered that late (the VRX Pro's first answer after
// an idle spell); stall(n): the nth read sends all but its last 4 KB, then
// nothing (as the VRX Pro's reads do, a third of them); 'silent', nothing at all.
// space: {free, total} in the list; DELETE /dvr/<name> as kestrel-gnd does it
// (the recording, its HUD data; 409 for the one being written; deleteFails
// answers 500 for those names).
async function fakeKestrel({ sidecarField = true, recordingNow = null, listDelay = 0, stall = () => false, port = 0, space = null,
  deleteFails = new Set() } = {}) {
  const files = await dvrCard();
  let reads = 0;
  const ranges = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (url.pathname === '/api/recordings') {
      await new Promise((ok) => setTimeout(ok, listDelay));
      const recordings = [...files].filter(([n]) => /\.mp4$/.test(n) && !n.startsWith('.')).map(([name, f]) => ({
        name, size: f.bytes.length, mtime: f.mtime, duration: 3, recording: name === recordingNow, playable: true,
        ...(sidecarField ? { telemetry: files.get(`${name}.telemetry.jsonl`)?.bytes.length ?? 0 } : {}) }));
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ recordings, ...(space ?? {}) }));
    }
    const name = decodeURIComponent(url.pathname.slice(5));
    if (req.method === 'DELETE') {
      if (!url.pathname.startsWith('/dvr/') || !name.endsWith('.mp4') || !files.has(name)) { res.statusCode = 404; return res.end('not found\n'); }
      if (name === recordingNow) { res.statusCode = 409; return res.end('still recording\n'); }
      if (deleteFails.has(name)) { res.statusCode = 500; return res.end('Read-only file system\n'); }
      files.delete(name); files.delete(`${name}.telemetry.jsonl`);
      return res.end(JSON.stringify({ deleted: name }));
    }
    const f = url.pathname.startsWith('/dvr/') && files.get(name);
    if (!f) { res.statusCode = 404; return res.end('not found\n'); }
    res.setHeader('Content-Length', f.bytes.length);
    if (req.method === 'HEAD') return res.end();
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    if (!m) return res.end(Buffer.from(f.bytes));
    const a = Number(m[1]), b = Math.min(Number(m[2]), f.bytes.length - 1);
    res.statusCode = 206;
    res.setHeader('Content-Range', `bytes ${a}-${b}/${f.bytes.length}`);
    res.setHeader('Content-Length', b - a + 1);
    ranges.push([a, b]);
    const body = Buffer.from(f.bytes.subarray(a, b + 1));
    const st = stall(reads++);
    if (st === 'silent') return;   // headers, then nothing
    if (st && body.length > 4096) { res.write(body.subarray(0, body.length - 4096)); return; }   // never finished
    res.end(body);
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { files, ranges, host: `http://127.0.0.1:${server.address().port}`,
    close: () => { server.closeAllConnections(); server.close(); } };
}

test('the card over the USB network: listed with its HUD data, read by ranges, byte for byte', async () => {
  for (const sidecarField of [true, false]) {   // a kestrel-gnd that says which have HUD data, and one asked by HEAD
    const k = await fakeKestrel({ sidecarField });
    try {
      const { files } = await listHttp(k.host);
      assert.deepEqual(files.map((f) => f.name).sort(), [HEVC, `${HEVC}.telemetry.jsonl`, AVC, `${AVC}.telemetry.jsonl`]);
      const v = new HttpFile(k.host, files.find((f) => f.name === HEVC));
      const rec = await readRecording(v);
      assert.deepEqual([rec.width, rec.count], [1920, 180]);
      assert.deepEqual(await v.read(0, v.size), k.files.get(HEVC).bytes);
      assert.deepEqual(await v.read(1000, 10), k.files.get(HEVC).bytes.subarray(1000, 1010));
      const t = new HttpFile(k.host, files.find((f) => f.name === `${HEVC}.telemetry.jsonl`));
      assert.ok((await (await new TelemetryReader(t).open()).at(1500000)).state.hud.length > 0);
    } finally { k.close(); }
  }
});

test('the USB network: a recording being written left out, no server is null, a missing file said', async () => {
  const k = await fakeKestrel({ recordingNow: AVC });
  try {
    const { files } = await listHttp(k.host);
    assert.ok(!files.some((f) => f.name === AVC));
    await assert.rejects(new HttpFile(k.host, { name: 'gone.mp4', size: 10 }).read(0, 10), /gone\.mp4 not read over the USB network: the receiver answered 404/);
  } finally { k.close(); }
  assert.equal(await listHttp('http://127.0.0.1:9', { timeoutMs: 500 }), null);
});

test('the USB network: the card\'s space, the recording being written, deleting', async () => {
  const k = await fakeKestrel({ recordingNow: AVC, space: { free: 1e9, total: 32e9 }, deleteFails: new Set(['bad.mp4']) });
  k.files.set('bad.mp4', { bytes: new Uint8Array(10), mtime: 0 });
  try {
    const l = await listHttp(k.host);
    assert.deepEqual([l.free, l.total], [1e9, 32e9]);
    const now = l.recordings.find((r) => r.name === AVC);
    assert.deepEqual([now.recording, now.duration, now.telemetry], [true, 3, 0]);
    assert.ok(l.recordings.find((r) => r.name === HEVC).telemetry > 0);
    await deleteHttp(k.host, HEVC);
    assert.ok(!k.files.has(HEVC) && !k.files.has(`${HEVC}.telemetry.jsonl`));
    await assert.rejects(deleteHttp(k.host, AVC), /being recorded/);
    await assert.rejects(deleteHttp(k.host, HEVC), /not on the card any more/);
    await assert.rejects(deleteHttp(k.host, 'bad.mp4'), /answered 500 \(Read-only file system\)/);
    await assert.rejects(deleteHttp('http://127.0.0.1:9', HEVC), /could not be reached/);
  } finally { k.close(); }
  // no space said: none shown
  const k2 = await fakeKestrel();
  try { const l = await listHttp(k2.host); assert.deepEqual([l.free, l.total], [null, null]); } finally { k2.close(); }
  // no card in the receiver (kestrel-gnd a4efa991: card false, free and total 0): said, no space
  const k3 = await fakeKestrel({ space: { card: false, free: 0, total: 0 } });
  try { const l = await listHttp(k3.host); assert.deepEqual([l.card, l.free, l.total], [false, null, null]); } finally { k3.close(); }
  const k4 = await fakeKestrel({ space: { card: true, free: 5, total: 9 } });
  try { const l = await listHttp(k4.host); assert.deepEqual([l.card, l.free, l.total], [true, 5, 9]); } finally { k4.close(); }
});

test('the USB network: a first answer 3 s late is waited for', async () => {
  const k = await fakeKestrel({ listDelay: 3000 });
  try {
    assert.equal((await listHttp(k.host)).files.length, 4);
  } finally { k.close(); }
});

test('the USB network: reads whose end never comes go on from the byte they got to', async () => {
  // a big file: several pieces, the 2nd and 3rd stalling
  const big = new Uint8Array(3 * PIECE + 12345).map((_, i) => (i * 31) >> 3);
  const k = await fakeKestrel({ stall: (n) => n === 1 || n === 2 });
  k.files.set('big.mp4', { bytes: big, mtime: 0 });
  try {
    const f = new HttpFile(k.host, { name: 'big.mp4', size: big.length });
    f.stallMs = 300;
    const asked = [];
    f.log = (m) => asked.push(m);
    assert.deepEqual(await f.read(0, big.length), big);
    assert.equal(asked.length, 0);   // each stalled read had brought most of its bytes: not a failure
    // the read after a stall starts where the bytes stopped
    assert.equal(k.ranges[2][0], k.ranges[1][1] + 1 - 4096);
    assert.ok(k.ranges.every(([a, b]) => b - a + 1 <= PIECE));
  } finally { k.close(); }
});

test('the USB network: a link gone silent for a while (requests failing at once) is waited out', async () => {
  const k = await fakeKestrel({});
  const bytes = new Uint8Array(2 * PIECE + 777).map((_, i) => (i * 7) & 255);
  k.files.set('gap.mp4', { bytes, mtime: 0 });
  const port = Number(new URL(k.host).port);
  // the file's first piece, then the link goes: connections refused for 1.5 s
  const f = new HttpFile(k.host, { name: 'gap.mp4', size: bytes.length });
  f.waitMs = 50;
  const asked = [];
  f.log = (m) => asked.push(m);
  const first = await f.read(0, PIECE);
  assert.deepEqual(first, bytes.subarray(0, PIECE));
  k.close();
  const back = new Promise((r) => setTimeout(async () => { const k2 = await fakeKestrel({ port }); k2.files.set('gap.mp4', { bytes, mtime: 0 }); r(k2); }, 1500));
  try {
    assert.deepEqual(await f.read(PIECE, bytes.length - PIECE), bytes.subarray(PIECE));
    assert.ok(asked.length >= 3, `${asked.length} asked again`);
  } finally { (await back).close(); }
});

test('a copy keeps several reads in flight and writes them in order', async () => {
  const size = 10 * 1000 + 3;
  const src = new Uint8Array(size).map((_, i) => (i * 13) & 255);
  let inFlight = 0, most = 0;
  const remote = { name: 'x.json', size, lastModified: 0, async read(at, n) {
    inFlight++; most = Math.max(most, inFlight);
    await new Promise((r) => setTimeout(r, at === 2000 ? 60 : 5));   // one slow read
    inFlight--;
    return src.slice(at, at + n);
  } };
  const got = await copyToComputer(remote, { chunk: 1000, ahead: 4 });
  assert.deepEqual(new Uint8Array(await got.arrayBuffer()), src);
  assert.equal(most, 4);
});

test('the USB network: a receiver that stops answering is said, after a few tries', async () => {
  const k = await fakeKestrel({ stall: () => 'silent' });
  k.files.set('t.mp4', { bytes: new Uint8Array(PIECE), mtime: 0 });
  try {
    const f = new HttpFile(k.host, { name: 't.mp4', size: PIECE });
    f.stallMs = 100;
    f.giveUpMs = 700;
    f.waitMs = 20;
    const asked = [];
    f.log = (m) => asked.push(m);
    await assert.rejects(f.read(0, PIECE), /t\.mp4 not read over the USB network: nothing came for 0 s, for 1 s/);
    assert.ok(asked.length >= 2 && asked.length <= 6, `${asked.length} asked again`);
    // canceled: said as such, at once
    const ctl = new AbortController();
    const p = f.read(0, PIECE, { signal: ctl.signal });
    setTimeout(() => ctl.abort(), 20);
    await assert.rejects(p, /canceled/);
  } finally { k.close(); }
});

// ------------------------------------------- the software H.265 decoder --
// FFmpeg's HEVC decoder in WebAssembly (export/hevc.js, export/hevc/), for
// what the browser's decoder refuses. sd-damaged.mp4: the first second of a
// SteadyDigital recording whose key picture came damaged over the radio
// (macOS's VideoToolbox refuses all of it). The expected hashes are
// `ffmpeg -threads 1 -fps_mode passthrough -pix_fmt yuv420p -f framemd5`'s
// picture hashes, one a line, hashed (FFmpeg 8.1).
import { createHash } from 'node:crypto';
import { SoftHevc } from '../export/hevc.js';
import { softStart, REFRESH_S, exportRecording, frameRate } from '../export/pipeline.js';
import { sampleUs as usOf } from '../export/mp4-demux.js';

const softDecoder = () => SoftHevc.load(async () => readFile(new URL('../export/hevc/hevc-dec.wasm', import.meta.url)),
  new URL('../export/hevc/hevc-dec.js', import.meta.url).href);
async function decodeAll(name, { from = 0 } = {}) {
  const bytes = new Uint8Array(await readFile(fixture(name)));
  const rec = await readRecording(new Blob([bytes]));
  const soft = await softDecoder();
  soft.open(rec);
  const out = [];
  for (let i = from; i < rec.count; i++) {
    const s = rec.samples[i];
    out.push(...soft.decode(bytes.subarray(s.offset, s.offset + s.size), usOf(rec, i)));
  }
  out.push(...soft.flush());
  return { rec, out, soft };
}
const hashes = (pics) => pics.map((p) => createHash('md5').update(p.data).digest('hex'));
const chain = (list) => createHash('md5').update(list.map((h) => `${h}\n`).join('')).digest('hex');

test('software H.265: a clean recording, picture for picture as FFmpeg decodes it', async () => {
  const { rec, out } = await decodeAll(HEVC);
  assert.equal(out.length, rec.count);
  assert.deepEqual(out.map((p) => p.timestamp), Array.from({ length: rec.count }, (_, i) => usOf(rec, i)));
  assert.ok(out.every((p) => p.width === 1920 && p.height === 1080 && p.data.length === 1920 * 1080 * 3 / 2 && !p.repeated));
  assert.equal(chain(hashes(out)), '70adbdb9500d1cfbb12ea29003a890ad');
});

test('software H.265: a damaged key picture is shown as FFmpeg shows it, and decoding goes on', async () => {
  const { rec, out } = await decodeAll('sd-damaged.mp4');
  assert.equal(rec.count, 60);
  assert.equal(out.length, 60);
  assert.equal(chain(hashes(out)), '80b4da4ab1df54b4289c5ea993541206');
});

test('software H.265: a picture the decoder drops is the one before it again; the count and times kept', async () => {
  const bytes = new Uint8Array(await readFile(fixture(HEVC)));
  const rec = await readRecording(new Blob([bytes]));
  const soft = await softDecoder();
  soft.open(rec);
  const out = [];
  for (let i = 0; i < 10; i++) {
    const s = rec.samples[i];
    // the 5th: a NAL unit of nothing (FFmpeg makes no picture of it)
    const data = i === 4 ? new Uint8Array([0, 0, 0, 3, 0x4e, 0x01, 0x80]) : bytes.subarray(s.offset, s.offset + s.size);
    out.push(...soft.decode(data, usOf(rec, i)));
  }
  out.push(...soft.flush());
  assert.equal(out.length, 10);
  assert.deepEqual(out.map((p) => p.timestamp), Array.from({ length: 10 }, (_, i) => usOf(rec, i)));
  const r = out.findIndex((p) => p.repeated);
  assert.equal(r, 4);
  assert.deepEqual(out[4].data, out[3].data);
  soft.close();
});

test('software H.265: where decoding starts for a picture (the receivers\' intra refresh heals it)', async () => {
  const rec = await readRecording(await blob('sd-damaged.mp4'));
  const fps = frameRate(rec);
  assert.equal(softStart(rec, 10), 0);   // the key picture is closer
  const long = { ...rec, count: 5000, samples: Array.from({ length: 5000 }, (_, i) => ({ ...rec.samples[0], key: i === 0 })) };
  assert.equal(softStart(long, 4000), 4000 - Math.ceil(REFRESH_S * frameRate(long)));
  assert.ok(fps === 60);
  // and started there, the pictures after it are those of a decode from the start
  const all = await decodeAll(HEVC), mid = await decodeAll(HEVC, { from: 60 });
  const tail = hashes(all.out).slice(-60);
  assert.deepEqual(hashes(mid.out).slice(-60), tail);
});

// The export's switch, with WebCodecs played by small stand-ins (Node has
// none): a browser decoder that fails at its 30th picture; the export goes
// on in software from the picture after the last encoded, every picture
// encoded once, in order.
function fakeWebCodecs({ failAt = Infinity, supported = true } = {}) {
  const g = globalThis, saved = {};
  for (const k of ['VideoDecoder', 'VideoEncoder', 'VideoFrame', 'EncodedVideoChunk', 'OffscreenCanvas', 'ImageData']) saved[k] = g[k];
  const encodedTimes = [];
  let decodes = 0;
  g.EncodedVideoChunk = class { constructor(o) { Object.assign(this, o); } };
  g.VideoFrame = class { constructor(src, o) { this.timestamp = o.timestamp; this.duration = o.duration ?? null; this.src = src; } close() { this.closed = true; } };
  g.ImageData = class { constructor(d, w, h) { this.data = d; this.width = w; this.height = h; } };
  g.OffscreenCanvas = class { constructor(w, h) { this.width = w; this.height = h; } getContext() { return { drawImage() {}, putImageData() {} }; } };
  g.VideoDecoder = class {
    static async isConfigSupported() { return { supported }; }
    constructor({ output, error }) { this.output = output; this.error = error; this.state = 'configured'; this.decodeQueueSize = 0; }
    configure() {}
    decode(chunk) {
      if (this.state === 'closed') throw new Error('InvalidStateError: closed');
      if (++decodes === failAt) { this.state = 'closed'; queueMicrotask(() => this.error(new Error('Decoding error'))); return; }
      queueMicrotask(() => { if (this.state !== 'closed') this.output(new g.VideoFrame(null, { timestamp: chunk.timestamp, duration: chunk.duration })); });
    }
    async flush() { await new Promise((r) => setTimeout(r, 0)); }
    close() { this.state = 'closed'; }
  };
  g.VideoEncoder = class {
    static async isConfigSupported() { return { supported: true }; }
    constructor({ output }) { this.output = output; this.state = 'configured'; this.encodeQueueSize = 0; this.n = 0; }
    configure() {}
    encode(frame, { keyFrame }) {
      encodedTimes.push(frame.timestamp);
      const bytes = new Uint8Array([1, 2, 3, 4]);
      const chunk = { timestamp: frame.timestamp, duration: frame.duration, type: keyFrame ? 'key' : 'delta', byteLength: 4, copyTo: (b) => b.set(bytes) };
      this.output(chunk, this.n++ === 0 ? { decoderConfig: { description: new Uint8Array([1, 1, 96, 0, 0, 0]) } } : undefined);
    }
    async flush() {}
    close() { this.state = 'closed'; }
  };
  return { encodedTimes, restore: () => Object.assign(g, saved), get decodes() { return decodes; } };
}

test('export: the browser\'s decoder failing midway, the software one takes over; every picture once, in order', async () => {
  const video = await blob(HEVC);
  const rec = await readRecording(video);
  const fake = fakeWebCodecs({ failAt: 30 });
  try {
    const kinds = [];
    const res = await exportRecording({ video, telemetry: null, hud: null, sink: memorySink(), codec: 'hevc', withHud: false,
      encoder: { codec: 'hvc1.1.6.L123.B0', width: 1920, height: 1080 }, software: softDecoder,
      onDecoder: (k, why) => kinds.push(`${k}${why ? `: ${why}` : ''}`) });
    assert.equal(res.decoder, 'software');
    assert.equal(res.pictures, rec.count);
    assert.deepEqual(kinds, ['hardware', 'software: the browser\'s decoder failed (Decoding error)']);
    assert.deepEqual(fake.encodedTimes, Array.from({ length: rec.count }, (_, i) => usOf(rec, i)));
  } finally { fake.restore(); }
});

test('export: H.265 the browser cannot decode at all goes to software from the start; H.264 says it cannot', async () => {
  const fake = fakeWebCodecs({ supported: false });
  try {
    const video = await blob(HEVC);
    const kinds = [];
    const res = await exportRecording({ video, hud: null, sink: memorySink(), codec: 'hevc', withHud: false, startUs: 1e6, endUs: 2e6,
      encoder: { codec: 'hvc1.1.6.L123.B0' }, software: softDecoder, onDecoder: (k) => kinds.push(k) });
    assert.deepEqual([res.decoder, res.pictures, kinds.join()], ['software', 60, 'software']);
    assert.equal(fake.encodedTimes[0], 0);
    await assert.rejects(exportRecording({ video: await blob(AVC), hud: null, sink: memorySink(), codec: 'avc', withHud: false,
      encoder: { codec: 'avc1.640033' }, software: softDecoder }), /cannot decode this recording's H\.264/);
  } finally { fake.restore(); }
});

test('export: a damaged recording in software, asked for: all its pictures', async () => {
  const fake = fakeWebCodecs();
  try {
    const res = await exportRecording({ video: await blob('sd-damaged.mp4'), hud: null, sink: memorySink(), codec: 'hevc', withHud: false,
      encoder: { codec: 'hvc1.1.6.L123.B0' }, software: softDecoder, decode: 'software' });
    assert.deepEqual([res.decoder, res.pictures], ['software', 60]);
    assert.equal(fake.decodes, 0);
  } finally { fake.restore(); }
});

// ---------------------------------------------------------------------------
// The unified recording (docs-notes/kestrel-mp4-format.md): one MP4, its data
// tracks found by sample entry and mime. The synthetic one is the H.265
// sample with GPMF, overlay and JSON tracks written as the spec says
// (test/unified-sample.mjs); sd-unified.mp4 is a real SteadyDigital flight
// remuxed by kestrel_remux.py (SD_UNIFIED, else its scratch path; skipped
// when it is not there).
import { existsSync } from 'node:fs';
import { readSample, trackUs } from '../export/mp4-demux.js';
import { readGpmf, parseSample as parseGpmf, gcsv, cutGpmf, scaled } from '../export/gpmf.js';
import { readHeader, readMeta, readingsCsv, headerFacts, cutMeta, readAllSamples } from '../export/meta.js';
import { OverlayReader, OverlayState, parseOverlaySample, encodeOverlaySample, joinOverlaySamples, OP } from '../export/overlay.js';
import { writeTracks } from '../export/tracks.js';
import { hudSource } from '../export/pipeline.js';
import { UNIFIED, makeUnified, expectedAt, overlayScript, HEADER, readingsScript, argb, GYRO_SCAL } from './unified-sample.mjs';

const SD_UNIFIED = process.env.SD_UNIFIED || '/private/tmp/claude-501/s/053910950370/scratchpad/sd-unified.mp4';
const black = () => { const px = new Uint8ClampedArray(1920 * 1080 * 4); for (let i = 3; i < px.length; i += 4) px[i] = 255; return px; };
const pixel = (px, x, y) => { const i = (y * 1920 + x) * 4; return [px[i], px[i + 1], px[i + 2]]; };
function checkComposite(state, t, msg = '') {
  const px = state.composite(black(), 1920, 1080);
  for (const [x, y, c] of expectedAt(t)) assert.deepEqual(pixel(px, x, y), c, `${msg} t=${t} at ${x},${y}`);
}

// What a recording holds: every track's samples, timed, the overlay's records
// with their pictures inflated. Deflate's bytes differ between zlib builds
// (Node 22 and 26 give different ones), so a recording made here is compared
// to the committed one by content, not byte for byte.
async function recordingContent(bytes) {
  const rec = await readRecording(new Blob([bytes]));
  const at = (s) => bytes.subarray(s.offset, s.offset + s.size);
  const inflate = async (b) => new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
  const out = { video: rec.samples.map((s, i) => [sampleUs(rec, i), Buffer.from(at(s)).toString('base64')]) };
  for (const [k, t] of Object.entries(rec.tracks)) {
    if (!t) { out[k] = null; continue; }
    out[k] = [t.mime ?? null, t.timescale];
    for (const [i, s] of t.samples.entries()) {
      if (k !== 'overlay') { out[k].push([trackUs(t, i), Buffer.from(at(s)).toString('base64')]); continue; }
      const p = parseOverlaySample(at(s));
      for (const r of p.records) for (const q of r.rects ?? []) { q.argb = Buffer.from(await inflate(q.data)).toString('base64'); delete q.data; delete q.len; }
      out[k].push([trackUs(t, i), p.sync, p.records]);
    }
  }
  return out;
}

test('unified: the committed synthetic recording is what unified-sample.mjs makes', async () => {
  const made = new Uint8Array(await makeUnified(await readFile(fixture(HEVC))));
  const committed = new Uint8Array(await readFile(fixture(UNIFIED)));
  assert.deepEqual(await recordingContent(made), await recordingContent(committed));
});

test('unified: the tracks found by sample entry and mime; video as before', async () => {
  const f = await blob(UNIFIED);
  const rec = await readRecording(f);
  const plain = await readRecording(await blob(HEVC));
  assert.deepEqual([rec.codec, rec.count, rec.durationUs, rec.width], [plain.codec, plain.count, plain.durationUs, plain.width]);
  assert.deepEqual(Object.fromEntries(Object.entries(rec.tracks).map(([k, t]) => [k, [t.id, t.samples.length, t.timescale, t.handler]])),
    { gpmf: [2, 3, 90000, 'meta'], overlay: [3, 6, 90000, 'meta'], meta: [4, 30, 90000, 'meta'] });
  assert.equal(rec.tracks.overlay.mime, 'application/vnd.fpvos.overlay');
  assert.equal(rec.tracks.meta.mime, 'application/vnd.fpvos.meta+json');
  assert.deepEqual(rec.tracks.overlay.samples.map((_, i) => trackUs(rec.tracks.overlay, i)), [0, 500000, 1000000, 1500000, 2000000, 2500000]);
  // the video's pictures, byte for byte the sample's
  const a = new Uint8Array(await f.arrayBuffer()), b = new Uint8Array(await readFile(fixture(HEVC)));
  for (const i of [0, 59, 179]) assert.deepEqual(a.subarray(rec.samples[i].offset, rec.samples[i].offset + rec.samples[i].size),
    b.subarray(plain.samples[i].offset, plain.samples[i].offset + plain.samples[i].size));
  // recordings from before: no tracks; the HUD's source
  assert.deepEqual(plain.tracks, { gpmf: null, meta: null, overlay: null });
  assert.equal(hudSource(rec, null), 'overlay');
  assert.equal(hudSource(plain, {}), 'telemetry');
  assert.equal(hudSource(plain, null), null);
  // a 'mett' track with a mime nobody knows is passed over
  const other = await makeUnified(await readFile(fixture(HEVC)), { gpmf: false, overlay: false });
  const bytes = new Uint8Array(other), at = Buffer.from(bytes).indexOf('application/vnd.fpvos.meta+json');
  bytes[at + 12] = 'x'.charCodeAt(0);
  assert.equal((await readRecording(new Blob([bytes]))).tracks.meta, null);
});

test('unified: the JSON track: the header, the readings, the details, the CSV', async () => {
  const f = await blob(UNIFIED);
  const rec = await readRecording(f);
  assert.deepEqual(await readHeader(f, rec.tracks.meta), HEADER);
  const m = await readMeta(f, rec.tracks.meta);
  assert.equal(m.readings.length, 29);
  assert.deepEqual(m.readings[0], { us: 100000, data: readingsScript()[0].data });
  const facts = Object.fromEntries(headerFacts(m.header));
  assert.equal(facts.Build, HEADER.build);
  assert.ok(facts.Started);
  assert.equal(facts.Receiver, 'ascent-vrx');
  assert.match(facts['Air unit'], /^Ascent Lite · IMX415 · radio 1\.4\.2 · camera 180° · readout 15\.23 ms/);
  assert.equal(headerFacts({ ...HEADER, clock_valid: false }).some(([k]) => k === 'Started'), false);
  // The AR9311 build was "ascent" in older recordings, whichever unit made them.
  const rx = (receiver) => Object.fromEntries(headerFacts({ receiver })).Receiver;
  assert.equal(rx({ board: 'ascent', model: 'Skyzone SteadyDigital (AR9311)' }), 'ar9311 · Skyzone SteadyDigital (AR9311)');
  assert.equal(rx({ board: 'ar9311', model: 'Skyzone SteadyDigital (AR9311)' }), 'ar9311 · Skyzone SteadyDigital (AR9311)');
  assert.equal(rx({ board: 'vrx_pro' }), 'vrx_pro');
  assert.equal(rx({ model: 'ascent' }), 'ascent');   // only the board is renamed
  const csv = readingsCsv(m.readings).trim().split('\n');
  assert.equal(csv[0], 't_s,flight.alt_m,link.rssi_dbm,text.clock');
  assert.equal(csv[1], '0.100,1,-61,');
  assert.equal(csv[10], '1.000,10,-60,17:00:01');
  assert.equal(csv[11], '1.100,11,-61,17:00:01');   // carried forward
  assert.equal(csv.length, 30);
});

test('unified: the overlay decoded and composited, in z order, offset, opacity, tint, hidden; seeking either way', async () => {
  const f = await blob(UNIFIED);
  const rec = await readRecording(f);
  const r = new OverlayReader(f, rec.tracks.overlay);
  // playing through, a picture at a time
  for (let i = 0; i < rec.count; i += 7) {
    const us = rec.samples[i].dts * 1e6 / rec.timescale;
    await r.at(us);
    checkComposite(r.state, us / 1e6, 'played');
  }
  // jumps back and forth (from the sync samples)
  for (const t of [2.7, 0.2, 2.1, 1.2, 0.7, 1.7, 2.6]) { await r.at(t * 1e6); checkComposite(r.state, t, 'jump'); }
  assert.equal(r.error, '');
  // sample by sample, as parsed
  const p = parseOverlaySample(await readSample(f, rec.tracks.overlay, 0));
  assert.equal(p.sync, true);
  assert.deepEqual(p.records.map((x) => [x.layer, x.op]), [[1, 1], [1, 2], [2, 1], [2, 2], [2, 4], [3, 1], [3, 2]]);
  // z order: a higher layer over a lower one where they cross; same z: the higher id over
  const s = new OverlayState();
  const red = argb(10, 10, () => [255, 0, 0, 255]), green = argb(10, 10, () => [0, 255, 0, 255]);
  await s.apply(await encodeOverlaySample([
    { layer: 9, op: OP.DEFINE, z: 5, w: 10, h: 10, x: 0, y: 0 }, { layer: 9, op: OP.IMAGE, rects: [{ x: 0, y: 0, w: 10, h: 10, argb: red }] },
    { layer: 4, op: OP.DEFINE, z: 1, w: 10, h: 10, x: 5, y: 0 }, { layer: 4, op: OP.IMAGE, rects: [{ x: 0, y: 0, w: 10, h: 10, argb: green }] },
  ], { sync: true }));
  const px = s.composite(black(), 1920, 1080);
  assert.deepEqual([pixel(px, 7, 5), pixel(px, 12, 5)], [[255, 0, 0], [0, 255, 0]]);
  // a sync sample drops the layers it does not define; a define recreates its layer (transparent, unmoved, opaque, shown)
  await s.apply(await encodeOverlaySample([{ layer: 4, op: OP.OFFSET, dx: 3, dy: 4 }, { layer: 4, op: OP.SHOW, visible: false }]));
  await s.apply(await encodeOverlaySample([{ layer: 4, op: OP.DEFINE, z: 1, w: 10, h: 10, x: 5, y: 0 }], { sync: true }));
  assert.deepEqual([...s.layers.keys()], [4]);
  const L4 = s.layers.get(4);
  assert.deepEqual([L4.dx, L4.dy, L4.visible, L4.opacity, L4.px[3]], [0, 0, true, 255, 0]);
  // refused: another version, an op not known, a truncated sample, a wrong image size
  assert.throws(() => parseOverlaySample(Uint8Array.from([2, 0, 0, 0])), /version 2/);
  assert.throws(() => parseOverlaySample(Uint8Array.from([1, 0, 1, 0, 3, 9])), /Unknown overlay op 9/);
  assert.throws(() => parseOverlaySample(Uint8Array.from([1, 0, 1, 0, 3, 1, 0])), /truncated/);
  await assert.rejects(s.apply(await encodeOverlaySample([{ layer: 4, op: OP.IMAGE, rects: [{ x: 0, y: 0, w: 4, h: 4, argb: new Uint8Array(12) }] }])), /12 bytes for 4x4/);
  // samples joined (a cut's first): the same state as applied one by one
  const parts = await Promise.all([0, 1, 2].map((i) => readSample(f, rec.tracks.overlay, i)));
  const j = new OverlayState();
  await j.apply(joinOverlaySamples(parts));
  checkComposite(j, 1.2, 'joined');
});

test('unified: a synthetic gyro track: count, scale, times, .gcsv', async () => {
  const f = await blob(UNIFIED);
  const rec = await readRecording(f);
  const gp = await readGpmf(f, rec.tracks.gpmf);
  const g = gp.streams.GYRO;
  assert.deepEqual([gp.samples, g.count, g.scal[0], g.axes, g.unit, gp.streams.ACCL.unit, gp.device.name], [3, 3000, GYRO_SCAL, 3, 'rad/s', 'm/s²', 'fpvOS kestrel-air']);
  assert.deepEqual(g.stmp, [500, 2000500]);
  assert.equal(g.t[1000], 1000500);
  assert.ok(Math.abs(g.t[1] - g.t[0] - 1000) < 1e-6);
  assert.ok(Math.abs(scaled(g, 250, 0) - 1) < 0.002);      // sin at a quarter second
  assert.ok(Math.abs(scaled(gp.streams.ACCL, 0, 1) + 9.80665) < 0.01);
  const text = gcsv(gp, HEADER, { videoName: UNIFIED }).split('\n');
  assert.deepEqual(text.slice(0, 4), ['GYROFLOW IMU LOG', 'version,1.3', 'id,fpvos_kestrel_air', 'orientation,XYZ']);
  assert.ok(text.includes('frame_readout_time,15.230') && text.includes('frame_readout_direction,0'));
  assert.ok(text.includes(`timestamp,${Date.parse(HEADER.started) / 1000}`) && text.includes(`videofilename,${UNIFIED}`));
  assert.ok(text.some((l) => /camera angle 180/.test(l)));
  assert.ok(text.includes(`gscale,${1 / GYRO_SCAL}`));
  const at = text.indexOf('t,gx,gy,gz,ax,ay,az');
  assert.equal(text[at + 1], `500,${Math.round(Math.sin(Math.PI * 0.001) * GYRO_SCAL)},0,470,0,-1020,0`);
  assert.equal(text.length - at - 2, 3000);
});

test('unified: sd-unified.mp4 (a SteadyDigital flight, kestrel_remux.py): 79 GPMF samples, 78 283 rows', { skip: !existsSync(SD_UNIFIED) && `no ${SD_UNIFIED}` }, async () => {
  const { openAsBlob } = await import('node:fs');
  const f = await openAsBlob(SD_UNIFIED);
  const rec = await readRecording(f);
  assert.deepEqual([rec.codec, rec.count, rec.width, rec.height], ['hevc', 4657, 1920, 1080]);
  assert.equal(rec.tracks.overlay, null);
  assert.deepEqual([rec.tracks.gpmf.id, rec.tracks.meta.id], [2, 3]);
  const gp = await readGpmf(f, rec.tracks.gpmf);
  assert.equal(gp.samples, 79);
  for (const k of ['GYRO', 'ACCL']) {
    const s = gp.streams[k];
    assert.equal(s.count, 78283);
    assert.equal(s.tsmp, 78283);
    assert.deepEqual(s.stmp, [8132, 78000641]);   // first and last STMP, us on the MP4 timeline
  }
  assert.deepEqual([gp.streams.GYRO.scal, gp.streams.ACCL.scal], [[939], [104]]);
  assert.equal(gp.streams.GYRO.name, 'Gyroscope (x right, y down, z forward)');
  // at rest on the ground at the start: about 1 g along -y (camera y down)
  assert.ok(Math.abs(scaled(gp.streams.ACCL, 0, 1) + 9.8) < 0.5);
  // the rate between STMPs, as the spec measured it (992.6 Hz)
  const g = gp.streams.GYRO;
  assert.ok(Math.abs((g.count - 1) / ((g.t[g.count - 1] - g.t[0]) / 1e6) - 992.6) < 1);
  const first = parseGpmf(await readSample(f, rec.tracks.gpmf, 0)).devices[0];
  assert.deepEqual([first.id, first.name, first.streams.map((s) => s.key)], [1, 'fpvOS kestrel-air', ['GYRO', 'ACCL']]);
  const h = await readHeader(f, rec.tracks.meta);
  assert.deepEqual([h.format, h.version, h.clock_valid, h.imu.rate_hz, h.tracks.gpmf], ['fpvos.recording', 1, false, 993, 2]);
  const m = await readMeta(f, rec.tracks.meta);
  assert.equal(m.readings.length, rec.tracks.meta.samples.length - 1);
  assert.ok(readingsCsv(m.readings).split('\n')[0].startsWith('t_s,'));
  assert.equal(gcsv(gp, h).split('\n').filter((l) => /^\d/.test(l)).length, 78283);
});

test('unified: the tracks carried into an export: whole as they are, cut re-timed from 0, the overlay left out when drawn in', async () => {
  const f = await blob(UNIFIED);
  const rec = await readRecording(f);
  const copy = async (first, end, burned) => {
    const sink = memorySink();
    const mux = new Mp4Writer(sink, { width: 1920, height: 1080, codec: 'hevc' });
    for (let i = first; i < end; i++) {
      const s = rec.samples[i];
      await mux.add(new Uint8Array(await f.slice(s.offset, s.offset + s.size).arrayBuffer()), sampleTicks90k(rec, i), i === first, i === first ? rec.description : null);
    }
    const t = await writeTracks(mux, rec, f, { first, end, burned });
    await mux.finish();
    return { t, out: sink.blob() };
  };
  // whole: every sample as it was, same times
  const whole = await copy(0, rec.count, false);
  assert.deepEqual(whole.t, { kept: ['gpmf', 'meta', 'overlay'], dropped: [] });
  const w = await readRecording(whole.out);
  for (const k of ['gpmf', 'meta', 'overlay']) {
    assert.deepEqual(w.tracks[k].samples.map((s) => [s.dts, s.duration]), rec.tracks[k].samples.map((s) => [s.dts, s.duration]), k);
    for (let i = 0; i < rec.tracks[k].samples.length; i++) assert.deepEqual(await readSample(whole.out, w.tracks[k], i), await readSample(f, rec.tracks[k], i));
    assert.equal(w.tracks[k].handlerName, rec.tracks[k].handlerName);
  }
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_tag_string', '-of', 'csv=p=0', '-'], { input: Buffer.from(await whole.out.arrayBuffer()) });
  if (!probe.error) assert.equal(probe.stdout.toString().trim(), 'video,hvc1\ndata,gpmd\ndata,mett\ndata,mett');
  // the HUD drawn in: the overlay left out, said
  const burned = await copy(0, rec.count, true);
  assert.deepEqual(burned.t, { kept: ['gpmf', 'meta'], dropped: [{ kind: 'overlay', why: 'drawn into the pictures' }] });
  assert.equal((await readRecording(burned.out)).tracks.overlay, null);
  // cut to [1.2 s, 2.4 s): pictures 72..143
  const cut = await copy(72, 144, false);
  assert.deepEqual(cut.t.kept, ['gpmf', 'meta', 'overlay']);
  const c = await readRecording(cut.out);
  assert.equal(c.durationUs, 1200000);
  // the gyro: the rows inside, from 0
  const gp = await readGpmf(cut.out, c.tracks.gpmf), src = await readGpmf(f, rec.tracks.gpmf);
  assert.deepEqual([gp.samples, gp.streams.GYRO.count], [2, 1200]);
  assert.equal(gp.streams.GYRO.stmp[0], 500);
  assert.deepEqual([...gp.streams.GYRO.raw.subarray(0, 6)], [...src.streams.GYRO.raw.subarray(1200 * 3, 1200 * 3 + 6)]);
  assert.equal(c.tracks.gpmf.samples.reduce((a, s) => a + s.duration, 0), 108000);
  // the JSON: the header with the cut, the state at 1.2 s, then the readings inside, msp moved
  const m = await readMeta(cut.out, c.tracks.meta);
  assert.deepEqual(m.header.cut, { from_us: 1200000 });
  assert.equal(m.header.started, '2026-12-14T17:00:01.200Z');
  assert.deepEqual([m.readings[0].us, m.readings[0].data], [1e6 / 90000, { 'flight.alt_m': 12, 'link.rssi_dbm': -62, text: { clock: '17:00:01' } }]);
  const msp = m.readings.find((r) => r.data.msp);
  assert.deepEqual([Math.round(msp.us), msp.data.msp], [300000, [[300000, 102, '0a0b0c']]]);
  assert.equal(c.tracks.meta.samples.reduce((a, s) => a + s.duration, 0), 108000);
  // the overlay: the state at 1.2 s as one sync sample, then the samples inside
  assert.deepEqual(c.tracks.overlay.samples.map((s) => s.dts), [0, 27000, 72000]);
  const r = new OverlayReader(cut.out, c.tracks.overlay);
  for (const t of [0, 0.25, 0.4, 0.9, 1.1, 0.1]) { await r.at(t * 1e6); checkComposite(r.state, t + 1.2, 'cut'); }
  // a cut starting before the overlay's first sample: no layers until it
  const s2 = await (async () => {
    const t = { ...rec.tracks.overlay, samples: rec.tracks.overlay.samples.map((s) => ({ ...s, dts: s.dts + 45000 })) };
    const sink = memorySink();
    const mux = new Mp4Writer(sink, { width: 1920, height: 1080, codec: 'hevc' });
    await mux.add(new Uint8Array(await f.slice(rec.samples[0].offset, rec.samples[0].offset + rec.samples[0].size).arrayBuffer()), 1500, true, rec.description);
    return writeTracks(mux, { ...rec, tracks: { overlay: t } }, f, { first: 0, end: 60 });
  })();
  assert.deepEqual(s2.kept, ['overlay']);
});

test('unified: exported with WebCodecs stand-ins: the overlay drawn over each picture, no wasm HUD, the tracks kept', async () => {
  const fake = fakeWebCodecs();
  // a canvas that keeps what is drawn on it: the layers' canvases and where
  const drawn = [];
  const saved = globalThis.OffscreenCanvas;
  globalThis.OffscreenCanvas = class {
    constructor(w, h) { this.width = w; this.height = h; }
    getContext() {
      const self = this;
      return { globalAlpha: 1, globalCompositeOperation: 'source-over', save() {}, restore() {}, putImageData() {},
        // the layers' canvases only (not the pictures, VideoFrames)
        drawImage(src, x, y) { if (self.width === 1920 && src instanceof globalThis.OffscreenCanvas) drawn.push([src.width, src.height, x, y, this.globalAlpha]); } };
    }
  };
  try {
    const video = await blob(UNIFIED);
    const res = await exportRecording({ video, telemetry: null, hud: null, sink: memorySink(), codec: 'hevc', withHud: true,
      encoder: { codec: 'hvc1.1.6.L123.B0' }, software: softDecoder, startUs: 1.2e6, endUs: 2.4e6 });
    assert.equal(res.pictures, 72);
    assert.deepEqual(res.tracks, { kept: ['gpmf', 'meta'], dropped: [{ kind: 'overlay', why: 'drawn into the pictures' }] });
    // 72 pictures: 3 layers each until 1.5 s (18 pictures), then 2 (layer 2 hidden)
    const layers = drawn;
    assert.equal(layers.length, 18 * 3 + 54 * 2);
    assert.deepEqual(layers.slice(0, 3), [[1920, 60, 0, 0, 128 / 255], [300, 100, 100, 800, 1], [64, 64, 1000, 450, 1]]);
    // without the HUD, the overlay is kept as a track, nothing drawn over the pictures
    drawn.length = 0;
    const clean = await exportRecording({ video, hud: null, sink: memorySink(), codec: 'hevc', withHud: false, encoder: { codec: 'hvc1.1.6.L123.B0' }, software: softDecoder });
    assert.deepEqual(clean.tracks.kept, ['gpmf', 'meta', 'overlay']);
    assert.equal(drawn.length, 0);
  } finally { fake.restore(); globalThis.OffscreenCanvas = saved; }
});

test('software H.265: the input buffer is kept from one open to the next, and freed at close', () => {
  // a stand-in for the decoder module: what is allocated and not freed yet
  const held = new Set();
  let next = 16;
  const m = { HEAPU8: new Uint8Array(1 << 16), _malloc: (n) => { const p = next; next += n; held.add(p); return p; }, _free: (p) => { held.delete(p); },
    _hd_open: () => 0, _hd_send: () => 0, _hd_receive: () => 0, _hd_flush: () => {}, _hd_close: () => {} };
  const soft = new SoftHevc(m);
  const rec = { description: new Uint8Array(20), width: 16, height: 16 };
  // a jump in the preview opens the decoder again (soft-preview-worker.js): many times a drag
  for (let i = 0; i < 50; i++) { soft.open(rec); soft.decode(new Uint8Array(1000), i); }
  assert.equal(held.size, 1, `${held.size} buffers held after 50 opens`);
  soft.close();
  assert.equal(held.size, 0);
});

// The Gallery's reads of a receiver's card (export/receiver-http.js's lanes,
// export/copies.js) and the pieces that open a recording before it is copied
// (export/port-file.js, mp4-demux.js over ranges).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { Lanes, LANES, COPY_LANES, HttpFile, PIECE } from '../export/receiver-http.js';
import { copyToComputer, CHUNK } from '../export/copies.js';
import { portFile, PortFile, openPortFile } from '../export/port-file.js';
import { readRecording } from '../export/mp4-demux.js';

const HEVC = new URL('./fixtures/export/fpvOS_20261214_143000.mp4', import.meta.url);
const tick = () => new Promise((r) => setTimeout(r, 0));

test('lanes: at most LANES at once, a copy at most COPY_LANES, the editor\'s reads first', async () => {
  assert.equal(LANES, 6);
  assert.equal(COPY_LANES, 5);
  const l = new Lanes(3, 2);
  const order = [];
  const held = [];
  const ask = (p, name) => l.take(p).then((release) => { order.push(name); held.push(release); });
  // three copies asked: two get a lane, the third waits (a lane kept free)
  ask('copy', 'c1'); ask('copy', 'c2'); ask('copy', 'c3');
  await tick();
  assert.deepEqual(order, ['c1', 'c2']);
  // the editor's read takes the free lane at once
  ask('now', 'n1');
  await tick();
  assert.deepEqual(order, ['c1', 'c2', 'n1']);
  // all three busy: a 'now' and a 'copy' wait; a lane freed goes to the 'now'
  ask('now', 'n2');
  await tick();
  held.shift()();   // c1 done
  await tick();
  assert.deepEqual(order, ['c1', 'c2', 'n1', 'n2']);
  held.shift()();   // c2 done: c3 now
  await tick();
  assert.deepEqual(order, ['c1', 'c2', 'n1', 'n2', 'c3']);
  assert.equal(l.busy, 3);
  // a release twice frees one lane only
  const r = held.shift(); r(); r();
  assert.equal(l.busy, 2);
  // canceled while waiting: said, and its place given up
  const l2 = new Lanes(1, 1);
  const first = await l2.take('now');
  const ctl = new AbortController();
  const waiting = l2.take('copy', ctl.signal);
  ctl.abort();
  await assert.rejects(waiting, /canceled/);
  first();
  assert.equal(l2.busy, 0);
});

// A receiver answering ranges a little late, counting the requests open at
// once (copy-sized ones apart from small ones).
async function slowReceiver(bytes, { delayMs = 30 } = {}) {
  let open = 0, most = 0, mostBig = 0, big = 0;
  const smallWaits = [];
  const server = createServer((req, res) => {
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    const a = Number(m[1]), b = Math.min(Number(m[2]), bytes.length - 1);
    const large = b - a + 1 > 65536, t0 = Date.now();
    open++; most = Math.max(most, open);
    if (large) { big++; mostBig = Math.max(mostBig, big); }
    res.writeHead(206, { 'Content-Length': b - a + 1, 'Content-Range': `bytes ${a}-${b}/${bytes.length}` });
    setTimeout(() => {
      res.end(Buffer.from(bytes.subarray(a, b + 1)), () => {
        open--; if (large) big--;
        if (!large) smallWaits.push(Date.now() - t0);
      });
    }, large ? delayMs * 4 : delayMs);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { host: `http://127.0.0.1:${server.address().port}`, stats: () => ({ most, mostBig, smallWaits }),
    close: () => { server.closeAllConnections(); server.close(); } };
}

test('a copy: CHUNK pieces, COPY_LANES in flight; the editor\'s reads meanwhile do not wait behind it', async () => {
  assert.equal(CHUNK, 4 << 20);
  assert.ok(PIECE >= CHUNK);
  const bytes = new Uint8Array(13 * (1 << 20) + 4321).map((_, i) => (i * 29) >> 2);
  const rx = await slowReceiver(bytes);
  try {
    const f = new HttpFile(rx.host, { name: 'big.mp4', size: bytes.length });
    f.lanes = new Lanes();   // its own (other tests' files share the host's)
    const copy = copyToComputer(f, { chunk: 1 << 20 });
    // the editor's small reads while it runs: each answered in one turn of the server
    const t0 = Date.now();
    for (let i = 0; i < 4; i++) assert.deepEqual(new Uint8Array(await f.slice(i * 1000, i * 1000 + 16).arrayBuffer()), bytes.subarray(i * 1000, i * 1000 + 16));
    const editor = Date.now() - t0;
    const got = await copy;
    assert.deepEqual(new Uint8Array(await got.arrayBuffer()), bytes);
    const s = rx.stats();
    assert.equal(s.mostBig, COPY_LANES);
    assert.ok(s.most <= LANES, `${s.most} at once`);
    assert.ok(editor < 4 * 120 + 400, `the editor's 4 reads took ${editor} ms`);
  } finally { rx.close(); }
});

test('port file: a worker reads the page\'s file by ranges, errors said', async () => {
  const bytes = new Uint8Array(100000).map((_, i) => i & 255);
  const asked = [];
  const remote = { name: 'r.mp4', size: bytes.length, lastModified: 5,
    slice: (a, b) => ({ arrayBuffer: async () => { asked.push([a, b]); if (a === 666) throw new Error('the receiver answered 409'); return bytes.slice(a, b).buffer; } }) };
  const posted = portFile(remote);
  assert.deepEqual([posted.size, posted.name, posted.lastModified], [bytes.length, 'r.mp4', 5]);
  const f = openPortFile(posted);
  assert.ok(f instanceof PortFile);
  const [x, y] = await Promise.all([f.slice(10, 20).arrayBuffer(), f.slice(99990).arrayBuffer()]);
  assert.deepEqual(new Uint8Array(x), bytes.subarray(10, 20));
  assert.deepEqual(new Uint8Array(y), bytes.subarray(99990));
  await assert.rejects(f.slice(666, 700).arrayBuffer(), /409/);
  assert.deepEqual(asked, [[10, 20], [99990, 100000], [666, 700]]);
  // a Blob is passed as it is
  const blob = new Blob([bytes]);
  assert.equal(openPortFile(blob), blob);
  f.close();
  posted.port.close();
});

test('opening early: a recording\'s index read by ranges over the port, a few small reads, not the file', async () => {
  const bytes = new Uint8Array(await readFile(HEVC));
  let read = 0, reads = 0;
  const remote = { name: 'r.mp4', size: bytes.length,
    slice: (a, b) => ({ arrayBuffer: async () => { reads++; read += b - a; return bytes.slice(a, b).buffer; } }) };
  const f = openPortFile(portFile(remote));
  const rec = await readRecording(f);
  assert.deepEqual([rec.width, rec.height, rec.count, rec.codec], [1920, 1080, 180, 'hevc']);
  assert.ok(read < bytes.length / 4, `${read} of ${bytes.length} bytes read for the index`);
  assert.ok(reads <= 6, `${reads} reads`);
  f.close();
});

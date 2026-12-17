// The P1 ground units' install over stock's USB network (stages/p1-ssh-bootstrap.js):
// the pinned installer, the archive it goes in, the command run on stock, and
// how each answer of stock's is taken. The command itself was run on busybox
// against a fake stock (refusals, staging, a truncated transfer undone).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tarEntries } from '../archive.js';
import { loadP1GndBootstrap, stageCommand, stageP1Installer as stageP1GndInstaller, ustar, SshRefused, P1_SSH_SECRET as P1_GND_SSH_SECRET } from '../stages/p1-ssh-bootstrap.js';
import { FPVOS_P1_GND } from '../devices/fpvos-p1-gnd.js';
import { p1RootIssues } from '../devices/p1-root.js';

const fetcher = async (url) => new Response(await fs.readFile(new URL(url)));
const sha = (b) => createHash('sha256').update(b).digest('hex');

test('the pinned installer and launcher load and match their manifest, built from a fpvOS commit', async () => {
  const a = await loadP1GndBootstrap({ fetcher });
  assert.equal(a.manifest.board, 'p1-gnd');
  assert.match(a.manifest.source_commit, /^[0-9a-f]{40}$/);
  assert.deepEqual(a.manifest.stock.versions, ['2.1.4.rel']);
  assert.equal(sha(a.binary.bytes), a.manifest.files['fpvos-update-p1-gnd'].sha256);
  assert.equal(sha(a.launcher.bytes), a.manifest.files['bootstrap.sh'].sha256);
  // a static aarch64 ELF, and the launcher that runs it from stock's clean mode
  assert.deepEqual([...a.binary.bytes.subarray(0, 4)], [0x7f, 0x45, 0x4c, 0x46]);
  const launcher = new TextDecoder().decode(a.launcher.bytes);
  assert.match(launcher, /upgrade_mode:-}" = web/);
  assert.match(launcher, /exec \/usrdata\/fpvos-update bootstrap/);
});

test('a changed manifest or file is refused', async () => {
  const changed = (name, edit) => async (url) => {
    const r = await fetcher(url);
    return new URL(url).pathname.endsWith(name) ? new Response(edit(new Uint8Array(await r.arrayBuffer()))) : r;
  };
  await assert.rejects(loadP1GndBootstrap({ fetcher: changed('manifest.json', (b) => { b[b.length - 2] ^= 1; return b; }) }), /manifest SHA-256/);
  await assert.rejects(loadP1GndBootstrap({ fetcher: changed('bootstrap.sh', (b) => { b[0] ^= 1; return b; }) }), /bootstrap\.sh: size\/SHA-256/);
});

test('the archive is a ustar stock\'s busybox reads: both files, whole, owned by root', async () => {
  const a = await loadP1GndBootstrap({ fetcher });
  const tar = ustar([['fpvos-update', 0o700, a.binary.bytes], ['fpvos-bootstrap.sh', 0o700, a.launcher.bytes]]);
  assert.equal(tar.length % 512, 0);
  const entries = tarEntries(tar);
  assert.deepEqual(entries.map((e) => e.name), ['fpvos-update', 'fpvos-bootstrap.sh']);
  assert.equal(sha(tar.subarray(entries[0].offset, entries[0].offset + entries[0].size)), a.binary.sha256);
  assert.equal(new TextDecoder().decode(tar.subarray(265, 269)), 'root');
});

test('the command checks before it writes, and writes only to /usrdata', async () => {
  const a = await loadP1GndBootstrap({ fetcher });
  const sh = stageCommand(a);
  const firstWrite = sh.indexOf('rm -rf "$T" "$D/fpvos-update"');
  for (const check of ['P1_GND_COMMON', 'start_clean_system.sh', 'flagfile=/usrdata/sirius-clean-system-flag', 'ubi.mtd=1[78]', '[ ! -e "$F" ]', 'df -k']) {
    assert.ok(sh.indexOf(check) > 0 && sh.indexOf(check) < firstWrite, `${check} is checked before anything is written`);
  }
  assert.match(sh, /\*'"2\.1\.4\.rel"'\*\) hook=dc802e48d52086fdfb8c7681d1133d4ad790fc2d107b8259f478bb035dd3b132/);
  assert.ok(sh.includes(a.binary.sha256) && sh.includes(a.launcher.sha256));
  assert.match(sh, /echo 'web:\/usrdata\/fpvos-bootstrap\.sh' > "\$F"/);
  // no write anywhere but /usrdata: every redirect and move targets $D, $T or $F
  for (const m of sh.matchAll(/(?:>|mv [^ ]+) +("?[^ ;|&]+)/g)) assert.match(m[1], /^"?\$(D|T|F)\b/, `writes to ${m[1]}`);
  assert.ok(sh.endsWith('echo STAGED'));
});

// A fake app: ssh.exec answers with the given results, in order.
function fakeApp(results) {
  const calls = [];
  return { calls, secrets: [P1_GND_SSH_SECRET], ssh: { exec: async (req) => {
    calls.push(req);
    const r = results.shift();
    if (r instanceof Error) throw r;
    req.onEvent?.({ hostKey: 'ab' });
    return r ?? { exitStatus: 0, text: '' };
  } } };
}
const stage = async (app) => stageP1GndInstaller({ app, auth: { secret: P1_GND_SSH_SECRET }, assets: await loadP1GndBootstrap({ fetcher }), wait: async () => {} });

const CHECK_OK = { exitStatus: 0, text: 'STOCK P1_GND_COMMON 2.1.4.rel\nCHECKED\n' };

test('staged: checked first (no input), then the installer, then the restart, over the same link', async () => {
  const app = fakeApp([CHECK_OK, { exitStatus: 0, text: 'STOCK P1_GND_COMMON 2.1.4.rel\nCHECKED\nSTAGED\n' }, { exitStatus: 0, text: '' }]);
  await stage(app);
  assert.equal(app.calls.length, 3);
  assert.deepEqual(app.calls[0].link.remote, [192, 168, 3, 100]);
  assert.equal(app.calls[0].link.productId, 0x0101);
  assert.equal(app.calls[0].secret, P1_GND_SSH_SECRET);
  assert.equal(app.calls[0].input, undefined, 'the check has no input: its answer comes at once');
  assert.match(app.calls[0].command, /echo CHECKED$/);
  assert.ok(app.calls[1].input.length > 1_400_000, 'the archive goes as the staging command\'s input');
  assert.match(app.calls[1].command, /echo STAGED$/);
  assert.match(app.calls[2].command, /reboot/);
  assert.equal(app.calls[2].input, undefined);
});

test('the restart: a session dropped as stock goes down is the restart; a command that never reached stock is asked again, then said', async () => {
  const STAGED = { exitStatus: 0, text: 'STOCK P1_GND_COMMON 2.1.4.rel\nCHECKED\nSTAGED\n' };
  // dropbear drops the session as the unit goes down: that is the restart
  let app = fakeApp([CHECK_OK, STAGED, new Error('ssh read: the connection was closed')]);
  await stage(app);
  assert.equal(app.calls.length, 3);
  // the link gone once, there again: asked a second time
  app = fakeApp([CHECK_OK, STAGED, new Error('no answer from 192.168.3.100:22'), { exitStatus: 0, text: '' }]);
  await stage(app);
  assert.equal(app.calls.length, 4);
  assert.match(app.calls[3].command, /reboot/);
  // never there again: said, and not as a refusal (the installer and its flag
  // are on the unit, so no bootloader steps)
  app = fakeApp([CHECK_OK, STAGED, new Error('no answer from 192.168.3.100:22'), new Error('RNDIS bulk read: no device'), new Error('the connection timed out')]);
  await assert.rejects(stage(app), (e) => {
    assert.ok(!(e instanceof SshRefused));
    assert.equal(e.staged, true);
    assert.match(e.message, /installer is on the unit, but stock could not be told to restart.*timed out/);
    return true;
  });
  assert.equal(app.calls.length, 5);
});

test('every refusal is SshRefused (the bootloader steps instead), with stock\'s reason, and no restart', async () => {
  for (const [results, why] of [
    [[{ exitStatus: 3, text: 'STOCK P1_GND_COMMON 2.0.8.rel\nREFUSED: stock version not tested for this install: 2.0.8.rel' }], /^stock P1_GND_COMMON 2\.0\.8\.rel: stock version not tested/],
    [[CHECK_OK, { exitStatus: 4, text: 'CHECKED\nFAILED: the files did not arrive whole' }], /undone.*did not arrive whole/],
    // an upload that fails part-way every time: undone on the unit each time
    [[CHECK_OK, new Error('ssh send: timed out'), new Error('ssh send: timed out'), new Error('ssh send: timed out')], /2\.1\.4\.rel: the installer did not get through/],
    [[new Error('authentication failed for root')], /refused the root login/],
    [[new Error('no answer from 192.168.3.100:22'), new Error('no answer from 192.168.3.100:22'), new Error('no answer from 192.168.3.100:22')], /did not answer SSH/],
    [[new Error('the USB network device is not present')], /no SSH to stock/],
  ]) {
    const app = fakeApp(results);
    await assert.rejects(stage(app), (e) => e instanceof SshRefused && why.test(e.message));
    assert.ok(!app.calls.some((c) => /reboot/.test(c.command)), 'no restart after a refusal');
  }
});

test('lost once the whole installer was sent: an error (no bootloader path), not SshRefused', async () => {
  const app = fakeApp([CHECK_OK]);
  const exec = app.ssh.exec;
  app.ssh.exec = async (req) => {
    if (!req.input) return exec(req);
    app.calls.push(req);
    req.onEvent({ sent: req.input.length });
    throw new Error('connection reset');
  };
  await assert.rejects(stage(app), (e) => !(e instanceof SshRefused) && /lost once the installer was sent/.test(e.message));
  assert.equal(app.calls.length, 2, 'not tried again');
});

test('not reached at first: tried again, then staged', async () => {
  const app = fakeApp([new Error('no answer from 192.168.3.100:22'), CHECK_OK, { exitStatus: 0, text: 'CHECKED\nSTAGED' }, {}]);
  await stage(app);
  assert.equal(app.calls.length, 4);
});

test('the P1 ground profile offers the install over SSH in the app, with the app\'s secret', () => {
  const ssh = FPVOS_P1_GND.meta.preparation.ssh;
  assert.equal(ssh.secret, 'betafpv-p1-stock-root');
  assert.deepEqual({ ...ssh.modules }, { net: 1, ssh: 1 });
  assert.equal(typeof ssh.stage, 'function');
});

test('the installer is taken for one that installs these bundles (its commit carries the root on flash)', async () => {
  const { manifest } = await loadP1GndBootstrap({ fetcher });
  // as it answers on USB: its build's version, the commit's first 8 digits
  const info = { sdk: `2026.11.beta1+g${manifest.source_commit.slice(0, 8)}`, detail: 'clean RAM mode' };
  assert.deepEqual(p1RootIssues(info), []);
});

test('stock says what it is once, as soon as the check reads it: product, version, hardware, address; a refused unit too', async () => {
  const told = [];
  const assets = await loadP1GndBootstrap({ fetcher });
  const run = (results) => stageP1GndInstaller({ app: fakeApp(results), auth: { secret: P1_GND_SSH_SECRET }, assets, wait: async () => {}, onStock: (s) => told.push(s) });
  await run([{ exitStatus: 0, text: 'STOCK P1_GND_COMMON 2.1.4.rel V1.0\nCHECKED\n' }, { exitStatus: 0, text: 'STOCK P1_GND_COMMON 2.1.4.rel V1.0\nCHECKED\nSTAGED\n' }, { exitStatus: 0, text: '' }]);
  assert.deepEqual(told, [{ product: 'P1_GND_COMMON', version: '2.1.4.rel', hardware: 'V1.0', address: '192.168.3.100' }], 'once, not again for the staging');
  told.length = 0;
  await assert.rejects(run([{ exitStatus: 3, text: 'STOCK P1_GND_COMMON 2.0.8.rel -\nREFUSED: stock version not tested for this install: 2.0.8.rel' }]), SshRefused);
  assert.deepEqual(told, [{ product: 'P1_GND_COMMON', version: '2.0.8.rel', hardware: '', address: '192.168.3.100' }]);
  assert.match(stageCommand(assets), /echo "STOCK \$\(field product_version\) \$\(field software_version\) \$\(field hardware_version\)"/);
});

test('several passwords, comma-separated: each in turn at the same address; the one stock takes stages and restarts', async () => {
  const refused = new Error('the unit did not accept the password');
  const assets = await loadP1GndBootstrap({ fetcher });
  const run = (app, auth) => stageP1GndInstaller({ app, auth, assets, wait: async () => {} });
  const app = fakeApp([refused, CHECK_OK, { exitStatus: 0, text: 'STOCK P1_GND_COMMON 2.1.4.rel\nCHECKED\nSTAGED\n' }, { exitStatus: 0, text: '' }]);
  await run(app, { password: ' one-for-1.0.44 , two-for-2.x,' });
  assert.deepEqual(app.calls.map((c) => c.password), ['one-for-1.0.44', 'two-for-2.x', 'two-for-2.x', 'two-for-2.x']);
  assert.ok(app.calls.every((c) => JSON.stringify(c.link.remote) === '[192,168,3,100]'));
  // typed ones first, then the app's own
  const mixed = fakeApp([refused, refused, CHECK_OK, { exitStatus: 0, text: 'CHECKED\nSTAGED\n' }, { exitStatus: 0, text: '' }]);
  await run(mixed, [{ password: 'a,b' }, { secret: P1_GND_SSH_SECRET }]);
  assert.deepEqual(mixed.calls.map((c) => c.password ?? c.secret), ['a', 'b', P1_GND_SSH_SECRET, P1_GND_SSH_SECRET, P1_GND_SSH_SECRET]);
  // none taken: refused (the bootloader steps), saying so
  const none = fakeApp([refused, refused]);
  await assert.rejects(run(none, { password: 'a,b' }), (e) => e instanceof SshRefused && /each of the 2 passwords/.test(e.message));
  assert.equal(none.calls.length, 2);
});

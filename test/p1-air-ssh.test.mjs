// The P1 Air's install over stock's USB network (stages/p1-ssh-bootstrap.js,
// the ground units' stage with the Air's installer): every stock release
// surveyed (1.0.44, 2.0.5, 2.0.6, 2.1.2) has the same clean mode, so the
// command takes them all and checks that clean mode's script on the unit.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { loadP1AirBootstrap, loadP1GndBootstrap, stageCommand, stageP1Installer, SshRefused, P1_SSH_SECRET } from '../stages/p1-ssh-bootstrap.js';
import { FPVOS_P1_AIR } from '../devices/fpvos-p1-air.js';
import { p1RootIssues } from '../devices/p1-root.js';

const fetcher = async (url) => new Response(await fs.readFile(new URL(url)));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const CLEAN = 'dc802e48d52086fdfb8c7681d1133d4ad790fc2d107b8259f478bb035dd3b132';

test('the P1 Air installer loads, matches its manifest, and covers every stock release', async () => {
  const a = await loadP1AirBootstrap({ fetcher });
  assert.equal(a.manifest.board, 'p1-air');
  assert.equal(a.manifest.board_id, 1345409867);
  assert.equal(a.manifest.stock.product, 'P1_SKY');
  assert.deepEqual(a.manifest.stock.versions, ['1.0.44.rel', '2.0.5.rel', '2.0.6.rel', '2.1.2.rel']);
  for (const v of a.manifest.stock.versions) assert.equal(a.manifest.stock.start_clean_system_sha256[v], CLEAN);
  assert.equal(sha(a.binary.bytes), a.manifest.files['fpvos-update-p1-air'].sha256);
  assert.deepEqual([...a.binary.bytes.subarray(0, 4)], [0x7f, 0x45, 0x4c, 0x46]);
  const launcher = new TextDecoder().decode(a.launcher.bytes);
  assert.match(launcher, /upgrade_mode:-}" = web/);
  assert.match(launcher, /exec \/usrdata\/fpvos-update bootstrap/);
});

test('the command is the ground units\', for P1_SKY: checked before anything is written', async () => {
  const a = await loadP1AirBootstrap({ fetcher });
  const sh = stageCommand(a);
  const firstWrite = sh.indexOf('rm -rf "$T" "$D/fpvos-update"');
  // ubi.mtd=17/18: a NAND root, never a P1 AIO (also P1_SKY, on NOR)
  for (const check of ['"P1_SKY"', 'start_clean_system.sh', 'flagfile=/usrdata/sirius-clean-system-flag', 'ubi.mtd=1[78]', '[ ! -e "$F" ]', 'df -k']) {
    assert.ok(sh.indexOf(check) > 0 && sh.indexOf(check) < firstWrite, `${check} is checked before anything is written`);
  }
  for (const v of ['1.0.44', '2.0.5', '2.0.6', '2.1.2']) assert.ok(sh.includes(`*'"${v}.rel"'*) hook=${CLEAN}`), v);
  assert.ok(!sh.includes('P1_GND_COMMON'));
  assert.ok(sh.includes(a.binary.sha256) && sh.includes(a.launcher.sha256));
  // and the ground units' still says theirs
  assert.ok(stageCommand(await loadP1GndBootstrap({ fetcher })).includes('"P1_GND_COMMON"'));
});

test('the P1 Air takes the SSH path in the desktop app, and the page takes its installer', async () => {
  const ssh = FPVOS_P1_AIR.meta.preparation.ssh;
  assert.equal(ssh.secret, P1_SSH_SECRET);
  assert.deepEqual({ ...ssh.modules }, { net: 1, ssh: 1 });
  assert.equal((await ssh.loadAssets({ fetcher })).manifest.board, 'p1-air');
  const { manifest } = await loadP1AirBootstrap({ fetcher });
  assert.deepEqual(p1RootIssues({ sdk: `2026.11.beta1+g${manifest.source_commit.slice(0, 8)}`, detail: 'clean RAM mode' }), []);
});

// A fake app: stock answers SSH only at `at`; elsewhere, no answer.
function airApp(at, staged = 'STAGED') {
  const calls = [];
  return { calls, ssh: { exec: async (req) => {
    calls.push(req);
    if (req.link.remote.join('.') !== at) throw new Error(`no answer from ${req.link.remote.join('.')}:22 (is the unit on stock and plugged in?)`);
    req.onEvent?.({ hostKey: 'ab' });
    if (/reboot/.test(req.command)) return { exitStatus: 0, text: '' };
    const stock = `STOCK P1_SKY ${at === '192.168.3.99' ? '2.1.2.rel' : '1.0.44.rel'}\n`;
    return req.input ? { exitStatus: 0, text: `${stock}CHECKED\n${staged}\n` } : { exitStatus: 0, text: `${stock}CHECKED\n` };
  } } };
}

test('a P1 Air is looked for at 192.168.3.99 (stock 2.x) and 192.168.3.100 (1.0.44); the one that answers gets the installer', async () => {
  const assets = await loadP1AirBootstrap({ fetcher });
  for (const at of ['192.168.3.99', '192.168.3.100']) {
    const app = airApp(at);
    const said = [];
    await stageP1Installer({ app, auth: { secret: P1_SSH_SECRET }, assets, wait: async () => {}, status: (t) => said.push(t) });
    const used = app.calls.map((c) => c.link.remote.join('.'));
    assert.equal(used[0], '192.168.3.99', '2.x first: most P1 Airs');
    assert.deepEqual(used.slice(-2), [at, at], 'staged and restarted at the address that answered');
    assert.ok(app.calls.every((c) => c.link.connectTimeoutMs === 5000 || c.link.connectTimeoutMs === 10000));
    assert.ok(said.some((t) => t.includes(at === '192.168.3.99' ? 'Stock P1_SKY 2.1.2.rel' : 'Stock P1_SKY 1.0.44.rel')), said.join(' | '));
  }
});

test('a P1 Air answering at neither address: refused (the bootloader steps), naming both', async () => {
  const app = airApp('nowhere');
  await assert.rejects(stageP1Installer({ app, auth: { secret: P1_SSH_SECRET }, assets: await loadP1AirBootstrap({ fetcher }), wait: async () => {} }),
    (e) => e instanceof SshRefused && /192\.168\.3\.99 or 192\.168\.3\.100/.test(e.message));
  assert.equal(app.calls.length, 6, 'both addresses, three times');
});

test('room on /usrdata: the files and 64 KB more, so a 1.0.44 P1 Air (1700 KB free) is not refused', async () => {
  const assets = await loadP1AirBootstrap({ fetcher });
  const needed = Number(/-ge (\d+) \]/.exec(stageCommand(assets))[1]);
  const files = Math.ceil((assets.binary.bytes.length + assets.launcher.bytes.length) / 1024);
  assert.ok(needed >= files + 63 && needed <= files + 65, `${needed} KB for ${files} KB of files`);
  assert.ok(needed < 1700, `${needed} KB fits the 1700 KB a 1.0.44 P1 Air has`);
});

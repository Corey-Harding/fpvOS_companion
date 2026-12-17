// A stock BETAFPV P1 in the desktop app (the P1 Air, and the ground units: P1
// HD VRX, VR04 goggles): the fpvOS installer staged over stock's USB network
// and SSH, then started by stock's own one-shot clean mode, in place of the
// bootloader's 5-minute recovery upload (about a minute in all). The installer
// comes up as the recovery does (1d6b:0104, fpvOS updater, "clean RAM mode"),
// and the install goes on from there unchanged.
//
//   1. connect     RNDIS to stock (1d6b:0101), SSH as root to stock's address
//                  (192.168.3.100; a P1 Air from 2.0.5 on, 192.168.3.99)
//   2. check       read only: the board's stock product on a version of the
//                  manifest's, its start_clean_system.sh as read on it (the
//                  hook that runs the launcher), the flag file on the command
//                  line, a NAND root (ubi.mtd=17/18: never a P1 AIO, NOR), no
//                  clean flag set, room on /usrdata
//   3. stage       the installer and its launcher (hash-pinned assets) to
//                  /usrdata, checked again there; the clean flag
//                  `web:/usrdata/fpvos-bootstrap.sh`
//   4. restart     stock's clean mode consumes the flag and sources the
//                  launcher; the installer copies itself to RAM, deletes both
//                  files, and comes up on USB as fpvOS's updater
//
// Nothing is written before the check passes; a refusal there (or no SSH)
// leaves the unit as it was, and the page takes the bootloader path instead.
// A failure while staging removes what was staged, the flag included. Only
// /usrdata is written; flash is written later by the installer, with its own
// bank rules (stock kept on the other bank).
//
// Every stock release surveyed has the same start_clean_system.sh (sha256
// dc802e48...): P1 Air 1.0.44, 2.0.5, 2.0.6, 2.1.2 and P1 ground 2.1.4.
// Tested on a P1 HD VRX on stock 2.1.4 (fpvOS 7266654, 2026-12-17; the
// installer from 4611b3b on reports its version, so the page takes it
// without ?dev).

// Each board's installer: its pinned manifest, the stock product it is for.
export const P1_SSH_BOARDS = Object.freeze({
  'p1-gnd': Object.freeze({ name: 'P1 ground', base: new URL('../assets/p1-gnd-updater/bootstrap-v1/', import.meta.url),
    manifestSha256: 'a8a29bb7ae6924acb284429ee70f28044152c73a08456d6be18cc1c985ba53bf', boardId: 1345406788, product: 'P1_GND_COMMON',
    remotes: Object.freeze([[192, 168, 3, 100]]) }),
  'p1-air': Object.freeze({ name: 'P1 Air', base: new URL('../assets/p1-updater/bootstrap-v1/', import.meta.url),
    manifestSha256: '9d9cb2ba84116e4709ab50783e223940728fd9edc70402b08be2f841b5f257de', boardId: 1345409867, product: 'P1_SKY',
    // stock's address on its USB network (/etc/usb_gadget_configfs.sh):
    // 192.168.3.99 from 2.0.5 on, 192.168.3.100 on 1.0.44 (as every ground unit)
    remotes: Object.freeze([[192, 168, 3, 99], [192, 168, 3, 100]]) }),
});
export const P1_STOCK_NET_USB = Object.freeze({ vendorId: 0x1d6b, productId: 0x0101 });
export const P1_SSH_SECRET = 'betafpv-p1-stock-root';   // the app's built-in stock root password (the P1 AIO's)
const link = (remote, connectTimeoutMs = 10000) => ({ ...P1_STOCK_NET_USB, local: [192, 168, 3, 50], prefix: 24, remote: [...remote], port: 22, connectTimeoutMs });
const dotted = (remote) => remote.join('.');
const TRIES = 3;
const te = new TextEncoder();
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (bytes) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Refused before anything was written: the page takes the bootloader path.
export class SshRefused extends Error {
  constructor(message) { super(message); this.name = 'SshRefused'; }
}

async function fetchBytes(b, name, limit, fetcher, signal) {
  const response = await fetcher(new URL(name, b.base), { signal, cache: 'no-store' });
  if (!response.ok) throw new Error(`Cannot load the ${b.name} installer's ${name}: HTTP ${response.status}.`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > limit) throw new Error(`The ${b.name} installer's ${name} exceeds its size limit.`);
  return bytes;
}

const safe = (s) => typeof s === 'string' && /^[A-Za-z0-9._-]+$/.test(s);

// The board's pinned installer and launcher, checked against their manifest.
export async function loadP1Bootstrap(board, { fetcher = globalThis.fetch, signal } = {}) {
  const b = P1_SSH_BOARDS[board];
  if (!b) throw new Error(`No installer over SSH for ${board}.`);
  const raw = await fetchBytes(b, 'manifest.json', 8192, fetcher, signal);
  if (await sha256(raw) !== b.manifestSha256) throw new Error(`${b.name} installer manifest SHA-256 mismatch.`);
  const manifest = JSON.parse(new TextDecoder().decode(raw));
  const stock = manifest.stock;
  if (manifest.format !== 1 || manifest.version !== 'bootstrap-v1' || manifest.board !== board || manifest.board_id !== b.boardId
    || !/^[0-9a-f]{40}$/.test(manifest.source_commit) || stock?.product !== b.product || !Array.isArray(stock.versions) || !stock.versions.length
    || stock.versions.some((v) => !safe(v) || !/^[0-9a-f]{64}$/.test(stock.start_clean_system_sha256?.[v] ?? ''))) throw new Error(`Unsupported ${b.name} installer manifest.`);
  const file = async (name, limit) => {
    const entry = manifest.files?.[name];
    if (!Number.isInteger(entry?.size) || entry.size < 1 || entry.size > limit || !/^[0-9a-f]{64}$/.test(entry.sha256)) throw new Error(`Invalid ${b.name} installer metadata.`);
    const bytes = await fetchBytes(b, name, entry.size, fetcher, signal);
    if (bytes.length !== entry.size || await sha256(bytes) !== entry.sha256) throw new Error(`The ${b.name} installer's ${name}: size/SHA-256 mismatch.`);
    return { bytes, sha256: entry.sha256 };
  };
  return { manifest, binary: await file(`fpvos-update-${board}`, 2 << 20), launcher: await file('bootstrap.sh', 4096) };
}
export const loadP1GndBootstrap = (options) => loadP1Bootstrap('p1-gnd', options);
export const loadP1AirBootstrap = (options) => loadP1Bootstrap('p1-air', options);

// A ustar archive of [name, mode, bytes], owner root, as stock's busybox tar reads it.
export function ustar(files) {
  const blocks = [];
  for (const [name, mode, bytes] of files) {
    const h = new Uint8Array(512);
    const put = (at, s) => h.set(te.encode(s), at);
    put(0, name);
    put(100, `${mode.toString(8).padStart(7, '0')}\0`);
    put(108, '0000000\0'); put(116, '0000000\0');
    put(124, `${bytes.length.toString(8).padStart(11, '0')}\0`);
    put(136, '00000000000\0');
    put(156, '0');
    put(257, 'ustar\x0000');
    put(265, 'root'); put(297, 'root');
    h.fill(32, 148, 156);
    put(148, `${h.reduce((n, b) => n + b, 0).toString(8).padStart(6, '0')}\0 `);
    blocks.push(h, bytes, new Uint8Array((512 - (bytes.length % 512)) % 512));
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of blocks) { out.set(b, at); at += b.length; }
  return out;
}

// The read-only check, the same in both commands: the stock version first
// (STOCK <product> <version> <hardware>, each "-" when the file lacks it),
// then a refusal, or nothing.
function checkPart({ manifest, binary, launcher }) {
  const { product, versions } = manifest.stock;
  const hookCases = versions.map((v) => `  *'"${v}"'*) hook=${manifest.stock.start_clean_system_sha256[v]} ;;`).join('\n');
  // the files and 64 KB more: a P1 Air on 1.0.44 has 1700 KB free there (its
  // 1.5 MB installer and a 256 KB margin missed by 15 KB); stock restarts into
  // clean mode right after, so it never runs with /usrdata this full
  const room = Math.ceil(binary.bytes.length / 1024) + launcher.bytes.length / 1024 + 64;
  return `export PATH=/sbin:/usr/sbin:/bin:/usr/bin
D=/usrdata; F=$D/sirius-clean-system-flag; T=$D/.fpvos-stage; staged=
undo() { rm -rf "$T"; if [ -n "$staged" ]; then rm -f "$D/fpvos-update" "$D/fpvos-bootstrap.sh" "$F"; fi; sync; }
refuse() { echo "REFUSED: $*"; rm -rf "$T"; exit 3; }
fail() { echo "FAILED: $*"; undo; exit 4; }
V=$(cat /usr/usrdata/sdk_version.json 2>/dev/null) || refuse "no stock version file (/usr/usrdata/sdk_version.json)"
field() { f=$(echo "$V" | tr -d '\\n' | sed -n 's/.*"'"$1"'"[^"]*"\\([^" ]*\\)".*/\\1/p'); echo "\${f:--}"; }
echo "STOCK $(field product_version) $(field software_version) $(field hardware_version)"
case "$V" in *'"${product}"'*) ;; *) refuse "not this unit's stock firmware (${product})" ;; esac
hook=
case "$V" in
${hookCases}
esac
[ -n "$hook" ] || refuse "stock version not tested for this install: $(echo "$V" | tr -d '\\n' | sed 's/.*"software_version"[^"]*"\\([^"]*\\)".*/\\1/')"
[ "$(sha256sum /etc/init.d/start_clean_system.sh 2>/dev/null | cut -d' ' -f1)" = "$hook" ] || refuse "stock's clean mode differs from the one tested"
grep -q 'flagfile=/usrdata/sirius-clean-system-flag' /proc/cmdline || refuse "no clean flag file on stock's command line"
grep -q 'ubi.mtd=1[78]' /proc/cmdline || refuse "stock does not run from either bank's root"
[ ! -e "$F" ] || refuse "a clean flag is already set: restart the unit and try again"
avail=$(df -k "$D" | awk 'NR==2 {print $4}')
[ -n "$avail" ] && [ "$avail" -ge ${Math.ceil(room)} ] || refuse "not enough room on /usrdata (\${avail:-?} KB free, ${Math.ceil(room)} KB needed)"
`;
}

// The check alone, with no input: its answer comes at once (STOCK, then
// CHECKED or REFUSED: <why>), not after an upload.
export function checkCommand(assets) {
  return `${checkPart(assets)}echo CHECKED`;
}

// The one command that stages: the check again (nothing is written unless it
// passes), then the staging, reading the tar on its standard input. Its last
// line says how it ended: REFUSED: <why> (nothing written, or all of it
// removed again), FAILED: <why> (staging failed; what it staged is removed),
// STAGED.
export function stageCommand(assets) {
  const { binary, launcher } = assets;
  return `${checkPart(assets)}echo "CHECKED"
# leftovers of an earlier try (no flag: never started) go first
rm -rf "$T" "$D/fpvos-update" "$D/fpvos-bootstrap.sh"
staged=1
mkdir "$T" || fail "mkdir"
tar -x -C "$T" || fail "the files did not arrive whole"
[ "$(sha256sum "$T/fpvos-update" | cut -d' ' -f1)" = ${binary.sha256} ] || fail "installer SHA-256"
[ "$(sha256sum "$T/fpvos-bootstrap.sh" | cut -d' ' -f1)" = ${launcher.sha256} ] || fail "launcher SHA-256"
mv "$T/fpvos-update" "$D/fpvos-update" && mv "$T/fpvos-bootstrap.sh" "$D/fpvos-bootstrap.sh" || fail "mv"
chmod 700 "$D/fpvos-update" "$D/fpvos-bootstrap.sh" || fail "chmod"
sync
[ "$(sha256sum "$D/fpvos-update" | cut -d' ' -f1)" = ${binary.sha256} ] || fail "installer SHA-256 on /usrdata"
echo 'web:/usrdata/fpvos-bootstrap.sh' > "$F" || fail "the clean flag"
sync
rm -rf "$T"
echo STAGED`;
}

// not reached (nothing sent): tried again; the stock link's own USB errors too
const notReached = (m) => /^no answer from/.test(m) || /refused the connection$/.test(m) || /timed out/i.test(m) || /^RNDIS bulk/.test(m);

// Stage the installer on a stock unit and restart it into clean mode.
// app: fpvosDesktop; auth: { password } or { secret }, or a list of them, tried
// in turn (a password with commas is several: stock 1.0.44's root password is
// not 2.x's). Resolves when the unit
// was told to restart; throws SshRefused when nothing was written.
//   1. the check alone (no input): the stock version, and a refusal at once
//   2. the staging, the installer on its input (progress as it goes)
//   onStock({ product, version, hardware, address }): once, as soon as stock
//   said what it is (before the check's verdict: a refused unit too)
export async function stageP1Installer({ app, auth, assets, signal, status = () => {}, progress = () => {}, onStock = () => {}, wait = sleep }) {
  const tar = ustar([['fpvos-update', 0o700, assets.binary.bytes], ['fpvos-bootstrap.sh', 0o700, assets.launcher.bytes]]);
  const aborted = () => { if (signal?.aborted) throw Object.assign(new Error('Cancelled.'), { name: 'AbortError' }); };
  const loginRefused = (m) => /auth|password|permission denied/i.test(m);
  let stock = '';
  // the logins to try, in order; the one stock takes is used after
  const logins = [auth].flat().filter(Boolean).flatMap((a) => (typeof a.password === 'string'
    ? a.password.split(',').map((p) => p.trim()).filter(Boolean).map((password) => ({ password })) : [a]));
  if (!logins.length) throw new SshRefused('no stock root password');
  let login = 0;
  // the check's STOCK line: told once; stock = "<product> <version>"
  const stockSaid = (line, address) => {
    if (stock) return;
    const [product = '-', version = '-', hardware = '-'] = line.slice(6).trim().split(/\s+/);
    const known = (x) => (x === '-' ? '' : x);
    stock = [known(product), known(version)].filter(Boolean).join(' ') || '(version unknown)';
    onStock({ product: known(product), version: known(version), hardware: known(hardware), address: dotted(address) });
  };

  // 1. the check: nothing written, so any failure here is a refusal. Each of
  // the board's stock addresses in turn (the one that answers is used after).
  const remotes = P1_SSH_BOARDS[assets.manifest.board]?.remotes ?? [[192, 168, 3, 100]];
  const wait1 = remotes.length > 1 ? 5000 : 10000;
  let checked = null, last = '', remote = remotes[0];
  for (let i = 1; i <= TRIES && !checked; i++) {
    for (const r of remotes) {
      if (checked) break;
      aborted();
      remote = r;
      // a refused login: the next password, at once, at the same address
      for (let refused = true; refused && !checked;) {
        refused = false;
        const which = logins.length > 1 ? `, password ${login + 1} of ${logins.length}` : '';
        try {
          status(`Connecting to stock over USB (${dotted(r)}${i > 1 ? `, try ${i} of ${TRIES}` : ''})…`);
          checked = await app.ssh.exec({ link: link(r, wait1), user: 'root', ...logins[login], command: checkCommand(assets), onEvent: (e) => {
            if ('hostKey' in e) status(`Checking stock…${which ? ` (${which.slice(2)})` : ''}`);
            else if ('line' in e && /^STOCK /.test(e.line)) { stockSaid(e.line, r); status(`Checking stock ${stock}…`); }
          } });
        } catch (e) {
          last = String(e?.message ?? e);
          if (loginRefused(last)) {
            if (login + 1 >= logins.length) {
              throw new SshRefused(logins.length > 1 ? `stock refused the root login with each of the ${logins.length} passwords (${last})` : `stock refused the root login (${last})`);
            }
            login++; refused = true; aborted();
            continue;
          }
          if (!notReached(last)) throw new SshRefused(`no SSH to stock (${last})`);
        }
      }
    }
    if (!checked && i < TRIES) await wait(3000);
  }
  if (!checked) throw new SshRefused(`stock did not answer SSH at ${remotes.map(dotted).join(' or ')} (${last})`);
  const said = String(checked.text ?? '').trim().split('\n');
  const stockLine = said.find((l) => /^STOCK /.test(l));
  if (stockLine) stockSaid(stockLine, remote);
  const verdict = said.at(-1) ?? '';
  if (/^REFUSED: /.test(verdict)) throw new SshRefused(`stock ${stock || '(version unknown)'}: ${verdict.slice('REFUSED: '.length)}`);
  if (checked.exitStatus !== 0 || verdict !== 'CHECKED') throw new SshRefused(`stock ${stock}: the check did not finish (exit status ${checked.exitStatus})`);

  // 2. the staging: an upload that fails part-way is undone on the unit (no
  // flag before the whole installer is there and checked) and tried again;
  // lost once all of it was sent, stock may hold the files and the flag, so
  // no bootloader path now (a flag left set would start the installer at
  // stock's next start): a restart of the unit and a new try finish or clean it
  let result = null, sentAll = false;
  last = '';
  for (let i = 1; i <= TRIES && !result; i++) {
    aborted();
    try {
      status(`Stock ${stock}: sending the fpvOS installer…${i > 1 ? ` (try ${i} of ${TRIES})` : ''}`);
      progress(0);
      result = await app.ssh.exec({ link: link(remote), user: 'root', ...logins[login], command: stageCommand(assets), input: tar, onEvent: (e) => {
        if ('sent' in e) { progress(e.sent / tar.length); if (e.sent >= tar.length) sentAll = true; }
      } });
    } catch (e) {
      last = String(e?.message ?? e);
      if (sentAll) throw Object.assign(new Error(`The connection to stock was lost once the installer was sent (${last}). Unplug the unit, plug it back in, wait 30 s, and install again.`), { staged: true });
      if (loginRefused(last)) throw new SshRefused(`stock refused the root login (${last})`);
      await wait(3000);
    }
  }
  if (!result) throw new SshRefused(`stock ${stock}: the installer did not get through stock's USB network (${last})`);
  const lines = String(result.text ?? '').trim().split('\n');
  const end = lines.at(-1) ?? '';
  if (/^REFUSED: /.test(end)) throw new SshRefused(`stock ${stock}: ${end.slice('REFUSED: '.length)}`);
  if (result.exitStatus !== 0 || end !== 'STAGED') {
    // staging failed after the check: what it staged was removed, flag included
    throw new SshRefused(`staging failed and was undone (${/^FAILED: /.test(end) ? end.slice(8) : `exit status ${result.exitStatus}`})`);
  }
  // A reboot run in the foreground: dropbear drops the session as the unit
  // goes down, or it hangs; either way the unit restarts. Not so a command
  // that never reached stock (the link gone since the staging): asked again,
  // and said if it never gets there, since the installer and its flag are on
  // the unit by now (no bootloader steps: it starts at stock's next start).
  status('Restarting stock into the fpvOS installer…');
  let why = '';
  for (let i = 1; i <= TRIES; i++) {
    const ran = await Promise.race([
      app.ssh.exec({ link: link(remote), user: 'root', ...logins[login], command: 'sync; /sbin/reboot' }).then(() => '', (e) => String(e?.message ?? e)),
      wait(15000).then(() => ''),
    ]);
    if (!notReached(ran)) return;
    why = ran;
    await wait(2000);
  }
  throw Object.assign(new Error(`The fpvOS installer is on the unit, but stock could not be told to restart into it (${why}).`), { staged: true });
}

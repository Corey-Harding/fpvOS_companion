// A P1 unit (air or ground) on fpvOS from before the root moved to flash
// (fpvOS 215bf29) installs with its own recovery, which takes the root as
// rootfs.cpio.gz: it refuses these bundles (rootfs.squashfs) only after the
// clean reboot, as "installation failed; inspect bank selection". The page
// stops before that, from the version the unit reports (FIND_DEVICE's SDK
// field, the build's /etc/fpvos-version).
//
// A version names a commit, and the page cannot tell which side of 215bf29
// an unknown one is on: it knows only the fpvOS commits that carry the root
// on flash and that its bundles come from. A unit on any other version is
// refused, unless the page is opened with ?dev (a developer's own build
// from 215bf29 or later): then it is a warning.
// Add the commit of each new P1 release here, and of each installer the page
// ships (the installers over SSH, which report their version: the P1 ground's,
// assets/p1-gnd-updater/bootstrap-v1, 4611b3b; the P1 Air's,
// assets/p1-updater/bootstrap-v1, ea444dd).
export const P1_ROOT_FROM_FLASH = Object.freeze(['215bf29', 'e66ce7c', '8f40bc8', 'ee0531f', '4611b3b', 'ea444dd']);

// A release built clean on its tag reports the tag alone ("2026.12.alpha3",
// scripts/fpvos-version), no commit. Every release from 2026.12 on carries
// the root on flash (2026.12.alpha1 came after 215bf29, of 2026-12-08); the
// last release before it was 2026.11.beta1, tagged 2026-11-28.
export const P1_ROOT_FROM_FLASH_RELEASE = 202612;
export function releaseCarriesRoot(sdk) {
  const m = /^(\d{4})\.(\d{2})(?:\.[a-z]+\d+)?(?:\.\d+)?$/.exec(sdk ?? '');
  return !!m && +m[1] * 100 + +m[2] >= P1_ROOT_FROM_FLASH_RELEASE;
}

// The commit in "2026.11.beta1+gee0531f0", "2026.11.beta1+g70b18057-hudexpo"
// or git describe's "2026.11-3-g1234abc"; null for "development" and others.
export function fpvosCommit(sdk) {
  const m = /(?:\+|-\d+-)g([0-9a-f]{7,40})(?:-|$)/.exec(sdk ?? '');
  return m ? m[1] : null;
}

export function p1RootIssues(info, { developer = false } = {}) {
  const commit = fpvosCommit(info?.sdk);
  if (commit && P1_ROOT_FROM_FLASH.some((c) => commit.startsWith(c) || c.startsWith(commit))) return [];
  if (releaseCarriesRoot(info?.sdk)) return [];
  const running = info?.sdk ? `fpvOS ${info.sdk}` : 'an fpvOS that does not report its version';
  if (developer) {
    return [{ level: 'warn', text: `This unit runs ${running}, which this page does not know to carry the root on flash (fpvOS 215bf29 or later). `
      + 'Installing anyway (?dev): a unit on older fpvOS refuses these bundles once it has restarted into its own recovery.' }];
  }
  // (its recovery refuses these bundles; a developer's own build from 215bf29 on installs with ?dev)
  // (action: the page links to the way back to stock)
  return [{ level: 'error', action: 'stock', text: 'This unit needs to be installed from its stock firmware: switch it back to stock in Configuration, then install fpvOS again.' }];
}

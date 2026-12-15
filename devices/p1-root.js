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
// Add the commit of each new P1 release here.
export const P1_ROOT_FROM_FLASH = Object.freeze(['215bf29', 'e66ce7c', '8f40bc8', 'ee0531f']);

// The commit in "2026.11.beta1+gee0531f0", "2026.11.beta1+g70b18057-hudexpo"
// or git describe's "2026.11-3-g1234abc"; null for "development" and others.
export function fpvosCommit(sdk) {
  const m = /(?:\+|-\d+-)g([0-9a-f]{7,40})(?:-|$)/.exec(sdk ?? '');
  return m ? m[1] : null;
}

export function p1RootIssues(info, { developer = false } = {}) {
  const commit = fpvosCommit(info?.sdk);
  if (commit && P1_ROOT_FROM_FLASH.some((c) => commit.startsWith(c) || c.startsWith(commit))) return [];
  const running = info?.sdk ? `fpvOS ${info.sdk}` : 'an fpvOS that does not report its version';
  if (developer) {
    return [{ level: 'warn', text: `This unit runs ${running}, which this page does not know to carry the root on flash (fpvOS 215bf29 or later). `
      + 'Installing anyway (?dev): a unit on older fpvOS refuses these bundles once it has restarted into its own recovery.' }];
  }
  return [{ level: 'error', text: `This unit runs ${running}, from before the root moved to flash (fpvOS 215bf29) as far as this page knows: `
    + 'its recovery refuses these bundles. Switch it back to stock (Tools, Switch to stock), then prepare it again from this page (Connect, then the two steps in the Device panel). '
    + 'A developer running their own build from 215bf29 or later can open this page with ?dev to install anyway.' }];
}

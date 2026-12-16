HGLRC Draco GND browser recovery
================================

RUN ON HARDWARE (2026-12-14, one HGLRC Draco GND on stock V2.0.0_2007):
the browser preparation, the install of fpvOS 2026.11.beta1+ge38ed09d,
the reboot verification, the HDMI output (LT9611 at 1080p) and the
Open8030 radio firmware upload were all checked, and a full replay of the
page's protocol (clean, recovery, transfer, install, reboot, SHA verify)
passes headlessly.

The files, pinned by manifest.json, which stages/p1-bootstrap.js pins:

  kernel.img          The fpvOS Draco recovery kernel: build.sh draco
                      recovery of fpvOS e38ed09d6881d7241463f8a71762ab8b9c08a064
                      - the installed kernel's driver set with its embedded
                      recovery initramfs compressed xz, wrapped in the
                      OTRA/uImage format of post-image.sh, for the v2
                      loader's RAM destinations (0x24400000 / 0x22080000 /
                      0x26000000) and bootm.

  hglrc-draco.dtb     The fixed LT9611 device tree of the installed system.

  recovery-init       The browser recovery override: the fpvOS recovery
                      init with its NAND-root branch disabled, so preparing
                      always enters the clean RAM recovery (the bank may
                      hold an installed fpvOS the init must not boot).

  recovery-initrd.img recovery-init packaged as the /init of a uImage-wrapped
                      gzip cpio (the bootloader's ramdisk path expects the
                      uImage wrapper). Built deterministically by
                      tools/package-fpvos-draco-recovery.py, whose --check
                      verifies this directory.

The manifest's v2 bootloader fingerprints are the hashes of the U-Boot's
code windows under the page's read order (a read-only magic check, the
probe frames, a count=8 magic read, then the count=16 fingerprint reads).
A count=16 magic read hashes differently, so the manifest carries the
browser-order values - the same ones the SteadyDigital's v2 manifest
carries: this U-Boot answers the standard v2 layout.

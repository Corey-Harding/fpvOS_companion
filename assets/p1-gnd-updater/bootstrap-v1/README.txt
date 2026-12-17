P1 ground installer for the install over stock's USB network (desktop app)

fpvos-update-p1-gnd and bootstrap.sh are fpvOS's P1 ground updater and its
stock clean-mode launcher, built from the public fpvOS commit in
manifest.json (p1_gnd: fpvos-update-p1-gnd, fpvos-p1-gnd-bootstrap.sh).
stages/p1-gnd-ssh-bootstrap.js pins manifest.json by SHA-256 and the files by
the manifest, stages them on stock P1_GND 2.1.4 over SSH and sets stock's
one-shot clean flag; the updater then comes up on USB as the recovery does.
The executable embeds BusyBox (GPLv2, ../COPYING); its source is the pinned
fpvOS commit. To update: a new directory, a new manifest, a new pin.

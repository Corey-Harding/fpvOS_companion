P1 Air installer for the install over stock's USB network (desktop app)

fpvos-update-p1-air and bootstrap.sh are fpvOS's P1 Air updater and its
stock clean-mode launcher, built from the public fpvOS commit in
manifest.json (p1-air-source: fpvos-update-p1-air, fpvos-p1-air-bootstrap.sh).
stages/p1-ssh-bootstrap.js pins manifest.json by SHA-256 and the files by the
manifest, stages them on stock P1_SKY (1.0.44, 2.0.5, 2.0.6 or 2.1.2, all
with the same clean mode) over SSH and sets stock's one-shot clean flag; the
updater then comes up on USB as the recovery does. The executable embeds
BusyBox (GPLv2, ../COPYING); its source is the pinned fpvOS commit. To
update: a new directory, a new manifest, a new pin.

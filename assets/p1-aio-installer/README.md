# The P1 AIO's installer

The stock side of the BETAFPV P1 AIO install from stock firmware, which the
desktop app's P1 AIO recipe (`recipes/p1-aio.js`) packs with the AIO's `.fwu`
from the catalog into `fpvos-p1-aio-install.tar`, byte for byte the bundle
the fpvOS build makes. None of it is firmware:

- `install.sh`: runs on stock 2.1.2 over SSH: `check`, `bank1`, `select`.
- `stock-2.1.2-gpt-primary.bin`, `gpt-tail.bin`: the reference unit's GPT
  record 0 and the flash's last 0x5000 bytes that select bank 1 there.
- `stock-2.1.2-gpt-primary-updater.bin`, `gpt-tail-updater.bin`: the same
  pair for a record 0 that stock's own updater wrote.
- `stock-2.1.2-gpt-backup-bank1.bin`, `gpt-head.bin`: the pair for a unit
  whose stock runs from bank 1 (record 1), and the gpt partition's first
  0x5000 bytes that select bank 0 there.
- `proc-mtd.expected`: stock 2.1.2's `/proc/mtd`, which the installer checks.
- `README.txt`: the bundle's README, for whoever unpacks it by hand.

Each unit's records differ from these only in GUIDs and CRCs: the recipe reads
the unit's own and makes its boot record from it (fpvOS
`board/p1-aio/mkgptbank.py`, and the Flasher Companion's `src/aio_gpt.rs`).

From fpvOS `br-external/board/p1-aio/` as the Flasher Companion carries them
(fpvOS_flasher_app `assets/p1-aio-installer/`, c6d30ab). Byte-exact: no line
end conversion (`.gitattributes`). Take them from a new build when the
installer changes; the page's next deploy carries them, no app update.

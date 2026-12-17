#!/bin/bash
# After a build: none of FPVOS_BETAFPV_STOCK_PASSWORDS (comma-separated) is in
# the executable as plain text (build.rs scrambles them, src/scramble.rs).
# Prints no password. Nothing set: nothing to check.
#   desktop/tools/no-plain-passwords.sh <executable>
set -euo pipefail
EXE=$1
[ -f "$EXE" ] || { echo "no executable at $EXE" >&2; exit 1; }
[ -n "${FPVOS_BETAFPV_STOCK_PASSWORDS:-}" ] || { echo "no stock passwords in this build"; exit 0; }
n=0
while IFS= read -r p; do
  p=$(printf '%s' "$p" | sed 's/^ *//; s/ *$//')
  [ -n "$p" ] || continue
  n=$((n + 1))
  if LC_ALL=C grep -aqF -- "$p" "$EXE"; then
    echo "stock password $n is plain text in $EXE" >&2
    exit 1
  fi
done < <(printf '%s\n' "$FPVOS_BETAFPV_STOCK_PASSWORDS" | tr ',' '\n')
echo "$n stock passwords built in, none as plain text"

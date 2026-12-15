#!/usr/bin/env bash
# Builds one page's firmware/catalog.json with this commit's own tools, so each
# page is catalogued by the code it ships: the Pages workflow checks out every
# tagged commit (live, preview, ...) and runs that commit's copy of this script
# from inside it. A page is never built by another page's tools.
#
#   tools/build-page.sh PAGE OUT FW
# PAGE  'live' (the root page) or the page's tag (preview, preview1, alpha)
# OUT   the page's firmware folder in the site (created)
# FW    fpvOS's release images, downloaded once by the workflow: FW/tags lists
#       the release tags newest first, FW/<tag>/ holds each one's images
#
# The live page lists every release, newest first. Another page lists first
# what its tools/<page>-firmware.json names (each file checked against its
# sha256, every board offered; a file may name its own "release" and be a
# unit's SD "card"), then the same releases unless the list says
# "releases": false. A page whose commit has tools/<page>-catalog.json,
# {"catalog": URL}, gets that as its catalog and nothing else: its catalog and
# images live elsewhere (a gist, made with make-catalog.mjs --url).
set -euo pipefail

page=$1
mkdir -p "$2"
out=$(cd "$2" && pwd) fw=$(cd "$3" && pwd)
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

releases() {   # every release's images, newest first, after what OUT lists
  # A point re-release (2026.10.beta4.1) is listed under its release's name
  # (2026.10.beta4): the page does not tell the two files apart, and the newest
  # one of a name is the one listed.
  local listed=" " tag name
  while read -r tag; do
    [ -n "$tag" ] && [ -d "$fw/$tag" ] || continue
    name=$(printf '%s' "$tag" | sed -E 's/^(.*\.beta[0-9]+)\.[0-9]+$/\1/')
    case "$listed" in *" $name "*) continue ;; esac
    listed="$listed$name "
    node tools/make-catalog.mjs --release "$name" --out "$out" "$fw/$tag"/*
  done < "$fw/tags"
}

if [ "$page" = live ]; then
  releases
  exit 0
fi

if [ -f "tools/$page-catalog.json" ]; then
  jq -e '.catalog | strings | test("^https://")' "tools/$page-catalog.json" >/dev/null
  jq '{catalog}' "tools/$page-catalog.json" > "$out/catalog.json"
  cat "$out/catalog.json"
  exit 0
fi

with_releases=true
list="tools/$page-firmware.json"
if [ -f "$list" ]; then
  candidate=$(jq -r .release "$list")
  with_releases=$(jq -r 'if has("releases") then .releases else true end' "$list")
  jq -r '.files[] | "\(.url) \(.sha256) \(.name)"' "$list" |
    while read -r url sum name; do
      case "$name" in */*|.*|'') echo "bad file name: $name"; exit 1 ;; esac
      curl -sfL --retry 3 -o "$tmp/$name" "$url"
      echo "$sum  $tmp/$name" | sha256sum -c -
    done
  jq -r --arg top "$candidate" \
    'reduce (.files[] | .release // $top) as $r ([]; if index([$r]) then . else . + [$r] end) | .[]' "$list" |
    while read -r rel; do
      args=()
      while read -r name card; do
        if [ "$card" = - ]; then args+=("$tmp/$name")
        else args+=(--card "$card=$tmp/$name"); fi
      done < <(jq -r --arg r "$rel" --arg top "$candidate" \
        '.files[] | select((.release // $top) == $r) | "\(.name) \(.card // "-")"' "$list")
      node tools/make-catalog.mjs --every-board --release "$rel" --out "$out" "${args[@]}"
    done
fi
if [ "$with_releases" != false ]; then releases; fi

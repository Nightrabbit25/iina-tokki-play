#!/usr/bin/env bash
# Build a slim TokkiPlay.iinaplgz (runtime files only, no docs/screenshots/tests).
# Packs from a space-free temp copy because `iina-plugin pack` breaks on paths
# with spaces (and can delete the source dir).
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="${1:-$SRC/TokkiPlay.iinaplgz}"
PACK=/Applications/IINA.app/Contents/MacOS/iina-plugin

BUILD="$(mktemp -d /tmp/tokkiplay-pack.XXXXXX)"
trap 'rm -rf "$BUILD"' EXIT

mkdir "$BUILD/TokkiPlay"
rsync -a \
  --exclude .git --exclude .github --exclude docs --exclude README.md \
  --exclude .gitignore --exclude .impeccable --exclude .DS_Store \
  --exclude tests --exclude pack.sh --exclude '*.iinaplgz' \
  "$SRC/" "$BUILD/TokkiPlay/"

(cd "$BUILD/TokkiPlay" && "$PACK" pack . >/dev/null)
cp "$BUILD"/TokkiPlay/*.iinaplgz "$OUT"
echo "Created $OUT ($(du -h "$OUT" | cut -f1))"

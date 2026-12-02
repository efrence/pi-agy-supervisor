#!/bin/bash
# Copies the compiled core bundle into pi-extension/vendor so the extension
# package is self-contained for publishing (no workspace dependency at runtime).
set -e
SRC="$(dirname "$0")/../packages/core/dist"
DST="$(dirname "$0")/../packages/pi-extension/vendor"
[ -f "$SRC/index.mjs" ] || { echo "core dist missing — run pnpm build first" >&2; exit 1; }
mkdir -p "$DST"
cp "$SRC/index.mjs" "$DST/core.mjs"
[ -f "$SRC/index.d.mts" ] && cp "$SRC/index.d.mts" "$DST/core.d.mts"
cp "$(dirname "$0")/../README.md" "$(dirname "$0")/../packages/pi-extension/README.md"
cp "$(dirname "$0")/../LICENSE" "$(dirname "$0")/../packages/pi-extension/LICENSE"
echo "vendor synced"

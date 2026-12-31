#!/usr/bin/env bash
set -euo pipefail
src=$1
dest=${2:-public/browser-codex/runtime}
mkdir -p "$dest/sdk"
cp "$src"/{proxy,roots.pem,proxy-LICENSE} "$dest/"
cp -R node_modules/unkernel/dist/. "$dest/sdk/"
cp node_modules/unkernel/{LICENSE,LICENSE-MIT,THIRD-PARTY.md} "$dest/sdk/"
# Keep individual downloads below common CDN file size limits.
gzip -nc -6 "$src/codex" | split -b 64M -d - "$dest/cli-"
test -f "$dest/cli-01" && test ! -f "$dest/cli-02"

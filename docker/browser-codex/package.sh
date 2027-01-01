#!/usr/bin/env bash
set -euo pipefail
src=$1
dest=${2:-public/browser-codex/runtime}
mkdir -p "$dest/sdk"
cp "$src"/{proxy,roots.pem,proxy-LICENSE} "$dest/"
cp -R node_modules/unkernel/dist/. "$dest/sdk/"
cp node_modules/unkernel/{LICENSE,LICENSE-MIT,THIRD-PARTY.md} "$dest/sdk/"
# Keep individual downloads below common CDN file size limits.

# Firefox supports Request.arrayBuffer() but may omit Request.body. Unkernel
# otherwise forwards zero bytes for the connector's JSON POSTs. Patch only
# the packaged SDK, and flag SDK changes for review on upgrades.
node - "$dest/sdk/_chunks/core.mjs" <<'JS'
const fs = require("node:fs");
const file = process.argv[2];
const source = fs.readFileSync(file, "utf8");
const guard = "if (req.body) {\n\t\tif (streaming) bodyStream = req.body;";
if (source.split(guard).length !== 2) throw new Error("Review Unkernel fetchOver body handling");
fs.writeFileSync(file, source.replace(guard, guard.replace("if (req.body)",
  "if (req.body || (!streaming && init?.body != null))")));
JS

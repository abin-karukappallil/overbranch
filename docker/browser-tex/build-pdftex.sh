#!/usr/bin/env bash
# Run after manifest.py, or separately against an existing runtime.
set -euo pipefail
cd "$(dirname "$0")/../.."
runtime=${1:-public/browser-tex/runtime}
test -s "$runtime/manifest.json"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
archive=${BUSYTEX_ARCHIVE:-$work/busytex.tar.gz}
if [[ ! -f "$archive" ]]; then
  curl -fSL --retry 3 -o "$archive" \
    https://github.com/TeXlyre/texlyre-busytex/releases/download/assets-v1.4.1/busytex-assets.tar.gz
fi
printf '%s  %s\n' 4f63731fe4ec9238d877846074ab424350add6f6e956944def389e6752d2c78b "$archive" | sha256sum -c -
tar -xzf "$archive" -C "$work" busytex/{busytex.js,busytex.wasm,versions.txt,texlive-{basic,recommended,extra}.{js,data}}
mkdir -p "$runtime/pdftex"
cp "$work/busytex/"{busytex.js,busytex.wasm,versions.txt} "$runtime/pdftex/"
python3 docker/browser-tex/pdftex-assets.py "$work/busytex" "$runtime/pdftex/tex.bin"
node docker/browser-tex/register-pdftex.mjs "$runtime"

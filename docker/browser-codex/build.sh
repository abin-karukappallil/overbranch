#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
output=${1:-public/browser-codex/runtime}
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
curl -fsSL --retry 3 https://codeload.github.com/dvcrn/codex-oauth-proxy/tar.gz/refs/tags/1.4.0 -o "$temp/source.tgz"
echo "e167b07a14e7024eb60abcec8e5b4fd21baea18567ffb2892adf9c2f1711171b  $temp/source.tgz" | sha256sum -c -
tar xzf "$temp/source.tgz" --strip-components=1 -C "$temp"
mkdir "$temp/cmd/guest"
cp docker/browser-codex/guest.go "$temp/cmd/guest/main.go"
(cd "$temp" && GOTOOLCHAIN=go1.25.7 GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -mod=readonly -trimpath -buildvcs=false -ldflags="-s -w -buildid=" -o proxy ./cmd/guest)
expected=$(sed -n 's/^export const proxyHash = "\([a-f0-9]*\)";$/\1/p' public/browser-codex/runtime.mjs)
echo "$expected  $temp/proxy" | sha256sum -c -
cp "$temp/LICENSE" "$temp/proxy-LICENSE"
node -p 'require("node:tls").rootCertificates.join("\n")' > "$temp/roots.pem"
bash docker/browser-codex/package.sh "$temp" "$output"

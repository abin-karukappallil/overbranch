#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
output=${1:-public/browser-codex/runtime}
temp=$(mktemp -d)
dest=$temp
trap 'rm -rf "$temp"' EXIT
curl -fsSL https://github.com/dvcrn/codex-oauth-proxy/releases/download/1.4.0/codex-oauth-proxy_1.4.0_linux_arm64.tar.gz -o "$temp/proxy.gz"
echo "341a603d6c413c0d25019513ac3d591a1ed3e9e637cc11de600539af0ba712cb  $temp/proxy.gz" | sha256sum -c -
tar xOzf "$temp/proxy.gz" codex-oauth-proxy > "$dest/proxy"
tar xOzf "$temp/proxy.gz" LICENSE > "$dest/proxy-LICENSE"
npm pack @openai/codex@0.180.0-linux-arm64 --ignore-scripts --pack-destination "$temp" --silent
cli="$temp/openai-codex-0.180.0-linux-arm64.tgz"
echo "c023b0091a4ecbd300f3dccdda38c65b325149569afd3b23878a151ee6372c12  $cli" | sha256sum -c -
tar xOzf "$cli" package/vendor/aarch64-unknown-linux-musl/bin/codex > "$dest/codex"
node -p 'require("node:tls").rootCertificates.join("\n")' > "$dest/roots.pem"
bash docker/browser-codex/package.sh "$temp" "$output"

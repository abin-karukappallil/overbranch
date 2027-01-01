#!/usr/bin/env bash
# Upload a complete runtime without exposing partially transferred files.
set -euo pipefail
cd "$(dirname "$0")/../.."
host=${EC2_HOST:-${AZURE_VM_IP:-}}
user=${EC2_USER:-${AZURE_VM_USERNAME:-}}
port=${EC2_PORT:-${AZURE_VM_PORT:-22}}
: "${host:?Set EC2_HOST}" "${user:?Set EC2_USER}"

echo '{"services":{"overbranch":{"build":{"args":{"NEXT_PUBLIC_BROWSER_TEX_ENABLED":"true"}}}}}' |
  python3 docker/browser-tex/check-deploy.py
cd public/browser-tex/runtime
checks=$(mktemp -d)
trap 'rm -f "$checks/SHA256SUMS"; rmdir "$checks"' EXIT
find . -type f -exec sha256sum {} + > "$checks/SHA256SUMS"
tar -cf - . -C "$checks" SHA256SUMS |
  ssh -p "$port" "$user@$host" 'sudo -n bash -c '"'"'
    set -euo pipefail
    cd /opt/overbranch/app/public/browser-tex
    mkdir -p runtime
    stage=$(mktemp -d .upload.XXXXXXXX)
    trap "rm -rf -- $stage" EXIT
    tar -xf - --no-same-owner -C "$stage"
    (cd "$stage" && sha256sum --quiet -c SHA256SUMS)
    rm "$stage/SHA256SUMS"
    mv "$stage/manifest.json" "$stage/.catalog"
    find "$stage" -mindepth 1 -type d -printf "%P\0" |
      while IFS= read -r -d "" dir; do mkdir -p "runtime/$dir"; done
    find "$stage" -type f ! -path "$stage/.catalog" -printf "%P\0" |
      while IFS= read -r -d "" file; do mv -f "$stage/$file" "runtime/$file"; done
    mv -f "$stage/.catalog" runtime/manifest.json
  '"'"''

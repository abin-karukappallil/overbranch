#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

: "${TEXLIVE_REPOSITORY:?Set TEXLIVE_REPOSITORY to the pinned TeX Live 2026 tlnet mirror}"
: "${TEXLIVE_TLPDB_SHA256:?Set TEXLIVE_TLPDB_SHA256 to the mirror database checksum}"
[[ $TEXLIVE_TLPDB_SHA256 =~ ^[A-Fa-f0-9]{64}$ ]]
output=${1:-public/browser-tex/runtime}
mkdir -p "$output"
output=$(cd "$output" && pwd)
staging=$(mktemp -d "$output/.build-XXXXXX")
container=
cleanup() {
    if [[ -n $container ]]; then docker rm "$container" >/dev/null; fi
    rm -rf "$staging"
}
trap cleanup EXIT

sdk_version=$(node -p 'require("unkernel/package.json").version')
cp -R node_modules/unkernel/dist "$staging/sdk-$sdk_version"
cp node_modules/unkernel/{LICENSE,LICENSE-MIT,THIRD-PARTY.md} "$staging/sdk-$sdk_version/"

if [[ -n ${BROWSER_TEX_MEMORY64_KERNEL:-} ]]; then
    node --input-type=module - "$BROWSER_TEX_MEMORY64_KERNEL" <<'JS'
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadKernelModule, moduleIsMemory64 } from "unkernel/node";
const kernel = await loadKernelModule(pathToFileURL(resolve(process.argv[2])), { smp: true });
if (!moduleIsMemory64(kernel) || !WebAssembly.Module.imports(kernel).some(({ module, name }) =>
    module === "unkernel" && name === "wasm_cpu_start")) {
  throw new Error("BROWSER_TEX_MEMORY64_KERNEL must be a Memory64 SMP kernel bundle.");
}
JS
    cp "$BROWSER_TEX_MEMORY64_KERNEL" "$staging/sdk-$sdk_version/unkernel-memory64.wasm"
fi

for profile in core full; do
    tag="overbranch-browser-tex:$profile-${TEXLIVE_TLPDB_SHA256:0:12}"
    docker build --platform linux/arm64 -f docker/browser-tex/texlive.Dockerfile \
        --build-arg TEX_PROFILE="$profile" --build-arg TEXLIVE_REPOSITORY="$TEXLIVE_REPOSITORY" \
        --build-arg TEXLIVE_TLPDB_SHA256="$TEXLIVE_TLPDB_SHA256" -t "$tag" .
    container=$(docker create --platform linux/arm64 "$tag")
    if [[ $profile == core ]]; then
        export PDFTEX_TREE="$staging/texmf-dist"
        mkdir -p "$PDFTEX_TREE"
        for part in tex/generic/kastrup tex/context/base/mkii/supp-pdf.mkii fonts/map/fontname tex/latex/newtx \
                    fonts/enc/dvips/newtx fonts/tfm/public/newtx fonts/type1/public/newtx fonts/vf/public/newtx fonts/map/dvips/newtx; do
            mkdir -p "$PDFTEX_TREE/$(dirname "$part")"
            docker cp "$container:/usr/local/texlive/2026/texmf-dist/$part" "$PDFTEX_TREE/$part"
        done
    fi
    # Unkernel's current single-core kernel cannot read some LZ4-compressed pages.
    docker export "$container" | mkfs.erofs --quiet -zzstd,level=15 -L kwroot --tar=f "$staging/$profile.erofs"
    docker rm "$container" >/dev/null
    container=
done

python3 docker/browser-tex/manifest.py "$staging" "$sdk_version"
node docker/browser-tex/formats.mjs "$staging"
bash docker/browser-tex/build-pdftex.sh "$staging"
cp -R "$staging/pdftex" "$output/"
mv "$staging"/*.fmt "$output/"
mv "$staging"/*.erofs "$output/"
cp -R "$staging/sdk-$sdk_version" "$output/"
mv "$staging/manifest.json" "$output/manifest.json"

#!/bin/sh
set -eu

case "${TEX_PROFILE:?}" in
  core)
    scheme=scheme-small
    fonts="fonts-croscore fonts-crosextra-carlito fonts-crosextra-caladea fonts-liberation2 fonts-dejavu fonts-ebgaramond fonts-lato fonts-noto-core"
    ;;
  full)
    scheme=scheme-full
    fonts=$(sed -n 's/^    \(fonts-[a-z0-9-]*\) \\$/\1/p' /tmp/server-texlive.Dockerfile | sort -u)
    test -n "$fonts"
    ;;
  *) exit 2 ;;
esac

export DEBIAN_FRONTEND=noninteractive
apt-get update
# The font list is sourced from the server image for Full. Core uses a subset.
# shellcheck disable=SC2086
apt-get install -y --no-install-recommends ca-certificates curl xz-utils perl python3 \
    ghostscript poppler-utils fontconfig libgomp1 $fonts

build_dir=$(mktemp -d)
trap 'rm -rf "$build_dir"' EXIT
cd "$build_dir"
url=${TEXLIVE_REPOSITORY%/}
curl --retry 3 -fsSL "$url/tlpkg/texlive.tlpdb.xz" -o texlive.tlpdb.xz
printf '%s  texlive.tlpdb.xz\n' "$TEXLIVE_TLPDB_SHA256" | sha256sum -c -
curl --retry 3 -fsSL "$url/install-tl-unx.tar.gz" -o installer.tar.gz
tar -xzf installer.tar.gz --strip-components=1
grep -q "version $TEXLIVE_YEAR\$" release-texlive.txt

cat > texlive.profile <<PROFILE
selected_scheme $scheme
binary_aarch64-linux 1
TEXDIR /usr/local/texlive/$TEXLIVE_YEAR
instopt_adjustpath 0
instopt_write18_restricted 1
tlpdbopt_install_docfiles 0
tlpdbopt_install_srcfiles 0
PROFILE

./install-tl -repository "$url" -profile texlive.profile
texbin=/usr/local/texlive/$TEXLIVE_YEAR/bin/aarch64-linux
if [ "$TEX_PROFILE" = core ]; then
    "$texbin/tlmgr" --repository "$url" install xetex luatex latexmk synctex biber biblatex \
        beamer pgf pgfplots newtx fontaxes tex-gyre tex-gyre-math unicode-math \
        firamath fira beamertheme-metropolis fontspec glossaries glossaries-extra \
        minted fvextra csquotes tools lm collection-latexrecommended collection-fontsrecommended \
        siunitx mathtools microtype enumitem geometry tcolorbox ieeetran titlesec \
        listings fontawesome5 xcharter booktabs multirow caption fancyhdr changepage
fi

"$texbin/tlmgr" path add
printf '%s\n' '<?xml version="1.0"?>' '<!DOCTYPE fontconfig SYSTEM "fonts.dtd">' '<fontconfig>' \
    "  <dir>/usr/local/texlive/$TEXLIVE_YEAR/texmf-dist/fonts/opentype</dir>" \
    "  <dir>/usr/local/texlive/$TEXLIVE_YEAR/texmf-dist/fonts/truetype</dir>" \
    "  <dir>/usr/local/texlive/$TEXLIVE_YEAR/texmf-dist/fonts/type1</dir>" \
    '</fontconfig>' > /etc/fonts/conf.d/09-texlive-fonts.conf
fc-cache -f
mktexlsr
fmtutil-sys --all
rm -rf /var/lib/apt/lists/*

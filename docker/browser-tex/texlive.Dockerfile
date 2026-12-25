FROM debian:bookworm-slim@sha256:2c7d65beae867ab7d97e2dac88cd42dc17224fe1bc8e763c350bc2ce34962a1f
ARG TEXLIVE_REPOSITORY
ARG TEXLIVE_TLPDB_SHA256
ARG TEX_PROFILE=core
ARG TEXLIVE_YEAR=2026

COPY docker/texlive.Dockerfile /tmp/server-texlive.Dockerfile
COPY docker/browser-tex/install-texlive.sh /tmp/install-texlive.sh
RUN TEXLIVE_REPOSITORY="$TEXLIVE_REPOSITORY" TEXLIVE_TLPDB_SHA256="$TEXLIVE_TLPDB_SHA256" \
    TEX_PROFILE="$TEX_PROFILE" TEXLIVE_YEAR="$TEXLIVE_YEAR" /bin/sh /tmp/install-texlive.sh \
    && rm -f /tmp/server-texlive.Dockerfile /tmp/install-texlive.sh

COPY docker/browser-tex/kw-init /usr/local/sbin/kw-init
COPY backend/latexmkrc /etc/overbranch/latexmkrc
COPY docker/smoke-tests /usr/local/share/overbranch/smoke-tests
RUN chmod 0755 /usr/local/sbin/kw-init \
    && useradd --uid 1000 --create-home --shell /bin/sh user \
    && install -d -o user -g user -m 0700 /home/user/.cache/overbranch-biber \
    && runuser -u user -- env PAR_GLOBAL_TMPDIR=/home/user/.cache/overbranch-biber biber --version \
    && printf '%s\n' "overbranchtex$TEX_PROFILE" >/usr/lib/kw-distro \
    && printf 'overbranch-texlive-%s-%s-%s\n' "$TEXLIVE_YEAR" "$TEX_PROFILE" "$TEXLIVE_TLPDB_SHA256" >/usr/lib/kw-image \
    && latexmk -v && xelatex --version && lualatex --version && synctex help

RUN set -eu; \
    share=/usr/local/share/overbranch; \
    work=$(mktemp -d); \
    cache="$work/cache"; \
    install -d -o user -g user "$cache"; \
    chown user:user "$work"; \
    cd "$work"; \
    runuser -u user -- env HOME="$work" XDG_CACHE_HOME="$cache" fc-cache -f; \
    tar -czf "$share/fontconfig-fonts-v1.tar.gz" -C "$cache" fontconfig; \
    cp "$share/smoke-tests/lualatex_math.tex" font-probe.tex; \
    runuser -u user -- env HOME="$work" XDG_CACHE_HOME="$cache" TEXMFCACHE="$cache" \
        lualatex -no-shell-escape -interaction=nonstopmode -halt-on-error \
        -output-directory="$cache" font-probe.tex >prepare.log || { cat prepare.log; exit 1; }; \
    test -s "$cache/font-probe.pdf"; \
    tar -czf "$share/lua-fonts-v1.tar.gz" -C "$cache" luatex-cache; \
    verify="$work/verify"; \
    install -d "$verify"; \
    tar -xzf "$share/fontconfig-fonts-v1.tar.gz" -C "$verify"; \
    tar -xzf "$share/lua-fonts-v1.tar.gz" -C "$verify"; \
    chown -R user:user "$verify"; \
    runuser -u user -- env HOME="$work" XDG_CACHE_HOME="$verify" TEXMFCACHE="$verify" \
        lualatex -no-shell-escape -interaction=nonstopmode -halt-on-error \
        -output-directory="$verify" font-probe.tex >verify.log || { cat verify.log; exit 1; }; \
    test -s "$verify/font-probe.pdf"; \
    if grep -F 'Font names database not found' verify.log; then exit 1; fi; \
    rm -rf "$work"

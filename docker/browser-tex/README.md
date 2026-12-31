# Browser LaTeX environments

Build the artifacts on a Linux ARM64 Docker builder, or use a builder configured to emulate ARM64. Install `mkfs.erofs` with tar-stream support, Python 3 and the application's Node dependencies. Use an immutable TeX Live 2026 `tlnet` mirror for both the server and browser builds when package revision parity is required. Pass the SHA-256 of that mirror's `tlpkg/texlive.tlpdb.xz` to the builder.

```sh
TEXLIVE_REPOSITORY=https://your-mirror.example/texlive/2026/tlnet \
  TEXLIVE_TLPDB_SHA256="$texlive_database_sha256" \
  docker/browser-tex/build.sh
node docker/browser-tex/smoke.mjs public/browser-tex/runtime
```

The build writes a manifest, the matching Unkernel SDK, and compressed Core and Full disk images. The images contain an installed TeX environment. Full tracks the server's TeX packages and redistributable font list. Microsoft's core fonts are available through the server image. Users can export or import the published `.erofs` files from the editor.

For local testing, keep the generated directory under `public` and run with `NEXT_PUBLIC_BROWSER_TEX_ENABLED=true`. Docker Compose mounts that directory read-only at the same path in the container. Place the generated files on the Docker host before starting the service. For separate hosting, serve the artifact directory independently and set `NEXT_PUBLIC_BROWSER_TEX_MANIFEST_URL` to the hosted manifest URL at application build time. The image host needs exact HTTP `206` byte ranges and the SDK host needs the JavaScript and `application/wasm` MIME types. For an external origin, allow the app origin through CORS and expose `Content-Range`. Cache the versioned image and SDK URLs as immutable, revalidate the catalog, and publish it after the referenced artifacts are available.

Open the editor at `http://localhost:3000` on the development machine. Access from another device requires trusted HTTPS, including when using a LAN IP address. A current Chrome or Edge release provides WebAssembly JSPI and the browser file storage that Unkernel uses.

A development catalog can contain Core alone. Generate that catalog with `python3 docker/browser-tex/manifest.py <artifact-directory> <sdk-version>` after placing `core.erofs` and the matching SDK there. The settings dialog lists the published profiles.

The smoke script prints cold image bytes and times for cold, identical, edited, and offline compiles. It checks that LuaLaTeX uses the font database shipped in the image. Set `CHROMIUM_PATH` to run against a specific installed Chromium and `TMPDIR` if the temporary browser profiles need more space for image import and export. Run the smoke test on a desktop and a lower-memory device before enabling the deployment flag. The editor's **Prepare offline** control makes the selected environment and the current project available for compilation while the editor stays open.

XeLaTeX and LuaLaTeX use font caches stored by runtime image and SDK version. New images include prepared caches. Project selection checks the shared completion marker without starting a VM or scanning fonts. Engine-specific font setup runs after the editor reads the main file and resolves the engine. For older images without a bundled Fontconfig cache, run `node docker/browser-tex/font-seed.mjs public/browser-tex/runtime` once on the build host. Publish the hash-named .tar.gz as binary data without transparent decompression and publish the updated manifest last. The browser falls back to building a missing index locally if there is no compatible saved or shipped copy. pdfLaTeX skips separate font index generation, and the project cache downloads only assets with new or missing content hashes.

Run the prepared-compile benchmark with `BROWSER_TEX_PERF_ENGINE=all node docker/browser-tex/smoke.mjs public/browser-tex/runtime`. It reloads the browser worker, checks that image blocks are reused, and requires five prepared edits per engine to finish within 50 seconds. Set `BROWSER_TEX_PERF_ENGINE` to `pdfLaTeX`, `XeLaTeX`, or `LuaLaTeX` to isolate an engine, or to `bibliography` to check incremental Biber behavior. The benchmark measures the browser compiler fixture. Verify click-to-preview latency separately in the production editor.

Browser TeX requests half the browser-reported logical processors, rounded down with a minimum of one and capped by the kernel. The editor uses cross-origin isolation on HTTPS or localhost for multicore operation. The guest falls back to one vCPU if SMP is unavailable.

The 4, 8, 12, and 16 GiB device tiers request 1, 3, 4, and 6 GiB of guest RAM. Use **Device RAM** in Browser TeX environment to select the exact tier when the browser rounds or caps its estimate. The bundled kernel supports up to 4 GiB. For a 6 GiB allocation, pass the matching Unkernel SDK's Memory64 SMP kernel bundle as `BROWSER_TEX_MEMORY64_KERNEL` when building the artifacts. The catalog publishes its verified filename. Run `BROWSER_TEX_RESOURCE_SMOKE=1 node docker/browser-tex/smoke.mjs public/browser-tex/runtime` to check actual allocations on a test device with sufficient RAM.

### Beamer acceleration

The build runs `formats.mjs` with the matching guest pdfTeX to precompile the default and `[aspectratio=169]` Beamer classes. Publish the generated hash-named `.fmt` files beside the images before updating the manifest. For an existing runtime, run `node docker/browser-tex/formats.mjs public/browser-tex/runtime`. No project content is included in these assets. Browser storage caches formats on use and during offline preparation. Imported disk images work without the optional formats.

Run `BROWSER_TEX_BEAMER_SMOKE=1 node docker/browser-tex/smoke.mjs public/browser-tex/runtime core` to time an 11-frame deck, a text edit and an added frame. The test checks SyncTeX generation and the resolved frame count. A missing format uses ordinary pdfLaTeX. Unsupported projects and nonconverging passes use latexmk.

### Shared package and font cache

Selecting Browser prepares the complete selected Docker-built TeX Live image before the first online compilation. The editor displays progress in MiB and percent. Verified blocks survive cancellation and are reused across projects on the same origin and browser profile. Concurrent automatic setup requests share a Web Lock where supported. A completion marker avoids scanning the entire image on later visits. The worker checks individual blocks as it reads them and can repair missing or corrupt data online. Versioned kernel binaries and separately published Fontconfig indexes are shared by digest across projects.

Clearing site storage, removing the shared environment, or changing the image digest can require a fresh download. Packages outside the selected image may still download on demand. Project snapshots remain separate. The download summary counts verified image blocks, additional packages and Beamer formats per step. It includes verified kernel and direct engine assets and excludes project files and application scripts.

Run `BROWSER_TEX_CACHE_SMOKE=1 node docker/browser-tex/smoke.mjs public/browser-tex/runtime core` to check progress from 0 to 100 percent and verify that a second project in a fresh worker compiles without fetching more disk blocks, package bundles, kernel binaries or font indexes.

### Direct WebAssembly pdfTeX

The runtime build also prepares a direct pdfTeX engine. Install curl, sha256sum and liblz4 on the build host. The build uses the pinned [TeXlyre BusyTeX assets release](https://github.com/TeXlyre/texlyre-busytex/releases/tag/assets-v1.4.1) and adds NewTX and supplemental files from the Core Docker image. Set `BUSYTEX_ARCHIVE` to an existing release tarball to avoid downloading it again. The archive must match the pinned digest. To add the engine to an existing runtime, run `bash docker/browser-tex/build-pdftex.sh public/browser-tex/runtime` with `PDFTEX_TREE` set to a TeX Live 2026 texmf-dist tree, or install kpsewhich with NewTX locally. Publish the complete `pdftex/` directory before updating the manifest. Serve tex.bin as binary data without adding a gzip content-encoding header to the already compressed file. Retain the upstream licenses, notices and corresponding sources for distributed engine and package artifacts. The [engine build repository](https://github.com/TeXlyre/texlyre-busytex-build) and versions.txt identify the upstream components.

The direct worker handles compatible pdfLaTeX article, report, book and Beamer projects. It runs without shell escape or online package lookup. It reuses auxiliary files from the last successful direct build in the current project worker, checks whether references stabilize, and passes the PDF and SyncTeX data back to the existing guest. Unsupported projects, external bibliography tools, incomplete formats and missing packages use the TeX Live fallback. The compact package set uses a different TeX Live snapshot, so pagination can differ from server output.

Run `BROWSER_TEX_REPORT_SMOKE=1 node docker/browser-tex/smoke.mjs public/browser-tex/runtime core` for the 1,505-line report benchmark. It exercises NewTX, microtype, TikZ, a table of contents, citations and cross-references. It checks final pagination, unresolved warnings, reverse SyncTeX and a single-pass body edit. Timings cover the worker request, excluding the editor's shared environment preparation and PDF viewer.

### EC2 deployment

Git excludes the generated runtime. Before the first deployment with browser TeX enabled, run these commands from the checkout containing the generated files. Set AZURE_VM_USERNAME and AZURE_VM_IP for the deployment account.

```sh
tar -C public/browser-tex/runtime -czf - . | \
  ssh -p "${AZURE_VM_PORT:-22}" "$AZURE_VM_USERNAME@$AZURE_VM_IP" \
    'sudo -n mkdir -p /opt/overbranch/app/public/browser-tex/runtime && sudo -n tar -xzf - --no-same-owner -C /opt/overbranch/app/public/browser-tex/runtime'
```

Deploy the Compose change through the production workflow. The read-only mount persists across container rebuilds. Repeat the transfer when the runtime changes. Verify with `curl -fsSI https://overbranch.app/browser-tex/runtime/manifest.json`.

// This module runs entirely inside a dedicated browser worker.
import { installFontSeeds, prepareFontSeeds } from "./font-cache.mjs";

const ENGINES = { pdfLaTeX: "-pdf", XeLaTeX: "-pdfxe", LuaLaTeX: "-pdflua" };
const LOG_LIMIT = 128 * 1024;
const BIBER_CACHE = "/home/user/.cache/overbranch-biber";
const PACKAGE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}\.(?:sty|cls|clo|def|fd|cfg|ldf|bbx|cbx|lbx|code\.tex)$/;
const AUXILIARY = /\.(?:aux|toc|lof|lot|out|nav|snm):\d+:/;
const IMAGE_CACHE_BYTES = 48 * 1024 * 1024;
const MAX_PENDING_IMAGE_WRITES = 4;
const imageWrites = new Map();
let imageCacheWarning = false;
let catalog;
let catalogUrl;
let sdk;
const kernels = new Map();
const RAM_TIERS = new Map([[4, 1024], [8, 3072], [12, 4096], [16, 6144]]);
let deviceRam;
let vm;
let vmImage;
let vmEngine;
let vmResources;
let biberCacheReady = false;
let lastBuild;
let workspace;
let fontMemory;
let serial = 0;
const dirname = (path) => path.slice(0, Math.max(0, path.lastIndexOf("/"))) || "/";
const validPath = (path) => typeof path === "string" && !/[\\\x00-\x1f]/.test(path) &&
  path.split("/").every((part) => part && part !== "." && part !== "..");

async function loadCatalog(url, ramOverride, signal) {
  if (catalog) return catalog;
  if (!self.isSecureContext) {
    throw new Error("Open the editor over trusted HTTPS. For local development on this device, use http://localhost:3000.");
  }
  if (typeof globalThis.WebAssembly?.Suspending !== "function" ||
      typeof globalThis.WebAssembly?.promising !== "function") {
    throw new Error("This browser lacks WebAssembly JSPI. Open the editor in a current version of Chrome or Edge.");
  }
  if (typeof navigator.storage?.getDirectory !== "function") {
    throw new Error("This browser lacks the file storage API needed for TeX. Try a current version of Chrome or Edge.");
  }
  try {
    await navigator.storage.getDirectory();
  } catch {
    throw new Error("Browser file storage is blocked. Allow site storage for OverBranch or open it in a regular browser window.");
  }
  signal.throwIfAborted();
  const res = await fetch(url, { cache: "no-cache", signal });
  if (!res.ok) {
    throw new Error(`Could not load the TeX runtime catalog (HTTP ${res.status}). Check that the browser TeX artifacts are hosted.`);
  }
  const data = await res.json();
  const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  if (data.format !== 1 || !Array.isArray(data.images) || data.images.length > 2 ||
      (data.memory64Kernel !== undefined && (typeof data.memory64Kernel !== "string" ||
        !/^unkernel-memory64-[a-f0-9]{64}\.wasm$/.test(data.memory64Kernel))) ||
      !Number.isSafeInteger(data.blockSize) || data.blockSize < 4096 || data.blockSize > 8 * 1024 * 1024 ||
      !data.images.every((image) => image && ["core", "full"].includes(image.profile) &&
        Number.isSafeInteger(image.size) && image.size > 0 && image.size % 512 === 0 &&
        /^[a-z0-9.-]+\.erofs$/.test(image.file) && hash(image.sha256) &&
        Array.isArray(image.blocks) && image.blocks.length === Math.ceil(image.size / data.blockSize) && image.blocks.every(hash)) ||
      !data.images.some((image) => image.profile === "core") ||
      new Set(data.images.map((image) => image.profile)).size !== data.images.length ||
      !/^sdk-[a-z0-9.-]+$/.test(data.sdk)) {
    throw new Error("The browser TeX environment manifest is invalid.");
  }
  catalogUrl = url;
  catalog = data;
  deviceRam = RAM_TIERS.has(ramOverride) ? ramOverride : navigator.deviceMemory;
  return catalog;
}

function requestedCpus() {
  return self.crossOriginIsolated && typeof Atomics.waitAsync === "function"
    ? Math.max(1, Math.floor((navigator.hardwareConcurrency || 1) / 2)) : 1;
}

function requestedMemory(profile) {
  for (const [ram, memoryMiB] of [...RAM_TIERS].reverse()) {
    if (deviceRam >= ram) return memoryMiB;
  }
  return profile === "full" ? 1024 : 512;
}

async function runtime(signal, smp = requestedCpus() > 1, memory64 = false) {
  const key = `${smp}:${memory64}`;
  if (kernels.has(key)) return kernels.get(key);
  const base = new URL(catalog.sdk + "/", catalogUrl);
  if (!sdk) {
    const module = await import(new URL("web.mjs", base).href);
    const support = await module.checkSupport();
    if (!support.ok) throw new Error(support.problems.join(" "));
    sdk = module;
  }
  const url = new URL(memory64 ? catalog.memory64Kernel : "unkernel.wasm", base);
  const hash = memory64 ? catalog.memory64Kernel.replace(/^unkernel-memory64-|\.wasm$/g, "") : catalog.kernelHash;
  const source = hash ? await sharedAsset(url, hash, signal) : url;
  const kernel = await sdk.loadKernelModule(source, { smp, signal });
  if (memory64 && !sdk.moduleIsMemory64(kernel)) throw new Error("The advertised kernel does not support Memory64.");
  kernels.set(key, kernel);
  return kernel;
}

// Kernels are identical across projects and images. A content-addressed key
// keeps these assets valid even after an SDK or project change.
async function sharedAsset(url, hash, signal) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("Invalid runtime digest.");
  const root = await navigator.storage.getDirectory();
  const directory = await root.getDirectoryHandle("overbranch-tex-runtime", { create: true });
  const load = async () => {
    try {
      const cached = await (await directory.getFileHandle(hash)).getFile();
      const bytes = new Uint8Array(await cached.arrayBuffer());
      if (await sha256(bytes) === hash) return bytes;
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
    }
    const response = await fetch(url, { signal, credentials: "omit" });
    if (!response.ok) throw Error("Could not download a TeX runtime asset.");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (await sha256(bytes) !== hash) throw Error("TeX runtime integrity check failed.");
    if (activeRequest) activeRequest.downloadBytes += bytes.byteLength;
    await saveBlock(directory, hash, bytes).catch(() => { imageCacheWarning = true; });
    return bytes;
  };
  return navigator.locks ? navigator.locks.request("overbranch-asset-" + hash, { signal }, load) : load();
}

async function sha256(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function imageDirectory(image, create = true) {
  const root = await navigator.storage.getDirectory();
  const images = await root.getDirectoryHandle("overbranch-tex-images", { create });
  return images.getDirectoryHandle(image.sha256, { create });
}

function blockSize(image, index) {
  return Math.min(catalog.blockSize, image.size - index * catalog.blockSize);
}

async function cachedBlock(directory, image, index) {
  try {
    const file = await (await directory.getFileHandle(String(index))).getFile();
    if (file.size !== blockSize(image, index)) return null;
    const bytes = await file.arrayBuffer();
    if (await sha256(bytes) === image.blocks[index]) return new Uint8Array(bytes);
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
  }
  return null;
}

async function saveBlock(directory, index, bytes) {
  const file = await directory.getFileHandle(String(index), { create: true });
  const writer = await file.createWritable();
  try {
    await writer.write(bytes);
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  }
}

async function block(directory, image, index, offline, signal, writeBehind = false) {
  signal?.throwIfAborted();
  const key = `${image.sha256}:${index}`;
  const writing = imageWrites.get(key);
  if (writing) return writing.bytes;
  const cached = await cachedBlock(directory, image, index);
  if (cached) return cached;
  if (offline) throw new Error("A block is missing from the offline TeX environment. Prepare it again while online.");
  const start = index * catalog.blockSize;
  const size = blockSize(image, index);
  const range = `bytes ${start}-${start + size - 1}/${image.size}`;
  const response = await fetch(new URL(image.file, catalogUrl), {
    headers: { Range: `bytes=${start}-${start + size - 1}` },
    cache: "no-store",
    credentials: "omit",
    signal,
  });
  if (response.status !== 206 || response.headers.get("content-range") !== range) {
    await response.body?.cancel();
    throw new Error("The TeX image host must serve HTTP byte ranges.");
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength !== size || await sha256(bytes) !== image.blocks[index]) {
    throw new Error("A downloaded TeX image block failed its integrity check.");
  }
  signal?.throwIfAborted();
  if (activeRequest) activeRequest.downloadBytes += size;
  if (writeBehind) {
    while (imageWrites.size >= MAX_PENDING_IMAGE_WRITES) {
      await Promise.race(Array.from(imageWrites.values(), ({ done }) => done));
      signal?.throwIfAborted();
    }
    // The running guest can use verified bytes even if storage fills up. Offline preparation
    // reads back durable blocks and retries any failed writes with normal error handling.
    const done = saveBlock(directory, index, bytes).catch(() => {
      imageCacheWarning = true;
    }).finally(() => imageWrites.delete(key));
    imageWrites.set(key, { bytes, done });
  } else {
    await saveBlock(directory, index, bytes);
  }
  return bytes;
}

async function device(image, offline) {
  const directory = await imageDirectory(image);
  const recent = new Map();
  const pending = new Map();
  const recentLimit = Math.max(1, Math.floor(IMAGE_CACHE_BYTES / catalog.blockSize));
  return {
    size: image.size,
    readOnly: true,
    async read(offset, views) {
      for (const view of views) {
        let written = 0;
        while (written < view.length) {
          const index = Math.floor(offset / catalog.blockSize);
          const within = offset % catalog.blockSize;
          let bytes = recent.get(index);
          if (!bytes) {
            if (!pending.has(index)) {
              pending.set(index, block(directory, image, index, offline(), activeRequest?.controller.signal, true)
                .finally(() => pending.delete(index)));
            }
            bytes = await pending.get(index);
            if (recent.size >= recentLimit) recent.delete(recent.keys().next().value);
          }
          recent.delete(index);
          recent.set(index, bytes);
          const length = Math.min(view.length - written, bytes.length - within);
          if (length <= 0) throw new Error("Invalid TeX image block read.");
          view.set(bytes.subarray(within, within + length), written);
          offset += length;
          written += length;
        }
      }
    },
    write() { throw new Error("The TeX image is read-only."); },
  };
}

let offlineCompile = false;
function stopVm() {
  vm?.stop();
  vm = undefined;
  vmImage = undefined;
  vmEngine = undefined;
  vmResources = undefined;
  lastBuild = undefined;
  workspace = undefined;
}

async function boot(image, signal) {
  signal.throwIfAborted();
  if (vm && image.sha256 === vmImage) return vm;
  stopVm();
  const cpus = requestedCpus();
  if (catalog.memory64Kernel && requestedMemory(image.profile) > 4096) {
    try {
      return await startGuest(image, cpus, signal, true);
    } catch {
      signal.throwIfAborted();
    }
  }
  try {
    return await startGuest(image, cpus, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (cpus === 1) throw error;
    return startGuest(image, 1, signal);
  }
}

async function startGuest(image, cpus, signal, memory64 = false) {
  const kernel = await runtime(signal, cpus > 1, memory64);
  signal.throwIfAborted();
  const memoryMiB = requestedMemory(image.profile);
  let actualMemory = memoryMiB;
  const guest = await sdk.createKernel({
    kernel,
    distro: await device(image, () => offlineCompile),
    memoryMiB,
    memoryFallbackMiB: [4096, 3072, 1024, 512, 384].filter((size) => size < memoryMiB),
    cpus: Math.min(cpus, sdk.MAX_CPUS ?? 1),
    onProgress(event) {
      if (event.stage === "memory") actualMemory = event.mib;
    },
    signal,
    log: () => {},
  });
  // A foreign distro label or broken init can boot the base shell. Verify the compiler.
  try {
    const abort = () => guest.stop();
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      const result = await guest.exec("sh", ["-c", 'test -x /usr/local/bin/latexmk || exit 2; test -w "$1"', "sh", BIBER_CACHE],
        { user: "user", timeout: 15000 });
      signal.throwIfAborted();
      if (result.exitCode !== 0 && result.exitCode !== 1) throw new Error("The guest did not start the TeX environment.");
      biberCacheReady = result.exitCode === 0;
      vm = guest;
      vmImage = image.sha256;
      vmResources = { cpus: guest.stats().cpus, memoryMiB: actualMemory };
      return guest;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  } catch (error) {
    guest.stop();
    throw error;
  }
}

async function prepareKernel(image, signal) {
  await runtime(signal);
  if (!catalog.memory64Kernel || requestedMemory(image.profile) <= 4096) return;
  try {
    await runtime(signal, requestedCpus() > 1, true);
  } catch {
    signal.throwIfAborted();
  }
}

function readOnlyFiles(files, revisions) {
  const contents = new Map();
  const dirs = new Map([["/", new Map()]]);
  for (const { path, data } of files) {
    if (!validPath(path)) throw new Error("Invalid project file path.");
    const segments = path.split("/");
    let parent = "/";
    for (const part of segments.slice(0, -1)) {
      const child = parent === "/" ? "/" + part : parent + "/" + part;
      if (contents.has(child)) throw new Error("A project file conflicts with a folder.");
      dirs.get(parent).set(part, { name: part, type: "dir" });
      if (!dirs.has(child)) dirs.set(child, new Map());
      parent = child;
    }
    const name = segments.at(-1);
    const absolute = parent === "/" ? "/" + name : parent + "/" + name;
    if (dirs.has(absolute) || contents.has(absolute)) throw new Error("Conflicting project file paths.");
    dirs.get(parent).set(name, { name, type: "file" });
    contents.set(absolute, data);
  }
  return {
    getattr(path) {
      if (dirs.has(path)) return { type: "dir", mode: 0o555 };
      const file = contents.get(path);
      if (!file) throw new sdk.FsError("ENOENT");
      const revision = revisions?.get(path.slice(1));
      return { type: "file", mode: 0o444, size: file.size,
        ...(revision && { mtimeMs: revision.mtimeMs, version: revision.version }) };
    },
    readdir(path) {
      const dir = dirs.get(path);
      if (!dir) throw new sdk.FsError("ENOTDIR");
      return Array.from(dir.values());
    },
    open(path) {
      const file = contents.get(path);
      if (!file) throw new sdk.FsError("ENOENT");
      return {
        async read(offset, size) {
          return new Uint8Array(await file.slice(offset, offset + size).arrayBuffer());
        },
      };
    },
  };
}

async function packageDirectory(image, url) {
  const root = await navigator.storage.getDirectory();
  const cache = await root.getDirectoryHandle("overbranch-tex-packages", { create: true });
  const origin = await sha256(new TextEncoder().encode(url));
  return cache.getDirectoryHandle(`${image.sha256}-${origin}`, { create: true });
}

async function downloadPackage(directory, base, name, signal) {
  const response = await fetch(new URL(name, base), { credentials: "omit", signal });
  if (!response.ok) return null;
  const blob = await response.blob();
  if (!blob.size || blob.type !== "application/octet-stream") return null;
  activeRequest.downloadBytes += blob.size;
  const handle = await directory.getFileHandle(name, { create: true });
  const writer = await handle.createWritable();
  try {
    await writer.write(blob);
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  }
  return handle.getFile();
}

function effectiveEngine(data) {
  if (!Object.hasOwn(ENGINES, data.engine)) throw new Error("Invalid TeX engine.");
  const magic = data.engine === "pdfLaTeX" && data.mainHeader
    .split(/\r?\n/).slice(0, 20).join("\n")
    .match(/^\s*%\s*!\s*tex\s+(?:ts-)?program\s*=\s*(pdflatex|xelatex|lualatex)\b/im);
  return magic ? { pdflatex: "-pdf", xelatex: "-pdfxe", lualatex: "-pdflua" }[magic[1].toLowerCase()] : ENGINES[data.engine];
}

async function ensureFonts(image, engine, progress, signal) {
  if (engine === ENGINES.pdfLaTeX) return false;
  const key = `${image.sha256}:${engine}`;
  if (fontMemory?.key === key) return false;
  const result = await prepareFontSeeds({
    directory: await imageDirectory(image),
    cacheKey: catalog.sdk,
    imageDigest: image.sha256,
    engine, progress, signal, sha256,
    getFontconfig: image.fontconfig ? () => sharedAsset(
      new URL(image.fontconfig + ".tar.gz", catalogUrl), image.fontconfig, signal,
    ) : undefined,
    getCleanGuest: () => {
      // Cache generation may only see the immutable distro and trusted fixture.
      if (workspace || lastBuild || vmEngine) stopVm();
      return boot(image, signal);
    },
    storageWarning: () => { activeRequest.cacheWarning = true; },
  });
  fontMemory = { key, seeds: result.seeds };
  return result.prepared;
}

// Only preload the exact trusted class/options baked into the matching runtime.
// Local classes, package overrides and external build tools need normal latexmk.
async function beamerPlan(data, engine) {
  if (engine !== ENGINES.pdfLaTeX || !data.files.every(f => /\.(tex|png|jpe?g|pdf)$/i.test(f.path))) return;
  const main = data.files.find(f => f.path === data.main);
  if (!main || !/\.tex$/i.test(data.main)) return;
  let remaining = 1024 * 1024;
  for (const file of data.files) {
    if (!/\.tex$/i.test(file.path)) continue;
    remaining -= file.data.size;
    if (remaining < 0 || /\\(?:\w*cite\w*|bibliography|addbibresource|printbibliography|\w*index|\w*glossar\w*|\w*nomenclature|externaldocument|tikzexternalize)\b|\{(?:biblatex|minted|glossaries|makeidx)\}/i.test(await file.data.text())) return;
  }
  const source = await main.data.text();
  const match = /^((?:\s*%[^\n]*\n)*\s*)\\documentclass(\[aspectratio=169\])?\{beamer\}/.exec(source);
  if (!match || source.includes("\uFFFD")) return;
  return { variant: match[2] ? "wide" : "standard", body: match[1] + source.slice(match[0].length) };
}

async function beamerFormat(image, variant, signal, offline = offlineCompile) {
  const digest = image.beamer?.[variant];
  if (!/^[a-f0-9]{64}$/.test(digest)) return;
  const name = digest + ".fmt";
  const directory = await imageDirectory(image);
  try {
    const file = await (await directory.getFileHandle(name)).getFile();
    if (await sha256(await file.arrayBuffer()) === digest) return file;
  } catch { /* The optional format has not been cached yet. */ }
  if (offline) return;
  try {
    const response = await fetch(new URL(name, catalogUrl), { signal, credentials: "omit" });
    if (!response.ok) return;
    const bytes = await response.arrayBuffer();
    if (await sha256(bytes) !== digest) return;
    activeRequest.downloadBytes += bytes.byteLength;
    await saveBlock(directory, name, bytes).catch(() => { imageCacheWarning = true; });
    return new Blob([bytes]);
  } catch {
    signal.throwIfAborted();
  }
}

async function navigationState(guest, output, signal) {
  const state = await guest.exec("sh", ["-ec", `
    cd "$1"
    for file in overbranch.aux overbranch.nav overbranch.snm overbranch.toc overbranch.lof overbranch.lot overbranch.out; do
      if test -f "$file"; then sha256sum "$file"; fi
    done
  `, "sh", output], { user: "user", signal });
  return state.exitCode === 0 ? state.stdout : null;
}

async function tail(stream, report) {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    const part = decoder.decode(chunk, { stream: true });
    text = (text + part).slice(-LOG_LIMIT);
    report(part);
  }
  return text + decoder.decode();
}

async function runTeX(guest, command, args, cwd, home, packages, fontCache, signal, progress) {
  let last = -Infinity;
  const report = (chunk) => {
    const now = performance.now();
    if (now - last < 500) return;
    const line = chunk.trim().split(/\r?\n/).pop()?.trim();
    if (line) {
      last = now;
      const file = line.match(/\(\/usr\/local\/texlive\/[^\s()]*\/([^/\s()]+\.[a-z0-9]+)\b/i);
      progress(file ? "TeX › Reading " + file[1] : "TeX › " + line.slice(0, 180));
    }
  };
  const proc = await guest.spawn(command, args, {
    pty: false, cwd, user: "user", signal,
    env: { HOME: home, TEXMFHOME: home + "/texmf", TEXMFVAR: home + "/texmf-var",
      TEXMFCONFIG: home + "/texmf-config", XDG_CACHE_HOME: fontCache || home + "/cache", max_print_line: "1000",
      ...(fontCache && { TEXMFCACHE: fontCache }),
      ...(packages && { TEXINPUTS: ":" + packages }),
      ...(biberCacheReady && { PAR_GLOBAL_TMPDIR: BIBER_CACHE }) },
  });
  const [out, err, end] = await Promise.all([tail(proc.stdout, report), tail(proc.stderr, report), proc.ended, proc.stdin.close()]);
  return { log: [out, err].filter(Boolean).join("\n"), exitCode: end.type === "exit" ? end.code : null };
}

function revisionsFor(entries, previous) {
  return new Map(entries.map(([path, digest]) => {
    const last = previous?.get(path);
    // latexmk caches checksums using sizes and timestamps rounded to seconds.
    const revision = last?.digest === digest ? last : {
      digest, version: (last?.version ?? 0) + 1,
      mtimeMs: Math.max(Math.floor(Date.now() / 1000) * 1000, (last?.mtimeMs ?? 0) + 1000),
    };
    return [path, revision];
  }));
}

// Verified, optional direct engine. The TeX Live VM remains available for
// projects that require external tools or packages outside the compact tree.
let directAssets;
async function pdfAssets(image, progress, signal) {
  if (directAssets?.image === image) return directAssets.files;
  const hashes = catalog.pdftex;
  if (!hashes) return;
  const directory = await imageDirectory(image);
  const load = async name => {
    // Pin executable glue independently of configurable asset hosting.
    const hash = name === "busytex.js" ? "875b87795162cb26b15bd93cffa2e8739bcb900d623ab904029b39402508a1a4" : hashes[name];
    if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("Invalid direct engine catalog.");
    const path = hash + ".bin";
    try {
      const file = await (await directory.getFileHandle(path)).getFile();
      if (await sha256(await file.arrayBuffer()) === hash) return file;
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
    }
    if (offlineCompile) throw Error("Direct engine is unavailable offline.");
    progress(name === "tex.bin" ? "Downloading direct pdfTeX fonts and packages…" : "Downloading direct pdfTeX engine…");
    const response = await fetch(new URL("pdftex/" + name, catalogUrl), { credentials: "omit", signal });
    if (!response.ok) throw Error("Direct engine download failed.");
    const bytes = await response.arrayBuffer();
    if (await sha256(bytes) !== hash) throw Error("Invalid direct engine asset.");
    activeRequest.downloadBytes += bytes.byteLength;
    await saveBlock(directory, path, bytes);
    return new Blob([bytes]);
  };
  const glue = await load("busytex.js");
  const wasm = await load("busytex.wasm");
  const bundle = await load("tex.bin");
  directAssets = { image, files: { glue, wasm, bundle } };
  return directAssets.files;
}

// The compact engine supports simple project files. The installed pdfLaTeX
// can also read local classes, packages and chapters with their own aux files.
async function pdfRoute(data) {
  let compact = true;
  let mainFound = false;
  let total = 0;
  for (const file of data.files) {
    if (!validPath(file.path)) throw Error("Invalid TeX project path.");
    total += file.data.size;
    if (total > 64 * 1024 * 1024 || !/\.(tex|png|jpe?g|pdf|txt|md|bib|csv|dat)$/i.test(file.path)) compact = false;
    if (!/\.(tex|sty|cls|ltx)$/i.test(file.path)) continue;
    const source = (await file.data.text()).replace(/(^|[^\\])(?:\\\\)*%[^\n]*/gm, "$1");
    if (file.path === data.main) {
      mainFound = true;
      if (!/\\documentclass(?:\s*\[[^\]]*\])?\s*\{(?:report|article|book|beamer)\}/.test(source)) compact = false;
    }
    if (/\\(?:bibliography|addbibresource|printbibliography|makeindex|printindex|\w*glossar\w*|\w*nomenclature|printacronyms|externaldocument|tikzexternalize|write18)\b|\\(?:usepackage|RequirePackage)(?:\[[^\]]*\])?\{[^}]*\b(?:biblatex|minted|glossaries|nomencl|splitidx|makeidx|imakeidx)\b/i.test(source)) return "latexmk";
    if (/\\(?:include|includeonly)\b/.test(source)) compact = false;
  }
  if (!mainFound) return "latexmk";
  return compact ? "wasm" : "installed";
}

async function runDirectPdf(data, assets, previous, progress, signal) {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./pdftex-worker.js", self.location.href));
  let abort;
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      worker.onerror = event => {
        event.preventDefault();
        reject(Error(event.message || "Direct engine unavailable."));
      };
      worker.onmessage = ({ data: reply }) => {
        if (reply.progress) progress(reply.progress);
        else if (reply.error) reject(Error(reply.error));
        else resolve(reply);
      };
      worker.postMessage({ ...assets, main: data.main, files: data.files, previous });
    });
  } finally {
    signal.removeEventListener("abort", abort);
    worker.terminate();
  }
}

async function compile(image, data, progress, signal) {
  if (!validPath(data.main)) throw new Error("Invalid TeX entry point.");
  const engine = effectiveEngine(data);
  const entries = await Promise.all(data.files.map(async ({ path, data: blob, sha256: digest }) =>
    [path, digest ?? await sha256(await blob.arrayBuffer())]));
  entries.sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1);
  offlineCompile = data.offline;

  const packages = new Map();
  const cache = data.packageUrl ? await packageDirectory(image, data.packageUrl) : null;
  if (cache) {
    for await (const [name, handle] of cache.entries()) {
      if (handle.kind === "file" && PACKAGE_NAME.test(name)) {
        const file = await handle.getFile();
        if (file.size) packages.set(name, file);
      }
    }
  }
  const buildIdentity = () => JSON.stringify([data.main, engine, data.packageUrl, entries.map(([path]) => path),
    [...packages.keys()].sort().map((name) => [name, packages.get(name).size, packages.get(name).lastModified])]);
  const keyFor = () => sha256(new TextEncoder().encode(JSON.stringify([buildIdentity(), entries])));
  const key = await keyFor();
  if (vm && vmImage === image.sha256 && lastBuild?.key === key && !lastBuild.pending) {
    return { ...lastBuild.result, pdf: lastBuild.result.pdf.slice(), reused: true, metrics: { setupMs: 0, compileMs: 0 } };
  }

  const setupStart = performance.now();
  const prepared = await ensureFonts(image, engine, progress, signal);
  const setupMs = prepared ? performance.now() - setupStart : 0;
  progress("Starting TeX…");
  if (vmEngine && vmEngine !== engine) stopVm();
  const guest = await boot(image, signal);
  signal.throwIfAborted();
  vmEngine = engine;

  const id = ++serial;
  const previous = lastBuild;
  const published = "/tmp/overbranch-pdf-" + id;
  const route = engine === ENGINES.pdfLaTeX ? await pdfRoute(data) : "latexmk";
  if (catalog.pdftex && route === "wasm") {
    const started = performance.now();
    try {
      progress("Opening direct WebAssembly pdfTeX…");
      const assets = await pdfAssets(image, progress, signal);
      const identity = buildIdentity();
      const cached = previous?.directIdentity === identity ? previous.aux : undefined;
      if (cached) progress("Reusing saved references and contents…");
      const result = await runDirectPdf(data, assets, cached, progress, signal);
      signal.throwIfAborted();
      progress(`PDF ready after ${result.pass} WebAssembly pass${result.pass === 1 ? "" : "es"}. Saving SyncTeX…`);
      const store = async (name, input) => {
        const saved = await guest.exec("sh", ["-ec", 'mkdir -p "$1"; cat > "$1/$2"', "sh", published, name],
          { user: "user", signal, input });
        if (saved.exitCode !== 0) throw Error("Could not save direct PDF artifacts.");
      };
      await store("overbranch.pdf", result.pdf);
      await store("overbranch.synctex.gz", result.sync);
      const compiled = { log: result.log, pdf: result.pdf, buildId: id, sync: true,
        metrics: { setupMs, compileMs: performance.now() - started, passes: result.pass } };
      lastBuild = { id, key, result: compiled, root: published, source: "/work", cwd: dirname("/work/" + data.main),
        path: published + "/overbranch.pdf", paths: new Set(entries.map(([path]) => path)),
        directIdentity: identity, aux: result.state, pending: result.pending };
      if (previous) await guest.exec("rm", ["-rf", previous.root], { user: "user" }).catch(() => {});
      return { ...compiled, pdf: result.pdf.slice() };
    } catch (error) {
      signal.throwIfAborted();
      await guest.exec("rm", ["-rf", published], { user: "user", signal });
      const reason = error.message.match(/File [`']([^'\n]+)' not found/);
      progress(reason ? `Using TeX Live for ${reason[1]}…` : "Direct pdfTeX could not finish. Retrying with TeX Live…");
    }
  }
  const deck = /\\documentclass(?:\[aspectratio=169\])?\{beamer\}/.test(data.mainHeader)
    ? await beamerPlan(data, engine) : undefined;
  let format = route !== "latexmk" && deck && await beamerFormat(image, deck.variant, signal);
  let direct = route !== "latexmk";
  const mode = direct && deck ? deck.variant + (format ? "-fmt" : "-tex") : direct ? "pdflatex" : "latexmk";
  const identity = buildIdentity();
  const incremental = workspace?.identity === identity && workspace.mode === mode;
  const root = incremental ? workspace.root : "/tmp/overbranch-work-" + id;
  progress(incremental ? "Updating the existing TeX workspace…" : "Creating a TeX workspace…");
  const inputs = revisionsFor(entries, incremental ? workspace.inputs : undefined);
  const fs = readOnlyFiles(data.files, inputs);
  const source = root + "/source";
  const output = root + "/output";
  const home = root + "/home";
  const packagePath = root + "/packages";
  // Keep LuaTeX's writable data inside its allowed output directory.
  const fontCache = engine !== ENGINES.pdfLaTeX ? output + "/font-cache" : undefined;
  // A text edit can reuse both the system fonts and fonts loaded by this project.
  const reuseFontCache = fontCache && incremental && [...inputs].every(([path, revision]) =>
    workspace.inputs.get(path) === revision || /\.(?:tex|bib)$/i.test(path));
  const main = source + "/" + data.main;
  const cwd = dirname(main);
  const cacheSeeds = fontCache ? fontMemory.seeds : [];
  let mount;
  let packageMount;
  let keepWorkspace = false;
  let success = false;
  let compileMs = 0;
  const cleanOutput = async () => {
    const result = await guest.exec("sh", ["-c", 'rm -rf -- "$1" && mkdir -p -- "$1"', "sh", output],
      { user: "user", signal });
    if (result.exitCode !== 0) throw new Error("Could not reset TeX build files.");
    if (fontCache) await installFontSeeds(guest, fontCache, cacheSeeds, signal);
  };
  try {
    if (workspace && !incremental) {
      await guest.exec("rm", ["-rf", workspace.root], { user: "user", signal });
      workspace = undefined;
    }
    const created = await guest.exec("sh", ["-c", 'rm -rf -- "$1" "$2" && mkdir -p -- "$1/cache" "$3" "$4" "$5"',
      "sh", home, fontCache && !reuseFontCache ? fontCache : home, source, output, packagePath], { user: "user", signal });
    if (created.exitCode !== 0) throw new Error("Could not create the guest build directory.");
    if (fontCache && !reuseFontCache) await installFontSeeds(guest, fontCache, cacheSeeds, signal);
    if (format) {
      progress("Using precompiled Beamer…");
      const files = data.files.map(file => file.path === data.main
        ? { path: file.path, data: new Blob([deck.body]) } : file);
      files.push({ path: "ob-beamer.fmt", data: format });
      mount = await guest.mount(source, readOnlyFiles(files, inputs), { readOnly: true });
    } else {
      mount = await guest.mount(source, fs, { readOnly: true });
    }
    const mountPackages = () => guest.mount(packagePath,
      readOnlyFiles([...packages].map(([path, blob]) => ({ path, data: blob }))), { readOnly: true });
    if (packages.size) packageMount = await mountPackages();
    const args = ["-interaction=nonstopmode", "-file-line-error",
      "-synctex=1", "-jobname=overbranch", "-outdir=" + output, "./" + main.slice(cwd.length + 1)];
    let usePrevious = incremental;
    const run = async () => {
      signal.throwIfAborted();
      const engineName = Object.keys(ENGINES).find((name) => ENGINES[name] === engine);
      progress(direct ? "Running pdfLaTeX directly…" : `Running latexmk with ${engineName}…`);
      const start = performance.now();
      const execute = (command, options) => runTeX(guest, command, options, cwd, home,
        packageMount && packagePath, fontCache, signal, progress);
      let result;
      if (direct) {
        const options = ["-no-shell-escape", ...args.map(arg =>
          arg.startsWith("-outdir=") ? "-output-directory=" + output : arg)];
        if (format) options.unshift("-fmt=" + source + "/ob-beamer.fmt");
        let state = incremental ? await navigationState(guest, output, signal) : "";
        const limit = deck ? 3 : 2;
        for (let pass = 1; pass <= limit; pass++) {
          progress(`pdfLaTeX pass ${pass} of ${limit}…`);
          // Never accept a PDF left by an earlier edit after a failed pass.
          const cleared = await guest.exec("rm", ["-f", output + "/overbranch.pdf", output + "/overbranch.synctex.gz"], { user: "user", signal });
          if (cleared.exitCode !== 0) throw Error("Could not reset PDF output.");
          result = await execute("pdflatex", options);
          if (/Emergency stop|Fatal error|No pages of output|File [\x60'][^'\n]+' not found/i.test(result.log)) {
            result.exitCode = 1;
            break;
          }
          if (result.exitCode !== 0) {
            if (result.exitCode !== 1 || !/Output written on .*\.pdf/i.test(result.log)) break;
            progress("PDF generated with recoverable errors. See TeX output.");
            result.exitCode = 0;
          }
          if (/run (?:biber|bibtex)/i.test(result.log)) {
            result = undefined;
            break;
          }
          const next = await navigationState(guest, output, signal);
          const requested = /rerun to get|labels?\(s\) may have changed|rerun LaTeX|undefined (references|citations)/i.test(result.log);
          const lists = /overbranch\.(toc|lof|lot|out|nav|snm)\b/.test(next || "");
          if (next && next === state && !(requested && pass === 1)) break;
          if (!requested && !lists && !incremental) break;
          if (pass === limit) {
            result.pending = requested || next !== state;
            if (result.pending) progress("References changed. Compile again to refresh page numbers.");
            break;
          }
          state = next;
          progress("Updating references and contents…");
        }
        if (!result || (format && result.exitCode !== 0)) {
          if (format) {
            await mount.unmount();
            mount = await guest.mount(source, fs, { readOnly: true });
            format = undefined;
          }
          progress("Switching to latexmk for a full build…");
          direct = false;
          await cleanOutput();
          result = undefined;
        }
      }
      result ??= await execute("latexmk", ["-norc", "-r", "/etc/overbranch/latexmkrc", engine, ...args]);
      compileMs += performance.now() - start;
      return result;
    };
    let result = await run();
    while (result.exitCode !== 0) {
      signal.throwIfAborted();
      const name = result.log.match(/LaTeX Error: File [\x60']([^'\n]+)' not found\./)?.[1];
      if (name && PACKAGE_NAME.test(name) && !packages.has(name) && cache && !data.offline) {
        progress(`Downloading TeX package ${name}…`);
        const file = await downloadPackage(cache, data.packageUrl, name, signal);
        if (!file) break;
        packages.set(name, file);
        if (packageMount) {
          await packageMount.unmount();
          packageMount = undefined;
        }
        packageMount = await mountPackages();
      } else if (!(usePrevious && AUXILIARY.test(result.log))) break;
      await cleanOutput();
      usePrevious = false;
      result = await run();
    }

    const metrics = { setupMs, compileMs };
    // latexmk records failed rules and can resume them after a source fix.
    // A failed rule never replaces the last published PDF.
    if (result.exitCode !== null && (!direct || result.exitCode === 0)) {
      workspace = { root, identity: buildIdentity(), inputs, mode: direct ? mode : "latexmk" };
      keepWorkspace = true;
    }
    if (result.exitCode !== 0) return { log: result.log || "LaTeX did not produce a PDF.", metrics };
    progress("Checking the generated PDF…");
    const pdf = await guest.exec("cat", [output + "/overbranch.pdf"], { user: "user", encoding: "buffer", signal });
    if (pdf.exitCode !== 0 || new TextDecoder().decode(pdf.stdout.subarray(0, 5)) !== "%PDF-") {
      return { log: result.log || "LaTeX did not produce a valid PDF.", metrics };
    }
    // Keep latexmk's targets in place and give the preview its own immutable artifacts.
    const saved = await guest.exec("sh", ["-c", `
      set -eu
      mkdir -- "$2"
      cp -- "$1/overbranch.pdf" "$2/"
      if test -s "$1/overbranch.synctex.gz"; then
        cp -- "$1/overbranch.synctex.gz" "$2/"
        printf yes
      fi
    `, "sh", output, published], { user: "user", signal });
    if (saved.exitCode !== 0) throw new Error("Could not publish the browser PDF.");
    const compiled = { log: result.log, pdf: pdf.stdout, buildId: id, sync: saved.stdout === "yes", metrics };
    const finalKey = await keyFor();
    signal.throwIfAborted();
    lastBuild = { id, key: finalKey, pending: result.pending, result: compiled, root: published, source, cwd,
      path: published + "/overbranch.pdf", paths: new Set(inputs.keys()) };
    success = true;
    if (previous) await guest.exec("rm", ["-rf", previous.root], { user: "user" });
    return { ...compiled, pdf: pdf.stdout.slice() };
  } finally {
    if (!signal.aborted) {
      try {
        if (packageMount) await packageMount.unmount();
        if (mount) await mount.unmount();
        if (!success) {
          if (!keepWorkspace) workspace = undefined;
          await guest.exec("rm", keepWorkspace ? ["-rf", published] : ["-rf", root, published], { user: "user" });
        }
      } catch (error) {
        stopVm();
        throw error;
      }
    }
  }
}

async function reverseSync(data, signal) {
  const build = lastBuild;
  if (!build || build.id !== data.buildId || !vm || !Number.isInteger(data.page) || data.page < 1 ||
      !Number.isFinite(data.x) || !Number.isFinite(data.y)) return null;
  const result = await vm.exec("synctex", ["edit", "-o", `${data.page}:${data.x}:${data.y}:${build.path}`],
    { cwd: "/tmp", user: "user", signal, timeout: 4000 });
  const file = result.stdout.match(/^Input:(.*)$/m)?.[1]?.trim();
  const line = Number(result.stdout.match(/^Line:(\d+)$/m)?.[1]);
  const column = Number(result.stdout.match(/^Column:(\d+)$/m)?.[1]) || 1;
  if (!file || !line) return null;
  const segments = (file.startsWith("/") ? file : build.cwd + "/" + file).split("/");
  const resolved = [];
  for (const segment of segments) {
    if (segment === "..") resolved.pop();
    else if (segment && segment !== ".") resolved.push(segment);
  }
  const path = "/" + resolved.join("/");
  const rel = path.startsWith(build.source + "/") ? path.slice(build.source.length + 1) : "";
  return build.paths.has(rel) ? { file: rel, line, column } : null;
}

async function manageImage(kind, image, data, progress, signal) {
  if (kind === "status") {
    let ready = false;
    try {
      const directory = await imageDirectory(image, false);
      await directory.getFileHandle("complete");
      ready = true;
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
    }
    return ready;
  }
  await Promise.all(Array.from(imageWrites.values(), ({ done }) => done));
  signal.throwIfAborted();
  if (kind === "remove") {
    if (vmImage === image.sha256) stopVm();
    if (directAssets?.image === image) directAssets = undefined;
    if (fontMemory?.key.startsWith(image.sha256 + ":")) fontMemory = undefined;
    try {
      const root = await navigator.storage.getDirectory();
      const cache = await root.getDirectoryHandle("overbranch-tex-images");
      await cache.removeEntry(image.sha256, { recursive: true });
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
    }
    return null;
  }

  const directory = await imageDirectory(image);
  if (kind === "import" && data.file.size !== image.size) throw new Error("This image does not match the selected TeX environment.");
  if (kind !== "export" || !data.handle) {
    const { usage, quota } = await navigator.storage.estimate();
    let needed = image.size;
    if (kind !== "export") {
      for await (const [name, handle] of directory.entries()) {
        const index = Number(name);
        if (handle.kind === "file" && /^\d+$/.test(name) && index < image.blocks.length &&
            (await handle.getFile()).size === blockSize(image, index)) needed -= blockSize(image, index);
      }
    }
    if (quota !== undefined && usage !== undefined && needed > quota - usage) {
      throw new Error("There is not enough browser storage for this TeX environment.");
    }
  }
  if (kind === "prepare") {
    const mib = bytes => Math.ceil(bytes / 1048576);
    const report = end => progress(`Preparing packages and fonts · ${mib(Math.min(image.size, end * catalog.blockSize))} / ${mib(image.size)} MiB · ${Math.floor(end * 100 / image.blocks.length)}%`);
    report(0);
    for (let index = 0; index < image.blocks.length; index += 4) {
      const end = Math.min(index + 4, image.blocks.length);
      await Promise.all(Array.from({ length: end - index }, (_, offset) => block(directory, image, index + offset, false, signal)));
      report(end);
    }
    await prepareKernel(image, signal);
    if (image.beamer) {
      progress("Caching precompiled Beamer formats…");
      for (const variant of ["wide", "standard"]) {
        await beamerFormat(image, variant, signal, false);
      }
    }
    signal.throwIfAborted();
    await directory.getFileHandle("complete", { create: true });
    return null;
  }
  // Validate every imported block before making any of them available to a compile.
  if (kind === "import") {
    for (let index = 0; index < image.blocks.length; index++) {
      signal.throwIfAborted();
      const start = index * catalog.blockSize;
      const bytes = await data.file.slice(start, start + blockSize(image, index)).arrayBuffer();
      if (await sha256(bytes) !== image.blocks[index]) throw new Error("The imported TeX image did not match its published checksum.");
    }
  }
  let writer;
  if (kind === "export") {
    const handle = data.handle ?? await directory.getFileHandle("export.erofs", { create: true });
    writer = await handle.createWritable();
  }
  try {
    for (let index = 0; index < image.blocks.length; index++) {
      signal.throwIfAborted();
      const start = index * catalog.blockSize;
      if (kind === "import") {
        const bytes = await data.file.slice(start, start + blockSize(image, index)).arrayBuffer();
        if (await sha256(bytes) !== image.blocks[index]) throw new Error("The imported TeX image changed while reading it.");
        if (!await cachedBlock(directory, image, index)) await saveBlock(directory, index, bytes);
      } else {
        const bytes = await block(directory, image, index, kind === "export", signal);
        if (writer) await writer.write(bytes);
      }
      const percent = Math.floor((start + blockSize(image, index)) * 100 / image.size);
      if (index % 8 === 0 || percent === 100) progress(`${kind === "import" ? "Importing" : "Exporting"} TeX… ${percent}%`);
    }
    if (writer) await writer.close();
    if (kind === "import") {
      await prepareKernel(image, signal);
      await directory.getFileHandle("complete", { create: true });
    }
    if (kind === "export" && !data.handle) return await (await directory.getFileHandle("export.erofs")).getFile();
    return null;
  } catch (error) {
    if (writer) await writer.abort().catch(() => {});
    throw error;
  }
}

async function preload(image, data, progress, signal) {
  offlineCompile = false;
  const prepare = async () => {
    if (await manageImage("status", image, data, progress, signal)) {
      progress("Using the saved TeX environment.");
      return;
    }
    if (catalog.pdftex) {
      try {
        await pdfAssets(image, progress, signal);
      } catch {
        signal.throwIfAborted();
        progress("Using the TeX Live environment without the optional direct engine.");
      }
    }
    if (image.fontconfig) {
      try {
        await sharedAsset(new URL(image.fontconfig + ".tar.gz", catalogUrl), image.fontconfig, signal);
      } catch {
        signal.throwIfAborted();
        progress("The optional system font index is unavailable.");
      }
    }
    await manageImage("prepare", image, data, progress, signal);
  };
  // All projects on the origin share one verified image. Recheck the completion
  // marker inside the lock when another tab is already preparing this image.
  if (navigator.locks) {
    progress("Checking shared TeX storage…");
    await navigator.locks.request("overbranch-tex-" + image.sha256, { signal }, prepare);
  } else {
    await prepare();
  }
  // Project selection only verifies shared resources. Engine-specific setup
  // belongs to prepareFonts after the document's magic engine is known.
  return {};
}

let queue = Promise.resolve();
let activeRequest;
const requests = new Map();
self.onmessage = ({ data: request }) => {
  if (request.kind === "cancel") {
    requests.get(request.id)?.abort();
    if (activeRequest?.id === request.id && ["compile", "prepareFonts", "preload"].includes(activeRequest.kind)) stopVm();
    return;
  }
  const controller = new AbortController();
  requests.set(request.id, controller);
  queue = queue.then(async () => {
    const { id, kind, data } = request;
    const { signal } = controller;
    activeRequest = { id, kind, controller, downloadBytes: 0 };
    const progress = (message) => self.postMessage({ id, progress: message });
    try {
      signal.throwIfAborted();
      let value;
      if (kind === "catalog") value = (await loadCatalog(data.url, data.deviceRam, signal)).images.map(({ profile, file, size, sha256 }) =>
        ({ profile, file, size, sha256 }));
      else if (kind === "sync") value = await reverseSync(data, signal);
      else {
        const image = catalog?.images.find((entry) => entry.profile === data.profile);
        if (!image) throw new Error("The selected TeX environment is unavailable. Choose an available profile in Browser TeX environment.");
        if (kind === "preload") {
          value = await preload(image, data, progress, signal);
        } else if (kind === "warm") {
          offlineCompile = false;
          await boot(image, signal);
          value = vmResources;
        } else if (kind === "prepareFonts") {
          offlineCompile = data.offline;
          value = { prepared: await ensureFonts(image, effectiveEngine(data), progress, signal) };
        } else {
          value = kind === "compile" ? await compile(image, data, progress, signal) : await manageImage(kind, image, data, progress, signal);
        }
      }
      if (["compile", "prepareFonts", "preload"].includes(kind)) {
        await Promise.all(Array.from(imageWrites.values(), ({ done }) => done));
        const bytes = activeRequest.downloadBytes;
        if (kind !== "prepareFonts" || bytes) {
          progress(bytes ? `Downloaded ${(bytes / 1048576).toFixed(2)} MiB of TeX assets.`
            : "Local TeX assets · 0 bytes downloaded in this step.");
        }
        if (imageCacheWarning || activeRequest.cacheWarning) value.cacheWarning = true;
        imageCacheWarning = false;
      }
      signal.throwIfAborted();
      const transfer = value?.pdf ? [value.pdf.buffer] : [];
      self.postMessage({ id, value }, transfer);
    } catch (error) {
      const message = error.name === "QuotaExceededError" ? "Browser storage is full. Free space or use the Server compiler." : error.message;
      self.postMessage({ id, error: message || String(error) });
    } finally {
      requests.delete(id);
      activeRequest = undefined;
    }
  });
};

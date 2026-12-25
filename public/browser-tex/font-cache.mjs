const CACHE_VERSION = 1;
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const BUNDLED_CACHE = "/usr/local/share/overbranch";

const LUA_PROBE = String.raw`\documentclass{article}
\usepackage{unicode-math}
\setmainfont{Latin Modern Roman}
\setmathfont{Latin Modern Math}
\begin{document}
System fonts and math: $\int_0^1 x^2\,dx$.
\end{document}`;

async function readSeed(directory, name, sha256) {
  try {
    const file = await (await directory.getFileHandle(name)).getFile();
    if (file.size <= 64 || file.size > MAX_CACHE_BYTES + 64) return null;
    const digest = await file.slice(0, 64).text();
    const bytes = new Uint8Array(await file.slice(64).arrayBuffer());
    return await sha256(bytes) === digest ? bytes : null;
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
    return null;
  }
}

export async function installFontSeeds(guest, destination, seeds, signal) {
  const created = await guest.exec("mkdir", ["-p", destination], { user: "user", signal });
  if (created.exitCode !== 0) throw new Error("Could not create the TeX font cache directory.");
  for (const bytes of seeds) {
    const result = await guest.exec("tar", ["-xzf", "-", "--no-same-owner", "--no-same-permissions", "-C", destination],
      { user: "user", input: bytes, signal });
    if (result.exitCode !== 0) throw new Error(result.stderr || "Could not restore the prepared font cache.");
  }
}

async function createSeed(guest, type, progress, signal) {
  const shipped = await guest.exec("cat", [`${BUNDLED_CACHE}/${type}-fonts-v${CACHE_VERSION}.tar.gz`],
    { user: "user", encoding: "buffer", maxBuffer: MAX_CACHE_BYTES, signal });
  if (shipped.exitCode === 0 && shipped.stdout.length) return shipped.stdout;

  progress(`Preparing ${type === "fontconfig" ? "system" : "LuaLaTeX"} fonts on this device for the first time…`);
  const created = await guest.exec("mktemp", ["-d", "/tmp/overbranch-fonts-XXXXXX"], { user: "user", signal });
  const directory = created.stdout.trim();
  if (created.exitCode !== 0 || !/^\/tmp\/overbranch-fonts-[A-Za-z0-9]+$/.test(directory)) {
    throw new Error("Could not create a font preparation directory.");
  }
  try {
    const cache = directory + "/cache";
    await installFontSeeds(guest, cache, [], signal);
    const options = { user: "user", cwd: directory, signal, env: { HOME: directory, XDG_CACHE_HOME: cache, TEXMFCACHE: cache } };
    const result = type === "fontconfig"
      ? await guest.exec("fc-cache", [], options)
      : await guest.exec("sh", ["-c", 'cat > font-probe.tex && exec lualatex -no-shell-escape -halt-on-error -interaction=nonstopmode -output-directory="$TEXMFCACHE" font-probe.tex'],
        { ...options, input: LUA_PROBE });
    if (result.exitCode !== 0) throw new Error(result.stderr || result.stdout || "Could not prepare TeX fonts.");
    const archive = await guest.exec("tar", ["-czf", "-", "-C", cache, type === "fontconfig" ? "fontconfig" : "luatex-cache"],
      { user: "user", encoding: "buffer", maxBuffer: MAX_CACHE_BYTES, signal });
    if (archive.exitCode !== 0 || !archive.stdout.length) throw new Error("Could not save the prepared TeX fonts.");
    return archive.stdout;
  } finally {
    if (!signal.aborted) await guest.exec("rm", ["-rf", directory], { user: "user" });
  }
}

export async function prepareFontSeeds({ directory, cacheKey, imageDigest, engine, getCleanGuest, getFontconfig, progress, signal, sha256, storageWarning }) {
  // Luaotfload builds its own font index. Fontconfig's cache serves XeTeX.
  const type = engine === "-pdflua" ? "lua" : "fontconfig";
  const name = `${type}-fonts-v${CACHE_VERSION}-${cacheKey}.cache`;
  let prepared = false;
  const load = async () => {
    const stored = await readSeed(directory, name, sha256);
    if (stored) return stored;
    if (type === "fontconfig" && getFontconfig) {
      try {
        return await getFontconfig();
      } catch {
        signal.throwIfAborted();
      }
    }
    prepared = true;
    const bytes = await createSeed(await getCleanGuest(), type, progress, signal);
    signal.throwIfAborted();
    try {
      const digest = await sha256(bytes);
      const handle = await directory.getFileHandle(name, { create: true });
      const writer = await handle.createWritable();
      try {
        await writer.write(new Blob([digest, bytes]));
        await writer.close();
      } catch (error) {
        await writer.abort().catch(() => {});
        throw error;
      }
    } catch {
      storageWarning();
    }
    return bytes;
  };
  const seed = navigator.locks ? await navigator.locks.request(`${imageDigest}:${name}`, { signal }, load) : await load();
  return { seeds: [seed], prepared };
}

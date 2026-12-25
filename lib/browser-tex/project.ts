import { Unzip } from "fflate";

import { authFetch } from "@/lib/api-client";

type Asset = { path: string; size: number; sha256: string };
type Manifest = { main: string; revision: string; scope: string; files: Asset[] };
export type BrowserProjectFile = { path: string; data: Blob; sha256?: string };
export type CaptureBrowserBuffers = (paths: ReadonlySet<string>) => Map<string, string>;
type ProjectSnapshot = {
  manifest: Manifest;
  files: BrowserProjectFile[];
  downloadedAt: number;
};

class ProjectDownloadError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

const validPath = (path: string) =>
  typeof path === "string" && !/[\\\u0000-\u001f]/.test(path) &&
  path.split("/").every((part) => part && part !== "." && part !== "..");

const hash = (value: string) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const MANIFEST_TIMEOUT_MS = 12_000;

async function getManifest(response: Response): Promise<Manifest> {
  const manifest: Manifest = await response.json();
  const paths = new Set<string>();
  if (!manifest || !validPath(manifest.main) || !hash(manifest.scope) || !hash(manifest.revision) ||
      !Array.isArray(manifest.files) || !manifest.files.every(({ path, size, sha256 }) => {
        if (!validPath(path) || paths.has(path) || !Number.isSafeInteger(size) || size < 0 || !hash(sha256)) return false;
        paths.add(path);
        return true;
      })) {
    throw new ProjectDownloadError("The project file manifest is invalid.");
  }
  return manifest;
}

async function request(url: string, signal: AbortSignal, delta?: { paths: string[]; revision: string }, etag?: string) {
  let response: Response;
  signal.throwIfAborted();
  try {
    response = await authFetch(url, {
      cache: "no-store",
      signal,
      ...(etag && { headers: { "If-None-Match": etag } }),
      ...(delta && {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(delta),
      }),
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new ProjectDownloadError("Could not connect to download the project files.", 0);
  }
  if (!response.ok && !(etag && response.status === 304)) {
    const error = await response.json().catch(() => null);
    throw new ProjectDownloadError(
      typeof error?.detail === "string" ? error.detail : `Project file request failed (${response.status}).`,
      response.status,
    );
  }
  return response;
}

async function opfs() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle("overbranch-tex-projects", { create: true });
}

async function openCached(dir: FileSystemDirectoryHandle, asset: Asset) {
  try {
    const file = await (await dir.getFileHandle(asset.sha256)).getFile();
    if (file.size === asset.size) return file;
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
  }
  return null;
}

async function matchesDigest(bytes: ArrayBuffer, expected: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("") === expected;
}

async function writeAsset(dir: FileSystemDirectoryHandle, sha256: string, bytes: ArrayBuffer) {
  const handle = await dir.getFileHandle(sha256, { create: true });
  const writer = await handle.createWritable();
  try {
    await writer.write(bytes);
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  }
  return handle.getFile();
}

async function saveArchive(response: Response, dir: FileSystemDirectoryHandle, assets: Asset[], signal: AbortSignal) {
  if (!response.body) throw new ProjectDownloadError("The project file download was empty.");
  const missing = new Map(assets.map((asset) => [asset.path, asset]));
  const saved = new Map<string, File>();
  const reader = response.body.getReader();
  let pending: Promise<void>[] = [];
  const unzip = new Unzip((entry) => {
    const asset = missing.get(entry.name);
    if (!asset) throw new ProjectDownloadError("The download contains an unexpected project path.");
    missing.delete(entry.name);
    const chunks: ArrayBuffer[] = [];
    let length = 0;
    entry.ondata = (error, bytes, final) => {
      if (error) throw error;
      length += bytes.length;
      if (length > asset.size) throw new ProjectDownloadError("A downloaded project file has an invalid size.", 409);
      if (bytes.length) chunks.push(Uint8Array.from(bytes).buffer);
      if (!final) return;
      if (length !== asset.size) throw new ProjectDownloadError("A project file changed during download.", 409);
      const write = new Blob(chunks).arrayBuffer().then(async (bytes) => {
        if (!await matchesDigest(bytes, asset.sha256)) {
          throw new ProjectDownloadError("A project file changed during download.", 409);
        }
        saved.set(asset.sha256, await writeAsset(dir, asset.sha256, bytes));
      });
      // Observe fast failures even if the current ZIP chunk subsequently fails validation.
      void write.catch(() => {});
      pending.push(write);
    };
    entry.start();
  });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      unzip.push(value ?? new Uint8Array(), done);
      await Promise.all(pending);
      pending = [];
      if (done) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
    await Promise.allSettled(pending);
    reader.releaseLock();
  }
  if (missing.size || saved.size !== assets.length) {
    throw new ProjectDownloadError("The project download was incomplete.", 409);
  }
  return saved;
}

/** Cached bytes can survive reloads. Offline use requires a snapshot from this editor session. */
export class BrowserProject {
  private snapshot?: ProjectSnapshot;
  private scope?: string;

  constructor(private readonly url: string) {}

  async prepare(signal: AbortSignal) {
    return this.refresh(signal);
  }

  async forCompile(signal: AbortSignal, capture: CaptureBrowserBuffers) {
    signal.throwIfAborted();
    if (!navigator.onLine && this.snapshot) return { ...this.snapshot, offline: true };
    try {
      const snapshot = await this.refresh(signal, capture);
      return { ...snapshot, offline: false };
    } catch (error) {
      if (!signal.aborted && this.snapshot &&
          ((error instanceof ProjectDownloadError && error.status === 0) || error instanceof TypeError ||
            (error instanceof DOMException && error.name === "TimeoutError"))) {
        return { ...this.snapshot, offline: true };
      }
      throw error;
    }
  }

  private async invalidate() {
    const scope = this.scope;
    this.scope = undefined;
    this.snapshot = undefined;
    if (!scope) return;
    await opfs().then((root) => root.removeEntry(scope, { recursive: true })).catch(() => {});
  }

  private async refresh(signal: AbortSignal, capture?: CaptureBrowserBuffers): Promise<ProjectSnapshot> {
    for (let attempt = 0; ; attempt++) {
      try {
        const previous = this.snapshot;
        const etag = previous && `"${previous.manifest.scope}:${previous.manifest.revision}"`;
        // The deadline covers the session lookup and manifest body, while large
        // project asset downloads can continue under the user's cancel signal.
        const manifestSignal = AbortSignal.any([signal, AbortSignal.timeout(MANIFEST_TIMEOUT_MS)]);
        const response = await request(this.url, manifestSignal, undefined, etag);
        if (response.status === 304 && previous) return previous;
        const manifest = await getManifest(response).catch((error) => {
          manifestSignal.throwIfAborted();
          throw error;
        });
        if (this.scope && this.scope !== manifest.scope) await this.invalidate();
        this.scope = manifest.scope;
        const dir = await (await opfs()).getDirectoryHandle(manifest.scope, { create: true });
        const previousFiles = new Map(this.snapshot?.files.map(({ sha256, data }) => [sha256, data]));
        const buffers = capture?.(new Set(manifest.files.map(({ path }) => path)));
        const files = new Map<string, Blob>();
        const unique = new Map<string, Asset>();
        for (const asset of manifest.files) {
          if (!unique.has(asset.sha256) || buffers?.has(asset.path)) unique.set(asset.sha256, asset);
        }
        const assets = [...unique.values()];
        const uncached: Asset[] = [];
        for (let offset = 0; offset < assets.length; offset += 32) {
          signal.throwIfAborted();
          const group = assets.slice(offset, offset + 32);
          const blobs = await Promise.all(group.map(async (asset) => {
            const cached = previousFiles.get(asset.sha256) ?? await openCached(dir, asset);
            if (cached) return cached;
            const text = buffers?.get(asset.path);
            if (text === undefined) return null;
            const bytes = new TextEncoder().encode(text);
            if (bytes.byteLength !== asset.size || !await matchesDigest(bytes.buffer, asset.sha256)) return null;
            signal.throwIfAborted();
            return writeAsset(dir, asset.sha256, bytes.buffer);
          }));
          group.forEach((asset, index) => {
            const blob = blobs[index];
            if (blob) files.set(asset.sha256, blob);
            else uncached.push(asset);
          });
        }
        // The server limits paths per ZIP. Each group independently checks the same revision.
        for (let offset = 0; offset < uncached.length; offset += 5000) {
          const group = uncached.slice(offset, offset + 5000);
          const response = await request(this.url, signal, {
            paths: group.map((asset) => asset.path), revision: manifest.revision,
          });
          for (const [digest, file] of await saveArchive(response, dir, group, signal)) files.set(digest, file);
        }
        signal.throwIfAborted();
        const snapshot = {
          manifest,
          files: manifest.files.map(({ path, sha256 }) => ({ path, sha256, data: files.get(sha256)! })),
          downloadedAt: Date.now(),
        };
        this.snapshot = snapshot;
        return snapshot;
      } catch (error) {
        if (!(error instanceof ProjectDownloadError)) throw error;
        if ([401, 403, 404].includes(error.status ?? -1)) await this.invalidate();
        if (error.status !== 409 || attempt >= 1) throw error;
      }
    }
  }
}

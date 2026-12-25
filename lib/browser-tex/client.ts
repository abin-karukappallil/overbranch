import type { TexEngine } from "@/components/editor/CompileToolbar";
import type { BrowserProjectFile } from "./project";

export type CompileTarget = "server" | "browser";
export type TexProfile = "core" | "full";
export const DEVICE_RAM_OPTIONS = [4, 8, 12, 16] as const;
export type DeviceRam = (typeof DEVICE_RAM_OPTIONS)[number] | 0;
export type TexImage = { profile: TexProfile; file: string; size: number; sha256: string };
export type BrowserCompileResult = (
  | { log: string; pdf: Uint8Array<ArrayBuffer>; buildId: number; sync: boolean; reused?: true }
  | { log: string; pdf?: undefined }) & { cacheWarning?: true };
export type SyncPoint = { page: number; x: number; y: number };
export type SourcePosition = { file: string; line: number; column: number };

export const BROWSER_TEX_ENABLED = process.env.NEXT_PUBLIC_BROWSER_TEX_ENABLED === "true";
const CATALOG_URL = process.env.NEXT_PUBLIC_BROWSER_TEX_MANIFEST_URL || "/browser-tex/runtime/manifest.json";

export function browserProjectAccessDenied(error: unknown) {
  return error instanceof Error && "status" in error &&
    (error.status === 401 || error.status === 403 || error.status === 404);
}

type Reply = { id: number; progress?: string; value?: unknown; error?: string };
type Preparation = { profile: TexProfile; mainHeader: string; engine: TexEngine; offline: boolean };
type CompileInput = Preparation & { main: string; files: BrowserProjectFile[]; packageUrl: string };
type WorkerData =
  | { profile: TexProfile; file?: File; handle?: FileSystemFileHandle }
  | { url: string; deviceRam: DeviceRam }
  | ({ buildId: number } & SyncPoint)
  | Preparation
  | CompileInput;

type Pending = { complete: (reply: Reply) => void; fail: (error: Error) => void };

export class BrowserTexWorker {
  private worker?: Worker;
  private requests = new Map<number, Pending>();
  private id = 0;
  private catalog?: TexImage[];
  private deviceRam: DeviceRam = 0;

  setDeviceRam(deviceRam: DeviceRam) {
    if (this.deviceRam === deviceRam) return;
    this.dispose();
    this.deviceRam = deviceRam;
  }

  private start() {
    if (typeof Worker === "undefined") {
      throw new Error("This browser does not support Web Workers. Open the editor in a current version of Chrome or Edge.");
    }
    const worker = new Worker("/browser-tex/worker.mjs", { type: "module" });
    worker.onmessage = ({ data }: MessageEvent<Reply>) => this.requests.get(data.id)?.complete(data);
    worker.onerror = (event) => this.dispose(new Error(event.message || "Could not start the browser compiler worker."));
    worker.onmessageerror = () => this.dispose(new Error("The browser compiler sent an invalid response."));
    this.worker = worker;
    return worker;
  }

  dispose(error: Error = new DOMException("Browser compilation cancelled.", "AbortError")) {
    this.worker?.terminate();
    this.worker = undefined;
    this.catalog = undefined;
    for (const { fail } of this.requests.values()) fail(error);
  }

  private async call<T>(
    kind: string, data: WorkerData, signal: AbortSignal, timeout: number, progress?: (message: string) => void,
  ): Promise<T> {
    signal.throwIfAborted();
    const worker = this.worker ?? this.start();
    const id = ++this.id;
    return new Promise<T>((resolve, reject) => {
      // A long document can keep producing pages for several TeX passes.
      // Only worker messages count as progress, never the UI's waiting notice.
      const onTimeout = () => {
        if (kind === "sync") {
          worker.postMessage({ id, kind: "cancel" });
          fail(new Error("The PDF source lookup timed out."));
          return;
        }
        this.dispose(new Error(kind === "compile"
          ? "Browser compilation stopped after 5 minutes without compiler output."
          : "The browser TeX operation timed out."));
      };
      let timeoutId = setTimeout(onTimeout, timeout);
      const deadline = kind === "compile" ? setTimeout(() => {
        this.dispose(new Error("Browser compilation reached the 1-hour limit."));
      }, 60 * 60 * 1000) : undefined;
      let cancelTimer: ReturnType<typeof setTimeout> | undefined;
      const abort = () => {
        worker.postMessage({ id, kind: "cancel" });
        cancelTimer = setTimeout(() => this.dispose(), 3000);
      };
      const cleanup = () => {
        clearTimeout(timeoutId);
        clearTimeout(deadline);
        clearTimeout(cancelTimer);
        signal.removeEventListener("abort", abort);
        this.requests.delete(id);
      };
      const fail = (error: Error) => {
        cleanup();
        reject(error);
      };
      this.requests.set(id, {
        complete: (reply) => {
          if (reply.progress) {
            if (kind === "compile" && !signal.aborted) {
              clearTimeout(timeoutId);
              timeoutId = setTimeout(onTimeout, timeout);
            }
            return progress?.(reply.progress);
          }
          cleanup();
          if (signal.aborted) reject(signal.reason);
          else if (reply.error) reject(new Error(reply.error));
          else resolve(reply.value as T);
        },
        fail,
      });
      signal.addEventListener("abort", abort, { once: true });
      try {
        worker.postMessage({ id, kind, data });
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  async images(signal: AbortSignal) {
    if (!this.catalog) {
      const url = new URL(CATALOG_URL, window.location.href).href;
      this.catalog = await this.call<TexImage[]>("catalog", { url, deviceRam: this.deviceRam }, signal, 30_000);
    }
    return this.catalog;
  }

  async compile(
    data: CompileInput, signal: AbortSignal, progress: (message: string) => void,
  ) {
    await this.images(signal);
    return this.call<BrowserCompileResult>("compile", data, signal, 300_000, progress);
  }

  async prepareFonts(data: Preparation, signal: AbortSignal, progress: (message: string) => void) {
    await this.images(signal);
    const { profile, engine, mainHeader, offline } = data;
    return this.call<{ prepared: boolean; cacheWarning?: true }>("prepareFonts",
      { profile, engine, mainHeader, offline }, signal, 60 * 60 * 1000, progress);
  }

  async preload(profile: TexProfile, signal: AbortSignal, progress: (message: string) => void) {
    await this.images(signal);
    return this.call<{ cacheWarning?: true }>("preload",
      { profile }, signal, 60 * 60 * 1000, progress);
  }

  async warm(profile: TexProfile, signal: AbortSignal) {
    await this.images(signal);
    return this.call<{ cpus: number; memoryMiB: number }>("warm", { profile }, signal, 60_000);
  }

  async manage(
    kind: "prepare" | "import" | "export" | "status" | "remove",
    data: { profile: TexProfile; file?: File; handle?: FileSystemFileHandle },
    signal: AbortSignal,
    progress?: (message: string) => void,
  ) {
    await this.images(signal);
    return this.call<File | boolean | null>(kind, data, signal, 60 * 60 * 1000, progress);
  }

  async sync(buildId: number, point: SyncPoint) {
    if (!this.worker || this.requests.size) return null;
    return this.call<SourcePosition | null>("sync", { buildId, ...point }, new AbortController().signal, 5000);
  }
}

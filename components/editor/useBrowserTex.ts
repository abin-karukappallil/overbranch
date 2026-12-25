"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import {
  BROWSER_TEX_ENABLED, DEVICE_RAM_OPTIONS, BrowserTexWorker, browserProjectAccessDenied,
  type CompileTarget, type DeviceRam, type TexImage, type TexProfile,
} from "@/lib/browser-tex/client";
import type { BrowserProject, BrowserProjectFile, CaptureBrowserBuffers } from "@/lib/browser-tex/project";
import type { TexEngine } from "./CompileToolbar";

const BACKEND_URL = process.env.NEXT_PUBLIC_BACKEND_URL || "http://localhost:8000";
const browserPath = (path: string) => path ? `${BACKEND_URL.replace(/\/$/, "")}/api/projects/${encodeURIComponent(path)}/compile-assets` : "";
const packageUrl = `${BACKEND_URL.replace(/\/$/, "")}/api/browser-tex/packages/`;
const DEVICE_RAM_KEY = "overbranch_browser_tex_device_ram";
const readableError = (error: unknown) => error instanceof DOMException && error.name === "QuotaExceededError"
  ? "Browser storage is full. Free space or use the Server compiler."
  : error instanceof Error ? error.message : String(error);

export type CompileReport = {
  steps: { time: string; message: string }[];
  status: "Running" | "Failed" | "Cancelled" | "Complete";
  output?: string;
};

type SaveFileWindow = Window & {
  showSaveFilePicker?: (options: { suggestedName: string }) => Promise<FileSystemFileHandle>;
};

export function useBrowserTex(projectId?: string, accountId?: string) {
  const enabled = BROWSER_TEX_ENABLED && !!projectId;
  const key = `overbranch_compile_target_${projectId}`;
  const [choice, setChoice] = useState<{ key: string; target: CompileTarget; profile: TexProfile }>();
  const target = enabled && choice?.key === key ? choice.target : "server";
  const profile = choice?.key === key ? choice.profile : "core";
  const [open, setOpen] = useState(false);
  const [progress, setProgress] = useState("");
  const [report, setReport] = useState<CompileReport & { worker: BrowserTexWorker }>();
  const [logOpen, setLogOpen] = useState(false);
  const [setupError, setSetupError] = useState("");
  const [deviceRam, setDeviceRam] = useState<DeviceRam>(0);
  const [images, setImages] = useState<TexImage[]>([]);
  const [downloaded, setDownloaded] = useState<Partial<Record<TexProfile, boolean>>>({});
  const operationRef = useRef<AbortController | null>(null);
  const project = useMemo(() => ({
    url: browserPath(projectId ?? ""),
    storage: undefined as BrowserProject | undefined,
    worker: new BrowserTexWorker(),
  }), [projectId, accountId]);

  useEffect(() => {
    if (!enabled) return;
    try {
      const saved = localStorage.getItem(key);
      const value = saved ? JSON.parse(saved) : null;
      setChoice({
        key,
        target: value?.target === "browser" ? "browser" : "server",
        profile: value?.profile === "full" ? "full" : "core",
      });
    } catch {
      setChoice({ key, target: "server", profile: "core" });
    }
  }, [key, enabled]);

  useEffect(() => () => {
    operationRef.current?.abort();
    project.worker.dispose();
  }, [project]);

  useEffect(() => {
    if (!enabled) return;
    let detected: DeviceRam = 0;
    try {
      const stored = Number(localStorage.getItem(DEVICE_RAM_KEY));
      detected = DEVICE_RAM_OPTIONS.find((option) => option === stored) ?? 0;
    } catch {
      // Without local storage the browser estimate is used.
    }
    project.worker.setDeviceRam(detected);
    setDeviceRam(detected);
  }, [enabled, project]);

  const [packageProgress, setPackageProgress] = useState("");
  function showDownload(message: string) {
    // A local cache hit should not flash the first-download panel.
    if (/^(Downloading |Preparing packages and fonts|Caching precompiled)/.test(message)) {
      setPackageProgress(message);
    }
  }
  const preparing = useRef<{
    controller: AbortController;
    done: Promise<void>;
    message: string;
    error?: unknown;
  } | null>(null);

  useEffect(() => {
    if (target !== "browser" || !navigator.onLine) return;
    const controller = new AbortController();
    const { signal } = controller;
    const task: NonNullable<typeof preparing.current> = {
      controller, done: Promise.resolve(), message: "Checking local LaTeX packages and fonts…",
    };
    preparing.current = task;
    void navigator.storage.persist?.().catch(() => false);
    task.done = project.worker.preload(profile, signal, message => {
      if (signal.aborted) return;
      task.message = message;
      showDownload(message);
    }).then(result => {
      if (signal.aborted) return;
      setDownloaded(previous => ({ ...previous, [profile]: true }));
      if (result.cacheWarning) toast.warning("Some TeX files could not be cached.");
      else if (task.message.startsWith("Downloaded")) toast.success("TeX packages and fonts saved for all projects.");
    }).catch(error => {
      task.error = error;
      if (!signal.aborted && !operationRef.current) toast.error("Browser TeX setup failed.", {
        description: readableError(error) + " Compile again to resume setup.",
      });
    }).finally(() => {
      if (preparing.current === task) {
        preparing.current = null;
        setPackageProgress("");
      }
    });
    return () => {
      if (preparing.current === task) {
        preparing.current = null;
        controller.abort();
        setPackageProgress("");
      }
    };
  }, [project, target, profile]);

  function chooseDeviceRam(value: DeviceRam) {
    project.worker.setDeviceRam(value);
    setDeviceRam(value);
    try {
      localStorage.setItem(DEVICE_RAM_KEY, String(value));
    } catch {
      // The selection still applies to the open editor.
    }
  }

  function choose(next: CompileTarget, nextProfile = profile) {
    if (next !== target || nextProfile !== profile) operationRef.current?.abort();
    setChoice({ key, target: next, profile: nextProfile });
    try {
      localStorage.setItem(key, JSON.stringify({ target: next, profile: nextProfile }));
    } catch {
      // The choice still applies to the open editor when browser storage is disabled.
    }
  }

  function begin() {
    if (operationRef.current) return null;
    const controller = new AbortController();
    operationRef.current = controller;
    return controller;
  }

  function end(controller: AbortController) {
    if (operationRef.current === controller) {
      operationRef.current = null;
      setProgress("");
    }
  }

  async function store(signal: AbortSignal) {
    if (!project.storage) {
      const { BrowserProject } = await import("@/lib/browser-tex/project");
      signal.throwIfAborted();
      project.storage = new BrowserProject(project.url);
    }
    return project.storage;
  }

  async function refreshImages(signal: AbortSignal) {
    const available = await project.worker.images(signal);
    const ready: Partial<Record<TexProfile, boolean>> = {};
    for (const image of available) {
      ready[image.profile] = await project.worker.manage("status", { profile: image.profile }, signal) === true;
    }
    signal.throwIfAborted();
    setImages(available);
    setDownloaded(ready);
  }

  async function showSetup() {
    setOpen(true);
    const controller = begin();
    if (!controller) return;
    setSetupError("");
    setProgress("Checking TeX environments…");
    try {
      await preparing.current?.done;
      await refreshImages(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) setSetupError(readableError(error));
    } finally {
      end(controller);
    }
  }

  async function manage(kind: "prepare" | "import" | "export" | "remove", file?: File) {
    const controller = begin();
    if (!controller) return;
    setSetupError("");
    setProgress("Checking browser storage…");
    try {
      const image = images.find((item) => item.profile === profile);
      if (!image) throw new Error("The selected TeX environment is unavailable.");
      let handle: FileSystemFileHandle | undefined;
      if (kind === "export") {
        const pick = (window as SaveFileWindow).showSaveFilePicker;
        if (pick) handle = await pick.call(window, { suggestedName: image.file });
      }
      if (kind === "prepare" || kind === "import") {
        await navigator.storage.persist?.().catch(() => false);
      }
      const output = await project.worker.manage(kind, { profile, file, handle }, controller.signal, setProgress);
      if (kind === "prepare") {
        setProgress("Downloading project files…");
        await (await store(controller.signal)).prepare(controller.signal);
        toast.success("This project can compile offline while the editor is open.");
      }
      if (kind === "export" && output instanceof File) {
        const url = URL.createObjectURL(output);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = image.file;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
      await refreshImages(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted && !(error instanceof DOMException && error.name === "AbortError")) {
        if (browserProjectAccessDenied(error)) project.worker.dispose();
        setSetupError(readableError(error));
      }
    } finally {
      end(controller);
    }
  }

  async function compile(engine: TexEngine, capture: CaptureBrowserBuffers) {
    const controller = begin();
    if (!controller) return null;
    const { signal } = controller;
    const started = performance.now();
    const steps: CompileReport["steps"] = [];
    function record(message: string, status: CompileReport["status"] = "Running", output?: string) {
      const time = ((performance.now() - started) / 1000).toFixed(1) + "s";
      const last = steps.at(-1);
      if (last && /\d+%$/.test(message) && last.message.replace(/\d+%$/, "") === message.replace(/\d+%$/, "")) steps.pop();
      if (steps.length >= 500) steps.shift();
      steps.push({ time, message });
      setReport({ worker: project.worker, steps: [...steps], status, output });
      if (status === "Running") setProgress(message);
    }
    setLogOpen(true);
    try {
      // Wait for shared assets before taking the project snapshot. A cancelled
      // or failed download can resume on the next click from verified blocks.
      const task = preparing.current;
      if (task || navigator.onLine) {
        record("Checking shared LaTeX packages and fonts…");
        if (task) {
          await task.done;
          if (task.error) throw task.error;
        } else if (!downloaded[profile]) {
          try {
            const ready = await project.worker.preload(profile, signal, showDownload);
            if (ready.cacheWarning) record("Some TeX files could not be cached.");
            setDownloaded(previous => ({ ...previous, [profile]: true }));
          } finally {
            setPackageProgress("");
          }
        }
        signal.throwIfAborted();
        record("Shared TeX environment ready.");
      }
      record(`Checking project files · ${profile} environment…`);
      const storage = await store(signal);
      let snapshot = await storage.forCompile(signal, capture);
      signal.throwIfAborted();
      const buildInput = async () => {
        const files = new Map<string, BrowserProjectFile>(snapshot.files.map((file) => [file.path, file]));
        for (const [path, content] of capture(new Set(files.keys()))) files.set(path, { path, data: new Blob([content]) });
        const main = files.get(snapshot.manifest.main);
        if (!main) throw new Error(`Project main document "${snapshot.manifest.main}" is missing.`);
        return {
          engine, profile, main: main.path, mainHeader: await main.data.slice(0, 8192).text(), files: [...files.values()],
          offline: snapshot.offline, packageUrl: new URL(packageUrl, window.location.href).href,
        };
      };
      let input = await buildInput();
      record("Checking fonts…");
      const preparation = await project.worker.prepareFonts(input, signal, record);
      if (preparation.prepared) {
        if (!snapshot.offline) snapshot = await storage.forCompile(signal, capture);
        input = await buildInput();
      }
      if (snapshot.offline) {
        toast.info("Compiling offline", {
          id: "browser-tex-offline",
          description: `Using project files from ${new Date(snapshot.downloadedAt).toLocaleTimeString()} and the open buffers.`,
        });
      }
      record(`${input.main} · ${input.files.length} project files · ${input.offline ? "offline snapshot" : "online"}`);
      let reportSlow: ReturnType<typeof setTimeout> | undefined;
      function onActivity(message: string) {
        record(message);
        clearTimeout(reportSlow);
        reportSlow = setTimeout(() => {
          if (!signal.aborted) record("No new compiler output for 30 seconds. Waiting for TeX…");
        }, 30_000);
      }
      try {
        const result = await project.worker.compile(input, signal, onActivity);
        signal.throwIfAborted();
        if (preparation.cacheWarning || result.cacheWarning) {
          record("Warning: Some TeX files could not be cached.");
          toast.warning("Some TeX files could not be saved in browser storage.", { id: "browser-tex-cache" });
        }
        if (result.pdf) {
          record(`${result.reused ? "Reused cached PDF" : "PDF ready"} · ${(result.pdf.byteLength / 1024).toFixed(1)} KiB`, "Complete", result.log);
        } else {
          record("Compilation failed. No new PDF was generated.", "Failed", result.log);
        }
        return result;
      } finally {
        clearTimeout(reportSlow);
      }
    } catch (error) {
      if (signal.aborted) {
        record("Compilation cancelled.", "Cancelled");
        return null;
      }
      record(readableError(error), "Failed");
      controller.abort();
      if (browserProjectAccessDenied(error)) {
        project.worker.dispose();
        throw error;
      }
      throw new Error(readableError(error));
    } finally {
      end(controller);
    }
  }

  return {
    report: report?.worker === project.worker ? report : undefined, logOpen, setLogOpen,
    enabled, target, profile, choose, compile, worker: project.worker, deviceRam, chooseDeviceRam,
    packageProgress, open, setOpen, showSetup, manage, images, downloaded, progress, setupError,
    cancel: () => {
      preparing.current?.controller.abort();
      operationRef.current?.abort();
    },
  };
}

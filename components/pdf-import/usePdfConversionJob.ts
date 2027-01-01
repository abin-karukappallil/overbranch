"use client";

/**
 * usePdfConversionJob — client for the backend PDF → LaTeX importer (/api/convert/pdf).
 * Starts a job (multipart upload), polls its progress, and finishes jobs that wait
 * for overwrite confirmation. Shared by the dashboard, /convert page, editor and copilot.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { authFetch, refreshSession } from "@/lib/api-client";
import {
  LOST_CONTACT_MESSAGE,
  POLL_MS,
  classifyPollResponse,
  shouldTreatForbiddenAsFinal,
  nextPollDelay,
  shouldGiveUp,
} from "@/lib/pdf-import-poll";

export const BACKEND_URL = (process.env.NEXT_PUBLIC_BACKEND_URL || process.env.BACKEND_URL || "http://localhost:8000").replace(/\/$/, "");

const TERMINAL = new Set(["done", "error", "needs_confirmation", "cancelled"]);

export interface ConversionConfig {
  llm_available: boolean;
  editable_available?: boolean;
  editable_model?: string;
  model: string;
  max_file_mb: number;
  max_pages: number;
  threshold: number;
  /** AI-rebuild fields; absent on older backends. */
  vision_available?: boolean | null;
  ocr_available?: boolean;
  engine?: ConversionEngine;
}

export type PageFallback = "layout" | "image" | null;

/** Which editable engine ran: the LLM rebuild, or the deterministic engine used as a whole-job fallback. */
export type ConversionEngine = "rebuild" | "deterministic";

/** Live per-status page counts of a rebuild job (generating/compiling/verifying overlap in time). */
export interface StageCounts {
  pending?: number;
  generating?: number;
  compiling?: number;
  verifying?: number;
  done?: number;
  fallback?: number;
  failed?: number;
}

/** `report.rebuild`: what the AI rebuild did and how close it got. Every field is optional. */
export interface RebuildReport {
  engine?: ConversionEngine;
  vision?: boolean;
  vision_detail?: string;
  doc_type?: string;
  ocr?: { applied?: boolean; engine?: string | null; pages?: number[] } | null;
  score_mean?: number | null;
  coverage_mean?: number | null;
  page_count_match?: boolean;
  output_pages?: number | null;
  low_confidence?: { page: number; reasons: string[] }[];
  rounds_used?: number;
  fallback_reason?: string | null;
  seconds?: number | null;
}

export interface PageStatus {
  number: number;
  status: string;
  similarity: number | null;
  text_coverage?: number | null;
  attempts: number;
  /** `true` on rebuild jobs when the page was kept as an image of the original. */
  fallback?: PageFallback | boolean;
  low_confidence?: string[];
  warnings?: string[];
}

export interface PageReport {
  source_words?: number | null;
  output_words?: number | null;
  number: number;
  status: string;
  similarity: number | null;
  ssim: number | null;
  pixel_diff: number | null;
  text_coverage: number | null;
  extra_ratio: number | null;
  shift_pt: number | null;
  displacement: number | null;
  attempts: number;
  compile_repairs: number;
  fallback: PageFallback;
  overflow: boolean;
  warnings: string[];
}

export interface ConversionReport {
  page_count: number;
  pages: PageReport[];
  warnings: string[];
  threshold: number;
  coverage_target: number;
  max_displacement: number;
  compiled: boolean;
  compiled_page_count: number | null;
  model: string;
  llm_used: boolean;
  disclaimer: string;
  mean_similarity: number | null;
  /** Template mode only; present when the document states formatting rules. Every field is optional (LLM output). */
  template_rules?: TemplateRules | null;
  style_profile?: Record<string, unknown> | null;
  /** Editable mode only. */
  mode?: ConversionMode;
  editable?: EditableReport | null;
  /** AI-rebuild engine summary (editable jobs on newer backends). */
  rebuild?: RebuildReport | null;
}

export interface TemplateRules {
  is_template?: boolean;
  rules?: Record<string, unknown> | null;
  evidence?: unknown[] | null;
}

export type ConversionMode = "exact" | "editable";

export interface ConversionJob {
  job_id: string;
  project_id: string;
  filename: string;
  status: string;
  stage: string;
  message: string;
  progress: number;
  page_count: number;
  pages: PageStatus[];
  report: ConversionReport | null;
  result: ConversionResult | null;
  error: string | null;
  conflict_path?: string | null;
  mode?: ConversionMode;
  engine?: ConversionEngine;
  queue_position?: number | null;
  stage_counts?: StageCounts | null;
}

export interface ConversionResult {
  tex_path: string;
  files: string[];
  assets: string[];
  project_id?: string;
  /** True when `/package.zip` (main.tex, assets, output.pdf, report.md) can be downloaded. */
  has_package?: boolean;
  /** Source page (as a string key) -> output page numbers it became. */
  page_map?: Record<string, number[]>;
}

/** Editable-mode report: gate results, per-attribute style scores, lint counts, structure. */
export interface EditableReport {
  structure?: Record<string, unknown>;
  gates?: {
    coverage?: number;
    extra_ratio?: number;
    order?: number;
    style?: number;
    pages_out?: number;
    pages_source?: number;
  };
  style?: Record<string, number>;
  lint?: Record<string, number>;
  assets?: { ok?: boolean; referenced?: string[]; extra?: string[] };
  failed?: string[];
  polish?: { tried?: number; accepted?: number; targets?: string[] };
}

export class ConversionRequestError extends Error {
  status: number;
  jobId?: string;
  constructor(message: string, status: number, jobId?: string) {
    super(message);
    this.status = status;
    this.jobId = jobId;
  }
}

async function readError(res: Response): Promise<{ message: string; jobId?: string }> {
  let message = "";
  let jobId: string | undefined;
  try {
    const body = await res.json();
    jobId = body?.job_id;
    const detail = body?.detail;
    if (typeof detail === "string") message = detail;
    else if (Array.isArray(detail)) message = detail.map((d: any) => d?.msg || String(d)).join("; ");
    else if (detail && typeof detail === "object") message = detail.message || detail.code || "";
  } catch {
    /* fall through */
  }
  if (!message) {
    switch (res.status) {
      case 401:
        message = "Please sign in (or start a guest session) to import PDFs.";
        break;
      case 409:
        message = "A conversion is already running for your account.";
        break;
      case 413:
        message = "The PDF is too large.";
        break;
      case 429:
        message = "Too many conversions. Please wait before trying again.";
        break;
      default:
        message = `Request failed (${res.status}).`;
    }
  }
  return { message, jobId };
}

function persistGuestToken(token?: string) {
  if (!token || typeof window === "undefined") return;
  localStorage.setItem("ob_guest_token", token);
  document.cookie = `ob_guest_token=${token}; path=/; max-age=86400; SameSite=Lax`;
}

export function useConversionConfig() {
  const [config, setConfig] = useState<ConversionConfig | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetch(`${BACKEND_URL}/api/convert/pdf/config`)
      .then((r) => (r.ok ? r.json() : null))
      .then((c) => !cancelled && c && setConfig(c))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  return config;
}

export interface StartOptions {
  projectId?: string;
  projectName?: string;
  overwrite?: boolean;
  cancelPrevious?: boolean;
  mode?: ConversionMode;
}

export function usePdfConversionJob() {
  const [job, setJob] = useState<ConversionJob | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorJobId, setErrorJobId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeId = useRef<string | null>(null);
  // Bumped whenever polling is stopped or restarted. An in-flight poll compares its own
  // generation after every await, so a stale chain can never schedule a second timer.
  const generation = useRef(0);
  const failures = useRef(0);
  const forbidden = useRef(0);

  const stopPolling = useCallback(() => {
    generation.current += 1;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);

  const poll = useCallback(
    async (jobId: string, gen: number) => {
      const stale = () => activeId.current !== jobId || generation.current !== gen;
      if (stale()) return;
      let transient = false;
      try {
        const res = await authFetch(`${BACKEND_URL}/api/convert/pdf/${jobId}`);
        let body: any = null;
        try {
          body = await res.json();
        } catch {
          /* empty or non-JSON body */
        }
        if (stale()) return;
        const outcome = classifyPollResponse(res.status, body);
        if (outcome.kind === "ok" && (!body || typeof body !== "object")) {
          transient = true;
        } else if (outcome.kind === "ok") {
          failures.current = 0;
          forbidden.current = 0;
          const data: ConversionJob = outcome.job;
          setJob(data);
          if (data.status === "error") setError(data.error || "Conversion failed.");
          if (TERMINAL.has(data.status)) return;
        } else if (outcome.kind === "forbidden") {
          // Transient until it has happened several times in a row: a poll that went out without
          // the user's credential gets the same 403 as a job that is really someone else's.
          forbidden.current += 1;
          if (shouldTreatForbiddenAsFinal(forbidden.current)) {
            setError(outcome.message);
            return;
          }
          await refreshSession(); // fresh getSession() before the retry
          if (stale()) return;
          // Retried at the normal cadence and not counted as a lost-contact failure.
          timer.current = setTimeout(() => poll(jobId, gen), POLL_MS);
          return;
        } else if (outcome.kind === "gone") {
          setError(outcome.message);
          return;
        } else {
          transient = true;
        }
      } catch {
        // Offline, DNS, aborted: the job is still running server-side, so keep going.
        if (stale()) return;
        transient = true;
      }
      if (transient) {
        failures.current += 1;
        if (shouldGiveUp(failures.current)) {
          setError(LOST_CONTACT_MESSAGE);
          return;
        }
      }
      timer.current = setTimeout(() => poll(jobId, gen), nextPollDelay(failures.current));
    },
    []
  );

  const attach = useCallback(
    (jobId: string) => {
      stopPolling();
      activeId.current = jobId;
      failures.current = 0;
      forbidden.current = 0;
      setError(null);
      setErrorJobId(null);
      poll(jobId, generation.current);
    },
    [poll, stopPolling]
  );

  const start = useCallback(
    async (file: File, opts: StartOptions = {}) => {
      setStarting(true);
      setError(null);
      setErrorJobId(null);
      try {
        const form = new FormData();
        form.append("file", file);
        if (opts.projectId) form.append("project_id", opts.projectId);
        if (opts.projectName) form.append("project_name", opts.projectName);
        if (opts.overwrite) form.append("overwrite", "true");
        if (opts.cancelPrevious) form.append("cancel_previous", "true");
        form.append("mode", opts.mode ?? "editable");
        const res = await authFetch(`${BACKEND_URL}/api/convert/pdf`, {
          method: "POST",
          body: form,
          signal: AbortSignal.timeout(90_000),
        });
        if (!res.ok) {
          const err = await readError(res);
          throw new ConversionRequestError(err.message, res.status, err.jobId);
        }
        const body = await res.json();
        persistGuestToken(body.guest_token);
        setJob({
          job_id: body.job_id,
          project_id: body.project_id,
          filename: file.name,
          status: "queued",
          stage: "queued",
          message: "Upload complete — starting conversion…",
          progress: 0,
          page_count: body.page_count,
          pages: [],
          report: null,
          result: null,
          error: null,
          mode: (opts.mode ?? "editable") as ConversionMode,
        });
        attach(body.job_id);
        return body as { job_id: string; project_id: string };
      } catch (e: any) {
        if (e instanceof ConversionRequestError) {
          setError(e.message);
          if (e.jobId) setErrorJobId(e.jobId);
        } else if (e?.name === "TimeoutError" || e?.message?.toLowerCase().includes("timeout")) {
          setError("Upload timed out. The server took too long to respond — please verify the backend service is running and retry.");
        } else {
          setError(e instanceof Error ? e.message : "Upload failed.");
        }
        return null;
      } finally {
        setStarting(false);
      }
    },
    [attach]
  );

  const cancel = useCallback(
    async (jobId?: string) => {
      const targetId = jobId || activeId.current || job?.job_id;
      if (!targetId) return false;
      try {
        const res = await authFetch(`${BACKEND_URL}/api/convert/pdf/${targetId}/cancel`, {
          method: "POST",
        });
        if (res.ok) {
          stopPolling();
          setJob((prev) => (prev ? { ...prev, status: "cancelled", message: "Conversion cancelled." } : null));
          setError(null);
          setErrorJobId(null);
          return true;
        }
      } catch {
        /* ignore */
      }
      return false;
    },
    [job, stopPolling]
  );

  const commit = useCallback(
    async (opts: { overwrite?: boolean; targetPath?: string }) => {
      if (!job) return false;
      setError(null);
      const res = await authFetch(`${BACKEND_URL}/api/convert/pdf/${job.job_id}/commit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ overwrite: !!opts.overwrite, target_path: opts.targetPath || "main.tex" }),
      });
      if (!res.ok) {
        const err = await readError(res);
        setError(err.message);
        return false;
      }
      attach(job.job_id);
      return true;
    },
    [job, attach]
  );

  const reset = useCallback(() => {
    stopPolling();
    activeId.current = null;
    failures.current = 0;
    forbidden.current = 0;
    setJob(null);
    setError(null);
    setErrorJobId(null);
  }, [stopPolling]);

  useEffect(() => stopPolling, [stopPolling]);

  return { job, error, errorJobId, starting, start, cancel, attach, commit, reset };
}

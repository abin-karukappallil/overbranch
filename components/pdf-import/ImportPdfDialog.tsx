"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  FileCheck2,
  FileText,
  Info,
  Layers,
  Loader2,
  UploadCloud,
  X,
} from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { isResumeMessage } from "@/lib/pdf-import-poll";
import {
  ConversionJob,
  ConversionMode,
  TemplateRules,
  useConversionConfig,
  usePdfConversionJob,
} from "./usePdfConversionJob";
import { ComparePreview } from "./ComparePreview";
import { DownloadPackageButton } from "./DownloadPackageButton";
import { PageGrid } from "./PageGrid";
import { RebuildProgress } from "./RebuildProgress";
import { RebuildReportView } from "./RebuildReportView";
import { Stat, pct } from "./shared";

export interface ImportPdfDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Import into this project (editor). When omitted the backend creates a new project. */
  projectId?: string;
  /** Show an already-started job (e.g. one launched by the AI copilot). */
  attachJobId?: string | null;
  onCompleted?: (info: { projectId: string; texPath: string }) => void;
  /** Render as a panel without the modal wrapper (used by the /convert page). */
  inline?: boolean;
}

const CLOSEST_MATCH = "Closest match, not pixel-exact.";

export function ImportPdfDialog(props: ImportPdfDialogProps) {
  const { open, onOpenChange, inline, attachJobId, onCompleted } = props;
  // Job state lives here (always mounted) so a running conversion keeps polling and
  // still reports completion while the dialog is hidden.
  const conversion = usePdfConversionJob();
  const { job, attach } = conversion;
  const completedFor = useRef<string | null>(null);

  useEffect(() => {
    if (attachJobId) attach(attachJobId);
  }, [attachJobId, attach]);

  useEffect(() => {
    if (job?.status === "done" && job.result && completedFor.current !== job.job_id) {
      completedFor.current = job.job_id;
      onCompleted?.({ projectId: job.project_id, texPath: job.result.tex_path });
    }
  }, [job, onCompleted]);

  if (inline) return <ImportPdfPanel {...props} conversion={conversion} />;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="max-w-3xl w-[calc(100vw-2rem)] sm:max-w-3xl p-0 gap-0 rounded-xl border border-ob-line bg-ob-card text-ob-text shadow-2xl overflow-hidden max-h-[90vh] flex flex-col"
      >
        <ImportPdfPanel {...props} conversion={conversion} />
      </DialogContent>
    </Dialog>
  );
}

function ImportPdfPanel({
  onOpenChange,
  projectId,
  inline,
  conversion,
}: ImportPdfDialogProps & { conversion: ReturnType<typeof usePdfConversionJob> }) {
  const config = useConversionConfig();
  const maxMb = config?.max_file_mb ?? 50;
  const maxPages = config?.max_pages ?? 50;
  // The AI-rebuild wording is only true on a backend that reports that engine; any other backend
  // runs the deterministic engine, so the copy has to describe that one.
  const rebuildLive = config?.engine === "rebuild" && config.editable_available !== false;
  const copilotModel = config?.model ? ` (${config.model})` : "";
  const { job, error, starting, start, cancel, commit, reset } = conversion;

  const [file, setFile] = useState<File | null>(null);
  const [projectName, setProjectName] = useState("");
  const [dragging, setDragging] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [mode, setMode] = useState<ConversionMode>("editable");
  const fileInput = useRef<HTMLInputElement>(null);

  const busy = starting || (!!job && !["done", "error", "needs_confirmation", "cancelled"].includes(job.status));

  const pickFile = (f: File) => {
    if (!f.name.toLowerCase().endsWith(".pdf") && f.type !== "application/pdf") {
      setLocalError("Please choose a PDF file.");
      return;
    }
    if (f.size > maxMb * 1024 * 1024) {
      setLocalError(`The file is ${(f.size / 1048576).toFixed(1)} MB; the limit is ${maxMb} MB.`);
      return;
    }
    setLocalError(null);
    setFile(f);
    if (!projectName) setProjectName(f.name.replace(/\.pdf$/i, ""));
  };

  const close = () => {
    if (!busy) {
      reset();
      setFile(null);
    }
    onOpenChange(false);
  };

  const shownError = localError || error;

  return (
    <div className={`flex flex-col min-h-0 ${inline ? "rounded-xl border border-ob-line bg-ob-card text-ob-text" : ""}`}>
      {/* Header */}
      <div className="p-5 border-b border-ob-line flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="p-2 rounded-lg bg-ob-accent/12 border border-ob-accent/25 text-ob-accent shrink-0">
            <FileText className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <DialogTitleOrHeading inline={inline}>Import PDF</DialogTitleOrHeading>
            <DialogDescriptionOrText inline={inline}>
              {projectId
                ? "Convert a PDF into LaTeX inside this project."
                : "Convert a PDF into a new, editable LaTeX project that follows its layout as closely as possible."}
            </DialogDescriptionOrText>
          </div>
        </div>
        {!inline && (
          <button
            onClick={close}
            className="p-1.5 text-ob-text-2 hover:text-ob-text rounded-md hover:bg-ob-raised transition-colors cursor-pointer"
            aria-label={busy ? "Hide (conversion keeps running)" : "Close"}
            title={busy ? "Hide — the conversion keeps running" : "Close"}
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      <div className="p-5 space-y-5 overflow-y-auto min-h-0">
        {!job ? (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (file) start(file, { projectId, projectName: projectId ? undefined : projectName.trim() || undefined, mode });
            }}
          >
            {/* Dropzone */}
            <div
              role="button"
              tabIndex={0}
              aria-label="Choose a PDF"
              onKeyDown={e => {
                if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                  e.preventDefault();
                  fileInput.current?.click();
                }
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                if (e.dataTransfer.files?.[0]) pickFile(e.dataTransfer.files[0]);
              }}
              onClick={() => fileInput.current?.click()}
              className={`border-2 border-dashed rounded-lg p-6 text-center cursor-pointer transition-all ${
                dragging
                  ? "border-ob-accent bg-ob-accent/10"
                  : file
                  ? "border-ob-accent/50 bg-ob-raised"
                  : "border-ob-line hover:border-ob-accent focus-visible:border-ob-accent bg-ob-raised/40"
              }`}
            >
              <input
                ref={fileInput}
                type="file"
                accept=".pdf,application/pdf"
                className="hidden"
                onChange={(e) => e.target.files?.[0] && pickFile(e.target.files[0])}
              />
              {file ? (
                <div className="flex items-center justify-center gap-3">
                  <div className="p-2.5 rounded-lg bg-ob-accent/15 border border-ob-accent/30 text-ob-accent">
                    <FileCheck2 className="w-5 h-5" />
                  </div>
                  <div className="text-left min-w-0">
                    <div className="text-xs font-semibold truncate">{file.name}</div>
                    <div className="text-[11px] text-ob-text-2">{(file.size / 1048576).toFixed(2)} MB</div>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setFile(null);
                    }}
                    className="ml-auto p-1.5 text-ob-text-2 hover:text-ob-negative rounded-md"
                    aria-label="Remove file"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="mx-auto w-9 h-9 rounded-lg bg-ob-raised border border-ob-line flex items-center justify-center">
                    <UploadCloud className="w-4 h-4 text-ob-accent" />
                  </div>
                  <div className="text-xs">
                    <span className="text-ob-accent font-semibold">Click to choose a PDF</span>
                    <span className="text-ob-text-2"> or drag it here</span>
                  </div>
                  <p className="text-[11px] text-ob-muted">
                    Up to {maxMb} MB and {maxPages} pages
                  </p>
                </div>
              )}
            </div>

            {/* Conversion mode */}
            <div className="space-y-1.5">
              <span className="text-xs text-ob-text-2 font-medium uppercase tracking-wider">Output</span>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {([
                  {
                    id: "editable",
                    title: "Editable",
                    desc: rebuildLive
                      ? `Rebuild text, equations and tables with AI. Review the compiled result page by page.`
                      : `Edit sections, lists and tables in LaTeX. Some spacing and fonts may change.`,
                  },
                  { id: "exact", title: "Exact layout", desc: "Every text run placed at its PDF coordinates. Close visually, but hard to edit." },
                ] as { id: ConversionMode; title: string; desc: string }[]).map((opt) => (
                  <button
                    key={opt.id}
                    aria-pressed={mode === opt.id}
                    type="button"
                    onClick={() => setMode(opt.id)}
                    className={`text-left p-3 rounded-lg border transition-all ${
                      mode === opt.id
                        ? "border-ob-accent bg-ob-accent/10"
                        : "border-ob-line bg-ob-raised/40 hover:border-ob-line"
                    }`}
                  >
                    <div className="text-xs font-semibold flex items-center gap-1.5">
                      {opt.title}
                      {opt.id === "editable" && (
                        <span className="text-[9px] uppercase tracking-wide text-ob-accent bg-ob-accent/15 px-1 py-0.5 rounded">
                          Recommended
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-ob-text-2 mt-1 leading-snug">{opt.desc}</div>
                  </button>
                ))}
              </div>
              {rebuildLive && (
                <p className="text-[10px] text-ob-muted">Both modes are measured against the original page by page. {CLOSEST_MATCH}</p>
              )}
            </div>

            {mode === "editable" && (
              <p className="text-xs leading-relaxed text-ob-text-2" aria-live="polite">
                {!config ? "AI conversion may send extracted text and page images to the configured AI provider."
                  : rebuildLive && config.editable_available
                  ? `${config.editable_model || "The configured AI provider"} processes extracted text${config.vision_available === false ? "" : " and page images"}. If the configured providers are unavailable, conversion continues locally.`
                  : "Local conversion uses the PDF’s embedded text and layout. Scans and complex equations may need corrections."}
              </p>
            )}

            {!projectId && (
              <div className="space-y-1.5">
                <label htmlFor="pdf-import-name" className="text-xs text-ob-text-2 font-medium uppercase tracking-wider">
                  Project name
                </label>
                <Input
                  id="pdf-import-name"
                  placeholder="Defaults to the file name"
                  value={projectName}
                  onChange={(e) => setProjectName(e.target.value)}
                  className="h-9 text-xs border-ob-line bg-ob-raised text-ob-text placeholder:text-ob-muted rounded-md"
                />
              </div>
            )}

            {mode === "exact" && (
              <p className="text-xs text-ob-text-2">
                {config?.llm_available ? "Processed by the AI copilot" + copilotModel : "Uses local placement"}. {CLOSEST_MATCH}
              </p>
            )}

            {shownError && (
              <div className="space-y-2">
                <ErrorBox message={shownError} />
                {shownError.toLowerCase().includes("already running") && (
                  <div className="flex items-center justify-between p-2.5 rounded bg-ob-raised border border-ob-line text-xs">
                    <span className="text-ob-text-2">A conversion is already recorded for your account.</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs border-rose-500/30 text-ob-negative hover:bg-rose-500/10"
                      onClick={() => {
                        if (file) {
                          start(file, { projectId, projectName: projectName || undefined, cancelPrevious: true, mode });
                        }
                      }}
                    >
                      Cancel Previous &amp; Retry
                    </Button>
                  </div>
                )}
              </div>
            )}

            <div className="flex items-center justify-end gap-2">
              {!inline && (
                <Button type="button" variant="outline" onClick={close}
                  className="h-8 px-3 text-xs border-ob-line bg-ob-raised text-ob-text-2 hover:text-ob-text hover:bg-ob-line">
                  Cancel
                </Button>
              )}
              <Button type="submit" disabled={!file || starting}
                className="h-8 px-4 text-xs bg-ob-accent hover:bg-ob-accent-hover text-ob-on-accent flex items-center gap-1.5">
                {starting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                <span>{starting ? "Uploading…" : "Convert"}</span>
                {!starting && <ArrowRight className="w-3.5 h-3.5" />}
              </Button>
            </div>
          </form>
        ) : (
          <JobView
            key={job.job_id}
            job={job}
            error={error}
            onCommit={commit}
            onRetry={() => {
              reset();
            }}
            onCancel={cancel}
            onClose={close}
            doneLabel={projectId ? "Done" : "Open in editor"}
          />
        )}
      </div>
    </div>
  );
}


function DialogTitleOrHeading({ inline, children }: { inline?: boolean; children: React.ReactNode }) {
  const cls = "text-sm font-semibold uppercase tracking-wide";
  return inline ? <h2 className={cls}>{children}</h2> : <DialogTitle className={cls}>{children}</DialogTitle>;
}

function DialogDescriptionOrText({ inline, children }: { inline?: boolean; children: React.ReactNode }) {
  const cls = "text-xs text-ob-text-2";
  return inline ? <p className={cls}>{children}</p> : <DialogDescription className={cls}>{children}</DialogDescription>;
}

function ErrorBox({ message }: { message: string }) {
  return (
    <div role="alert" className="p-3 rounded-md bg-rose-500/10 border border-rose-500/30 text-ob-negative text-xs flex items-start gap-2.5">
      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
      <div className="leading-relaxed break-words min-w-0">{message}</div>
    </div>
  );
}

function JobView({
  job,
  error,
  onCommit,
  onRetry,
  onCancel,
  onClose,
  doneLabel,
}: {
  job: ConversionJob;
  error: string | null;
  onCommit: (o: { overwrite?: boolean; targetPath?: string }) => Promise<boolean>;
  onRetry: () => void;
  onCancel?: () => void;
  onClose: () => void;
  doneLabel: string;
}) {
  const threshold = job.report?.threshold ?? 0.85;
  const running = !["done", "error", "needs_confirmation", "cancelled"].includes(job.status);
  const progress = Math.round((job.progress || 0) * 100);
  const isEditable = job.mode === "editable" || job.report?.mode === "editable";
  // Backends without the AI rebuild never set this, and a whole-job fallback flips it back.
  const isRebuild = job.engine === "rebuild";
  const canCompare = !running && !!job.report?.compiled;

  // Source page in the side-by-side. It lives here because the page tiles and the report both move it.
  const [comparePage, setComparePage] = useState(1);
  const focusPage = useCallback((page: number) => {
    setComparePage(page);
    document.getElementById("pdf-import-compare")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, []);

  return (
    <div className="space-y-5">
      {/* Overall progress */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-3 text-xs">
          <span className="font-semibold flex items-center gap-2 min-w-0">
            {running ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-ob-accent shrink-0" />
            ) : job.status === "error" ? (
              <AlertCircle className="w-3.5 h-3.5 text-ob-negative shrink-0" />
            ) : (
              <CheckCircle2 className="w-3.5 h-3.5 text-ob-positive shrink-0" />
            )}
            <span className={`truncate ${running && isResumeMessage(job.message) ? "text-ob-warn" : ""}`}>
              {job.message || "Working…"}
            </span>
          </span>
          <span className="font-mono text-ob-text-2 tabular-nums">{progress}%</span>
        </div>
        <div className="h-1.5 w-full bg-ob-raised rounded-full overflow-hidden border border-ob-line" role="progressbar"
          aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
          <div className="h-full bg-ob-accent transition-all duration-300 rounded-full" style={{ width: `${progress}%` }} />
        </div>
        <div className="text-[11px] text-ob-muted">
          {job.filename} · {job.page_count} page{job.page_count === 1 ? "" : "s"}
          {job.report?.model ? ` · ${job.report.model}` : ""}
        </div>
      </div>

      {/* Stage cards for editable mode; per-page tiles wherever pages are processed independently */}
      {isEditable &&
        (isRebuild ? (
          <RebuildProgress job={job} isRunning={running} />
        ) : (
          <EditablePipelineProgress currentStage={job.stage} isRunning={running} />
        ))}
      {(!isEditable || isRebuild) && (
        <PageGrid
          pages={job.pages}
          variant={isEditable ? "editable" : "exact"}
          focused={canCompare ? comparePage : null}
          onFocus={canCompare ? focusPage : undefined}
        />
      )}

      {job.status === "needs_confirmation" && (
        <div className="p-3 rounded-lg border border-amber-500/30 bg-amber-500/10 text-xs space-y-3">
          <div className="flex items-start gap-2 text-ob-warn">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>
              <b>{job.conflict_path || "main.tex"}</b> already has content. Choose how to save the converted document.
            </span>
          </div>
          <div className="flex flex-wrap gap-2 justify-end">
            <Button variant="outline" onClick={() => onCommit({ targetPath: "converted.tex" })}
              className="h-8 px-3 text-xs border-ob-line bg-ob-raised text-ob-text hover:bg-ob-line">
              Save as converted.tex
            </Button>
            <Button onClick={() => onCommit({ overwrite: true, targetPath: job.conflict_path || "main.tex" })}
              className="h-8 px-3 text-xs bg-rose-600 hover:bg-rose-500 text-white">
              Replace {job.conflict_path || "main.tex"}
            </Button>
          </div>
        </div>
      )}

      {(job.status === "error" || error) && (
        <div className="space-y-3">
          <ErrorBox message={job.error || error || "Conversion failed."} />
          <div className="flex justify-end">
            <Button onClick={onRetry} className="h-8 text-xs bg-ob-raised border border-ob-line hover:bg-ob-line text-ob-text">
              Try again
            </Button>
          </div>
        </div>
      )}

      {job.report && !running && (
        <ReportView job={job} threshold={threshold} page={comparePage} onPageChange={setComparePage} onFocusPage={focusPage} />
      )}

      {job.status === "done" && (
        <div className="flex justify-end gap-2">
          {job.result?.has_package && <DownloadPackageButton jobId={job.job_id} filename={job.filename} />}
          <Button onClick={onClose} className="h-8 px-4 text-xs bg-ob-accent hover:bg-ob-accent-hover text-ob-on-accent flex items-center gap-1.5">
            {doneLabel} <ArrowRight className="w-3.5 h-3.5" />
          </Button>
        </div>
      )}

      {running && onCancel && (
        <div className="flex justify-end">
          <Button
            type="button"
            variant="outline"
            onClick={() => onCancel()}
            className="h-8 px-3 text-xs border-ob-line bg-ob-raised text-ob-text-2 hover:text-ob-negative hover:bg-ob-line"
          >
            Cancel conversion
          </Button>
        </div>
      )}
    </div>
  );
}

const EDITABLE_STAGES = [
  { id: "extracting", title: "Extracting Assets", desc: "Text, vector graphics & images" },
  { id: "analysing", title: "Document Structure", desc: "Headings, paragraphs, lists & tables" },
  { id: "compiling", title: "Compiling LaTeX", desc: "pdfLaTeX compilation & auto-repair" },
  { id: "verifying", title: "Quality Gates", desc: "Checking coverage & style fidelity" },
  { id: "laying_out", title: "Figure & Table Layout", desc: "Vision-corrected size, alignment & floats" },
  { id: "polishing", title: "Math & Table Polish", desc: "Equations & semantic formatting" },
  { id: "writing", title: "Saving Project", desc: "Writing output files to workspace" },
];

const STAGE_ORDER = ["queued", "extracting", "analysing", "compiling", "verifying", "laying_out", "polishing", "writing", "done"];

function EditablePipelineProgress({ currentStage, isRunning }: { currentStage: string; isRunning: boolean }) {
  const currentIdx = STAGE_ORDER.indexOf(currentStage);

  return (
    <div className="space-y-2">
      <div className="text-xs text-ob-text-2 font-medium uppercase tracking-wider flex items-center gap-1.5">
        <Layers className="w-3.5 h-3.5" /> Pipeline Progress
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        {EDITABLE_STAGES.map((st) => {
          const stIdx = STAGE_ORDER.indexOf(st.id);
          const isDone = currentIdx > stIdx || currentStage === "done";
          const isActive = isRunning && currentStage === st.id;

          return (
            <div
              key={st.id}
              className={`px-3 py-2 rounded-lg border text-xs flex items-center gap-2.5 transition-all ${
                isActive
                  ? "border-ob-accent/50 bg-ob-accent/10"
                  : isDone
                  ? "border-emerald-500/20 bg-emerald-500/5 text-ob-text"
                  : "border-ob-line bg-ob-raised/40 text-ob-muted"
              }`}
            >
              <div className="shrink-0">
                {isDone ? (
                  <CheckCircle2 className="w-4 h-4 text-ob-positive" />
                ) : isActive ? (
                  <Loader2 className="w-4 h-4 text-ob-accent animate-spin" />
                ) : (
                  <div className="w-4 h-4 rounded-full border border-ob-line flex items-center justify-center text-[10px] text-ob-muted" />
                )}
              </div>
              <div className="min-w-0">
                <div className={`font-semibold truncate ${isActive ? "text-ob-text" : isDone ? "text-ob-text" : "text-ob-muted"}`}>
                  {st.title}
                </div>
                <div className="text-[10px] text-ob-text-2 truncate">{st.desc}</div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function EditableReportView({ job }: { job: ConversionJob }) {
  const report = job.report!;
  const ed = report.editable || {};
  const g = ed.gates || {};
  const failed = new Set(ed.failed || []);
  const tone = (ok: boolean) => (ok ? "good" : "warn");
  const assetsOk = ed.assets?.ok !== false && (ed.assets?.extra?.length ?? 0) === 0;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-4 gap-2 text-center">
        <Stat label="Text kept" value={pct(g.coverage ?? null)} tone={tone(!failed.has("coverage"))} />
        <Stat label="Style match" value={pct(g.style ?? null)} tone={tone(!failed.has("style"))} />
        <Stat label="Pages"
          value={`${g.pages_out ?? report.compiled_page_count ?? "—"} / ${g.pages_source ?? report.page_count}`}
          tone={tone(!failed.has("pages"))} />
        <Stat label="Images"
          value={`${(ed.assets?.referenced?.length ?? 0)}`}
          tone={tone(assetsOk)} />
      </div>
      <p className="text-[11px] text-ob-muted leading-relaxed">
        Editable LaTeX · {report.compiled ? "compiled" : "not compiled"} · pdfLaTeX ·{" "}
        {report.llm_used ? `polished with ${report.model}` : "deterministic (no LLM polish)"}
        {report.disclaimer ? ` · ${report.disclaimer}` : ""}
      </p>
      {failed.size > 0 && (
        <div className="p-3 rounded-lg border border-amber-500/30 bg-amber-500/10 text-[11px] text-ob-warn">
          Some quality checks did not fully pass: {[...failed].join(", ")}. The document is still editable
          and carries all of its text; review the flagged areas.
        </div>
      )}
      {ed.lint && (
        <div className="text-[11px] text-ob-muted">
          Editability: {ed.lint.sections ?? 0} headings · {ed.lint.fontsize ?? 0} inline font-size ·{" "}
          {ed.lint.nodes ?? 0} positioned nodes
          {typeof ed.polish?.accepted === "number" ? ` · ${ed.polish.accepted}/${ed.polish.tried ?? 0} polish edits kept` : ""}
        </div>
      )}
    </div>
  );
}

function ReportView({
  job,
  threshold,
  page,
  onPageChange,
  onFocusPage,
}: {
  job: ConversionJob;
  threshold: number;
  page: number;
  onPageChange: (page: number) => void;
  onFocusPage: (page: number) => void;
}) {
  const report = job.report!;
  const compare = report.compiled ? (
    <ComparePreview
      jobId={job.job_id}
      pageCount={report.page_count || job.page_count}
      page={page}
      onPageChange={onPageChange}
      metrics={report.pages?.find((p) => p.number === page)}
      scoreFor={(n) => report.pages?.find((p) => p.number === n)?.similarity ?? job.pages.find((p) => p.number === n)?.similarity}
      pageMap={job.result?.page_map}
    />
  ) : null;

  if (report.rebuild) {
    return (
      <div className="space-y-4">
        <RebuildReportView job={job} onFocusPage={onFocusPage} />
        {compare}
      </div>
    );
  }
  if (job.mode === "editable" || report.mode === "editable") {
    return (
      <div className="space-y-4">
        <EditableReportView job={job} />
        {compare}
      </div>
    );
  }
  return <ExactReportView job={job} threshold={threshold} compare={compare} />;
}

function ExactReportView({ job, threshold, compare }: { job: ConversionJob; threshold: number; compare: React.ReactNode }) {
  const report = job.report!;
  const below = useMemo(() => report.pages.filter((p) => p.status === "below_threshold").length, [report]);
  const fallbacks = report.pages.filter((p) => p.fallback).length;
  const coverageTarget = report.coverage_target ?? 0.995;
  const maxShift = report.max_displacement ?? 25;
  const meanCoverage = useMemo(() => {
    const vals = report.pages.map((p) => p.text_coverage).filter((v): v is number => v != null);
    return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  }, [report]);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-4 gap-2 text-center">
        <Stat label="Text found" value={pct(meanCoverage)} tone={meanCoverage != null && meanCoverage >= coverageTarget ? "good" : "warn"} />
        <Stat label="Mean similarity" value={pct(report.mean_similarity)} tone="neutral" />
        <Stat label="Needs a look" value={`${below} / ${report.page_count}`} tone={below ? "warn" : "good"} />
        <Stat label="Fallback pages" value={`${fallbacks} / ${report.page_count}`} tone={fallbacks ? "warn" : "good"} />
      </div>
      <p className="text-[11px] text-ob-muted leading-relaxed">
        Text target {pct(coverageTarget, 1)} · max text movement {maxShift}pt · similarity reference {pct(threshold, 0)} · pdfLaTeX · {report.llm_used ? report.model : "no LLM (positioned layout)"}
        {report.compiled_page_count != null && report.compiled_page_count !== report.page_count
          ? ` · compiled ${report.compiled_page_count} of ${report.page_count} pages`
          : ""}{" "}
        · {report.disclaimer}
      </p>

      <TemplateRulesPanel rules={report.template_rules} />

      {compare}

      <details className="text-xs">
        <summary className="cursor-pointer text-ob-text-2 font-medium uppercase tracking-wider">Per-page detail</summary>
        <table className="mt-2 w-full text-[11px]">
          <thead className="text-ob-muted">
            <tr><th className="text-left font-normal py-1">Page</th><th className="text-right font-normal">Similarity</th><th className="text-right font-normal">SSIM</th><th className="text-right font-normal">Text found</th><th className="text-right font-normal" title="Median distance a word moved from where it sits in the PDF">Text moved</th><th className="text-right font-normal">LLM calls</th><th className="text-right font-normal">Source</th></tr>
          </thead>
          <tbody>
            {report.pages.map((p) => (
              <tr key={p.number} className="border-t border-ob-line" title={p.warnings.join("\n")}>
                <td className="py-1">{p.number}{p.warnings.length ? " ⚠" : ""}</td>
                <td className="text-right font-mono tabular-nums text-ob-text-2">{pct(p.similarity)}</td>
                <td className="text-right font-mono tabular-nums">{p.ssim?.toFixed(3) ?? "—"}</td>
                <td className={`text-right font-mono tabular-nums ${p.text_coverage != null && p.text_coverage >= coverageTarget ? "text-ob-positive" : "text-ob-warn"}`}>{pct(p.text_coverage, 0)}</td>
                <td className={`text-right font-mono tabular-nums ${p.displacement == null ? "text-ob-muted" : p.displacement <= maxShift ? "text-ob-positive" : "text-ob-warn"}`}>
                  {p.displacement == null ? "—" : `${p.displacement.toFixed(0)}pt`}
                </td>
                <td className="text-right font-mono tabular-nums">{p.attempts + p.compile_repairs}</td>
                <td className="text-right">{p.fallback === "layout" ? "positioned layout" : p.fallback === "image" ? "page image" : "LLM"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>

      {(report.warnings.length > 0 || report.pages.some((p) => p.warnings.length)) && (
        <details className="text-xs">
          <summary className="cursor-pointer text-ob-text-2 font-medium uppercase tracking-wider">Warnings</summary>
          <ul className="mt-2 space-y-1 text-[11px] text-ob-warn/90 list-disc pl-4">
            {report.warnings.map((w, i) => <li key={`d${i}`}>{w}</li>)}
            {report.pages.flatMap((p) => p.warnings.map((w, i) => <li key={`p${p.number}-${i}`}>Page {p.number}: {w}</li>))}
          </ul>
        </details>
      )}
    </div>
  );
}

const RULE_LABELS: [string, string][] = [
  ["body_font", "Font"],
  ["body_size_pt", "Size"],
  ["line_spacing", "Line spacing"],
  ["margins_mm", "Margins"],
  ["heading_levels", "Headings"],
];

/** One short human-readable value for a rule; rules come from an LLM, so anything may be missing or odd. */
function ruleText(key: string, value: unknown): string | null {
  if (value == null || value === "") return null;
  if (key === "body_size_pt" && typeof value === "number") return `${value} pt`;
  if (key === "margins_mm" && typeof value === "object" && !Array.isArray(value)) {
    const m = value as Record<string, unknown>;
    const parts = ["top", "bottom", "left", "right"]
      .filter((side) => m[side] != null && m[side] !== "")
      .map((side) => `${side} ${String(m[side])} mm`);
    return parts.length ? parts.join(", ") : null;
  }
  if (key === "heading_levels" && Array.isArray(value)) {
    const parts = value
      .map((h) => {
        if (!h || typeof h !== "object") return typeof h === "string" ? h : "";
        const o = h as Record<string, unknown>;
        const bits = [o.font, o.size_pt != null ? `${o.size_pt} pt` : "", o.bold ? "bold" : "", o.italic ? "italic" : ""]
          .filter((b) => b != null && b !== "" && b !== false)
          .map(String);
        return [o.name != null ? String(o.name) : "", bits.join(" ")].filter(Boolean).join(": ");
      })
      .filter(Boolean);
    return parts.length ? parts.join("; ") : null;
  }
  if (typeof value === "object") return null;
  return String(value);
}

function TemplateRulesPanel({ rules }: { rules?: TemplateRules | null }) {
  if (!rules || rules.is_template !== true) return null;
  const stated =
    rules.rules && typeof rules.rules === "object" && !Array.isArray(rules.rules)
      ? RULE_LABELS.map(([key, label]) => [label, ruleText(key, (rules.rules as Record<string, unknown>)[key])] as const).filter(
          (row): row is readonly [string, string] => row[1] != null
        )
      : [];
  const evidence = Array.isArray(rules.evidence)
    ? rules.evidence.filter((e): e is string => typeof e === "string" && e.trim() !== "")
    : [];
  if (!stated.length && !evidence.length) return null;
  return (
    <div className="p-3 rounded-lg border border-ob-accent/30 bg-ob-accent/8 text-xs space-y-2">
      <div className="flex items-center gap-2 font-semibold text-ob-text-2">
        <Info className="w-3.5 h-3.5 text-ob-accent shrink-0" />
        Template rules detected
      </div>
      {stated.length > 0 && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px]">
          {stated.map(([label, text]) => (
            <React.Fragment key={label}>
              <dt className="text-ob-text-2">{label}</dt>
              <dd className="text-ob-text break-words min-w-0">{text}</dd>
            </React.Fragment>
          ))}
        </dl>
      )}
      {evidence.length > 0 && (
        <ul className="space-y-1 text-[11px] text-ob-text-2 list-disc pl-4">
          {evidence.map((e, i) => (
            <li key={i} className="break-words">
              {e}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}


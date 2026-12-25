"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy, X } from "lucide-react";
import type { CompileReport } from "./useBrowserTex";

export function BrowserCompileLog({ report, onClose }: { report: CompileReport; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const [manualCopy, setManualCopy] = useState("");
  const resetCopy = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(resetCopy.current), []);

  async function copyLog() {
    const text = [
      `Browser compilation · ${report.status}`,
      ...report.steps.map(({ time, message }) => `${time}  ${message}`),
      ...(report.output ? ["", "TeX output", report.output] : []),
    ].join("\n");
    clearTimeout(resetCopy.current);
    setCopied(false);
    try {
      await navigator.clipboard.writeText(text);
      setManualCopy("");
      setCopied(true);
      resetCopy.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      setManualCopy(text);
    }
  }

  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [report.steps]);

  return (
    <aside aria-label="Browser compilation log"
      className="fixed bottom-4 right-4 z-50 max-h-[55dvh] w-[min(26rem,calc(100vw-2rem))] overflow-auto rounded-lg border border-ob-line bg-ob-card text-xs text-ob-text shadow-xl">
      <header className="sticky top-0 flex items-center gap-3 border-b border-ob-line bg-ob-card px-3 py-2">
        <strong className="flex-1">Browser compilation</strong>
        <span role="status" className={report.status === "Failed" ? "text-red-500" : "text-ob-muted"}>
          {report.status}
        </span>
        <button type="button" onClick={copyLog} title="Copy compilation log and TeX output"
          className="flex items-center gap-1 rounded px-1.5 py-1 hover:bg-ob-line">
          {copied ? <Check aria-hidden className="size-3.5" /> : <Copy aria-hidden className="size-3.5" />}
          <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
        </button>
        <button type="button" aria-label="Close compilation log" onClick={onClose} className="rounded p-1 hover:bg-ob-line">
          <X className="size-4" />
        </button>
      </header>
      {manualCopy && (
        <label className="block space-y-2 border-b border-ob-line p-3">
          Clipboard unavailable. Copy the selected log manually.
          <textarea readOnly autoFocus onFocus={event => event.currentTarget.select()}
            className="mt-2 block w-full select-text rounded border border-ob-line bg-transparent p-2 font-mono"
            rows={4} value={manualCopy} />
        </label>
      )}
      <ol ref={list} className="max-h-[25dvh] select-text space-y-1.5 overflow-auto p-3">
        {report.steps.map(({ time, message }, index) => (
          <li key={index} className="flex gap-3">
            <span className="w-12 shrink-0 text-right font-mono text-ob-muted">{time}</span>
            <span className="break-all">{message}</span>
          </li>
        ))}
      </ol>
      {report.output && (
        <details key={report.status} open={report.status === "Failed"} className="border-t border-ob-line p-3">
          <summary className="cursor-pointer font-medium">TeX output</summary>
          <pre className="mt-2 max-h-[18dvh] select-text overflow-auto whitespace-pre-wrap break-all text-[11px]">{report.output}</pre>
        </details>
      )}
    </aside>
  );
}

"use client";

import { ChatGPTLogo } from "./ChatGPTLogo";
import React, { useState, useEffect } from "react";
import { X, Key, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface ApiSettingsModalProps {
  codex: ReturnType<typeof import("./useBrowserCodex").useBrowserCodex>;
  onDisconnect: () => void;
  onClose: () => void;
}

function CopyCodeButton({ code }: { code: string }) {
  const [status, setStatus] = useState<"idle" | "copying" | "copied" | "failed">("idle");

  useEffect(() => {
    if (status !== "copied") return;
    const timer = window.setTimeout(() => setStatus("idle"), 2000);
    return () => window.clearTimeout(timer);
  }, [status]);

  async function copyCode() {
    setStatus("copying");
    try {
      await navigator.clipboard.writeText(code);
      setStatus("copied");
    } catch {
      setStatus("failed");
    }
  }

  return (
    <button type="button" onClick={copyCode} disabled={status === "copying"}
      aria-live="polite" className="inline-flex items-center gap-1 underline">
      {status === "copied" ? <><Check aria-hidden="true" className="size-3.5" />Copied</>
        : status === "failed" ? "Copy failed. Retry"
        : status === "copying" ? "Copying…" : "Copy code"}
    </button>
  );
}

function ConnectionProgress({step,label,loaded,total}: ApiSettingsModalProps["codex"]["setup"]) {
  const percent = total ? Math.min(100, Math.floor(100 * loaded / total)) : undefined;
  const mb = (bytes:number) => (bytes / 1_000_000).toFixed(1);
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-3">
        <span role="status" className="text-zinc-100">{label}</span>
        <span className="shrink-0 tabular-nums text-emerald-400">Step {step} of 5</span>
      </div>
      <div role="progressbar" aria-label={label} aria-valuenow={percent}
        className="h-1.5 overflow-hidden rounded-full bg-white/10">
        {percent === undefined
          ? <div className="flex h-full gap-1">
              {[1,2,3,4,5].map(index => (
                <span key={index} className={index < step ? "flex-1 bg-emerald-400" :
                  index === step ? "flex-1 bg-emerald-400/60 motion-safe:animate-pulse" : "flex-1"} />
              ))}
            </div>
          : <div className="h-full rounded-full bg-emerald-400 motion-safe:transition-[width]" style={{width:percent+"%"}} />}
      </div>
      {loaded > 0 && (
        <div className="flex justify-between tabular-nums text-zinc-400">
          <span>{mb(loaded)}{total > 0 && " / "+mb(total)} MB</span>
          {percent !== undefined && <span>{percent}%</span>}
        </div>
      )}
    </div>
  );
}

export function ApiSettingsModal({ onClose, codex, onDisconnect }: ApiSettingsModalProps) {
  const [keys, setKeys] = useState({
    primary: "",
    fallback: "",
  });

  useEffect(() => {
    try {
      const stored = localStorage.getItem("ob_api_keys");
      if (stored) {
        const parsed = JSON.parse(stored);
        setKeys({ primary: parsed.primary || "", fallback: parsed.fallback || "" });
      }
    } catch (e) {
      console.error("Failed to load API keys", e);
    }
  }, []);

  const handleSave = () => {
    try {
      localStorage.setItem("ob_api_keys", JSON.stringify(keys));
      onClose();
    } catch (e) {
      console.error("Failed to save API keys", e);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 font-sans animate-in fade-in">
      <div className="w-full max-w-md max-h-[90dvh] overflow-y-auto bg-[#141519] border border-[#282A30] rounded-xl shadow-2xl flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b border-[#282A30] bg-[#1A1C22]">
          <div className="flex items-center gap-2">
            <Key className="w-4 h-4 text-[#10B981]" />
            <h3 className="font-archivo font-bold text-xs text-[#E2E4E9]">API Keys & Providers Settings</h3>
          </div>
          <button
            onClick={onClose}
            className="text-[#9E9E9E] hover:text-[#E2E4E9] p-1 rounded-md hover:bg-[#22242C] transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Content Body */}
        <div className="min-h-0 overflow-y-auto p-4 space-y-4 text-xs">
          {codex.enabled && (
            <section className="space-y-3 border-b border-[#282A30] pb-4">
              <h4 className="text-sm font-semibold text-white">ChatGPT · Experimental</h4>
              <p className="leading-5 text-[#bbb]">
                Use your Codex allowance for Ask and Edit. Overbranch processes the agent conversation.
                Credentials stay in this browser. First setup downloads about 23 MB.
              </p>
              {(codex.status === "starting" || codex.status === "verify") && <ConnectionProgress {...codex.setup} />}
              {codex.status === "ready" && <p role="status" className="text-emerald-400">Connected · {codex.models.length} models</p>}
              {codex.challenge && (
                <div className="space-y-2">
                  <p>Enter this code on OpenAI’s site. Never share it with anyone.</p>
                  <div className="flex items-center gap-3">
                    <code className="text-lg text-white">{codex.challenge.code}</code>
                    <CopyCodeButton key={codex.challenge.code} code={codex.challenge.code} />
                  </div>
                  <a className="inline-block rounded-lg bg-emerald-600 px-4 py-2 text-white" href={codex.challenge.url} target="_blank" rel="noopener noreferrer">Open OpenAI sign-in ↗</a>
                  <p role="status">Enable device code login in ChatGPT security settings if prompted.</p>
                </div>
              )}
              {codex.notice && <p role="status">{codex.notice}</p>}
              {codex.status === "retryLogin" && <Button onClick={codex.retryLogin} className="mr-2" size="sm">Retry sign-in</Button>}
              {["offline","failed"].includes(codex.status) ?
                <Button onClick={() => codex.connect()} size="sm"><ChatGPTLogo />{codex.status === "failed" ? "Retry" : "Connect ChatGPT"}</Button> :
                <Button onClick={onDisconnect} size="sm" variant="outline">{codex.status === "ready" ? <><ChatGPTLogo />Disconnect ChatGPT</> : "Cancel"}</Button>}
              {codex.status === "failed" && <>
                <button type="button" className="ml-3 underline" onClick={() => codex.connect(false,true)}>Sign in again</button>
                <button type="button" className="ml-3 underline" onClick={onDisconnect}>Forget connection</button>
              </>}
            </section>
          )}
          <p className="text-[#9E9E9E]">
            Optional keys for the configured primary and fallback endpoints. Saved in this browser and used for chat requests.
          </p>

          <div className="space-y-3 font-mono">
            <div className="space-y-1">
              <label className="text-[10px] text-[#9E9E9E] uppercase block font-archivo font-bold">Primary API Key</label>
              <Input
                type="password"
                placeholder="Use server key"
                value={keys.primary}
                onChange={(e) => setKeys({ ...keys, primary: e.target.value })}
                className="bg-[#1A1C22] border-[#282A30] text-[#E2E4E9] placeholder:text-[#62666D] focus-visible:ring-1 focus-visible:ring-[#282A30] font-mono text-xs h-9 rounded-lg"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[10px] text-[#9E9E9E] uppercase block font-archivo font-bold">Fallback API Key</label>
              <Input
                type="password"
                placeholder="Use server key"
                value={keys.fallback}
                onChange={(e) => setKeys({ ...keys, fallback: e.target.value })}
                className="bg-[#1A1C22] border-[#282A30] text-[#E2E4E9] placeholder:text-[#62666D] focus-visible:ring-1 focus-visible:ring-[#282A30] font-mono text-xs h-9 rounded-lg"
              />
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="p-3.5 border-t border-[#282A30] bg-[#0E0F12] flex justify-end gap-2 font-mono">
          <Button
            variant="ghost"
            size="sm"
            onClick={onClose}
            className="text-xs text-[#9E9E9E] hover:text-[#E2E4E9] hover:bg-[#1A1C22] h-8 px-3 rounded-lg"
          >
            Cancel
          </Button>
          <Button
            size="sm"
            onClick={handleSave}
            className="bg-[#22242C] hover:bg-[#2A2C36] text-[#E2E4E9] border border-[#282A30] text-xs h-8 px-3.5 rounded-lg gap-1.5 font-archivo font-bold"
          >
            <Check className="w-3.5 h-3.5 text-[#10B981]" />
            <span>Save API Keys</span>
          </Button>
        </div>
      </div>
    </div>
  );
}

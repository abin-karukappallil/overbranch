"use client";

import { useEffect, useId, useState } from "react";
import { Globe } from "lucide-react";

export function useWebSearchPreference(user?: string) {
  const key = user ? "ob-chatgpt-web-search:" + user : null;
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    try {
      setEnabled(!!key && localStorage.getItem(key) === "on");
    } catch {
      setEnabled(false);
    }
  }, [key]);

  function toggle() {
    setEnabled(!enabled);
    try {
      if (key) localStorage.setItem(key, enabled ? "off" : "on");
    } catch {
      // Keep the choice for this editor if browser storage is unavailable.
    }
  }
  return {enabled, toggle};
}

export function WebSearchSwitch({ enabled, toggle, disabled }: {
  enabled: boolean;
  toggle: () => void;
  disabled: boolean;
}) {
  const hint = useId();
  return (
    <div className="space-y-0.5">
      <button type="button" role="switch" aria-checked={enabled} aria-label="Web search"
        aria-describedby={enabled ? hint : undefined} disabled={disabled} onClick={toggle}
        className="flex min-h-6 w-full items-center gap-1.5 rounded-md text-[11px] text-ob-text focus-visible:outline-ob-accent disabled:cursor-not-allowed disabled:opacity-70">
        <Globe className={enabled ? "size-3 text-ob-accent" : "size-3 text-ob-muted"} />
        Web search
        <span className="ml-auto text-[11px] text-ob-text-2">{enabled ? "On" : "Off"}</span>
        <span aria-hidden="true" className={`flex h-3.5 w-6 items-center rounded-full p-0.5 ${enabled ? "bg-ob-accent" : "bg-ob-muted"}`}>
          <span className={`size-2.5 rounded-full bg-white shadow-sm motion-safe:transition-transform ${enabled ? "translate-x-2.5" : ""}`} />
        </span>
      </button>
      {enabled && <p id={hint} className="text-[11px] leading-4 text-ob-text-2">AI edits may take longer when ChatGPT searches the web.</p>}
    </div>
  );
}

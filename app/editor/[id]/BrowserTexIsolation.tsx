"use client";

import { useLayoutEffect } from "react";

export function BrowserTexIsolation() {
  useLayoutEffect(() => {
    if (process.env.NEXT_PUBLIC_BROWSER_TEX_ENABLED !== "true" || window.crossOriginIsolated ||
        !window.isSecureContext || (navigator.hardwareConcurrency || 1) < 4) return;

    // A soft navigation cannot change the document's cross-origin isolation policy.
    const entry = performance.getEntriesByType("navigation")[0];
    if (entry && !/^\/editor(?:\/|$)/.test(new URL(entry.name).pathname)) window.location.reload();
  }, []);

  return null;
}

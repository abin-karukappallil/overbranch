"use client";

import React, { useState, useEffect, useRef } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  FileText,
  ArrowRight,
  Clock,
  RotateCw,
  ExternalLink,
} from "lucide-react";
import { OverBranchLogo } from "@/components/ui/OverBranchLogo";
import { authClient } from "@/lib/auth-client";
import { authFetch } from "@/lib/api-client";
import { ImportPdfDialog } from "@/components/pdf-import/ImportPdfDialog";

const BACKEND_URL = (process.env.NEXT_PUBLIC_BACKEND_URL || process.env.BACKEND_URL || "http://localhost:8000").replace(/\/$/, "");

export default function ConvertPage() {
  const router = useRouter();
  const importedProjectId = useRef<string | null>(null);

  useEffect(() => {
    document.title = "OverBranch | PDF to LaTeX Converter";
  }, []);

  // Authenticated user check: logged in users should use the dashboard converter
  const { data: authSession, isPending: isAuthPending } = authClient.useSession();

  useEffect(() => {
    if (!isAuthPending && authSession?.user) {
      // Clean up stale guest token for logged-in users
      try {
        localStorage.removeItem("ob_guest_token");
        document.cookie = "ob_guest_token=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT";
      } catch (_) {}
      router.replace("/dashboard?openPdfModal=true");
    }
  }, [authSession, isAuthPending, router]);

  // Session & Quota Status
  const [sessionLoading, setSessionLoading] = useState(true);
  const [quotaStatus, setQuotaStatus] = useState<any | null>(null);

  const fetchSessionStatus = async () => {
    if (authSession?.user) {
      setSessionLoading(false);
      return;
    }
    try {
      const res = await authFetch(`${BACKEND_URL}/api/guest/session`);
      if (res.ok) {
        const data = await res.json();
        setQuotaStatus(data);
        if (data.token && !authSession?.user) {
          document.cookie = `ob_guest_token=${data.token}; path=/; max-age=86400; SameSite=Lax`;
          localStorage.setItem("ob_guest_token", data.token);
        }
      }
    } catch (e) {
      console.warn("Could not load guest session:", e);
    } finally {
      setSessionLoading(false);
    }
  };

  useEffect(() => {
    fetchSessionStatus();
  }, []);

  const isQuotaReached = quotaStatus && !quotaStatus.allowed;

  if (isAuthPending || authSession?.user) {
    return (
      <div className="ob-app min-h-dvh bg-ob-bg flex flex-col items-center justify-center text-ob-text-2 gap-3">
        <RotateCw className="w-6 h-6 animate-spin text-ob-accent" />
        <p className="text-xs font-mono">
          {authSession?.user ? "Redirecting to Dashboard PDF Workspace..." : "Verifying session..."}
        </p>
      </div>
    );
  }

  return (
    <div className="ob-app min-h-dvh bg-ob-bg text-ob-text flex flex-col selection:bg-ob-accent/30 selection:text-ob-accent">
      {/* Top Navigation */}
      <header className="h-16 border-b border-ob-line/80 bg-ob-bg/80 backdrop-blur-md px-4 sm:px-8 flex items-center justify-between sticky top-0 z-50">
        <div className="flex items-center gap-3">
          <Link href="/" className="flex items-center gap-2.5 hover:opacity-90 transition-opacity">
            <OverBranchLogo size="sm" colored showBeta />
          </Link>
        </div>

        <div className="flex items-center gap-3">
          <a
            href="https://github.com/abin-karukappallil/overbranch/issues"
            target="_blank"
            rel="noopener noreferrer"
            className="hidden sm:flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-ob-line bg-ob-card/60 hover:bg-ob-card text-[11px] text-ob-text-2 hover:text-ob-warn font-mono transition-colors"
            title="OverBranch is in active Beta — Report any bugs on GitHub Issues"
          >
            <span>Report a bug</span>
          </a>
          <Link
            href="/login"
            className="text-xs font-mono text-ob-text-2 hover:text-ob-text transition-colors px-3 py-1.5 rounded-lg"
          >
            Sign In
          </Link>
          <Link
            href="/register"
            className="text-xs font-mono font-bold bg-ob-accent hover:bg-ob-accent-hover text-ob-on-accent px-4 py-2 rounded-xl shadow-sm shadow-ob-accent/20 border border-ob-accent transition-all flex items-center gap-1.5"
          >
            <span>Create Account</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </Link>
        </div>
      </header>

      {/* Main Content Area */}
      <main className="flex-1 max-w-4xl w-full mx-auto px-4 sm:px-6 py-8 sm:py-12 flex flex-col">
        <div className="mb-7">
          <h1 className="font-ob-title text-4xl sm:text-5xl tracking-tight">PDF to LaTeX</h1>
          <p className="mt-2 text-sm text-ob-text-2">
            Turn your PDF into an editable project, then compare the compiled pages with the original.
          </p>
        </div>

        {/* Existing Active Project Banner */}
        {quotaStatus?.active_project && (
          <div className="mb-6 p-4 rounded-2xl bg-ob-card/90 border border-ob-accent/30 shadow-lg flex flex-col sm:flex-row items-center justify-between gap-4">
            <div className="flex items-center gap-3 text-left">
              <div className="p-2.5 rounded-xl bg-ob-accent/15 border border-ob-accent/30 text-ob-accent">
                <FileText className="w-5 h-5" />
              </div>
              <div>
                <div className="text-xs font-mono text-ob-accent uppercase font-bold tracking-wider">
                  Active Guest Project Found
                </div>
                <div className="text-sm font-archivo font-bold text-ob-text">
                  {quotaStatus.active_project.name}
                </div>
                <div className="text-[11px] text-ob-text-2 font-mono">
                  Expires in ~{Math.ceil(quotaStatus.active_project.seconds_remaining / 3600)}h
                </div>
              </div>
            </div>

            <Link
              href={`/editor/${quotaStatus.active_project.project_id}`}
              className="w-full sm:w-auto px-4 py-2 bg-ob-accent hover:bg-ob-accent-hover text-ob-on-accent font-mono font-bold text-xs rounded-xl shadow-sm shadow-ob-accent/20 border border-ob-accent transition-all flex items-center justify-center gap-2"
            >
              <span>Resume in Editor</span>
              <ExternalLink className="w-3.5 h-3.5" />
            </Link>
          </div>
        )}

        {/* Quota Exhausted Card */}
        {isQuotaReached ? (
          <div className="p-6 sm:p-8 rounded-xl border border-amber-500/30 bg-ob-card/90 shadow-sm text-center space-y-5">
            <div className="w-14 h-14 mx-auto rounded-2xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-ob-warn">
              <Clock className="w-7 h-7" />
            </div>

            <div className="space-y-2 max-w-md mx-auto">
              <h3 className="text-xl font-archivo font-black uppercase text-ob-text">
                Daily Guest Limit Reached
              </h3>
              <p className="text-xs text-ob-text-2 leading-relaxed font-sans">
                {quotaStatus?.reason || "Guest conversions are capped at 1 document per 24 hours per device to maintain GPU availability."}
              </p>
            </div>

            <div className="pt-2 flex flex-col sm:flex-row items-center justify-center gap-3">
              <Link
                href="/register"
                className="w-full sm:w-auto px-6 py-3 rounded-xl bg-ob-accent hover:bg-ob-accent-hover text-ob-on-accent font-mono font-bold text-xs uppercase tracking-wider shadow-sm shadow-ob-accent/20 border border-ob-accent transition-all flex items-center justify-center gap-2"
              >
                <span>Create Free Account for Unlimited Access</span>
                <ArrowRight className="w-4 h-4" />
              </Link>
              <Link
                href="/login"
                className="w-full sm:w-auto px-5 py-3 rounded-xl bg-ob-raised hover:bg-ob-line text-ob-text font-mono text-xs border border-ob-line transition-colors"
              >
                Sign In
              </Link>
            </div>
          </div>
        ) : (
          /* Conversion panel (shared with the dashboard and editor importer) */
          <ImportPdfDialog
            inline
            open
            onOpenChange={() => {
              if (importedProjectId.current) router.push(`/editor/${importedProjectId.current}`);
            }}
            onCompleted={({ projectId }) => {
              // Quota is not re-fetched here so the report stays visible until the user opens the editor
              importedProjectId.current = projectId;
            }}
          />
        )}

      </main>
    </div>
  );
}

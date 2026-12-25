"use client";

import { useRef } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DEVICE_RAM_OPTIONS } from "@/lib/browser-tex/client";
import type { useBrowserTex } from "./useBrowserTex";

const sizeLabel = (bytes: number) => bytes >= 1024 ** 3
  ? `${(bytes / 1024 ** 3).toFixed(1)} GiB`
  : `${Math.ceil(bytes / 1024 ** 2)} MiB`;

function PackageProgress({ message }: { message: string }) {
  const percent = message.match(/(\d+)%$/)?.[1];
  return (
    <div className="space-y-2 text-xs">
      <p role="status" className="tabular-nums">{message}</p>
      <progress aria-label="TeX package preparation" max={100} value={percent === undefined ? undefined : Number(percent)}
        className="block h-2 w-full overflow-hidden rounded-full accent-ob-accent" />
      <p className="leading-relaxed text-ob-muted">
        The first download may take a few minutes. This browser saves packages and fonts for all your projects.
        If you cancel, the next compile resumes setup.
      </p>
    </div>
  );
}

export function BrowserTexSettings({ compiler }: { compiler: ReturnType<typeof useBrowserTex> }) {
  const fileInput = useRef<HTMLInputElement>(null);
  const { profile, packageProgress, setupError } = compiler;
  const progress = packageProgress || compiler.progress;
  const image = compiler.images.find((item) => item.profile === profile);
  const available = !!image && !progress;
  const downloaded = compiler.downloaded[profile];
  const hasFull = compiler.images.some((item) => item.profile === "full");

  return (
    <>
    {packageProgress && !compiler.open && (
      <aside aria-label="Preparing browser TeX"
        className="fixed bottom-4 right-4 z-50 w-[min(26rem,calc(100vw-2rem))] space-y-3 rounded-lg border border-ob-line bg-ob-card p-4 text-ob-text shadow-xl">
        <div className="flex items-center justify-between gap-2 text-sm">
          <strong>Browser TeX setup · {profile === "core" ? "Core" : "Full"}</strong>
          <Button size="sm" variant="ghost" onClick={compiler.cancel}>Cancel</Button>
        </div>
        <PackageProgress message={packageProgress} />
      </aside>
    )}
    <Dialog open={compiler.open} onOpenChange={compiler.setOpen}>
      <DialogContent className="border-ob-line bg-ob-card text-ob-text">
        <DialogHeader>
          <DialogTitle>Browser TeX environment</DialogTitle>
          <DialogDescription>
            {hasFull
              ? "Core covers common projects. Full includes the complete TeX Live package set."
              : "Core includes common TeX Live packages and all three engines."}
          </DialogDescription>
        </DialogHeader>
        <fieldset className="space-y-2" disabled={!!progress}>
          <legend className="sr-only">TeX environment</legend>
          {compiler.images.map(({ profile: name, size, sha256 }) => (
            <label key={name} className="flex items-center gap-3 rounded-md border border-ob-line p-3">
              <input
                type="radio"
                name="browser-tex-profile"
                checked={profile === name}
                onChange={() => compiler.choose(compiler.target, name)}
              />
              <span className="text-sm font-medium">{name === "core" ? "Core" : "Full"}</span>
              <span className="ml-auto text-xs text-ob-muted">
                {sizeLabel(size)} · {sha256.slice(0, 8)}{compiler.downloaded[name] ? " · Downloaded" : ""}
              </span>
            </label>
          ))}
        </fieldset>
        <label className="flex flex-wrap items-center justify-between gap-2 text-sm">
          Device RAM
          <select className="rounded-md border border-ob-line bg-ob-card px-2 py-1" disabled={!!progress}
            value={compiler.deviceRam} onChange={(event) => {
              compiler.chooseDeviceRam(DEVICE_RAM_OPTIONS.find((option) => String(option) === event.target.value) ?? 0);
            }}>
            <option value={0}>Automatic (browser estimate)</option>
            {DEVICE_RAM_OPTIONS.map((ram) => <option key={ram} value={ram}>{ram} GiB</option>)}
          </select>
        </label>
        {setupError && <p role="alert" className="text-sm text-red-500">{setupError}</p>}
        {packageProgress || progress.startsWith("Preparing packages and fonts")
          ? <PackageProgress message={progress} />
          : progress && <p role="status" className="text-sm text-ob-muted">{progress}</p>}
        <p className="text-xs text-ob-muted">
          Packages and fonts are shared across projects in this browser. Prepare offline also saves this project’s files.
          Removing the cache affects all projects using this environment.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button disabled={!available} onClick={() => void compiler.manage("prepare")}>Prepare offline</Button>
          <Button variant="outline" disabled={!available} onClick={() => fileInput.current?.click()}>Import</Button>
          <Button variant="outline" disabled={!available || !downloaded} onClick={() => void compiler.manage("export")}>
            Export
          </Button>
          <Button variant="outline" disabled={!available} onClick={() => void compiler.manage("remove")}>Remove cache</Button>
          {progress && <Button variant="outline" onClick={compiler.cancel}>Cancel</Button>}
        </div>
        <input
          ref={fileInput}
          type="file"
          accept=".erofs"
          className="hidden"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) void compiler.manage("import", file);
          }}
        />
      </DialogContent>
    </Dialog>
    </>
  );
}

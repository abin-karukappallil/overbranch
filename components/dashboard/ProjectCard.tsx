"use client";

import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/trpc/client";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { PaperSheet } from "./PaperSheet";

type Project = {
  id: string;
  name: string;
  isOwner: boolean;
  template: string;
  description: string;
  role: string;
};

export function useProjectSelection(projects: Project[]) {
  const utils = trpc.useUtils();
  const [ids, setIds] = useState<string[]>([]);
  const [targets, setTargets] = useState<Project[]>([]);
  const owned = projects.filter((p) => p.isOwner);
  const selected = owned.filter((p) => ids.includes(p.id));
  const all = selected.length === owned.length;
  const clear = () => setIds([]);
  const remove = trpc.projects.deleteProjects.useMutation({
    onSuccess: ({ count }) => {
      toast.success(count === 1 ? "Project deleted" : `${count} projects deleted`);
      clear();
      setTargets([]);
    },
    onError: (error) => {
      toast.error(error.message || "Could not delete projects");
      setTargets([]);
    },
    onSettled: () => utils.projects.invalidate(),
  });

  function toggle(id: string) {
    setIds((prev) => prev.includes(id) ? prev.filter((key) => key !== id) : [...prev, id]);
  }

  const label = targets.length === 1 ? "Delete project" : `Delete ${targets.length} projects`;
  const controls = (
    <>
      {selected.length > 0 && createPortal(
        <div role="toolbar" aria-label="Selected projects"
          className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-40 flex max-w-[calc(100%-1rem)] -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-xl border border-ob-line bg-ob-card p-2 text-ob-text shadow-xl sm:gap-3 md:ml-8">
          <span className="pl-1 text-xs font-medium tabular-nums">{selected.length} selected</span>
          <Button variant="ob-quiet" size="sm" onClick={() => all ? clear() : setIds(owned.map((p) => p.id))}>
            {all ? "Deselect all" : "Select all"}
          </Button>
          <Button variant="ob-danger" size="sm" onClick={() => setTargets(selected)}>
            <Trash2 className="hidden size-4 sm:block" /> Delete
          </Button>
          <Button variant="ob-quiet" size="icon" aria-label="Clear selection" onClick={clear}>
            <X className="size-4" />
          </Button>
        </div>, document.body
      )}
      <Dialog open={targets.length > 0} onOpenChange={(open) => {
        if (!open && !remove.isPending) setTargets([]);
      }}>
        <DialogContent showCloseButton={false}
          className="flex max-h-[calc(100dvh-2rem)] flex-col gap-4 overflow-hidden rounded-xl border-ob-line bg-ob-card p-4 text-ob-text sm:max-w-md sm:p-6">
          <DialogTitle className="shrink-0 text-base font-medium">{label}?</DialogTitle>
          <div className="min-h-0 overflow-y-auto overscroll-contain text-sm">
            <DialogDescription className="text-ob-text-2">
              All files, document history and co-author access will be permanently removed. This cannot be undone.
            </DialogDescription>
            <ul className="mt-3 divide-y divide-ob-line rounded-lg border border-ob-line bg-ob-raised px-3">
              {targets.map((p) => <li className="py-2 [overflow-wrap:anywhere]" key={p.id}>{p.name}</li>)}
            </ul>
          </div>
          <div className="flex shrink-0 justify-end gap-2">
            <Button variant="ob-quiet" size="sm" disabled={remove.isPending} onClick={() => setTargets([])}>Cancel</Button>
            <Button variant="ob-danger" size="sm" disabled={remove.isPending || !targets.length}
              onClick={() => remove.mutate({ projectIds: targets.map((p) => p.id) })}>
              {remove.isPending ? "Deleting…" : label}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
  return { ids, toggle, clear, controls, selecting: selected.length > 0, confirm: (p: Project) => setTargets([p]) };
}

export function ProjectCard({ project, children, selection }: {
  project: Project;
  children: ReactNode;
  selection?: ReturnType<typeof useProjectSelection>;
}) {
  const selectable = project.isOwner && selection;
  const checked = selectable && selection.ids.includes(project.id);
  const hasTemplate = project.template && project.template !== "None";
  return (
    <article className={`group relative flex flex-row overflow-hidden rounded-xl border border-ob-line bg-ob-card transition-colors hover:border-ob-text/15 sm:flex-col ${checked ? "ring-2 ring-ob-accent" : ""}`}>
      {selectable && (
        <label className={`absolute top-0 left-0 z-20 flex cursor-pointer items-start p-2.5 ${selection.selecting ? "inset-0" : ""}`}>
          <input type="checkbox" aria-label={`Select ${project.name}`} checked={!!checked}
            onChange={() => selection.toggle(project.id)}
            className="size-4 cursor-pointer accent-ob-accent" />
        </label>
      )}
      {/* A full document navigation applies the editor's isolation headers on entry. */}
      {!(selectable && selection.selecting) && <a
        href={`/editor/${encodeURIComponent(project.id)}`}
        aria-label={`Open ${project.name}`}
        title={project.name}
        className="absolute inset-0 z-[1] rounded-xl focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-current"
      />}
      <div className="flex w-28 shrink-0 items-center justify-center border-r border-ob-line bg-ob-deep py-3 sm:h-48 sm:w-auto sm:border-r-0 sm:border-b sm:py-0">
        <PaperSheet
          projectId={project.id}
          template={project.template}
          seed={project.id}
          size="responsive"
          className="sm:group-hover:-translate-y-0.5"
        />
      </div>
      <div className="flex min-w-0 flex-1 flex-col p-4">
        <h3 className="line-clamp-2 text-[15px] leading-[22px] font-medium text-ob-text">
          {project.name}
        </h3>
        {project.description && (
          <p className="mt-1 line-clamp-2 text-[13px] leading-5 text-ob-text-2">{project.description}</p>
        )}
        <div className="mt-auto flex items-center justify-between gap-2 pt-2">
          <span className="min-w-0 truncate font-mono text-xs text-ob-muted">
            {hasTemplate ? `${project.template} · ` : ""}
            {project.role}
          </span>
          <div className="relative z-10 -mr-2 flex min-h-8 shrink-0 items-center">{selectable && selection.selecting ? null : children}</div>
        </div>
      </div>
    </article>
  );
}

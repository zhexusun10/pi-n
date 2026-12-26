import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReadLocalStatus } from "./useRepositoryStatus";
import { localizeError } from "../i18n";
import { readLocalChangeCount, type LocalCount } from "../services/localChanges";
import { startVisibilityPolling } from "../services/visibilityPolling";
import { branchSnapshot, observeWorkspaceBranch, type BranchSnapshot, type BranchSyncOperation } from "../services/workspaceBranch";
import type { GitBranchStatus } from "../types";

export type { BranchSyncOperation };

export interface WorkspaceBranchState {
  /** Undefined while loading; null for a checkout with no Git status. */
  status: GitBranchStatus | null | undefined;
  busy: BranchSyncOperation | null;
  fetching: boolean;
  error: string;
  refreshLocal: () => void;
  refreshForPreview: () => void;
  sync: (operation: BranchSyncOperation) => Promise<{ status: GitBranchStatus | null } | null>;
}

/** The active card owns the visibility timer. Its preview wakes the same
 * session instead of running a second copy of the checkout poll. */
export function useWorkspaceBranchStatus(repository: string | null, read: ReadLocalStatus): WorkspaceBranchState {
  const active = useRef<ReturnType<typeof observeWorkspaceBranch> | null>(null);
  const [view, setView] = useState<BranchSnapshot>();
  useLayoutEffect(() => {
    if (!repository) return;
    const session = observeWorkspaceBranch(repository, setView, { read, wake: () => polling.wake() });
    active.current = session;
    setView(session.snapshot());
    const onVisible = () => { if (!document.hidden) session.refresh("restore"); };
    document.addEventListener("visibilitychange", onVisible);
    const polling = startVisibilityPolling(session.poll);
    window.addEventListener("focus", polling.wake);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", polling.wake);
      polling();
      session.close();
      active.current = null;
    };
  }, [repository, read]);

  const refreshLocal = useCallback(() => active.current?.refresh("local"), []);
  const refreshForPreview = useCallback(() => active.current?.refresh("preview"), []);
  const sync = useCallback((operation: BranchSyncOperation) =>
    active.current?.repository === repository ? active.current.sync(operation) : Promise.resolve(null), [repository]);
  const current = repository && (view?.repository === repository ? view : branchSnapshot(repository));
  if (!current) return { status: null, busy: null, fetching: false, error: "", refreshLocal, refreshForPreview, sync };
  const { status, phase, error } = current;
  return {
    status, busy: phase === "fetch" ? "refresh" : phase, fetching: phase === "fetch",
    error: error === null ? "" : localizeError(error), refreshLocal, refreshForPreview, sync,
  };
}

/** Inactive cards have no timer. The count is always a fresh, independent
 * worktree scan and never comes from the first-page cache. */
export function useWorkspacePreview(repository: string, active: WorkspaceBranchState | null) {
  const refreshActive = active?.refreshForPreview;
  const [preview, setPreview] = useState(() => branchSnapshot(repository));
  useEffect(() => {
    if (refreshActive) return refreshActive();
    const session = observeWorkspaceBranch(repository, setPreview);
    setPreview(session.snapshot());
    void session.poll();
    return session.close;
  }, [refreshActive, repository]);

  const [count, setCount] = useState<LocalCount | undefined>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    readLocalChangeCount(repository, controller.signal).then(next => {
      if (controller.signal.aborted) return;
      setCount(next);
      setFailed(false);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [repository]);

  return {
    count, failed, status: active ? active.status : preview.status,
    fetching: active?.fetching ?? preview.phase === "fetch",
  };
}

/** Compact "↑1 2↓" ahead/behind summary; empty when in sync or unknown. */
export function branchAheadBehind(status: Pick<GitBranchStatus, "ahead" | "behind">): string {
  return [status.ahead && `↑${status.ahead}`, status.behind && `${status.behind}↓`].filter(Boolean).join(" ");
}

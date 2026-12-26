import { useCallback, useEffect, useRef, useState } from "react";
import type { ReadLocalStatus } from "./useRepositoryStatus";
import { useStableCallback } from "./useStableCallback";
import { localizeError } from "../i18n";
import { repositoryApi } from "../services/backend/repositories";
import { cachedLocalChanges, cacheLocalBranch, fetchBranchUpstream } from "../services/localChanges";
import { startVisibilityPolling } from "../services/visibilityPolling";
import type { GitBranchStatus } from "../types";

export type BranchSyncOperation = "refresh" | "pull";

export interface WorkspaceBranchState {
  /** Undefined while loading; null for a checkout with no Git status. */
  status: GitBranchStatus | null | undefined;
  busy: BranchSyncOperation | null;
  fetching: boolean;
  error: string;
  /** Refreshes local refs without fetching from a remote. */
  refreshLocal: () => void;
  /** Wake the local poll and check the upstream if stale. */
  refreshForPreview: () => void;
  /** Resolves with the new status, or null when the operation failed or was superseded. */
  sync: (operation: BranchSyncOperation) => Promise<{ status: GitBranchStatus | null } | null>;
}

const POLL_INTERVAL_MS = 2_000;
const IDLE_INTERVAL_MS = 5_000;
type RefreshTrigger = "open" | "restore" | "preview";

function sameStatus(a: GitBranchStatus | null, b: GitBranchStatus | null): boolean {
  return a === b || (!!a && !!b && a.branch === b.branch && a.commit === b.commit &&
    a.upstream === b.upstream && a.ahead === b.ahead && a.behind === b.behind && a.defaultBranch === b.defaultBranch);
}

/** One serial poll owns binding and local branch status. Pass null to stay idle. */
export function useWorkspaceBranchStatus(repository: string | null, readLocalStatus: ReadLocalStatus): WorkspaceBranchState {
  const [entry, setEntry] = useState<{ repository: string; status: GitBranchStatus | null }>();
  // Never expose another workspace's status while this one is still loading.
  const status = repository === null ? null
    : entry?.repository === repository ? entry.status : cachedLocalChanges(repository)?.branch;
  const setStatus = useCallback((next: GitBranchStatus | null) => {
    if (!repository) return;
    cacheLocalBranch(repository, next);
    setEntry(previous => previous?.repository === repository && sameStatus(previous.status, next)
      ? previous : { repository, status: next });
  }, [repository]);
  const [phase, setPhase] = useState<BranchSyncOperation | "fetch" | null>(null);
  const [error, setError] = useState("");
  const wake = useRef<(trigger?: RefreshTrigger) => void>(undefined);
  const refreshLocal = useCallback(() => {
    setError("");
    wake.current?.();
  }, []);
  const action = useRef<AbortController | null>(null);
  const revision = useRef(0);

  const refreshForPreview = useCallback(() => {
    if (!action.current) wake.current?.("preview");
  }, []);
  const sync = useCallback(async (operation: BranchSyncOperation, background?: { trigger: RefreshTrigger; local: GitBranchStatus }) => {
    if (!repository || action.current) return null;
    setError("");
    const controller = new AbortController();
    action.current = controller;
    revision.current++;
    setPhase(operation);
    try {
      let target = background?.local ?? status ?? null;
      if (operation === "refresh" && !background) {
        // Publish the local state before waiting on the remote. Fetch only the
        // upstream of the branch that is currently checked out.
        target = await readLocalStatus(repository, controller.signal);
        if (controller.signal.aborted) return null;
        setStatus(target);
      }
      if (!target?.branch || !target.upstream) return operation === "refresh" ? { status: target } : null;
      const mode = !background || background.trigger === "restore" ? "force" : "if-stale";
      const next = operation === "refresh"
        ? await fetchBranchUpstream(repository, target, mode, () => setPhase("fetch"))
        : await repositoryApi.syncWorkspaceBranch(repository, target.branch, target.upstream, "pull", controller.signal);
      if (controller.signal.aborted) return null;
      setStatus(next);
      return { status: next };
    } catch (cause) {
      if (controller.signal.aborted) return null;
      if (!background) setError(localizeError(cause));
      wake.current?.();
      return null;
    } finally {
      if (!controller.signal.aborted) {
        action.current = null;
        setPhase(null);
      }
    }
  }, [repository, status, setStatus, readLocalStatus]);

  // Only an activation, restore or preview can request a background fetch.
  const refreshInBackground = useStableCallback((trigger: RefreshTrigger, local: GitBranchStatus) =>
    sync("refresh", { trigger, local }));
  useEffect(() => {
    setPhase(null);
    setError("");
    if (!repository) return;
    const controller = new AbortController();
    let refreshPending: RefreshTrigger | null = "open";
    let lastLocal: GitBranchStatus | null | undefined;
    const onVisibilityChange = () => {
      if (!document.hidden && !action.current) refreshPending = "restore";
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    const polling = startVisibilityPolling(async () => {
      const since = revision.current;
      // A hover during a poll must use the next read, not the pre-hover refs.
      const trigger = refreshPending;
      // A remote fetch/pull can wait for the repository lock or the network.
      // Keep checking the binding, without replacing the action's branch state.
      const syncing = !!action.current;
      try {
        const next = await readLocalStatus(repository, controller.signal, !syncing);
        if (syncing) return IDLE_INTERVAL_MS;
        if (controller.signal.aborted || since !== revision.current) return POLL_INTERVAL_MS;
        const unchanged = lastLocal !== undefined && sameStatus(lastLocal, next);
        lastLocal = next;
        setStatus(next);
        if (trigger && trigger === refreshPending) {
          refreshPending = null;
          if (next?.branch && next.upstream) void refreshInBackground(trigger, next);
        }
        return unchanged ? IDLE_INTERVAL_MS : POLL_INTERVAL_MS;
      } catch {
        if (!controller.signal.aborted && since === revision.current && cachedLocalChanges(repository)?.branch === undefined) {
          setEntry(previous => previous?.repository === repository ? previous : { repository, status: null });
        }
        return IDLE_INTERVAL_MS;
      }
    });
    wake.current = trigger => {
      if (trigger) refreshPending ??= trigger;
      polling.wake();
    };
    window.addEventListener("focus", polling.wake);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", polling.wake);
      controller.abort();
      action.current?.abort();
      action.current = null;
      polling();
      wake.current = undefined;
    };
  }, [repository, setStatus, refreshInBackground, readLocalStatus]);

  const busy = phase === "fetch" ? "refresh" : phase;
  return { status, busy, fetching: phase === "fetch", error, refreshLocal, refreshForPreview, sync };
}

/** Compact "↑1 2↓" ahead/behind summary; empty when in sync or unknown. */
export function branchAheadBehind(status: Pick<GitBranchStatus, "ahead" | "behind">): string {
  return [status.ahead && `↑${status.ahead}`, status.behind && `${status.behind}↓`].filter(Boolean).join(" ");
}

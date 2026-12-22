import { t } from "../i18n";
import type { ProjectItem, Snapshot } from "../types";
import { RunNotFoundError } from "./apiErrors";
import type { NavigationRead } from "./runQueries";
import type { RunSnapshotStore } from "./runSnapshotStore";
import { snapshotBelongsToWorkspace } from "./workspaceConversations";

interface OpenRun {
  repository: string;
  /** Only a notification may follow the snapshot into another configured project. */
  findProject?: (repository: string) => ProjectItem | undefined;
  stillRelevant?: () => boolean;
  onSelect: (snapshot: Snapshot, switchedRun: boolean, project?: ProjectItem) => void;
  onForeignOwner?: (runId: string, repository: string) => void;
  onMissing?: (runId: string) => void;
  onError?: (message: string) => void;
}

/** Owns the single read allowed to navigate, not the lifetime of the Run.
 * Superseding a read never stops its Planner or invalidates durable poll data. */
export function createRunNavigation(store: RunSnapshotStore,
  read: (id: string, signal: AbortSignal) => Promise<Snapshot | NavigationRead>, pendingChanged: (id: string | null) => void) {
  const generation = { current: 0 };
  let pending: { id: string; controller: AbortController } | null = null;
  const cancel = (id?: string) => {
    if (!pending || (id !== undefined && pending.id !== id)) return;
    pending.controller.abort();
    pending = null;
    pendingChanged(null);
  };
  const open = async (id: string, options: OpenRun) => {
    if (!id || store.isDeleted(id)) return;
    pending?.controller.abort();
    const request = pending = { id, controller: new AbortController() };
    pendingChanged(id);
    const current = () => pending === request && !store.isDeleted(id) && (options.stillRelevant?.() ?? true);
    try {
      // A newer poll may have left the bounded cache before this read returns.
      // Refetch once rather than selecting stale content or silently staying put.
      for (let attempt = 0; attempt < 2; attempt++) {
        const since = store.capture();
        let result: Snapshot | NavigationRead;
        try { result = await read(id, request.controller.signal); }
        catch (error) {
          if (!current()) return;
          if (error instanceof RunNotFoundError && error.runId === id) options.onMissing?.(id);
          else options.onError?.(error instanceof Error ? error.message : typeof error === "string" ? error : JSON.stringify(error));
          return;
        }
        if (!current()) return;
        const fresh = "snapshot" in result ? result.snapshot : result;
        const owner = fresh.config?.repository;
        const project = owner && !snapshotBelongsToWorkspace(fresh, options.repository) ? options.findProject?.(owner) : undefined;
        const destination = project?.path ?? options.repository;
        if (!snapshotBelongsToWorkspace(fresh, destination)) {
          if (owner) options.onForeignOwner?.(id, owner);
          options.onError?.(t("此对话不属于当前工作区，请在对应工作区中打开。"));
          return;
        }
        const switched = store.getView().runId !== id;
        const snapshot = store.selectRead(result, since, candidate => snapshotBelongsToWorkspace(candidate, destination));
        if (snapshot) { options.onSelect(snapshot, switched, project); return; }
        if (!current()) return;
      }
      options.onError?.(t("无法读取对话的最新状态，请重试。"));
    } finally {
      // An obsolete read cannot unlock the composer for the next destination.
      if (pending === request) { pending = null; pendingChanged(null); }
    }
  };
  // A view change also retires foreground action/UI callbacks. Replacing only
  // a metadata read of the same view must not invalidate those operations.
  const leave = () => { generation.current++; cancel(); };
  return { open, cancel, leave, generation, get pendingId() { return pending?.id ?? null; } };
}

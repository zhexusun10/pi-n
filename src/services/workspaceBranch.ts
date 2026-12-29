import type { GitBranchStatus } from "../types";
import { connectionApi } from "./backend/connection";
import { repositoryApi } from "./backend/repositories";
import { cachedLocalChanges, cacheLocalBranch } from "./localChanges";
import { awaitWithSignal, combineAbortSignals, throwIfAborted } from "./requestTimeout";
import { checkoutLifetime, fetchBranchUpstream, sameUpstream } from "./workspaceGit";

export type BranchSyncOperation = "refresh" | "pull";
type Status = GitBranchStatus | null;
type ReadLocal = (path: string, signal: AbortSignal, includeBranch?: boolean) => Promise<Status>;
type FetchMode = "force" | "if-stale";
type Trigger = "local" | "preview" | "restore";
type Intent = { mode: FetchMode | null };
type Action = { controller: AbortController; fetching?: GitBranchStatus };
export interface BranchSnapshot {
  repository: string;
  status: Status | undefined;
  phase: BranchSyncOperation | "fetch" | null;
  error: unknown;
}

const POLL_MS = 2_000;
const IDLE_MS = 5_000;

export function branchSnapshot(repository: string): BranchSnapshot {
  return { repository, status: cachedLocalChanges(repository)?.branch, phase: null, error: null };
}

function sameStatus(a: Status | undefined, b: Status | undefined) {
  return a === b || (!!a && !!b && sameUpstream(a, b) && a.commit === b.commit &&
    a.ahead === b.ahead && a.behind === b.behind && a.defaultBranch === b.defaultBranch);
}

const readPreview: ReadLocal = async (path, signal) =>
  (await repositoryApi.repositoryStatus(path, signal, true)).branchStatus ?? null;

/** One active sidebar or one transient preview owns these observations.
 * The caller schedules polls. A preview without a scheduler reads once,
 * resampling only if a shared fetch no longer describes its checkout. */
export function observeWorkspaceBranch(
  repository: string,
  publish: (snapshot: BranchSnapshot) => void,
  scheduler?: { read: ReadLocal; wake: () => void },
) {
  const owner = checkoutLifetime(repository);
  const read = scheduler?.read ?? readPreview;
  let view = branchSnapshot(repository);
  let lastLocal: Status | undefined;
  let action: Action | undefined;
  let sample: AbortController | undefined;
  let intent: Intent | undefined = { mode: "if-stale" };

  function update(patch: Partial<BranchSnapshot>) {
    if (owner.signal.aborted) return;
    const next = { ...view, ...patch };
    if (patch.status !== undefined) cacheLocalBranch(repository, patch.status);
    if (sameStatus(view.status, next.status) && view.phase === next.phase && view.error === next.error) return;
    view = next;
    publish(view);
  }

  function request() {
    const controller = new AbortController();
    const signal = connectionApi.untilBackendChange(combineAbortSignals(controller.signal, owner.signal));
    return { controller, signal };
  }

  function refresh(trigger: Trigger) {
    if (owner.signal.aborted || (action && (!action.fetching || trigger === "restore"))) return;
    if (trigger === "local") update({ error: null });
    // An intent is an identity. Two consecutive hovers cannot consume each
    // other's pre-hover read, even if both request the same freshness.
    intent = { mode: trigger === "restore" ? "force" : intent?.mode ?? (trigger === "preview" ? "if-stale" : null) };
    scheduler?.wake();
  }

  async function run(operation: BranchSyncOperation, background?: { mode: FetchMode; local: GitBranchStatus }) {
    if (owner.signal.aborted || action) return null;
    const { controller, signal } = request();
    const current: Action = { controller };
    action = current;
    if (!background) {
      intent = undefined;
      sample?.abort();
      update({ phase: operation, error: null });
    }
    let resample = false;
    try {
      let target = background?.local ?? view.status ?? null;
      if (operation === "refresh" && !background) {
        target = await awaitWithSignal(read(repository, signal), signal);
        throwIfAborted(signal);
        update({ status: target });
      }
      if (!target?.branch || !target.upstream) return operation === "refresh" ? { status: target } : null;
      const next = await awaitWithSignal(operation === "pull"
        ? repositoryApi.syncWorkspaceBranch(repository, target.branch, target.upstream, "pull", signal)
        : fetchBranchUpstream(repository, target, background?.mode ?? "force", () => {
          current.fetching = target;
          update({ phase: "fetch" });
        }, () => current.fetching), signal);
      throwIfAborted(signal);
      // A preview may already be reading newer refs when the network replies.
      if (intent) return null;
      if (next === undefined && scheduler) {
        resample = true;
        return null;
      }
      const status = next === undefined ? await awaitWithSignal(read(repository, signal), signal) : next;
      throwIfAborted(signal);
      update({ status });
      return { status };
    } catch (cause) {
      if (!signal.aborted) {
        if (!background) update({ error: cause });
        resample = true;
      }
      return null;
    } finally {
      if (action === current) {
        action = undefined;
        update({ phase: null });
        if (resample && !owner.signal.aborted) scheduler?.wake();
      }
      controller.abort();
    }
  }

  async function poll(): Promise<number | null> {
    if (owner.signal.aborted) return null;
    const { controller, signal } = request();
    sample?.abort();
    sample = controller;
    const observed = intent;
    const active = action;
    // While a pull owns the worktree, only verify its binding. An explicit
    // hover during a fetch still gets a fresh local branch and commit.
    const readRefs = !active || (!!observed && !!active.fetching);
    try {
      const next = await awaitWithSignal(read(repository, signal, readRefs), signal);
      throwIfAborted(signal);
      if (!readRefs) return IDLE_MS;
      if (active !== action || observed !== intent) return 0;
      const unchanged = sameStatus(lastLocal, next);
      lastLocal = next;
      update({ status: next });
      if (observed) {
        intent = undefined;
        if (active?.fetching) {
          if (next && sameUpstream(active.fetching, next)) {
            active.fetching = next;
            return IDLE_MS;
          }
          // Detach this subscriber only. Other views can still use the fetch.
          action = undefined;
          active.controller.abort();
          update({ phase: null });
        }
        if (observed.mode && next?.branch && next.upstream) {
          void run("refresh", { mode: observed.mode, local: next });
        }
      }
      return unchanged ? IDLE_MS : POLL_MS;
    } catch {
      if (!signal.aborted && observed === intent && view.status === undefined) {
        // Clear this skeleton without caching a transient failure as a non-Git checkout.
        view = { ...view, status: null };
        publish(view);
      }
      return owner.signal.aborted ? null : IDLE_MS;
    } finally {
      if (sample === controller) sample = undefined;
      controller.abort();
    }
  }

  return {
    repository, poll, refresh,
    snapshot: () => view,
    sync: (operation: BranchSyncOperation) => run(operation),
    close: () => owner.abort(),
  };
}

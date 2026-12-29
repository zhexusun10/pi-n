import type { GitBranchStatus } from "../types";
import { connectionApi } from "./backend/connection";
import { repositoryApi } from "./backend/repositories";
import { awaitWithSignal, throwIfAborted } from "./requestTimeout";
import { workspaceKey } from "./workspaceConversations";

// Views and worktree scans belong to the checkout. Evicting a cached list
// doesn't remove the checkout or cancel a preview's shared network work.
const owners = new Map<string, Set<AbortController>>();

export function checkoutLifetime(repository: string): AbortController {
  const key = workspaceKey(repository);
  const readers = owners.get(key) ?? new Set<AbortController>();
  owners.set(key, readers);
  const owner = new AbortController();
  readers.add(owner);
  owner.signal.addEventListener("abort", () => {
    readers.delete(owner);
    if (!readers.size && owners.get(key) === readers) owners.delete(key);
  }, { once: true });
  return owner;
}

const FETCH_TTL_MS = 5 * 60_000;
type Fetch = {
  workspace: string;
  controller: AbortController;
  signal: AbortSignal;
  result: number | Promise<GitBranchStatus | null>;
};
const upstreams = new Map<string, Fetch>();

export function forgetWorkspaceGit(repository: string) {
  const key = workspaceKey(repository);
  const active = owners.get(key);
  owners.delete(key);
  for (const owner of active ?? []) owner.abort();
  for (const [ref, entry] of upstreams) {
    if (entry.workspace !== key) continue;
    upstreams.delete(ref);
    entry.controller.abort();
  }
}

export function sameUpstream(left: GitBranchStatus, right: GitBranchStatus): boolean {
  return left.branch === right.branch && left.upstream === right.upstream;
}

/** Share only the network request. A subscriber can see a newer checkout
 * while waiting. Undefined requests a fresh read of the local refs. */
export async function fetchBranchUpstream(
  repository: string, local: GitBranchStatus, mode: "if-stale" | "force", onPending?: () => void,
  latestLocal?: () => GitBranchStatus | undefined,
): Promise<GitBranchStatus | undefined> {
  const { branch, upstream } = local;
  if (!branch || !upstream) return local;
  const now = performance.now();
  for (const [ref, { signal, result }] of upstreams) {
    if (signal.aborted || (typeof result === "number" && result <= now)) upstreams.delete(ref);
  }
  const workspace = workspaceKey(repository);
  const key = JSON.stringify([workspace, branch, upstream]);
  let entry = upstreams.get(key);
  if (mode === "if-stale" && typeof entry?.result === "number") return local;
  if (!entry || typeof entry.result === "number") {
    const controller = new AbortController();
    const signal = connectionApi.untilBackendChange(controller.signal);
    const task = awaitWithSignal(repositoryApi.syncWorkspaceBranch(repository, branch, upstream, "fetch", signal), signal);
    entry = { workspace, controller, signal, result: task };
    upstreams.set(key, entry);
    const settle = (next: GitBranchStatus | null) => {
      const current = upstreams.get(key);
      if (current?.result !== task) return;
      if (signal.aborted || !next || !sameUpstream(next, local)) upstreams.delete(key);
      else current.result = performance.now() + FETCH_TTL_MS;
    };
    void task.then(settle, () => settle(null));
  }
  const pending = entry.result;
  if (typeof pending === "number") return local;
  onPending?.();
  const next = await pending;
  throwIfAborted(entry.signal);
  const current = latestLocal?.() ?? local;
  return next && sameUpstream(next, current) && next.commit === current.commit ? next : undefined;
}

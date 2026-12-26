import type { FileChangeSummary, GitBranchStatus, LocalFileChanges } from "../types";
import { connectionApi } from "./backend/connection";
import { fileApi } from "./backend/files";
import { repositoryApi } from "./backend/repositories";
import { FILE_CHANGES_PAGE_SIZE } from "./fileChanges";
import { workspaceKey } from "./workspaceConversations";

export type LocalCount = number | { staged: number; unstaged: number } | null;
type Page = LocalFileChanges | null;
type Entry = {
  controller: AbortController;
  signal: AbortSignal;
  branch?: GitBranchStatus | null;
  page?: Page;
  pageReadSeq: number;
  fetchedAt: number;
  pending?: { limit: number; task: Promise<Page>; seq: number };
};

// Keep only first pages, never patches. A menu can unmount before the
// lazy Home pane mounts, so the checkout owns the shared read, not the menu.
const cache = new Map<string, Entry>();
let nextRead = 0;
const HANDOFF_MS = 1_000;
const FETCH_TTL_MS = 5 * 60_000;
const MAX_CACHED_CHECKOUTS = 8;

// A page eviction must not cancel a remote operation or reset the per-ref
// fetch window. Keep only in-flight requests and unexpired deadlines here.
const upstreamFetches = new Map<string, {
  workspace: string;
  controller: AbortController;
  signal: AbortSignal;
  result: number | Promise<GitBranchStatus | null>;
}>();

function dropPage(key: string) {
  cache.get(key)?.controller.abort();
  cache.delete(key);
}

export function forgetLocalChanges(repository: string) {
  const key = workspaceKey(repository);
  dropPage(key);
  for (const [ref, entry] of upstreamFetches) {
    if (entry.workspace !== key) continue;
    upstreamFetches.delete(ref);
    entry.controller.abort();
  }
}

function entryFor(repository: string) {
  const key = workspaceKey(repository);
  let entry = cache.get(key);
  if (!entry || entry.signal.aborted) {
    const controller = new AbortController();
    entry = {
      controller, signal: connectionApi.untilBackendChange(controller.signal),
      pageReadSeq: 0, fetchedAt: 0,
    };
  }
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > MAX_CACHED_CHECKOUTS) {
    // Prefer dropping branch-only entries so cached branch details for many
    // checkouts cannot evict the Local changes pane's first page or pending read.
    let victim: string | undefined;
    for (const candidateKey of cache.keys()) {
      if (candidateKey === key) continue;
      const candidate = cache.get(candidateKey)!;
      if (candidate.page === undefined && !candidate.pending) {
        victim = candidateKey;
        break;
      }
      victim ??= candidateKey;
    }
    if (victim !== undefined) dropPage(victim);
  }
  return entry;
}

export function cacheLocalBranch(repository: string, status: GitBranchStatus | null) {
  const entry = entryFor(repository);
  entry.branch = status;
}

export function cachedLocalChanges(repository: string): Readonly<Pick<Entry, "page" | "branch">> | undefined {
  const entry = cache.get(workspaceKey(repository));
  return entry && !entry.signal.aborted ? entry : undefined;
}

/** A preview can close or become the active workspace while Git is fetching.
 * Share that work per checkout, but always display the caller's fresh local refs
 * when the upstream was already checked recently. Undefined means that
 * the subscriber must resample local refs, never publish the remote reply. */
export async function fetchBranchUpstream(
  repository: string, local: GitBranchStatus, mode: "if-stale" | "force", onPending?: () => void,
  latestLocal?: () => GitBranchStatus | undefined,
): Promise<GitBranchStatus | undefined> {
  const { branch, upstream } = local;
  if (!branch || !upstream) return local;
  const now = performance.now();
  for (const [ref, { signal, result }] of upstreamFetches) {
    if (signal.aborted || (typeof result === "number" && result <= now)) upstreamFetches.delete(ref);
  }
  const workspace = workspaceKey(repository);
  const key = JSON.stringify([workspace, branch, upstream]);
  const cached = upstreamFetches.get(key)?.result;
  if (mode === "if-stale" && typeof cached === "number") return local;

  // Both new and shared fetches are pending; a fresh cache hit never is.
  onPending?.();
  const next = await (cached instanceof Promise ? cached : startFetch(repository, workspace, key, branch, upstream));
  // Only the network operation is shared. Each subscriber may have observed
  // a later commit, even on the same branch, before joining or while waiting.
  const current = latestLocal?.() ?? local;
  return next && next.branch === current.branch && next.upstream === current.upstream && next.commit === current.commit
    ? next : undefined;
}

async function startFetch(repository: string, workspace: string, key: string, branch: string, upstream: string) {
  const controller = new AbortController();
  const signal = connectionApi.untilBackendChange(controller.signal);
  const task = repositoryApi.syncWorkspaceBranch(repository, branch, upstream, "fetch", signal);
  upstreamFetches.set(key, { workspace, controller, signal, result: task });
  try {
    const next = await task;
    const entry = upstreamFetches.get(key);
    if (entry?.result === task && !signal.aborted && next?.branch === branch && next.upstream === upstream) {
      entry.result = performance.now() + FETCH_TTL_MS;
    }
    return next;
  } finally {
    if (upstreamFetches.get(key)?.result === task) upstreamFetches.delete(key);
  }
}

function countFiles(changes: Page): LocalCount {
  if (!changes) return null;
  if (changes.totalFiles !== undefined) return changes.totalFiles;
  const { staged, unstaged } = changes;
  if (!staged.totalFiles || !unstaged.totalFiles) return staged.totalFiles + unstaged.totalFiles;
  // Missing rows can overlap, so never infer a total from two partial lists.
  if (staged.files.length < staged.totalFiles || unstaged.files.length < unstaged.totalFiles) {
    return { staged: staged.totalFiles, unstaged: unstaged.totalFiles };
  }
  return new Set([...staged.files, ...unstaged.files].map(file => file.path)).size;
}

function sameCount(left: LocalCount, right: LocalCount) {
  if (left === right) return true;
  return !!left && !!right && typeof left === "object" && typeof right === "object" &&
    left.staged === right.staged && left.unstaged === right.unstaged;
}

function firstPage(group: FileChangeSummary) {
  return group.files.length <= FILE_CHANGES_PAGE_SIZE ? group :
    { ...group, files: group.files.slice(0, FILE_CHANGES_PAGE_SIZE) };
}

export function readLocalChanges(
  repository: string, limit = FILE_CHANGES_PAGE_SIZE, mode: "handoff" | "poll" | "refresh" = "handoff",
): Promise<Page> {
  const entry = entryFor(repository);
  // A refresh must sample the checkout after the click, not join a slow
  // poll that may already have read the previous index.
  if (mode !== "refresh" && entry.pending && entry.pending.limit >= limit) return entry.pending.task;
  if (mode === "handoff" && limit === FILE_CHANGES_PAGE_SIZE && entry.page !== undefined &&
    performance.now() - entry.fetchedAt < HANDOFF_MS) return Promise.resolve(entry.page);

  const seq = ++nextRead;
  const task = fileApi.getLocalFileChanges(repository, limit, entry.signal).then(page => {
    // Only the latest refresh or enlarged page may update the handoff cache.
    if (entry.pending?.task === task && !entry.signal.aborted) {
      entry.page = page && { ...page, staged: firstPage(page.staged), unstaged: firstPage(page.unstaged) };
      entry.pageReadSeq = seq;
      entry.fetchedAt = performance.now();
    }
    return page;
  }).finally(() => {
    if (entry.pending?.task === task) entry.pending = undefined;
  });
  entry.pending = { limit, task, seq };
  return task;
}

export function prefetchLocalChanges(repository: string) {
  void readLocalChanges(repository).catch(() => {}); // The pane owns errors and retries.
}

/** Read a fresh checkout count for a hover preview without filling the pane cache. */
export async function readLocalChangeCount(repository: string, signal: AbortSignal): Promise<LocalCount> {
  const scope = connectionApi.untilBackendChange(signal);
  let seq = ++nextRead;
  const count = await repositoryApi.localChangeCount(repository, scope);
  scope.throwIfAborted();
  const legacy = count === undefined;
  // On an older backend the fallback list starts after the status probe; a
  // list read that started while the probe was pending is older than it.
  if (legacy) seq = ++nextRead;
  const result = legacy
    // Older backend: read one bounded page without claiming the pane's handoff.
    ? countFiles(await fileApi.getLocalFileChanges(repository, FILE_CHANGES_PAGE_SIZE, scope))
    : count;
  scope.throwIfAborted();
  const entry = cache.get(workspaceKey(repository));
  if (entry && !entry.signal.aborted) {
    // Never let a response that finishes after a newer page read invalidate it.
    // Only cached pages and pending reads that predate this fresh observation
    // can be stale; newer pending reads keep ownership of the handoff.
    if (entry.pending && entry.pending.seq < seq) entry.pending = undefined;
    const cachedPage = entry.page;
    if (cachedPage !== undefined && entry.pageReadSeq < seq &&
      (legacy || !sameCount(countFiles(cachedPage), result))) {
      if (result === null) {
        entry.page = null;
        entry.pageReadSeq = seq;
      }
      entry.fetchedAt = -Infinity;
    }
  }
  return result;
}

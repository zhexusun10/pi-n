import type { FileChangeSummary, GitBranchStatus, LocalFileChanges } from "../types";
import { connectionApi } from "./backend/connection";
import { fileApi } from "./backend/files";
import { repositoryApi } from "./backend/repositories";
import { FILE_CHANGES_PAGE_SIZE } from "./fileChanges";
import { checkoutLifetime, forgetWorkspaceGit } from "./workspaceGit";
import { awaitWithSignal, combineAbortSignals, throwIfAborted } from "./requestTimeout";
import { workspaceKey } from "./workspaceConversations";

export { fetchBranchUpstream } from "./workspaceGit";

export type LocalCount = number | null;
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
const MAX_CACHED_CHECKOUTS = 8;

function dropPage(key: string) {
  cache.get(key)?.controller.abort();
  cache.delete(key);
}

export function forgetLocalChanges(repository: string) {
  dropPage(workspaceKey(repository));
  forgetWorkspaceGit(repository);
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
  const task = awaitWithSignal(fileApi.getLocalFileChanges(repository, limit, entry.signal), entry.signal).then(page => {
    throwIfAborted(entry.signal);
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
  throwIfAborted(signal);
  const lifetime = checkoutLifetime(repository);
  const scope = connectionApi.untilBackendChange(combineAbortSignals(signal, lifetime.signal));
  try {
    return await awaitWithSignal(scanLocalCount(repository, scope), scope);
  } finally {
    lifetime.abort();
  }
}

async function scanLocalCount(repository: string, scope: AbortSignal): Promise<LocalCount> {
  const seq = ++nextRead;
  const result = await repositoryApi.localChangeCount(repository, scope);
  throwIfAborted(scope);
  const entry = cache.get(workspaceKey(repository));
  if (entry && !entry.signal.aborted) {
    // Never let a response that finishes after a newer page read invalidate it.
    // Only cached pages and pending reads that predate this fresh observation
    // can be stale; newer pending reads keep ownership of the handoff.
    if (entry.pending && entry.pending.seq < seq) entry.pending = undefined;
    const cachedPage = entry.page;
    if (cachedPage !== undefined && entry.pageReadSeq < seq &&
      (cachedPage?.totalFiles ?? null) !== result) {
      if (result === null) {
        entry.page = null;
        entry.pageReadSeq = seq;
      }
      entry.fetchedAt = -Infinity;
    }
  }
  return result;
}

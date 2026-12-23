import type { FileChangeSummary, LocalFileChanges } from "../types";
import { connectionApi } from "./backend/connection";
import { fileApi } from "./backend/files";
import { repositoryApi } from "./backend/repositories";
import { FILE_CHANGES_PAGE_SIZE } from "./fileChanges";

export type LocalCount = number | { staged: number; unstaged: number } | null;
type Page = LocalFileChanges | null;
type Entry = {
  controller: AbortController;
  signal: AbortSignal;
  count?: LocalCount;
  page?: Page;
  fetchedAt: number;
  pending?: { limit: number; task: Promise<Page> };
};

// Keep only first pages, never patches. A menu can unmount before the
// lazy Home pane mounts, so the checkout owns the shared read, not the menu.
const cache = new Map<string, Entry>();
const HANDOFF_MS = 1_000;
const MAX_CACHED_CHECKOUTS = 8;

export function forgetLocalChanges(repository: string) {
  cache.get(repository)?.controller.abort();
  cache.delete(repository);
}

function entryFor(repository: string) {
  let entry = cache.get(repository);
  if (!entry || entry.signal.aborted) {
    const controller = new AbortController();
    entry = { controller, signal: connectionApi.untilBackendChange(controller.signal), fetchedAt: 0 };
  }
  cache.delete(repository);
  cache.set(repository, entry);
  if (cache.size > MAX_CACHED_CHECKOUTS) forgetLocalChanges(cache.keys().next().value!);
  return entry;
}

export function cachedLocalChanges(repository: string): Readonly<Pick<Entry, "page" | "count">> | undefined {
  const entry = cache.get(repository);
  return entry && !entry.signal.aborted ? entry : undefined;
}

function countFiles(changes: Page): LocalCount {
  if (!changes) return null;
  const { staged, unstaged } = changes;
  if (!staged.totalFiles || !unstaged.totalFiles) return staged.totalFiles + unstaged.totalFiles;
  // Missing rows can overlap, so never infer a total from two partial lists.
  if (staged.files.length < staged.totalFiles || unstaged.files.length < unstaged.totalFiles) {
    return { staged: staged.totalFiles, unstaged: unstaged.totalFiles };
  }
  return new Set([...staged.files, ...unstaged.files].map(file => file.path)).size;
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

  const task = fileApi.getLocalFileChanges(repository, limit, entry.signal).then(page => {
    // Only the latest refresh or enlarged page may update the handoff cache.
    if (entry.pending?.task === task && !entry.signal.aborted) {
      entry.page = page && { ...page, staged: firstPage(page.staged), unstaged: firstPage(page.unstaged) };
      entry.fetchedAt = performance.now();
      const count = countFiles(page);
      // A truncated list can't improve on an exact status count.
      if (count === null || typeof count === "number" || typeof entry.count !== "number") entry.count = count;
    }
    return page;
  }).finally(() => {
    if (entry.pending?.task === task) entry.pending = undefined;
  });
  entry.pending = { limit, task };
  return task;
}

export function prefetchLocalChanges(repository: string) {
  void readLocalChanges(repository).catch(() => {}); // The pane owns errors and retries.
}

export async function readLocalChangeCount(repository: string, signal: AbortSignal, fresh = false): Promise<LocalCount> {
  const entry = entryFor(repository);
  const count = await repositoryApi.localChangeCount(repository, signal);
  signal.throwIfAborted();
  entry.signal.throwIfAborted();
  if (count === undefined) {
    return countFiles(await readLocalChanges(repository, FILE_CHANGES_PAGE_SIZE, fresh ? "poll" : "handoff"));
  }
  if (count !== entry.count) entry.fetchedAt = -Infinity;
  entry.count = count;
  if (count === null) entry.page = null;
  return count;
}

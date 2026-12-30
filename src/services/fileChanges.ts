import type { FileChangeItem, FileChangeSummary, FileDiffResult, OpenWorkspaceFileRequest } from "../types";
import { markdownExtension } from "./markdownFileReferences";
import { sameActor } from "../lib/actor";
import { BoundedLruCache } from "../lib/BoundedLruCache";

export const FILE_CHANGES_PAGE_SIZE = 60;
export const MAX_FILE_CHANGES_PAGE_LIMIT = 500;

// Mirror file_changes::projection::document_priority before the render limit.
// Keep root documents ahead of translations and per-package copies.
function documentPriority(path: string) {
  // Dotfiles and dot-directories (.gitignore, .github/...) rank ahead of
  // CHANGELOG.md because they usually configure the checkout itself.
  if (path.split("/").some(part => part.length > 1 && part.startsWith("."))) return 1;
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const stem = name.replace(markdownExtension, "");
  if (stem === name && name.includes(".")) return 6;
  const base = stem.split(".", 1)[0];
  const variant = path.includes("/") || base !== stem;
  if (base === "readme") return variant ? 3 : 0;
  if (base === "changelog") return variant ? 4 : 2;
  return stem !== name ? 5 : 6;
}

// Rust pages paths in UTF-8 byte order (Unicode scalar order). Locale
// collation can move a newly loaded row ahead of the page already on screen.
function comparePaths(left: string, right: string) {
  for (let i = 0; i < left.length && i < right.length; i++) {
    const a = left.codePointAt(i)!;
    const b = right.codePointAt(i)!;
    if (a !== b) return a - b;
    if (a > 0xffff) i++;
  }
  return left.length - right.length;
}

export function compareFileChanges(left: string, right: string) {
  return documentPriority(left) - documentPriority(right) || comparePaths(left, right);
}

// Keep the same scope for a row's diff and its open action. An aggregate
// row may combine several actors, so preserve the issued list in full.
export function fileChangeRequest(
  runId: string, item: FileChangeItem, executionIds?: string[],
): OpenWorkspaceFileRequest {
  return {
    runId, path: item.path,
    ...(executionIds ? { executionIds } : {}),
    ...(item.owners?.length ? { owners: item.owners } : {}),
  };
}

function sameList<T>(a: T[] | undefined, b: T[] | undefined, equals: (x: T, y: T) => boolean): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!equals(a[i], b[i])) return false;
  }
  return true;
}

/** Polling and row memoization must invalidate the same changes, even if only
 * the owner changed between a named task and another actor. */
export function sameFileChange(left: FileChangeItem, right: FileChangeItem): boolean {
  return left === right || (
    left.path === right.path && left.oldPath === right.oldPath && left.status === right.status &&
    left.additions === right.additions && left.deletions === right.deletions &&
    Boolean(left.isRunning) === Boolean(right.isRunning) && left.source === right.source &&
    left.contentVersion === right.contentVersion && sameList(left.owners, right.owners, sameActor) &&
    sameList(left.executionIds, right.executionIds, Object.is)
  );
}

export const emptyFileChangeSummary: FileChangeSummary = {
  files: [],
  totalFiles: 0,
  addedCount: 0,
  modifiedCount: 0,
  deletedCount: 0,
  renamedCount: 0,
  totalAdditions: 0,
  totalDeletions: 0,
  isRunning: false,
};

const MAX_CACHED_FILE_CHANGE_SUMMARIES = 64;
const MAX_CACHED_FILE_CHANGE_SUMMARY_BYTES = 8 * 1024 * 1024;
const fileChangeSummaryCache = new BoundedLruCache<string, { runId: string; summary: FileChangeSummary; bytes: number }>(
  entry => entry.bytes, MAX_CACHED_FILE_CHANGE_SUMMARIES, MAX_CACHED_FILE_CHANGE_SUMMARY_BYTES,
);
export interface PrefetchedFileChanges {
  summary: FileChangeSummary;
  orderVersion: string;
}
const inFlightSummaryPrefetches = new Map<string, { runId: string; promise: Promise<PrefetchedFileChanges | null> }>();
const MAX_CACHED_FILE_DIFFS = 32;
const MAX_CACHED_FILE_DIFF_CHARS = 4 * 1024 * 1024;
const fileDiffCache = new Map<string, { runId: string; diff: FileDiffResult; chars: number }>();
let cachedFileDiffChars = 0;

function estimateDiffChars(diff: FileDiffResult): number {
  let chars = diff.path.length + (diff.oldPath?.length ?? 0);
  for (let i = 0; i < diff.lines.length; i++) {
    chars += diff.lines[i].text.length + 16;
  }
  return chars;
}

export function getCachedFileChangeSummary(key: string): FileChangeSummary | undefined {
  return fileChangeSummaryCache.get(key)?.summary;
}

export function getInFlightFileChangePrefetch(key: string): Promise<PrefetchedFileChanges | null> | undefined {
  return inFlightSummaryPrefetches.get(key)?.promise;
}

export function prefetchFileChangeSummary(
  runId: string,
  loader: () => Promise<PrefetchedFileChanges>,
): void {
  if (!runId || runId.startsWith("pending-")) return;
  const key = `${runId}\0*`;
  if (getCachedFileChangeSummary(key) || inFlightSummaryPrefetches.has(key)) return;
  const entry: { runId: string; promise: Promise<PrefetchedFileChanges | null> } = {
    runId,
    promise: Promise.resolve(null),
  };
  const promise = loader()
    .then((page) => {
      if (inFlightSummaryPrefetches.get(key) === entry) {
        cacheFileChangeSummary(key, runId, page.summary);
        return page;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      if (inFlightSummaryPrefetches.get(key) === entry) {
        inFlightSummaryPrefetches.delete(key);
      }
    });
  entry.promise = promise;
  inFlightSummaryPrefetches.set(key, entry);
}

export function cacheFileChangeSummary(key: string, runId: string, summary: FileChangeSummary): void {
  // Account for UTF-16 strings, row/array overhead and ownership lists without
  // serializing a potentially enormous review. Oversized summaries stay in
  // their mounted view but are not retained globally after navigation.
  let bytes = 256 + 2 * (key.length + runId.length + (summary.activeFilePath?.length ?? 0));
  for (const file of summary.files) {
    bytes += 256 + 2 * (file.path.length + (file.oldPath?.length ?? 0) + file.status.length +
      (file.source?.length ?? 0) + (file.contentVersion?.length ?? 0));
    for (const owner of file.owners ?? []) {
      bytes += 64;
      if (owner.kind === "task") bytes += 2 * owner.value.length;
      if (owner.kind === "merger") bytes += 64 + (owner.value.kind === "node" ? 2 * owner.value.value.length : 0);
    }
    for (const id of file.executionIds ?? []) bytes += 8 + 2 * id.length;
    if (bytes > MAX_CACHED_FILE_CHANGE_SUMMARY_BYTES) break;
  }
  fileChangeSummaryCache.set(key, { runId, summary, bytes });
}

export function getCachedFileDiff(key: string): FileDiffResult | undefined {
  const entry = fileDiffCache.get(key);
  if (!entry) return undefined;
  fileDiffCache.delete(key);
  fileDiffCache.set(key, entry);
  return entry.diff;
}

export function cacheFileDiff(key: string, runId: string, diff: FileDiffResult): void {
  const existing = fileDiffCache.get(key);
  if (existing) {
    cachedFileDiffChars = Math.max(0, cachedFileDiffChars - existing.chars);
    fileDiffCache.delete(key);
  }
  const chars = estimateDiffChars(diff);
  if (chars > MAX_CACHED_FILE_DIFF_CHARS) return;
  fileDiffCache.set(key, { runId, diff, chars });
  cachedFileDiffChars += chars;
  while (fileDiffCache.size > MAX_CACHED_FILE_DIFFS || cachedFileDiffChars > MAX_CACHED_FILE_DIFF_CHARS) {
    const oldest = fileDiffCache.entries().next().value;
    if (!oldest) break;
    fileDiffCache.delete(oldest[0]);
    cachedFileDiffChars = Math.max(0, cachedFileDiffChars - oldest[1].chars);
  }
}

export function invalidateFileDiffCache(runId?: string): void {
  if (!runId) {
    fileDiffCache.clear();
    cachedFileDiffChars = 0;
    return;
  }
  for (const [key, entry] of fileDiffCache) {
    if (entry.runId === runId) {
      fileDiffCache.delete(key);
      cachedFileDiffChars = Math.max(0, cachedFileDiffChars - entry.chars);
    }
  }
}

export function invalidateFileChangeSummaryCache(runId?: string): void {
  invalidateFileDiffCache(runId);
  if (!runId) {
    fileChangeSummaryCache.clear();
    inFlightSummaryPrefetches.clear();
    return;
  }
  for (const [key, entry] of fileChangeSummaryCache) {
    if (entry.runId === runId) fileChangeSummaryCache.delete(key);
  }
  for (const [key, entry] of inFlightSummaryPrefetches) {
    if (entry.runId === runId) inFlightSummaryPrefetches.delete(key);
  }
}

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fileApi } from "../services/backend/files";
import { startVisibilityPolling, type PollingController } from "../services/visibilityPolling";
import type { Execution, FileChangeSummary, Snapshot } from "../types";
import {
  cacheFileChangeSummary,
  emptyFileChangeSummary,
  getCachedFileChangeSummary,
  getInFlightFileChangePrefetch,
  invalidateFileDiffCache,
} from "../services/fileChanges";

export interface UseWorkspaceChangesOptions {
  state: Snapshot;
  /**
   * Node/Merger conversation scope: only these executions' changes. `null`
   * means no scope (the main view uses the run-level projection). An empty
   * array is still a real scope: a waiting node that has no execution yet must
   * show no changes rather than every node's run aggregate.
   */
  scopedExecutions?: Execution[] | null;
  isWorking?: boolean;
}

export interface WorkspaceChangesViewModel {
  summary: FileChangeSummary;
  /** False until this scope has an authoritative summary. */
  isLoaded: boolean;
  refreshVersion: number;
  loadingMore: boolean;
  remoteExhausted: boolean;
  refresh: () => void;
  loadMore: () => Promise<void>;
}

const REFRESH_INTERVAL_MS = 2_000;
const MAX_RETRY_INTERVAL_MS = 32_000;
const FILE_CHANGES_PAGE_SIZE = 60;
const MAX_BACKEND_PAGE_LIMIT = 500;

function sameStringList(a?: string[], b?: string[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameSummaryTotals(a: FileChangeSummary, b: FileChangeSummary): boolean {
  return a.totalFiles === b.totalFiles &&
    Boolean(a.incomplete) === Boolean(b.incomplete) &&
    a.addedCount === b.addedCount &&
    a.modifiedCount === b.modifiedCount &&
    a.deletedCount === b.deletedCount &&
    a.renamedCount === b.renamedCount &&
    a.totalAdditions === b.totalAdditions &&
    a.totalDeletions === b.totalDeletions;
}

/** Polling often returns identical summaries; field-wise comparison avoids
 * JSON serialization overhead and prevents re-rendering the workbench every 2s. */
function sameSummary(a: FileChangeSummary, b: FileChangeSummary): boolean {
  if (a === b) return true;
  if (
    !sameSummaryTotals(a, b) ||
    Boolean(a.isRunning) !== Boolean(b.isRunning) ||
    a.activeFilePath !== b.activeFilePath ||
    a.files.length !== b.files.length
  ) {
    return false;
  }
  return a.files.every((file, i) => sameRow(file, b.files[i]));
}

function sameRow(left: FileChangeSummary["files"][number], right: FileChangeSummary["files"][number]) {
  return left === right || (
    left.path === right.path && left.oldPath === right.oldPath && left.status === right.status &&
    left.additions === right.additions && left.deletions === right.deletions &&
    Boolean(left.isRunning) === Boolean(right.isRunning) && left.source === right.source &&
    left.contentVersion === right.contentVersion && sameStringList(left.nodes, right.nodes) &&
    sameStringList(left.executionIds, right.executionIds)
  );
}

function hasRunningFile(summary: FileChangeSummary | undefined): boolean {
  if (!summary) return false;
  return Boolean(summary.isRunning) || summary.files.some((file) => Boolean(file.isRunning));
}

type SummaryPage = Awaited<ReturnType<typeof fileApi.getFileChanges>>;
type LoadedSummary = Pick<SummaryPage, "summary" | "orderVersion">;
type ScopedSummary = LoadedSummary & { key: string };
type ReadPage = (offset: number, limit: number) => Promise<SummaryPage>;

function sameProjection(a: LoadedSummary, b: LoadedSummary) {
  return a.orderVersion === b.orderVersion && sameSummaryTotals(a.summary, b.summary) &&
    Boolean(a.summary.isRunning) === Boolean(b.summary.isRunning) && a.summary.activeFilePath === b.summary.activeFilePath;
}

async function checkedPage(readPage: ReadPage, offset: number, limit: number) {
  const page = await readPage(offset, limit);
  const { files, totalFiles } = page.summary;
  if ((page.offset !== undefined && page.offset !== offset) ||
      (page.orderVersion !== undefined && files.length !== Math.min(limit, Math.max(0, totalFiles - offset)))) {
    throw new Error("Invalid file-change page");
  }
  return page;
}

async function readSummaryPrefix(readPage: ReadPage, limit: number): Promise<LoadedSummary> {
  const files: FileChangeSummary["files"] = [];
  const paths = new Set<string>();
  let first: SummaryPage | undefined;
  while (true) {
    const offset = files.length;
    const chunkLimit = Math.min(MAX_BACKEND_PAGE_LIMIT, limit - offset);
    const page = await checkedPage(readPage, offset, chunkLimit);
    first ??= page;
    const { orderVersion, summary } = page;
    if (!sameProjection(first, page)) {
      throw new Error("File changes moved during pagination");
    }
    for (const file of summary.files) {
      if (paths.has(file.path)) throw new Error("Duplicate file in file-change pages");
      paths.add(file.path);
      files.push(file);
    }
    if (summary.files.length < chunkLimit || files.length >= Math.min(limit, summary.totalFiles)) {
      return { orderVersion, summary: { ...summary, files } };
    }
  }
}

function matchesSlice(current: LoadedSummary, page: LoadedSummary, offset: number) {
  return current.orderVersion === page.orderVersion && current.summary.totalFiles === page.summary.totalFiles &&
    page.summary.files.every((file, i) => file.path === current.summary.files[offset + i]?.path);
}

async function appendSummaryPage(readPage: ReadPage, current: LoadedSummary, offset: number): Promise<LoadedSummary> {
  const limit = offset + FILE_CHANGES_PAGE_SIZE;
  if (current.orderVersion === undefined) return readSummaryPrefix(readPage, limit);
  // Keep first-page fingerprints fresh (including same-count edits) without
  // re-reading the middle. The new tail and bounded head can be read together.
  const headLimit = Math.min(FILE_CHANGES_PAGE_SIZE, offset);
  const [head, tail] = await Promise.all([
    checkedPage(readPage, 0, headLimit), checkedPage(readPage, offset, FILE_CHANGES_PAGE_SIZE),
  ]);
  if (!matchesSlice(current, head, 0) || !sameProjection(current, head) || !sameProjection(head, tail)) {
    return readSummaryPrefix(readPage, limit);
  }
  const files = [...head.summary.files, ...current.summary.files.slice(headLimit), ...tail.summary.files];
  if (new Set(files.map(file => file.path)).size !== files.length) throw new Error("Duplicate file in file-change pages");
  return { orderVersion: tail.orderVersion, summary: { ...tail.summary, files } };
}

/**
 * File changes are authoritative only in the backend summary: Git compares the
 * real snapshots, while tool-transcript parsing is an approximation (it misses
 * bash edits, truncated arguments and post-run direct writes). This hook never
 * counts lines or merges scopes itself; it displays the backend projection.
 *
 * The snapshot omits the change list (a build-heavy Run can hold tens of
 * thousands of paths), so the hook fetches it on demand through
 * `get_file_changes`.
 */
export function useWorkspaceChanges({
  state,
  scopedExecutions = null,
  isWorking = false,
}: UseWorkspaceChangesOptions): WorkspaceChangesViewModel {
  const runId = state.runId;
  const scoped = scopedExecutions !== null;
  const scopedIds = scoped ? scopedExecutions.map((execution) => execution.id) : null;
  const scopeKey = scopedIds === null ? `${runId}\0*` : `${runId}\0${scopedIds.join("\0")}`;
  // No executions means there cannot be any execution-scoped changes.
  const emptyScope = scopedIds !== null && scopedIds.length === 0;
  const [fetched, setFetched] = useState<ScopedSummary | null>(null);
  const publishedRef = useRef<ScopedSummary | null>(null);
  const refreshOffsetRef = useRef(0);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [remoteExhausted, setRemoteExhausted] = useState(false);
  const loadedLimitRef = useRef(FILE_CHANGES_PAGE_SIZE);
  const pageGenerationRef = useRef(0);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const wasWorkingRef = useRef<{ scopeKey: string; isWorking: boolean }>({ scopeKey, isWorking });
  const wasRunningSummaryRef = useRef(false);
  const forceRefreshRef = useRef(false);
  const poller = useRef<PollingController | null>(null);
  const snapshotSequence = state.events.at(-1)?.sequence ?? 0;

  const publishSummary = useCallback(({ summary, orderVersion }: LoadedSummary) => {
    const nowRunning = hasRunningFile(summary);
    if (wasRunningSummaryRef.current && !nowRunning) {
      invalidateFileDiffCache(runId);
      setRefreshVersion(version => version + 1);
    }
    wasRunningSummaryRef.current = nowRunning;
    const previous = publishedRef.current;
    if (previous?.key === scopeKey && previous.orderVersion === orderVersion && sameSummary(previous.summary, summary)) return;
    const next = publishedRef.current = { key: scopeKey, summary, orderVersion };
    cacheFileChangeSummary(scopeKey, runId, summary);
    setFetched(next);
  }, [runId, scopeKey]);

  useEffect(() => {
    loadedLimitRef.current = FILE_CHANGES_PAGE_SIZE;
    refreshOffsetRef.current = 0;
    forceRefreshRef.current = false;
    publishedRef.current = null;
    pageGenerationRef.current += 1;
    setLoadingMore(false);
    setRemoteExhausted(false);
    wasRunningSummaryRef.current = false;
    return () => {
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
    };
  }, [scopeKey]);

  // Any running -> settled transition on the SAME scope must invalidate
  // in-flight/pre-run diff cache entries so completion never resurrects stale diffs.
  useEffect(() => {
    const previous = wasWorkingRef.current;
    const completed = previous.scopeKey === scopeKey && previous.isWorking && !isWorking;
    wasWorkingRef.current = { scopeKey, isWorking };
    if (completed && runId && !runId.startsWith("pending-")) {
      invalidateFileDiffCache(runId);
      setRefreshVersion((version) => version + 1);
      forceRefreshRef.current = true;
      poller.current?.wake();
    }
  }, [isWorking, runId, scopeKey]);

  useEffect(() => {
    if (!runId || runId.startsWith("pending-")) { setFetched(null); return; }
    if (emptyScope) return;
    const abort = new AbortController();
    let nextReadAt = 0;
    let retryInterval = REFRESH_INTERVAL_MS;
    const load = async (): Promise<number | null> => {
      if (loadMoreAbortRef.current) return REFRESH_INTERVAL_MS;
      const forced = forceRefreshRef.current;
      // Snapshot notifications coalesce with the live timer; frequent tool or
      // metrics updates must not turn into an unbounded stream of Git scans.
      if (!forced && Date.now() < nextReadAt) return nextReadAt - Date.now();
      forceRefreshRef.current = false;
      const startPageGeneration = pageGenerationRef.current;
      try {
        const readPage: ReadPage = (offset, limit) =>
          fileApi.getFileChanges(runId, scopedIds ?? undefined, abort.signal, { offset, limit });
        const current = publishedRef.current;
        const limit = loadedLimitRef.current;
        let loaded: LoadedSummary | undefined;
        let nextOffset = 0;
        // On an unchanged live projection, sweep one bounded slice per tick.
        // Reopen and settlement still refresh every loaded row immediately.
        if (!forced && isWorking && current?.key === scopeKey && current.orderVersion !== undefined && current.summary.files.length) {
          const length = current.summary.files.length;
          const offset = refreshOffsetRef.current < length ? refreshOffsetRef.current : 0;
          const page = await checkedPage(readPage, offset, Math.min(MAX_BACKEND_PAGE_LIMIT, length - offset));
          if (matchesSlice(current, page, offset) && !(current.summary.isRunning && !page.summary.isRunning)) {
            const slice = page.summary.files;
            const unchanged = slice.every((file, i) => sameRow(file, current.summary.files[offset + i]));
            // Totals/active path may advance on every edit without changing rank.
            // Publish the current header without restarting the bounded sweep.
            const summary = unchanged && sameProjection(current, page) ? current.summary : {
              ...page.summary, files: unchanged ? current.summary.files :
                [...current.summary.files.slice(0, offset), ...slice, ...current.summary.files.slice(offset + slice.length)],
            };
            loaded = { orderVersion: page.orderVersion, summary };
            nextOffset = offset + slice.length < length ? offset + slice.length : 0;
          }
        }
        if (!loaded && !forced && !current && limit === FILE_CHANGES_PAGE_SIZE) {
          const prefetched = getInFlightFileChangePrefetch(scopeKey);
          if (prefetched) {
            const page = await prefetched;
            if (abort.signal.aborted) return null;
            if (page) loaded = page;
          }
        }
        loaded ??= await readSummaryPrefix(readPage, limit);
        if (abort.signal.aborted) return null;
        // A user-requested expansion supersedes any poll that read the old prefix.
        if (startPageGeneration !== pageGenerationRef.current) return REFRESH_INTERVAL_MS;
        refreshOffsetRef.current = nextOffset;
        publishSummary(loaded);
        retryInterval = REFRESH_INTERVAL_MS;
        nextReadAt = Date.now() + REFRESH_INTERVAL_MS;
        return isWorking ? REFRESH_INTERVAL_MS : Infinity;
      } catch {
        if (abort.signal.aborted) return null;
        // Keep the last projection. Back off repeated failures while still
        // retrying a failed initial load or the read after a Run settles.
        const delay = retryInterval;
        retryInterval = Math.min(delay * 2, MAX_RETRY_INTERVAL_MS);
        nextReadAt = Date.now() + delay;
        return delay;
      }
    };
    const polling = startVisibilityPolling(load);
    poller.current = polling;
    return () => {
      polling();
      abort.abort();
      if (poller.current === polling) poller.current = null;
    };
    // scopeKey contains the immutable execution-id list, not its array identity.
  }, [runId, scopeKey, emptyScope, isWorking, publishSummary]);

  useEffect(() => { poller.current?.wake(); }, [snapshotSequence]);

  const refresh = useCallback(() => {
    invalidateFileDiffCache(runId || undefined);
    setRefreshVersion(version => version + 1);
    setRemoteExhausted(false);
    if (!runId || runId.startsWith("pending-") || emptyScope) return;
    forceRefreshRef.current = true;
    poller.current?.wake();
  }, [runId, emptyScope]);

  const loadMore = useCallback(async () => {
    if (!runId || runId.startsWith("pending-") || emptyScope || loadMoreAbortRef.current || remoteExhausted) return;
    const latest = publishedRef.current;
    const current = latest?.key === scopeKey ? latest : undefined;
    const previous = current?.summary ?? getCachedFileChangeSummary(scopeKey) ?? emptyFileChangeSummary;
    const offset = previous.files.length;
    if (offset >= previous.totalFiles) return;
    const abort = new AbortController();
    loadMoreAbortRef.current = abort;
    pageGenerationRef.current += 1;
    setLoadingMore(true);
    try {
      const readPage = (pageOffset: number, limit: number) => fileApi.getFileChanges(
        runId, scopedIds ?? undefined, abort.signal, { offset: pageOffset, limit },
      );
      const loaded = current ? await appendSummaryPage(readPage, current, offset)
        : await readSummaryPrefix(readPage, offset + FILE_CHANGES_PAGE_SIZE);
      if (abort.signal.aborted) return;
      const { summary, orderVersion } = loaded;
      setRemoteExhausted(orderVersion === undefined && summary.files.length <= offset &&
        summary.totalFiles > summary.files.length);
      loadedLimitRef.current = Math.max(loadedLimitRef.current, summary.files.length);
      publishSummary(loaded);
    } catch {
      // Keep current loaded rows; user can retry clicking Load More.
    } finally {
      if (loadMoreAbortRef.current === abort) {
        loadMoreAbortRef.current = null;
        setLoadingMore(false);
      }
    }
  }, [emptyScope, publishSummary, remoteExhausted, runId, scopeKey, scopedIds]);

  return useMemo(() => {
    const cachedSummary = !emptyScope ? getCachedFileChangeSummary(scopeKey) : undefined;
    const effectiveSummary = !emptyScope && fetched && fetched.key === scopeKey ? fetched.summary : cachedSummary;
    const summary = effectiveSummary ?? emptyFileChangeSummary;

    return {
      summary,
      isLoaded: !runId || runId.startsWith("pending-") || emptyScope || effectiveSummary !== undefined,
      refreshVersion,
      loadingMore,
      remoteExhausted,
      refresh,
      loadMore,
    };
  }, [
    emptyScope,
    fetched,
    loadMore,
    loadingMore,
    refresh,
    refreshVersion,
    remoteExhausted,
    runId,
    scopeKey,
  ]);
}

import type { FileChangeItem, FileChangeSummary, Snapshot } from "../types";
import { foldWindowsSpelling, isWindowsWorkspacePath, normalizeWorkspacePath } from "../utils/workspacePath";
import { fileApi } from "./backend/files";
import { compareFileChanges, FILE_CHANGES_PAGE_SIZE, MAX_FILE_CHANGES_PAGE_LIMIT } from "./fileChanges";

export interface FileChangeSelection {
  item: FileChangeItem;
  orderVersion?: string;
}

// Once a reference has resolved, track that exact path. A change in order
// invalidates old page offsets, not the user's choice of file.
export async function findChangedPath(
  runId: string, scope: Omit<ReviewScope, "isLoaded">, path: string, signal: AbortSignal,
) {
  let version = scope.orderVersion;
  let start = Math.floor(scope.summary.files.length / FILE_CHANGES_PAGE_SIZE);
  let end = Math.ceil(scope.summary.totalFiles / FILE_CHANGES_PAGE_SIZE);
  while (start < end && !signal.aborted) {
    const mid = Math.floor((start + end) / 2);
    const { summary, orderVersion } = await fileApi.getFileChanges(runId, scope.scopedExecutionIds, signal,
      { offset: mid * FILE_CHANGES_PAGE_SIZE, limit: FILE_CHANGES_PAGE_SIZE });
    version ??= orderVersion;
    if (orderVersion !== version) return;
    const first = summary.files[0];
    const last = summary.files.at(-1);
    if (!first || !last || compareFileChanges(path, first.path) < 0) end = mid;
    else if (compareFileChanges(path, last.path) > 0) start = mid + 1;
    else return summary.files.find(item => item.path === path);
  }
}

interface ReviewScope {
  summary: FileChangeSummary;
  isLoaded: boolean;
  orderVersion?: string;
  scopedExecutionIds?: string[];
}

// An absolute link outside this Run is never a match, even if its suffix
// happens to be a changed path. Keep backslashes literal on POSIX.
function reviewPath(state: Snapshot, path: string, executionIds?: string[]) {
  const windows = isWindowsWorkspacePath(state.config?.repository ?? "");
  const key = (value: string) => windows ? foldWindowsSpelling(normalizeWorkspacePath(value).replaceAll("\\", "/")) : value;
  if (path.startsWith("~/")) return;
  const name = key(path);
  // A leading .\ anchors the reference at the workspace root, even for one file.
  if (windows && name.startsWith("./")) return { name: name.slice(2), key, windows, bare: false };
  if (!/^(?:[a-z]:)?\//i.test(name)) return { name, key, windows, bare: !name.includes("/") };
  const allowed = executionIds && new Set(executionIds);
  const roots = [state.config?.repository];
  if (!allowed) roots.push(state.planning?.worktree);
  for (const execution of [...state.executions, ...(state.mergers ?? [])]) {
    if (allowed ? allowed.has(execution.id) : !state.supersededExecutionIds?.includes(execution.id)) {
      roots.push(execution.worktree);
    }
  }
  let prefix = "";
  for (const root of roots) {
    if (!root) continue;
    const dir = key(root).replace(/\/?$/, "/");
    if (dir.length > prefix.length && name.startsWith(dir)) prefix = dir;
  }
  if (prefix) return { name: name.slice(prefix.length), key, windows, bare: false };
}

export async function referencedFileChange(
  state: Snapshot, scope: ReviewScope, path: string, signal: AbortSignal, executionId?: string,
) {
  // The link's execution controls absolute path resolution. The conversation
  // scope still controls which attempts contribute to the diff.
  if (executionId && scope.scopedExecutionIds && !scope.scopedExecutionIds.includes(executionId)) return;
  const target = reviewPath(state, path, executionId ? [executionId] : scope.scopedExecutionIds);
  if (!target) return;
  const { key, name, bare } = target;
  const exact = (item: FileChangeItem) => key(item.path) === name;
  const matches = (value: string) => {
    const path = key(value);
    return path === name || (bare && path.endsWith("/" + name));
  };
  const loaded = scope.summary.files.find(exact);
  if (loaded) return loaded;
  // Only exact paths follow the backend sort order. Case-folded names,
  // rename sources and ambiguous basenames may occur on any page.
  if (scope.isLoaded && !target.windows && !bare && !scope.summary.renamedCount) {
    if (scope.summary.files.length === scope.summary.totalFiles) return;
    return findChangedPath(state.runId, scope, name, signal);
  }

  // A bare name is useful only when unique across the entire conversation.
  // A current path takes precedence over the source of a rename.
  const rootDocument = bare && (path === "README" || path === "CHANGELOG") ? key(path + ".md") : undefined;
  let document: FileChangeItem | undefined;
  let candidate: FileChangeItem | undefined;
  let ambiguous = false;
  function consider(item: FileChangeItem) {
    if (rootDocument && key(item.path) === rootDocument) document = item;
    if (!matches(item.path) && !(item.oldPath && matches(item.oldPath))) return;
    if (candidate) ambiguous = true;
    candidate = item;
  }
  if (scope.isLoaded && scope.summary.files.length === scope.summary.totalFiles) {
    scope.summary.files.forEach(consider);
  } else {
    // Look beyond the displayed prefix without expanding the entire list or
    // joining cached and live pages from different order versions.
    let version = scope.orderVersion;
    let offset = 0;
    while (!signal.aborted) {
      const page = await fileApi.getFileChanges(state.runId, scope.scopedExecutionIds, signal, { offset, limit: MAX_FILE_CHANGES_PAGE_LIMIT });
      version ??= page.orderVersion;
      if (version !== page.orderVersion) return;
      for (const item of page.summary.files) {
        if (exact(item)) return item;
        consider(item);
      }
      offset += page.summary.files.length;
      if (offset >= page.summary.totalFiles) break;
    }
  }
  return document ?? (ambiguous ? undefined : candidate);
}

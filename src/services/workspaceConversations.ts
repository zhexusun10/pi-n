import type { ConversationSummary, ProjectItem, Snapshot } from "../types";
import { foldWindowsSpelling, isWindowsWorkspacePath, normalizeWorkspacePath } from "../utils/workspacePath";

export { normalizeWorkspacePath };

export type WorkspaceRuns = Record<string, string[]>;

export function partitionRunsByPinned(
  ids: readonly string[],
  pinnedRunIds?: ReadonlySet<string>,
): string[] {
  if (!pinnedRunIds || pinnedRunIds.size === 0 || ids.length <= 1) return [...ids];
  const pinned: string[] = [];
  const unpinned: string[] = [];
  for (const id of ids) {
    if (pinnedRunIds.has(id)) pinned.push(id);
    else unpinned.push(id);
  }
  if (pinned.length === 0 || unpinned.length === 0) return [...ids];
  return [...pinned, ...unpinned];
}

export function reorderSubset<T>(
  all: readonly T[],
  visibleKeys: readonly string[],
  fromVisibleIndex: number,
  toVisibleIndex: number,
  keyOf: (item: T) => string,
): T[] {
  if (
    fromVisibleIndex === toVisibleIndex ||
    fromVisibleIndex < 0 ||
    toVisibleIndex < 0 ||
    fromVisibleIndex >= visibleKeys.length ||
    toVisibleIndex >= visibleKeys.length
  ) {
    return [...all];
  }
  const nextVisible = [...visibleKeys];
  const [moved] = nextVisible.splice(fromVisibleIndex, 1);
  nextVisible.splice(toVisibleIndex, 0, moved);

  const itemByKey = new Map<string, T>();
  const visibleSet = new Set(visibleKeys);
  if (visibleSet.size !== visibleKeys.length) return [...all];
  const slotIndices: number[] = [];
  all.forEach((item, idx) => {
    const key = keyOf(item);
    if (visibleSet.has(key)) {
      slotIndices.push(idx);
      itemByKey.set(key, item);
    }
  });
  if (slotIndices.length !== nextVisible.length || itemByKey.size !== visibleSet.size) return [...all];

  const result = [...all];
  slotIndices.forEach((slotIdx, i) => {
    const item = itemByKey.get(nextVisible[i]);
    if (item !== undefined) result[slotIdx] = item;
  });
  return result;
}

export function orderProjects(
  items: readonly ProjectItem[],
  projectOrder?: readonly string[] | null,
): ProjectItem[] {
  const byKey = new Map<string, ProjectItem>();
  for (const item of items) {
    const path = normalizeWorkspacePath(item.path);
    const key = workspaceKey(path);
    const existing = byKey.get(key);
    if (existing && (existing.lastOpened || 0) >= (item.lastOpened || 0)) continue;
    const id = normalizeWorkspacePath(item.id || path);
    byKey.set(key, path === item.path && id === item.id ? item : { ...item, path, id });
  }
  const orderIndex = new Map<string, number>();
  projectOrder?.forEach((rawKey, idx) => {
    const key = workspaceKey(rawKey);
    if (key && !orderIndex.has(key)) orderIndex.set(key, idx);
  });
  return [...byKey].sort(([keyA, a], [keyB, b]) => {
    // Unlisted workspaces appear first, matching the folder picker prepend.
    const rank = (orderIndex.get(keyA) ?? -1) - (orderIndex.get(keyB) ?? -1);
    return rank || (b.lastOpened || 0) - (a.lastOpened || 0);
  }).map(([, project]) => project);
}

export function selectWorkspaceProject(projects: readonly ProjectItem[], lastWorkspace: string): ProjectItem | undefined {
  const key = workspaceKey(lastWorkspace);
  let latest: ProjectItem | undefined;
  for (const project of projects) {
    if (project.archived) continue;
    if (workspaceKey(project.path) === key) return project;
    if (!latest || (project.lastOpened || 0) > (latest.lastOpened || 0)) latest = project;
  }
  return latest;
}

export function workspaceKey(path: string): string {
  const normalized = normalizeWorkspacePath(path);
  if (isWindowsWorkspacePath(normalized)) {
    const key = foldWindowsSpelling(normalized.replace(/\\/g, "/").replace(/\/+$/, ""));
    return /^[a-z]:$/.test(key) ? `${key}/` : key;
  }
  // An unrecognized namespace must not acquire another owner by trimming it.
  if (/^(?:\\\\|\/\/)/.test(normalized)) return normalized;
  return normalized.replace(/\/+$/, "") || (normalized.startsWith("/") ? "/" : "");
}

export function normalizeWorkspaceRuns(index: Record<string, unknown>): WorkspaceRuns {
  const byOwner = new Map<string, Set<string>>();
  for (const [repository, ids] of Object.entries(index)) {
    const key = workspaceKey(repository);
    if (!key || key === "default" || !Array.isArray(ids)) continue;
    let unique = byOwner.get(key);
    if (!unique) byOwner.set(key, unique = new Set());
    for (const id of ids) {
      if (typeof id === "string" && id && !id.startsWith("pending-")) unique.add(id);
    }
  }
  return Object.fromEntries([...byOwner].map(([owner, ids]) => [owner, [...ids]]));
}

/** Drop a workspace's hints and remove only confirmed deletions from other lists. */
export function removeWorkspaceRuns(index: WorkspaceRuns, deletedIds: ReadonlySet<string>, owner?: string): WorkspaceRuns {
  let next = index;
  for (const [key, ids] of Object.entries(index)) {
    if (key !== owner && !ids.some(id => deletedIds.has(id))) continue;
    if (next === index) next = { ...index };
    const remaining = key === owner ? [] : ids.filter(id => !deletedIds.has(id));
    if (remaining.length) next[key] = remaining;
    else delete next[key];
  }
  return next;
}

function insertAfterPinned(
  list: readonly string[],
  runId: string,
  pinnedRunIds?: ReadonlySet<string>,
): string[] {
  if (!pinnedRunIds || pinnedRunIds.size === 0 || pinnedRunIds.has(runId)) {
    return [runId, ...list];
  }
  const insertAt = list.findIndex(id => !pinnedRunIds.has(id));
  if (insertAt === -1) return [...list, runId];
  return [...list.slice(0, insertAt), runId, ...list.slice(insertAt)];
}

/** Ownership comes from the Run, never from the workspace currently on screen. */
export function bindRunToWorkspace(
  index: WorkspaceRuns,
  runId: string,
  repository: string,
  replacedId?: string,
  pinnedRunIds?: ReadonlySet<string>,
): WorkspaceRuns {
  const owner = workspaceKey(repository);
  if (!runId || !owner) return index;
  const existing = index[owner] ?? [];
  let next = index;
  for (const [key, ids] of Object.entries(index)) {
    if (key === owner || (!ids.includes(runId) && !(replacedId && ids.includes(replacedId)))) continue;
    if (next === index) next = { ...index };
    next[key] = ids.filter(id => id !== runId && id !== replacedId);
  }
  // Replacing a provisional ID keeps its slot. Repairing another workspace's
  // copy of an existing card also preserves the owner's order.
  const replace = replacedId && existing.includes(replacedId);
  if (!replace && existing.includes(runId)) return next;
  if (next === index) next = { ...index };
  next[owner] = replace
    ? [...new Set(existing.map(id => id === replacedId ? runId : id))]
    : insertAfterPinned(existing, runId, pinnedRunIds);
  return next;
}

function indexedRunOwner(index: WorkspaceRuns, runId: string, repository: string): string | undefined {
  const preferred = workspaceKey(repository);
  return index[preferred]?.includes(runId) ? preferred : Object.keys(index).find(key => index[key].includes(runId));
}

/** Move an active conversation ahead of the other unpinned conversations. */
export function promoteRunInWorkspace(
  index: WorkspaceRuns,
  runId: string,
  repository: string,
  pinnedRunIds: ReadonlySet<string>,
): WorkspaceRuns {
  if (pinnedRunIds.has(runId)) return index;
  const owner = indexedRunOwner(index, runId, repository);
  if (!owner) return index;
  const existing = index[owner];
  if (existing.find(id => !pinnedRunIds.has(id)) === runId) return index;
  return { ...index, [owner]: insertAfterPinned(existing.filter(id => id !== runId), runId, pinnedRunIds) };
}

/** Pin a conversation to the very top of its workspace list. */
export function pinRunInWorkspace(
  index: WorkspaceRuns,
  runId: string,
  repository: string,
  pinnedRunIds: ReadonlySet<string>,
): WorkspaceRuns {
  if (!runId) return index;
  const owner = indexedRunOwner(index, runId, repository);
  if (!owner) return index;
  const existing = index[owner];
  const rest = existing.filter(id => id !== runId);
  const nextList = partitionRunsByPinned([runId, ...rest], pinnedRunIds);
  if (nextList.length === existing.length && nextList.every((id, idx) => id === existing[idx])) {
    return index;
  }
  return { ...index, [owner]: nextList };
}

/** Re-partition a workspace list after unpinning a conversation so remaining pinned cards stay above it. */
export function unpinRunInWorkspace(
  index: WorkspaceRuns,
  runId: string,
  repository: string,
  remainingPinnedRunIds: ReadonlySet<string>,
): WorkspaceRuns {
  if (!runId) return index;
  const owner = indexedRunOwner(index, runId, repository);
  if (!owner) return index;
  const existing = index[owner];
  const nextList = partitionRunsByPinned(existing, remainingPinnedRunIds);
  if (nextList.length === existing.length && nextList.every((id, idx) => id === existing[idx])) {
    return index;
  }
  return { ...index, [owner]: nextList };
}

/** Reorder visible conversations within a workspace while preserving pinned/unpinned grouping. */
export function reorderRunsInWorkspace(
  index: WorkspaceRuns,
  repository: string,
  visibleRunIds: readonly string[],
  fromVisibleIndex: number,
  toVisibleIndex: number,
  pinnedRunIds?: ReadonlySet<string>,
): WorkspaceRuns {
  const owner = workspaceKey(repository);
  if (!owner) return index;
  const existing = index[owner];
  if (!existing || existing.length <= 1) return index;
  const reordered = partitionRunsByPinned(
    reorderSubset(existing, visibleRunIds, fromVisibleIndex, toVisibleIndex, id => id),
    pinnedRunIds,
  );
  if (reordered.length === existing.length && reordered.every((id, idx) => id === existing[idx])) {
    return index;
  }
  return { ...index, [owner]: reordered };
}

/** Reconcile canonical browser hints with the authoritative, newest-first summaries. */
export function reconcileWorkspaceConversations(
  summaries: readonly ConversationSummary[],
  cached: WorkspaceRuns = {},
  unavailable: ReadonlySet<string> = new Set(),
  pinnedRunIds?: ReadonlySet<string>,
  customOrder: WorkspaceRuns = {},
  lastSentAt: Readonly<Record<string, number>> = {},
) {
  const lists = new Map<string, string[]>();
  const owners = new Map<string, string>();
  const acceptedSummaries = new Map<string, ConversationSummary>();
  const retainedUnavailable: string[] = [];
  for (const summary of summaries) {
    const { runId } = summary;
    if (!runId || runId.startsWith("pending-") || owners.has(runId)) continue;
    const owner = workspaceKey(summary.repository);
    owners.set(runId, owner);
    if (!owner || owner === "default") continue;
    acceptedSummaries.set(runId, summary);
    const list = lists.get(owner);
    if (list) list.push(runId);
    else lists.set(owner, [runId]);
  }
  // Untouched conversations retain backend order. Only successful local sends
  // supply recency here; background activity must not reorder cards on reload.
  const sentAt = (id: string) => pinnedRunIds?.has(id) ? 0 : (lastSentAt[id] ?? 0);
  for (const ids of lists.values()) ids.sort((a, b) => sentAt(b) - sentAt(a));
  // Insert explicitly unavailable hints before their next readable cached
  // neighbor, leaving the relative order and ownership of readable Runs alone.
  if (unavailable.size) {
    for (const [owner, ids] of Object.entries(cached)) {
      const before = new Map<string, string[]>();
      let pending: string[] = [];
      for (const id of ids) {
        if (unavailable.has(id) && !owners.has(id) && !id.startsWith("pending-")) {
          owners.set(id, owner);
          pending.push(id);
          retainedUnavailable.push(id);
        } else if (pending.length && acceptedSummaries.has(id) && owners.get(id) === owner) {
          before.set(id, pending);
          pending = [];
        }
      }
      if (before.size || pending.length) {
        const merged: string[] = [];
        for (const id of lists.get(owner) ?? []) {
          for (const hinted of before.get(id) ?? []) merged.push(hinted);
          merged.push(id);
        }
        lists.set(owner, merged.concat(pending));
      }
    }
  }
  // Custom order cannot confer ownership. Keep unavailable entries with no
  // cached owner for a later reload, but drop deleted or foreign entries.
  let runOrder = customOrder;
  for (const [owner, ids] of Object.entries(customOrder)) {
    const retained = ids.filter(id => owners.has(id) ? owners.get(id) === owner : unavailable.has(id));
    if (retained.length && retained.length === ids.length) continue;
    if (runOrder === customOrder) runOrder = { ...customOrder };
    if (retained.length) runOrder[owner] = retained;
    else delete runOrder[owner];
  }
  for (const [owner, fallback] of lists) {
    const preferred = Object.hasOwn(runOrder, owner) ? runOrder[owner] : undefined;
    let ordered = fallback;
    if (preferred?.length) {
      const known = preferred.filter(id => owners.get(id) === owner);
      const knownSet = new Set(known);
      ordered = [...fallback.filter(id => !knownSet.has(id)), ...known];
    }
    if (pinnedRunIds?.size) ordered = partitionRunsByPinned(ordered, pinnedRunIds);
    lists.set(owner, ordered);
  }
  return { runs: Object.fromEntries(lists), runOrder, acceptedSummaries, retainedUnavailable };
}

export function snapshotBelongsToWorkspace(snapshot: Snapshot, repository: string): boolean {
  const owner = workspaceKey(snapshot.config?.repository ?? "");
  return !!owner && owner === workspaceKey(repository);
}

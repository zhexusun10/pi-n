import type { ConversationSummary, PinDotColor, PlanMode, Snapshot } from "../../types";
import type { HookRun } from "../../services/ambientHook";
import type { RunSnapshotStore } from "../../services/runSnapshotStore";
import {
  bindRunToWorkspace, partitionRunsByPinned, pinRunInWorkspace, promoteRunInWorkspace, reconcileWorkspaceConversations,
  removeWorkspaceRuns, reorderRunsInWorkspace, unpinRunInWorkspace, workspaceKey, type WorkspaceRuns,
} from "../../services/workspaceConversations";
import { truncateRunLabel } from "../../utils/attachmentPath";
import { isReservedSectionName, sectionKey } from "./sidebarGroups";
import { persistConversationChanges, readConversationCache, readConversationPreferences, type ConversationCache } from "./conversationPersistence";

interface ConversationIndexState extends ConversationCache {
  runUpdatedAt: Record<string, number>;
  // A provisional card keeps its React key after the backend assigns an ID.
  runCardKeys: Record<string, string>;
}

function withoutIds<T>(record: Record<string, T>, ids: ReadonlySet<string>) {
  let next = record;
  for (const id of ids) {
    if (!Object.hasOwn(record, id)) continue;
    if (next === record) next = { ...record };
    delete next[id];
  }
  return next;
}

// A corrected owner must not inherit the previous workspace's section, even
// if the new workspace happens to have a section with the same name.
function sectionsAfterRebind({ workspaceRuns, runSections }: ConversationCache, next: WorkspaceRuns) {
  if (workspaceRuns === next) return runSections;
  const detached = new Set<string>();
  for (const [owner, ids] of Object.entries(workspaceRuns)) {
    if (ids === next[owner]) continue;
    const assigned = ids.filter(id => Object.hasOwn(runSections, id));
    if (!assigned.length) continue;
    const retained = new Set(next[owner]);
    for (const id of assigned) if (!retained.has(id)) detached.add(id);
  }
  return withoutIds(runSections, detached);
}

/** Sidebar metadata for one App instance. Durable run content and deletion
 * fences belong to RunSnapshotStore. Each index action publishes one snapshot. */
export class ConversationIndex {
  private readonly listeners = new Set<() => void>();
  private state: ConversationIndexState = {
    workspaceRuns: {}, workspaceRunOrder: {}, runLastSentAt: {}, ...readConversationPreferences(),
    runLabels: {}, runModes: {}, runUpdatedAt: {}, runCardKeys: {},
  };

  private readonly snapshots: RunSnapshotStore;
  constructor(snapshots: RunSnapshotStore) {
    this.snapshots = snapshots;
  }

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private commit(patch: Partial<ConversationIndexState>, options: { stored?: ConversationCache; transient?: boolean } = {}) {
    const keys = Object.keys(patch) as (keyof ConversationIndexState)[];
    if (keys.every(key => patch[key] === this.state[key])) return;
    const previous = this.state;
    this.state = { ...previous, ...patch };
    if (!options.transient) persistConversationChanges(options.stored ?? previous, this.state);
    this.listeners.forEach(listener => listener());
  }

  restore(summaries: ConversationSummary[], unavailableIds: string[] | undefined, since: number) {
    const notDeleted = (id: string) => !this.snapshots.isDeleted(id);
    const unavailable = new Set(unavailableIds?.filter(notDeleted));
    const cache = readConversationCache(unavailable.size > 0);
    const archived = new Set(cache.archivedRuns);
    const { runs, runOrder, acceptedSummaries, retainedUnavailable } = reconcileWorkspaceConversations(
      summaries.filter(item => notDeleted(item.runId)), cache.workspaceRuns, unavailable,
      new Set(Object.keys(cache.pinnedRuns).filter(id => !archived.has(id))),
      cache.workspaceRunOrder, cache.runLastSentAt,
    );
    const known = (id: string) => acceptedSummaries.has(id) || unavailable.has(id);
    const sentAt = withoutIds(cache.runLastSentAt, new Set(Object.keys(cache.runLastSentAt).filter(id => !known(id))));
    const pinnedRuns = withoutIds(cache.pinnedRuns, new Set(Object.keys(cache.pinnedRuns).filter(id => !known(id) || archived.has(id))));
    const retainedSections = sectionsAfterRebind(cache, runs);
    const runSections = withoutIds(retainedSections, new Set(Object.keys(retainedSections)
      .filter(id => !known(id) || isReservedSectionName(retainedSections[id]))));
    let workspaceSections = cache.workspaceSections;
    for (const owner of new Set([...Object.keys(workspaceSections), ...Object.keys(runs)])) {
      const stored = workspaceSections[owner] ?? [];
      const names = new Set(stored.map(name => name.trim()).filter(name => name && !isReservedSectionName(name)));
      for (const id of runs[owner] ?? []) if (runSections[id]) names.add(runSections[id]);
      const next = [...names];
      if (next.length === stored.length && next.every((name, i) => name === stored[i])) continue;
      if (workspaceSections === cache.workspaceSections) workspaceSections = { ...workspaceSections };
      workspaceSections[owner] = next;
    }
    const archivedRuns = cache.archivedRuns.filter(known);
    const runLabels: Record<string, string> = {};
    const runModes: Record<string, PlanMode> = {};
    const runUpdatedAt = { ...sentAt };
    for (const id of retainedUnavailable) {
      this.snapshots.suspend(id);
      runLabels[id] = cache.runLabels[id] ?? "";
      if (cache.runModes[id]) runModes[id] = cache.runModes[id];
    }
    for (const summary of acceptedSummaries.values()) {
      const { runId, updatedAt, planType } = summary;
      if (!runUpdatedAt[runId] && updatedAt) runUpdatedAt[runId] = updatedAt;
      runLabels[runId] = truncateRunLabel(summary.title);
      if (planType === "serial" || planType === "graph") runModes[runId] = planType;
    }
    this.snapshots.seedSummaries(acceptedSummaries.values(), since);
    this.commit({
      workspaceRuns: runs, workspaceRunOrder: runOrder, runLastSentAt: sentAt, pinnedRuns,
      runSections, workspaceSections, collapsedRunGroups: cache.collapsedRunGroups,
      archivedRuns: archivedRuns.length === cache.archivedRuns.length ? cache.archivedRuns : archivedRuns,
      runLabels, runModes, runUpdatedAt,
    }, { stored: cache });
  }

  // Other pages can start Runs without publishing a local opening. Only
  // insert unseen cards: a catalog read must not replace optimistic drafts,
  // local order, user labels, or the current conversation.
  discover(summaries: ConversationSummary[], since: number) {
    if (!this.snapshots.connected(since)) return [];
    const current = this.state;
    const known = new Set(Object.values(current.workspaceRuns).flat());
    const added = summaries.filter(({ runId, repository }) => {
      if (!runId || runId.startsWith("pending-") || known.has(runId) || this.snapshots.isDeleted(runId)) return false;
      const owner = workspaceKey(repository);
      if (!owner || owner === "default") return false;
      known.add(runId);
      return true;
    });
    if (!added.length) return added;
    const pinned = new Set(Object.keys(current.pinnedRuns));
    const { runs } = reconcileWorkspaceConversations(added);
    const workspaceRuns = { ...current.workspaceRuns };
    for (const [owner, ids] of Object.entries(runs)) {
      workspaceRuns[owner] = partitionRunsByPinned([...ids, ...(current.workspaceRuns[owner] ?? [])], pinned);
    }
    const runLabels = { ...current.runLabels };
    const runModes = { ...current.runModes };
    const runUpdatedAt = { ...current.runUpdatedAt };
    for (const { runId, title, planType, updatedAt } of added) {
      runLabels[runId] = truncateRunLabel(title);
      if (planType === "serial" || planType === "graph") runModes[runId] = planType;
      if (updatedAt) runUpdatedAt[runId] = updatedAt;
    }
    this.snapshots.seedSummaries(added, since);
    this.commit({ ...this.ordered(workspaceRuns), runLabels, runModes, runUpdatedAt });
    return added;
  }

  // Normal sends only maintain existing custom order. An explicit drag or
  // pin starts custom order even if the card is already in the right slot.
  private ordered(workspaceRuns: WorkspaceRuns, forceOwner?: string) {
    let { workspaceRunOrder } = this.state;
    if (!forceOwner && workspaceRuns === this.state.workspaceRuns) return { workspaceRuns, workspaceRunOrder };
    for (const [key, ids] of Object.entries(workspaceRuns)) {
      const previous = workspaceRunOrder[key];
      if (key !== forceOwner && (!previous || ids === this.state.workspaceRuns[key])) continue;
      const durable = ids.filter(id => !id.startsWith("pending-"));
      if (previous?.length === durable.length && previous.every((id, i) => id === durable[i])) continue;
      if (workspaceRunOrder === this.state.workspaceRunOrder) workspaceRunOrder = { ...workspaceRunOrder };
      workspaceRunOrder[key] = durable;
    }
    return { workspaceRuns, workspaceRunOrder };
  }

  private bound(workspaceRuns: WorkspaceRuns) {
    return { ...this.ordered(workspaceRuns), runSections: sectionsAfterRebind(this.state, workspaceRuns) };
  }

  recordRunToWorkspace = (id: string, repository: string, label?: string, mode?: PlanMode) => {
    if (!id || this.snapshots.isDeleted(id)) return;
    const { workspaceRuns, pinnedRuns, runLabels, runModes } = this.state;
    const runs = bindRunToWorkspace(workspaceRuns, id, repository, undefined, new Set(Object.keys(pinnedRuns)));
    // A pending card has no durable identity. Rewriting the full cache here
    // could roll back another window's updates even if we omit the pending ID.
    const transient = id.startsWith("pending-");
    this.commit({
      ...(transient ? { workspaceRuns: runs } : this.bound(runs)),
      runLabels: label && !runLabels[id] ? { ...runLabels, [id]: label } : runLabels,
      runModes: mode && !runModes[id] ? { ...runModes, [id]: mode } : runModes,
    }, { transient });
  };

  // A reconnect can report many Hook conversations. Merge the whole response
  // before persisting; the names are fallback labels, never title overrides.
  recordHookRuns(repository: string, entries: HookRun[]) {
    const hookAuthors = new Set<string>();
    const hookTargets = new Set<string>();
    const pinned = new Set(Object.keys(this.state.pinnedRuns));
    let { workspaceRuns, runLabels, runUpdatedAt } = this.state;
    for (const { runId, name, lastWakeAt } of entries) {
      if (!runId || this.snapshots.isDeleted(runId)) continue;
      if (lastWakeAt == null) {
        hookAuthors.add(runId);
      } else {
        hookTargets.add(runId);
        // A wake advances the date, but isn't a local send. Don't promote
        // historical targets again on every focus or reconnect.
        if (lastWakeAt > (runUpdatedAt[runId] ?? 0)) {
          if (runUpdatedAt === this.state.runUpdatedAt) runUpdatedAt = { ...runUpdatedAt };
          runUpdatedAt[runId] = lastWakeAt;
        }
      }
      workspaceRuns = bindRunToWorkspace(workspaceRuns, runId, repository, undefined, pinned);
      if (name && !runLabels[runId]) {
        if (runLabels === this.state.runLabels) runLabels = { ...runLabels };
        runLabels[runId] = name;
      }
    }
    this.commit({ ...this.bound(workspaceRuns), runLabels, runUpdatedAt });
    return { hookAuthors, hookTargets };
  }

  replaceProvisional(oldId: string, id: string, label: string, repository: string) {
    if (this.snapshots.isDeleted(id)) return;
    const { workspaceRuns, pinnedRuns, runCardKeys, runLabels, runModes } = this.state;
    const runs = bindRunToWorkspace(workspaceRuns, id, repository, oldId, new Set(Object.keys(pinnedRuns)));
    if (runs === workspaceRuns && runCardKeys[id] === oldId && !runLabels[oldId]) return;
    const { [oldId]: _, ...labels } = runLabels;
    const { [oldId]: mode, ...modes } = runModes;
    this.commit({
      ...this.bound(runs), runLabels: { ...labels, [id]: truncateRunLabel(label) },
      runModes: mode ? { ...modes, [id]: mode } : runModes,
      runCardKeys: runCardKeys[id] === oldId ? runCardKeys : { ...runCardKeys, [id]: oldId },
    });
  }

  setLabel(id: string, label: string) {
    if (!id || this.snapshots.isDeleted(id) || this.state.runLabels[id] === label) return;
    this.commit({ runLabels: { ...this.state.runLabels, [id]: label } });
  }

  syncSnapshotLabel = (snapshot: Snapshot) => {
    if (!snapshot.runId || snapshot.runId.startsWith("pending-")) return;
    const label = snapshot.title?.trim() || snapshot.originalGoal;
    // An empty opening is authoritative too: an edit can remove the caption
    // while retaining the images. Never keep the previous branch's text.
    this.setLabel(snapshot.runId, truncateRunLabel(label));
  };

  rememberMode = (id: string, mode: PlanMode) => {
    if (!id || this.snapshots.isDeleted(id) || this.state.runModes[id]) return;
    this.commit({ runModes: { ...this.state.runModes, [id]: mode } });
  };

  noteRunMessage = (id: string, repository: string, promote = true) => {
    if (!id || id.startsWith("pending-") || this.snapshots.isDeleted(id)) return;
    const { workspaceRuns, pinnedRuns, runLastSentAt, runUpdatedAt } = this.state;
    const now = Date.now();
    const runs = promote ? promoteRunInWorkspace(workspaceRuns, id, repository, new Set(Object.keys(pinnedRuns))) : workspaceRuns;
    this.commit({
      ...this.ordered(runs), runLastSentAt: { ...runLastSentAt, [id]: now },
      runUpdatedAt: new Date(runUpdatedAt[id]).toDateString() === new Date(now).toDateString()
        ? runUpdatedAt : { ...runUpdatedAt, [id]: now },
    });
  };

  private changePin(id: string, repository: string, color?: PinDotColor, archive = false) {
    const { pinnedRuns, workspaceRuns } = this.state;
    if (pinnedRuns[id] === color) return {};
    const pinned = { ...pinnedRuns };
    if (color) pinned[id] = color;
    else delete pinned[id];
    if (color && pinnedRuns[id]) return { pinnedRuns: pinned };
    const update = color ? pinRunInWorkspace : unpinRunInWorkspace;
    const runs = update(workspaceRuns, id, repository, new Set(Object.keys(pinned)));
    const owner = archive ? undefined : Object.keys(runs).find(key => runs[key].includes(id));
    return { ...this.ordered(runs, owner), pinnedRuns: pinned };
  }

  pin(id: string, repository: string, color?: PinDotColor) {
    if (!id || id.startsWith("pending-") || this.snapshots.isDeleted(id)) return;
    if (color && (this.state.archivedRuns.includes(id) || !this.state.workspaceRuns[workspaceKey(repository)]?.includes(id))) return;
    this.commit({ ...this.changePin(id, repository, color),
      ...(color && this.groupVisibility(workspaceKey(repository), "置顶", false)) });
  }

  private groupVisibility(owner: string, key: string, collapsed: boolean) {
    const { collapsedRunGroups } = this.state;
    const current = collapsedRunGroups[owner] ?? [];
    if (current.includes(key) === collapsed) return {};
    const next = collapsed ? [...current, key] : current.filter(group => group !== key);
    return { collapsedRunGroups: { ...collapsedRunGroups, [owner]: next } };
  }

  setGroupCollapsed(repository: string, key: string, collapsed: boolean) {
    this.commit(this.groupVisibility(workspaceKey(repository), key, collapsed));
  }

  moveToSection(repository: string, ids: readonly string[], section: string | null) {
    const owner = workspaceKey(repository);
    const { workspaceRuns, archivedRuns, pinnedRuns, runSections, workspaceSections } = this.state;
    const name = section?.trim();
    if (section !== null && (!name || isReservedSectionName(name))) return;
    const requested = new Set(ids);
    const archived = new Set(archivedRuns);
    const moved = new Set(workspaceRuns[owner]?.filter(id => requested.has(id) && !id.startsWith("pending-") &&
      !archived.has(id) && !this.snapshots.isDeleted(id)));
    if (!moved.size) return;
    if (!name) {
      this.commit({ runSections: withoutIds(runSections, moved) });
      return;
    }

    // Moving out of Pinned is explicit. Repartition once for the entire batch
    // so the remaining pins and each section retain their relative order.
    const pinned = withoutIds(pinnedRuns, moved);
    const sections = { ...runSections };
    for (const id of moved) sections[id] = name;
    const order = pinned === pinnedRuns ? {} : this.ordered({ ...workspaceRuns,
      [owner]: partitionRunsByPinned(workspaceRuns[owner], new Set(Object.keys(pinned))),
    }, owner);
    const names = workspaceSections[owner] ?? [];
    this.commit({
      ...order, pinnedRuns: pinned, runSections: sections,
      workspaceSections: names.includes(name) ? workspaceSections : { ...workspaceSections, [owner]: [...names, name] },
      ...this.groupVisibility(owner, sectionKey(name), false),
    });
  }

  deleteSection(repository: string, name: string) {
    const owner = workspaceKey(repository);
    const { workspaceSections, workspaceRuns, runSections } = this.state;
    const names = workspaceSections[owner];
    if (!names?.includes(name)) return;
    // Include collapsed, pinned and archived members, not just visible cards.
    const members = new Set(workspaceRuns[owner]?.filter(id => runSections[id] === name));
    this.commit({
      workspaceSections: { ...workspaceSections, [owner]: names.filter(item => item !== name) },
      runSections: withoutIds(runSections, members),
      ...this.groupVisibility(owner, sectionKey(name), false),
    });
  }

  archive(id: string, repository: string) {
    if (!id || id.startsWith("pending-") || this.snapshots.isDeleted(id) || this.state.archivedRuns.includes(id)) return;
    this.commit({ ...this.changePin(id, repository, undefined, true), archivedRuns: [id, ...this.state.archivedRuns] });
  }

  unarchive = (id: string) => {
    if (this.state.archivedRuns.includes(id)) this.commit({ archivedRuns: this.state.archivedRuns.filter(item => item !== id) });
  };

  reorder(repository: string, visible: string[], from: number, to: number) {
    const { workspaceRuns, pinnedRuns } = this.state;
    const runs = reorderRunsInWorkspace(workspaceRuns, repository, visible, from, to, new Set(Object.keys(pinnedRuns)));
    if (runs !== workspaceRuns) this.commit(this.ordered(runs, workspaceKey(repository)));
  }

  // A workspace's local list can be stale. Drop that list, but only forget
  // metadata across workspaces for IDs the backend actually deleted.
  remove(ids: ReadonlySet<string>, owner?: string) {
    const s = this.state;
    const archivedRuns = s.archivedRuns.filter(id => !ids.has(id));
    this.commit({
      workspaceRuns: removeWorkspaceRuns(s.workspaceRuns, ids, owner),
      workspaceRunOrder: removeWorkspaceRuns(s.workspaceRunOrder, ids, owner),
      archivedRuns: archivedRuns.length === s.archivedRuns.length ? s.archivedRuns : archivedRuns,
      pinnedRuns: withoutIds(s.pinnedRuns, ids), runLabels: withoutIds(s.runLabels, ids),
      runSections: withoutIds(s.runSections, ids),
      workspaceSections: owner ? withoutIds(s.workspaceSections, new Set([owner])) : s.workspaceSections,
      collapsedRunGroups: owner ? withoutIds(s.collapsedRunGroups, new Set([owner])) : s.collapsedRunGroups,
      runModes: withoutIds(s.runModes, ids), runCardKeys: withoutIds(s.runCardKeys, ids),
      runLastSentAt: withoutIds(s.runLastSentAt, ids), runUpdatedAt: withoutIds(s.runUpdatedAt, ids),
    }, { transient: !owner && [...ids].every(id => id.startsWith("pending-")) });
  }
}

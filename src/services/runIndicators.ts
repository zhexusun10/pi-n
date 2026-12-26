import type { ConversationSummary, Execution, RuntimeActivity, Snapshot } from "../types";
import { plannerRunning, runHasActiveExecutions, runHasLiveWork, summaryHasWriter } from "../lib/runPhase";
import { snapshotEventSequence } from "./snapshotOrdering";
import { runCompletionEvidence, type RunCompletionEvidence } from "./runCompletion";

export interface RunIndicator {
  unread: boolean;
  phase: string;
  working: boolean;
  waitingForBash?: boolean;
  completion?: string;
  usageProviders?: readonly string[];
}

// Prefer the actual running models over future role settings. Retain the
// providers at settlement, when completed executions no longer look active.
function usageProviders(snapshot: Snapshot, previous?: readonly string[], completed?: RunCompletionEvidence["source"]) {
  const config = snapshot.modelConfig ?? snapshot.config;
  const providers = new Set<string>();
  const add = (model?: string) => {
    if (model?.includes("/")) providers.add(model.split("/", 1)[0]);
  };
  if (plannerRunning(snapshot) || snapshot.phase === "planning" || completed?.kind === "planning") {
    add(snapshot.planning?.roles?.planner?.model || config?.roleModels?.planner?.model || config?.model);
  }
  const worker = config?.roleModels?.nodeAgent?.model || config?.model;
  const completedId = completed?.kind === "execution" ? completed.executionId : undefined;
  for (const e of snapshot.executions ?? []) {
    if (e.status === "running" || e.id === completedId) add(e.metrics?.model || snapshot.nodes?.[e.node]?.modelConfig?.model || worker);
  }
  for (const e of snapshot.mergers ?? []) {
    if (e.status === "running" || e.id === completedId) add(e.metrics?.model || worker);
  }
  if (!providers.size) add(worker);
  if (!providers.size || (previous?.length === providers.size && previous.every(id => providers.has(id)))) return previous;
  return [...providers];
}

// Activity can change after a snapshot falls out of the LRU. Retain only the
// identity of a sole writer whose wait may pause the sidebar, never polling.
const planner = Symbol('planner');
type BashOwner = string | typeof planner | undefined;
function soleBashOwner(snapshot: Snapshot): BashOwner {
  const facts = snapshot.activityFacts;
  if (facts?.publishing || ['publishing', 'merging', 'launching_result'].includes(snapshot.phase)) return;
  if (plannerRunning(snapshot) || snapshot.phase === 'planning') {
    return runHasActiveExecutions(snapshot) ? undefined : planner;
  }
  if (facts?.mergerRunning || facts?.resultRunning || facts?.executionRunning === false ||
      snapshot.mergers?.some(e => e.status === 'running') || snapshot.resultExecution?.status === 'running') return;
  let owner: string | undefined;
  for (const execution of snapshot.executions ?? []) {
    if (execution.status !== 'running') continue;
    if (owner !== undefined) return;
    owner = execution.id;
  }
  return owner;
}
function onlyWaitingForBash(owner: BashOwner, activity: RuntimeActivity[]) {
  if (owner === undefined || activity.length !== 1) return false;
  const wait = activity[0];
  return owner === planner ? wait.kind === 'planner_bash_wait' : wait.kind === 'bash_wait' && wait.nodes.includes(owner);
}
interface Entry extends RunIndicator {
  durableWorking: boolean;
  bashOwner?: BashOwner;
  latestCompletion?: RunCompletionEvidence;
  awaitingReview?: boolean;
  observedSequence?: number;
}
type Entries = Record<string, Entry>;
type Summary = Pick<ConversationSummary, "runId" | "phase" | "hasActiveExecutions" | "plannerRunning">;

export function mergeSummaryIndicators(previous: Entries, summaries: Iterable<Summary>, local: ReadonlySet<string>) {
  let next = previous;
  for (const summary of summaries) {
    const { runId, phase } = summary;
    if (!runId || !phase) continue;
    const durableWorking = runHasLiveWork(phase) || summaryHasWriter(summary);
    const working = durableWorking || local.has(runId);
    const current = next[runId];
    const resetWait = current?.bashOwner !== undefined && (current.phase !== phase || !durableWorking ||
      (current.bashOwner === planner ? summary.hasActiveExecutions : summary.plannerRunning));
    if (!resetWait && current?.phase === phase && current.durableWorking === durableWorking && current.working === working) continue;
    if (next === previous) next = { ...previous };
    next[runId] = { ...current, unread: current?.unread ?? false, phase, durableWorking, working,
      ...(resetWait ? { bashOwner: undefined, waitingForBash: false } : {}) };
  }
  return next;
}

// Renames and model preferences advance the durable cursor without adding
// conversation activity. Check the entire new suffix, not just its last event.
function hasNewActivity(snapshot: Snapshot, since: number) {
  if (since < 0) return false;
  for (let i = snapshot.events.length - 1; i >= 0; i--) {
    const { sequence, type } = snapshot.events[i];
    if (sequence <= since) break;
    if (type !== "conversation_renamed" && type !== "conversation_models_updated" && type !== "node_model_override_updated") return true;
  }
  return false;
}

function activityKey(snapshot: Snapshot) {
  const work = (executions: Execution[] = []) => executions.map(e => `${e.id}:${e.status}:${e.outputBytes ?? 0}`).join(",");
  return [snapshot.phase, snapshot.approved,
    work(snapshot.executions), work(snapshot.mergers), snapshot.publication?.status ?? ""].join("|");
}

/** Sidebar projection. Activity fingerprints decide unread, never which response wins. */
export class RunIndicators {
  private entries: Entries = {};
  private readonly activity = new Map<string, string>();
  private readonly local = new Map<unknown, string>();
  private readonly listeners = new Set<() => void>();
  get = () => this.entries;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private set(next: Entries) {
    if (this.entries === next) return;
    this.entries = next;
    this.listeners.forEach(listener => listener());
  }
  seed(summaries: Iterable<Summary>) { this.set(mergeSummaryIndicators(this.entries, summaries, new Set(this.local.values()))); }
  private hasLocal(id: string) {
    for (const owner of this.local.values()) if (owner === id) return true;
    return false;
  }
  // Activity-only polls need not carry a new snapshot or change its version.
  updateActivity(id: string, activity: RuntimeActivity[]) {
    const prev = this.entries[id];
    if (!prev) return;
    const waitingForBash = onlyWaitingForBash(prev.bashOwner, activity);
    if (!!prev.waitingForBash !== waitingForBash) {
      this.set({ ...this.entries, [id]: { ...prev, waitingForBash } });
    }
  }
  observe(snapshot: Snapshot, viewed: boolean, activity: RuntimeActivity[] = [], summarySequence = -1) {
    const id = snapshot.runId;
    if (!id) return;
    const priorKey = this.activity.get(id), key = activityKey(snapshot);
    this.activity.set(id, key);
    const prev = this.entries[id];
    const local = this.hasLocal(id), durableWorking = runHasLiveWork(snapshot.phase, snapshot), working = durableWorking || local;
    const bashOwner = soleBashOwner(snapshot);
    const waitingForBash = onlyWaitingForBash(bashOwner, activity);
    const evidence = durableWorking ? undefined : runCompletionEvidence(snapshot);
    const priorCompletion = prev?.latestCompletion;
    // Superseding a result can expose an older success in the event log. Do
    // not treat that as another completion, or forget the prior watermark.
    const advanced = evidence && evidence.key !== priorCompletion?.key && evidence.sequence >= (priorCompletion?.sequence ?? 0);
    const latestCompletion = advanced ? evidence : priorCompletion;
    const observedSequence = snapshotEventSequence(snapshot);
    // The first read of a historical Run is a baseline. A fresh Planner or a
    // fast retry can settle before we poll its running snapshot.
    const fastLocalTurn = local && (prev?.observedSequence === undefined
      ? prev?.phase === "planning"
      : evidence && evidence.sequence > prev.observedSequence);
    // Preserve a sampled handoff across a review that can start and finish
    // between polls. An unclaimed review has no live writer after a restart.
    const awaitingReview = snapshot.reviewState?.status === "pending";
    const completion = advanced && (prev?.durableWorking || prev?.awaitingReview || priorCompletion || fastLocalTurn)
      ? evidence.key : prev?.completion;
    // A turn known to be running can finish before its first full snapshot.
    const justCompleted = completion !== prev?.completion;
    const unread = !viewed && (prev?.unread || justCompleted || (priorKey !== undefined && priorKey !== key) ||
      hasNewActivity(snapshot, prev?.observedSequence ?? summarySequence));
    const completed = justCompleted ? evidence?.source : undefined;
    const providers = durableWorking || completed || (!prev?.usageProviders && (working || completion))
      ? usageProviders(snapshot, prev?.usageProviders, completed) : prev?.usageProviders;
    if (prev?.usageProviders === providers && prev?.phase === snapshot.phase && prev.working === working && prev.durableWorking === durableWorking &&
      prev.bashOwner === bashOwner && !!prev.waitingForBash === waitingForBash &&
      prev.unread === unread && prev.awaitingReview === awaitingReview && prev.observedSequence === observedSequence &&
      prev.latestCompletion === latestCompletion && prev.completion === completion) return;
    this.set({ ...this.entries, [id]: { phase: snapshot.phase, unread, durableWorking, working, bashOwner, waitingForBash, latestCompletion, completion, awaitingReview, observedSequence, usageProviders: providers } });
  }
  clearRunUnread = (id: string) => {
    if (this.entries[id]?.unread) this.set({ ...this.entries, [id]: { ...this.entries[id], unread: false } });
  };
  private syncLocal(id: string) {
    const prev = this.entries[id];
    const working = Boolean(prev?.durableWorking || this.hasLocal(id));
    if (prev?.working !== working) this.set({ ...this.entries, [id]: {
      ...(prev ?? { phase: "planning", unread: false, durableWorking: false }), working,
    } });
  }
  beginLocalWork = (token: unknown, id: string) => {
    if (!id) return;
    const old = this.local.get(token);
    this.local.set(token, id);
    if (old && old !== id) this.syncLocal(old);
    this.syncLocal(id);
  };
  endLocalWork = (token: unknown) => {
    const id = this.local.get(token);
    if (id && this.local.delete(token)) this.syncLocal(id);
  };
  transferLocalWork = (from: string, to: string) => {
    if (!from || !to || from === to) return;
    for (const [token, id] of this.local) if (id === from) this.local.set(token, to);
    this.remove(from);
    if (this.hasLocal(to)) this.syncLocal(to);
  };
  remove(id: string) {
    this.activity.delete(id);
    for (const [token, owner] of this.local) if (owner === id) this.local.delete(token);
    if (!(id in this.entries)) return;
    const next = { ...this.entries };
    delete next[id];
    this.set(next);
  }
}

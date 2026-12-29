import type { ConversationModelConfig, ConversationSummary, RuntimeActivity, WireSnapshot } from "../types";
import { plannerRunning, runHasActiveExecutions } from "../lib/runPhase";
import { runCompletionEvidence, sameCompletion, type RunCompletionEvidence } from "./runCompletion";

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
function usageProviders(snapshot: WireSnapshot, previous?: readonly string[], completed?: RunCompletionEvidence["source"]) {
  const config: ConversationModelConfig | null = snapshot.modelConfig ?? snapshot.config;
  const providers = new Set<string>();
  const add = (model?: string) => {
    if (model?.includes("/")) providers.add(model.split("/", 1)[0]);
  };
  if (snapshot.planType === "graph" && (plannerRunning(snapshot) || snapshot.phase === "planning" || completed?.kind === "planning")) {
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
function soleBashOwner(snapshot: WireSnapshot): BashOwner {
  const facts = snapshot.activityFacts;
  if (facts.publishing || snapshot.phase === 'launching_result') return;
  if (plannerRunning(snapshot) || snapshot.phase === 'planning') {
    return runHasActiveExecutions(snapshot) ? undefined : planner;
  }
  if (facts.mergerRunning || facts.resultRunning || !facts.executionRunning) return;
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
  // Current authority can disappear while the last announced marker remains.
  notice?: RunCompletionEvidence;
  observedSequence?: number;
}
type Entries = Record<string, Entry>;
type Summary = Pick<ConversationSummary, "runId" | "phase" | "live" | "hasActiveExecutions" | "plannerRunning" | "lastSequence">;

export function mergeSummaryIndicators(previous: Entries, summaries: Iterable<Summary>, local: ReadonlySet<string>) {
  let next = previous;
  for (const summary of summaries) {
    const { runId, phase } = summary;
    if (!runId || !phase) continue;
    const durableWorking = summary.live === true;
    const working = durableWorking || local.has(runId);
    const current = next[runId];
    // Only the initial index establishes history. Refreshing the sidebar
    // cannot consume a result before its first authoritative poll.
    const observedSequence = current?.observedSequence ?? summary.lastSequence;
    const resetWait = current?.bashOwner !== undefined && (current.phase !== phase || !durableWorking ||
      (current.bashOwner === planner ? summary.hasActiveExecutions : summary.plannerRunning));
    if (!resetWait && current?.phase === phase && current.durableWorking === durableWorking &&
        current.working === working && current.observedSequence === observedSequence) continue;
    if (next === previous) next = { ...previous };
    next[runId] = { ...current, unread: current?.unread ?? false, phase, durableWorking, working,
      ...(observedSequence !== undefined ? { observedSequence } : {}),
      ...(resetWait ? { bashOwner: undefined, waitingForBash: false } : {}) };
  }
  return next;
}

export class RunIndicators {
  private entries: Entries = {};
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
  observe(snapshot: WireSnapshot, viewed: boolean, activity: RuntimeActivity[] = [], summarySequence = -1) {
    const id = snapshot.runId;
    if (!id) return;
    const prev = this.entries[id];
    const local = this.hasLocal(id), durableWorking = snapshot.capabilities.live, working = durableWorking || local;
    const bashOwner = soleBashOwner(snapshot);
    const waitingForBash = onlyWaitingForBash(bashOwner, activity);
    const evidence = runCompletionEvidence(snapshot);
    const notice = sameCompletion(prev?.notice, evidence) ? prev?.notice : evidence;
    // A first historical read establishes a baseline, including hidden events.
    // A running summary or new local Planner may predate the very first poll.
    const since = prev?.observedSequence ?? summarySequence;
    const observedSequence = Math.max(since, snapshot.eventCursor);
    const terminal = snapshot.turnOutcome.sequence;
    const fresh = terminal !== undefined && (since >= 0 ? terminal > since :
      !!prev?.durableWorking || (local && prev?.phase === "planning"));
    const completion = fresh && notice ? notice.key : prev?.completion;
    // A pause is also locally unread. Neither pauses nor silent terminal
    // outcomes (including failures) authorize a system notification.
    const paused = snapshot.phase === "paused" && !!prev && prev.phase !== "paused" && !durableWorking;
    const unread = !viewed && (!!prev?.unread || fresh || paused);
    const completed = fresh ? notice?.source : undefined;
    const providers = durableWorking || completed || (!prev?.usageProviders && (working || completion))
      ? usageProviders(snapshot, prev?.usageProviders, completed) : prev?.usageProviders;
    if (prev?.usageProviders === providers && prev?.phase === snapshot.phase && prev.working === working && prev.durableWorking === durableWorking &&
      prev.bashOwner === bashOwner && !!prev.waitingForBash === waitingForBash &&
      prev.unread === unread && prev.observedSequence === observedSequence &&
      prev.notice === notice && prev.completion === completion) return;
    this.set({ ...this.entries, [id]: { phase: snapshot.phase, unread, durableWorking, working, bashOwner, waitingForBash, notice, completion, observedSequence, usageProviders: providers } });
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
    for (const [token, owner] of this.local) if (owner === id) this.local.delete(token);
    if (!(id in this.entries)) return;
    const next = { ...this.entries };
    delete next[id];
    this.set(next);
  }
}

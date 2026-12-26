import { emptySnapshot, type ConversationSummary, type RuntimeActivity, type Snapshot } from "../types";
import type { NavigationRead } from "./runQueries";
import type { SnapshotPollResponse } from "./apiContract.generated";
import { BoundedLruCache, utf8Bytes } from "../lib/BoundedLruCache";
import { runHasWriter, runHasLiveWork, summaryHasWriter } from "../lib/runPhase";
import { decisionVersion } from "../../engine/contracts/run-decision";
import { optimisticProjection, permissionSource } from "../lib/runCapabilities";
import { shareJson } from "./structuralSharing";
import { shareProjection } from "./snapshotDelta";
import { RunIndicators } from "./runIndicators";

const noActivity: RuntimeActivity[] = [];
const failedPollDelay = (attempt: number) => Math.min(8_000, 750 * 2 ** Math.min(attempt - 1, 4));
const newShard = () => ({
  revision: 0, sequence: -1, summarySequence: -1, projected: false, revokedPreview: false, phase: "", writer: false, live: false, activity: noActivity, activityRevision: 0,
  suspended: false, version: null as string | null, pending: null as { version?: string; activity?: symbol } | null,
  ticket: null as symbol | null, retryAt: 0, failedPolls: 0, busyPolls: 0,
  // Only a successful, versioned read advances the watchdog. A view switch
  // alone, aborted reads and superseded tickets must not postpone it.
  watchdogBase: performance.now(),
});
type Shard = ReturnType<typeof newShard>;
type ViewPolicy = "select" | "if-viewed" | "background";
interface CommitOptions { view?: ViewPolicy; holdDraft?: boolean; since?: number }
interface Base { version: string | null; snapshot: Snapshot; bytes: number }
interface PollTicket {
  id: string; token: symbol; since: number; pending: Shard["pending"]; version: string | null; base?: Base;
}

// Delta costs are proportional to changed fields, not the size of the entire event log.
function projectionBytes(snapshot: Snapshot, base?: Base, delta?: SnapshotPollResponse["delta"]) {
  const fields = (object: object) => Object.entries(object).reduce((sum, [key, value]) =>
    sum + utf8Bytes(JSON.stringify({ [key]: value })), 0);
  if (!base || !delta) return 2 + fields(snapshot);
  let bytes = base.bytes + fields(delta.set);
  const prior = base.snapshot as unknown as Record<string, unknown>;
  for (const key of new Set([...Object.keys(delta.set), ...delta.removed])) {
    if (Object.hasOwn(prior, key)) bytes -= utf8Bytes(JSON.stringify({ [key]: prior[key] }));
  }
  for (const patch of delta.executionUpdates ?? []) {
    const before = (patch.merger ? base.snapshot.mergers : base.snapshot.executions)![patch.index];
    const { outputBytes, pid, metrics } = patch;
    bytes += fields({ outputBytes, pid }) - fields({ outputBytes: before.outputBytes, pid: before.pid });
    if (metrics !== undefined) bytes += fields({ metrics }) - fields({ metrics: before.metrics });
  }
  if (delta.events.length) bytes += utf8Bytes(JSON.stringify(delta.events)) - 2 + (base.snapshot.events.length ? 1 : 0);
  return Math.max(0, bytes);
}

/** One session's durable Run projections. A view/draft is never a wire delta base.
 * Opaque HTTP versions acknowledge reads; event sequences order durable content;
 * local revisions fence concurrent reads even when the server sequence is unchanged. */
export class RunSnapshotStore {
  private readonly shards = new Map<string, Shard>();
  private readonly deleted = new Set<string>();
  private readonly projections = new BoundedLruCache<string, Base>(entry => entry.bytes, 64, 16 * 1024 * 1024);
  private readonly viewListeners = new Set<() => void>();
  private readonly commitListeners = new Set<(snapshot: Snapshot) => void>();
  private readonly wakeListeners = new Set<(id: string) => void>();
  readonly indicators = new RunIndicators();
  private clock = 0;
  private view: Snapshot;
  private windowFocused = true;
  // Keep the viewed durable base even when it exceeds the shared LRU budget.
  // Never derive a version or a base from the displayed Planner draft.
  private viewedDurable?: Base;

  constructor(initial: Snapshot) {
    this.view = initial;
    if (initial.runId) this.commit(initial);
  }
  private shard(id: string) {
    let shard = this.shards.get(id);
    if (!shard) this.shards.set(id, shard = newShard());
    return shard;
  }
  status(id: string): Readonly<Shard> { return this.shard(id); }
  // The sidebar watermark avoids loading untouched history on reconnect. It
  // never acknowledges a poll, supplies a delta base or fences a first open.
  knownSequence(id: string) {
    const shard = this.shard(id);
    return shard.sequence >= 0 ? shard.sequence : shard.summarySequence;
  }
  capture = () => this.clock;
  private durable(id: string) {
    return this.projections.get(id) ?? (this.viewedDurable?.snapshot.runId === id ? this.viewedDurable : undefined);
  }
  latest = (id: string) => this.durable(id)?.snapshot;
  isDeleted = (id: string) => this.deleted.has(id);
  getView = () => this.view;
  getActivity = () => this.shards.get(this.view.runId)?.activity ?? noActivity;
  subscribeView = (listener: () => void) => this.subscribe(this.viewListeners, listener);
  onCommit = (listener: (snapshot: Snapshot) => void) => this.subscribe(this.commitListeners, listener);
  onWake = (listener: (id: string) => void) => this.subscribe(this.wakeListeners, listener);
  private subscribe<T>(listeners: Set<T>, listener: T) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }
  // A selected conversation can still receive unread updates while minimized.
  setWindowFocused(focused: boolean) {
    this.windowFocused = focused;
    if (focused) this.indicators.clearRunUnread(this.view.runId);
  }
  // Navigation resets and Planner previews change only the displayed projection.
  updateView = (action: Snapshot | ((previous: Snapshot) => Snapshot)) => {
    const previous = this.view;
    const next = typeof action === "function" ? action(previous) : action;
    if (this.isDeleted(next.runId)) return;
    const shard = this.shards.get(next.runId);
    const preview = optimisticProjection(previous, next, !!(shard?.projected || shard?.revokedPreview));
    // An optimistic promotion can refer to a Run with no durable base yet.
    // Navigating away and back must not turn the revoked view into a legacy one.
    if (preview.runId && permissionSource(preview) === "revoked") this.shard(preview.runId).revokedPreview = true;
    this.showView(preview);
  };
  private showView(next: Snapshot) {
    if (this.isDeleted(next.runId)) return;
    const value = this.view.runId === next.runId ? shareProjection(this.view, next) : next;
    if (value === this.view) return;
    if (value.runId !== this.view.runId) this.viewedDurable = this.durable(value.runId);
    this.view = value;
    if (this.windowFocused) this.indicators.clearRunUnread(value.runId);
    this.viewListeners.forEach(listener => listener());
  }
  private display(base: Base, { view, holdDraft }: CommitOptions) {
    const { snapshot } = base;
    if (view !== "select" && this.view.runId !== snapshot.runId) return;
    this.viewedDurable = base;
    if (view === "background") return;
    this.shard(snapshot.runId).revokedPreview = false;
    this.showView(holdDraft && this.view.runId === snapshot.runId ? {
      ...snapshot, graph: this.view.graph, plan: this.view.plan,
    } : snapshot);
  }
  private publish(snapshot: Snapshot, options: CommitOptions, poll?: { ticket?: PollTicket; result: SnapshotPollResponse }) {
    if (this.isDeleted(snapshot.runId)) return false;
    const shard = this.shard(snapshot.runId);
    // A full response can race a versioned read, just as a delta can.
    // Once a Run has supplied permissions, a legacy response cannot revoke
    // their ownership and silently re-enable phase-based controls.
    const source = permissionSource(snapshot);
    if (source === "revoked" || (shard.projected && source !== "current")) return false;
    const sequence = decisionVersion(snapshot);
    if (sequence < shard.sequence || (sequence === shard.sequence && options.since !== undefined && shard.revision > options.since)) return false;
    const previous = this.latest(snapshot.runId);
    if (previous) snapshot = shareProjection(previous, snapshot);
    shard.revision = ++this.clock;
    shard.sequence = sequence;
    shard.projected = source === "current";
    shard.phase = snapshot.phase;
    shard.writer = runHasWriter(snapshot);
    shard.live = runHasLiveWork(snapshot.phase, snapshot);
    shard.suspended = false;
    shard.retryAt = shard.failedPolls = shard.busyPolls = 0;
    const base = { snapshot, version: poll?.result.version ?? null,
      bytes: projectionBytes(snapshot, poll?.ticket?.base, poll?.result.delta) };
    this.projections.set(snapshot.runId, base);
    this.display(base, options);
    this.indicators.observe(snapshot, this.windowFocused && this.view.runId === snapshot.runId,
      poll ? poll.result.activity : shard.activity, shard.summarySequence);
    this.commitListeners.forEach(listener => listener(snapshot));
    return true;
  }
  /** An accepted operation/open supersedes outstanding polls, even at equal sequence. */
  commit = (snapshot: Snapshot, options: CommitOptions = {}) => {
    if (!this.publish(snapshot, options)) return false;
    if (!this.isDeleted(snapshot.runId)) this.invalidate(snapshot.runId);
    return true;
  };
  /** A superseded receipt or read may still select the newest durable
   * projection. Leave that projection's version and poll ownership intact. */
  selectLatest(id: string, belongs: (snapshot: Snapshot) => boolean, holdDraft = false) {
    const latest = this.durable(id);
    if (this.isDeleted(id) || !latest || !belongs(latest.snapshot)) return null;
    this.display(latest, { view: "select", holdDraft });
    return latest;
  }
  /** A slow navigation may select a newer projection already observed by a poll. */
  selectRead(read: Snapshot | NavigationRead, since: number, belongs: (snapshot: Snapshot) => boolean) {
    const snapshot = "snapshot" in read ? read.snapshot : read;
    if (!belongs(snapshot) || this.isDeleted(snapshot.runId)) return null;
    if ("snapshot" in read) {
      const shard = this.shard(snapshot.runId);
      // An unchanged poll can already have acknowledged an activity hint
      // while this navigation was in flight, without replacing the snapshot.
      const result = shard.version === read.version && shard.activityRevision > since
        ? { ...read, activity: shard.activity } : read;
      if (this.publish(snapshot, { since, view: "select" }, { result })) {
        // The superseded poll may already have seen more output without
        // an event or a push. Recheck the accepted cursor once in that case.
        if (shard.ticket) shard.pending ??= {};
        shard.ticket = null;
        shard.version = result.version;
        shard.watchdogBase = performance.now();
        this.setActivity(snapshot.runId, result.activity);
        this.wakeListeners.forEach(listener => listener(snapshot.runId));
        return snapshot;
      }
    } else if (this.commit(snapshot, { since, view: "select" })) return snapshot;
    const latest = this.selectLatest(snapshot.runId, belongs);
    if (!latest) return null;
    // A poll that finished during navigation may have started earlier.
    // Output can advance without a new event, and opaque versions have no order.
    if ("snapshot" in read && latest.version && latest.version !== read.version &&
        decisionVersion(snapshot) === decisionVersion(latest.snapshot) && !this.status(snapshot.runId).pending) {
      this.push(snapshot.runId);
    }
    return latest.snapshot;
  }
  /** A preview never becomes a delta base. Restore the latest durable graph
   * on detach, even when the server has not changed since the last poll. */
  releaseDraft(id: string) {
    if (this.view.runId !== id || this.isDeleted(id)) return;
    const base = this.durable(id);
    if (base) return this.display(base, {});
    // Eviction can leave a cursor but no graph to restore. Retire any
    // conditional read too, or its unchanged reply could reinstall the cursor.
    const shard = this.shard(id);
    if (shard.version) shard.ticket = shard.version = null;
    this.push(id);
  }
  private invalidate(id: string) {
    const shard = this.shard(id);
    shard.version = null;
    shard.ticket = null;
    if (shard.live) shard.pending = {};
    this.wakeListeners.forEach(listener => listener(id));
  }
  seedSummaries(summaries: Iterable<ConversationSummary>, since: number) {
    const accepted = [];
    for (const summary of summaries) {
      if (!summary.runId || !summary.phase || this.isDeleted(summary.runId)) continue;
      const shard = this.shard(summary.runId);
      if (shard.revision > since) continue;
      if (shard.projected && (summary.lastSequence ?? -1) <= shard.sequence) {
        // A reappearing Run needs a fresh read, even when its cursor did
        // not advance. The index still cannot override its permissions.
        if (shard.suspended) {
          shard.suspended = false;
          this.push(summary.runId);
        }
        continue;
      }
      accepted.push(summary);
      shard.phase = summary.phase;
      shard.summarySequence = summary.lastSequence ?? -1;
      shard.writer = summaryHasWriter(summary);
      shard.live = shard.writer || runHasLiveWork(summary.phase);
      shard.suspended = false;
      shard.ticket = null;
      // A conversation index read can update status without acknowledging a snapshot.
      if (shard.failedPolls || shard.busyPolls) continue;
      shard.version = null;
      // The index has no workspace choices. Check a Compile follow-up once
      // to distinguish pending write-back from a settled legacy conversation.
      if (shard.live ||
          (summary.phase === "followup" && summary.planType === "graph")) this.push(summary.runId);
    }
    this.indicators.seed(accepted);
  }
  suspend = (id: string) => {
    const shard = this.shard(id);
    Object.assign(shard, { suspended: true, phase: "", writer: false, live: false, activity: noActivity, version: null, ticket: null, pending: null,
      retryAt: 0, failedPolls: 0, busyPolls: 0, revision: ++this.clock });
    this.indicators.clearRunUnread(id);
    this.indicators.updateActivity(id, noActivity);
    if (id === this.view.runId) this.viewListeners.forEach(listener => listener());
  };
  remove = (id: string) => {
    if (!id || this.isDeleted(id)) return;
    this.deleted.add(id);
    this.shards.delete(id);
    this.projections.delete(id);
    if (id === this.view.runId) this.updateView(emptySnapshot);
    this.indicators.remove(id);
    this.wakeListeners.forEach(listener => listener(id));
  };
  push = (id: string, version?: string) => {
    if (this.isDeleted(id)) return;
    const shard = this.shard(id);
    if (shard.suspended || (version && shard.version === version)) return;
    // An activity change has no durable version. Only a read started after
    // that push may acknowledge it, even if a versioned push follows it.
    shard.pending = { version, activity: version === '' ? Symbol('activity') : shard.pending?.activity };
    this.wakeListeners.forEach(listener => listener(id));
  };
  beginPoll(id: string, now = performance.now()): PollTicket | null {
    if (this.isDeleted(id)) return null;
    const shard = this.shard(id);
    if (shard.suspended || now < shard.retryAt) return null;
    const token = shard.ticket = Symbol();
    // The unscoped endpoint can change Runs; never borrow a named Run's base.
    const base = id && shard.version ? this.durable(id) : undefined;
    return { id, token, since: this.clock, pending: shard.pending, version: shard.version,
      base: base?.version === shard.version ? base : undefined };
  }
  current(ticket: PollTicket) { return this.shards.get(ticket.id)?.ticket === ticket.token; }
  cancelPoll(ticket: PollTicket) {
    // Retire just this read without acknowledging pending invalidations or advancing backoff.
    if (this.current(ticket)) this.shard(ticket.id).ticket = null;
  }
  private deferPoll(shard: Shard, now: number) {
    shard.ticket = null;
    shard.pending ??= {};
    shard.retryAt = now + failedPollDelay(++shard.failedPolls);
  }
  /** A push or lane resubscription cannot bypass this Run's failure backoff.
   * Keep its last acknowledged base and any newer push until a successful read. */
  failPoll(ticket: PollTicket, now = performance.now()) {
    if (this.current(ticket)) this.deferPoll(this.shard(ticket.id), now);
  }
  finishPoll(ticket: PollTicket, result: SnapshotPollResponse, heldId = "", now = performance.now()) {
    if (!this.current(ticket)) return;
    const { id } = ticket;
    const shard = this.shard(id);
    if (result.snapshot && id && result.snapshot.runId !== id) throw new Error("Snapshot Run does not match its requested Run");
    shard.ticket = null;
    if (result.busy) {
      shard.pending ??= {};
      // One fast retry for short lock contention, then leave room for the writer.
      const busyDelay = 50 * 2 ** Math.min(shard.busyPolls++, 4);
      shard.retryAt = now + Math.max(busyDelay, shard.failedPolls ? failedPollDelay(shard.failedPolls) : 0);
      this.setActivity(id, result.activity);
      return;
    }
    const snapshot = result.snapshot;
    const held = !!heldId && (heldId === id || heldId === snapshot?.runId);
    if (snapshot?.runId && !this.isDeleted(snapshot.runId)) {
      if (!this.publish(snapshot, { since: ticket.since, holdDraft: held }, { ticket, result })) {
        // An obsolete projection cannot acknowledge a push. Re-read in full,
        // but keep the retry fence even when a push wakes this lane early.
        shard.version = null;
        this.deferPoll(shard, now);
        return;
      }
      if (!id) {
        const owner = this.shard(snapshot.runId);
        owner.version = owner.ticket = null;
      }
    } else if (!snapshot && id) {
      shard.activityRevision = ++this.clock;
    }
    shard.retryAt = shard.failedPolls = shard.busyPolls = 0;
    shard.watchdogBase = now;
    shard.version = held && !id ? null : result.version;
    if (shard.pending === ticket.pending || (result.version && shard.pending?.version === result.version &&
      shard.pending.activity === ticket.pending?.activity)) shard.pending = null;
    this.setActivity(snapshot?.runId || id, result.activity);
  }
  private setActivity(id: string, incoming: RuntimeActivity[] = noActivity) {
    if (!id || this.isDeleted(id)) return;
    const shard = this.shard(id);
    const activity = shareJson(shard.activity, incoming);
    if (activity === shard.activity) return;
    shard.activity = activity;
    this.indicators.updateActivity(id, activity);
    if (this.view.runId === id) this.viewListeners.forEach(listener => listener());
  }
}

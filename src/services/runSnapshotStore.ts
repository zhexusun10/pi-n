import { emptySnapshot, type ConversationSummary, type RuntimeActivity, type Snapshot, type WireSnapshot } from "../types";
import type { NavigationRead } from "./runQueries";
import type { SnapshotPollResponse } from "./apiContract.generated";
import { BoundedLruCache, utf8Bytes } from "../lib/BoundedLruCache";
import { runHasWriter, runHasLiveWork, summaryHasWriter } from "../lib/runPhase";
import { revokeDecisions } from "../lib/runCapabilities";
import { connectionApi } from "./backend/connection";
import { currentObservationOrder, nextObservation } from "./observationOrder";
import { shareJson } from "./structuralSharing";
import { checkSnapshotOrder, shareProjection, validObservation, validateRunSnapshot } from "./snapshotDelta";
import { RunIndicators } from "./runIndicators";

const noActivity: RuntimeActivity[] = [];
const failedPollDelay = (attempt: number) => Math.min(8_000, 750 * 2 ** Math.min(attempt - 1, 4));
const newShard = () => ({
  revision: 0, sequence: -1, summarySequence: -1, phase: "", writer: false, live: false, activity: noActivity,
  suspended: false, version: null as string | null, pending: null as { version?: string; activity?: symbol } | null,
  ticket: null as symbol | null, retryAt: 0, failedPolls: 0, busyPolls: 0,
  // Only a successful, versioned read advances the watchdog. A view switch
  // alone, aborted reads and superseded tickets must not postpone it.
  watchdogBase: performance.now(),
});
type Shard = ReturnType<typeof newShard>;
type ViewPolicy = "select" | "if-viewed" | "background";
interface CommitOptions { view?: ViewPolicy; holdDraft?: boolean; since?: number }
interface Base { connectionStart: number; version: string | null; snapshot: WireSnapshot; bytes: number }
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
  private connectionStart = connectionApi.started;
  private lifetime = connectionApi.lifetime;
  private view: Snapshot;
  private windowFocused = true;
  // Keep the viewed durable base even when it exceeds the shared LRU budget.
  // Never derive a version or a base from the displayed Planner draft.
  private viewedDurable?: Base;

  constructor(initial: Snapshot) {
    this.view = emptySnapshot;
    if (!initial.runId || !this.commit(initial, { view: "select" })) this.updateView(initial);
  }
  private shard(id: string) {
    let shard = this.shards.get(id);
    if (!shard) this.shards.set(id, shard = newShard());
    return shard;
  }
  status(id: string): Readonly<Shard> {
    return this.isDeleted(id) ? newShard() : this.shard(id);
  }
  // The sidebar watermark avoids loading untouched history on reconnect. It
  // never acknowledges a poll, supplies a delta base or fences a first open.
  knownSequence(id: string) {
    const shard = this.status(id);
    return shard.sequence >= 0 ? shard.sequence : shard.summarySequence;
  }
  // Keep the durable watermark across reconnects, never the opaque HTTP
  // cursor. Check lazily so a discarded store needs no global subscription.
  get connection() {
    if (this.lifetime.aborted) {
      this.lifetime = connectionApi.lifetime;
      this.connectionStart = connectionApi.started;
      for (const shard of this.shards.values()) {
        // A transport failure may itself rotate the connection. Preserve
        // per-Run backoff rather than spinning a fresh request on each drop.
        if (shard.ticket) this.deferPoll(shard, performance.now());
        shard.version = null;
        if (shard.pending) shard.pending = {};
      }
    }
    return this.lifetime;
  }
  capture = () => {
    void this.connection;
    return currentObservationOrder();
  };
  connected(since: number) {
    return !this.connection.aborted && since >= this.connectionStart && since <= currentObservationOrder();
  }
  // A negative lookup has no event cursor. It can invalidate a card or
  // correct its workspace only while the observation it started on stands.
  ownsLookup(id: string, since: number) {
    return this.connected(since) && !this.isDeleted(id) && (this.shards.get(id)?.revision ?? 0) <= since;
  }
  private durable(id: string) {
    return this.projections.get(id) ?? (this.viewedDurable?.snapshot.runId === id ? this.viewedDurable : undefined);
  }
  latest = (id: string) => this.durable(id)?.snapshot;

  /** A detached operation cannot overwrite a concurrent read. Its verified
   * receipt may still prove ownership of a local effect if no later Run
   * commit has revoked it. Never fall back past an evicted newer snapshot. */
  receiptOwner(receipt: WireSnapshot, since: number) {
    const { runId, eventCursor } = receipt;
    if (!this.connected(since) || this.isDeleted(runId)) return;
    const { sequence, suspended } = this.status(runId);
    if (suspended) return;
    const latest = this.latest(runId);
    if (latest && latest.eventCursor >= eventCursor) return latest;
    return sequence <= eventCursor ? receipt : undefined;
  }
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
    if (next === previous || this.isDeleted(next.runId)) return;
    this.showView(next === emptySnapshot ? next : revokeDecisions(next));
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
    // Attaching a stream does not itself create a preview. Use the exact
    // durable object when there is no overlay (including first admission).
    const overlay = holdDraft && this.view.runId === snapshot.runId &&
      (shareJson(snapshot.graph, this.view.graph) !== snapshot.graph || shareJson(snapshot.plan, this.view.plan) !== snapshot.plan);
    this.showView(overlay ? revokeDecisions({
      ...snapshot, graph: this.view.graph, plan: this.view.plan,
      ...("previewGraphView" in this.view && { previewGraphView: this.view.previewGraphView }),
    }) : snapshot);
  }
  // Every durable path (including receipts, full fallback and reconstructed
  // deltas) must pass this gate. Never use the displayed draft as a base.
  private publish(input: Snapshot, options: CommitOptions, poll?: { result: SnapshotPollResponse; ticket?: PollTicket; now: number }) {
    if (!input?.runId || typeof input.runId !== "string" || input.runId.startsWith("pending-") || this.isDeleted(input.runId)) return false;
    // Detached work without a dispatch fence cannot prove its connection or
    // beat a concurrent read. It may request reconciliation, never install data.
    if (options.view === "background" && options.since === undefined) {
      this.push(input.runId);
      return false;
    }
    const since = options.since ?? this.capture();
    if (!this.connected(since)) return false;
    let snapshot: WireSnapshot;
    try {
      snapshot = validateRunSnapshot(input);
    } catch { return false; }
    const shard = this.shard(snapshot.runId);
    const sequence = snapshot.eventCursor;
    if (sequence < shard.sequence || (shard.revision > since &&
        (sequence === shard.sequence || options.view === "background" || shard.suspended))) return false;
    const previous = this.durable(snapshot.runId);
    if (previous) {
      // A reconnect retires the live projection. A contended navigation can
      // also return plain journal metadata before the first versioned read.
      const rebase = previous.connectionStart !== this.connectionStart || (poll && previous.version === null);
      try { checkSnapshotOrder(previous.snapshot, snapshot, rebase ? "journal" : "projection"); }
      catch { return false; }
      snapshot = shareProjection(previous.snapshot, snapshot);
    }
    const base = { snapshot, connectionStart: this.connectionStart, version: poll?.result.version ?? null,
      bytes: projectionBytes(snapshot, poll?.ticket?.base, poll?.result.delta) };
    const revision = shard.revision = nextObservation();
    shard.sequence = sequence;
    shard.phase = snapshot.phase;
    shard.writer = runHasWriter(snapshot);
    shard.live = runHasLiveWork(snapshot.phase, snapshot);
    shard.suspended = false;
    shard.retryAt = shard.failedPolls = shard.busyPolls = 0;
    this.projections.set(snapshot.runId, base);
    // Install cursor ownership before notifying any synchronous subscriber.
    // A listener may delete the Run or commit another observation immediately.
    if (!poll?.ticket) {
      if (shard.ticket || (!poll && shard.live)) shard.pending ??= {};
      shard.ticket = null;
      shard.version = base.version;
      if (poll) shard.watchdogBase = poll.now;
    } else {
      if (!poll.ticket.id) shard.version = shard.ticket = null;
      this.acknowledge(poll.ticket, poll.result.version, poll.now, !!options.holdDraft);
    }
    const view = this.view;
    const activity = shard.activity;
    if (poll) shard.activity = shareJson(activity, poll.result.activity);
    this.display(base, options);
    const current = () => shard.revision === revision && !this.isDeleted(snapshot.runId) && this.connected(since);
    if (!current()) return true;
    this.indicators.observe(snapshot, this.windowFocused && this.view.runId === snapshot.runId, shard.activity, shard.summarySequence);
    if (current() && view === this.view && view.runId === snapshot.runId && activity !== shard.activity) {
      this.viewListeners.forEach(listener => listener());
    }
    this.commitListeners.forEach(listener => { if (current()) listener(snapshot); });
    if (current() && !poll?.ticket) this.wakeListeners.forEach(listener => listener(snapshot.runId));
    return true;
  }
  /** A command may also carry the exact live metadata cursor. Strip this
   * transport-only field before sharing or patching the durable projection.
   * Never acknowledge an outstanding SSE hint with a write response. */
  commit = (snapshot: Snapshot, options: CommitOptions = {}) => {
    if (snapshot?.observation === undefined) return this.publish(snapshot, options);
    const { observation, ...projection } = snapshot;
    if (!validObservation(observation) || !observation.version) return false;
    const result = { version: observation.version, activity: observation.activity, snapshot: null };
    return this.publish(projection, options, { result, now: performance.now() });
  };
  /** A superseded receipt or read may still select the newest durable
   * projection. Leave that projection's version and poll ownership intact. */
  selectLatest(observed: Snapshot, belongs: (snapshot: Snapshot) => boolean, since: number, receipt = false) {
    const id = observed.runId;
    const shard = this.shards.get(id);
    if (!shard || shard.suspended || !this.connected(since) || shard.revision < this.connectionStart) return null;
    const latest = this.durable(id);
    if (!latest || !belongs(latest.snapshot)) return null;
    try {
      if (validateRunSnapshot(observed).eventCursor > latest.snapshot.eventCursor) return null;
    } catch { return null; }
    // A superseded receipt may consult a newer view but not reinstall it
    // over a local editor. Only a newly-created Run needs selection.
    if (!receipt || this.view.runId !== id) this.display(latest, { view: "select" });
    return latest;
  }
  /** A slow navigation may select a newer projection already observed by a poll. */
  selectRead(read: Snapshot | NavigationRead, since: number, belongs: (snapshot: Snapshot) => boolean) {
    const snapshot = "snapshot" in read ? read.snapshot : read;
    if (!this.connected(since) || !belongs(snapshot) || this.isDeleted(snapshot.runId)) return null;
    if ("snapshot" in read) {
      if (this.publish(snapshot, { since, view: "select" }, { result: read, now: performance.now() })) {
        return this.selected(snapshot.runId, belongs);
      }
    } else if (this.commit(snapshot, { since, view: "select" })) return this.selected(snapshot.runId, belongs);
    const latest = this.selectLatest(snapshot, belongs, since);
    if (!latest) return null;
    // A poll that finished during navigation may have started earlier.
    // Output can advance without a new event, and opaque versions have no order.
    if ("snapshot" in read && latest.version && latest.version !== read.version &&
        snapshot.eventCursor === latest.snapshot.eventCursor && !this.status(snapshot.runId).pending) {
      this.push(snapshot.runId);
    }
    return this.selected(snapshot.runId, belongs);
  }
  private selected(id: string, belongs: (snapshot: Snapshot) => boolean) {
    return this.view.runId === id && !this.isDeleted(id) && belongs(this.view) ? this.view : null;
  }
  /** A preview never becomes a delta base. Restore the latest durable graph
   * on detach, even when the server has not changed since the last poll. */
  releaseDraft(id: string) {
    if (this.view.runId !== id || this.isDeleted(id)) return;
    const base = this.durable(id);
    if (base && this.connected(this.status(id).revision)) return this.display(base, {});
    // Eviction can leave a cursor but no graph to restore. Retire any
    // conditional read too, or its unchanged reply could reinstall the cursor.
    const shard = this.shard(id);
    if (shard.version) shard.ticket = shard.version = null;
    this.push(id);
  }
  seedSummaries(summaries: Iterable<ConversationSummary>, since: number) {
    if (!this.connected(since)) return;
    const accepted = [];
    for (const summary of summaries) {
      if (!summary.runId || !summary.phase || this.isDeleted(summary.runId)) continue;
      const shard = this.shard(summary.runId);
      if (shard.revision > since) continue;
      if (shard.sequence >= 0) {
        // A reappearing Run needs a fresh read, even when its cursor did
        // not advance. The index still cannot override its permissions.
        if (shard.suspended || (summary.lastSequence ?? -1) > shard.sequence) {
          shard.suspended = false;
          this.push(summary.runId);
        }
        continue;
      }
      if ((summary.lastSequence ?? -1) < shard.summarySequence) continue;
      accepted.push(summary);
      shard.phase = summary.phase;
      shard.summarySequence = summary.lastSequence ?? -1;
      shard.writer = summaryHasWriter(summary);
      shard.live = summary.live === true;
      shard.suspended = false;
      // An index read cannot retire the first full read or acknowledge a push.
      if (shard.failedPolls || shard.busyPolls) continue;
      if (shard.live) this.push(summary.runId);
    }
    this.indicators.seed(accepted);
  }
  suspend = (id: string) => {
    if (this.isDeleted(id)) return;
    const shard = this.shard(id);
    Object.assign(shard, { suspended: true, phase: "", writer: false, live: false, activity: noActivity, version: null, ticket: null, pending: null,
      retryAt: 0, failedPolls: 0, busyPolls: 0, revision: nextObservation() });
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
    void this.connection;
    if (shard.suspended || (version && shard.version === version)) return;
    // An activity change has no durable version. Only a read started after
    // that push may acknowledge it, even if a versioned push follows it.
    shard.pending = { version, activity: version === '' ? Symbol('activity') : shard.pending?.activity };
    this.wakeListeners.forEach(listener => listener(id));
  };
  beginPoll(id: string, now = performance.now()): PollTicket | null {
    if (this.isDeleted(id)) return null;
    const since = this.capture();
    const shard = this.shard(id);
    if (shard.suspended || now < shard.retryAt) return null;
    const token = shard.ticket = Symbol();
    // The unscoped endpoint can change Runs; never borrow a named Run's base.
    const base = id && shard.version ? this.durable(id) : undefined;
    return { id, token, since, pending: shard.pending, version: shard.version,
      base: base?.version === shard.version ? base : undefined };
  }
  current(ticket: PollTicket) { return this.connected(ticket.since) && this.shards.get(ticket.id)?.ticket === ticket.token; }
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
    if (snapshot?.runId) {
      if (!this.publish(snapshot, { since: ticket.since, holdDraft: held }, { ticket, result, now })) {
        // An obsolete projection cannot acknowledge a push. Re-read in full,
        // but keep the retry fence even when a push wakes this lane early.
        shard.version = null;
        this.deferPoll(shard, now);
      }
      return;
    }
    // Even an unchanged response may have acknowledged newer activity.
    if (!snapshot && id) {
      if (!ticket.version || result.version !== ticket.version) {
        this.deferPoll(shard, now);
        return;
      }
      shard.revision = nextObservation();
    }
    this.acknowledge(ticket, result.version, now, held);
    this.setActivity(id, result.activity);
  }
  private acknowledge(ticket: PollTicket, version: string, now: number, held: boolean) {
    const shard = this.shard(ticket.id);
    shard.retryAt = shard.failedPolls = shard.busyPolls = 0;
    shard.watchdogBase = now;
    shard.version = held && !ticket.id ? null : version;
    if (shard.pending === ticket.pending || (version && shard.pending?.version === version &&
      shard.pending.activity === ticket.pending?.activity)) shard.pending = null;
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

import { isProtocolMismatch, RunNotFoundError } from "./apiErrors";
import { throwIfAborted } from "./requestTimeout";
import type { RunSnapshotStore } from "./runSnapshotStore";
import { runQueries } from "./backend/runs";
import {
  isRuntimeEventsConnected, RUNTIME_EVENTS_WATCHDOG_MS, subscribeRuntimeEventsStatus,
  subscribeSettledOutputs, subscribeSnapshotChanges,
} from "./runtimeEvents";

const backgroundSlots = 3;
const hiddenInterval = 2500;
const disconnectedWatch = new Set(["awaiting_approval", "paused", "needs_attention"]);

type Ticket = NonNullable<ReturnType<RunSnapshotStore["beginPoll"]>>;
interface Targets {
  runIds: readonly string[];
  viewedRunId: string;
  viewedPhase: string;
  viewedHasActiveExecutions: boolean;
  heldRunId: string;
  workingRunIds: readonly string[];
  hiddenNotifications: boolean;
}

/** One scheduler per enabled store. Navigation updates priorities without
 * resetting the three background reads or the subscription to runtime events. */
export function startSnapshotPolling(store: RunSnapshotStore) {
  const lifetime = new AbortController();
  const inFlight = new Map<string, { ticket: Ticket; controller: AbortController }>();
  const ready = new Set<string>();
  const cooldown = new Map<string, number>();
  const earlyPushes = new Map<string, string | undefined>();
  let targets: Targets;
  let ids = new Set<string>();
  let working = new Set<string>();
  let hiddenSince = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduledAt = Infinity;
  let incompatible = false;

  const available = (id: string) => ids.has(id) && !store.isDeleted(id) && !store.status(id).suspended;
  const active = (id: string) => {
    const { phase, live, activity } = store.status(id);
    return (!!id && !phase) || live || activity.length > 0 || working.has(id);
  };
  function watchdogAt(id: string) {
    const { phase, watchdogBase } = store.status(id);
    const foreground = id === targets.viewedRunId;
    const connected = isRuntimeEventsConnected();
    const live = active(id) || (foreground && phase === "needs_attention");
    if (!foreground && !live && (connected || !disconnectedWatch.has(phase))) return Infinity;
    return watchdogBase + (connected ? (live ? RUNTIME_EVENTS_WATCHDOG_MS : 10_000) : (live ? 750 : 2500));
  }

  // A single clock coalesces bursts. A later wake never postpones an earlier deadline.
  function schedule(at = 0) {
    if (incompatible || lifetime.signal.aborted || at >= scheduledAt) return;
    clearTimeout(timer);
    scheduledAt = at;
    timer = setTimeout(pump, Math.max(0, Math.ceil(at - performance.now())));
  }

  // A 415 applies to the whole contract, not to one missing or busy Run.
  function refuse(error: Error) {
    if (incompatible) return;
    incompatible = true;
    clearTimeout(timer);
    scheduledAt = Infinity;
    clearTimeout(retry);
    checking?.abort();
    for (const id of inFlight.keys()) cancel(id);
    console.error(error.message);
  }

  async function read(ticket: Ticket, controller: AbortController) {
    const { id } = ticket;
    const { signal } = controller;
    try {
      const result = await runQueries.snapshotIfChanged(ticket.version, signal, id || undefined, ticket.base?.snapshot);
      throwIfAborted(signal);
      store.finishPoll(ticket, result, targets.heldRunId);
    } catch (error) {
      if (!store.current(ticket)) return;
      // A retired backend cannot announce completion or suspend this Run.
      // Retain its pending wake with normal backoff, even on repeated drops.
      if (!signal.aborted && isProtocolMismatch(error)) return refuse(error);
      if (!signal.aborted && error instanceof RunNotFoundError) store.suspend(id);
      else {
        store.failPoll(ticket);
        if (!signal.aborted) console.warn("Snapshot poll error:", id, error);
      }
    } finally {
      controller.abort();
      if (inFlight.get(id)?.ticket === ticket) {
        inFlight.delete(id);
        if (document.hidden) cooldown.set(id, performance.now() + hiddenInterval);
        schedule();
      }
    }
  }

  function start(id: string) {
    ready.delete(id);
    const ticket = store.beginPoll(id);
    if (!ticket) return;
    const controller = new AbortController();
    inFlight.set(id, { ticket, controller });
    void read(ticket, controller);
  }

  function cancel(id: string) {
    const read = inFlight.get(id);
    if (!read) return;
    inFlight.delete(id);
    store.cancelPoll(read.ticket);
    read.controller.abort();
  }

  function retireInvalidReads() {
    for (const [id, { ticket }] of inFlight) {
      if (!available(id) || !store.current(ticket)) cancel(id);
    }
  }

  function pump() {
    scheduledAt = Infinity;
    retireInvalidReads();
    const now = performance.now();
    let next = Infinity;
    for (const id of ids) {
      if (inFlight.has(id) || !available(id) || (document.hidden && (!targets.hiddenNotifications || !working.has(id)))) {
        ready.delete(id);
        continue;
      }
      const { retryAt, pending, watchdogBase } = store.status(id);
      const wanted = document.hidden ? Math.max(watchdogBase, hiddenSince) + hiddenInterval
        : pending || ready.has(id) ? 0 : watchdogAt(id);
      const due = Math.max(wanted, retryAt, cooldown.get(id) ?? 0);
      if (due <= now) ready.add(id);
      else {
        ready.delete(id);
        next = Math.min(next, due);
      }
    }
    // Give the viewer first choice, then fill free slots in FIFO order. Full
    // queues are woken by each completion, never by spinning a zero-delay timer.
    const front = targets.viewedRunId;
    if (ready.has(front) && inFlight.size < backgroundSlots + 1) start(front);
    const limit = backgroundSlots + Number(inFlight.has(front));
    for (const id of ready) {
      if (inFlight.size >= limit) break;
      start(id);
    }
    schedule(next);
  }

  function update(next: Targets) {
    const previous = targets;
    targets = next;
    const switched = next.viewedRunId !== previous?.viewedRunId;
    if (next.workingRunIds !== previous?.workingRunIds) working = new Set(next.workingRunIds);
    if (switched || next.runIds !== previous?.runIds) {
      ids = new Set([next.viewedRunId, ...next.runIds].filter(id => id && !id.startsWith("pending-")));
      if (!ids.size && !next.viewedRunId) ids.add("");
      for (const id of ready) if (!ids.has(id)) ready.delete(id);
      for (const id of cooldown.keys()) if (!ids.has(id)) cooldown.delete(id);
      retireInvalidReads();
      // Keep the former viewer's read if it fits. At capacity reclaim only its
      // reserved slot; unacknowledged pushes remain pending in the Run shard.
      if (switched && inFlight.size > backgroundSlots && !inFlight.has(next.viewedRunId)) cancel(previous.viewedRunId);
      for (const [id, version] of earlyPushes) if (ids.has(id)) {
        earlyPushes.delete(id);
        store.push(id, version);
      }
    }
    if (previous?.heldRunId && previous.heldRunId !== next.heldRunId) store.releaseDraft(previous.heldRunId);
    if (!previous && isRuntimeEventsConnected()) {
      reconnectPending = true;
      void reconcile();
    }
    const refreshView = switched || next.viewedPhase !== previous.viewedPhase ||
      next.viewedHasActiveExecutions !== previous.viewedHasActiveExecutions;
    const front = next.viewedRunId;
    if (refreshView && available(front) && !inFlight.has(front)) {
      // Navigation already installed a validated projection and its cursor.
      // Pending hints and overdue watchdogs still run through pump().
      const selectedBase = store.status(front).version && store.latest(front) === store.getView();
      if (!selectedBase) ready.add(front);
    }
    schedule();
  }

  const unsubscribeWake = store.onWake(id => {
    if (!ids.has(id)) return;
    const current = inFlight.get(id);
    if (id === targets.viewedRunId && (!current || !store.current(current.ticket)) &&
        !store.status(id).version) ready.add(id);
    schedule();
  });
  const push = (id: string, version?: string) => {
    if (store.isDeleted(id)) return;
    if (ids.has(id)) store.push(id, version);
    else {
      // An event can precede the corresponding index entry.
      const next = earlyPushes.get(id) === '' ? '' : version;
      earlyPushes.delete(id);
      earlyPushes.set(id, next);
      if (earlyPushes.size > 64) earlyPushes.delete(earlyPushes.keys().next().value!);
    }
  };
  const unsubscribeSnapshot = subscribeSnapshotChanges(event => push(event.runId, event.version));
  const unsubscribeOutput = subscribeSettledOutputs(event => { if (event.runId) push(event.runId); });

  let checking: AbortController | undefined;
  let reconnectPending = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  async function reconcile() {
    if (incompatible || checking || lifetime.signal.aborted || document.hidden) return;
    clearTimeout(retry);
    reconnectPending = false;
    // Check idle history in one request, including reads started before disconnect.
    const idle = [...ids].filter(id => id && id !== targets.viewedRunId && available(id) && !active(id) && store.knownSequence(id) >= 0);
    if (!idle.length) return;
    const request = checking = new AbortController();
    try {
      const revisions = await runQueries.conversationRevisions(idle, request.signal);
      if (request.signal.aborted) return;
      idle.forEach((id, i) => {
        if (available(id) && (revisions[i] === null || revisions[i] > store.knownSequence(id))) store.push(id);
      });
    } catch (error) {
      if (request.signal.aborted) return;
      if (isProtocolMismatch(error)) return refuse(error);
      reconnectPending = true;
      retry = setTimeout(reconcile, RUNTIME_EVENTS_WATCHDOG_MS);
      return;
    } finally {
      if (checking === request) checking = undefined;
    }
    if (reconnectPending) void reconcile();
  }

  function resume() {
    if (document.hidden) {
      hiddenSince = performance.now();
      ready.clear();
    } else {
      cooldown.clear();
      for (const id of ids) if (available(id) && Number.isFinite(watchdogAt(id))) ready.add(id);
      if (reconnectPending) void reconcile();
    }
    schedule();
  }
  document.addEventListener("visibilitychange", resume);
  const unsubscribeStatus = subscribeRuntimeEventsStatus(status => {
    if (!status.connected) return resume();
    for (const id of ids) {
      if (!available(id)) continue;
      if (id === targets.viewedRunId || active(id) || (status.reconnected && store.knownSequence(id) < 0)) store.push(id);
    }
    // The first subscription has a gap too: changes between the bootstrap
    // transaction and EventSource.onopen cannot be replayed by SSE.
    reconnectPending = true;
    void reconcile();
    schedule();
  });

  // Release slots immediately, even if a retired transport ignores abort.
  // Idle reconciliation and hints awaiting sidebar membership belong to
  // the same connection as the conditional reads.
  let backend = store.connection;
  function replaceBackend() {
    backend = store.connection;
    backend.addEventListener("abort", replaceBackend, { once: true });
    incompatible = false;
    earlyPushes.clear();
    checking?.abort();
    checking = undefined;
    clearTimeout(retry);
    for (const id of inFlight.keys()) cancel(id);
    // Reconcile idle history on the next SSE open. A failed revisions
    // request can itself rotate the connection; do not recurse into it.
    reconnectPending = false;
    resume();
  }
  backend.addEventListener("abort", replaceBackend, { once: true });

  function stop() {
    backend.removeEventListener("abort", replaceBackend);
    lifetime.abort();
    checking?.abort();
    clearTimeout(timer);
    clearTimeout(retry);
    for (const id of inFlight.keys()) cancel(id);
    document.removeEventListener("visibilitychange", resume);
    unsubscribeWake(); unsubscribeSnapshot(); unsubscribeOutput(); unsubscribeStatus();
  }
  return { update, stop };
}

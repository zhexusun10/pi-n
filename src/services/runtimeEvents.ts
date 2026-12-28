import { getApiTransportSignal, getCachedApiUrl, invalidateBackendBaseUrl, resolveApiUrl } from "./apiBase";
import { isTauriDesktop } from "./desktopPlatform";

export interface SnapshotChangedEvent {
  runId: string;
  version: string;
}

export interface OutputAvailableEvent {
  runId: string;
  executionId: string;
  totalBytes: number;
  settled?: boolean;
  /** Prioritize a single read. Never treat this as settlement or delivery. */
  firstText?: boolean;
}

/** Bounded re-check of Run state while pushes are nominally connected. A dropped
 * frame or a half-open stream must degrade to timer polling, not freeze the view. */
export const RUNTIME_EVENTS_WATCHDOG_MS = 2_000;
/** Transcript bytes are latency-sensitive: a missed output push costs at most this. */
export const RUNTIME_EVENTS_OUTPUT_WATCHDOG_MS = 1_000;
/** EventSource stops retrying after a fatal HTTP failure; recreate it ourselves. */
export const RUNTIME_EVENTS_RETRY_MS = 1_000;

export interface RuntimeEventsStatus {
  connected: boolean;
  /** This open follows an earlier failure, so durable state may have moved on. */
  reconnected: boolean;
}

let enabled = false;
let connected = false;
let hadConnectionOrError = false;
let listening: AbortSignal | null = null;
let subscription = new AbortController();
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let boundDocument: Pick<Document, "hidden" | "addEventListener" | "removeEventListener"> | null = null;

const planningListeners = new Set<(event: { runId: string; planningId: string }) => void>();
const hookRunListeners = new Set<(event: void) => void>();
type DisplayWake = (scopes?: readonly string[]) => void;
const sessionUiListeners = new Set<DisplayWake>();
const openingListeners = new Set<() => void>();
const hookActivityListeners = new Set<(id: string) => void>();
const snapshotListeners = new Set<(event: SnapshotChangedEvent) => void>();
const outputListeners = new Map<string, Set<(event: OutputAvailableEvent) => void>>();
const settledOutputListeners = new Set<(event: OutputAvailableEvent) => void>();
const statusListeners = new Set<(status: RuntimeEventsStatus) => void>();

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && Boolean(document.hidden);
}

function handleVisibilityChange(): void {
  if (isDocumentHidden()) {
    if (enabled && (listening || retryTimer !== null)) {
      // Mark prior activity so reconnecting on visibility reports `reconnected: true`
      // and active pollers reconcile any backend changes that occurred while hidden.
      hadConnectionOrError = true;
      closeConnection();
    }
    return;
  }
  void ensureConnection();
}

function ensureVisibilityListener(): void {
  if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  if (boundDocument === document) return;
  if (boundDocument) {
    boundDocument.removeEventListener("visibilitychange", handleVisibilityChange);
  }
  boundDocument = document;
  boundDocument.addEventListener("visibilitychange", handleVisibilityChange);
}

function detachVisibilityListener(): void {
  if (!boundDocument) return;
  boundDocument.removeEventListener("visibilitychange", handleVisibilityChange);
  boundDocument = null;
}

function hasSubscribers(): boolean {
  return openingListeners.size > 0 || sessionUiListeners.size > 0 || hookActivityListeners.size > 0 ||
    hookRunListeners.size > 0 || snapshotListeners.size > 0 || outputListeners.size > 0 ||
    planningListeners.size > 0 || settledOutputListeners.size > 0;
}

function dispatch<T>(
  signal: AbortSignal,
  listeners: Set<(event: T) => void> | undefined,
  event: T,
  transport = listening,
): void {
  if (!listeners?.size || signal.aborted) return;
  queueMicrotask(() => {
    for (const listener of listeners) {
      // Another callback may retire the stream, or the shell may attach
      // before any HTTP request observes the change of backend.
      if (signal.aborted || (transport && transport !== getApiTransportSignal())) return;
      listener(event);
    }
  });
}

function scheduleRetry(): void {
  if (retryTimer !== null || !enabled || !hasSubscribers() || isDocumentHidden()) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void ensureConnection();
  }, RUNTIME_EVENTS_RETRY_MS);
}

function closeConnection(): void {
  subscription.abort();
  subscription = new AbortController();
  listening = null;
  connected = false;
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
  if (!hasSubscribers()) {
    detachVisibilityListener();
  }
}

function disconnected(): void {
  hadConnectionOrError = true;
  connected = false;
  // Pollers suspend while connected; a failed push channel must resume them.
  dispatch(subscription.signal, statusListeners, { connected: false, reconnected: false });
}

function restartConnection(): void {
  closeConnection();
  disconnected();
  scheduleRetry();
}

function openEventSource(url: string, signal: AbortSignal): void {
  try {
    const es = new EventSource(url);
    if (signal.aborted) {
      es.close();
      return;
    }
    signal.addEventListener("abort", () => es.close(), { once: true });
    es.onopen = () => {
      if (signal.aborted) return;
      const reconnected = hadConnectionOrError;
      hadConnectionOrError = true;
      connected = true;
      dispatch(signal, statusListeners, { connected: true, reconnected });
    };
    es.onerror = () => {
      if (signal.aborted) return;
      if (isTauriDesktop()) invalidateBackendBaseUrl();
      else if (es.readyState === EventSource.CLOSED) restartConnection();
      else disconnected(); // The browser is already reconnecting this EventSource.
    };
    es.addEventListener("hook_runs_changed", () => dispatch(signal, hookRunListeners, undefined));
    es.addEventListener("session_ui_changed", (event: MessageEvent) => {
      if (!sessionUiListeners.size) return;
      try {
        const { scopes } = JSON.parse(event.data);
        if (scopes === undefined || (Array.isArray(scopes) && scopes.every(scope => typeof scope === "string"))) {
          dispatch(signal, sessionUiListeners, scopes);
        }
      } catch {}
    });
    es.addEventListener("command_opening", () => dispatch(signal, openingListeners, undefined));
    es.addEventListener("hook_activity", (event: MessageEvent) => {
      if (!hookActivityListeners.size) return;
      try {
        const id = JSON.parse(event.data)?.hookId;
        if (typeof id === "string") dispatch(signal, hookActivityListeners, id);
      } catch {}
    });
    es.addEventListener("snapshot_changed", (event: MessageEvent) => {
      try {
        const data = JSON.parse(String(event.data)) as SnapshotChangedEvent;
        if (typeof data?.runId !== "string" || !data.runId || typeof data.version !== "string") return;
        dispatch(signal, snapshotListeners, data);
      } catch {}
    });
    es.addEventListener("planning_output_available", (event: MessageEvent) => {
      try {
        const data = JSON.parse(String(event.data));
        if (typeof data?.runId !== "string" || !data.runId || typeof data?.planningId !== "string" || !data.planningId) return;
        dispatch(signal, planningListeners, data);
      } catch {}
    });
    es.addEventListener("output_available", (event: MessageEvent) => {
      try {
        const data = JSON.parse(String(event.data)) as OutputAvailableEvent;
        if (
          typeof data?.runId !== "string" || !data.runId ||
          typeof data?.executionId !== "string" || !data.executionId ||
          !Number.isSafeInteger(data.totalBytes) || data.totalBytes < 0 ||
          (data.firstText !== undefined && typeof data.firstText !== "boolean") ||
          (data.settled !== undefined && typeof data.settled !== "boolean")
        ) return;
        dispatch(signal, outputListeners.get(`${data.runId}:${data.executionId}`), data);
        if (data.settled) dispatch(signal, settledOutputListeners, data);
      } catch {}
    });
  } catch {
    if (signal.aborted) return;
    if (isTauriDesktop()) invalidateBackendBaseUrl();
    else closeConnection();
  }
}

async function ensureConnection(): Promise<void> {
  if (!enabled || !hasSubscribers() || typeof EventSource === "undefined") return;
  ensureVisibilityListener();
  // Detecting a newly attached shell can synchronously add or remove listeners.
  const { signal } = subscription;
  const transport = getApiTransportSignal();
  if (signal.aborted || listening || retryTimer !== null) return;
  if (isDocumentHidden()) {
    hadConnectionOrError = true;
    return;
  }
  // Visibility and the last unsubscribe can end our wait without cancelling
  // anyone else's IPC. Conversely, retiring the backend ends even a healthy SSE.
  listening = transport;
  transport.addEventListener("abort", restartConnection, { once: true, signal });
  try {
    const url = getCachedApiUrl("/api/events") ?? await resolveApiUrl("/api/events", signal);
    if (signal.aborted) return;
    if (isDocumentHidden()) return handleVisibilityChange();
    if (typeof EventSource === "undefined") return closeConnection();
    openEventSource(url, signal);
  } catch {
    if (!signal.aborted) restartConnection();
  }
}

/** Enable the live SSE notification stream once the Rust backend advertises support. */
export function enableRuntimeEvents(): void {
  enabled = true;
  void ensureConnection();
}

export function isRuntimeEventsConnected(): boolean {
  return enabled && connected && (!listening || listening === getApiTransportSignal());
}

/** Observe connect *and* disconnect so suspended pollers can resume on either. */
export function subscribeRuntimeEventsStatus(listener: (status: RuntimeEventsStatus) => void): () => void {
  return subscribe(statusListeners, listener);
}

export function notifyHookRunChanges() {
  for (const listener of hookRunListeners) listener();
}

export function notifyHookActivity(id: string) {
  for (const listener of hookActivityListeners) listener(id);
}

// Only data subscribers own the stream. Observing status alone must not keep it alive.
function subscribe<T>(listeners: Set<(event: T) => void>, listener: (event: T) => void, onEmpty?: () => void): () => void {
  // Clean up the registration, not a possibly remounted callback.
  const receive = (event: T) => listener(event);
  listeners.add(receive);
  if (listeners !== statusListeners) void ensureConnection();
  return () => {
    if (!listeners.delete(receive) || listeners === statusListeners) return;
    if (!listeners.size) onEmpty?.();
    if (!hasSubscribers()) closeConnection();
  };
}

export function subscribeHookActivity(listener: (id: string) => void): () => void {
  return subscribe(hookActivityListeners, listener);
}

export function subscribeHookRunChanges(listener: () => void): () => void {
  return subscribe(hookRunListeners, listener);
}

export function subscribeSessionUi(listener: () => void, currentScopes?: () => readonly string[] | undefined): () => void {
  return subscribe(sessionUiListeners, changed => {
    const scopes = currentScopes?.();
    // Until the first read, no event may be ruled out. A binding change
    // invalidates even a known empty display.
    if (!changed || !scopes || scopes.some(scope => changed.includes(scope))) listener();
  });
}

export function subscribeCommandOpenings(listener: () => void): () => void {
  return subscribe(openingListeners, listener);
}

export function subscribeSnapshotChanges(listener: (event: SnapshotChangedEvent) => void): () => void {
  return subscribe(snapshotListeners, listener);
}

export function subscribePlanningOutput(listener: (event: { runId: string; planningId: string }) => void): () => void {
  return subscribe(planningListeners, listener);
}

export function subscribeExecutionOutput(
  runId: string,
  executionId: string,
  listener: (event: OutputAvailableEvent) => void,
): () => void {
  const key = `${runId}:${executionId}`;
  let bucket = outputListeners.get(key);
  if (!bucket) {
    bucket = new Set();
    outputListeners.set(key, bucket);
  }
  return subscribe(bucket, listener, () => outputListeners.delete(key));
}

export function subscribeSettledOutputs(listener: (event: OutputAvailableEvent) => void): () => void {
  return subscribe(settledOutputListeners, listener);
}

/** Immediately wake snapshot watchers when a transcript reader discovers a settled execution. */
export function notifyExecutionSettled(runId: string, executionId: string, totalBytes = 0): void {
  if (!runId || settledOutputListeners.size === 0) return;
  const event: OutputAvailableEvent = { runId, executionId, totalBytes, settled: true };
  // A reader can discover settlement even when there is no SSE subscription.
  dispatch(subscription.signal, settledOutputListeners, event, getApiTransportSignal());
}

export function setRuntimeEventsConnectedForTest(isConnected: boolean, reconnected = false): void {
  enabled = isConnected;
  connected = isConnected;
  if (isConnected) {
    for (const listener of statusListeners) listener({ connected: true, reconnected });
  } else {
    hadConnectionOrError = false;
    closeConnection();
    detachVisibilityListener();
  }
}

export function dispatchSnapshotChangedForTest(event: SnapshotChangedEvent): void {
  for (const listener of snapshotListeners) listener(event);
}

export function dispatchOutputAvailableForTest(event: OutputAvailableEvent): void {
  const listeners = outputListeners.get(`${event.runId}:${event.executionId}`);
  if (listeners) {
    for (const listener of listeners) listener(event);
  }
  if (event.settled) {
    for (const listener of settledOutputListeners) listener(event);
  }
}

import { t } from "../i18n";
import { nextObservation } from "./observationOrder";
import { classifyBackendUrlError, DesktopBackendError } from "./apiErrors";
import { getTauriInvoke, isTauriDesktop, isWindowsAutostart } from "./desktopPlatform";
import { abortReason, awaitWithSignal, withRequestTimeout } from "./requestTimeout";

export type DesktopBackendPhase = "browser" | "connecting" | "ready" | "error";

/** Stable readiness snapshots for subscribers. The origin belongs to the transport cache. */
export interface DesktopBackendState {
  isDesktop: boolean;
  phase: DesktopBackendPhase;
  error: string | null;
  closed: boolean;
}

const BACKEND_URL_COMMAND = "backend_url";
const BROWSER_STATE: DesktopBackendState = Object.freeze({
  isDesktop: false,
  phase: "browser",
  error: null,
  closed: false,
});

function normalizeApiPath(path: string): string {
  return path.startsWith("/") ? path : `/${path}`;
}

export function joinApiUrl(baseUrl: string, path: string): string {
  const normalizedPath = normalizeApiPath(path);
  return baseUrl ? `${baseUrl}${normalizedPath}` : normalizedPath;
}

export function normalizeBackendBaseUrl(raw: unknown): string {
  if (typeof raw !== "string") {
    const detail = String(raw ?? "");
    throw new DesktopBackendError(
      "invalid_url",
      t("桌面后端返回了无效的地址：{0}", detail || "(empty)"),
      detail,
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new DesktopBackendError(
      "invalid_url",
      t("桌面后端返回了无效的地址：{0}", "(empty)"),
      "",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DesktopBackendError(
      "invalid_url",
      t("桌面后端返回了无效的地址：{0}", trimmed),
      trimmed,
    );
  }
  const isLoopbackHost = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  const port = Number(parsed.port);
  if (
    parsed.protocol !== "http:" ||
    !isLoopbackHost ||
    !parsed.port ||
    !Number.isInteger(port) ||
    port <= 0 ||
    port > 65535 ||
    parsed.username ||
    parsed.password ||
    (parsed.pathname && parsed.pathname !== "/") ||
    parsed.search ||
    parsed.hash
  ) {
    throw new DesktopBackendError(
      "invalid_url",
      t("桌面后端返回了无效的地址：{0}", trimmed),
      trimmed,
    );
  }
  return parsed.origin;
}

const CONNECTING: DesktopBackendState = Object.freeze({ isDesktop: true, phase: "connecting", error: null, closed: false });
const READY: DesktopBackendState = Object.freeze({ ...CONNECTING, phase: "ready" });

// A reconnect (including port reuse) starts a new observation sequence.
// Resolving a URL alone tells us nothing about the instance behind it.
export interface BackendInstance {
  readonly lifetime: AbortSignal;
  readonly started: number;
  observed: number;
  epoch?: string;
}

interface BackendConnection {
  readonly instance: BackendInstance;
  readonly lifetime: AbortController;
  restartRequested: boolean;
  state: DesktopBackendState;
  resolution: null | Promise<void> | string | DesktopBackendError;
}

function newConnection(desktop: boolean, restartRequested = false): BackendConnection {
  const lifetime = new AbortController();
  const instance = { lifetime: lifetime.signal, started: nextObservation(), observed: 0 };
  return { lifetime, instance, restartRequested, state: desktop ? CONNECTING : BROWSER_STATE, resolution: desktop ? null : "" };
}

let connection = newConnection(false);
let hasResolvedBackendUrl = false;
const responseOwners = new WeakMap<Response, { lifetime: AbortSignal; order: number }>();
const stateListeners = new Set<() => void>();
const mismatchListeners = new Set<() => void>();
let reportedMismatch: AbortSignal | undefined;

/** Background readers may be the first to see a replaced, incompatible
 * sidecar. Report it once per connection without adopting any headers. */
export function subscribeProtocolMismatch(listener: () => void) {
  mismatchListeners.add(listener);
  return () => { mismatchListeners.delete(listener); };
}

export function getDesktopBackendState(): DesktopBackendState {
  if (!isTauriDesktop()) return BROWSER_STATE;
  return connection.state.isDesktop ? connection.state : CONNECTING;
}

function notifyStateChange(previous: DesktopBackendState): void {
  if (previous === connection.state) return;
  for (const listener of stateListeners) listener();
}

export function subscribeDesktopBackendState(listener: () => void): () => void {
  stateListeners.add(listener);
  return () => {
    stateListeners.delete(listener);
  };
}

/** Retire consumers synchronously, even when the next sidecar reuses the port. */
export function invalidateBackendBaseUrl(reason?: DesktopBackendError): void {
  replaceConnection(newConnection(isTauriDesktop()), reason);
}

function replaceConnection(next: BackendConnection, reason?: DesktopBackendError) {
  const previous = connection;
  connection = next;
  previous.lifetime.abort(reason);
  notifyStateChange(previous.state);
}

// The shell can attach after a relative request was dispatched. Its headers
// and stream cannot identify the now-active desktop backend.
function currentConnection(forceRefresh = false): BackendConnection {
  const desktop = isTauriDesktop();
  if (desktop && forceRefresh && !connection.restartRequested) replaceConnection(newConnection(true, true));
  else if (connection.state.isDesktop !== desktop) invalidateBackendBaseUrl();
  return connection;
}

export function getBackendInstance(): Readonly<BackendInstance> { return currentConnection().instance; }

export function getApiTransportSignal(): AbortSignal { return currentConnection().lifetime.signal; }

async function invokeBackendUrl(restart: boolean): Promise<string> {
  const invoke = getTauriInvoke();
  if (!invoke) {
    throw new DesktopBackendError(
      "ipc_unavailable",
      t("桌面通信通道不可用，请重启应用。"),
    );
  }
  return normalizeBackendBaseUrl(await invoke<string>(BACKEND_URL_COMMAND, { restart }));
}

async function connect(owner: BackendConnection): Promise<void> {
  // During a background probe keep the previous diagnostic until it settles.
  const previous = owner.state;
  let baseUrl: string;
  try {
    // Windows login can spend 90s on the handshake alone, plus native preparation.
    const coldLogin = !hasResolvedBackendUrl && isWindowsAutostart();
    // Only an explicit Retry can start a replacement. Passive probes and
    // repeated reads on a failed generation must never launch a process.
    const restart = owner.restartRequested;
    baseUrl = await withRequestTimeout(() => invokeBackendUrl(restart), coldLogin ? 120_000 : 45_000,
      t("桌面后端尚未就绪，请稍后重试。"), owner.lifetime.signal);
    owner.restartRequested = false;
  } catch (error) {
    if (owner !== connection) return;
    owner.restartRequested = false;
    const classified = classifyBackendUrlError(error);
    owner.state = Object.freeze({
      isDesktop: true, phase: "error", error: classified.message, closed: classified.kind === "closed",
    });
    notifyStateChange(previous);
    owner.resolution = classified;
    return;
  }
  if (owner !== connection) return;
  owner.resolution = baseUrl;
  hasResolvedBackendUrl = true;
  owner.state = READY;
  notifyStateChange(previous);
}

function startReadiness(owner: BackendConnection): Promise<void> {
  // Reserve before invoke(): IPC can synchronously re-enter this same attempt.
  let start!: (task: Promise<void>) => void;
  const pending = new Promise<void>(resolve => { start = resolve; });
  owner.resolution = pending;
  start(connect(owner));
  return pending;
}

/** Admit work synchronously against one connection. Never carry a URL alone
 * across an await: a ready listener or another waiter can already have retired it. */
async function withBackend<T>(
  use: (baseUrl: string, owner: BackendConnection) => T | Promise<T>,
  signal?: AbortSignal,
  forceRefresh = false,
): Promise<T> {
  if (signal?.aborted) throw abortReason(signal);
  // A new call can retry a failure; callers already waiting must see the
  // replacement's result even if it failed before their continuation ran.
  let resolution = currentConnection(forceRefresh).resolution;
  if (resolution instanceof DesktopBackendError) resolution = null;
  while (typeof resolution !== "string") {
    await awaitWithSignal(resolution ?? startReadiness(connection), signal);
    if (signal?.aborted) throw abortReason(signal);
    resolution = currentConnection().resolution;
    if (resolution instanceof DesktopBackendError) {
      // Read and write callers attach different request IDs and outcome flags.
      // Share the readiness failure, never the mutable per-request exception.
      throw new DesktopBackendError(resolution.kind, resolution.message, resolution.detail);
    }
  }
  return use(resolution, connection);
}

export function resolveBackendBaseUrl(options?: {
  forceRefresh?: boolean;
  signal?: AbortSignal;
}): Promise<string> {
  return withBackend(baseUrl => baseUrl, options?.signal, options?.forceRefresh);
}

export function getCachedApiUrl(path: string): string | null {
  const baseUrl = currentConnection().resolution;
  return typeof baseUrl === "string" ? joinApiUrl(baseUrl, path) : null;
}

export function resolveApiUrl(path: string, signal?: AbortSignal): Promise<string> {
  return withBackend(baseUrl => joinApiUrl(baseUrl, path), signal);
}

/** Probe after a stream failure so a closed or crashed sidecar reports its actual diagnostic. */
export async function probeDesktopBackendError(
  transportError?: unknown,
  signal?: AbortSignal,
): Promise<DesktopBackendError | null> {
  if (!isTauriDesktop()) return null;
  invalidateBackendBaseUrl();
  try {
    await resolveBackendBaseUrl({ signal });
    return null;
  } catch (error) {
    if (signal?.aborted) throw transportError ?? error;
    return classifyBackendUrlError(error);
  }
}

function disconnected(error: unknown): DesktopBackendError {
  return new DesktopBackendError(
    "disconnected",
    t("无法连接桌面后端服务，请重试或重启应用。"),
    error instanceof Error ? error.message : String(error),
  );
}

/** Keep the browser path synchronous. Only reads may retry, once, on a rotated port. */
export function fetchApi(path: string, init?: RequestInit, options: { retrySafe?: boolean; beforeSend?: (instance: Readonly<BackendInstance>) => void } = {}): Promise<Response> {
  const signal = init?.signal ?? undefined;
  const send = async (baseUrl: string, owner: BackendConnection) => {
    const order = nextObservation();
    const response = await fetch(joinApiUrl(baseUrl, path), init);
    const lifetime = owner.lifetime.signal;
    responseOwners.set(response, { lifetime, order });
    if (response.status === 415 && !signal?.aborted && owner === connection &&
        order >= owner.instance.observed && reportedMismatch !== lifetime) {
      reportedMismatch = lifetime;
      // A UI observer must not turn a definitive HTTP refusal into a
      // network failure (which can trigger port rotation or a receipt read).
      for (const listener of mismatchListeners) {
        if (lifetime.aborted) break;
        try { listener(); } catch (error) { console.error("Protocol mismatch listener failed", error); }
      }
    }
    return response;
  };
  return withBackend(async (baseUrl, owner) => {
    options.beforeSend?.(owner.instance);
    try {
      return await send(baseUrl, owner);
    } catch (error) {
      if (signal?.aborted || !owner.state.isDesktop) throw error;
      if (owner === connection) invalidateBackendBaseUrl(disconnected(error));
      return withBackend(async (freshUrl, fresh) => {
        // Port comparison is retry policy, not a test of connection identity.
        if (!options.retrySafe || !fresh.state.isDesktop || freshUrl === baseUrl) throw disconnected(error);
        try {
          return await send(freshUrl, fresh);
        } catch (retryError) {
          if (signal?.aborted) throw retryError;
          throw disconnected(retryError);
        }
      }, signal);
    }
  }, signal);
}

export function responseStart(response: Response) {
  return responseOwners.get(response)?.order;
}

/** A late response may still satisfy its caller, but cannot identify the current backend. */
export function isCurrentApiResponse(response: Response): boolean {
  const owner = responseOwners.get(response);
  return !owner || owner.lifetime === getApiTransportSignal();
}

/** A browser may reuse the same origin across a restart without an IPC
 * reconnect. An older in-flight read must not roll back a newer binding. */
export function observeBackendInstance(response: Response, epoch?: string): "stale" | "current" | "replaced" {
  const owner = responseOwners.get(response);
  const current = currentConnection();
  const { instance } = current;
  if (!owner || owner.lifetime !== instance.lifetime || owner.order < instance.observed) return "stale";
  if (epoch && instance.epoch && instance.epoch !== epoch) {
    // The response proves that the resolved URL now serves a different
    // registry. Retire caches and old reads without another IPC handshake.
    const next = newConnection(current.state.isDesktop);
    next.state = current.state;
    next.resolution = current.resolution;
    next.instance.epoch = epoch;
    next.instance.observed = owner.order;
    owner.lifetime = next.instance.lifetime;
    replaceConnection(next);
    return next === connection ? "replaced" : "stale";
  }
  if (epoch) {
    instance.observed = owner.order;
    instance.epoch = epoch;
  }
  return "current";
}

export function resetApiBaseForTest(): void {
  hasResolvedBackendUrl = false;
  const previous = connection;
  connection = newConnection(isTauriDesktop());
  previous.lifetime.abort();
  notifyStateChange(previous.state);
}

import { hash as sha256 } from 'fast-sha256';
import { t } from '../i18n';
import { BoundedLruCache } from '../lib/BoundedLruCache';
import { canonicalUuid, createUuid } from '../lib/uuid';
import { fetchApi, getBackendInstance, isCurrentApiResponse, observeBackendInstance, responseStart, type BackendInstance } from './apiBase';
import { findContract } from './apiPolicy';
import type { ApiRequest, JsonCommand, JsonResult } from './apiTypes';
import { BROWSER_API_MEDIA_TYPE, type ApiCommand, type OperationOutcome, type OperationStatus, type RequestPolicy } from './apiContract.generated';
import { ApiRequestError, CompletedWithoutResultError, DesktopBackendError, isTransientReadError, ReadTransportError, responseError } from './apiErrors';
import { isTauriDesktop } from './desktopPlatform';
import { enableRuntimeEvents } from './runtimeEvents';
import { awaitWithSignal, withRequestTimeout, throwIfAborted } from './requestTimeout';

export function requestContract(command: string, body: Record<string, unknown> = {}) {
  const contract = findContract(command, body);
  if (!contract) throw new Error('Invalid operation: ' + command);
  return contract;
}

export function requestPolicy(command: string, body: Record<string, unknown> = {}): RequestPolicy {
  return requestContract(command, body).policy;
}

export function isReadRequest(command: string, body: Record<string, unknown> = {}): boolean {
  return findContract(command, body)?.policy.identity === 'read';
}

export interface ApiRequestOptions<T> {
  signal?: AbortSignal;
  /** null explicitly permits an interactive or long-running operation. */
  timeoutMs?: number | null;
  timeoutMessage?: string;
  /** Deliver a small pagehide POST without bypassing identity or receipt checks. */
  keepalive?: boolean;
  operationId?: string;
  /** Stable business request identity, such as an existing Steer requestId. */
  operationKey?: string;
  validate?: (value: unknown, readStart?: number) => T;
  revalidateReplay?: (result: T, signal?: AbortSignal) => Promise<T>;
  recoverProjection?: (outcome: OperationOutcome, signal?: AbortSignal) => Promise<T>;
}

// Receipts are issued by the live registry, never by a URL. In particular,
// resolving desktop IPC (even to the same port) does not supply an epoch.
function validToken(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const [epoch, timestamp, id, extra] = value.split(':');
  return extra === undefined && canonicalUuid(epoch) && /^(0|[1-9]\d*)$/.test(timestamp) &&
    Number.isSafeInteger(Number(timestamp)) && canonicalUuid(id);
}

function responseEpoch(response: Response) {
  const value = response.headers.get('x-pi-n-instance');
  return canonicalUuid(value) ? value : undefined;
}

function observeApiResponse(response: Response, signal?: AbortSignal) {
  throwIfAborted(signal);
  if (response.status === 415) return;
  const observed = observeBackendInstance(response, responseEpoch(response));
  if (observed !== 'stale' && response.headers.get('x-pi-n-events') === '1') enableRuntimeEvents();
  return observed;
}

function requestHeaders() {
  const requestId = createUuid();
  const headers: Record<string, string> = { 'Content-Type': BROWSER_API_MEDIA_TYPE, 'X-Pi-N-Request-Id': requestId };
  return { headers, requestId };
}

const probes = new WeakMap<Readonly<BackendInstance>, Promise<void>>();
// A key represents a user action, not a connection. Forgetting an older
// binding on reconnect or capacity eviction would permit a second issuance.
const issuedTokens = new Map<string, string>();
// A lost response can hide a server-side idempotency conflict. Check the
// original command and JSON before reusing its token or reading its receipt.
// Keep only a digest, never prompt text, attachments or credentials.
interface RequestBinding {
  digest: Promise<string>;
  verified: boolean;
}
const keyedRequests = new Map<string, RequestBinding>();
// Even a one-off write can later be retried by token. Bound this history
// independently of business keys so terminal traffic cannot displace them.
const recentRequests = new BoundedLruCache<string, RequestBinding>(() => 32, 1024);

function requestBinding(token: string) {
  return keyedRequests.get(token) ?? recentRequests.get(token);
}

function rememberRequest(token: string, key: string | undefined, binding: RequestBinding) {
  if (key !== undefined) {
    issuedTokens.set(key, token);
    keyedRequests.set(token, binding);
    recentRequests.delete(token);
  } else if (binding.verified && !keyedRequests.has(token)) {
    recentRequests.set(token, binding);
  }
}

async function requestDigest(command: string, payload: string) {
  const bytes = new TextEncoder().encode(command + "\n" + payload);
  // Web Crypto is restricted to secure contexts and can reject a digest.
  // Both paths must bind the same bytes, even if availability changes on retry.
  try {
    if (globalThis.crypto?.subtle) {
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      return String.fromCharCode(...new Uint8Array(digest));
    }
  } catch { /* Compute locally below. */ }
  return String.fromCharCode(...sha256(bytes));
}

function orderedFields(_key: string, value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

function requireEpoch(instance: Readonly<BackendInstance>, signal?: AbortSignal) {
  let task = probes.get(instance);
  if (!task) {
    // Reserve before invoking fetch or desktop IPC. Each waiter owns its
    // cancellation, while only retirement or the shared deadline ends the read.
    task = Promise.resolve().then(() => withRequestTimeout(async deadline => {
      if (instance.epoch) return;
      const { headers, requestId } = requestHeaders();
      const result = await fetchApi('/api/operation_epoch', {
        method: 'POST', headers, body: '{}', signal: deadline,
      });
      throwIfAborted(deadline);
      if (!result.ok) throw responseError(await result.json().catch(() => null), result.status, requestId);
      if (!isCurrentApiResponse(result) || !responseEpoch(result)) {
        throw new Error(t('后端未返回操作标识，未发送请求。请重新连接。'));
      }
      await result.body?.cancel();
      observeApiResponse(result, deadline);
    }, 15_000, t('后端响应超时，请稍后重试。'), instance.lifetime));
    probes.set(instance, task);
    const release = () => probes.delete(instance);
    task.then(release, release);
  }
  return awaitWithSignal(task, signal);
}

// A readiness failure can be shared by many waiting commands. Keep each
// caller's correlation and admission result off the shared exception.
function preparationError(cause: unknown, requestId: string) {
  if (cause instanceof ApiRequestError) {
    return new ApiRequestError({ ...cause.info, requestId }, cause.status, undefined, cause.message);
  }
  if (cause instanceof DesktopBackendError) {
    return new DesktopBackendError(cause.kind, cause.message, cause.detail);
  }
  if (cause instanceof DOMException) return new DOMException(cause.message, cause.name);
  return new Error(cause instanceof Error ? cause.message : String(cause), { cause });
}

type DispatchOptions = Pick<ApiRequestOptions<unknown>, 'operationId' | 'operationKey' | 'keepalive'>;

/** JSON, images and both stream types share request identity and connection lifetime. */
export function apiOperation<C extends ApiCommand>(command: C, body: ApiRequest<C>, options?: DispatchOptions) {
  return prepareOperation(command, { ...body }, options);
}

function prepareOperation(command: ApiCommand, body: Record<string, unknown>, options: DispatchOptions = {}) {
  const contract = requestContract(command, body);
  const { policy } = contract;
  const read = policy.identity === 'read';
  const needsToken = policy.identity === 'connectionToken';
  const { headers, requestId } = requestHeaders();
  const key = needsToken ? options.operationKey : undefined;
  const boundToken = () => key === undefined ? undefined : issuedTokens.get(key);
  let operationId = options.operationId === undefined ? boundToken() : options.operationId;
  let dispatched = false;
  const invalidBusinessId = policy.identity === 'businessRequestId' && !canonicalUuid(body.requestId);
  let binding: RequestBinding | undefined;
  const payload = JSON.stringify(body, needsToken ? orderedFields : undefined);
  const digest = () => requestDigest(command, payload);

  async function send(signal?: AbortSignal) {
    throwIfAborted(signal);
    if (invalidBusinessId) throw new Error('Missing or invalid business requestId');
    if (operationId !== undefined && (!needsToken || !validToken(operationId))) throw new Error('Invalid operation token');
    if (!read && dispatched) throw new Error('Write already dispatched');

    // Only preparation is repeatable. An operation can be created before
    // shell attachment or retried after a retired handshake; never sign then.
    const instance = getBackendInstance();
    if (needsToken && !operationId && !boundToken() && !instance.epoch) {
      try { await requireEpoch(instance, signal); }
      catch (cause) {
        throwIfAborted(signal);
        throw preparationError(cause, requestId);
      }
      throwIfAborted(signal);
    }
    const token = operationId ?? boundToken();
    const original = token === undefined ? undefined : requestBinding(token);
    const conflict = () => responseError({ errorInfo: { code: 'IDEMPOTENCY_CONFLICT' } }, 409, requestId, token);
    if (original) {
      const [expected, actual] = await Promise.all([original.digest, digest()]);
      throwIfAborted(signal);
      if (expected !== actual) throw conflict();
    }
    const dispatch = () => fetchApi(`/api/${command}`, {
      // Responses forbid storage. Forcing the request cache mode also bypasses
      // Chromium's separate CORS preflight cache on every loopback POST.
      method: 'POST', headers, body: payload, signal, keepalive: options.keepalive,
    }, {
      retrySafe: contract.retry === 'Read',
      beforeSend(current) {
        if (!read && dispatched) throw new Error('Write already dispatched');
        if (needsToken) {
          const bound = boundToken();
          if (bound && operationId && operationId !== bound) throw new Error('Conflicting operation token');
          operationId ??= bound;
          if (!operationId) {
            if (!current.epoch) throw new Error(t('后端未返回操作标识，未发送请求。请重新连接。'));
            operationId = `${current.epoch}:${Date.now()}:${createUuid()}`;
          }
          // Another waiter may have bound the key during readiness. An
          // unfamiliar supplied token cannot prove which request it names.
          if (requestBinding(operationId) !== original) throw conflict();
          binding = original ?? { digest: digest(), verified: token === undefined };
          rememberRequest(operationId, key, binding);
          headers['X-Pi-N-Operation'] = operationId;
        }
        dispatched = true;
      },
    });
    for (let attempt = 0; ; attempt++) {
      const response = await dispatch();
      const observed = observeApiResponse(response, signal);
      // Only an acknowledged write can bind a supplied token after eviction.
      // Caching a lost attempt would block the real owner on its next retry.
      if (operationId && binding && !binding.verified && response.status === 200 && responseEpoch(response)) {
        binding.verified = true;
        rememberRequest(operationId, key, binding);
      }
      if (observed !== 'replaced' || !response.ok || !read || contract.retry !== 'Read' || contract.handler !== 'Json') {
        return response;
      }
      // The read that discovered the restart began before the new connection.
      // Get a real dispatch order on that connection, never redate the old read.
      void response.body?.cancel().catch(() => {});
      if (attempt) throw new ReadTransportError(t('后端实例连续切换，请稍后重试。'));
    }
  }

  return {
    contract, policy, requestId, send,
    get operationId() { return operationId; },
    get dispatched() { return dispatched; },
    get verifiedRequest() { return binding?.verified; },
  };
}

export function waitForRetry(delay: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => { clearTimeout(timer); reject(signal?.reason ?? new DOMException('Cancelled', 'AbortError')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', cancel); resolve(); }, delay);
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
  });
}

export async function retryLookupRead<T>(send: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw signal.reason ?? new DOMException('Cancelled', 'AbortError');
    try { return await send(); }
    catch (error) {
      if (attempt >= 2 || !(error instanceof ApiRequestError) ||
          error.code !== 'RUN_LOOKUP_BUSY' || !error.retryable) throw error;
      await waitForRetry(100 * (attempt + 1), signal);
    }
  }
}

/** Typed direct adapters. Callers cannot choose an unrelated result type. */
export function jsonRequest<C extends JsonCommand, const B extends ApiRequest<C>>(
  command: C, body: B, options?: ApiRequestOptions<JsonResult<C, B>>,
): Promise<JsonResult<C, B>>;
export function jsonRequest<T>(command: JsonCommand, body: Record<string, unknown>, options?: ApiRequestOptions<T>) {
  return dispatchJson(command, body, options);
}

/** Raw replies stay unknown until the metadata adapter validates them.
 * Only backend/metadata may use this path outside transport tests. */
export const sendApiJson: (command: JsonCommand, body?: Record<string, unknown>,
  options?: ApiRequestOptions<unknown>) => Promise<unknown> = dispatchJson;

async function dispatchJson<T>(command: JsonCommand, body: Record<string, unknown> = {}, options: ApiRequestOptions<T> = {}): Promise<T> {
  const operation = prepareOperation(command, body, options);
  if (operation.contract.handler !== 'Json') throw new Error('Expected a JSON command');
  const { requestId, policy: { identity, bounded } } = operation;
  const read = identity === 'read';
  // Receipt reads have one retry budget across port rotation and backoff.
  const retryLookup = operation.contract.retry === 'Read';
  let confirmedWrite = false;
  const send = async (signal?: AbortSignal): Promise<T> => {
    let response: Response | undefined;
    let data: unknown;
    try {
      response = await operation.send(signal);
      data = await response.json();
    } catch (error) {
      if (!operation.dispatched) throw error;
      const { operationId } = operation;
      if (signal?.aborted) throw signal.reason ?? error;
      // A media-type refusal is final, even if the error body was truncated.
      if (response?.status === 415) throw responseError(null, response.status, requestId, operationId);
      // A Stop poll can lose the body after the withdrawal committed. Only
      // the original business request can recover that draft. Never retry
      // a decoded but invalid receipt, a refusal or a general write here.
      if (operation.contract.retry === 'SameStoppedQueuePoll' &&
          ((!response && error instanceof TypeError) ||
           (response?.ok && (error instanceof TypeError || error instanceof SyntaxError)))) {
        throw new ReadTransportError(t('连接已中断，请刷新查看最新内容，避免重复操作。'), { cause: error });
      }
      // A lost conflict can hide a receipt for a different request. Without
      // a verified binding (or on 409), require an original response with
      // matching status. Repeating an unknown token is never evidence.
      const needsReply = !operation.verifiedRequest || response?.status === 409;
      const canProbe = !needsReply || response?.headers.get('x-pi-n-replayed') === '0';
      // The operation token is the only owner until an opening commits.
      // Follow a pending Direct write without issuing a second command.
      const pending = command === 'start_direct' ? 'creation' : undefined;
      const recovered = operationId && canProbe ? await recoverOperationResponse(operationId, signal, pending) : null;
      if (signal?.aborted) throw signal.reason ?? error;
      if (operationId && needsReply && response && recovered?.status !== response.status) {
        throw responseError({ errorInfo: { code: 'OPERATION_OUTCOME_UNKNOWN' } }, response.status, requestId, operationId);
      }
      if (recovered instanceof Response) {
        response = recovered;
        data = await recovered.json();
      } else if (recovered) {
        confirmedWrite = true;
        if (!options.recoverProjection || !recovered.projection ||
            recovered.projection !== operation.contract.compactProjection) throw new CompletedWithoutResultError();
        return options.recoverProjection(recovered, signal);
      } else if (!response) {
        if (error instanceof DesktopBackendError || error instanceof ReadTransportError) throw error;
        if (read) throw new ReadTransportError(t('无法连接后端，请在终端运行 npm run backend。'), { cause: error });
        throw new Error(t('连接已中断，请刷新查看最新内容，避免重复操作。'), { cause: error });
      } else if (read && !response.ok) throw responseError(null, response.status, requestId);
      else if (read && error instanceof TypeError) throw new ReadTransportError(t('无法连接后端，请在终端运行 npm run backend。'), { cause: error });
      else throw new Error(isTauriDesktop()
        ? t('桌面后端未返回有效响应 ({0})，请重试或重启应用。', response.status)
        : t('后端未返回有效响应 ({0})，请确认终端中的后端已启动。', response.status));
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid API response envelope');
    const envelope = data as Record<string, unknown>;
    const success = Object.hasOwn(envelope, 'result');
    if (!response.ok && !success) throw responseError(data, response.status, requestId, operation.operationId);
    if (response.status !== 200 || !success || Object.keys(envelope).length !== 1) {
      throw new Error('Invalid API response envelope');
    }
    confirmedWrite = !read;
    const result = options.validate ? options.validate(envelope.result, read ? responseStart(response) : undefined) : envelope.result as T;
    if (response.headers.get('x-pi-n-replayed') === '1' && options.revalidateReplay) {
      return options.revalidateReplay(result, signal);
    }
    return result;
  };
  const work = retryLookup
    ? (signal?: AbortSignal) => retryLookupRead(() => send(signal), signal) : send;
  try {
    const timeoutMs = options.timeoutMs === undefined ? (bounded ? 15_000 : null) : options.timeoutMs;
    return timeoutMs === null ? await work(options.signal) : await withRequestTimeout(work, timeoutMs,
      options.timeoutMessage ?? (read ? t('后端响应超时，请稍后重试。') : t('操作请求超时，请刷新确认结果后再重试。')), options.signal);
  } catch (cause) {
    // A deadline, a truncated response or an invalid projection during
    // read-back cannot undo the write. Preserve explicit caller cancellation.
    const error = confirmedWrite && !options.signal?.aborted && !(cause instanceof CompletedWithoutResultError)
      ? new CompletedWithoutResultError(cause) : cause;
    if (error instanceof Error && Object.isExtensible(error)) Object.assign(error, {
      ...(error instanceof ApiRequestError ? {} : { requestId, operationId: operation.operationId }),
      outcomeUnknown: operation.dispatched && !read && !confirmedWrite && (!(error instanceof ApiRequestError) ||
        ["OPERATION_OUTCOME_UNKNOWN", "OPERATION_IN_PROGRESS", "IDEMPOTENCY_CONFLICT"].includes(error.code) ||
        // A proxy timeout or untyped server failure can follow a commit.
        error.status === 408 || (error.status >= 500 && error.code === "INVALID_REQUEST")),
    });
    throw error;
  }
}

export type PendingAdmission = (runId?: string, planningId?: string) => void;

/** A missing/expired receipt proves nothing about whether a write committed. */
export async function recoverOperationResponse(
  operationId: string, signal?: AbortSignal, whilePending?: PendingAdmission | 'creation',
): Promise<Response | OperationOutcome | null> {
  let failures = 0;
  for (;;) {
    let receipt: OperationStatus;
    try {
      receipt = await jsonRequest(
        'operation_status', { operationId }, { signal, timeoutMs: 2_000 });
    } catch (error) {
      // A restart may interrupt both the write and its first receipt read.
      // Only a tracked opening or Planner turn follows pending work and
      // backs off on a transient server response.
      if (signal?.aborted || failures >= 2 || !isTransientReadError(error) ||
          (!whilePending && error instanceof ApiRequestError)) return null;
      await waitForRetry(250 * 2 ** failures++, signal);
      continue;
    }
    failures = 0;
    // Even a well-formed snapshot is not evidence of which request completed.
    if (signal?.aborted || receipt?.operationId !== operationId) return null;
    // A pending/interrupted admission and a terminal result are mutually
    // exclusive in both the live registry and the durable journal.
    if (receipt.state !== 'completed' && (receipt.response != null || receipt.outcome != null)) return null;
    if (receipt.state === 'interrupted') {
      // The previous process can no longer finish this stream. Retain its
      // exact admission for snapshot recovery, without polling or resending.
      if (typeof whilePending === "function") whilePending(receipt.pendingRunId, receipt.pendingPlanningId);
      return null;
    }
    if (receipt.state === 'pending' && whilePending) {
      // Only the original operation can supply evidence. Planner admission
      // validates the pair; do not silently turn malformed IDs into omissions.
      if (whilePending === 'creation') {
        if (receipt.pendingRunId != null || receipt.pendingPlanningId != null) return null;
      } else whilePending(receipt.pendingRunId, receipt.pendingPlanningId);
      await waitForRetry(1500, signal);
      continue;
    }
    if (receipt.state !== 'completed' || receipt.pendingRunId != null || receipt.pendingPlanningId != null) return null;
    let response = receipt.response;
    if (response != null && receipt.outcome != null) return null; // Full and compact are alternative terminal receipts.
    if (!response && receipt.outcome) {
      const outcome = receipt.outcome;
      if (outcome.status === 200 && !outcome.errorInfo) return outcome;
      if (outcome.status >= 400 && outcome.errorInfo) {
        response = { status: outcome.status, body: { error: outcome.errorInfo.message,
          errorInfo: outcome.errorInfo, runId: outcome.runId, planningId: outcome.planningId } };
      }
    }
    if (!response || !Number.isInteger(response.status) || response.status < 200 || response.status > 599) return null;
    try {
      return new Response(JSON.stringify(response.body), { status: response.status,
        headers: { 'Content-Type': 'application/json', 'X-Pi-N-Replayed': '1' } });
    } catch { return null; }
  }
}

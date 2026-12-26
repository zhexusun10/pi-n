import { t } from '../i18n';
import { createUuid } from '../lib/uuid';
import { fetchApi, getApiTransportSignal, isCurrentApiResponse } from './apiBase';
import { BROWSER_API_MEDIA_TYPE, COMMAND_POLICIES, type ApiCommand, type OperationOutcome, type OperationStatus, type RequestPolicy } from './apiContract.generated';
import { ApiRequestError, CompletedWithoutResultError, DesktopBackendError, isTransientReadError, ReadTransportError, responseError } from './apiErrors';
import { isTauriDesktop } from './desktopPlatform';
import { enableRuntimeEvents } from './runtimeEvents';
import { withRequestTimeout } from './requestTimeout';

// The empty key is the command default. Only literal string operations can
// override it, matching serde_json::Value::as_str (never coerce arrays).
const policies = new Map(Object.entries(COMMAND_POLICIES).map(([command, entries]) =>
  [command, new Map<string, RequestPolicy>(Object.entries(entries))] as const));
const unknownPolicy: RequestPolicy = { read: false, bounded: false, mutatesSnapshot: false };

export function requestPolicy(command: string, body: Record<string, unknown> = {}): RequestPolicy {
  const entries = policies.get(command);
  const operation = typeof body.operation === 'string' ? body.operation : '';
  return entries?.get(operation) ?? entries?.get('') ?? unknownPolicy;
}

export function isReadRequest(command: string, body: Record<string, unknown> = {}): boolean {
  return requestPolicy(command, body).read;
}

let backendInstance: { value: string; owner: AbortSignal } | null = null;
const operationKeys = new Map<string, string>();
export interface ApiRequestOptions<T> {
  signal?: AbortSignal;
  /** null explicitly permits an interactive or long-running operation. */
  timeoutMs?: number | null;
  timeoutMessage?: string;
  operationId?: string;
  /** Stable business request identity, such as an existing Steer requestId. */
  operationKey?: string;
  validate?: (value: unknown) => T;
  revalidateReplay?: (result: T, signal?: AbortSignal) => Promise<T>;
  recoverProjection?: (outcome: OperationOutcome, signal?: AbortSignal) => Promise<T>;
}

export function observeApiResponse(response: Response, signal?: AbortSignal): void {
  signal?.throwIfAborted();
  if (response.status === 415 || !isCurrentApiResponse(response)) return;
  const instance = response.headers.get('x-pi-n-instance');
  if (instance && /^[0-9a-f-]{36}$/i.test(instance)) {
    // Keep issued tokens across URL invalidation; their backend epoch remains authoritative.
    backendInstance = { value: instance, owner: getApiTransportSignal() };
  }
  if (response.headers.get('x-pi-n-events') === '1') enableRuntimeEvents();
}

export function requestHeaders(command: ApiCommand, body: Record<string, unknown>, options: Pick<ApiRequestOptions<unknown>, 'operationId' | 'operationKey'> = {}) {
  const requestId = createUuid();
  const headers: Record<string, string> = { 'Content-Type': BROWSER_API_MEDIA_TYPE, 'X-Pi-N-Request-Id': requestId };
  let operationId = options.operationId ?? (options.operationKey ? operationKeys.get(options.operationKey) : undefined);
  if (!isReadRequest(command, body)) {
    const instance = backendInstance?.owner === getApiTransportSignal() ? backendInstance.value : null;
    if (!operationId && instance) {
      operationId = options.operationKey ? operationKeys.get(options.operationKey) : undefined;
      operationId ??= `${instance}:${Date.now()}:${createUuid()}`;
      if (options.operationKey) {
        // Eviction drops only automatic identity reuse; explicit operationId remains available.
        if (operationKeys.size >= 256) operationKeys.delete(operationKeys.keys().next().value!);
        operationKeys.set(options.operationKey, operationId);
      }
    }
    if (operationId) headers['X-Pi-N-Operation'] = operationId;
  }
  return { headers, requestId, operationId };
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

export async function jsonRequest<T>(command: ApiCommand, body: Record<string, unknown> = {}, options: ApiRequestOptions<T> = {}): Promise<T> {
  const { read, bounded } = requestPolicy(command, body);
  // Receipt reads have one retry budget across port rotation and backoff.
  const retryLookup = read && command !== 'operation_status';
  const { headers, requestId, operationId } = requestHeaders(command, body, options);
  let confirmedWrite = false;
  const send = async (signal?: AbortSignal): Promise<T> => {
    let response: Response | undefined;
    let data: unknown;
    try {
      response = await fetchApi(`/api/${command}`, { method: 'POST', headers, cache: 'no-store', body: JSON.stringify(body), signal }, { retrySafe: retryLookup });
      observeApiResponse(response, signal);
      data = await response.json();
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      // Older servers return a plain-text 415 before admitting any command.
      if (response?.status === 415) throw responseError(null, response.status, requestId, operationId);
      // A 409 can reject reuse of a token whose receipt belongs to another
      // request. Only an original, dispatched reply can recover its own 409.
      const conflict = !read && response?.status === 409;
      const canProbe = !conflict || response?.headers.get('x-pi-n-replayed') === '0';
      const recovered = !read && operationId && canProbe ? await recoverOperationResponse(operationId, signal) : null;
      if (signal?.aborted) throw signal.reason ?? error;
      if (conflict && recovered?.status !== 409) {
        throw responseError({ errorInfo: { code: 'OPERATION_OUTCOME_UNKNOWN' } }, 409, requestId, operationId);
      }
      if (recovered instanceof Response) {
        response = recovered;
        data = await recovered.json();
      } else if (recovered) {
        confirmedWrite = true;
        if (!options.recoverProjection || !recovered.projection) throw new CompletedWithoutResultError();
        return options.recoverProjection(recovered, signal);
      } else if (!response) {
        if (error instanceof DesktopBackendError) throw error;
        if (read) throw new ReadTransportError(t('无法连接后端，请在终端运行 npm run backend。'), { cause: error });
        throw new Error(t('请求连接中断，操作结果尚未确认，请刷新检查后再重试。'), { cause: error });
      } else if (read && !response.ok) throw responseError(null, response.status, requestId);
      else if (read && error instanceof TypeError) throw new ReadTransportError(t('无法连接后端，请在终端运行 npm run backend。'), { cause: error });
      else throw new Error(isTauriDesktop()
        ? t('桌面后端未返回有效响应 ({0})，请重试或重启应用。', response.status)
        : t('后端未返回有效响应 ({0})，请确认终端中的后端已启动。', response.status));
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid API response envelope');
    const envelope = data as Record<string, unknown>;
    if (!response.ok || envelope.error) throw responseError(data, response.status, requestId, operationId);
    if (!Object.hasOwn(envelope, 'result')) throw new Error('Invalid API response envelope');
    confirmedWrite = !read;
    const result = options.validate ? options.validate(envelope.result) : envelope.result as T;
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
      ...(error instanceof ApiRequestError ? {} : { requestId, operationId }),
      outcomeUnknown: !read && !confirmedWrite && (!(error instanceof ApiRequestError) ||
        ["OPERATION_OUTCOME_UNKNOWN", "OPERATION_IN_PROGRESS"].includes(error.code)),
    });
    throw error;
  }
}

export type PendingAdmission = (runId?: string, planningId?: string) => void;

/** A missing/expired receipt proves nothing about whether a write committed. */
export async function recoverOperationResponse(
  operationId: string, signal?: AbortSignal, whilePending?: PendingAdmission,
): Promise<Response | OperationOutcome | null> {
  let failures = 0;
  for (;;) {
    let receipt: OperationStatus;
    try {
      receipt = await jsonRequest<OperationStatus>(
        'operation_status', { operationId }, { signal, timeoutMs: 2_000 });
    } catch (error) {
      // A restart may interrupt both the write and its first receipt read.
      // Retry only transport failures for ordinary writes. Only the Planner
      // follows pending work or backs off on a transient server response.
      if (signal?.aborted || failures >= 2 || !isTransientReadError(error) ||
          (!whilePending && error instanceof ApiRequestError)) return null;
      await waitForRetry(250 * 2 ** failures++, signal);
      continue;
    }
    failures = 0;
    // Legacy cached responses may omit the echo, never contradict it.
    if (signal?.aborted || (receipt?.operationId !== undefined && receipt.operationId !== operationId)) return null;
    if (receipt?.state === 'interrupted') {
      // The previous process can no longer finish this stream. Retain its
      // exact admission for snapshot recovery, without polling or resending.
      if (receipt.operationId === operationId) whilePending?.(receipt.pendingRunId, receipt.pendingPlanningId);
      return null;
    }
    if (receipt?.state === 'pending' && whilePending) {
      // Only the original operation can supply evidence. Planner admission
      // validates the pair; do not silently turn malformed IDs into omissions.
      if (receipt.operationId === operationId) whilePending(receipt.pendingRunId, receipt.pendingPlanningId);
      else whilePending();
      await waitForRetry(1500, signal);
      continue;
    }
    if (receipt?.state !== 'completed') return null;
    let response = receipt.response;
    if (response && receipt.outcome) return null; // Full and compact are alternative terminal receipts.
    if (!response && receipt.operationId === operationId && receipt.outcome) {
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

import type { ApiRequest } from './apiTypes';
import { t } from '../i18n';
import { isCurrentApiResponse, probeDesktopBackendError } from './apiBase';
import { apiOperation, recoverOperationResponse, type PendingAdmission } from './apiClient';
import { isTauriDesktop } from './desktopPlatform';
import { combineAbortSignals, withRequestTimeout, throwIfAborted } from './requestTimeout';
import { PlanningNotDispatchedError } from './planningErrors';
import { sseFrames } from './sseFrames';

// HTTP/1.1: one shared event stream, one terminal, one TUI and a
// reserved short-request slot leave two simultaneous Planner readers.
// Never queue a stale write or evict a submission before admission.
const plannerReaders = new Set<AbortController>();
const maxPlannerReaders = 2;

/** One streaming write. Only a lost transport can switch to receipt reads;
 * a consumer returning or throwing closes the iterator, never retries the POST. */
export function postPlanningStream(body: ApiRequest<'plan_goal_stream'>, signal: AbortSignal | undefined, pending: PendingAdmission, detached?: AbortSignal) {
  const operation = apiOperation('plan_goal_stream', body);
  const { requestId } = operation;
  const idleMs = 45_000;
  const idleMessage = t('规划连接长时间未收到心跳，请刷新检查规划记录。');

  const reply = async (response: Response) => ({
    status: response.status, ok: response.ok, replayed: response.headers.get('x-pi-n-replayed') === '1',
    body: await response.json().catch(() => null),
  });

  const reader = new AbortController();
  const handoff = () => reader.abort();
  const admitted = () => {
    if (detached?.aborted) handoff();
    else detached?.addEventListener('abort', handoff, { once: true });
  };

  async function* receive() {
    let response: Response | undefined, error: unknown;
    if (plannerReaders.size >= maxPlannerReaders) {
      throw new PlanningNotDispatchedError(new Error(t('后端正在处理过多操作，请稍后重试。')));
    }
    plannerReaders.add(reader);
    try {
      // Keep JSON replays under the header deadline, including their body.
      // For SSE the reader takes over cancellation and the per-packet deadline.
      const opened = await withRequestTimeout(async deadline => {
        const result = await operation.send(deadline);
        return !result.ok || result.headers.get('content-type')?.includes('application/json') ? reply(result) : result;
      }, idleMs, idleMessage, signal);
      if (!(opened instanceof Response)) {
        yield opened;
        return;
      }
      response = opened;
      if (!response.body) throw new Error(t('浏览器不支持流式响应读取'));
      // Handoff cancels only the SSE reader. Recovery below keeps the
      // original token and the independent caller cancellation signal.
      yield* sseFrames(response.body, idleMs, idleMessage, combineAbortSignals(reader.signal, signal));
      error = new Error(t('规划连接已结束，但未收到完成结果。请刷新检查规划记录后重试。'));
    } catch (cause) { error = cause; }
    finally {
      plannerReaders.delete(reader);
      detached?.removeEventListener('abort', handoff);
      reader.abort();
    }

    throwIfAborted(signal);
    if (!operation.dispatched) throw new PlanningNotDispatchedError(error);
    const { operationId } = operation;
    const receipt = operationId && await recoverOperationResponse(operationId, signal, pending);
    throwIfAborted(signal);
    if (receipt) {
      yield receipt instanceof Response ? await reply(receipt) : { outcome: receipt };
      return;
    }
    if (!detached?.aborted && response && isTauriDesktop() && isCurrentApiResponse(response)) {
      try { error = await probeDesktopBackendError(error, signal) ?? error; }
      finally { throwIfAborted(signal); }
    }
    if (error instanceof Error && Object.isExtensible(error)) Object.assign(error, { requestId, operationId, outcomeUnknown: true });
    throw error;
  }
  return { requestId, admitted, get operationId() { return operation.operationId; }, events: receive() };
}

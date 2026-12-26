import type { PlannerRequest } from './apiContract.generated';
import { t } from '../i18n';
import { fetchApi, isCurrentApiResponse, probeDesktopBackendError } from './apiBase';
import { observeApiResponse, recoverOperationResponse, requestHeaders, type PendingAdmission } from './apiClient';
import { isTauriDesktop } from './desktopPlatform';
import { withRequestTimeout } from './requestTimeout';
import { sseFrames } from './sseFrames';

/** One streaming write. Only a lost transport can switch to receipt reads;
 * a consumer returning or throwing closes the iterator, never retries the POST. */
export function postPlanningStream(body: PlannerRequest, signal: AbortSignal | undefined, pending: PendingAdmission) {
  const { headers, requestId, operationId } = requestHeaders('plan_goal_stream', body);
  const idleMs = 45_000;
  const idleMessage = t('规划连接长时间未收到心跳，请刷新检查规划记录。');

  const reply = async (response: Response) => ({
    status: response.status, ok: response.ok, replayed: response.headers.get('x-pi-n-replayed') === '1',
    body: await response.json().catch(() => null),
  });

  async function* receive() {
    let response: Response | undefined, error: unknown;
    try {
      // Keep JSON replays under the header deadline, including their body.
      // For SSE the reader takes over cancellation and the per-packet deadline.
      const opened = await withRequestTimeout(async deadline => {
        const result = await fetchApi('/api/plan_goal_stream', {
          method: 'POST', headers, body: JSON.stringify(body), signal: deadline,
        });
        observeApiResponse(result, deadline);
        return !result.ok || result.headers.get('content-type')?.includes('application/json') ? reply(result) : result;
      }, idleMs, idleMessage, signal);
      if (!(opened instanceof Response)) {
        yield opened;
        return;
      }
      response = opened;
      if (!response.body) throw new Error(t('浏览器不支持流式响应读取'));
      yield* sseFrames(response.body, idleMs, idleMessage, signal);
      error = new Error(t('规划连接已结束，但未收到完成结果。请刷新检查规划记录后重试。'));
    } catch (cause) { error = cause; }

    signal?.throwIfAborted();
    const receipt = operationId && await recoverOperationResponse(operationId, signal, pending);
    signal?.throwIfAborted();
    if (receipt) {
      yield receipt instanceof Response ? await reply(receipt) : { outcome: receipt };
      return;
    }
    if (response && isTauriDesktop() && isCurrentApiResponse(response)) {
      try { error = await probeDesktopBackendError(error, signal) ?? error; }
      finally { signal?.throwIfAborted(); }
    }
    if (error instanceof Error && Object.isExtensible(error)) Object.assign(error, { requestId, operationId, outcomeUnknown: true });
    throw error;
  }
  return { requestId, operationId, events: receive() };
}

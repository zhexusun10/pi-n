import { t } from '../i18n';
import type { PlanningSummary, Snapshot } from '../types';
import type { SnapshotPollRequest, SnapshotPollResponse } from './apiContract.generated';
import { applySnapshotDelta } from './snapshotDelta';

export type NavigationRead = SnapshotPollResponse & { snapshot: Snapshot };

export type RunQueries = ReturnType<typeof createRunQueries>;
export type PlannerQueries = Pick<RunQueries, 'listPlannings' | 'getPlanning' | 'activePlannings' | 'getPlanningSnapshot' | 'snapshotForRun'>;

type Read = <T>(command: 'conversation_revisions' | 'snapshot' | 'snapshot_if_changed' |
  'get_planning_snapshot' | 'get_planning' | 'list_plannings',
  body: Record<string, unknown>, signal?: AbortSignal) => Promise<T>;

/** Read-side protocol. Scheduling, cancellation and publication belong to the caller. */
export function createRunQueries(request: Read) {
  return {
    getPlanningSnapshot: (planningId: string, repository: string, signal?: AbortSignal) =>
      request<Snapshot>('get_planning_snapshot', { planningId, repository }, signal),
    getPlanning: (planningId: string, signal?: AbortSignal) => request<PlanningSummary>('get_planning', { planningId }, signal),
    listPlannings: (repository?: string, signal?: AbortSignal) => request<PlanningSummary[]>('list_plannings', repository ? { repository } : {}, signal),
    activePlannings: (repository: string, signal?: AbortSignal) =>
      request<PlanningSummary[]>('list_plannings', { repository, activeOnly: true }, signal),
    async conversationRevisions(runIds: string[], signal?: AbortSignal) {
      const revisions = await request<(number | null)[]>('conversation_revisions', { runIds }, signal);
      if (!Array.isArray(revisions) || revisions.length !== runIds.length ||
          revisions.some(value => value !== null && (!Number.isSafeInteger(value) || value <= 0))) {
        throw new Error('Invalid conversation revisions');
      }
      return revisions;
    },
    snapshot: (signal?: AbortSignal) => request<Snapshot>('snapshot', {}, signal),
    async navigationSnapshot(runId: string, signal?: AbortSignal): Promise<Snapshot | NavigationRead> {
      const result = await request<Snapshot | NavigationRead>('snapshot', { runId, withVersion: true }, signal);
      // Older servers and a contended live Run can return just the durable snapshot.
      if (!result || typeof result !== 'object') throw new Error('Invalid navigation response');
      if ('snapshot' in result && (!result.version || typeof result.version !== 'string' ||
          !Array.isArray(result.activity) || result.delta || result.busy)) throw new Error('Invalid navigation cursor');
      const state = 'snapshot' in result ? result.snapshot : result;
      if (!state || state.runId !== runId) throw new Error(t('执行记录与请求不匹配'));
      return result;
    },
    async snapshotForRun(runId: string, signal?: AbortSignal) {
      const snapshot = await request<Snapshot>('snapshot', { runId }, signal);
      if (!snapshot || snapshot.runId !== runId) throw new Error(t('执行记录与请求不匹配'));
      return snapshot;
    },
    async snapshotIfChanged(version: string | null, signal?: AbortSignal, runId?: string, base?: Snapshot) {
      const read = (version: string | null, delta: boolean) => request<SnapshotPollResponse>('snapshot_if_changed',
        { version, delta, ...(delta ? { executionUpdates: true } : {}), ...(runId ? { runId } : {}) } satisfies SnapshotPollRequest, signal);
      let result = await read(version, !!base && !!version && base.runId === runId);
      if (!result || typeof result.version !== 'string') throw new Error('Invalid snapshot poll response');
      if (result.delta) {
        try {
          if (!base || !version || base.runId !== runId) throw new Error('Missing snapshot delta base');
          result = { ...result, snapshot: applySnapshotDelta(base, version, result.version, result.delta) };
        } catch {
          result = await read(null, false);
          // A busy re-route cannot acknowledge a version or discard the old base.
          if (result?.busy && result.snapshot === null && !result.delta) return { ...result, version: version ?? '' };
          if (!result || typeof result.version !== 'string' || !result.snapshot || result.delta) throw new Error('Invalid full snapshot response');
        }
      }
      if (result.snapshot && runId && result.snapshot.runId !== runId) throw new Error('Snapshot Run does not match its requested Run');
      return result;
    },
  };
}

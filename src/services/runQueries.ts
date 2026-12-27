import { t } from '../i18n';
import type { Snapshot, WireSnapshot } from '../types';
import type { SnapshotPollRequest, SnapshotPollResponse } from './apiContract.generated';
import type { ApiRequest, ApiSend } from './apiTypes';
import { applySnapshotDelta, checkSnapshotOrder, validatePlanningSummary, validateRunSnapshot, validateSnapshot } from './snapshotDelta';

export type NavigationRead = SnapshotPollResponse & { snapshot: WireSnapshot };

export type RunQueries = ReturnType<typeof createRunQueries>;
export type PlannerQueries = Pick<RunQueries, 'listPlannings' | 'getPlanning' | 'activePlannings' | 'getPlanningSnapshot' | 'snapshotForRun'>;

type Read = ApiSend<'conversation_revisions' | 'snapshot' | 'snapshot_if_changed' |
  'get_planning_snapshot' | 'get_planning' | 'list_plannings'>;

function validPoll(result: SnapshotPollResponse, runId?: string) {
  return !!result && typeof result === 'object' && typeof result.version === 'string' &&
    (result.busy === undefined || typeof result.busy === 'boolean') &&
    (!('runId' in result) || result.runId === (runId ?? result.snapshot?.runId)) &&
    Array.isArray(result.activity) && result.activity.every(item => item && typeof item.kind === 'string' &&
      Array.isArray(item.nodes) && item.nodes.every((node: unknown) => typeof node === 'string') &&
      (item.phase === undefined || typeof item.phase === 'string'));
}

/** Read-side protocol. Scheduling, cancellation and publication belong to the caller. */
export function createRunQueries(request: Read) {
  async function summaries(body: ApiRequest<'list_plannings'>, signal?: AbortSignal) {
    const list = await request('list_plannings', body, signal);
    if (!Array.isArray(list)) throw new Error('Invalid Planner summaries');
    return list.map(summary => validatePlanningSummary(summary));
  }
  return {
    async getPlanningSnapshot(planningId: string, repository: string, signal?: AbortSignal) {
      const snapshot = validateRunSnapshot(await request('get_planning_snapshot', { planningId, repository }, signal));
      if ((snapshot.planningId ?? snapshot.planning?.planningId) !== planningId) throw new Error(t('执行记录与请求不匹配'));
      return snapshot;
    },
    getPlanning: async (planningId: string, signal?: AbortSignal) =>
      validatePlanningSummary(await request('get_planning', { planningId }, signal), planningId),
    listPlannings: (repository?: string, signal?: AbortSignal) => summaries(repository ? { repository } : {}, signal),
    activePlannings: (repository: string, signal?: AbortSignal) => summaries({ repository, activeOnly: true }, signal),
    async conversationRevisions(runIds: string[], signal?: AbortSignal) {
      const revisions = await request('conversation_revisions', { runIds }, signal);
      if (!Array.isArray(revisions) || revisions.length !== runIds.length ||
          revisions.some(value => value !== null && (!Number.isSafeInteger(value) || value <= 0))) {
        throw new Error('Invalid conversation revisions');
      }
      return revisions;
    },
    snapshot: async (signal?: AbortSignal) => validateSnapshot(await request('snapshot', {}, signal)),
    async navigationSnapshot(runId: string, signal?: AbortSignal): Promise<WireSnapshot | NavigationRead> {
      const result = await request('snapshot', { runId, withVersion: true }, signal);
      // A contended live Run can return just the durable snapshot.
      if (!result || typeof result !== 'object') throw new Error('Invalid navigation response');
      if (!('snapshot' in result)) return validateRunSnapshot(result, runId);
      if (!validPoll(result, runId) || !result.version || result.delta !== undefined || result.busy) {
        throw new Error('Invalid navigation cursor');
      }
      validateRunSnapshot(result.snapshot, runId);
      return result;
    },
    snapshotForRun: async (runId: string, signal?: AbortSignal) =>
      validateRunSnapshot(await request('snapshot', { runId }, signal), runId),
    async snapshotIfChanged(version: string | null, signal?: AbortSignal, runId?: string, base?: Snapshot) {
      const read = (version: string | null, delta: boolean) => request('snapshot_if_changed',
        { version, delta, ...(runId ? { runId } : {}) } satisfies SnapshotPollRequest, signal);
      let current: WireSnapshot | undefined;
      if (base && runId) {
        try { current = validateRunSnapshot(base, runId); }
        catch { version = null; } // A preview cannot supply even an unchanged response.
      }
      let result = await read(version, !!current && !!version);
      if (result?.delta !== undefined) {
        try {
          if (!current || !version || result.snapshot !== null || result.busy || !validPoll(result, runId)) {
            throw new Error('Invalid snapshot delta envelope');
          }
          return { ...result, snapshot: applySnapshotDelta(current, version, result.version, result.delta) };
        } catch {
          result = await read(null, false);
          if (!result || result.delta !== undefined || (!result.busy && !result.snapshot)) throw new Error('Invalid full snapshot response');
        }
      }
      if (!validPoll(result, runId)) throw new Error('Invalid snapshot poll response');
      if (result.busy && result.snapshot === null) return { ...result, version: version ?? '' };
      if (result.busy || !result.version || (result.snapshot === null && result.version !== version)) {
        throw new Error('Invalid snapshot poll cursor');
      }
      if (result.snapshot !== null) {
        const next = runId ? validateRunSnapshot(result.snapshot, runId) : validateSnapshot(result.snapshot);
        if (current) checkSnapshotOrder(current, next);
      }
      return result;
    },
  };
}

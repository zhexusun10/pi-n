import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultConfig, emptySnapshot, type PlanStreamEvent } from '../src/types.ts';
import { planningFailureDisposition } from '../src/services/planningErrors.ts';
import { plannerSteerReceipt } from '../src/services/executionIndex.ts';
import { createRunControl, directStopTarget } from '../src/services/runControls.ts';
import { runCapabilitiesFixture } from './fixtures/run-capabilities.ts';
import { RUN_PHASES, isRunPhase } from '../src/lib/runPhases.generated.ts';
import { conversationCursor } from '../src/features/conversation/domain/composerTarget.ts';
import { captureGraphCommands, createGraphExecutor, type GraphCommand } from '../src/features/planner/application/graphCommands.ts';
import { createRunPublication } from '../src/features/conversation/application/runPublication.ts';
import { createDirectApprovals } from '../src/features/planner/application/directApprovals.ts';
import { RunSnapshotStore } from '../src/services/runSnapshotStore.ts';
import { applySnapshotDelta, validateSnapshot } from '../src/services/snapshotDelta.ts';
import { isReadRequest, jsonRequest, recoverOperationResponse, requestPolicy } from '../src/services/apiClient.ts';
import {
  ApiRequestError, CompletedWithoutResultError, hasUnknownOutcome, isTransientReadError,
  ReadTransportError, responseError, RunNotFoundError,
} from '../src/services/apiErrors.ts';
import { invalidateBackendBaseUrl, resetApiBaseForTest } from '../src/services/apiBase.ts';
import { ambientApi } from '../src/services/backend/ambient.ts';
import { conversationApi } from '../src/services/backend/conversation.ts';
import { historyApi } from '../src/services/backend/history.ts';
import { imageApi } from '../src/services/backend/images.ts';
import { plannerApi } from '../src/services/backend/planner.ts';
import { runQueries } from '../src/services/backend/runs.ts';
import { settingsApi } from '../src/services/backend/settings.ts';
import { retentionApi } from '../src/services/backend/retention.ts';
import { piExtensions } from '../src/services/piExtensions.ts';
import { RequestTimeoutError } from '../src/services/requestTimeout.ts';
import type { SnapshotDelta } from '../src/services/apiContract.generated.ts';

const response = (result: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ result }), { headers: { 'Content-Type': 'application/json', ...headers } });

test('snapshot deltas preserve unchanged identities, deletions, event order and caller ownership', () => {
  const base = { ...emptySnapshot, runId: 'delta', old: true,
    events: [{ sequence: 2, timestamp: 1, type: 'started' }] };
  const patch: SnapshotDelta = { baseVersion: 'epoch:1', version: 'epoch:2',
    set: { phase: 'completed', extra: null }, removed: ['old'], afterSequence: 2,
    events: [{ sequence: 4, timestamp: 2, type: 'finished' }] };
  const next = applySnapshotDelta(base, 'epoch:1', 'epoch:2', patch);
  assert.equal(next.graph, base.graph);
  assert.equal(next.phase, 'completed');
  assert.equal('old' in next, false);
  assert.equal(base.old, true);
  assert.equal(base.events.length, 1);
  assert.deepEqual(next.events.map(event => event.sequence), [2, 4]);
  for (const invalid of [
    { ...patch, baseVersion: 'other' }, { ...patch, version: 'other' }, { ...patch, afterSequence: 3 },
    { ...patch, removed: ['runId'] }, { ...patch, set: { runId: 'other' } },
    { ...patch, events: [{ sequence: 1, timestamp: 2, type: 'stale' }] },
    { ...patch, removed: ['graph'] }, { ...patch, set: { nodes: { wrong: { status: 'done' } } } },
  ]) assert.throws(() => applySnapshotDelta(base, 'epoch:1', 'epoch:2', invalid));
  const special = JSON.parse('{"__proto__":{"polluted":true}}');
  const safe = applySnapshotDelta(base, 'epoch:1', 'epoch:2', { ...patch, set: special });
  assert.equal(Object.getPrototypeOf(safe), Object.prototype);
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
  assert.throws(() => validateSnapshot({ runId: 'missing-graph' }));
});

test('snapshot deltas validate authoritative history before publishing it', () => {
  const plannerHistory = { removedPlanningIds: [], removedInputSequences: [], prefixes: [{ planning_id: 'p' }],
    replacements: [], unresolvedEdits: [] };
  const executionHistory = { retiredIds: [], editSequences: [], removedInputSequences: [], prefixes: [] };
  const deliveryFacts = { withdrawnSequences: [], queueOwners: [] };
  const base = validateSnapshot({ ...emptySnapshot, plannerHistory, executionHistory, deliveryFacts });
  const apply = (set: SnapshotDelta['set'], removed: string[] = []) => applySnapshotDelta(base, 'a', 'b', {
    baseVersion: 'a', version: 'b', afterSequence: 0, events: [], set, removed,
  });
  const next = apply({ plannerHistory: { ...plannerHistory, prefixes: [{ planning_id: 'p', end_offset: 0 }] } });
  assert.equal(next.plannerHistory?.prefixes[0].end_offset, 0);
  assert.equal(base.plannerHistory?.prefixes[0].end_offset, undefined);
  assert.equal(next.executionHistory, base.executionHistory);
  assert.equal(next.deliveryFacts, base.deliveryFacts);
  // A delta must not switch to legacy inference or let a later window reopen an unavailable log.
  for (const key of ['plannerHistory', 'executionHistory', 'deliveryFacts']) {
    assert.throws(() => apply({}, [key]), /Invalid/);
  }
  assert.throws(() => apply({ plannerHistory: { ...plannerHistory, prefixes: [
    { planning_id: 'p' }, { planning_id: 'p', end_offset: 300 },
  ] } }), /Invalid Planner history/);
  const window = { executionId: 'e', editSequence: 1, endOffset: 0, editable: false };
  assert.throws(() => validateSnapshot({ ...base, executionHistory: { ...executionHistory,
    prefixes: [window, { ...window, endOffset: 300 }] } }), /Invalid execution history/);
  assert.throws(() => apply({ plannerHistory: { ...plannerHistory, prefixes: [{ planning_id: 'p', end_offset: -1 }] } }));
  assert.throws(() => apply({ executionHistory: { ...executionHistory, prefixes: [
    { executionId: 'e', editSequence: 1, endOffset: Number.MAX_SAFE_INTEGER + 1, editable: true },
  ] } }));
  assert.throws(() => apply({ deliveryFacts: { ...deliveryFacts, withdrawnSequences: [0] } }));
  assert.throws(() => validateSnapshot({ ...base, plannerHistory: null }));
});

test('snapshot deltas patch only matching live execution and merger rows', () => {
  const row = { id: 'live', status: 'running', outputBytes: 2, pid: null, metrics: null };
  const base = validateSnapshot({ ...emptySnapshot, runId: 'sparse',
    executions: [{ ...row, id: 'done', status: 'completed' }, row], mergers: [{ ...row, id: 'merge' }] });
  const update = { merger: false, index: 1, id: 'live', outputBytes: 5, pid: 123 };
  const patch: SnapshotDelta = { baseVersion: 'a', version: 'b', set: {}, removed: [], events: [], afterSequence: 0,
    executionUpdates: [update, { ...update, merger: true, id: 'merge', index: 0, outputBytes: 8 }] };
  const store = new RunSnapshotStore(base);
  store.finishPoll(store.beginPoll(base.runId)!, { version: 'a', snapshot: base, activity: [] });
  const ticket = store.beginPoll(base.runId)!;
  const next = applySnapshotDelta(ticket.base!.snapshot, 'a', 'b', patch);
  store.finishPoll(ticket, { version: 'b', snapshot: next, delta: patch, activity: [] });
  assert.equal(store.getView().executions, next.executions);
  assert.equal(store.getView().mergers, next.mergers);
  assert.equal(next.executions[0], base.executions[0]);
  assert.equal(next.executions[1].pid, 123);
  assert.equal(next.mergers![0].outputBytes, 8);
  assert.equal(base.executions[1].outputBytes, 2);
  for (const executionUpdates of [[update, update], [{ ...update, id: 'other' }], [{ ...update, index: 3 }],
    [{ ...update, outputBytes: 1 }], [{ ...update, index: 0, id: 'done' }]]) {
    assert.throws(() => applySnapshotDelta(base, 'a', 'b', { ...patch, executionUpdates }));
  }
  assert.throws(() => applySnapshotDelta(base, 'a', 'b', { ...patch, set: { executions: [] } }));
});

function createPoll(runId: string) {
  const store = new RunSnapshotStore(emptySnapshot);
  return async () => {
    const ticket = store.beginPoll(runId, Math.max(performance.now(), store.status(runId).retryAt))!;
    const result = await runQueries.snapshotIfChanged(ticket.version, undefined, runId, ticket.base?.snapshot);
    store.finishPoll(ticket, result);
    return result;
  };
}

test('snapshot polling applies patches and requests a full projection for an invalid base', async () => {
  const original = globalThis.fetch;
  const runId = 'protocol-delta-fallback';
  const snapshot = { ...emptySnapshot, runId };
  const bodies: Record<string, unknown>[] = [];
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    calls++;
    if (calls === 1) return response({ version: 'epoch:1', snapshot });
    if (calls === 2) return response({ version: 'epoch:2', snapshot: null, delta: {
      baseVersion: 'epoch:1', version: 'epoch:2', set: { phase: 'running' }, removed: [], afterSequence: 0, events: [],
    } });
    if (calls === 3) return response({ version: 'epoch:3', snapshot: null, delta: {
      baseVersion: 'wrong', version: 'epoch:3', set: {}, removed: [], afterSequence: 0, events: [],
    } });
    if (calls === 4) return response({ version: '', snapshot: null, busy: true });
    return response({ version: 'epoch:3', snapshot: { ...snapshot, phase: 'completed' } });
  };
  try {
    const poll = createPoll(runId);
    assert.equal((await poll()).snapshot?.phase, emptySnapshot.phase);
    assert.equal((await poll()).snapshot?.phase, 'running');
    const busy = await poll();
    assert.equal(busy.busy, true);
    assert.equal(busy.version, 'epoch:2');
    assert.equal((await poll()).snapshot?.phase, 'completed');
    assert.equal(bodies[4].version, 'epoch:2');
    assert.equal(bodies[1].delta, true);
    assert.equal(bodies[1].executionUpdates, true);
    assert.equal(bodies[3].version, null);
    assert.equal(bodies[3].delta, false);
  } finally { globalThis.fetch = original; }
});

test('busy snapshots back off per Run without dropping invalidations and reset on success', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const id = 'writer';
  let now = 100;
  store.finishPoll(store.beginPoll(id, now)!, { version: 'v1', snapshot: { ...emptySnapshot, runId: id }, activity: [] }, '', now);
  const busy = { version: 'v1', snapshot: null, busy: true, activity: [] };
  for (const delay of [50, 100, 200, 400, 800, 800]) {
    const ticket = store.beginPoll(id, now)!;
    assert.equal(ticket.base?.version, 'v1');
    store.finishPoll(ticket, busy, '', now);
    store.push(id, 'next');
    assert.equal(store.status(id).watchdogBase, 100);
    assert.equal(store.status(id).pending?.version, 'next');
    assert.equal(store.beginPoll(id, now + delay - 1), null);
    assert.ok(store.beginPoll('other', now));
    now += delay;
  }
  store.finishPoll(store.beginPoll(id, now)!, { ...busy, busy: false }, '', now);
  store.finishPoll(store.beginPoll(id, now)!, busy, '', now);
  assert.equal(store.status(id).retryAt, now + 50);
});

test('busy polls never acknowledge or replace a cached base', async () => {
  const original = globalThis.fetch;
  const runId = 'protocol-busy';
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    calls++;
    if (calls === 1) return response({ version: 'one', snapshot: { ...emptySnapshot, runId } });
    assert.equal(body.version, 'one');
    if (calls === 2) return response({ version: 'one', snapshot: null, busy: true });
    return response({ version: 'two', snapshot: null, delta: {
      baseVersion: 'one', version: 'two', set: { phase: 'paused' }, removed: [], afterSequence: 0, events: [],
    } });
  };
  try {
    const poll = createPoll(runId);
    await poll();
    assert.equal((await poll()).busy, true);
    assert.equal((await poll()).snapshot?.phase, 'paused');
  } finally { globalThis.fetch = original; }
});

test('Run lookup busy retries only reads, within the original timeout and attempt budget', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  let succeedAt = 2;
  globalThis.fetch = async () => ++calls === succeedAt ? response('ok') : new Response(JSON.stringify({
    errorInfo: { code: 'RUN_LOOKUP_BUSY', message: 'busy', retryable: true, requestId: 'server' },
  }), { status: 503 });
  const busy = (e: unknown) => e instanceof ApiRequestError && e.code === 'RUN_LOOKUP_BUSY' && e.retryable;
  try {
    assert.equal(await jsonRequest('history'), 'ok');
    assert.equal(calls, 2);
    succeedAt = 0; calls = 0;
    await assert.rejects(jsonRequest('snapshot'), busy);
    assert.equal(calls, 3);
    calls = 0;
    await assert.rejects(jsonRequest('save_graph'), busy);
    assert.equal(calls, 1);
    calls = 0;
    await assert.rejects(jsonRequest('history', {}, { timeoutMs: 30 }), RequestTimeoutError);
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(calls, 1);
    calls = 0;
    globalThis.fetch = async () => ++calls === 1 ? new Response(JSON.stringify({
      errorInfo: { code: 'RUN_LOOKUP_BUSY', message: 'busy', retryable: true },
    }), { status: 503, headers: { 'Content-Type': 'application/json' } }) :
      new Response('preview', { headers: { 'Content-Type': 'image/png' } });
    assert.equal((await imageApi.getAttachmentImage('preview.png', 'run')).type, 'image/png');
    assert.equal(calls, 2);
  } finally { globalThis.fetch = original; }
});

test('structured errors use stable codes and retain correlation independently of display text', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: '文案改变', errorInfo: {
    code: 'CONFLICT', message: 'A newer revision exists', retryable: false, requestId: 'server-request',
  } }), { status: 409 });
  try {
    await assert.rejects(jsonRequest('save_graph', {}), error => error instanceof ApiRequestError &&
      error.code === 'CONFLICT' && error.requestId === 'server-request' && !error.retryable && error.status === 409);
  } finally { globalThis.fetch = original; }
});

test('JSON clients reject malformed success envelopes and preserve explicit null results', async () => {
  const original = globalThis.fetch;
  try {
    for (const data of [null, [], {}, { unrelated: true }]) {
      globalThis.fetch = async () => new Response(JSON.stringify(data));
      await assert.rejects(jsonRequest('snapshot'), /Invalid API response envelope/);
    }
    globalThis.fetch = async () => response(null);
    assert.equal(await jsonRequest('get_merger_prompt'), null);
  } finally { globalThis.fetch = original; }
});

test('read policy distinguishes stateful commands and provider/extension operations', () => {
  assert.equal(isReadRequest('snapshot'), true);
  assert.equal(isReadRequest('conversation_revisions'), true);
  assert.equal(isReadRequest('ambient_hook_runs'), true);
  assert.equal(isReadRequest('ambient_hook_artifacts'), true);
  assert.equal(isReadRequest('ambient_hook_draft'), false);
  assert.equal(isReadRequest('provider_auth', { operation: 'catalog' }), true);
  assert.equal(isReadRequest('provider_auth', { operation: 'codex_usage' }), true);
  assert.equal(isReadRequest('provider_auth', { operation: 'claude_usage' }), true);
  assert.equal(isReadRequest('provider_auth', { operation: 'logout' }), false);
  assert.equal(isReadRequest('provider_auth', { operation: 'set_model_visibility' }), false);
  assert.equal(isReadRequest('composer_command', { operation: 'poll' }), true);
  for (const command of ['control', 'save_graph', 'load_run', 'plan_goal_stream', 'open_workspace_file', 'unknown']) {
    assert.equal(isReadRequest(command), false);
  }
});

test('generated policies share read safety, timeouts and history invalidation without operation coercion', () => {
  assert.deepEqual(requestPolicy('save_config'), { read: false, bounded: true, mutatesSnapshot: true });
  assert.deepEqual(requestPolicy('control'), { read: false, bounded: false, mutatesSnapshot: true });
  assert.deepEqual(requestPolicy('ambient_hook_draft'), { read: false, bounded: true, mutatesSnapshot: false });
  for (const operation of ['withdraw', 'recover_stopped', 'send_queued']) {
    assert.equal(requestPolicy('composer_command', { operation }).mutatesSnapshot, true);
  }
  assert.deepEqual(requestPolicy('composer_command', { operation: 'poll' }),
    { read: true, bounded: true, mutatesSnapshot: false });
  for (const operation of ['execute', 'constructor', '__proto__', ['poll'], null]) {
    assert.deepEqual(requestPolicy('composer_command', { operation }),
      { read: false, bounded: false, mutatesSnapshot: false });
  }
  assert.equal(isReadRequest('__proto__', { operation: 'catalog' }), false);
});

test('SSE errors retain the server status and never infer deletion from structured prose', () => {
  const frame = { errorInfo: { code: 'PLANNER_INACTIVE', status: 409, message: 'Run not found' } };
  const error = responseError(frame, undefined, 'stream');
  assert.equal(error.status, 409);
  assert.equal(error.code, 'PLANNER_INACTIVE');
  assert.equal(isTransientReadError(error), false);
  const outage = responseError(frame, 503, 'http');
  assert.equal(outage.status, 503);
  assert.equal(isTransientReadError(outage), true);
  const missing = responseError({ errorInfo: { code: 'RUN_NOT_FOUND', retryable: true } }, 503, 'http');
  assert.equal(isTransientReadError(missing), false);
  assert.equal(responseError({ errorInfo: { message: 'Run not found' } }, 400, 'http').code, 'INVALID_REQUEST');
});

test('mutations reuse a stable operation identity and expose uncertain outcomes for lookup', async () => {
  const original = globalThis.fetch;
  resetApiBaseForTest();
  const instance = '11111111-1111-4111-8111-111111111111';
  const headers: Headers[] = [];
  let fail = false;
  globalThis.fetch = async (_url, init) => {
    headers.push(new Headers(init?.headers));
    if (fail) throw new TypeError('lost response');
    return response(null, { 'x-pi-n-instance': instance });
  };
  try {
    await jsonRequest('snapshot');
    await jsonRequest('control', { action: 'pause', runId: 'run-1' }, { operationKey: 'same-action' });
    fail = true;
    await assert.rejects(jsonRequest('control', { action: 'pause', runId: 'run-1' }, { operationKey: 'same-action' }), error => {
      const unknown = error as Error & { operationId: string; outcomeUnknown: boolean };
      assert.equal(unknown.outcomeUnknown, true);
      return hasUnknownOutcome(error) && unknown.operationId === headers[1].get('X-Pi-N-Operation');
    });
    assert.equal(headers[1].get('X-Pi-N-Operation'), headers[2].get('X-Pi-N-Operation'));
    assert.notEqual(headers[1].get('X-Pi-N-Request-Id'), headers[2].get('X-Pi-N-Request-Id'));
    assert.ok(headers[1].get('X-Pi-N-Operation')?.startsWith(instance + ':'));
  } finally { globalThis.fetch = original; resetApiBaseForTest(); }
});

test('queue HTTP identities and JSON selectors stay bound to the exact owner, operation and message', async t => {
  resetApiBaseForTest();
  const instance = '11111111-1111-4111-8111-111111111111';
  const requestId = '11111111-1111-4111-8111-111111111112';
  const worker = { runId: 'run', node: 'merger', executionId: 'worker' };
  const operations: string[] = [];
  let wrongOwner = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/snapshot')) return response(emptySnapshot, { 'x-pi-n-instance': instance });
    const body = JSON.parse(String(init.body));
    const { runId, operation, node, executionId, planningId } = body;
    assert.equal(body.requestId, requestId);
    assert.equal(body.detail, 'metadata');
    assert.equal(typeof executionId === 'string', typeof node === 'string');
    assert.notEqual(typeof executionId, typeof planningId);
    const token = new Headers(init.headers).get('X-Pi-N-Operation');
    assert.ok(token && token.startsWith(instance + ':'));
    operations.push(token);
    const snapshot = { ...emptySnapshot, runId, executions: [{ node, id: executionId }] };
    return response({ snapshot, messages: [], executionId: wrongOwner ? 'wrong' : executionId, planningId,
      pending: operation === 'recover_stopped' ? false : undefined });
  });
  try {
    await jsonRequest('snapshot');
    for (const owner of [worker, { ...worker, runId: 'other' }, { ...worker, node: 'other' },
      { ...worker, executionId: 'publication' }, { runId: 'run', planningId: 'worker' }, { runId: 'run', planningId: 'new' }]) {
      await conversationApi.withdrawMessages(owner, requestId);
    }
    for (const action of ['send', 'withdraw'] as const) {
      for (const id of ['one', 'two']) await conversationApi.withdrawMessages(worker, requestId, { id, action });
    }
    await conversationApi.recoverStopped(worker.runId, worker.node, worker.executionId, new AbortController().signal, requestId);
    assert.equal(new Set(operations).size, operations.length);
    await conversationApi.withdrawMessages(worker, requestId);
    assert.equal(operations[0], operations.at(-1));
    wrongOwner = true;
    await assert.rejects(conversationApi.withdrawMessages(worker, requestId));
    await assert.rejects(conversationApi.withdrawMessages({ runId: worker.runId, planningId: 'new' }, requestId));
  } finally { resetApiBaseForTest(); }
});

const graphCommandView = (action = '') => ({
  ...emptySnapshot, runId: 'owner', phase: action === 'retry_publication' ? 'publication_failed' as const : 'awaiting_approval' as const, approvalSequence: 4,
  events: [{ type: 'created', timestamp: 1, sequence: 9 }],
});

test('generated Run phases validate full snapshots and deltas and reject unknown runtime states', () => {
  const base = validateSnapshot(emptySnapshot);
  const delta: SnapshotDelta = { baseVersion: 'one', version: 'two', set: {}, removed: [], afterSequence: 0, events: [] };
  for (const phase of RUN_PHASES) {
    assert.ok(isRunPhase(phase));
    assert.equal(validateSnapshot({ ...base, phase }).phase, phase);
    assert.equal(applySnapshotDelta(base, 'one', 'two', { ...delta, set: { phase } }).phase, phase);
  }
  for (const phase of ['unknown', 'Running', 'completed ', null, false, 1, ['paused']]) {
    assert.equal(isRunPhase(phase), false);
    assert.throws(() => validateSnapshot({ ...base, phase }), /Invalid browser snapshot/);
    assert.throws(() => applySnapshotDelta(base, 'one', 'two', { ...delta, set: { phase } }), /Invalid browser snapshot/);
  }
});

test('Run capabilities bind an explicit decision version across approval, recovery and composer commands', async () => {
  const allow = { allowed: true };
  const base = graphCommandView();
  const version = 14; // The metadata event list ends earlier than the server cursor.
  const capabilities = runCapabilitiesFixture(base.runId, version);
  const denied = { ...base, capabilities };
  const capture = (state: typeof denied) => captureGraphCommands(state, 'graph', 'worker', 1, '/bound');
  const all = { ...capabilities, approve: allow, reject: allow, pause: allow, resume: allow, retryPublication: allow };
  const enabled = { ...denied, capabilities: all, nodes: { worker: { status: 'paused' as const, canResume: true,
    revision: 1, head: null, instruction: '', error: null } } };
  for (const action of ['approve', 'reject', 'resume', 'resume_node', 'retry_publication', 'pause'] as const) {
    const select = (state: typeof denied) => action === 'approve' ? capture(state).review : capture(state).prepare(action);
    assert.equal(select(denied), undefined, action);
    const command = select(enabled);
    assert.ok(command, action);
    await command.send(createRunControl(async body => {
      assert.equal(body.action, action);
      assert.equal(body.draftSequence, action === 'approve' || action === 'reject' ? 4 : undefined);
      assert.equal(body.recoverySequence, ['resume', 'resume_node', 'retry_publication'].includes(action) ? version : undefined);
      return emptySnapshot;
    }));
  }
  assert.equal(conversationCursor(enabled, null).recoverySequence, version);
  assert.deepEqual(directStopTarget(enabled), { directStartIndex: 0, directStartSequence: version });
  assert.equal(conversationCursor({ ...enabled, runId: 'replacement' }, null).recoverySequence, 9);
  assert.equal(captureGraphCommands({ ...denied, planType: 'serial' }, 'serial', '', 1, '/').direct, undefined);
});

test('Run capability validation rejects stale, foreign, malformed and removed permissions without losing output-only deltas', () => {
  const base = { ...graphCommandView(), capabilities: runCapabilitiesFixture('owner', 12) };
  validateSnapshot(base);
  for (const change of [
    { runId: 'other' }, { version: 8 }, { version: 1.5 }, { version: Number.MAX_SAFE_INTEGER + 1 },
    { live: null }, { scheduling: 1 }, { approve: undefined }, { addManualNode: { allowed: false } },
    { resume: { allowed: true, reason: 'paused' } }, { editPlanner: { allowed: false, reason: 'unknown' } },
  ]) assert.throws(() => validateSnapshot({ ...base, capabilities: { ...base.capabilities, ...change } }), /capabilities/);
  const granted = { ...base.capabilities, approve: { allowed: true } };
  for (const approvalSequence of [undefined, -1, 13]) {
    assert.throws(() => validateSnapshot({ ...base, approvalSequence, capabilities: granted }), /capabilities/);
  }
  const delta: SnapshotDelta = { baseVersion: 'one', version: 'two', set: {}, removed: [], afterSequence: 9, events: [] };
  assert.throws(() => applySnapshotDelta(base, 'one', 'two', { ...delta, removed: ['capabilities'] }), /capabilities/);
  assert.throws(() => applySnapshotDelta(base, 'one', 'two', { ...delta, events: [{ sequence: 13, type: 'new', timestamp: 2 }] }), /capabilities/);
  assert.throws(() => applySnapshotDelta(base, 'one', 'two', { ...delta,
    set: { capabilities: { ...base.capabilities, version: 11 } } }), /capabilities/);
  const run = { ...base, executions: [{ id: 'active', status: 'running', outputBytes: 0 }] } as typeof base;
  const next = applySnapshotDelta(run, 'one', 'two', { ...delta,
    executionUpdates: [{ id: 'active', merger: false, index: 0, outputBytes: 200, pid: null }] });
  assert.equal(next.capabilities, base.capabilities);
  assert.equal(next.executions[0].outputBytes, 200);
});

test('Graph controls bind the reviewed proposal or clicked recovery target before repository checks', async () => {
  const node = ' worker ';
  for (const [action, expected, startsWork, requiresRepository] of [
    ['approve', { draftSequence: 4 }, true, true],
    ['reject', { draftSequence: 6 }, false, false],
    ['pause', {}, false, false],
    ['resume', { recoverySequence: 9 }, true, true],
    ['resume_node', { recoverySequence: 9, node }, true, true],
    ['resolve', { recoverySequence: 9, node }, false, true],
    ['retry_publication', { recoverySequence: 9 }, true, true],
  ] as const) {
    const view = graphCommandView(action);
    const reviewed = captureGraphCommands(view, 'graph', '', 1, '/review').review;
    view.approvalSequence = 6;
    const displayed = captureGraphCommands(view, 'graph', '', 1, '/displayed');
    // Even an outgoing control's delayed callback cannot silently upgrade its decision.
    view.events[0]!.sequence = 10;
    view.runId = 'changed';
    view.approvalSequence = 11;
    const command = action === 'approve' ? reviewed : displayed.prepare(action, node);
    assert.ok(command);
    assert.equal(command.startsWork, startsWork);
    assert.equal(command.repository, requiresRepository ? action === 'approve' ? '/review' : '/displayed' : undefined);
    const sent: unknown[] = [];
    await command.send(createRunControl(async body => { sent.push(body); return emptySnapshot; }));
    assert.deepEqual(sent, [{ action, runId: 'owner', ...expected }]);
  }
});

test('Graph controls cannot substitute a different Run, a missing review or an unspecified node', async () => {
  const view = { ...graphCommandView(), planType: 'serial' as const, approvalSequence: undefined };
  const display = captureGraphCommands(view, 'serial', '', 1, '/direct');
  assert.equal(display.review, undefined);
  assert.equal(captureGraphCommands(view, 'graph', '', 1, '/').review, undefined);
  assert.equal(display.prepare('resolve'), undefined);
  assert.equal(display.prepare('resume_node', ''), undefined);
  assert.equal(captureGraphCommands({ ...view, runId: '' }, 'graph', '', 1, '/').prepare('resume'), undefined);
  assert.equal(captureGraphCommands({ ...view, approved: true }, 'serial', '', 1, '/').direct, undefined);
  assert.equal(captureGraphCommands({ ...view, planType: 'graph' }, 'serial', '', 1, '/').direct, undefined);
  assert.ok(display.direct);
  await display.direct.send(createRunControl(async body => {
    assert.deepEqual(body, { action: 'approve', runId: 'owner', draftSequence: 9 });
    return emptySnapshot;
  }));
});

function commandFixture(action = '') {
  const view = graphCommandView(action);
  const decisions = captureGraphCommands(view, 'graph', 'node', 1, '/bound');
  const direct = captureGraphCommands({ ...view, planType: 'serial' }, 'serial', 'node', 1, '/bound').direct!;
  const foregroundGeneration = { current: 1 }, runNavigation = { pendingId: null as string | null };
  const events: string[] = [], bodies: unknown[] = [], tokens = new Set<symbol>();
  const state = { deleted: false, response: 'owner', preflight: () => {} };
  const snapshots = {
    getView: () => view, capture: () => 0, push() {}, isDeleted: () => state.deleted, selectLatest: () => null,
    commit(snapshot: typeof emptySnapshot) {
      events.push(`apply:${snapshot.runId}:${foregroundGeneration.current}`);
      return true;
    },
    indicators: {
      beginLocalWork(token: symbol, id: string) { assert.equal(id, 'owner'); tokens.add(token); },
      endLocalWork(token: symbol) { assert.ok(tokens.delete(token)); },
    },
  };
  const publishRunReceipt = createRunPublication({ snapshots, repository: '/bound', recordRunToWorkspace() {} },
    foregroundGeneration, () => false, runNavigation);
  const { execute } = createGraphExecutor({
    foregroundGeneration, runNavigation, snapshots, publishRunReceipt,
    async run(work) { events.push('run'); return work(); },
    async requireRepository(repository) { events.push(repository); state.preflight(); },
    control: createRunControl(async body => { bodies.push(body); return { ...emptySnapshot, runId: state.response }; }),
    recoverStopped() { events.push('recover'); },
  });
  const executor = { execute: async (command: GraphCommand) => (await execute(command)).status };
  return { executor, decisions, direct, foregroundGeneration, runNavigation, view, state, events, bodies, tokens };
}

test('Graph dispatch rejects stale and revoked views at capture and before a pending write', async () => {
  for (const capabilities of [runCapabilitiesFixture('foreign', 9), runCapabilitiesFixture('owner', 8), undefined]) {
    const fx = commandFixture();
    const stale = { ...fx.view, capabilities };
    const click = captureGraphCommands(stale, 'graph', 'worker', 1, '/bound');
    assert.equal(click.review, undefined);
    assert.equal(captureGraphCommands({ ...stale, planType: 'serial' }, 'serial', '', 1, '/bound').direct, undefined);
    for (const action of ['reject', 'pause', 'resume', 'resume_node', 'retry_publication', 'resolve'] as const) {
      assert.equal(click.prepare(action), undefined);
    }
    for (const action of ['save_graph', 'create_graph', 'add_manual_node', 'update_unstarted_node_task'] as const) {
      assert.equal(await fx.executor.execute({ action, owner: click.owner, send: async () => assert.fail() }), 'skipped');
    }
    fx.state.preflight = () => { fx.view.capabilities = capabilities; };
    assert.equal(await fx.executor.execute(fx.decisions.review!), 'skipped');
    assert.deepEqual(fx.bodies, []);
  }
  const home = commandFixture();
  home.view.runId = '';
  home.view.capabilities = runCapabilitiesFixture('', 9);
  const { owner } = captureGraphCommands(home.view, 'graph', '', 1, '/bound');
  assert.equal(await home.executor.execute({ owner, action: 'create_graph',
    send: async () => ({ ...emptySnapshot, runId: 'new' }) }), 'accepted');
});

test('Graph dispatch blocks unprojected publication retries if a writer starts during preflight', async () => {
  const fx = commandFixture('retry_publication');
  const retry = fx.decisions.prepare('retry_publication');
  assert.ok(retry);
  fx.state.preflight = () => { fx.view.resultExecution = { status: 'running' }; };
  assert.equal(await fx.executor.execute(retry), 'skipped');
  assert.deepEqual(fx.bodies, []);
  assert.equal(fx.decisions.prepare('retry_publication'), undefined);
  fx.view.capabilities = runCapabilitiesFixture('wrong-owner', 9, { retryPublication: { allowed: true } });
  assert.equal(fx.decisions.prepare('retry_publication'), undefined);
});

test('Graph dispatch never uses a permission revoked while checking the repository', async () => {
  for (const action of ['approve', 'resume', 'retry_publication', 'resume_node'] as const) {
    const fx = commandFixture(action);
    const command = action === 'approve' ? fx.decisions.review! : fx.decisions.prepare(action)!;
    fx.state.preflight = () => { fx.view.capabilities = runCapabilitiesFixture('owner', 12); };
    assert.equal(await fx.executor.execute(command), 'skipped', action);
    assert.deepEqual(fx.bodies, []);
    assert.equal(fx.tokens.size, 0);
  }
  const projected = commandFixture();
  projected.view.capabilities = runCapabilitiesFixture('owner', 13, { resume: { allowed: true } });
  const captured = captureGraphCommands(projected.view, 'graph', '', 1, '/bound').prepare('resume')!;
  projected.state.preflight = () => { delete projected.view.capabilities; };
  assert.equal(await projected.executor.execute(captured), 'skipped');
  assert.deepEqual(projected.bodies, []);
  for (const action of ['save_graph', 'create_graph', 'add_manual_node'] as const) {
    const fx = commandFixture();
    fx.view.capabilities = runCapabilitiesFixture('owner', 10);
    assert.equal(await fx.executor.execute({ action, owner: fx.decisions.owner, send: async () => assert.fail() }), 'skipped');
  }
});

test('Graph dispatch rechecks the original owner before and after preflight across all controls', async () => {
  for (const action of ['approve', 'direct', 'pause', 'resume', 'resume_node', 'reject', 'retry_publication', 'resolve'] as const) {
    for (const change of ['pending', 'reopened', 'removed', 'different'] as const) {
      for (const when of ['before', 'during'] as const) {
        const fx = commandFixture(action);
        const command = action === 'direct' ? fx.direct : action === 'approve' ? fx.decisions.review : fx.decisions.prepare(action);
        assert.ok(command);
        const retire = () => {
          if (change === 'pending') fx.runNavigation.pendingId = 'other';
          if (change === 'reopened') fx.foregroundGeneration.current++;
          if (change === 'removed') fx.state.deleted = true;
          if (change === 'different') fx.view.runId = 'other';
        };
        if (when === 'before') retire();
        else if (command.repository !== undefined) fx.state.preflight = retire;
        else continue;
        assert.equal(await fx.executor.execute(command), 'skipped', [action, change, when].join(' '));
        assert.deepEqual(fx.events, when === 'before' ? [] : ['run', '/bound']);
        assert.deepEqual(fx.bodies, []);
        assert.equal(fx.tokens.size, 0);
      }
    }
  }
});

test('Direct approval drops a detached repository failure without retiring the reopened draft', async () => {
  const fx = commandFixture();
  const approvals = createDirectApprovals();
  fx.state.preflight = () => { fx.foregroundGeneration.current++; throw new Error('failed after leaving'); };
  await approvals.submit(fx.direct, false, () => fx.executor.execute(fx.direct), () => false);
  assert.deepEqual(fx.bodies, []);
  assert.equal(approvals.status(fx.direct), 'ready');
  assert.equal(fx.tokens.size, 0);
  const reopened = captureGraphCommands({ ...fx.view, planType: 'serial' }, 'serial', '', 2, '/bound').direct!;
  fx.state.preflight = () => {};
  assert.equal(await approvals.submit(reopened, false, () => fx.executor.execute(reopened), () => false), true);
  assert.deepEqual(fx.bodies, [{ action: 'approve', runId: 'owner', draftSequence: 4 }]);
  assert.equal(fx.tokens.size, 0);
});

test('Graph dispatch preserves the clicked cursor and only publishes matching write targets', async () => {
  const fx = commandFixture();
  fx.state.preflight = () => { fx.view.events[0]!.sequence++; };
  assert.equal(await fx.executor.execute(fx.decisions.prepare('resume_node')!), 'accepted');
  assert.deepEqual(fx.bodies, [{ action: 'resume_node', node: 'node', runId: 'owner', recoverySequence: 9 }]);
  assert.deepEqual(fx.events, ['run', '/bound', 'apply:owner:1']);
  assert.equal(fx.tokens.size, 0);
  for (const action of ['save_graph', 'add_manual_node', 'update_unstarted_node_task', 'pause', 'resume'] as const) {
    const check = commandFixture();
    check.state.response = 'different';
    const command: GraphCommand = action === 'pause' || action === 'resume' ? check.decisions.prepare(action)!
      : { action, owner: check.decisions.owner, send: async () => ({ ...emptySnapshot, runId: 'different' }) };
    await assert.rejects(check.executor.execute(command));
    assert.deepEqual(check.events, action === 'resume' ? ['run', '/bound'] : ['run']);
    assert.equal(check.tokens.size, 0);
    check.runNavigation.pendingId = 'other';
    assert.equal(await check.executor.execute(command), 'skipped');
  }
  assert.equal(await fx.executor.execute({ owner: fx.decisions.owner, action: 'create_graph',
    send: async () => ({ ...emptySnapshot, runId: 'new' }) }), 'accepted');
  assert.equal(fx.events.at(-1), 'apply:new:1');
});

test('Direct approvals distinguish a cancelled preflight, refusal, retry and a replacement draft', async () => {
  const { direct } = commandFixture();
  const claims = createDirectApprovals();
  const unsettled = () => false;
  const first = Promise.withResolvers<'refused'>();
  const attempt = claims.submit(direct, false, () => first.promise, unsettled);
  assert.equal(claims.status(direct), 'pending');
  assert.equal(await claims.submit(direct, false, async () => assert.fail(), unsettled), false);
  first.resolve('refused');
  await attempt;
  assert.equal(claims.status(direct), 'manual');
  assert.equal(await claims.submit(direct, false, async () => assert.fail(), unsettled), false);
  await claims.submit(direct, true, async () => 'skipped', unsettled);
  assert.equal(claims.status(direct), 'manual');
  const later = { ...direct, draftSequence: 25 };
  await claims.submit(later, false, async () => 'skipped', unsettled);
  assert.equal(claims.status(later), 'ready');
  const late = Promise.withResolvers<'refused'>();
  const previous = claims.submit(later, false, () => late.promise, unsettled);
  const latest = { ...later, draftSequence: 26 };
  await claims.submit(latest, false, async () => 'refused', unsettled);
  late.resolve('refused');
  await previous;
  assert.equal(claims.status(latest), 'manual');
  assert.equal(await claims.submit(latest, true, async () => 'accepted', unsettled), true);
  assert.equal(claims.status(latest), 'confirmed');
  for (const retry of [false, true]) {
    assert.equal(await claims.submit(latest, retry, async () => assert.fail("already approved"), unsettled), false);
  }
  assert.equal(claims.status({ ...latest, draftSequence: 27 }), 'ready');
});

test('Planner steer controls keep the exact attempt and UUID in the JSON and operation key, including old receipt replay', async t => {
  resetApiBaseForTest();
  const runId = 'run', requestId = '55555555-5555-4555-8555-555555555555';
  const fields = { runId, planningId: 'A', requestId, instruction: 'same' };
  const operations: string[] = [];
  const controls: unknown[] = [];
  const replay = { ...emptySnapshot, runId, planningId: 'B', events: [
    { type: 'planner_steer_submitted', sequence: 1, timestamp: 1, planning_id: 'A', request_id: requestId, instruction: 'same', receipt_in_metadata: true },
    { type: 'planner_steer_status', sequence: 2, timestamp: 2, planning_id: 'A', request_id: requestId, status: 'queued' },
  ] };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith('/snapshot')) return body.runId
      ? response(replay) : response(emptySnapshot, { 'x-pi-n-instance': '44444444-4444-4444-8444-444444444444' });
    assert.ok(url.endsWith('/control'));
    controls.push(body);
    const token = new Headers(init.headers).get('X-Pi-N-Operation');
    assert.ok(token);
    operations.push(token);
    if (body.action === 'steer') return response({ ...emptySnapshot, runId });
    if (body.planningId !== 'A') return Response.json({ error: 'Different Planner attempt' }, { status: 409 });
    return response(replay, { 'x-pi-n-replayed': '1' });
  });
  try {
    await runQueries.snapshot();
    for (const action of ['steer_planner', 'interrupt_steer_planner'] as const) {
      const offset = operations.length;
      for (const planningId of ['A', 'B', 'A']) {
        const payload = { ...fields, planningId };
        const sent = conversationApi.control(action, payload);
        if (planningId === 'B') {
          await assert.rejects(sent, error => error instanceof ApiRequestError && error.status === 409);
        } else {
          const returned = await sent;
          assert.equal(returned.planningId, 'B');
          assert.equal(plannerSteerReceipt(returned, fields, requestId).status, 'queued');
          assert.equal(plannerSteerReceipt(returned, { runId, planningId: 'B' }, requestId).recorded, false);
        }
        assert.deepEqual(controls.at(-1), { ...payload, action, compact: true, detail: 'metadata' });
      }
      assert.equal(operations[offset], operations[offset + 2]);
    }
    assert.equal(controls.length, 6, 'no automatic resubmission');
    assert.equal(new Set(operations).size, 4, 'operation identity distinguishes both action and attempt');
    await conversationApi.control('steer', { runId, requestId, instruction: 'same', node: 'planner', executionId: 'exec' });
    assert.deepEqual(controls.at(-1), { runId, requestId, instruction: 'same', action: 'steer', node: 'planner',
      executionId: 'exec', compact: true, detail: 'metadata' });
  } finally { resetApiBaseForTest(); }
});

test('a rotated desktop backend may retry reads but never replays a mutation or planning stream', async () => {
  const original = globalThis.fetch;
  const host = globalThis as typeof globalThis & { __TAURI_INTERNALS__?: { invoke: () => Promise<string> } };
  const oldTauri = host.__TAURI_INTERNALS__;
  let port = 1421;
  host.__TAURI_INTERNALS__ = { invoke: async () => `http://127.0.0.1:${port}` };
  resetApiBaseForTest();
  const calls: string[] = [];
  globalThis.fetch = async input => {
    const url = String(input); calls.push(url);
    const epoch = port === 1421 ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222';
    if (url.endsWith('/snapshot')) return response(emptySnapshot, { 'x-pi-n-instance': epoch });
    if (url.endsWith('/operation_status')) return response({ state: 'unknown' }, { 'x-pi-n-instance': epoch });
    port = 1422;
    throw new TypeError('response lost');
  };
  try {
    await jsonRequest('snapshot');
    await assert.rejects(jsonRequest('control', { action: 'pause', runId: 'run-1' }));
    assert.deepEqual(calls.filter(url => url.endsWith('/control')), ['http://127.0.0.1:1421/api/control']);
    calls.length = 0;
    await assert.rejects(plannerApi.planGoalStream({ goal: 'goal', config: {} as never }, () => {}));
    assert.deepEqual(calls, ['http://127.0.0.1:1422/api/plan_goal_stream', 'http://127.0.0.1:1422/api/operation_status']);
  } finally { globalThis.fetch = original; host.__TAURI_INTERNALS__ = oldTauri; resetApiBaseForTest(); }
});

test('a late response from the previous desktop backend cannot replace the current operation epoch', async () => {
  const original = globalThis.fetch;
  const host = globalThis as typeof globalThis & { __TAURI_INTERNALS__?: { invoke: () => Promise<string> } };
  const oldTauri = host.__TAURI_INTERNALS__;
  const oldInstance = '66666666-6666-4666-8666-666666666666';
  const newInstance = '77777777-7777-4777-8777-777777777777';
  let port = 1421;
  host.__TAURI_INTERNALS__ = { invoke: async () => `http://127.0.0.1:${port}` };
  resetApiBaseForTest();
  const lateResponse = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const operations: (string | null)[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes(':1421/')) { started.resolve(); return lateResponse.promise; }
    if (url.endsWith('/control')) operations.push(new Headers(init?.headers).get('X-Pi-N-Operation'));
    return response(null, { 'x-pi-n-instance': newInstance });
  };
  try {
    const oldRead = jsonRequest('snapshot');
    await started.promise;
    port = 1422;
    invalidateBackendBaseUrl();
    await jsonRequest('snapshot');
    lateResponse.resolve(response(null, { 'x-pi-n-instance': oldInstance }));
    await oldRead;
    await jsonRequest('control', { action: 'pause', runId: 'run-1' });
    assert.equal(operations.length, 1);
    assert.ok(operations[0]?.startsWith(newInstance + ':'), `write used stale epoch: ${operations[0]}`);
  } finally { globalThis.fetch = original; host.__TAURI_INTERNALS__ = oldTauri; resetApiBaseForTest(); }
});

test('a late transport failure cannot invalidate an already connected replacement backend', async () => {
  const original = globalThis.fetch;
  const host = globalThis as typeof globalThis & { __TAURI_INTERNALS__?: { invoke: () => Promise<string> } };
  const oldTauri = host.__TAURI_INTERNALS__;
  let resolutions = 0;
  host.__TAURI_INTERNALS__ = { invoke: async () => {
    assert.ok(++resolutions <= 2, 'a stale failure must reuse the replacement connection');
    return `http://127.0.0.1:${1420 + resolutions}`;
  } };
  resetApiBaseForTest();
  const lateFailure = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  globalThis.fetch = async input => {
    if (String(input).includes(':1421/')) { started.resolve(); return lateFailure.promise; }
    return response('replacement', { 'x-pi-n-instance': '77777777-7777-4777-8777-777777777777' });
  };
  try {
    const oldRead = jsonRequest('snapshot');
    await started.promise;
    invalidateBackendBaseUrl();
    assert.equal(await jsonRequest('snapshot'), 'replacement');
    lateFailure.reject(new TypeError('old sidecar disconnected'));
    assert.equal(await oldRead, 'replacement');
    assert.equal(resolutions, 2);
  } finally { globalThis.fetch = original; host.__TAURI_INTERNALS__ = oldTauri; resetApiBaseForTest(); }
});

test('superseded desktop URL lookups follow the current backend instead of dispatching to an old port', async () => {
  const original = globalThis.fetch;
  const host = globalThis as typeof globalThis & { __TAURI_INTERNALS__?: { invoke: () => Promise<string> } };
  const oldTauri = host.__TAURI_INTERNALS__;
  try {
    for (const outcome of ['old-url', 'old-error']) {
      const lookup = Promise.withResolvers<string>();
      const started = Promise.withResolvers<void>();
      let resolutions = 0;
      host.__TAURI_INTERNALS__ = { invoke: () => {
        if (++resolutions === 1) { started.resolve(); return lookup.promise; }
        return Promise.resolve('http://127.0.0.1:1422');
      } };
      resetApiBaseForTest();
      const urls: string[] = [];
      globalThis.fetch = async input => { urls.push(String(input)); return response(null); };
      const oldRead = jsonRequest('snapshot');
      await started.promise;
      invalidateBackendBaseUrl();
      await jsonRequest('snapshot');
      if (outcome === 'old-url') lookup.resolve('http://127.0.0.1:1421');
      else lookup.reject(new Error('old sidecar closed'));
      await oldRead;
      assert.deepEqual(urls, ['http://127.0.0.1:1422/api/snapshot', 'http://127.0.0.1:1422/api/snapshot']);
      assert.equal(resolutions, 2);
    }
  } finally { globalThis.fetch = original; host.__TAURI_INTERNALS__ = oldTauri; resetApiBaseForTest(); }
});

test('an interrupted stream from the old backend cannot tear down its replacement or replay the plan', async () => {
  const original = globalThis.fetch;
  const host = globalThis as typeof globalThis & { __TAURI_INTERNALS__?: { invoke: () => Promise<string> } };
  const oldTauri = host.__TAURI_INTERNALS__;
  let resolutions = 0;
  host.__TAURI_INTERNALS__ = { invoke: async () => `http://127.0.0.1:${1420 + ++resolutions}` };
  resetApiBaseForTest();
  const started = Promise.withResolvers<void>();
  let streamController!: ReadableStreamDefaultController<Uint8Array>;
  let plans = 0;
  const operations: (string | null)[] = [];
  const oldInstance = '66666666-6666-4666-8666-666666666666';
  const newInstance = '77777777-7777-4777-8777-777777777777';
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/plan_goal_stream')) {
      plans++;
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        streamController = controller; started.resolve();
      } }), { headers: { 'Content-Type': 'text/event-stream', 'x-pi-n-instance': oldInstance } });
    }
    if (url.endsWith('/control')) operations.push(new Headers(init?.headers).get('X-Pi-N-Operation'));
    return response(url.endsWith('/operation_status') ? { state: 'unknown', response: null } : null,
      { 'x-pi-n-instance': url.includes(':1421/') ? oldInstance : newInstance });
  };
  try {
    await jsonRequest('snapshot');
    const planning = plannerApi.planGoalStream({ goal: 'goal', config: {} as never }, () => {});
    await started.promise;
    invalidateBackendBaseUrl();
    await jsonRequest('snapshot');
    const interrupted = assert.rejects(planning, error => error instanceof TypeError &&
      error.message === 'old stream lost' && (error as TypeError & { outcomeUnknown?: boolean }).outcomeUnknown === true);
    streamController.error(new TypeError('old stream lost'));
    await interrupted;
    assert.equal(resolutions, 2);
    assert.equal(plans, 1);
    await jsonRequest('control', { action: 'pause', runId: 'run-1' });
    assert.equal(operations.length, 1);
    assert.ok(operations[0]?.startsWith(newInstance + ':'), `write used stale epoch: ${operations[0]}`);
  } finally { globalThis.fetch = original; host.__TAURI_INTERNALS__ = oldTauri; resetApiBaseForTest(); }
});

test('read policy bounds Hook and reconnect metadata requests without issuing write receipts', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const original = globalThis.fetch;
  const requests: RequestInit[] = [];
  globalThis.fetch = async (_url, init) => { requests.push(init!); return new Promise<Response>(() => {}); };
  try {
    const pending = [ambientApi.ambientHookRuns('/repo'), runQueries.conversationRevisions(['run'])];
    const rejected = pending.map(request => assert.rejects(request, RequestTimeoutError));
    context.mock.timers.tick(15_000);
    await Promise.all(rejected);
    assert.equal(requests.length, 2);
    for (const request of requests) {
      assert.equal(request.signal?.aborted, true);
      assert.equal(new Headers(request.headers).has('X-Pi-N-Operation'), false);
    }
  } finally { globalThis.fetch = original; }
});

test('extension catalog waits are bounded while credential writes remain interactive', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const original = globalThis.fetch;
  let signal: AbortSignal | null | undefined;
  globalThis.fetch = async (_url, init) => { signal = init?.signal; return new Promise<Response>(() => {}); };
  try {
    const stalled = piExtensions.catalog(true);
    const rejected = assert.rejects(stalled, RequestTimeoutError);
    context.mock.timers.tick(15_000);
    await rejected;
    assert.equal(signal?.aborted, true);
  } finally { globalThis.fetch = original; }
});

test('a lost write response is recovered with a receipt read without submitting the write again', async () => {
  const original = globalThis.fetch;
  resetApiBaseForTest();
  const calls: string[] = [];
  const instance = '22222222-2222-4222-8222-222222222222';
  let operationId = '';
  globalThis.fetch = async (url, init) => {
    const command = String(url).split('/').at(-1)!; calls.push(command);
    if (command === 'snapshot') return response(emptySnapshot, { 'x-pi-n-instance': instance });
    if (command === 'control') {
      operationId = new Headers(init?.headers).get('X-Pi-N-Operation')!;
      throw new TypeError('response lost after commit');
    }
    assert.equal(command, 'operation_status');
    assert.equal(JSON.parse(String(init?.body)).operationId, operationId);
    return response({ state: 'completed', response: { status: 200, body: { result: { accepted: true } } } });
  };
  try {
    await jsonRequest('snapshot');
    assert.deepEqual(await jsonRequest('control', { action: 'approve', runId: 'run-1', draftSequence: 1 }), { accepted: true });
    assert.deepEqual(calls, ['snapshot', 'control', 'operation_status']);
  } finally { globalThis.fetch = original; resetApiBaseForTest(); }
});

test('a truncated write response recovers from the receipt and revalidates the requested Run', async () => {
  const original = globalThis.fetch;
  resetApiBaseForTest();
  const runId = 'receipt-target';
  const calls: string[] = [];
  globalThis.fetch = async (url, init) => {
    const command = String(url).split('/').at(-1)!; calls.push(command);
    if (command === 'control') return new Response('{"result":', { headers: { 'Content-Type': 'application/json' } });
    if (command === 'operation_status') return response({ state: 'completed', response: {
      status: 200, body: { result: { ...emptySnapshot, runId, phase: 'paused' } },
    } });
    if (calls.length > 1) {
      assert.equal(command, 'snapshot');
      assert.equal(JSON.parse(String(init?.body)).runId, runId);
      return response({ ...emptySnapshot, runId, phase: 'completed' });
    }
    return response(emptySnapshot, { 'x-pi-n-instance': '33333333-3333-4333-8333-333333333333' });
  };
  try {
    await runQueries.snapshot();
    assert.equal((await conversationApi.control('pause', { runId })).phase, 'completed');
    assert.deepEqual(calls, ['snapshot', 'control', 'operation_status', 'snapshot']);
  } finally { globalThis.fetch = original; resetApiBaseForTest(); }
});

test('Settings receipts refresh defaults without selecting an unrelated Run or repeating the save', async context => {
  resetApiBaseForTest();
  const epoch = '33333333-3333-4333-8333-333333333333';
  const sent = { ...defaultConfig, model: 'test/first' };
  const newer = { ...defaultConfig, model: 'test/other-window' };
  const unrelated = { ...emptySnapshot, runId: 'unrelated' };
  const bootstrap = { config: newer, hideCompileMode: true, snapshot: unrelated, dataPath: '/data', conversations: [], runs: [] };
  const fresh = { ...emptySnapshot, runId: 'original', originalGoal: 'Refreshed' };
  const calls: string[] = [];
  let compact = false;
  let target: string | null = null;
  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const command = url.split('/').at(-1)!;
    const body = JSON.parse(String(init.body));
    calls.push(command);
    if (command === 'save_config') throw new TypeError('lost response after save');
    if (command === 'operation_status') {
      // save_config deliberately omits conversations, even for full receipts.
      const saved = { config: sent, hideCompileMode: false, snapshot: target === null ? null : { ...emptySnapshot, runId: target },
        dataPath: '/data', runs: [] };
      return response({ operationId: body.operationId, state: 'completed', ...(compact
        ? { response: null, outcome: { status: 200, runId: target || null, projection: 'bootstrap' } }
        : { response: { status: 200, body: { result: saved } } }) });
    }
    assert.equal(new Headers(init.headers).has('X-Pi-N-Operation'), false);
    if (command === 'bootstrap') return response(bootstrap, { 'x-pi-n-instance': epoch });
    assert.equal(command, 'snapshot');
    assert.equal(body.runId, fresh.runId);
    return response(fresh);
  });
  try {
    await settingsApi.bootstrap();
    calls.length = 0;
    for (compact of [false, true]) {
      for (target of ['original', '', null]) {
        const result = await settingsApi.saveConfig(sent, target || undefined);
        assert.deepEqual(result.config, newer);
        assert.equal(result.hideCompileMode, true);
        assert.deepEqual(result.snapshot, target ? fresh : target === null && !compact ? null : emptySnapshot);
        assert.deepEqual(calls.splice(0), ['save_config', 'operation_status', 'bootstrap', ...(target ? ['snapshot'] : [])]);
        assert.equal(sent.model, 'test/first');
      }
      target = 'wrong-run';
      await assert.rejects(settingsApi.saveConfig(sent, 'original'), CompletedWithoutResultError);
      assert.deepEqual(calls.splice(0), ['save_config', 'operation_status']);
    }
  } finally { resetApiBaseForTest(); }
});

test('full and compact receipts pin fork destinations and never recover a reset from the latest Run', async context => {
  resetApiBaseForTest();
  let compact = false;
  let target = 'fork';
  const calls: string[] = [];
  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const command = url.split('/').at(-1)!;
    const body = JSON.parse(String(init.body));
    calls.push(command);
    if (command === 'bootstrap') return response({ config: defaultConfig, snapshot: emptySnapshot, conversations: [] },
      { 'x-pi-n-instance': '33333333-3333-4333-8333-333333333333' });
    if (command === 'operation_status') return response({ operationId: body.operationId, state: 'completed', ...(compact
      ? { response: null, outcome: { status: 200, runId: target || null, projection: target ? 'snapshot' : null } }
      : { response: { status: 200, body: { result: { ...emptySnapshot, runId: target } } } }) });
    if (command === 'snapshot') {
      assert.equal(body.runId, 'fork');
      return response({ ...emptySnapshot, runId: 'fork', originalGoal: 'Latest fork' });
    }
    throw new TypeError('write response lost');
  });
  try {
    await settingsApi.bootstrap();
    calls.length = 0;
    for (compact of [false, true]) {
      target = 'fork';
      const fork = await conversationApi.branchConversation('source');
      assert.equal(fork.originalGoal, 'Latest fork');
      assert.deepEqual(calls.splice(0), ['branch_conversation', 'operation_status', 'snapshot']);
      await assert.rejects(conversationApi.control('pause', { runId: 'source' }), CompletedWithoutResultError);
      assert.deepEqual(calls.splice(0), ['control', 'operation_status']);
      target = 'source';
      await assert.rejects(conversationApi.branchConversation('source'), CompletedWithoutResultError);
      assert.deepEqual(calls.splice(0), ['branch_conversation', 'operation_status']);
      await assert.rejects(retentionApi.resetWorkspace(), CompletedWithoutResultError);
      assert.deepEqual(calls.splice(0), ['reset_workspace', 'operation_status']);
      target = '';
      if (compact) await assert.rejects(retentionApi.resetWorkspace(), CompletedWithoutResultError);
      else assert.deepEqual(await retentionApi.resetWorkspace(), emptySnapshot);
      assert.deepEqual(calls.splice(0), ['reset_workspace', 'operation_status']);
    }
  } finally { resetApiBaseForTest(); }
});

test('compact write receipts re-read only their own Run and preserve failures', async context => {
  resetApiBaseForTest();
  const calls: string[] = [];
  const runId = 'oversized';
  let outcome: Record<string, unknown> = { projection: 'snapshot', status: 200, runId };
  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const command = url.split('/').at(-1)!;
    calls.push(command);
    if (command === 'snapshot') {
      if (calls.length > 1) assert.equal(JSON.parse(String(init.body)).runId, runId);
      return response({ ...emptySnapshot, runId, phase: 'paused' }, { 'x-pi-n-instance': '33333333-3333-4333-8333-333333333333' });
    }
    if (command === 'operation_status') return response({
      operationId: JSON.parse(String(init.body)).operationId, state: 'completed', response: null, outcome,
    });
    assert.equal(command, 'control');
    throw new TypeError('write response lost');
  });
  try {
    await runQueries.snapshot();
    assert.equal((await conversationApi.control('pause', { runId })).phase, 'paused');
    assert.deepEqual(calls, ['snapshot', 'control', 'operation_status', 'snapshot']);
    outcome = { ...outcome, runId: 'different' };
    await assert.rejects(conversationApi.control('pause', { runId }));
    outcome = { status: 409, errorInfo: { code: 'CONFLICT', requestId: 'r', message: 'already settled', retryable: false } };
    await assert.rejects(conversationApi.control('pause', { runId }), e => e instanceof ApiRequestError && e.code === 'CONFLICT');
    assert.deepEqual(calls.slice(4), ['control', 'operation_status', 'control', 'operation_status']);
    outcome = { status: 200, projection: null };
    await assert.rejects(conversationApi.control('pause', { runId }), e =>
      e instanceof Error && 'outcomeUnknown' in e && e.outcomeUnknown === false);
  } finally { resetApiBaseForTest(); }
});

test('a failed refresh after a confirmed write never makes its outcome uncertain again', async context => {
  resetApiBaseForTest();
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const runId = 'confirmed-write';
  let operationId: string, compact = true, stalled = false, truncated = false;
  const calls: string[] = [];
  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const command = url.split('/').at(-1)!;
    calls.push(command);
    if (command === 'control' || command === 'composer_rename') {
      operationId = new Headers(init.headers).get('X-Pi-N-Operation')!;
      throw new TypeError('write response lost');
    }
    if (command === 'operation_status') {
      return response({ operationId, state: 'completed', ...(compact
        ? { response: null, outcome: { projection: 'snapshot', status: 200, runId } }
        : { response: { status: 200, body: { result: { ...emptySnapshot, runId } } } }) });
    }
    assert.equal(command, 'snapshot');
    if (calls.length === 1) return response(emptySnapshot, { 'x-pi-n-instance': '33333333-3333-4333-8333-333333333333' });
    if (stalled) return new Promise<Response>(() => {});
    if (truncated) return new Response('{"result":');
    throw new TypeError('refresh failed');
  });
  try {
    await runQueries.snapshot();
    for (compact of [true, false]) {
      await assert.rejects(conversationApi.control('pause', { runId }), error => {
        const failure = error as Error & { operationId?: string; outcomeUnknown?: boolean };
        assert.equal(failure.operationId, operationId);
        assert.equal(failure.outcomeUnknown, false);
        assert.equal(hasUnknownOutcome(failure), false);
        return failure instanceof CompletedWithoutResultError && failure.cause instanceof ReadTransportError;
      });
    }
    assert.deepEqual(calls, ['snapshot', 'control', 'operation_status', 'snapshot', 'control', 'operation_status', 'snapshot']);
    // A truncated read-back is a parse error, not a retryable transport error.
    // It must give the same advice against re-submitting the successful write.
    truncated = true;
    for (compact of [true, false]) {
      await assert.rejects(conversationApi.control('pause', { runId }), error => {
        const failure = error as Error & { operationId?: string; outcomeUnknown?: boolean };
        assert.equal(failure.operationId, operationId);
        assert.equal(failure.outcomeUnknown, false);
        assert.match(failure.message, /不要重复提交|without submitting again/);
        return failure.cause instanceof Error;
      });
    }
    assert.equal(calls.filter(command => command === 'control').length, 4);
    // A bounded command can exhaust its original deadline during the refresh.
    compact = stalled = true;
    const rename = conversationApi.composerRename({ runId, title: 'New title' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.slice(-3), ['composer_rename', 'operation_status', 'snapshot']);
    context.mock.timers.tick(15_000);
    await assert.rejects(rename, error => error instanceof Error && error.cause instanceof RequestTimeoutError &&
      'outcomeUnknown' in error && error.outcomeUnknown === false);
  } finally { resetApiBaseForTest(); }
});

for (const [failure, mode] of [['lost', 'graph'], ['stalled', 'graph'], ['lost', 'serial']] as const) {
  test(`${mode === 'graph' ? 'Planner' : 'Direct'} recovers a pending operation after ${failure} headers without resubmitting`, async context => {
    resetApiBaseForTest();
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const tick = () => new Promise<void>(resolve => setImmediate(resolve));
    const calls: string[] = [], events: string[] = [];
    let operationId: string | null, signal: AbortSignal, checks = 0;
    const runId = 'confirmed';
    context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const cmd = url.split('/').at(-1)!;
      calls.push(cmd);
      if (calls.length === 1) return response(emptySnapshot, { 'x-pi-n-instance': 'eeeeeeee-3333-4333-8333-333333333333' });
      if (cmd === 'plan_goal_stream') {
        operationId = new Headers(init.headers).get('X-Pi-N-Operation');
        signal = init.signal!;
        if (failure === 'lost') throw new TypeError('disconnected');
        return new Promise<Response>(() => {}); // ignores abort
      }
      if (cmd === 'operation_status') {
        assert.ok(operationId);
        assert.equal(JSON.parse(String(init.body)).operationId, operationId);
        return response(++checks === 1 ? { operationId, state: 'pending', response: null,
          ...(failure === 'lost' && { pendingRunId: runId, pendingPlanningId: 'turn' }) } : {
          operationId, state: 'completed', response: null,
          outcome: { status: 200, runId, planningId: 'turn', projection: 'planner' },
        });
      }
      assert.equal(JSON.parse(String(init.body)).runId, runId);
      assert.equal(checks, 2, 'do not read a latest Run snapshot to guess the pending attempt');
      return response({ ...emptySnapshot, runId, phase: 'completed' });
    });
    try {
      await runQueries.snapshot();
      const work = plannerApi.planGoalStream({ goal: 'hello', config: {} as never, mode }, event => events.push(event.type));
      await tick();
      if (failure === 'stalled') {
        context.mock.timers.tick(44_999);
        await tick();
        assert.equal(checks, 0);
        context.mock.timers.tick(1);
        await tick();
        assert.equal(signal!.aborted, true);
      }
      assert.equal(checks, 1);
      context.mock.timers.tick(1500);
      assert.equal((await work).runId, runId);
      const followsPlanner = failure === 'lost' && mode === 'graph';
      assert.deepEqual(events, [...(failure === 'lost' ? ['run_started'] : []), ...(followsPlanner ? ['planning_recovery'] : []), 'complete']);
      assert.deepEqual(calls, ['snapshot', 'plan_goal_stream', 'operation_status', 'operation_status', 'snapshot']);
    } finally { resetApiBaseForTest(); }
  });
}

const plannerFrame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const admitted = { runId: 'revision', planningId: 'A' };
const started = plannerFrame('run_started', admitted);
const foreign = { ...admitted, planningId: 'B' };
const failed = { error: 'failed', planningId: 'A', summary: admitted };
const compact = { ...foreign, status: 200, projection: 'planner' };

for (const [name, wire, receipt] of [
  ['second Run', plannerFrame('run_started', { runId: 'other' })],
  ['second attempt', plannerFrame('run_started', foreign)],
  ['live Run', plannerFrame('complete', { snapshot: { ...emptySnapshot, runId: 'other' } })],
  ['live envelope', plannerFrame('complete', { runId: 'other', snapshot: { ...emptySnapshot, ...admitted } })],
  ['live attempt', plannerFrame('complete', { ...emptySnapshot, ...foreign })],
  ['live summary', plannerFrame('complete', { snapshot: { ...emptySnapshot, ...admitted, planning: foreign } })],
  ['live envelope summary', plannerFrame('complete', { summary: foreign, snapshot: { ...emptySnapshot, ...admitted } })],
  ['live failure Run', plannerFrame('error', { ...failed, runId: 'other' })],
  ['live failure summary', plannerFrame('error', { ...failed, summary: foreign })],
  ['live failure attempt', plannerFrame('error', { ...failed, planningId: 'B', summary: foreign })],
  ['pending attempt', '', { state: 'pending', pendingRunId: admitted.runId, pendingPlanningId: 'B' }],
  ['unpaired pending attempt', '', { state: 'pending', pendingPlanningId: 'B' }],
  ['full Run', '', { response: { status: 200, body: { result: { snapshot: { ...emptySnapshot, runId: 'other' } } } } }],
  ['full attempt', '', { response: { status: 200, body: { result: { snapshot: { ...emptySnapshot, ...foreign } } } } }],
  ['full envelope', '', { response: { status: 200, body: { ...foreign, result: { snapshot: { ...emptySnapshot, ...admitted } } } } }],
  ['full nested Run', '', { response: { status: 200, body: { result: {
    snapshot: { ...emptySnapshot, ...admitted, planning: { ...admitted, runId: 'other' } },
  } } } }],
  ['compact Run', '', { outcome: { ...compact, runId: 'other' } }],
  ['compact attempt', '', { outcome: compact }],
  ['full failure Run', '', { response: { status: 409, body: { ...failed, runId: 'other' } } }],
  ['full failure summary', '', { response: { status: 409, body: { ...failed, summary: foreign } } }],
  ['compact failure', '', { outcome: { ...foreign, status: 409, errorInfo: { message: 'foreign failure' } } }],
] as const) test(`Planner rejects contradictory ${name} before delivering or following it`, async t => {
  resetApiBaseForTest();
  const calls: string[] = [], events: PlanStreamEvent[] = [];
  let operationId: string | null;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const cmd = url.split('/').at(-1)!;
    calls.push(cmd);
    if (cmd === 'plan_goal_stream') {
      operationId = new Headers(init.headers).get('X-Pi-N-Operation');
      return new Response(started + wire);
    }
    if (cmd === 'operation_status') return response(calls.length === 3
      ? { state: 'completed', operationId, ...receipt } : { state: 'unknown', operationId });
    return response({ ...emptySnapshot, ...foreign }, { 'x-pi-n-instance': '99999999-9999-4999-8999-999999999999' });
  });
  try {
    await runQueries.snapshot();
    await assert.rejects(plannerApi.planGoalStream({ goal: 'goal', config: {} as never, mode: 'graph' }, event => events.push(event)), error => {
      assert.ok(error instanceof Error && !(error instanceof ApiRequestError), 'never forward another turn’s diagnostic');
      assert.equal(hasUnknownOutcome(error), false);
      if (wire.startsWith('event: complete') || (receipt && ('response' in receipt ? receipt.response.status === 200 :
          'outcome' in receipt && receipt.outcome.status === 200))) {
        assert.ok(error instanceof CompletedWithoutResultError && error.cause instanceof Error);
        assert.equal('operationId' in error && error.operationId, operationId);
        assert.equal('outcomeUnknown' in error && error.outcomeUnknown, false);
      }
      assert.match(String(error instanceof CompletedWithoutResultError ? error.cause : error), /Run|不匹配|does not match/);
      return true;
    });
    assert.deepEqual(events, [{ type: 'run_started', ...admitted }]);
    assert.deepEqual(calls, ['snapshot', 'plan_goal_stream', ...(receipt ? ['operation_status'] : [])]);
  } finally { resetApiBaseForTest(); }
});

test('Planner JSON checks the operation separately from its refreshed revision', async t => {
  const calls: string[] = [], events: PlanStreamEvent[] = [];
  let result: unknown = { snapshot: { ...emptySnapshot, ...admitted } }, status = 200;
  let planning = foreign;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url.split('/').at(-1)!);
    if (url.endsWith('/snapshot')) return response({ ...emptySnapshot, ...foreign, planning });
    return Response.json(status === 200 ? { result } : result, { status });
  });
  const send = () => plannerApi.planGoalStream({ goal: 'goal', config: {} as never, mode: 'graph', revisionRunId: admitted.runId }, event => events.push(event));
  assert.equal((await send()).planningId, 'B');
  assert.equal(events[0].type === 'complete' && events[0].completedPlanningId, 'A');
  events.length = 0;
  for (planning of [admitted, { ...foreign, runId: 'other' }]) {
    await assert.rejects(send(), CompletedWithoutResultError);
    assert.deepEqual(events.splice(0), [{ type: 'run_started', ...admitted }, { type: 'planning_recovery', ...admitted }]);
  }
  result = { summary: foreign, snapshot: { ...emptySnapshot, ...admitted } };
  await assert.rejects(send(), CompletedWithoutResultError);
  status = 409;
  result = { ...failed, runId: 'other' };
  await assert.rejects(send(), /Invalid planning receipt Run/);
  assert.deepEqual(events, []);
  assert.deepEqual(calls, [...Array(3).fill(['plan_goal_stream', 'snapshot']).flat(), 'plan_goal_stream', 'plan_goal_stream']);
});

test('Planner checks the revision even when the first SSE frame is terminal', async t => {
  const events: PlanStreamEvent[] = [];
  let wire = '';
  t.mock.method(globalThis, 'fetch', async () => new Response(wire));
  for (wire of [started, plannerFrame('complete', { snapshot: { ...emptySnapshot, ...admitted } }), plannerFrame('error', failed)]) {
    await assert.rejects(plannerApi.planGoalStream({ goal: 'goal', config: {} as never, mode: 'graph', revisionRunId: 'other' }, event => events.push(event)), error => error instanceof Error && !(error instanceof ApiRequestError));
    assert.deepEqual(events, []);
  }
});

test('a terminal SSE projection cannot confirm an empty Run even without a preceding start', async t => {
  const events: PlanStreamEvent[] = [];
  t.mock.method(globalThis, 'fetch', async () => new Response(plannerFrame('complete', emptySnapshot)));
  await assert.rejects(plannerApi.planGoalStream({ goal: 'goal', config: {} as never }, event => events.push(event)), CompletedWithoutResultError);
  assert.deepEqual(events, []);
});

test('a matching terminal SSE failure keeps its diagnostic and summary; Direct never takes a Planner log', async t => {
  const events: PlanStreamEvent[] = [];
  const errorInfo = { code: 'CONFLICT', status: 409, message: failed.error, requestId: 'original' };
  let wire = started + plannerFrame('error', { ...failed, errorInfo });
  t.mock.method(globalThis, 'fetch', async () => new Response(wire));
  const send = (mode: 'graph' | 'serial') => plannerApi.planGoalStream({ goal: 'goal', config: {} as never, mode }, event => events.push(event));
  await assert.rejects(send('graph'), error => {
    assert.ok(error instanceof ApiRequestError && error.status === 409 && error.requestId === 'original');
    assert.deepEqual('summary' in error && error.summary, admitted);
    return true;
  });
  assert.deepEqual(events.splice(0), [{ type: 'run_started', ...admitted }, { type: 'error', ...failed }]);
  wire = started + plannerFrame('complete', { snapshot: { ...emptySnapshot, ...admitted, planType: 'serial' } });
  await send('serial');
  assert.deepEqual(events[0], { type: 'run_started', runId: admitted.runId });
  assert.ok(events[1].type === 'complete' && !events[1].completedPlanningId);
});

for (const exit of ['abort', 'throw'] as const) test(`Planner ${exit} during dispatch discards buffered frames and releases the reader once`, async t => {
  resetApiBaseForTest();
  const controller = new AbortController(), reason = new Error('owner left');
  const calls: string[] = [], events: string[] = [];
  let cancellations = 0;
  const body = new ReadableStream({
    start(stream) {
      stream.enqueue(new TextEncoder().encode(started + plannerFrame('planner', { raw: 'late' }) +
        plannerFrame('complete', { snapshot: { ...emptySnapshot, ...admitted } })));
    },
    cancel() { cancellations++; },
  });
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url.split('/').at(-1)!);
    if (url.endsWith('/plan_goal_stream')) return new Response(body);
    return response(emptySnapshot, { 'x-pi-n-instance': '99999999-9999-4999-8999-999999999999' });
  });
  try {
    await runQueries.snapshot();
    await assert.rejects(plannerApi.planGoalStream({ goal: 'goal', config: {} as never, mode: 'graph' }, event => {
      events.push(event.type);
      if (exit === 'throw') throw reason;
      controller.abort(reason);
    }, controller.signal), error => error === reason);
    assert.deepEqual(events, ['run_started']);
    assert.deepEqual(calls, ['snapshot', 'plan_goal_stream']);
    assert.equal(cancellations, 1);
    assert.equal(body.locked, false);
  } finally { resetApiBaseForTest(); }
});

for (const source of ['SSE', 'pending receipt', 'Run-only receipt', 'Run-only SSE → full receipt']) test(`Planner ${source} never infers admission from the latest snapshot`, async t => {
  resetApiBaseForTest();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const runId = 'revision', planningId = 'new-attempt';
  const events: PlanStreamEvent[] = [], calls: string[] = [];
  let operationId: string | null, pending = true;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const cmd = url.split('/').at(-1)!;
    calls.push(cmd);
    const body = JSON.parse(String(init.body));
    if (cmd === 'snapshot') return response({ ...emptySnapshot, runId, planningId: pending ? 'failed-source' : 'later' },
      { 'x-pi-n-instance': '99999999-9999-4999-8999-999999999999' });
    if (cmd === 'plan_goal_stream') {
      assert.equal(body.revisionRunId, runId);
      assert.equal(body.continuePlanningId, 'failed-source');
      operationId = new Headers(init.headers).get('X-Pi-N-Operation');
      if (source === 'Run-only SSE → full receipt') return new Response(plannerFrame('run_started', { runId }));
      if (source !== 'SSE') throw new TypeError('lost headers');
      return new Response(plannerFrame('run_started', { runId, planningId }),
        { headers: { 'Content-Type': 'text/event-stream' } });
    }
    assert.equal(cmd, 'operation_status');
    assert.ok(operationId);
    assert.equal(body.operationId, operationId);
    if (pending) return response({ operationId, state: 'pending', response: null, pendingRunId: runId,
      pendingPlanningId: source === 'Run-only receipt' ? undefined : planningId });
    if (source === 'Run-only SSE → full receipt') return response({ operationId, state: 'completed',
      response: { status: 200, body: { result: { snapshot: { ...emptySnapshot, runId, planning: { runId, planningId } } } } } });
    return response({ operationId, state: 'completed', outcome: { status: 200, runId, planningId, projection: 'planner' } });
  });
  try {
    await runQueries.snapshot();
    const work = plannerApi.planGoalStream({ goal: 'goal', config: {} as never, mode: 'graph', revisionRunId: runId, continuePlanningId: 'failed-source' }, event => events.push(event));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['snapshot', 'plan_goal_stream', 'operation_status']);
    assert.deepEqual(events, [
      ...(source.startsWith('Run-only') ? [{ type: 'run_started', runId }] : []),
      ...(source === 'Run-only receipt' ? [] : [{ type: 'run_started', runId, planningId }, { type: 'planning_recovery', runId, planningId }]),
    ]);
    pending = false;
    t.mock.timers.tick(1500);
    assert.equal((await work).planningId, 'later');
    const terminal = events.at(-1);
    assert.ok(terminal?.type === 'complete');
    assert.equal(terminal.completedPlanningId, planningId, 'only the original operation owns the local prompt');
    assert.deepEqual(calls, ['snapshot', 'plan_goal_stream', 'operation_status', 'operation_status', 'snapshot']);
  } finally { resetApiBaseForTest(); }
});

test('cancelling a stalled JSON Planner replay stops the body read without starting recovery', { timeout: 2000 }, async t => {
  resetApiBaseForTest();
  const controller = new AbortController(), reading = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<unknown>();
  const calls: string[] = [], events: PlanStreamEvent[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url.split('/').at(-1)!);
    if (!url.endsWith('/plan_goal_stream')) return response(emptySnapshot, { 'x-pi-n-instance': '99999999-9999-4999-8999-999999999999' });
    const replay = response(null, { 'x-pi-n-replayed': '1' });
    replay.json = () => { reading.resolve(); return delayed.promise; };
    return replay;
  });
  try {
    await runQueries.snapshot();
    const work = plannerApi.planGoalStream({ goal: 'goal', config: {} as never, mode: 'graph' }, event => events.push(event), controller.signal);
    await reading.promise;
    controller.abort(new Error('cancelled body'));
    await assert.rejects(work, error => error === controller.signal.reason);
    delayed.resolve({ result: { snapshot: { ...emptySnapshot, ...admitted } } });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, []);
    assert.deepEqual(calls, ['snapshot', 'plan_goal_stream']);
  } finally { resetApiBaseForTest(); }
});

test('cancelling the fresh Run read after a full receipt cannot publish a later revision or recover again', async t => {
  resetApiBaseForTest();
  const controller = new AbortController(), refreshing = Promise.withResolvers<void>();
  const projection = Promise.withResolvers<Response>();
  const events: PlanStreamEvent[] = [], calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url.split('/').at(-1)!);
    if (calls.length === 1) return response(emptySnapshot, { 'x-pi-n-instance': '99999999-9999-4999-8999-999999999999' });
    if (url.endsWith('/plan_goal_stream')) return new Response(started);
    if (url.endsWith('/operation_status')) return response({ state: 'completed', operationId: JSON.parse(String(init.body)).operationId,
      response: { status: 200, body: { result: { snapshot: { ...emptySnapshot, ...admitted } } } } });
    refreshing.resolve();
    return projection.promise; // Ignore cancellation and finish later.
  });
  try {
    await runQueries.snapshot();
    const work = plannerApi.planGoalStream({ goal: 'goal', config: {} as never, mode: 'graph' }, event => events.push(event), controller.signal);
    await refreshing.promise;
    controller.abort(new Error('left'));
    await assert.rejects(work, error => error === controller.signal.reason);
    projection.resolve(response({ ...emptySnapshot, ...foreign }));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, [{ type: 'run_started', ...admitted }]);
    assert.deepEqual(calls, ['snapshot', 'plan_goal_stream', 'operation_status', 'snapshot']);
  } finally { resetApiBaseForTest(); }
});

test('a failed Planner receipt restores the admitted Run even if run_started never arrived', async context => {
  resetApiBaseForTest();
  const runId = 'admitted', planningId = 'attempt';
  const errorInfo = { code: 'CONFLICT', message: 'turn failed', retryable: false, requestId: 'original' };
  let receipt: Record<string, unknown>;
  let submissions = 0;
  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const command = url.split('/').at(-1);
    if (command === 'snapshot') return response(emptySnapshot, {
      'x-pi-n-instance': '44444444-4444-4444-8444-444444444444',
    });
    if (command === 'plan_goal_stream') {
      submissions++;
      throw new TypeError('headers lost');
    }
    assert.equal(command, 'operation_status');
    return response({ state: 'completed', operationId: JSON.parse(String(init.body)).operationId, ...receipt });
  });
  try {
    await runQueries.snapshot();
    const events: string[] = [];
    const send = (revision?: string) => plannerApi.planGoalStream({ goal: 'goal', config: {} as never, mode: 'graph', revisionRunId: revision }, event => {
      events.push(event.type === 'run_started' ? event.runId : event.type === 'error' ? 'error:' + event.planningId : event.type);
    });
    const conflict = (e: unknown) => e instanceof ApiRequestError && e.code === 'CONFLICT' && e.requestId === 'original';
    for (receipt of [
      { response: { status: 409, body: { error: errorInfo.message, errorInfo, planningId, summary: { runId, planningId } } } },
      { response: null, outcome: { status: 409, runId, planningId, projection: null, errorInfo } },
    ]) {
      // A deleted Run can suppress UI confirmation without undoing admission.
      await assert.rejects(send(), e => conflict(e) && planningFailureDisposition(e, false) === 'accepted');
      assert.deepEqual(events.splice(0), [runId, 'planning_recovery', 'error:' + planningId]);
      await assert.rejects(send('different'), /Invalid planning receipt Run/);
      assert.deepEqual(events, []);
    }
    receipt = { response: null, outcome: { status: 409, runId: null, planningId, projection: null, errorInfo } };
    await assert.rejects(send(runId), /Invalid planning receipt Run/);
    assert.deepEqual(events, [], 'a revision constraint cannot supply a missing half of the receipt');
    receipt = { response: null, outcome: { status: 409, runId: null, planningId: null, projection: null, errorInfo } };
    await assert.rejects(send(), e => conflict(e) && planningFailureDisposition(e, false) === 'rejected');
    assert.deepEqual(events, ['error:null'], 'a pre-admission rejection has no Run to restore');
    for (const [code, expected] of [['PLANNING_NOT_ADMITTED', 'rejected'], ['INTERNAL_ERROR', 'unknown']]) {
      receipt = { response: null, outcome: { status: 500, runId: null, planningId: null, projection: null,
        errorInfo: { ...errorInfo, code, message: 'storage failure' } } };
      await assert.rejects(send(), e => planningFailureDisposition(e, false) === expected);
    }
    assert.equal(submissions, 8);
  } finally { resetApiBaseForTest(); }
});

test('an interrupted Planner response recovers its completed receipt without starting another Run', async () => {
  const original = globalThis.fetch;
  try {
    for (const failure of ['read-error', 'early-eof']) {
      resetApiBaseForTest();
      const runId = `stream-receipt-${failure}`;
      const calls: string[] = [];
      const events: string[] = [];
      let operationId: string | null = null;
      globalThis.fetch = async (url, init) => {
        const command = String(url).split('/').at(-1)!;
        calls.push(command);
        if (calls.length === 1) return response(emptySnapshot, {
          'x-pi-n-instance': '44444444-4444-4444-8444-444444444444',
        });
        if (command === 'plan_goal_stream') {
          operationId = new Headers(init?.headers).get('X-Pi-N-Operation');
          return new Response(new ReadableStream({ start(controller) {
            if (failure === 'read-error') controller.error(new TypeError('stream response lost'));
            else controller.close();
          } }), { headers: { 'Content-Type': 'text/event-stream' } });
        }
        if (command === 'operation_status') {
          assert.ok(operationId);
          assert.equal(JSON.parse(String(init?.body)).operationId, operationId);
          return response({ state: 'completed', response: { status: 200,
            body: { result: { snapshot: { ...emptySnapshot, runId, phase: 'paused' } } },
          } });
        }
        assert.equal(command, 'snapshot');
        assert.equal(JSON.parse(String(init?.body)).runId, runId);
        return response({ ...emptySnapshot, runId, phase: 'completed' });
      };
      await runQueries.snapshot();
      const result = await plannerApi.planGoalStream({ goal: 'goal', config: {} as never }, event => events.push(event.type));
      assert.equal(result.phase, 'completed');
      assert.deepEqual(events, ['complete']);
      assert.deepEqual(calls, ['snapshot', 'plan_goal_stream', 'operation_status', 'snapshot']);
    }
  } finally { globalThis.fetch = original; resetApiBaseForTest(); }
});

test('a confirmed Planner receipt survives a failed snapshot read but cannot revive a deleted Run', async context => {
  resetApiBaseForTest();
  const runId = 'confirmed';
  let deleted = false;
  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const command = url.split('/').at(-1);
    const body = JSON.parse(String(init.body));
    if (command === 'plan_goal_stream') throw new TypeError('lost headers');
    if (command === 'operation_status') return response({ state: 'completed', operationId: body.operationId,
      outcome: { status: 200, runId, planningId: 'turn', projection: 'planner' } });
    assert.equal(command, 'snapshot');
    if (!body.runId) return response(emptySnapshot, { 'x-pi-n-instance': '55555555-5555-4555-8555-555555555555' });
    assert.equal(body.runId, runId);
    if (deleted) return Response.json({ error: 'Run not found' }, { status: 404 });
    throw new TypeError('read failed');
  });
  try {
    await runQueries.snapshot();
    const events: unknown[] = [];
    const send = (mode: 'graph' | 'serial') => plannerApi.planGoalStream({ goal: 'goal', config: {} as never, mode }, event => events.push(event));
    const confirmed = (error: unknown) => error instanceof CompletedWithoutResultError && error.cause instanceof ReadTransportError &&
      'outcomeUnknown' in error && error.outcomeUnknown === false;
    await assert.rejects(send('graph'), confirmed);
    assert.deepEqual(events.splice(0), [{ type: 'run_started', runId, planningId: 'turn' }, { type: 'planning_recovery', runId, planningId: 'turn' }]);
    await assert.rejects(send('serial'), confirmed);
    assert.deepEqual(events.splice(0), [{ type: 'run_started', runId }], 'Direct has no Planner log to replay');
    deleted = true;
    await assert.rejects(send('graph'), RunNotFoundError);
    assert.deepEqual(events, []);
  } finally { resetApiBaseForTest(); }
});

test('Planner cannot complete from a malformed or mismatched operation receipt', async t => {
  resetApiBaseForTest();
  t.after(resetApiBaseForTest);
  const events: PlanStreamEvent[] = [], calls: string[] = [];
  let token: string | undefined;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url.split('/').at(-1)!);
    if (url.endsWith('/snapshot')) return response({ ...emptySnapshot, ...admitted },
      { 'x-pi-n-instance': '55555555-5555-4555-8555-555555555555' });
    if (url.endsWith('/plan_goal_stream')) return new Response(started);
    return response({ state: 'completed', operationId: token ?? JSON.parse(String(init.body)).operationId,
      response: { status: 200, body: { result: { snapshot: { ...emptySnapshot, ...admitted } } } },
      outcome: token === undefined ? compact : undefined });
  });
  await runQueries.snapshot();
  for (token of ['other', '', undefined]) {
    await assert.rejects(plannerApi.planGoalStream({ goal: 'goal', config: {} as never }, event => events.push(event)), hasUnknownOutcome);
    assert.deepEqual(events.splice(0), [{ type: 'run_started', ...admitted }]);
  }
  assert.deepEqual(calls, ['snapshot', ...Array(3).fill(['plan_goal_stream', 'operation_status']).flat()]);
});

test('an interrupted Planner with no receipt retains its operation identity and uncertain outcome', async () => {
  const original = globalThis.fetch;
  resetApiBaseForTest();
  let operationId: string | null = null;
  globalThis.fetch = async (url, init) => {
    const command = String(url).split('/').at(-1)!;
    if (command === 'snapshot') return response(emptySnapshot, {
      'x-pi-n-instance': '55555555-5555-4555-8555-555555555555',
    });
    if (command === 'operation_status') return response({ state: 'unknown', response: null });
    operationId = new Headers(init?.headers).get('X-Pi-N-Operation');
    return new Response('', { headers: { 'Content-Type': 'text/event-stream' } });
  };
  try {
    await runQueries.snapshot();
    await assert.rejects(plannerApi.planGoalStream({ goal: 'goal', config: {} as never }, () => {}), error => {
      const uncertain = error as Error & { operationId?: string; outcomeUnknown?: boolean };
      return !!operationId && uncertain.operationId === operationId && uncertain.outcomeUnknown === true;
    });
  } finally { globalThis.fetch = original; resetApiBaseForTest(); }
});

test('aborting a Planner POST retires history reads started during the write', async t => {
  resetApiBaseForTest();
  t.after(resetApiBaseForTest);
  const history = Promise.withResolvers<Response>();
  const stream = Promise.withResolvers<Response>();
  const controller = new AbortController();
  const runId = 'cancelled-stream';
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL) => {
    if (String(url).endsWith('/plan_goal_stream')) return stream.promise;
    assert.equal(String(url), '/api/history');
    if (++reads === 1) return history.promise;
    return response({ ...emptySnapshot, runId, title: 'new' });
  });
  const planning = plannerApi.planGoalStream({ goal: 'goal', config: {} as never, mode: 'graph' }, () => {}, controller.signal);
  const during = historyApi.history(runId);
  controller.abort();
  stream.reject(controller.signal.reason);
  await assert.rejects(planning, e => e === controller.signal.reason);
  const after = historyApi.history(runId);
  history.resolve(response({ ...emptySnapshot, runId, title: 'old' }));
  assert.equal((await during).title, 'old');
  assert.equal((await after).title, 'new');
  assert.equal(reads, 2);
});

test('cancelling a Planner stream preserves the cancellation reason without querying a receipt', async () => {
  const original = globalThis.fetch;
  resetApiBaseForTest();
  const controller = new AbortController();
  const cancelled = new DOMException('owner left', 'AbortError');
  const calls: string[] = [];
  globalThis.fetch = async url => {
    const command = String(url).split('/').at(-1)!;
    calls.push(command);
    if (command === 'snapshot') return response(emptySnapshot, {
      'x-pi-n-instance': '66666666-6666-4666-8666-666666666666',
    });
    return new Response(new ReadableStream({ start(stream) {
      controller.abort(cancelled);
      stream.error(cancelled);
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
  };
  try {
    await runQueries.snapshot();
    await assert.rejects(plannerApi.planGoalStream({ goal: 'goal', config: {} as never }, () => {}, controller.signal),
      error => error === cancelled);
    assert.deepEqual(calls, ['snapshot', 'plan_goal_stream']);
  } finally { globalThis.fetch = original; resetApiBaseForTest(); }
});

test('ApiRequestError stringifies with standard Error prefix so UI error localization still matches', () => {
  const err = new ApiRequestError(
    { code: 'INTERNAL_ERROR', message: 'Catalog refresh unavailable', retryable: false, requestId: 'req-1' },
    500,
  );
  assert.equal(err.name, 'ApiRequestError');
  assert.equal(String(err), 'Error: Catalog refresh unavailable');
});

test('verified snapshot deltas validate only appended events and reject malformed activity', () => {
  let reads = 0;
  const base = validateSnapshot({ ...emptySnapshot, runId: 'incremental', events: [
    { sequence: 1, get type() { reads++; return 'started'; } }, { sequence: 2, type: 'finished' },
  ] });
  const patch = { baseVersion: 'a', version: 'b', set: { title: 'test' }, removed: [], afterSequence: 2, events: [] };
  const next = applySnapshotDelta(base, 'a', 'b', patch);
  assert.equal(next.events, base.events);
  assert.equal(reads, 1);
  const store = new RunSnapshotStore(base);
  const append = applySnapshotDelta(base, 'a', 'b', { ...patch, events: [{ sequence: 3, type: 'finished', timestamp: 2 }] });
  store.commit(append);
  assert.equal(store.getView().events, append.events);
  assert.equal(store.latest(base.runId)?.events, append.events);
  const before = reads;
  applySnapshotDelta(store.getView(), 'a', 'b', { ...patch, afterSequence: 3 });
  assert.equal(reads, before, 'publication must not lose the validated prefix');
  assert.throws(() => applySnapshotDelta(base, 'a', 'b', { ...patch, set: { activityFacts: {} } }));
  assert.throws(() => applySnapshotDelta(base, 'a', 'b', { ...patch, events: [
    { sequence: 3, type: 'started', timestamp: 1 }, { sequence: 3, type: 'finished', timestamp: 2 },
  ] }));
});

test('snapshot deltas do not trust replacement graph or nodes sharing a verified history', () => {
  const base = validateSnapshot({ ...emptySnapshot, runId: 'shared-history',
    events: [{ sequence: 1, timestamp: 1, type: 'started' }] });
  const delta = { baseVersion: 'a', version: 'b', set: { title: 'new' }, removed: [], afterSequence: 1, events: [] };
  for (const replacement of [
    { graph: { ...base.graph, nodes: [{}] } },
    { graph: { ...base.graph, edges: [{ from: 'a' }] } },
    { nodes: { task: { status: 'not-a-status' } } },
    { nodes: { task: { status: ['running'] } } },
  ]) {
    const invalid = { ...base, ...replacement } as unknown as typeof base;
    assert.throws(() => applySnapshotDelta(invalid, 'a', 'b', delta));
    assert.throws(() => validateSnapshot(invalid));
  }
  assert.equal(applySnapshotDelta(base, 'a', 'b', delta).events, base.events);
});

test('metadata-only deltas reuse the immutable event history', () => {
  const base = { ...emptySnapshot, runId: 'metadata-only',
    events: [{ sequence: 1, timestamp: 1, type: 'started' }] };
  Object.freeze(base.events[0]); Object.freeze(base.events); Object.freeze(base);
  const next = applySnapshotDelta(base, 'v1', 'v2', {
    baseVersion: 'v1', version: 'v2', set: { title: 'Renamed' }, removed: [], afterSequence: 1, events: [],
  });
  assert.equal(next.title, 'Renamed');
  assert.equal(next.events, base.events);
  assert.equal(next.graph, base.graph);
});

test('Planner heartbeats reset the idle deadline and a stalled stream follows the original pending operation', async context => {
  resetApiBaseForTest();
  const calls: string[] = [], events: any[] = [];
  const runId = 'stalled-run', planningId = 'stalled-turn';
  const completed = { ...emptySnapshot, runId, phase: 'completed' };
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let operationId: string | null = null, checks = 0, cancelled = false;
  const encode = (text: string) => new TextEncoder().encode(text);
  context.mock.timers.enable({ apis: ['setTimeout'] });
  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const command = String(url).split('/').at(-1)!;
    calls.push(command);
    if (calls.length === 1) return response(emptySnapshot, {
      'x-pi-n-instance': '22222222-2222-4222-8222-222222222222',
    });
    if (command === 'plan_goal_stream') {
      operationId = new Headers(init.headers).get('X-Pi-N-Operation');
      return new Response(new ReadableStream({
        start(stream) {
          controller = stream;
          stream.enqueue(encode('event: run_started\ndata: ' + JSON.stringify({ runId, planningId }) + '\n\n'));
        },
        cancel() { cancelled = true; },
      }), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (command === 'operation_status') {
      assert.ok(operationId);
      assert.equal(JSON.parse(String(init.body)).operationId, operationId);
      if (++checks === 1) return new Response("temporarily offline", { status: 503 });
      return checks === 2 ? response({ operationId, state: 'pending', pendingRunId: runId, pendingPlanningId: planningId, response: null })
        : response({ operationId, state: 'completed', response: { status: 200, body: { result: { snapshot: completed } } } });
    }
    assert.equal(command, 'snapshot');
    assert.equal(JSON.parse(String(init.body)).runId, runId);
    assert.equal(checks, 3);
    return response(completed);
  });
  try {
    await runQueries.snapshot();
    const work = plannerApi.planGoalStream({ goal: 'goal', config: {} as never }, event => events.push(event));
    await tick();
    for (let i = 0; i < 4; i++) {
      context.mock.timers.tick(15_000);
      controller.enqueue(encode(': keep-alive\n\n'));
      await tick();
    }
    // Even the first byte of an incomplete multibyte character is activity.
    context.mock.timers.tick(44_999);
    controller.enqueue(encode('中').slice(0, 1));
    await tick();
    context.mock.timers.tick(20_000);
    controller.enqueue(new Uint8Array()); // No bytes, no heartbeat.
    await tick();
    context.mock.timers.tick(24_999);
    await tick();
    assert.equal(checks, 0);
    context.mock.timers.tick(1);
    await tick();
    assert.ok(cancelled);
    assert.equal(checks, 1);
    context.mock.timers.tick(250);
    await tick();
    assert.deepEqual(events, [{ type: 'run_started', runId, planningId }, { type: 'planning_recovery', runId, planningId }]);
    context.mock.timers.tick(1500);
    assert.equal((await work).phase, 'completed');
    assert.equal(events.at(-1)?.type, 'complete');
    assert.deepEqual(calls, ['snapshot', 'plan_goal_stream', 'operation_status', 'operation_status', 'operation_status', 'snapshot']);
  } finally { resetApiBaseForTest(); }
});

test('cancelling while the original Planner receipt is pending stops recovery reads', async context => {
  resetApiBaseForTest();
  const abort = new AbortController();
  const calls: string[] = [];
  context.mock.timers.enable({ apis: ['setTimeout'] });
  context.mock.method(globalThis, 'fetch', async (url: string) => {
    const command = String(url).split('/').at(-1)!;
    calls.push(command);
    if (command === 'snapshot') return response(emptySnapshot, {
      'x-pi-n-instance': '33333333-3333-4333-8333-333333333333',
    });
    if (command === 'operation_status') return response({ state: 'pending' });
    return new Response('', { headers: { 'Content-Type': 'text/event-stream' } });
  });
  try {
    await runQueries.snapshot();
    const work = plannerApi.planGoalStream({ goal: 'goal', config: {} as never }, () => {}, abort.signal);
    await new Promise(resolve => setImmediate(resolve));
    abort.abort();
    await assert.rejects(work, error => error === abort.signal.reason);
    context.mock.timers.tick(60_000);
    assert.deepEqual(calls, ['snapshot', 'plan_goal_stream', 'operation_status']);
  } finally { resetApiBaseForTest(); }
});

test('a restarted Planner reports the admitted attempt once without polling a dead process', async t => {
  resetApiBaseForTest();
  const calls: string[] = [], attempts: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url.split('/').at(-1)!);
    return response({ state: 'interrupted', operationId: 'original', response: null,
      pendingRunId: 'run', pendingPlanningId: 'turn' });
  });
  try {
    for (const operationId of ['original', 'unrelated']) {
      assert.equal(await recoverOperationResponse(operationId, undefined, (...ids) => attempts.push(ids)), null);
    }
    assert.deepEqual(attempts, [['run', 'turn']]);
    assert.deepEqual(calls, ['operation_status', 'operation_status']);
  } finally { resetApiBaseForTest(); }
});

for (const result of ['recovered', 'exhausted', 'cancelled', 'deadline'] as const) {
  test(`write receipt probes after a restart stay bound to the original operation: ${result}`, async t => {
    resetApiBaseForTest();
    t.after(resetApiBaseForTest);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const operationId = 'original-token', runId = 'edited-run';
    const abort = new AbortController();
    const calls: string[] = [], probes: string[] = [];
    const tick = async (ms = 0) => {
      t.mock.timers.tick(ms);
      await new Promise<void>(resolve => setImmediate(resolve));
    };
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const command = url.split('/').at(-1)!;
      calls.push(command);
      if (command === 'control') throw new TypeError('connection lost after commit');
      probes.push(JSON.parse(String(init.body)).operationId);
      if (probes.length < 3 || result !== 'recovered') throw new TypeError('sidecar still restarting');
      return response({ operationId, state: 'completed', response: null,
        outcome: { status: 200, runId, projection: 'snapshot' } });
    });
    const task = jsonRequest('control', { action: 'pause', runId }, {
      operationId, signal: abort.signal, timeoutMs: result === 'deadline' ? 300 : 10_000,
      recoverProjection: async receipt => receipt.runId,
    });
    const done = result === 'recovered' ? task.then(id => assert.equal(id, runId)) :
      assert.rejects(task, error => result === 'cancelled' ? error === abort.signal.reason :
        result === 'deadline' ? error instanceof RequestTimeoutError : hasUnknownOutcome(error));
    await tick();
    if (result === 'cancelled') abort.abort();
    await tick(250);
    await tick(500);
    await done;
    await tick(30_000);
    const expected = result === 'cancelled' ? 1 : result === 'deadline' ? 2 : 3;
    assert.deepEqual(probes, Array(expected).fill(operationId));
    assert.deepEqual(calls, ['control', ...Array(expected).fill('operation_status')]);
  });
}

test('write receipt retries never reinterpret a 409, an explicit refusal, or a pending or unknown status', async t => {
  resetApiBaseForTest();
  t.after(resetApiBaseForTest);
  const calls: string[] = [];
  let scenario = '';
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const command = url.split('/').at(-1)!;
    calls.push(command);
    if (command === 'control' && scenario !== 'conflict') throw new TypeError('write response lost');
    if (scenario === 'busy') {
      return Response.json({ error: 'unavailable', errorInfo: { code: 'RUN_LOOKUP_BUSY', retryable: true } }, { status: 503 });
    }
    if (scenario === 'conflict' || scenario === 'refused') {
      return Response.json({ error: 'old token', errorInfo: { code: 'OPERATION_OUTCOME_UNKNOWN' } }, { status: 409 });
    }
    return response({ state: scenario, operationId: 'old', response: null });
  });
  for (scenario of ['conflict', 'refused', 'busy', 'pending', 'unknown']) {
    calls.length = 0;
    await assert.rejects(jsonRequest('control', { action: 'pause', runId: 'run' }, { operationId: 'old' }),
      error => hasUnknownOutcome(error) && (scenario !== 'conflict' || error instanceof ApiRequestError && error.status === 409));
    assert.deepEqual(calls, scenario === 'conflict' ? ['control'] : ['control', 'operation_status']);
  }
});

test('a truncated 409 cannot borrow a previous write’s successful receipt', async t => {
  resetApiBaseForTest();
  t.after(resetApiBaseForTest);
  const operationId = 'reused-token';
  const calls: string[] = [];
  let replayed: string | undefined;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const command = url.split('/').at(-1)!;
    calls.push(command);
    if (command === 'control') return new Response('{"errorInfo":', {
      status: 409, headers: replayed === undefined ? {} : { 'X-Pi-N-Replayed': replayed },
    });
    assert.equal(command, 'operation_status');
    return response({ operationId, state: 'completed', response: {
      status: 200, body: { result: { ...emptySnapshot, runId: 'run', approved: true } },
    } });
  });
  for (replayed of ['1', undefined, '0']) {
    await assert.rejects(jsonRequest('control', { action: 'pause', runId: 'run' }, { operationId }),
      error => error instanceof ApiRequestError && error.status === 409 && error.operationId === operationId &&
        hasUnknownOutcome(error));
    assert.deepEqual(calls.splice(0), replayed === '0' ? ['control', 'operation_status'] : ['control']);
  }
});

test('a truncated dispatched error can recover its matching full or compact failure', async t => {
  resetApiBaseForTest();
  t.after(resetApiBaseForTest);
  const operationId = 'current-write';
  const calls: string[] = [];
  let status: number, compact: boolean;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const command = url.split('/').at(-1)!;
    calls.push(command);
    if (command === 'control') return new Response('{"errorInfo":', { status, headers: { 'X-Pi-N-Replayed': '0' } });
    assert.equal(command, 'operation_status');
    const errorInfo = { code: status === 409 ? 'CONFLICT' : 'INTERNAL_ERROR', status,
      message: 'original rejection', requestId: 'server', retryable: false };
    return response({ operationId, state: 'completed', ...(compact
      ? { response: null, outcome: { status, errorInfo } }
      : { response: { status, body: { errorInfo } } }) });
  });
  for (status of [409, 500]) for (compact of [false, true]) {
    await assert.rejects(jsonRequest('control', { action: 'pause', runId: 'run' }, { operationId }),
      error => error instanceof ApiRequestError && error.status === status && error.message === 'original rejection' &&
        error.operationId === operationId && !hasUnknownOutcome(error));
    assert.deepEqual(calls.splice(0), ['control', 'operation_status']);
  }
});

test('rotating Tauri ports cannot multiply the receipt probe budget', async t => {
  const host = globalThis as typeof globalThis & { __TAURI_INTERNALS__?: { invoke: () => Promise<string> } };
  const old = host.__TAURI_INTERNALS__;
  let port = 42900;
  host.__TAURI_INTERNALS__ = { invoke: async () => `http://127.0.0.1:${port}` };
  resetApiBaseForTest();
  t.after(() => { host.__TAURI_INTERNALS__ = old; resetApiBaseForTest(); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(url);
    port++;
    throw new TypeError('backend rotated');
  });
  const failure = assert.rejects(jsonRequest('control', { action: 'pause', runId: 'run' },
    { operationId: 'original' }), hasUnknownOutcome);
  for (const delay of [0, 250, 500]) {
    t.mock.timers.tick(delay);
    await new Promise(resolve => setImmediate(resolve));
  }
  await failure;
  assert.deepEqual(requests, ['http://127.0.0.1:42900/api/control',
    ...[42901, 42902, 42903].map(port => `http://127.0.0.1:${port}/api/operation_status`)]);
});

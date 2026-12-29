import { fixtureGraphView } from "./fixtures/graph-view.ts";
import { directConfig } from "../src/services/configFields.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultConfig, emptySnapshot, type PlanStreamEvent } from '../src/types.ts';
import { planningFailureDisposition } from '../src/services/planningErrors.ts';
import { plannerSteerReceipt } from '../src/services/executionIndex.ts';
import { createRunControl, directStopTarget } from '../src/services/runControls.ts';
import { currentDecision, decisionVersion, graphDraft, recoveryTarget } from '../engine/contracts/run-decision.ts';
import { CAPABILITY_REASONS, FAILURE_KINDS, RUN_ACTION_KEYS } from '../engine/contracts/run-vocabulary.generated.ts';
import { runCapabilities, runPermissions } from '../src/lib/runCapabilities.ts';
import { plannerContinuation } from '../src/services/planningRecovery.ts';
import { directSnapshot, failedReviewSnapshot, wireExecution, wireSnapshot } from './fixtures/wire-snapshot.ts';
import { runFixture } from './fixtures/run-snapshot.ts';
import { runCapabilitiesFixture } from './fixtures/run-capabilities.ts';
import { RUN_PHASES, isRunPhase } from '../src/lib/runPhases.generated.ts';
import { conversationCursor } from '../src/features/conversation/domain/composerTarget.ts';
import { captureNodeRecovery, createNodeExecutor, type NodeRecovery } from '../src/features/conversation/application/nodeCommands.ts';
import type { RunCommandPorts } from '../src/features/conversation/application/runCommands.ts';
import { captureGraphCommands, createGraphExecutor, type GraphCommand } from '../src/features/planner/application/graphCommands.ts';
import { createRunPublication } from '../src/features/conversation/application/runPublication.ts';
import { RunSnapshotStore } from '../src/services/runSnapshotStore.ts';
import { applySnapshotDelta, validateHistoryTrace, validateSnapshot } from '../src/services/snapshotDelta.ts';
import { isReadRequest, sendApiJson as jsonRequest, recoverOperationResponse, requestPolicy } from '../src/services/apiClient.ts';
import {
  ApiRequestError, CompletedWithoutResultError, hasUnknownOutcome, isTransientReadError,
  ReadTransportError, responseError, RunNotFoundError,
} from '../src/services/apiErrors.ts';
import { invalidateBackendBaseUrl, resetApiBaseForTest } from '../src/services/apiBase.ts';
import { ambientApi } from '../src/services/backend/ambient.ts';
import { conversationApi } from '../src/services/backend/conversation.ts';
import { graphApi } from '../src/services/backend/graph.ts';
import { historyApi } from '../src/services/backend/history.ts';
import { imageApi } from '../src/services/backend/images.ts';
import { plannerApi } from '../src/services/backend/planner.ts';
import { runQueries } from '../src/services/backend/runs.ts';
import { settingsApi } from '../src/services/backend/settings.ts';
import { retentionApi } from '../src/services/backend/retention.ts';
import { piExtensions } from '../src/services/piExtensions.ts';
import { RequestTimeoutError } from '../src/services/requestTimeout.ts';
import { API_MAJOR, API_CONTRACT_ID, BROWSER_API_MEDIA_TYPE, COMMAND_CONTRACTS, type SnapshotDelta } from '../src/services/apiContract.generated.ts';
import type { ApiRequest, ApiResult, JsonCommand, JsonResult, MetadataCommand } from '../src/services/apiTypes';
import type { ExtensionUIRequest } from '../src/services/composerCommands';
import type { HistoryTrace, WireSnapshot } from '../src/types';

// Compile-only probes: plain reads must not gain a write or a stream, and
// the operation, not a caller-supplied type argument, selects the result.
type Assert<T extends true> = T;
type Equal<A, B> = [A, B] extends [B, A] ? true : false;
export type ContractInvariants = [
  Assert<Equal<Extract<MetadataCommand, 'control' | 'composer_command' | 'history' | 'snapshot'>, never>>,
  Assert<Equal<Extract<JsonCommand, 'terminal_stream' | 'session_tui_stream' | 'plan_goal_stream' | 'get_workspace_image'>, never>>,
  Assert<Equal<ApiResult<'composer_command', { operation: 'poll' }>, ExtensionUIRequest[]>>,
  Assert<Equal<ApiResult<'composer_command', { operation: 'respond' }>, null>>,
  Assert<Equal<ApiResult<'history', { runId: string }>, WireSnapshot>>,
  Assert<Equal<JsonResult<'history', { runId: string }>, HistoryTrace>>,
  Assert<Equal<JsonResult<'history', { runId: string; detail: 'metadata' }>, WireSnapshot>>,
  Assert<Equal<ApiResult<'control'>, WireSnapshot>>,
  Assert<Equal<Extract<ApiRequest<'control'>, { action: 'approve' }>['draftSequence'], number>>,
  Assert<Equal<Extract<ApiRequest<'control'>, { action: 'stop_merger' }>['executionId'], string>>,
  Assert<Equal<{ action: 'pause'; runId: string; node: string } extends ApiRequest<'control'> ? true : false, false>>,
  Assert<Equal<{ action: 'stop'; runId: string; node: string } extends ApiRequest<'control'> ? true : false, false>>,
  Assert<Equal<Extract<ApiRequest<'composer_command'>, { operation: 'send_queued' }>['queuedMessageId'], string>>,
  Assert<Equal<Extract<ApiRequest<'provider_auth'>, { operation: 'logout' }>['provider'], string>>,
  Assert<Equal<Extract<ApiRequest<'provider_auth'>, { operation: 'unknown' }>, never>>,
  Assert<Equal<ApiResult<'workbench_session', { operation: 'open' }>, { workbenchSessionId: string; sessionBinding: string }>>,
  Assert<Equal<ApiResult<'workbench_session', { operation: 'release' }>, null>>,
  Assert<Equal<'mode' extends keyof ApiRequest<'start_direct'> ? true : false, false>>,
  Assert<Equal<'revisionRunId' extends keyof ApiRequest<'start_direct'> ? true : false, false>>,
  Assert<Equal<{ goal: string; config: never; openingTicket: string } extends ApiRequest<'start_direct'> ? true : false, false>>,
  Assert<Equal<{ goal: string; config: never; workbenchSessionId: string } extends ApiRequest<'start_direct'> ? true : false, false>>,
  Assert<Equal<{ goal: string; config: never; mode: 'serial' } extends ApiRequest<'plan_goal'> ? true : false, false>>,
  Assert<Equal<{ goal: string; config: never; mode: 'serial' } extends ApiRequest<'plan_goal_stream'> ? true : false, false>>,
  Assert<Equal<{ action: 'intervene'; runId: string; node: string; requestId: string; instruction: string;
    branchSequence: number; executionId: string } extends ApiRequest<'control'> ? true : false, false>>,
  Assert<Equal<{ goal: string; config: never; openingTicket: string } extends ApiRequest<'plan_goal_stream'> ? true : false, false>>,
  Assert<Equal<{ goal: string; config: never; mode: 'graph'; revisionRunId: string;
    workbenchSessionId: string; sessionBinding: string } extends ApiRequest<'plan_goal_stream'> ? true : false, false>>,
  Assert<Equal<{ runId: string } extends ApiRequest<'clear_history'> ? true : false, false>>,
  Assert<Equal<{ runId: string; graph: never; config: never } extends ApiRequest<'save_graph'> ? true : false, false>>,
];

const response = (result: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ result }), { headers: { 'Content-Type': 'application/json', ...headers } });

function observation() {
  const base = wireSnapshot('owner', 12);
  return { ...base, phase: 'completed' as const, executions: [wireExecution('answer')],
    events: [{ type: 'finished', execution_id: 'answer', timestamp: 1, sequence: 7 },
      { type: 'settled', timestamp: 2, sequence: 9 }],
    turnOutcome: { status: 'completed' as const, sequence: 9,
      notification: { sequence: 9, source: { kind: 'execution' as const, executionId: 'answer' } } } };
}
const unchanged: SnapshotDelta = { baseVersion: 'a', version: 'b', afterSequence: 9, events: [], removed: [], set: {} };

test('only queued node input may enter a snapshot, trace or appended delta', () => {
  const direct = directSnapshot('direct', 2);
  const graph: WireSnapshot = { ...wireSnapshot('compile', 2), planType: 'graph', config: defaultConfig,
    approved: true, phase: 'running', graph: direct.graph, nodes: direct.nodes, events: [
      { type: 'created', sequence: 1, timestamp: 1 }, { type: 'approved', sequence: 2, timestamp: 2 },
    ] };
  for (const base of [direct, graph]) {
    const { runId, eventCursor } = base;
    const { eventCursor: _cursor, capabilities, workbench, activityFacts, approvalSequence, canResume,
      canContinuePlanner, turnOutcome, ...trace } = validateSnapshot(base);
    const message = { type: 'node_messaged', node: 'task', sequence: eventCursor + 1, timestamp: 3, instruction: 'constraint' };
    const accepted = { ...message, queued: true as const };
    const { runId: _owner, ...observation } = runFixture(runId, message.sequence, { active: true, live: true,
      ...(base.planType === 'serial' && { direct: 'none' }) });
    const set = { ...observation, nodes: { task: { ...base.nodes.task,
      pendingMessages: [{ sequence: message.sequence, instruction: message.instruction }] } } };
    const delta: SnapshotDelta = { baseVersion: 'a', version: 'b', set, removed: [],
      afterSequence: base.events.at(-1)!.sequence, events: [accepted] };
    const updated = validateSnapshot({ ...base, ...set, events: [...base.events, accepted] });
    assert.deepEqual(applySnapshotDelta(base, 'a', 'b', delta), updated);
    assert.deepEqual(validateHistoryTrace({ ...trace, events: updated.events }, runId).events, updated.events);
    const image = { type: 'image', mimeType: 'image/png', data: 'AQ==' };
    const imageOnly = { ...accepted, instruction: '', images: [image] };
    assert.deepEqual(validateSnapshot({ ...updated, events: [...base.events, imageOnly] }).events.at(-1)?.images, [image]);
    for (const invalid of [message, ...[false, null, 1, 'true'].map(queued => ({ ...message, queued })),
      { ...accepted, node: '' }, { ...accepted, instruction: '' }]) {
      const events = [...base.events, invalid];
      assert.throws(() => validateSnapshot({ ...updated, events }), /Invalid queued node input/);
      assert.throws(() => validateHistoryTrace({ ...trace, events }, runId), /Invalid queued node input/);
      assert.throws(() => applySnapshotDelta(base, 'a', 'b', { ...delta, events: [invalid] } as SnapshotDelta),
        /Invalid queued node input/);
    }
  }
});

test('v1 wire requires one complete decision even with an already trusted event prefix', () => {
  const base = validateSnapshot(observation());
  for (const key of ['capabilities', 'eventCursor', 'activityFacts', 'turnOutcome', 'canResume', 'canContinuePlanner',
    'originalGoal', 'approved', 'paused', 'base', 'config', 'plan', 'feedbackCounts']) {
    const partial = { ...base };
    Reflect.deleteProperty(partial, key);
    assert.throws(() => validateSnapshot(partial), key);
    assert.throws(() => applySnapshotDelta(partial, 'a', 'b', unchanged), key);
    assert.throws(() => applySnapshotDelta(base, 'a', 'b', { ...unchanged, removed: [key] }), key);
  }
  for (const eventCursor of [0, 9, 11, 13, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => validateSnapshot({ ...base, eventCursor }));
    assert.throws(() => validateSnapshot({ ...base, capabilities: { ...base.capabilities, version: eventCursor } }));
  }
  const home = wireSnapshot('');
  validateSnapshot(home);
  assert.throws(() => validateSnapshot({ ...base, runId: 'foreign', capabilities: runCapabilitiesFixture('foreign', 12) }));
  assert.throws(() => validateSnapshot(wireSnapshot('pending-local')), /Invalid Run/);
  assert.throws(() => validateSnapshot({ ...base, events: base.events.map(row => ({ ...row, runId: 'foreign' })) }));
  assert.throws(() => validateSnapshot({ ...home, capabilities: { ...home.capabilities, pause: { allowed: true } } }));
  assert.throws(() => validateSnapshot({ ...home, runId: 'owner', capabilities: runCapabilitiesFixture('owner', 0) }));
});

test('v1 generated decisions agree in scripts, UI, full reads and hidden-only deltas', () => {
  const base = validateSnapshot(failedReviewSnapshot());
  assert.equal(plannerContinuation(base), base.planning);
  const blocked = failedReviewSnapshot(true);
  const { eventCursor, capabilities, canContinuePlanner } = blocked;
  const change = { eventCursor, capabilities, canContinuePlanner };
  const update = (fields: object) => applySnapshotDelta(base, 'a', 'b', {
    ...unchanged, afterSequence: 4, set: { ...change, ...fields } as SnapshotDelta['set'],
  });
  const delta = update({});
  assert.deepEqual(delta, validateSnapshot(blocked));
  for (const view of [blocked, delta]) {
    assert.equal(decisionVersion(view), 8);
    assert.equal(runPermissions(view).continuePlanner.allowed, false);
    assert.equal(plannerContinuation(view), undefined);
    assert.deepEqual(view.turnOutcome, base.turnOutcome);
  }
  for (const key of RUN_ACTION_KEYS) {
    for (const reason of CAPABILITY_REASONS) {
      if (reason === 'no_run') continue;
      const fields = { capabilities: { ...capabilities, [key]: { allowed: false, reason } } };
      assert.equal(currentDecision(validateSnapshot({ ...blocked, ...fields })), true);
      assert.equal(runCapabilities(update(fields))?.[key].reason, reason);
    }
  }
  for (const failureKind of FAILURE_KINDS) {
    const executions = [{ ...blocked.executions[0], failureKind }];
    assert.deepEqual(update({ executions }), validateSnapshot({ ...blocked, executions }));
  }
  const executions = [{ ...blocked.executions[0], failureKind: 'future_failure' }];
  assert.throws(() => validateSnapshot({ ...blocked, executions }));
  assert.throws(() => update({ executions }));

  const malformed = [
    { capabilities: Object.create(capabilities) }, { capabilities: Object.assign([], capabilities) },
    { capabilities: { ...capabilities, version: 7 } }, { capabilities: { ...capabilities, runId: 'foreign' } },
    { capabilities: { ...capabilities, futureAction: { allowed: true } } },
    ...[Object.create({ allowed: true }), Object.assign([], { allowed: true }), { allowed: true, reason: 'running' },
      { allowed: false }, ...['future_reason', 'no_run', 'constructor', '__proto__', ['running']].map(reason => ({ allowed: false, reason }))]
      .map(continuePlanner => ({ capabilities: { ...capabilities, continuePlanner } })),
    { planning: { ...blocked.planning, runId: 'foreign' } },
    { planning: { ...blocked.planning, planningId: 'superseded' } },
    { activityFacts: Object.create(base.activityFacts) }, { activityFacts: Object.assign([], base.activityFacts) },
    { turnOutcome: Object.create(base.turnOutcome) }, { turnOutcome: Object.assign([], base.turnOutcome) },
    { turnOutcome: { status: 'future_status', sequence: 4 } }, { turnOutcome: { status: 'failed', sequence: 5 } },
    { turnOutcome: { ...base.turnOutcome, oldSequence: 4 } },
    { turnOutcome: { status: 'pending', notification: {} } }, { canContinuePlanner: 1 }, { paused: 'false' },
  ];
  for (const fields of malformed) {
    const view = Object.assign({}, blocked, fields);
    assert.equal(currentDecision(view), false);
    assert.throws(() => recoveryTarget(view));
    assert.equal(runCapabilities(view), undefined);
    assert.throws(() => validateSnapshot(view));
    assert.throws(() => update(fields));
  }
});

test('v1 command evidence rejects foreign or fabricated visible rows and never promotes Home', () => {
  const home = wireSnapshot('');
  assert.equal(validateSnapshot(home), home);
  assert.equal(currentDecision(home), false);
  assert.equal(runCapabilities(home), undefined);
  assert.throws(() => decisionVersion(home));
  assert.throws(() => applySnapshotDelta(home, 'a', 'b', { ...unchanged, afterSequence: 0 }));
  for (const fields of [
    { capabilities: { ...home.capabilities, resume: { allowed: false, reason: 'paused' } } },
    { capabilities: { ...home.capabilities, active: true } }, { phase: 'draft' }, { canContinuePlanner: true },
    { approvalSequence: 1 }, { originalGoal: 'not empty' },
    { deliveryFacts: { rows: [], stoppedQueues: [{ executionId: 'other', node: 'task', merger: false }], withdrawnSequences: [] } },
    { activityFacts: { ...home.activityFacts, plannerRunning: true } },
  ]) assert.throws(() => validateSnapshot({ ...home, ...fields }));
  const valid = graphCommandView();
  const row = valid.events[0];
  for (const first of [Object.create(row), Object.assign([], row), { ...row, type: 'output' },
    { ...row, runId: 'foreign' }, { ...row, planning: { runId: 'foreign' } }]) {
    const view = { ...valid, events: [first, ...valid.events.slice(1)] };
    assert.throws(() => graphDraft(view));
    assert.equal(runCapabilities(view), undefined);
    assert.throws(() => validateSnapshot(view));
  }
});

test('v1 Run profiles and graph fields reject malformed full and incremental observations', () => {
  const base = validateSnapshot(observation());
  const node = { status: 'completed', canResume: false, revision: 1, head: null, instruction: '', error: null };
  for (const fields of [
    { title: {} }, { feedbackCounts: { task: false } }, { isolatedWorkspaces: 'no' },
    { modelConfig: { model: [], thinkingLevel: 'low' } },
    { config: { ...defaultConfig, roleModels: { planner: { model: 3 } } } },
    { config: { ...defaultConfig, feedbackEnabled: 'false' } },
    { config: { ...defaultConfig, isolatedWorkspacesEnabled: 1 } },
    { nodes: { task: { ...node, modelConfig: { model: {} } } } },
    { plan: { executionBatches: [null], terminals: [], rootNodes: [], warnings: [] } },
  ]) {
    assert.throws(() => validateSnapshot({ ...base, ...fields }), JSON.stringify(fields));
    const set = JSON.parse(JSON.stringify({ ...fields, eventCursor: 13, capabilities: runCapabilitiesFixture('owner', 13) }));
    assert.throws(() => applySnapshotDelta(base, 'a', 'b', { ...unchanged, set }), JSON.stringify(fields));
  }
});

test('same-cursor full reads and deltas cannot replace the edited prompt or conversation model', () => {
  const base = validateSnapshot(observation());
  for (const fields of [{ originalGoal: 'another prompt' },
    { modelConfig: { model: 'test/other', thinkingLevel: 'low' } }]) {
    const store = new RunSnapshotStore(base);
    assert.equal(store.commit({ ...base, ...fields } as typeof base), false, JSON.stringify(fields));
    assert.equal(store.latest(base.runId), base);
    assert.throws(() => applySnapshotDelta(base, 'a', 'b', { ...unchanged, set: JSON.parse(JSON.stringify(fields)) }));
  }
});

test('bootstrap resets only incompatible settings, without defaulting Run history', async t => {
  const snapshot = observation();
  const roleModels = { planner: { model: 'test/p', thinkingLevel: 'unknown' }, nodeAgent: { model: {}, thinkingLevel: 'high' } };
  let config: unknown = { ...defaultConfig, autoApprove: false, maxParallel: '9', feedbackEnabled: 'false',
    isolatedWorkspacesEnabled: true, postTaskReview: false, roleModels, model: 'invalid', retired: true };
  t.mock.method(globalThis, 'fetch', async () => response({ config, conversations: [], snapshot }));
  assert.deepEqual((await settingsApi.bootstrap()).config, { ...defaultConfig, autoApprove: false,
    isolatedWorkspacesEnabled: true, postTaskReview: false, roleModels: {
      planner: { model: 'test/p', thinkingLevel: 'max' }, nodeAgent: { model: '', thinkingLevel: 'high' },
    } });
  config = [];
  const result = await settingsApi.bootstrap();
  assert.deepEqual(result.config, defaultConfig);
  assert.deepEqual(result.snapshot, snapshot);
});

test('v1 snapshots require one-based node and execution revisions and reject retired retry flags', () => {
  const base = observation();
  const node = { status: 'completed', canResume: false, revision: 1, head: null, instruction: '', error: null };
  validateSnapshot({ ...base, nodes: { task: node } });
  for (const invalid of [{ revision: 0 }, { modelRetry: true }]) {
    assert.throws(() => validateSnapshot({ ...base, nodes: { task: { ...node, ...invalid } } }), /Invalid snapshot node/);
  }
  assert.throws(() => validateSnapshot({ ...base, executions: [{ ...base.executions[0], revision: 0 }] }), /Invalid execution row/);
});

test('v1 wire checks visible approval, terminal and reply evidence on the same Run', () => {
  const base = observation();
  const { notification } = base.turnOutcome;
  for (const turnOutcome of [
    { status: 'pending', notification }, { status: 'completed' }, { status: 'failed', sequence: 9, notification },
    { status: 'completed', sequence: 8 }, { status: 'stopped', sequence: 12 },
    { status: 'awaiting_approval', sequence: 9, notification },
    { ...base.turnOutcome, notification: { ...notification, sequence: 7 } },
    ...[null, {}, { kind: 'execution', executionId: 'other' }, { ...notification.source, planningId: 'wrong' },
      { kind: 'planning', planningId: 'absent' }].map(source => ({ ...base.turnOutcome, notification: { sequence: 9, source } })),
  ]) assert.throws(() => validateSnapshot({ ...base, turnOutcome }));
  assert.throws(() => validateSnapshot({ ...base, supersededExecutionIds: ['answer'] }));
  assert.throws(() => validateSnapshot({ ...base, planning: { planningId: 'turn', runId: 'other' } }));
  assert.throws(() => validateSnapshot({ ...base, planningId: 'A', planning: { planningId: 'B' } }));
  validateSnapshot({ ...base, turnOutcome: { ...base.turnOutcome, notification: { sequence: 9 } } });
  validateSnapshot({ ...base, executions: [],
    workbench: { ...base.workbench, graphView: fixtureGraphView(base.graph) },
    mergers: base.executions.map(row => ({ ...row, mergerTarget: { kind: 'publication' } })), events: [
    { ...base.events[0], type: 'merger_finished' }, base.events[1]] });
  const planning = { runId: base.runId, planningId: 'plan', status: 'success', roles: {}, totalPlanningDuration: 0, modelDuration: 0 };
  const draft = { ...wireSnapshot(base.runId, 12), planning, approvalSequence: 4, phase: 'awaiting_approval',
    events: [{ type: 'created', sequence: 4, timestamp: 1, planning }],
    config: { ...defaultConfig, autoApprove: false },
    capabilities: { ...base.capabilities, reject: { allowed: true } },
    turnOutcome: { status: 'awaiting_approval', sequence: 4,
      notification: { sequence: 4, source: { kind: 'planning', planningId: 'plan' } } } };
  validateSnapshot(draft);
  for (const approvalSequence of [0, undefined, 3, 9, 12, 13]) assert.throws(() => validateSnapshot({ ...draft, approvalSequence }));
});

test('Compile activity and completion come from the projection, not visible rows or phase', () => {
  const base = validateSnapshot(observation());
  const activityFacts = { ...base.activityFacts, plannerRunning: true, executionRunning: true, nodeRunning: true };
  const update = { activityFacts, eventCursor: 13, capabilities: runCapabilitiesFixture(base.runId, 13) };
  const full = validateSnapshot({ ...base, ...update });
  assert.deepEqual(applySnapshotDelta(base, 'a', 'b', { ...unchanged, set: update }), full);
  assert.equal(full.turnOutcome, base.turnOutcome);
  assert.throws(() => validateSnapshot({ ...full, activityFacts: { ...activityFacts, nodeRunning: 1 } }));
});

test('v1 wire advances hidden events atomically and never backfills or upgrades a revoked base', () => {
  const base = validateSnapshot(observation());
  const advance = { eventCursor: 15, capabilities: runCapabilitiesFixture(base.runId, 15) };
  const next = applySnapshotDelta(base, 'a', 'b', { ...unchanged, set: advance });
  assert.deepEqual(next, validateSnapshot({ ...observation(), ...advance }));
  assert.equal(next.events, base.events);
  assert.equal(next.turnOutcome, base.turnOutcome);
  const suffix = [{ sequence: 13, timestamp: 3, type: 'conversation_renamed' }];
  assert.deepEqual(applySnapshotDelta(base, 'a', 'b', { ...unchanged, set: advance, events: suffix }),
    validateSnapshot({ ...observation(), ...advance, events: [...base.events, ...suffix] }));
  for (const sequence of [10, 12, 16]) assert.throws(() => applySnapshotDelta(base, 'a', 'b',
    { ...unchanged, set: advance, events: [{ ...suffix[0], sequence }] }));
  for (const set of [{ capabilities: { ...base.capabilities, resume: { allowed: true } } },
    { canResume: true }, { turnOutcome: { status: 'pending' } }, { eventCursor: 15 }]) {
    assert.throws(() => applySnapshotDelta(base, 'a', 'b', { ...unchanged, set }));
  }
  const preview = { ...base };
  Reflect.deleteProperty(preview, 'capabilities');
  assert.throws(() => applySnapshotDelta(preview, 'a', 'b', { ...unchanged, set: advance }));
});

test('v1 wire rejects late full polls and falls back once on a backfilled delta', async t => {
  const base = validateSnapshot(observation());
  const calls: unknown[] = [];
  const replies = [
    { snapshot: null, activity: [], version: 'b', delta: { ...unchanged, events: [{ sequence: 11, type: 'late', timestamp: 3 }] } },
    { snapshot: base, version: 'c', activity: [] },
    { snapshot: wireSnapshot(base.runId, 11), version: 'd', activity: [] },
  ];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)).version);
    return response(replies.shift());
  });
  assert.deepEqual((await runQueries.snapshotIfChanged('a', undefined, base.runId, base)).snapshot, base);
  await assert.rejects(runQueries.snapshotIfChanged('c', undefined, base.runId, base));
  assert.deepEqual(calls, ['a', null, 'c']);
});

test('v1 wire binds history, Planner queries and acknowledged writes to their target without redispatch', async t => {
  await identifyBackend();
  const calls: string[] = [];
  let reply: unknown = wireSnapshot('other');
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url.split('/').at(-1)!);
    return response(reply);
  });
  await assert.rejects(historyApi.history('owner'));
  await assert.rejects(runQueries.getPlanningSnapshot('turn', '/repo'));
  for (reply of [wireSnapshot('other'), wireSnapshot(''), { runId: 'owner' }, { snapshot: null },
    { ...observation(), turnOutcome: undefined }]) {
    await assert.rejects(conversationApi.control('pause', { runId: 'owner' }),
      error => error instanceof CompletedWithoutResultError && !hasUnknownOutcome(error));
  }
  assert.deepEqual(calls, ['history', 'get_planning_snapshot', ...Array(5).fill('control')]);
});

test('v1 wire cannot revalidate a full receipt against an older Run observation', async t => {
  await identifyBackend();
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url.split('/').at(-1)!);
    return url.endsWith('/snapshot') ? response(wireSnapshot('owner', 10)) :
      response(observation(), { 'x-pi-n-replayed': '1' });
  });
  await assert.rejects(conversationApi.control('pause', { runId: 'owner' }), CompletedWithoutResultError);
  assert.deepEqual(calls, ['control', 'snapshot']);
});

test('a malformed Settings target or receipt cannot become an acknowledged defaults save', async t => {
  await identifyBackend();
  const calls: string[] = [];
  let config: unknown;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url.split('/').at(-1)!);
    return response({ snapshot: null, config });
  });
  const receipts = [undefined, null, [], {}, { ...defaultConfig, autoApprove: 'false' }];
  for (config of receipts) {
    await assert.rejects(settingsApi.saveConfig(defaultConfig), CompletedWithoutResultError);
  }
  for (const id of ['', 'pending-local', ' ']) {
    await assert.rejects(settingsApi.saveConfig(defaultConfig, id), /Invalid settings target/);
  }
  assert.deepEqual(calls, receipts.map(() => 'save_config'));
});

test('v1 wire invalid drafts do not become new graphs or even start a handshake', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected dispatch'));
  for (const draft of [{ runId: '', draftSequence: 9 }, { runId: 'run', draftSequence: 0 },
    { runId: 'pending-local', draftSequence: 1 },
    { runId: 'run', draftSequence: 1.5 }, { runId: 'run', draftSequence: Number.MAX_SAFE_INTEGER + 1 }]) {
    await assert.rejects(graphApi.saveGraph(emptySnapshot.graph, defaultConfig, draft), /Invalid graph draft/);
    await assert.rejects(graphApi.previewManualNode(draft.runId, draft.draftSequence, {
      node: { id: 'new', task: 'add' }, from: null, to: null, feedback: false, confirmedCompleted: [],
    }), /Invalid manual node target/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('manual insertion preview cannot confirm a different Run, cursor or invalid result', async t => {
  await identifyBackend();
  const request = { node: { id: 'new', task: 'do it' }, from: null, to: 'target', feedback: false, confirmedCompleted: [] };
  const item = { id: 'target', revision: 2, head: '', executionId: 'result' };
  const valid = { runId: 'graph', eventCursor: 7, invalidFeedback: false, completed: [item] };
  let result: unknown = valid;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.ok(url.endsWith('/preview_manual_node'));
    assert.equal(new Headers(init.headers).has('X-Pi-N-Operation'), false);
    return response(result);
  });
  const preview = () => graphApi.previewManualNode('graph', 7, request);
  assert.deepEqual(await preview(), valid);
  for (const invalid of [{ runId: 'other' }, { eventCursor: 8 }, { invalidFeedback: true },
    { completed: [item, item] }, { completed: [{ ...item, executionId: '' }] }, { completed: null }]) {
    result = { ...valid, ...invalid };
    await assert.rejects(preview(), /Invalid manual node preview/);
  }
});

test('v1 wire rejects invalid branch targets before probing or issuing a write', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected dispatch'));
  for (const input of [{ runId: 'pending-local', branchSequence: 1 }, { runId: 'owner', branchSequence: 0 },
    { runId: '', branchSequence: 2 }, { runId: 'owner', branchSequence: 1.5 }]) {
    const edit = { ...input, oldText: 'old', instruction: 'new' };
    await assert.rejects(conversationApi.editPlanner(edit), /Invalid branch target/);
    await assert.rejects(conversationApi.editNode({ ...edit, executionId: 'first', node: 'worker' }), /Invalid branch target/);
    await assert.rejects(graphApi.updateUnstartedNodeTask(input.runId, 'worker', 'old', 'new', input.branchSequence), /Invalid branch target/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('v1 wire never promotes a diagnostic trace, summary or local Home into a Run', async t => {
  const trace = { ...emptySnapshot, runId: 'trace', events: [{ type: 'output', timestamp: 1, sequence: 3 }] };
  let result: unknown = trace;
  t.mock.method(globalThis, 'fetch', async () => response(result));
  assert.deepEqual(await historyApi.exportHistory(trace.runId, 'trace'), trace);
  await assert.rejects(historyApi.exportHistory('other', 'trace'));
  await assert.rejects(historyApi.exportHistory(trace.runId, 'markdown'));
  await assert.rejects(historyApi.history(trace.runId));
  result = { runId: 'other', content: 'foreign' };
  await assert.rejects(historyApi.exportPiSession(trace.runId));
  result = { firstPrompt: 'hello', updatedAt: 1 };
  assert.deepEqual(await historyApi.conversationPreview(trace.runId), result);
  result = wireSnapshot(trace.runId);
  await assert.rejects(historyApi.conversationPreview(trace.runId));
  await assert.rejects(historyApi.exportHistory(trace.runId, 'trace'));
  result = { planningId: 'plan', runId: 'trace', roles: {}, totalPlanningDuration: 0, modelDuration: 0 };
  assert.deepEqual(await runQueries.getPlanning('plan'), result);
  await assert.rejects(runQueries.getPlanning('other'));
  await assert.rejects(runQueries.getPlanningSnapshot('plan', '/repo'));
  result = wireSnapshot('');
  assert.deepEqual(await runQueries.snapshot(), result);
  await assert.rejects(runQueries.snapshotForRun('trace'));
  result = emptySnapshot;
  await assert.rejects(runQueries.snapshot());
});

test('v1 wire treats same-cursor array replacement as output, not a new attempt or decision', () => {
  const active = { ...wireExecution('worker'), status: 'running', completedAt: null };
  const base = validateSnapshot({ ...wireSnapshot('owner', 2), executions: [active],
    activityFacts: { ...wireSnapshot('owner').activityFacts, executionRunning: true } });
  const patch = (changes: object) => applySnapshotDelta(base, 'a', 'b', {
    ...unchanged, afterSequence: 0, set: JSON.parse(JSON.stringify({ executions: [{ ...active, ...changes }] })),
  });
  assert.equal(patch({ outputBytes: 7 }).executions[0].outputBytes, 7);
  for (const changes of [{ outputBytes: 1 }, { id: 'other' }, { node: 'elsewhere' }, { failureKind: 'user_stopped' }, { composer: 'steer' }]) {
    assert.throws(() => patch(changes));
  }
  const sparse = { id: active.id, merger: false, outputBytes: 3, index: 0, pid: 1 };
  assert.throws(() => applySnapshotDelta(base, 'a', 'b', {
    ...unchanged, afterSequence: 0, executionUpdates: [Object.assign(sparse, { status: 'completed' })],
  }));
});

test('workbench cues are validated without deriving them from the journal', () => {
  const base = validateSnapshot(wireSnapshot('workbench'));
  for (const workbench of [undefined, {}, { ...base.workbench, graphOverride: 'awaiting_integration' },
    { ...base.workbench, publication: 'done' }, { ...base.workbench, blocksEdits: 1 }]) {
    assert.throws(() => validateSnapshot({ ...base, workbench }));
  }
  assert.equal(applySnapshotDelta(base, 'a', 'b', {
    ...unchanged, afterSequence: 0, set: { workbench: { ...base.workbench, graphOverride: 'running' } },
  }).workbench.graphOverride, 'running');
});

test('first late output of a failed attempt can revoke recovery at the same cursor, never grant it', async t => {
  // Same transition as Rust browser_poll_late_output_recomputes_run_and_node_recovery_hints.
  const node = { status: 'blocked', revision: 1, canResume: true, head: null, instruction: '', error: 'Merger failed' };
  const failed = { ...wireExecution('exec', 'task'), status: 'failed', outputBytes: 0 };
  const base = validateSnapshot({ ...wireSnapshot('owner'), phase: 'needs_attention', approved: true,
    graph: { nodes: [{ id: 'task', task: 'test' }], edges: [] }, nodes: { task: node },
    workbench: { ...wireSnapshot('owner').workbench, graphOverride: 'paused' },
    executions: [failed], canResume: true, capabilities: runCapabilitiesFixture('owner', 1, { resume: { allowed: true } }) });
  const revoke = { workbench: wireSnapshot('owner').workbench, canResume: false, capabilities: runCapabilitiesFixture('owner', 1),
    nodes: { task: { ...node, canResume: false } }, executions: [{ ...failed, outputBytes: 4 }] };
  const full = validateSnapshot({ ...base, ...revoke });
  const patch = (changes: object) => ({ ...unchanged, afterSequence: 0, set: JSON.parse(JSON.stringify(changes)) });
  const delta = patch(revoke);
  assert.deepEqual(applySnapshotDelta(base, 'a', 'b', delta), full);
  // The server can revoke individual hints without proving the reason with
  // log bytes, or revoking the independent Run-level command as well.
  for (const changes of [{ executions: [failed] }, { capabilities: base.capabilities },
    { workbench: { ...revoke.workbench, blocksEdits: true } }]) {
    const next = applySnapshotDelta(base, 'a', 'b', patch({ ...revoke, ...changes }));
    assert.equal(next.nodes.task.canResume, false);
  }
  for (const changes of [
    { capabilities: { ...revoke.capabilities, pause: { allowed: true } } },
    { nodes: { task: { ...revoke.nodes.task, revision: 2 } } },
    { nodes: { other: { ...revoke.nodes.task } } },
  ]) assert.throws(() => applySnapshotDelta(base, 'a', 'b', patch({ ...revoke, ...changes })));
  assert.throws(() => applySnapshotDelta(full, 'a', 'b', patch({
    canResume: true, capabilities: base.capabilities, nodes: base.nodes, executions: [{ ...failed, outputBytes: 8 }],
  })));
  const other = validateSnapshot({ ...base, executions: [failed, { ...failed, id: 'latest' }] });
  assert.equal(applySnapshotDelta(other, 'a', 'b', patch({
    ...revoke, executions: [...revoke.executions, other.executions[1]],
  })).canResume, false);
  const store = new RunSnapshotStore(base);
  assert.ok(store.commit(full, { since: store.capture() }));
  assert.equal(store.getView().capabilities?.resume.allowed, false);
  assert.equal(store.latest('owner')?.nodes.task.canResume, false);
  assert.equal(store.commit(base), false);

  const reads: boolean[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    reads.push(body.delta);
    return response(body.delta ? { version: 'b', snapshot: null, delta, activity: [] }
      : { version: 'b', snapshot: full, activity: [] });
  });
  assert.deepEqual((await runQueries.snapshotIfChanged('a', undefined, 'owner', base)).snapshot, full);
  assert.deepEqual(reads, [true]);
  assert.deepEqual((await runQueries.snapshotIfChanged('wrong', undefined, 'owner', base)).snapshot, full);
  assert.deepEqual(reads, [true, true, false]);
});

test('v1 wire cached terminal sources and history cuts do not rescan large immutable histories', () => {
  let visits = 0;
  const rows = Array.from({ length: 4096 }, (_, i) => ({
    type: 'conversation_renamed', sequence: i + 8, timestamp: i,
    get execution_id() { visits++; return undefined; },
  }));
  const cuts = new Proxy(Array.from({ length: 4096 }, (_, i) => i + 1), {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) visits++;
      return Reflect.get(target, key, receiver);
    },
  });
  const state = observation();
  const terminal = { ...state.events[1], sequence: 4104 };
  const base = validateSnapshot({ ...state, ...wireSnapshot(state.runId, 4110), executions: state.executions,
    phase: 'completed', events: [state.events[0], ...rows, terminal],
    executionHistory: { retiredIds: [], editSequences: [], removedInputSequences: cuts, prefixes: [] },
    turnOutcome: { status: 'completed', sequence: 4104, notification: { ...state.turnOutcome.notification, sequence: 4104 } } });
  visits = 0;
  let next = base;
  for (let i = 0; i < 10; i++) next = applySnapshotDelta(next, 'a', 'b', { ...unchanged, afterSequence: 4104 });
  assert.equal(visits, 0);
  assert.equal(next.events, base.events);
  // Script and render validation inspect only the tail and a binary search,
  // not all 4098 rows. No decoder cache is available on this untrusted array.
  let reads = 0;
  const view = { ...next, events: new Proxy(next.events, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    },
  }) };
  assert.equal(decisionVersion(view), 4110);
  assert.equal(runCapabilities(view), next.capabilities);
  assert.ok(reads > 0 && reads <= 32, String(reads));
  assert.throws(() => validateSnapshot({ ...next, runId: 'other' }));
  // Replacing the designated source revokes the cache proof even if the
  // surrounding outcome and the immutable event prefix are unchanged.
  next.turnOutcome.notification!.source = { kind: 'execution', executionId: 'other' };
  assert.throws(() => validateSnapshot(next));
});

test('v1 wire confirms Planner writes but publishes neither missing decisions nor older refreshes', async t => {
  await identifyBackend();
  const calls: string[] = [], events: PlanStreamEvent[] = [];
  let stream = true;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url.split('/').at(-1)!);
    if (url.endsWith('/snapshot')) return response(wireSnapshot('owner', 5));
    const snapshot = wireSnapshot('owner', 7);
    if (!stream) return response({ snapshot });
    Reflect.deleteProperty(snapshot, 'activityFacts');
    return new Response(plannerFrame('complete', { snapshot }));
  });
  for (stream of [true, false]) {
    await assert.rejects(plannerApi.planGoalStream({ goal: 'work', config: defaultConfig }, event => events.push(event)),
      error => error instanceof CompletedWithoutResultError && !hasUnknownOutcome(error));
  }
  assert.deepEqual(calls, ['plan_goal_stream', 'plan_goal_stream', 'snapshot']);
  assert.ok(!events.some(event => event.type === 'complete'));
});

test('snapshot deltas preserve unchanged identities, deletions, event order and caller ownership', () => {
  const base = { ...wireSnapshot('delta', 2), old: true,
    events: [{ sequence: 2, timestamp: 1, type: 'started' }] };
  const patch: SnapshotDelta = { baseVersion: 'epoch:1', version: 'epoch:2',
    set: { eventCursor: 4, capabilities: runCapabilitiesFixture('delta', 4), phase: 'completed', extra: null }, removed: ['old'], afterSequence: 2,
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
  const safe = applySnapshotDelta(base, 'epoch:1', 'epoch:2', { ...patch, set: { ...patch.set, ...special } });
  assert.equal(Object.getPrototypeOf(safe), Object.prototype);
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
  assert.throws(() => validateSnapshot({ runId: 'missing-graph' }));
});

test('snapshot deltas validate authoritative history before publishing it', () => {
  const plannerHistory = { removedPlanningIds: [], removedInputSequences: [], prefixes: [{ planning_id: 'p' }],
    replacements: [] };
  const executionHistory = { retiredIds: [], editSequences: [], removedInputSequences: [], prefixes: [] };
  const deliveryFacts = { rows: [], withdrawnSequences: [], stoppedQueues: [] };
  const base = validateSnapshot({ ...wireSnapshot('cuts'), plannerHistory, executionHistory, deliveryFacts });
  const apply = (set: SnapshotDelta['set'], removed: string[] = []) => applySnapshotDelta(base, 'a', 'b', {
    baseVersion: 'a', version: 'b', afterSequence: 0, events: [], set: { eventCursor: 2, capabilities: runCapabilitiesFixture('cuts', 2), ...set }, removed,
  });
  const next = apply({ plannerHistory: { ...plannerHistory, prefixes: [{ planning_id: 'p', end_offset: 0 }] } });
  assert.equal(next.plannerHistory?.prefixes[0].end_offset, 0);
  assert.equal(base.plannerHistory?.prefixes[0].end_offset, undefined);
  assert.equal(next.executionHistory, base.executionHistory);
  assert.equal(next.deliveryFacts, base.deliveryFacts);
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

test('snapshot identity validation rejects ill-typed merger rows and ambiguous cards', () => {
  const base = wireSnapshot('typed');
  const graph = { nodes: [{ id: 'merger', task: 'work' }], edges: [] };
  const graphView = fixtureGraphView(graph);
  const workbench = { ...base.workbench, graphView };
  const execution = { ...wireExecution('one', 'merger'), mergerTarget: { kind: 'publication' } };
  const valid = { ...base, workbench, graph, mergers: [execution] };
  validateSnapshot(valid);
  assert.throws(() => validateSnapshot({ ...valid, executions: valid.mergers }), /execution row/);
  assert.throws(() => validateSnapshot({ ...valid, mergers: [wireExecution('one', 'merger')] }), /execution row/);
  for (const target of [{ kind: 'task' }, { kind: 'publication', value: 'merger' }, { kind: 'node' }]) {
    assert.throws(() => validateSnapshot({ ...valid, mergers: [{ ...execution, mergerTarget: target }] }), /execution row/);
  }
  for (const id of ['merger', graphView.mergerCards[1].id]) {
    const [first, second] = graphView.mergerCards;
    assert.throws(() => validateSnapshot({ ...valid, workbench: { ...workbench, graphView: {
      ...graphView, mergerCards: [{ ...first, id }, second],
    } } }), /Merger card/);
  }
});

test('snapshot deltas patch only matching live execution and merger rows', () => {
  const row = { ...wireExecution('live'), status: 'running', completedAt: null };
  const base = validateSnapshot({ ...wireSnapshot('sparse'),
    activityFacts: { ...wireSnapshot('sparse').activityFacts, executionRunning: true, mergerRunning: true },
    workbench: { ...wireSnapshot('sparse').workbench, graphView: fixtureGraphView(emptySnapshot.graph) },
    executions: [{ ...row, id: 'done', status: 'completed' }, row], mergers: [{ ...row, id: 'merge', mergerTarget: { kind: 'publication' } }] });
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
  const snapshot = wireSnapshot(runId);
  const bodies: Record<string, unknown>[] = [];
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    calls++;
    if (calls === 1) return response({ activity: [], version: 'epoch:1', snapshot });
    if (calls === 2) return response({ activity: [], version: 'epoch:2', snapshot: null, delta: {
      baseVersion: 'epoch:1', version: 'epoch:2', set: { eventCursor: 2, capabilities: runCapabilitiesFixture(runId, 2), phase: 'running' }, removed: [], afterSequence: 0, events: [],
    } });
    if (calls === 3) return response({ activity: [], version: 'epoch:3', snapshot: null, delta: {
      baseVersion: 'wrong', version: 'epoch:3', set: {}, removed: [], afterSequence: 0, events: [],
    } });
    if (calls === 4) return response({ activity: [], version: '', snapshot: null, busy: true });
    return response({ activity: [], version: 'epoch:3', snapshot: { ...wireSnapshot(runId, 3), phase: 'completed' } });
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
    assert.ok(!Object.hasOwn(bodies[1], 'executionUpdates'));
    assert.equal(bodies[3].version, null);
    assert.equal(bodies[3].delta, false);
  } finally { globalThis.fetch = original; }
});

test('busy snapshots back off per Run without dropping invalidations and reset on success', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const id = 'writer';
  let now = 100;
  store.finishPoll(store.beginPoll(id, now)!, { version: 'v1', snapshot: wireSnapshot(id), activity: [] }, '', now);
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
    if (calls === 1) return response({ activity: [], version: 'one', snapshot: wireSnapshot(runId) });
    assert.equal(body.version, 'one');
    if (calls === 2) return response({ activity: [], version: 'one', snapshot: null, busy: true });
    return response({ activity: [], version: 'two', snapshot: null, delta: {
      baseVersion: 'one', version: 'two', set: { eventCursor: 2, capabilities: runCapabilitiesFixture(runId, 2), phase: 'paused' }, removed: [], afterSequence: 0, events: [],
    } });
  };
  try {
    const poll = createPoll(runId);
    await poll();
    assert.equal((await poll()).busy, true);
    assert.equal((await poll()).snapshot?.phase, 'paused');
  } finally { globalThis.fetch = original; }
});

// Tests below exercise the command reply itself, not a failed handshake.
async function identifyBackend() {
  const original = globalThis.fetch;
  globalThis.fetch = async () => response(null, { 'x-pi-n-instance': crypto.randomUUID() });
  try { await jsonRequest('operation_epoch'); }
  finally { globalThis.fetch = original; }
}

test('a versioned receipt can lose to a newer poll without losing the selected Run', () => {
  const id = 'observed';
  const store = new RunSnapshotStore(wireSnapshot(id));
  const since = store.capture();
  const observation = { version: 'v2', activity: [] };
  const reply = validateSnapshot({ ...wireSnapshot(id, 2), observation });
  assert.equal(validateSnapshot(reply), reply);
  const newer = wireSnapshot(id, 3);
  store.finishPoll(store.beginPoll(id)!, { snapshot: newer, version: 'v3', activity: [] });
  assert.equal(store.commit(reply, { since }), false);
  assert.equal(store.selectLatest(reply, () => true, since, true)?.snapshot.eventCursor, 3);
  assert.equal(store.status(id).version, 'v3');
  const patch = { ...unchanged, afterSequence: 0, set: { observation } };
  assert.throws(() => applySnapshotDelta(newer, 'a', 'b', patch), /delta base/);
  assert.throws(() => applySnapshotDelta(reply, 'a', 'b', { ...patch, set: {} }), /delta base/);
  reply.observation!.version = '';
  assert.throws(() => validateSnapshot(reply), /observation/);
});

test('a versioned write seeds the exact delta base without consuming concurrent hints', () => {
  const runId = 'versioned';
  const store = new RunSnapshotStore(wireSnapshot(runId));
  const first = store.beginPoll(runId)!;
  store.push(runId, '');
  const observation = { version: 'after', activity: [{ kind: 'bash', nodes: [] }] };
  assert.equal(store.commit({ ...wireSnapshot(runId, 2), observation }), true);
  assert.equal(store.current(first), false);
  assert.ok(store.status(runId).pending?.activity);
  assert.deepEqual(store.getActivity(), observation.activity);
  const ticket = store.beginPoll(runId)!;
  assert.equal(ticket.version, 'after');
  assert.equal(ticket.base?.snapshot.eventCursor, 2);
  assert.equal(Object.hasOwn(ticket.base!.snapshot, 'observation'), false);
  store.finishPoll(ticket, { snapshot: null, ...observation });
  assert.equal(store.status(runId).pending, null);
  store.push(runId, 'after');
  assert.equal(store.status(runId).pending, null);
  assert.equal(store.commit({ ...wireSnapshot(runId, 3), observation: { ...observation, version: '' } }), false);
  assert.equal(store.status(runId).version, 'after');
});

test('detached Planner releases SSE only after admission and follows its original receipt', { timeout: 4000 }, async t => {
  await identifyBackend();
  const detached = new AbortController();
  const runId = 'owner', planningId = 'attempt';
  const snapshot = { ...wireSnapshot(runId), planningId };
  const commands: string[] = [];
  let token: string | null = null, cancelled = false;
  const bytes = new TextEncoder();
  const started = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const command = url.split('/').at(-1)!;
    commands.push(command);
    assert.equal(init.cache, undefined);
    if (command === 'plan_goal_stream') {
      token = new Headers(init.headers).get('x-pi-n-operation');
      return new Response(new ReadableStream<Uint8Array>({
        start(c) { started.resolve(c); }, cancel() { cancelled = true; },
      }), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (command === 'operation_status') {
      assert.equal(cancelled, true);
      assert.ok(token);
      assert.deepEqual(JSON.parse(String(init.body)), { operationId: token });
      return response({ operationId: token, state: 'completed', outcome: { status: 200, projection: 'planner', runId, planningId } });
    }
    assert.equal(command, 'snapshot');
    assert.equal(JSON.parse(String(init.body)).runId, runId);
    return response(snapshot);
  });
  const events: string[] = [];
  const work = plannerApi.planGoalStream({ config: defaultConfig, goal: 'work', mode: 'graph' },
    event => events.push(event.type), undefined, detached.signal);
  const writer = await started.promise;
  detached.abort();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancelled, false);
  writer.enqueue(bytes.encode('event: run_started\ndata: ' + JSON.stringify({ runId, planningId }) + '\n\n'));
  assert.equal((await work).runId, runId);
  assert.deepEqual(commands, ['plan_goal_stream', 'operation_status', 'snapshot']);
  assert.deepEqual(events, ['run_started', 'complete']);
});

test('Planner admission reserves short request capacity before dispatch', async t => {
  await identifyBackend();
  let posts = 0;
  const controllers = [new AbortController(), new AbortController()];
  const ready = Promise.withResolvers<void>();
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.ok(url.endsWith('/plan_goal_stream'));
    if (++posts === 2) ready.resolve();
    return new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const send = (signal?: AbortSignal) => plannerApi.planGoalStream({ config: defaultConfig, goal: 'work' }, () => {}, signal);
  const pending = controllers.map(c => send(c.signal));
  try {
    await ready.promise;
    await assert.rejects(send(), error => planningFailureDisposition(error) === 'rejected');
    assert.equal(posts, 2);
  } finally {
    controllers.forEach(c => c.abort());
    await Promise.allSettled(pending);
  }
});

test('Run lookup busy retries only reads, within the original timeout and attempt budget', async () => {
  await identifyBackend();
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
  await identifyBackend();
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
    for (const data of [null, [], {}, { unrelated: true }, { result: null, error: "" },
      { result: "ok", errorInfo: { code: "CONFLICT" } }, { result: null, runId: "other" }]) {
      globalThis.fetch = async () => new Response(JSON.stringify(data));
      await assert.rejects(jsonRequest('snapshot'), /Invalid API response envelope/);
    }
    globalThis.fetch = async () => response(null);
    assert.equal(await jsonRequest('get_merger_prompt'), null);
  } finally { globalThis.fetch = original; }
});

test('only structured errors can select an API error code', () => {
  assert.equal(responseError({ error: 'Unknown command' }, 400, 'id').code, 'INVALID_REQUEST');
  assert.equal(responseError({ errorInfo: { code: 'UNKNOWN_COMMAND' } }, 400, 'id').code, 'UNKNOWN_COMMAND');
});

test('read policy distinguishes stateful commands and provider/extension operations', () => {
  assert.equal(isReadRequest('snapshot'), true);
  assert.equal(isReadRequest('conversation_revisions'), true);
  assert.equal(isReadRequest('browse_folders'), true);
  assert.equal(isReadRequest('preview_manual_node'), true);
  assert.equal(isReadRequest('add_manual_node'), false);
  assert.equal(isReadRequest('ambient_hook_runs'), true);
  assert.equal(isReadRequest('ambient_hook_artifacts'), true);
  assert.equal(isReadRequest('ambient_hook_draft'), false);
  assert.equal(isReadRequest('provider_auth', { operation: 'catalog' }), true);
  assert.equal(isReadRequest('provider_auth', { operation: 'codex_usage' }), true);
  assert.equal(isReadRequest('provider_auth', { operation: 'claude_usage' }), true);
  assert.equal(isReadRequest('provider_auth', { operation: 'logout' }), false);
  assert.equal(isReadRequest('provider_auth', { operation: 'set_model_visibility' }), false);
  assert.equal(isReadRequest('composer_command', { operation: 'poll' }), true);
  for (const command of ['control', 'save_graph', 'load_run', 'start_direct', 'plan_goal_stream', 'open_workspace_file', 'unknown']) {
    assert.equal(isReadRequest(command), false);
  }
});

test('browser v1 identifies each generated command and operation without treating writes as reads', () => {
  assert.equal(API_MAJOR, 1);
  assert.match(API_CONTRACT_ID, /^[a-f0-9]{64}$/);
  assert.equal(BROWSER_API_MEDIA_TYPE, `application/vnd.pi-n.v${API_MAJOR}.${API_CONTRACT_ID}+json`);
  const counts = { read: 0, connectionToken: 0, businessRequestId: 0 };
  for (const [command, operations] of Object.entries(COMMAND_CONTRACTS)) {
    for (const [operation, { policy }] of Object.entries(operations)) {
      const body = operation ? { operation } : {};
      assert.equal(isReadRequest(command, body), policy.identity === 'read');
      const resolved = requestPolicy(command, body);
      assert.deepEqual(resolved, policy);
      counts[resolved.identity]++;
    }
  }
  // All inherited variants are callable; operation-only commands have no unnamed entry.
  assert.deepEqual(counts, { read: 61, connectionToken: 61, businessRequestId: 3 });
  assert.equal(requestPolicy('conversation_catalog', {}).identity, 'read');
  assert.equal(requestPolicy('provider_auth', { operation: 'radius_settings' }).identity, 'read');
  assert.equal(requestPolicy('provider_auth', { operation: 'configure_radius' }).identity, 'connectionToken');
  for (const operation of ['open', 'prepare', 'select', 'release', 'abandon'] as const) {
    assert.equal(requestPolicy('workbench_session', { operation }).identity, 'connectionToken');
    assert.equal(COMMAND_CONTRACTS.workbench_session[operation].retry, 'StatusOnly');
  }
  assert.throws(() => requestPolicy('extension_command', { operation: 'release' }), /Invalid operation/);
  assert.equal(requestPolicy('session_ui', { operation: 'editor' }).identity, 'connectionToken');
  assert.equal(requestPolicy('session_ui', { operation: 'tui' }).identity, 'connectionToken');
  assert.equal(requestPolicy('session_tui_stream', {}).identity, 'read');
  for (const operation of ['home', 'run']) {
    assert.equal(requestPolicy('session_ui', { operation }).identity, 'read');
  }
  assert.throws(() => requestPolicy('provider_auth', { operation: 'extension_command' }), /Invalid operation/);
  assert.equal(requestPolicy('extension_command', { operation: 'catalog' }).identity, 'read');
  assert.equal(requestPolicy('extension_command', { operation: 'pending_opening' }).identity, 'read');
});

test('workbench selection uses a write receipt and cannot silently change logical sessions', async t => {
  await identifyBackend();
  const opened = { workbenchSessionId: 'home:' + crypto.randomUUID(), sessionBinding: crypto.randomUUID() };
  const selected = { ...opened, sessionBinding: crypto.randomUUID() };
  const calls: string[] = [];
  let result: unknown = opened;
  let operationId = '';
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const command = url.split('/').at(-1)!;
    const body = JSON.parse(String(init.body));
    calls.push(body.operation ?? command);
    if (command === 'operation_status') {
      assert.equal(body.operationId, operationId);
      return response({ operationId, state: 'completed', response: { status: 200, body: { result } } });
    }
    assert.equal(command, 'workbench_session');
    assert.equal(!!init.keepalive, body.operation === 'abandon');
    operationId = new Headers(init.headers).get('X-Pi-N-Operation')!;
    assert.ok(operationId);
    if (result === selected) throw new TypeError('lost selection response');
    return response(result);
  });
  const repository = '/repo';
  const leaseId = crypto.randomUUID();
  const ref = await conversationApi.workbenchSession({ operation: 'open', repository, leaseId });
  assert.deepEqual(ref, opened);
  const select = () => conversationApi.workbenchSession({ operation: 'select', repository, ...ref, mode: 'serial' });
  result = selected;
  assert.deepEqual(await select(), selected);
  assert.deepEqual(calls, ['open', 'select', 'operation_status']);
  for (result of [opened, { ...selected, workbenchSessionId: 'home:' + crypto.randomUUID() },
    { ...selected, sessionBinding: null }, { workbenchSessionId: selected.workbenchSessionId }]) {
    await assert.rejects(select(), CompletedWithoutResultError);
  }
  result = null;
  assert.equal(await conversationApi.workbenchSession({ operation: 'abandon', leaseIds: [leaseId] }), null);
});

test('generated policies share read safety, timeouts and history invalidation without operation coercion', () => {
  assert.deepEqual(requestPolicy('save_config'), { identity: 'connectionToken', bounded: true, mutatesSnapshot: true });
  assert.deepEqual(requestPolicy('control'), { identity: 'connectionToken', bounded: false, mutatesSnapshot: true });
  assert.deepEqual(requestPolicy('ambient_hook_draft'), { identity: 'connectionToken', bounded: true, mutatesSnapshot: false });
  for (const operation of ['withdraw', 'recover_stopped', 'send_queued']) {
    assert.equal(requestPolicy('composer_command', { operation }).mutatesSnapshot, true);
  }
  assert.deepEqual(requestPolicy('composer_command', { operation: 'poll' }),
    { identity: 'read', bounded: true, mutatesSnapshot: false });
  assert.deepEqual(requestPolicy('composer_command', { operation: 'execute' }),
    { identity: 'connectionToken', bounded: false, mutatesSnapshot: false });
  assert.throws(() => requestPolicy('composer_command'), /Invalid operation/);
  for (const operation of ['constructor', '__proto__', ['poll'], null, '', undefined]) {
    assert.throws(() => requestPolicy('composer_command', { operation }), /Invalid operation/);
    assert.throws(() => requestPolicy('snapshot', { operation }), /Invalid operation/);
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
  assert.equal(responseError({ error: 'Run not found' }, 404, 'http').code, 'INVALID_REQUEST');
});

test('an untyped gateway failure is not a refusal or permission to repeat a write', async t => {
  await identifyBackend();
  const calls: string[] = [];
  let status: number;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url.split('/').at(-1)!);
    return Response.json({ error: 'Run not found' }, { status });
  });
  for (status of [408, 502, 503]) {
    await assert.rejects(conversationApi.control('pause', { runId: 'owner' }), hasUnknownOutcome);
    assert.deepEqual(calls.splice(0), ['control']);
  }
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

test('composer event reads acknowledge only delivered batches and retry a lost final reply', async t => {
  resetApiBaseForTest();
  t.after(resetApiBaseForTest);
  const cursors: number[] = [], seen: string[] = [];
  const address = { runId: 'run', node: 'task', executionId: 'writer', instance: 'rpc', commandId: crypto.randomUUID() };
  const release = Promise.withResolvers<void>();
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    assert.equal(body.commandId, address.commandId);
    assert.equal(body.operation, 'poll');
    cursors.push(body.cursor);
    if (cursors.length === 1 || cursors.length === 3) throw new TypeError('lost response');
    return response([{ type: 'extension_ui_request', id: String(body.cursor), method: 'input' }]);
  });
  const reader = conversationApi.composerEvents(address, async batch => {
    seen.push(batch[0].id);
    await release.promise;
  });
  await assert.rejects(reader.poll());
  const delivered = reader.poll();
  assert.equal(delivered, reader.poll());
  const final = reader.finish();
  release.resolve();
  await final;
  assert.deepEqual(cursors, [0, 0, 1, 1]);
  assert.deepEqual(seen, ['0', '1']);
});

test('queue HTTP identities and JSON selectors stay bound to the exact owner, operation and message', async t => {
  resetApiBaseForTest();
  const instance = '11111111-1111-4111-8111-111111111111';
  const requestId = '11111111-1111-4111-8111-111111111112';
  const worker = { runId: 'run', node: 'merger', executionId: 'worker' };
  const operations: string[] = [];
  let wrongOwner = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/snapshot')) return response(wireSnapshot(''), { 'x-pi-n-instance': instance });
    const body = JSON.parse(String(init.body));
    const { runId, operation, node, executionId, planningId } = body;
    assert.equal(body.requestId, requestId);
    assert.equal(body.detail, 'metadata');
    assert.equal(typeof executionId === 'string', typeof node === 'string');
    assert.notEqual(typeof executionId, typeof planningId);
    const token = new Headers(init.headers).get('X-Pi-N-Operation');
    if (operation === 'send_queued') {
      assert.ok(token && token.startsWith(instance + ':'));
      operations.push(token);
    } else {
      assert.equal(token, null);
      operations.push(JSON.stringify([operation, requestId, runId, node, executionId, planningId, body.queuedMessageId]));
    }
    const snapshot = { ...wireSnapshot(runId), executions: executionId ? [wireExecution(executionId, node)] : [] };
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
    await conversationApi.withdrawMessages(worker, requestId, { id: 'one', action: 'send' });
    assert.equal(operations[6], operations.at(-1));
    wrongOwner = true;
    await assert.rejects(conversationApi.withdrawMessages(worker, requestId));
    await assert.rejects(conversationApi.withdrawMessages({ runId: worker.runId, planningId: 'new' }, requestId));
  } finally { resetApiBaseForTest(); }
});

function graphCommandView(action = '') {
  const publication = action === 'retry_publication';
  const observed = runFixture('owner', 9, publication ? { allow: ['retryPublication'] } : {
    approvalSequence: 4, allow: ['approve', 'reject', 'pause', 'resume', 'editGraph', 'addManualNode'],
  });
  const task = { status: 'paused' as const, canResume: true, revision: 1, head: null, instruction: '', error: null };
  return {
    ...wireSnapshot('owner', 9), ...observed, planType: 'graph' as const,
    phase: publication ? 'publication_failed' as const : 'awaiting_approval' as const,
    nodes: { node: task, worker: task, ' worker ': task },
    events: [{ type: 'created', timestamp: 1, sequence: 4 }, { type: 'renamed', timestamp: 2, sequence: 6 },
      { type: 'renamed', timestamp: 3, sequence: 9 }],
  };
}

test('generated Run phases validate full snapshots and deltas and reject unknown runtime states', () => {
  const base = validateSnapshot(wireSnapshot('phases'));
  const delta: SnapshotDelta = { baseVersion: 'one', version: 'two', set: {}, removed: [], afterSequence: 0, events: [] };
  for (const phase of RUN_PHASES) {
    assert.ok(isRunPhase(phase));
    const facts = { activityFacts: { ...base.activityFacts, publishing: phase === 'merging' || phase === 'publishing' } };
    assert.equal(validateSnapshot({ ...base, phase, ...facts }).phase, phase);
    assert.equal(applySnapshotDelta(base, 'one', 'two', { ...delta, set: { phase, ...facts, eventCursor: 2, capabilities: runCapabilitiesFixture('phases', 2) } }).phase, phase);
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
  const denied = { ...base, eventCursor: version, capabilities,
    nodes: { ...base.nodes, worker: { ...base.nodes.worker, canResume: false } } };
  const capture = (state: typeof denied) => captureGraphCommands(state, 'graph', 'worker', 1, '/bound');
  const all = { ...capabilities, approve: allow, reject: allow, pause: allow, resume: allow, retryPublication: allow };
  const enabled = { ...denied, capabilities: all, nodes: base.nodes };
  for (const action of ['approve', 'reject', 'resume', 'resume_node', 'retry_publication', 'pause'] as const) {
    const select = (state: typeof denied) => action === 'approve' ? capture(state).review
      : action === 'resume_node' ? captureNodeRecovery(state, 'worker', 1, '/bound') : capture(state).prepare(action);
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
  assert.deepEqual(directStopTarget(directSnapshot('owner', version)), { directStartIndex: 0, directStartSequence: version });
  assert.equal(conversationCursor({ ...enabled, runId: 'replacement' }, null).recoverySequence, undefined);
  assert.equal(captureGraphCommands(directSnapshot('owner'), 'serial', '', 1, '/').review, undefined);
});

test('Run capability validation rejects stale, foreign, malformed and removed permissions without losing output-only deltas', () => {
  const base = { ...wireSnapshot('owner', 12), phase: 'awaiting_approval' as const, approvalSequence: 4,
    events: [{ type: 'created', sequence: 4, timestamp: 1 }, { type: 'renamed', sequence: 9, timestamp: 2 }] };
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
  const run = { ...base, activityFacts: { ...base.activityFacts, executionRunning: true },
    executions: [{ ...wireExecution('active'), status: 'running', outputBytes: 0, completedAt: null }] };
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
    if (action !== 'retry_publication') {
      view.events[1]!.type = 'draft_edited';
      view.approvalSequence = 6;
    }
    const displayed = captureGraphCommands(view, 'graph', '', 1, '/displayed');
    const command = action === 'approve' ? reviewed : action === 'resume_node'
      ? captureNodeRecovery(view, node, 1, '/displayed') : displayed.prepare(action, node);
    // Even an outgoing control's delayed callback cannot silently upgrade its decision.
    view.events[0]!.sequence = 10;
    view.runId = 'changed';
    view.approvalSequence = 11;
    assert.equal(displayed.prepare('resume'), undefined);
    assert.ok(command);
    assert.equal(command.startsWork, startsWork);
    assert.equal(command.repository, requiresRepository ? action === 'approve' ? '/review' : '/displayed' : undefined);
    const sent: unknown[] = [];
    await command.send(createRunControl(async body => { sent.push(body); return emptySnapshot; }));
    assert.deepEqual(sent, [{ action, runId: 'owner', ...expected }]);
  }
});

test('Graph controls cannot substitute a different Run, a missing review or an unspecified node', async () => {
  const view = directSnapshot('owner', 9);
  const display = captureGraphCommands(view, 'serial', '', 1, '/direct');
  assert.equal(display.review, undefined);
  assert.equal(captureGraphCommands(view, 'graph', '', 1, '/').review, undefined);
  assert.equal(display.prepare('resolve'), undefined);
  assert.equal(captureNodeRecovery(view, '', 1, '/direct'), undefined);
  assert.equal(captureGraphCommands({ ...view, runId: '' }, 'graph', '', 1, '/').prepare('resume'), undefined);
  assert.equal('direct' in display, false);
  assert.equal(display.prepare('reject'), undefined);
  assert.equal(captureGraphCommands(graphCommandView(), 'serial', '', 1, '/').review, undefined);
  const forged = { ...view, ...runFixture('owner', 9, { allow: ['approve', 'reject'], approvalSequence: 9 }) };
  for (const mode of ['graph', 'serial'] as const) {
    assert.equal(captureGraphCommands(forged, mode, '', 1, '/').review, undefined);
    assert.equal(captureGraphCommands(forged, mode, '', 1, '/').prepare('reject'), undefined);
  }
});

function commandFixture(action = '') {
  const view = graphCommandView(action);
  const decisions = captureGraphCommands(view, 'graph', 'node', 1, '/bound');
  const foregroundGeneration = { current: 1 }, runNavigation = { pendingId: null as string | null };
  const events: string[] = [], bodies: unknown[] = [], tokens = new Set<symbol>();
  const state = { deleted: false, response: 'owner', preflight: () => {} };
  const snapshots = {
    getView: () => view, latest: () => view, capture: () => 0, push() {}, isDeleted: () => state.deleted, selectLatest: () => null,
    commit(snapshot: { runId: string }) {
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
  const ports: RunCommandPorts & { recoverStopped(snapshot: WireSnapshot): void } = {
    foregroundGeneration, runNavigation, snapshots, publishRunReceipt,
    async run(work) { events.push('run'); return work(); },
    async requireRepository(repository) { events.push(repository); state.preflight(); },
    control: createRunControl(async body => { bodies.push(body); return wireSnapshot(state.response, 10); }),
    recoverStopped() { events.push('recover'); },
  };
  const graph = createGraphExecutor(ports);
  const node = createNodeExecutor(ports);
  const executor = { execute: async (command: GraphCommand | NodeRecovery) =>
    (await (command.action === 'resume_node' ? node.execute(command) : graph.execute(command))).status };
  return { executor, decisions, foregroundGeneration, runNavigation, view, state, events, bodies, tokens };
}

test('Graph dispatch rejects stale and revoked views at capture and before a pending write', async () => {
  for (const capabilities of [runCapabilitiesFixture('foreign', 9), runCapabilitiesFixture('owner', 8), undefined]) {
    const fx = commandFixture();
    // Local revocation sets an own property to undefined. Deleting the
    // field is a different case (a malformed wire response).
    const revoke = (view: typeof fx.view) => {
      assert.ok(Reflect.set(view, 'capabilities', capabilities));
      assert.ok(Object.hasOwn(view, 'capabilities'));
    };
    const stale = { ...fx.view };
    revoke(stale);
    const click = captureGraphCommands(stale, 'graph', 'worker', 1, '/bound');
    assert.equal(click.review, undefined);
    assert.equal(captureGraphCommands({ ...directSnapshot('owner', 9), capabilities: stale.capabilities }, 'serial', '', 1, '/bound').review, undefined);
    for (const action of ['reject', 'pause', 'resume', 'resume_node', 'retry_publication', 'resolve'] as const) {
      assert.equal(action === 'resume_node' ? captureNodeRecovery(stale, 'worker', 1, '/bound')
        : click.prepare(action), undefined);
    }
    for (const action of ['save_graph', 'create_graph', 'add_manual_node', 'update_unstarted_node_task'] as const) {
      assert.equal(await fx.executor.execute({ action, owner: click.owner, send: async () => assert.fail() }), 'skipped');
    }
    fx.state.preflight = () => revoke(fx.view);
    assert.equal(await fx.executor.execute(fx.decisions.review!), 'skipped');
    assert.deepEqual(fx.bodies, []);
  }
  const home = commandFixture();
  home.view.runId = '';
  home.view.capabilities = runCapabilitiesFixture('', 9);
  const { owner } = captureGraphCommands(home.view, 'graph', '', 1, '/bound');
  assert.equal(await home.executor.execute({ owner, action: 'create_graph',
    send: async () => wireSnapshot('new') }), 'accepted');
});

test('Graph dispatch blocks publication retries on a new denial when a writer starts during preflight', async () => {
  const fx = commandFixture('retry_publication');
  const retry = fx.decisions.prepare('retry_publication');
  assert.ok(retry);
  fx.state.preflight = () => {
    fx.view.resultExecution = { status: 'running' };
    Object.assign(fx.view, runFixture('owner', 10, { activity: ['resultRunning'], active: true, live: true }));
  };
  assert.equal(await fx.executor.execute(retry), 'skipped');
  assert.deepEqual(fx.bodies, []);
  assert.equal(fx.decisions.prepare('retry_publication'), undefined);
  fx.view.capabilities = runCapabilitiesFixture('wrong-owner', 9, { retryPublication: { allowed: true } });
  assert.equal(fx.decisions.prepare('retry_publication'), undefined);
});

test('Graph dispatch never uses a permission revoked while checking the repository', async () => {
  for (const action of ['approve', 'resume', 'retry_publication', 'resume_node'] as const) {
    const fx = commandFixture(action);
    const command = action === 'approve' ? fx.decisions.review! : action === 'resume_node'
      ? captureNodeRecovery(fx.view, 'node', 1, '/bound')! : fx.decisions.prepare(action)!;
    fx.state.preflight = () => { fx.view.capabilities = runCapabilitiesFixture('owner', 12); };
    assert.equal(await fx.executor.execute(command), 'skipped', action);
    assert.deepEqual(fx.bodies, []);
    assert.equal(fx.tokens.size, 0);
  }
  const projected = commandFixture();
  projected.view.eventCursor = 13;
  projected.view.capabilities = runCapabilitiesFixture('owner', 13, { resume: { allowed: true } });
  const captured = captureGraphCommands(projected.view, 'graph', '', 1, '/bound').prepare('resume')!;
  projected.state.preflight = () => { assert.ok(Reflect.deleteProperty(projected.view, 'capabilities')); };
  assert.equal(await projected.executor.execute(captured), 'skipped');
  assert.deepEqual(projected.bodies, []);
  for (const action of ['save_graph', 'create_graph', 'add_manual_node'] as const) {
    const fx = commandFixture();
    fx.view.capabilities = runCapabilitiesFixture('owner', 10);
    assert.equal(await fx.executor.execute({ action, owner: fx.decisions.owner, send: async () => assert.fail() }), 'skipped');
  }
});

test('Graph dispatch rechecks the original owner before and after preflight across all controls', async () => {
  for (const action of ['approve', 'pause', 'resume', 'resume_node', 'reject', 'retry_publication', 'resolve'] as const) {
    for (const change of ['pending', 'reopened', 'removed', 'different'] as const) {
      for (const when of ['before', 'during'] as const) {
        const fx = commandFixture(action);
        const command = action === 'approve' ? fx.decisions.review : action === 'resume_node'
          ? captureNodeRecovery(fx.view, 'node', 1, '/bound') : fx.decisions.prepare(action);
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

test('Direct navigation cannot acquire an approval on a detached or reopened Run', () => {
  for (const generation of [1, 2]) {
    const direct = directSnapshot('owner', 7);
    for (const mode of ['serial', 'graph'] as const) {
      const display = captureGraphCommands(direct, mode, 'task', generation, '/bound');
      assert.equal(display.review, undefined);
      assert.equal('direct' in display, false);
      assert.equal(display.prepare('reject'), undefined);
      assert.deepEqual(directStopTarget(direct), { directStartIndex: 0, directStartSequence: 7 });
    }
  }
});

test('Graph dispatch preserves the clicked cursor and only publishes matching write targets', async () => {
  const fx = commandFixture();
  fx.state.preflight = () => { fx.view.events[0]!.sequence++; };
  fx.view.approvalSequence = 6;
  assert.equal(await fx.executor.execute(captureNodeRecovery(fx.view, 'node', 1, '/bound')!), 'accepted');
  assert.deepEqual(fx.bodies, [{ action: 'resume_node', node: 'node', runId: 'owner', recoverySequence: 9 }]);
  assert.deepEqual(fx.events, ['run', '/bound', 'apply:owner:1']);
  assert.equal(fx.tokens.size, 0);
  for (const action of ['save_graph', 'add_manual_node', 'update_unstarted_node_task', 'pause', 'resume'] as const) {
    const check = commandFixture();
    check.state.response = 'different';
    const command: GraphCommand = action === 'pause' || action === 'resume' ? check.decisions.prepare(action)!
      : { action, node: 'node', owner: check.decisions.owner, send: async () => wireSnapshot('different') };
    await assert.rejects(check.executor.execute(command));
    assert.deepEqual(check.events, action === 'resume' ? ['run', '/bound'] : ['run']);
    assert.equal(check.tokens.size, 0);
    check.runNavigation.pendingId = 'other';
    assert.equal(await check.executor.execute(command), 'skipped');
  }
  assert.equal(await fx.executor.execute({ owner: fx.decisions.owner, action: 'create_graph',
    send: async () => wireSnapshot('new') }), 'accepted');
  assert.equal(fx.events.at(-1), 'apply:new:1');
});

test('Direct Stop accepts only the projected command fields and the observed dispatch cursor', () => {
  const view = directSnapshot('owner', 7);
  const graph = wireSnapshot('owner', 7);
  for (const directStop of [
    null, {}, { executionId: ' ' }, { executionId: 'writer', runId: 'other' },
    { executionId: 'absent' }, { directStartIndex: 1, directStartSequence: 7 },
    { executionId: 'writer', directStartIndex: 0, directStartSequence: 7 },
    { directStartIndex: -1, directStartSequence: 7 }, { directStartIndex: 0 },
    { directStartIndex: 0, directStartSequence: 6 }, { directStartIndex: 0, directStartSequence: 0 },
  ]) {
    assert.throws(() => validateSnapshot({ ...view, workbench: { ...view.workbench, directStop } }), /Direct Stop/);
  }
  assert.throws(() => validateSnapshot({ ...graph, workbench: { ...graph.workbench,
    directStop: { executionId: 'writer' } } }), /Direct Stop/);
  const writer = { ...wireExecution('current', 'task'), status: 'running', completedAt: null };
  const live = {
    ...view, executions: [wireExecution('prior', 'task'), writer],
    nodes: { task: { ...view.nodes.task, status: 'running', pendingWork: undefined } },
    activityFacts: { ...view.activityFacts, nodeRunning: true, executionRunning: true },
    workbench: { ...view.workbench, directStop: { executionId: writer.id } },
  };
  assert.deepEqual(directStopTarget(validateSnapshot(live)), { executionId: writer.id });
  assert.throws(() => validateSnapshot({ ...live, workbench: { ...view.workbench,
    directStop: { executionId: 'prior' } } }), /Direct Stop/);
  const unavailable = validateSnapshot({ ...view, workbench: { ...view.workbench, directStop: undefined } });
  assert.equal(directStopTarget(unavailable), undefined);
  // A host liveness check can change recovery, but cannot create a Stop
  // target at the same journal cursor.
  assert.throws(() => applySnapshotDelta(unavailable, 'a', 'b', {
    baseVersion: 'a', version: 'b', set: { workbench: view.workbench },
    removed: [], afterSequence: 1, events: [],
  }), /Inconsistent snapshot at same cursor/);
});

test('Direct opening, retry and replacement snapshots never grant approval via a delta', () => {
  for (const cursor of [1, 7, 25, 26, 27]) {
    const current = validateSnapshot(directSnapshot('owner', cursor));
    assert.equal(current.approved, undefined);
    assert.equal(current.approvalSequence, undefined);
    assert.equal(current.workbench.directRecovery?.recoverySequence, cursor);
    assert.deepEqual(current.events.map(event => event.type), ['direct_opened']);
    const disguised = { ...wireSnapshot('owner', cursor), events: current.events };
    assert.throws(() => validateSnapshot(disguised), /prefix/);
    assert.equal(currentDecision(disguised), false);
    const delta: SnapshotDelta = { baseVersion: 'a', version: 'b', set: {}, removed: [], afterSequence: 1, events: [] };
    for (const set of [{ approved: false }, { approved: true }, { approvalSequence: 1 },
      { phase: 'awaiting_approval' }, { planningId: 'phantom' }]) {
      assert.throws(() => validateSnapshot({ ...current, ...set }));
      assert.throws(() => applySnapshotDelta(current, 'a', 'b', { ...delta, set }));
    }
    for (const type of ['planning_started', 'routed', 'created', 'approved']) {
      assert.throws(() => validateSnapshot({ ...current, events: [{ type, sequence: 1, timestamp: 1 }] }));
    }
  }
});

test('Planner steer controls keep the exact attempt and UUID in the JSON and operation key, including old receipt replay', async t => {
  resetApiBaseForTest();
  const runId = 'run', requestId = '55555555-5555-4555-8555-555555555555';
  const fields = { runId, planningId: 'A', requestId, instruction: 'same' };
  const operations: string[] = [];
  const controls: unknown[] = [];
  const replay = { ...wireSnapshot(runId, 2), planningId: 'B', events: [
    { type: 'planner_steer_submitted', sequence: 1, timestamp: 1, planning_id: 'A', request_id: requestId, instruction: 'same', receipt_in_metadata: true },
    { type: 'planner_steer_status', sequence: 2, timestamp: 2, planning_id: 'A', request_id: requestId, status: 'queued' },
  ] };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith('/snapshot')) return body.runId
      ? response(replay) : response(wireSnapshot(''), { 'x-pi-n-instance': '44444444-4444-4444-8444-444444444444' });
    assert.ok(url.endsWith('/control'));
    controls.push(body);
    const token = new Headers(init.headers).get('X-Pi-N-Operation');
    assert.ok(token);
    operations.push(token);
    if (body.action === 'steer') return response(wireSnapshot(runId));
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
    if (url.endsWith('/snapshot')) return response(wireSnapshot(''), { 'x-pi-n-instance': epoch });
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
    if (command === 'snapshot') return response(wireSnapshot(''), { 'x-pi-n-instance': instance });
    if (command === 'control') {
      operationId = new Headers(init?.headers).get('X-Pi-N-Operation')!;
      throw new TypeError('response lost after commit');
    }
    assert.equal(command, 'operation_status');
    assert.equal(JSON.parse(String(init?.body)).operationId, operationId);
    return response({ operationId, state: 'completed', response: { status: 200, body: { result: { accepted: true } } } });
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
    if (command === 'operation_status') return response({ operationId: JSON.parse(String(init?.body)).operationId, state: 'completed', response: {
      status: 200, body: { result: { ...wireSnapshot(runId), phase: 'paused' } },
    } });
    if (calls.length > 1) {
      assert.equal(command, 'snapshot');
      assert.equal(JSON.parse(String(init?.body)).runId, runId);
      return response({ ...wireSnapshot(runId, 2), phase: 'completed' });
    }
    return response(wireSnapshot(''), { 'x-pi-n-instance': '33333333-3333-4333-8333-333333333333' });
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
  const unrelated = { ...wireSnapshot('unrelated') };
  const bootstrap = { config: newer, hideCompileMode: true, snapshot: unrelated, dataPath: '/data', conversations: [], runs: [] };
  const fresh = { ...wireSnapshot('original', 2), originalGoal: 'Refreshed' };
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
      const saved = { config: sent, hideCompileMode: false, snapshot: target === null ? null : wireSnapshot(target),
        dataPath: '/data', runs: [] };
      return response({ operationId: body.operationId, state: 'completed', ...(compact
        ? { response: null, outcome: { status: 200, runId: target || null, projection: 'bootstrap' } }
        : { response: { status: 200, body: { result: saved } } }) });
    }
    assert.equal(new Headers(init.headers).has('X-Pi-N-Operation'), false);
    if (command === 'bootstrap') return response(bootstrap, { 'x-pi-n-instance': epoch });
    if (command === 'get_settings') return response({ config: bootstrap.config, hideCompileMode: true, snapshot: null, dataPath: '/data' });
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
        assert.deepEqual(result.snapshot, target ? fresh : null);
        assert.deepEqual(calls.splice(0), ['save_config', 'operation_status', 'get_settings', ...(target ? ['snapshot'] : [])]);
        assert.equal(sent.model, 'test/first');
      }
      bootstrap.config = { ...newer, maxFeedback: -1 };
      await assert.rejects(settingsApi.saveConfig(sent), CompletedWithoutResultError);
      assert.deepEqual(calls.splice(0), ['save_config', 'operation_status', 'get_settings']);
      bootstrap.config = newer;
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
    if (command === 'bootstrap') return response({ config: defaultConfig, snapshot: wireSnapshot(''), conversations: [] },
      { 'x-pi-n-instance': '33333333-3333-4333-8333-333333333333' });
    if (command === 'operation_status') return response({ operationId: body.operationId, state: 'completed', ...(compact
      ? { response: null, outcome: { status: 200, runId: target || null, projection: target ? 'snapshot' : null } }
      : { response: { status: 200, body: { result: wireSnapshot(target) } } }) });
    if (command === 'snapshot') {
      assert.equal(body.runId, 'fork');
      return response({ ...wireSnapshot('fork', 2), originalGoal: 'Latest fork' });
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
      else assert.deepEqual(await retentionApi.resetWorkspace(), wireSnapshot(''));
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
      return response({ ...wireSnapshot(runId), phase: 'paused' }, { 'x-pi-n-instance': '33333333-3333-4333-8333-333333333333' });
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

test('a receipt cannot authorize a projection outside the admitted contract', async context => {
  resetApiBaseForTest();
  const calls: string[] = [];
  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const name = url.split('/').at(-1)!;
    calls.push(name);
    if (name === 'operation_epoch') return response(null, { 'x-pi-n-instance': '33333333-3333-4333-8333-333333333333' });
    if (name === 'operation_status') return response({
      operationId: JSON.parse(String(init.body)).operationId, state: 'completed', response: null,
      outcome: { status: 200, runId: 'other', projection: 'snapshot' },
    });
    throw new TypeError('reply lost');
  });
  let recovered = 0;
  try {
    for (const [command, body] of [
      ['extension_command', { operation: 'execute' }],
      ['composer_command', { operation: 'send_queued' }],
      ['save_config', {}],
    ] as const) {
      await assert.rejects(jsonRequest(command, body, {
        recoverProjection: async () => { recovered++; return null; },
      }), CompletedWithoutResultError);
    }
    assert.equal(recovered, 0);
    assert.deepEqual(calls, ['operation_epoch', 'extension_command', 'operation_status',
      'composer_command', 'operation_status', 'save_config', 'operation_status']);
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
        : { response: { status: 200, body: { result: wireSnapshot(runId) } } }) });
    }
    assert.equal(command, 'snapshot');
    if (calls.length === 1) return response(wireSnapshot(''), { 'x-pi-n-instance': '33333333-3333-4333-8333-333333333333' });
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
    const launch = mode === 'serial' ? 'start_direct' : 'plan_goal_stream';
    context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const cmd = url.split('/').at(-1)!;
      calls.push(cmd);
      if (calls.length === 1) return response(wireSnapshot(''), { 'x-pi-n-instance': 'eeeeeeee-3333-4333-8333-333333333333' });
      if (cmd === launch) {
        operationId = new Headers(init.headers).get('X-Pi-N-Operation');
        signal = init.signal!;
        if (failure === 'lost') throw new TypeError('disconnected');
        return new Promise<Response>(() => {}); // ignores abort
      }
      if (cmd === 'operation_status') {
        assert.ok(operationId);
        assert.equal(JSON.parse(String(init.body)).operationId, operationId);
        return response(++checks === 1 ? { operationId, state: 'pending', response: null,
          ...(mode === 'graph' && failure === 'lost' && { pendingRunId: runId, pendingPlanningId: 'turn' }) } : {
          operationId, state: 'completed', response: null,
          outcome: mode === 'serial' ? { status: 200, runId, planningId: null, projection: 'snapshot' } :
            { status: 200, runId, planningId: 'turn', projection: 'planner' },
        });
      }
      assert.equal(JSON.parse(String(init.body)).runId, runId);
      assert.equal(checks, 2, 'do not read a latest Run snapshot to guess the pending attempt');
      return response(mode === 'serial' ? directSnapshot(runId, 2) : { ...wireSnapshot(runId, 2), phase: 'completed' });
    });
    try {
      await runQueries.snapshot();
      const work = mode === 'serial' ? conversationApi.startDirect({ goal: 'hello', config: directConfig(defaultConfig) }) :
        plannerApi.planGoalStream({ goal: 'hello', config: {} as never, mode }, event => events.push(event.type));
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
      assert.deepEqual(events, mode === 'serial' ? [] : [...(failure === 'lost' ? ['run_started'] : []), ...(followsPlanner ? ['planning_recovery'] : []), 'complete']);
      assert.deepEqual(calls, ['snapshot', launch, 'operation_status', 'operation_status', 'snapshot']);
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
  ['live Run', plannerFrame('complete', { snapshot: { ...wireSnapshot('other') } })],
  ['live envelope', plannerFrame('complete', { runId: 'other', snapshot: { ...wireSnapshot(admitted.runId), ...admitted } })],
  ['live attempt', plannerFrame('complete', { snapshot: { ...wireSnapshot(foreign.runId, 2), ...foreign } })],
  ['unwrapped live result', plannerFrame('complete', { ...wireSnapshot(admitted.runId, 2), ...admitted })],
  ['mixed live result', plannerFrame('complete', { snapshot: { ...wireSnapshot(admitted.runId), ...admitted }, error: 'conflict' })],
  ['live summary', plannerFrame('complete', { snapshot: { ...wireSnapshot(admitted.runId), ...admitted, planning: foreign } })],
  ['live envelope summary', plannerFrame('complete', { summary: foreign, snapshot: { ...wireSnapshot(admitted.runId), ...admitted } })],
  ['live failure Run', plannerFrame('error', { ...failed, runId: 'other' })],
  ['live failure summary', plannerFrame('error', { ...failed, summary: foreign })],
  ['live failure attempt', plannerFrame('error', { ...failed, planningId: 'B', summary: foreign })],
  ['pending attempt', '', { state: 'pending', pendingRunId: admitted.runId, pendingPlanningId: 'B' }],
  ['unpaired pending attempt', '', { state: 'pending', pendingPlanningId: 'B' }],
  ['full Run', '', { response: { status: 200, body: { result: { snapshot: { ...wireSnapshot('other') } } } } }],
  ['full attempt', '', { response: { status: 200, body: { result: { snapshot: { ...wireSnapshot(foreign.runId, 2), ...foreign } } } } }],
  ['full envelope', '', { response: { status: 200, body: { ...foreign, result: { snapshot: { ...wireSnapshot(admitted.runId), ...admitted } } } } }],
  ['full nested Run', '', { response: { status: 200, body: { result: {
    snapshot: { ...wireSnapshot(admitted.runId), ...admitted, planning: { ...admitted, runId: 'other' } },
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
    return response({ ...wireSnapshot(foreign.runId, 2), ...foreign }, { 'x-pi-n-instance': '99999999-9999-4999-8999-999999999999' });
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
  await identifyBackend();
  const calls: string[] = [], events: PlanStreamEvent[] = [];
  let result: unknown = { snapshot: { ...wireSnapshot(admitted.runId), ...admitted } }, status = 200;
  let planning = foreign;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url.split('/').at(-1)!);
    if (url.endsWith('/snapshot')) return response({ ...wireSnapshot(foreign.runId, 2), ...foreign, planning: { ...planning, roles: {}, totalPlanningDuration: 0, modelDuration: 0 } });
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
  result = { summary: foreign, snapshot: { ...wireSnapshot(admitted.runId), ...admitted } };
  await assert.rejects(send(), CompletedWithoutResultError);
  status = 409;
  result = { ...failed, runId: 'other' };
  await assert.rejects(send(), /Invalid planning receipt Run/);
  assert.deepEqual(events, []);
  assert.deepEqual(calls, [...Array(3).fill(['plan_goal_stream', 'snapshot']).flat(), 'plan_goal_stream', 'plan_goal_stream']);
});

test('Planner checks the revision even when the first SSE frame is terminal', async t => {
  await identifyBackend();
  const events: PlanStreamEvent[] = [];
  let wire = '';
  t.mock.method(globalThis, 'fetch', async () => new Response(wire));
  for (wire of [started, plannerFrame('complete', { snapshot: { ...wireSnapshot(admitted.runId), ...admitted } }), plannerFrame('error', failed)]) {
    await assert.rejects(plannerApi.planGoalStream({ goal: 'goal', config: {} as never, mode: 'graph', revisionRunId: 'other' }, event => events.push(event)), error => error instanceof Error && !(error instanceof ApiRequestError));
    assert.deepEqual(events, []);
  }
});

test('a terminal SSE projection cannot confirm an empty Run even without a preceding start', async t => {
  await identifyBackend();
  const events: PlanStreamEvent[] = [];
  t.mock.method(globalThis, 'fetch', async () => new Response(plannerFrame('complete', wireSnapshot(''))));
  await assert.rejects(plannerApi.planGoalStream({ goal: 'goal', config: {} as never }, event => events.push(event)), CompletedWithoutResultError);
  assert.deepEqual(events, []);
});

test('a matching terminal SSE failure keeps its diagnostic and summary; Direct never takes a Planner log', async t => {
  await identifyBackend();
  const events: PlanStreamEvent[] = [];
  const errorInfo = { code: 'CONFLICT', status: 409, message: failed.error, requestId: 'original' };
  let wire = started + plannerFrame('error', { ...failed, errorInfo });
  t.mock.method(globalThis, 'fetch', async () => new Response(wire));
  const send = (mode: 'graph') => plannerApi.planGoalStream({ goal: 'goal', config: {} as never, mode }, event => events.push(event));
  await assert.rejects(send('graph'), error => {
    assert.ok(error instanceof ApiRequestError && error.status === 409 && error.requestId === 'original');
    assert.deepEqual('summary' in error && error.summary, admitted);
    return true;
  });
  assert.deepEqual(events.splice(0), [{ type: 'run_started', ...admitted }, { type: 'error', ...failed }]);
  wire = started + plannerFrame('complete', { snapshot: { ...directSnapshot(admitted.runId), ...admitted } });
  await assert.rejects(send('graph'));
  assert.equal(events.some(event => event.type === 'complete'), false);
});

for (const exit of ['abort', 'throw'] as const) test(`Planner ${exit} during dispatch discards buffered frames and releases the reader once`, async t => {
  resetApiBaseForTest();
  const controller = new AbortController(), reason = new Error('owner left');
  const calls: string[] = [], events: string[] = [];
  let cancellations = 0;
  const body = new ReadableStream({
    start(stream) {
      stream.enqueue(new TextEncoder().encode(started + plannerFrame('planner', { raw: 'late' }) +
        plannerFrame('complete', { snapshot: { ...wireSnapshot(admitted.runId), ...admitted } })));
    },
    cancel() { cancellations++; },
  });
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url.split('/').at(-1)!);
    if (url.endsWith('/plan_goal_stream')) return new Response(body);
    return response(wireSnapshot(''), { 'x-pi-n-instance': '99999999-9999-4999-8999-999999999999' });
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
    if (cmd === 'snapshot') return response({ ...wireSnapshot(runId, 2), planningId: pending ? 'failed-source' : 'later' },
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
      response: { status: 200, body: { result: { snapshot: { ...wireSnapshot(runId), planning: { runId, planningId, roles: {}, totalPlanningDuration: 0, modelDuration: 0 } } } } } });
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
    if (!url.endsWith('/plan_goal_stream')) return response(wireSnapshot(''), { 'x-pi-n-instance': '99999999-9999-4999-8999-999999999999' });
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
    delayed.resolve({ result: { snapshot: { ...wireSnapshot(admitted.runId), ...admitted } } });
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
    if (calls.length === 1) return response(wireSnapshot(''), { 'x-pi-n-instance': '99999999-9999-4999-8999-999999999999' });
    if (url.endsWith('/plan_goal_stream')) return new Response(started);
    if (url.endsWith('/operation_status')) return response({ state: 'completed', operationId: JSON.parse(String(init.body)).operationId,
      response: { status: 200, body: { result: { snapshot: { ...wireSnapshot(admitted.runId), ...admitted } } } } });
    refreshing.resolve();
    return projection.promise; // Ignore cancellation and finish later.
  });
  try {
    await runQueries.snapshot();
    const work = plannerApi.planGoalStream({ goal: 'goal', config: {} as never, mode: 'graph' }, event => events.push(event), controller.signal);
    await refreshing.promise;
    controller.abort(new Error('left'));
    await assert.rejects(work, error => error === controller.signal.reason);
    projection.resolve(response({ ...wireSnapshot(foreign.runId, 2), ...foreign }));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, [{ type: 'run_started', ...admitted }]);
    assert.deepEqual(calls, ['snapshot', 'plan_goal_stream', 'operation_status', 'snapshot']);
  } finally { resetApiBaseForTest(); }
});

test('a lost stream confirms admission exactly once before the receipt projection can be cancelled', async t => {
  resetApiBaseForTest();
  t.after(resetApiBaseForTest);
  const reading = Promise.withResolvers<void>(), controller = new AbortController();
  let accepted = 0, posts = 0, probes = 0;
  const events: PlanStreamEvent[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/plan_goal_stream')) { posts++; throw new TypeError('lost reply after commit'); }
    if (url.endsWith('/operation_status')) {
      probes++;
      return response({ state: 'completed', operationId: JSON.parse(String(init.body)).operationId,
        outcome: { status: 200, runId: 'confirmed', planningId: 'turn', projection: 'planner' } });
    }
    assert.ok(url.endsWith('/snapshot'));
    if (!JSON.parse(String(init.body)).runId) {
      return response(wireSnapshot(''), { 'x-pi-n-instance': '55555555-5555-4555-8555-555555555555' });
    }
    reading.resolve();
    return new Promise<Response>((_, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    });
  });
  await runQueries.snapshot();
  const work = plannerApi.planGoalStream({ goal: 'first', mode: 'graph', config: {} as never },
    event => events.push(event), controller.signal, undefined, () => { accepted++; });
  await reading.promise;
  assert.equal(accepted, 1);
  controller.abort(new Error('left'));
  await assert.rejects(work, error => error === controller.signal.reason);
  assert.deepEqual([posts, probes, accepted], [1, 1, 1]);
  assert.deepEqual(events, [], 'admission is not a view projection or a live attempt');
});

test('a failed Planner receipt restores the admitted Run even if run_started never arrived', async context => {
  resetApiBaseForTest();
  const runId = 'admitted', planningId = 'attempt';
  const errorInfo = { code: 'CONFLICT', message: 'turn failed', retryable: false, requestId: 'original' };
  let receipt: Record<string, unknown>;
  let submissions = 0;
  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const command = url.split('/').at(-1);
    if (command === 'snapshot') return response(wireSnapshot(''), {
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
      await assert.rejects(send(), e => conflict(e) && planningFailureDisposition(e) === 'accepted');
      assert.deepEqual(events.splice(0), [runId, 'planning_recovery', 'error:' + planningId]);
      await assert.rejects(send('different'), /Invalid planning receipt Run/);
      assert.deepEqual(events, []);
    }
    receipt = { response: null, outcome: { status: 409, runId: null, planningId, projection: null, errorInfo } };
    await assert.rejects(send(runId), /Invalid planning receipt Run/);
    assert.deepEqual(events, [], 'a revision constraint cannot supply a missing half of the receipt');
    receipt = { response: null, outcome: { status: 409, runId: null, planningId: null, projection: null, errorInfo } };
    await assert.rejects(send(), e => conflict(e) && planningFailureDisposition(e) === 'rejected');
    assert.deepEqual(events, ['error:null'], 'a pre-admission rejection has no Run to restore');
    for (const [code, expected] of [['PLANNING_NOT_ADMITTED', 'rejected'], ['INTERNAL_ERROR', 'unknown']]) {
      receipt = { response: null, outcome: { status: 500, runId: null, planningId: null, projection: null,
        errorInfo: { ...errorInfo, code, message: 'storage failure' } } };
      await assert.rejects(send(), e => planningFailureDisposition(e) === expected);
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
        if (calls.length === 1) return response(wireSnapshot(''), {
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
          return response({ operationId, state: 'completed', response: { status: 200,
            body: { result: { snapshot: { ...wireSnapshot(runId), phase: 'paused' } } },
          } });
        }
        assert.equal(command, 'snapshot');
        assert.equal(JSON.parse(String(init?.body)).runId, runId);
        return response({ ...wireSnapshot(runId, 2), phase: 'completed' });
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
  let deleted = false, direct = false;
  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const command = url.split('/').at(-1);
    const body = JSON.parse(String(init.body));
    if (command === (direct ? 'start_direct' : 'plan_goal_stream')) throw new TypeError('lost headers');
    if (command === 'operation_status') return response({ state: 'completed', operationId: body.operationId,
      outcome: direct ? { status: 200, runId, planningId: null, projection: 'snapshot' } :
        { status: 200, runId, planningId: 'turn', projection: 'planner' } });
    assert.equal(command, 'snapshot');
    if (!body.runId) return response(wireSnapshot(''), { 'x-pi-n-instance': '55555555-5555-4555-8555-555555555555' });
    assert.equal(body.runId, runId);
    if (deleted) return Response.json({ errorInfo: { code: 'RUN_NOT_FOUND', message: 'Run not found', status: 404 } }, { status: 404 });
    throw new TypeError('read failed');
  });
  try {
    await runQueries.snapshot();
    const events: unknown[] = [];
    const send = (mode: 'graph') => plannerApi.planGoalStream({ goal: 'goal', config: {} as never, mode }, event => events.push(event));
    const confirmed = (error: unknown) => error instanceof CompletedWithoutResultError && error.cause instanceof ReadTransportError &&
      'outcomeUnknown' in error && error.outcomeUnknown === false;
    await assert.rejects(send('graph'), confirmed);
    assert.deepEqual(events.splice(0), [{ type: 'run_started', runId, planningId: 'turn' }, { type: 'planning_recovery', runId, planningId: 'turn' }]);
    direct = true;
    await assert.rejects(conversationApi.startDirect({ goal: 'goal', config: directConfig(defaultConfig) }), confirmed);
    assert.deepEqual(events.splice(0), [], 'Direct has no Planner log to replay');
    direct = false;
    deleted = true;
    await assert.rejects(send('graph'), RunNotFoundError);
    assert.deepEqual(events, []);
  } finally { resetApiBaseForTest(); }
});

test('Planner cannot complete from a malformed or mismatched operation receipt', async t => {
  resetApiBaseForTest();
  t.after(resetApiBaseForTest);
  const events: PlanStreamEvent[] = [], calls: string[] = [];
  const contradictions = [
    { operationId: 'other' }, { operationId: '' }, { operationId: undefined },
    { outcome: compact }, { pendingRunId: 'other' },
    { state: 'pending', pendingRunId: admitted.runId, pendingPlanningId: admitted.planningId },
  ];
  let invalid: typeof contradictions[number];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url.split('/').at(-1)!);
    if (url.endsWith('/snapshot')) return response({ ...wireSnapshot(admitted.runId), ...admitted },
      { 'x-pi-n-instance': '55555555-5555-4555-8555-555555555555' });
    if (url.endsWith('/plan_goal_stream')) return new Response(started);
    return response({ state: 'completed', operationId: JSON.parse(String(init.body)).operationId,
      response: { status: 200, body: { result: { snapshot: { ...wireSnapshot(admitted.runId), ...admitted } } } },
      ...invalid });
  });
  await runQueries.snapshot();
  for (invalid of contradictions) {
    await assert.rejects(plannerApi.planGoalStream({ goal: 'goal', config: {} as never }, event => events.push(event)), hasUnknownOutcome);
    assert.deepEqual(events.splice(0), [{ type: 'run_started', ...admitted }]);
  }
  assert.deepEqual(calls, ['snapshot', ...Array(contradictions.length).fill(['plan_goal_stream', 'operation_status']).flat()]);
});

test('an interrupted Planner with no receipt retains its operation identity and uncertain outcome', async () => {
  const original = globalThis.fetch;
  resetApiBaseForTest();
  let operationId: string | null = null;
  globalThis.fetch = async (url, init) => {
    const command = String(url).split('/').at(-1)!;
    if (command === 'snapshot') return response(wireSnapshot(''), {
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
  await identifyBackend();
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
    return response({ ...wireSnapshot(runId), title: 'new' });
  });
  const planning = plannerApi.planGoalStream({ goal: 'goal', config: {} as never, mode: 'graph' }, () => {}, controller.signal);
  const during = historyApi.history(runId);
  controller.abort();
  stream.reject(controller.signal.reason);
  await assert.rejects(planning, e => e === controller.signal.reason);
  const after = historyApi.history(runId);
  history.resolve(response({ ...wireSnapshot(runId), title: 'old' }));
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
    if (command === 'snapshot') return response(wireSnapshot(''), {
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
  const base = validateSnapshot({ ...wireSnapshot('incremental', 2), events: [
    { sequence: 1, timestamp: 1, get type() { reads++; return 'started'; } }, { sequence: 2, type: 'finished', timestamp: 2 },
  ] });
  const patch = { baseVersion: 'a', version: 'b', set: { title: 'test' }, removed: [], afterSequence: 2, events: [] };
  const next = applySnapshotDelta(base, 'a', 'b', patch);
  assert.equal(next.events, base.events);
  assert.equal(reads, 1);
  const store = new RunSnapshotStore(base);
  const append = applySnapshotDelta(base, 'a', 'b', { ...patch,
    set: { eventCursor: 3, capabilities: runCapabilitiesFixture(base.runId, 3) }, events: [{ sequence: 3, type: 'finished', timestamp: 2 }] });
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
  const base = validateSnapshot({ ...wireSnapshot('shared-history'),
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
  const base = { ...wireSnapshot('metadata-only'),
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
  const completed = { ...wireSnapshot(runId, 2), phase: 'completed' };
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let operationId: string | null = null, checks = 0, cancelled = false;
  const encode = (text: string) => new TextEncoder().encode(text);
  context.mock.timers.enable({ apis: ['setTimeout'] });
  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const command = String(url).split('/').at(-1)!;
    calls.push(command);
    if (calls.length === 1) return response(wireSnapshot(''), {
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
  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const command = String(url).split('/').at(-1)!;
    calls.push(command);
    if (command === 'snapshot') return response(wireSnapshot(''), {
      'x-pi-n-instance': '33333333-3333-4333-8333-333333333333',
    });
    if (command === 'operation_status') return response({ operationId: JSON.parse(String(init.body)).operationId, state: 'pending' });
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

const existingToken = () => `${crypto.randomUUID()}:${Date.now()}:${crypto.randomUUID()}`;

for (const result of ['recovered', 'exhausted', 'cancelled', 'deadline'] as const) {
  test(`write receipt probes after a restart stay bound to the original operation: ${result}`, async t => {
    resetApiBaseForTest();
    t.after(resetApiBaseForTest);
    await identifyBackend();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const runId = 'edited-run';
    let operationId: string | null = null;
    const abort = new AbortController();
    const calls: string[] = [], probes: string[] = [];
    const tick = async (ms = 0) => {
      t.mock.timers.tick(ms);
      await new Promise<void>(resolve => setImmediate(resolve));
    };
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const command = url.split('/').at(-1)!;
      calls.push(command);
      if (command === 'control') {
        operationId = new Headers(init.headers).get('X-Pi-N-Operation');
        throw new TypeError('connection lost after commit');
      }
      probes.push(JSON.parse(String(init.body)).operationId);
      if (probes.length < 3 || result !== 'recovered') throw new TypeError('sidecar still restarting');
      return response({ operationId, state: 'completed', response: null,
        outcome: { status: 200, runId, projection: 'snapshot' } });
    });
    const task = jsonRequest('control', { action: 'pause', runId }, {
      signal: abort.signal, timeoutMs: result === 'deadline' ? 300 : 10_000,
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
    assert.ok(operationId);
    assert.deepEqual(probes, Array(expected).fill(operationId));
    assert.deepEqual(calls, ['control', ...Array(expected).fill('operation_status')]);
  });
}

test('write receipt retries never reinterpret a 409, an explicit refusal, or a pending or unknown status', async t => {
  resetApiBaseForTest();
  t.after(resetApiBaseForTest);
  await identifyBackend();
  const calls: string[] = [];
  let scenario = '';
  let operationId: string | null;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const command = url.split('/').at(-1)!;
    calls.push(command);
    if (command === 'control') {
      operationId = new Headers(init.headers).get('X-Pi-N-Operation');
      if (scenario !== 'conflict') throw new TypeError('write response lost');
    }
    if (scenario === 'busy') {
      return Response.json({ error: 'unavailable', errorInfo: { code: 'RUN_LOOKUP_BUSY', retryable: true } }, { status: 503 });
    }
    if (scenario === 'conflict' || scenario === 'refused') {
      return Response.json({ error: 'old token', errorInfo: { code: 'OPERATION_OUTCOME_UNKNOWN' } }, { status: 409 });
    }
    return response({ state: scenario, operationId, response: null });
  });
  for (scenario of ['conflict', 'refused', 'busy', 'pending', 'unknown']) {
    calls.length = 0;
    await assert.rejects(jsonRequest('control', { action: 'pause', runId: 'run' }),
      error => hasUnknownOutcome(error) && (scenario !== 'conflict' || error instanceof ApiRequestError && error.status === 409));
    assert.deepEqual(calls, scenario === 'conflict' ? ['control'] : ['control', 'operation_status']);
  }
});

test('a truncated 409 cannot borrow a previous write’s successful receipt', async t => {
  resetApiBaseForTest();
  t.after(resetApiBaseForTest);
  const operationId = existingToken();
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
      status: 200, body: { result: { ...wireSnapshot('run'), approved: true } },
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
  const operationId = existingToken();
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
  await identifyBackend();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(url);
    port++;
    throw new TypeError('backend rotated');
  });
  const failure = assert.rejects(jsonRequest('control', { action: 'pause', runId: 'run' }), hasUnknownOutcome);
  for (const delay of [0, 250, 500]) {
    t.mock.timers.tick(delay);
    await new Promise(resolve => setImmediate(resolve));
  }
  await failure;
  assert.deepEqual(requests, ['http://127.0.0.1:42900/api/control',
    ...[42901, 42902, 42903].map(port => `http://127.0.0.1:${port}/api/operation_status`)]);
});

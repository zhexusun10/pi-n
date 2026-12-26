import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractLastAssistantTextFromTranscript, selectFinalOutputSources } from '../src/services/notificationTranscript.ts';
import {
  DESKTOP_NOTIFICATION_CLICKED_EVENT,
  formatNotificationBody,
  getNotificationPermissionStatus,
  isCompletionNotificationPhase,
  isWindowUnfocused,
  openDesktopNotificationSettings,
  requestBrowserNotificationPermission,
  resolveFinalAgentOutput,
  sendCompletionNotification,
  subscribeDesktopNotificationClicks,
  type DesktopNotificationClickPayload,
} from '../src/services/completionNotifications.ts';
import { RunSnapshotStore } from '../src/services/runSnapshotStore.ts';
import { runCompletionEvidence } from '../src/services/runCompletion.ts';
import { applySnapshotDelta, validateSnapshot } from '../src/services/snapshotDelta.ts';
import { optimisticProjection } from '../src/lib/runCapabilities.ts';
import { executionFixture } from './fixtures/execution.ts';
import { emptySnapshot, type Execution, type Snapshot } from '../src/types.ts';

const makeExecution = (overrides: Partial<Execution> = {}) => executionFixture({
  sessionId: 'sess-1', worktree: '/tmp/wt', before: 'abc', after: 'def', startedAt: 1000, completedAt: 2000, ...overrides,
});

function makeSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    runId: 'run-1',
    originalGoal: 'Ship notifications', graph: { nodes: [], edges: [] },
    config: null,
    plan: null,
    nodes: {},
    executions: [],
    mergers: [],
    events: [],
    approved: false,
    paused: false,
    phase: 'completed',
    base: '',
    feedbackCounts: {},
    ...overrides,
  };
}

function withDesktopGlobal<T>(
  invoke: ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>) | null,
  fn: () => Promise<T> | T,
): Promise<T> {
  const host = globalThis as Record<string, unknown>;
  const hadIsTauri = 'isTauri' in host;
  const hadInternals = '__TAURI_INTERNALS__' in host;
  const prevIsTauri = host.isTauri;
  const prevInternals = host.__TAURI_INTERNALS__;
  if (invoke) {
    host.isTauri = true;
    host.__TAURI_INTERNALS__ = { invoke };
  } else {
    delete host.isTauri;
    delete host.__TAURI_INTERNALS__;
  }
  return Promise.resolve().then(fn).finally(() => {
    if (hadIsTauri) host.isTauri = prevIsTauri;
    else delete host.isTauri;
    if (hadInternals) host.__TAURI_INTERNALS__ = prevInternals;
    else delete host.__TAURI_INTERNALS__;
  });
}

test('the first snapshot badges a known running turn that settled, not historical conversations', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  store.seedSummaries([{ runId: 'live', repository: '/repo', title: 'Live', phase: 'running' }], store.capture());
  const finished = makeSnapshot({ events: [{ type: 'finished', sequence: 1, timestamp: 1 }] });
  store.commit({ ...finished, runId: 'past' });
  store.commit({ ...finished, runId: 'live' });
  assert.equal(store.indicators.get().past.unread, false);
  assert.equal(store.indicators.get().live.unread, true);
});

test('badge ignores streamed output and late byte counts, but retains an unread result during the next turn', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const update = (execution: Execution) => store.commit(makeSnapshot({ phase: 'followup', executions: [execution] }));
  const unread = () => store.indicators.get()['run-1'].unread;
  const running = makeExecution({ status: 'running', completedAt: undefined });
  update(running);
  update({ ...running, output: 'Hello', outputBytes: 5 });
  assert.equal(unread(), false);
  const finished = makeExecution({ output: 'Hello!' });
  update(finished);
  assert.equal(unread(), true);
  store.indicators.clearRunUnread('run-1');
  update({ ...finished, outputBytes: 100 });
  assert.equal(unread(), false);
  update({ ...running, id: 'second' });
  assert.equal(unread(), false);
  update({ ...finished, id: 'second' });
  assert.equal(unread(), true);
  update({ ...running, id: 'third' });
  assert.equal(unread(), true);
});

test('badge ignores title and model changes but catches replies in the same poll', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const past = makeSnapshot({ events: [{ type: 'finished', sequence: 1, timestamp: 1, execution_id: 'old' }] });
  const unread = () => store.indicators.get()[past.runId].unread;
  store.commit(past);
  const renamed = [...past.events, { type: 'conversation_renamed', sequence: 2, timestamp: 2 },
    { type: 'conversation_models_updated', sequence: 3, timestamp: 3 }];
  store.commit({ ...past, events: renamed });
  assert.equal(unread(), false);
  store.commit({ ...past, events: [...renamed, { type: 'finished', sequence: 4, timestamp: 4, execution_id: 'new' },
    { type: 'conversation_renamed', sequence: 5, timestamp: 5 }] });
  assert.equal(unread(), true);
});

test('a rename does not badge a lightweight result without a terminal event', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const past = makeSnapshot({ executions: [makeExecution()] });
  store.commit(past);
  store.commit({ ...past, events: [{ type: 'conversation_renamed', sequence: 1, timestamp: 1 }] });
  assert.equal(store.indicators.get()[past.runId].unread, false);
});

test('badge sees activity after an idle startup summary even without a previous full snapshot', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const runId = 'idle';
  store.seedSummaries([{ runId, repository: '/repo', title: 'Idle', phase: 'completed', lastSequence: 3 }], store.capture());
  store.commit(makeSnapshot({ runId, events: [{ type: 'finished', sequence: 5, timestamp: 5, execution_id: 'new' }] }));
  assert.equal(store.indicators.get()[runId].unread, true);
});

test('badge drops missing background conversations when polling stops', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const runId = 'missing';
  store.commit(makeSnapshot({ runId, phase: 'running' }));
  store.commit(makeSnapshot({ runId, phase: 'completed' }));
  assert.equal(store.indicators.get()[runId].unread, true);
  store.suspend(runId);
  assert.equal(store.indicators.get()[runId].unread, false);
});

test('only a new durable successful turn changes the notification marker', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const past = makeSnapshot({ events: [{ type: 'finished', sequence: 1, timestamp: 1, execution_id: 'old' }] });
  const id = past.runId;
  store.commit(past);
  const token = Symbol();
  store.indicators.beginLocalWork(token, id);
  assert.equal(store.indicators.get()[id].working, true);
  store.indicators.endLocalWork(token);
  assert.equal(store.indicators.get()[id].completion, undefined, 'a rejected optimistic request does not complete a turn');

  const next = makeSnapshot({ ...past, events: [...past.events, { type: 'merger_finished', sequence: 2, timestamp: 2, execution_id: 'new' }] });
  store.commit(next);
  const completed = store.indicators.get()[id].completion;
  assert.ok(completed, 'a fast new turn still notifies without a running snapshot');
  store.commit({ ...next, events: [...next.events, { type: 'conversation_renamed', sequence: 3, timestamp: 3 }] });
  assert.equal(store.indicators.get()[id].completion, completed);
  store.commit({ ...next, events: [...next.events, { type: 'merger_failed', sequence: 4, timestamp: 4, execution_id: 'failed' }] });
  assert.equal(store.indicators.get()[id].completion, completed, 'a failed merger does not reuse a previous reply as a new completion');
  store.commit({ ...next, supersededExecutionIds: ['new'], events: [...next.events, { type: 'invalidated', sequence: 5, timestamp: 5 }] });
  assert.equal(store.indicators.get()[id].completion, completed, 'exposing an older success cannot announce it again');
});

test('Compile follow-ups stay live until settlement and notify only after write-back', () => {
  for (const isolatedWorkspace of [true, false]) {
    const past = makeSnapshot({ planType: 'graph', approved: true,
      originalGoal: 'First task', graph: { nodes: [{ id: 'task', task: 'Work', isolatedWorkspace }], edges: [] },
      events: [{ type: 'finished', sequence: 1, timestamp: 1, execution_id: 'old' }] });
    const store = new RunSnapshotStore(past);
    const indicator = () => store.indicators.get()[past.runId];
    const next = { ...past, phase: 'followup' as const,
      events: [...past.events, { type: 'invalidated', sequence: 2, timestamp: 2, target: 'task', human: true }] };
    store.commit(next);
    assert.equal(indicator().working, true, 'a follow-up can be preparing without a running worker');
    const finished = { ...next, events: [...next.events, { type: 'finished', sequence: 3, timestamp: 3, execution_id: 'next' }] };
    store.commit(finished);
    assert.equal(indicator().completion, undefined, 'the worker can finish before its files reach source');
    assert.equal(indicator().working, true);
    const published = isolatedWorkspace ? [{ type: 'publication_completed', sequence: 4, timestamp: 4 }] : [];
    store.commit({ ...finished, phase: 'completed',
      events: [...finished.events, ...published, { type: 'settled', sequence: 5, timestamp: 5 }] });
    assert.equal(indicator().working, false);
    assert.equal(indicator().completion, isolatedWorkspace ? 'event:4' : 'event:3');
  }
});

test('a writer-free Compile follow-up in the sidebar gets one scheduling check', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const summary = { title: 'Question', runId: 'legacy', repository: '/repo', phase: 'followup' as const, planType: 'graph' };
  store.seedSummaries([summary, { ...summary, runId: 'direct', planType: 'serial' }], store.capture());
  assert.ok(store.status('legacy').pending);
  assert.equal(store.status('direct').pending, null);
  const snapshot = makeSnapshot({ runId: 'legacy', planType: 'graph', phase: 'followup' });
  store.finishPoll(store.beginPoll('legacy')!, { version: 'v1', snapshot, activity: [] });
  assert.equal(store.status('legacy').pending, null);
  assert.equal(store.indicators.get().legacy.working, false);
});

test('a fast local retry announces its first successful result after failure', () => {
  const failed = { type: 'failed', sequence: 2, timestamp: 2, execution_id: 'failed' };
  const past = makeSnapshot({ phase: 'needs_attention', events: [failed] });
  const store = new RunSnapshotStore(past);
  const token = Symbol();
  store.indicators.beginLocalWork(token, past.runId);
  store.commit({ ...past, events: [failed, { type: 'conversation_renamed', sequence: 3, timestamp: 3 }] });
  assert.equal(store.indicators.get()[past.runId].completion, undefined);
  store.commit({ ...past, phase: 'followup', events: [failed, { type: 'finished', sequence: 4, timestamp: 4, execution_id: 'retry' }] });
  store.indicators.endLocalWork(token);
  assert.equal(store.indicators.get()[past.runId].completion, 'event:4');
});

test('isCompletionNotificationPhase distinguishes completed turns from transient or paused phases', () => {
  assert.equal(isCompletionNotificationPhase('completed'), true);
  assert.equal(isCompletionNotificationPhase('followup'), true);
  assert.equal(isCompletionNotificationPhase('awaiting_approval', { planType: 'graph', config: null }), true);
  assert.equal(isCompletionNotificationPhase('awaiting_approval', { planType: 'serial', config: null }), false);
  assert.equal(
    isCompletionNotificationPhase('awaiting_approval', {
      planType: 'graph',
      config: { repository: '/repo', model: 'm', thinkingLevel: 'medium', maxParallel: 2, maxFeedback: 2, autoApprove: true },
    }),
    false,
  );
  for (const phase of ['planning', 'running', 'publishing', 'merging', 'paused', 'draft', 'rejected', 'needs_attention', 'planning_failed']) {
    assert.equal(isCompletionNotificationPhase(phase), false, phase);
  }
});

test('extractLastAssistantTextFromTranscript returns the final assistant reply while skipping thinking and tools', () => {
  const jsonl = [
    JSON.stringify({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'Please check this' }] } }),
    JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'internal thoughts' }, { type: 'text', text: 'First step done.' }] } }),
    JSON.stringify({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'ls' } }),
    JSON.stringify({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'bash', result: { content: [{ type: 'text', text: 'file.ts' }] }, isError: false }),
    JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'All tests passed. Should I also update the README?' }] } }),
  ].join('\n');
  assert.equal(
    extractLastAssistantTextFromTranscript(jsonl),
    'All tests passed. Should I also update the README?',
  );

  // Leading partial JSONL fragments from mid-log tail reads must not leak raw JSON.
  const partialTailOnly = [
    '","timestamp":1700000000}',
    JSON.stringify({ type: 'tool_execution_end', toolCallId: 't2', toolName: 'bash', result: { content: [{ type: 'text', text: 'ok' }] }, isError: false }),
  ].join('\n');
  assert.equal(extractLastAssistantTextFromTranscript(partialTailOnly, true), '');

  const partialTailWithReply = [
    '","timestamp":1700000000}',
    JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Done after long log.' }] } }),
  ].join('\n');
  assert.equal(extractLastAssistantTextFromTranscript(partialTailWithReply, true), 'Done after long log.');
});

test('formatNotificationBody strips Markdown noise and truncates long output cleanly', () => {
  const markdown = '## Summary\n\nUpdated **SettingsModal** (`src/App.tsx`) — see [docs](https://example.com).\n```ts\nconst x = 1;\n```';
  assert.equal(
    formatNotificationBody(markdown, 200),
    'Summary Updated SettingsModal (src/App.tsx) — see docs. const x = 1;',
  );
  assert.equal(formatNotificationBody('你好世界，这是一条很长的回复内容', 6), '你好世界，…');
  assert.equal(formatNotificationBody('   \n\t  ', 50), '');
});

test('selectFinalOutputSources and resolveFinalAgentOutput pick the newest completed agent source', async () => {
  const olderExec = makeExecution({ id: 'exec-old', completedAt: 1000 });
  const newerExec = makeExecution({ id: 'exec-new', completedAt: 5000 });
  const snapshot = makeSnapshot({
    executions: [olderExec, newerExec],
    planningId: 'plan-1',
    events: [{ sequence: 1, timestamp: 3000, type: 'created', planning_id: 'plan-1',
      planning: { planningId: 'plan-1', status: 'success', roles: {}, totalPlanningDuration: 0, modelDuration: 0 } },
      { sequence: 2, timestamp: 5000, type: 'finished', execution_id: 'exec-new' }],
  });
  const sources = selectFinalOutputSources(snapshot);
  assert.equal(sources[0].kind, 'execution');
  if (sources[0].kind === 'execution') assert.equal(sources[0].execution.id, 'exec-new');
  assert.equal(sources[1].kind, 'planning');

  // Post-task Planner review newer than the execution takes precedence.
  const reviewSnapshot = makeSnapshot({
    executions: [newerExec],
    planningId: 'plan-review',
    events: [{ sequence: 2, timestamp: 9000, type: 'planner_review_finished',
      planning: { planningId: 'plan-review', status: 'success', roles: {}, totalPlanningDuration: 0, modelDuration: 0 } }],
  });
  const reviewSources = selectFinalOutputSources(reviewSnapshot);
  assert.equal(reviewSources[0].kind, 'planning');
  if (reviewSources[0].kind === 'planning') assert.equal(reviewSources[0].planningId, 'plan-review');

  const text = await resolveFinalAgentOutput('run-1', reviewSnapshot, {
    async getExecutionOutput() {
      return JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Execution finished' }] } });
    },
    async getPlanningOutput() {
      return JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Review complete — ready for your feedback?' }] } });
    },
  });
  assert.equal(text, 'Review complete — ready for your feedback?');

  // Falls back to execution output when primary planning output is empty.
  const fallbackText = await resolveFinalAgentOutput('run-1', reviewSnapshot, {
    async getExecutionOutput() {
      return JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Fallback execution reply' }] } });
    },
    async getPlanningOutput() {
      return '';
    },
  });
  assert.equal(fallbackText, 'Fallback execution reply');
});

test('Compile waits for acceptance even when a full review fits between two polls', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const delivered = makeSnapshot({ planType: 'graph', reviewState: { status: "pending", executionId: "worker", retry: "resume", blocksCompletion: true },
    events: [{ sequence: 4, type: 'finished', execution_id: 'worker', timestamp: 1 }] });
  store.commit({ ...delivered, phase: 'running', reviewState: undefined, events: [] });
  store.commit(delivered);
  const indicator = () => store.indicators.get()[delivered.runId];
  assert.equal(indicator().completion, undefined);
  assert.equal(indicator().working, false);
  assert.equal(indicator().unread, false);
  for (const status of ['pending', 'unverified', 'changes_requested', 'passed'] as const) {
    const planning = { planningId: 'review', status: 'success', roles: {}, totalPlanningDuration: 0, modelDuration: 0,
      acceptance: { status, executionId: 'worker', items: [{ id: 'goal-1-0', source: 'goal' as const, sequence: 1,
        offset: 0, text: 'Deliver', verdict: 'passed' as const, evidence: 'Inspected the result' }] } };
    const reviewed = { ...delivered, reviewState: { status, blocksCompletion: status !== "passed" }, planning,
      events: [...delivered.events, { type: 'planner_review_finished', sequence: 5, timestamp: 2, planning }] };
    if (status === 'passed') {
      store.commit(reviewed);
      assert.equal(indicator().completion, 'event:5');
    } else {
      assert.equal(runCompletionEvidence(reviewed), undefined);
    }
  }
});

test('notifications follow the committed turn outcome across review, replay and passive input', () => {
  const delivered = makeSnapshot({
    planType: 'graph', phase: 'completed', approved: true,
    turnOutcome: { status: 'pending' },
    reviewState: { status: 'pending', retry: 'resume', blocksCompletion: true, executionId: 'work' },
    events: [
      { type: 'finished', execution_id: 'work', sequence: 1, timestamp: 10 },
      { type: 'settled', sequence: 2, timestamp: 11 },
    ],
  });
  assert.equal(runCompletionEvidence(delivered), undefined);
  const store = new RunSnapshotStore(delivered);
  const indicator = () => store.indicators.get()[delivered.runId];
  const planning = { planningId: 'review', status: 'success', roles: {}, totalPlanningDuration: 0, modelDuration: 0 };
  const passed = makeSnapshot({ ...delivered, planning,
    turnOutcome: { status: 'completed', sequence: 5 },
    reviewState: { status: 'passed', blocksCompletion: false, executionId: 'work' },
    events: [...delivered.events, { type: 'planner_review_finished', planning, sequence: 5, timestamp: 12 }],
  });
  for (const status of ['failed', 'stopped'] as const) {
    assert.equal(runCompletionEvidence({ ...passed, turnOutcome: { status, sequence: 5 } }), undefined);
  }
  assert.equal(runCompletionEvidence({ ...passed, turnOutcome: { status: 'pending' } }), undefined);
  assert.equal(runCompletionEvidence(optimisticProjection(passed, { ...passed, paused: true }, true)), undefined);
  store.commit(passed);
  assert.equal(indicator().completion, 'event:5');
  store.updateView(emptySnapshot);
  const note = { type: 'node_messaged', node: 'work', queued: false, sequence: 6, timestamp: 13 };
  const after = { ...passed, events: [...passed.events, note] };
  store.commit(after);
  assert.equal(indicator().unread, false);
  assert.equal(indicator().completion, 'event:5');
  assert.equal(runCompletionEvidence(after)?.key, 'event:5');
  assert.deepEqual(runCompletionEvidence(after)?.source, { kind: 'planning', planningId: 'review' });
  const disabled = makeSnapshot({ ...delivered, turnOutcome: { status: 'completed', sequence: 2 },
    reviewState: { status: 'disabled', blocksCompletion: false } });
  assert.deepEqual(runCompletionEvidence(disabled), {
    key: 'event:2', sequence: 2, source: { kind: 'execution', executionId: 'work' },
  });
});

test('a snapshot delta cannot drop, forge or backdate a pending turn outcome', () => {
  const base = validateSnapshot(makeSnapshot({ turnOutcome: { status: 'pending' },
    events: [{ type: 'settled', sequence: 2, timestamp: 1 }] }));
  const update = (turnOutcome?: unknown) => applySnapshotDelta(base, 'base', 'new', {
    baseVersion: 'base', version: 'new', afterSequence: 2, events: [],
    removed: turnOutcome ? [] : ['turnOutcome'], set: turnOutcome ? { turnOutcome } : {},
  });
  for (const invalid of [undefined, { status: 'other' }, { status: ['failed'] },
    { status: 'completed', sequence: 3 }, { status: 'pending', sequence: 1 }]) {
    assert.throws(() => update(invalid), /Invalid turn outcome/);
  }
  assert.throws(() => validateSnapshot({ ...base, turnOutcome: { status: 'completed', sequence: 2 },
    reviewState: { status: 'pending', blocksCompletion: true } }), /Invalid turn outcome/);
  assert.equal(update({ status: 'failed', sequence: 2 }).turnOutcome?.status, 'failed');
});

test('completion notifications use the Planner review that committed after a worker even if their clocks disagree', async () => {
  const planning = { planningId: 'review', status: 'success', createdAt: 100, roles: {}, totalPlanningDuration: 0, modelDuration: 0 };
  const snapshot = makeSnapshot({ planType: 'graph', planning, executions: [makeExecution({ id: 'worker', completedAt: 900 })],
    events: [{ type: 'finished', execution_id: 'worker', sequence: 4, timestamp: 900 },
      { type: 'planner_review_finished', planning, sequence: 5, timestamp: 800 }] });
  assert.equal(runCompletionEvidence(snapshot)?.key, 'event:5');
  const answer = (text: string) => JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  assert.equal(await resolveFinalAgentOutput(snapshot.runId, snapshot, {
    async getExecutionOutput(_run, id) { return answer(id); },
    async getPlanningOutput(id) { return answer(id); },
  }), 'review');

  const merged = { ...snapshot, mergers: [makeExecution({ id: 'merge', completedAt: 700 })],
    events: [...snapshot.events, { type: 'merger_finished', execution_id: 'merge', sequence: 6, timestamp: 700 },
      { type: 'publication_completed', sequence: 7, timestamp: 720 }] };
  assert.equal(runCompletionEvidence(merged)?.key, 'event:7');
  assert.equal(await resolveFinalAgentOutput(merged.runId, merged, {
    async getExecutionOutput(_run, id) { return answer(id); },
    async getPlanningOutput(id) { return answer(id); },
  }), 'merge');
});

test('completion notifications never reuse an abandoned Planner reply after an edit', async () => {
  const planning = { planningId: 'old', status: 'success', createdAt: 100, roles: {}, totalPlanningDuration: 0, modelDuration: 0 };
  for (const whole of [true, false]) {
    const snapshot = makeSnapshot({ planType: 'graph', planning, phase: 'awaiting_approval',
      events: [{ type: 'graph_revised', planning, sequence: 1, timestamp: 100 },
        { type: 'planner_conversation_edited', sequence: 2, timestamp: 200, planner_cut: {
          removed_planning_ids: whole ? ['old'] : [], removed_input_sequences: [],
          prefix: whole ? undefined : { planning_id: 'old', request_id: 'edited', end_offset: 500 },
        } }] });
    assert.equal(runCompletionEvidence(snapshot), undefined);
    assert.deepEqual(selectFinalOutputSources(snapshot), []);
    const next = { ...snapshot, phase: 'completed' as const, executions: [makeExecution()],
      events: [...snapshot.events, { type: 'finished', sequence: 3, timestamp: 300, execution_id: 'exec-1' }] };
    assert.deepEqual(selectFinalOutputSources(next).map(source => source.kind), ['execution']);
  }
});

test('late Planner settlement cannot select a cut log as the notification source', async () => {
  const planning = { planningId: 'old', status: 'success', roles: {}, totalPlanningDuration: 0, modelDuration: 0 };
  const reads: string[] = [];
  for (const end_offset of [undefined, 0, 500]) {
    const snapshot = makeSnapshot({ planning, phase: 'awaiting_approval', planType: 'graph', events: [
      { type: 'planner_conversation_edited', sequence: 1, timestamp: 1, planner_cut: {
        removed_planning_ids: [], removed_input_sequences: [], prefix: { planning_id: 'old', end_offset },
      } },
      { type: 'planner_review_finished', planning, sequence: 2, timestamp: 2 },
    ] });
    assert.equal(runCompletionEvidence(snapshot), undefined);
    assert.deepEqual(selectFinalOutputSources(snapshot), []);
    await resolveFinalAgentOutput(snapshot.runId, snapshot, {
      async getPlanningOutput(id) { reads.push(id); return ''; },
      async getExecutionOutput() { return ''; },
    });
  }
  assert.deepEqual(reads, []);
});

test('completion notifications skip execution attempts superseded by an edit or retry', async () => {
  const snapshot = makeSnapshot({
    executions: [makeExecution({ id: 'current', completedAt: 1000 })],
    mergers: [makeExecution({ id: 'superseded', completedAt: 2000 })],
    supersededExecutionIds: ['superseded'],
  });
  const requested: string[] = [];
  const body = await resolveFinalAgentOutput(snapshot.runId, snapshot, {
    async getExecutionOutput(_runId, id) {
      requested.push(id);
      return JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: id }] } });
    },
    async getPlanningOutput() { return ''; },
  });
  assert.equal(body, 'current');
  assert.deepEqual(requested, ['current']);
  assert.equal(await resolveFinalAgentOutput('different-run', snapshot, {
    async getExecutionOutput(_runId, id) { requested.push(id); return ''; },
    async getPlanningOutput(id) { requested.push(id); return ''; },
  }), '');
  assert.deepEqual(requested, ['current']);
});

test('isWindowUnfocused reflects visibilityState, hidden, and hasFocus', () => {
  assert.equal(isWindowUnfocused({ hidden: false, visibilityState: 'visible', hasFocus: () => true }), false);
  assert.equal(isWindowUnfocused({ hidden: false, visibilityState: 'visible', hasFocus: () => false }), true);
  assert.equal(isWindowUnfocused({ hidden: true, visibilityState: 'hidden', hasFocus: () => true }), true);
});

test('sendCompletionNotification delegates to send_desktop_notification IPC in Tauri desktop mode', async () => {
  const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
  await withDesktopGlobal(async (cmd, args) => {
    calls.push({ cmd, args });
    return true;
  }, async () => {
    const sent = await sendCompletionNotification({
      title: 'Fix macOS drag-and-drop',
      body: '**Done** — do you want me to rebuild the bundle?',
      runId: 'run-42',
      sound: false,
      isOtherWorkspace: true,
    });
    assert.equal(sent, true);
    assert.deepEqual(calls, [{
      cmd: 'send_desktop_notification',
      args: {
        title: 'Fix macOS drag-and-drop',
        body: 'Done — do you want me to rebuild the bundle?',
        runId: 'run-42',
        sound: false,
        isOtherWorkspace: true,
      },
    }]);
  });
});

test('subscribeDesktopNotificationClicks handles live events, drains buffered clicks, and deduplicates by seq', async () => {
  const opened: string[] = [];
  let listener: ((event: { payload: DesktopNotificationClickPayload }) => void) | null = null;
  let unlistened = false;
  await withDesktopGlobal(async (cmd) => {
    if (cmd === 'take_pending_notification_click') {
      return { runId: 'run-buffered', seq: 2 };
    }
    throw new Error(`unexpected cmd: ${cmd}`);
  }, async () => {
    const stop = subscribeDesktopNotificationClicks(
      (runId) => opened.push(runId),
      {
        listenFn: async (eventName, handler) => {
          assert.equal(eventName, DESKTOP_NOTIFICATION_CLICKED_EVENT);
          listener = handler;
          return () => { unlistened = true; };
        },
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(opened, ['run-buffered']);

    // Duplicate seq from a racing live event is ignored.
    listener?.({ payload: { runId: 'run-buffered', seq: 2 } });
    assert.deepEqual(opened, ['run-buffered']);

    // Newer live click opens its target conversation.
    listener?.({ payload: { runId: 'run-live', seq: 3 } });
    assert.deepEqual(opened, ['run-buffered', 'run-live']);

    stop();
    assert.equal(unlistened, true);
  });
});

test('desktop notification permission helpers delegate to native IPC and normalize prompt to default', async () => {
  const calls: string[] = [];
  let statusResponse = 'prompt';
  let requestResponse = 'granted';
  await withDesktopGlobal(async (cmd) => {
    calls.push(cmd);
    if (cmd === 'desktop_notification_permission_status') return statusResponse;
    if (cmd === 'request_desktop_notification_permission') return requestResponse;
    if (cmd === 'open_desktop_notification_settings') return null;
    throw new Error(`unexpected cmd: ${cmd}`);
  }, async () => {
    assert.equal(await getNotificationPermissionStatus(), 'default');
    statusResponse = 'denied';
    assert.equal(await getNotificationPermissionStatus(), 'denied');
    assert.equal(await requestBrowserNotificationPermission(), 'granted');
    requestResponse = 'denied';
    assert.equal(await requestBrowserNotificationPermission(), 'denied');
    assert.equal(await openDesktopNotificationSettings(), true);
    assert.deepEqual(calls, [
      'desktop_notification_permission_status',
      'desktop_notification_permission_status',
      'request_desktop_notification_permission',
      'request_desktop_notification_permission',
      'open_desktop_notification_settings',
    ]);
  });

  await withDesktopGlobal(null, async () => {
    assert.equal(await openDesktopNotificationSettings(), false);
  });
});

test('sendCompletionNotification uses Web Notification API in browser mode only when unfocused and granted', async () => {
  const host = globalThis as Record<string, unknown>;
  const prevDoc = host.document;
  const prevNotification = host.Notification;
  const created: Array<{ title: string; body?: string; silent?: NotificationOptions['silent']; instance: FakeNotification }> = [];

  class FakeNotification {
    static permission: NotificationPermission = 'granted';
    onclick: (() => void) | null = null;
    closed = false;
    constructor(title: string, options?: NotificationOptions) {
      created.push({ title, body: options?.body, silent: options?.silent, instance: this });
    }
    close() {
      this.closed = true;
    }
  }

  try {
    host.Notification = FakeNotification;
    await withDesktopGlobal(null, async () => {
      // A focused browser tab is suppressed even for other workspaces.
      host.document = { hidden: false, visibilityState: 'visible', hasFocus: () => true };
      assert.equal(await sendCompletionNotification({ title: 'Chat', body: 'Ready?', isOtherWorkspace: true }), false);
      assert.equal(created.length, 0);

      // Unfocused tab + granted permission: sent with sound option and click callback.
      const clickedRuns: Array<string | undefined> = [];
      host.document = { hidden: false, visibilityState: 'visible', hasFocus: () => false };
      assert.equal(
        await sendCompletionNotification({
          title: 'Chat',
          body: 'Ready?',
          runId: 'run-7',
          sound: false,
          onClick: (runId) => clickedRuns.push(runId),
        }),
        true,
      );
      assert.equal(created.length, 1);
      assert.equal(created[0].title, 'Chat');
      assert.equal(created[0].body, 'Ready?');
      assert.equal(created[0].silent, true);
      created[0].instance.onclick?.();
      assert.deepEqual(clickedRuns, ['run-7']);
      assert.equal(created[0].instance.closed, true);

      // Denied permission: suppressed.
      FakeNotification.permission = 'denied';
      assert.equal(await sendCompletionNotification({ title: 'Chat', body: 'Another?' }), false);
      assert.equal(created.length, 1);
    });
  } finally {
    if (prevDoc === undefined) delete host.document;
    else host.document = prevDoc;
    if (prevNotification === undefined) delete host.Notification;
    else host.Notification = prevNotification;
  }
});

test('resolveFinalAgentOutput returns immediately when AbortSignal is aborted', async () => {
  const controller = new AbortController();
  let planningCalls = 0;
  const snapshot = {
    runId: 'run-abort',
    phase: 'completed',
    planningId: 'plan-1',
    executions: [
      {
        id: 'exec-1',
        node: 'n1',
        status: 'completed',
        attempt: 1,
        startedAt: 100,
        completedAt: 200,
        output: 'Should not return fallback when aborted',
      },
    ],
    mergers: [],
    events: [],
    nodes: {},
    originalGoal: 'test', graph: { nodes: [], edges: [] },
  } as unknown as Parameters<typeof resolveFinalAgentOutput>[1];

  const result = await resolveFinalAgentOutput(
    'run-abort',
    snapshot,
    {
      getExecutionOutput: async () => {
        controller.abort();
        throw new DOMException('Aborted', 'AbortError');
      },
      getPlanningOutput: async () => {
        planningCalls += 1;
        return 'Planning output';
      },
    },
    controller.signal,
  );
  assert.equal(result, '');
  assert.equal(planningCalls, 0);
});

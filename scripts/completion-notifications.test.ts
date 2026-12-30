import { fixtureGraphView } from './fixtures/graph-view.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractLastAssistantTextFromTranscript, selectFinalOutputSources } from '../src/services/notificationTranscript.ts';
import {
  DESKTOP_NOTIFICATION_CLICKED_EVENT,
  formatCompletionNotification,
  formatNotificationBody,
  getNotificationPermissionStatus,
  isWindowUnfocused,
  openDesktopNotificationSettings,
  prepareBrowserNotifications,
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
import { directSnapshot } from './fixtures/wire-snapshot.ts';
import { completed, fixtureConfig, homeFixture, runFixture } from './fixtures/run-snapshot.ts';
import { emptySnapshot, type Execution, type Snapshot, type WireSnapshot } from '../src/types.ts';

const makeExecution = (overrides: Partial<Execution> = {}) => executionFixture({
  sessionId: 'sess-1', worktree: '/tmp/wt', before: 'abc', after: 'def', startedAt: 1000, completedAt: 2000, ...overrides,
});

const publication = { graphView: fixtureGraphView(emptySnapshot.graph) };
const executionTurn = (sequence: number, executionId: string) =>
  completed(sequence, { sequence, source: { kind: 'execution', executionId } });
const planningTurn = (sequence: number, planningId: string) =>
  completed(sequence, { sequence, source: { kind: 'planning', planningId } });

function makeSnapshot(fields: Partial<WireSnapshot> & ReturnType<typeof runFixture>): WireSnapshot {
  return validateSnapshot({ ...homeFixture(), planType: 'graph', approved: false, originalGoal: 'Ship notifications', phase: 'completed', ...fields });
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
  store.seedSummaries([{ runId: 'live', repository: '/repo', title: 'Live', live: true, phase: 'running' }], store.capture());
  for (const id of ['past', 'live']) {
    store.commit(makeSnapshot({ ...runFixture(id, 1, { turnOutcome: completed(1, { sequence: 1 }) }),
      events: [{ type: 'finished', sequence: 1, timestamp: 1 }] }));
  }
  assert.equal(store.indicators.get().past.completion, undefined);
  assert.equal(store.indicators.get().live.completion, 'event:1');
  assert.equal(store.indicators.get().past.unread, false);
  assert.equal(store.indicators.get().live.unread, true);
});

test('badge ignores streamed output and late byte counts, but retains an unread result during the next turn', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const runningTurn = (cursor: number, execution: Execution) => store.commit(makeSnapshot({
    ...runFixture('run-1', cursor, { active: true, live: true, activity: ['executionRunning'] }),
    phase: 'followup', executions: [execution],
  }));
  const finish = (sequence: number, execution: Execution) => store.commit(makeSnapshot({
    ...runFixture('run-1', sequence, { turnOutcome: executionTurn(sequence, execution.id) }),
    phase: 'followup', executions: [execution],
    events: [{ type: 'finished', sequence, timestamp: sequence, execution_id: execution.id }],
  }));
  const unread = () => store.indicators.get()['run-1'].unread;
  const running = makeExecution({ status: 'running', completedAt: null });
  runningTurn(1, running);
  runningTurn(1, { ...running, output: 'Hello', outputBytes: 5 });
  assert.equal(unread(), false);
  const finished = makeExecution({ output: 'Hello!' });
  finish(2, finished);
  assert.equal(unread(), true);
  store.indicators.clearRunUnread('run-1');
  finish(2, { ...finished, outputBytes: 100 });
  assert.equal(unread(), false);
  runningTurn(3, { ...running, id: 'second' });
  assert.equal(unread(), false);
  finish(4, { ...finished, id: 'second' });
  assert.equal(unread(), true);
  runningTurn(5, { ...running, id: 'third' });
  assert.equal(unread(), true);
});

test('badge ignores title and model changes but catches replies in the same poll', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const past = makeSnapshot({ ...runFixture('run-1', 1, { turnOutcome: executionTurn(1, 'old') }),
    executions: [makeExecution({ id: 'old' })], events: [{ type: 'finished', sequence: 1, timestamp: 1, execution_id: 'old' }] });
  const unread = () => store.indicators.get()[past.runId].unread;
  store.commit(past);
  const renamed = [...past.events, { type: 'conversation_renamed', sequence: 2, timestamp: 2 },
    { type: 'conversation_models_updated', sequence: 3, timestamp: 3 }];
  store.commit({ ...past, ...runFixture(past.runId, 3, { turnOutcome: past.turnOutcome }), events: renamed });
  assert.equal(unread(), false);
  store.commit({ ...past, ...runFixture(past.runId, 5, { turnOutcome: executionTurn(4, 'new') }),
    executions: [...past.executions, makeExecution({ id: 'new' })], events: [...renamed, { type: 'finished', sequence: 4, timestamp: 4, execution_id: 'new' },
    { type: 'conversation_renamed', sequence: 5, timestamp: 5 }] });
  assert.equal(unread(), true);
});

test('a rename does not badge a lightweight result without a terminal event', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const past = makeSnapshot({ ...runFixture('run-1', 1), executions: [makeExecution()] });
  store.commit(past);
  store.commit({ ...past, ...runFixture(past.runId, 2), events: [{ type: 'conversation_renamed', sequence: 2, timestamp: 1 }] });
  assert.equal(store.indicators.get()[past.runId].unread, false);
});

test('badge sees activity after an idle startup summary even without a previous full snapshot', () => {
  for (const refreshed of [false, true]) {
    const store = new RunSnapshotStore(emptySnapshot);
    const runId = 'idle';
    const summary = { runId, repository: '/repo', title: 'Idle', phase: 'completed' as const, lastSequence: 3 };
    store.seedSummaries([summary], store.capture());
    // A refresh of the index is not a read of the newly available result.
    if (refreshed) store.seedSummaries([{ ...summary, lastSequence: 5 }], store.capture());
    assert.ok(store.commit(makeSnapshot({ ...runFixture(runId, 5, { turnOutcome: executionTurn(5, 'new') }),
      executions: [makeExecution({ id: 'new' })], events: [{ type: 'finished', sequence: 5, timestamp: 5, execution_id: 'new' }] })));
    assert.equal(store.indicators.get()[runId].unread, true);
    assert.equal(store.indicators.get()[runId].completion, 'event:5');
  }
});

test('badge drops missing background conversations when polling stops', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const runId = 'missing';
  store.commit(makeSnapshot({ ...runFixture(runId, 1, { live: true, active: true }), phase: 'running' }));
  store.commit(makeSnapshot({ ...runFixture(runId, 2, { turnOutcome: completed(2) }),
    events: [{ type: 'settled', sequence: 2, timestamp: 2 }] }));
  assert.equal(store.indicators.get()[runId].completion, undefined, 'silent settlement can still be unread');
  assert.equal(store.indicators.get()[runId].unread, true);
  store.suspend(runId);
  assert.equal(store.indicators.get()[runId].unread, false);
});

test('only a new durable successful turn changes the notification marker', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const past = makeSnapshot({ ...runFixture('run-1', 1, { workbench: publication, turnOutcome: executionTurn(1, 'old') }),
    executions: [makeExecution({ id: 'old' })], events: [{ type: 'finished', sequence: 1, timestamp: 1, execution_id: 'old' }] });
  const id = past.runId;
  store.commit(past);
  const token = Symbol();
  store.indicators.beginLocalWork(token, id);
  assert.equal(store.indicators.get()[id].working, true);
  store.indicators.endLocalWork(token);
  assert.equal(store.indicators.get()[id].completion, undefined, 'a rejected optimistic request does not complete a turn');

  const next = makeSnapshot({ ...past, ...runFixture(id, 2, { workbench: publication, turnOutcome: executionTurn(2, 'new') }),
    mergers: [makeExecution({ mergerTarget: { kind: 'publication' }, id: 'new' })], events: [...past.events, { type: 'merger_finished', sequence: 2, timestamp: 2, execution_id: 'new' }] });
  store.commit(next);
  const completed = store.indicators.get()[id].completion;
  assert.ok(completed, 'a fast new turn still notifies without a running snapshot');
  store.commit({ ...next, ...runFixture(id, 3, { workbench: publication, turnOutcome: next.turnOutcome }),
    events: [...next.events, { type: 'conversation_renamed', sequence: 3, timestamp: 3 }] });
  assert.equal(store.indicators.get()[id].completion, completed);
  store.commit({ ...next, ...runFixture(id, 4, { workbench: publication, turnOutcome: { status: 'failed', sequence: 4 } }),
    events: [...next.events, { type: 'merger_failed', sequence: 4, timestamp: 4, execution_id: 'failed' }] });
  assert.equal(store.indicators.get()[id].completion, completed, 'a failed merger does not reuse a previous reply as a new completion');
  store.commit({ ...next, ...runFixture(id, 5, { workbench: publication, turnOutcome: past.turnOutcome }), supersededExecutionIds: ['new'], events: [...next.events, { type: 'invalidated', sequence: 5, timestamp: 5 }] });
  assert.equal(store.indicators.get()[id].completion, completed, 'exposing an older success cannot announce it again');
});

test('Compile follow-ups stay live until settlement and notify only after write-back', () => {
  for (const isolatedWorkspace of [true, false]) {
    const past = makeSnapshot({ ...runFixture('run-1', 1, { turnOutcome: executionTurn(1, 'old') }),
      executions: [makeExecution({ id: 'old' })], planType: 'graph', approved: true,
      originalGoal: 'First task', graph: { nodes: [{ id: 'task', task: 'Work', isolatedWorkspace }], edges: [] },
      events: [{ type: 'finished', sequence: 1, timestamp: 1, execution_id: 'old' }] });
    const store = new RunSnapshotStore(past);
    const indicator = () => store.indicators.get()[past.runId];
    const preparing = { active: true, live: true, scheduling: true };
    const next = { ...past, ...runFixture(past.runId, 2, preparing), phase: 'followup' as const,
      events: [...past.events, { type: 'invalidated', sequence: 2, timestamp: 2, target: 'task', human: true }] };
    store.commit(next);
    assert.equal(indicator().working, true, 'a follow-up can be preparing without a running worker');
    const finished = { ...next, ...runFixture(past.runId, 3, preparing),
      executions: [...past.executions, makeExecution({ id: 'next' })], events: [...next.events, { type: 'finished', sequence: 3, timestamp: 3, execution_id: 'next' }] };
    store.commit(finished);
    assert.equal(indicator().completion, undefined, 'the worker can finish before its files reach source');
    assert.equal(indicator().working, true);
    const published = isolatedWorkspace ? [{ type: 'publication_completed', sequence: 4, timestamp: 4 }] : [];
    const terminal = isolatedWorkspace ? 4 : 5; // Publication or Settled, never just the finished row.
    store.commit({ ...finished, ...runFixture(past.runId, 5, { turnOutcome: executionTurn(terminal, 'next') }), phase: 'completed',
      events: [...finished.events, ...published, { type: 'settled', sequence: 5, timestamp: 5 }] });
    assert.equal(indicator().working, false);
    assert.equal(indicator().completion, isolatedWorkspace ? 'event:4' : 'event:5');
  }
});

test('a writer-free Compile follow-up in the sidebar gets one scheduling check', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const summary = { title: 'Question', runId: 'legacy', repository: '/repo', phase: 'followup' as const, planType: 'graph' };
  store.seedSummaries([{ ...summary, live: true }, { ...summary, live: false, runId: 'direct', planType: 'serial' }], store.capture());
  assert.ok(store.status('legacy').pending);
  assert.equal(store.status('direct').pending, null);
  const snapshot = makeSnapshot({ ...runFixture('legacy', 1), planType: 'graph', phase: 'followup' });
  store.finishPoll(store.beginPoll('legacy')!, { version: 'v1', snapshot, activity: [] });
  assert.equal(store.status('legacy').pending, null);
  assert.equal(store.indicators.get().legacy.working, false);
});

test('a fast local retry announces its first successful result after failure', () => {
  const failed = { type: 'failed', sequence: 2, timestamp: 2, execution_id: 'failed' };
  const past = makeSnapshot({ ...runFixture('run-1', 2, { turnOutcome: { status: 'failed', sequence: 2 } }),
    phase: 'needs_attention', events: [failed] });
  const store = new RunSnapshotStore(past);
  const token = Symbol();
  store.indicators.beginLocalWork(token, past.runId);
  store.commit({ ...past, ...runFixture(past.runId, 3, { turnOutcome: past.turnOutcome }), events: [failed, { type: 'conversation_renamed', sequence: 3, timestamp: 3 }] });
  assert.equal(store.indicators.get()[past.runId].completion, undefined);
  store.commit({ ...past, ...runFixture(past.runId, 4, { turnOutcome: executionTurn(4, 'retry') }),
    phase: 'followup', executions: [makeExecution({ id: 'retry' })], events: [failed, { type: 'finished', sequence: 4, timestamp: 4, execution_id: 'retry' }] });
  store.indicators.endLocalWork(token);
  assert.equal(store.indicators.get()[past.runId].completion, 'event:4');
});

test('only the bound outcome distinguishes completed turns, manual approval, auto approval and transient phases', () => {
  const planning = { planningId: 'plan', status: 'success', roles: {}, totalPlanningDuration: 0, modelDuration: 0 };
  const draft = makeSnapshot({ ...runFixture('run-1', 4, { approvalSequence: 2,
    turnOutcome: { ...planningTurn(2, 'plan'), status: 'awaiting_approval' } }),
    phase: 'awaiting_approval', planType: 'graph', config: fixtureConfig({ repository: '/repo' }),
    events: [{ type: 'created', sequence: 2, timestamp: 1, planning }] });
  assert.equal(runCompletionEvidence(draft)?.key, 'event:2');
  const lateFailure = makeSnapshot({ ...draft, events: [...draft.events,
    { type: 'planning_failed', sequence: 3, timestamp: 2, planning: { ...planning, planningId: 'retired', status: 'failed' } }] });
  assert.equal(runCompletionEvidence(lateFailure)?.key, 'event:2');
  assert.deepEqual(selectFinalOutputSources(lateFailure), [{ kind: 'planning', planningId: 'plan' }]);
  const automatic = makeSnapshot({ ...draft, config: { ...draft.config!, autoApprove: true },
    turnOutcome: { status: 'awaiting_approval', sequence: 2 } });
  assert.equal(runCompletionEvidence(automatic), undefined);
  // The bound notice, not a possibly earlier Auto Approve preference, owns the decision.
  assert.equal(runCompletionEvidence({ ...automatic, turnOutcome: draft.turnOutcome })?.key, 'event:2');
  const review = (autoApprove: boolean, approval_required?: boolean): WireSnapshot => ({
    ...draft, config: { ...draft.config!, autoApprove },
    events: [{ type: 'planner_review_finished', sequence: 2, timestamp: 1, planning, approval_required }],
  });
  assert.equal(runCompletionEvidence(review(true, true))?.key, 'event:2', 'review committed a manual gate');
  assert.equal(runCompletionEvidence(review(false, false))?.key, 'event:2');
  assert.equal(runCompletionEvidence(review(false))?.key, 'event:2');
  assert.equal(runCompletionEvidence({ ...review(false, true), turnOutcome: automatic.turnOutcome }), undefined);
  const opening = validateSnapshot(directSnapshot('run-1'));
  assert.equal(runCompletionEvidence(opening), undefined);
  assert.throws(() => validateSnapshot({ ...draft, planType: 'serial', turnOutcome: { status: 'pending' } }));
  for (const phase of ['completed', 'followup'] as const) {
    const turn = makeSnapshot({ ...draft, ...runFixture('run-1', 4, { turnOutcome: planningTurn(2, 'plan') }), phase });
    assert.equal(runCompletionEvidence(turn)?.key, 'event:2');
    assert.equal(runCompletionEvidence({ ...turn, turnOutcome: completed(2) }), undefined);
  }
  for (const phase of ['planning', 'running', 'publishing', 'merging', 'paused', 'draft', 'rejected', 'needs_attention', 'planning_failed'] as const) {
    const activity = phase === 'publishing' || phase === 'merging' ? ['publishing' as const] : [];
    assert.equal(runCompletionEvidence(makeSnapshot({ ...draft, ...runFixture('run-1', 4, { activity }), phase })), undefined, phase);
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

test('a notification tail cannot reuse an earlier reply for a later user message', () => {
  const message = (role: string, text: string) => JSON.stringify({
    type: 'message_end', message: { role, content: [{ type: 'text', text }] },
  });
  const tail = [message('user', 'First question'), message('assistant', 'Old answer'), message('user', 'Follow-up')];
  assert.equal(extractLastAssistantTextFromTranscript(tail.join('\n')), '');
  tail.push(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse',
    content: [{ type: 'text', text: 'Checking now' }] } }));
  assert.equal(extractLastAssistantTextFromTranscript(tail.join('\n')), '');
  tail.push(message('assistant', 'New answer'), 'unrelated process output');
  assert.equal(extractLastAssistantTextFromTranscript(tail.join('\n')), 'New answer');
  assert.equal(extractLastAssistantTextFromTranscript('── Final response ──\nNew answer'), 'New answer');
});

test('a notification reads one log even when the reply quotes Planner source and message events', () => {
  const assistant = (text: string) => JSON.stringify({
    type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] },
  });
  const answer = ['Example:', JSON.stringify({ type: 'pi_n_planning_source', planningId: 'example', startOffset: 0 }),
    assistant('inner example')].join('\n');
  const tail = '── Final response ──\n' + answer + '\n';
  assert.equal(extractLastAssistantTextFromTranscript(tail, true), answer);
  assert.equal(extractLastAssistantTextFromTranscript(assistant(answer) + '\n' + tail), answer);
});

test('completion banners headline the reply once and use status for an empty body', () => {
  const status = '对话已完成';
  assert.deepEqual(formatCompletionNotification('## **已修复**。\n测试通过。', status),
    { title: '已修复。', body: '测试通过。' });
  assert.deepEqual(formatCompletionNotification('已修复。', status), { title: '已修复。', body: status });
  assert.deepEqual(formatCompletionNotification('   ', status), { title: 'Pi^n', body: status });
  const prefix = '测'.repeat(79) + '🎉';
  assert.deepEqual(formatCompletionNotification(prefix + '后续内容', status), { title: prefix, body: '后续内容' });
  const words = 'Testing '.repeat(9).trimEnd();
  assert.deepEqual(formatCompletionNotification(words + ' notifications', status),
    { title: words, body: 'notifications' });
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

test('selectFinalOutputSources and resolveFinalAgentOutput read only the designated completed agent source', async () => {
  const olderExec = makeExecution({ id: 'exec-old', completedAt: 1000 });
  const newerExec = makeExecution({ id: 'exec-new', completedAt: 5000 });
  const snapshot = makeSnapshot({
    ...runFixture('run-1', 2, { turnOutcome: executionTurn(2, 'exec-new') }),
    executions: [olderExec, newerExec],
    planningId: 'plan-1',
    events: [{ sequence: 1, timestamp: 3000, type: 'created', planning_id: 'plan-1',
      planning: { planningId: 'plan-1', status: 'success', roles: {}, totalPlanningDuration: 0, modelDuration: 0 } },
      { sequence: 2, timestamp: 5000, type: 'finished', execution_id: 'exec-new' }],
  });
  const sources = selectFinalOutputSources(snapshot);
  assert.equal(sources[0].kind, 'execution');
  if (sources[0].kind === 'execution') assert.equal(sources[0].execution.id, 'exec-new');
  assert.equal(sources.length, 1, 'the earlier plan is not a second notification source');

  // A later user question owns a new answer.
  const followupSnapshot = makeSnapshot({
    ...runFixture('run-1', 2, { turnOutcome: planningTurn(2, 'plan-answer') }),
    executions: [newerExec],
    planningId: 'plan-answer',
    events: [{ sequence: 2, timestamp: 9000, type: 'graph_revised',
      planning: { planningId: 'plan-answer', status: 'success', roles: {}, totalPlanningDuration: 0, modelDuration: 0 } }],
  });
  const followupSources = selectFinalOutputSources(followupSnapshot);
  assert.equal(followupSources[0].kind, 'planning');
  if (followupSources[0].kind === 'planning') assert.equal(followupSources[0].planningId, 'plan-answer');

  const text = await resolveFinalAgentOutput('run-1', followupSnapshot, {
    async getExecutionOutput() {
      return JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Execution finished' }] } });
    },
    async getPlanningOutput() {
      return JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Review complete — ready for your feedback?' }] } });
    },
  });
  assert.equal(text, 'Review complete — ready for your feedback?');

  // The previous worker's reply must not replace a missing answer.
  let fallbackReads = 0;
  const fallbackText = await resolveFinalAgentOutput('run-1', followupSnapshot, {
    async getExecutionOutput() {
      fallbackReads++;
      return JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Fallback execution reply' }] } });
    },
    async getPlanningOutput() {
      return '';
    },
  });
  assert.equal(fallbackText, '');
  assert.equal(fallbackReads, 0);

  // A missing tail may still fall back to inline text from that exact row.
  const output = JSON.stringify({ type: 'message_end', message: { role: 'assistant',
    content: [{ type: 'text', text: 'Fallback execution reply' }] } });
  const inline = makeSnapshot({ ...snapshot, executions: [olderExec, { ...newerExec, output }] });
  const inlineReads: string[] = [];
  assert.equal(await resolveFinalAgentOutput(inline.runId, inline, {
    async getExecutionOutput(_runId, id) { inlineReads.push(id); return ''; },
    async getPlanningOutput(id) { inlineReads.push(id); return ''; },
  }), 'Fallback execution reply');
  assert.deepEqual(inlineReads, ['exec-new']);
  const clipped = { content: "inside a long answer\n" + output, leadingFragment: true };
  assert.equal(await resolveFinalAgentOutput(snapshot.runId, snapshot, {
    async getExecutionOutput() { return clipped; },
    async getPlanningOutput() { throw new Error("unexpected Planner read"); },
  }), '', 'a clipped worker reply cannot turn quoted JSON into a headline');
});

test('Compile keeps one delivery notification across live, failed and successful background reviews', () => {
  const turnOutcome = executionTurn(2, 'worker');
  const delivered = makeSnapshot({
    ...runFixture('run-1', 2, { turnOutcome }), planType: 'graph', phase: 'completed', approved: true,
    executions: [makeExecution({ id: 'worker' })],
    events: [
      { type: 'finished', execution_id: 'worker', sequence: 1, timestamp: 10 },
      { type: 'settled', sequence: 2, timestamp: 11 },
    ],
  });
  const planning = { planningId: 'review', status: 'running', roles: {}, totalPlanningDuration: 0, modelDuration: 0 };
  const live = makeSnapshot({ ...delivered, planning, planningId: planning.planningId, phase: 'planning',
    ...runFixture('run-1', 3, { live: true, active: true, activity: ['plannerRunning'], turnOutcome }),
    events: [...delivered.events, { type: 'planner_review_started', planning, sequence: 3, timestamp: 12 }],
  });
  // An activity update need not include a visible review-start row.
  const compact = validateSnapshot({ ...live, events: delivered.events });
  assert.equal(runCompletionEvidence(compact)?.key, 'event:2');
  for (const status of ['failed', 'success']) {
    const end = { ...planning, status };
    const done = makeSnapshot({ ...delivered, planning: end, planningId: end.planningId,
      ...runFixture('run-1', 4, { turnOutcome }),
      events: [...live.events, { type: 'planner_review_finished', planning: end, sequence: 4, timestamp: 13 }],
    });
    for (const first of [delivered, live, done]) {
      const store = new RunSnapshotStore(emptySnapshot);
      store.commit(makeSnapshot({ ...runFixture('run-1', 1, { active: true, live: true }), phase: 'running' }));
      assert.ok(store.commit(first));
      const indicator = () => store.indicators.get()['run-1'];
      assert.equal(indicator().completion, 'event:2');
      store.indicators.clearRunUnread('run-1');
      if (first === delivered) assert.ok(store.commit(live));
      if (first !== done) assert.ok(store.commit(done));
      const renamed = { type: 'conversation_renamed', title: 'Reviewed work', sequence: 5, timestamp: 14 };
      assert.ok(store.commit({ ...done, title: renamed.title, ...runFixture('run-1', 5, { turnOutcome }),
        events: [...done.events, renamed] }));
      assert.equal(indicator().completion, 'event:2');
      assert.equal(indicator().unread, false);
      assert.deepEqual(runCompletionEvidence(done)?.source, { kind: 'execution', executionId: 'worker' });
      assert.equal(runCompletionEvidence(optimisticProjection(done, { ...done, paused: true }, true)), undefined);
    }
  }
});

test('a snapshot delta cannot drop, forge or backdate a pending turn outcome', () => {
  const base = makeSnapshot({ ...runFixture('run-1', 2),
    events: [{ type: 'settled', sequence: 2, timestamp: 1 }] });
  const update = (turnOutcome?: unknown) => applySnapshotDelta(base, 'base', 'new', {
    baseVersion: 'base', version: 'new', afterSequence: 2, events: [],
    removed: turnOutcome ? [] : ['turnOutcome'], set: turnOutcome ? { turnOutcome } : {},
  });
  for (const invalid of [undefined, { status: 'other' }, { status: ['failed'] },
    { status: 'completed', sequence: 3 }, { status: 'pending', sequence: 1 }]) {
    assert.throws(() => update(invalid), /Invalid (pending|turn) outcome/);
  }
  assert.throws(() => update({ status: 'failed', sequence: 2 }), /Inconsistent snapshot at same cursor/);
  const advanced = runFixture('run-1', 3, { turnOutcome: { status: 'failed', sequence: 2 } });
  assert.equal(applySnapshotDelta(base, 'base', 'new', {
    baseVersion: 'base', version: 'new', afterSequence: 2, events: [], removed: [],
    set: { eventCursor: 3, capabilities: advanced.capabilities, turnOutcome: advanced.turnOutcome },
  }).turnOutcome.status, 'failed');
});

test('completion notifications keep the delivery before a Planner review that committed after a worker even if their clocks disagree', async () => {
  const planning = { planningId: 'review', status: 'success', createdAt: 100, roles: {}, totalPlanningDuration: 0, modelDuration: 0 };
  const snapshot = makeSnapshot({ ...runFixture('run-1', 5, { turnOutcome: executionTurn(4, 'worker') }),
    planType: 'graph', planning, executions: [makeExecution({ id: 'worker', completedAt: 900 })],
    events: [{ type: 'finished', execution_id: 'worker', sequence: 4, timestamp: 900 },
      { type: 'planner_review_finished', planning, sequence: 5, timestamp: 800 }] });
  assert.equal(runCompletionEvidence(snapshot)?.key, 'event:4');
  const answer = (text: string) => JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  assert.equal(await resolveFinalAgentOutput(snapshot.runId, snapshot, {
    async getExecutionOutput(_run, id) { return answer(id); },
    async getPlanningOutput(id) { return answer(id); },
  }), 'worker');

  const merged = { ...snapshot, ...runFixture(snapshot.runId, 7, { workbench: publication, turnOutcome: executionTurn(7, 'merge') }),
    mergers: [makeExecution({ mergerTarget: { kind: 'publication' }, id: 'merge', completedAt: 700 })],
    events: [...snapshot.events, { type: 'merger_finished', execution_id: 'merge', sequence: 6, timestamp: 700 },
      { type: 'publication_completed', sequence: 7, timestamp: 720 }] };
  assert.equal(runCompletionEvidence(merged)?.key, 'event:7');
  assert.equal(await resolveFinalAgentOutput(merged.runId, merged, {
    async getExecutionOutput(_run, id) { return { content: "fragment\n" + answer(id), leadingFragment: true }; },
    async getPlanningOutput(id) { return answer(id); },
  }), 'merge');
});

test('completion notifications never reuse an abandoned Planner reply after an edit', async () => {
  const planning = { planningId: 'old', status: 'success', createdAt: 100, roles: {}, totalPlanningDuration: 0, modelDuration: 0 };
  for (const whole of [true, false]) {
    const snapshot = makeSnapshot({ ...runFixture('run-1', 2), planType: 'graph', planning, phase: 'awaiting_approval',
      plannerHistory: { removedPlanningIds: whole ? ['old'] : [], removedInputSequences: [], replacements: [],
        prefixes: whole ? [] : [{ planning_id: 'old', request_id: 'edited', end_offset: 500 }] },
      events: [{ type: 'graph_revised', planning, sequence: 1, timestamp: 100 },
        { type: 'planner_conversation_edited', sequence: 2, timestamp: 200, planner_cut: {
          replacement: { planning_id: 'new', request_id: 'edit-489' },
          removed_planning_ids: whole ? ['old'] : [], removed_input_sequences: [],
          prefix: whole ? undefined : { planning_id: 'old', request_id: 'edited', end_offset: 500 },
        } }] });
    assert.equal(runCompletionEvidence(snapshot), undefined);
    assert.deepEqual(selectFinalOutputSources(snapshot), []);
    assert.equal(runCompletionEvidence({ ...snapshot, turnOutcome: planningTurn(1, 'old') }), undefined);
    const next = { ...snapshot, ...runFixture(snapshot.runId, 3, { turnOutcome: executionTurn(3, 'exec-1') }),
      phase: 'completed' as const, executions: [makeExecution()],
      events: [...snapshot.events, { type: 'finished', sequence: 3, timestamp: 300, execution_id: 'exec-1' }] };
    assert.deepEqual(selectFinalOutputSources(next).map(source => source.kind), ['execution']);
  }
});

test('late Planner settlement cannot select a cut log as the notification source', async () => {
  const planning = { planningId: 'old', status: 'success', roles: {}, totalPlanningDuration: 0, modelDuration: 0 };
  const reads: string[] = [];
  for (const end_offset of [undefined, 0, 500]) {
    const snapshot = makeSnapshot({ ...runFixture('run-1', 2), planning, phase: 'awaiting_approval', planType: 'graph',
      plannerHistory: { removedPlanningIds: [], removedInputSequences: [], replacements: [],
        prefixes: [{ planning_id: 'old', end_offset }] }, events: [
      { type: 'planner_conversation_edited', sequence: 1, timestamp: 1, planner_cut: {
        replacement: { planning_id: 'new', request_id: 'edit-510' },
        removed_planning_ids: [], removed_input_sequences: [], prefix: { planning_id: 'old', end_offset },
      } },
      { type: 'planner_review_finished', planning, sequence: 2, timestamp: 2 },
    ] });
    assert.equal(runCompletionEvidence(snapshot), undefined);
    assert.deepEqual(selectFinalOutputSources(snapshot), []);
    assert.equal(runCompletionEvidence({ ...snapshot, turnOutcome: planningTurn(2, 'old') }), undefined);
    await resolveFinalAgentOutput(snapshot.runId, snapshot, {
      async getPlanningOutput(id) { reads.push(id); return ''; },
      async getExecutionOutput() { return ''; },
    });
  }
  assert.deepEqual(reads, []);
});

test('completion notifications skip execution attempts superseded by an edit or retry', async () => {
  const snapshot = makeSnapshot({
    ...runFixture('run-1', 2, { workbench: publication, turnOutcome: executionTurn(1, 'current') }),
    events: [{ type: 'finished', sequence: 1, timestamp: 1000, execution_id: 'current' },
      { type: 'merger_finished', sequence: 2, timestamp: 2000, execution_id: 'superseded' }],
    executions: [makeExecution({ id: 'current', completedAt: 1000 })],
    mergers: [makeExecution({ mergerTarget: { kind: 'publication' }, id: 'superseded', completedAt: 2000 })],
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

test('v1 delivery never searches the transcript without a valid bound source', async () => {
  const published = makeSnapshot({ ...runFixture('run-1', 17, { turnOutcome: completed(15, { sequence: 15 }) }),
    executions: [makeExecution({ id: 'previous' })],
    events: [{ type: 'finished', sequence: 11, timestamp: 20, execution_id: 'previous' },
      { type: 'publication_completed', sequence: 14, timestamp: 10 }, { type: 'settled', sequence: 15, timestamp: 10 }] });
  const reads: string[] = [];
  const fetcher = {
    async getExecutionOutput(_run: string, id: string) { reads.push(id); return ''; },
    async getPlanningOutput(id: string) { reads.push(id); return ''; },
  };
  assert.equal(runCompletionEvidence(published)?.key, 'event:15');
  assert.equal(runCompletionEvidence(published)?.source, undefined);
  assert.equal(await resolveFinalAgentOutput(published.runId, published, fetcher), '');
  const bound = { ...published, turnOutcome: executionTurn(15, 'previous') };
  const store = new RunSnapshotStore(emptySnapshot);
  assert.ok(store.commit(makeSnapshot({ ...runFixture(bound.runId, 13, { active: true, live: true }), phase: 'running' })));
  const invalid: unknown[] = [
    { ...bound, capabilities: { ...bound.capabilities, runId: 'foreign' } },
    { ...bound, eventCursor: 18 }, { ...bound, turnOutcome: completed(15) },
    { ...bound, turnOutcome: executionTurn(15, 'absent') },
    { ...bound, turnOutcome: { ...bound.turnOutcome, sequence: 14 } },
    { ...bound, turnOutcome: { ...bound.turnOutcome, status: 'stopped' } },
    { ...bound, executionHistory: { retiredIds: [], removedInputSequences: [], editSequences: [16],
      prefixes: [{ executionId: 'previous', editSequence: 16, endOffset: 1, editable: false }] } },
    optimisticProjection(bound, { ...bound, paused: true }, true),
  ];
  for (const key of ['capabilities', 'canResume', 'canContinuePlanner', 'turnOutcome', 'activityFacts', 'eventCursor']) {
    const old = { ...bound } as Record<string, unknown>;
    delete old[key];
    invalid.push(old);
  }
  for (const snapshot of invalid as Snapshot[]) {
    assert.equal(runCompletionEvidence(snapshot), undefined);
    assert.deepEqual(selectFinalOutputSources(snapshot), []);
    assert.equal(await resolveFinalAgentOutput(bound.runId, snapshot, fetcher), '');
  }
  const preview = optimisticProjection(bound, { ...bound, paused: true }, true);
  assert.equal(store.commit(preview), false);
  const stale = { ...bound } as Partial<WireSnapshot>;
  delete stale.turnOutcome;
  assert.equal(store.commit(stale as Snapshot), false);
  assert.equal(store.indicators.get()[bound.runId].completion, undefined);
  assert.ok(store.commit(bound));
  assert.equal(store.indicators.get()[bound.runId].completion, 'event:15');
  assert.deepEqual(reads, []);
});

test('a replayed settlement behind a hidden cursor is history, not a fresh completion after restart', () => {
  const runId = 'recovered';
  const result = makeSnapshot({ ...runFixture(runId, 17, { turnOutcome: executionTurn(15, 'worker') }),
    executions: [makeExecution({ id: 'worker' })], events: [
      { type: 'finished', sequence: 11, timestamp: 10, execution_id: 'worker' },
      { type: 'publication_completed', sequence: 14, timestamp: 12 },
      { type: 'settled', sequence: 15, timestamp: 12 },
    ] });
  const store = new RunSnapshotStore(emptySnapshot);
  store.seedSummaries([{ runId, phase: 'publishing', live: true, lastSequence: 13, repository: '/repo', title: 'Delivery' }], store.capture());
  store.commit(result);
  const indicator = () => store.indicators.get()[runId];
  assert.equal(indicator().completion, 'event:15');
  assert.equal(indicator().unread, true);
  store.indicators.clearRunUnread(runId);
  const replay = makeSnapshot({ ...result, ...runFixture(runId, 19, { turnOutcome: result.turnOutcome }),
    executions: [makeExecution({ id: 'worker', outputBytes: 500 })],
    events: [...result.events, { type: 'settled', sequence: 18, timestamp: 15 }] });
  store.commit(replay);
  assert.equal(indicator().unread, false);
  assert.equal(indicator().completion, 'event:15');
  for (const staleRead of [false, true]) {
    const restarted = new RunSnapshotStore(emptySnapshot);
    restarted.seedSummaries([{ runId, phase: 'running', live: true, lastSequence: 17, repository: '/repo', title: 'Known' }], restarted.capture());
    // Opening an older named observation must not lower the known baseline.
    if (staleRead) assert.ok(restarted.commit(makeSnapshot({
      ...runFixture(runId, 13, { live: true, active: true, activity: ['publishing'] }), phase: 'publishing',
    })));
    assert.ok(restarted.commit(replay));
    assert.equal(restarted.indicators.get()[runId].completion, undefined);
    assert.equal(restarted.indicators.get()[runId].unread, false);
  }
});

test('a stop request is not a result; a stopped outcome is unread but silent', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const running = makeSnapshot({ ...runFixture('run-1', 1, { live: true, active: true }), phase: 'running' });
  store.commit(running);
  const indicator = () => store.indicators.get()[running.runId];
  store.commit({ ...running, ...runFixture(running.runId, 2), stopRequested: true,
    events: [{ type: 'stop_requested', sequence: 2, timestamp: 1 }] });
  assert.equal(indicator().unread, false);
  store.commit(makeSnapshot({ ...runFixture(running.runId, 3, { turnOutcome: { status: 'stopped', sequence: 3 } }),
    phase: 'needs_attention', events: [{ type: 'failed', sequence: 3, timestamp: 1 }] }));
  assert.equal(indicator().unread, true);
  assert.equal(indicator().completion, undefined);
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
      reply: '**Done**. Do you want me to rebuild the bundle?',
      status: 'Conversation completed',
      runId: 'run-42',
      sound: false,
      foregroundReason: 'otherConversation',
    });
    assert.equal(sent, true);
    assert.deepEqual(calls, [{
      cmd: 'send_desktop_notification',
      args: {
        title: 'Done.',
        body: 'Do you want me to rebuild the bundle?',
        runId: 'run-42',
        sound: false,
        foregroundReason: 'otherConversation',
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

test('desktop task submission and settings save leave permission to notification delivery', async () => {
  const calls: string[] = [];
  await withDesktopGlobal(async (cmd) => {
    calls.push(cmd);
    return 'granted';
  }, async () => {
    prepareBrowserNotifications();
    assert.deepEqual(calls, []);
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

test('browser notifications require permission and an unfocused tab or another open conversation', async () => {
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
      // A focused tab stays quiet for the current conversation.
      host.document = { hidden: false, visibilityState: 'visible', hasFocus: () => true };
      assert.equal(await sendCompletionNotification({ reply: 'Ready?', status: 'Conversation completed' }), false);
      assert.equal(await sendCompletionNotification({ reply: 'Ready?', status: 'Conversation completed', foregroundReason: 'otherWorkspace' }), false);
      assert.equal(created.length, 0);

      // Unfocused tab + granted permission: sent with sound option and click callback.
      const clickedRuns: Array<string | undefined> = [];
      host.document = { hidden: false, visibilityState: 'visible', hasFocus: () => false };
      assert.equal(
        await sendCompletionNotification({
          reply: 'Ready?',
          status: 'Conversation completed',
          runId: 'run-7',
          sound: false,
          onClick: (runId) => clickedRuns.push(runId),
        }),
        true,
      );
      assert.equal(created.length, 1);
      assert.equal(created[0].title, 'Ready?');
      assert.equal(created[0].body, 'Conversation completed');
      assert.equal(created[0].silent, true);
      created[0].instance.onclick?.();
      assert.deepEqual(clickedRuns, ['run-7']);
      assert.equal(created[0].instance.closed, true);

      host.document = { hidden: false, visibilityState: 'visible', hasFocus: () => true };
      const other = { reply: 'Another?', status: 'Conversation completed', runId: 'run-8', foregroundReason: 'otherConversation' } as const;
      assert.equal(await sendCompletionNotification(other), true);
      FakeNotification.permission = 'denied';
      assert.equal(await sendCompletionNotification(other), false);
      assert.equal(created.length, 2);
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
  const snapshot = makeSnapshot({
    ...runFixture('run-abort', 2, { turnOutcome: executionTurn(2, 'exec-1') }),
    planningId: 'plan-1', executions: [makeExecution({ output: 'Should not return fallback when aborted' })],
    events: [{ type: 'finished', sequence: 2, timestamp: 200, execution_id: 'exec-1' }],
  });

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
  assert.equal(controller.signal.aborted, true, 'the bound execution tail was actually requested');
  assert.equal(planningCalls, 0);
});

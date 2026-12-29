import assert from 'node:assert/strict';
import { test } from 'node:test';
import { advanceCursor } from './fixtures/wire-snapshot.ts';
import { runFixture } from './fixtures/run-snapshot.ts';
import { executionFixture } from './fixtures/execution.ts';
import { activeLocalNodeMessages, branchEditedMessageEntries, buildConversationTurns, claimRecordedTurns, findBranchTargetIndex, indexConversationBranch, nodeConversationExecutions, executionIdForMessage, sessionEntriesAfterNodeEdit, versionsForEdit, type ConversationTurnShape } from '../src/services/conversationBranch.ts';
import { emptySnapshot, type ChatMessage, type GraphEvent, type Snapshot } from '../src/types.ts';
import { indexExecutionEvents } from '../src/services/executionIndex.ts';
import { applySnapshotDelta, validateSnapshot } from '../src/services/snapshotDelta.ts';
import { projectNodeMessages, projectSerialTurns } from '../src/features/workbench/selectors/conversationProjection.ts';
import { indexTranscriptSteers } from '../src/features/workbench/selectors/transcriptSteers.ts';
import { projectWithdrawnSteers } from '../src/lib/pendingSteers.ts';
import { inlineSteerKey, newExecutionSteer, withoutSteerIdentity } from '../src/lib/steerDelivery.ts';

function activeEvents(state: Snapshot, node: string) {
  const branch = indexConversationBranch(state);
  return branch.index.byNode.get(node)?.filter(e => branch.keep(node, e)) ?? [];
}

const publication = { kind: 'publication' as const };
const composition = { kind: 'node' as const, value: 'task' };
const task = { id: 'task', task: 'Start' };
const work = executionFixture({ id: 'e', node: task.id, sessionId: 's', status: 'running', startedAt: 10, completedAt: null });

test('Direct and node projections share message claims and transcript identity without leaking Merger steers', () => {
  const node = { id: 'merger', task: 'original' };
  const attempt = { ...work, id: 'work', node: node.id, startedAt: 1 };
  const state: Snapshot = { ...emptySnapshot, runId: 'run', originalGoal: 'original', graph: { nodes: [node], edges: [] },
    executions: [attempt], mergers: [{ ...attempt, id: 'publish', mergerTarget: publication }], events: [
      { sequence: 1, timestamp: 1, type: 'node_messaged', queued: true, instruction: 'follow-up', node: node.id },
      { sequence: 2, timestamp: 2, type: 'started', execution: attempt, message_sequences: [1] },
      { sequence: 3, timestamp: 3, type: 'steered', execution_id: 'work', node: node.id, request_id: 'a', instruction: 'same' },
      { sequence: 4, timestamp: 4, type: 'steered', execution_id: 'work', node: node.id, request_id: 'b', instruction: 'same' },
    ] };
  const local: ChatMessage = { id: 'local', role: 'user', node: node.id, runId: 'run', text: 'same', executionId: 'work',
    delivery: 'steered', steerRequestId: 'b', files: [{ name: 'note.txt' }] };
  const input = { state, index: indexExecutionEvents(state.events), effectiveMessages: [local] };
  const messages = projectNodeMessages(input, node.id, false);
  const turns = projectSerialTurns(input, node, state.executions);
  assert.equal(turns[0].userMessage.text, 'original');
  assert.deepEqual(turns[0].executions, []);
  assert.deepEqual(turns[1].executions, [attempt]);
  assert.deepEqual(turns[1].steerMessages, messages.slice(1));
  assert.deepEqual(messages.map(m => m.id), ['event-1', 'event-3', 'local']);
  assert.deepEqual(messages.map(m => m.timestamp), [1, 3, 4]);
  assert.equal(input.effectiveMessages[0], local);
  const marker = { key: inlineSteerKey(local)!, requestId: 'b', executionId: 'work', text: 'same', afterOffset: 0, occurrence: 1 };
  const project = indexTranscriptSteers(input.index, turns, [marker]);
  const { transcript, fallbackSteers } = project(attempt, true, {}, new Set());
  assert.deepEqual(transcript.inlineUserTurnRequestIds, ['a', 'b']);
  assert.deepEqual(transcript.inlineSteerAttachments[1].files, local.files);
  assert.deepEqual(transcript.liveSteers, [marker]);
  assert.equal(fallbackSteers.length, 2);
  assert.equal(project(attempt, false, {}, new Set()).transcript, transcript, 'expanding does not rebuild transcript inputs');
  const merged = { ...state, events: [...state.events, { sequence: 5, timestamp: 5, type: 'steered', node: node.id,
    execution_id: 'publish', instruction: 'publication', request_id: 'publication' }] };
  const mixed = { ...input, state: merged, index: indexExecutionEvents(merged.events) };
  assert.deepEqual(projectNodeMessages(mixed, node.id, false), messages);
  assert.deepEqual(projectNodeMessages(mixed, node.id, publication).map(message => message.text), ['publication']);
  assert.deepEqual(projectSerialTurns(mixed, node, state.executions), turns,
    'the Direct projection cannot adopt a same-named Merger receipt as a follow-up');
  const optimistic: ChatMessage = { ...local, id: 'merger-only', conversationKind: 'merger', executionId: 'publish', text: 'local merger' };
  assert.deepEqual(projectSerialTurns({ ...input, effectiveMessages: [local, optimistic] }, node, state.executions), turns);
});

test('Direct replay keeps image-only openings and follow-ups without using the sidebar label', () => {
  const node = { id: 'task', task: '' };
  const image = { type: 'image' as const, mimeType: 'image/png', data: 'AAAA' };
  const second = { ...image, data: 'BBBB' };
  const state: Snapshot = { ...emptySnapshot, runId: 'run', originalGoal: '', graph: { nodes: [node], edges: [] }, events: [
    { sequence: 1, timestamp: 1, type: 'direct_opened', images: [image] },
    { sequence: 2, timestamp: 2, type: 'invalidated', target: node.id, human: true, instruction: '', images: [second] },
  ] };
  const fallback: ChatMessage = { id: 'msg-initial-goal', role: 'user', text: 'Run title' };
  for (const effectiveMessages of [[], [fallback]]) {
    const turns = projectSerialTurns({ state, index: indexExecutionEvents(state.events), effectiveMessages }, node, []);
    assert.deepEqual(turns.map(({ userMessage }) => [userMessage.text, userMessage.images]), [['', [image]], ['', [second]]]);
  }
});

test('Direct keeps the original image-only version when an edited opening is reloaded', () => {
  const node = { id: 'task', task: 'replacement' };
  const image = { type: 'image' as const, mimeType: 'image/png', data: 'AAAA' };
  const state: Snapshot = { ...emptySnapshot, runId: 'run', originalGoal: node.task, graph: { nodes: [node], edges: [] }, events: [
    { sequence: 1, timestamp: 1, type: 'direct_opened', images: [image] },
    { sequence: 2, timestamp: 2, type: 'started', execution: { node: node.id, id: 'first' } },
    { sequence: 3, timestamp: 3, type: 'conversation_edited', target: node.id, first_turn: true,
      from_event_sequence: 2, from_execution_id: 'first', old_instruction: '', instruction: node.task },
  ] };
  const [turn] = projectSerialTurns({ state, index: indexExecutionEvents(state.events), effectiveMessages: [] }, node, []);
  assert.equal(turn.userMessage.images, undefined);
  assert.deepEqual(turn.userMessage.versions?.map(v => [v.text, v.images]), [['', [image]], [node.task, undefined]]);
});

test('replaying a Direct opening retry never restores removed or replaced images', () => {
  const node = { id: 'task', task: 'same' };
  const image = { type: 'image' as const, mimeType: 'image/png', data: 'AAAA' };
  for (const images of [undefined, [{ ...image, data: 'BBBB' }]]) {
    const state: Snapshot = { ...emptySnapshot, runId: 'run', originalGoal: 'same', graph: { nodes: [node], edges: [] }, events: [
      { sequence: 1, timestamp: 1, type: 'direct_opened', images: [image] },
      { sequence: 2, timestamp: 2, type: 'conversation_edited', target: node.id, first_turn: true, instruction: 'same', images },
    ] };
    const input = { state, index: indexExecutionEvents(state.events), effectiveMessages: [] };
    const [turn] = projectSerialTurns(input, node, []);
    assert.deepEqual(turn.userMessage.images, images);
    assert.equal(turn.userMessage.timestamp, 2);
  }
});

test('event index keeps claims scoped to a node and pending edits unbound across output-only snapshots', () => {
  const edit: GraphEvent = { sequence: 2, timestamp: 2, type: 'conversation_edited', target: 'a' };
  const index = indexExecutionEvents([edit,
    { sequence: 3, timestamp: 3, type: 'started', execution: { id: 'other', node: 'b' }, message_sequences: [1] },
    { sequence: 4, timestamp: 4, type: 'started', execution: { id: 'correct', node: 'a' }, message_sequences: [1] },
  ]);
  assert.equal(index.executionId({}, { sequence: 1, timestamp: 1, type: 'node_messaged', queued: true, node: 'a', instruction: 'queued' }), 'correct');
  const node = { status: 'dirty' as const, revision: 1, instruction: '', head: null, error: null };
  assert.equal(index.executionId({ a: { ...node, pendingMessages: [{ sequence: 2, instruction: 'edit' }] } }, edit), undefined);
  assert.equal(index.executionId({ a: node }, edit), 'correct');
});

const started: GraphEvent = { type: 'started', sequence: 1, timestamp: 10, execution: work };
const run: Snapshot = { ...emptySnapshot, runId: 'r', planType: 'graph', approved: true, graph: { nodes: [task], edges: [] },
  originalGoal: task.task, executions: [work] };
const image = (data: string) => ({ type: 'image' as const, data, mimeType: 'image/png' });
const pending = (id: string, i: number): ChatMessage => ({
  id: `msg-${id}`, steerRequestId: id, role: 'user', text: 'Repeat', runId: run.runId, node: task.id,
  delivery: 'steered', executionId: work.id, ...(i % 2 ? { images: [image(id)] } : { files: [{ name: id }] }),
});
const sent = (id: string, i: number): GraphEvent => ({
  type: 'steered', sequence: i + 2, timestamp: i + 11, node: task.id, execution_id: work.id,
  request_id: id, instruction: 'Repeat', images: i % 2 ? [image(id)] : undefined,
});
function projection(events: GraphEvent[], locals: ChatMessage[], snapshot = run) {
  const { state, messages } = projectWithdrawnSteers({ ...snapshot, events }, locals);
  return { state, index: indexExecutionEvents(state.events), effectiveMessages: messages };
}
const idsOf = (rows: ChatMessage[]) => rows.map(row => row.steerRequestId);

test('anonymous passive and edited turns leave every new equal-text Steer visible until its own receipt', () => {
  const old = { ...work, id: 'old', startedAt: 1 };
  const passive: GraphEvent = { type: 'node_messaged', node: task.id, sequence: 1, timestamp: 1, instruction: 'Repeat', queued: true };
  const edit: GraphEvent = { type: 'conversation_edited', target: task.id, nodes: [task.id], sequence: 2, timestamp: 8,
    instruction: 'Repeat', from_execution_id: old.id, from_event_sequence: 1, first_turn: false };
  for (let n = 1; n <= 8; ++n) {
    const ids = Array.from({ length: n }, (_, i) => `request-${i}`);
    for (const input of [
      projection([passive, { ...started, sequence: 2, message_sequences: [1] }], ids.map(pending)),
      projection([{ ...started, execution: old }, edit, { ...started, sequence: 3 }], ids.map(pending),
        { ...run, executions: [old, work], supersededExecutionIds: [old.id] }),
    ]) {
      const rows = projectNodeMessages(input, task.id, false);
      assert.deepEqual(idsOf(rows), [undefined, ...ids]);
      assert.equal(rows[0].files, undefined);
      assert.equal(rows[0].images, undefined);
      assert.deepEqual(idsOf(projectSerialTurns(input, task, [work]).flatMap(turn => turn.steerMessages ?? [])), ids);
    }
  }
});

test('stopping leaves submitted, queued, uncertain and late consumed cards visible until an exact withdrawal', () => {
  const stopped = { ...work, status: 'paused' };
  const ids = ['submitted', 'queued', 'accepted', 'unknown', 'consumed'];
  const status = (request_id: string, sequence: number, value = request_id): GraphEvent => ({
    type: 'node_steer_status', execution_id: work.id, request_id, status: value, sequence, timestamp: sequence,
  });
  const events = [started, ...ids.map(sent), status('queued', 7), status('accepted', 8), status('unknown', 9),
    status('consumed', 10, 'queued'), { sequence: 11, timestamp: 11, type: 'execution_stop_requested', execution_ids: [work.id] },
    status('consumed', 12)];
  for (const local of [ids.map(pending), []]) {
    for (const withdrawn of [false, true]) {
      const input = projection(withdrawn ? [...events, status('queued', 13, 'withdrawn'),
        { sequence: 14, timestamp: 14, type: 'steers_withdrawn', execution_id: work.id, message_sequences: [3] }] : events,
        local, { ...run, executions: [stopped] });
      const expected = withdrawn ? ids.filter(id => id !== 'queued') : ids;
      assert.deepEqual(idsOf(projectNodeMessages(input, task.id, false)), expected);
      const turns = projectSerialTurns(input, task, [stopped]);
      const select = indexTranscriptSteers(input.index, turns, []);
      for (const expanded of [false, true]) {
        const windows = { e: { start: 0, visibleRequests: new Set<string>(), steerOffsets: {}, steerOffsetsAuthoritative: true } };
        const { fallbackSteers } = select(stopped, expanded, windows, new Set());
        assert.deepEqual(idsOf(fallbackSteers.filter(row => row.position).map(row => row.steer)), expected);
      }
    }
  }
});

test('all withdrawal subsets preserve the submitted ID vector across optimistic, persisted and cold projections', () => {
  for (let n = 1; n <= 8; ++n) {
    const ids = Array.from({ length: n }, (_, i) => `request-${i}`);
    const events = [started, ...ids.map(sent)];
    const local = ids.map(pending);
    const persisted = local.slice().reverse().map(row => ({ ...row, text: 'rewritten' }));
    const withImage = new Set(ids.filter((_, i) => i % 2));
    const mid = projection(events.slice(0, 1 + Math.floor(n / 2)), local);
    assert.deepEqual(idsOf(projectNodeMessages(mid, task.id, false)), ids);
    for (let mask = 0; mask < 1 << n; ++mask) {
      const expected = ids.filter((_, i) => !(mask & (1 << i)));
      const recalls = ids.flatMap((request_id, i) => mask & (1 << i) ? [{
        type: 'node_steer_status', sequence: n + 2 + i, timestamp: 20, execution_id: work.id, request_id, status: 'withdrawn',
      }] : []);
      for (const entries of [local, persisted, []]) {
        const input = projection([...events, ...recalls], entries);
        const rows = projectNodeMessages(input, task.id, false);
        assert.deepEqual(idsOf(rows), expected);
        assert.deepEqual(rows.map(row => row.images?.[0].data ?? row.files?.[0].name),
          expected.map(id => entries.length || withImage.has(id) ? id : undefined));
      }
      const foreign = projection([...events, ...recalls.map(row => ({ ...row, execution_id: 'other' }))], []);
      assert.deepEqual(idsOf(projectNodeMessages(foreign, task.id, false)), ids);
    }
  }
});

test('exact scoped receipts bind a racing intervention once, including a withdrawal before the local kind changes', () => {
  const local: ChatMessage = { ...pending('race', 0), delivery: undefined, executionId: undefined };
  const submission = { ...sent('race', 0), instruction: 'rewritten' };
  const events = [started, submission];
  const before = projection(events, [local]);
  const [row] = projectNodeMessages(before, task.id, false);
  assert.deepEqual([row.id, row.delivery, row.executionId, row.files], [local.id, 'steered', work.id, local.files]);
  assert.deepEqual(idsOf(projectSerialTurns(before, task, [work])[0].steerMessages ?? []), ['race']);
  const recall: GraphEvent = { type: 'node_steer_status', sequence: 3, timestamp: 3, execution_id: work.id, request_id: 'race', status: "withdrawn" };
  const after = projection([...events, recall], [local, { ...local, node: 'unrelated' }]);
  assert.deepEqual(projectNodeMessages(after, task.id, false), []);
  assert.deepEqual(after.effectiveMessages.map(row => row.node), ['unrelated']);
});

test('request and event sequence identities cannot transfer local files or edits by equal text', () => {
  const prior = sent('old', 0);
  const named = pending('new', 0);
  const local: ChatMessage = { ...named, id: 'local', steerRequestId: undefined, files: undefined };
  const other = { ...sent('new', 1), execution_id: 'other' };
  const locals: ChatMessage[] = [
    named, { ...named, role: 'assistant' }, { ...named, node: 'wrong' }, { ...named, plannerSteerId: 'plan' },
    { ...local, id: 'event-99' }, { ...local, delivery: 'node_messaged' }, { ...local, images: [image('x')] },
    { ...local, files: named.files }, { ...local, delivery: undefined, versions: [{ id: 'v', text: 'edit', timestamp: 1 }] },
  ];
  assert.equal(claimRecordedTurns(locals, [prior, other, sent('different', 2)]).size, 0);
  assert.equal(claimRecordedTurns(locals, [sent('new', 0)]).get(2), named);
  const sequence = { ...local, id: 'event-2', text: 'rewritten', files: named.files };
  const input = projection([started, prior], [named]);
  assert.deepEqual(projectNodeMessages(input, task.id, false).map(row => row.id), ['event-2', 'msg-new']);
  assert.equal(findBranchTargetIndex([named], sequence), -1);
  const overlap = [named, sequence];
  assert.equal(claimRecordedTurns(overlap, [sent('new', 0)]).get(2), named);
  assert.deepEqual(overlap, []);
  assert.equal(claimRecordedTurns([sequence, local], [prior]).get(2), sequence);
  assert.equal(claimRecordedTurns([local], [sent('different', 0)]).size, 0);
  assert.equal(claimRecordedTurns([{ ...local, images: [image('other')] }], [{ ...prior, images: [image('a')] }]).size, 0);
});

test('many identical rewritten sends hand off by ID in Direct, task and Merger, including overlapping views', () => {
  const ids = Array.from({ length: 2048 }, (_, i) => `r-${i}`);
  const events = [started, ...ids.map(sent)];
  const retry = { ...work, id: 'retry', attempt: 2 };
  const local = ids.map(pending).reverse().map(row => ({ ...row, text: 'rewritten' }));
  const visibleRequests = new Set(ids.slice().reverse());
  for (const merger of [false, true]) {
    const state = merger ? { ...run, executions: [], mergers: [{ ...work, mergerTarget: publication }] } : { ...run, executions: [work, retry] };
    const entries = merger ? local.map(row => ({ ...row, conversationKind: 'merger' as const })) : local;
    for (const copies of [entries, entries.slice(512), []]) {
      const input = projection(events, copies, state);
      const rows = projectNodeMessages(input, task.id, merger && publication);
      assert.deepEqual(idsOf(rows), ids);
      if (!merger) {
        const [initial] = projectSerialTurns(input, task, state.executions);
        assert.deepEqual(idsOf(initial.steerMessages ?? []), ids);
        assert.deepEqual(initial.executions, [work, retry]);
      }
      const select = indexTranscriptSteers(input.index, [{ id: 't', isInitial: true, executions: [work], steerMessages: rows }], []);
      const { transcript, fallbackSteers } = select(work, true, { e: { visibleRequests, start: 0 } }, new Set());
      assert.deepEqual(transcript.inlineUserTurnRequestIds, ids);
      assert.equal(fallbackSteers.filter(row => row.position !== null).length, 0);
      assert.deepEqual(select(retry, true, {}, new Set()).fallbackSteers, []);
    }
  }
});

test('same display names do not merge unrelated conflicts or optimistic continuations', () => {
  const node = 'planner';
  const first = { ...work, node, id: 'publication', mergerTarget: publication };
  const second = { ...work, node, id: 'composition', mergerTarget: composition };
  const renamed = { ...first, node: 'renamed', id: 'renamed' };
  const local = [first, second].map(merger => ({
    ...pending('pending-' + merger.id, 0), node, delivery: undefined, executionId: undefined,
    conversationKind: 'merger' as const, mergerPredecessorId: merger.id,
  }));
  const events = [first, second, renamed].map((item, i) => ({
    ...sent(item.id, i), node: item.node, execution_id: item.id,
  }));
  const input = projection(events, local, { ...run, mergers: [first, second, renamed] });
  assert.deepEqual(idsOf(projectNodeMessages(input, node, publication)), ['publication', 'renamed', 'pending-publication']);
  assert.deepEqual(idsOf(projectNodeMessages(input, node, composition)), ['composition', 'pending-composition']);
  assert.deepEqual(projectNodeMessages(input, node, false), []);
});

test('a replacement Merger never inherits local input from a retired conflict', () => {
  const node = 'merge:task';
  const old = { ...work, id: 'old-helper', node, status: 'failed', mergerTarget: composition };
  const current = { ...work, id: 'new-helper', node, mergerTarget: composition };
  const events: GraphEvent[] = [
    { ...sent('old', 0), node, execution_id: old.id },
    { ...sent('continued', 1), type: 'merger_continued', node, previous_execution_id: 'earlier', execution_id: old.id },
    { ...sent('live', 2), node, execution_id: current.id },
  ];
  const copy = (id: string, executionId?: string, mergerPredecessorId?: string): ChatMessage => ({
    ...pending(id, 0), node, conversationKind: 'merger', executionId, mergerPredecessorId, delivery: executionId ? 'steered' : undefined,
  });
  const local = [copy('old', old.id), copy('late', old.id), copy('continued', undefined, 'earlier'),
    copy('live', current.id), copy('pending', undefined, current.id)];
  const input = projection(events, local, { ...run, mergers: [old, current], executionHistory: {
    retiredIds: [old.id], editSequences: [], removedInputSequences: [2, 3], prefixes: [],
  } });
  const rows = projectNodeMessages(input, node, composition);
  assert.deepEqual(idsOf(rows), ['live', 'pending']);
  assert.deepEqual(rows[0].files, local[3].files);
});

test('a different Merger opening cannot acknowledge any identified send by time or contents', () => {
  const mergers = [{ ...work, mergerTarget: publication, status: 'failed', completedAt: 12 }, { ...work, mergerTarget: publication, id: 'continued', attempt: 2, startedAt: 15 }];
  const opening = { ...sent('prior', 0), type: 'merger_continued', previous_execution_id: work.id, execution_id: 'continued', timestamp: 16 };
  const copy: ChatMessage = { ...pending('opening', 0), files: undefined, conversationKind: 'merger', mergerPredecessorId: work.id, timestamp: 14,
    executionId: undefined, delivery: undefined };
  const live = { ...pending('live', 0), executionId: 'continued', timestamp: 17 };
  const input = projection([opening], [copy, live, { ...copy, id: 'next', steerRequestId: 'next', timestamp: 20 }],
    { ...run, executions: [], mergers });
  const rows = projectNodeMessages(input, task.id, publication);
  assert.deepEqual(idsOf(rows), ['prior', 'opening', 'live', 'next']);
  assert.equal(rows[0].files, undefined);
  assert.equal(rows[0].id, 'event-2');
});

test('a version resend and its recall on a Merger retry never reparent the first live request', () => {
  const retry = { ...work, id: 'retry', attempt: 2 };
  const mergers = [{ ...work, mergerTarget: publication, status: 'failed' }, { ...retry, mergerTarget: publication }];
  const state = { ...run, executions: [], mergers };
  const original = { ...pending('a', 0), executionId: retry.id, id: 'event-2' };
  const resend = newExecutionSteer(original, retry.id, 'b');
  const selected = [original, resend];
  const events = ['a', 'b'].map((id, i) => ({ ...sent(id, i), images: undefined, execution_id: retry.id }));
  for (const entries of [selected, []]) {
    const before = projection(events, entries, state);
    const rows = projectNodeMessages(before, task.id, publication);
    assert.deepEqual(idsOf(rows), ['a', 'b']);
    assert.deepEqual(projectNodeMessages(before, task.id, false), []);
    const turns = buildConversationTurns<ConversationTurnShape>({ initialTurn: { id: 't', isInitial: true, executions: [mergers[0]] },
      messages: rows, executions: mergers,
      createFollowUpTurn: (row, executions) => ({ id: row.id, isInitial: false, executions }) });
    assert.deepEqual(turns.map(turn => turn.executions.map(exec => exec.id)), [['e', 'retry']]);
    const after = projection([...events, { type: 'node_steer_status', sequence: 4, timestamp: 4,
      execution_id: retry.id, request_id: 'b', status: 'withdrawn' }], entries, state);
    assert.deepEqual(idsOf(projectNodeMessages(after, task.id, publication)), ['a']);
  }
});

test('a plain legacy log cannot acknowledge an unconfirmed send or steal a tagged attachment', () => {
  const named = pending('new', 0);
  const page = { e: { start: 5, visibleRequests: new Set<string>() } };
  for (const [events, row] of [[[], { ...named, files: undefined }], [[sent('new', 0)], named],
    [[sent('new', 0)], { ...named, files: undefined }]] as const) {
    const marker = { key: inlineSteerKey(row)!, executionId: work.id, requestId: 'new', text: row.text, files: row.files,
      afterOffset: 10, occurrence: 1 };
    const select = indexTranscriptSteers(indexExecutionEvents(events),
      [{ id: 'initial', isInitial: true, executions: [work], steerMessages: [row] }], [marker]);
    assert.deepEqual(select(work, true, page, new Set()).transcript.inlineUserTurnRequestIds, ['new']);
    assert.equal(select(work, true, page, new Set()).fallbackSteers[0].position, 'after');
    const visible = { e: { ...page.e, visibleRequests: new Set(['new']) } };
    assert.equal(select(work, true, visible, new Set()).fallbackSteers[0].position, null);
  }
});

test('versions and retries cannot inherit another same-text edit or a superseded delivery', () => {
  const original = { ...pending('original', 1), userTurnOffset: 11 };
  const edit: GraphEvent = { type: 'conversation_edited', target: task.id, nodes: [task.id], sequence: 4, timestamp: 4,
    from_event_sequence: 2, from_execution_id: work.id, old_instruction: 'Repeat', instruction: 'Repeat', images: [image('version')] };
  const sibling = { ...edit, sequence: 5, from_event_sequence: 3, images: [image('other')] };
  const selected = { ...edit, sequence: 6, selected_version: 0, images: original.images };
  const events = [started, sent('original', 0), sent('other', 1), edit, sibling, selected];
  const snapshot = { ...run, events };
  assert.deepEqual(versionsForEdit(snapshot, selected).map(v => v.images?.[0].data), [undefined, 'version']);
  const { updatedMsg } = branchEditedMessageEntries([original], original, { text: 'Repeat', files: [], images: undefined });
  const restored = withoutSteerIdentity(original);
  for (const copy of [updatedMsg, restored]) {
    assert.equal(copy.steerRequestId, undefined);
    assert.equal(copy.delivery, undefined);
    assert.equal(copy.userTurnOffset, undefined);
  }
  const retry = { ...original, id: 'msg-new', steerRequestId: 'new', executionId: 'retry' };
  const conflict = { ...sent('new', 0), execution_id: 'other' };
  assert.deepEqual(activeLocalNodeMessages([retry], { ...emptySnapshot, events: [conflict, edit] }, task.id), [retry]);
  assert.equal(findBranchTargetIndex([retry], { ...retry, steerRequestId: 'stale' }), -1);
});

test('same-text steer receipts never claim anonymous copies by order', () => {
  const text = 'repeat this instruction';
  const local: ChatMessage[] = [
    { id: 'anonymous-first', role: 'user', text, delivery: 'steered', executionId: 'old' },
    { id: 'anonymous-second', role: 'user', text, delivery: 'steered', executionId: 'old' },
    { id: 'identified', role: 'user', text, delivery: 'steered', executionId: 'new', steerRequestId: 'request' },
  ];
  const receipt = (sequence: number, execution_id: string, request_id: string): GraphEvent => ({
    type: 'steered', sequence, timestamp: 1, instruction: text, execution_id, request_id,
  });
  const events = [receipt(1, 'old', 'first'), receipt(2, 'new', 'request'), receipt(3, 'old', 'second'), receipt(4, 'new', 'third')];
  const matched = claimRecordedTurns(local, events);
  assert.deepEqual(events.map(event => matched.get(event.sequence)?.id), [
    undefined, 'identified', undefined, undefined,
  ]);
  assert.deepEqual(local.map(message => message.id), ['anonymous-first', 'anonymous-second']);
});

test('image receipts without matching local IDs cannot claim a different execution or a later occurrence', () => {
  const images = [{ type: 'image' as const, mimeType: 'image/png', data: 'abc' }];
  const image = (id: string, executionId: string): ChatMessage => ({
    id, text: 'inspect', role: 'user', delivery: 'steered', executionId, images,
  });
  const local = [image('first', 'worker'), image('later', 'worker'), image('foreign', 'merger')];
  const receipt = { type: 'steered', sequence: 1, timestamp: 1, execution_id: 'worker', request_id: 'image', instruction: 'inspect', images };
  assert.equal(claimRecordedTurns(local, [receipt]).size, 0);
  assert.deepEqual(local.map(message => message.id), ['first', 'later', 'foreign']);
});

test('editing a completed turn hides the abandoned node branch but preserves earlier turns', () => {
  const state: Snapshot = {
    ...emptySnapshot,
    supersededExecutionIds: ['second', 'third'],
    executions: [
      { ...work, id: 'first', revision: 1, attempt: 1, sessionId: 's', after: '', status: 'completed', startedAt: 1, completedAt: 2 },
      { ...work, id: 'second', revision: 2, attempt: 2, sessionId: 's', after: '', status: 'completed', startedAt: 3, completedAt: 4 },
      { ...work, id: 'third', revision: 3, attempt: 3, sessionId: 's', after: '', status: 'completed', startedAt: 5, completedAt: 6 },
      { ...work, id: 'edited', revision: 4, attempt: 4, sessionId: 's', after: '', status: 'completed', startedAt: 7, completedAt: 8 },
    ],
    events: [
      { sequence: 1, timestamp: 1, type: 'started', execution: { id: 'first', node: 'task' } },
      { sequence: 2, timestamp: 3, type: 'invalidated', target: 'task', instruction: 'second', human: true },
      { sequence: 3, timestamp: 3, type: 'started', execution: { id: 'second', node: 'task' } },
      { sequence: 4, timestamp: 5, type: 'invalidated', target: 'task', instruction: 'third', human: true },
      { sequence: 5, timestamp: 7, type: 'conversation_edited', target: 'task', nodes: ['task'], instruction: 'replacement', from_event_sequence: 2, from_execution_id: 'second' },
    ],
  };
  assert.deepEqual(indexConversationBranch(state).byNode.get('task')!.active.map(e => e.id), ['first', 'edited']);
  assert.deepEqual(activeEvents(state, 'task').filter(e => !!e.instruction).map(e => e.instruction), ['replacement']);
  assert.equal(state.events.length, 5, 'old durable history remains intact');
});

test('upstream edits preserve descendant turns recorded before the anchor in the same millisecond', () => {
  const earlier: GraphEvent = { sequence: 1, timestamp: 100, type: 'node_messaged', queued: true, node: 'child', instruction: 'earlier' };
  const later: GraphEvent = { ...earlier, sequence: 3, instruction: 'later' };
  const state: Snapshot = { ...emptySnapshot, events: [
    earlier,
    { sequence: 2, timestamp: 100, type: 'started', execution: { id: 'anchor', node: 'parent' } as Snapshot['executions'][number] },
    later,
    { sequence: 4, timestamp: 100, type: 'conversation_edited', target: 'parent', nodes: ['parent', 'child'], from_execution_id: 'anchor' },
  ] };
  assert.deepEqual(activeEvents(state, 'child').filter(event => event.type === 'node_messaged'), [earlier]);
  const messages = [earlier, later].map(event => ({ id: `event-${event.sequence}`, role: 'user' as const, text: event.instruction! }));
  assert.deepEqual(activeLocalNodeMessages(messages, state, 'child'), [messages[0]]);
});

test('editing a later Steer preserves earlier Steers from the superseded execution in the same session', () => {
  const original = { ...work, id: 'original', revision: 1, attempt: 1, sessionId: 'same', after: '', status: 'paused', startedAt: 1, completedAt: 4 };
  const replacement = { ...original, id: 'replacement', attempt: 2, startedAt: 5, status: 'running', completedAt: null };
  const state = { ...emptySnapshot, supersededExecutionIds: [original.id], executions: [original, replacement], events: [
    { type: 'started', sequence: 1, timestamp: 1, execution: original },
    { type: 'steered', sequence: 2, timestamp: 2, node: 'task', execution_id: original.id, request_id: 'keep', instruction: 'keep this steer' },
    { type: 'steered', sequence: 3, timestamp: 3, node: 'task', execution_id: original.id, request_id: 'replace', instruction: 'replace this steer' },
    { type: 'conversation_edited', sequence: 4, timestamp: 4, target: 'task', nodes: ['task'], first_turn: false,
      instruction: 'edited steer', old_instruction: 'replace this steer', from_event_sequence: 3, from_execution_id: original.id, from_output_offset: 100, retained_steer_sequences: [2] },
    { type: 'started', sequence: 5, timestamp: 5, execution: replacement },
  ] } as Snapshot;
  const replayed = JSON.parse(JSON.stringify(state));
  assert.deepEqual(activeEvents(replayed, 'task').filter(event => event.instruction).map(event => event.instruction),
    ['keep this steer', 'edited steer']);
  assert.equal(executionIdForMessage(replayed, replayed.events[3]), replacement.id);
  assert.deepEqual(versionsForEdit(replayed, replayed.events[3]).map(version => version.text), ['replace this steer', 'edited steer']);
  const edit = replayed.events[3];
  for (const [first, second] of [[0, undefined], [undefined, 0]]) {
    const recut = { ...replayed, events: [...replayed.events.slice(0, 3),
      { ...edit, from_output_offset: first }, { ...edit, sequence: 5, from_output_offset: second }] };
    assert.deepEqual(activeEvents(recut, 'task').filter(e => e.type === 'steered'), [],
      'a later edit cannot widen an explicit empty cut');
  }
});

test('cursor edits retain bounded transcript prefixes and recutting an earlier turn drops only its suffix', () => {
  const original = { ...work, id: 'original', revision: 1, attempt: 1, sessionId: 'same', after: '', status: 'paused', startedAt: 1, completedAt: 4 };
  const second = { ...original, id: 'second', attempt: 2, startedAt: 5, completedAt: 7 };
  const third = { ...original, id: 'third', attempt: 3, startedAt: 8, status: 'running', completedAt: null };
  const state = { ...emptySnapshot, supersededExecutionIds: [original.id, second.id], executions: [original, second, third], events: [
    { type: 'started', sequence: 1, timestamp: 1, execution: original },
    { type: 'conversation_edited', sequence: 4, timestamp: 4, target: 'task', nodes: ['task'],
      from_execution_id: original.id, from_event_sequence: 1, from_output_offset: 120 },
    { type: 'started', sequence: 5, timestamp: 5, execution: second },
    { type: 'conversation_edited', sequence: 7, timestamp: 7, target: 'task', nodes: ['task'],
      from_execution_id: original.id, from_event_sequence: 1, from_output_offset: 40 },
    { type: 'started', sequence: 8, timestamp: 8, execution: third },
  ] } as Snapshot;
  const replayed = JSON.parse(JSON.stringify(state));
  assert.deepEqual(nodeConversationExecutions(replayed, 'task').map(execution => [execution.id, execution.historyEndOffset]),
    [['original', 40], ['third', undefined]]);
  assert.equal(nodeConversationExecutions(replayed, 'task')[0].historyReadOnly, false,
    'a same-session prefix stays editable');
  assert.deepEqual(indexConversationBranch(replayed).byNode.get('task')!.active.map(execution => execution.id), ['third'], 'prefixes are not live runtime executions');
  const restarted = { ...state, supersededExecutionIds: ['original', 'second', 'third'],
    executions: [...state.executions, { ...third, id: 'fresh', sessionId: 'fresh-session', startedAt: 9 }],
    events: [...state.events, { type: 'started', sequence: 9, timestamp: 9, fresh_restart: true,
      execution: { ...third, id: 'fresh', sessionId: 'fresh-session' } }] } as Snapshot;
  assert.deepEqual(nodeConversationExecutions(restarted, 'task').map(execution => execution.id), ['fresh']);
});

test('a recut across forks retires later replies and narrows the exact steer index with its byte end', () => {
  const later = { ...work, id: 'other', sessionId: 'fork' };
  const live = { ...later, id: 'live' };
  const edit = (sequence: number, id: string, end: number, retained: number[]) => ({
    type: 'conversation_edited', sequence, timestamp: 10, target: task.id, nodes: [task.id],
    from_execution_id: id, from_event_sequence: 1, from_output_offset: end, retained_steer_sequences: retained,
  });
  const state: Snapshot = { ...run, executions: [work, later, live], supersededExecutionIds: [work.id, later.id],
    events: [started, ...['overtaken', 'kept', 'later'].map(sent), edit(5, work.id, 500, [3, 4]),
      edit(6, later.id, 300, []), edit(7, work.id, 250, [3]), edit(8, work.id, 500, [2, 3, 4])] };
  const attempts = nodeConversationExecutions(state, task.id);
  assert.deepEqual(attempts.map(e => [e.id, e.historyEndOffset]), [[work.id, 250], [live.id, undefined]]);
  const select = indexTranscriptSteers(indexExecutionEvents(state.events),
    [{ id: 'root', isInitial: true, executions: attempts }], []);
  const prefix = select(attempts[0], true, {}, new Set());
  assert.deepEqual(prefix.transcript.inlineUserTurnRequestIds, ['kept']);
  assert.deepEqual(prefix.fallbackSteers, []);
  for (const type of ['manual_graph_revised', 'graph_revised']) {
    const events: GraphEvent[] = [...state.events, { type, sequence: 9, timestamp: 11, invalidated: [task.id] }];
    assert.deepEqual(nodeConversationExecutions({ ...state, events }, task.id), [live]);
  }
});

test('one branch serves many nodes without revisiting the whole log or pinning live executions', () => {
  const nodes = Array.from({ length: 128 }, (_, i) => ({ id: ['planner', 'merger'][i] ?? `n${i}`, task: 'same' }));
  const executions = nodes.map(({ id }) => ({ ...work, id: `e-${id}`, node: id }));
  const events: GraphEvent[] = [];
  for (const execution of executions) {
    events.push({ ...started, execution, sequence: events.length + 1 });
    for (let i = 0; i < 12; i++) events.push({ ...sent(`${execution.id}:${i}`, i), execution_id: execution.id,
      node: execution.node, sequence: events.length + 1 });
  }
  let visits = 0;
  const count = <T>(list: T[]) => new Proxy(list, { get(target, key, receiver) {
    if (typeof key === 'string' && /^\d+$/.test(key)) visits++;
    return Reflect.get(target, key, receiver);
  } });
  const state = { ...run, events: count(events), graph: { nodes, edges: [] }, executions: count(executions) };
  const branch = indexConversationBranch(state);
  for (const { id, node } of executions) {
    const ids = Array.from({ length: 12 }, (_, i) => `${id}:${i}`);
    const effectiveMessages = ids.map(pending).reverse().map(row => ({ ...row, executionId: id, node, text: 'rewritten' }));
    const rows = projectNodeMessages({ state, index: branch.index, effectiveMessages }, node, false, branch);
    assert.deepEqual(idsOf(rows), ids);
    assert.deepEqual(rows.map(row => row.images?.[0].data ?? row.files?.[0].name), ids);
    assert.deepEqual(branch.byNode.get(node)?.executions.map(item => item.id), [id]);
  }
  assert.ok(visits < 10 * (events.length + executions.length), `${visits} visits: no log or execution scan per node`);
  const fresh = { ...executions[0], outputBytes: 500, status: 'completed' };
  const update = indexConversationBranch({ ...state, executions: [fresh, ...executions.slice(1)] }, branch.index);
  assert.equal(update.byNode.get(fresh.node)?.executions[0], fresh);
  assert.equal(branch.executions[0], executions[0]);

  const base = validateSnapshot({ ...state, ...runFixture(run.runId, events.length, { activity: ['executionRunning'] }) });
  const before = indexConversationBranch(base);
  const patched = applySnapshotDelta(base, 'a', 'b', {
    baseVersion: 'a', version: 'b', set: {}, removed: [], events: [], afterSequence: events.length,
    executionUpdates: [{ id: executions[0].id, index: 0, merger: false, outputBytes: 42, pid: null }],
  });
  visits = 0;
  const after = indexConversationBranch(patched);
  assert.equal(after.executions[0], patched.executions[0]);
  assert.equal(after.byNode.get(fresh.node)?.active[0].outputBytes, 42);
  assert.equal(after.byNode.get('merger'), before.byNode.get('merger'));
  assert.equal(before.executions[0].outputBytes, 0);
  assert.equal(visits, 0, 'a sparse output patch does not replay history');
});

test('a removed input cannot reappear from local copies if the node never started', () => {
  const events: GraphEvent[] = [{ type: 'node_messaged', sequence: 1, timestamp: 1, node: task.id, queued: true,
    instruction: 'retired', request_id: 'old' }];
  const state: Snapshot = { ...run, events, executions: [], executionHistory: {
    retiredIds: [], editSequences: [], removedInputSequences: [1], prefixes: [],
  } };
  const old: ChatMessage = { id: 'msg-old', role: 'user', runId: run.runId, node: task.id,
    text: 'retired', delivery: 'node_messaged', steerRequestId: 'old' };
  const fresh = { ...old, id: 'msg-new', steerRequestId: 'new' };
  const input = { state, index: indexExecutionEvents(state), effectiveMessages: [old, fresh] };
  assert.deepEqual(idsOf(projectNodeMessages(input, task.id, false)), ['new']);
});

test('an event-bound copy follows the recorded edit through a replacement and a fresh restart', () => {
  const second = { ...work, id: 'second' }, third = { ...work, id: 'third' };
  const send: GraphEvent = { sequence: 1, timestamp: 1, type: 'node_messaged', queued: true, node: task.id, request_id: 'source', instruction: 'old' };
  const edit = { sequence: 3, timestamp: 3, type: 'conversation_edited', target: task.id, nodes: [task.id],
    from_execution_id: work.id, from_event_sequence: 1, instruction: 'updated' };
  const state: Snapshot = { ...run, events: [send, { ...started, sequence: 2, message_sequences: [1] },
    edit, { ...started, sequence: 4, execution: second }], executions: [work, second],
    supersededExecutionIds: [work.id], executionHistory: {
      retiredIds: [], removedInputSequences: [1], editSequences: [3], prefixes: [],
    } };
  const local: ChatMessage = { id: 'event-3', node: task.id, runId: state.runId, role: 'user',
    text: 'updated', files: [{ name: 'kept.txt' }] };
  const render = (state: Snapshot) => projectNodeMessages({
    state, index: indexExecutionEvents(state), effectiveMessages: [local],
  }, task.id, false);
  const next = { ...state, executions: [...state.executions, third], supersededExecutionIds: [work.id, second.id],
    executionHistory: { retiredIds: [], removedInputSequences: [1, 3], editSequences: [5], prefixes: [] } };
  const replaced = { ...next, events: [...state.events, { ...edit, sequence: 5, from_execution_id: second.id,
    from_event_sequence: 3, instruction: 'latest' }, { ...started, sequence: 6, execution: third }] };
  const restarted = { ...next, events: [...state.events, { ...started, sequence: 5, execution: third, fresh_restart: true }],
    executionHistory: { ...next.executionHistory, editSequences: [] } };
  assert.deepEqual(render(replaced).map(row => row.text), ['latest']);
  assert.deepEqual(render(restarted), []);
  assert.deepEqual(render(state).map(row => [row.text, row.files?.[0].name]), [['updated', 'kept.txt']]);
});

test('a projection-only delta controls retained rows and editability even with an unchanged event array', () => {
  const state = validateSnapshot({ ...run, ...runFixture(run.runId, 4, { activity: ['executionRunning'] }), executions: [work], events: [started, sent('kept', 0), sent('retired', 1),
    { type: 'conversation_edited', sequence: 4, timestamp: 1, target: task.id, nodes: [task.id],
      from_execution_id: work.id, from_output_offset: 500, retained_steer_sequences: [3] }],
    executionHistory: { retiredIds: [], editSequences: [4], removedInputSequences: [3],
      prefixes: [{ executionId: work.id, editSequence: 4, endOffset: 24, editable: true }] } });
  const before = indexConversationBranch(state);
  const [window] = before.executions;
  assert.equal(window.historyEndOffset, 24);
  assert.equal(window.historyReadOnly, false);
  assert.deepEqual([...window.retainedSteerSequences!], [2]);
  assert.equal(before.byNode.get(task.id)?.active.length, 0);
  const after = applySnapshotDelta(state, '1', '2', { baseVersion: '1', version: '2', afterSequence: 4,
    set: { ...advanceCursor(run.runId, 5),
      executionHistory: { retiredIds: [work.id], editSequences: [], removedInputSequences: [2, 3, 4], prefixes: [] } },
    events: [], removed: [] });
  const retired = indexConversationBranch(after);
  assert.equal(retired.index, before.index);
  assert.equal(retired.executions.length, 0);
  assert.equal(retired.keep(task.id, state.events[1]), false);
  assert.equal(before.executions.length, 1);
});

test('a sealed inherited cut keeps the original log editable only after dispatch on its bound writer', () => {
  const middle = { ...work, id: 'middle', sessionId: 'middle' };
  const writer = { ...work, id: 'writer', sessionId: 'writer' };
  const resumed = { ...writer, id: 'resumed' };
  const edit: GraphEvent = { type: 'conversation_edited', sequence: 7, timestamp: 7, target: task.id,
    nodes: [task.id], from_execution_id: work.id, from_event_sequence: 1, from_output_offset: 180,
    writer_execution_id: writer.id, session_cut: { entry_index: 3, writer_bytes: 640, writer_seal: Array(20).fill(1) },
    retained_steer_sequences: [4], instruction: 'new' };
  const replay = (cut: GraphEvent, next = resumed): Snapshot => JSON.parse(JSON.stringify({
    ...run, executions: [work, middle, writer, next], supersededExecutionIds: [work.id, middle.id, writer.id],
    events: [started, sent('later', 0), sent('selected', 1), sent('kept', 2),
      { ...started, execution: middle, sequence: 5 }, { ...started, execution: writer, sequence: 6 },
      cut, { ...started, execution: next, sequence: 8 }],
  }));
  const [prefix, current] = nodeConversationExecutions(replay(edit), task.id);
  assert.deepEqual([prefix.id, prefix.historyEndOffset, prefix.historyReadOnly, current.id], [work.id, 180, false, resumed.id]);
  assert.deepEqual([...prefix.retainedSteerSequences!], [4]);
  for (const state of [replay({ ...edit, session_cut: undefined }), replay({ ...edit, writer_execution_id: 'unknown' }),
    replay({ ...edit, writer_execution_id: middle.id }, { ...resumed, sessionId: middle.sessionId }),
    replay(edit, { ...resumed, sessionId: 'other' })]) {
    assert.equal(nodeConversationExecutions(state, task.id)[0].historyReadOnly, true);
  }
});

test('a fork recut cannot restore retired logs, post-cut receipts or a writer by session equality', () => {
  const fork = { ...work, id: 'fork', sessionId: 'fork' };
  const latest = { ...work, id: 'latest' };
  const cut = (sequence: number, id: string, end: number, retained: number[] = []): GraphEvent => ({
    sequence, timestamp: 10, type: 'conversation_edited', from_execution_id: id, from_output_offset: end,
    target: task.id, nodes: [task.id], from_event_sequence: 1, retained_steer_sequences: retained,
  });
  const state = { ...run, supersededExecutionIds: [work.id, fork.id], executions: [work, fork, latest], events: [
    started, sent('kept', 0), cut(3, work.id, 200, [2]), { ...started, execution: fork, sequence: 4 },
    cut(5, fork.id, 80), { ...sent('late', 0), sequence: 6 }, cut(7, work.id, 100, [2, 6]), cut(8, fork.id, 50),
    { ...started, execution: latest, sequence: 9 },
  ] };
  const branch = indexConversationBranch(state);
  assert.deepEqual([...branch.prefixes.keys()], [work.id]);
  assert.deepEqual([...branch.prefixes.get(work.id)!.retained!], [2]);
  assert.equal(branch.executions[0].historyReadOnly, true);
  assert.deepEqual(idsOf(projectNodeMessages({ state, index: branch.index, effectiveMessages: [] }, task.id, false, branch)), ['kept']);
  const unbound = { ...state, executions: [work, latest], events: state.events.slice(0, 3) };
  assert.equal(nodeConversationExecutions(unbound, task.id)[0].historyReadOnly, true, 'no dispatch proves the new writer');
  const zero = { ...state, events: [...state.events, cut(10, work.id, 0), cut(11, work.id, 90)] };
  assert.deepEqual(nodeConversationExecutions(zero, task.id), [latest]);
  assert.deepEqual(projectNodeMessages({ state: zero, index: indexExecutionEvents(zero.events), effectiveMessages: [] }, task.id, false), []);
});

test('scoped inputs ignore another node’s edit text, foreign anchors and withdrawn IDs without pre-filtering', () => {
  const child = { ...work, id: 'child-exec', node: 'child' };
  const state = { ...run, graph: { nodes: [task, { id: 'child', task: 'Child' }], edges: [] }, executions: [work, child],
    events: [started, sent('kept', 0), sent('withdrawn', 1),
      { sequence: 4, timestamp: 10, type: 'node_steer_status', execution_id: work.id, request_id: 'withdrawn', status: "withdrawn" },
      { sequence: 5, timestamp: 10, type: 'conversation_edited', target: task.id, nodes: [task.id, 'child'],
        from_execution_id: work.id, from_event_sequence: 3, instruction: 'parent only' },
      { sequence: 6, timestamp: 10, type: 'conversation_edited', target: task.id, nodes: [task.id],
        from_execution_id: child.id, from_event_sequence: 1, instruction: 'foreign' },
      { ...sent('wrong owner', 0), sequence: 7, execution_id: child.id }] };
  const foreign = { ...pending('wrong owner', 0), executionId: child.id };
  const input = { state, index: indexExecutionEvents(state.events), effectiveMessages: [foreign] };
  assert.deepEqual(projectNodeMessages(input, 'child', false), []);
  assert.deepEqual(projectNodeMessages(input, task.id, false).map(row => row.text), ['Repeat', 'parent only']);
  const direct = projectSerialTurns(input, task, state.executions.slice(0, 1));
  assert.deepEqual(idsOf(direct[0].steerMessages!), ['kept']);
  assert.equal(direct[1].userMessage.text, 'parent only');
});

test('retained prefix ownership uses execution order even when start timestamps collide', () => {
  const first = { ...work, id: 'first', revision: 1, attempt: 1, sessionId: 's', after: '', status: 'paused', startedAt: 1, completedAt: 2 };
  const second = { ...first, id: 'second', attempt: 2 };
  const third = { ...first, id: 'third', attempt: 3, status: 'running', completedAt: null };
  const state = { ...emptySnapshot, supersededExecutionIds: ['first', 'second'], executions: [first, second, third], events: [
    { type: 'conversation_edited', target: 'task', sequence: 2, timestamp: 2, from_execution_id: 'first', from_output_offset: 20 },
    { type: 'conversation_edited', target: 'task', sequence: 4, timestamp: 2, from_execution_id: 'second', from_output_offset: 30 },
  ] } as Snapshot;
  assert.deepEqual(nodeConversationExecutions(state, 'task').map(execution => [execution.id, execution.historyEndOffset]),
    [['first', 20], ['second', 30], ['third', undefined]]);
});

test('a forked session keeps its retained prefix while a from-zero restart drops it', () => {
  const original = { id: 'original', node: 'task', revision: 1, attempt: 1, sessionId: 'old-session', worktree: '/old', before: '', after: '', status: 'paused', output: '', startedAt: 1, completedAt: 4 };
  const forked = { ...original, id: 'forked', attempt: 2, sessionId: 'forked-session', worktree: '/new', status: 'running', startedAt: 5, completedAt: null };
  const forkedState = { ...emptySnapshot, supersededExecutionIds: [original.id], executions: [original, forked], events: [
    { type: 'started', sequence: 1, timestamp: 1, execution: original, fresh_restart: true },
    { type: 'steered', sequence: 2, timestamp: 2, node: 'task', execution_id: original.id, request_id: 'keep', instruction: 'keep this steer' },
    { type: 'conversation_edited', sequence: 3, timestamp: 3, target: 'task', nodes: ['task'], first_turn: false,
      instruction: 'edited turn', from_event_sequence: 1, from_execution_id: original.id, from_output_offset: 40 },
    { type: 'started', sequence: 4, timestamp: 4, execution: forked, fresh_restart: false },
  ] } as Snapshot;
  const replayed = JSON.parse(JSON.stringify(forkedState));
  assert.equal(indexConversationBranch(replayed).prefixes.has(original.id), true);
  assert.deepEqual(nodeConversationExecutions(replayed, 'task').map(execution => [execution.id, execution.historyEndOffset]),
    [['original', 40], ['forked', undefined]],
    'a fork keeps the retained prefix even though its Pi session ID changed');
  assert.equal(nodeConversationExecutions(replayed, 'task')[0].historyReadOnly, true,
    'a forked prefix cannot branch the active session, so it offers no edit');
  const restarted = { ...forkedState, supersededExecutionIds: [original.id, forked.id],
    executions: [...forkedState.executions, { ...forked, id: 'restart', sessionId: 'restart-session', startedAt: 6 }],
    events: [...forkedState.events, { type: 'started', sequence: 5, timestamp: 5, execution: { ...forked, id: 'restart' }, fresh_restart: true }] } as Snapshot;
  const reloaded = JSON.parse(JSON.stringify(restarted));
  assert.equal(indexConversationBranch(reloaded).prefixes.has(original.id), false);
  assert.deepEqual(nodeConversationExecutions(reloaded, 'task').map(execution => execution.id), ['restart']);
});

test('queued turns use exact durable execution claims, not the next start or matching text', () => {
  const messages: GraphEvent[] = [1, 2, 3].map(sequence => ({ sequence, timestamp: sequence, type: 'invalidated', target: 'task', instruction: 'same', human: true }));
  const state: Snapshot = { ...emptySnapshot,
    nodes: { task: { status: 'dirty', revision: 2, head: '', instruction: 'same', error: null, pendingMessages: [{ sequence: 3, instruction: 'same' }] } },
    events: [...messages,
      { sequence: 4, timestamp: 4, type: 'started', execution: { id: 'other', node: 'other' }, message_sequences: [3] },
      { sequence: 5, timestamp: 5, type: 'started', execution: { id: 'batch', node: 'task' }, message_sequences: [1, 2] },
      { sequence: 6, timestamp: 6, type: 'started', execution: { id: 'unrelated-task-start', node: 'task' }, message_sequences: [] }],
  };
  assert.equal(executionIdForMessage(state, messages[0]), 'batch');
  assert.equal(executionIdForMessage(state, messages[1]), 'batch');
  assert.equal(executionIdForMessage(state, messages[2]), undefined);
  const reloaded = JSON.parse(JSON.stringify(state));
  assert.equal(executionIdForMessage(reloaded, messages[1]), 'batch');
});

test('pre-start queued messages remain visible after dispatch and replay without reviving abandoned turns', () => {
  const messages: GraphEvent[] = [1, 2].map(sequence => ({
    type: 'node_messaged', sequence, timestamp: sequence, node: 'task', queued: true,
    instruction: 'same constraint', images: [{ type: 'image', mimeType: 'image/png', data: String(sequence) }],
  }));
  const first = { ...work, id: 'first', startedAt: 5 };
  const state: Snapshot = { ...emptySnapshot,
    nodes: { task: { status: 'waiting', revision: 1, head: null, instruction: '', error: null,
      pendingMessages: messages.map(event => ({ sequence: event.sequence, instruction: event.instruction!, images: event.images })) } },
    graph: { nodes: [task], edges: [] }, events: [...messages],
  };
  const visible = (snapshot: Snapshot) => activeEvents(snapshot, 'task').filter(event => event.type === 'node_messaged');
  assert.deepEqual(visible(state), messages);
  state.nodes.task.pendingMessages = [];
  state.nodes.task.status = 'running';
  state.executions = [first];
  state.events.push({ type: 'started', sequence: 5, timestamp: 5, execution: first, message_sequences: [1, 2] });
  const replayed: Snapshot = JSON.parse(JSON.stringify(state));
  assert.deepEqual(visible(replayed), messages, 'claimed input cannot disappear at the first Started event');
  assert.deepEqual(visible(replayed).map(event => executionIdForMessage(replayed, event)), ['first', 'first']);
  const rows = projectNodeMessages({ state: replayed, index: indexExecutionEvents(replayed), effectiveMessages: [] }, task.id, false);
  assert.deepEqual(rows.map(row => [row.text, row.delivery, row.executionId, row.images]),
    messages.map(message => [message.instruction, 'node_messaged', first.id, message.images]));

  const fresh = { ...first, id: 'fresh', sessionId: 'new', startedAt: 7 };
  const newMessage = { ...messages[0], sequence: 6, timestamp: 6, instruction: 'new constraint' };
  state.supersededExecutionIds = ['first'];
  state.executions.push(fresh);
  state.events.push(newMessage,
    { type: 'started', sequence: 7, timestamp: 7, execution: fresh, fresh_restart: true, message_sequences: [6] });
  assert.deepEqual(visible(state), [newMessage], 'only claims from the active conversation survive a fresh restart');
});

test('editing a graph task keeps queued messages on the replacement execution', () => {
  const message: GraphEvent = { sequence: 1, timestamp: 1, type: 'node_messaged', node: 'task', queued: true, instruction: 'constraint' };
  const state: Snapshot = { ...emptySnapshot,
    nodes: { task: { status: 'dirty', revision: 2, head: '', instruction: 'updated', error: null,
      pendingMessages: [{ sequence: 1, instruction: 'constraint' }] } },
    events: [message,
      { sequence: 2, timestamp: 2, type: 'started', execution: { id: 'old', node: 'task' }, message_sequences: [1] },
      { sequence: 3, timestamp: 3, type: 'conversation_edited', target: 'task', nodes: ['task'],
        first_turn: true, from_execution_id: 'old', from_event_sequence: 2, instruction: 'updated' }],
    supersededExecutionIds: ['old'],
  };
  assert.equal(executionIdForMessage(state, message), undefined);
  state.nodes.task.pendingMessages = [];
  state.events.push({ sequence: 4, timestamp: 4, type: 'started', execution: { id: 'new', node: 'task' }, message_sequences: [1] });
  assert.deepEqual(activeEvents(state, 'task').filter(event => event.type === 'node_messaged'), [message]);
  assert.equal(executionIdForMessage(state, message), 'new');
});

test('edited messages point at the new active execution, not the superseded anchor', () => {
  const state: Snapshot = {
    ...emptySnapshot,
    events: [
      { sequence: 1, timestamp: 10, type: 'conversation_edited', target: 'task', nodes: ['task'], instruction: 'replacement', from_execution_id: 'old' },
      { sequence: 2, timestamp: 20, type: 'started', execution: { id: 'new', node: 'task' }, message_sequences: [] },
    ],
  };
  assert.equal(executionIdForMessage(state, state.events[0]), 'new');
});
test('version lookup can recover a superseded branch anchor', () => {
  const state: Snapshot = {
    ...emptySnapshot,
    events: [
      { sequence: 1, timestamp: 10, type: 'invalidated', target: 'task', instruction: 'original' },
      { sequence: 2, timestamp: 20, type: 'started', execution: { id: 'old', node: 'task' } },
      { sequence: 3, timestamp: 30, type: 'conversation_edited', target: 'task', nodes: ['task'], instruction: 'replacement', old_instruction: 'original', from_execution_id: 'old' },
      { sequence: 4, timestamp: 40, type: 'started', execution: { id: 'new', node: 'task' } },
    ],
  };
  assert.equal(executionIdForMessage(state, state.events[2]), 'new');
  assert.equal(versionsForEdit(state, state.events[2])[0].executionId, 'old');
});

test('selecting an existing branch does not append another version', () => {
  const state: Snapshot = {
    ...emptySnapshot,
    events: [
      { sequence: 1, timestamp: 10, type: 'invalidated', target: 'task', instruction: 'original' },
      { sequence: 2, timestamp: 20, type: 'conversation_edited', target: 'task', instruction: 'replacement', old_instruction: 'original', from_event_sequence: 1 },
      { sequence: 3, timestamp: 30, type: 'conversation_edited', target: 'task', instruction: 'original', old_instruction: 'replacement', from_event_sequence: 1, selected_version: 0 },
    ],
  };
  const selected = state.events[2];
  assert.deepEqual(versionsForEdit(state, selected).map(version => version.text), ['original', 'replacement']);
  assert.equal(selected.selected_version, 0);

  const continued: GraphEvent = {
    sequence: 4, timestamp: 40, type: 'conversation_edited', target: 'task', instruction: 'continued',
    old_instruction: 'original', from_event_sequence: 3,
  };
  const continuedState = { ...state, events: [...state.events, continued] };
  assert.deepEqual(versionsForEdit(continuedState, continued).map(version => version.text), ['original', 'continued']);
});

test('message versions survive reload and nested edits', () => {
  const state: Snapshot = {
    ...emptySnapshot,
    events: [
      { sequence: 1, timestamp: 10, type: 'invalidated', target: 'task', instruction: 'original' },
      { sequence: 2, timestamp: 20, type: 'conversation_edited', target: 'task', instruction: 'replacement', old_instruction: 'original', from_event_sequence: 1 },
      { sequence: 3, timestamp: 30, type: 'conversation_edited', target: 'task', instruction: 'third', old_instruction: 'replacement', from_event_sequence: 2 },
    ],
  };
  assert.deepEqual(versionsForEdit(state, state.events[2]).map(version => version.text),
    ['original', 'replacement', 'third']);
});

test('edit pruning preserves an earlier identical request and input accepted after the edit', () => {
  const earlier: ChatMessage = { id: 'msg-earlier', role: 'user', text: 'same', steerRequestId: 'earlier' };
  const target: ChatMessage = { id: 'msg-target', role: 'user', text: 'same', steerRequestId: 'target' };
  const pending: ChatMessage = { id: 'msg-pending', role: 'user', text: 'same', steerRequestId: 'pending' };
  const edit: GraphEvent = { type: 'conversation_edited', sequence: 3, timestamp: 3, target: 'task',
    from_event_sequence: 2, old_instruction: 'same', instruction: 'revised' };
  const events: GraphEvent[] = [
    { type: 'invalidated', sequence: 1, timestamp: 1, target: 'task', instruction: 'same', request_id: 'earlier' },
    { type: 'invalidated', sequence: 2, timestamp: 2, target: 'task', instruction: 'same', request_id: 'target' }, edit,
  ];
  assert.deepEqual(activeLocalNodeMessages([earlier, target, pending], { ...emptySnapshot, events }, 'task'), [earlier, pending]);
  events.push({ type: 'invalidated', sequence: 4, timestamp: 4, target: 'task', instruction: 'same', request_id: 'pending' });
  assert.deepEqual(activeLocalNodeMessages([earlier, target, pending], { ...emptySnapshot, events }, 'task'), [earlier, pending]);
  const updated = { ...target, id: 'event-3', text: 'revised', steerRequestId: undefined };
  const nested = { ...edit, sequence: 5, from_event_sequence: 3, old_instruction: 'revised', instruction: 'next revision' };
  assert.deepEqual(activeLocalNodeMessages([earlier, updated], { ...emptySnapshot, events: [...events, nested] }, 'task'), [earlier]);
});

test('editing and restoring a repeated turn prefers its message ID over earlier matching text', () => {
  const entries: ChatMessage[] = [
    { id: 'first', role: 'user', text: '[@task] same request', timestamp: 10 },
    { id: 'second', role: 'user', text: '[@task] same request', timestamp: 20 },
    { id: 'third', role: 'user', text: 'later request', timestamp: 30 },
  ];
  const target = entries[1];
  assert.equal(findBranchTargetIndex(entries, target), 1);
  const branched = branchEditedMessageEntries(entries, target, { text: 'revised request', files: undefined, images: undefined });
  assert.deepEqual(branched.previousEntries, [entries[0]]);
  assert.equal(branched.updatedMsg.id, 'second');
  assert.equal(JSON.stringify(branched.updatedMsg).includes('later request'), false);
  const latest = { ...run, events: [started] };
  assert.deepEqual(sessionEntriesAfterNodeEdit({ entries, snapshot: latest, targetNode: 'task',
    targetMsg: target, updatedMsg: branched.updatedMsg, dropTargetNodeEntries: true }), entries,
    'a response without a committed edit cannot roll back the local suffix');
  assert.deepEqual(entries.map(entry => entry.text), ['[@task] same request', '[@task] same request', 'later request']);
});

test('message rollback uses stable IDs across node prefix display changes', () => {
  const baseEntries: ChatMessage[] = [
    { id: 'msg-1', role: 'user', text: '[@merge:06_feature_qa] continue solve the conflict', timestamp: 10 },
    { id: 'msg-2', role: 'user', text: '[@merge:06_feature_qa] second follow-up turn', timestamp: 20, plannerSteerId: 'steer-1', plannerSteerStatus: 'queued' },
  ];
  const targetClean = 'continue solve the conflict';
  const targetMsg: ChatMessage = { id: 'msg-1', role: 'user', text: targetClean, timestamp: 10 };
  assert.equal(findBranchTargetIndex(baseEntries, { ...targetMsg, id: 'different' }), -1,
    'equal text never authorizes editing a different turn');
  const targetIndex = findBranchTargetIndex(baseEntries, targetMsg);
  assert.equal(targetIndex, 0, 'stable ID survives display prefix normalization');

  const branched = branchEditedMessageEntries(baseEntries, targetMsg, { text: 'revised resolution', files: undefined, images: undefined });
  assert.equal(branched.previousEntries.length, 0);
  assert.equal(branched.updatedMsg.text, 'revised resolution');
  assert.equal(branched.updatedMsg.versions?.length, 2);
  assert.equal(JSON.stringify(branched.updatedMsg).includes('steer-1'), false);
  assert.equal(baseEntries[1].plannerSteerId, 'steer-1', 'the original evidence remains untouched');
});

test('a fresh restart supersedes prior attempts and their human turns', () => {
  const state: Snapshot = {
    ...emptySnapshot,
    supersededExecutionIds: ['attempt-1'],
    executions: [
      { ...work, id: 'attempt-1', revision: 1, attempt: 1, sessionId: 'old', after: '', status: 'failed', startedAt: 1, completedAt: 2 },
      { ...work, id: 'attempt-2', revision: 2, attempt: 2, sessionId: 'new', after: '', status: 'running', startedAt: 9, completedAt: null },
    ],
    events: [
      { sequence: 1, timestamp: 1, type: 'started', execution: { id: 'attempt-1', node: 'task' } },
      { sequence: 2, timestamp: 2, type: 'invalidated', target: 'task', instruction: 'old repair instruction', human: true },
      { sequence: 9, timestamp: 9, type: 'started', execution: { id: 'attempt-2', node: 'task' } },
    ],
  };
  assert.deepEqual(indexConversationBranch(state).byNode.get('task')!.active.map(e => e.id), ['attempt-2']);
  // The dead conversation's human turn no longer renders above the fresh start.
  assert.deepEqual(activeEvents(state, 'task').filter(e => !!e.instruction), []);
});

test('buildConversationTurns keeps pause/continue and retry executions below their owning follow-up turn', () => {
  const exec = (id: string, attempt: number, status: string, startedAt: number) => ({
    ...work, id, node: 'task', attempt, status, startedAt, completedAt: status === 'running' ? null : startedAt + 1,
  });
  const executions = [
    exec('e1', 1, 'completed', 1),
    exec('e2-paused', 2, 'paused', 2),
    exec('e3-continued', 2, 'paused', 3),
    exec('e4-resumed', 2, 'running', 4),
  ];
  const messages: ChatMessage[] = [
    { id: 'm1', role: 'user', text: 'follow-up 1', delivery: 'node_messaged', executionId: 'e2-paused' },
    { id: 'steer-on-resumed', role: 'user', text: 'adjust while resumed', delivery: 'steered', executionId: 'e4-resumed' },
    { id: 'm2-pending', role: 'user', text: 'queued follow-up 2' },
  ];
  const turns = buildConversationTurns<ConversationTurnShape>({
    initialTurn: { id: 'turn-0', isInitial: true, executions: [executions[0]] },
    messages,
    executions,
    createFollowUpTurn: (message, claimed) => ({ id: message.id, isInitial: false, userMessage: message, executions: claimed }),
  });
  assert.deepEqual(turns.map(t => t.id), ['turn-0', 'm1', 'm2-pending']);
  assert.deepEqual(turns[0].executions.map(e => e.id), ['e1']);
  assert.deepEqual(turns[1].executions.map(e => e.id), ['e2-paused', 'e3-continued', 'e4-resumed']);
  assert.deepEqual((turns[1].steerMessages ?? []).map(m => m.id), ['steer-on-resumed']);
  assert.deepEqual(turns[2].executions, []);
});

test('buildConversationTurns preserves initial-turn retries and merger steer continuations', () => {
  const exec = (id: string, attempt: number, status: string, startedAt: number) => ({
    ...work, id, node: 'merge:task', attempt, status, startedAt, completedAt: startedAt + 1,
  });
  const executions = [
    exec('m1-failed', 1, 'failed', 1),
    exec('m2-retried', 2, 'completed', 2),
    exec('m3-continued', 3, 'completed', 3),
  ];
  const messages: ChatMessage[] = [
    { id: 'cont-1', role: 'user', text: 'continue merge', steerRequestId: 'continuation', executionId: 'm3-continued' },
    { id: 'steer-2', role: 'user', text: 'also check tests', delivery: 'steered', executionId: 'm3-continued' },
  ];
  const turns = buildConversationTurns<ConversationTurnShape>({
    initialTurn: { id: 'turn-0', isInitial: true, executions: [executions[0]] },
    messages,
    executions,
    createFollowUpTurn: (message, claimed) => ({ id: message.id, isInitial: false, userMessage: message, executions: claimed }),
  });
  assert.deepEqual(turns.map(t => t.id), ['turn-0', 'cont-1']);
  assert.deepEqual(turns[0].executions.map(e => e.id), ['m1-failed', 'm2-retried']);
  assert.deepEqual(turns[1].executions.map(e => e.id), ['m3-continued']);
  assert.deepEqual((turns[1].steerMessages ?? []).map(m => m.id), ['steer-2']);
});

test('editing an older durable message not in local session entries prunes all later local messages', () => {
  const initial: ChatMessage = { id: 'msg-initial-goal', role: 'user', text: 'initial goal', runId: 'run-1' };
  const keptEarlier: ChatMessage = { id: 'msg-early', role: 'user', text: 'before edit', node: 'task', runId: 'run-1', steerRequestId: 'early' };
  const later1: ChatMessage = { id: 'msg-u1', role: 'user', text: 'later 1', node: 'task', runId: 'run-1', steerRequestId: 'u1' };
  const later2: ChatMessage = { id: 'msg-u2', role: 'user', text: 'later 2', node: 'task', runId: 'run-1', steerRequestId: 'u2' };
  const later3: ChatMessage = { id: 'msg-u3', role: 'user', text: 'later 3', node: 'task', runId: 'run-1', steerRequestId: 'u3' };
  const postEdit: ChatMessage = { id: 'msg-u4', role: 'user', text: 'after edit', node: 'task', runId: 'run-1', steerRequestId: 'u4' };
  const events: GraphEvent[] = [
    { sequence: 1, timestamp: 1, type: 'started', execution: { id: 'e1', node: 'task' } },
    { sequence: 2, timestamp: 2, type: 'invalidated', target: 'task', instruction: 'before edit', request_id: 'early', human: true },
    { sequence: 3, timestamp: 3, type: 'started', execution: { id: 'e2', node: 'task' }, message_sequences: [2] },
    // Old durable message from a previous browser session (not present in local sessionEntries).
    { sequence: 4, timestamp: 4, type: 'invalidated', target: 'task', instruction: 'old message', human: true },
    { sequence: 5, timestamp: 5, type: 'started', execution: { id: 'e3', node: 'task' }, message_sequences: [4] },
    { sequence: 6, timestamp: 6, type: 'invalidated', target: 'task', instruction: 'later 1', request_id: 'u1', human: true },
    { sequence: 7, timestamp: 7, type: 'started', execution: { id: 'e4', node: 'task' }, message_sequences: [6] },
    { sequence: 8, timestamp: 8, type: 'invalidated', target: 'task', instruction: 'later 2', request_id: 'u2', human: true },
    { sequence: 9, timestamp: 9, type: 'started', execution: { id: 'e5', node: 'task' }, message_sequences: [8] },
    { sequence: 10, timestamp: 10, type: 'invalidated', target: 'task', instruction: 'later 3', request_id: 'u3', human: true },
    { sequence: 11, timestamp: 11, type: 'started', execution: { id: 'e6', node: 'task' }, message_sequences: [10] },
    {
      sequence: 12, timestamp: 12, type: 'conversation_edited', target: 'task', nodes: ['task'],
      from_event_sequence: 4, from_execution_id: 'e3', old_instruction: 'old message', instruction: 'edited old message', first_turn: false,
    },
  ];
  const snapshot: Snapshot = {
    ...emptySnapshot,
    runId: 'run-1',
    supersededExecutionIds: ['e3', 'e4', 'e5', 'e6'],
    events,
  };

  // Render-time pruning drops later1/later2/later3 even when the edited target is absent from local messages.
  assert.deepEqual(
    activeLocalNodeMessages([initial, keptEarlier, later1, later2, later3, postEdit], { ...emptySnapshot, events }, 'task', true).map(m => m.id),
    ['msg-initial-goal', 'msg-early', 'msg-u4'],
  );

  const legacy: ChatMessage = { id: 'legacy-local', role: 'user', text: 'untracked local', node: 'task', runId: 'run-1' };
  const targetMsg: ChatMessage = { id: 'event-4', role: 'user', text: 'old message', node: 'task', runId: 'run-1' };
  const updatedMsg: ChatMessage = { ...targetMsg, text: 'edited old message' };
  const nextEntries = sessionEntriesAfterNodeEdit({
    entries: [initial, keptEarlier, later1, later2, later3, legacy, postEdit],
    snapshot,
    targetNode: 'task',
    targetMsg,
    updatedMsg,
    previousEventSequence: 11,
    preEditIds: new Set(['msg-initial-goal', 'msg-early', 'msg-u1', 'msg-u2', 'msg-u3', 'legacy-local']),
  });
  assert.deepEqual(nextEntries.map(m => [m.id, m.text]), [
    ['msg-initial-goal', 'initial goal'],
    ['msg-early', 'before edit'],
    ['msg-u4', 'after edit'],
    ['event-12', 'edited old message'],
  ]);
  // The active replacement survives activeLocalNodeMessages so it can match the durable conversation_edited event.
  assert.deepEqual(
    activeLocalNodeMessages(nextEntries, { ...emptySnapshot, events }, 'task', true).map(m => m.id),
    ['msg-initial-goal', 'msg-early', 'msg-u4', 'event-12'],
  );
});

test('earlier edit after a previous edit drops the previously edited copy and downstream invalidated nodes', () => {
  const initial: ChatMessage = { id: 'msg-initial-goal', role: 'user', text: 'goal', runId: 'run-1' };
  const otherNodeMsg: ChatMessage = { id: 'msg-other', role: 'user', text: 'unrelated', node: 'other', runId: 'run-1', steerRequestId: 'other' };
  const downstreamMsg: ChatMessage = { id: 'msg-down', role: 'user', text: 'downstream', node: 'b', runId: 'run-1', steerRequestId: 'down' };
  const prevEdited: ChatMessage = { id: 'event-6', role: 'user', text: 'previously edited', node: 'a', runId: 'run-1' };
  const events: GraphEvent[] = [
    { sequence: 1, timestamp: 1, type: 'started', execution: { id: 'a1', node: 'a' } },
    { sequence: 2, timestamp: 2, type: 'invalidated', target: 'a', instruction: 'turn 1', human: true },
    { sequence: 3, timestamp: 3, type: 'started', execution: { id: 'a2', node: 'a' }, message_sequences: [2] },
    { sequence: 6, timestamp: 6, type: 'invalidated', target: 'a', instruction: 'turn 2', human: true },
    { sequence: 7, timestamp: 7, type: 'conversation_edited', target: 'a', nodes: ['a'], from_event_sequence: 6, from_execution_id: 'a3', old_instruction: 'turn 2', instruction: 'previously edited', first_turn: false },
    { sequence: 8, timestamp: 8, type: 'invalidated', target: 'b', instruction: 'downstream', request_id: 'down', human: true },
    { sequence: 9, timestamp: 9, type: 'conversation_edited', target: 'a', nodes: ['a', 'b'], from_event_sequence: 2, from_execution_id: 'a2', old_instruction: 'turn 1', instruction: 'turn 1 revised', first_turn: false },
  ];
  const snapshot: Snapshot = { ...emptySnapshot, runId: 'run-1', events };
  assert.deepEqual(
    activeLocalNodeMessages([prevEdited], snapshot, 'a', false),
    [],
    'an earlier edit drops a later previously-edited local copy',
  );
  assert.deepEqual(
    activeLocalNodeMessages([downstreamMsg], snapshot, 'b', false),
    [],
    'an upstream edit drops invalidated downstream local messages',
  );
  const next = sessionEntriesAfterNodeEdit({
    entries: [initial, otherNodeMsg, downstreamMsg, prevEdited],
    snapshot,
    targetNode: 'a',
    targetMsg: { id: 'event-2', role: 'user', text: 'turn 1', node: 'a', runId: 'run-1' },
    updatedMsg: { id: 'event-2', role: 'user', text: 'turn 1 revised', node: 'a', runId: 'run-1' },
    previousEventSequence: 8,
    preEditIds: new Set(['msg-initial-goal', 'msg-other', 'msg-down', 'event-6']),
  });
  assert.deepEqual(next.map(m => [m.id, m.node]), [
    ['msg-initial-goal', undefined],
    ['msg-other', 'other'],
    ['event-9', 'a'],
  ]);
});

test('first_turn edit drops pre-edit follow-ups even when opening text already changed', () => {
  const initial: ChatMessage = { id: 'msg-initial-goal', role: 'user', text: 'already updated', runId: 'run-1' };
  const oldFollowUp: ChatMessage = { id: 'msg-old', role: 'user', text: 'old follow-up', node: 'task', runId: 'run-1', steerRequestId: 'old' };
  const newFollowUp: ChatMessage = { id: 'msg-new', role: 'user', text: 'new follow-up', node: 'task', runId: 'run-1', steerRequestId: 'new' };
  const events: GraphEvent[] = [
    { sequence: 1, timestamp: 1, type: 'started', execution: { id: 'e1', node: 'task' } },
    { sequence: 2, timestamp: 2, type: 'invalidated', target: 'task', instruction: 'old follow-up', request_id: 'old', human: true },
    { sequence: 3, timestamp: 3, type: 'conversation_edited', target: 'task', nodes: ['task'], from_event_sequence: 1, from_execution_id: 'e1', old_instruction: 'original goal', instruction: 'already updated', first_turn: true },
  ];
  assert.deepEqual(
    activeLocalNodeMessages([initial, oldFollowUp, newFollowUp], { ...emptySnapshot, events }, 'task', true).map(m => m.id),
    ['msg-initial-goal', 'msg-new'],
  );
});

test('editing a follow-up preserves its local copy through an older opening edit in the same conversation', () => {
  const events: GraphEvent[] = [
    { sequence: 1, timestamp: 1, type: 'conversation_edited', target: 'task', nodes: ['task'],
      first_turn: true, old_instruction: 'old opening', instruction: 'new opening' },
    { sequence: 2, timestamp: 2, type: 'node_messaged', queued: true, node: 'task', instruction: 'follow-up', request_id: 'follow-up' },
    { sequence: 3, timestamp: 3, type: 'conversation_edited', target: 'task', nodes: ['task'],
      from_event_sequence: 2, old_instruction: 'follow-up', instruction: 'replacement' },
  ];
  const replacement: ChatMessage = { id: 'event-3', role: 'user', node: 'task', text: 'replacement',
    files: [{ name: 'notes.txt', type: 'text/plain', size: 1 }] };
  assert.deepEqual(activeLocalNodeMessages([replacement], { ...emptySnapshot, events }, 'task'), [replacement]);
  const retired = { ...replacement, id: 'event-2' };
  assert.deepEqual(activeLocalNodeMessages([retired], { ...emptySnapshot, events }, 'task'), []);
});

test('fresh restart drops pre-restart durable conversation_edited events and local session entries', () => {
  const attempt1 = { ...work, id: 'attempt-1', revision: 1, attempt: 1, sessionId: 'old', after: '', status: 'completed', startedAt: 1, completedAt: 2 };
  const attempt2 = { ...attempt1, id: 'attempt-2', revision: 2, attempt: 2, startedAt: 3, completedAt: 4 };
  const fresh = { ...attempt1, id: 'attempt-3', revision: 3, attempt: 3, sessionId: 'new', status: 'running', startedAt: 10, completedAt: null };
  const state: Snapshot = {
    ...emptySnapshot,
    runId: 'run-1',
    supersededExecutionIds: ['attempt-1', 'attempt-2'],
    executions: [attempt1, attempt2, fresh],
    events: [
      { sequence: 1, timestamp: 1, type: 'started', execution: attempt1 },
      { sequence: 2, timestamp: 2, type: 'invalidated', target: 'task', instruction: 'old follow-up', request_id: 'old-req', human: true },
      { sequence: 3, timestamp: 3, type: 'conversation_edited', target: 'task', nodes: ['task'], from_event_sequence: 2, from_execution_id: 'attempt-1', old_instruction: 'old follow-up', instruction: 'edited before restart', first_turn: false },
      { sequence: 4, timestamp: 4, type: 'started', execution: attempt2 },
      { sequence: 8, timestamp: 8, type: 'node_messaged', node: 'task', instruction: 'queued for fresh', request_id: 'claimed-req', queued: true },
      { sequence: 10, timestamp: 10, type: 'started', execution: fresh, fresh_restart: true, message_sequences: [8] },
    ],
  };
  assert.deepEqual(
    activeEvents(state, 'task').filter(event => !!event.instruction).map(event => event.instruction),
    ['queued for fresh'],
    'a fresh restart drops pre-restart conversation_edited turns while keeping claimed input',
  );
  const initial: ChatMessage = { id: 'msg-initial-goal', role: 'user', text: 'goal', runId: 'run-1' };
  const staleEdited: ChatMessage = { id: 'event-2', role: 'user', text: 'edited before restart', node: 'task', runId: 'run-1' };
  const staleFollowUp: ChatMessage = { id: 'msg-old-req', role: 'user', text: 'old follow-up', node: 'task', runId: 'run-1', steerRequestId: 'old-req' };
  const claimedLocal: ChatMessage = { id: 'msg-claimed-req', role: 'user', text: 'queued for fresh', node: 'task', runId: 'run-1', steerRequestId: 'claimed-req' };
  const postRestart: ChatMessage = { id: 'msg-post', role: 'user', text: 'after restart', node: 'task', runId: 'run-1', steerRequestId: 'post-req' };
  assert.deepEqual(
    activeLocalNodeMessages([initial, staleFollowUp, staleEdited, claimedLocal, postRestart], state, 'task', true).map(m => m.id),
    ['msg-initial-goal', 'msg-claimed-req', 'msg-post'],
  );
});

test('an old opening edit cannot discard a local replacement in a fresh conversation', () => {
  const fresh = { id: 'fresh', node: 'task' } as Snapshot['executions'][number];
  const state: Snapshot = {
    ...emptySnapshot,
    executions: [fresh],
    events: [
      { sequence: 1, timestamp: 1, type: 'conversation_edited', target: 'task', nodes: ['task'], first_turn: true,
        old_instruction: 'old opening', instruction: 'previous opening' },
      { sequence: 2, timestamp: 2, type: 'started', execution: fresh, fresh_restart: true },
      { sequence: 3, timestamp: 3, type: 'steered', node: 'task', execution_id: fresh.id, instruction: 'follow-up', request_id: 'follow-up' },
      { sequence: 4, timestamp: 4, type: 'conversation_edited', target: 'task', nodes: ['task'],
        from_event_sequence: 3, from_execution_id: fresh.id, old_instruction: 'follow-up', instruction: 'replacement' },
    ],
  };
  const replacement: ChatMessage = { id: 'msg-follow-up', role: 'user', node: 'task', text: 'replacement' };
  assert.deepEqual(activeLocalNodeMessages([replacement], state, 'task'), [replacement]);
});

test('first_turn edit with nonzero log header offset does not keep superseded execution as retained prefix', () => {
  const first = { ...work, id: 'exec-1', revision: 1, attempt: 1, sessionId: 'sess', after: '', status: 'completed', startedAt: 1, completedAt: 2 };
  const second = { ...first, id: 'exec-2', revision: 2, attempt: 2, startedAt: 3, completedAt: 4 };
  const state: Snapshot = {
    ...emptySnapshot,
    runId: 'run-1',
    supersededExecutionIds: ['exec-1'],
    executions: [first, second],
    events: [
      { sequence: 1, timestamp: 1, type: 'started', execution: first },
      { sequence: 2, timestamp: 2, type: 'conversation_edited', target: 'task', nodes: ['task'],
        from_execution_id: 'exec-1', from_output_offset: 42, first_turn: true,
        old_instruction: 'inspect image', instruction: 'inspect image' },
      { sequence: 3, timestamp: 3, type: 'started', execution: second },
    ],
  };
  assert.deepEqual(
    nodeConversationExecutions(state, 'task').map(exec => exec.id),
    ['exec-2'],
    're-editing the opening message must target the active replacement execution, not the superseded opening execution',
  );
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { activePlannerOutput, plannerConversationEdits, plannerHistoryIds, plannerTurnIds, reviewPlanningIds } from '../src/lib/plannerOutput.ts';
import { plannerBranch, plannerLogEnd } from '../src/lib/plannerHistory.ts';
import { fixtureConfig, planningActivity, runFixture } from "./fixtures/run-snapshot.ts";
import { createPlanningRecovery, planningErrorForDisplay, recoveredPlanningForDisplay, runningPlanningFromSnapshot } from '../src/services/planningRecovery.ts';
import { defaultConfig, emptySnapshot, type PlanningSummary, type Snapshot } from '../src/types.ts';

const source = (id: string) => JSON.stringify({ type: 'pi_n_planning_source', planningId: id });
const user = (text: string) => JSON.stringify({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text }] } });

test('Planner uses projected byte windows and replacements instead of guessing from history', () => {
  const snapshot: Snapshot = { ...emptySnapshot, events: [
    { sequence: 1, timestamp: 1, type: 'created', planning_id: 'old' },
    { sequence: 2, timestamp: 2, type: 'planner_conversation_edited', old_instruction: 'same', instruction: 'replacement',
      planner_cut: {
        replacement: { planning_id: 'selected', request_id: 'edit-16' },
        removed_planning_ids: ['old'], removed_input_sequences: [] } },
    { sequence: 3, timestamp: 3, type: 'graph_revised', planning_id: 'unrelated' },
    { sequence: 4, timestamp: 4, type: 'graph_revised', planning_id: 'selected' },
  ], plannerHistory: {
    removedPlanningIds: [], removedInputSequences: [5], prefixes: [{ planning_id: 'old', end_offset: 17 }],
    replacements: [{ sequence: 2, planningId: 'selected' }],
  } };
  const current = plannerBranch(snapshot);
  assert.equal(plannerLogEnd(current, 'old'), 17);
  assert.equal(current.replacements.get('selected')?.instruction, 'replacement');
  assert.equal(current.replacements.has('unrelated'), false);
  const standalone = plannerBranch(snapshot.events);
  assert.equal(plannerLogEnd(standalone, 'old'), 0, 'standalone events apply the explicit cut');
  assert.deepEqual([...standalone.replacements], [...current.replacements]);
});

test('a recorded Planner cut follows the selected receipt across identical timestamps and assistant-only pages', () => {
  const keep = '11111111-1111-4111-8111-111111111111';
  const edited = '22222222-2222-4222-8222-222222222222';
  const row = (id: string) => JSON.stringify({ type: 'message_start', message: {
    role: 'user', content: 'same', timestamp: 10, piNPlannerSteerId: id,
  } });
  const marker = (startOffset: number) => JSON.stringify({ type: 'pi_n_planning_source', planningId: 'first', startOffset });
  const retained = [row(keep), '保留的答复', ''].join('\n');
  const end = Buffer.byteLength(retained);
  const events = [
    { type: 'created', planning_id: 'first' },
    { type: 'graph_revised', planning_id: 'abandoned' },
    { type: 'planner_conversation_edited', old_instruction: 'same', from_message_timestamp: 10,
      planner_cut: {
        replacement: { planning_id: 'replacement', request_id: 'edit-43' },
        removed_planning_ids: ['abandoned'], removed_input_sequences: [2, 4],
        prefix: { planning_id: 'first', request_id: edited, end_offset: end } } },
    { type: 'graph_revised', planning_id: 'replacement' },
  ];
  const edits = plannerConversationEdits(events);
  const next = [source('replacement'), row(keep), 'new answer', ''].join('\n');
  const suffix = [source('abandoned'), 'abandoned answer', next].join('\n');
  assert.equal(activePlannerOutput(marker(0) + '\n' + retained + row(edited) + '\nold answer\n' + suffix, edits),
    marker(0) + '\n' + retained + next);
  assert.equal(activePlannerOutput(marker(end + 1) + '\nold answer\n' + suffix, edits), next);
  assert.equal(activePlannerOutput(marker(0) + '\n' + retained, edits), marker(0) + '\n' + retained);
  assert.deepEqual(plannerHistoryIds({ events, savedPlannerId: 'abandoned', planning: false, live: false,
    continuation: false, backgroundReview: false, routeType: 'graph' }), ['first', 'replacement']);
});

test('a Planner inline cut without a queue ID uses the latest byte boundary, never the first untagged user', () => {
  const marker = JSON.stringify({ type: 'pi_n_planning_source', planningId: 'p', startOffset: 20 });
  const first = user('same') + '\n原答复🚀\n';
  const second = user('same') + '\nsecond reply\n';
  const end = 20 + Buffer.byteLength(first);
  const cut = (end_offset?: number) => ({ type: 'planner_conversation_edited', old_instruction: 'same',
    planner_cut: {
      replacement: { planning_id: 'pending', request_id: 'edit-64' },
      removed_planning_ids: [], removed_input_sequences: [], prefix: { planning_id: 'p', end_offset } } });
  const old = cut(end + Buffer.byteLength(second));
  const log = marker + '\n' + first + second + user('same') + '\nold reply\n';
  assert.equal(plannerLogEnd(undefined, 'p'), undefined, 'the trace is uncut');
  for (const endOffset of [end, 0, undefined]) {
    const branch = plannerBranch([old, cut(endOffset)]);
    assert.equal(plannerLogEnd(branch, 'p'), endOffset ?? 0);
    assert.equal(plannerLogEnd(branch, 'unrelated'), undefined);
    assert.equal(branch.prefixes.get('p')?.unavailable, endOffset === undefined);
    assert.equal(branch.edits.at(-1)?.cut?.prefix?.end_offset, endOffset, 'keep the original cut intact');
    assert.equal(activePlannerOutput(log, branch.edits), endOffset ? marker + '\n' + first : '');
  }
  for (const firstCut of [cut(end), cut()]) {
    const branch = plannerBranch([firstCut, old]);
    assert.equal(plannerLogEnd(branch, 'p'), firstCut.planner_cut.prefix.end_offset ?? 0, 'a later cut cannot grow a prefix');
    assert.doesNotMatch(activePlannerOutput(log, branch.edits), /second reply|old reply/);
  }
  assert.equal(activePlannerOutput('assistant-only tail', plannerConversationEdits([cut()])), '');
  assert.equal(activePlannerOutput(log, plannerConversationEdits([{ type: 'planner_conversation_edited', old_instruction: 'same',
    planner_cut: {
      replacement: { planning_id: "pending", request_id: "edit-83" },
      removed_planning_ids: [], removed_input_sequences: [] } }])), log);
});

test('a shorter Planner branch retires the superseded replacement prompt and its attempt', () => {
  const events = [
    { type: 'created', planning_id: 'original' },
    { type: 'planner_conversation_edited', sequence: 2, instruction: 'stale prompt', planner_cut: {
      replacement: { planning_id: 'old', request_id: 'edit-89' },
      removed_planning_ids: [], removed_input_sequences: [], prefix: { planning_id: 'original', end_offset: 800 } } },
    { type: 'graph_revised', planning_id: 'old' },
    { type: 'planner_conversation_edited', sequence: 4, instruction: 'new prompt', planner_cut: {
      replacement: { planning_id: 'live', request_id: 'edit-92' },
      removed_planning_ids: ['old'], removed_input_sequences: [2], prefix: { planning_id: 'original', end_offset: 50 } } },
    { type: 'graph_revised', planning_id: 'live' },
  ];
  const branch = plannerBranch(events);
  assert.deepEqual([...branch.replacements], [['live', { instruction: 'new prompt', sequence: 4 }]]);
  assert.equal(plannerLogEnd(branch, 'original'), 50);
  assert.deepEqual(plannerTurnIds(events), ['original', 'old', 'live'], 'the trace keeps both attempts');
});

test("an edit without a branch cut cannot be replayed by text or timestamp", () => {
  assert.throws(() => plannerBranch([
    {type:"created", planning_id:"old"},
    {type:"planner_conversation_edited", old_instruction:"same", first_turn:true, from_message_timestamp:1},
  ]), /Unsupported Planner edit/);
  assert.throws(() => plannerBranch([{
    type: "planner_conversation_edited", planner_cut: { removed_planning_ids: [], removed_input_sequences: [] } as never,
  }]), /Unsupported Planner edit/);
});

test('the first Planner attempt marker, not a later summary or foreign receipt, binds a replacement', () => {
  const events = [
    { type: 'created', planning_id: 'old' },
    { type: 'planner_conversation_edited', sequence: 2, instruction: '/literal', planner_cut: {
      replacement: { planning_id: 'new', request_id: 'edit-112' },
      removed_planning_ids: [], removed_input_sequences: [] } },
    { type: 'planner_steer_status', planning_id: 'foreign' },
    { type: 'planner_steer_submitted', planning_id: 'new', sequence: 4, request_id: 'queued' },
    { type: 'planner_turn_aborted', planning_id: 'old' },
    { type: 'graph_revised', planning_id: 'new', planning: { planningId: 'new', goal: 'rewritten' } },
  ];
  const branch = plannerBranch(events);
  assert.deepEqual([...branch.replacements], [['new', { instruction: '/literal', sequence: 2 }]]);
  const after = plannerBranch([...events, { type: 'planner_conversation_edited', sequence: 7, first_turn: true, planner_cut: {
    replacement: { planning_id: 'now', request_id: 'edit-121' },
    removed_planning_ids: ['old', 'new'], removed_input_sequences: [2, 4] } },
    { type: 'planner_workspace_selected', planning_id: 'now' }]);
  assert.deepEqual([...after.removedPlanningIds], ['old', 'new']);
  assert.deepEqual([...after.removedInputSequences], [2, 4]);
  assert.equal(after.replacements.has('new'), false);
  assert.equal(after.removedPlanningIds.has('now'), false);
});

test('planning notice hides a user stop but not a planner failure', () => {
  assert.equal(planningErrorForDisplay('Planning was stopped for this Run', true), '');
  assert.equal(planningErrorForDisplay('Planning was stopped for this Run'), 'Planning was stopped for this Run');
  assert.equal(planningErrorForDisplay('different locale', true), '');
  assert.equal(planningErrorForDisplay('Planner process stopped unexpectedly'), 'Planner process stopped unexpectedly');
});

test('planning notice omits the empty graph diagnostic', () => {
  const empty = { code: 'E001', message: 'Graph must contain at least one node' };
  const other = { code: 'E204', message: 'Unknown endpoint' };
  assert.equal(planningErrorForDisplay(JSON.stringify([empty])), '');
  assert.deepEqual(JSON.parse(planningErrorForDisplay(JSON.stringify([empty, other]))), [other]);
  assert.equal(planningErrorForDisplay('Provider disconnected'), 'Provider disconnected');
});

for (const [saved, selected, belongs] of [
  ['\\\\?\\C:\\Work\\Project', 'c:/work/project/', true],
  ['\\\\?\\UNC\\Server\\Share\\Project', '//server/share/project/', true],
  ['/work/project/', '/work/project', true],
  ['C:\\Work\\Project', 'C:/Work/Project-other', false],
  ['\\\\server\\share\\Project', '//server/other/project', false],
  ['/work/Project', '/work/project', false],
] as const) {
  test(`failed Planner recovery preserves workspace identity for ${saved} and ${selected}`, async () => {
    const failed: PlanningSummary = { planningId: 'failed', runId: 'run', repository: saved,
      status: 'failed', roles: {}, totalPlanningDuration: 0, modelDuration: 0 };
    const published: Array<PlanningSummary | null> = [];
    const recovery = createPlanningRecovery({ listPlannings: async () => [failed], getPlanning: async () => failed },
      value => { published.push(value); });
    const scope = recovery.begin(selected);
    await recovery.restore(scope);
    assert.equal(published.at(-1), belongs ? failed : null, 'restoring uses workspace identity');
    await recovery.finish(scope, undefined, failed.planningId);
    assert.equal(published.at(-1), belongs ? failed : null, 'finishing uses the same workspace identity');
    await recovery.finish(scope, failed);
    assert.equal(published.at(-1), belongs ? failed : null, 'stream summaries use the same workspace identity');
  });
}

test('failed Planner discovery cannot borrow an error string, later clock or foreign attempt', async () => {
  const repository = '/repo';
  const turn = { planningId: 'failed', runId: 'run', repository, status: 'failed', roles: {},
    totalPlanningDuration: 0, modelDuration: 0, error: 'Planning was stopped for this Run' };
  const snapshot = { ...emptySnapshot, ...runFixture('run', 4), planType: 'graph' as const, approved: false, phase: 'planning_failed' as const,
    planningId: turn.planningId, planning: turn };
  for (const candidate of [{ ...turn, status: 'success' }, { ...turn, runId: 'other' }, { ...turn, planningId: 'other' }]) {
    const published: Array<PlanningSummary | null> = [];
    const recovery = createPlanningRecovery({ listPlannings: async () => [{ ...candidate, createdAt: 999 }],
      getPlanning: async () => candidate }, value => published.push(value));
    await recovery.restore(recovery.begin(repository), snapshot);
    assert.deepEqual(published, [null, null]);
  }
});

test('a delayed failed Planner cannot replace recovery after leaving its workspace', async () => {
  const pending = Promise.withResolvers<PlanningSummary>();
  const failed: PlanningSummary = { planningId: 'old', runId: 'run', repository: 'C:\\Work\\Project',
    status: 'failed', roles: {}, totalPlanningDuration: 0, modelDuration: 0 };
  const published: Array<PlanningSummary | null> = [];
  const recovery = createPlanningRecovery({ listPlannings: async () => [], getPlanning: () => pending.promise },
    value => { published.push(value); });
  const finish = recovery.finish(recovery.begin('c:/work/project'), undefined, 'old');
  recovery.begin('C:/Work/Other');
  pending.resolve(failed);
  await finish;
  assert.equal(published.at(-1), null);
  assert.ok(!published.includes(failed));
});

test('live Planner continuation does not replay the revision it is streaming', () => {
  const events = [
    { type: 'created', planning_id: 'initial', planning: { planningId: 'initial', createdAt: 100 } },
    { type: 'graph_revised', planning_id: 'revision', planning: { planningId: 'revision', createdAt: 200 } },
  ];
  const base = { events, planning: true, live: true, backgroundReview: false, routeType: 'graph', representedIds: ['revision'] };
  // The snapshot announces the new attempt before it commits a graph; its
  // durable JSONL must wait until the live transcript releases it.
  assert.deepEqual(plannerHistoryIds({ ...base, savedPlannerId: 'next', continuation: true }), ['initial', 'revision']);
  // `savedPlannerId` still names the last completed turn until the backend
  // announces the revision, so that turn stays visible during the handoff.
  assert.deepEqual(plannerHistoryIds({ ...base, savedPlannerId: 'revision', continuation: true }), ['initial', 'revision']);
  // Once the turn settles, the JSONL is authoritative and the newest attempt returns.
  assert.deepEqual(plannerHistoryIds({ ...base, savedPlannerId: 'next', continuation: true, planning: false }),
    ['initial', 'revision', 'next']);
  // Fresh planning renders only the live transcript, never durable history.
  assert.deepEqual(plannerHistoryIds({ ...base, savedPlannerId: 'next', continuation: false }), []);
});

test('an edit keeps the failed replacement turn it started', () => {
  const events = [
    { type: 'created', planning_id: 'initial', planning: { planningId: 'initial', createdAt: 100 } },
    { type: 'graph_revised', planning_id: 'followup', planning: { planningId: 'followup', createdAt: 200 } },
    { type: 'planner_conversation_edited', old_instruction: 'followup', planner_cut: {
      replacement: { planning_id: 'replacement', request_id: 'edit-221' },
      removed_planning_ids: ['followup'], removed_input_sequences: [] } },
    { type: 'planner_workspace_selected', planning: { planningId: 'replacement', createdAt: 300 } },
    { type: 'planner_turn_aborted', planning: { planningId: 'replacement', createdAt: 300, status: 'failed' } },
  ];
  const edits = plannerConversationEdits(events);
  assert.equal(edits[0].nextPlanningId, 'replacement');
  const log = [source('initial'), user('first'), 'initial reply',
    source('followup'), user('followup'), 'followup reply',
    source('replacement'), user('replacement'), 'failed reply'].join('\n') + '\n';
  const visible = activePlannerOutput(log, edits);
  assert.match(visible, /initial reply/);
  assert.match(visible, /failed reply/);
  assert.doesNotMatch(visible, /followup reply/);
});

test('only post-task review turns start a new transcript section', () => {
  const events = [
    { type: 'created', planning_id: 'initial', planning: { planningId: 'initial', createdAt: 100 } },
    { type: 'graph_revised', planning_id: 'revision', planning: { planningId: 'revision', createdAt: 200 } },
    { type: 'planner_review_started', planning_id: 'review-a', planning: { planningId: 'review-a', createdAt: 300 } },
    { type: 'planner_review_finished', planning: { planningId: 'review-a', status: 'failed' } },
    { type: 'planner_turn_aborted', planning: { planningId: 'aborted', createdAt: 350 } },
    { type: 'planner_review_started', planning: { planningId: 'review-b', createdAt: 400 } },
  ];
  assert.deepEqual([...reviewPlanningIds(events)], ['review-a', 'review-b']);
  // Ordinary revisions and aborted attempts continue the conversation.
  assert.deepEqual([...reviewPlanningIds(events.slice(0, 2))], []);
  assert.equal(reviewPlanningIds([]).size, 0);
});

test('a live review keeps the earlier Planner conversation before recovery markers settle', () => {
  const events = [
    { type: 'created', planning_id: 'initial', planning: { planningId: 'initial', createdAt: 100 } },
    { type: 'graph_revised', planning_id: 'revision', planning: { planningId: 'revision', createdAt: 200 } },
    { type: 'planner_review_started', planning: { planningId: 'review', status: 'running', createdAt: 300 } },
  ];
  const base = { events, savedPlannerId: 'review', planning: true, live: true, continuation: false,
    backgroundReview: false, routeType: 'graph' };
  // The live stream may own the review attempt, but it cannot erase the
  // committed turns that preceded it.
  assert.deepEqual(plannerHistoryIds({ ...base, recoveredPlanningId: undefined }), ['initial', 'revision']);
  assert.deepEqual(plannerHistoryIds({ ...base, recoveredPlanningId: 'review' }), ['initial', 'revision']);
  // Once the review is durable history rather than a live stream, it joins them.
  assert.deepEqual(plannerHistoryIds({ ...base, live: false, recoveredPlanningId: 'review' }),
    ['initial', 'revision', 'review']);
});

test('aborted revision turns stay in the replayed Planner conversation', () => {
  const events = [
    { type: 'planning_started', planning: { planningId: 'start' } },
    { type: 'created', planning_id: 'initial', planning: { planningId: 'initial', createdAt: 100 } },
    { type: 'graph_revised', planning_id: 'rev1', planning: { planningId: 'rev1', createdAt: 200 } },
    { type: 'planner_review_started', planning: { planningId: 'review1', status: 'running', createdAt: 300 } },
    { type: 'planner_review_finished', planning: { planningId: 'review1', status: 'failed' } },
    { type: 'graph_revised', planning_id: 'rev2', planning: { planningId: 'rev2', createdAt: 400 } },
    // Recovery records the interrupted turn after later turns; createdAt restores order.
    { type: 'planner_turn_aborted', planning: { planningId: 'aborted', status: 'failed', createdAt: 350 } },
    { type: 'finished', execution_id: 'e1' },
  ];
  assert.deepEqual(plannerTurnIds(events), ['initial', 'rev1', 'review1', 'aborted', 'rev2']);
  assert.deepEqual(plannerTurnIds([]), []);
  assert.deepEqual(plannerTurnIds([{ type: 'planner_turn_aborted' }]), []);
  assert.deepEqual(plannerTurnIds([
    { type: 'created', planning_id: 'a' },
    { type: 'graph_revised', planning_id: 'b' },
    { type: 'planner_turn_aborted', planning: { planningId: 'c', createdAt: 5 } },
  ]), ['a', 'b', 'c']);
});

test('pre-graph follow-ups retain their own prompt and explicit edit boundary', () => {
  const events = [
    { sequence: 1, type: 'planning_started', planning: { planningId: 'first', goal: 'same' } },
    { sequence: 2, type: 'planning_failed', planning: { planningId: 'first' } },
    { sequence: 3, type: 'planning_started', planning: { planningId: 'retry', goal: 'same' } },
    { sequence: 4, type: 'planning_failed', planning: { planningId: 'retry' } },
    { sequence: 5, type: 'planning_started', planning: { planningId: 'continued', goal: 'same', continuedFrom: 'retry' } },
    { sequence: 6, type: 'created', planning_id: 'continued' },
  ];
  const original = plannerBranch(events);
  assert.equal(original.attempts.get('first')?.opening, true);
  assert.ok(!original.attempts.get('retry')?.opening);
  assert.ok(!original.attempts.get('continued')?.opening);
  for (const first_turn of [false, true]) {
    const branch = plannerBranch([...events,
      { sequence: 7, type: 'planner_conversation_edited', first_turn, old_instruction: 'same', instruction: 'new',
        planner_cut: {
          replacement: { planning_id: 'replacement', request_id: 'edit-307' },
          removed_planning_ids: first_turn ? ['first', 'retry', 'continued'] : ['retry', 'continued'], removed_input_sequences: [] } },
      { sequence: 8, type: 'planning_started', planning: { planningId: 'replacement', goal: 'new' } },
      { sequence: 9, type: 'created', planning_id: 'replacement' },
    ]);
    assert.deepEqual([...branch.removedPlanningIds], first_turn ? ['first', 'retry', 'continued'] : ['retry', 'continued']);
    assert.equal(!!branch.attempts.get('replacement')?.opening, first_turn);
    assert.deepEqual(branch.replacements.get('replacement'), { instruction: 'new', sequence: 7 });
  }
});

test('failed initial planning turns with Planner output stay in history across follow-ups', () => {
  const events = [
    { type: 'planning_started', planning: { planningId: 'p0', createdAt: 10 } },
    // Failed before Pi ran (no roles.planner) — skipped so history does not request a missing log.
    { type: 'planning_failed', planning: { planningId: 'p0', createdAt: 10, roles: {} } },
    { type: 'planning_started', planning: { planningId: 'p1', createdAt: 20 } },
    { type: 'planning_failed', planning: { planningId: 'p1', createdAt: 20, roles: { planner: { durationSeconds: 5 } } } },
    { type: 'planning_started', planning: { planningId: 'p2', createdAt: 30 } },
  ];
  assert.deepEqual(plannerTurnIds(events), ['p1']);
  // While the follow-up p2 streams live, p1 remains in saved history and p2 is excluded.
  assert.deepEqual(plannerHistoryIds({
    events, savedPlannerId: 'p2', planning: true, live: true, continuation: true,
    backgroundReview: false, routeType: 'graph',
  }), ['p1']);
  // Once p2 commits, both p1 and p2 replay in order.
  const committed = [...events, { type: 'created', planning_id: 'p2', planning: { planningId: 'p2', createdAt: 30 } }];
  assert.deepEqual(plannerHistoryIds({
    events: committed, savedPlannerId: 'p2', planning: false, live: false, continuation: false,
    backgroundReview: false, routeType: 'graph',
  }), ['p1', 'p2']);
});

test('linked recovery takes the committed route from its own running Planner snapshot', () => {
  const repository = 'C:\\Users\\repo';
  const summary: PlanningSummary = { planningId: 'review', runId: 'graph-run', repository,
    roles: {}, status: 'running', totalPlanningDuration: 0, modelDuration: 0 };
  const snapshot: Snapshot = { ...emptySnapshot, ...runFixture("graph-run", 1, planningActivity), approved: true, phase: 'running', planType: 'graph',
    config: { ...defaultConfig, repository }, planningId: 'review', planning: { ...summary, planType: 'graph' } };
  assert.equal(runningPlanningFromSnapshot(summary, snapshot, 'c:/users/repo/')?.planType, 'graph');
  assert.equal(runningPlanningFromSnapshot({ ...summary, planType: 'serial' }, snapshot, repository)?.planType, 'graph');
  assert.equal(runningPlanningFromSnapshot(summary, { ...snapshot, phase: 'planning', planning: null }, repository), null,
    'an identity without a committed running summary cannot reattach a directory hint');
  assert.equal(runningPlanningFromSnapshot(summary, { ...snapshot, phase: 'planning', planning: { ...summary, status: undefined } }, repository), null,
    'the planning phase cannot supply a missing running status');
});

test('stale, superseded and foreign planning hints cannot resurrect or combine Runs', () => {
  const repository = '/repo';
  const summary: PlanningSummary = { planningId: 'review', runId: 'graph-run', repository,
    roles: {}, status: 'running', totalPlanningDuration: 0, modelDuration: 0 };
  const snapshot: Snapshot = { ...emptySnapshot, ...runFixture("graph-run", 1, planningActivity), approved: true, phase: 'running', planType: 'graph',
    config: { ...defaultConfig, repository }, planningId: 'review', planning: summary };
  assert.equal(runningPlanningFromSnapshot(summary, { ...snapshot, planning: { ...summary, runId: "other" } }, repository), null);
  assert.equal(runningPlanningFromSnapshot(summary, { ...snapshot, ...runFixture("graph-run", 2) }, repository), null);
  for (const status of ['failed', 'success', 'cancelled']) {
    assert.equal(runningPlanningFromSnapshot(summary, { ...snapshot, planning: { ...summary, status } }, repository), null);
  }
  assert.equal(runningPlanningFromSnapshot(summary, { ...snapshot, planningId: 'new', planning: { ...summary, planningId: 'new' } }, repository), null);
  assert.equal(runningPlanningFromSnapshot(summary, { ...snapshot, runId: 'other-run' }, repository), null);
  assert.equal(runningPlanningFromSnapshot({ ...summary, repository: '/other' }, snapshot, repository), null);
  assert.equal(runningPlanningFromSnapshot(summary, { ...snapshot, config: { ...defaultConfig, repository: '/other' } }, repository), null);
  assert.equal(runningPlanningFromSnapshot(summary, { ...snapshot, planning: null }, repository), null,
    'an old running phase without a running Planner is not sufficient');
});

test('a newer live Planner turn retires the recovered snapshot instead of keeping it marked running', () => {
  const running = {
    planningId: 'review', roles: {}, totalPlanningDuration: 0, modelDuration: 0, status: 'running',
  };
  assert.equal(recoveredPlanningForDisplay(running, null, false, false)?.planningId, 'review');
  // A poll can discover a turn before its Run snapshot has a planning summary;
  // an absent snapshot summary must not erase that discovery.
  assert.equal(recoveredPlanningForDisplay(null, running, false, false), undefined);
  // A run switch can pair the previous run's terminal summary with the newly
  // discovered running turn; the older snapshot must not erase it.
  const previousRun = { ...running, planningId: 'old-run', status: 'failed', createdAt: 1 };
  const discovered = { ...running, planningId: 'new-run', status: 'running', createdAt: 2 };
  assert.equal(recoveredPlanningForDisplay(previousRun, discovered, false, false), undefined, 'keep the poll-discovered turn');
  // The browser owns a new stream: its live transcript is authoritative.
  assert.equal(recoveredPlanningForDisplay(running, running, true, false), null);
  // A request is in flight: an existing recovery stays (no unmount flash),
  // and a not-yet-adopted turn is not adopted mid-request.
  assert.equal(recoveredPlanningForDisplay(running, running, false, true)?.planningId, 'review');
  assert.equal(recoveredPlanningForDisplay(running, null, false, true), undefined);
  // Terminal snapshots never remain a recovered live turn.
  assert.equal(recoveredPlanningForDisplay({ ...running, status: 'failed' }, running, false, false), null);
  // A newer snapshot supersedes the recovered ID (the stale-display bug).
  const staleReview = { ...running, planningId: 'review', createdAt: 1 };
  const continuation = { ...running, planningId: 'continue', createdAt: 2 };
  assert.equal(recoveredPlanningForDisplay(continuation, staleReview, false, false)?.planningId, 'continue');
  assert.equal(recoveredPlanningForDisplay(continuation, staleReview, true, false), null);
});

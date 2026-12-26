import assert from 'node:assert/strict';
import test from 'node:test';
import { activePlannerOutput, plannerConversationEdits, plannerHistoryIds, plannerTurnIds, reviewPlanningIds } from '../src/lib/plannerOutput.ts';
import { plannerBranch, plannerLogEnd, plannerReplayEdits } from '../src/lib/plannerHistory.ts';
import { runCompletionEvidence } from '../src/services/runCompletion.ts';
import { selectFinalOutputSources } from '../src/services/notificationTranscript.ts';
import { plannerSteerRows } from '../src/services/plannerSteers.ts';
import { createPlanningRecovery, planningErrorForDisplay, recoveredPlanningForDisplay, runningPlanningFromSnapshot } from '../src/services/planningRecovery.ts';
import { defaultConfig, emptySnapshot, type PlanningSummary, type Snapshot } from '../src/types.ts';

const source = (id: string) => JSON.stringify({ type: 'pi_n_planning_source', planningId: id });
const user = (text: string) => JSON.stringify({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text }] } });

test('Planner uses projected byte windows, replacements and unresolved edits instead of guessing from history', () => {
  const snapshot: Snapshot = { ...emptySnapshot, events: [
    { sequence: 1, timestamp: 1, type: 'created', planning_id: 'old' },
    { sequence: 2, timestamp: 2, type: 'planner_conversation_edited', old_instruction: 'same', instruction: 'replacement',
      planner_cut: { removed_planning_ids: ['old'], removed_input_sequences: [] } },
    { sequence: 3, timestamp: 3, type: 'graph_revised', planning_id: 'unrelated' },
    { sequence: 4, timestamp: 4, type: 'graph_revised', planning_id: 'selected' },
    { sequence: 5, timestamp: 5, type: 'planner_conversation_edited', old_instruction: 'legacy' },
    { sequence: 6, timestamp: 6, type: 'planner_conversation_edited', old_instruction: 'unlocated' },
  ], plannerHistory: {
    removedPlanningIds: [], removedInputSequences: [5], prefixes: [{ planning_id: 'old', end_offset: 17 }],
    replacements: [{ sequence: 2, planningId: 'selected' }], unresolvedEdits: [6],
  } };
  const current = plannerBranch(snapshot);
  assert.equal(plannerLogEnd(current, 'old'), 17);
  assert.equal(current.replacements.get('selected')?.instruction, 'replacement');
  assert.equal(current.replacements.has('unrelated'), false);
  assert.deepEqual(plannerReplayEdits(current).map(e => e.old_instruction), ['unlocated']);
  assert.equal(plannerLogEnd(plannerBranch(snapshot.events), 'old'), 0, 'old sidecars still replay the event delta');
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
      planner_cut: { removed_planning_ids: ['abandoned'], removed_input_sequences: [2, 4],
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
    planner_cut: { removed_planning_ids: [], removed_input_sequences: [], prefix: { planning_id: 'p', end_offset } } });
  const old = cut(end + Buffer.byteLength(second));
  const log = marker + '\n' + first + second + user('same') + '\nold reply\n';
  assert.equal(plannerLogEnd(undefined, 'p'), undefined, 'the trace is uncut');
  for (const endOffset of [end, 0, undefined]) {
    const branch = plannerBranch([old, cut(endOffset)]);
    assert.equal(plannerLogEnd(branch, 'p'), endOffset ?? 0);
    assert.equal(plannerLogEnd(branch, 'unrelated'), undefined);
    assert.equal(branch.prefixes.get('p')?.unavailable, endOffset === undefined);
    assert.equal(branch.edits.at(-1)?.cut?.prefix?.end_offset, endOffset, 'keep the original cut intact');
    assert.deepEqual(plannerReplayEdits(branch), [], 'even an unresolved cut is not a legacy edit');
    assert.equal(activePlannerOutput(log, branch.edits), endOffset ? marker + '\n' + first : '');
  }
  for (const firstCut of [cut(end), cut()]) {
    const branch = plannerBranch([firstCut, old]);
    assert.equal(plannerLogEnd(branch, 'p'), firstCut.planner_cut.prefix.end_offset ?? 0, 'a later cut cannot grow a prefix');
    assert.doesNotMatch(activePlannerOutput(log, branch.edits), /second reply|old reply/);
  }
  assert.equal(activePlannerOutput('assistant-only tail', plannerConversationEdits([cut()])), '');
  assert.equal(activePlannerOutput(log, plannerConversationEdits([{ type: 'planner_conversation_edited', old_instruction: 'same',
    planner_cut: { removed_planning_ids: [], removed_input_sequences: [] } }])), log);
});

test('a shorter Planner branch retires the superseded replacement prompt and its attempt', () => {
  const events = [
    { type: 'created', planning_id: 'original' },
    { type: 'planner_conversation_edited', sequence: 2, instruction: 'stale prompt', planner_cut: {
      removed_planning_ids: [], removed_input_sequences: [], prefix: { planning_id: 'original', end_offset: 800 } } },
    { type: 'graph_revised', planning_id: 'old' },
    { type: 'planner_conversation_edited', sequence: 4, instruction: 'new prompt', planner_cut: {
      removed_planning_ids: ['old'], removed_input_sequences: [2], prefix: { planning_id: 'original', end_offset: 50 } } },
    { type: 'graph_revised', planning_id: 'live' },
  ];
  const branch = plannerBranch(events);
  assert.deepEqual([...branch.replacements], [['live', { instruction: 'new prompt', sequence: 4 }]]);
  assert.equal(plannerLogEnd(branch, 'original'), 50);
  assert.deepEqual(plannerTurnIds(events), ['original', 'old', 'live'], 'the trace keeps both attempts');
});

test('a legacy edit cannot prune an equal-text modern replacement after its own attempt is removed', () => {
  const branch = plannerBranch([
    { type: 'created', planning_id: 'first' },
    { type: 'planner_conversation_edited', sequence: 2, old_instruction: 'again', instruction: 'abandoned' },
    { type: 'graph_revised', planning_id: 'middle' },
    { type: 'planner_conversation_edited', sequence: 4, instruction: 'again',
      planner_cut: { removed_planning_ids: ['middle'], removed_input_sequences: [2] } },
    { type: 'graph_revised', planning_id: 'new' },
  ]);
  const log = [source('new'), user('again'), 'retained'].join('\n');
  assert.equal(activePlannerOutput(log, plannerReplayEdits(branch), { planningIds: ['first', 'new'] }), log);
});

test('a retired replacement still clips the inline user and reply in the preceding Planner log', () => {
  const snapshot: Snapshot = { ...emptySnapshot, events: [
    { type: 'created', sequence: 1, timestamp: 1, planning_id: 'first' },
    { type: 'planner_conversation_edited', sequence: 2, timestamp: 2, old_instruction: 'again', instruction: 'old' },
    { type: 'graph_revised', sequence: 3, timestamp: 3, planning_id: 'middle' },
    { type: 'planner_conversation_edited', sequence: 4, timestamp: 4, instruction: 'again',
      planner_cut: { removed_planning_ids: ['middle'], removed_input_sequences: [2] } },
    { type: 'graph_revised', sequence: 5, timestamp: 5, planning_id: 'new' },
  ], plannerHistory: {
    removedPlanningIds: ['middle'], removedInputSequences: [2], unresolvedEdits: [2], prefixes: [],
    replacements: [{ planningId: 'new', sequence: 4 }],
  } };
  const prefix = [source('first'), user('goal'), 'kept'];
  const replacement = [source('new'), user('again'), 'new reply'];
  const log = [...prefix, user('again'), 'discarded reply', ...replacement].join('\n');
  for (const branch of [plannerBranch(snapshot), plannerBranch(snapshot.events)]) {
    assert.equal(activePlannerOutput(log, plannerReplayEdits(branch), { planningIds: ['first', 'new'] }),
      [...prefix, ...replacement].join('\n'));
  }
});

test('the first Planner attempt marker, not a later summary or foreign receipt, binds a replacement', () => {
  const events = [
    { type: 'created', planning_id: 'old' },
    { type: 'planner_conversation_edited', sequence: 2, instruction: '/literal', planner_cut: {
      removed_planning_ids: [], removed_input_sequences: [] } },
    { type: 'planner_steer_status', planning_id: 'foreign' },
    { type: 'planner_steer_submitted', planning_id: 'new', sequence: 4, request_id: 'queued' },
    { type: 'planner_turn_aborted', planning_id: 'old' },
    { type: 'graph_revised', planning_id: 'new', planning: { planningId: 'new', goal: 'rewritten' } },
  ];
  const branch = plannerBranch(events);
  assert.deepEqual([...branch.replacements], [['new', { instruction: '/literal', sequence: 2 }]]);
  const after = plannerBranch([...events, { type: 'planner_conversation_edited', sequence: 7, first_turn: true },
    { type: 'planner_workspace_selected', planning_id: 'now' }]);
  assert.deepEqual([...after.removedPlanningIds], ['old', 'new']);
  assert.deepEqual([...after.removedInputSequences], [2, 4]);
  assert.equal(after.replacements.has('new'), false);
  assert.equal(after.removedPlanningIds.has('now'), false);
});

test('a legacy edit cannot use an equal-text identified submission as its cut', () => {
  const submission = { type: 'planner_steer_submitted', planning_id: 'a', sequence: 2, timestamp: 10,
    request_id: 'tag', instruction: 'again' };
  const edit = { type: 'planner_conversation_edited', sequence: 4, timestamp: 10, old_instruction: 'again', instruction: 'changed' };
  const events = [{ type: 'created', planning_id: 'a', sequence: 1, timestamp: 10 }, submission,
    { ...submission, sequence: 3, type: 'planner_steer_status', status: 'failed' }, edit];
  const branch = plannerBranch(events);
  assert.equal(branch.removedInputSequences.size, 0);
  assert.deepEqual(plannerSteerRows(events, [], { branch, planning: false, visibleIds: new Set() }).map(row => row.status), ['failed']);
  const bridge = { id: 'msg-tag', plannerSteerId: 'tag', plannerAttemptId: 'b', text: 'same', role: 'user' as const };
  assert.deepEqual(plannerSteerRows(events, [bridge], { branch, planning: true, activePlanningId: 'b', visibleIds: new Set() })
    .map(row => [row.planningId, row.status]), [['b', 'submitting']], 'a foreign failure cannot duplicate a live bridge');
  const turn = (planningId: string, createdAt: number) => ({ type: 'graph_revised', planning: { planningId, createdAt, goal: 'again' } });
  const two = [turn('one', 20), turn('two', 30)];
  assert.equal(plannerBranch([...two, edit]).removedPlanningIds.size, 0);
  const selected = plannerBranch([...two, { ...edit, from_message_timestamp: 25 }]);
  assert.deepEqual([...selected.removedPlanningIds], ['one', 'two']);
  assert.equal(plannerBranch([...two, { ...edit, from_message_timestamp: 15 }]).removedPlanningIds.size, 0);
});

test('a preflight-only replacement is an input and a legacy opening retires only previous submissions', () => {
  const replace = { type: 'planner_conversation_edited', sequence: 1, timestamp: 20, instruction: '/literal',
    planner_cut: { removed_planning_ids: [], removed_input_sequences: [] } };
  const select = { type: 'planner_conversation_edited', sequence: 2, timestamp: 30, old_instruction: '/literal', instruction: 'new' };
  assert.deepEqual([...plannerBranch([replace, select]).removedInputSequences], [1]);
  assert.equal(plannerBranch([replace, { ...select, from_message_timestamp: 19 }]).removedInputSequences.size, 0);
  const sent = { type: 'planner_steer_submitted', planning_id: 'legacy', sequence: 1, timestamp: 10, request_id: 'old', instruction: 'same' };
  const events = [sent, { ...select, first_turn: true }, { ...sent, sequence: 3, timestamp: 35, request_id: 'new' }];
  const branch = plannerBranch(events);
  assert.equal(plannerLogEnd(branch, 'legacy'), 0, 'the old output cannot be opened');
  assert.deepEqual(plannerSteerRows(events, [], { branch, planning: false, visibleIds: new Set() })
    .map(row => [row.id, row.status]), [['new', 'unknown']]);
  const modern = [...events, { ...replace, sequence: 4,
    planner_cut: { removed_planning_ids: ['legacy', 'retired'], removed_input_sequences: [3] } },
    { ...sent, sequence: 5, request_id: 'late' },
    { type: 'planner_turn_aborted', planning_id: 'retired', sequence: 6, timestamp: 40 },
    { type: 'graph_revised', planning_id: 'next', sequence: 7, timestamp: 41 }];
  assert.deepEqual(plannerSteerRows(modern, [], { planning: false, visibleIds: new Set() }), []);
  assert.equal(plannerBranch(modern).replacements.get('next')?.sequence, 4);
});

test('legacy edits fence stale notification fallbacks and ignore late failures on a retired attempt', () => {
  const summary = (planningId: string): PlanningSummary => ({
    planningId, status: 'success', roles: {}, totalPlanningDuration: 0, modelDuration: 0,
  });
  const stale = summary('old'), live = summary('live');
  const snapshot: Snapshot = { ...emptySnapshot, planType: 'graph', phase: 'awaiting_approval', planning: stale, events: [
    { type: 'created', sequence: 1, timestamp: 1, planning: stale },
    { type: 'planner_conversation_edited', sequence: 2, timestamp: 2, old_instruction: 'rewritten', instruction: 'edited' },
    { type: 'planner_review_finished', sequence: 3, timestamp: 3, planning: stale },
  ] };
  assert.equal(runCompletionEvidence(snapshot), undefined);
  assert.deepEqual(selectFinalOutputSources(snapshot), []);
  const next = { ...snapshot, planning: live, events: [...snapshot.events,
    { type: 'graph_revised', sequence: 4, timestamp: 4, planning: live },
    { type: 'planning_failed', sequence: 5, timestamp: 5, planning: { ...stale, status: 'failed' } }] };
  assert.equal(runCompletionEvidence(next)?.key, 'event:4');
  assert.deepEqual(selectFinalOutputSources(next), [{ kind: 'planning', planningId: 'live' }]);
});

test('planning notice hides a user stop but not a planner failure', () => {
  assert.equal(planningErrorForDisplay('Planning was stopped for this Run'), '');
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

test('Planner branch hides only abandoned turns while retaining earlier context and the new revision', () => {
  const log = [source('a'), user('original'), 'before', user('old follow-up'), 'abandoned',
    source('b'), user('obsolete'), 'abandoned too', source('c'), user('edited'), 'new reply'].join('\n') + '\n';
  const visible = activePlannerOutput(log, [{ old_instruction: 'old follow-up', nextPlanningId: 'c' }]);
  assert.match(visible, /before/);
  assert.match(visible, /edited/);
  assert.doesNotMatch(visible, /abandoned|obsolete/);
});

test('editing an image-only Planner turn cuts the abandoned reply at its exact timestamp', () => {
  const image = (timestamp: number) => JSON.stringify({ type: 'message_start', message: { role: 'user', timestamp,
    content: [{ type: 'image', mimeType: 'image/png', data: 'AAAA' }] } });
  const log = [source('a'), image(10), 'keep', source('b'), image(20), 'abandoned', source('c'), user('edited'), 'new reply'].join('\n');
  const visible = activePlannerOutput(log, [{ old_instruction: '', fromMessageTimestamp: 20, nextPlanningId: 'c' }]);
  assert.match(visible, /keep/);
  assert.match(visible, /new reply/);
  assert.doesNotMatch(visible, /abandoned/);
});

test('Planner branch matches Pi follow-ups with a dynamic status prefix', () => {
  const log = [source('a'), user('first'), user('Current graph node status:\n- task: completed\n\nlater'), 'old reply'].join('\n') + '\n';
  assert.doesNotMatch(activePlannerOutput(log, [{ old_instruction: 'later' }]), /old reply/);
});

test('legacy Planner replay removes only the selected goal source and keeps the source of an inline steer', () => {
  const marker = (planningId: string, startOffset = 0) => JSON.stringify({ type: 'pi_n_planning_source', planningId, startOffset });
  const turn = (timestamp: number, piNPlannerSteerId?: string) =>
    JSON.stringify({ type: 'message_start', message: { role: 'user', content: 'again', timestamp, piNPlannerSteerId } });
  const first = [marker('first'), turn(10), 'before'];
  const next = [marker('replacement'), turn(30), 'after'];
  const edit = { old_instruction: 'again', fromMessageTimestamp: 20, nextPlanningId: 'replacement' };
  const replay = (middle: string[]) => activePlannerOutput([...first, ...middle, ...next].join('\n'), [edit]);
  assert.equal(replay([marker('edited'), turn(20), 'old']), [...first, ...next].join('\n'));
  assert.equal(replay([turn(20), 'old']), [...first, ...next].join('\n'));
  // Continue can resume the assistant without sending another opening.
  const resumed = [marker('resume'), JSON.stringify({ type: 'message_end', message: {
    role: 'assistant', content: [{ type: 'text', text: 'retained reply' }],
  } })];
  assert.equal(replay([...resumed, turn(20), 'old']), [...first, ...resumed, ...next].join('\n'));
  for (const [start, steer] of [[500, undefined], [0, '55555555-5555-4555-8555-555555555555']] as const) {
    const head = [marker('edited', start), 'prior reply'];
    assert.equal(replay([...head, turn(20, steer), 'old']), [...first, ...head, ...next].join('\n'));
  }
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
    { type: 'planner_conversation_edited', old_instruction: 'followup' },
    { type: 'planner_workspace_selected', planning: { planningId: 'replacement', createdAt: 300 } },
    { type: 'planner_turn_aborted', planning: { planningId: 'replacement', createdAt: 300, status: 'failed' } },
  ];
  const edits = plannerConversationEdits(events);
  assert.deepEqual(edits, [{ old_instruction: 'followup', nextPlanningId: 'replacement' }]);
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
  // Legacy events without createdAt keep their event order ahead of new turns.
  assert.deepEqual(plannerTurnIds([
    { type: 'created', planning_id: 'a' },
    { type: 'graph_revised', planning_id: 'b' },
    { type: 'planner_turn_aborted', planning: { planningId: 'c', createdAt: 5 } },
  ]), ['a', 'b', 'c']);
});

test('pre-graph follow-ups retain their own prompt and legacy edit boundary', () => {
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
      { sequence: 7, type: 'planner_conversation_edited', first_turn, old_instruction: 'same', instruction: 'new' },
      { sequence: 8, type: 'planning_started', planning: { planningId: 'replacement', goal: 'new' } },
      { sequence: 9, type: 'created', planning_id: 'replacement' },
    ]);
    assert.deepEqual([...branch.removedPlanningIds], first_turn ? ['first', 'retry', 'continued'] : ['retry', 'continued']);
    assert.equal(!!branch.attempts.get('replacement')?.opening, first_turn);
    assert.deepEqual(branch.replacements.get('replacement'), { instruction: 'new', sequence: 7 });
    assert.deepEqual(plannerReplayEdits(branch), []);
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
  const snapshot: Snapshot = { ...emptySnapshot, runId: 'graph-run', phase: 'running', planType: 'graph',
    config: { ...defaultConfig, repository }, planningId: 'review', planning: { ...summary, planType: 'graph' } };
  assert.equal(runningPlanningFromSnapshot(summary, snapshot, 'c:/users/repo/')?.planType, 'graph');
  assert.equal(runningPlanningFromSnapshot({ ...summary, planType: 'serial' }, snapshot, repository)?.planType, 'graph');
  assert.equal(runningPlanningFromSnapshot(summary, { ...snapshot, phase: 'planning', planning: null }, repository)?.planningId, 'review',
    'initial planning may have an identity before its first summary is persisted');
  assert.ok(runningPlanningFromSnapshot(summary, { ...snapshot, phase: 'planning', planning: { ...summary, status: undefined } }, repository),
    'older planning snapshots may omit status while still in the planning phase');
});

test('stale, superseded and foreign planning hints cannot resurrect or combine Runs', () => {
  const repository = '/repo';
  const summary: PlanningSummary = { planningId: 'review', runId: 'graph-run', repository,
    roles: {}, status: 'running', totalPlanningDuration: 0, modelDuration: 0 };
  const snapshot: Snapshot = { ...emptySnapshot, runId: 'graph-run', phase: 'running', planType: 'graph',
    config: { ...defaultConfig, repository }, planningId: 'review', planning: summary };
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

test('Planner edit identifies a repeated turn by its timestamp or tree position, not first equal text', () => {
  const src = (id: string) => JSON.stringify({ type: 'pi_n_planning_source', planningId: id, startOffset: 0 });
  const turn = (text: string, timestamp?: number) => JSON.stringify({ type: 'message_start',
    message: { role: 'user', content: [{ type: 'text', text }], ...(timestamp ? { timestamp } : {}) } });
  const build = (timestamps: boolean) => [src('a'), turn('go', timestamps ? 10 : undefined), 'reply one',
    src('b'), turn('go', timestamps ? 20 : undefined), 'reply two',
    src('c'), turn('go', timestamps ? 30 : undefined), 'reply three'].join('\n') + '\n';
  const edit = { old_instruction: 'go', nextPlanningId: 'c' };
  const kept = (output: string) => ['reply one', 'reply two', 'reply three'].filter(reply => output.includes(reply));
  // Editing the middle turn keeps the earlier equal-text turn and the later one.
  assert.deepEqual(kept(activePlannerOutput(build(true), [{ ...edit, fromMessageTimestamp: 20 }])), ['reply one', 'reply three']);
  const sameTimestamp = [src('a'), turn('different turn', 20), 'reply one',
    src('b'), turn('go', 20), 'reply two', src('c'), turn('replacement', 30), 'reply three'].join('\n');
  assert.deepEqual(kept(activePlannerOutput(sameTimestamp, [{ ...edit, fromMessageTimestamp: 20 }])), ['reply one', 'reply three']);
  assert.deepEqual(kept(activePlannerOutput(build(false), [{ ...edit, fromOccurrence: 1 }], { firstPlanningId: 'a' })),
    ['reply one', 'reply three']);
  // A partial window cannot trust a whole-tree position, so it uses the legacy first match.
  assert.deepEqual(kept(activePlannerOutput(build(false), [{ ...edit, fromOccurrence: 1 }], { firstPlanningId: 'x' })), ['reply three']);
  // Events recorded before identities existed keep the legacy behavior.
  assert.deepEqual(kept(activePlannerOutput(build(true), [edit])), ['reply three']);
  // Sequential edits each resolve their own turn.
  assert.deepEqual(kept(activePlannerOutput(build(true), [{ ...edit, fromMessageTimestamp: 20 }, { old_instruction: 'go', fromMessageTimestamp: 10, nextPlanningId: 'b' }])),
    ['reply three']);
  assert.deepEqual(plannerConversationEdits([{ type: 'planner_conversation_edited', old_instruction: 'go', from_message_timestamp: 20, from_occurrence: 1 },
    { type: 'graph_revised', planning_id: 'c' }]), [{ old_instruction: 'go', nextPlanningId: 'c', fromMessageTimestamp: 20, fromOccurrence: 1 }]);
});

test('Planner tail replay preserves equal-text replacement turns when the edited turn is unloaded', () => {
  const turn = (timestamp: number) => JSON.stringify({ type: 'message_start',
    message: { role: 'user', content: 'repeat', timestamp } });
  const edit = { old_instruction: 'repeat', fromMessageTimestamp: 20, nextPlanningId: 'replacement' };
  const planningIds = ['earlier', 'edited', 'abandoned', 'replacement', 'later'];
  const earlier = [source('earlier'), turn(10), 'earlier reply'];
  const abandoned = [source('abandoned'), turn(30), 'abandoned reply'];
  const replacement = [source('replacement'), turn(40), 'replacement reply'];
  const later = [source('later'), turn(50), 'later reply'];
  const log = (...segments: string[][]) => segments.flat().join('\n') + '\n';

  assert.equal(activePlannerOutput(log(earlier, abandoned, replacement, later), [edit], { planningIds }),
    log(earlier, replacement, later));
  assert.equal(activePlannerOutput(log(later), [edit], { planningIds }), log(later));
  assert.equal(activePlannerOutput(log(earlier, abandoned), [edit], { planningIds }), log(earlier));
});

test('paged activePlannerOutput prunes abandoned turns even before the edited turn is paged in', () => {
  const src = (id: string) => JSON.stringify({ type: 'pi_n_planning_source', planningId: id, startOffset: 0 });
  const turn = (text: string, timestamp?: number) => JSON.stringify({ type: 'message_start',
    message: { role: 'user', content: [{ type: 'text', text }], ...(timestamp !== undefined ? { timestamp } : {}) } });
  const planningIds = ['p1', 'p2', 'p3', 'p4', 'p5'];
  // Tail window contains abandoned p3 & p4 plus replacement p5, while edited p1/p2 is not loaded yet.
  const tailWindow = [
    src('p3'), turn('abandoned 3', 30), 'reply 3',
    src('p4'), turn('abandoned 4', 40), 'reply 4',
    src('p5'), turn('replacement', 50), 'reply 5',
  ].join('\n') + '\n';

  // first_turn edit drops everything before replacement p5 in the tail window.
  const firstTurnOut = activePlannerOutput(tailWindow, [{ old_instruction: 'goal', nextPlanningId: 'p5', firstTurn: true }], { planningIds });
  assert.match(firstTurnOut, /reply 5/);
  assert.doesNotMatch(firstTurnOut, /reply 3|reply 4/);

  // Timestamp-identified non-first_turn edit drops p3/p4 (> 20) before p5 while preserving earlier p1 (< 20).
  const mixedWindow = [
    src('p1'), turn('goal', 10), 'reply 1',
    src('p3'), turn('abandoned 3', 30), 'reply 3',
    src('p5'), turn('replacement', 50), 'reply 5',
  ].join('\n') + '\n';
  const tsOut = activePlannerOutput(mixedWindow, [{ old_instruction: 'turn 2', nextPlanningId: 'p5', fromMessageTimestamp: 20 }], { planningIds });
  assert.match(tsOut, /reply 1/);
  assert.match(tsOut, /reply 5/);
  assert.doesNotMatch(tsOut, /reply 3/);

  // Goal-derived abandonedPlanningIds prunes abandoned tail turns even without timestamps.
  const events = [
    { type: 'created', planning_id: 'p1', planning: { planningId: 'p1', createdAt: 1, goal: 'goal' } },
    { type: 'graph_revised', planning_id: 'p2', planning: { planningId: 'p2', createdAt: 2, goal: 'turn 2' } },
    { type: 'graph_revised', planning_id: 'p3', planning: { planningId: 'p3', createdAt: 3, goal: 'abandoned 3' } },
    { type: 'graph_revised', planning_id: 'p4', planning: { planningId: 'p4', createdAt: 4, goal: 'abandoned 4' } },
    { type: 'planner_conversation_edited', old_instruction: 'turn 2' },
    { type: 'graph_revised', planning_id: 'p5', planning: { planningId: 'p5', createdAt: 5, goal: 'replacement' } },
  ];
  const edits = plannerConversationEdits(events);
  const noTsTail = [
    src('p3'), turn('abandoned 3'), 'reply 3',
    src('p4'), turn('abandoned 4'), 'reply 4',
    src('p5'), turn('replacement'), 'reply 5',
  ].join('\n') + '\n';
  const legacyOut = activePlannerOutput(noTsTail, edits, { planningIds });
  assert.match(legacyOut, /reply 5/);
  assert.doesNotMatch(legacyOut, /reply 3|reply 4/);

  // A tail window strictly after the replacement revision is left untouched.
  const laterOnly = [src('p6'), turn('follow-up after edit', 60), 'reply 6'].join('\n') + '\n';
  assert.equal(
    activePlannerOutput(laterOnly, [{ old_instruction: 'goal', nextPlanningId: 'p5', firstTurn: true }], { planningIds: [...planningIds, 'p6'] }),
    laterOnly,
  );
});

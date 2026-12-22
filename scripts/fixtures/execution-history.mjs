// Driven by the SQLite search/retained-execution test. Only log I/O and
// desktop save are stand-ins; the selectors and exporter read the Run.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { t } from '../../src/i18n/index.ts';
import { executionWithdrawals, projectWithdrawnSteers } from '../../src/lib/pendingSteers.ts';
import { indexExecutionEvents } from '../../src/services/executionIndex.ts';
import { indexConversationBranch } from '../../src/services/conversationBranch.ts';
import { exportConversation } from '../../src/services/conversationExport.ts';
import { historyApi } from '../../src/services/backend/history.ts';
import { transcriptApi } from '../../src/services/backend/transcripts.ts';
import { validateSnapshot } from '../../src/services/snapshotDelta.ts';
import { projectNodeMessages } from '../../src/features/workbench/selectors/conversationProjection.ts';

const { snapshot, retired, trace, logs } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const end = Buffer.byteLength(logs.a.split('\n').slice(0, 2).join('\n') + '\n');
const { runId } = snapshot;
assert.equal(trace.executionHistory, undefined);
assert.equal(trace.deliveryFacts, undefined);
assert.equal(snapshot.executionHistory.prefixes[0].endOffset, end);
assert.equal(snapshot.deliveryFacts.withdrawnSequences.length, 2);
const { removed } = executionWithdrawals(indexExecutionEvents(snapshot));
assert.deepEqual(snapshot.events.filter(e => removed.has(e.sequence)).map(e => [e.execution_id, e.request_id]),
  [['a', 'recalled'], ['fork', 'returned']]);
const copies = snapshot.events.filter(e => e.type === 'steered').reverse().map(e => ({
  id: 'msg-' + e.sequence, role: 'user', runId, node: 'task', delivery: 'steered',
  text: 'same', executionId: e.execution_id, steerRequestId: e.request_id,
}));
const reads = [];
globalThis.__TAURI_INTERNALS__ = { invoke: async (_, args) => args.content };
transcriptApi.getExecutionOutput = async (_, id, { endOffset }) => {
  reads.push([id, endOffset]);
  const bytes = Buffer.from(logs[id]).subarray(0, endOffset);
  return { startOffset: 0, nextOffset: bytes.length, totalBytes: bytes.length, content: bytes.toString() };
};
for (const current of [snapshot, retired]) {
  const active = current === snapshot;
  // No receipt re-adjudication or edit reconstruction, even when legacy
  // fields are absent. The raw trace and original logs remain untouched.
  for (const event of current.events) {
    if (event.type === 'steers_withdrawn') delete event.message_sequences;
    if (event.type === 'conversation_edited') {
      delete event.retained_steer_sequences;
      delete event.from_output_offset;
    }
  }
  const sources = active ? [['a', end], ['fork', undefined]] : [['new', undefined]];
  for (const local of [[], copies]) {
    const { state, messages } = projectWithdrawnSteers(validateSnapshot(current), local);
    const branch = indexConversationBranch(state);
    assert.deepEqual(branch.executions.map(e => [e.id, e.historyEndOffset]), sources);
    const rows = projectNodeMessages({ state, index: branch.index, effectiveMessages: messages }, 'task', false, branch);
    assert.deepEqual(rows.map(row => [row.executionId, row.steerRequestId ?? row.text]),
      active ? [['a', 'priority'], ['fork', 'edit-a'], ['fork', 'priority']] : [['new', 'priority']]);
    if (active) assert.equal(branch.index.receiptFor(rows[0]).status, 'consumed');
  }
  historyApi.exportHistory = async (_, format) => format === 'trace' ? trace : current;
  const markdown = await exportConversation(runId, 'markdown');
  const user = t('用户') + '\n\n', assistant = t('助手') + '\n\n';
  assert.deepEqual(markdown.trimEnd().split('\n\n## ').slice(1), active
    ? [user + 'opening', user + 'prior-delivery', assistant + '保留 🦆', user + 'edit-a', user + 'live']
    : [user + 'opening', user + 'new-input']);
  assert.deepEqual(reads.splice(0), sources);
}
const raw = JSON.parse(await exportConversation(runId, 'trace')).conversations[0];
assert.deepEqual(raw.snapshot.events, trace.events);
assert.deepEqual(raw.logs.map(row => [row.id, row.content]), [['a', logs.a], ['b', logs.b], ['fork', '']]);

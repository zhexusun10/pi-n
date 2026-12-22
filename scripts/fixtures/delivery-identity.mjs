// The Rust test drives Pi's real RPC loop, edits its saved session, then
// hands the replay and original wire log to the browser's own readers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const [, , action, path] = process.argv;
if (action === 'emit') await emit();
else if (action === 'check') await check();
else throw new Error('Expected emit or check');

async function emit() {
  const { createHarness } = await import('./pi-session.ts');
  const { fauxAssistantMessage } = await import('../../pi/packages/ai/src/index.ts');
  const { AgentSessionRuntime, runRpcMode } = await import('../../pi/packages/coding-agent/src/index.ts');
  const { getHostSessionManager } = await import('../../engine/pi-history-compat.ts');
  const { rpcQueueExtension } = await import('../../engine/rpc-extensions.ts');
  const SessionManager = await getHostSessionManager();
  const dir = process.argv[process.argv.indexOf('--session-dir') + 1];
  const sessionManager = SessionManager.create(process.cwd(), dir, { id: process.env.PI_N_ACTIVE_RUN_ID });
  const h = await createHarness({ host: { transport: 'mailbox' }, sessionManager, tools: [],
    extensionFactories: [rpcQueueExtension, pi => {
      // Even the opening is indistinguishable by body in Pi's transcript.
      pi.on('input', () => ({ action: 'transform', text: 'same' }));
    }],
  });
  process.once('exit', h.cleanup);
  setTimeout(() => { console.error('Timed out waiting for Planner RPC'); process.exit(1); }, 30000).unref();
  const release = Promise.withResolvers();
  h.session.subscribe(event => {
    if (event.type === 'queue_update' && event.steering.length) release.resolve();
  });
  h.setResponses([
    async () => { await release.promise; return fauxAssistantMessage('保留 🦆'); },
    fauxAssistantMessage('steer reply'),
    fauxAssistantMessage('abandoned reply'),
  ]);
  await runRpcMode(new AgentSessionRuntime(h.session, {
    cwd: h.tempDir, agentDir: h.tempDir, modelRuntime: h.session.modelRuntime,
    settingsManager: h.settingsManager, resourceLoader: h.session.resourceLoader, diagnostics: [],
  }, () => assert.fail('Unexpected session replacement')));
}

async function check() {
  const { plannerBranch, plannerLogEnd } = await import('../../src/lib/plannerHistory.ts');
  const { indexExecutionEvents } = await import('../../src/services/executionIndex.ts');
  const { parseTranscriptChunkLines } = await import('../../src/services/transcriptParser.ts');
  const { freshSegmentState } = await import('../../src/services/planningSegments.ts');
  const { historyApi } = await import('../../src/services/backend/history.ts');
  const { transcriptApi } = await import('../../src/services/backend/transcripts.ts');
  const { exportConversation } = await import('../../src/services/conversationExport.ts');
  const { t } = await import('../../src/i18n/index.ts');
  const { ids, snapshot, log, session, page } = JSON.parse(readFileSync(path, 'utf8'));
  const { events, planningId, runId } = snapshot;
  const [follow, recalled, edit, suffix, steer] = ids;
  const expected = [undefined, steer, follow, edit, suffix];
  const lines = log.trimEnd().split('\n');
  const frames = lines.filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  for (const type of ['message_start', 'message_end']) {
    const users = frames.filter(e => e.type === type && e.message.role === 'user');
    assert.deepEqual(users.map(e => [e.piNRequestId, e.message.piNPlannerSteerId]), expected.map(id => [id, id]));
  }
  const entries = readFileSync(session, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  const saved = entries.filter(e => e.type === 'message' && e.message.role === 'user');
  assert.deepEqual(saved.map(e => e.message.piNPlannerSteerId), expected);
  assert.ok(saved.every(e => !('piNRequestId' in e.message)), 'transport identity leaked into Pi history');
  assert.equal(entries.at(-1).parentId, saved[3].parentId, 'resume from the selected entry’s parent');

  const state = freshSegmentState({ source: planningId, text: log, startOffset: 0 });
  const { currentItems } = parseTranscriptChunkLines(lines, state.items, state.pendingTools, state,
    { showUserTurns: true, skipFirstUser: false });
  const users = currentItems.filter(row => row.role === 'user');
  assert.deepEqual(users.map(row => row.plannerSteerId), expected);
  assert.ok(users.every(row => row.content === 'same'));
  assert.deepEqual(events.filter(e => e.type === 'planner_steer_submitted').map(e => e.request_id), ids);
  assert.ok(snapshot.plannerHistory && snapshot.deliveryFacts);
  const deliveries = indexExecutionEvents(snapshot).planner;
  assert.equal(deliveries.get(recalled).status, 'withdrawn');
  const receipts = events.filter(e => e.type === 'planner_steer_status');
  assert.deepEqual(receipts.filter(e => e.status === 'queued').map(e => e.request_id), ids);
  const consumed = receipts.filter(e => e.status === 'consumed');
  assert.deepEqual(consumed.map(e => [e.request_id, e.user_turn_offset]),
    users.slice(1).map(row => [row.plannerSteerId, row.userTurnOffset]));
  // Readers consume the resolved metadata, not the persisted edit delta.
  for (const event of events) delete event.planner_cut;
  const branch = plannerBranch(snapshot);
  assert.equal(branch.prefixes.get(planningId).request_id, edit);
  assert.deepEqual(branch.removedInputSequences, new Set([recalled, edit, suffix].map(id => deliveries.get(id).submission.sequence)));
  const end = plannerLogEnd(branch, planningId);
  assert.equal(end, users[3].userTurnOffset);
  assert.equal(end, Buffer.byteLength(page.content));
  assert.ok(end > page.content.length, 'cursor must span multibyte text');

  // Only intercept I/O. A request for the uncut log must not pass on a pre-clipped page.
  historyApi.exportHistory = async id => { assert.equal(id, runId); return snapshot; };
  transcriptApi.getPlanningOutput = async (id, query) => {
    assert.equal(id, planningId);
    assert.deepEqual(query, { kind: 'forward', offset: 0, limit: end });
    return page;
  };
  globalThis.__TAURI_INTERNALS__ = { invoke: async (name, args) => {
    assert.equal(name, 'save_conversation_export');
    return args.content;
  } };
  const markdown = await exportConversation(runId, 'markdown');
  const messages = markdown.trimEnd().split('\n\n## ').slice(1);
  const user = t('用户') + '\n\n', assistant = t('助手') + '\n\n';
  assert.deepEqual(messages, [user + 'goal', assistant + '保留 🦆', user + 'keep steer',
    assistant + 'steer reply', user + 'repeat', user + 'replacement']);
}

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { continuity } from '../engine/continuity.ts';

async function continuityHooks() {
  const hooks = new Map<string, (event: any, ctx: any) => any>();
  await continuity({ registerFlag() {}, registerCommand() {}, on(name: string, handler: (event: any, ctx: any) => any) {
    hooks.set(name, handler);
  } } as any);
  return hooks;
}

test('pi-continuity polls unguided usage limits for 24 hours and honors explicit retry delays', async t => {
  const hooks = await continuityHooks();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const notices: string[] = [];
  const ctx = { mode: 'rpc', hasUI: true, hasPendingMessages: () => false,
    ui: { notify: (text: string) => notices.push(text) } };
  const minute = 60_000;
  async function retry(elapsedMs: number, errorMessage = 'Usage limit reached') {
    const message = { role: 'assistant', stopReason: 'error', errorMessage, content: [] };
    const turn = { message, messageEntryId: 'assistant', toolResultEntryIds: [],
      outcome: 'error', entries: [], continue: false, context: { pendingMessages: [], contextEntries: [
        { sourceEntry: { id: 'assistant', type: 'message' }, messages: [message] },
      ] } };
    const wait = hooks.get('turn_end')!(turn, ctx);
    t.mock.timers.tick(elapsedMs);
    await wait;
    return hooks.get('agent_before_settle')!(turn, ctx);
  }

  for (let attempt = 1; attempt <= 144; attempt++) {
    const result = await retry(10 * minute);
    assert.equal(result.continue, true);
    assert.equal(result.entries.at(-1).data.attempt, attempt);
  }
  assert.equal(await retry(0), undefined);
  assert.match(notices[0], /every 10 min for up to 24 h/);
  assert.match(notices[1], /after 24 h; giving up/);

  hooks.get('before_agent_start')!({}, ctx);
  assert.equal((await retry(10 * minute)).continue, true);
  assert.match(notices.at(-1)!, /24 h 20 min/);
  assert.equal((await retry(2 * minute, 'Usage limit reached. Retry in 2 minutes.')).continue, true);
  assert.match(notices.at(-1)!, /provider cooldown; waiting 2 min/);
});

test('pi-continuity omits the interrupted assistant and matching tool results without model text', async t => {
  const hooks = await continuityHooks();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const failed = { role: 'assistant', stopReason: 'error', errorMessage: 'ECONNRESET', content: [] };
  const toolResult = { role: 'toolResult', toolCallId: 'call-1', content: 'done' };
  const wait = hooks.get('turn_end')!({ message: failed, messageEntryId: 'assistant',
    toolResultEntryIds: ['tool'], outcome: 'error', entries: [], continue: false,
    context: { pendingMessages: [], contextEntries: [
      { sourceEntry: { id: 'assistant', type: 'message' }, messages: [failed] },
      { sourceEntry: { id: 'tool', type: 'message' }, messages: [toolResult] },
    ] } }, { mode: 'rpc', hasUI: false, signal: undefined, hasPendingMessages: () => false });
  t.mock.timers.tick(5_000);
  assert.deepEqual((await wait).entries, [
    { type: 'context_edit', targetId: 'assistant', replacement: null },
    { type: 'context_edit', targetId: 'tool', replacement: null },
  ]);
});

test('pi-continuity keeps a complete tool tail and schedules continuation with a non-context entry', async () => {
  const hooks = await continuityHooks();
  const assistant = { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'call-1', name: 'bash', arguments: {} }] };
  const toolResult = { role: 'toolResult', toolCallId: 'call-1', content: [{ type: 'text', text: 'done' }] };
  const context = { pendingMessages: [], llmMessages: [assistant, toolResult], contextEntries: [
    { sourceEntry: { id: 'assistant', type: 'message' }, messages: [assistant] },
    { sourceEntry: { id: 'tool', type: 'message' }, messages: [toolResult] },
  ] };
  const ctx = { mode: 'rpc', hasUI: false, signal: undefined, hasPendingMessages: () => false };
  const turn = { message: assistant, messageEntryId: 'assistant', toolResultEntryIds: ['tool'],
    outcome: 'completed', entries: [], continue: false, context };
  assert.equal(await hooks.get('turn_end')!(turn, ctx), undefined);
  const result = await hooks.get('agent_before_settle')!(turn, ctx);
  assert.equal(result.continue, true);
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].type, 'custom');
  assert.equal(result.entries[0].customType, 'pi-continuity');
  assert.equal(result.entries[0].data.reason, 'tool-tail');
  assert.equal('content' in result.entries[0], false, 'the record is not a model-visible custom message');
});

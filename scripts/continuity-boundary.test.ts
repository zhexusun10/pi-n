import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { applyBundledFlagDefaults, bundledContinuity } from '../engine/global-extensions.ts';
import { loadExtensions } from '../pi/packages/coding-agent/src/core/extensions/loader.ts';

async function continuityHooks() {
  const loaded = await loadExtensions([bundledContinuity], process.cwd());
  assert.deepEqual(loaded.errors, []);
  applyBundledFlagDefaults(loaded);
  const hooks = new Map<string, (event: any, ctx: any) => any>();
  for (const [name, handlers] of loaded.extensions[0].handlers) hooks.set(name, handlers[0]);
  await hooks.get('session_start')!({ reason: 'startup' }, { mode: 'rpc' });
  return hooks;
}

test('pi-continuity polls unguided usage limits for 24 hours and honors explicit retry delays', async t => {
  const hooks = await continuityHooks();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const notices: string[] = [];
  const ctx = { mode: 'rpc', hasUI: true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => 'test' }, model: { provider: 'test', id: 'local' },
    ui: { notify: (text: string) => notices.push(text) } };
  const minute = 60_000;
  async function retry(elapsedMs: number, errorMessage = 'Usage limit reached') {
    const message = { role: 'assistant', provider: ctx.model.provider, model: ctx.model.id, stopReason: 'error', errorMessage, content: [] };
    const turn = { message, messageEntryId: 'assistant', toolResultEntryIds: [],
      outcome: 'error', entries: [], continue: false, context: { pendingMessages: [], contextEntries: [
        { sourceEntry: { id: 'assistant', type: 'message' }, messages: [message] },
      ] } };
    const wait = hooks.get('turn_end')!(turn, ctx);
    await setImmediate(); // Let the optional pi-usage lookup fall back to polling.
    t.mock.timers.tick(elapsedMs);
    await wait;
    return hooks.get('agent_before_settle')!(turn, ctx);
  }

  // Exhausting a window must not extend the next request's deadline.
  for (let request = 0; request < 2; request++) {
    await hooks.get('before_agent_start')!({}, ctx);
    for (let attempt = 1; attempt <= 144; attempt++) {
      const result = await retry(10 * minute);
      assert.equal(result.continue, true);
      assert.equal(result.entries.at(-1).data.attempt, attempt);
    }
    assert.equal(await retry(0), undefined);
    assert.match(notices.at(-1)!, /giving up/);
  }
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

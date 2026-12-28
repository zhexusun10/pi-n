import assert from 'node:assert/strict';
import { test } from 'node:test';
import workspacePolicy from '../engine/prompt-extension.ts';
import type { SessionManager as HostSessionManager } from '../engine/pi-compat.ts';
import { getHostSessionManager } from '../engine/pi-history-compat.ts';
import { transformMessages } from '../pi/packages/ai/src/api/transform-messages.ts';
import { convertToLlm } from '../pi/packages/coding-agent/src/index.ts';

const SessionManager = await getHostSessionManager();
const marker = { role: 'custom', customType: 'pi-n-interrupted-continuation', content: [] };
const user = { role: 'user', content: 'task' };
const toolCall = { role: 'assistant', stopReason: 'toolUse', timestamp: 42, content: [{ type: 'toolCall', id: 'call-1', name: 'bash' }] };
const toolResult = { role: 'toolResult', toolCallId: 'call-1', content: [{ type: 'text', text: 'done' }] };
const final = { role: 'assistant', stopReason: 'stop', content: 'finished' };

function project(messages: unknown[], continuation = true, sessionManager?: HostSessionManager) {
  const previousMode = process.env.PI_N_MODE;
  const previousContinuation = process.env.PI_N_CONTINUE_INTERRUPTED;
  const previousKind = process.env.PI_N_EXECUTION_KIND;
  try {
    process.env.PI_N_MODE = continuation && !sessionManager ? 'merger' : 'node';
    process.env.PI_N_CONTINUE_INTERRUPTED = continuation ? 'true' : 'false';
    delete process.env.PI_N_EXECUTION_KIND;
    const hooks = new Map<string, (event: any) => any>();
    const starts: ((event: any, ctx: any) => void)[] = [];
    workspacePolicy({ registerTool() {}, getAllTools: () => [], on(name: string, handler: (event: any, ctx?: any) => any) {
      if (name === 'session_start') starts.push(handler);
      else hooks.set(name, handler);
    } } as any);
    if (sessionManager) for (const start of starts) start({ reason: 'startup' }, { sessionManager });
    return hooks.get('context')!({ messages }).messages;
  } finally {
    for (const [key, value] of Object.entries({ PI_N_MODE: previousMode,
      PI_N_CONTINUE_INTERRUPTED: previousContinuation, PI_N_EXECUTION_KIND: previousKind })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

test('execution v1 refuses malformed controls and contradictory background facts', async () => {
  const { decodeMailboxFrame } = await import('../engine/rpc-prompt.ts');
  const { undeliveredJobs, launchId } = await import('../engine/job-events.ts');
  const control = (body: string) => decodeMailboxFrame('\0pi-n-v1:' + body);
  assert.throws(() => control('{"kind":"refresh","alien":true}'));
  assert.throws(() => control('{"kind":"promote","binding":[]}'));
  const reservationId = '11111111-1111-4111-8111-111111111111';
  for (const invalid of [
    { kind: 'reserveInput', reservationId, opening: 'false' },
    { kind: 'reserveInput', reservationId: 'unknown', opening: false },
    { kind: 'rollbackInput' },
    { kind: 'rollbackInput', reservationId, opening: true },
    { kind: 'promoteInput', reservationId, binding: [] },
  ]) assert.throws(() => control(JSON.stringify(invalid)), /Invalid Pi mailbox frame/);
  assert.throws(() => control('{"kind":"refresh","k\\u0069nd":"refresh"}'));
  assert.throws(() => decodeMailboxFrame('\0pi-n-v2:{"kind":"refresh"}'));
  const manager = SessionManager.inMemory();
  const identity = { jobId: 'job', toolCallId: 'call', toolName: 'bash' };
  const receipt = { ...identity, details: { jobId: 'job', backgroundStatus: 'launched' } };
  assert.equal(launchId(receipt), undefined);
  assert.equal(launchId({ ...receipt, isError: true }), undefined);
  assert.equal(launchId({ ...receipt, isError: false }), 'job');
  manager.appendMessage({ role: 'toolResult', ...identity, timestamp: 1, isError: false,
    content: [], details: { jobId: 'job', backgroundStatus: 'launched' } });
  manager.appendCustomEntry('pi-n:background-result', { jobId: 'job', piNJobResult: {
    type: 'pi_n_bash_result', ...identity, isError: false, durationMs: 5,
    result: { content: [{ type: 'text', text: 'bad' }], details: {
      backgroundStatus: 'completed', bashStatus: 'failed', exitCode: 12, truncation: { truncated: false } } },
  } });
  assert.equal(undeliveredJobs(manager).get('job')?.result, undefined);
});

test('cold context distinguishes lost and stopped jobs on the active branch without rewriting receipts', () => {
  const receipt = (jobId: string, toolName = 'codemode') => ({
    role: 'toolResult' as const, toolName, toolCallId: jobId + '-call', isError: false, timestamp: 10,
    content: [{ type: 'text' as const, text: 'You will be resumed automatically.' }],
    details: { jobId, backgroundStatus: 'launched' },
  });
  const manager = SessionManager.inMemory();
  const compacted = receipt('compacted');
  manager.appendMessage(compacted);
  const lost = receipt('lost');
  const kept = manager.appendMessage(lost);
  const branch = manager.appendCompaction('Earlier turn', kept, 100);
  manager.appendCustomMessageEntry('codemode-background-result', 'other branch', false, { jobId: 'lost' });
  manager.branch(branch);
  const bash = receipt('bash', 'bash');
  const completed = { ...receipt('completed'), toolCallId: lost.toolCallId };
  const stopped = receipt('stopped');
  const cancelled = receipt('cancelled', 'bash');
  const malformed = receipt('malformed', 'bash');
  manager.appendCustomEntry('pi-n:background-stop', { jobId: 'cancelled', piNJobResult: {
    type: 'pi_n_bash_result', toolName: 'bash', jobId: 'cancelled', toolCallId: cancelled.toolCallId,
    isError: true, result: { content: [{ type: 'text', text: 'partial\n\nBackground command aborted' }],
      details: { bashStatus: 'cancelled', backgroundStatus: 'stopped', truncation: { truncated: false } } },
  } });
  for (const launch of [bash, completed, stopped, cancelled, malformed]) manager.appendMessage(launch);
  const recovered = receipt('aborted-delivery', 'bash');
  manager.appendMessage(recovered);
  for (const launch of [completed, recovered]) {
    const { jobId } = launch.details;
    manager.appendCustomEntry('pi-n:background-result', { jobId, piNJobResult: {
      type: 'pi_n_bash_result', jobId, toolName: launch.toolName, toolCallId: launch.toolCallId, isError: false,
      result: { content: [{ type: 'text', text: 'reviewed output' }], details: { backgroundStatus: 'completed', truncation: { truncated: false }, ...(launch.toolName === 'bash' ? { bashStatus: 'completed', exitCode: 0 } : { calls: [] }) } },
    } });
  }
  manager.appendCustomMessageEntry('codemode-background-result', 'success', false,
    { jobId: 'completed', toolCallId: completed.toolCallId });
  manager.appendCustomMessageEntry('codemode-background-result', 'stale', false, { jobId: 'lost', piNJobResult: {
    type: 'pi_n_bash_result', jobId: 'completed', toolName: 'codemode', toolCallId: completed.toolCallId,
  } });
  manager.appendCustomMessageEntry('bash-background-result', 'failed', false, { jobId: 'malformed' });
  manager.appendCustomEntry('pi-n:background-stop', { jobId: 'stopped', piNJobResult: {
    type: 'pi_n_bash_result', jobId: 'stopped', toolName: 'codemode', toolCallId: stopped.toolCallId, result: { details: { backgroundStatus: 'stopped' } },
  } });
  manager.appendCustomMessageEntry('bash-background-result', 'wrong tool', false, { jobId: 'lost' });
  manager.appendCustomMessageEntry('codemode-background-result', 'visible', true, { jobId: 'lost' });
  assert.ok(!JSON.stringify(manager.buildSessionContext()).includes('pi-n:background-stop'));
  const saved = structuredClone(manager.getEntries());
  const live = { ...receipt('live'), toolCallId: lost.toolCallId };
  const unchanged = [completed, live, compacted, toolResult];
  for (const continuation of [true, false]) {
    const [scriptResult, bashResult, invalid, stop, cancel, restored, ...rest] =
      project([lost, bash, malformed, stopped, cancelled, recovered, ...unchanged], continuation, manager);
    assert.equal(restored.isError, false);
    assert.equal(restored.content[0].text, 'reviewed output');
    for (const result of [scriptResult, bashResult, invalid]) {
      assert.equal(result.isError, true);
      assert.equal(result.content[0].text, result.toolName === 'bash' ? 'Background command aborted' : 'Background script aborted');
      assert.doesNotMatch(result.content[0].text, /resumed automatically/i);
    }
    for (const result of [stop, cancel]) {
      assert.equal(result.isError, true);
      assert.equal(result.content[0].text, result.toolName === 'bash' ? 'partial\n\nBackground command aborted' : 'Background script aborted');
    }
    assert.deepEqual(rest, unchanged);
    assert.deepEqual(manager.getEntries(), saved);
  }
  assert.deepEqual(project([lost], true, {} as HostSessionManager), [lost], 'without branch data a receipt is left alone');
});

test('Planner continuation repairs context without interpreting user text as a control', () => {
  const oldMode = process.env.PI_N_MODE;
  const oldContinuation = process.env.PI_N_CONTINUE_INTERRUPTED;
  try {
    process.env.PI_N_MODE = 'planner';
    process.env.PI_N_CONTINUE_INTERRUPTED = 'true';
    const hooks = new Map<string, Array<(event: any) => any>>();
    const sent: any[] = [];
    workspacePolicy({ registerTool() {}, on(name: string, handler: (event: any) => any) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
    }, sendMessage(...args: any[]) { sent.push(args); } } as any);
    assert.equal(hooks.has('input'), false);
    assert.equal(sent.length, 0);
    let messages: any[] = [{ role: 'user', content: 'goal', piNPlannerSteerId: '00000000-0000-0000-0000-000000000000' }, toolCall, marker];
    for (const context of hooks.get('context') ?? []) messages = context({ messages })?.messages ?? messages;
    assert.deepEqual(messages, [{ role: 'user', content: 'goal' }, toolCall],
      'the original tool call is retained and the private marker is absent');
  } finally {
    if (oldMode === undefined) delete process.env.PI_N_MODE; else process.env.PI_N_MODE = oldMode;
    if (oldContinuation === undefined) delete process.env.PI_N_CONTINUE_INTERRUPTED; else process.env.PI_N_CONTINUE_INTERRUPTED = oldContinuation;
  }
});

test('feedback delivery identity stays in history but not model context after image normalization', () => {
  const id = '12345678-1234-4234-8234-123456789abc';
  const envelope = `\n\n<pi-n-feedback-id>${id}</pi-n-feedback-id>`;
  const hint = '\n\n[Image: original 3000x2000, displayed at 2000x1333. Multiply coordinates by 1.50 to map to original image.]';
  const image = { type: 'image', data: 'normalized-image', mimeType: 'image/png' };
  const text = `review screenshot${envelope}${hint}`;
  const stored = [
    { role: 'user', piNFeedbackId: id, content: [{ type: 'text', text }, image] },
    { role: 'user', content: `another turn${envelope}` },
    { role: 'assistant', stopReason: 'stop', content: text },
    { role: 'user', content: 'literal\n\n<pi-n-feedback-id>not-a-uuid</pi-n-feedback-id>' },
  ];
  const expected = [
    { role: 'user', content: [{ type: 'text', text }, image] },
    stored[1],
    stored[2], stored[3],
  ];
  for (const continuation of [false, true]) assert.deepEqual(project(stored, continuation), expected);
  assert.deepEqual(stored[0].content[0], { type: 'text', text }, 'durable history is never mutated');
});

test('continuing after a completed model turn preserves the full tool exchange', () => {
  assert.deepEqual(project([user, toolCall, toolResult, final, marker]), [user, toolCall, toolResult, final]);
  assert.deepEqual(project([user, final, marker]), [user, final], 'the private marker is never sent to the provider');
});

test('ordinary tool-use turns are left to Pi; failed responses omit only associated results', () => {
  assert.deepEqual(project([user, toolCall, toolResult, marker]), [user, toolCall, toolResult]);
  assert.deepEqual(project([user, toolCall, marker]), [user, toolCall], 'a missing result does not remove its call');
  assert.deepEqual(project([user, marker, toolCall, marker]), [user, toolCall], 'private markers never enter context');
  const partialBatch = { ...toolCall, content: [...toolCall.content, { type: 'toolCall', id: 'call-2', name: 'write' }] };
  assert.deepEqual(project([user, partialBatch, toolResult, marker]), [user, partialBatch, toolResult],
    'saved sibling results and their assistant message remain intact');
  const malformed = { ...toolCall, content: [{ type: 'toolCall', id: '', name: 'bash' }] };
  assert.deepEqual(project([user, malformed, toolResult, marker]), [user, malformed, toolResult],
    'Pi, rather than Pi^n, owns tool-use normalization');
  const failed = { ...toolCall, stopReason: 'error' };
  const unrelatedResult = { role: 'toolResult', toolCallId: 'other', content: 'unrelated' };
  assert.deepEqual(project([user, failed, toolResult, unrelatedResult, marker]), [user, unrelatedResult],
    'Pi retry omits the failed assistant and results paired with that assistant only');
  const truncated = { ...toolCall, stopReason: 'length' };
  assert.deepEqual(project([user, truncated, toolResult, marker]), [user]);
  assert.deepEqual(project([user, truncated, toolResult], false), [user, truncated, toolResult]);
  const stoppedToolCall = { ...toolCall, stopReason: 'stop' };
  assert.deepEqual(project([user, stoppedToolCall, marker]), [user, stoppedToolCall]);
  const laterUser = { role: 'user', content: 'another turn' };
  assert.deepEqual(project([user, toolCall, toolResult, laterUser, marker]), [user, toolCall, toolResult, laterUser]);
});

test('later turns and reloads retain incomplete batches without changing stored history', () => {
  const partialBatch = { ...toolCall, content: [...toolCall.content, { type: 'toolCall', id: 'call-2', name: 'write' }] };
  const laterUser = { role: 'user', content: 'follow-up' };
  const saved = [user, partialBatch, toolResult, final, laterUser];
  assert.deepEqual(project(saved, false), saved);
  assert.deepEqual(saved, [user, partialBatch, toolResult, final, laterUser]);
  assert.deepEqual(project([user, toolCall, toolResult, final, laterUser], false),
    [user, toolCall, toolResult, final, laterUser], 'complete exchanges are unchanged');
});

test('Pi provider normalization supplies only its native result for missing tool calls', () => {
  const model = { id: 'test', provider: 'test', api: 'openai-completions', input: ['text'] } as any;
  const partialBatch = { ...toolCall, content: [...toolCall.content, { type: 'toolCall', id: 'call-2', name: 'write' }] };
  const projected = project([user, partialBatch, toolResult, marker]);
  const normalized = transformMessages(projected as any, model);
  assert.equal(normalized.length, 4);
  assert.equal((normalized[2] as any).toolCallId, 'call-1', 'the actual sibling result is retained');
  assert.equal((normalized[3] as any).toolCallId, 'call-2');
  assert.equal((normalized[3] as any).content[0].text, 'No result provided');
  assert.equal((normalized[3] as any).isError, true);
  assert.equal(JSON.stringify(normalized).includes('side effects are unknown'), false);
  const failed = project([user, { ...toolCall, stopReason: 'error' }, toolResult, marker]);
  assert.deepEqual(transformMessages(failed as any, model), [user]);
});

test('user-like custom messages and delayed tool results are passed to Pi unchanged', () => {
  const model = { id: 'test', provider: 'test', api: 'openai-completions', input: ['text'] } as any;
  const custom = { role: 'custom', customType: 'other-extension', content: 'existing context', display: false, timestamp: 1 };
  const validFinal = { ...final, content: [{ type: 'text', text: 'finished' }] };
  const delayed = [user, toolCall, custom, toolResult, validFinal];
  const projected = project(delayed);
  assert.deepEqual(projected, delayed);
  const normalized = transformMessages(convertToLlm(projected as any), model);
  assert.equal((normalized[2] as any).content[0].text, 'No result provided', 'Pi handles the user-like boundary');
  assert.ok(normalized.some(message => message.role === 'toolResult' &&
    message.toolCallId === 'call-1' && message.content[0]?.type === 'text' && message.content[0].text === 'done'),
    'the persisted delayed result is not deleted');
  const ignoredShell = { role: 'bashExecution', command: 'pwd', output: '', excludeFromContext: true, timestamp: 1 };
  const complete = project([user, toolCall, ignoredShell, toolResult]);
  assert.deepEqual(complete, [user, toolCall, ignoredShell, toolResult]);
  const completeNormalized = transformMessages(convertToLlm(complete as any), model);
  assert.equal(completeNormalized.length, 3);
  assert.equal(completeNormalized[2].role, 'toolResult');
});

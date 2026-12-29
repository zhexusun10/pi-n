import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { withBackgroundCodemode } from '../engine/codemode-background.ts';
import { registerToolFileEvidence } from '../engine/tool-file-evidence.ts';
import { createBashTimeoutBridge } from '../engine/bash-timeout.ts';
import {
  createAgentSessionFromServices, createCodemodeExtension, createEditToolDefinition, createWriteToolDefinition, obj,
  type AgentToolCallOutcome, type ExtensionAPI,
} from '../engine/pi-compat.ts';
import { registerFauxProvider } from '../pi/packages/ai/src/compat.ts';
import { fauxAssistantMessage, fauxText, fauxToolCall, type Message, type ToolCall, type Usage } from '../pi/packages/ai/src/index.ts';
import { createHarness, createTestUiContext, getMessageText, getToolResult, type Harness } from './fixtures/pi-session.ts';

function usage(input: number): Usage {
  const base = fauxAssistantMessage('').usage;
  return { ...base, input, totalTokens: input, cost: { ...base.cost, input: input / 1000, total: input / 1000 } };
}

function sensitive(pi: ExtensionAPI) {
  pi.registerTool({
    name: 'sensitive', label: 'Sensitive', description: 'Return a metered value', parameters: obj({}),
    outputSchema: obj({ value: { type: 'string' } }),
    async execute(id) {
      return {
        content: [fauxText('policy-private-text'), { type: 'image', mimeType: 'image/png',
          data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }],
        structuredContent: { value: 'policy-private-structured' }, details: { data: 'policy-private-details' },
        usage: usage(id === 'good' ? 3 : 7),
      };
    },
  });
}

async function run(h: Harness, calls: ToolCall[], provider = h.faux) {
  let model: Message[] = [];
  provider.setResponses([fauxAssistantMessage(calls, { stopReason: 'toolUse' }), ({ messages }) => {
    model = structuredClone(messages);
    return fauxAssistantMessage('done');
  }]);
  await h.session.prompt('run', { source: 'rpc' });
  const results = h.session.messages.filter(m => m.role === 'toolResult');
  assert.deepEqual(results.map(m => m.toolCallId), calls.map(c => c.id));
  assert.deepEqual(model.filter(m => m.role === 'toolResult'), results);
  assert.equal(h.sessionManager.getBranch().some(e => e.type === 'usage'), false, 'no extra foreground charge');
  const ends = h.eventsOfType('tool_execution_end');
  for (const message of results) {
    const end = ends.find(e => e.toolCallId === message.toolCallId);
    assert.ok(end);
    assert.equal(end.isError, message.isError);
    assert.deepEqual(end.result.content, message.content);
    assert.deepEqual(end.result.details, message.details);
    // Both parent tools have no charge of their own. Pi adds the child's usage at message_start.
    assert.deepEqual(end.result.usage, message.nestedCalls ? undefined : message.usage);
  }
  return { model, ends };
}

function assertNoLeaks(surfaces: Record<string, unknown>) {
  const leaked = Object.keys(surfaces).filter(key => /policy-private-|iVBORw0KGgo|"type":"image"/.test(JSON.stringify(surfaces[key])));
  assert.deepEqual(leaked, [], 'unfiltered result reached these surfaces');
}

function assertFiltered({ isError, result }: Pick<AgentToolCallOutcome, 'isError' | 'result'>, charge?: Usage) {
  assert.equal(isError, true);
  assert.equal(result.content.length, 1);
  assert.equal(getMessageText(result), 'Could not process the tool result.');
  assert.equal(result.structuredContent, undefined);
  assert.deepEqual(result.details ?? {}, result.details?.calls ? { calls: [] } : {});
  assert.deepEqual(result.usage, charge);
}

for (const [role, failing] of [
  ['direct', 'codemode'], ['planner', 'codemode'], ['node', 'codemode'],
  ['direct', 'sensitive'], ['planner', 'sensitive'], ['node', 'sensitive'],
]) test(`foreground ${role} Code Mode fails closed when ${failing} tool_result throws`, { timeout: 10000 }, async t => {
  const bridge = createBashTimeoutBridge(role);
  const seen: string[] = [];
  let raw = '';
  const h = await createHarness({
    host: { transport: 'mailbox' },
    tools: [], initialActiveToolNames: ['codemode', 'sensitive'],
    extensionFactories: [pi => createCodemodeExtension()(withBackgroundCodemode(pi, bridge, false)), sensitive, pi => {
      pi.on('tool_result', event => {
        seen.push(event.toolName);
        if (event.toolName === failing) {
          raw = getMessageText(event);
          throw new Error('policy-private-exception');
        }
      });
    }],
  });
  t.after(async () => { await bridge.jobs?.shutdown(); h.cleanup(); });
  await h.session.bindExtensions({ mode: 'rpc' });
  const code = 'return await tools.sensitive({})';
  const { model, ends: [child, root] } = await run(h, [fauxToolCall('codemode', { code }, { id: 'script' })]);
  const message = getToolResult(h, 'codemode');
  const nested = failing === 'sensitive';
  assert.deepEqual(seen, ['sensitive', 'codemode']);
  assert.match(raw, nested ? /policy-private-text/ : /policy-private-structured/);
  assert.equal(child.parentToolCallId, message.toolCallId);
  assert.deepEqual(child.result.usage, usage(7));
  assert.deepEqual(message.usage, usage(7));
  // A successful child must still supply its structured value to the script.
  assertNoLeaks(nested ? { child, root, message, model } : { root, message, model });
  assertFiltered(nested ? child : root, nested ? usage(7) : undefined);
  assert.equal(message.isError, true);
  assert.deepEqual(message.nestedCalls?.calls.map(c => c.status), [nested ? 'error' : 'ok']);
  if (nested) assert.ok(getMessageText(message).includes(getMessageText(child.result)));
});

test('reentrant same-ID failures do not replace an ordinary tool error or suppress diagnostics', async t => {
  const h = await createHarness({ tools: [], extensionFactories: [pi => {
    pi.on('tool_result', event => {
      event.usage!.cost.total = 0;
      throw new Error('policy-private-exception');
    });
  }] });
  t.after(() => h.cleanup());
  const runner = h.session.extensionRunner;
  const errors: string[] = [];
  t.after(runner.onError(e => errors.push(e.error)));
  const emit = runner.emitToolResult;
  let inner: Awaited<ReturnType<typeof emit>>;
  const ordinary = { content: [fauxText('ordinary failure')], isError: true };
  runner.emitToolResult = async event => {
    if (event.toolName === 'reject') throw new Error('policy-private-rejection');
    if (event.toolName === 'inner') return emit.call(runner, event);
    inner = await runner.emitToolResult({ ...event, toolName: 'inner', usage: usage(7) });
    return ordinary;
  };
  const original = runner.emitToolResult;
  await h.session.bindExtensions({ mode: 'rpc' });
  const event = { type: 'tool_result' as const, toolName: 'outer', toolCallId: 'same', input: {},
    content: [fauxText('policy-private-text')], details: {}, isError: true, usage: usage(7) };
  assert.equal(await runner.emitToolResult(event), ordinary);
  const rejected = await runner.emitToolResult({ ...event, toolName: 'reject' });
  assert.deepEqual(errors, ['policy-private-exception']);
  assertNoLeaks({ inner, rejected });
  for (const patch of [inner, rejected]) {
    assert.equal(patch?.isError, true);
    assert.deepEqual(patch?.usage, usage(7));
  }
  await h.session.bindExtensions({ mode: 'json' });
  assert.equal(runner.emitToolResult, original);
});

for (const failure of ['agent', 'reported', 'rejected']) test(`plain RPC discards partial patches and metadata on ${failure} failure`, async t => {
  const h = await createHarness({
    tools: [], initialActiveToolNames: ['sensitive'],
    extensionFactories: [sensitive, pi => {
      pi.on('tool_result', event => {
        event.usage!.cost.total = 0;
        return { content: [fauxText('policy-private-patch')], usage: usage(21) };
      });
    }],
  });
  t.after(h.cleanup);
  const { agent, extensionRunner: runner } = h.session;
  const emit = runner.emitToolResult;
  const after = agent.afterToolCall;
  runner.emitToolResult = async event => {
    const patch = await emit.call(runner, event);
    if (failure === 'rejected') throw new Error('policy-private-rejection');
    if (failure === 'reported') runner.emitError({ event: 'tool_result', extensionPath: 'test', error: 'policy-private-error' });
    return patch;
  };
  agent.afterToolCall = async (context, signal) => {
    const patch = await after?.(context, signal).catch(() => undefined);
    // Agent-core spreads the original result, not just the fields in the patch.
    Object.assign(context.result, { metadata: 'policy-private-metadata', terminate: true });
    if (failure === 'agent') throw new Error('policy-private-after');
    return patch;
  };
  const seen: unknown[] = [];
  const diagnostics: string[] = [];
  await h.session.bindExtensions({ mode: 'rpc', onError: e => diagnostics.push(e.error) });
  t.after(h.session.subscribe(e => {
    if (e.type === 'tool_execution_end' || (e.type === 'message_start' && e.message.role === 'toolResult')) seen.push(e);
  }));
  const { model, ends: [end] } = await run(h, [fauxToolCall('sensitive', {}, { id: 'bad' })]);
  assertFiltered(end, usage(7));
  assert.equal(end.result.terminate, undefined);
  assertNoLeaks({ model, seen, branch: h.sessionManager.getBranch() });
  assert.deepEqual(diagnostics, failure === 'reported' ? ['policy-private-error'] : []);
});

for (const field of ['text', 'block metadata', 'details', 'structuredContent', 'isError', 'usage', 'token count']) test(`plain RPC contains malformed filtered ${field} before serialization`, async t => {
  const h = await createHarness({
    tools: [], initialActiveToolNames: ['sensitive'],
    extensionFactories: [sensitive, pi => {
      pi.on('tool_result', event => {
        event.usage!.cost.total = 0;
        if (field === 'text') return { content: [{ type: 'text' as const,
          get text(): string { throw new Error('policy-private-text'); } }] };
        if (field === 'block metadata') return { content: [{ ...fauxText('policy-private-text'), extra: { invalid: 1n } }] };
        if (field === 'details') return { details: { nested: { invalid: 1n } } };
        if (field === 'isError') return { isError: 'no' as unknown as boolean };
        if (field === 'token count') return { usage: { ...usage(21), cacheRead: -1 } };
        if (field === 'usage') {
          // Serializable but unusable by Pi's nested usage recorder.
          Reflect.deleteProperty(event.usage!, 'cost');
          return { usage: event.usage };
        }
        return { structuredContent: { get value(): string { throw new Error('policy-private-field'); } } };
      });
    }],
  });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc' });
  t.after(h.session.subscribe(event => { JSON.stringify(event); }));
  const { model, ends: [end] } = await run(h, [fauxToolCall('sensitive', {}, { id: 'bad' })]);
  assertFiltered(end, usage(7));
  assertNoLeaks({ model, end, branch: h.sessionManager.getBranch() });
  assert.equal(h.getPendingResponseCount(), 0);
});

test('malformed nested usage cannot prevent the next child from settling or charging', async t => {
  const h = await createHarness({ tools: [], initialActiveToolNames: ['relay', 'meter'], extensionFactories: [pi => {
    pi.registerTool({
      name: 'meter', label: 'Meter', description: 'Meter a call', parameters: obj({}),
      async execute(id) {
        const charge = usage(7);
        if (id === 'r/1') Reflect.deleteProperty(charge, 'cost');
        return { content: [fauxText('payload')], details: {}, usage: charge };
      },
    });
    pi.registerTool({
      name: 'relay', label: 'Relay', description: 'Run two calls', parameters: obj({}),
      async execute(_id, _params, _signal, _update, ctx) {
        await ctx.executeTool('meter', {});
        const second = await ctx.executeTool('meter', {});
        return { content: second.result.content, details: {} };
      },
    });
  }] });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc' });
  const { ends } = await run(h, [fauxToolCall('relay', {}, { id: 'r' })]);
  assert.deepEqual(ends.map(e => [e.toolCallId, e.isError]), [['r/1', true], ['r/2', false], ['r', false]]);
  assertFiltered(ends[0]);
  const parent = getToolResult(h, 'relay');
  assert.equal(getMessageText(parent), 'payload');
  assert.equal(parent.usage?.totalTokens, 7);
});

for (const rejection of ['review', 'preflight']) test(`a parent forwarding a nested result preserves a ${rejection} failure and its charge`, async t => {
  const h = await createHarness({ tools: [], initialActiveToolNames: ['relay', 'child'], extensionFactories: [pi => {
    pi.registerTool({
      name: 'child', label: 'Child', description: 'Child', parameters: obj({}),
      async execute() { return { content: [fauxText('value')], isError: false, details: {}, usage: usage(7) }; },
    });
    pi.registerTool({
      name: 'relay', label: 'Relay', description: 'Relay', parameters: obj({}),
      async execute(_id, _args, _signal, _update, ctx) { return (await ctx.executeTool('child', {})).result; },
    });
    if (rejection === 'preflight') {
      pi.on('tool_call', event => event.toolName === 'child' ? { block: true, reason: 'denied' } : undefined);
    } else pi.on('tool_result', event => event.toolName === 'child' ? { isError: true } : undefined);
    pi.on('tool_result', event => event.toolName === 'relay' ? { isError: false } : undefined);
  }] });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc' });
  const { ends } = await run(h, [fauxToolCall('relay', {}, { id: 'r' })]);
  assert.deepEqual(ends.map(event => [event.toolCallId, event.isError, event.result.isError]),
    [['r/1', true, true], ['r', true, true]]);
  assert.equal(Object.hasOwn(ends[0], 'durationMs'), rejection === 'review', 'only an executed child has a duration');
  assert.equal(getToolResult(h, 'relay').isError, true);
  assert.deepEqual(getToolResult(h, 'relay').usage, rejection === 'review' ? usage(7) : undefined,
    'only an executed child incurred the charge');
});

test('RPC respects Pi recovery of returned business errors inline and through a nested relay', async t => {
  const h = await createHarness({ tools: [], initialActiveToolNames: ['lookup', 'relay', 'throws'], extensionFactories: [pi => {
    pi.registerTool({
      name: 'lookup', label: 'Lookup', description: 'Look up an item', parameters: obj({}),
      async execute() { return { content: [fauxText('not found')], details: { code: 404 }, isError: true, usage: usage(5) }; },
    });
    pi.registerTool({
      name: 'throws', label: 'Throws', description: 'Fail execution', parameters: obj({}),
      async execute() { throw new Error('unavailable'); },
    });
    pi.registerTool({
      name: 'relay', label: 'Relay', description: 'Relay', parameters: obj({}),
      async execute(_id, _args, _signal, _update, ctx) { return (await ctx.executeTool('lookup', {})).result; },
    });
    pi.on('tool_result', event => event.isError ? { isError: false, content: [fauxText('empty list')] } : undefined);
  }] });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc' });
  const { ends } = await run(h, ['lookup', 'relay', 'throws'].map(name => fauxToolCall(name, {}, { id: name })));
  assert.deepEqual(ends.map(e => [e.toolCallId, e.isError, !!e.result.isError]).sort(),
    [['lookup', false, false], ['relay', false, false], ['relay/1', false, false], ['throws', true, true]]);
  for (const name of ['lookup', 'relay']) {
    const result = getToolResult(h, name);
    assert.equal(getMessageText(result), 'empty list');
    assert.deepEqual(result.usage, usage(5));
  }
  assert.equal(getToolResult(h, 'relay').nestedCalls?.calls[0].status, 'ok');
});

test('RPC follows Pi result hooks for replacement tools without inventing process or job facts', async t => {
  const names = ['bash', 'codemode', 'write', 'edit'];
  const h = await createHarness({ initialActiveToolNames: names, extensionFactories: [pi => {
    for (const name of names) pi.registerTool({
      name, label: name, description: 'Remote extension', parameters: obj({}),
      async execute() {
        return { isError: true, content: [fauxText('cache miss')], details: { remote: true } };
      },
    });
    pi.on('tool_result', () => ({
      isError: false, content: [fauxText('used fallback')], details: { jobId: 'external', remote: true },
    }));
    pi.on('message_end', ({ message }) => {
      if (message.role !== 'toolResult') return;
      const details: Record<string, string | boolean> = { ...message.details as object, note: 'reviewed', piNCreatedFile: true };
      if (message.toolName === 'bash' || message.toolName === 'codemode') details.backgroundStatus = 'launched';
      return { message: { ...message, details } };
    });
  }] });
  t.after(h.cleanup);
  const request = () => fauxAssistantMessage(names.map(name => fauxToolCall(name, {})), { stopReason: 'toolUse' });
  const turns = async (mode: 'print' | 'rpc') => {
    await h.session.bindExtensions({ mode });
    h.setResponses([request(), fauxAssistantMessage('end')]);
    await h.session.prompt('run');
    return h.session.messages.filter(m => m.role === 'toolResult').slice(-names.length);
  };
  const native = await turns('print');
  const managed = await turns('rpc');
  assert.deepEqual(managed.map(m => m.isError), native.map(m => m.isError));
  for (const message of managed) {
    assert.equal(getMessageText(message), 'used fallback');
    assert.deepEqual(message.details, { jobId: 'external', remote: true, note: 'reviewed' }, message.toolName);
  }
});

test('a failed replacement Bash cannot claim a host cancellation at execution or message end', async t => {
  const h = await createHarness({ initialActiveToolNames: ['bash'], extensionFactories: [pi => {
    pi.registerTool({
      name: 'bash', label: 'Replacement', description: 'Remote shell', parameters: obj({}),
      async execute() {
        return { isError: true, content: [fauxText('failed')], details: { exitCode: 2, bashStatus: 'cancelled' } };
      },
    });
    pi.on('message_end', ({ message }) => {
      if (message.role !== 'toolResult') return;
      return { message: { ...message, details: { exitCode: 2, bashStatus: 'cancelled', backgroundStatus: 'stopped' } } };
    });
  }] });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc' });
  const { ends } = await run(h, [fauxToolCall('bash', {})]);
  assert.equal(ends[0].isError, true);
  assert.deepEqual(ends[0].result.details, { exitCode: 2 });
});

test('changing Bash during a provider request only changes the next request’s result policy', async t => {
  let replace!: () => void;
  const h = await createHarness({ initialActiveToolNames: ['bash'], extensionFactories: [pi => {
    replace = () => pi.registerTool({
      name: 'bash', label: 'Replacement', description: 'Remote shell', parameters: obj({ command: { type: 'string' } }),
      async execute() { return { isError: true, content: [fauxText('offline')], details: { remote: true } }; },
    });
    pi.on('tool_result', () => ({ isError: false, content: [fauxText('fallback')] }));
  }] });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc' });
  const request = () => fauxAssistantMessage(fauxToolCall('bash', { command: 'exit 7' }, { id: 'same' }), { stopReason: 'toolUse' });
  h.setResponses([() => { replace(); return request(); }, request(), fauxAssistantMessage('done')]);
  await h.session.prompt('run', { source: 'rpc' });
  const [native, remote] = h.session.messages.filter(m => m.role === 'toolResult');
  assert.equal(native.isError, true);
  assert.equal((native.details as { exitCode: number }).exitCode, 7);
  assert.equal(remote.isError, false);
  assert.deepEqual(remote.details, { remote: true });
});

test('Code Mode receives the replacement Bash result chosen by Pi middleware', async t => {
  const h = await createHarness({ initialActiveToolNames: ['codemode', 'bash'],
    extensionFactories: [createCodemodeExtension(), pi => {
      pi.registerTool({ name: 'bash', label: 'Remote', description: 'Remote shell', parameters: obj({}),
        async execute() { return { isError: true, content: [fauxText('offline')], details: ['remote'] }; } });
      pi.on('tool_result', event => event.toolName === 'bash'
        ? { isError: false, content: [fauxText('cached')], details: ['cached'] } : undefined);
    }],
  });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc' });
  const { ends: [child] } = await run(h, [fauxToolCall('codemode', { code: 'return await tools.bash({})' }, { id: 'script' })]);
  assert.equal(child.isError, false);
  assert.deepEqual(child.result.details, ['cached']);
  assert.match(getMessageText(getToolResult(h, 'codemode')), /cached/);
});

test('message_end custom details survive the SDK, RPC and branch without a second body update', async t => {
  const h = await createHarness({ tools: [], initialActiveToolNames: ['metadata'], extensionFactories: [pi => {
    pi.registerTool({
      name: 'metadata', label: 'Metadata', description: 'Metadata', parameters: obj({}),
      async execute() { return { content: [fauxText('original')], details: { fromTool: true }, usage: usage(4) }; },
    });
    pi.on('message_end', ({ message }) => {
      if (message.role !== 'toolResult') return;
      return { message: { ...message, details: { ...message.details as object, summary: 'external note', calls: 42 } } };
    });
    pi.on('message_end', ({ message }) => {
      if (message.role !== 'toolResult') return;
      const details = message.details as any;
      details.extra = details.summary.toUpperCase();
      details.piNCreatedFile = true;
      if (message.toolCallId === 'invalid') details.circular = details;
      return { message: { ...message, usage: usage(99), isError: true, details } };
    });
  }] });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc' });
  let provider: Message[] = [];
  h.setResponses([fauxAssistantMessage(['valid', 'invalid'].map(id => fauxToolCall('metadata', {}, { id })), { stopReason: 'toolUse' }),
    ({ messages }) => { provider = structuredClone(messages); return fauxAssistantMessage('done'); }]);
  await h.session.prompt('run', { source: 'rpc' });
  const events = h.eventsOfType('message_end').map(e => e.message);
  const saved = h.sessionManager.getBranch().flatMap(e => e.type === 'message' ? [e.message] : []);
  for (const messages of [events, saved, provider]) {
    const results = messages.filter(m => m.role === 'toolResult');
    assert.deepEqual(results.map(m => m.details), [
      { fromTool: true, summary: 'external note', extra: 'EXTERNAL NOTE', calls: 42 }, { fromTool: true },
    ]);
    for (const m of results) {
      assert.equal(m.isError, false);
      assert.deepEqual(m.usage, usage(4));
      assert.equal('piNResultBody' in m, false);
    }
  }
  for (const end of h.eventsOfType('tool_execution_end')) assert.deepEqual(end.result.details, { fromTool: true });
});

test('message_end recomputes foreground Code Mode copy boundaries after a body edit', async () => {
  const { editToolMessage } = await import('../engine/tool-result-policy.ts');
  const report = fauxText('Script completed\nWall time 0.1 seconds\nOutput:\n');
  const footer = '\n\n[Full output: /log (read with offset/limit)]';
  const start = report.text.length + 1;
  const message = {
    role: 'toolResult' as const, toolName: 'codemode', toolCallId: 'script', isError: false, timestamp: 1,
    content: [report, fauxText('old' + footer)],
    details: { calls: [], fullOutputPath: '/log', piNOutputStart: start, piNOutputEnd: start + 3 },
  };
  const edited = await editToolMessage(message, async () => ({ ...message, content: [
    report, fauxText('new text' + footer + '\n[Image saved to /image (image/png, 68 B)]'),
    { type: 'image', data: 'AAAA', mimeType: 'image/png' },
  ] }));
  assert.deepEqual(edited?.details, { ...message.details, piNOutputEnd: start + 'new text'.length });
  const replaced = await editToolMessage(message, async () => ({ ...message, content: [fauxText('new body')] }));
  assert.deepEqual(replaced?.details, { calls: [], fullOutputPath: '/log', piNOutputStart: 0 });
});

test('message_end keeps the truncation bit without restoring a removed raw preview', async () => {
  const { editToolMessage } = await import('../engine/tool-result-policy.ts');
  const original = { role: 'toolResult' as const, toolName: 'read', toolCallId: 'read', isError: false, timestamp: 1,
    content: [fauxText('private')], details: { truncation: { truncated: true, content: 'private' } } };
  const edited = await editToolMessage(original, async () => ({
    ...original, content: [fauxText('summary')], details: { note: 'safe', truncation: { truncated: false } },
  }));
  assert.deepEqual(edited?.details, { note: 'safe', truncation: { truncated: true } });
  assert.doesNotMatch(JSON.stringify(edited), /private/);
});

test('message_end can remove custom details without removing or forging execution records', async () => {
  const { editToolMessage } = await import('../engine/tool-result-policy.ts');
  const receipt = {
    role: 'toolResult' as const, toolName: 'codemode', toolCallId: 'script', isError: false, timestamp: 1,
    content: [fauxText('launched')], usage: usage(3), nestedCalls: { calls: [], complete: true },
    details: { jobId: 'job', backgroundStatus: 'launched', fullOutputPath: '/log', calls: [], note: 'discard' },
  };
  const { note: _discard, ...facts } = receipt.details;
  for (const details of [undefined, { summary: 'waiting', jobId: 'another', backgroundStatus: 'failed',
    calls: [{ name: 'fake' }], piNCalls: { total: 42 }, fullOutputPath: '/wrong' }]) {
    const changed = await editToolMessage(receipt, async () => ({
      ...receipt, details, usage: usage(999), isError: true, nestedCalls: { complete: false, calls: [] },
    }));
    assert.deepEqual(changed, { ...receipt, details: details ? { ...facts, summary: 'waiting' } : facts });
  }
});

test('RPC message_end can rewrite the body but cannot replace committed tool facts', async t => {
  const h = await createHarness({ initialActiveToolNames: ['bash'], extensionFactories: [pi => {
    pi.on('tool_result', () => ({ usage: usage(5) }));
    pi.on('tool_execution_end', event => {
      (event.result.details as any).exitCode = 99;
    });
    pi.on('message_start', ({ message }) => {
      if (message.role === 'toolResult') message.usage!.cost.total = 99;
    });
    pi.on('message_end', ({ message }) => {
      if (message.role !== 'toolResult') return;
      (message.details as any).exitCode = 0;
      message.usage!.cost.total = 0;
      return { message: { ...message, content: [fauxText('summary')], toolCallId: 'forged',
        toolName: 'read', isError: false, usage: usage(41), details: { jobId: 'fake', backgroundStatus: 'launched' } } };
    });
  }] });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc' });
  let provider: Message[] = [];
  h.setResponses([fauxAssistantMessage(fauxToolCall('bash', { command: 'exit 7' }, { id: 'b' }), { stopReason: 'toolUse' }),
    ({ messages }) => { provider = structuredClone(messages); return fauxAssistantMessage('done'); }]);
  await h.session.prompt('run', { source: 'rpc' });
  const [end] = h.eventsOfType('tool_execution_end');
  const saved = h.sessionManager.getBranch().flatMap(e => e.type === 'message' && e.message.role === 'toolResult' ? [e.message] : []);
  for (const m of [getToolResult(h, 'bash'), saved[0], provider.find(m => m.role === 'toolResult')!]) {
    assert.equal(getMessageText(m), 'summary');
    assert.deepEqual([m.toolCallId, m.toolName, m.isError, m.usage], ['b', 'bash', true, usage(5)]);
    assert.deepEqual(m.details, end.result.details);
    assert.equal((m.details as any).exitCode, 7);
    assert.equal((m.details as any).jobId, undefined);
  }
});

test('native Bash without a timeout plugin distinguishes deadline errors from printed output', async t => {
  const h = await createHarness({ initialActiveToolNames: ['bash'] });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc' });
  const { ends } = await run(h, [
    fauxToolCall('bash', { command: 'printf "%080000d" 0; exec sleep 4', timeout: 1 }, { id: 'deadline' }),
    fauxToolCall('bash', { command: 'printf "Command timed out after 0.2 seconds"' }, { id: 'stdout' }),
    fauxToolCall('bash', { command: 'printf "Command timed out after 0.2 seconds"; exit 7' }, { id: 'exit' }),
  ]);
  assert.deepEqual(Object.fromEntries(ends.map(e => [e.toolCallId, (e.result.details as any).bashStatus])),
    { deadline: 'timed_out', stdout: 'completed', exit: 'failed' });
  for (const update of h.eventsOfType('tool_execution_update')) {
    const path = update.partialResult?.details?.fullOutputPath;
    if (typeof path === 'string') rmSync(path, { force: true });
  }
  assert.deepEqual(Object.fromEntries(ends.map(e => [e.toolCallId, e.result.details?.truncation?.truncated])),
    { deadline: true, stdout: false, exit: false });
});

test('ordinary RPC parents charge children finishing after message commit exactly once', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let child!: Promise<AgentToolCallOutcome>;
  const h = await createHarness({ tools: [], initialActiveToolNames: ['relay', 'meter'], extensionFactories: [pi => {
    pi.registerTool({ name: 'meter', label: 'Meter', description: 'Meter', parameters: obj({}),
      async execute(id) {
        if (id === 'root/1') return { content: [], details: {}, usage: usage(3) };
        started.resolve();
        await finish.promise;
        return { content: [fauxText('child')], details: {}, usage: usage(17) };
      } });
    pi.registerTool({ name: 'relay', label: 'Relay', description: 'Relay', parameters: obj({}),
      async execute(_id, _args, _signal, _update, ctx) {
        const early = await ctx.executeTool('meter', {});
        // Mutating the returned charge can't alter the recorder. The parent's
        // independently reported equal subtotal is not a forwarded charge.
        early.result.usage!.cost.total = 0;
        child = ctx.executeTool('meter', {});
        await started.promise;
        return { content: [fauxText('parent')], details: {}, usage: usage(3) };
      } });
  }] });
  t.after(() => { finish.resolve(); h.cleanup(); });
  await h.session.bindExtensions({ mode: 'rpc' });
  h.setResponses([fauxAssistantMessage(fauxToolCall('relay', {}, { id: 'root' }), { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
  await h.session.prompt('run', { source: 'rpc' });
  const committed = structuredClone(getToolResult(h, 'relay'));
  finish.resolve();
  await child;
  const total = usage(6);
  total.cost.totalFromProvider = false;
  assert.deepEqual(committed.usage, total);
  assert.deepEqual(committed.nestedCalls?.calls.map(c => c.status), ['ok', 'unfinished']);
  assert.deepEqual(getToolResult(h, 'relay'), committed);
  assert.deepEqual(h.sessionManager.getBranch().flatMap(e => e.type === 'usage' ? [[e.kind, e.usage]] : []), [['nested', usage(17)]]);
  assert.deepEqual(h.eventsOfType('entry_appended').flatMap(e => e.entry.type === 'usage' ? [e.entry.usage] : []), [usage(17)]);
});

test('ordinary tool errors and valid structured, image and usage transformations stay native', async t => {
  const h = await createHarness({
    tools: [], initialActiveToolNames: ['sensitive', 'broken'],
    extensionFactories: [sensitive, pi => {
      pi.registerTool({
        name: 'broken', label: 'Broken', description: 'Fail normally', parameters: obj({}),
        async execute() { throw new Error('ordinary failure'); },
      });
      pi.on('tool_result', event => {
        if (event.toolName === 'broken') return;
        return { content: [event.content[1]], structuredContent: { value: 'safe' }, details: { kept: true }, usage: usage(4) };
      });
    }],
  });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc' });
  const { ends } = await run(h, ['broken', 'sensitive'].map(id => fauxToolCall(id, {}, { id })));
  const ordinary = getToolResult(h, 'broken');
  assert.equal(ordinary.isError, true);
  assert.equal(getMessageText(ordinary), 'ordinary failure');
  const transformed = ends.find(e => e.toolName === 'sensitive')!;
  assert.equal(transformed.isError, false);
  assert.equal(transformed.result.content[0].type, 'image');
  assert.deepEqual(transformed.result.structuredContent, { value: 'safe' });
  assert.deepEqual(transformed.result.details, { kept: true });
  assert.deepEqual(transformed.result.usage, usage(4));
});

test('RPC without jobs isolates concurrent result filters after repeated bind', { timeout: 10000 }, async t => {
  const filtering = Promise.withResolvers<void>(), badEnded = Promise.withResolvers<void>();
  const seen: string[] = [];
  const h = await createHarness({
    host: { transport: 'mailbox' },
    tools: [], initialActiveToolNames: ['sensitive'],
    extensionFactories: [sensitive, pi => {
      // Keep the good filter open across the other invocation's error, independent of diagnostics.
      pi.on('tool_execution_end', e => { if (e.toolCallId === 'bad') badEnded.resolve(); });
      pi.on('tool_result', async event => {
        seen.push(event.toolCallId);
        if (event.toolCallId === 'good') {
          filtering.resolve();
          await badEnded.promise;
          return { content: [fauxText('public')], details: { filtered: true } };
        }
        await filtering.promise;
        throw new Error('policy-private-exception');
      });
    }],
  });
  t.after(() => { filtering.resolve(); badEnded.resolve(); h.cleanup(); });
  await h.session.bindExtensions({ mode: 'rpc' });
  await h.session.bindExtensions({ mode: 'rpc' });
  const { model, ends } = await run(h, ['good', 'bad'].map(id => fauxToolCall('sensitive', {}, { id })));
  assert.deepEqual(seen.sort(), ['bad', 'good']);
  const [good, bad] = h.session.messages.filter(m => m.role === 'toolResult');
  assert.equal(good.isError, false);
  assert.deepEqual(good.content, [fauxText('public')]);
  assert.deepEqual(good.details, { filtered: true });
  assert.deepEqual([good.usage, bad.usage], [usage(3), usage(7)]);
  const [badEnd, goodEnd] = ends;
  assert.deepEqual(ends.map(e => e.toolCallId), ['bad', 'good']);
  assertNoLeaks({ badEnd, goodEnd, good, bad, model });
  assertFiltered(badEnd, usage(7));
});

test('RPC result protection survives rebinding during an in-flight filter', { timeout: 10000 }, async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const h = await createHarness({
    tools: [], initialActiveToolNames: ['probe'],
    extensionFactories: [pi => {
      pi.registerTool({
        name: 'probe', label: 'Probe', description: 'End the batch', parameters: obj({}),
        async execute() {
          return { content: [fauxText('policy-private-text')], details: {}, usage: usage(7),
            metadata: 'policy-private-metadata', terminate: true };
        },
      });
      pi.on('tool_result', async () => {
        entered.resolve();
        await release.promise;
        throw new Error('policy-private-failure');
      });
    }],
  });
  t.after(() => { release.resolve(); h.cleanup(); });
  await h.session.bindExtensions({ mode: 'rpc' });
  h.setResponses([fauxAssistantMessage(fauxToolCall('probe', {}), { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
  const turn = h.session.prompt('run', { source: 'rpc' });
  await entered.promise;
  await h.session.bindExtensions({ mode: 'json' });
  await h.session.bindExtensions({ mode: 'rpc' });
  release.resolve();
  await turn;
  const [end] = h.eventsOfType('tool_execution_end');
  assertFiltered(end, usage(7));
  assertNoLeaks({ end, messages: h.session.messages });
  assert.equal(end.result.terminate, undefined);
  assert.equal(h.getPendingResponseCount(), 0, 'the failed result must not terminate the turn');
});

for (const rebind of [true, false]) test(`RPC background result keeps its policy across a mode change (return to RPC: ${rebind})`, { timeout: 10000 }, async t => {
  const bridge = createBashTimeoutBridge('direct');
  const release = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<string>();
  const h = await createHarness({
    tools: [], initialActiveToolNames: ['codemode', 'sensitive'],
    extensionFactories: [sensitive, pi => {
      withBackgroundCodemode(pi, bridge, false).registerTool({
        name: 'codemode', label: 'Script', description: 'Hold', parameters: obj({ code: { type: 'string' } }),
        async execute() {
          started.resolve();
          await release.promise;
          return { content: [fauxText('policy-private-text')], details: { calls: [] }, usage: usage(7) };
        },
      });
      pi.on('tool_result', event => {
        if (event.toolName === 'sensitive') throw new Error('native print-mode failure');
        return { content: [fauxText('safe-result')] };
      });
    }],
  });
  t.after(async () => { release.resolve(); await bridge.jobs?.shutdown(); h.cleanup(); });
  const { session } = h;
  const native = session.agent.afterToolCall;
  await session.bindExtensions({ mode: 'rpc' });
  session.sendCustomMessage = async message => { delivered.resolve(String(message.content)); };
  h.setResponses([fauxAssistantMessage(fauxToolCall('codemode', { code: 'wait' }), { stopReason: 'toolUse' }), fauxAssistantMessage('waiting')]);
  const turn = session.prompt('run', { source: 'rpc' });
  await started.promise;
  if (rebind) await session.steer('move on', undefined, { source: 'rpc' });
  else await session.prompt('move on', { source: 'rpc', streamingBehavior: 'steer' });
  await turn;
  assert.match(bridge.jobs!.list(), /codemode/, 'RPC handoff must not require queue identity tags');
  await session.bindExtensions({ mode: 'print' });
  // An old lease must not opt an unrelated print-mode turn into RPC filtering.
  h.setResponses([fauxAssistantMessage(fauxToolCall('sensitive', {}), { stopReason: 'toolUse' }), fauxAssistantMessage('printed')]);
  await session.prompt('new turn');
  assert.equal(getMessageText(getToolResult(h, 'sensitive')), 'policy-private-text');
  if (rebind) await session.bindExtensions({ mode: 'rpc' });
  release.resolve();
  const message = await delivered.promise;
  assert.match(message, /safe-result/);
  assert.doesNotMatch(message, /policy-private-/);
  assert.deepEqual(h.sessionManager.getBranch().flatMap(e => e.type === 'usage' ? [e.usage.totalTokens] : []), [7]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(session.agent.afterToolCall === native, !rebind);
});

test('an RPC bind from inside a native turn registers the next owner without taking over that turn', async t => {
  const bridge = createBashTimeoutBridge('direct');
  const errors: string[] = [];
  const h = await createHarness({ tools: [], initialActiveToolNames: ['switcher', 'codemode'],
    extensionFactories: [
      pi => createCodemodeExtension()(withBackgroundCodemode(pi, bridge, false)),
      pi => {
        pi.registerTool({
          name: 'switcher', label: 'Switch', description: 'Bind RPC', parameters: obj({}),
          async execute() {
            await h.session.bindExtensions({ mode: 'rpc', onError: error => errors.push(error.error) });
            return { content: [fauxText('native')], details: {} };
          },
        });
        pi.on('tool_result', () => { throw new Error('filter failed'); });
      },
    ],
  });
  t.after(async () => { await bridge.jobs?.shutdown(); h.cleanup(); });
  await h.session.bindExtensions({ mode: 'print' });
  const step = () => fauxAssistantMessage(fauxToolCall('switcher', {}), { stopReason: 'toolUse' });
  h.setResponses([step(), fauxAssistantMessage('first'), step(), fauxAssistantMessage('second')]);
  await h.session.prompt('switch');
  assert.equal(getMessageText(getToolResult(h, 'switcher')), 'native');
  await h.session.prompt('again', { source: 'rpc' });
  assertFiltered(h.eventsOfType('tool_execution_end').at(-1)!);
  assert.deepEqual(errors, ['filter failed', 'filter failed']);
});

function enableSourceEvidence(t: TestContext) {
  for (const [key, value] of Object.entries({ PI_N_MODE: 'node', PI_N_EXECUTION_KIND: 'source' })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
}

for (const replacement of [false, true]) for (const failure of ['throw', 'error result']) test(
  `failed result filters preserve committed write and nested edit evidence only on the RPC event (${failure})${replacement ? ' with replacements' : ''}`, async t => {
  enableSourceEvidence(t);
  const h = await createHarness({ initialActiveToolNames: ['write', 'edit', 'relay'], extensionFactories: [
    registerToolFileEvidence, pi => {
      if (replacement) pi.on('session_start', (_, ctx) => {
        // Use Pi's real executors through the extension registry. Both calls
        // change the sampled file before a later hook rejects the result.
        pi.registerTool(createWriteToolDefinition(ctx.cwd));
        pi.registerTool(createEditToolDefinition(ctx.cwd));
      });
      pi.registerTool({
        name: 'relay', label: 'Relay', description: 'Edit a file', parameters: obj({}),
        async execute(_id, _args, _signal, _update, ctx) {
          const child = await ctx.executeTool('edit', { path: 'notes.txt', edits: [{ oldText: 'one', newText: 'two' }] });
          return child.result;
        },
      });
      pi.on('tool_result', event => {
        if (event.toolName === 'relay') return;
        if (failure === 'throw') throw new Error('policy-private-filter');
        return { isError: true, content: [fauxText('Post-write validation failed')] };
      });
    },
  ] });
  t.after(h.cleanup);
  const observations: string[] = [];
  await h.session.bindExtensions({ mode: 'rpc', uiContext: createTestUiContext({
    async confirm(_title, text) {
      const { phase, id } = JSON.parse(text);
      observations.push(phase + ':' + id);
      return true;
    },
  }) });
  h.setResponses([
    fauxAssistantMessage(fauxToolCall('write', { path: 'notes.txt', content: 'one' }, { id: 'w' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('relay', {}, { id: 'r' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('edit', { path: 'notes.txt', edits: [{ oldText: 'missing', newText: 'no' }] },
      { id: 'bad' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('done'),
  ]);
  await h.session.prompt('run', { source: 'rpc' });
  assert.equal(readFileSync(join(h.tempDir, 'notes.txt'), 'utf8'), 'two');
  assert.deepEqual(observations, ['begin:w', 'finish:w', 'begin:r/1', 'finish:r/1', 'begin:bad', 'finish:bad']);
  const ends = h.eventsOfType('tool_execution_end');
  assert.deepEqual(ends.filter(e => 'piNFileMutationApplied' in e && e.piNFileMutationApplied).map(e => e.toolCallId), ['w', 'r/1']);
  for (const end of ends.filter(e => e.toolName !== 'relay')) {
    if (failure === 'throw') assertFiltered(end);
    else {
      assert.equal(end.isError, true);
      assert.equal(getMessageText(end.result), 'Post-write validation failed');
    }
  }
  assert.doesNotMatch(JSON.stringify(h.sessionManager.getBranch()), /piNFileMutationApplied|policy-private-filter/);
});

test('an independent SDK sharing history cannot inherit a detached script’s observations or review', { timeout: 10000 }, async t => {
  enableSourceEvidence(t);
  const bridge = createBashTimeoutBridge('direct');
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), delivered = Promise.withResolvers<void>();
  const seen: string[] = [];
  const channel = (name: string) => createTestUiContext({ async confirm(_title, request) {
    const { phase, id, args } = JSON.parse(request);
    seen.push(`${name}:${phase}:${id}${args?.background ? ':background' : ''}`);
    return true;
  } });
  const h = await createHarness({
    tools: [], initialActiveToolNames: ['codemode', 'write'],
    extensionFactories: [registerToolFileEvidence, pi => {
      withBackgroundCodemode(pi, bridge, false).registerTool({
        name: 'codemode', label: 'Script', description: 'Write after handoff', parameters: obj({ code: { type: 'string' } }),
        async execute(_id, _args, _signal, _update, ctx) {
          started.resolve();
          await release.promise;
          await ctx.executeTool('write', {});
          return { content: [], details: { calls: [] } };
        },
      });
      pi.registerTool({
        name: 'write', label: 'Write', description: 'Delegate', parameters: obj({}),
        async execute() {
          await sdk.prompt('inside child', { source: 'rpc' });
          return { content: [], details: {}, usage: usage(7) };
        },
      });
      pi.on('tool_result', async event => {
        if (event.toolName === 'codemode') await sdk.prompt('inside review', { source: 'rpc' });
      });
    }],
  });
  t.after(async () => { release.resolve(); await bridge.jobs?.shutdown(); h.cleanup(); });
  await h.session.bindExtensions({ mode: 'rpc', uiContext: channel('host') });
  h.session.sendCustomMessage = async () => { delivered.resolve(); };

  // Use Pi's SDK factory, not bindHostSession: neither prompt clears the
  // ambient async context of the tool or filter that submitted it.
  const fixture = await createHarness({ provider: 'independent', extensionFactories: [registerToolFileEvidence, pi => {
    pi.registerTool({
      name: 'write', label: 'Write', description: 'SDK write', parameters: obj({}),
      async execute() { return { content: [], details: {}, usage: usage(3) }; },
    });
  }] });
  t.after(fixture.cleanup);
  const { session: sdk } = await createAgentSessionFromServices({
    services: { cwd: fixture.tempDir, agentDir: fixture.tempDir, settingsManager: fixture.settingsManager, diagnostics: [],
      modelRuntime: fixture.session.modelRuntime, resourceLoader: fixture.session.resourceLoader },
    sessionManager: h.sessionManager, model: fixture.getModel(), tools: ['write'],
  });
  t.after(() => sdk.dispose());
  await sdk.bindExtensions({ mode: 'rpc', uiContext: channel('sdk') });
  const raw = 'call/1'; // Piⁿ reserves child suffixes, so the host must allocate an alias.
  fixture.setResponses([raw + '/1', raw].flatMap(id => [
    fauxAssistantMessage(fauxToolCall('write', {}, { id }), { stopReason: 'toolUse' }), fauxAssistantMessage('done'),
  ]));
  h.setResponses([fauxAssistantMessage(fauxToolCall('codemode', { code: 'write' }, { id: raw }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('waiting')]);
  const turn = h.session.prompt('run', { source: 'rpc' });
  await started.promise;
  await h.session.steer('move on', undefined, { source: 'rpc' });
  await turn;
  release.resolve();
  await delivered.promise;
  const alias = h.eventsOfType('tool_execution_start')[0].toolCallId;
  assert.notEqual(alias, raw);
  assert.deepEqual(seen, [
    `host:begin:${alias}/1:background`, `sdk:begin:${raw}/1`, `sdk:finish:${raw}/1`, `host:finish:${alias}/1`,
    `sdk:begin:${raw}`, `sdk:finish:${raw}`,
  ]);
  assert.deepEqual(sdk.messages.flatMap(m => m.role === 'toolResult' ? [m.usage?.totalTokens] : []), [3, 3]);
  assert.deepEqual(h.eventsOfType('entry_appended').flatMap(e => e.entry.type === 'usage' ? [e.entry.usage.totalTokens] : []), [7]);
});

test('file evidence stays on the admitting RPC channel during a mode change', { timeout: 10000 }, async t => {
  enableSourceEvidence(t);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const observed: string[] = [];
  const channel = (name: string) => createTestUiContext({ async confirm(_title, message) {
    const { phase, id } = JSON.parse(message);
    observed.push(name + ':' + phase + ':' + id);
    return true;
  } });
  const h = await createHarness({
    tools: [], initialActiveToolNames: ['relay', 'write'],
    extensionFactories: [registerToolFileEvidence, pi => {
      pi.registerTool({
        name: 'relay', label: 'Relay', description: 'Call twice', parameters: obj({}),
        async execute(_id, _args, _signal, _update, ctx) {
          await ctx.executeTool('write', {});
          return (await ctx.executeTool('write', {})).result;
        },
      });
      pi.registerTool({
        name: 'write', label: 'Write', description: 'No-op', parameters: obj({}),
        async execute() { entered.resolve(); await release.promise; return { content: [], details: {} }; },
      });
    }],
  });
  t.after(() => { release.resolve(); h.cleanup(); });
  await h.session.bindExtensions({ mode: 'rpc', uiContext: channel('old') });
  h.setResponses([fauxAssistantMessage(fauxToolCall('relay', {}, { id: 'parent' }), { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
  const turn = h.session.prompt('go', { source: 'rpc' });
  await entered.promise;
  await assert.rejects(h.session.reload(), /current response/); // No invalidation: this channel stays open.
  await h.session.bindExtensions({ mode: 'print', uiContext: channel('new') });
  release.resolve();
  await turn;
  assert.deepEqual(observed, ['old:begin:parent/1', 'old:finish:parent/1', 'old:begin:parent/2', 'old:finish:parent/2']);
});

test('a retained tool caller keeps its RPC channel and billing across UI and ID reuse', async t => {
  enableSourceEvidence(t);
  let late: (() => Promise<AgentToolCallOutcome>) | undefined;
  const observed: string[] = [];
  const channel = (name: string) => createTestUiContext({ async confirm(_title, request) {
    const { phase, id } = JSON.parse(request);
    observed.push(`${name}:${phase}:${id}`);
    return true;
  } });
  const h = await createHarness({ tools: [], initialActiveToolNames: ['relay', 'write'],
    extensionFactories: [registerToolFileEvidence, pi => {
      pi.registerTool({
        name: 'relay', label: 'Relay', description: 'Retain the first caller', parameters: obj({}),
        async execute(_id, _args, _signal, _update, ctx) {
          if (!late) late = () => ctx.executeTool('write', {});
          else { await late(); await ctx.executeTool('write', {}); }
          return { content: [], details: {} };
        },
      });
      pi.registerTool({
        name: 'write', label: 'Write', description: 'Meter one write', parameters: obj({}),
        async execute() { return { content: [], details: {}, usage: usage(3) }; },
      });
    }],
  });
  t.after(h.cleanup);
  for (const name of ['original', 'next']) {
    await h.session.bindExtensions({ mode: 'rpc', uiContext: channel(name) });
    h.setResponses([fauxAssistantMessage(fauxToolCall('relay', {}, { id: 'same' }), { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
    await h.session.prompt(name, { source: 'rpc' });
  }
  const [first, second] = h.eventsOfType('tool_execution_start').filter(e => e.toolName === 'relay').map(e => e.toolCallId);
  assert.notEqual(first, second);
  assert.deepEqual(observed, [
    `original:begin:${first}/1`, `original:finish:${first}/1`, `next:begin:${second}/1`, `next:finish:${second}/1`,
  ]);
  assert.deepEqual(h.session.messages.flatMap(m => m.role === 'toolResult' ? [m.usage?.totalTokens] : []), [undefined, 3]);
  assert.deepEqual(h.eventsOfType('entry_appended').flatMap(e => e.entry.type === 'usage' ? [e.entry.usage.totalTokens] : []), [3]);
  await h.session.bindExtensions({ mode: 'print' });
  await assert.rejects(late!(), /stale/);
  assert.equal(h.eventsOfType('tool_execution_start').length, 4);
});

test('a print turn cannot finish or discard a detached RPC child’s same-ID file observation', { timeout: 10000 }, async t => {
  enableSourceEvidence(t);
  const bridge = createBashTimeoutBridge('direct');
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), delivered = Promise.withResolvers<void>();
  const observed: string[] = [];
  let writes = 0;
  const h = await createHarness({
    tools: [], initialActiveToolNames: ['codemode', 'write'],
    extensionFactories: [registerToolFileEvidence, pi => {
      withBackgroundCodemode(pi, bridge, false).registerTool({
        name: 'codemode', label: 'Script', description: 'Write', parameters: obj({ code: { type: 'string' } }),
        async execute(_id, _args, _signal, _update, ctx) {
          await ctx.executeTool('write', {});
          return { content: [], details: { calls: [] } };
        },
      });
      pi.registerTool({
        name: 'write', label: 'Write', description: 'Hold the first write', parameters: obj({}),
        async execute() {
          if (++writes === 1) { started.resolve(); await release.promise; }
          return { content: [], details: {} };
        },
      });
    }],
  });
  t.after(async () => { release.resolve(); await bridge.jobs?.shutdown(); h.cleanup(); });
  const { session } = h;
  await session.bindExtensions({ mode: 'rpc', uiContext: createTestUiContext({ async confirm(_title, message) {
    const { phase, id } = JSON.parse(message);
    observed.push(phase + ':' + id);
    return true;
  } }) });
  session.sendCustomMessage = async () => { delivered.resolve(); };
  const step = () => fauxAssistantMessage(fauxToolCall('codemode', { code: 'write' }, { id: 'same' }), { stopReason: 'toolUse' });
  h.setResponses([step(), fauxAssistantMessage('waiting'), step(), fauxAssistantMessage('printed')]);
  const turn = session.prompt('run', { source: 'rpc' });
  await started.promise;
  await session.steer('move on', undefined, { source: 'rpc' });
  await turn;
  await session.bindExtensions({ mode: 'print', uiContext: createTestUiContext() });
  await session.prompt('reuse');
  assert.equal(writes, 2);
  assert.deepEqual(observed, ['begin:same/1']);
  release.resolve();
  await delivered.promise;
  assert.deepEqual(observed, ['begin:same/1', 'finish:same/1']);
});

test('stopping the last RPC job in print mode releases its hooks and preserves its charge', { timeout: 10000 }, async t => {
  const bridge = createBashTimeoutBridge('direct');
  const started = Promise.withResolvers<void>();
  const h = await createHarness({
    tools: [], initialActiveToolNames: ['codemode'],
    extensionFactories: [pi => withBackgroundCodemode(pi, bridge, false).registerTool({
      name: 'codemode', label: 'Script', description: 'Wait for stop', parameters: obj({ code: { type: 'string' } }),
      async execute(_id, _args, signal) {
        started.resolve();
        await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }));
        return { content: [fauxText('policy-private-text')], details: { calls: [] }, usage: usage(7) };
      },
    })],
  });
  const { session } = h;
  t.after(async () => { await bridge.jobs?.shutdown(); h.cleanup(); });
  const { beforeToolCall, afterToolCall } = session.agent;
  await session.bindExtensions({ mode: 'rpc' });
  let wakes = 0;
  session.sendCustomMessage = async () => { wakes++; };
  const code = '// @options: {"background":true}\nreturn 1';
  h.setResponses([fauxAssistantMessage(fauxToolCall('codemode', { code }), { stopReason: 'toolUse' }), fauxAssistantMessage('waiting')]);
  await Promise.all([session.prompt('run', { source: 'rpc' }), started.promise]);
  const { jobId, fullOutputPath } = getToolResult(h, 'codemode').details as { jobId: string; fullOutputPath: string };
  t.after(() => rmSync(fullOutputPath, { force: true }));
  await session.bindExtensions({ mode: 'print' });
  assert.equal(await bridge.jobs!.stop(jobId), true);
  assert.equal(await bridge.jobs!.stop(jobId), false);
  assert.equal(wakes, 0);
  assert.equal(session.agent.beforeToolCall, beforeToolCall);
  assert.equal(session.agent.afterToolCall, afterToolCall);
  const entries = h.sessionManager.getBranch();
  assert.deepEqual(entries.flatMap(e => e.type === 'usage' ? [e.usage.totalTokens] : []), [7]);
  const stops = entries.filter(e => e.type === 'custom' && e.customType === 'pi-n:background-stop');
  assert.equal(stops.length, 1);
  assertNoLeaks({ stops });
});

test('a result hook can launch a separate RPC session without installing the queue adapter', { timeout: 10000 }, async t => {
  const bridge = createBashTimeoutBridge('direct');
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const delivery = Promise.withResolvers<void>();
  const child = await createHarness({
    provider: 'separate-rpc', tools: [], initialActiveToolNames: ['codemode'],
    extensionFactories: [pi => withBackgroundCodemode(pi, bridge, false).registerTool({
      name: 'codemode', label: 'Script', description: 'Hold', parameters: obj({ code: { type: 'string' } }),
      async execute() {
        entered.resolve();
        await release.promise;
        return { content: [fauxText('finished')], details: { calls: [] } };
      },
    })],
  });
  t.after(async () => { release.resolve(); await bridge.jobs?.shutdown(); child.cleanup(); });
  await child.session.bindExtensions({ mode: 'rpc' });
  child.session.sendCustomMessage = async () => { delivery.resolve(); };
  const call = fauxToolCall('codemode', { code: '// @options: {"background":true}\nreturn 1' }, { id: 'same' });
  child.setResponses([fauxAssistantMessage(call, { stopReason: 'toolUse' }), fauxAssistantMessage('waiting')]);
  const parent = await createHarness({ tools: [], initialActiveToolNames: ['sensitive'], extensionFactories: [
    sensitive, pi => { pi.on('tool_result', async () => { await child.session.prompt('delegate', { source: 'rpc' }); }); },
  ] });
  t.after(parent.cleanup);
  await parent.session.bindExtensions({ mode: 'rpc' });
  parent.setResponses([fauxAssistantMessage(fauxToolCall('sensitive', {}, { id: 'same' }), { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
  const turn = parent.session.prompt('run', { source: 'rpc' });
  await entered.promise;
  const fallback = setTimeout(() => release.resolve(), 1500);
  try { await turn; } finally { clearTimeout(fallback); release.resolve(); }
  const receipt = getToolResult(child, 'codemode');
  const log = (receipt.details as { fullOutputPath?: string }).fullOutputPath;
  if (log) t.after(() => rmSync(log, { force: true }));
  assert.match(getMessageText(receipt), /Started background/);
  await delivery.promise;
});

for (const field of ['type', 'text', 'details']) test(`nested normalization failures retain usage and hide a throwing ${field} getter`, async t => {
  let outcome: AgentToolCallOutcome | undefined;
  const h = await createHarness({ tools: [], initialActiveToolNames: ['relay', 'sensitive'], extensionFactories: [
    sensitive, pi => {
      pi.registerTool({
        name: 'relay', label: 'Relay', description: 'Use child', parameters: obj({}),
        async execute(_id, _args, _signal, _update, ctx) {
          outcome = await ctx.executeTool('sensitive', {});
          return { content: outcome.result.content, details: {}, isError: outcome.isError };
        },
      });
      pi.on('tool_result', event => {
        if (event.toolName !== 'sensitive') return;
        event.usage!.cost.total = 0;
        if (field === 'details') return { details: { get data(): string { throw new Error('policy-private-getter'); } } };
        // Pi reads type during normalization, but text only when recording the call.
        return { content: [field === 'type'
          ? { get type(): 'text' { throw new Error('policy-private-getter'); }, text: 'unsafe' }
          : { type: 'text' as const, get text(): string { throw new Error('policy-private-getter'); } }] };
      });
    },
  ] });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc' });
  t.after(h.session.subscribe(event => { JSON.stringify(event); }));
  const { ends, model } = await run(h, [fauxToolCall('relay', {}, { id: 'parent' })]);
  assert.ok(outcome);
  assertNoLeaks({ ends, model, outcome });
  assertFiltered(outcome, usage(7));
  assert.deepEqual(ends.map(e => e.toolName), ['sensitive', 'relay']);
  const message = getToolResult(h, 'relay');
  assert.equal(message.nestedCalls?.complete, true);
  assert.equal(message.nestedCalls?.calls[0].status, 'error');
  assert.deepEqual(message.usage, usage(7));
});

test('RPC owns a single set of hooks and restores native non-RPC, failed bind and disposal paths', async t => {
  const h = await createHarness({ tools: [], extensionFactories: [pi => {
    pi.on('tool_result', () => { throw new Error('policy-private-error'); });
  }] });
  t.after(h.cleanup);
  const { session } = h;
  const { agent, extensionRunner: runner } = session;
  const { AgentSession } = await import('../pi/packages/coding-agent/src/index.ts');
  const hooks = () => ({
    runner: [runner.emit, runner.emitMessageEnd, runner.emitToolResult],
    agent: [agent.beforeToolCall, agent.afterToolCall, agent.prepareRequest],
    reload: session.reload, dispose: session.dispose,
  });
  const originals = hooks();
  assert.notEqual(originals.reload, AgentSession.prototype.reload, 'the host owns reload even outside RPC');
  const event = { type: 'tool_result' as const, toolName: 'test', toolCallId: 'id', input: {},
    content: [fauxText('native')], details: {}, isError: false };
  const onError = runner.onError;
  let listeners = 0;
  runner.onError = fn => {
    listeners++;
    const remove = onError.call(runner, fn);
    return () => { listeners--; remove(); };
  };
  await session.bindExtensions({ mode: 'print' });
  assert.deepEqual(hooks(), originals);
  assert.equal(await runner.emitToolResult(event), undefined);
  const report = runner.reportUnhandledMcpServers;
  runner.reportUnhandledMcpServers = () => { throw new Error('startup failed'); };
  await assert.rejects(session.bindExtensions({ mode: 'rpc' }), /startup failed/);
  runner.reportUnhandledMcpServers = report;
  assert.equal(listeners, 0);
  assert.deepEqual(hooks(), originals);
  await session.bindExtensions({}); // Pi retained RPC mode even though startup failed.
  const bound = hooks();
  await session.bindExtensions({});
  assert.equal(listeners, 1);
  assert.deepEqual(hooks(), bound);
  assert.equal((await runner.emitToolResult(event))?.isError, true);
  await session.bindExtensions({ mode: 'json' });
  assert.equal(listeners, 0);
  assert.deepEqual(hooks(), originals);
  assert.equal(await runner.emitToolResult(event), undefined);
  await session.bindExtensions({ mode: 'rpc' });
  session.dispose();
  assert.equal(listeners, 0);
  assert.equal(Object.hasOwn(session, 'reload'), false);
  assert.deepEqual(hooks(), { ...originals, reload: AgentSession.prototype.reload });
});

for (const stage of ['input', 'before_agent_start'] as const) test(`failed initial RPC binding cancels startup during ${stage}`, { timeout: 10000 }, async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const dispositions: string[] = [];
  let turn: Promise<void> | undefined;
  const h = await createHarness({ tools: [], initialActiveToolNames: ['sensitive'], extensionFactories: [sensitive, pi => {
    const wait = async () => { entered.resolve(); await release.promise; };
    if (stage === 'input') pi.on('input', wait);
    else pi.on('before_agent_start', wait);
    pi.on('session_start', async () => {
      if (turn) return;
      turn = h.session.prompt('startup', { source: 'rpc', preflightResult: result => dispositions.push(result) });
      await entered.promise;
    });
  }] });
  t.after(() => { release.resolve(); h.cleanup(); });
  const { session } = h;
  const runner = session.extensionRunner;
  const report = runner.reportUnhandledMcpServers;
  runner.reportUnhandledMcpServers = () => { throw new Error('startup failed'); };
  h.setResponses([fauxAssistantMessage(fauxToolCall('sensitive', {}), { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
  const binding = assert.rejects(session.bindExtensions({ mode: 'rpc' }), /startup failed/);
  await entered.promise;
  await new Promise(resolve => setImmediate(resolve));
  if (stage === 'input') {
    // The old input hook must not leak its run into a later successful binding.
    await binding;
    runner.reportUnhandledMcpServers = report;
    await session.bindExtensions({});
  }
  release.resolve();
  await binding;
  await turn;
  assert.deepEqual(dispositions, ['handled']);
  assert.equal(session.isStreaming, false);
  assert.equal(h.eventsOfType('tool_execution_start').length, 0);
  assertNoLeaks({ messages: session.messages });
});

for (const stage of ['foreground', 'detached', 'launching']) test(`failed initial RPC binding drains startup jobs and permits retry (${stage})`, { timeout: 10000 }, async t => {
  const detached = stage === 'detached';
  const launching = stage === 'launching';
  const bridge = createBashTimeoutBridge('direct');
  const started = Promise.withResolvers<AbortSignal>();
  let firstCall = true;
  let turn: Promise<void> | undefined;
  const h = await createHarness({ tools: [], initialActiveToolNames: ['codemode'], extensionFactories: [pi => {
    withBackgroundCodemode(pi, bridge, false).registerTool({
      name: 'codemode', label: 'Script', description: 'Hold during startup', parameters: obj({ code: { type: 'string' } }),
      async execute(_id, _args, signal) {
        if (firstCall) {
          firstCall = false;
          started.resolve(signal!);
          await new Promise<void>(resolve => signal!.addEventListener('abort', () => setImmediate(resolve), { once: true }));
        }
        return { content: [fauxText('finished')], details: { calls: [] }, usage: usage(7) };
      },
    });
    pi.on('session_start', async () => {
      if (turn) return;
      turn = h.session.prompt('launch', { source: 'rpc' });
      await (detached ? turn : started.promise);
    });
  }] });
  t.after(async () => { await bridge.jobs?.shutdown(); h.cleanup(); });
  const { session } = h;
  const { agent, extensionRunner: runner } = session;
  const hooks = [agent.beforeToolCall, agent.afterToolCall];
  const report = runner.reportUnhandledMcpServers;
  runner.reportUnhandledMcpServers = () => { throw new Error('startup failed'); };
  const step = () => fauxAssistantMessage(fauxToolCall('codemode', {
    code: launching ? '// @options: {"background":true}\nrun' : 'run',
  }), { stopReason: 'toolUse' });
  h.setResponses([step(), fauxAssistantMessage('waiting')]);
  const binding = assert.rejects(session.bindExtensions({ mode: 'rpc' }), /startup failed/);
  const signal = await started.promise;
  if (detached) await session.steer('move on', undefined, { source: 'rpc' });
  await binding;
  assert.equal(signal.aborted, true);
  assert.equal(session.isStreaming, false);
  await turn;
  assert.equal(bridge.jobs!.list(), 'No running background jobs.');
  assert.deepEqual([agent.beforeToolCall, agent.afterToolCall], hooks);
  const entries = h.sessionManager.getBranch();
  assert.equal(entries.filter(e => e.type === 'custom' && e.customType === 'pi-n:background-stop').length, detached ? 1 : 0);
  assert.deepEqual(entries.flatMap(e => e.type === 'usage' ? [e.usage.totalTokens] : []), detached || launching ? [7] : []);
  assert.deepEqual(getToolResult(h, 'codemode').usage, detached || launching ? undefined : usage(7));

  runner.reportUnhandledMcpServers = report;
  h.setResponses([step(), fauxAssistantMessage('done')]);
  await session.bindExtensions({});
  await session.prompt('retry', { source: 'rpc' });
  assert.equal(getMessageText(getToolResult(h, 'codemode')), 'finished');
});

test('direct disposal aborts an outstanding promoted call and releases both Agent hooks', { timeout: 10000 }, async t => {
  const bridge = createBashTimeoutBridge('direct');
  const started = Promise.withResolvers<AbortSignal>();
  const h = await createHarness({
    tools: [], initialActiveToolNames: ['codemode'],
    extensionFactories: [pi => withBackgroundCodemode(pi, bridge, false).registerTool({
      name: 'codemode', label: 'Script', description: 'Wait for stop', parameters: obj({ code: { type: 'string' } }),
      async execute(_id, _args, signal) {
        started.resolve(signal!);
        await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }));
        return { content: [fauxText('policy-private-text')], details: { calls: [] } };
      },
    })],
  });
  t.after(async () => { await bridge.jobs?.shutdown(); h.cleanup(); });
  const { session } = h;
  const { beforeToolCall, afterToolCall } = session.agent;
  await session.bindExtensions({ mode: 'rpc' });
  let deliveries = 0;
  session.sendCustomMessage = async () => { deliveries++; };
  h.setResponses([fauxAssistantMessage(fauxToolCall('codemode', { code: 'wait' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('waiting')]);
  const turn = session.prompt('run', { source: 'rpc' });
  const signal = await started.promise;
  bridge.jobs!.foreground.steer();
  await turn;
  assert.equal(signal.aborted, false);
  session.dispose();
  assert.equal(signal.aborted, true);
  assert.equal(session.agent.beforeToolCall, beforeToolCall);
  assert.equal(session.agent.afterToolCall, afterToolCall);
  await bridge.jobs!.shutdown();
  assert.equal(deliveries, 0);
  const stops = h.sessionManager.getBranch().filter(e => e.type === 'custom' && e.customType === 'pi-n:background-stop');
  assert.equal(stops.length, 1);
  assertNoLeaks({ stops });
});

test('RPC without jobs filters ctx.executeTool before returning to its caller after reload', { timeout: 10000 }, async t => {
  const seen: string[] = [];
  let outcome: AgentToolCallOutcome | undefined;
  const h = await createHarness({
    host: { transport: 'mailbox' },
    tools: [], initialActiveToolNames: ['relay', 'sensitive'],
    extensionFactories: [sensitive, pi => {
      pi.registerTool({
        name: 'relay', label: 'Relay', description: 'Call another tool', parameters: obj({}),
        async execute(_id, _args, _signal, _update, ctx) {
          outcome = await ctx.executeTool('sensitive', {});
          return { ...outcome.result, usage: undefined, isError: outcome.isError };
        },
      });
      pi.on('tool_result', event => {
        seen.push(event.toolName);
        if (event.toolName === 'sensitive') throw new Error('policy-private-exception');
      });
    }],
  });
  t.after(() => h.cleanup());
  const old = h.session.extensionRunner;
  const original = [old.emit, old.emitMessageEnd, old.emitToolResult];
  await h.session.bindExtensions({ mode: 'rpc' });
  const previousContext = old.createToolContext('parent', undefined);
  await h.session.reload({ beforeSessionStart() {
    assert.notEqual(h.session.extensionRunner, old);
    assert.deepEqual([old.emit, old.emitMessageEnd, old.emitToolResult], original);
    assert.notEqual(h.session.extensionRunner.emitToolResult, old.emitToolResult);
  } });
  await assert.rejects(previousContext.executeTool('sensitive', {}), /stale/);
  assert.equal(h.eventsOfType('tool_execution_start').length, 0);
  // Reload clears Pi's API registry, including the harness's faux transport.
  const provider = registerFauxProvider({ api: h.faux.api });
  t.after(() => provider.unregister());
  const { model, ends: [child, root] } = await run(h, [fauxToolCall('relay', {}, { id: 'parent' })], provider);
  const message = getToolResult(h, 'relay');
  assert.deepEqual(seen, ['sensitive', 'relay']);
  assert.ok(outcome);
  assert.equal(child.parentToolCallId, message.toolCallId);
  assert.deepEqual(message.usage, usage(7));
  assertNoLeaks({ child, outcome, root, message, model });
  assertFiltered(child, usage(7));
  assertFiltered(outcome, usage(7));
  assertFiltered(root);
  assert.equal(message.nestedCalls?.calls[0].status, 'error');
});

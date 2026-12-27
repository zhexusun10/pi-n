import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withBackgroundCodemode } from '../engine/codemode-background.ts';
import { ToolCallIds } from '../engine/tool-call-identity.ts';
import { isJobNotice, launchId } from '../engine/job-events.ts';
import { createBashTimeoutBridge } from '../engine/bash-timeout.ts';
import { createCodemodeExtension, obj, type ExtensionAPI } from '../engine/pi-compat.ts';
import { resultPhase, toolObservation, toolRpcUI } from '../engine/tool-scope.ts';
import { fauxAssistantMessage, fauxToolCall } from '../pi/packages/ai/src/index.ts';
import { createHarness, getMessageText, getToolResult, type Harness } from './fixtures/pi-session.ts';

function meter(pi: ExtensionAPI) {
  pi.registerTool({
    name: 'meter', label: 'Meter', description: 'Echo a tag and count tokens', parameters: obj({ tag: { type: 'string' } }),
    async execute(_id, { tag }) {
      const n = tag === 'A' ? 3 : 7;
      const usage = { ...fauxAssistantMessage('').usage, input: n, totalTokens: n };
      return { content: [{ type: 'text', text: tag }], details: {}, usage };
    },
  });
}

for (const mode of ['session', 'tool'] as const) test(`nested FIFO admits descendants and releases a cancelled waiter (${mode})`,
  { timeout: 5000 }, async t => {
    const ran: string[] = [];
    const abort = new AbortController();
    let parentSignal: AbortSignal | undefined;
    let retained: (() => Promise<unknown>) | undefined, late: Promise<unknown> | undefined;
    const first = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const h = await createHarness({ tools: [], initialActiveToolNames: ['root', 'serial', 'leaf'], extensionFactories: [pi => {
      pi.registerTool({
        name: 'root', label: 'Root', description: 'Root', parameters: obj({}),
        async execute(_id, _args, signal, _update, ctx) {
          parentSignal = signal;
          const one = ctx.executeTool('serial', {});
          await first.promise;
          // Pi captures options on entry, not when a queued call is admitted.
          const options = { signal: abort.signal };
          const two = ctx.executeTool('serial', {}, options);
          options.signal = new AbortController().signal;
          const three = ctx.executeTool('serial', {});
          await new Promise(resolve => setImmediate(resolve));
          abort.abort();
          release.resolve();
          const outcomes = await Promise.all([one, two, three]);
          await late;
          ran.push(...outcomes.map(o => o.isError ? 'error' : 'ok'));
          return { content: [], details: {} };
        },
      });
      pi.registerTool({
        name: 'serial', label: 'Serial', description: 'Serial', parameters: obj({}),
        executionMode: mode === 'tool' ? 'sequential' : 'parallel',
        async execute(id, _args, signal, _update, ctx) {
          ran.push(signal === parentSignal ? id : 'wrong signal');
          first.resolve();
          await release.promise;
          // A callback retained by r/1 must queue behind r/3, even though
          // both of their own descendants can enter while they hold the FIFO.
          late = retained?.();
          retained = () => ctx.executeTool('leaf', {});
          return (await ctx.executeTool('leaf', {})).result;
        },
      });
      pi.registerTool({
        name: 'leaf', label: 'Leaf', description: 'Leaf', parameters: obj({}), executionMode: 'sequential',
        async execute(id) { ran.push(id); return { content: [], details: {} }; },
      });
    }] });
    t.after(() => { first.resolve(); release.resolve(); h.cleanup(); });
    await h.session.bindExtensions({ mode: 'rpc' });
    h.session.agent.toolExecution = mode === 'session' ? 'sequential' : 'parallel';
    h.setResponses([fauxAssistantMessage(fauxToolCall('root', {}, { id: 'r' }), { stopReason: 'toolUse' }), fauxAssistantMessage('ok')]);
    await h.session.prompt('run', { source: 'rpc' });
    assert.ok(parentSignal);
    assert.deepEqual(ran, ['r/1', 'r/1/1', 'r/3', 'r/3/1', 'r/1/2', 'ok', 'error', 'ok']);
    const rows = getToolResult(h, 'root').nestedCalls!.calls;
    assert.deepEqual(rows.map(call => [call.id, call.status]),
      [['r/1', 'ok'], ['r/2', 'error'], ['r/3', 'ok'], ['r/1/1', 'ok'], ['r/1/2', 'ok'], ['r/3/1', 'ok']]);
    const ends = h.eventsOfType('tool_execution_end').filter(e => e.parentToolCallId);
    assert.deepEqual(ends.map(e => e.toolCallId).sort(), rows.map(call => call.id).sort());
  });

test('Pi consumes the child scope at message_start; RPC keeps its ordinal and bills later calls separately', async t => {
  for (const mode of ['print', 'rpc'] as const) {
    let late!: () => Promise<unknown>;
    const h = await createHarness({ tools: [], initialActiveToolNames: ['relay', 'meter'], extensionFactories: [meter, pi => {
      pi.registerTool({
        name: 'relay', label: 'Relay', description: 'Retain a caller', parameters: obj({}),
        async execute(_id, _args, _signal, _update, ctx) {
          await ctx.executeTool('meter', { tag: 'A' });
          late = () => ctx.executeTool('meter', { tag: 'B' });
          return { content: [], details: {} };
        },
      });
      // Same caller, before agent_end or any reuse of its ID. A unique
      // dispatch key alone can't keep Pi's takeRecord() scope alive.
      pi.on('message_end', async ({ message }) => {
        if (message.role === 'toolResult') await late();
      });
    }] });
    t.after(h.cleanup);
    await h.session.bindExtensions({ mode });
    h.setResponses([fauxAssistantMessage(fauxToolCall('relay', {}, { id: 'r' }), { stopReason: 'toolUse' }), fauxAssistantMessage('ok')]);
    await h.session.prompt('run');
    const receipt = getToolResult(h, 'relay');
    assert.equal(receipt.usage?.totalTokens, 3);
    assert.deepEqual(receipt.nestedCalls?.calls.map(c => c.id), ['r/1']);
    assert.deepEqual(started(h, 'meter').map(c => c.id), ['r/1', mode === 'rpc' ? 'r/2' : 'r/1']);
    assert.deepEqual(h.sessionManager.getBranch().flatMap(e => e.type === 'usage' ? [e.usage.totalTokens] : []),
      mode === 'rpc' ? [7] : []);
  }
});

function streamed(h: Harness) {
  return h.eventsOfType('message_update').flatMap(({ assistantMessageEvent: d }) =>
    d.type === 'toolcall_end' ? [{ id: d.toolCall.id, arguments: d.toolCall.arguments }] : []);
}

function started(h: Harness, name: string) {
  return h.eventsOfType('tool_execution_start').filter(e => e.toolName === name)
    .map(e => ({ id: e.toolCallId, arguments: e.args }));
}

test('a late extension child keeps its original RPC owner after Pi reuses the root ID', { timeout: 5000 }, async t => {
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const reviews: string[] = [];
  let late: Promise<unknown> | undefined;
  const h = await createHarness({ tools: [], initialActiveToolNames: ['relay', 'child'], extensionFactories: [pi => {
    pi.registerTool({
      name: 'child', label: 'Child', description: 'Child', parameters: obj({ tag: { type: 'string' } }),
      async execute(_id, { tag }) {
        if (tag === 'first') { entered.resolve(); await release.promise; }
        return { content: [{ type: 'text', text: tag }], details: {} };
      },
    });
    pi.registerTool({
      name: 'relay', label: 'Relay', description: 'Relay', parameters: obj({ tag: { type: 'string' } }),
      async execute(_id, { tag }, _signal, _update, ctx) {
        const child = ctx.executeTool('child', { tag });
        if (tag === 'first') {
          late = child;
          await entered.promise;
        } else await child;
        return { content: [], details: {} };
      },
    });
    pi.on('tool_result', (event, ctx) => {
      if (event.toolName === 'child') reviews.push(toolObservation(ctx, event.toolCallId).id);
    });
  }] });
  t.after(() => { release.resolve(); h.cleanup(); });
  await h.session.bindExtensions({ mode: 'rpc' });
  const call = (tag: string) => fauxAssistantMessage(fauxToolCall('relay', { tag }, { id: 'same' }), { stopReason: 'toolUse' });
  // A previous turn already used the provider ID. Both new calls therefore
  // have display aliases, even after the final text reply clears live slots.
  h.setResponses([call('previous'), call('first'), call('second'), fauxAssistantMessage('done')]);
  await h.session.prompt('run', { source: 'rpc' });
  release.resolve();
  await late;
  const roots = started(h, 'relay').map(call => call.id);
  assert.equal(new Set(roots).size, 3);
  const expected = roots.map(id => id + '/1');
  assert.deepEqual(started(h, 'child').map(call => call.id), expected);
  assert.deepEqual(reviews, [expected[0], expected[2], expected[1]]);
  assert.deepEqual(h.eventsOfType('tool_execution_end').filter(e => e.toolName === 'child')
    .map(e => [e.toolCallId, e.parentToolCallId]), [0, 2, 1].map(i => [expected[i], roots[i]]));
});

for (const edit of ['reverse', 'remove-first']) test(`Code Mode keeps streamed IDs after message_end ${edit}`, { timeout: 10000 }, async t => {
  const bridge = createBashTimeoutBridge('direct');
  const reached = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const incoming: string[] = [];
  const h = await createHarness({
    host: { transport: 'mailbox' },
    initialActiveToolNames: ['codemode', 'meter'],
    extensionFactories: [
      pi => { pi.on('message_end', async ({ message }) => {
        if (message.role !== 'assistant' || message.stopReason !== 'toolUse') return;
        const content = structuredClone(message.content);
        incoming.push(...content.flatMap(c => c.type === 'toolCall' ? [c.id] : []));
        reached.resolve();
        await resume.promise;
        if (edit === 'reverse') content.reverse();
        else content.shift();
        return { message: { ...message, content } };
      }); },
      pi => createCodemodeExtension()(withBackgroundCodemode(pi, bridge, false)),
      meter,
    ],
  });
  t.after(async () => { resume.resolve(); await bridge.jobs?.shutdown(); h.cleanup(); });
  await h.session.bindExtensions({ mode: 'rpc' });
  const args = (tag: string) => ({ code: `return await tools.meter({tag:"${tag}"})` });
  const calls = ['A', 'B'].map(tag => fauxToolCall('codemode', args(tag), { id: 'dup' }));
  h.setResponses([fauxAssistantMessage(calls, { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
  const turn = h.session.prompt('run', { source: 'rpc' });
  // Snapshot before Pi replaces the message in place. Don't hang if the hook is skipped.
  await Promise.race([reached.promise, turn]);
  const stream = streamed(h);
  resume.resolve();
  await turn;

  assert.deepEqual(stream.map(c => c.arguments), [args('A'), args('B')]);
  const [a, b] = stream;
  assert.notEqual(a.id, b.id);
  const kept = edit === 'reverse' ? [b, a] : [b];
  const ids = kept.map(c => c.id);
  const tags = edit === 'reverse' ? ['B', 'A'] : ['B'];
  const ends = h.eventsOfType('tool_execution_end').filter(e => e.toolName === 'codemode');
  const results = h.session.messages.filter(m => m.role === 'toolResult');
  const output = (m: unknown) => getMessageText(m).trim().split('\n').at(-1);
  assert.deepEqual(results.map(output), tags);
  assert.deepEqual(results.map(m => m.usage?.totalTokens), tags.map(tag => tag === 'B' ? 7 : 3));
  assert.deepEqual(results.map(m => m.nestedCalls?.calls.map(c => c.arguments)), tags.map(tag => [{ tag }]));
  assert.deepEqual({
    incoming,
    starts: started(h, 'codemode'),
    // Parallel tools can finish in either order. Identify each result by its output.
    ends: tags.map(tag => ends.find(e => output(e.result) === tag)?.toolCallId),
    results: results.map(m => m.toolCallId),
    nested: results.map(m => m.nestedCalls?.calls[0].id),
  }, { incoming: [a.id, b.id], starts: kept, ends: ids, results: ids, nested: ids.map(id => id + '/1') });
});

for (const append of [false, true]) test(append
  ? 'a final message_end extension cannot append a conflicting dispatch ID'
  : 'ordinary tool dispatch preserves both streamed IDs in the original order', async t => {
  // No queue adapter, timeout extension, Code Mode or job owner.
  const call = (tag: string) => fauxToolCall('meter', { tag }, { id: 'dup' });
  const h = await createHarness({
    initialActiveToolNames: ['meter'],
    extensionFactories: [
      meter,
      pi => { pi.on('message_end', ({ message }) => {
        if (!append || message.role !== 'assistant' || message.stopReason !== 'toolUse') return;
        const first = message.content[0];
        if (first.type !== 'toolCall') return;
        const extra = { ...first, arguments: { tag: 'C' } };
        return { message: { ...message, content: [...message.content, extra] } };
      }); },
    ],
  });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc' });
  h.setResponses([fauxAssistantMessage([call('A'), call('B')], { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
  await h.session.prompt('run', { source: 'rpc' });
  const starts = started(h, 'meter');
  const tags = append ? ['A', 'B', 'C'] : ['A', 'B'];
  assert.deepEqual(starts.slice(0, 2), streamed(h));
  assert.deepEqual(starts.map(c => c.arguments), tags.map(tag => ({ tag })));
  assert.equal(new Set(starts.map(c => c.id)).size, tags.length);
  assert.equal(getToolResult(h, 'meter').toolCallId, starts.at(-1)?.id);
});

for (const clone of [false, true]) test(`a prepended copy cannot claim the streamed original (clone: ${clone})`, async t => {
  const h = await createHarness({ tools: [], initialActiveToolNames: ['meter'], extensionFactories: [
    meter, pi => { pi.on('message_end', ({ message }) => {
      if (message.role !== 'assistant' || message.stopReason !== 'toolUse') return;
      const content = clone ? structuredClone(message.content) : message.content;
      const first = content[0];
      if (first.type !== 'toolCall') return;
      const extra = { ...first, arguments: { tag: 'extra' } };
      return { message: { ...message, content: [extra, ...content] } };
    }); },
  ] });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc' });
  const calls = ['A', 'B'].map(tag => fauxToolCall('meter', { tag }, { id: 'dup' }));
  h.setResponses([fauxAssistantMessage(calls, { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
  await h.session.prompt('run', { source: 'rpc' });
  const [extra, ...originals] = started(h, 'meter');
  assert.deepEqual(originals, streamed(h));
  assert.ok(!originals.some(call => call.id === extra.id));
  assert.deepEqual(h.session.messages.filter(m => m.role === 'toolResult').map(m => m.toolCallId),
    [extra, ...originals].map(call => call.id));
});

test('ambiguous replacement copies receive fresh IDs rather than guessing the surviving position', async t => {
  const h = await createHarness({ tools: [] });
  t.after(h.cleanup);
  const ids = new ToolCallIds(h.sessionManager);
  const original = fauxToolCall('meter', { tag: 'A' }, { id: 'same' });
  const message = fauxAssistantMessage(original, { stopReason: 'toolUse' });
  ids.prepareReply(message);
  const changed = fauxAssistantMessage(['B', 'C'].map(tag => fauxToolCall('meter', { tag }, { id: 'same' })),
    { stopReason: 'toolUse' });
  const final = ids.finalizeReply(changed);
  const assigned = final?.content.flatMap(c => c.type === 'toolCall' ? [c.id] : []) ?? [];
  assert.equal(new Set(assigned).size, 2);
  assert.equal(assigned.includes('same'), false);
});

test('plain RPC keeps every partial, extension, subscriber and evidence ID on the surviving call', async t => {
  const updates: string[][] = [];
  const evidence: string[] = [];
  const ids = (blocks: ReturnType<typeof fauxAssistantMessage>['content']) =>
    blocks.flatMap(b => b.type === 'toolCall' ? [b.id] : []);
  const h = await createHarness({
    tools: [], initialActiveToolNames: ['meter'],
    extensionFactories: [pi => {
      pi.on('message_update', ({ message }) => {
        if (message.role === 'assistant') updates.push(ids(message.content));
      });
      pi.on('message_end', ({ message }) => {
        if (message.role !== 'assistant' || message.stopReason !== 'toolUse') return;
        return { message: { ...message, content: structuredClone(message.content.slice(1)) } };
      });
      pi.on('tool_call', (e, ctx) => { evidence.push(toolObservation(ctx, e.toolCallId).id); });
      pi.on('tool_result', (e, ctx) => { evidence.push(toolObservation(ctx, e.toolCallId).id); });
    }, meter],
  });
  t.after(h.cleanup);
  const other: string[][] = [];
  t.after(h.session.subscribe(event => {
    if (event.type === 'message_update' && event.message.role === 'assistant') other.push(ids(event.message.content));
  }));
  await h.session.bindExtensions({ mode: 'rpc' });
  await h.session.bindExtensions({});
  const calls = ['A', 'B'].map(tag => fauxToolCall('meter', { tag }, { id: 'dup' }));
  h.setResponses([fauxAssistantMessage(calls, { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
  await h.session.prompt('run', { source: 'rpc' });
  const stream = streamed(h);
  const roots = stream.map(c => c.id);
  assert.equal(new Set(roots).size, 2);
  const partials = h.eventsOfType('message_update').map(({ message, assistantMessageEvent: d }) => {
    assert.ok('partial' in d && message.role === 'assistant');
    const partial = ids(d.partial.content);
    assert.deepEqual(ids(message.content), partial);
    assert.deepEqual(partial, roots.slice(0, partial.length), d.type);
    return partial;
  });
  assert.deepEqual(updates, partials);
  assert.deepEqual(other, partials);
  assert.deepEqual(started(h, 'meter'), [stream[1]]);
  assert.deepEqual(evidence, [roots[1], roots[1]]);
  assert.equal(getToolResult(h, 'meter').usage?.totalTokens, 7);
});

test('late provider IDs keep the first partial aliases while preserving valid dispatch IDs', async t => {
  const h = await createHarness({ tools: [] });
  t.after(h.cleanup);
  const ids = new ToolCallIds(h.sessionManager);
  const reply = (...names: string[]) => fauxAssistantMessage(
    names.map(id => fauxToolCall('meter', {}, { id })), { stopReason: 'toolUse' });
  const empty = reply('', '');
  const event = { type: 'message_start' as const, message: empty };
  ids.stream(event, false);
  const start = ids.project(event);
  assert.ok(start.type === 'message_start' && start.message.role === 'assistant');
  const aliases = start.message.content.flatMap(c => c.type === 'toolCall' ? [c.id] : []);
  assert.ok(aliases.every(Boolean));
  assert.equal(new Set(aliases).size, 2);
  const native = reply('call_a|fc_a', 'call_b|fc_b');
  assert.equal(ids.prepareReply(native), undefined);
  const reordered = { ...native, content: native.content.toReversed() };
  assert.equal(ids.finalizeReply(reordered), undefined);
  assert.deepEqual(['call_b|fc_b', 'call_a|fc_a'].map(id => ids.binding(id).id), aliases.toReversed());
});

test('a model root cannot take a sibling’s nested recorder slot', async t => {
  const h = await createHarness({
    tools: [], initialActiveToolNames: ['relay', 'meter'],
    extensionFactories: [meter, pi => pi.registerTool({
      name: 'relay', label: 'Relay', description: 'Call a child', parameters: obj({ tag: { type: 'string' } }),
      async execute(_id, args, _signal, _update, ctx) {
        const { result } = await ctx.executeTool('meter', args);
        return { content: result.content, details: {} };
      },
    })],
  });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc' });
  const calls = ['root', 'root/1'].map((id, i) => fauxToolCall('relay', { tag: i ? 'B' : 'A' }, { id }));
  h.setResponses([fauxAssistantMessage(calls, { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
  await h.session.prompt('run', { source: 'rpc' });
  const stream = streamed(h);
  assert.deepEqual(started(h, 'relay'), stream);
  assert.deepEqual(started(h, 'meter'), stream.map(c => ({ ...c, id: c.id + '/1' })));
  assert.equal(new Set(h.eventsOfType('tool_execution_start').map(e => e.toolCallId)).size, 4);
  const results = h.session.messages.filter(m => m.role === 'toolResult');
  assert.deepEqual(results.map(m => m.usage?.totalTokens), [3, 7]);
  for (const m of results) assert.equal(m.nestedCalls?.calls[0].id, m.toolCallId + '/1');
});

for (const end of ['reload', 'failed reload', 'disposal', 'failed bind']) test(`retiring an RPC runner revokes delayed tool observers (${end})`, async t => {
  const release = Promise.withResolvers<void>();
  let delayed: Promise<{ ui: boolean; phase: boolean }> | undefined;
  const h = await createHarness({ tools: [], initialActiveToolNames: ['meter'], extensionFactories: [meter, pi => {
    pi.on('tool_result', (_event, ctx) => {
      // Adapters can spread a context while it is still valid. Revocation
      // must not depend on a later read throwing in Pi's live getters.
      const saved = { ...ctx };
      assert.ok(toolRpcUI(saved));
      assert.ok(resultPhase(saved.modelRegistry));
      delayed = release.promise.then(() => ({
        ui: !!toolRpcUI(saved), phase: !!resultPhase(saved.modelRegistry),
      }));
    });
    if (end === 'failed bind') pi.on('session_start', () => h.session.prompt('startup', { source: 'rpc' }));
  }] });
  t.after(() => { release.resolve(); h.cleanup(); });
  h.setResponses([fauxAssistantMessage(fauxToolCall('meter', { tag: 'A' }), { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
  if (end === 'failed bind') {
    h.session.extensionRunner.reportUnhandledMcpServers = () => { throw new Error('bind failed'); };
    await assert.rejects(h.session.bindExtensions({ mode: 'rpc' }), /bind failed/);
  } else {
    await h.session.bindExtensions({ mode: 'rpc' });
    await h.session.prompt('go', { source: 'rpc' });
    if (end === 'reload') await h.session.reload();
    else if (end === 'failed reload') {
      h.session.resourceLoader.reload = async () => { throw new Error('after invalidation'); };
      await assert.rejects(h.session.reload(), /after invalidation/);
    } else h.session.dispose();
  }
  assert.ok(delayed);
  release.resolve();
  assert.deepEqual(await delayed, { ui: false, phase: false });
});

test('a steer during manager replacement keeps the admitted RPC call, review and charge together', { timeout: 5000 }, async t => {
  const bridge = createBashTimeoutBridge('direct');
  const reached = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>(), delivered = Promise.withResolvers<string>();
  const ids: string[] = [];
  const h = await createHarness({
    initialActiveToolNames: ['codemode', 'meter'], extensionFactories: [meter, pi => {
      pi.on('tool_call', async (event, ctx) => {
        if (event.toolName === 'meter') await release.promise;
        if (event.toolName !== 'codemode') return;
        reached.resolve();
        await resume.promise;
        ids.push(toolObservation(ctx, event.toolCallId).id);
      });
      pi.on('tool_result', (event, ctx) => {
        if (event.toolName !== 'codemode') return;
        ids.push(toolObservation(ctx, event.toolCallId).id);
        return { content: [{ type: 'text', text: 'reviewed' }] };
      });
      return createCodemodeExtension()(withBackgroundCodemode(pi, bridge, false));
    }],
  });
  const prepared = Promise.withResolvers<string>(), dispatch = Promise.withResolvers<void>();
  t.after(async () => { resume.resolve(); dispatch.resolve(); release.resolve(); await bridge.jobs?.shutdown(); h.cleanup(); });
  await h.session.bindExtensions({ mode: 'rpc' });
  // The adapter receives a runtime object, not just a TypeScript Pick.
  assert.ok(bridge.jobs?.rpc);
  assert.equal('session' in bridge.jobs, false);
  assert.equal('binding' in bridge.jobs, false);
  const before = h.session.agent.beforeToolCall!;
  h.session.agent.beforeToolCall = async (context, signal) => {
    const verdict = await before(context, signal);
    prepared.resolve(context.toolCall.id);
    await dispatch.promise;
    return verdict;
  };
  h.session.subscribe(event => {
    if (event.type === 'message_end' && isJobNotice(event.message)) delivered.resolve(getMessageText(event.message));
  });
  // A provider ID with a child suffix always needs a separate display alias.
  const code = 'return await tools.meter({ tag: "B" })';
  h.setResponses([fauxAssistantMessage(fauxToolCall('codemode', { code }, { id: 'call/1' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('waiting'), fauxAssistantMessage('done')]);
  const turn = h.session.prompt('run', { source: 'rpc' });
  await reached.promise;
  const next = await createHarness({ sessionManager: h.sessionManager });
  t.after(next.cleanup);
  await next.session.bindExtensions({ mode: 'rpc' });
  await h.session.steer('move on', undefined, { source: 'rpc' });
  resume.resolve();
  // Between preflight and dispatch even the same definition and raw ID
  // cannot claim this steer from a foreign runner or a direct SDK call
  // outside the admitting loop, even on the original runner.
  const id = await prepared.promise;
  h.session.agent.beforeToolCall = before;
  for (const runner of [next.session.extensionRunner, h.session.extensionRunner]) {
    const ctx = runner.createToolContext(id, undefined);
    const direct = await h.session.getToolDefinition('codemode')!.execute(id, { code: 'return "foreign"' }, undefined, undefined, ctx);
    assert.match(getMessageText(direct), /foreign/);
  }
  dispatch.resolve();
  await turn;
  const [root] = started(h, 'codemode');
  assert.notEqual(root.id, 'call/1');
  assert.deepEqual(ids, [root.id], 'the receipt skips review');
  assert.ok(launchId(getToolResult(h, 'codemode')));
  release.resolve();
  assert.match(await delivered.promise, /reviewed/);
  await h.session.waitForIdle();
  assert.deepEqual(ids, [root.id, root.id]);
  assert.deepEqual(started(h, 'meter').map(e => e.id), [root.id + '/1']);
  const charges = (owner: Harness) => owner.eventsOfType('entry_appended')
    .flatMap(e => e.entry.type === 'usage' ? [e.entry.usage.totalTokens] : []);
  assert.deepEqual(charges(h), [7]);
  assert.deepEqual(charges(next), []);
  assert.equal(next.eventsOfType('tool_execution_start').length, 0);
});

test('Code Mode progress and final child IDs follow the same alias on a reused provider ID', async t => {
  const bridge = createBashTimeoutBridge('direct');
  const h = await createHarness({
    initialActiveToolNames: ['codemode', 'meter'],
    extensionFactories: [pi => createCodemodeExtension()(withBackgroundCodemode(pi, bridge, false)), meter],
  });
  t.after(async () => { await bridge.jobs?.shutdown(); h.cleanup(); });
  await h.session.bindExtensions({ mode: 'rpc' });
  const call = () => fauxAssistantMessage(fauxToolCall('codemode', {
    code: 'return await tools.meter({ tag: "A" })',
  }, { id: 'dup' }), { stopReason: 'toolUse' });
  h.setResponses([call(), call(), fauxAssistantMessage('done')]);
  await h.session.prompt('run', { source: 'rpc' });
  const [, root] = started(h, 'codemode');
  assert.notEqual(root.id, 'dup');
  const updates = h.eventsOfType('tool_execution_update').filter(e => e.toolCallId === root.id);
  assert.deepEqual(updates.flatMap(e => e.partialResult.details.calls.map((c: { id: string }) => c.id)),
    [root.id + '/?', root.id + '/1']);
  const end = h.eventsOfType('tool_execution_end').find(e => e.toolCallId === root.id);
  assert.equal(end?.result.details.calls[0].id, root.id + '/1');
  assert.equal(getToolResult(h, 'codemode').nestedCalls?.calls[0].id, 'dup/1');
});

test('plain RPC projects reused IDs across turns without rewriting provider or persisted call/result pairs', async t => {
  const h = await createHarness({ host: { transport: 'mailbox' }, initialActiveToolNames: ['meter'], extensionFactories: [meter] });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc' });
  const reply = (tag: string) => fauxAssistantMessage(fauxToolCall('meter', { tag }, { id: 'dup' }), { stopReason: 'toolUse' });
  function ids(messages: Harness['session']['messages']) {
    return messages.flatMap(m => {
      if (m.role === 'toolResult') return ['result:' + m.toolCallId];
      if (m.role !== 'assistant') return [];
      return m.content.flatMap(c => c.type === 'toolCall' ? ['call:' + c.id] : []);
    });
  }
  let provider: string[] = [];
  h.setResponses([reply('A'), reply('B'), ctx => {
    provider = ids(ctx.messages);
    return fauxAssistantMessage('done');
  }]);
  await h.session.prompt('run', { source: 'rpc' });
  const display = streamed(h);
  assert.equal(new Set(display.map(c => c.id)).size, 2);
  assert.deepEqual(started(h, 'meter'), display);
  const pairs = display.flatMap(({ id }) => ['call:' + id, 'result:' + id]);
  assert.deepEqual(ids(h.eventsOfType('turn_end').flatMap(e => [e.message, ...e.toolResults])), pairs);
  assert.deepEqual(ids(h.eventsOfType('agent_end').flatMap(e => e.messages)), pairs);
  assert.deepEqual(provider, ['call:dup', 'result:dup', 'call:dup', 'result:dup']);
  assert.deepEqual(ids(h.sessionManager.getBranch().flatMap(e => e.type === 'message' ? [e.message] : [])), provider);
});

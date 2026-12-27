// Called by the Rust fixture test. The SDK and UI run with their own loaders.
// Both consume the same calls; the expected verdicts are not produced by the reducer.
import assert from 'node:assert/strict';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const cases = [
  // Route, process exit, tool_result behavior, expected card, usage.
  ['foreground', 7, 'clear', 'error', 1],
  ['window', 7, 'clear', 'error', 2],
  ['steer', 7, 'clear', 'error', 3],
  ['steer', 0, 'reject', 'error', 4],
  ['explicit', 7, 'clear', 'error', 5],
  ['explicit', 0, 'pass', 'success', 6],
  ['steer', 0, 'throw', 'error', 0],
  ['foreground', null, 'clear', 'error', 9],
  ['steer', null, 'clear', 'error', 10],
  ['stop', null, 'skip', 'interrupted', 0],
  ['stop-review', 0, 'wait', 'interrupted', 12],
  ['script', null, 'pass', 'success', 8],
  ['abort-delivery', 0, 'pass', 'success', 13],
];

const [, , action, dir] = process.argv;
if (action === 'emit') await emit();
else if (action === 'check') await check();
else throw new Error('Expected emit or check');

async function emit() {
  const { createHarness } = await import('./pi-session.ts');
  const { fauxAssistantMessage, fauxToolCall } = await import('../../pi/packages/ai/src/index.ts');
  const { writeRawStdout, waitForRawStdoutBackpressure } = await import('../../pi/packages/coding-agent/src/core/output-guard.ts');
  const { toJsonEvent } = await import('../../pi/packages/coding-agent/src/modes/json-event.ts');
  const { serializeJsonLine } = await import('../../pi/packages/coding-agent/src/modes/rpc/jsonl.ts');
  const { createCodemodeExtension, obj } = await import('../../engine/pi-compat.ts');
  const { getHostSessionManager } = await import('../../engine/pi-history-compat.ts');
  const { createBashTimeoutBridge, loadBundledSimpleTimeout } = await import('../../engine/bash-timeout.ts');
  const { withBackgroundCodemode } = await import('../../engine/codemode-background.ts');
  const { bindBashOutputDirectory } = await import('../../engine/bash-output-path.mjs');
  process.env.PI_TIMEOUT_SETTINGS = join(dir, 'timer.json');
  bindBashOutputDirectory({ mode: 'rpc', sessionDir: dir });
  const bridge = createBashTimeoutBridge('direct');
  const SessionManager = await getHostSessionManager();
  const manager = SessionManager.create(dir, dir);
  const charge = input => {
    const base = fauxAssistantMessage('').usage;
    return { ...base, input, totalTokens: input, cost: { ...base.cost, input: input / 1000, total: input / 1000 } };
  };
  let scenario, ready, release, reviewing, resume, filtered;
  let child = 0;
  const h = await createHarness({ host: { transport: 'mailbox' }, sessionManager: manager, initialActiveToolNames: ['bash'],
    extensionFactories: [
      await loadBundledSimpleTimeout(bridge),
      pi => createCodemodeExtension()(withBackgroundCodemode(pi, bridge, true)),
      pi => {
        pi.registerTool({ name: 'meter', description: 'meter', label: 'meter', parameters: obj({}),
          async execute(_id, _args, _signal, _update, ctx) {
            if (++child === 1) return { content: [{ type: 'text', text: 'child' }], details: {}, usage: charge(7) };
            ready.resolve();
            await release.promise;
            await ctx.executeTool('relay', {});
            return { content: [{ type: 'text', text: 'child' }], details: {} };
          } });
        pi.registerTool({ name: 'relay', description: 'relay', label: 'relay', parameters: obj({}),
          async execute(_id, _args, _signal, _update, ctx) {
            await ctx.executeTool('leaf', { value: 'deep-private-input' });
            return { content: [], details: {} };
          } });
        pi.registerTool({ name: 'leaf', description: 'leaf', label: 'leaf', parameters: obj({ value: { type: 'string' } }),
          async execute() { return { content: [{ type: 'text', text: 'deep-private-error' }], isError: true, details: {}, usage: charge(11) }; } });
        pi.on('message_end', ({ message }) => {
          if (message.role === 'custom' && message.customType.endsWith('-background-result')) {
            return { message: { ...message, display: true, details: {} } };
          }
          if (message.role !== 'toolResult' || scenario[4] !== 1) return;
          return { message: { ...message, isError: false, details: { exitCode: 0 }, usage: charge(99),
            content: [{ type: 'text', text: 'final summary ' + 'z'.repeat(2600) }] } };
        });
        pi.on('tool_call', async event => {
          if (event.toolName === 'bash' && ['steer', 'stop', 'stop-review', 'abort-delivery'].includes(scenario[0])) {
            ready.resolve();
            await release.promise;
          }
        });
        pi.on('tool_result', async event => {
          if (event.parentToolCallId) return;
          filtered++;
          const [, , filter, , tokens] = scenario;
          if (filter === 'throw') throw new Error('fixture filter failure');
          if (filter === 'skip') return { content: [] };
          if (filter === 'wait') {
            reviewing.resolve();
            await resume.promise;
          }
          if (filter === 'clear' && event.structuredContent) event.structuredContent.exit_code = 0;
          return {
            content: [{ type: 'text', text: 'reviewed-' + tokens + 'x'.repeat(2400) }], usage: charge(tokens),
            ...(filter === 'clear' ? { isError: false, details: { exitCode: 0, backgroundStatus: 'launched' } } : {}),
            ...(filter === 'reject' ? { isError: true } : {}),
          };
        });
      },
    ],
  });
  const session = h.session;
  const timer = setTimeout(() => { console.error('Timed out:', scenario); process.exit(1); }, 30000);
  try {
    // Same subscription order and wire encoder as Pi's RPC host. Include
    // deltas and message echoes: they can race the receipt and terminal frame.
    session.subscribe(event => writeRawStdout(serializeJsonLine(toJsonEvent(event))));
    await session.bindExtensions({ mode: 'rpc' });
    const send = session.sendCustomMessage.bind(session);
    for (const [index, entry] of cases.entries()) {
      scenario = entry;
      const [route, exit] = entry;
      const script = route === 'script';
      const abortDelivery = route === 'abort-delivery';
      const steered = abortDelivery || ['steer', 'stop', 'stop-review', 'script'].includes(route);
      const detached = steered || route === 'explicit';
      ready = Promise.withResolvers();
      release = Promise.withResolvers();
      reviewing = Promise.withResolvers();
      resume = Promise.withResolvers();
      const wake = Promise.withResolvers();
      session.sendCustomMessage = async (...args) => {
        try { await send(...args); wake.resolve(); }
        catch (error) { wake.reject(error); throw error; }
      };
      filtered = 0;
      if (script) session.setActiveToolsByName(['codemode', 'meter', 'relay', 'leaf']);
      if (abortDelivery) session.setActiveToolsByName(['bash']);
      const gate = 'release-' + index;
      const timeout = !script && exit === null && route !== 'stop';
      const command = "printf '%s%s' unreviewed- sentinel; " + (timeout ? 'exec sleep 3' :
        (detached ? `until test -f ${gate}; do sleep 0.03; done; ` : '') + `exit ${exit ?? 0}`);
      const call = script ? fauxToolCall('codemode', { code: 'await tools.meter({}); return await tools.meter({})' }, { id: 'same' })
        : fauxToolCall('bash', { command, background: route === 'explicit' || route === 'window', timeout: timeout ? 0.9 : 12 }, { id: 'same' });
      const waiting = abortDelivery ? async () => {
        // Let the real worker finish while the model is streaming. Abort
        // before Pi drains its queue: no notification enters the Pi tree.
        writeFileSync(join(h.tempDir, gate), '');
        await wake.promise;
        assert.ok(session.agent.peekQueuedMessages().some(m => m.customType === 'bash-background-result'));
        void session.abort();
        return fauxAssistantMessage('interrupted');
      } : fauxAssistantMessage('waiting');
      h.setResponses([fauxAssistantMessage(call, { stopReason: 'toolUse' }), waiting, fauxAssistantMessage('resumed')]);
      const turn = session.prompt('case ' + index, { source: 'rpc' });
      if (steered) {
        await ready.promise;
        await session.steer('continue', undefined, { source: 'rpc' });
        if (!script) release.resolve();
      }
      await turn;
      const receipt = session.messages.findLast(m => m.role === 'toolResult');
      assert.equal(!!receipt.details?.jobId, detached, route);
      if (route === 'stop') assert.equal(await bridge.jobs.stop(receipt.details.jobId), true);
      else if (detached && !abortDelivery) {
        release.resolve();
        writeFileSync(join(h.tempDir, gate), '');
        if (route === 'stop-review') {
          await reviewing.promise;
          const stopped = bridge.jobs.stop(receipt.details.jobId);
          resume.resolve();
          assert.equal(await stopped, true);
        } else await wake.promise;
      }
      assert.equal(filtered, 1, route);
    }
    // A fork ends at a completed assistant reply, never the aborted tail.
    // Reopen the actual file with no in-memory queue and finish a fresh turn.
    await bridge.jobs.shutdown();
    const { createWorkspacePolicy } = await import('../../engine/prompt-extension.ts');
    process.env.PI_N_MODE = 'node';
    process.env.PI_N_AGENT_KIND = 'serial';
    const reopened = await createHarness({ host: { transport: 'mailbox' }, sessionManager: SessionManager.open(manager.getSessionFile()),
      extensionFactories: [createWorkspacePolicy()] });
    try {
      reopened.session.subscribe(event => writeRawStdout(serializeJsonLine(toJsonEvent(event))));
      await reopened.session.bindExtensions({ mode: 'rpc' });
      let recovered;
      reopened.setResponses([({ messages }) => {
        recovered = messages.findLast(message => message.role === 'toolResult');
        return fauxAssistantMessage('reopened');
      }]);
      await reopened.session.prompt('continue after interruption', { source: 'rpc' });
      assert.equal(recovered?.isError, false);
      assert.match(recovered.content[0].text, /^reviewed-13/);
      await waitForRawStdoutBackpressure();
      copyFileSync(manager.getSessionFile(), join(dir, 'saved.jsonl'));
    } finally { reopened.cleanup(); }
  } finally {
    clearTimeout(timer);
    release?.resolve();
    resume?.resolve();
    await bridge.jobs?.shutdown();
    h.cleanup();
  }
}

async function check() {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { ToolCallCard } = await import('../../src/components/ToolCallCard.tsx');
  const { createPlannerTurn } = await import('../../src/features/planner/domain/plannerTurn.ts');
  const { initialPlannerStream } = await import('../../src/services/plannerStream.ts');
  const { parseTranscriptChunkLines } = await import('../../src/services/transcriptParser.ts');
  const { extractHydratedCardPatches, applyHydratedCardPatches, collectHydrationRanges } =
    await import('../../src/services/cardHydration.ts');
  const { groupCodeModeCalls } = await import('../../src/services/codeModeGroups.ts');
  const { live, branch, usage } = JSON.parse(readFileSync(join(dir, 'views.json'), 'utf8'));
  const expected = cases.map(([route, exit, , status]) => [status, exit, !['foreground', 'window'].includes(route)]);
  const total = cases.reduce((n, c) => n + c[4], 7 + 11); // one child on each side of receipt commit
  const saved = readFileSync(join(dir, 'saved.jsonl'), 'utf8');
  for (const data of [saved, live.raw, branch.raw]) assert.doesNotMatch(data, /unreviewed-sentinel|fixture filter failure/);
  const entries = saved.trim().split('\n').map(JSON.parse);
  const provider = entries.reduce((sum, e) => sum + (e.message?.role === 'assistant' ? e.message.usage.totalTokens : 0), 0);
  assert.equal(usage - provider, total, 'Rust counted each tool charge once');
  const charges = entries.flatMap(e => e.type === 'usage' ? [[e.kind, e.usage]] :
    e.message?.role === 'toolResult' && e.message.usage ? [['message', e.message.usage]] : []);
  assert.deepEqual(charges.map(([owner, c]) => {
    assert.equal(c.cost.total, c.totalTokens / 1000);
    return [c.totalTokens, owner];
  }).sort(([a], [b]) => a - b), [
    [1, 'message'], [2, 'message'], [3, 'bash'], [4, 'bash'], [5, 'bash'], [6, 'bash'],
    [7, 'message'], [8, 'codemode'], [9, 'message'], [10, 'bash'], [11, 'codemode'], [12, 'bash'], [13, 'bash'],
  ]);
  const parse = log => parseTranscriptChunkLines(log.trim().split('\n'), [], new Map(), {
    source: 'output', byteOffset: 0, leadingFragment: false, inTagThinking: false, inFinalResponse: false,
    finalResponseSuppressed: false, seenFirstUser: false, pendingUserStart: false, assistantStartIndex: 0,
    userMessageStarts: new Set(), compacting: false,
  }, { showUserTurns: false, skipFirstUser: false }).currentItems;
  const consume = createPlannerTurn();
  let state = initialPlannerStream;
  const ends = [];
  for (const event of live.raw.trim().split('\n').map(JSON.parse)) {
    if (event.type === 'tool_execution_end' && !event.parentToolCallId && event.result.details?.backgroundStatus !== 'launched') {
      ends.push(event);
    }
    state = consume({ type: 'planner', event }, false).stream(state);
  }
  assert.deepEqual(ends.map(e => e.isError), expected.map(([status]) => status !== 'success'), 'engine verdict');
  assert.deepEqual(ends.map(e => e.result.details?.bashStatus), cases.map(([route, code]) =>
    route === 'script' ? undefined : route === 'stop' ? 'cancelled' :
      code === null ? 'timed_out' : code === 0 ? 'completed' : 'failed'), 'process evidence is not the filter verdict');
  const ids = ends.map(e => e.toolCallId);
  assert.equal(new Set(ids).size, cases.length, 'each reused dispatch ID gets its own display identity');
  const bodies = ends.map(e => e.result.content[0].text);
  const deliveries = entries.filter(e => e.type === 'custom_message' && e.customType.endsWith('-background-result'));
  const delivered = cases.filter(([route]) => ['steer', 'explicit', 'script'].includes(route));
  assert.equal(deliveries.length, delivered.length);
  assert.ok(deliveries.every(e => !e.display && e.details.toolCallId === 'same' && e.details.jobId && !e.details.piNJobResult),
    'notifications acknowledge delivery without becoming a second result store');
  const terminals = entries.filter(e => e.type === 'custom' && e.data?.piNJobResult);
  assert.equal(terminals.length, expected.filter(([, , background]) => background).length);
  assert.equal(new Set(terminals.map(e => e.data.jobId)).size, terminals.length);
  assert.doesNotMatch(JSON.stringify(terminals), /deep-private-/);
  assert.equal(terminals.at(-1).data.piNJobResult.result.details.backgroundStatus, 'completed');
  for (const [i, [, , filter, status, tokens]] of cases.entries()) {
    if (status === 'interrupted') assert.equal(bodies[i], 'Background command aborted');
    else if (filter === 'throw') {
      const { fullOutputPath } = deliveries[delivered.indexOf(cases[i])].details;
      const error = 'Could not process the background tool result.';
      assert.equal(bodies[i], error);
      assert.equal(readFileSync(fullOutputPath, 'utf8'), error, 'the log must not expose unreviewed output');
    } else assert.ok(bodies[i].includes('reviewed-' + tokens + 'x'.repeat(2400)));
  }
  for (const [i, entry] of deliveries.entries()) {
    if (delivered[i][0] === 'script') {
      assert.ok(entry.content.startsWith(`<background-result id="${entry.details.jobId}">\nreviewed-`));
      continue;
    }
    assert.ok(entry.content.startsWith(`<background-result id="${entry.details.jobId}">\n`));
    assert.doesNotMatch(entry.content, /Full output:/);
  }
  bodies[0] = 'final summary ' + 'z'.repeat(2600);
  let signature;
  function verify(label, items, checkBody = true) {
    const rows = groupCodeModeCalls(items).rows.filter(item => item.type === 'tool_call');
    assert.deepEqual(rows.map(r => r.toolCallId), ids, label);
    assert.deepEqual(rows.map(r => [r.status, r.exitCode, r.toolDelivery === 'background']), expected, label);
    assert.ok(rows.every((r, i) => r.toolBodyKind === (i === 0 && !label.startsWith('branch') ? 'message' : 'result')
      && Number.isFinite(r.durationMs)), label);
    const script = rows.find(item => item.toolName === 'codemode');
    const root = script.toolCallId;
    assert.deepEqual(script.codeModeChildren?.map(child => [child.toolCallId, child.parentToolCallId, child.status]),
      [[root + '/1', root, 'success'], [root + '/2', root, 'success'],
        [root + '/2/1', root + '/2', 'success'], [root + '/2/1/1', root + '/2/1', 'error']], label);
    for (const [i, item] of rows.entries()) {
      const card = renderToStaticMarkup(createElement(ToolCallCard, { item }));
      if (item === script) {
        assert.match(card, /tool-call-card codemode success/);
        assert.match(card, /tool-status warning/);
        assert.doesNotMatch(card, /tool-status error/);
      } else assert.ok(card.includes(`class="tool-status ${expected[i][0]}"`), label + ' rendered card ' + i);
    }
    const facts = rows.map(r => [r.isError, r.bashStatus, r.durationMs, r.truncated]);
    signature ??= facts;
    assert.deepEqual(facts, signature, label);
    if (checkBody) assert.deepEqual(rows.map(r => r.result), bodies, label);
  }
  verify('Planner', state.items);
  for (const [name, view] of Object.entries({ live, branch })) {
    verify(name, parse(view.raw));
    const shell = parse(view.shell);
    verify(name + ' shell', shell, false);
    const ranges = new Set(collectHydrationRanges(shell).map(String));
    assert.ok(shell.filter(item => item.resultOmitted).length >= 5, 'exercise omitted result bodies');
    const selected = view.hydrated.trim().split('\n').filter(line => ranges.has(String(JSON.parse(line).piNRawRange)));
    const expanded = applyHydratedCardPatches(shell, extractHydratedCardPatches(selected.join('\n'), shell));
    assert.ok(!expanded.some(item => item.resultOmitted), name);
    verify(name + ' hydrated', expanded);
  }
}

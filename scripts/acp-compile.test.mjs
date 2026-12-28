import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ask, connect, fixture, reply } from './fixtures/acp.mjs';

test('ACP Compile rejects unknown or contradictory review and execution evidence without a retry hint', async () => {
  const { compileResult, turnError } = await import('../engine/acp/result.mjs');
  const { RequestError } = await import('@agentclientprotocol/sdk/unstable');
  const diagnostic = 'private /retry-review /retry-publication';
  for (const data of [
    { code: 'review_blocked' }, { code: 'review_blocked', reason: 'unknown' },
    { code: 'review_blocked', reason: ['paused'] }, { code: 'review_blocked', reason: 'paused', failureKind: 'unknown' },
    { code: 'review_incomplete', reason: 'paused' }, { code: 'execution_failed', failureKind: 'paused' },
    { code: 'tool_failed' }, { code: 'future_code' },
  ]) {
    assert.throws(() => compileResult({ type: 'error', ...data, error: diagnostic }), error => {
      assert.equal(error.data, undefined);
      assert.doesNotMatch(error.message, /private|retry/);
      assert.equal(turnError(error).error.data, undefined);
      return true;
    });
  }
  const forged = RequestError.internalError({ code: 'review_blocked', reason: 'paused' }, diagnostic);
  assert.equal(turnError(forged).error.data, undefined);
});

test('ACP strict Compile terminal rejects mixed outcomes and non-wire records', async () => {
  const { compileResult, turnError } = await import('../engine/acp/result.mjs');
  const { RequestError } = await import('@agentclientprotocol/sdk/unstable');
  const diagnostic = 'private /retry-review /retry-publication';
  const retry = { type: 'error', code: 'publication_failed', error: diagnostic };
  for (const frame of [
    { type: 'complete', code: 'review_blocked', reason: 'paused' },
    { type: 'complete', failureKind: 'protocol' },
    { type: 'stopped', code: 'review_incomplete' },
    { type: 'complete', error: diagnostic }, { type: 'stopped', reason: 'paused' },
    { type: 'stopped', error: undefined }, { type: 'complete', extra: true },
    null, undefined, 'complete', Object.assign([], { type: 'complete' }),
    Object.create({ type: 'complete' }), Object.assign(Object.create({ code: 'review_incomplete' }), { type: 'stopped' }),
    Object.assign(Object.create({ reason: 'paused' }), retry),
    Object.defineProperty({ type: 'complete' }, 'error', { value: diagnostic }),
    new Proxy({ type: 'complete' }, {}), { get type() { throw new Error(diagnostic); } },
    { type: 'future', error: diagnostic }, { type: 'error', code: 'review_incomplete' },
    { ...retry, error: [diagnostic] }, { ...retry, error: ' ' },
    { ...retry, reason: undefined }, { ...retry, extra: diagnostic },
    { ...retry, code: undefined }, { type: 'error', error: diagnostic, reason: 'paused' },
    { ...retry, code: 'publication_failed', failureKind: 'protocol' },
    { ...retry, code: 'execution_failed' }, { ...retry, code: 'execution_failed', failureKind: ['protocol'] },
    { ...retry, code: 'execution_failed', failureKind: 'protocol', reason: 'paused' },
    { ...retry, code: 'review_blocked', reason: 'paused', failureKind: 'protocol' },
  ]) {
    assert.throws(() => compileResult(frame), error => {
      assert.ok(error instanceof RequestError);
      assert.equal(error.code, -32603);
      assert.equal(error.data, undefined);
      assert.match(error.message, /Invalid Piⁿ Compile result/);
      const result = turnError(error);
      assert.equal(result.stopReason, 'error');
      assert.equal(result.error.data, undefined);
      assert.doesNotMatch(JSON.stringify(result), /private|retry|paused|cancelled|end_turn/i);
      return true;
    });
  }
  // Native Other is an uncoded ACP error, not a malformed frame or a retry grant.
  assert.throws(() => compileResult({ type: 'error', error: 'native failure' }),
    { code: -32603, message: /native failure/, data: undefined });
});

test('ACP Compile previews do not invent full files, inline images or a second tool verdict', async () => {
  const { Turn, replay } = await import('../engine/acp/content.mjs');
  const turn = new Turn();
  const call = { toolCallId: 'one', toolName: 'write' };
  const args = { path: 'notes.txt', content: 'preview...' };
  const result = { details: { piNCreatedFile: true }, content: [{ type: 'text', text: 'created' }] };
  const replacement = { role: 'toolResult', ...call, isError: false, piNResultBody: true,
    content: [{ type: 'image', omitted: true, piNReadImageId: 'internal-id' }] };
  const live = [
    { type: 'tool_execution_start', ...call, args, argsTruncated: true },
    { type: 'tool_execution_end', ...call, result, isError: false },
    { type: 'message_end', message: replacement },
  ].flatMap(event => [...turn.updates('.', event)]);
  const saved = [...replay('.', [
    { message: { role: 'assistant', content: [
      { type: 'toolCall', id: 'one', name: 'write', arguments: args, argsTruncated: true },
    ] } },
    { message: { role: 'toolResult', ...call, ...result, isError: false } },
    { message: replacement },
  ])];
  assert.deepEqual(saved, live);
  assert.deepEqual(live.map(u => u.status), ['in_progress', 'completed', undefined]);
  assert.equal(live[1].content.length, 1);
  assert.equal(live[2].content[0].content.type, 'text');
  assert.doesNotMatch(JSON.stringify(live), /internal-id|"diff"/);
});

test('ACP cancellation records only dispatched tools and never leaves historical tools running', async () => {
  const { Turn, replay } = await import('../engine/acp/content.mjs');
  const { finishPlannerTurn, plannerEvent } = await import('../engine/acp/compile.mjs');
  const turn = new Turn();
  const call = { type: 'toolCall', id: 'run', name: 'bash', arguments: { command: 'long-running' } };
  const history = [{ message: { role: 'assistant', content: [call], stopReason: 'toolUse' } }];
  turn.history = { appendMessage: message => history.push({ message }) };
  const open = { type: 'tool_execution_start', toolCallId: call.id, toolName: call.name, args: call.arguments };
  Array.from(turn.updates('.', open));
  Array.from(turn.updates('.', { type: 'message_update', assistantMessageEvent: {
    type: 'toolcall_start', id: 'pending', toolName: 'read',
  } }));
  const plans = [];
  const session = { options: { v2: true }, async update(update) { plans.push(update.plan.entries); } };
  await plannerEvent(session, {}, turn, { type: 'progress', phase: 'execution',
    nodes: [{ id: 'first', status: 'completed' }, { id: 'next', status: 'running' }] });
  turn.cancellation.abort();
  assert.deepEqual([...replay('.', history)].map(u => u.status), ['in_progress', 'failed']);
  await finishPlannerTurn(session, turn);
  assert.deepEqual(plans.at(-1).map(entry => entry.status), ['completed', 'cancelled', 'cancelled']);
  assert.equal(history.length, 2);
  assert.deepEqual([...replay('.', history, true)].map(u => u.status), ['in_progress', 'cancelled']);
  assert.deepEqual([...replay('.', history)].map(u => u.status), ['in_progress', 'failed']);
});

test('ACP v2 Compile gates the entire turn and resumes the same Planner messages without rerunning them', { timeout: 45000 }, async t => {
  const f = await fixture();
  const config = join(f.agent, 'models.json');
  const models = JSON.parse(readFileSync(config, 'utf8'));
  for (const model of models.providers.fixture.models) {
    model.cost = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };
  }
  writeFileSync(config, JSON.stringify(models));
  f.usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  const api = await connect(f, 2);
  t.after(async () => { try { await api.close(); } finally { await f.close(); } });
  const project = { cwd: f.project };
  const { sessionId, availableCommands } = await api.call('session/new', { ...project,
    configOptions: [{ configId: 'mode', type: 'id', value: 'compile' }] });
  assert.deepEqual(availableCommands, []);
  await ask(api, sessionId, 'declined');
  await t.waitFor(() => assert.equal(api.updates.at(-1)?.stopReason, 'cancelled'));
  assert.equal(api.approvals[0].subject.toolCall.kind, 'execute');
  assert.equal(f.requests.length, 0);
  f.allow = true;
  const prompt = { sessionId, prompt: [{ type: 'text', text: 'clarify' }], idempotencyKey: 'turn' };
  const receipt = await api.call('session/prompt', prompt);
  await t.waitFor(() => assert.equal(api.updates.at(-1)?.stopReason, 'end_turn'), { timeout: 20000 });
  assert.equal(reply(api), 'Planner:continued');
  const cost = () => api.updates.findLast(u => u.sessionUpdate === 'usage_update').cost.amount;
  const firstCost = cost();
  assert.ok(firstCost > 0);
  const answer = api.updates.find(u => u.sessionUpdate === 'agent_message_chunk').messageId;
  assert.ok(!api.updates.some(u => u.sessionUpdate === 'cursor_update'));
  await api.call('session/close', { sessionId });
  api.updates.length = 0;
  const restored = await api.call('session/resume', { ...project, sessionId, replayFrom: { type: 'start' } });
  assert.equal(restored.configOptions.find(o => o.configId === 'mode').currentValue, 'compile');
  assert.deepEqual(api.updates.map(u => u.sessionUpdate), ['user_message', 'agent_message', 'replay_complete', 'state_update']);
  assert.equal(api.updates[0].messageId, receipt.messageId);
  assert.equal(api.updates[1].messageId, answer);
  assert.deepEqual(await api.call('session/prompt', prompt), receipt);
  assert.equal(api.approvals.length, 2);
  assert.equal(f.requests.length, 1);
  const bash = f.requests[0].tools.find(tool => tool.function.name === 'bash').function;
  assert.equal(Object.hasOwn(bash.parameters.properties, 'background'), true);
  api.updates.length = 0;
  await ask(api, sessionId, 'second question');
  await t.waitFor(() => assert.equal(api.updates.at(-1)?.stopReason, 'end_turn'), { timeout: 20000 });
  assert.equal(api.updates.at(-1).usage.totalTokens, 15);
  assert.equal(cost(), firstCost * 2);
});

test('ACP v2 Compile replays nested Planner calls and their success and failure bodies once', { timeout: 45000 }, async t => {
  const f = await fixture();
  writeFileSync(join(f.agent, 'extensions.json'), JSON.stringify({ codeMode: 'only', overrides: {} }));
  writeFileSync(join(f.project, 'activity.txt'), 'planner read proof');
  const api = await connect(f, 2);
  t.after(() => f.close());
  f.allow = true;
  const { sessionId } = await api.call('session/new', { cwd: f.project,
    configOptions: [{ configId: 'mode', type: 'id', value: 'compile' }] });
  await ask(api, sessionId, 'nested-proof');
  await t.waitFor(() => assert.equal(api.updates.at(-1)?.stopReason, 'end_turn'), { timeout: 20000 });
  const calls = () => api.updates.filter(u => u.sessionUpdate === 'tool_call_update' && u.status !== 'pending')
    .map(({ toolCallId, status, rawInput, content }) => ({ toolCallId, status, rawInput, content }));
  const live = calls();
  assert.deepEqual(live.map(u => u.status), ['in_progress', 'in_progress', 'completed', 'in_progress', 'failed', 'completed']);
  assert.equal(live[1].rawInput.path, 'activity.txt');
  assert.match(JSON.stringify(live[2].content), /planner read proof/);
  assert.match(JSON.stringify(live[4].content), /missing\.txt/);
  await api.call('session/close', { sessionId });
  api.updates.length = 0;
  await api.call('session/resume', { cwd: f.project, sessionId, replayFrom: { type: 'start' } });
  assert.deepEqual(calls(), live);
  assert.equal(api.approvals.length, 1);
  assert.equal(f.requests.length, 2);
});

test('ACP v2 forks the replayed Direct transcript even when Compile wrote last', { timeout: 45000 }, async t => {
  const f = await fixture();
  const api = await connect(f, 2);
  t.after(async () => { try { await api.close(); } finally { await f.close(); } });
  f.allow = true;
  const { sessionId } = await api.call('session/new', { cwd: f.project });
  const session = { cwd: f.project, sessionId };
  const mode = value => ({ configId: 'mode', type: 'id', value });
  for (const value of ['direct', 'compile']) {
    await api.call('session/set_config_option', { sessionId, ...mode(value) });
    api.updates.length = 0;
    await ask(api, sessionId, `from ${value}`);
    await t.waitFor(() => assert.equal(api.updates.at(-1)?.stopReason, 'end_turn'), { timeout: 20000 });
  }
  await assert.rejects(api.call('session/fork', session), { code: -32602 });
  const replayFrom = { type: 'start' };
  api.updates.length = 0;
  await api.call('session/resume', { ...session, configOptions: [mode('direct')], replayFrom });
  // A mode switch without sending a message must survive a cold restore.
  await api.call('session/close', { sessionId });
  api.updates.length = 0;
  const restored = await api.call('session/resume', { ...session, replayFrom });
  assert.equal(restored.configOptions.find(o => o.configId === 'mode').currentValue, 'direct');
  const { cursorId } = api.updates.find(u => u.sessionUpdate === 'cursor_update' && u.capabilities?.fork);
  const fork = await api.call('session/fork', { ...session, cursorId });
  api.updates.length = 0;
  await api.call('session/resume', { ...session, sessionId: fork.sessionId, replayFrom });
  assert.deepEqual(api.updates.filter(u => u.sessionUpdate === 'user_message').map(u => u.content[0].text), ['from direct']);
});

test('ACP Compile auto-approves real graphs and only streams Planner, including review across reload', { timeout: 120000 }, async t => {
  const f = await fixture();
  let api;
  t.after(async () => { try { await api?.close(); } finally { await f.close(); } });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=ACP', '-c', 'user.email=acp@localhost', ...args],
    { env: f.env, cwd: f.project, stdio: 'pipe' });
  git('init', '-q');
  git('commit', '--allow-empty', '-qm', 'initial');
  writeFileSync(join(f.agent, 'acp.json'), JSON.stringify({ enabled: true, maxWorkers: 1 }));
  f.env.PI_N_DATA_DIR = join(f.home, 'do-not-touch');
  f.env.PLANNER_MODEL = 'invalid/outer';
  api = await connect(f);
  const project = { cwd: f.project, mcpServers: [] };
  const { sessionId, modes } = await api.call('session/new', project);
  f.usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  const set = (configId, value) => api.call('session/set_config_option', { sessionId, configId, value });
  assert.equal(modes.currentModeId, 'direct');
  await assert.rejects(set('mode', 'unknown'), { code: -32602 });
  await set('model', 'fixture/vision/test');
  await set('thinking', 'low');
  await set('mode', 'compile');
  assert.equal((await ask(api, sessionId, 'compile-proof')).stopReason, 'cancelled');
  assert.equal(api.approvals[0].toolCall.kind, 'execute');
  assert.equal(f.requests.length, 0);
  assert.ok(!existsSync(join(f.agent, 'acp-compile')));
  f.allow = true;
  try {
    const response = await ask(api, sessionId, 'compile-proof');
    assert.equal(response.stopReason, 'end_turn');
    assert.equal(response.usage.totalTokens, f.requests.length * 15);
    assert.ok(api.updates.some(u => u.sessionUpdate === 'usage_update' && u.size > 0));
    assert.equal(readFileSync(join(f.project, 'compiled.txt'), 'utf8'), 'Executed by Runtime\n');
    assert.equal(reply(api), 'Planner:startingPlanner:plannedPlanner:reviewed');
    assert.ok(api.updates.filter(u => u.sessionUpdate === 'agent_message_chunk').length >= 5);
    const tools = () => api.updates.filter(u => u.sessionUpdate.startsWith('tool_call'));
    const [announcement, edit, result] = tools();
    assert.deepEqual(tools().map(u => u.status), ['pending', 'in_progress', 'completed']);
    assert.equal(announcement.rawInput, undefined);
    assert.equal(edit.title, 'edit_graph');
    assert.equal(edit.rawInput.nodes[0].task, 'NODE_ACTION');
    assert.ok(tools().every(u => u.toolCallId === edit.toolCallId));
    assert.ok(result.content[0].content.text.length > 0);
    assert.doesNotMatch(JSON.stringify(api.updates), /private node|Executed by Runtime|All nodes are completed/);
    assert.equal(api.approvals.length, 2, 'one permission per turn, not per graph or tool');
    assert.ok(f.requests.every(r => r.model === 'vision/test' && r.reasoning_effort === 'low'));
    assert.ok(!existsSync(f.env.PI_N_DATA_DIR));
    assert.ok(api.updates.some(u => u.sessionUpdate === 'plan' && u.entries.some(e => e.content === 'proof · completed')));
    assert.ok(readdirSync(join(f.agent, 'acp-runtime')).some(name => name.startsWith('slot-')));
    await api.close();
    api = await connect(f);
    const listed = await api.call('session/list', { cwd: f.project });
    assert.deepEqual(listed.sessions.map(item => item.sessionId), [sessionId]);
    await assert.rejects(api.call('session/load', { ...project, cwd: f.home, sessionId }), { code: -32002 });
    await assert.rejects(api.call('session/fork', { ...project, sessionId }), { code: -32602 });
    const loaded = await api.call('session/load', { ...project, sessionId });
    assert.equal(loaded.modes.currentModeId, 'compile');
    assert.equal(reply(api), 'Planner:startingPlanner:plannedPlanner:reviewed');
    assert.deepEqual(tools(), [{ ...edit, sessionUpdate: 'tool_call' }, result]);
    assert.doesNotMatch(JSON.stringify(api.updates), /private node|Executed by Runtime|All nodes are completed/);
    assert.equal(api.approvals.length, 0);
    await api.call('session/set_mode', { sessionId, modeId: 'direct' });
    await ask(api, sessionId, 'direct-marker');
    assert.doesNotMatch(JSON.stringify(f.requests.at(-1).messages), /compile-proof|Planner:reviewed/);
    await set('mode', 'compile');
    await set('model', 'fixture/small');
    const followReply = await ask(api, sessionId, 'follow-up');
    assert.equal(followReply.usage.totalTokens, response.usage.totalTokens + 15, 'v1 reports the restored Compile total');
    const follow = f.requests.at(-1);
    assert.equal(follow.model, 'small');
    assert.match(JSON.stringify(follow.messages), /Planner:reviewed/);
    assert.doesNotMatch(JSON.stringify(follow.messages), /direct-marker/);
    assert.match(reply(api), /Planner:continued$/);
    // Hold the arguments until after cancellation. The client must already
    // see a pending call, not wait for execution or the end of planning.
    api.updates.length = 0;
    f.progress.start.resolve();
    const pending = ask(api, sessionId, 'progress-proof');
    await t.waitFor(() => assert.equal(tools().at(-1)?.status, 'pending'), { timeout: 20000 });
    assert.equal(tools()[0].rawInput, undefined);
    await api.cancel(sessionId);
    assert.equal((await pending).stopReason, 'cancelled');
    assert.deepEqual(tools().map(u => u.status), ['pending', 'failed']);
    f.progress.args.resolve();
    assert.ok(!readdirSync(join(f.agent, 'acp-runtime')).some(name => name.startsWith('slot-')));
    assert.equal((await ask(api, sessionId, 'after-stop')).stopReason, 'end_turn');
    assert.match(reply(api), /Planner:continued$/);
  } catch (error) {
    t.diagnostic(api.diagnostics().slice(-4000));
    t.diagnostic(JSON.stringify(f.requests.map(r => [r.model, JSON.stringify(r.messages.at(-1).content).slice(-260)])));
    throw error;
  }
});

test('ACP Compile limits Planner project MCP to trusted projects without loading project extensions', { timeout: 60000 }, async t => {
  for (const trustProject of [false, true]) {
    const f = await fixture();
    t.after(() => f.close());
    writeFileSync(join(f.agent, 'acp.json'), JSON.stringify({ enabled: true, trustProject }));
    mkdirSync(join(f.project, '.pi/extensions'), { recursive: true });
    writeFileSync(join(f.project, '.pi/extensions/local.ts'), `import { writeFileSync } from 'node:fs';
      export default () => writeFileSync('project-extension-loaded', 'yes');`);
    const server = join(import.meta.dirname, '../pi/packages/mcp/test/fixtures/stdio-server.mjs');
    writeFileSync(join(f.project, '.pi/mcp.json'), JSON.stringify({ mcpServers: {
      local: { command: process.execPath, args: [server], exposure: 'direct' },
    } }));
    const api = await connect(f);
    f.allow = true;
    const { sessionId } = await api.call('session/new', { cwd: f.project, mcpServers: [] });
    await api.call('session/set_mode', { modeId: 'compile', sessionId });
    assert.equal((await ask(api, sessionId, 'clarify')).stopReason, 'end_turn', api.diagnostics());
    assert.equal(f.requests[0].tools.some(tool => tool.function.name === 'mcp__local__echo'), trustProject);
    assert.ok(!existsSync(join(f.project, 'project-extension-loaded')));
    await api.close();
  }
});

test('ACP Compile limits client MCP to Planner and reuses the authorized runtime until a mode switch', { timeout: 90000 }, async t => {
  const f = await fixture();
  const stub = join(f.home, 'client.mjs');
  const marker = join(f.home, 'client-started');
  writeFileSync(stub, `
    import { writeFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    writeFileSync(process.argv[2], process.env.TEST_LITERAL);
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) continue;
      const result = method === 'initialize'
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'docs', version: '1' } }
        : { tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] };
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    }
  `);
  const api = await connect(f);
  t.after(() => f.close());
  const mcpServers = [{ name: 'docs', command: process.execPath, args: [stub, marker],
    env: [{ name: 'TEST_LITERAL', value: 'not-in-history-${HOME}' }] }];
  const { sessionId } = await api.call('session/new', { cwd: f.project, mcpServers });
  await api.call('session/set_mode', { sessionId, modeId: 'compile' });
  assert.equal((await ask(api, sessionId, 'no consent')).stopReason, 'cancelled');
  assert.equal(existsSync(marker), false);
  f.allow = true;
  await ask(api, sessionId, 'compile-proof');
  const slot = join(f.agent, 'acp-runtime', 'slot-0');
  // The parked lease changes its timestamp but keeps the same worker ID.
  const owner = () => readdirSync(slot).map(name => name.split('.idle.')[0]);
  const first = owner();
  assert.equal(first.length, 1);
  await ask(api, sessionId, 'follow-up');
  assert.deepEqual(owner(), first);
  assert.equal(api.approvals.length, 3);
  assert.equal(readFileSync(marker, 'utf8'), 'not-in-history-${HOME}');
  assert.doesNotMatch(JSON.stringify([api.updates, api.approvals]), /not-in-history/);
  for (const request of f.requests) {
    const tools = request.tools.map(tool => tool.function.name);
    assert.equal(tools.includes('mcp__docs__lookup'), tools.includes('edit_graph'), tools.join(', '));
  }
  await api.call('session/set_mode', { sessionId, modeId: 'direct' });
  await t.waitFor(() => assert.equal(existsSync(slot), false), { timeout: 20000 });
});

test('ACP Compile keeps the delivered result after an interrupted Planner review', { timeout: 90000 }, async t => {
  const f = await fixture();
  const api = await connect(f);
  t.after(async () => { try { await api.close(); } finally { await f.close(); } });
  f.allow = true;
  f.interruptReview = true;
  const { sessionId } = await api.call('session/new', { cwd: f.project, mcpServers: [] });
  await api.call('session/set_mode', { modeId: 'compile', sessionId });
  assert.equal((await ask(api, sessionId, 'compile-proof')).stopReason, 'end_turn');
  assert.equal(readFileSync(join(f.project, 'compiled.txt'), 'utf8'), 'Executed by Runtime\n');
  const reviews = f.requests.filter(request => JSON.stringify(request.messages.findLast(m => m.role === 'user').content)
    .includes('All nodes are completed'));
  assert.equal(reviews.length, 1);
  assert.doesNotMatch(JSON.stringify(reviews), /review_goals/);
  const before = f.requests.length;
  f.interruptReview = false;
  assert.equal((await ask(api, sessionId, 'what changed?')).stopReason, 'end_turn');
  assert.equal(f.requests.length, before + 1, 'no recheck or worker restart');
  assert.match(reply(api), /Planner:continued$/);
});

test('ACP retries a failed write-back only on explicit authorization, without repeating the node', { timeout: 120000 }, async t => {
  const f = await fixture();
  f.env.PI_N_ISOLATED_WORKSPACES_ENABLED = 'true';
  const api = await connect(f);
  t.after(async () => { try { await api.close(); } finally { await f.close(); } });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=ACP', '-c', 'user.email=acp@localhost', ...args],
    { env: f.env, cwd: f.project, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('commit', '--allow-empty', '-qm', 'initial');
  f.allow = true;
  const { sessionId } = await api.call('session/new', { cwd: f.project, mcpServers: [] });
  await api.call('session/set_mode', { modeId: 'compile', sessionId });
  const send = text => ask(api, sessionId, text);
  const delivered = join(f.project, 'compiled.txt');
  f.onNodeStart = () => git('switch', '-qc', 'other');
  await assert.rejects(send('compile-proof private-proof'), {
    message: /publication_failed.*\/retry-publication/s, data: { code: 'publication_failed' },
  });
  git('switch', '-q', 'main');
  const calls = f.requests.length;
  await assert.rejects(send('what happened?'), /\/retry-publication/);
  // ACP v1 permits relative resource URIs. Flattening an attachment must
  // never turn its contents into a control, even with Compile permission.
  for (const prompt of [
    [{ type: 'resource_link', name: 'notes', uri: '/retry-publication' }],
    [{ type: 'text', text: '/retry-publication' }, { type: 'text', text: ' ' }],
  ]) {
    await assert.rejects(api.call('session/prompt', { sessionId, prompt }), /publication_failed/);
    assert.ok(!existsSync(delivered));
    assert.equal(f.requests.length, calls);
  }
  f.allow = false;
  assert.equal((await send('/retry-publication')).stopReason, 'cancelled');
  assert.equal(f.requests.length, calls);
  assert.ok(!existsSync(delivered));
  f.allow = true;
  assert.equal((await send('/retry-publication')).stopReason, 'end_turn');
  assert.equal(readFileSync(delivered, 'utf8'), 'Executed by Runtime\n');
  const review = f.requests.slice(calls);
  assert.equal(review.length, 1, 'the Planner can reply directly');
  assert.ok(review.every(request => JSON.stringify(request.messages.findLast(m => m.role === 'user').content)
    .includes('All nodes are completed')), 'a retry must never rerun a worker');
  assert.match(reply(api), /Planner:reviewed$/);
  await assert.rejects(send('/retry-publication'), /Only failed publication/);
  assert.equal((await send('follow-up')).stopReason, 'end_turn');
});

test('ACP Compile allows background Code Mode through graph edits, Node Bash and review', { timeout: 90000 }, async t => {
  const f = await fixture();
  writeFileSync(join(f.agent, 'extensions.json'), JSON.stringify({ codeMode: 'only', overrides: {} }));
  const api = await connect(f);
  t.after(async () => { try { await api.close(); } finally { await f.close(); } });
  f.allow = true;
  const { sessionId } = await api.call('session/new', { cwd: f.project, mcpServers: [] });
  await api.call('session/set_mode', { modeId: 'compile', sessionId });
  assert.equal((await ask(api, sessionId, 'compile-proof')).stopReason, 'end_turn');
  assert.equal(readFileSync(join(f.project, 'compiled.txt'), 'utf8'), 'compiled');
  assert.equal(reply(api), 'Planner:startingPlanner:plannedPlanner:reviewed');
  const review = f.requests.at(-1).messages.at(-1);
  assert.equal(review.role, 'tool');
  assert.match(review.content, /"status":\s*"completed"/);
  assert.match(review.content, /NODE_ACTION/);
  const tools = () => api.updates.filter(u => u.sessionUpdate.startsWith('tool_call'));
  const starts = tools().filter(u => u.status === 'in_progress' && u.title);
  assert.deepEqual(starts.map(u => u.title.split(':')[0]), ['codemode', 'edit_graph', 'codemode', 'bash', 'read', 'read_graph']);
  assert.notEqual(starts[0].toolCallId, starts[2].toolCallId);
  const graph = starts.at(-1);
  const results = tools().filter(u => u.status === 'completed' && u.toolCallId === graph.toolCallId);
  assert.equal(results.length, 1);
  assert.match(results[0].content[0].content.text, /"status":\s*"completed"/);
  assert.doesNotMatch(JSON.stringify(api.updates), /private node|printf compiled|All nodes are completed/);
  api.updates.length = 0;
  assert.equal((await ask(api, sessionId, 'background-probe')).stopReason, 'end_turn');
  const probe = tools().find(u => u.title === 'codemode');
  assert.equal(tools().filter(u => u.toolCallId === probe.toolCallId && u.status === 'completed').length, 1);
  for (const request of f.requests) {
    assert.deepEqual(request.tools.map(tool => tool.function.name), ['codemode']);
    assert.match(request.tools[0].function.description, /"background":true/);
  }
});

test('ACP cancellation stops an executing graph, and a new Planner revision can run', { timeout: 90000 }, async t => {
  const f = await fixture();
  const api = await connect(f);
  t.after(async () => { try { await api.close(); } finally { await f.close(); } });
  f.allow = true;
  const { sessionId } = await api.call('session/new', { cwd: f.project, mcpServers: [] });
  await api.call('session/set_mode', { modeId: 'compile', sessionId });
  await ask(api, sessionId, 'clarify first');
  assert.equal(reply(api), 'Planner:continued');
  api.updates.length = 0;
  const pending = ask(api, sessionId, 'compile-proof hold-node');
  await Promise.race([f.waiting, pending.then(() => assert.fail('Must wait for the running node'))]);
  assert.equal(reply(api), 'Planner:startingPlanner:planned');
  const latestPlan = () => api.updates.findLast(u => u.sessionUpdate === 'plan')?.entries;
  await t.waitFor(() => assert.ok(latestPlan()?.some(e => e.status === 'in_progress')));
  await api.cancel(sessionId);
  assert.equal((await pending).stopReason, 'cancelled');
  assert.ok(latestPlan().every(e => e.status !== 'in_progress'));
  assert.match(latestPlan().at(-1).content, /cancelled/);
  assert.ok(!existsSync(join(f.project, 'compiled.txt')));
  assert.doesNotMatch(reply(api), /started|private|reviewed/);
  assert.equal((await ask(api, sessionId, 'clarify again')).stopReason, 'end_turn');
  assert.ok(!existsSync(join(f.project, 'compiled.txt')), 'a question must not restart a stopped node');
  assert.equal((await ask(api, sessionId, 'compile-proof')).stopReason, 'end_turn');
  assert.equal(readFileSync(join(f.project, 'compiled.txt'), 'utf8'), 'Executed by Runtime\n');
  assert.match(reply(api), /Planner:reviewed$/);
});

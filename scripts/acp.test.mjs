import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ask, connect, fixture, launcher, reply, waitForTurn } from './fixtures/acp.mjs';

test('ACP and A2A fixture cleanup removes unreadable Linux sandbox masks', { skip: process.platform === 'win32' }, async () => {
  const f = await fixture();
  const masks = join(f.home, '.cache/pi-n/workspaces/.pi-n-workspaces/pi-n-native-engine-test/.pi-n-masks-test');
  try {
    // An exception leaves a mount point inside an execute-only mask.
    mkdirSync(join(masks, '1/allowed'), { recursive: true });
    mkdirSync(join(masks, '0'), { mode: 0o000 });
    chmodSync(join(masks, '1'), 0o111);
  } finally {
    await f.close();
  }
  assert.ok(!existsSync(f.home));
});

test('macOS ACP finds Direct history using the client’s Unicode cwd spelling', { skip: process.platform !== 'darwin', timeout: 30000 }, async t => {
  const f = await fixture();
  t.after(() => f.close());
  const project = join(f.project, 'Café');
  mkdirSync(project);
  const cwd = project.normalize('NFD');
  const api = await connect(f);
  const { sessionId } = await api.call('session/new', { cwd, mcpServers: [] });
  assert.equal((await ask(api, sessionId, 'hello')).stopReason, 'end_turn');
  await api.call('session/close', { sessionId });

  const { sessions } = await api.call('session/list', { cwd });
  assert.deepEqual(sessions.map(item => item.sessionId), [sessionId]);
  await api.call('session/load', { cwd, sessionId, mcpServers: [] });
  await assert.rejects(api.call('session/load', { cwd: f.project, sessionId, mcpServers: [] }), { code: -32002 });
});

test('ACP metadata, replay and forks leave the original unterminated transcript untouched', { timeout: 30000 }, async t => {
  const f = await fixture();
  let api = await connect(f, 2);
  t.after(async () => { try { await api.close(); } finally { await f.close(); } });
  const sessionId = 'd66d9163-01e0-4989-8146-b74d041afd7c';
  const request = { cwd: f.project, sessionId };
  const dir = join(f.agent, 'acp-sessions');
  const file = join(dir, 'history.jsonl');
  const header = { type: 'session', version: 3, piNFormat: 1, id: sessionId, cwd: f.project };
  const message = (id, parentId) => ({ type: 'message', id, parentId, message: { role: 'user', content: id, timestamp: 1 } });
  const entries = [
    header, message('start', null), message('abandoned', 'start'),
    { type: 'model_change', id: 'model', parentId: 'start', provider: 'fixture', modelId: 'vision/test' },
    { type: 'thinking_level_change', id: 'level', parentId: 'model', thinkingLevel: 'low' },
    { type: 'compaction', id: 'cut', parentId: 'level', firstKeptEntryId: 'level', summary: 'summary' },
    message('end', 'cut'),
  ];
  const source = entries.map(row => JSON.stringify(row)).join('\n');
  writeFileSync(file, source);
  const unchanged = () => assert.equal(readFileSync(file, 'utf8'), source);
  const { configOptions } = await api.call('session/options', request);
  assert.equal(configOptions.find(o => o.configId === 'model').currentValue, 'fixture/vision/test');
  assert.equal(configOptions.find(o => o.configId === 'thinking').currentValue, 'low');
  unchanged();
  const resume = { ...request, replayFrom: { type: 'start' } };
  for (let pass = 0; pass < 2; pass++) {
    api.updates.length = 0;
    await api.call('session/resume', resume);
    assert.deepEqual(api.updates.filter(u => u.sessionUpdate === 'user_message').map(u => u.messageId), ['start', 'end']);
    unchanged();
  }
  const fork = await api.call('session/fork', request);
  assert.notEqual(fork.sessionId, sessionId);
  assert.equal(readdirSync(dir).length, 2);
  unchanged();
  await api.close();
  api = await connect(f, 1);
  await api.call('session/load', { ...request, mcpServers: [] });
  assert.deepEqual(api.updates.filter(u => u.sessionUpdate === 'user_message_chunk').map(u => u.content.text), ['start', 'end']);
  unchanged();
  assert.equal(f.requests.length, 0);
});

for (const version of [1, 2]) test(`ACP v${version} validates session instructions, roots and MCP before opening`, async t => {
  const f = await fixture();
  t.after(() => f.close());
  writeFileSync(join(f.agent, 'model-visibility.json'), JSON.stringify({ hiddenModels: ['fixture/vision/test'] }));
  const api = await connect(f, version);
  const project = { cwd: f.project, mcpServers: [] };
  const stdio = { ...(version === 2 && { type: 'stdio' }), name: 'docs', command: process.execPath, args: [], env: [] };
  const http = { type: 'http', name: 'search', url: 'https://example.test/mcp', headers: [] };
  for (const options of [
    { systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'required instructions' }] } },
    { additionalDirectories: [f.home] },
    { mcpServers: [{ ...stdio, command: 'relative' }] },
    { mcpServers: [{ ...stdio, name: 'not a server name' }] },
    { mcpServers: [{ ...http, url: 'file:///not-http' }] },
    { mcpServers: [{ ...http, type: 'sse' }] },
    { mcpServers: [stdio, { ...http, name: stdio.name }] },
  ]) {
    await assert.rejects(api.call('session/new', { ...project, ...options }), { code: -32602 });
  }
  await assert.rejects(api.call('session/list', { cwd: '' }), { code: -32602 });
  assert.deepEqual(api.updates, []);
  const { sessionId, configOptions } = await api.call('session/new', { ...project, mcpServers: [stdio, http] });
  assert.ok(!configOptions.some(o => o.category === 'thought_level'));
  await assert.rejects(api.call('session/set_config_option', {
    sessionId, configId: 'thinking', value: 'off', ...(version === 2 && { type: 'id' }),
  }), { code: -32602 });
  await api.call('session/close', { sessionId });
  assert.deepEqual((await api.call('session/list', {})).sessions, []);
});

test('ACP v2 withdraws the Direct fork cursor on a mode switch before the next prompt', { timeout: 30000 }, async t => {
  const f = await fixture();
  t.after(() => f.close());
  const api = await connect(f, 2);
  const { sessionId } = await api.call('session/new', { cwd: f.project });
  const session = { cwd: f.project, sessionId };
  const mode = value => ({ configId: 'mode', type: 'id', value });
  await waitForTurn(t, api, await ask(api, sessionId, 'hello'));
  const cursor = () => api.updates.findLast(u => u.sessionUpdate === 'cursor_update');
  const { cursorId } = cursor();
  assert.ok(cursor().capabilities.fork);
  await api.call('session/set_config_option', { sessionId, ...mode('compile') });
  assert.equal(cursor().cursorId, cursorId);
  assert.equal(cursor().capabilities, null);
  await api.call('session/resume', { ...session, configOptions: [mode('direct')], replayFrom: { type: 'start' } });
  assert.notEqual(cursor().cursorId, cursorId);
  assert.ok(cursor().capabilities.fork);
  await assert.rejects(api.call('session/fork', { ...session, cursorId }), { code: -32602 });
  await api.call('session/resume', { ...session, configOptions: [mode('compile')] });
  assert.equal(cursor().capabilities, null);
});

test('ACP v2 discovers options, approves a tool, replays stable IDs and deduplicates retries across restarts', { timeout: 30000 }, async t => {
  const f = await fixture();
  let api = await connect(f, 2);
  t.after(async () => { try { await api.close(); } finally { await f.close(); } });
  const project = { cwd: f.project };
  assert.ok(api.hello.capabilities.session.mcp.http);
  assert.ok(api.hello.authMethods.some(m => m.type === 'terminal' && m.methodId === 'openai'));
  const options = await api.call('session/options', project);
  assert.ok(options.availableCommands.some(c => c.type === 'command' && c.name === 'goal'));
  assert.ok(options.configOptions.some(o => o.configId === 'model'));
  const model = { configId: 'model', type: 'id', value: 'fixture/vision/test' };
  await assert.rejects(api.call('session/new', { ...project, configOptions: [model, model] }), { code: -32602 });
  await assert.rejects(api.call('session/new', { ...project, mcpServers: [{ type: 'stdio', name: 'test', command: 'relative' }] }), { code: -32602 });
  const { sessionId, configOptions } = await api.call('session/new', { ...project, configOptions: [model] });
  assert.equal(configOptions.find(o => o.configId === 'model').currentValue, model.value);
  await api.call('session/set_config_option', { sessionId, configId: 'thinking', type: 'id', value: 'low' });
  assert.deepEqual(api.updates, []);
  assert.deepEqual(readdirSync(join(f.agent, 'acp-sessions')), []);
  f.setUsage(10, 5);
  const params = { sessionId, idempotencyKey: 'opaque secret', prompt: [{ type: 'text', text: 'write-proof' }] };
  await assert.rejects(api.call('session/prompt', { ...params, idempotencyKey: '' }), { code: -32602 });
  await assert.rejects(api.call('session/prompt', { ...params, prompt: [{ type: '_unsupported' }] }), { code: -32602 });
  f.allow = true;
  const receipt = await api.call('session/prompt', params);
  assert.deepEqual(await api.call('session/prompt', params), receipt);
  const written = await waitForTurn(t, api, receipt);
  assert.equal(api.updates[0].state, 'running');
  assert.equal(api.updates.find(u => u.sessionUpdate === 'user_message').messageId, receipt.messageId);
  assert.equal(reply(api), 'Piⁿ:written');
  assert.equal(written.usage.totalTokens, 30, 'both provider calls belong to the writing turn');
  const answer = api.updates.find(u => u.sessionUpdate === 'agent_message_chunk').messageId;
  assert.equal(f.requests[0].reasoning_effort, 'low');
  const calls = api.updates.filter(u => u.sessionUpdate === 'tool_call_update');
  assert.deepEqual(calls.map(u => u.status), ['pending', 'in_progress', 'completed']);
  assert.equal(api.approvals[0].subject.type, 'tool_call');
  assert.equal(api.approvals[0].subject.toolCall.toolCallId, calls[0].toolCallId);
  assert.equal(calls.at(-1).content.find(c => c.type === 'diff').changes[0].path, join(f.project, 'proof.txt'));
  assert.doesNotMatch(JSON.stringify([api.updates, f.requests]), /opaque secret/);
  await api.close();
  api = await connect(f, 2);
  assert.equal((await api.call('session/list', project)).sessions[0].sessionId, sessionId);
  const resume = { ...project, sessionId };
  await assert.rejects(api.call('session/resume', { ...resume, replayFrom: { type: '_future' } }), { code: -32602 });
  await api.call('session/resume', resume);
  assert.deepEqual(api.updates.map(u => u.state), ['idle']);
  await api.call('session/resume', { ...resume, replayFrom: { type: 'start' } });
  assert.deepEqual(api.updates.slice(-2).map(u => u.sessionUpdate), ['replay_complete', 'state_update']);
  assert.equal(api.updates.find(u => u.sessionUpdate === 'user_message').messageId, receipt.messageId);
  assert.equal(api.updates.find(u => u.sessionUpdate === 'agent_message').messageId, answer);
  assert.deepEqual(await api.call('session/prompt', params), receipt);
  assert.equal(api.approvals.length, 0);
  assert.equal(f.requests.length, 2);
  const cursor = api.updates.find(u => u.sessionUpdate === 'cursor_update');
  const fork = await api.call('session/fork', { ...resume, cursorId: cursor.cursorId });
  assert.notEqual(fork.sessionId, sessionId);
  f.setUsage(24, 3);
  const next = await api.call('session/prompt', { ...params, sessionId: fork.sessionId, prompt: [{ type: 'text', text: 'remember-proof' }] });
  assert.notEqual(next.messageId, receipt.messageId);
  const remembered = await waitForTurn(t, api, next);
  assert.equal(reply(api), 'Piⁿ:remembered');
  assert.equal(remembered.sessionId, fork.sessionId);
  assert.equal(remembered.usage.totalTokens, 27, 'forked history is not foreground usage');
});

test('ACP v2 acknowledges before completion, queues in order and cancels held prompts and approvals', { timeout: 30000 }, async t => {
  const f = await fixture();
  const api = await connect(f, 2);
  t.after(async () => { try { await api.close(); } finally { await f.close(); } });
  const { sessionId } = await api.call('session/new', { cwd: f.project });
  const send = (text, idempotencyKey) => api.call('session/prompt', { sessionId, idempotencyKey, prompt: [{ type: 'text', text }] });
  const first = await send('hold-open', 'first');
  await f.waiting;
  assert.ok(first.messageId);
  const pending = ['held', 'held'].map(key => assert.rejects(send('must-not-run', key), { code: -32800 }));
  await api.cancel(sessionId);
  f.permission = Promise.withResolvers();
  f.decision = Promise.withResolvers();
  f.allow = true;
  await send('write-proof', 'held');
  await Promise.all(pending);
  await f.permission.promise;
  const stops = () => api.updates.filter(u => u.state === 'idle').map(u => u.stopReason);
  assert.deepEqual(stops(), ['cancelled']);
  await t.waitFor(() => assert.equal(api.updates.at(-1).state, 'requires_action'));
  await api.cancel(sessionId);
  await t.waitFor(() => assert.equal(stops().length, 2), { timeout: 5000 });
  f.decision.resolve();
  assert.ok(!existsSync(join(f.project, 'proof.txt')));
  const receipts = await Promise.all([send('one'), send('two', 'two'), send('two', 'two'), send('three')]);
  assert.deepEqual(receipts[1], receipts[2]);
  await t.waitFor(() => assert.equal(stops().length, 5), { timeout: 10000 });
  assert.deepEqual(stops(), ['cancelled', 'cancelled', 'end_turn', 'end_turn', 'end_turn']);
  assert.deepEqual(api.updates.filter(u => u.sessionUpdate === 'user_message').map(u => u.content[0].text),
    ['hold-open', 'write-proof', 'one', 'two', 'three']);
  api.updates.length = 0;
  f.progress.start.resolve();
  await send('progress-proof');
  await t.waitFor(() => assert.ok(api.updates.some(u => u.status === 'pending')), { timeout: 5000 });
  const held = assert.rejects(send('closed'), { code: -32800 });
  const close = async () => {
    await api.call('session/close', { sessionId });
    assert.deepEqual(stops(), ['cancelled']);
    assert.equal(api.updates.at(-1).state, 'idle');
  };
  await Promise.all([close(), close()]);
  const calls = api.updates.filter(u => u.sessionUpdate === 'tool_call_update');
  assert.deepEqual(calls.map(u => [u.toolCallId, u.status]), [[calls[0].toolCallId, 'pending'], [calls[0].toolCallId, 'cancelled']]);
  await held;
  await api.call('session/close', { sessionId });
  await assert.rejects(send('closed'), { code: -32002 });
  assert.deepEqual(stops(), ['cancelled']);
});

test('ACP v2 cancels a held request and its retries without stopping unrelated work', { timeout: 30000 }, async t => {
  const f = await fixture();
  t.after(() => f.close());
  const api = await connect(f, 2);
  const { sessionId } = await api.call('session/new', { cwd: f.project });
  f.permission = Promise.withResolvers();
  f.decision = Promise.withResolvers();
  await ask(api, sessionId, 'write-proof');
  await f.permission.promise;
  const controller = new AbortController();
  const send = cancellationSignal => api.call('session/prompt', {
    sessionId, idempotencyKey: 'held', prompt: [{ type: 'text', text: 'withdraw' }],
  }, { cancellationSignal });
  const pending = Promise.allSettled([send(), send(controller.signal)]);
  const other = ask(api, sessionId, 'unrelated');
  controller.abort();
  // Neither request should have to wait for the foreground approval.
  assert.deepEqual((await pending).map(r => r.reason?.code), [-32800, -32800]);
  f.decision.resolve();
  assert.ok((await other).messageId);
  assert.ok((await send()).messageId, 'the withdrawn key can be reused');
  await t.waitFor(() => assert.equal(api.updates.filter(u => u.state === 'idle').length, 3), { timeout: 10000 });
  assert.deepEqual(api.updates.filter(u => u.sessionUpdate === 'user_message').map(u => u.content[0].text),
    ['write-proof', 'unrelated', 'withdraw']);
  assert.ok(api.updates.filter(u => u.state === 'idle').every(u => u.stopReason === 'end_turn'));
});

test('a crashed writer is reclaimed exactly once and never counts against worker capacity', async t => {
  const { claimWriter, claimWorker } = await import('../engine/headless/lease.mjs');
  const f = await fixture();
  t.after(() => f.close());
  const directory = join(f.home, 'owners');
  mkdirSync(directory);
  const moduleUrl = new URL('../engine/headless/lease.mjs', import.meta.url).href;
  const crashed = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { claimWriter } from ${JSON.stringify(moduleUrl)};
    await claimWriter(${JSON.stringify(directory)}, 'same', () => new Error('busy'));
    // Simulate adapter death before session/close without leaving a child.
    process.exit(0);
  `], { encoding: 'utf8', timeout: 10000 });
  assert.equal(crashed.status, 0, crashed.stderr);
  const claim = () => claimWriter(directory, 'same', () => new Error('already owned'));
  const contenders = await Promise.allSettled([claim(), claim()]);
  assert.equal(contenders.filter(item => item.status === 'fulfilled').length, 1);
  assert.match(contenders.find(item => item.status === 'rejected').reason.message, /already owned/);
  const writer = contenders.find(item => item.status === 'fulfilled').value;
  assert.equal(writer.park, undefined);
  const capacity = await claimWorker(1, directory);
  capacity.release();
  await assert.rejects(claim(), /already owned/);
  writer.release();
  assert.deepEqual(readdirSync(directory), []);
});

test('ACP connections cannot fork the active branch by reusing the same session writer', { timeout: 60000 }, async t => {
  const f = await fixture();
  t.after(() => f.close());
  const a = await connect(f), b = await connect(f, 2);
  const project = { cwd: f.project, mcpServers: [] };
  const { sessionId } = await a.call('session/new', project);
  const resume = { sessionId, cwd: f.project, replayFrom: { type: 'start' } };
  await ask(a, sessionId, 'one');
  // An idle worker can be evicted for capacity, but active branch ownership
  // cannot change until the connection closes its session.
  await b.call('session/options', { sessionId, cwd: f.project });
  await assert.rejects(b.call('session/resume', resume), { code: -32602, message: /another connection/ });
  assert.equal(f.requests.length, 1);
  await a.call('session/close', { sessionId });
  await b.call('session/resume', resume);
  await waitForTurn(t, b, await ask(b, sessionId, 'two'));
  const load = () => a.call('session/load', { sessionId, ...project });
  await assert.rejects(load(), { code: -32602 });
  await b.close();
  await load();
  await ask(a, sessionId, 'three');
  assert.deepEqual(f.requests.at(-1).messages.filter(m => m.role === 'user').map(m => m.content[0].text),
    ['one', 'two', 'three']);
});

test('ACP v2 reports execution errors after insertion and can continue v1 history in both directions', { timeout: 30000 }, async t => {
  const f = await fixture();
  writeFileSync(join(f.agent, 'acp.json'), JSON.stringify({ enabled: true, maxWorkers: 1 }));
  const v1 = await connect(f), v2 = await connect(f, 2);
  t.after(async () => { try { await Promise.all([v1.close(), v2.close()]); } finally { await f.close(); } });
  const project = { cwd: f.project, mcpServers: [] };
  const { sessionId } = await v1.call('session/new', project);
  await ask(v1, sessionId, 'hello from v1');
  await v1.call('session/close', { sessionId });
  await v2.call('session/resume', { ...project, sessionId, replayFrom: { type: 'start' } });
  assert.equal(v2.updates.find(u => u.sessionUpdate === 'user_message').content[0].text, 'hello from v1');
  v2.updates.length = 0;
  const other = await v1.call('session/new', project);
  const busy = ask(v1, other.sessionId, 'hold-open');
  await f.waiting;
  const denied = await waitForTurn(t, v2, await ask(v2, sessionId, 'no capacity'), 'error');
  assert.match(denied.error.message, /worker limit/);
  await v1.cancel(other.sessionId);
  await busy;
  await waitForTurn(t, v2, await ask(v2, sessionId, 'hello from v2'));
  await v2.call('auth/logout', {});
  await assert.rejects(v2.call('session/new', project), { code: -32000 });
  v1.updates.length = 0;
  await v1.call('session/load', { ...project, sessionId });
  assert.deepEqual(v1.updates.filter(u => u.sessionUpdate === 'user_message_chunk').map(u => u.content.text),
    ['hello from v1', 'hello from v2']);
});

for (const version of [1, 2]) test(`ACP v${version} keeps /timeout and /bg local across Code Mode and plugin settings`, { timeout: 45000 }, async t => {
  const f = await fixture();
  const api = await connect(f, version);
  t.after(async () => { try { await api.close(); } finally { await f.close(); } });
  const stub = join(f.home, 'docs.mjs');
  writeFileSync(stub, `
    import { createInterface } from 'node:readline';
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) continue;
      const result = method === 'initialize'
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'docs', version: '1' } }
        : { tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] };
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    }
  `);
  const mcpServers = { docs: { command: process.execPath, args: [stub] } };
  writeFileSync(join(f.agent, 'mcp.json'), JSON.stringify({ mcpServers }));
  mkdirSync(join(f.agent, 'prompts'));
  for (const name of ['bg', 'timeout', 'goal', 'two words']) writeFileSync(join(f.agent, 'prompts', `${name}.md`), 'Unexpected prompt');
  const project = { cwd: f.project, mcpServers: [] };
  const open = async (codeMode, enabled) => {
    writeFileSync(join(f.agent, 'extensions.json'), JSON.stringify({ codeMode, overrides: { 'npm:pi-simple-timeout': enabled } }));
    api.updates.length = 0;
    const opened = await api.call('session/new', project);
    const initial = opened.availableCommands ?? api.updates.find(update => update.availableCommands).availableCommands;
    assert.equal(initial.some(command => command.name === 'timeout'), enabled);
    if (enabled) assert.ok(initial.some(command => command.name === 'bg'));
    assert.equal(initial.filter(command => command.name === 'goal').length, 1);
    assert.ok(initial.every(command => !/\s/.test(command.name)));
    return opened.sessionId;
  };
  const send = async (sessionId, message, error) => {
    api.updates.length = 0;
    const request = ask(api, sessionId, message);
    if (version === 1) {
      if (error) await assert.rejects(request, { code: -32602, message: error });
      else assert.equal((await request).stopReason, 'end_turn');
    } else {
      const terminal = await waitForTurn(t, api, await request, error ? 'error' : 'end_turn');
      if (error) assert.match(terminal.error.message, error);
    }
  };
  const sessionId = await open('only', false);
  await send(sessionId, '/timeout 60s', /pi-simple-timeout/);
  assert.ok(!api.updates.some(update => update.availableCommands?.some(command => command.name === 'timeout')));
  await send(sessionId, '/bg stop 12345678');
  assert.equal(f.requests.length, 0);
  await send(sessionId, 'normal message');
  assert.equal(reply(api), 'Piⁿ:hello');
  assert.equal(f.requests.length, 1);
  assert.doesNotMatch(JSON.stringify(f.requests[0].messages), /\/timeout 60s|\/bg stop|Unexpected prompt/);
  await api.call('session/set_config_option', { sessionId, configId: 'mode', value: 'compile', ...(version === 2 ? { type: 'id' } : {}) });
  await send(sessionId, '/timeout', /Direct mode/);
  await send(sessionId, '/bg', /Direct mode/);
  assert.equal(api.approvals.length, 0);
  assert.equal(f.requests.length, 1);
  await api.call('session/close', { sessionId });
  f.requests.length = 0;
  for (const codeMode of ['only', 'auto']) {
    const active = await open(codeMode, true);
    await send(active, '/timeout\t60s');
    assert.ok(api.updates.some(update => update.availableCommands?.some(command => command.name === 'timeout')));
    assert.match(reply(api), /Bash default timeout set to 60s/);
    await send(active, '/bg');
    assert.match(reply(api), /No running background jobs/);
    assert.equal(f.requests.length, 0);
    // A parked worker still has both commands, and the project has colliding
    // templates. Neither may turn a revoked command into a model request.
    writeFileSync(join(f.agent, 'extensions.json'), JSON.stringify({ codeMode,
      overrides: { 'npm:pi-simple-timeout': false, 'npm:pi-goal-rail': false } }));
    await send(active, '/timeout 10s', /pi-simple-timeout/);
    await send(active, '/goal hidden', /pi-goal-rail/);
    assert.ok(!api.updates.some(update => update.availableCommands?.some(command => command.name === 'goal')));
    assert.equal(f.requests.length, 0);
    await api.call('session/close', { sessionId: active });
  }
});

test('ACP Direct settlement requires a final Pi answer or an explicit local receipt', async () => {
  const { directResult, turnError } = await import('../engine/acp/result.mjs');
  const { Turn } = await import('../engine/acp/content.mjs');
  const run = async (events, disposition = 'started') => {
    const turn = new Turn();
    for (const event of [...events, { type: 'agent_settled', aborted: false }]) {
      Array.from(turn.updates('.', event));
    }
    try {
      return directResult(turn, disposition, await turn.settled.promise);
    } catch (error) {
      return turnError(error).error.data.code;
    }
  };
  const assistant = stopReason => ({ type: 'message_end', message: {
    role: 'assistant', stopReason, content: [{ type: 'text', text: 'success /retry-review' }],
    data: { code: 'review_blocked', reason: 'paused' },
  } });
  const failed = [assistant('toolUse'), { type: 'tool_execution_end', toolCallId: 'tool', isError: true }];
  assert.equal(await run([]), 'incomplete');
  assert.equal(await run([], 'handled'), 'end_turn');
  assert.equal(await run(failed), 'tool_failed');
  assert.equal(await run([assistant('stop'), failed[1]]), 'tool_failed');
  assert.equal(await run([assistant('stop'), { type: 'agent_end', messages: [assistant('error').message] }]), 'provider_failed');
  assert.equal(await run([...failed, assistant('stop')]), 'end_turn');
  assert.equal(await run([assistant('error')]), 'provider_failed');
  assert.equal(await run([assistant('error'), assistant('stop')]), 'end_turn');
  assert.equal(await run([assistant('stop'), { type: 'error' }]), 'provider_failed');
  assert.equal(await run([assistant('aborted')]), 'cancelled');
  assert.equal(await run([assistant('length')]), 'max_tokens');
  assert.equal(await run([assistant('deferred')]), 'incomplete');
  for (const flag of ['storageFailed', 'failed']) {
    const jobs = { type: 'pi_n_bash_jobs', pending: 0 };
    assert.equal(await run([assistant('stop'), { ...jobs, waking: true, [flag]: true },
      { type: 'agent_start' }, assistant('stop'), jobs]), 'incomplete');
  }
});

for (const version of [1, 2]) test(`ACP v${version} Direct separates tool failure from a later answer`, { timeout: 30000 }, async t => {
  const f = await fixture();
  t.after(() => f.close());
  f.allow = true;
  const api = await connect(f, version);
  const { sessionId } = await api.call('session/new', version === 1
    ? { cwd: f.project, mcpServers: [] } : { cwd: f.project });
  const failed = ask(api, sessionId, 'tool-failure-proof');
  if (version === 1) {
    await assert.rejects(failed, { code: -32603, data: { code: 'provider_failed' } });
  } else {
    const terminal = await waitForTurn(t, api, await failed, 'error');
    assert.deepEqual(terminal.error.data, { code: 'provider_failed' });
  }
  assert.equal(api.approvals.length, 1);
  assert.ok(api.updates.some(u => u.sessionUpdate === 'tool_call_update' && u.status === 'failed' &&
    u.rawOutput?.exitCode === 7));
  assert.match(reply(api), /working/);
  assert.equal(f.requests.length, 2);
  api.updates.length = 0;
  const answer = await ask(api, sessionId, 'ordinary answer');
  if (version === 1) assert.equal(answer.stopReason, 'end_turn');
  else await waitForTurn(t, api, answer);
  assert.equal(reply(api), 'Piⁿ:hello');
  assert.equal(f.requests.length, 3, 'no graph review or tool retry');
});

test('ACP Direct holds the turn open until a background Bash job finishes', { timeout: 45000 }, async t => {
  const f = await fixture();
  writeFileSync(join(f.agent, 'extensions.json'), JSON.stringify({ codeMode: 'off', overrides: { 'npm:pi-simple-timeout': true } }));
  const api = await connect(f);
  t.after(async () => { try { await api.close(); } finally { await f.close(); } });
  f.allow = true;
  const { sessionId } = await api.call('session/new', { cwd: f.project, mcpServers: [] });
  const pending = ask(api, sessionId, 'background-proof');
  let settled = false;
  pending.then(() => { settled = true; }, () => { settled = true; });
  // The model answers the launch receipt (foreground settles) while the job is
  // still pending; the ACP turn must stay open instead of reporting idle.
  await t.waitFor(() => assert.ok(f.requests.length >= 2), { timeout: 20000 });
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(settled, false, 'the turn must not finish while the background job is pending');
  const calls = () => api.updates.filter(u => u.toolCallId === 'bg-job');
  assert.deepEqual(calls().map(u => u.status), ['pending', 'in_progress']);
  assert.ok(!api.updates.some(u => u.sessionUpdate === 'state_update' && u.state === 'idle'));
  // Release the job; its result wakes exactly one follow-up turn, then settles.
  writeFileSync(join(f.project, 'bg-finish'), '');
  const result = await pending;
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(f.requests.length, 3, 'the job result wakes exactly one follow-up turn');
  assert.match(reply(api), /Piⁿ:resumed/);
  assert.deepEqual(calls().map(u => u.status), ['pending', 'in_progress', 'completed']);
  const terminal = calls().at(-1);
  assert.match(terminal.content[0].content.text, /bg-result-done/);
  assert.equal(terminal.rawOutput.exitCode, 0);
  api.updates.length = 0;
  await api.call('session/load', { cwd: f.project, mcpServers: [], sessionId });
  assert.deepEqual(calls().map(u => u.status), ['in_progress', 'completed']);
  assert.deepEqual(calls().at(-1), terminal);
  assert.equal(f.requests.length, 3);
});

test('ACP v2 cancels detached work after the foreground answer and never wakes the next turn', { timeout: 40000 }, async t => {
  const f = await fixture();
  t.after(() => f.close());
  writeFileSync(join(f.agent, 'extensions.json'), JSON.stringify({ codeMode: 'off', overrides: { 'npm:pi-simple-timeout': true } }));
  const api = await connect(f, 2);
  f.allow = true;
  const { sessionId } = await api.call('session/new', { cwd: f.project });
  const receipt = await ask(api, sessionId, 'background-proof');
  await t.waitFor(() => assert.match(reply(api), /Piⁿ:waiting/), { timeout: 15000 });
  const statuses = () => api.updates.filter(u => u.toolCallId === 'bg-job').map(u => u.status);
  await api.cancel(sessionId);
  await waitForTurn(t, api, receipt, 'cancelled');
  assert.deepEqual(statuses(), ['pending', 'in_progress', 'cancelled']);
  assert.equal(f.requests.length, 2);
  await api.call('session/close', { sessionId });
  api.updates.length = 0;
  await api.call('session/resume', { cwd: f.project, sessionId, replayFrom: { type: 'start' } });
  assert.deepEqual(statuses(), ['in_progress', 'cancelled']);
  assert.doesNotMatch(JSON.stringify(api.updates), /Started background bash job/);
  await waitForTurn(t, api, await ask(api, sessionId, 'continue'));
  assert.equal(f.requests.length, 3);
});

test('ACP matches fast background results once, even before the launch receipt', async () => {
  const { Turn } = await import('../engine/acp/content.mjs');
  const turn = new Turn();
  const call = { toolName: 'codemode', toolCallId: 'script' };
  const launch = { ...call, type: 'pi_n_bash_jobs', jobId: 'job', pending: 1 };
  const end = { ...call, type: 'pi_n_bash_result', jobId: 'job', isError: true, result: {
    content: [{ type: 'text', text: 'script failed' }],
    details: { calls: [], backgroundStatus: 'failed', truncation: { truncated: false } },
  } };
  const updates = [
    { ...call, type: 'tool_execution_start' }, launch,
    { ...end, jobId: 'other' }, { ...end, isError: false }, end, end,
    { ...call, type: 'tool_execution_end', isError: false, result: { details: { jobId: 'job', backgroundStatus: 'launched' } } },
    { type: 'turn_end' },
  ].flatMap(event => [...turn.updates('.', event)]);
  assert.deepEqual(updates.map(u => u.status), ['in_progress', 'failed']);
  assert.equal(updates[1].content[0].content.text, 'script failed');
});

test('ACP replays background outcomes in branch order with the original display alias', async () => {
  const { replay } = await import('../engine/acp/content.mjs');
  const call = { toolName: 'bash', toolCallId: 'raw' };
  const start = alias => ({ type: 'message', message: { role: 'assistant', piNToolIds: [['raw', alias]],
    content: [{ type: 'toolCall', id: 'raw', name: 'bash', arguments: {} }] } });
  const launch = jobId => ({ type: 'message', message: { role: 'toolResult', ...call, isError: false,
    details: { jobId, backgroundStatus: 'launched' } } });
  const result = (jobId, text, toolCallId = 'raw') => ({ type: 'custom', customType: 'pi-n:background-result',
    data: { jobId, piNJobResult: { type: 'pi_n_bash_result', ...call, jobId, toolCallId, isError: false, result: {
      content: [{ type: 'text', text }],
      details: { backgroundStatus: 'completed', bashStatus: 'completed', exitCode: 0, truncation: { truncated: false } },
    } } } });
  const updates = [...replay('.', [
    start('a'), launch('slow'), result('slow', 'wrong', 'other'),
    start('b'), result('fast', 'first'), launch('fast'), result('slow', 'second'), result('fast', 'duplicate'),
    start('c'), launch('lost'),
  ])];
  assert.deepEqual(updates.map(u => [u.toolCallId, u.status, u.content?.[0]?.content.text]), [
    ['a', 'in_progress', undefined], ['b', 'in_progress', undefined], ['b', 'completed', 'first'],
    ['a', 'completed', 'second'], ['c', 'in_progress', undefined], ['c', 'failed', undefined],
  ]);
});

test('ACP Bash honors the session trust decision with the timeout plugin in and out of Code Mode', { timeout: 45000 }, async () => {
  for (const codeMode of ['on', 'off']) for (const trustProject of [false, true]) {
    const f = await fixture();
    let api;
    try {
      f.allow = true;
      writeFileSync(join(f.agent, 'acp.json'), JSON.stringify({ enabled: true, trustProject }));
      writeFileSync(join(f.agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: trustProject ? 'never' : 'always' }));
      writeFileSync(join(f.agent, 'extensions.json'), JSON.stringify({ codeMode, overrides: { 'npm:pi-simple-timeout': true } }));
      mkdirSync(join(f.project, '.pi'));
      writeFileSync(join(f.project, '.pi', 'settings.json'), JSON.stringify({ shellCommandPrefix: 'printf project-prefix' }));
      writeFileSync(join(f.project, 'activity.txt'), 'needle');
      api = await connect(f);
      const { sessionId } = await api.call('session/new', { cwd: f.project, mcpServers: [] });
      for (const gate of Object.values(f.progress)) gate.resolve();
      await ask(api, sessionId, 'progress-proof');
      const command = f.requests.at(-1).messages.at(-1);
      assert.equal(command.role, 'tool');
      assert.equal(command.content.trim(), trustProject ? 'project-prefixcommand-ready' : 'command-ready',
        `Code Mode ${codeMode}, trustProject=${trustProject}`);
    } finally {
      try { await api?.close(); } finally { await f.close(); }
    }
  }
});

for (const version of [1, 2]) test(`ACP v${version} keeps repeated provider tool IDs distinct and stable for approvals, live events and replay`, { timeout: 30000 }, async t => {
  const f = await fixture();
  let api = await connect(f, version);
  t.after(async () => { try { await api.close(); } finally { await f.close(); } });
  const project = { cwd: f.project, mcpServers: [] };
  const { sessionId } = await api.call('session/new', project);
  f.allow = true;
  const ids = [];
  for (let n = 0; n < 2; n++) {
    // The fixture derives IDs from the request count. Force the same raw ID.
    f.requests.length = 0;
    api.updates.length = 0;
    const result = await ask(api, sessionId, 'write-proof');
    if (version === 2) await waitForTurn(t, api, result);
    else assert.equal(result.stopReason, 'end_turn');
    const approval = api.approvals.at(-1);
    const id = (version === 2 ? approval.subject : approval).toolCall.toolCallId;
    ids.push(id);
    assert.deepEqual(api.updates.filter(u => u.toolCallId).map(u => u.toolCallId), [id, id, id]);
    assert.equal(f.requests.at(-1).messages.at(-1).tool_call_id, 'call-1');
  }
  assert.notEqual(ids[0], ids[1]);
  await api.close();
  api = await connect(f, version);
  if (version === 2) await api.call('session/resume', { ...project, sessionId, replayFrom: { type: 'start' } });
  else await api.call('session/load', { ...project, sessionId });
  assert.deepEqual(api.updates.filter(u => u.toolCallId).map(u => u.toolCallId), ids.flatMap(id => [id, id]));
});

for (const version of [1, 2]) test(`ACP v${version} replays Code Mode children under their live aliases without rerunning tools`, { timeout: 30000 }, async t => {
  const f = await fixture();
  writeFileSync(join(f.agent, 'extensions.json'), JSON.stringify({ codeMode: 'only', overrides: {} }));
  writeFileSync(join(f.project, 'activity.txt'), 'live output only');
  let api = await connect(f, version);
  t.after(async () => { try { await api.close(); } finally { await f.close(); } });
  const project = { cwd: f.project, mcpServers: [] };
  const { sessionId } = await api.call('session/new', project);
  f.allow = true;
  const terminals = () => api.updates.filter(u => ['completed', 'failed'].includes(u.status))
    .map(u => [u.toolCallId, u.status]);
  for (let i = 0; i < 2; i++) {
    const result = await ask(api, sessionId, 'nested-proof');
    if (version === 2) await waitForTurn(t, api, result);
    else assert.equal(result.stopReason, 'end_turn');
  }
  const live = terminals();
  assert.equal(live.length, 6);
  assert.notEqual(live[2][0], live[5][0]);
  for (const i of [0, 3]) {
    const parent = live[i + 2][0];
    assert.deepEqual(live.slice(i, i + 3), [[parent + '/1', 'completed'], [parent + '/2', 'failed'], [parent, 'completed']]);
  }
  await api.close();
  api = await connect(f, version);
  if (version === 2) await api.call('session/resume', { ...project, sessionId, replayFrom: { type: 'start' } });
  else await api.call('session/load', { ...project, sessionId });
  assert.deepEqual(terminals(), live);
  assert.equal(api.approvals.length, 0);
  assert.equal(f.requests.length, 4);
  assert.equal(api.updates.filter(u => u.rawInput?.path === 'activity.txt').length, 2);
  assert.doesNotMatch(JSON.stringify(api.updates), /live output only/);
});

test('ACP v1 switches models, streams, gates tools, reloads and cancels Direct turns', { timeout: 45000 }, async t => {
  const f = await fixture();
  let api;
  t.after(async () => { try { await api?.close(); } finally { await f.close(); } });
  api = await connect(f);
  const project = { cwd: f.project, mcpServers: [] };
  await assert.rejects(api.call('session/new', { ...project, cwd: 'relative' }), { code: -32602 });
  const { sessionId, configOptions, models } = await api.call('session/new', project);
  const model = configOptions.find(option => option.category === 'model');
  assert.equal(models.currentModelId, model.currentValue);
  const catalog = new Map(models.availableModels.map(entry => [entry.modelId, entry._meta]));
  assert.equal(catalog.get('fixture/small').supportsReasoningEffort, false);
  assert.ok(catalog.get('fixture/vision/test').reasoningEfforts.some(level => level.value === 'low'));
  assert.ok(!catalog.has('fixture/hidden'));
  assert.deepEqual(model.options.map(option => option.value).sort(), ['fixture/small', 'fixture/vision/test']);
  assert.ok(api.updates.some(u => u.availableCommands?.some(c => c.name === 'goal')));
  const set = (configId, value) => api.call('session/set_config_option', { sessionId, configId, value });
  await assert.rejects(set('model', 'fixture/hidden'), { code: -32602 });
  const selected = await set('model', 'fixture/vision/test');
  assert.ok(selected.configOptions.some(option => option.category === 'thought_level'));
  await set('thinking', 'low');
  const proof = join(f.project, 'proof.txt');
  assert.equal((await ask(api, sessionId, 'write-proof')).stopReason, 'end_turn');
  assert.equal(f.requests[0].model, 'vision/test');
  assert.equal(f.requests[0].reasoning_effort, 'low');
  assert.equal(api.approvals[0].toolCall.kind, 'edit');
  assert.equal(api.approvals[0].toolCall.locations[0].path, proof);
  assert.ok(!existsSync(proof));
  assert.equal(reply(api), 'Piⁿ:rejected');
  const denied = api.updates.filter(u => u.sessionUpdate.startsWith('tool_call'));
  assert.deepEqual(denied.map(u => u.status), ['pending', 'in_progress', 'failed']);
  assert.ok(denied.every(u => u.toolCallId === api.approvals[0].toolCall.toolCallId));
  api.updates.length = 0;
  f.allow = true;
  await ask(api, sessionId, 'write-proof');
  assert.equal(readFileSync(proof, 'utf8'), 'Piⁿ ACP ✓\n');
  assert.equal(reply(api), 'Piⁿ:written');
  assert.equal(api.updates.filter(u => u.sessionUpdate === 'agent_message_chunk').length, 2);
  assert.ok(api.updates.some(u => u.sessionUpdate === 'usage_update' && u.size > 0));
  const completed = api.updates.find(u => u.sessionUpdate === 'tool_call_update' && u.status === 'completed');
  assert.ok(completed.content.some(c => c.type === 'diff' && c.path === proof && c.newText === 'Piⁿ ACP ✓\n'));
  await api.close();
  api = await connect(f, 1);
  const listed = await api.call('session/list', { cwd: f.project });
  assert.deepEqual(listed.sessions.map(s => s.sessionId), [sessionId]);
  assert.deepEqual((await api.call('session/list', { cwd: f.home })).sessions, []);
  await assert.rejects(api.call('session/load', { ...project, cwd: f.home, sessionId }), { code: -32002 });
  const loaded = await api.call('session/load', { ...project, sessionId });
  assert.equal(loaded.configOptions.find(option => option.id === 'thinking').currentValue, 'low');
  assert.equal(reply(api), 'Piⁿ:rejectedPiⁿ:written');
  assert.equal(api.approvals.length, 0, 'replay must not re-run tools');
  assert.equal(f.requests.length, 4);
  const fork = await api.call('session/fork', { ...project, sessionId });
  assert.notEqual(fork.sessionId, sessionId);
  await ask(api, fork.sessionId, 'remember-proof');
  assert.match(reply(api), /Piⁿ:remembered$/);
  await api.call('session/close', { sessionId: fork.sessionId });
  const held = ask(api, sessionId, 'hold-open');
  await f.waiting;
  await assert.rejects(ask(api, sessionId, 'busy'), { code: -32602 });
  await api.cancel(sessionId);
  assert.equal((await held).stopReason, 'cancelled');
  assert.equal((await ask(api, sessionId, 'hello')).stopReason, 'end_turn');
  assert.match(reply(api), /Piⁿ:hello$/);
});

test('ACP announces a streaming tool before arguments, then closes it on cancellation without execution', { timeout: 20000 }, async t => {
  const f = await fixture();
  const api = await connect(f);
  t.after(async () => { try { await api.close(); } finally { await f.close(); } });
  const project = { cwd: f.project, mcpServers: [] };
  const { sessionId } = await api.call('session/new', project);
  f.progress.start.resolve();
  const prompt = ask(api, sessionId, 'progress-proof');
  const calls = () => api.updates.filter(u => u.sessionUpdate.startsWith('tool_call'));
  await t.waitFor(() => assert.equal(calls().length, 1), { timeout: 10000 });
  const [pending] = calls();
  assert.equal(pending.sessionUpdate, 'tool_call');
  assert.equal(pending.status, 'pending');
  assert.equal(pending.kind, 'read');
  assert.equal(pending.rawInput, undefined);
  assert.equal(reply(api), '');
  assert.doesNotMatch(JSON.stringify(f.requests[0].messages[0]), /meaningful milestones/);
  await api.cancel(sessionId);
  assert.equal((await prompt).stopReason, 'cancelled');
  assert.deepEqual(calls().map(u => [u.toolCallId, u.status]), [[pending.toolCallId, 'pending'], [pending.toolCallId, 'failed']]);
  assert.equal(f.requests.length, 1);
  assert.equal(api.approvals.length, 0);
  api.updates.length = 0;
  await api.call('session/load', { ...project, sessionId });
  assert.deepEqual(calls(), [], 'a cancelled generation is not a historical tool execution');
});

test('ACP carries attachments, cancels pending approvals and resumes without replay', { timeout: 30000 }, async t => {
  const f = await fixture();
  const api = await connect(f);
  t.after(async () => { try { await api.close(); } finally { await f.close(); } });
  const project = { cwd: f.project, mcpServers: [] };
  const { sessionId } = await api.call('session/new', project);
  const select = value => api.call('session/set_config_option', { sessionId, configId: 'model', value });
  const prompt = [
    { type: 'text', text: 'Look here' },
    { type: 'resource', resource: { uri: 'file:///example.txt', text: 'embedded text' } },
    { type: 'resource_link', uri: 'file:///other.txt', name: 'other' },
    { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEElEQVR4nGNgYPiPAw0pCQCpcD/BFMrqcwAAAABJRU5ErkJggg==' },
  ];
  await api.call('session/set_model', { sessionId, modelId: 'fixture/small' });
  const settings = api.updates.find(u => u.sessionUpdate === 'config_option_update').configOptions;
  assert.equal(settings.find(o => o.id === 'model').currentValue, 'fixture/small');
  await assert.rejects(api.call('session/prompt', { sessionId, prompt }), { code: -32602 });
  assert.equal(f.requests.length, 0);
  await select('fixture/vision/test');
  await api.call('session/prompt', { sessionId, prompt });
  const content = JSON.stringify(f.requests[0].messages.at(-1).content);
  assert.match(content, /embedded text/);
  assert.match(content, /other.txt/);
  assert.match(content, /data:image\/png;base64/);
  await api.call('session/close', { sessionId });
  api.updates.length = 0;
  await api.call('session/resume', { ...project, sessionId });
  assert.equal(reply(api), '');
  f.allow = true;
  f.permission = Promise.withResolvers();
  f.decision = Promise.withResolvers();
  const pending = ask(api, sessionId, 'write-proof');
  await f.permission.promise;
  await api.cancel(sessionId);
  assert.equal((await pending).stopReason, 'cancelled');
  f.decision.resolve(); // A late affirmative answer cannot revive the write.
  await ask(api, sessionId, 'hello');
  assert.ok(!existsSync(join(f.project, 'proof.txt')));
});

test('ACP isolates concurrent projects and reports the same resolved path for approval, live results and replay', { timeout: 30000 }, async t => {
  const f = await fixture();
  const longId = `vendor/${'long-model-'.repeat(14)}v1`;
  const modelFile = join(f.agent, 'models.json');
  const config = JSON.parse(readFileSync(modelFile, 'utf8'));
  config.providers.fixture.models.push({ id: longId, name: 'Long ID' });
  writeFileSync(modelFile, JSON.stringify(config));
  const api = await connect(f);
  t.after(async () => { try { await api.close(); } finally { await f.close(); } });
  const other = join(f.home, 'other');
  mkdirSync(other);
  const [a, b] = await Promise.all([f.project, other].map(cwd => api.call('session/new', { cwd, mcpServers: [] })));
  const long = b.models.availableModels.find(model => model.name === 'Long ID (fixture)');
  assert.ok(long.modelId.length <= 128, 'T3 must not discard the model');
  const pending = ask(api, a.sessionId, 'hold-open');
  await f.waiting;
  await api.call('session/set_config_option', { sessionId: b.sessionId, configId: 'model', value: long.modelId });
  f.allow = true;
  await ask(api, b.sessionId, 'write-proof-prefixed');
  assert.equal(f.requests.at(-1).model, longId, 'provider still receives its original id');
  await api.call('session/close', { sessionId: a.sessionId });
  assert.equal((await pending).stopReason, 'cancelled');
  const file = join(other, '@proof.txt');
  assert.ok(!existsSync(join(other, 'proof.txt')), 'a leading @ is part of the file name');
  assert.ok(!existsSync(join(f.project, '@proof.txt')));
  assert.equal(readFileSync(file, 'utf8'), 'Piⁿ ACP ✓\n');
  assert.ok(!existsSync(join(f.project, 'proof.txt')));
  assert.equal(api.approvals[0].sessionId, b.sessionId);
  assert.equal(api.approvals[0].toolCall.locations[0].path, file);
  const checkPaths = () => {
    const calls = api.updates.filter(u => u.sessionUpdate.startsWith('tool_call'));
    assert.equal(calls.filter(u => u.sessionUpdate === 'tool_call').length, 1);
    assert.ok(calls.every(u => u.sessionId === b.sessionId && u.toolCallId === api.approvals[0].toolCall.toolCallId));
    assert.equal(calls.find(u => u.status === 'in_progress').locations[0].path, file);
    assert.equal(calls.at(-1).content.find(c => c.type === 'diff').path, file);
  };
  checkPaths();
  api.updates.length = 0;
  const loaded = await api.call('session/load', { cwd: other, sessionId: b.sessionId, mcpServers: [] });
  assert.equal(loaded.models.currentModelId, long.modelId);
  checkPaths();
});

test('ACP is opt-in and configuration never starts T3 or a worker', { timeout: 15000 }, async t => {
  const f = await fixture();
  t.after(() => f.close());
  const run = (...args) => spawnSync(process.execPath, [launcher, 'acp', ...args], {
    cwd: f.home, env: { ...f.env, PATH: '' }, encoding: 'utf8', timeout: 5000,
  });
  assert.match(run().stderr, /ACP is disabled/);
  const { providerInstances } = JSON.parse(run('--t3-config').stdout);
  assert.deepEqual(Object.keys(providerInstances), ['pi-n']);
  const instance = providerInstances['pi-n'];
  assert.equal(instance.displayName, 'Piⁿ');
  assert.equal(instance.accentColor, '#2B66E5');
  assert.equal(instance.driver, 'acpRegistry');
  assert.equal(instance.config.source, 'local');
  assert.equal(instance.config.commandPath, process.execPath);
  assert.equal(run('--enable').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(f.agent, 'acp.json'), 'utf8')),
    { enabled: true, trustProject: false, idleMinutes: 5, maxWorkers: 3 });
  assert.equal(run('--disable').status, 0);
  assert.match(run().stderr, /ACP is disabled/);
  assert.ok(!existsSync(join(f.agent, 'acp-runtime')));
  assert.ok(!existsSync(join(f.home, '.t3')));
});

test('ACP defaults incompatible preferences independently without repairing the file on read', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const path = join(f.agent, 'acp.json');
  const run = (...args) => spawnSync(process.execPath, [launcher, 'acp', ...args], {
    cwd: f.home, env: f.env, encoding: 'utf8', timeout: 5000,
  });
  for (const raw of ['{', '[]', 'null', '{"enabled":"true","trustProject":1,"idleMinutes":2,"maxWorkers":9}']) {
    writeFileSync(path, raw);
    assert.match(run().stderr, /ACP is disabled/);
    assert.equal(readFileSync(path, 'utf8'), raw);
  }
  writeFileSync(path, '{"trustProject":true,"idleMinutes":30,"maxWorkers":0,"unknown":true}');
  assert.equal(run('--disable').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')),
    { enabled: false, trustProject: true, idleMinutes: 30, maxWorkers: 3 });
});

test('T3 setup is explicit, lossless and idempotent, and never starts T3 or Pi', { timeout: 30000 }, async t => {
  const f = await fixture();
  t.after(() => f.close());
  const home = join(f.home, 'T3 测试');
  const data = join(home, 'userdata');
  const file = join(data, 'settings.json');
  const run = (...args) => spawnSync(process.execPath, [launcher, 'acp', ...args], {
    env: { ...f.env, PATH: '', T3CODE_HOME: home }, cwd: f.home, encoding: 'utf8', timeout: 5000,
  });
  const add = (status, instanceId) => {
    const result = run('--add-to-t3');
    assert.equal(result.status, ['added', 'exists'].includes(status) ? 0 : 1, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { status, ...(instanceId ? { instanceId } : {}) });
  };
  add('acp_off');
  assert.equal(run('--enable').status, 0);
  const config = JSON.parse(run('--t3-config').stdout);
  add('missing');
  assert.ok(!existsSync(home));
  mkdirSync(data, { recursive: true });
  add('added', 'pi-n');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), config);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  const untouched = '"large": 123456789012345678901, "custom": {"enabled":true}';
  const other = '"other": { "driver":"example", "environment":[{"secret":"private-test-reference"}] }';
  writeFileSync(file, `{${untouched}, "providerInstances":{${other}}}`);
  add('added', 'pi-n');
  const merged = readFileSync(file, 'utf8');
  assert.ok(merged.includes(untouched) && merged.includes(other));
  assert.deepEqual(JSON.parse(merged).providerInstances['pi-n'], config.providerInstances['pi-n']);
  add('exists', 'pi-n');
  assert.equal(readFileSync(file, 'utf8'), merged);
  for (const enabled of [false, true]) {
    const original = JSON.stringify({ providerInstances: { acpRegistry_local_acp: {
      ...config.providerInstances['pi-n'], enabled, displayName: 'My provider', accentColor: '#cc4455',
    } } });
    writeFileSync(file, original);
    add(enabled ? 'exists' : 'disabled', 'acpRegistry_local_acp');
    assert.equal(readFileSync(file, 'utf8'), original);
  }
  const otherInstall = structuredClone(config);
  otherInstall.providerInstances['pi-n'].config.commandPath = join(home, 'other', process.platform === 'win32' ? 'node.exe' : 'node');
  writeFileSync(file, JSON.stringify(otherInstall));
  add('conflict');
  assert.equal(readFileSync(file, 'utf8'), JSON.stringify(otherInstall));
  for (const [input, status] of [['{', 'invalid'], ['null', 'invalid'], ['{"providerInstances":[]}', 'invalid'],
    ['{"providerInstances":{"pi-n":{"driver":"other"}}}', 'conflict']]) {
    writeFileSync(file, input);
    add(status);
    assert.equal(readFileSync(file, 'utf8'), input);
  }
  rmSync(file);
  const outside = join(f.home, 'outside.json');
  writeFileSync(outside, '{}');
  if (process.platform === 'win32') linkSync(outside, file);
  else symlinkSync(outside, file);
  add('failed');
  assert.equal(readFileSync(outside, 'utf8'), '{}');
  assert.deepEqual(readdirSync(data), ['settings.json']);
  assert.ok(!existsSync(join(f.home, '.t3')));
  assert.ok(!existsSync(join(f.agent, 'acp-runtime')));
  assert.equal(f.requests.length, 0);
});

test('discovery and configuration are worker-free; idle eviction works across ACP connections without losing history', { timeout: 45000 }, async t => {
  const f = await fixture();
  const settings = (enabled, idleMinutes) => writeFileSync(join(f.agent, 'acp.json'),
    JSON.stringify({ enabled, idleMinutes, maxWorkers: 1 }));
  settings(true, 5);
  const a = await connect(f), b = await connect(f);
  t.after(async () => { try { await Promise.all([a.close(), b.close()]); } finally { await f.close(); } });
  const open = api => api.call('session/new', { cwd: f.project, mcpServers: [] });
  const [one, two] = await Promise.all([open(a), open(b)]);
  const slots = () => readdirSync(join(f.agent, 'acp-runtime')).filter(name => name.startsWith('slot-'));
  await a.call('session/set_config_option', { sessionId: one.sessionId, configId: 'model', value: 'fixture/vision/test' });
  assert.deepEqual(slots(), []);
  assert.equal(f.requests.length, 0);
  const held = ask(a, one.sessionId, 'hold-open');
  await f.waiting;
  await assert.rejects(ask(b, two.sessionId, 'hello'), /worker limit/);
  assert.equal(f.requests.length, 1);
  await a.cancel(one.sessionId);
  assert.equal((await held).stopReason, 'cancelled');
  f.allow = true;
  await ask(b, two.sessionId, 'write-proof');
  assert.deepEqual(slots(), ['slot-0']);
  await ask(a, one.sessionId, 'hello');
  assert.equal(f.requests.at(-1).model, 'vision/test');
  settings(true, 0);
  await ask(b, two.sessionId, 'remember-proof');
  assert.match(reply(b), /Piⁿ:remembered$/);
  assert.deepEqual(slots(), []);
  await ask(b, two.sessionId, 'remember-proof');
  assert.deepEqual(slots(), []);
  assert.equal(readdirSync(join(f.agent, 'acp-sessions')).length, 2);
  settings(false, 0);
  await assert.rejects(ask(a, one.sessionId, 'hello'), /disabled/);
  assert.deepEqual(slots(), []);
});

test('ACP discovery fails clearly without a usable credential and leaves no probe transcript', { timeout: 15000 }, async t => {
  const f = await fixture();
  writeFileSync(join(f.agent, 'models.json'), '{"providers":{}}');
  const api = await connect(f);
  t.after(async () => { try { await api.close(); } finally { await f.close(); } });
  await assert.rejects(api.call('session/new', { cwd: f.project, mcpServers: [] }), { code: -32000 });
  assert.deepEqual(readdirSync(join(f.agent, 'acp-sessions')), []);
});

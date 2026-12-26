import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { DirectToolCatalog } from '../engine/a2a/catalog.mjs';
import { callAgent } from '../engine/a2a/client.mjs';
import { serve } from '../engine/a2a/server.mjs';
import { a2aEnabled, saveA2aAccess } from '../engine/a2a/settings.mjs';
import { childClosed, scheduleTermination } from '../engine/process-tree.mjs';
import { ask, connect, fixture, launcher } from './fixtures/acp.mjs';

const token = randomBytes(32).toString('hex');
const message = { role: 'ROLE_USER', messageId: 'test', parts: [{ text: 'hello' }] };
const answer = task => task.artifacts?.flatMap(a => a.parts.map(part => part.text)).join('');
const rpc = (origin, method, params, version = '1.0') => fetch(origin + '/a2a', {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'A2A-Version': version },
  body: JSON.stringify({ jsonrpc: '2.0', id: 'test', method, params }),
}).then(res => res.json());

function configure(t, f, url) {
  saveA2aAccess(true, f.agent);
  const name = 'PI_N_TEST_A2A_' + randomBytes(8).toString('hex');
  process.env[name] = token;
  t.after(() => { delete process.env[name]; });
  writeFileSync(join(f.agent, 'a2a.json'), JSON.stringify({ agents: { peer: { url, tokenEnv: name } } }));
  return (action, fields, options) => callAgent(f.agent, { action, agent: 'peer', ...fields }, options);
}

test('A2A is opt-in, authenticated and versioned; invalid input never starts a turn', async t => {
  await assert.rejects(serve({ port: 0 }), /PI_N_A2A_TOKEN/);
  await assert.rejects(serve({ token, port: 0, mode: 'invalid' }), /Expected --mode/);
  await assert.rejects(serve({ token, port: 0, publicUrl: 'http://remote.test' }), /HTTPS/);
  let calls = 0;
  const server = await serve({ token, port: 0 }, async () => { calls++; });
  t.after(() => server.close());
  const { origin } = server;
  const card = await fetch(origin + '/.well-known/agent-card.json').then(r => r.json());
  assert.deepEqual(card.supportedInterfaces, [{ url: origin + '/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }]);
  assert.equal(card.capabilities.streaming, true);
  assert.equal(card.securitySchemes.bearer.httpAuthSecurityScheme.scheme, 'Bearer');
  assert.ok(!JSON.stringify(card).includes(token));
  for (const authorization of ['', 'Bearer ' + 'x'.repeat(token.length)]) {
    assert.equal((await fetch(origin + '/a2a', { method: 'POST', headers: { authorization } })).status, 401);
  }
  const bad = async (method, params, code, version) => {
    const result = await rpc(origin, method, params, version);
    assert.equal(result.id, 'test');
    assert.equal(result.error?.code, code, JSON.stringify(result));
  };
  await bad('SendMessage', { message }, -32009, '0.3');
  await bad('SendMessage', { message }, -32009, '');
  await bad('SendMessage', { message: { ...message, parts: [{ url: 'file:///secret' }] } }, -32005);
  await bad('SendStreamingMessage', { message: { ...message, role: 'ROLE_AGENT' } }, -32602);
  await bad('SendMessage', { message, configuration: { returnImmediately: 'false' } }, -32602);
  await bad('SendMessage', { message, configuration: { return_immediately: 'false' } }, -32602);
  await bad('SendMessage', { message, configuration: { task_push_notification_config: {} } }, -32003);
  await bad('SendStreamingMessage', { message, configuration: { accepted_output_modes: ['image/png'] } }, -32005);
  await bad('SendMessage', { message: { ...message, context_id: {} } }, -32602);
  await bad('SendMessage', { message: { ...message, parts: [{ text: 'x', media_type: 'image/png' }] } }, -32005);
  await bad('ListTasks', { history_length: -1 }, -32602);
  await bad('ListTasks', { includeArtifacts: 'false' }, -32602);
  await bad('ListTasks', { include_artifacts: 1 }, -32602);
  await bad('ListTasks', { page_size: true }, -32602);
  await bad('ListTasks', { pageToken: [] }, -32602);
  await bad('ListTasks', { context_id: [] }, -32602);
  await bad('ListTasks', { statusTimestampAfter: ['2026-01-01'] }, -32602);
  await bad('ListTasks', { contextId: 'a', context_id: 'b' }, -32602);
  await bad('GetTask', { id: 42 }, -32602);
  await bad('SubscribeToTask', { id: ['unknown'] }, -32602);
  await bad('SendMessage', { message: { ...message, referenceTaskIds: Array(17).fill('task') } }, -32602);
  await bad('SendMessage', { message, configuration: { taskPushNotificationConfig: { url: 'https://example.org' } } }, -32003);
  await bad('SendMessage', { message: { ...message, taskId: 'unknown' } }, -32001);
  await bad('GetTask', { id: 'unknown' }, -32001);
  await bad('SubscribeToTask', { id: 'unknown' }, -32001);
  await bad('message/send', { message }, -32601);
  assert.equal(calls, 0);
});

test('A2A rejects a non-string cancellation ID without stopping the matching task', async t => {
  const finish = Promise.withResolvers();
  const server = await serve({ token, port: 0 }, async ({ signal, emit }) => {
    signal.addEventListener('abort', () => finish.resolve(), { once: true });
    await finish.promise;
    emit('done');
  });
  t.after(async () => { finish.resolve(); await server.close(); });
  const { origin } = server;
  const { result: { task } } = await rpc(origin, 'SendMessage', { message, configuration: { returnImmediately: true } });
  assert.equal((await rpc(origin, 'CancelTask', { id: [task.id] })).error?.code, -32602);
  assert.equal((await rpc(origin, 'GetTask', { id: task.id })).result.status.state, 'TASK_STATE_WORKING');
  finish.resolve();
  await t.waitFor(async () => {
    const { result } = await rpc(origin, 'ListTasks', { context_id: task.contextId, include_artifacts: true });
    assert.equal(answer(result.tasks[0]), 'done');
  });
  const { result } = await rpc(origin, 'ListTasks', { contextId: task.contextId, includeArtifacts: false });
  assert.equal(result.tasks[0].artifacts, undefined);
});

test('A2A Compile describes Piⁿ as a multi-agent system on both the card and skill', async t => {
  const server = await serve({ token, port: 0, mode: 'compile' });
  t.after(() => server.close());
  const card = await fetch(server.origin + '/.well-known/agent-card.json').then(res => res.json());
  assert.match(card.description, /^Piⁿ is a multi-agent system\b/);
  assert.equal(card.skills[0].description, card.description);
});

test('A2A integration details show the local launcher and names but no destinations or credentials', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const view = (operation = 'a2a_settings', enabled) => JSON.parse(execFileSync(process.execPath, ['engine/provider-host.ts'], {
    env: { ...f.env, SECRET: token }, encoding: 'utf8',
    input: JSON.stringify({ version: 1, operation, enabled }) + '\n',
  })).result;
  writeFileSync(join(f.agent, 'a2a.json'), JSON.stringify({ agents: {
    review: { url: 'https://example.invalid', tokenEnv: 'SECRET' },
  } }));
  const original = readFileSync(join(f.agent, 'a2a.json'), 'utf8');
  assert.equal(view().enabled, false);
  assert.equal(view('configure_a2a', 'true'), undefined);
  await assert.rejects(callAgent(f.agent, { action: 'card', agent: 'review' }), /disabled/);
  assert.equal(view('configure_a2a', true).enabled, true);
  const info = view();
  assert.equal(info.enabled, true);
  assert.deepEqual(info.agents, ['review']);
  assert.equal(view('configure_a2a', false).enabled, false);
  assert.equal(readFileSync(join(f.agent, 'a2a.json'), 'utf8'), original);
  assert.ok(!existsSync(join(f.agent, 'acp.json')));
  assert.equal(info.configFile, join(f.agent, 'a2a.json'));
  assert.equal(info.cardUrl, 'http://127.0.0.1:8790/.well-known/agent-card.json');
  assert.match(info.serve, /entrypoint\.mjs' a2a serve --cwd \./);
  assert.doesNotMatch(JSON.stringify(info), /example\.invalid|SECRET/);
  assert.ok(!JSON.stringify(info).includes(token));
  assert.ok(!existsSync(join(f.agent, 'a2a-runtime')));
});

test('A2A client discovers a named agent, consumes SSE, gets and lists tasks and redacts failures', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const server = await serve({ token, port: 0 }, async ({ emit, text }) => {
    if (text === 'fail') throw new Error('provider leaked credential ' + token);
    emit('result:');
    emit(text);
  });
  t.after(() => server.close());
  const call = configure(t, f, server.origin);
  assert.deepEqual(await call('list'), ['peer']);
  assert.deepEqual(await call('tasks'), { tasks: [], nextPageToken: '', pageSize: 50, totalSize: 0 });
  assert.equal((await call('card')).skills[0].id, 'direct');
  await assert.rejects(call('send', { agent: server.origin, text: 'x' }), /Unknown/);
  const events = [];
  await call('send', { text: 'hello', contextId: 'test-context' }, { onEvent: event => events.push(event) });
  assert.equal(events[0].task.status.state, 'TASK_STATE_SUBMITTED');
  assert.equal(events[1].statusUpdate.status.state, 'TASK_STATE_WORKING');
  assert.equal(events.at(-2).artifactUpdate.lastChunk, true);
  assert.equal(events.at(-1).statusUpdate.status.state, 'TASK_STATE_COMPLETED');
  const taskId = events[0].task.id;
  const result = await call('get', { taskId });
  assert.equal(answer(result), 'result:hello');
  assert.deepEqual(result.artifacts[0].parts, [{ text: 'result:hello', mediaType: 'text/plain' }]);
  assert.equal(result.history.length, 1);
  assert.equal(result.contextId, 'test-context');
  assert.equal((await call('tasks', { contextId: result.contextId })).tasks[0].id, taskId);
  assert.equal((await rpc(server.origin, 'CancelTask', { id: taskId })).error.code, -32002);
  assert.equal((await rpc(server.origin, 'SendMessage', { message: { ...message, taskId } })).error.code, -32004);
  const failed = await call('send', { text: 'fail' });
  assert.equal(failed.task.status.state, 'TASK_STATE_FAILED');
  assert.ok(!JSON.stringify(failed).includes(token));
});

test('A2A client preserves the card and selects the first usable same-origin interface', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const paths = [];
  const peer = createServer((req, res) => {
    paths.push(req.url);
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.method === 'GET' ? card : { message: { ...message, role: 'ROLE_AGENT' } }));
  }).listen(0, '127.0.0.1');
  await once(peer, 'listening');
  t.after(() => { peer.close(); });
  const origin = `http://127.0.0.1:${peer.address().port}`;
  const card = { name: 'Multi', supportedInterfaces: [
    { protocolBinding: 'GRPC', protocolVersion: '1.0', url: 'grpc.example.invalid:443' },
    ...[origin + '/first', origin + '/second', 'https://elsewhere.invalid'].map(url =>
      ({ url, protocolVersion: '1.0', protocolBinding: 'HTTP+JSON' })),
  ] };
  const call = configure(t, f, origin);
  assert.deepEqual(await call('card'), card);
  assert.equal((await call('send', { text: 'check' })).message.role, 'ROLE_AGENT');
  assert.equal(paths.at(-1), '/first/message:send');
});

test('non-streaming A2A replies must belong to the requested task and context', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const origin = 'https://peer.invalid';
  const call = configure(t, f, origin);
  let reply;
  t.mock.method(globalThis, 'fetch', async url => Response.json(String(url).includes('.well-known') ? {
    name: 'Peer', supportedInterfaces: [{ protocolBinding: 'HTTP+JSON', protocolVersion: '1.0', url: origin }],
  } : reply));
  const task = { id: 't', contextId: 'c', status: { state: 'TASK_STATE_COMPLETED' } };
  const question = { text: 'continue', contextId: 'c', taskId: 't' };
  const agent = { ...message, role: 'ROLE_AGENT' };
  for (const wrong of [{ id: 'other' }, { contextId: 'other' }, { id: '' }, { contextId: '' }]) {
    reply = { ...task, ...wrong };
    for (const action of ['get', 'cancel']) await assert.rejects(call(action, question), /mismatch/);
    reply = { task: reply };
    await assert.rejects(call('send', question), /mismatch/);
  }
  for (const wrong of [{ taskId: 'other' }, { contextId: 'other' }]) {
    reply = { message: { ...agent, ...wrong } };
    await assert.rejects(call('send', question), /mismatch/);
  }
  for (const wrong of [{ messageId: '' }, { role: 'ROLE_USER' }, { parts: [] }, { parts: [{}] }]) {
    reply = { message: { ...agent, ...wrong } };
    await assert.rejects(call('send', question), /Invalid A2A agent message/);
  }
  reply = { tasks: [task, { ...task, id: 'second', contextId: 'other' }] };
  await assert.rejects(call('tasks', { contextId: 'c' }), /mismatch/);
  assert.equal((await call('tasks')).tasks.length, 2);
  reply = { task };
  assert.deepEqual((await call('send', question)).task, task);
  reply = { message: agent };
  assert.equal((await call('send', { text: 'hello' })).message.messageId, agent.messageId);
});

test('A2A client rejects empty, interrupted and mismatched SSE but accepts messages and paused tasks', async t => {
  const f = await fixture();
  t.after(() => f.close());
  let frames;
  const peer = createServer((req, res) => {
    req.resume();
    if (req.method === 'GET') return res.end(JSON.stringify({
      name: 'SSE', capabilities: { streaming: true },
      supportedInterfaces: [{ protocolBinding: 'HTTP+JSON', protocolVersion: '1.0', url: origin }],
    }));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''));
  }).listen(0, '127.0.0.1');
  await once(peer, 'listening');
  t.after(() => { peer.close(); });
  const origin = `http://127.0.0.1:${peer.address().port}`;
  const call = configure(t, f, origin);
  const run = (...events) => {
    frames = events;
    return call('send', { text: 'hello' }, { onEvent() {} });
  };
  const working = { task: { id: 't', contextId: 'c', status: { state: 'TASK_STATE_WORKING' } } };
  const update = (state, taskId = 't') => ({ statusUpdate: { taskId, contextId: 'c', status: { state } } });
  await assert.rejects(run(), /incomplete A2A stream/i);
  await assert.rejects(run(working), /incomplete A2A stream/i);
  await assert.rejects(run(working, update('TASK_STATE_COMPLETED', 'other')), /mismatch/i);
  await assert.rejects(run(update('TASK_STATE_COMPLETED')), /first event/i);
  await run(working, update('TASK_STATE_INPUT_REQUIRED'));
  await assert.rejects(run({ message: {} }), /Invalid A2A agent message/);
  await assert.rejects(run({ message }), /Invalid A2A agent message/);
  await run({ message: { ...message, role: 'ROLE_AGENT' } });
  const follow = () => call('send', { text: 'again', contextId: 'c' }, { onEvent() {} });
  frames = [{ message: { ...message, role: 'ROLE_AGENT', contextId: 'other' } }];
  await assert.rejects(follow(), /context mismatch/);
  frames[0].message.contextId = 'c';
  await follow();
});

test('Closing an A2A send stream does not cancel its task or leave empty artifact parts', async t => {
  const finish = Promise.withResolvers();
  const server = await serve({ token, port: 0 }, async ({ emit }) => {
    emit('only chunk');
    await finish.promise;
  });
  t.after(async () => { finish.resolve(); await server.close(); });
  const res = await fetch(server.origin + '/a2a', { method: 'POST', headers: {
    'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'A2A-Version': '1.0',
  }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendStreamingMessage', params: { message } }) });
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  while (!text.includes('\n\n')) {
    const { done, value } = await reader.read();
    assert.ok(!done);
    text += value;
  }
  const id = JSON.parse(text.split('\n')[0].slice(6)).result.task.id;
  await reader.cancel();
  finish.resolve();
  await t.waitFor(async () => {
    const { result } = await rpc(server.origin, 'GetTask', { id });
    assert.equal(result.status.state, 'TASK_STATE_COMPLETED');
    assert.deepEqual(result.artifacts[0].parts.map(p => p.text), ['only chunk']);
  });
});

test('A2A client refuses cleartext remote URLs, redirects and cross-origin credential forwarding', async t => {
  const f = await fixture();
  t.after(() => f.close());
  let forwarded = 0;
  const sink = createServer((req, res) => { forwarded++; res.end(); }).listen(0, '127.0.0.1');
  await once(sink, 'listening');
  const url = `http://127.0.0.1:${sink.address().port}/a2a`;
  const source = createServer((req, res) => {
    if (req.url === '/redirect') res.writeHead(307, { location: url });
    res.end(JSON.stringify({ supportedInterfaces: [{ url, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] }));
  }).listen(0, '127.0.0.1');
  await once(source, 'listening');
  t.after(() => { sink.close(); source.close(); });
  const origin = `http://127.0.0.1:${source.address().port}`;
  for (const address of ['http://example.org', origin + '/redirect', origin]) {
    const call = configure(t, f, address);
    await assert.rejects(call('send', { text: 'private' }), /HTTPS|fetch failed|Cross-origin/);
  }
  assert.equal(forwarded, 0);
});

test('Pi delegates through the configured A2A tool to a 1.0 HTTP+JSON peer only after approval', { timeout: 60000 }, async t => {
  const f = await fixture();
  const received = [];
  const peer = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = Buffer.concat(chunks).toString();
    received.push({ url: req.url, headers: req.headers, body: data && JSON.parse(data) });
    res.setHeader('Content-Type', 'application/a2a+json');
    if (req.method === 'GET') res.end(JSON.stringify({
      name: 'Reviewer', supportedInterfaces: [{ url: origin, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }],
      capabilities: {}, defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'],
    }));
    else res.end(JSON.stringify({ message: { role: 'ROLE_AGENT', messageId: 'answer', parts: [{ text: 'peer-response' }] } }));
  }).listen(0, '127.0.0.1');
  await once(peer, 'listening');
  t.after(async () => { peer.close(); await f.close(); });
  const origin = `http://127.0.0.1:${peer.address().port}`;
  saveA2aAccess(true, f.agent);
  f.env.REVIEWER_TOKEN = token;
  writeFileSync(join(f.agent, 'extensions.json'), JSON.stringify({ codeMode: 'off', overrides: {} }));
  writeFileSync(join(f.agent, 'a2a.json'), JSON.stringify({ agents: { reviewer: { url: origin, tokenEnv: 'REVIEWER_TOKEN' } } }));
  const api = await connect(f);
  const { sessionId } = await api.call('session/new', { cwd: f.project, mcpServers: [] });
  await ask(api, sessionId, 'delegate-proof');
  assert.ok(f.requests[0].tools.some(tool => tool.function.name === 'a2a'));
  assert.equal(api.approvals[0].toolCall.name, 'a2a');
  assert.equal(received.length, 0);
  f.allow = true;
  await ask(api, sessionId, 'delegate-proof approved');
  assert.deepEqual(received.map(r => r.url), ['/.well-known/agent-card.json', '/message:send']);
  assert.ok(received.every(r => r.headers['a2a-version'] === '1.0' && r.headers.authorization === 'Bearer ' + token));
  assert.deepEqual(received[1].body.message.parts, [{ text: 'Check this change' }]);
  assert.match(JSON.stringify(f.requests.at(-1).messages.at(-1)), /peer-response/);
  assert.ok(!JSON.stringify([f.requests, api.updates, api.approvals]).includes(token));
});

for (const codeMode of ['on', 'only', 'auto']) {
  test(`A2A stays deferred in Code Mode ${codeMode} but tools.a2a is callable`, { timeout: 45000 }, async t => {
    const f = await fixture();
    t.after(() => f.close());
    f.allow = true;
    saveA2aAccess(true, f.agent);
    writeFileSync(join(f.agent, 'extensions.json'), JSON.stringify({ codeMode, overrides: {} }));
    if (codeMode === 'auto') writeFileSync(join(f.agent, 'settings.json'), JSON.stringify({ defaultTools: ['codemode', 'read'] }));
    writeFileSync(join(f.agent, 'a2a.json'), JSON.stringify({ agents: { reviewer: { url: 'https://example.invalid' } } }));
    const api = await connect(f);
    const { sessionId } = await api.call('session/new', { cwd: f.project, mcpServers: [] });
    await ask(api, sessionId, 'a2a-discovery-proof');
    const first = f.requests[0];
    assert.ok(first.tools.some(tool => tool.function.name === 'codemode'));
    assert.ok(!first.tools.some(tool => tool.function.name === 'a2a'));
    assert.doesNotMatch(JSON.stringify(first.messages.filter(m => m.role === 'system')), /tools\.a2a|List configured remote agents|Delegate to a configured A2A agent/);
    const result = JSON.stringify(f.requests.at(-1).messages.at(-1));
    assert.match(result, /reviewer/);
    assert.match(result, /List configured remote agents/);
    saveA2aAccess(false, f.agent);
    await ask(api, sessionId, 'a2a-discovery-proof again');
    assert.match(JSON.stringify(f.requests.at(-1).messages.at(-1)), /A2A is disabled/);
  });
}

test('A2A access switch gates standalone launch and the live listener without changing credentials', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const cli = (...args) => execFileSync(process.execPath, [launcher, 'a2a', ...args], {
    cwd: f.home, env: f.env, encoding: 'utf8', stdio: 'pipe', timeout: 10000,
  });
  assert.throws(() => cli('serve', '--cwd', f.project), /A2A is disabled/);
  cli('--enable');
  const server = await serve({ token, port: 0, enabled: () => a2aEnabled(f.agent) }, async () => {});
  t.after(() => server.close());
  const card = () => fetch(server.origin + '/.well-known/agent-card.json');
  assert.equal((await card()).status, 200);
  cli('--disable');
  assert.equal((await card()).status, 403);
  assert.equal((await fetch(server.origin + '/a2a', { method: 'POST', headers: { authorization: 'Bearer ' + token } })).status, 403);
});

async function launch(t, f, ...args) {
  saveA2aAccess(true, f.agent);
  const processArgs = [launcher, 'a2a', 'serve', '--port', '0', '--cwd', f.project, '--model', 'fixture/small', ...args];
  const child = spawn(process.execPath, processArgs, { cwd: f.home, env: { ...f.env, PI_N_A2A_TOKEN: token } });
  const closed = childClosed(child);
  let stderr = '';
  child.stderr.on('data', bytes => { stderr += bytes; });
  t.after(async () => {
    try {
      child.kill('SIGTERM');
      await scheduleTermination(child, closed, { graceMs: 5000 });
    } finally { await f.close(); }
  });
  for await (const line of createInterface({ input: child.stdout })) {
    const origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (origin) return configure(t, f, origin);
  }
  assert.fail(stderr);
}

test('A2A Direct prioritizes only available core tools on each refresh', () => {
  const catalog = new DirectToolCatalog();
  catalog.update(['web_search', 'write', 'a2a', 'edit', 'read', 'bash', 'codemode', 'bash', 'search']);
  assert.deepEqual(catalog.names, ['codemode', 'bash', 'read', 'edit', 'write', 'web_search', 'a2a', 'search']);
  catalog.update(['search', 'a2a', 'write', 'read']);
  assert.deepEqual(catalog.names, ['read', 'write', 'a2a', 'search']);
});

test('A2A Direct declares the standalone tool without Code Mode or MCP and advertises only reachable tools', { timeout: 45000 }, async t => {
  const f = await fixture();
  writeFileSync(join(f.agent, 'extensions.json'), JSON.stringify({ codeMode: 'auto', overrides: {} }));
  writeFileSync(join(f.agent, 'settings.json'), JSON.stringify({ extensions: ['-builtin:codemode', '-builtin:mcp'] }));
  writeFileSync(join(f.agent, 'a2a.json'), JSON.stringify({ agents: { review: { url: 'https://example.invalid' } } }));
  mkdirSync(join(f.agent, 'extensions'), { recursive: true });
  writeFileSync(join(f.agent, 'extensions', 'deferred.ts'), `
    export default function(pi) {
      pi.registerTool({ name: 'deferred_only', exposure: 'deferred', label: 'Deferred', description: 'Needs search',
        parameters: { type: 'object', properties: {} }, async execute() { throw new Error('not called'); } });
    }
  `);
  const call = await launch(t, f);
  const checkCard = async () => {
    const { description } = await call('card');
    assert.match(description, /\ba2a\b/);
    assert.doesNotMatch(description, /\b(codemode|tool_search|deferred_only)\b/);
  };
  await checkCard();
  assert.equal((await call('send', { text: 'hello' })).task.status.state, 'TASK_STATE_COMPLETED');
  const names = f.requests[0].tools.map(tool => tool.function.name);
  assert.ok(names.includes('a2a'));
  assert.ok(!names.some(name => ['codemode', 'tool_search', 'deferred_only'].includes(name)));
  await checkCard();
});

test('A2A Direct advertises the live tool set without inference and executes workspace tools by default', { timeout: 60000 }, async t => {
  const f = await fixture();
  mkdirSync(join(f.agent, 'extensions'), { recursive: true });
  writeFileSync(join(f.agent, 'extensions', 'review.ts'), `
    export default function(pi) {
      for (const [name, exposure] of [['review_patch', 'direct'], ['private_review', 'hidden']]) {
        pi.registerTool({ name, exposure, label: name, description: 'private description',
          parameters: { type: 'object', properties: {} }, async execute() { throw new Error('not called'); } });
      }
    }
  `);
  const stub = join(f.home, 'docs.mjs');
  writeFileSync(stub, `
    import { createInterface } from 'node:readline';
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) continue;
      if (method === 'tools/list') await new Promise(resolve => setTimeout(resolve, 400));
      const result = method === 'initialize'
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'docs', version: '1' } }
        : { tools: ['lookup', 'secret'].map(name => ({ name, inputSchema: { type: 'object' } })) };
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    }
  `);
  const server = { command: process.execPath, args: [stub], toolExposure: { secret: 'hidden' } };
  const config = join(f.agent, 'mcp.json');
  writeFileSync(config, JSON.stringify({ mcpServers: {
    docs: server, external: { ...server, exposure: 'direct' }, disabled: { ...server, enabled: false },
  } }));
  const call = await launch(t, f);
  const readNames = async () => {
    const card = await call('card');
    assert.equal(card.description, card.skills[0].description);
    const prefix = 'Piⁿ is a general-purpose coding agent with available tools: ';
    assert.ok(card.description.startsWith(prefix), card.description);
    const names = card.description.slice(prefix.length, -1).split(', ');
    assert.deepEqual(names.slice(0, 6), ['codemode', 'bash', 'read', 'edit', 'write', 'web_search']);
    assert.deepEqual(names.slice(6), [...names.slice(6)].sort());
    assert.equal(names.length, new Set(names).size);
    assert.doesNotMatch(JSON.stringify(card), /private_review|private description|__secret|mcp__disabled|docs\.mjs/);
    return names;
  };
  const names = await readNames();
  for (const name of ['read', 'write', 'bash', 'review_patch', 'mcp__docs__lookup', 'mcp__external__lookup']) {
    assert.ok(names.includes(name), `Missing ${name} in ${names}`);
  }
  assert.equal(f.requests.length, 0);
  assert.ok(!existsSync(join(f.agent, 'a2a-sessions')));
  writeFileSync(config, JSON.stringify({ mcpServers: { docs: server } }));
  assert.deepEqual(await readNames(), names, 'public card reads must not start new workers');
  const { task } = await call('send', { text: 'write-proof' });
  assert.equal(answer(task), 'Piⁿ:written');
  assert.equal(readFileSync(join(f.project, 'proof.txt'), 'utf8'), 'Piⁿ ACP ✓\n');
  const updated = await readNames();
  assert.ok(!updated.includes('mcp__external__lookup'));
  assert.ok(updated.includes('mcp__docs__lookup'), 'fast turns keep tools from slow MCP servers');
  assert.ok(updated.includes('a2a'), 'the client configuration created after launch is now visible');
});

test('A2A Direct launches without ACP, continues context, subscribes and cancels the real Pi worker', { timeout: 90000 }, async t => {
  const f = await fixture();
  const call = await launch(t, f);
  const { task } = await call('send', { text: '/reload', contextId: '../../not-a-session' });
  assert.equal(task.status.state, 'TASK_STATE_COMPLETED', JSON.stringify(task));
  assert.equal(answer(task), 'Piⁿ:hello');
  assert.ok(f.requests[0].tools.some(tool => tool.function.name === 'bash'));
  assert.equal(task.contextId, '../../not-a-session');
  assert.ok(!existsSync(join(f.agent, 'acp.json')));
  const next = await call('send', { text: 'again', contextId: task.contextId });
  assert.notEqual(next.task.id, task.id);
  assert.match(JSON.stringify(f.requests[1].messages), /Piⁿ:hello/);
  const pending = await call('send', { text: 'hold-open', returnImmediately: true });
  assert.equal(pending.task.status.state, 'TASK_STATE_SUBMITTED');
  const taskId = pending.task.id;
  await f.waiting;
  assert.equal((await call('get', { taskId })).status.state, 'TASK_STATE_WORKING');
  assert.equal((await call('send', { text: 'busy' })).task.status.state, 'TASK_STATE_REJECTED');
  const ready = Promise.withResolvers();
  const events = [];
  const live = call('subscribe', { taskId }, { onEvent: event => { events.push(event); ready.resolve(); } });
  await Promise.race([ready.promise, live]);
  assert.equal((await call('cancel', { taskId })).status.state, 'TASK_STATE_CANCELED');
  await live;
  assert.equal(events[0].task.id, taskId);
  assert.equal(events.at(-1).statusUpdate.status.state, 'TASK_STATE_CANCELED');
  assert.equal((await call('get', { taskId })).status.state, 'TASK_STATE_CANCELED');
  assert.equal((await call('cancel', { taskId })).status.state, 'TASK_STATE_CANCELED');
});

const binary = process.platform === 'win32' ? 'pi-n.exe' : 'pi-n';
test('A2A Compile retries write-back only for a single explicit part in the failed context', {
  timeout: 120000, skip: !['debug', 'release'].some(dir => existsSync(join('backend/target', dir, binary))),
}, async t => {
  const f = await fixture();
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=a2a@localhost', ...args],
    { cwd: f.project, env: f.env, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('commit', '--allow-empty', '-qm', 'initial');
  const call = await launch(t, f, '--mode', 'compile');
  const send = async (text, contextId) => (await call('send', { text, contextId })).task;
  const retry = '/retry-publication';
  const delivered = join(f.project, 'compiled.txt');
  f.onNodeStart = () => git('switch', '-qc', 'other');
  const failed = await send('compile-proof private-proof');
  const { contextId } = failed;
  assert.equal(failed.status.state, 'TASK_STATE_FAILED');
  assert.match(failed.status.message.parts[0].text, /write-back failed.*\/retry-publication.*contextId/i);
  assert.doesNotMatch(JSON.stringify(failed), /refs\/heads|Source branch|NODE_ACTION|private node/);
  git('switch', '-q', 'main');
  const calls = f.requests.length;
  const { origin } = new URL((await call('card')).supportedInterfaces[0].url);
  const multipart = await rpc(origin, 'SendMessage', {
    message: { ...message, contextId, parts: [{ text: retry }, { text: ' ' }] },
  });
  assert.equal(multipart.result.task.status.state, 'TASK_STATE_FAILED');
  assert.equal((await send(retry, 'unrelated')).status.state, 'TASK_STATE_FAILED');
  assert.equal((await send('follow-up', contextId)).status.state, 'TASK_STATE_FAILED');
  assert.equal(f.requests.length, calls);
  assert.ok(!existsSync(delivered));
  const resumed = await send(retry, contextId);
  assert.equal(resumed.status.state, 'TASK_STATE_COMPLETED', JSON.stringify(resumed));
  assert.match(answer(resumed), /Planner:reviewed/);
  assert.match(readFileSync(delivered, 'utf8'), /compiled|Executed/);
  const review = f.requests.slice(calls);
  assert.equal(review.length, 4, 'read requirements, verify delivery, submit evidence, reply');
  assert.ok(review.every(request => JSON.stringify(request.messages.findLast(m => m.role === 'user').content)
    .includes('All nodes are completed')), 'a retry must never rerun a worker');
  assert.match(JSON.stringify(review.at(-1).messages.at(-1).content), /submitted/);
  assert.equal((await send(retry, contextId)).status.state, 'TASK_STATE_FAILED');
  assert.equal((await send('follow-up', contextId)).status.state, 'TASK_STATE_COMPLETED');
});

test('A2A Compile retries only the outstanding review after a follow-up in its original context', {
  timeout: 120000, skip: !['debug', 'release'].some(dir => existsSync(join('backend/target', dir, binary))),
}, async t => {
  const f = await fixture();
  const call = await launch(t, f, '--mode', 'compile');
  const send = async (text, contextId) => (await call('send', { text, contextId })).task;
  const retry = '/retry-review';
  let starts = 0;
  f.onNodeStart = () => { starts++; };
  f.omitReviewEvidence = true;
  const failed = await send('compile-proof');
  const { contextId } = failed;
  assert.equal(failed.status.state, 'TASK_STATE_FAILED');
  assert.match(failed.status.message.parts[0].text, /review is incomplete.*\/retry-review.*contextId/i);
  assert.doesNotMatch(JSON.stringify(failed), /review_goals|NODE_ACTION|private node/);
  f.omitReviewEvidence = false;
  const calls = f.requests.length;
  assert.equal((await send(retry, 'unknown')).status.state, 'TASK_STATE_FAILED');
  assert.equal(f.requests.length, calls);
  // ACP-only commands are ordinary peer text, even in an incomplete review.
  const followup = await send('/timeout 60s', contextId);
  assert.equal(followup.status.state, 'TASK_STATE_FAILED');
  assert.match(followup.status.message.parts[0].text, /\/retry-review/);
  const { origin } = new URL((await call('card')).supportedInterfaces[0].url);
  const multipart = await rpc(origin, 'SendMessage', {
    message: { ...message, contextId, parts: [{ text: retry }, { text: ' ' }] },
  });
  assert.equal(multipart.result.task.status.state, 'TASK_STATE_FAILED');
  const before = f.requests.length;
  const reviewed = await send(retry, contextId);
  assert.equal(reviewed.status.state, 'TASK_STATE_COMPLETED', JSON.stringify(reviewed));
  assert.match(answer(reviewed), /Planner:reviewed/);
  assert.equal(f.requests.length, before + 4);
  const requirements = JSON.parse(f.requests[before + 1].messages.at(-1).content).items;
  assert.deepEqual(requirements.map(item => item.text), ['compile-proof', '/timeout 60s', retry],
    'only submitted text becomes a goal, including the literal multipart message');
  assert.equal(starts, 1);
  assert.equal((await send(retry, contextId)).status.state, 'TASK_STATE_FAILED');
  assert.equal(f.requests.length, before + 4);
});

test('A2A Compile runs the native graph and only publishes Planner text', {
  timeout: 120000, skip: !['debug', 'release'].some(dir => existsSync(join('backend/target', dir, binary))),
}, async t => {
  const f = await fixture();
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=a2a@localhost', ...args],
    { cwd: f.project, env: f.env, stdio: 'pipe' });
  git('init', '-q');
  git('commit', '--allow-empty', '-qm', 'initial');
  // Discovery must also work in the private runtime, without connecting to a peer.
  writeFileSync(join(f.agent, 'a2a.json'), JSON.stringify({ agents: { review: { url: 'https://example.invalid' } } }));
  const call = await launch(t, f, '--mode', 'compile');
  assert.equal((await call('card')).skills[0].id, 'compile');
  const { task } = await call('send', { text: 'compile-proof' });
  assert.equal(task.status.state, 'TASK_STATE_COMPLETED', JSON.stringify(task));
  assert.match(answer(task), /Planner:reviewed/);
  assert.ok(f.requests.some(r => r.tools?.some(tool => tool.function.name === 'a2a') &&
    r.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes('NODE_ACTION'))));
  assert.doesNotMatch(JSON.stringify(task), /private node|NODE_ACTION/);
  assert.match(readFileSync(join(f.project, 'compiled.txt'), 'utf8'), /compiled|Executed/);
});

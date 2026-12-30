import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Task } from '@a2a-js/sdk';
import { DirectToolCatalog } from '../engine/a2a/catalog.mjs';
import { PiRpc } from '../engine/headless/pi-rpc.mjs';
import { TaskStore } from '../engine/a2a/store.mjs';
import { compileResult, directResult, turnError } from '../engine/acp/result.mjs';
import entries from './fixtures/entry-results.json' with { type: 'json' };
import { callAgent } from '../engine/a2a/client.mjs';
import { serve } from '../engine/a2a/server.mjs';
import { a2aEnabled, saveA2aAccess } from '../engine/a2a/settings.mjs';
import { childClosed, scheduleTermination } from '../engine/process-tree.mjs';
import { ask, connect, fixture, launcher, nativeCompile } from './fixtures/acp.mjs';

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
  return (action, fields, options) => callAgent(f.agent, { action, agent: action === 'list' ? undefined : 'peer', ...fields }, options);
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

test('A2A receipts deduplicate in flight and after restart, retain contexts and reject conflicting sends', { timeout: 10000 }, async t => {
  const f = await fixture();
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const options = { token, port: 0, cwd: f.project, directory: f.agent };
  const sessions = [];
  const run = async ({ store, contextId, emit, text, progress }) => {
    sessions.push(store.session(contextId).id);
    entered.resolve();
    progress('planning', { phase: 'planning' });
    await gate.promise;
    emit(text);
    return { stopReason: 'end_turn' };
  };
  let server = await serve(options, run);
  t.after(async () => { gate.resolve(); await server?.close(); await f.close(); });
  const send = (id, text = 'work', { returnImmediately = false, contextId = 'thread' } = {}) => rpc(server.origin, 'SendMessage', {
    message: { ...message, contextId, messageId: id, parts: [{ text }] },
    configuration: { returnImmediately },
  });
  const first = send('one');
  await entered.promise;
  const duplicate = await send('one', 'work', { returnImmediately: true });
  assert.equal((await send('one', 'different')).error.code, -32602);
  gate.resolve();
  const { result: { task } } = await first;
  assert.equal(duplicate.result.task.id, task.id);
  assert.equal(answer(task), 'work');
  assert.ok(task.history.some(item => item.parts[0].text === 'planning'));
  await server.close();
  server = await serve(options, run);
  assert.equal((await send('one')).result.task.id, task.id);
  assert.equal(sessions.length, 1);
  assert.equal((await rpc(server.origin, 'GetTask', { id: task.id })).result.status.state, 'TASK_STATE_COMPLETED');
  const second = (await send('two', 'follow-up')).result.task;
  assert.notEqual(second.id, task.id);
  assert.equal(second.contextId, task.contextId);
  assert.equal(sessions[0], sessions[1]);
  const other = (await send('three', 'unrelated', { contextId: 'other-thread' })).result.task;
  assert.equal(other.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(sessions.length, 3);
  assert.notEqual(sessions[0], sessions[2]);

  const page = async pageToken => (await rpc(server.origin, 'ListTasks', {
    contextId: 'thread', includeArtifacts: true, pageSize: 1, pageToken,
  })).result;
  const firstPage = await page();
  assert.equal(firstPage.totalSize, 2);
  assert.equal(firstPage.tasks.length, 1);
  assert.ok(firstPage.nextPageToken);
  const lastPage = await page(firstPage.nextPageToken);
  assert.equal(lastPage.tasks.length, 1);
  assert.ok(!lastPage.nextPageToken);
  // Timestamps can tie. Check exactly which receipts and answers survived, not their tie-break order.
  const items = [...firstPage.tasks, ...lastPage.tasks];
  assert.deepEqual(new Map(items.map(item => [item.id, answer(item)])),
    new Map([[task.id, 'work'], [second.id, 'follow-up']]));
});

function historyDirectory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-n-a2a-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('A2A restart fails interrupted tasks without losing the receipt or partial output', async t => {
  const path = join(historyDirectory(t), 'interrupted.sqlite');
  const store = new TaskStore(path);
  try {
    store.reserve(message);
    const task = { id: 'id', contextId: 'ctx', status: { state: 'TASK_STATE_WORKING' } };
    store.admit(Task.fromJSON(task), message.messageId);
    await store.save(Task.fromJSON({ ...task, artifacts: [{ artifactId: 'answer', parts: [{ text: 'partial' }] }] }));
  } finally { store.close(); }
  const recovered = new TaskStore(path);
  try {
    assert.equal(recovered.reserve(message).duplicate, 'id');
    const interrupted = Task.toJSON(await recovered.load('id'));
    assert.equal(interrupted.status.state, 'TASK_STATE_FAILED');
    assert.equal(answer(interrupted), 'partial');
  } finally { recovered.close(); }
});

test('A2A refuses unsupported SQLite versions and non-databases without changing the originals', t => {
  const dir = historyDirectory(t);
  const path = join(dir, 'future.sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA user_version = 999; CREATE TABLE history(value TEXT); INSERT INTO history VALUES('keep me')");
  } finally { db.close(); }
  const before = readFileSync(path);
  assert.throws(() => new TaskStore(path).close(), /Unsupported A2A history format/);
  assert.deepEqual(readFileSync(path), before);

  const unknown = join(dir, 'unknown.sqlite');
  writeFileSync(unknown, 'unknown-history-format');
  assert.throws(() => new TaskStore(unknown).close(), { code: 'ERR_SQLITE_ERROR' });
  assert.equal(readFileSync(unknown, 'utf8'), 'unknown-history-format');
});

test('A2A storage failure releases retries, stops admission and preserves the receipt for recovery', { timeout: 5000 }, async t => {
  const path = join(historyDirectory(t), 'write-failure.sqlite');
  const store = new TaskStore(path);
  try {
    const task = Task.fromJSON({ id: 'original', contextId: 'thread', status: { state: 'TASK_STATE_WORKING' } });
    store.reserve(message);
    store.admit(task, message.messageId);
    const waiting = assert.rejects(store.wait(task.id), /history write failed/);
    const other = { ...message, messageId: 'not-admitted-yet' };
    store.reserve(other);
    const pending = store.reserve(other).duplicate;
    store.db.exec('PRAGMA query_only=ON');
    await assert.rejects(store.save(Task.fromJSON({ id: task.id, contextId: task.contextId,
      status: { state: 'TASK_STATE_COMPLETED' } })), /history write failed/);
    await waiting;
    assert.equal(await pending, null);
    await assert.rejects(store.load(task.id), /history write failed/);
    assert.throws(() => store.reserve({ ...message, messageId: 'different' }), /history write failed/);
    await store.drain();
  } finally { store.close(); }
  const recovered = new TaskStore(path);
  try {
    assert.equal(recovered.reserve(message).duplicate, 'original');
    assert.equal(Task.toJSON(await recovered.load('original')).status.state, 'TASK_STATE_FAILED');
  } finally { recovered.close(); }
});

test('A2A graceful shutdown drains the cancellation of an asynchronous turn before releasing the store', { timeout: 10000 }, async t => {
  const f = await fixture();
  t.after(() => f.close());
  const options = { cwd: f.project, directory: f.agent, token, port: 0 };
  const server = await serve(options, async ({ signal }) => {
    await once(signal, 'abort');
    return { stopReason: 'cancelled' };
  });
  const { result: { task } } = await rpc(server.origin, 'SendMessage', { message, configuration: { returnImmediately: true } });
  await server.close();
  const reopened = await serve(options, async () => assert.fail('must not restart the task'));
  try {
    const { result } = await rpc(reopened.origin, 'GetTask', { id: task.id });
    assert.equal(result.status.state, 'TASK_STATE_CANCELED');
  } finally { await reopened.close(); }
});

test('A2A recovery refuses contradictory task rows and rolls back earlier recovery changes', t => {
  const path = join(historyDirectory(t), 'inconsistent.sqlite');
  const original = new TaskStore(path);
  for (const id of ['running', 'delivered']) {
    const messageId = 'msg-' + id;
    original.reserve({ ...message, messageId });
    original.admit(Task.fromJSON({ id, contextId: 'ctx', status: { state: 'TASK_STATE_WORKING' } }), messageId);
  }
  original.db.exec("UPDATE tasks SET body=json_set(body,'$.status.state','TASK_STATE_COMPLETED') WHERE id='delivered'");
  const rows = db => db.prepare('SELECT * FROM tasks ORDER BY id').all();
  const before = rows(original.db);
  original.close();
  assert.throws(() => { new TaskStore(path).close(); }, /Invalid stored A2A task/);
  const reader = new DatabaseSync(path, { readOnly: true });
  try { assert.deepEqual(rows(reader), before); } finally { reader.close(); }
});

test('A2A subscriptions deliver live status and the final snapshot without redispatch', { timeout: 10000 }, async t => {
  const f = await fixture();
  const gate = Promise.withResolvers();
  let runs = 0;
  const server = await serve({ token, port: 0 }, async ({ progress, emit }) => {
    runs++;
    progress('work in progress');
    await gate.promise;
    emit('finished');
    return { stopReason: 'end_turn' };
  });
  t.after(async () => { gate.resolve(); await server.close(); await f.close(); });
  const call = configure(t, f, server.origin);
  const input = { messageId: 'client-retry-id', text: 'test' };
  const { task } = await call('send', { ...input, returnImmediately: true });
  const started = Promise.withResolvers();
  const retry = call('send', input, { onEvent: event => { if (event.task) started.resolve(event.task); } });
  const initial = await Promise.race([started.promise, retry]);
  assert.equal(initial.id, task.id);
  const events = [];
  const result = await call('subscribe', { taskId: task.id }, { snapshot: true, onEvent: event => {
    events.push(event);
    if (event.task) gate.resolve();
  } });
  await retry;
  assert.equal(initial.history, undefined, 'an active retry must respect historyLength: 0');
  assert.equal(events.at(-1).statusUpdate.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(answer(result), 'finished');
  assert.ok(result.history.some(m => m.parts[0].text === 'work in progress'));
  const replay = [];
  await call('send', input, { onEvent: event => replay.push(event) });
  assert.equal(replay[0].task.id, task.id);
  assert.equal(answer(replay[0].task), 'finished');
  assert.equal(runs, 1);
});

test('A2A queue releases canceled slots and runs remaining tasks serially in FIFO order', async t => {
  const running = Promise.withResolvers();
  const queued = Promise.withResolvers();
  const started = [];
  const server = await serve({ token, port: 0, queue: 2 }, async ({ text, emit }) => {
    started.push(text);
    if (text === 'running') await running.promise;
    if (text === 'queued') await queued.promise;
    emit('done');
    return { stopReason: 'end_turn' };
  });
  t.after(async () => { running.resolve(); queued.resolve(); await server.close(); });
  const send = async text => (await rpc(server.origin, 'SendMessage', {
    message: { ...message, messageId: text, parts: [{ text }] }, configuration: { returnImmediately: true },
  })).result.task.id;
  const state = async id => (await rpc(server.origin, 'GetTask', { id })).result.status.state;
  const first = await send('running');
  const second = await send('queued');
  const canceled = await send('cancel');
  const rejected = await send('full');
  await t.waitFor(async () => assert.equal(await state(rejected), 'TASK_STATE_REJECTED'));
  assert.equal(await state(second), 'TASK_STATE_SUBMITTED');
  assert.equal((await rpc(server.origin, 'CancelTask', { id: canceled })).result.status.state, 'TASK_STATE_CANCELED');
  assert.equal(await send('full'), rejected, 'retrying a rejected message must not claim the freed slot');
  const replacement = await send('replacement');
  assert.equal(await state(replacement), 'TASK_STATE_SUBMITTED');
  assert.deepEqual(started, ['running']);

  running.resolve();
  await t.waitFor(async () => assert.equal(await state(second), 'TASK_STATE_WORKING'));
  assert.equal(await state(replacement), 'TASK_STATE_SUBMITTED');
  assert.deepEqual(started, ['running', 'queued']);
  queued.resolve();
  await t.waitFor(async () => assert.equal(await state(replacement), 'TASK_STATE_COMPLETED'));
  assert.deepEqual(started, ['running', 'queued', 'replacement']);
  assert.equal(await state(first), 'TASK_STATE_COMPLETED');
  assert.equal(await state(second), 'TASK_STATE_COMPLETED');
  assert.equal(await state(canceled), 'TASK_STATE_CANCELED');
  assert.equal(await state(rejected), 'TASK_STATE_REJECTED');
});

test('A2A rejects a non-string cancellation ID without stopping the matching task', async t => {
  const finish = Promise.withResolvers();
  const server = await serve({ token, port: 0 }, async ({ signal, emit }) => {
    signal.addEventListener('abort', () => finish.resolve(), { once: true });
    await finish.promise;
    emit('done');
    return { stopReason: 'end_turn' };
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

function compileTurn(frame) {
  try {
    return { stopReason: compileResult(frame) };
  } catch (error) {
    return turnError(error);
  }
}

// A completed Run needs text for an A2A artifact; partial text never suffices.
test('A2A and ACP entry matrix follows native results rather than streamed claims', async t => {
  const cases = entries;
  const diagnostic = 'private error: /retry-publication /retry-review';
  const acp = new Map();
  const server = await serve({ token, port: 0, mode: 'compile' }, async ({ text, emit }) => {
    if (text === 'lost') { emit('success'); return; }
    const frame = cases[text === 'silent' ? 'verified' : text].frame;
    if (text !== 'silent') emit('success');
    const result = compileTurn(frame.type === 'error' ? { ...frame, error: diagnostic } : frame);
    acp.set(text, result);
    return result;
  });
  t.after(() => server.close());
  const send = async text => (await rpc(server.origin, 'SendMessage', { message: {
    ...message, messageId: text, parts: [{ text }],
  } })).result.task;
  for (const [name, { status, frame }] of Object.entries(cases)) {
    const task = await send(name);
    const response = acp.get(name);
    const success = status === 'completed', stopped = status === 'stopped';
    assert.equal(response.stopReason, success ? 'end_turn' : stopped ? 'cancelled' : 'error', name);
    assert.equal(task.status.state, success ? 'TASK_STATE_COMPLETED' : stopped ? 'TASK_STATE_CANCELED' : 'TASK_STATE_FAILED', name);
    assert.doesNotMatch(JSON.stringify(task), /private error|failureKind/);
    if (response.error) {
      const { type, ...data } = frame;
      assert.deepEqual(response.error.data, data, name);
      const hint = task.status.message.parts[0].text;
      assert.equal(response.error.message, diagnostic, name);
      assert.ok(!hint.includes('/retry-review'), name);
      assert.equal(hint.includes('/retry-publication'), frame.code === 'publication_failed', name);
    }
  }
  assert.equal((await send('silent')).status.state, 'TASK_STATE_FAILED');
  assert.equal(acp.get('silent').stopReason, 'end_turn');
  assert.equal((await send('lost')).status.state, 'TASK_STATE_FAILED');
});

test('A2A strict Compile terminal fails contradictory frames despite streamed success', async t => {
  const frames = {
    blocked: { type: 'complete', code: 'review_blocked', reason: 'paused' },
    failed: { type: 'complete', failureKind: 'protocol' },
    stopped: { type: 'stopped', code: 'review_incomplete' },
    diagnostic: { type: 'complete', error: 'private /retry-review' },
  };
  const server = await serve({ token, port: 0, mode: 'compile' }, async ({ text, emit }) => {
    emit('success');
    return compileTurn(frames[text]);
  });
  t.after(() => server.close());
  for (const text of Object.keys(frames)) {
    const { result: { task } } = await rpc(server.origin, 'SendMessage', { message: {
      ...message, messageId: text, parts: [{ text }],
    } });
    assert.equal(answer(task), 'success', text);
    assert.equal(task.status.state, 'TASK_STATE_FAILED', text);
    assert.match(task.status.message.parts[0].text, /execution failed/, text);
    assert.doesNotMatch(JSON.stringify(task.status), /private|retry|paused|review|protocol/i, text);
  }
});

test('A2A never advertises a review or retry from a provider exception or invalid terminal data', async t => {
  const secret = 'private diagnostic /retry-review /retry-publication';
  const spoof = Object.assign(new Error(secret), { data: { code: 'review_incomplete' } });
  const server = await serve({ token, port: 0 }, async ({ text }) => {
    if (text === 'thrown') throw spoof;
    if (text === 'provider') return turnError(spoof);
    if (text === 'forged') return { stopReason: 'error', error: spoof };
    try {
      if (text === 'tool') directResult({ cancellation: new AbortController(), toolFailed: true });
      return compileTurn({ type: 'error', error: secret, ...JSON.parse(text) });
    } catch (error) {
      return turnError(error);
    }
  });
  t.after(() => server.close());
  for (const input of [
    'thrown', 'provider', 'forged', 'tool',
    { code: 'review_blocked' }, { code: 'review_blocked', reason: secret },
    { code: 'review_blocked', reason: ['paused'] }, { code: 'review_blocked', reason: '__proto__' },
    { code: 'review_incomplete', reason: 'paused' }, { code: 'publication_failed', failureKind: 'protocol' },
    { code: secret, reason: 'paused' }, { code: 'execution_failed', failureKind: secret },
  ]) {
    const text = typeof input === 'string' ? input : JSON.stringify(input);
    const { result: { task } } = await rpc(server.origin, 'SendMessage', { message: { ...message, messageId: text, parts: [{ text }] } });
    assert.equal(task.status.state, 'TASK_STATE_FAILED', text);
    // The peer's input itself is present in history. Check the agent's output.
    assert.match(task.status.message.parts[0].text, input === 'tool' ? /tool failed/ : /execution failed/, text);
    assert.doesNotMatch(JSON.stringify(task.status), /private|retry|paused|review|__proto__/i, text);
  }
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

test('A2A validates each action before card discovery', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const call = configure(t, f, 'https://peer.invalid');
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected discovery'));
  for (const action of ['card', 'send', 'tasks', 'get', 'cancel', 'subscribe']) {
    await assert.rejects(call(action, { agent: undefined }), /agent is required/);
  }
  for (const action of ['get', 'cancel', 'subscribe']) {
    await assert.rejects(call(action), /taskId is required/);
    await assert.rejects(call(action, { taskId: '  ' }), /nonempty taskId/);
  }
  await assert.rejects(call('send'), /text is required/);
  await assert.rejects(call('send', { text: '  ' }), /nonempty text/);
  await assert.rejects(call('send', { text: 'hello', returnImmediately: 'false' }), /must be boolean/);
  await assert.rejects(call('send', { text: 'hello', pageToken: 'p' }), /unexpected parameter pageToken/);
  await assert.rejects(call('tasks', { taskId: 't' }), /unexpected parameter taskId/);
  await assert.rejects(call('cancel', { taskId: ['t'] }), /nonempty taskId/);
  await assert.rejects(call('list', { agent: 'peer' }), /unexpected parameter agent/);
  await assert.rejects(call('unknown'), /Unknown A2A action/);
  assert.equal(fetch.mock.callCount(), 0);
});

test('A2A client enforces separate discovery, response idle and total deadlines', { timeout: 10000 }, async t => {
  const f = await fixture();
  let partial = false;
  const server = createServer((_req, res) => { if (partial) res.write('{'); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); server.close(); await f.close(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const call = configure(t, f, url);
  const limits = config => writeFileSync(join(f.agent, 'a2a.json'),
    JSON.stringify({ agents: { peer: { url, ...config } } }));
  limits({ connectTimeoutMs: 100, taskTimeoutMs: 2000 });
  await assert.rejects(call('card'), /connection timeout/);
  partial = true;
  limits({ idleTimeoutMs: 100, taskTimeoutMs: 2000 });
  // Fetch may wrap a mid-body abort. Check the deadline that actually fired.
  const request = t.mock.method(globalThis, 'fetch');
  await assert.rejects(call('card'));
  assert.match(request.mock.calls[0].arguments[1].signal.reason.message, /A2A idle timeout/);
  partial = false;
  limits({ taskTimeoutMs: 100, connectTimeoutMs: 2000 });
  await assert.rejects(call('card'), { name: 'TimeoutError' });
  limits({ taskTimeoutMs: -1 });
  await assert.rejects(call('card'), /positive millisecond/);
});

test('A2A client discovers a named agent, consumes SSE, gets and lists tasks and redacts failures', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const server = await serve({ token, port: 0 }, async ({ emit, text }) => {
    if (text === 'fail') throw Object.assign(new Error('provider leaked credential ' + token),
      { data: { code: 'review_incomplete' } });
    emit('result:');
    emit(text);
    return { stopReason: 'end_turn' };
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
  assert.doesNotMatch(JSON.stringify(failed), /retry-review/);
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
    null,
    { url: [origin + '/array'], protocolVersion: '1.0', protocolBinding: 'HTTP+JSON' },
    { url: origin + '/invalid', protocolVersion: '1.0', protocolBinding: { toString: null } },
    { url: origin + ' ', protocolVersion: '1.0', protocolBinding: 'HTTP+JSON' },
    { protocolBinding: 'GRPC', protocolVersion: '1.0', url: 'grpc.example.invalid:443' },
    ...['/bad?', '/bad#', '/bad#fragment', '/bad?query=1', '/first', '/second'].map(path =>
      ({ url: origin + path, protocolVersion: '1.0', protocolBinding: 'HTTP+JSON' })),
    { url: 'https://elsewhere.invalid', protocolVersion: '1.0', protocolBinding: 'HTTP+JSON' },
  ] };
  const call = configure(t, f, origin);
  assert.deepEqual(await call('card'), card);
  assert.equal((await call('send', { text: 'check' })).message.role, 'ROLE_AGENT');
  assert.deepEqual(paths, ['/.well-known/agent-card.json', '/.well-known/agent-card.json', '/first/message:send']);
});

test('A2A checks an explicit context before canceling a task, not just after', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const started = Promise.withResolvers();
  const server = await serve({ token, port: 0 }, async ({ signal }) => {
    started.resolve(signal);
    await once(signal, 'abort');
    return { stopReason: 'cancelled' };
  });
  t.after(() => server.close());
  const call = configure(t, f, server.origin);
  const { task } = await call('send', { text: 'work', contextId: 'first', returnImmediately: true });
  const signal = await started.promise;
  const taskId = task.id;
  await assert.rejects(call('cancel', { taskId, contextId: 'other' }), /mismatch/);
  assert.equal(signal.aborted, false);
  assert.equal((await call('cancel', { taskId, contextId: 'first' })).status.state, 'TASK_STATE_CANCELED');
  assert.equal(signal.aborted, true);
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
  const binding = { contextId: 'c', taskId: 't' };
  const question = { ...binding, text: 'continue' };
  const agent = { ...message, role: 'ROLE_AGENT' };
  for (const wrong of [{ id: 'other' }, { contextId: 'other' }, { id: '' }, { contextId: '' }]) {
    reply = { ...task, ...wrong };
    for (const action of ['get', 'cancel']) await assert.rejects(call(action, binding), /mismatch/);
    reply = { task: reply };
    await assert.rejects(call('send', question), /mismatch/);
  }
  for (const status of [undefined, {}, { state: 'TASK_STATE_UNSPECIFIED' }, { state: 'unknown' }]) {
    reply = { ...task, status };
    await assert.rejects(call('get', binding), /Invalid A2A task state/);
    reply = { tasks: [reply] };
    await assert.rejects(call('tasks'), /Invalid A2A task state/);
    reply = { task: { ...task, status } };
    await assert.rejects(call('send', question), /Invalid A2A task state/);
  }
  for (const wrong of [{ taskId: 'other' }, { contextId: 'other' }]) {
    reply = { message: { ...agent, ...wrong } };
    await assert.rejects(call('send', question), /mismatch/);
    reply = { ...task, status: { ...task.status, message: { ...agent, ...wrong } } };
    await assert.rejects(call('get', { taskId: 't' }), /mismatch/);
  }
  const file = { url: 'https://peer.invalid/file' };
  for (const wrong of [{ messageId: '' }, { role: 'ROLE_USER' }, { parts: [] }, { parts: [{}] }, { parts: [file] }]) {
    reply = { message: { ...agent, ...wrong } };
    await assert.rejects(call('send', question), /Invalid A2A agent message/);
  }
  reply = { ...task, artifacts: [{ artifactId: 'a', parts: [{ text: 'caption' }, file] }] };
  await assert.rejects(call('get', binding), /Invalid A2A text artifact/);
  reply = { ...task, status: { ...task.status, message: { ...agent, parts: [file] } } };
  await assert.rejects(call('get', binding), /Invalid A2A status message/);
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
  const done = update('TASK_STATE_COMPLETED');
  const mixed = update('TASK_STATE_COMPLETED');
  mixed.statusUpdate.status.message = { ...message, role: 'ROLE_AGENT', contextId: 'other' };
  await assert.rejects(run(working, mixed), /mismatch/i);
  await assert.rejects(run({ task: { id: 't', contextId: 'c' } }, done), /Invalid A2A task state/);
  await assert.rejects(run(working, update('unknown'), done), /Invalid A2A task state/);
  const artifact = { artifactId: 'a', parts: [{ data: { key: 'not text' } }] };
  await assert.rejects(run(working, { artifactUpdate: { taskId: 't', contextId: 'c', artifact } }, done),
    /Invalid A2A text artifact/);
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

test('A2A subscription snapshots must match the stream context and terminal outcome', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const origin = 'https://peer.invalid';
  const call = configure(t, f, origin);
  const task = { id: 't', contextId: 'c', status: { state: 'TASK_STATE_WORKING' } };
  const status = { state: 'TASK_STATE_COMPLETED' };
  const frames = [{ task }, { statusUpdate: { taskId: 't', contextId: 'c', status } }];
  let snapshot;
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes('.well-known')) return Response.json({
      name: 'Peer', capabilities: { streaming: true },
      supportedInterfaces: [{ protocolBinding: 'HTTP+JSON', protocolVersion: '1.0', url: origin }],
    });
    if (String(url).endsWith(':subscribe')) return new Response(
      frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
    return Response.json(snapshot);
  });
  const subscribe = () => call('subscribe', { taskId: task.id }, { snapshot: true, onEvent() {} });
  snapshot = { ...task, status, contextId: 'other' };
  await assert.rejects(subscribe(), /context mismatch/);
  snapshot = task;
  await assert.rejects(subscribe(), /state mismatch/);
  snapshot = { ...task, status };
  assert.deepEqual(await subscribe(), snapshot);
  frames[1].statusUpdate.status = { state: 'TASK_STATE_INPUT_REQUIRED' };
  assert.deepEqual(await subscribe(), snapshot, 'a paused task can finish before GetTask');
});

test('A2A streams a full 1 MiB answer even when JSON escaping expands the frame', async t => {
  const f = await fixture();
  const output = '"'.repeat(1024 * 1024);
  const server = await serve({ token, port: 0 }, async ({ emit }) => {
    emit(output);
    return { stopReason: 'end_turn' };
  });
  t.after(async () => { await server.close(); await f.close(); });
  const call = configure(t, f, server.origin);
  const events = [];
  await call('send', { text: 'hello' }, { onEvent: event => events.push(event) });
  assert.equal(events.at(-1).statusUpdate.status.state, 'TASK_STATE_COMPLETED');
  const parts = events.flatMap(event => event.artifactUpdate?.artifact.parts ?? []);
  assert.ok(parts.map(part => part.text).join('') === output);
});

test('Closing an A2A send stream does not cancel its task or leave empty artifact parts', async t => {
  const finish = Promise.withResolvers();
  const server = await serve({ token, port: 0 }, async ({ emit }) => {
    emit('only chunk');
    await finish.promise;
    return { stopReason: 'end_turn' };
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
  const blocked = t.mock.method(globalThis, 'fetch', () => assert.fail('remote HTTP must be blocked before fetch'));
  const remote = configure(t, f, 'http://peer.invalid');
  await assert.rejects(remote('send', { text: 'private' }), /HTTPS/);
  assert.equal(blocked.mock.callCount(), 0);
  blocked.mock.restore();

  let forwarded = 0;
  const sink = createServer((req, res) => { forwarded++; res.end(); }).listen(0, '127.0.0.1');
  await once(sink, 'listening');
  const url = `http://127.0.0.1:${sink.address().port}/a2a`;
  const paths = [];
  const source = createServer((req, res) => {
    paths.push(req.url);
    if (req.url === '/redirect') res.writeHead(307, { location: url });
    res.end(JSON.stringify({ supportedInterfaces: [{ url, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] }));
  }).listen(0, '127.0.0.1');
  await once(source, 'listening');
  t.after(() => { sink.close(); source.close(); });
  const origin = `http://127.0.0.1:${source.address().port}`;
  const redirect = configure(t, f, origin + '/redirect');
  await assert.rejects(redirect('send', { text: 'private' }), /fetch failed/);
  const crossOrigin = configure(t, f, origin);
  await assert.rejects(crossOrigin('send', { text: 'private' }), /Cross-origin A2A interface denied/);
  assert.deepEqual(paths, ['/redirect', '/.well-known/agent-card.json']);
  assert.equal(forwarded, 0);
});

test('A2A tool projects cards, tasks and progress without changing wire results', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const origin = 'https://peer.invalid';
  const call = configure(t, f, origin);
  const { a2aExtension } = await import('../engine/a2a/tool.ts');
  let tool;
  await a2aExtension(f.agent, () => {}).factory({ registerTool(value) { tool = value; } });
  const run = (action, fields = {}, update) => tool.execute('id', { action, agent: 'peer', ...fields }, undefined, update);
  const card = {
    name: 'Peer', description: 'Review code', capabilities: { streaming: true },
    skills: [{ id: 'check', name: 'Check', description: 'Check code', examples: ['omit'] }],
    supportedInterfaces: [{ protocolBinding: 'HTTP+JSON', protocolVersion: '1.0', url: origin }],
  };
  const task = { id: 't', contextId: 'c', status: { state: 'TASK_STATE_COMPLETED' },
    history: [message], metadata: { internal: 'omit' }, artifacts: [{ artifactId: 'a', parts: [{ text: 'answer' }] }] };
  const working = { ...task, status: { state: 'TASK_STATE_WORKING' } };
  const agent = { ...message, role: 'ROLE_AGENT', parts: [{ text: 'more input?' }] };
  const ids = { taskId: 't', contextId: 'c' };
  const requests = [];
  let reply;
  t.mock.method(globalThis, 'fetch', async url => {
    const path = String(url).slice(origin.length);
    if (path.includes('.well-known')) return Response.json(card);
    requests.push(path);
    if (path.endsWith(':subscribe')) {
      const frames = [{ task: working }, { artifactUpdate: { ...ids, artifact: task.artifacts[0] } },
        { statusUpdate: { ...ids, status: task.status } }];
      return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''),
        { headers: { 'Content-Type': 'text/event-stream' } });
    }
    return Response.json(reply);
  });
  assert.deepEqual(await call('card'), card);
  assert.deepEqual(JSON.parse((await run('card')).structuredContent.output), {
    name: 'Peer', description: 'Review code', streaming: true,
    skills: [{ id: 'check', name: 'Check', description: 'Check code' }],
  });
  reply = { tasks: [task], nextPageToken: 'next' };
  const page = (await run('tasks')).structuredContent;
  assert.deepEqual(JSON.parse(page.output), [{ ...ids, state: 'completed' }]);
  assert.equal(page.nextPageToken, 'next');
  reply = { task: { ...task, status: { state: 'TASK_STATE_INPUT_REQUIRED', message: agent }, artifacts: [] } };
  assert.deepEqual((await run('send', { text: 'work' })).structuredContent,
    { ...ids, output: 'more input?', state: 'input_required', truncated: false });
  reply = task;
  const expected = { ...ids, state: 'completed', output: 'answer', truncated: false };
  assert.deepEqual((await run('get', ids)).structuredContent, expected);
  assert.equal(requests.at(-1), '/tasks/t?historyLength=0');
  const updates = [];
  assert.deepEqual((await run('subscribe', ids, update => updates.push(update))).structuredContent, expected);
  assert.equal(requests.at(-1), '/tasks/t?historyLength=0');
  assert.deepEqual(updates.map(u => u.structuredContent.state), ['working', 'completed']);
  assert.doesNotMatch(JSON.stringify(updates), /answer|hello|omit/);
  assert.deepEqual((await call('get', ids)).history, [message]);
  assert.equal(requests.at(-1), '/tasks/t');
  reply = { ...task, status: { state: 'TASK_STATE_CANCELED' } };
  assert.deepEqual((await run('cancel', ids)).structuredContent, { ...ids, state: 'canceled', output: '', truncated: false });
});

test('A2A uses Bash line and UTF-8 previews, session logs and save failures', async t => {
  const { renderReply } = await import('../engine/a2a/tool.ts');
  const { bindBashOutputDirectory } = await import('../engine/bash-output-path.mjs');
  const sessionDir = historyDirectory(t);
  bindBashOutputDirectory({ mode: 'rpc', sessionDir });
  t.after(() => bindBashOutputDirectory({}));
  const fields = { taskId: 't', contextId: 'c', state: 'completed' };
  const lines = Array.from({ length: 2001 }, (_, i) => String(i)).join('\n');
  const many = await renderReply({ ...fields, output: lines });
  assert.equal(many.structuredContent.output, lines.slice(2));
  assert.equal(many.structuredContent.truncated, true);
  assert.equal(many.structuredContent.taskId, fields.taskId);
  assert.equal(many.structuredContent.full_output_path, many.details.fullOutputPath);
  assert.ok(many.details.fullOutputPath.startsWith(join(sessionDir, 'pi-a2a-')));
  assert.equal(readFileSync(many.details.fullOutputPath, 'utf8'), lines);
  assert.equal(many.content[0].text, JSON.stringify(fields) + '\n' + lines.slice(2) +
    '\n\n[Showing lines 2-2001 of 2001. Full output: ' + many.details.fullOutputPath + ']');
  const { projectReply } = await import('../engine/a2a/output.mjs');
  for (const state of ['TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_AUTH_REQUIRED', 'TASK_STATE_FAILED']) {
    const status = { state, message: { parts: [{ text: 'action needed' }] } };
    const task = { id: 't', contextId: 'c', status, artifacts: [{ parts: [{ text: lines }] }] };
    const result = await renderReply(projectReply('send', { task }));
    assert.ok(result.structuredContent.output.endsWith('action needed'), state);
    assert.ok(readFileSync(result.details.fullOutputPath, 'utf8').includes(lines));
  }
  for (const length of [19000, 22000]) {
    const contextId = 'c'.repeat(length);
    const body = 'reply'.repeat(3900);
    const result = await renderReply({ ...fields, contextId, output: body });
    assert.equal(result.structuredContent.truncated, true);
    assert.equal(result.structuredContent.taskId, fields.taskId);
    assert.equal(result.structuredContent.state, fields.state);
    assert.equal(result.structuredContent.contextId, undefined);
    assert.equal(result.structuredContent.output, body);
    assert.equal(readFileSync(result.details.fullOutputPath, 'utf8'), JSON.stringify({ contextId }) + '\n' + body);
  }
  const output = '界'.repeat(10000);
  const progress = await renderReply({ output }, true);
  assert.equal(progress.structuredContent.output, '界'.repeat(Math.floor(20480 / 3)));
  assert.equal(progress.details.fullOutputPath, undefined);
  bindBashOutputDirectory({ mode: 'rpc', sessionDir: many.details.fullOutputPath });
  const failed = await renderReply({ output });
  assert.ok(failed.structuredContent.full_output_error);
  assert.equal(failed.structuredContent.full_output_path, undefined);
  assert.equal(failed.structuredContent.output, progress.structuredContent.output);
  assert.match(failed.content[0].text, /Could not save the full output:/);
});

test('Pi delegates through the configured A2A tool to a 1.0 HTTP+JSON peer only after approval', { timeout: 60000 }, async t => {
  const f = await fixture();
  const received = [];
  const peerText = 'x'.repeat(64_000) + '完整回复';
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
    else res.end(JSON.stringify({ message: { role: 'ROLE_AGENT', messageId: 'answer', parts: [{ text: peerText }] } }));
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
  await ask(api, sessionId, 'delegate-proof missing');
  const schema = f.requests[0].tools.find(tool => tool.function.name === 'a2a').function.parameters;
  assert.deepEqual(schema.properties.action.enum, ['list', 'card', 'send', 'tasks', 'get', 'cancel', 'subscribe']);
  assert.match(schema.properties.taskId.description, /get, cancel, subscribe.*paused task/);
  assert.match(schema.properties.contextId.description, /conversation/);
  assert.match(f.requests.at(-1).messages.at(-1).content, /text is required/);
  assert.equal(api.approvals.length, 0);
  await ask(api, sessionId, 'delegate-proof');
  assert.equal(api.approvals[0].toolCall.name, 'a2a');
  assert.equal(received.length, 0);
  f.allow = true;
  await ask(api, sessionId, 'delegate-proof approved');
  assert.deepEqual(received.map(r => r.url), ['/.well-known/agent-card.json', '/message:send']);
  assert.ok(received.every(r => r.headers['a2a-version'] === '1.0' && r.headers.authorization === 'Bearer ' + token));
  assert.deepEqual(received[1].body.message.parts, [{ text: 'Check this change' }]);
  const result = f.requests.at(-1).messages.at(-1).content;
  const [, path] = result.match(/\[Showing last 20\.0KB of line 1 \(line is [\d.]+KB\)\. Full output: (.+pi-a2a-[a-f0-9]{16}\.log)\]$/);
  t.after(() => rmSync(path, { force: true }));
  assert.equal(readFileSync(path, 'utf8'), peerText);
  assert.equal(result.split('\n\n[')[0], Buffer.from(peerText).subarray(-20 * 1024).toString());
  assert.ok(!JSON.stringify([api.updates, f.requests]).includes(peerText));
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
    assert.doesNotMatch(JSON.stringify(first.messages.filter(m => m.role === 'system')), /\ba2a\b|Discover remote agents/i);
    const result = JSON.stringify(f.requests.at(-1).messages.at(-1));
    assert.match(result, /reviewer/);
    assert.match(result, /Discover remote agents, delegate text tasks/);
    assert.match(result, /full_output_path/);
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
  let stopping;
  const stop = () => stopping ??= (async () => {
    child.kill('SIGTERM');
    await scheduleTermination(child, closed, { graceMs: 5000 });
  })();
  // One fixture may restart its listener. Stop every remaining connection
  // before removing the shared cwd, including the listener after restart.
  f.connections.add({ close: stop });
  t.after(() => f.close());
  for await (const line of createInterface({ input: child.stdout })) {
    const origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (origin) return Object.assign(configure(t, f, origin), { stop, origin });
  }
  assert.fail(stderr);
}

test('A2A Direct worker exits cleanly after a tool call and follow-up inference', { timeout: 30000 }, async t => {
  const f = await fixture();
  t.after(() => f.close());
  const settled = Promise.withResolvers();
  const env = process.env;
  let rpc;
  try {
    // Only the synchronous spawn needs the fixture's isolated home and provider.
    process.env = f.env;
    rpc = new PiRpc({ cwd: f.project, directory: f.agent, id: crypto.randomUUID(), mcpServers: [], a2a: 'turn' }, event => {
      if (event.type === 'extension_ui_request' && event.method === 'confirm' && event.title === 'pi-n:acp:permission') {
        rpc.send({ type: 'extension_ui_response', id: event.id, confirmed: true });
      }
      if (event.type === 'agent_settled') settled.resolve();
    }, settled.reject);
  } finally { process.env = env; }
  f.connections.add(rpc);
  await rpc.request('set_model', { provider: 'fixture', modelId: 'small' });
  await Promise.all([rpc.request('prompt', { message: 'write-proof' }), settled.promise]);
  await rpc.request('get_session_stats');
  await rpc.close();
  f.connections.delete(rpc);
  // The task and transcript can both succeed before Node aborts at shutdown.
  assert.equal(rpc.child.exitCode, 0);
  assert.equal(f.requests.length, 2);
  assert.equal(readFileSync(join(f.project, 'proof.txt'), 'utf8'), 'Piⁿ ACP ✓\n');
});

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

test('A2A Direct passes commands, templates and skills literally while ACP still expands skill aliases', { timeout: 90000 }, async t => {
  const f = await fixture();
  const skill = join(f.agent, 'skills', 'review');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: review\ndescription: Review code\n---\nReview the changes.');
  mkdirSync(join(f.agent, 'prompts'));
  writeFileSync(join(f.agent, 'prompts', 'check.md'), 'Run the checks.');
  const call = await launch(t, f);
  const lastInput = () => f.requests.at(-1).messages.findLast(m => m.role === 'user').content;
  for (const text of ['/goal   check build', '/timeout\t60s', '/check', '/skill:review src', '$review src', '\0pi-n-v1:{"kind":"refresh"}']) {
    const { task } = await call('send', { text });
    assert.equal(task.status.state, 'TASK_STATE_COMPLETED', text);
    assert.deepEqual(lastInput(), [{ type: 'text', text }]);
  }

  const api = await connect(f);
  const { sessionId } = await api.call('session/new', { cwd: f.project, mcpServers: [] });
  for (const alias of ['$review', '/$review']) {
    await ask(api, sessionId, alias + ' src');
    assert.match(lastInput()[0].text, /<skill name="review".*Review the changes\..*<\/skill>\s+src$/s);
  }
});

test('A2A selects long provider IDs without an ACP wire alias', { timeout: 45000 }, async t => {
  const f = await fixture();
  const model = 'provider/' + 'long-model-'.repeat(14) + 'v1';
  const file = join(f.agent, 'models.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.providers.fixture.models.push({ id: model, name: 'Long model' });
  writeFileSync(file, JSON.stringify(config));
  const call = await launch(t, f, '--model', 'fixture/' + model);
  const { task } = await call('send', { text: 'real model identity' });
  assert.equal(task.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(f.requests[0].model, model);
});

test('A2A listeners in independent workspaces can run concurrently', { timeout: 75000 }, async t => {
  const f = await fixture();
  const first = await launch(t, f);
  const pending = await first('send', { text: 'hold-open', returnImmediately: true });
  assert.equal(pending.task.status.state, 'TASK_STATE_SUBMITTED');
  await f.waiting;
  // A different mode has its own task history, not a second right to write.
  const same = await launch(t, f, '--mode', 'compile');
  const conflict = await same('send', { text: 'same workspace' });
  assert.equal(conflict.task.status.state, 'TASK_STATE_REJECTED');
  assert.equal(f.requests.length, 1);
  const project = join(f.home, 'other');
  mkdirSync(project);
  const second = await launch(t, { ...f, project });
  const result = await second('send', { text: 'independent conversation' });
  assert.equal(result.task.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(answer(result.task), 'Piⁿ:hello');
  const canceled = await rpc(first.origin, 'CancelTask', { id: pending.task.id });
  assert.equal(canceled.result.status.state, 'TASK_STATE_CANCELED');
});

test('A2A Direct restores the Pi session and the original task receipt across listener restarts', { timeout: 60000 }, async t => {
  const f = await fixture();
  f.setUsage(10, 5);
  const first = await launch(t, f);
  const input = { text: 'first question', messageId: 'persisted-key' };
  const { task } = await first('send', input);
  assert.equal(answer(task), 'Piⁿ:hello');
  assert.equal(task.metadata.usage.total, 15);
  await first.stop();
  const second = await launch(t, f);
  f.setUsage(24, 3);
  const retry = (await second('send', input)).task;
  assert.equal(retry.id, task.id);
  assert.deepEqual(retry.metadata.usage, task.metadata.usage);
  assert.equal(f.requests.length, 1);
  const continued = await second('send', { text: 'follow-up', contextId: task.contextId });
  assert.equal(continued.task.contextId, task.contextId);
  assert.equal(answer(continued.task), 'Piⁿ:hello');
  const { input: prompt, output, total } = continued.task.metadata.usage;
  assert.deepEqual({ prompt, output, total }, { prompt: 24, output: 3, total: 27 }, 'only the current task is chargeable');
  assert.deepEqual(f.requests[1].messages.filter(m => m.role === 'user').map(m => m.content[0].text),
    ['first question', 'follow-up']);
});

test('macOS A2A Direct continues a context launched with a Unicode cwd alias', { skip: process.platform !== 'darwin', timeout: 30000 }, async t => {
  const f = await fixture();
  const project = join(f.project, 'Café');
  mkdirSync(project);
  const call = await launch(t, { ...f, project: project.normalize('NFD') });
  for (const text of ['first', 'second']) {
    const { task } = await call('send', { text, contextId: 'thread' });
    assert.equal(task.status.state, 'TASK_STATE_COMPLETED', text);
  }
  assert.deepEqual(f.requests[1].messages.filter(m => m.role === 'user').map(m => m.content[0].text),
    ['first', 'second']);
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
  const text = '  again\n下一行  \n';
  const next = await call('send', { text, contextId: task.contextId });
  assert.notEqual(next.task.id, task.id);
  assert.deepEqual(f.requests[1].messages.filter(m => m.role === 'user').map(m => m.content),
    [[{ type: 'text', text: '/reload' }], [{ type: 'text', text }]]);
  assert.match(JSON.stringify(f.requests[1].messages), /Piⁿ:hello/);
  const failed = (await call('send', { text: 'tool-failure-proof', contextId: task.contextId })).task;
  assert.equal(failed.status.state, 'TASK_STATE_FAILED');
  assert.match(failed.status.message.parts[0].text, /execution failed/);
  assert.doesNotMatch(JSON.stringify(failed), /exit 7|content_filter|retry-review|retry-publication/);
  assert.equal(f.requests.length, 4);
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

const compileOptions = { timeout: 120000, skip: !nativeCompile };
test('A2A Compile retries write-back only for a single explicit part in the failed context', compileOptions, async t => {
  const f = await fixture();
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=a2a@localhost', ...args],
    { cwd: f.project, env: f.env, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('commit', '--allow-empty', '-qm', 'initial');
  f.env.PI_N_ISOLATED_WORKSPACES_ENABLED = 'true';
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
  assert.equal(review.length, 1, 'the Planner can reply directly');
  assert.ok(review.every(request => JSON.stringify(request.messages.findLast(m => m.role === 'user').content)
    .includes('All nodes are completed')), 'a retry must never rerun a worker');
  assert.equal((await send(retry, contextId)).status.state, 'TASK_STATE_FAILED');
  assert.equal((await send('follow-up', contextId)).status.state, 'TASK_STATE_COMPLETED');
});

test('A2A Compile keeps a delivered result and subsequent answers after an interrupted review', compileOptions, async t => {
  const f = await fixture();
  const call = await launch(t, f, '--mode', 'compile');
  const send = async (text, contextId) => (await call('send', { text, contextId })).task;
  let starts = 0;
  f.onNodeStart = () => { starts++; };
  f.interruptReview = 'after-tool';
  const delivered = await send('compile-proof');
  assert.equal(delivered.status.state, 'TASK_STATE_COMPLETED', JSON.stringify(delivered));
  assert.equal(answer(delivered), 'Planner:planned');
  const { history } = await call('get', { taskId: delivered.id });
  assert.deepEqual(history.map(m => m.parts[0].text).filter(text => text.startsWith('Planner:')),
    ['Planner:starting', 'Planner:planned', 'Planner:checking']);
  assert.doesNotMatch(JSON.stringify(delivered), /content_filter|NODE_ACTION|private node|retry-review/);
  f.interruptReview = false;
  for (const text of ['follow-up', '/retry-review']) {
    const before = f.requests.length;
    const response = await send(text, delivered.contextId);
    assert.equal(response.status.state, 'TASK_STATE_COMPLETED', JSON.stringify(response));
    assert.match(answer(response), /Planner:continued/);
    assert.equal(f.requests.length, before + 1);
    assert.ok(JSON.stringify(f.requests.at(-1).messages.findLast(m => m.role === 'user').content).includes(text));
  }
  assert.equal(starts, 1);
});

test('A2A Compile runs the native graph and only publishes Planner text', compileOptions, async t => {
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
  assert.equal(answer(task), 'Planner:reviewed');
  // Sends request historyLength: 0. Intermediate statuses belong to
  // the retained history and live SSE, not the response artifact.
  const { history } = await call('get', { taskId: task.id });
  assert.ok(history.some(item => item.parts[0].text === 'Planner:planned'));
  assert.ok(history.some(item => item.parts[0].text.startsWith('Compile · ')));
  assert.deepEqual(f.requests[0].messages.findLast(m => m.role === 'user').content, [{ type: 'text', text: 'compile-proof' }]);
  assert.ok(f.requests.some(r => r.tools?.some(tool => tool.function.name === 'a2a') &&
    r.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes('NODE_ACTION'))));
  assert.doesNotMatch(JSON.stringify(task), /private node|NODE_ACTION/);
  assert.match(readFileSync(join(f.project, 'compiled.txt'), 'utf8'), /compiled|Executed/);
});

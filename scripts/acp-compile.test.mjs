import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ask, connect, fixture, reply } from './fixtures/acp.mjs';

test('ACP v2 Compile gates the entire turn and resumes the same Planner messages without rerunning them', { timeout: 45000 }, async t => {
  const f = await fixture();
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
    assert.equal((await ask(api, sessionId, 'compile-proof')).stopReason, 'end_turn');
    assert.equal(readFileSync(join(f.project, 'compiled.txt'), 'utf8'), 'Executed by Runtime\n');
    assert.equal(reply(api), 'Planner:startingPlanner:plannedPlanner:reviewed');
    assert.ok(api.updates.filter(u => u.sessionUpdate === 'agent_message_chunk').length >= 5);
    assert.ok(!api.updates.some(u => u.sessionUpdate.startsWith('tool_call')));
    assert.equal(api.approvals.length, 2, 'one permission per turn, not per graph or tool');
    assert.ok(f.requests.every(r => r.model === 'vision/test' && r.reasoning_effort === 'low'));
    assert.ok(!existsSync(f.env.PI_N_DATA_DIR));
    assert.ok(!readdirSync(join(f.agent, 'acp-runtime')).some(name => name.startsWith('slot-')));
    await api.close();
    api = await connect(f);
    const listed = await api.call('session/list', { cwd: f.project });
    assert.deepEqual(listed.sessions.map(item => item.sessionId), [sessionId]);
    await assert.rejects(api.call('session/load', { ...project, cwd: f.home, sessionId }), { code: -32002 });
    await assert.rejects(api.call('session/fork', { ...project, sessionId }), { code: -32602 });
    const loaded = await api.call('session/load', { ...project, sessionId });
    assert.equal(loaded.modes.currentModeId, 'compile');
    assert.equal(reply(api), 'Planner:startingPlanner:plannedPlanner:reviewed');
    assert.equal(api.approvals.length, 0);
    await api.call('session/set_mode', { sessionId, modeId: 'direct' });
    await ask(api, sessionId, 'direct-marker');
    assert.doesNotMatch(JSON.stringify(f.requests.at(-1).messages), /compile-proof|Planner:reviewed/);
    await set('mode', 'compile');
    await set('model', 'fixture/small');
    await ask(api, sessionId, 'follow-up');
    const follow = f.requests.at(-1);
    assert.equal(follow.model, 'small');
    assert.match(JSON.stringify(follow.messages), /Planner:reviewed/);
    assert.doesNotMatch(JSON.stringify(follow.messages), /direct-marker/);
    assert.match(reply(api), /Planner:continued$/);
    const pending = ask(api, sessionId, 'hold-open');
    await Promise.race([f.waiting, pending.then(() => assert.fail('Expected streaming Planner'))]);
    await api.cancel(sessionId);
    assert.equal((await pending).stopReason, 'cancelled');
    assert.ok(!readdirSync(join(f.agent, 'acp-runtime')).some(name => name.startsWith('slot-')));
    assert.equal((await ask(api, sessionId, 'after-stop')).stopReason, 'end_turn');
    assert.match(reply(api), /Planner:continued$/);
  } catch (error) {
    t.diagnostic(api.diagnostics().slice(-4000));
    t.diagnostic(JSON.stringify(f.requests.map(r => [r.model, JSON.stringify(r.messages.at(-1).content).slice(-260)])));
    throw error;
  }
});

test('ACP Compile refuses a textual success without goal evidence', { timeout: 90000 }, async t => {
  const f = await fixture();
  const api = await connect(f);
  t.after(async () => { try { await api.close(); } finally { await f.close(); } });
  f.allow = true;
  f.omitReviewEvidence = true;
  const { sessionId } = await api.call('session/new', { cwd: f.project, mcpServers: [] });
  await api.call('session/set_mode', { modeId: 'compile', sessionId });
  await assert.rejects(ask(api, sessionId, 'compile-proof'), /did not submit a goal review/);
  assert.equal(readFileSync(join(f.project, 'compiled.txt'), 'utf8'), 'Executed by Runtime\n');
  assert.equal(f.requests.filter(request => JSON.stringify(request.messages.findLast(m => m.role === 'user').content)
    .includes('All nodes are completed')).length, 1, 'do not loop on an unverified review');
  f.omitReviewEvidence = false;
  const calls = f.requests.length;
  const retry = () => ask(api, sessionId, '/retry-review');
  f.allow = false;
  assert.equal((await retry()).stopReason, 'cancelled');
  assert.equal(f.requests.length, calls);
  f.allow = true;
  assert.equal((await retry()).stopReason, 'end_turn');
  assert.match(reply(api), /Planner:reviewed$/);
  const review = f.requests.slice(calls);
  assert.equal(review.length, 4);
  assert.ok(review.every(request => JSON.stringify(request.messages.findLast(m => m.role === 'user').content)
    .includes('All nodes are completed')), 'continue the review without a synthetic user goal or worker');
  assert.doesNotMatch(JSON.stringify(review), /\/retry-review/);
  await assert.rejects(retry(), /No pending or unverified/);
  assert.equal(f.requests.length, calls + review.length);
});

test('ACP retries a failed write-back only on explicit authorization, without repeating the node', { timeout: 120000 }, async t => {
  const f = await fixture();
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
  await assert.rejects(send('compile-proof private-proof'), /publication_failed.*\/retry-publication/s);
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
  assert.equal(review.length, 4, 'read requirements, verify delivery, submit evidence, reply');
  assert.ok(review.every(request => JSON.stringify(request.messages.findLast(m => m.role === 'user').content)
    .includes('All nodes are completed')), 'a retry must never rerun a worker');
  assert.match(JSON.stringify(review.at(-1).messages.at(-1).content), /submitted/);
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
  assert.equal((await ask(api, sessionId, 'background-probe')).stopReason, 'end_turn');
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
  await api.cancel(sessionId);
  assert.equal((await pending).stopReason, 'cancelled');
  assert.ok(!existsSync(join(f.project, 'compiled.txt')));
  assert.doesNotMatch(reply(api), /started|private|reviewed/);
  assert.equal((await ask(api, sessionId, 'clarify again')).stopReason, 'end_turn');
  assert.ok(!existsSync(join(f.project, 'compiled.txt')), 'a question must not restart a stopped node');
  assert.equal((await ask(api, sessionId, 'compile-proof')).stopReason, 'end_turn');
  assert.equal(readFileSync(join(f.project, 'compiled.txt'), 'utf8'), 'Executed by Runtime\n');
  assert.match(reply(api), /Planner:reviewed$/);
});

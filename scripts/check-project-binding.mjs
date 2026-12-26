// Production HTTP entrypoints, no model calls: invalid
// bindings must be rejected before execution or snapshot side effects.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rename, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { isRunPhase } from '../src/lib/runPhases.generated.ts';
import { BROWSER_API_MEDIA_TYPE } from '../src/services/apiContract.generated.ts';
import { graphDraft, recoveryTarget, snapshotEventSequence } from '../engine/contracts/run-decision.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-n-binding-'));
const source = join(root, 'source');
const moved = join(root, 'moved');
let child;
let diagnostics = '';
try {
  await mkdir(source);
  await writeFile(join(source, 'value'), 'base');
  const hooksPath = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const git = (...args) => execFileSync('git', ['-c', `core.hooksPath=${hooksPath}`, '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Test', '-c', 'user.email=test@localhost', ...args], { cwd: source, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(completed => listener.close(completed));
  const target = resolve(process.env.CARGO_TARGET_DIR || 'backend/target');
  const origin = `http://127.0.0.1:${port}`;
  const post = (command, body, mediaType, headers = {}) => fetch(`${origin}/api/${command}`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': mediaType, ...headers }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  async function api(command, body = {}) {
    const response = await post(command, body, BROWSER_API_MEDIA_TYPE);
    const data = await response.json();
    if (!response.ok || data.error) {
      throw Object.assign(new Error(data.error || String(response.status)), { code: data.errorInfo?.code });
    }
    return data.result;
  }
  async function startBackend() {
    child = spawn(join(target, `debug/pi-n${process.platform === 'win32' ? '.exe' : ''}`), [], {
      env: { ...process.env, PI_N_DATA_DIR: join(root, 'data'), PI_N_PORT: String(port) },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr.on('data', data => { diagnostics += data; });
    let spawnError;
    child.on('error', error => { spawnError = error; });
    for (let attempt = 0; ; attempt++) {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null || attempt > 100) throw new Error(diagnostics || 'Backend did not start');
      try { await api('repository_status', { repository: source }); break; } catch {}
      await new Promise(completed => setTimeout(completed, 50));
    }
  }
  await startBackend();
  assert.equal((await api('repository_status', { repository: source })).valid, true);
  assert.equal((await api('repository_status', { repository: 'relative' })).valid, false);
  const plain = join(root, 'plain');
  await mkdir(plain);
  assert.equal((await api('repository_status', { repository: plain })).valid, true);
  assert.deepEqual(await readdir(plain), []);
  const graph = { nodes: [{ id: 'worker', task: 'unused' }], edges: [] };
  const config = { repository: source, model: 'test/unused', maxParallel: 2, maxFeedback: 1 };
  const getEpoch = async () => {
    const res = await post('operation_epoch', {}, BROWSER_API_MEDIA_TYPE, { 'X-Pi-N-Request-Id': randomUUID() });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).result, null);
    return res.headers.get('X-Pi-N-Instance');
  };
  const epoch = await getEpoch();
  assert.ok(epoch);
  const invalidModel = await post('save_graph', { graph, config: { ...config, model: 'unused' } }, BROWSER_API_MEDIA_TYPE);
  assert.equal(invalidModel.status, 400);
  assert.match((await invalidModel.json()).error, /provider\/model/);
  assert.deepEqual((await api('bootstrap')).runs, []);
  // Use the actual client for the first write after a same-port restart.
  // Only desktop IPC and the lost HTTP response are simulated.
  await import('./ts-resolver-enhanced.ts');
  const { graphApi } = await import('../src/services/backend/graph.ts');
  const { connectionApi } = await import('../src/services/backend/connection.ts');
  const { jsonRequest } = await import('../src/services/apiClient.ts');
  globalThis.__TAURI_INTERNALS__ = { invoke: async () => origin };
  await jsonRequest('operation_epoch');
  for (const command of ['save_graph', 'plan_goal_stream']) {
    const unbound = await post(command, { graph, config, goal: 'unbound' }, BROWSER_API_MEDIA_TYPE,
      { 'X-Pi-N-Request-Id': randomUUID() });
    assert.equal(unbound.status, 400);
    assert.match((await unbound.json()).error, /Missing operation identity/);
  }
  const operationId = `${epoch}:${Date.now()}:${randomUUID()}`;
  const create = () => post('save_graph', { originalGoal: 'binding regression', graph, config },
    BROWSER_API_MEDIA_TYPE, { 'X-Pi-N-Operation': operationId });
  const created = await create();
  assert.equal(created.status, 200);
  const { result: draft } = await created.json();
  const view = async runId => {
    const snapshot = await api('snapshot', { runId, detail: 'metadata', compact: true });
    assert.ok(isRunPhase(snapshot.phase));
    const { capabilities } = snapshot;
    assert.equal(capabilities.runId, runId);
    assert.equal(capabilities.version, snapshotEventSequence(await api('snapshot', { runId })));
    assert.equal(recoveryTarget(snapshot).recoverySequence, capabilities.version);
    assert.equal(capabilities.resume.allowed, false);
    assert.equal(capabilities.pause.allowed, false);
    assert.equal(capabilities.retryPublication.allowed, false);
    assert.equal(capabilities.continuePlanner.allowed, false);
    return snapshot;
  };
  const preview = await view(draft.runId);
  assert.equal(preview.turnOutcome.status, 'awaiting_approval');
  // A graph draft belongs to Created. Isolation and routing advance the
  // Run cursor without changing the proposal the user just reviewed.
  assert.equal(graphDraft(preview).draftSequence, draft.events.find(e => e.type === 'created').sequence);
  assert.ok(preview.approvalSequence < preview.capabilities.version);
  for (const action of ['approve', 'reject', 'editGraph', 'addManualNode']) {
    assert.deepEqual(preview.capabilities[action], { allowed: true });
  }
  // No orderly shutdown. The next process must read terminal evidence from
  // the same data directory, and must not dispatch an old write token.
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
  await startBackend();
  const nextEpoch = await getEpoch();
  assert.notEqual(nextEpoch, epoch);
  await connectionApi.retryDesktopBackend();
  assert.deepEqual((await view(draft.runId)).capabilities, preview.capabilities);
  const receipt = await api('operation_status', { operationId });
  assert.equal(receipt.state, 'completed');
  assert.equal(receipt.response, null);
  assert.equal(receipt.outcome.projection, 'snapshot');
  assert.equal(receipt.outcome.runId, draft.runId);
  assert.ok(!JSON.stringify(receipt).includes('binding regression'));
  assert.equal((await (await create()).json()).errorInfo.code, 'OPERATION_OUTCOME_UNKNOWN');
  assert.equal((await api('snapshot')).runId, draft.runId);
  // Exercise the production route and decoder together. A selected Run
  // cannot supply a missing version, and a well-formed stale click conflicts.
  const { runId, draftSequence } = graphDraft(draft);
  const { recoverySequence } = recoveryTarget(draft);
  const invalid = body => assert.rejects(api('control', body), { code: 'INVALID_REQUEST' });
  for (const action of ['approve', 'reject', 'resume', 'resume_node', 'resolve', 'resume_after_intervention', 'retry_publication']) {
    const node = action === 'resolve' || action === 'resume_node' ? 'worker' : undefined;
    const proposal = action === 'approve' || action === 'reject';
    const cursor = proposal ? 'draftSequence' : 'recoverySequence';
    const wrong = proposal ? 'recoverySequence' : 'draftSequence';
    const target = { action, node };
    await invalid({ ...target, [cursor]: recoverySequence });
    await invalid({ ...target, runId });
    await invalid({ ...target, runId, [wrong]: recoverySequence });
    await invalid({ ...target, runId, draftSequence, recoverySequence });
    await assert.rejects(api('control', { ...target, runId, [cursor]: recoverySequence + 1 }), { code: 'CONFLICT' });
  }
  await invalid({ action: 'pause' });
  await invalid({ action: 'stop', runId, directStartIndex: 0 });
  await invalid({ action: 'stop', runId, directStartSequence: 0 });
  for (const [command, target] of [
    ['edit_planner', {}], ['edit_node', { node: 'worker', executionId: 'old' }],
  ]) {
    const edit = { runId, ...target, oldText: 'unused', instruction: 'replacement' };
    await assert.rejects(api(command, edit), { code: 'INVALID_REQUEST' });
    await assert.rejects(api(command, { ...edit, branchSequence: recoverySequence + 1 }), { code: 'CONFLICT' });
  }
  // Both transports must reject contradictory selectors before dispatch.
  const planner = { goal: 'must not create a Run', mode: 'graph', config };
  for (const selection of [
    { runId }, { revision_run_id: runId }, { revisionRunId: [runId] }, { continuePlanningId: 'p' }, { editSequence: 1 },
    { revisionRunId: runId, extensionDraftId: 'draft' }, { revisionRunId: runId, mode: 'serial' },
    { revisionRunId: runId, editSequence: 5, continuePlanningId: 'p' },
    { revisionRunId: runId, editSequence: 5, images: [] },
  ]) {
    for (const command of ['plan_goal', 'plan_goal_stream']) {
      await assert.rejects(api(command, { ...planner, ...selection }), { code: 'INVALID_REQUEST' });
    }
  }
  for (const selection of [{ revisionRunId: runId }, { extensionDraftId: 'draft' }]) {
    await assert.rejects(api('plan_goal', { ...planner, ...selection }), { code: 'INVALID_REQUEST' });
  }
  assert.equal((await api('snapshot')).runId, runId);
  const opening = { runId, node: 'worker', oldTask: 'unused', task: 'revised' };
  const saveTask = body => api('update_unstarted_node_task', body);
  const branchSequence = snapshotEventSequence(draft);
  const originalEdit = { ...opening, branchSequence };
  for (const incompatible of ['application/json', BROWSER_API_MEDIA_TYPE.replace(/\.v\d+\./, '.v4.'), 'application/vnd.pi-n.v999+json']) {
    const rejected = await post('update_unstarted_node_task', originalEdit, incompatible);
    assert.equal(rejected.status, 415);
    await rejected.arrayBuffer();
  }
  await assert.rejects(saveTask(opening), { code: 'INVALID_REQUEST' });
  await assert.rejects(saveTask({ ...opening, branchSequence: branchSequence + 1 }), { code: 'CONFLICT' });
  const unchanged = await api('snapshot');
  assert.deepEqual(graphDraft(unchanged), graphDraft(draft));
  assert.deepEqual(recoveryTarget(unchanged), recoveryTarget(draft));
  // Two editors opened on the same task. Even returning to the original
  // text cannot re-authorize the editor that stayed open in the other view.
  const revised = await saveTask({ ...originalEdit, task: 'second window' });
  await assert.rejects(saveTask(originalEdit), { code: 'CONFLICT' });
  const restored = await saveTask({ ...opening, branchSequence: snapshotEventSequence(revised),
    oldTask: 'second window', task: 'unused' });
  await assert.rejects(saveTask(originalEdit), { code: 'CONFLICT' });
  assert.equal(snapshotEventSequence(await api('snapshot')), snapshotEventSequence(restored));
  await writeFile(join(source, 'planner.txt'), 'planner must survive reject');
  const latest = await view(runId);
  assert.ok(latest.capabilities.version > preview.capabilities.version);
  await assert.rejects(api('control', { action: 'reject', ...graphDraft(preview) }), { code: 'CONFLICT' });
  const rejectedView = await api('control', { action: 'reject', ...graphDraft(latest), compact: true, detail: 'metadata' });
  assert.equal(rejectedView.phase, 'rejected');
  assert.deepEqual(rejectedView.capabilities.approve, { allowed: false, reason: 'not_draft' });
  assert.deepEqual(rejectedView.capabilities, (await view(runId)).capabilities);
  assert.equal(await readFile(join(source, 'planner.txt'), 'utf8'), 'planner must survive reject');
  const realFetch = globalThis.fetch;
  const commands = [];
  let savedToken, savedRun, before;
  globalThis.fetch = async (input, init) => {
    const command = new URL(String(input)).pathname.split('/').at(-1);
    commands.push(command);
    const response = await realFetch(input, init);
    if (command === 'save_graph') {
      savedToken = new Headers(init.headers).get('X-Pi-N-Operation');
      savedRun = (await response.json()).result.runId;
      throw new TypeError('simulate a lost response after commit');
    }
    if (command === 'operation_status') assert.equal(JSON.parse(init.body).operationId, savedToken);
    return response;
  };
  try {
    before = await graphApi.saveGraph(graph, config, undefined, 'binding regression');
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.__TAURI_INTERNALS__;
  }
  assert.ok(savedToken?.startsWith(nextEpoch + ':'));
  assert.equal(before.runId, savedRun);
  assert.deepEqual(commands, ['operation_epoch', 'save_graph', 'operation_status', 'snapshot']);
  assert.notEqual(before.runId, runId);
  await api('delete_run', { runId });
  assert.equal((await api('operation_status', { operationId })).state, 'unknown');
  // Looking at another binding cannot rebind the active run.
  await api('repository_status', { repository: plain });
  assert.equal((await api('snapshot')).config.repository, source);
  await rename(source, moved);
  assert.equal((await api('repository_status', { repository: source })).valid, false);
  await assert.rejects(api('control', { action: 'approve', ...graphDraft(before) }), /项目绑定已失效/);
  await assert.rejects(api('plan_goal', { goal: 'must not run', config }), /项目绑定已失效/);
  const after = await api('snapshot');
  assert.equal(after.runId, before.runId);
  assert.equal(after.approved, false);
  assert.deepEqual(after.executions, []);
  assert.equal(await readFile(join(moved, 'planner.txt'), 'utf8'), 'planner must survive reject');
  assert.equal((await readdir(root)).includes('source'), false);
  console.log('Production HTTP binding checks passed: backend restart, browser protocol, concurrent editors, control versions, read-only status, project switching, Reject preserves Planner files, moved binding rejects approval/planning.');
} finally {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    const timer = setTimeout(() => {
      if (process.platform === 'win32') {
        try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      } else {
        try { child.kill('SIGKILL'); } catch {}
      }
    }, 5000);
    if (process.platform === 'win32') {
      try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
    } else {
      child.kill('SIGTERM');
    }
    try { await exited; } finally { clearTimeout(timer); }
  }
  await rm(root, { recursive: true, force: true });
}

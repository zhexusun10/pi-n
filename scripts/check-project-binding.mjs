// Production HTTP entrypoints, no model calls: invalid
// bindings must be rejected before execution or snapshot side effects.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rename, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import net from 'node:net';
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
  child = spawn(join(target, `debug/pi-n${process.platform === 'win32' ? '.exe' : ''}`), [], {
    env: { ...process.env, PI_N_DATA_DIR: join(root, 'data'), PI_N_PORT: String(port) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', data => { diagnostics += data; });
  let spawnError;
  child.on('error', error => { spawnError = error; });
  const origin = `http://127.0.0.1:${port}`;
  const post = (command, body, mediaType) => fetch(`${origin}/api/${command}`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': mediaType }, body: JSON.stringify(body),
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
  for (let attempt = 0; ; attempt++) {
    if (spawnError) throw spawnError;
    if (child.exitCode !== null || attempt > 100) throw new Error(diagnostics || 'Backend did not start');
    try { await api('repository_status', { repository: source }); break; } catch {}
    await new Promise(completed => setTimeout(completed, 50));
  }
  assert.equal((await api('repository_status', { repository: source })).valid, true);
  assert.equal((await api('repository_status', { repository: 'relative' })).valid, false);
  const plain = join(root, 'plain');
  await mkdir(plain);
  assert.equal((await api('repository_status', { repository: plain })).valid, true);
  assert.deepEqual(await readdir(plain), []);
  const graph = { nodes: [{ id: 'worker', task: 'unused' }], edges: [] };
  const config = { repository: source, model: 'unused', maxParallel: 2, maxFeedback: 1 };
  const draft = await api('save_graph', { originalGoal: 'binding regression', graph, config });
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
  const opening = { runId, node: 'worker', oldTask: 'unused', task: 'revised' };
  const saveTask = body => api('update_unstarted_node_task', body);
  const branchSequence = snapshotEventSequence(draft);
  const originalEdit = { ...opening, branchSequence };
  for (const incompatible of ['application/json', 'application/vnd.pi-n.v999+json']) {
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
  await api('control', { action: 'reject', ...graphDraft(restored) });
  assert.equal(await readFile(join(source, 'planner.txt'), 'utf8'), 'planner must survive reject');
  const before = await api('save_graph', { originalGoal: 'binding regression', graph, config });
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
  console.log('Production HTTP binding checks passed: browser protocol, concurrent editors, control versions, read-only status, project switching, Reject preserves Planner files, moved binding rejects approval/planning.');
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

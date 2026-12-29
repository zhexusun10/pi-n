// First-turn and continuation tests use an isolated process, data directory
// and real Pi host. Only the provider is a local test server.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { BROWSER_API_MEDIA_TYPE as media } from '../src/services/apiContract.generated.ts';
import { graphDraft, recoveryTarget } from '../engine/contracts/run-decision.ts';
import { scenario, model, hidden, image, assertDirectConfig, assertDirectStorage } from './fixtures/direct-scenario.mjs';
import { completed } from './fixtures/release-perf.mjs';
import { measureFirstTurns, stressHomes, coldStarts, startupBursts } from './fixtures/workbench-probes.mjs';

if (process.env.PI_N_STARTUP_BURSTS !== undefined) {
  startupBursts(scenario, frames, completed, Number(process.env.PI_N_STARTUP_BURSTS));
}

// Each cold sample owns its own backend, user directory and empty caches.
if (process.env.PI_N_COLD_SAMPLES !== undefined) {
  coldStarts(scenario, frames, completed, Number(process.env.PI_N_COLD_SAMPLES));
}

// Real-process soak and repeated latency distributions are explicitly opt-in.
for (const [variable, name, probe] of [
  ['PI_N_WORKBENCH_ROUNDS', 'Workbench lifecycle soak', stressHomes],
  ['PI_N_WORKBENCH_SAMPLES', 'Workbench first-turn timing', measureFirstTurns],
]) {
  if (process.env[variable] === undefined) continue;
  const count = Number(process.env[variable]);
  assert.ok(Number.isInteger(count) && count > 0 && count <= 1000, variable);
  scenario(name, fixture => probe({ ...fixture, frames, completed, deleteSettled }, count), undefined,
    { timeout: (count + 1) * (process.env.PI_N_WORKBENCH_READY === '1' ? 210_000 : 90_000),
      trace: probe === measureFirstTurns });
}

async function frames(reply) {
  const text = await reply.text();
  assert.equal(reply.status, 200, text);
  if (new URL(reply.url).pathname === '/api/start_direct') {
    const { result } = JSON.parse(text);
    assert.equal(result.planType, 'serial');
    assertDirectConfig(result.config);
    assert.ok(result.runId);
    assert.ok(result.planning == null && !Object.hasOwn(result, 'planningId'));
    assert.ok(!Object.hasOwn(result, 'approved') && !Object.hasOwn(result, 'approvalSequence'));
    assert.equal(result.phase, 'running');
    assert.equal(result.executions.length, 0);
    assert.equal(result.nodes.task.status, 'waiting');
    return result;
  }
  assert.equal(new URL(reply.url).pathname, '/api/plan_goal_stream');
  assert.match(text, /^event: run_started\n/);
  assert.match(text, /\nevent: complete\n/);
  return JSON.parse(text.split('\n')[1].slice('data: '.length));
}

async function branch(api, runId) {
  const state = await api('snapshot', { runId });
  assert.equal(state.planType, 'serial');
  return { branchSequence: state.eventCursor };
}

scenario('An unanswered Direct preparation cannot block Compile or publish a binding on completion',
  async ({ t, read, post, open, select, display, plan, starts, source, requests }) => {
    const base = await open();
    await writeFile(join(source, 'ask-startup'), '');
    const prepare = mode => post('workbench_session', {
      operation: 'prepare', repository: source, ...base, mode, model, thinkingLevel: 'off',
    });
    const direct = prepare('serial');
    let question, nonce;
    await t.waitFor(async () => {
      const { serial } = await display(base);
      question = serial.find(row => row.request?.title === 'First turn?');
      assert.ok(question);
      nonce = serial.find(row => row.key === 'admission').text;
    }, { timeout: 25_000 });
    assert.equal((await (await prepare('serial')).json()).errorInfo.code, 'SESSION_IN_USE');
    await rm(join(source, 'ask-startup'));
    assert.equal((await prepare('graph')).ok, true);
    const planner = await select(base, 'graph');
    assert.notEqual(planner.sessionBinding, base.sessionBinding);
    const graph = (await display(base)).graph.find(row => row.key === 'admission').text;
    assert.notEqual(graph, nonce);
    assert.deepEqual(starts(), []);
    await read('session_ui', { operation: 'respond', key: question.key, response: { confirmed: true } });
    assert.equal((await direct).ok, true);
    const selected = await select(planner, 'serial');
    assert.equal((await display(base)).serial.find(row => row.key === 'admission').text, nonce);
    const final = await select(selected, 'graph');
    const { runId } = await frames(await plan(final, 'Only the Planner', { mode: 'graph' }));
    assert.deepEqual(starts(), [runId]);
    assert.deepEqual(requests.map(r => r.probe), [{ nonce: graph, session: runId }]);
  });

scenario('Admitting Compile detaches late Direct preparation without touching the admitted Pi',
  async ({ t, post, open, select, display, plan, starts, source, requests }) => {
    const base = await open();
    await writeFile(join(source, 'ask-startup'), '');
    await writeFile(join(source, 'record-pids'), '');
    const preparing = post('workbench_session', {
      operation: 'prepare', repository: source, ...base, mode: 'serial', model,
    });
    let pid;
    await t.waitFor(async () => {
      const { serial } = await display(base);
      assert.ok(serial.some(row => row.request?.title === 'First turn?'));
      pid = Number(serial.find(row => row.key === 'pid').text);
      assert.ok(pid > 0);
    }, { timeout: 25_000 });
    await rm(join(source, 'ask-startup'));
    const planner = await select(base, 'graph');
    const nonce = (await display(base)).graph.find(row => row.key === 'admission').text;
    const { runId } = await frames(await plan(planner, 'Admit only Compile', { mode: 'graph' }));
    assert.equal((await (await preparing).json()).errorInfo.code, 'SESSION_NOT_FOUND');
    await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }), { timeout: 8000 });
    assert.deepEqual(starts(), [runId]);
    assert.deepEqual(requests.map(r => r.probe), [{ nonce, session: runId }]);
  });

scenario('A Direct Home that misses an outdated spare replaces it before the first turn',
  async ({ t, read, open, select, source, agent, requests, starts, spares, imports, stages }) => {
    const ready = () => spares.filter(role => role === 'NodeAgent').length;
    await t.waitFor(() => assert.equal(ready(), 1), { timeout: 35000 });
    const base = await open();
    // Change startup inputs on disk, without an HTTP settings save or any Run.
    await writeFile(join(agent, 'extensions.json'), JSON.stringify({ overrides: { 'pi-n:fast': true } }));
    const selected = await select(base);
    // A maintenance pass can also notice the invalidation before select.
    // In either case the new Home must not adopt the stale process.
    assert.ok([...stages.values()].every(row => row.bind_spare === undefined || ready() > 1));
    await t.waitFor(() => assert.ok(imports.filter(item => item.role === 'NodeAgent').length >= 2,
      'a cold Home must not leave a stale Direct worker in the slot'), { timeout: 10000 });
    await t.waitFor(() => assert.ok(ready() >= 2), { timeout: 35000 });
    assert.deepEqual(starts(), []);
    assert.equal(requests.length, 0);
    await read('workbench_session', { operation: 'release', ...selected, repository: source });
  }, undefined, { trace: true });

// Isolate the dialog from unrelated work: do not start Planner or
// Graph cache preparation while checking Direct's refill.
scenario('An unanswered Direct startup question lets the next spare finish',
  async ({ t, read, open, select, display, source, requests, starts, spares }) => {
    const ready = () => spares.filter(role => role === 'NodeAgent').length;
    await t.waitFor(() => assert.equal(ready(), 1), { timeout: 35_000 });
    await writeFile(join(source, 'ask-startup'), '');
    const base = await open();
    const [selected] = await Promise.all([select(base), (async () => {
      let prompt;
      await t.waitFor(async () => {
        prompt = (await display(base)).serial.find(row => row.request?.title === 'First turn?');
        assert.ok(prompt);
      }, { timeout: 10_000 });
      // Holding foreground priority until select returns deadlocks here.
      await t.waitFor(() => assert.equal(ready(), 2), { timeout: 30_000 });
      assert.deepEqual(starts(), []);
      assert.equal(requests.length, 0);
      await read('session_ui', { operation: 'respond', key: prompt.key, response: { confirmed: true } });
    })()]);
    await read('workbench_session', { operation: 'release', ...selected, repository: source });
  }, undefined, { trace: true });

scenario('Prepared Home keeps startup UI, role isolation and the same Pi through admission',
  async ({ t, api, read, open, select, display, plan, source, config, requests, starts, stages, spares }) => {
    await read('save_config', { config: { ...config, maxParallel: 1, maxFeedback: 0 } });
    await t.waitFor(() => assert.ok(spares.includes('NodeAgent') && spares.includes('Planner')), { timeout: 45_000 });
    assert.deepEqual(starts(), []);
    assert.deepEqual(requests, []);
    // Both discoveries must run the global startup hook, but only Direct
    // can grant trust to a project extension installed after prepare.
    await mkdir(join(source, '.pi/extensions'), { recursive: true });
    await writeFile(join(source, '.pi/extensions/trust.ts'), `
      export default function(pi) {
        pi.on('session_start', (_, ctx) => ctx.ui.setStatus('project', 'trusted'));
      }`);
    await writeFile(join(source, 'ask-startup'), '');
    for (const mode of ['serial', 'graph']) {
      const base = await open();
      const loading = select(base, mode);
      let nonce;
      const [ref] = await Promise.all([loading, (async () => {
        let prompt;
        await t.waitFor(async () => {
          const rows = (await display(base))[mode];
          prompt = rows.find(row => row.request?.title === 'First turn?');
          assert.ok(prompt);
          nonce = rows.find(row => row.key === 'admission').text;
        }, { timeout: 12_000 });
        await read('session_ui', { operation: 'respond', key: prompt.key, response: { confirmed: true } });
      })()]);
      assert.equal((await display(ref))[mode].some(row => row.key === 'project'), mode === 'serial');
      const { runId } = await frames(await plan(ref, 'prepared ' + mode, { mode }));
      if (mode === 'serial') await completed(api, runId, 1);
      assert.deepEqual(requests.at(-1).probe, { nonce, session: runId });
      const trace = stages.get(runId);
      assert.ok(Number.isFinite(trace?.bind_spare), JSON.stringify(trace));
      assert.ok(Number.isFinite(trace.prepare_imports), 'idle spares must finish transport preparation');
      assert.equal(Number.isFinite(trace.compile_flush), process.platform !== 'win32',
        'Windows source spares must not write an implicit compile cache before Ready');
      assert.equal(trace.spawn, undefined);
    }
    assert.equal(requests.length, 2);
    assert.equal(starts().length, 2);
  }, undefined, { trace: true });

scenario('Direct fences stale bindings after Direct → Compile → Direct and accepts one of two independent writes',
  async ({ open, select, display, read, plan, api, starts, requests }) => {
    const first = await select(await open());
    const status = async ref => (await display(ref)).serial.find(row => row.key === 'admission').text;
    const nonce = await status(first);
    const graph = await select(first, 'graph');
    const planner = (await display(graph)).graph.find(row => row.key === 'admission');
    assert.ok(planner && planner.text !== nonce, 'the two roles must not share a Pi runtime');
    const current = await select(graph);
    assert.equal(current.workbenchSessionId, first.workbenchSessionId);
    assert.notEqual(current.sessionBinding, first.sessionBinding);
    assert.equal(await status(current), nonce);
    const stale = await plan(first, 'old window');
    assert.equal((await stale.json()).errorInfo.code, 'SESSION_BINDING_STALE');
    assert.deepEqual(starts(), []);
    // Different operation tokens: HTTP deduplication cannot decide this race.
    // No catalog request has occurred on either role.
    const goals = [randomUUID(), randomUUID()];
    const results = await Promise.all(goals.map(goal => plan(current, goal)));
    const winner = results.filter(response => response.ok);
    assert.equal(winner.length, 1);
    const loser = results.find(response => !response.ok);
    assert.ok(['SESSION_IN_USE', 'SESSION_NOT_FOUND'].includes((await loser.json()).errorInfo.code));
    const { runId } = await frames(winner[0]);
    const { sessionId } = await completed(api, runId, 1);
    assert.deepEqual(starts(), [runId]);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].probe, { nonce, session: runId });
    const messages = JSON.stringify(requests[0].messages);
    assert.deepEqual(goals.filter(goal => messages.includes(goal)), [goals[results.indexOf(winner[0])]]);
    const parked = await read('session_ui', { operation: 'run', runId, sessionId });
    assert.equal(parked.display.find(row => row.key === 'admission')?.text, nonce);
  });

async function visitService(t, file) {
  let url;
  await t.waitFor(async () => {
    const port = await readFile(file, 'utf8');
    assert.match(port, /^[1-9][0-9]+$/);
    url = 'http://127.0.0.1:' + port;
  }, { timeout: 10_000 });
  return async () => (await fetch(url, { signal: AbortSignal.timeout(3000) })).text();
}

// The backend sweeps retained services, parked agents and unconsumed
// launches every 30s. Allow a second pass if the first finds a busy Run.
const maintenanceWait = { interval: 250, timeout: 65_000 };

// An acknowledged handoff revokes writing before the replacement process
// finishes exiting. Check the final count and identify the surviving parent
// by PID *and* by its uninterrupted request counter, not just a pool entry.
async function onlyServingParent(t, api, runId, pid, visit, nonce) {
  await t.waitFor(async () => {
    const resident = await api('get_resident_processes');
    assert.equal(resident.workbenchSessions, 0);
    assert.equal(resident.backgroundServices.find(item => item.runId === runId)?.count, 1);
  }, maintenanceWait);
  process.kill(pid, 0);
  assert.equal(await visit(), nonce + ':3');
}

async function deleteSettled(t, post, runId) {
  // The execution record can be visible just before the driver exits.
  const deadline = Date.now() + 10_000;
  for (;;) {
    const response = await post('delete_run', { runId });
    const body = await response.json();
    if (response.ok) return;
    assert.equal(body.errorInfo?.code, 'CONFLICT', JSON.stringify(body));
    assert.match(body.errorInfo.message, /Wait for the current operation to finish/);
    assert.ok(Date.now() < deadline, 'driver did not release the Run');
    await new Promise(resolve => setTimeout(resolve, 50));
    t.signal.throwIfAborted();
  }
}

scenario('Direct protects a localhost service started AFTER settlement under real resident pressure',
  async ({ t, api, open, select, plan, source, read, post, requests }) => {
    const start = async lease => {
      const { runId } = await frames(await plan(await select(await open(lease)), 'park ' + randomUUID()));
      await completed(api, runId, 1);
      return runId;
    };
    const lease = randomUUID();
    const runId = await start(lease);
    const nonce = requests[0].probe.nonce;
    // No child, listener or pending command existed when agent_settled fired.
    const { maxParkedAgents, idleTtlSecs } = await api('get_resident_processes');
    assert.equal(idleTtlSecs, 0);
    assert.equal(maxParkedAgents, 8);
    await writeFile(join(source, 'serve-' + nonce), '');
    const visit = await visitService(t, join(source, 'port-' + nonce));
    assert.equal(await visit(), nonce + ':1');
    await read('workbench_session', { operation: 'abandon', leaseIds: [lease] });
    const next = await start();
    const expected = [runId];
    for (let i = 1; i < maxParkedAgents; i++) expected.push(await start());
    // EOF initiates shutdown, but a slow exit can outlive settlement.
    // Verify the exact survivors, not just that the pool is below its cap.
    await t.waitFor(async () => {
      const { parkedAgents } = await api('get_resident_processes');
      assert.ok(!parkedAgents.some(agent => agent.runId === next), 'should evict the oldest eligible agent');
      assert.deepEqual(parkedAgents.map(agent => agent.runId).sort(), [...expected].sort());
    }, maintenanceWait);
    assert.equal((await read('release_resident_processes', { runId, scope: 'agents' })).releasedAgents, 0);
    assert.equal(await visit(), nonce + ':2');
    await read('control', { action: 'intervene', runId, ...await branch(api, runId), node: 'task', requestId: randomUUID(), instruction: 'follow-up' });
    await completed(api, runId, 2);
    assert.equal(requests.at(-1).probe.nonce, nonce);
    assert.equal(requests.length, maxParkedAgents + 2, 'an eviction check is never a model input');
    assert.equal(await visit(), nonce + ':3');
    await deleteSettled(t, post, runId);
    await t.waitFor(() => assert.rejects(visit()), { timeout: 10_000 });
  });

scenario('Direct rotation keeps the serving parent alive but fences its original transcript and input',
  async ({ t, api, open, select, display, plan, source, read, post, requests, starts }) => {
    await writeFile(join(source, 'record-pids'), '');
    const lease = randomUUID();
    const ref = await select(await open(lease));
    const status = (await display(ref)).serial;
    const pid = Number(status.find(item => item.key === 'pid').text);
    const nonce = status.find(item => item.key === 'admission').text;
    const { runId } = await frames(await plan(ref, 'start the serving parent'));
    await completed(api, runId, 1);
    await writeFile(join(source, 'test-writer-' + nonce), '');
    await writeFile(join(source, 'serve-' + nonce), '');
    const visit = await visitService(t, join(source, 'port-' + nonce));
    assert.equal(await visit(), nonce + ':1');
    const transcript = await readFile(join(source, 'writer-' + nonce), 'utf8');
    const writes = async () => (await readFile(transcript, 'utf8')).split('\n')
      .filter(line => line.includes('"customType":"server-probe"')).length;
    assert.equal(await writes(), 1, 'the extension originally has write access');
    await read('provider_auth', { version: 1, operation: 'logout', provider: 'spare' });
    await read('control', { action: 'intervene', runId, ...await branch(api, runId), node: 'task', requestId: randomUUID(), instruction: 'fresh turn' });
    await completed(api, runId, 2);
    assert.equal(requests.length, 2);
    assert.notEqual(requests[1].probe.nonce, nonce, 'the stale parent cannot execute the next turn');
    assert.deepEqual(starts(), [runId]);
    await read('workbench_session', { operation: 'abandon', leaseIds: [lease] });
    await read('release_resident_processes', { runId, scope: 'agents' });
    assert.equal(await visit(), nonce + ':2');
    process.kill(pid, 0);
    assert.equal(await writes(), 1, 'a late service callback cannot append to the new writer');
    await onlyServingParent(t, api, runId, pid, visit, nonce);
    assert.equal(await writes(), 1, 'the surviving parent stays fenced after cleanup');
    await deleteSettled(t, post, runId);
    await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }), { timeout: 10_000 });
  });

for (const state of ['currently parked', 'already retired', 'active', 'active with child']) {
  scenario('Direct history edit preserves the ' + state + ' serving parent',
    async ({ t, api, open, select, plan, display, source, read, post, requests, entered, release }) => {
      const active = state.startsWith('active');
      const child = state === 'active with child';
      const rotated = state === 'already retired';
      await writeFile(join(source, 'record-pids'), '');
      const ref = await select(await open());
      const rows = (await display(ref)).serial;
      const nonce = rows.find(row => row.key === 'admission').text;
      const pid = Number(rows.find(row => row.key === 'pid').text);
      const oldText = 'start a service before editing history';
      if (child) await spawnChildServer(source, nonce);
      const { runId } = await frames(await plan(ref, oldText));
      await completed(api, runId, 1);
      if (child) await rm(join(source, 'spawn-' + nonce));
      else await writeFile(join(source, 'serve-' + nonce), '');
      const visit = await visitService(t, join(source, child ? 'service-port' : 'port-' + nonce));
      const prefix = child ? 'count:' : nonce + ':';
      assert.equal(await visit(), prefix + '1');
      if (active) {
        await read('control', { action: 'intervene', runId, ...await branch(api, runId), node: 'task', requestId: randomUUID(), instruction: 'hold-provider' });
        await entered;
        assert.equal(requests[1].probe.nonce, nonce);
        assert.equal(await visit(), prefix + '2');
      }
      if (rotated) {
        await read('provider_auth', { version: 1, operation: 'logout', provider: 'spare' });
        await read('control', { action: 'intervene', runId, ...await branch(api, runId), node: 'task', requestId: randomUUID(), instruction: 'rotate' });
        await completed(api, runId, 2);
        assert.notEqual(requests[1].probe.nonce, nonce);
        assert.ok((await api('get_resident_processes')).backgroundServices.some(s => s.runId === runId));
      }
      const snapshot = await api('snapshot', { runId });
      if (active) assert.deepEqual(snapshot.executions.map(e => e.status), ['completed', 'running']);
      await read('edit_node', { runId, branchSequence: snapshot.eventCursor, node: 'task',
        executionId: snapshot.executions[0].id, oldText, instruction: 'replace the opening' });
      // Do not release the old provider response to make the edit succeed.
      await completed(api, runId, rotated || active ? 3 : 2);
      if (active) {
        const provider = await entered;
        await t.waitFor(() => assert.ok(provider.destroyed), { timeout: 5000 });
        release();
      }
      assert.notEqual(requests.at(-1).probe.nonce, nonce);
      assert.ok(JSON.stringify(requests.at(-1).messages).includes('replace the opening'));
      assert.ok(!JSON.stringify(requests.at(-1).messages).includes(oldText));
      process.kill(pid, 0);
      assert.equal(await visit(), prefix + (active ? '3' : '2'));
      await deleteSettled(t, post, runId);
      await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }), { timeout: 10000 });
      await t.waitFor(() => assert.rejects(visit()), { timeout: 10000 });
    });
}

scenario('LRU cannot publish a late child after Run deletion',
  async ({ t, api, open, select, display, plan, source, post }) => {
    const start = async ref => {
      const { runId } = await frames(await plan(ref ?? await select(await open()), 'park ' + randomUUID()));
      await completed(api, runId, 1);
      return runId;
    };
    const ref = await select(await open());
    const nonce = (await display(ref)).serial.find(row => row.key === 'admission').text;
    await spawnChildServer(source, nonce, 'spawn-on-eviction-');
    const runId = await start(ref);
    const { maxParkedAgents } = await api('get_resident_processes');
    for (let i = 1; i < maxParkedAgents; i++) await start();
    const deleteDuringExit = async () => {
      const visit = await visitService(t, join(source, 'service-port'));
      assert.equal(await visit(), 'count:1');
      await deleteSettled(t, post, runId);
      await writeFile(join(source, 'finish-eviction'), '');
      return visit;
    };
    const [, visit] = await Promise.all([start(), deleteDuringExit()]);
    assert.equal(await readFile(join(source, 'eviction-resumed'), 'utf8'), nonce);
    assert.ok(!(await api('get_resident_processes')).backgroundServices.some(s => s.runId === runId));
    await t.waitFor(() => assert.rejects(visit()), { timeout: 5000 });
  });

async function spawnChildServer(source, nonce, trigger = 'spawn-') {
  await writeFile(join(source, 'server.cjs'), `
    let n = 0;
    const server = require('node:http').createServer((req, res) => res.end('count:' + ++n));
    server.listen(0, '127.0.0.1', () => require('node:fs').writeFileSync('service-port', String(server.address().port)));
    setTimeout(() => process.exit(1), 90000);
  `);
  await writeFile(join(source, trigger + nonce), '');
}

for (const kind of ['in-process listener', 'child server', 'child after Pi exit']) {
  scenario('Direct failed follow-up preserves an earlier ' + kind,
    async ({ t, api, open, select, display, plan, source, read, post, requests }) => {
      const ref = await select(await open());
      const nonce = (await display(ref)).serial.find(item => item.key === 'admission').text;
      const child = kind !== 'in-process listener';
      const exit = kind === 'child after Pi exit';
      if (child) await spawnChildServer(source, nonce);
      const { runId } = await frames(await plan(ref, 'start the server'));
      await completed(api, runId, 1);
      if (child) await rm(join(source, 'spawn-' + nonce));
      else {
        await writeFile(join(source, 'test-writer-' + nonce), '');
        await writeFile(join(source, 'serve-' + nonce), '');
      }
      const visit = await visitService(t, join(source, child ? 'service-port' : 'port-' + nonce));
      const prefix = child ? 'count:' : nonce + ':';
      assert.equal(await visit(), prefix + '1');
      if (exit) await writeFile(join(source, 'fail-' + nonce), '');
      await read('control', { action: 'intervene', runId, ...await branch(api, runId), node: 'task', requestId: randomUUID(),
        instruction: 'refuse-direct-follow-up' });
      await t.waitFor(async () => {
        const state = await api('snapshot', { runId });
        assert.deepEqual(state.executions.map(e => e.status), ['completed', 'failed']);
      }, { timeout: 25_000 });
      assert.equal(requests.length, exit ? 1 : 2);
      assert.equal(requests.at(-1).probe.nonce, nonce, 'the original host received the follow-up');
      const resident = await read('release_resident_processes', { runId, scope: 'agents' });
      assert.equal(await visit(), prefix + '2');
      assert.ok(resident.status.backgroundServices.some(owner => owner.runId === runId));
      assert.ok(!resident.status.parkedAgents.some(owner => owner.runId === runId));
      if (!child) {
        // The failed attempt is not a reusable writer. A new request may
        // run, but the former Pi must remain a service, not a second writer.
        await read('control', { action: 'intervene', runId, ...await branch(api, runId), node: 'task', requestId: randomUUID(),
          instruction: 'send a fresh question' });
        await completed(api, runId, 3);
        assert.equal(requests.length, 3);
        assert.notEqual(requests[2].probe.nonce, nonce);
        assert.equal(await visit(), prefix + '3');
        const file = await readFile(join(source, 'writer-' + nonce), 'utf8');
        const writes = (await readFile(file, 'utf8')).split('\n').filter(row => row.includes('"customType":"server-probe"'));
        assert.equal(writes.length, 1, 'the serving parent no longer has transcript authority');
      }
      await deleteSettled(t, post, runId);
      await t.waitFor(() => assert.rejects(visit()), { timeout: 10_000 });
    });
}

scenario('A Direct child server keeps its state across page departure, another project and agent rotation',
  async ({ t, api, open, select, display, plan, source, read, post, requests }) => {
    const lease = randomUUID();
    const ref = await select(await open(lease));
    const nonce = (await display(ref)).serial.find(item => item.key === 'admission').text;
    await spawnChildServer(source, nonce);
    const { runId } = await frames(await plan(ref, 'start the server'));
    await completed(api, runId, 1);
    const visit = await visitService(t, join(source, 'service-port'));
    assert.equal(await visit(), 'count:1');
    const repository = join(source, '..', 'other');
    await mkdir(repository);
    const other = randomUUID();
    const opened = await read('workbench_session', { operation: 'open', repository, leaseId: other });
    await read('workbench_session', { operation: 'select', repository, ...opened, mode: 'graph', model });
    await read('workbench_session', { operation: 'abandon', leaseIds: [lease, other] });
    assert.equal(await visit(), 'count:2');
    await read('provider_auth', { version: 1, operation: 'logout', provider: 'spare' });
    await read('control', { action: 'intervene', runId, ...await branch(api, runId), node: 'task', requestId: randomUUID(), instruction: 'follow-up' });
    await completed(api, runId, 2);
    assert.notEqual(requests.at(-1).probe.nonce, nonce, 'expected a fresh agent after invalidation');
    assert.equal(await visit(), 'count:3');
    assert.ok((await api('get_resident_processes')).backgroundServices.some(item => item.runId === runId));
    await deleteSettled(t, post, runId);
    await t.waitFor(() => assert.rejects(visit()), { timeout: 10_000 });
  });

scenario('A page can leave during startup without retiring another window or leaving a live Pi',
  async ({ t, open, select, display, source, read, post, starts }) => {
    await writeFile(join(source, 'record-pids'), '');
    const other = await select(await open());
    const kept = await display(other);
    const lease = randomUUID();
    const base = await select(await open(lease), 'graph');
    await writeFile(join(source, 'ask-startup'), '');
    const loading = post('workbench_session', { operation: 'select', repository: source, ...base, mode: 'serial', model });
    let prompt, pids;
    await t.waitFor(async () => {
      const view = await display(base);
      prompt = view.serial.find(item => item.request?.title === 'First turn?');
      assert.ok(prompt);
      pids = [view.serial, view.graph].map(rows => Number(rows.find(item => item.key === 'pid').text));
      for (const pid of pids) { assert.ok(pid > 0); process.kill(pid, 0); }
    }, { timeout: 15_000 });
    await read('workbench_session', { operation: 'abandon', leaseIds: [lease] });
    assert.equal((await (await loading).json()).errorInfo.code, 'SESSION_NOT_FOUND');
    await t.waitFor(async () => {
      assert.deepEqual(await display(base), { serial: [], graph: [] });
      for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    }, { timeout: 5000 });
    assert.equal((await post('session_ui', { operation: 'respond', key: prompt.key, response: { confirmed: true } })).ok, false);
    assert.deepEqual(await display(other), kept);
    assert.deepEqual(starts(), []);
  });

async function prepareOpening({ read, source, t }, ref, mode = 'serial') {
  const command = body => read('extension_command', { repository: source, ...body });
  const { instance } = await command({ operation: 'catalog', ...ref, mode });
  const address = { instance, commandId: randomUUID(), ...(ref.sessionRunId
    ? { sessionRunId: ref.sessionRunId } : { sessionBinding: ref.sessionBinding }) };
  await command({ ...address, operation: 'execute', mode, text: '/first-turn' });
  let reply;
  await t.waitFor(async () => {
    reply = await command({ ...address, operation: 'poll' });
    assert.notEqual(reply.status, 'pending');
  }, { timeout: 10_000 });
  assert.equal(reply.status, 'complete');
  // The callback may reach Pi's queue after the handler has acknowledged.
  let opening = reply.opening;
  if (!opening) {
    await t.waitFor(async () => {
      opening = await command({ operation: 'pending_opening', ...ref, mode });
      assert.ok(opening);
    }, { timeout: 10_000 });
  }
  assert.equal(opening.instance, instance);
  assert.ok(opening.ticket);
  assert.equal(opening.goal, '/native');
  assert.ok(!JSON.stringify(opening).includes(hidden));
  return opening;
}

scenario('A rejected native opening keeps the exact Pi call; competing text and a second use never dispatch',
  async fixture => {
    const { open, select, plan, starts, db, requests, calls, api, read, source } = fixture;
    const ref = await select(await open());
    const opening = await prepareOpening(fixture, ref);
    const submit = (goal = opening.goal) => plan(ref, goal, { literalSlash: true, openingTicket: opening.ticket });
    const foreign = await plan(ref, opening.goal, { literalSlash: true, openingTicket: randomUUID() });
    for (const result of [foreign, await plan(ref, opening.goal), await submit('substituted')]) {
      assert.equal((await result.json()).errorInfo.code, 'SESSION_INPUT_CHANGED');
    }
    db.exec(`CREATE TRIGGER reject_first AFTER INSERT ON operation_receipts
      WHEN json_extract(NEW.payload, '$.kind')='Finished' AND json_extract(NEW.payload, '$.status')=200
      BEGIN SELECT RAISE(ABORT,'reject native admission'); END`);
    try {
      const failure = await (await submit()).text();
      assert.match(failure, /reject native admission/);
      assert.doesNotMatch(failure, /event: run_started/);
    } finally { db.exec('DROP TRIGGER reject_first'); }
    assert.deepEqual(starts(), []);
    assert.equal(requests.length, 0);
    const pending = () => read('extension_command', { ...ref, operation: 'pending_opening', mode: 'serial', repository: source });
    assert.deepEqual(await pending(), opening, 'rollback returns the same pending call');
    assert.deepEqual(await pending(), opening, 'observing the call must not consume it');
    const { runId } = await frames(await submit());
    await completed(api, runId, 1);
    const replay = await submit();
    assert.equal((await replay.json()).errorInfo.code, 'SESSION_NOT_FOUND');
    const start = db.prepare("SELECT payload FROM events WHERE run_id=? AND kind='direct_opened'").get(runId);
    for (const secret of [opening.ticket, ref.sessionBinding, hidden]) assert.ok(!start.payload.includes(secret));
    assert.deepEqual(starts(), [runId]);
    assert.equal(requests.length, 1);
    assert.ok(JSON.stringify(requests[0].messages).includes(hidden));
    assert.equal(await readFile(calls, 'utf8'), requests[0].probe.nonce + '\n');
  });

scenario('Compile consumes its own native opening through the Planner, not a graph worker', async fixture => {
  const { open, select, plan, calls, starts, requests } = fixture;
  const ref = await select(await open(), 'graph');
  const { ticket, goal } = await prepareOpening(fixture, ref, 'graph');
  const { runId } = await frames(await plan(ref, goal, { mode: 'graph', openingTicket: ticket, literalSlash: true }));
  assert.deepEqual(starts(), [runId]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].probe.session, runId);
  assert.ok(JSON.stringify(requests[0].messages).includes(hidden));
  assert.equal(await readFile(calls, 'utf8'), requests[0].probe.nonce + '\n');
});

for (const stage of ['settled', 'saved']) {
  scenario('Compile protects a ' + stage + ' Planner service across writer replacement',
    async ({ t, api, open, select, display, plan, source, read, post, requests, starts }) => {
      await writeFile(join(source, 'record-pids'), '');
      const lease = randomUUID();
      const home = await select(await open(lease), 'graph');
      const initial = () => plan(home, 'initial', { mode: 'graph' }).then(frames);
      let runId, rows;
      if (stage === 'saved') {
        ({ runId } = await initial());
        await read('extension_command', { sessionRunId: runId, repository: source, operation: 'catalog', mode: 'graph' });
        rows = (await read('session_ui', { operation: 'run', runId })).display;
      } else {
        rows = (await display(home)).graph;
      }
      const pid = Number(rows.find(item => item.key === 'pid').text);
      const nonce = rows.find(item => item.key === 'admission').text;
      await writeFile(join(source, 'serve-' + nonce), '');
      const visit = await visitService(t, join(source, 'port-' + nonce));
      assert.equal(await visit(), nonce + ':1');
      if (!runId) ({ runId } = await initial());
      await read('workbench_session', { operation: 'abandon', leaseIds: [lease] });
      await read('provider_auth', { version: 1, operation: 'logout', provider: 'spare' });
      await frames(await plan({}, 'revision', { mode: 'graph', revisionRunId: runId }));
      await read('release_resident_processes', { runId, scope: 'agents' });
      assert.deepEqual(starts(), [runId]);
      assert.equal(requests.length, 2);
      assert.notEqual(requests[1].probe.nonce, nonce);
      assert.equal(requests[1].probe.session, runId);
      process.kill(pid, 0);
      await writeFile(join(source, 'test-writer-' + nonce), '');
      assert.equal(await visit(), nonce + ':2');
      const transcript = await readFile(join(source, 'writer-' + nonce), 'utf8');
      assert.doesNotMatch(await readFile(transcript, 'utf8'), /"customType":"server-probe"/);
      await onlyServingParent(t, api, runId, pid, visit, nonce);
      assert.doesNotMatch(await readFile(transcript, 'utf8'), /"customType":"server-probe"/);
      await deleteSettled(t, post, runId);
      await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }), { timeout: 10_000 });
    });
}

scenario('Direct native transfer can review a graph after restart without a typed user turn',
  async fixture => {
    const { open, select, plan, config, api, read } = fixture;
    const ref = await select(await open());
    const turn = await prepareOpening(fixture, ref);
    const source = await frames(await plan(ref, turn.goal, { openingTicket: turn.ticket, literalSlash: true }));
    await completed(api, source.runId, 1);
    // The Compile preference belongs to the new graph, never the parent.
    await read('save_config', { config: { ...config, postTaskReview: true, maxFeedback: 1, maxParallel: 2 } });
    const child = await read('branch_conversation', { runId: source.runId, mode: 'graph' });
    assert.equal(child.config.postTaskReview, true);
    assertDirectConfig((await api('snapshot', { runId: source.runId })).config);
    const { runId } = child;
    const next = await prepareOpening(fixture, { sessionRunId: runId }, 'graph');
    await frames(await plan({}, next.goal, { mode: 'graph', revisionRunId: runId, commandInstance: next.instance,
      requestId: next.ticket, literalSlash: true, config: { ...config, postTaskReview: true } }));
    const draft = await api('snapshot', { runId });
    assert.equal(draft.phase, 'awaiting_approval');
    assert.equal(draft.config.postTaskReview, true);
    return runId;
  }, async ({ api, read, requests, calls, t }, runId) => {
    const draft = await api('snapshot', { runId });
    await read('control', { action: 'approve', ...graphDraft(draft) });
    await completed(api, runId, 1);
    await t.waitFor(async () => {
      const state = await api('snapshot', { runId });
      assert.ok(state.events.some(e => e.type === 'planner_review_finished'));
      assert.equal(state.planning.status, 'success', state.planning.error);
      assert.equal(state.phase, 'completed');
    }, { timeout: 25000 });
    assert.equal(requests.at(-1).probe.session, runId);
    assert.equal((await readFile(calls, 'utf8')).trim().split('\n').length, 2);
  }, { createGraph: true, createGraphAt: 2 });

scenario('Planner custom receipt survives provider failure and restart without replaying its title',
  async fixture => {
    const { open, select, plan, api, requests, calls, starts } = fixture;
    const ref = await select(await open(), 'graph');
    const { ticket, goal } = await prepareOpening(fixture, ref, 'graph');
    const failed = await (await plan(ref, goal, { mode: 'graph', openingTicket: ticket, literalSlash: true })).text();
    assert.match(failed, /explicit validation failure/);
    const [runId] = starts();
    const state = await api('snapshot', { runId });
    assert.equal(state.planning.status, 'failed');
    assert.equal(requests.length, 1);
    return { runId, planningId: state.planningId, calls: await readFile(calls, 'utf8') };
  }, async ({ plan, api, requests, calls }, saved) => {
    const { runId, planningId } = saved;
    const next = await frames(await plan({}, '', { mode: 'graph', revisionRunId: runId, continuePlanningId: planningId }));
    assert.equal(next.runId, runId);
    const state = await api('snapshot', { runId });
    assert.equal(state.planning.status, 'success');
    assert.equal(state.planning.continuedFrom, planningId);
    assert.equal(requests.length, 2);
    const messages = JSON.stringify(requests[1].messages);
    assert.equal(messages.split(hidden).length, 2);
    assert.doesNotMatch(messages, /piNTurnId|piNCustomTurnId|\/native/);
    assert.equal(await readFile(calls, 'utf8'), saved.calls);
  }, { rejectCustomOnce: true });

scenario('Compile reviews a delivered graph after a custom opening and restart without rerunning the extension',
  async fixture => {
    const { open, select, plan, config, api, requests, starts, calls } = fixture;
    const ref = await select(await open(), 'graph');
    const { ticket, goal } = await prepareOpening(fixture, ref, 'graph');
    const { runId } = await frames(await plan(ref, goal, { mode: 'graph', openingTicket: ticket, literalSlash: true,
      config: { ...config, postTaskReview: true } }));
    const draft = await api('snapshot', { runId });
    assert.equal(draft.phase, 'awaiting_approval');
    assert.equal(draft.executions.length, 0);
    assert.deepEqual(draft.graph.nodes.map(node => node.id), ['worker']);
    assert.deepEqual(starts(), [runId]);
    assert.equal(requests.length, 2); // edit_graph, then finish planning
    assert.equal(await readFile(calls, 'utf8'), requests[0].probe.nonce + '\n');
    return runId;
  }, async ({ api, read, requests, calls, starts, t }, runId) => {
    const draft = await api('snapshot', { runId });
    await read('control', { action: 'approve', ...graphDraft(draft) });
    const worker = await completed(api, runId, 1);
    let result;
    await t.waitFor(async () => {
      result = await api('snapshot', { runId });
      assert.equal(result.events.filter(e => e.type === 'planner_review_finished').length, 1);
    }, { timeout: 25000 });
    assert.equal(result.planning.status, 'success', result.planning.error);
    assert.equal(result.phase, 'completed');
    assert.equal(result.executions.length, 1);
    assert.deepEqual(starts(), [runId]);
    assert.equal(requests.length, 4);
    assert.notEqual(worker.sessionId, runId);
    assert.equal(requests[2].probe.session, worker.sessionId);
    assert.ok(!JSON.stringify(requests[2].messages).includes(hidden));
    assert.equal(requests[3].probe.session, runId);
    assert.equal(requests[3].messages.filter(row => JSON.stringify(row).includes(hidden)).length, 1);
    assert.equal(await readFile(calls, 'utf8'), requests[0].probe.nonce + '\n');
  }, { createGraph: true });

scenario('Saved Planner catalog opens once while the retired writer is still alive',
  async ({ t, open, select, plan, display, source, read, post, requests }) => {
    await writeFile(join(source, 'record-pids'), '');
    await writeFile(join(source, 'hold-planner-exit'), '');
    const home = await select(await open(), 'graph');
    const rows = (await display(home)).graph;
    const nonce = rows.find(row => row.key === 'admission').text;
    const pid = Number(rows.find(row => row.key === 'pid').text);
    const { runId } = await frames(await plan(home, 'initial', { mode: 'graph' }));
    assert.equal(requests[0].probe.nonce, nonce);
    // No retries: a slow process exit must not occupy the saved writer slot.
    const menu = await read('extension_command', {
      sessionRunId: runId, repository: source, operation: 'catalog', mode: 'graph',
    });
    assert.ok(menu.commands.some(command => command.name === 'first-turn'));
    const next = (await read('session_ui', { operation: 'run', runId })).display;
    assert.notEqual(next.find(row => row.key === 'admission').text, nonce);
    process.kill(pid, 0);
    await rm(join(source, 'hold-planner-exit'));
    await writeFile(join(source, 'test-writer-' + nonce), '');
    await writeFile(join(source, 'serve-' + nonce), '');
    const visit = await visitService(t, join(source, 'port-' + nonce));
    assert.equal(await visit(), nonce + ':1');
    const transcript = await readFile(join(source, 'writer-' + nonce), 'utf8');
    assert.doesNotMatch(await readFile(transcript, 'utf8'), /"customType":"server-probe"/);
    assert.equal(requests.length, 1);
    await deleteSettled(t, post, runId);
    await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }), { timeout: 10000 });
  });

scenario('Compile revisions cannot replace a saved Planner opening or consume its ticket twice', async fixture => {
  const { api, open, select, read, source, plan, calls, requests, starts, db } = fixture;
  const { runId } = await frames(await plan(await select(await open(), 'graph'), 'initial', { mode: 'graph' }));
  const ref = { sessionRunId: runId };
  const fields = { mode: 'graph', revisionRunId: runId };
  // A quiet saved host can yield to a new revision.
  await read('extension_command', { ...ref, repository: source, operation: 'catalog', mode: 'graph' });
  await frames(await plan({}, 'ordinary follow-up', fields));
  const turn = await prepareOpening(fixture, ref, 'graph');
  const submit = () => plan({}, turn.goal, { ...fields, commandInstance: turn.instance, requestId: turn.ticket, literalSlash: true });
  const before = await api('snapshot', { runId });
  const conflict = await (await plan({}, 'competing text', fields)).text();
  assert.doesNotMatch(conflict, /event: run_started/);
  assert.match(conflict, /event: error/);
  assert.equal((await api('snapshot', { runId })).planningId, before.planningId);
  assert.equal(requests.length, 2);
  // Failure after taking the saved host but before admission must return
  // the same suspended call, not a fresh process or a replayed command.
  db.exec(`CREATE TRIGGER reject_revision BEFORE INSERT ON run_owned_directories
    BEGIN SELECT RAISE(ABORT,'cannot prepare revision'); END`);
  try {
    const refusal = await (await submit()).text();
    assert.match(refusal, /cannot prepare revision/);
    assert.doesNotMatch(refusal, /event: run_started/);
  } finally { db.exec('DROP TRIGGER reject_revision'); }
  assert.deepEqual(await read('extension_command', { operation: 'pending_opening', ...ref,
    repository: source, mode: 'graph' }), turn);
  const resumed = await frames(await submit());
  assert.equal(resumed.runId, runId);
  assert.equal(requests.length, 3);
  assert.equal(await readFile(calls, 'utf8'), requests[2].probe.nonce + '\n');
  assert.ok(JSON.stringify(requests[2].messages).includes(hidden));
  const replay = await (await submit()).text();
  assert.doesNotMatch(replay, /event: run_started/);
  assert.match(replay, /event: error/);
  assert.deepEqual(starts(), [runId]);
  assert.equal(requests.length, 3);
});

scenario('Planner history edit rejects a suspended call and then retires only the writer', async fixture => {
  const { api, open, select, plan, read, post, source, t, requests } = fixture;
  const { runId } = await frames(await plan(await select(await open(), 'graph'), 'initial', { mode: 'graph' }));
  const turn = await prepareOpening(fixture, { sessionRunId: runId }, 'graph');
  const address = { sessionRunId: runId, repository: source };
  const before = await api('snapshot', { runId });
  const cut = { runId, branchSequence: before.eventCursor, oldText: 'initial', instruction: 'edit the plan',
    detail: 'metadata', compact: true };
  const rejected = await post('edit_planner', { ...cut, requestId: randomUUID() });
  assert.equal(rejected.status, 409);
  assert.match(await rejected.text(), /prepared Pi input/);
  assert.equal((await api('snapshot', { runId })).eventCursor, before.eventCursor);
  // An opening already returned to its command is not offered to an
  // independent listener. Only the original instance and ticket can cancel.
  const cancelled = await read('extension_command', { ...address, operation: 'cancel',
    instance: turn.instance, commandId: turn.ticket });
  assert.equal(cancelled.status, 'cancelled');
  const rows = (await read('session_ui', { operation: 'run', runId })).display;
  const nonce = rows.find(row => row.key === 'admission').text;
  await writeFile(join(source, 'serve-' + nonce), '');
  const visit = await visitService(t, join(source, 'port-' + nonce));
  assert.equal(await visit(), nonce + ':1');
  const saved = await read('edit_planner', { ...cut, requestId: randomUUID() });
  assert.ok(saved.plannerHistory.pendingEditSequence > before.eventCursor);
  assert.equal(requests.length, 1);
  assert.ok((await api('get_resident_processes')).backgroundServices.some(s => s.runId === runId));
  assert.equal(await visit(), nonce + ':2');
  await deleteSettled(t, post, runId);
  await t.waitFor(() => assert.rejects(visit()), { timeout: 10000 });
});

scenario('Saved Planner preflight cannot be overtaken before Pi publishes its opening ticket',
  async ({ t, api, open, select, plan, source, requests, read }) => {
    const { runId } = await frames(await plan(await select(await open(), 'graph'), 'initial', { mode: 'graph' }));
    const address = { sessionRunId: runId, repository: source, mode: 'graph' };
    const menu = await read('extension_command', { ...address, operation: 'catalog' });
    const display = await read('session_ui', { operation: 'run', runId });
    const nonce = display.display.find(row => row.key === 'admission').text;
    const pending = () => read('extension_command', { ...address, operation: 'pending_opening' });
    await writeFile(join(source, 'delay-hook'), '');
    await writeFile(join(source, 'trigger-' + nonce), '');
    const fields = { mode: 'graph', revisionRunId: runId };
    try {
      await t.waitFor(async () => assert.equal(await readFile(join(source, 'inside-hook'), 'utf8'), nonce),
        { timeout: 10000 });
      assert.equal(await pending(), null);
      const conflict = await (await plan({}, 'competing text', fields)).text();
      assert.doesNotMatch(conflict, /event: run_started/);
      assert.match(conflict, /event: error/);
      assert.equal(requests.length, 1);
    } finally { await writeFile(join(source, 'release-hook'), ''); }
    let turn;
    await t.waitFor(async () => {
      turn = await pending();
      assert.equal(turn?.instance, menu.instance);
    }, { timeout: 10000 });
    await frames(await plan({}, turn.goal, { ...fields, commandInstance: turn.instance, requestId: turn.ticket }));
    assert.equal(requests.length, 2);
    assert.equal(requests[1].probe.nonce, nonce);
    assert.ok(!JSON.stringify(requests[1].messages).includes('competing text'));
    assert.equal((await api('snapshot', { runId })).runId, runId);
  });

// Exercise a non-Home command after the Planner and its worker have
// settled. The display title is deliberately not a runnable prompt.
async function savedNodeMenu(fixture, serial = false) {
  const { api, open, select, plan, read } = fixture;
  const mode = serial ? 'serial' : 'graph';
  const { runId } = await frames(await plan(await select(await open(), mode), 'create task', { mode }));
  if (!serial) await read('control', { action: 'approve', ...graphDraft(await api('snapshot', { runId })) });
  return nodeMenu(fixture, runId, await completed(api, runId, 1), serial);
}

async function nodeMenu({ read, source }, runId, worker, serial = false) {
  const mode = serial ? 'serial' : 'graph';
  const node = worker.node;
  const ref = { sessionRunId: runId, sessionId: worker.sessionId, repository: source };
  const command = body => read('extension_command', { ...ref, ...body });
  const catalog = { operation: 'catalog', mode, nodeScope: !serial, ...(!serial && { sessionNode: node }) };
  const { instance } = await command(catalog);
  return { worker, runId, node, mode, ref, command, catalog, instance };
}

async function savedNodeOpening(fixture, serial = false) {
  const call = await prepareNodeCall(fixture, await savedNodeMenu(fixture, serial));
  assert.equal(fixture.requests.length, serial ? 1 : 3);
  return call;
}

async function prepareNodeCall({ t, api }, { worker, runId, node, mode, ref, command, catalog, instance }) {
  const address = { instance, commandId: randomUUID() };
  await command({ ...address, operation: 'execute', mode, nodeScope: catalog.nodeScope, text: '/first-turn' });
  let opening;
  await t.waitFor(async () => {
    const job = await command({ ...address, operation: 'poll' });
    assert.equal(job.status, 'complete');
    opening = job.opening ?? await command({ operation: 'pending_opening', mode });
    assert.equal(opening?.goal, '/native');
  }, { timeout: 10000 });
  const msg = { action: 'intervene', runId, node, requestId: opening.ticket,
    ...(mode === 'serial' && await branch(api, runId)),
    commandInstance: instance, instruction: opening.goal, literalSlash: true };
  return { worker, runId, msg, catalog: { ...ref, ...catalog } };
}

scenario('Compile source node protects the serving host of a prepared call after the attempt settles',
  async fixture => {
    const { t, api, read, post, source, requests, starts, calls } = fixture;
    await writeFile(join(source, 'record-pids'), '');
    const { worker, runId, msg } = await savedNodeOpening(fixture);
    const sessionId = worker.sessionId;
    const rows = (await read('session_ui', { operation: 'run', runId, sessionId })).display;
    const pid = Number(rows.find(row => row.key === 'pid').text);
    const nonce = rows.find(row => row.key === 'admission').text;
    await writeFile(join(source, 'serve-' + nonce), '');
    const visit = await visitService(t, join(source, 'port-' + nonce));
    assert.equal(await visit(), nonce + ':1');
    await read('control', msg);
    await completed(api, runId, 2);
    assert.equal(requests[3].probe.nonce, nonce);
    assert.equal(await readFile(calls, 'utf8'), nonce + '\n');
    await read('release_resident_processes', { runId, scope: 'agents' });
    await read('control', { action: 'intervene', runId, node: msg.node, instruction: 'fresh turn', requestId: randomUUID() });
    await completed(api, runId, 3);
    assert.deepEqual(starts(), [runId]);
    assert.equal(requests.length, 5);
    assert.notEqual(requests[4].probe.nonce, nonce);
    assert.equal(requests[4].probe.session, sessionId);
    assert.equal(await visit(), nonce + ':2');
    process.kill(pid, 0);
    await deleteSettled(t, post, runId);
    await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }), { timeout: 10_000 });
  }, undefined, { createGraph: true });

for (const serial of [true, false]) scenario(
  (serial ? 'Saved Direct' : 'Compile node') + ' preflight cannot be overtaken before Pi publishes its opening ticket',
  async fixture => {
    const { t, api, read, post, source, requests } = fixture;
    const { worker, runId, node, mode, command, instance } = await savedNodeMenu(fixture, serial);
    const initial = serial ? 1 : 3;
    const rows = (await read('session_ui', { operation: 'run', runId, sessionId: worker.sessionId })).display;
    const nonce = rows.find(row => row.key === 'admission').text;
    const pending = () => command({ operation: 'pending_opening', mode });
    await writeFile(join(source, 'delay-hook'), '');
    await writeFile(join(source, 'trigger-' + nonce), '');
    try {
      await t.waitFor(async () => assert.equal(await readFile(join(source, 'inside-hook'), 'utf8'), nonce), { timeout: 10000 });
      assert.equal(await pending(), null);
      const response = await post('control', { action: 'intervene', runId, node, ...(serial && await branch(api, runId)),
        instruction: 'competing text', requestId: randomUUID() });
      assert.equal(response.status, 409);
      assert.equal((await api('snapshot', { runId })).executions.length, 1);
      assert.equal(requests.length, initial);
    } finally { await writeFile(join(source, 'release-hook'), ''); }
    let turn;
    await t.waitFor(async () => {
      turn = await pending();
      assert.equal(turn?.instance, instance);
    }, { timeout: 10000 });
    await read('control', { action: 'intervene', runId, node, ...(serial && await branch(api, runId)), commandInstance: instance,
      instruction: turn.goal, requestId: turn.ticket });
    await completed(api, runId, 2);
    assert.equal(requests.length, initial + 1);
    assert.equal(requests[initial].probe.nonce, nonce);
    assert.ok(!JSON.stringify(requests[initial].messages).includes('competing text'));
    assert.match(JSON.stringify(requests[initial].messages), /autonomous opening/);
  }, undefined, { createGraph: !serial });

scenario('A stalled resident cancellation cannot block Stop through a competing intervention', async fixture => {
  const { t, post, source, requests, api, read } = fixture;
  await writeFile(join(source, 'test-stall'), '');
  const { runId, node, command, mode, instance } = await savedNodeMenu(fixture, true);
  const nonce = requests[0].probe.nonce;
  await writeFile(join(source, 'trigger-' + nonce), '');
  let ticket;
  await t.waitFor(async () => {
    ticket = (await command({ operation: 'pending_opening', mode }))?.ticket;
    assert.ok(ticket);
  }, { timeout: 8000 });
  await writeFile(join(source, 'stall-' + nonce), '');
  await t.waitFor(async () => assert.equal(await readFile(join(source, 'stalled'), 'utf8'), nonce), { timeout: 5000 });
  let cancel, control;
  const stop = async () => {
    // An obsolete Stop must be rejected under Runtime, never delivered.
    const reply = await post('control', { action: 'stop', runId, executionId: randomUUID() });
    assert.equal(reply.status, 409, await reply.text());
  };
  try {
    cancel = command({ operation: 'cancel', instance, commandId: ticket });
    await stop();
    control = post('control', { action: 'intervene', runId, node, ...await branch(api, runId), requestId: randomUUID(), instruction: 'competing text' });
    // The Rust test verifies the exact mutex interleaving. This separate
    // transport check requires progress before Pi is allowed to reply.
    await read('get_resident_processes', {});
    const deadline = performance.now() + 1250;
    await stop();
    assert.ok(performance.now() < deadline, 'Stop waited for the stalled Pi');
  } finally {
    await writeFile(join(source, 'resume'), '');
    const [cancelled, response] = await Promise.all([cancel, control]);
    assert.equal(cancelled.status, 'cancelled');
    if (response.ok) {
      await response.body.cancel();
      await completed(api, runId, 2);
    } else assert.equal(response.status, 409, await response.text());
  }
});

// Preserve the service before the first prompt of a saved launch is
// enqueued, not just after an agent returns an error in finish_turn.
for (const kind of ['control', 'listener', 'child']) {
  scenario('Saved Direct launch after worker failure / ' + kind, async fixture => {
    const { t, api, open, select, display, plan, read, post, requests, source, db, calls } = fixture;
    const ref = await select(await open());
    const nonce = (await display(ref)).serial.find(row => row.key === 'admission').text;
    const child = kind === 'child';
    if (child) await spawnChildServer(source, nonce);
    const { runId } = await frames(await plan(ref, 'start temporary service'));
    const worker = await completed(api, runId, 1);
    if (child) await rm(join(source, 'spawn-' + nonce));
    else {
      await writeFile(join(source, 'test-writer-' + nonce), '');
      await writeFile(join(source, 'serve-' + nonce), '');
    }
    const visit = await visitService(t, join(source, child ? 'service-port' : 'port-' + nonce));
    const prefix = child ? 'count:' : nonce + ':';
    assert.equal(await visit(), prefix + '1');
    const owner = await nodeMenu(fixture, runId, worker, true);
    const { msg } = await prepareNodeCall(fixture, owner);
    db.exec(`CREATE TRIGGER fail_once BEFORE INSERT ON events WHEN NEW.kind='prepared'
      BEGIN SELECT RAISE(ABORT, 'worker preparation failed'); END`);
    try {
      await read('control', msg);
      await t.waitFor(async () => assert.equal((await api('snapshot', { runId })).executions[1]?.status, 'failed'),
        { timeout: 20000 });
    } finally { db.exec('DROP TRIGGER fail_once'); }
    assert.equal(await visit(), prefix + '2');
    assert.equal(requests.length, 1);
    if (kind !== 'control') await read('provider_auth', { version: 1, operation: 'logout', provider: 'spare' });
    assert.equal(await visit(), prefix + '3');
    const resume = () => api('snapshot', { runId }).then(state => post('control',
      { action: 'resume_node', ...recoveryTarget(state), node: owner.node }));
    const response = await resume();
    if (kind === 'control') {
      assert.ok(response.ok, await response.text());
      await completed(api, runId, 3);
      assert.equal(requests.length, 2);
      assert.equal(requests[1].probe.nonce, nonce);
      assert.ok(JSON.stringify(requests[1].messages).includes(hidden));
    } else {
      if (response.ok) {
        await response.body.cancel();
        await t.waitFor(async () => assert.equal((await api('snapshot', { runId })).executions[2]?.status, 'failed'),
          { timeout: 20000 });
      } else assert.equal(response.status, 409, await response.text());
      await t.waitFor(async () => assert.ok((await api('get_resident_processes')).backgroundServices
        .some(service => service.runId === runId)), { timeout: 5000 });
      const retry = await resume();
      assert.equal(retry.status, 409, await retry.text());
      assert.equal(requests.length, 1, 'no replacement can replay the opening');
    }
    assert.equal(await readFile(calls, 'utf8'), nonce + '\n');
    assert.equal(await visit(), prefix + '4');
    if (kind === 'listener') {
      const file = await readFile(join(source, 'writer-' + nonce), 'utf8');
      const writes = (await readFile(file, 'utf8')).split('\n').filter(row => row.includes('"customType":"server-probe"'));
      assert.equal(writes.length, 3, 'the serving parent no longer has transcript authority');
    }
    await deleteSettled(t, post, runId);
    await t.waitFor(() => assert.rejects(visit()), { timeout: 5000 });
  });
}

scenario('Only a retired source parent with no remaining service releases its own keepalive',
  async ({ t, api, open, select, display, plan, read, post, requests, source }) => {
    await writeFile(join(source, 'record-pids'), '');
    const ref = await select(await open());
    const view = (await display(ref)).serial;
    const pid = Number(view.find(row => row.key === 'pid').text);
    const nonce = view.find(row => row.key === 'admission').text;
    const { runId } = await frames(await plan(ref, 'temporary HTTP service'));
    await completed(api, runId, 1);
    // Unref only removes a Node keepalive; it is not evidence of server shutdown.
    await writeFile(join(source, 'unref-' + nonce), '');
    await writeFile(join(source, 'serve-' + nonce), '');
    const visit = await visitService(t, join(source, 'port-' + nonce));
    assert.equal(await visit(), nonce + ':1');
    await read('provider_auth', { version: 1, operation: 'logout', provider: 'spare' });
    await read('control', { action: 'intervene', runId, ...await branch(api, runId), node: 'task', requestId: randomUUID(), instruction: 'fresh writer' });
    await completed(api, runId, 2);
    assert.notEqual(requests.at(-1).probe.nonce, nonce);
    const count = async () => (await api('get_resident_processes')).backgroundServices.find(s => s.runId === runId)?.count ?? 0;
    assert.equal(await count(), 1);
    assert.equal(await visit(), nonce + ':2');
    await writeFile(join(source, 'request-close-' + nonce), '');
    assert.equal(await visit(), nonce + ':3');
    await t.waitFor(async () => assert.equal(await readFile(join(source, 'closed-' + nonce), 'utf8'), String(pid)),
      { timeout: 5000 });
    await t.waitFor(() => assert.rejects(visit()), { timeout: 5000 });
    // Observe an actual process exit, not just disappearance of the listener
    // or removal of the entry.
    await t.waitFor(async () => {
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      assert.equal(await count(), 0);
    }, maintenanceWait);
    assert.equal(requests.length, 2);
    await deleteSettled(t, post, runId);
  });

scenario('Direct queue keeps its reserved writer through worker preparation failure and explicit resume',
  async fixture => {
    const { api, t, db, read, requests } = fixture;
    const { runId, node } = await savedNodeMenu(fixture, true);
    db.exec(`CREATE TRIGGER stop_direct_worker BEFORE INSERT ON events WHEN NEW.kind='prepared'
      BEGIN SELECT RAISE(ABORT, 'worker not ready'); END`);
    try {
      await read('control', { action: 'intervene', runId, node, ...await branch(api, runId), requestId: randomUUID(), instruction: 'exact queued batch' });
      await t.waitFor(async () => {
        const state = await api('snapshot', { runId });
        assert.deepEqual(state.executions.map(e => e.status), ['completed', 'failed']);
      }, { timeout: 20000 });
    } finally { db.exec('DROP TRIGGER stop_direct_worker'); }
    assert.equal(requests.length, 1);
    assert.equal((await read('release_resident_processes', { runId, scope: 'agents' })).releasedAgents, 0);
    const state = await api('snapshot', { runId });
    await read('control', { action: 'resume_node', ...recoveryTarget(state), node });
    await completed(api, runId, 3);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].probe, requests[0].probe);
    assert.equal(requests[1].messages.filter(m => m.role === 'user' && JSON.stringify(m).includes('exact queued batch')).length, 1);
  });

scenario('Direct reservation rollback keeps the exact writer, literal input and images for a later request',
  async fixture => {
    const { api, read, post, db, requests } = fixture;
    const { runId, node, command, instance, catalog } = await savedNodeMenu(fixture, true);
    db.exec(`CREATE TRIGGER refuse_direct BEFORE INSERT ON events WHEN NEW.kind='invalidated'
      BEGIN SELECT RAISE(ABORT, 'rollback direct reservation'); END`);
    try {
      const response = await post('control', { action: 'intervene', runId, node, ...await branch(api, runId),
        requestId: randomUUID(), instruction: 'never deliver this message' });
      assert.equal(response.ok, false);
      assert.match(await response.text(), /rollback direct reservation/);
    } finally { db.exec('DROP TRIGGER refuse_direct'); }
    assert.equal((await command(catalog)).instance, instance);
    assert.equal(requests.length, 1);
    const message = { action: 'intervene', runId, node, ...await branch(api, runId), requestId: randomUUID(),
      instruction: '/first-turn', literalSlash: true, images: [image] };
    await read('control', message);
    await completed(api, runId, 2);
    await read('control', message);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].probe, requests[0].probe);
    assert.doesNotMatch(JSON.stringify(requests[1].messages), /never deliver this message/);
    const user = requests[1].messages.filter(item => item.role === 'user').at(-1);
    assert.deepEqual(user.content.map(item => item.text ?? item.image_url.url),
      ['/first-turn', 'data:image/png;base64,' + image.data]);
  });

scenario('Compile reopens a fenced writer after preparation failure but cannot batch a plugin with unread input',
  async fixture => {
    const { api, t, read, post, db, requests, calls } = fixture;
    const original = await savedNodeMenu(fixture);
    const { runId, node } = original;
    const snapshot = () => api('snapshot', { runId });
    const instruction = 'recover just the typed question';
    db.exec(`CREATE TRIGGER reject_worker BEFORE INSERT ON events WHEN NEW.kind='prepared'
      BEGIN SELECT RAISE(ABORT, 'worker preparation failed'); END`);
    try {
      await read('control', { action: 'intervene', runId, node, instruction, requestId: randomUUID() });
      await t.waitFor(async () => {
        assert.deepEqual((await snapshot()).executions.map(e => e.status), ['completed', 'failed']);
      }, { timeout: 20000 });
    } finally { db.exec('DROP TRIGGER reject_worker'); }
    const next = await nodeMenu(fixture, runId, (await snapshot()).executions.at(-1));
    assert.notEqual(next.instance, original.instance);
    assert.equal((await next.command(next.catalog)).instance, next.instance);
    const { msg } = await prepareNodeCall(fixture, next);
    const before = await snapshot();
    const refusal = await post('control', msg);
    assert.equal(refusal.status, 409);
    assert.match(await refusal.text(), /undelivered node input/);
    const state = await snapshot();
    assert.equal(state.eventCursor, before.eventCursor);
    assert.equal(state.nodes[node].status, 'failed');
    assert.equal(requests.length, 3);
    const pending = await next.command({ operation: 'pending_opening', mode: next.mode });
    assert.equal(pending.ticket, msg.requestId);
    await next.command({ operation: 'cancel', instance: next.instance, commandId: pending.ticket });
    await read('control', { action: 'resume_node', ...recoveryTarget(await snapshot()), node });
    await completed(api, runId, 3);
    assert.equal(requests.length, 4);
    const text = JSON.stringify(requests.at(-1).messages);
    assert.equal(text.split(instruction).length, 2);
    assert.ok(!text.includes(hidden) && !text.includes('/native'));
    assert.equal((await readFile(calls, 'utf8')).trim().split('\n').length, 1);
  }, undefined, { createGraph: true });

async function interruptPreparedNode(fixture) {
  const { api, t, read, post, db, requests, calls } = fixture;
  const { worker, runId, msg, catalog } = await savedNodeOpening(fixture);
  const competing = await post('control', { action: 'intervene', runId, node: msg.node,
    instruction: 'competing text', requestId: randomUUID() });
  assert.equal(competing.status, 409);
  assert.equal((await api('snapshot', { runId })).executions.length, 1);
  db.exec(`CREATE TRIGGER fail_claim BEFORE INSERT ON events WHEN NEW.kind='invalidated'
    BEGIN SELECT RAISE(ABORT, 'reject prepared input'); END`);
  try {
    const rejected = await post('control', msg);
    assert.equal(rejected.ok, false);
    assert.match(await rejected.text(), /reject prepared input/);
  } finally { db.exec('DROP TRIGGER fail_claim'); }
  assert.equal((await read('extension_command', catalog)).instance, msg.commandInstance);
  db.exec(`CREATE TRIGGER fail_worker BEFORE INSERT ON events WHEN NEW.kind='prepared'
    BEGIN SELECT RAISE(ABORT, 'worker preparation failed'); END`);
  try {
    await read('control', msg);
    await t.waitFor(async () => {
      const state = await api('snapshot', { runId });
      assert.deepEqual(state.executions.map(e => e.status), ['completed', 'failed']);
    }, { timeout: 20000 });
    // Duplicate acceptance is not a new turn, even with a fresh HTTP operation.
    await read('control', msg);
    assert.equal(requests.length, 3);
    assert.equal((await post('extension_command', catalog)).status, 409);
    return { runId, session: worker.sessionId, nonce: (await readFile(calls, 'utf8')).trim() };
  } finally { db.exec('DROP TRIGGER fail_worker'); }
}

scenario('Compile node holds its original call across rollback, preparation failure and service eviction',
  async fixture => {
    const { api, read, post, config, requests, calls } = fixture;
    const { runId, session, nonce } = await interruptPreparedNode(fixture);
    for (let i = 0; i < 3; i++) {
      await read('save_graph', { config, graph: { nodes: [{ id: 'other', task: 'wait' }], edges: [] } });
    }
    const competing = await post('control', { action: 'intervene', runId, node: 'worker',
      instruction: 'do not merge', requestId: randomUUID() });
    assert.equal(competing.status, 409);
    const state = await api('snapshot', { runId });
    await read('control', { action: 'resume_node', ...recoveryTarget(state), node: 'worker' });
    const retried = await completed(api, runId, 3);
    assert.equal(retried.sessionId, session);
    assert.equal(requests.length, 4);
    assert.deepEqual(requests[3].probe, { nonce, session });
    assert.ok(JSON.stringify(requests[3].messages).includes(hidden));
    assert.equal(await readFile(calls, 'utf8'), nonce + '\n');
  }, undefined, { createGraph: true });

scenario('Compile keeps the sibling launch pinned when one of two unconsumed hosts exits',
  async fixture => {
    const { api, t, plan, config, open, select, read, post, source, requests, db, calls } = fixture;
    await writeFile(join(source, 'record-pids'), '');
    const { runId } = await frames(await plan(await select(await open(), 'graph'), 'two independent tasks',
      { mode: 'graph', config: { ...config, maxParallel: 1 } }));
    const snapshot = () => api('snapshot', { runId });
    await read('control', { action: 'approve', ...graphDraft(await snapshot()) });
    await completed(api, runId, 2);
    const workers = (await snapshot()).executions;
    const messages = [];
    for (const worker of workers) {
      const menu = await nodeMenu(fixture, runId, worker);
      const { msg } = await prepareNodeCall(fixture, menu);
      const display = await read('session_ui', { operation: 'run', runId, sessionId: worker.sessionId });
      messages.push({ msg, nonce: display.display.find(row => row.key === 'admission').text,
        pid: Number(display.display.find(row => row.key === 'pid').text) });
    }
    const [lost, live] = messages;
    assert.notEqual(lost.nonce, live.nonce);
    db.exec(`CREATE TRIGGER fail_workers BEFORE INSERT ON events WHEN NEW.kind='prepared'
      BEGIN SELECT RAISE(ABORT, 'worker preparation failed'); END`);
    try {
      for (const { msg } of messages) {
        await read('control', msg);
        await t.waitFor(async () => {
          const attempts = (await snapshot()).executions.filter(e => e.node === msg.node);
          assert.deepEqual(attempts.map(e => e.status), ['completed', 'failed']);
        }, { timeout: 20000 });
      }
    } finally { db.exec('DROP TRIGGER fail_workers'); }
    assert.equal(requests.length, 4);
    process.kill(lost.pid, 0);
    await writeFile(join(source, 'exit-' + lost.nonce), '');
    // On Unix kill(pid, 0) still succeeds for a zombie until the backend
    // reaps this launch. Check the sibling after that cleanup has run.
    await t.waitFor(() => assert.throws(() => process.kill(lost.pid, 0), { code: 'ESRCH' }), maintenanceWait);
    const retry = async node => ({ action: 'resume_node', ...recoveryTarget(await snapshot()), node });
    const rejected = await post('control', await retry(lost.msg.node));
    assert.equal(rejected.status, 409);
    assert.match(await rejected.text(), /original Pi host/);
    assert.equal((await snapshot()).executions.length, 4);
    process.kill(live.pid, 0);
    for (let i = 0; i < 3; i++) {
      await read('save_graph', { config, graph: { nodes: [{ id: 'other', task: 'wait' }], edges: [] } });
    }
    await read('control', await retry(live.msg.node));
    const received = await completed(api, runId, 5);
    assert.equal(received.node, live.msg.node);
    assert.deepEqual(requests[4].probe, { nonce: live.nonce, session: workers[1].sessionId });
    assert.equal(requests.length, 5);
    assert.equal(await readFile(calls, 'utf8'), lost.nonce + '\n' + live.nonce + '\n');
  }, undefined, { createGraph: ['one', 'two'] });

scenario('Compile node recovery cannot replay a lost extension call as its title after restart',
  interruptPreparedNode, async ({ api, post, requests, calls }, { runId, nonce }) => {
    const state = await api('snapshot', { runId });
    const response = await post('control', { action: 'resume_node', ...recoveryTarget(state), node: 'worker' });
    assert.equal(response.status, 409);
    assert.match(await response.text(), /original Pi host/);
    assert.equal((await api('snapshot', { runId })).executions.length, 2);
    assert.equal(requests.length, 3);
    assert.equal(await readFile(calls, 'utf8'), nonce + '\n');
  }, { createGraph: true });

scenario('Direct D3 native opening keeps the first typed turn separate through fork and edit', async fixture => {
  const { open, select, plan, api, read, requests } = fixture;
  const ref = await select(await open());
  const opening = await prepareOpening(fixture, ref);
  const { runId } = await frames(await plan(ref, opening.goal, { openingTicket: opening.ticket, literalSlash: true }));
  await completed(api, runId, 1);
  const oldText = 'first typed follow-up';
  await read('control', { action: 'intervene', runId, ...await branch(api, runId), node: 'task', requestId: randomUUID(), instruction: oldText });
  const followup = await completed(api, runId, 2);
  const fork = await read('branch_conversation', { runId, mode: 'serial' });
  const page = await api('get_execution_output', { runId: fork.runId, executionId: fork.executions[0].id, full: true });
  assert.ok(page.content.includes(oldText));
  assert.ok(!page.content.includes(hidden));
  assertDirect(fork);
  assert.equal(fork.turnOutcome.notification, undefined);
  assert.equal(requests.length, 2);
  const imported = eventKinds(fixture.db, fork.runId);
  assert.equal(imported[0], 'direct_opened');
  assert.equal(imported.some(kind => ['created', 'approved', 'routed', 'planning_started'].includes(kind)), false);
  await read('control', { action: 'intervene', runId: fork.runId, branchSequence: fork.eventCursor,
    node: 'task', requestId: randomUUID(), instruction: 'first real message in the child' });
  await completed(api, fork.runId, 2);
  assert.equal(requests.length, 3);
  assert.match(JSON.stringify(requests[2].messages), /first real message in the child/);

  const snapshot = await api('snapshot', { runId });
  await read('edit_node', { runId, node: 'task', branchSequence: snapshot.eventCursor,
    executionId: followup.id, oldText, instruction: 'edited follow-up' });
  await completed(api, runId, 3);
  assert.equal((await api('snapshot', { runId })).originalGoal, opening.goal);
  const messages = JSON.stringify(requests.at(-1).messages);
  assert.ok(messages.includes(hidden) && messages.includes('edited follow-up') && !messages.includes(oldText));
});

scenario('Direct D6 a saved plugin turn with an empty image list resumes its original writer', async fixture => {
  const { source, requests, read, api, t } = fixture;
  const extensions = join(source, '.pi', 'extensions');
  await mkdir(extensions, { recursive: true });
  await writeFile(join(extensions, 'text-only.ts'), `
    export default function(pi) {
      pi.on('input', event => {
        if (event.text === 'autonomous opening') return { action: 'transform', text: 'text only', images: [] };
      });
    }`);
  const { runId, node, command, mode, instance } = await savedNodeMenu(fixture, true);
  await writeFile(join(source, 'trigger-' + requests[0].probe.nonce), '');
  let turn;
  await t.waitFor(async () => {
    turn = await command({ operation: 'pending_opening', mode });
    assert.equal(turn?.goal, 'text only');
  }, { timeout: 10000 });
  await read('control', { action: 'intervene', runId, node, ...await branch(api, runId),
    requestId: turn.ticket, commandInstance: instance, instruction: turn.goal, images: turn.images });
  await completed(api, runId, 2);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].probe, requests[0].probe);
  assert.match(JSON.stringify(requests[1].messages.at(-1)), /text only/);
});

scenario('Direct D6 a saved opening uses the same one-shot handoff without cold launching its title', async fixture => {
  const { read, api, requests, calls } = fixture;
  const { runId, worker, msg } = await savedNodeOpening(fixture, true);
  await read('control', msg);
  assert.equal((await completed(api, runId, 2)).sessionId, worker.sessionId);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].probe, requests[0].probe);
  assert.ok(JSON.stringify(requests[1].messages).includes(hidden));
  assert.equal(await readFile(calls, 'utf8'), requests[1].probe.nonce + '\n');
  const state = await settled(fixture, runId, 2);
  assert.ok(!JSON.stringify(state).includes(msg.commandInstance));
  return msg;
}, async ({ read, post, api, requests, calls }, msg) => {
  const snapshot = () => api('snapshot', { runId: msg.runId, detail: 'metadata' });
  const before = await snapshot();
  assert.ok(!JSON.stringify(before).includes(msg.commandInstance));
  assert.equal(before.events.some(row => 'identity' in row), false);
  await read('control', msg);
  for (const commandInstance of [undefined, randomUUID()]) {
    const response = await post('control', { ...msg, commandInstance });
    assert.equal(response.status, 409, await response.text());
  }
  assert.equal((await snapshot()).eventCursor, before.eventCursor);
  assert.equal(requests.length, 2);
  assert.equal(await readFile(calls, 'utf8'), requests[1].probe.nonce + '\n');
});

for (const mode of ['Home Direct', 'saved Direct', 'Compile node']) {
  scenario(mode + ' custom receipt survives provider failure and restart without replaying its title',
    async fixture => {
      const { api, t, open, select, plan, read, requests, calls } = fixture;
      let runId, node;
      if (mode === 'Home Direct') {
        const ref = await select(await open());
        const turn = await prepareOpening(fixture, ref);
        ({ runId } = await frames(await plan(ref, turn.goal, { openingTicket: turn.ticket, literalSlash: true })));
        node = 'task';
      } else {
        const { msg } = await savedNodeOpening(fixture, mode === 'saved Direct');
        ({ runId, node } = msg);
        await read('control', msg);
      }
      let failed;
      await t.waitFor(async () => {
        failed = await api('snapshot', { runId });
        assert.equal(failed.executions.at(-1)?.status, 'failed');
        assert.match(failed.nodes[node].error, /explicit validation failure/);
      }, { timeout: 30000 });
      assert.ok(JSON.stringify(requests.at(-1).messages).includes(hidden));
      return { runId, node, attempts: failed.executions.length, count: requests.length, calls: await readFile(calls, 'utf8') };
    }, async ({ api, read, requests, calls }, saved) => {
      const { runId, node, attempts, count } = saved;
      const state = await api('snapshot', { runId });
      if (mode === 'saved Direct') {
        await read('control', { action: 'intervene', runId, node, ...await branch(api, runId), requestId: randomUUID(), instruction: 'new question' });
      } else {
        await read('control', { action: 'resume_node', ...recoveryTarget(state), node });
      }
      await completed(api, runId, attempts + 1);
      assert.equal(requests.length, count + 1);
      const text = JSON.stringify(requests.at(-1).messages);
      assert.equal(text.split(hidden).length, 2, 'one copy of the original native input in history');
      assert.ok(!text.includes('/native'));
      if (mode === 'saved Direct') assert.match(text, /new question/);
      assert.equal(await readFile(calls, 'utf8'), saved.calls);
    }, { createGraph: mode === 'Compile node', rejectCustomOnce: true });
}

scenario('Native image openings keep their exact input through Direct and Compile promotion',
  async ({ t, open, select, display, read, requests, api, plan, source, starts }) => {
    await writeFile(join(source, 'with-image'), '');
    for (const mode of ['serial', 'graph']) {
      const ref = await select(await open(), mode);
      const nonce = (await display(ref))[mode].find(row => row.key === 'admission').text;
      await writeFile(join(source, 'trigger-' + nonce), '');
      let opening;
      await t.waitFor(async () => {
        opening = await read('extension_command', { operation: 'pending_opening', ...ref, mode, repository: source });
        assert.equal(opening?.images?.length, 1);
      }, { timeout: 10_000 });
      const fields = { mode, openingTicket: opening.ticket, literalSlash: true };
      const missingImage = await plan(ref, opening.goal, fields);
      assert.equal((await missingImage.json()).errorInfo.code, 'SESSION_INPUT_CHANGED');
      const { runId } = await frames(await plan(ref, opening.goal, { ...fields, images: opening.images }));
      if (mode === 'serial') await completed(api, runId, 1);
      const request = requests.at(-1);
      assert.deepEqual(request.probe, { nonce, session: runId });
      const users = request.messages.filter(row => row.role === 'user');
      assert.equal(users.length, 1);
      assert.deepEqual(users[0].content.map(item => item.text ?? item.image_url.url),
        ['image turn', 'data:image/png;base64,' + image.data]);
    }
    assert.equal(starts().length, 2);
    assert.equal(requests.length, 2);
  });

scenario('A typed send racing an unfinished Pi input hook loses before Run admission',
  async ({ open, select, display, plan, source, requests, starts, read, api, t }) => {
    const ref = await select(await open());
    const nonce = (await display(ref)).serial.find(row => row.key === 'admission').text;
    await writeFile(join(source, 'pause-hook'), '');
    await writeFile(join(source, 'trigger-' + nonce), '');
    let question;
    await t.waitFor(async () => {
      question = (await display(ref)).serial.find(row => row.request?.title === 'Finish input hook?');
      assert.ok(question);
    }, { timeout: 10_000 });
    const pending = () => read('extension_command', { operation: 'pending_opening', ...ref, repository: source, mode: 'serial' });
    assert.equal(await pending(), null, 'there is no ticket until the input hook returns');
    const typed = await plan(ref, 'competing user text');
    assert.equal((await typed.json()).errorInfo.code, 'SESSION_INPUT_CHANGED');
    assert.deepEqual(starts(), []);
    assert.equal(requests.length, 0);
    await read('session_ui', { operation: 'respond', key: question.key, response: { confirmed: true } });
    let opening;
    await t.waitFor(async () => {
      opening = await pending();
      assert.equal(opening?.goal, 'approved by hook');
    }, { timeout: 10_000 });
    const { runId } = await frames(await plan(ref, opening.goal, { openingTicket: opening.ticket, literalSlash: true }));
    await completed(api, runId, 1);
    assert.deepEqual(starts(), [runId]);
    assert.equal(requests.length, 1);
    assert.match(JSON.stringify(requests[0].messages), /approved by hook/);
    assert.doesNotMatch(JSON.stringify(requests[0].messages), /competing user text/);
  });

scenario('An admitted Direct opening whose Pi exits before inference stays with the failed Run', async fixture => {
  const { open, select, calls, source, plan, api, starts, requests, t } = fixture;
  const ref = await select(await open());
  const { ticket, goal } = await prepareOpening(fixture, ref);
  const nonce = (await readFile(calls, 'utf8')).trim();
  await writeFile(join(source, 'fail-' + nonce), '');
  const send = () => plan(ref, goal, { openingTicket: ticket, literalSlash: true });
  const { runId } = await frames(await send());
  await t.waitFor(async () => {
    const state = await api('snapshot', { runId });
    assert.deepEqual(state.executions.map(e => e.status), ['failed']);
  }, { timeout: 30_000 });
  assert.equal(await readFile(calls, 'utf8'), nonce + '\nexit:' + nonce + '\n');
  const repeated = await send();
  assert.equal((await repeated.json()).errorInfo.code, 'SESSION_NOT_FOUND');
  assert.deepEqual(starts(), [runId]);
  assert.equal(requests.length, 0, 'a replacement host must not send the display title');
});

// Stop the worker after Started, before it can obtain the launch capability.
// The native custom call exists only in that Pi process, never in the title.
async function failBeforeLaunch(fixture) {
  const { open, select, db, plan, t, api, requests, calls } = fixture;
  const ref = await select(await open());
  const { goal, ticket } = await prepareOpening(fixture, ref);
  db.exec(`CREATE TRIGGER reject_worker BEFORE INSERT ON events WHEN NEW.kind='prepared'
    BEGIN SELECT RAISE(ABORT, 'worker preparation failed'); END`);
  try {
    const { runId } = await frames(await plan(ref, goal, { openingTicket: ticket, literalSlash: true }));
    let failed;
    await t.waitFor(async () => {
      failed = await api('snapshot', { runId });
      assert.equal(failed.executions[0]?.status, 'failed');
    }, { timeout: 20_000 });
    assert.equal(requests.length, 0);
    const nonce = (await readFile(calls, 'utf8')).trim();
    return { runId, nonce, first: failed.executions[0].id };
  } finally { db.exec('DROP TRIGGER reject_worker'); }
}

const resume = state => ({ action: 'resume_node', ...recoveryTarget(state), node: 'task' });

scenario('A B A navigation keeps the exact unconsumed call and the other Run’s live writer', async fixture => {
  const { api, open, select, plan, read, requests, calls, config, source, t } = fixture;
  const a = await failBeforeLaunch(fixture);
  const ref = await select(await open());
  const { runId: b } = await frames(await plan(ref, 'independent B'));
  await completed(api, b, 1);
  const other = requests[0].probe;
  assert.notEqual(other.nonce, a.nonce);
  assert.equal(other.session, b);
  await writeFile(join(source, 'serve-' + other.nonce), '');
  const visit = await visitService(t, join(source, 'port-' + other.nonce));
  assert.equal(await visit(), other.nonce + ':1');
  const load = async runId => {
    const state = await read('load_run', { runId });
    assert.equal(state.runId, runId);
    return state;
  };
  await load(a.runId);
  await load(b);
  for (let i = 0; i < 3; i++) {
    await read('save_graph', { config, graph: { nodes: [{ id: 'other', task: 'wait' }], edges: [] } });
  }
  const retry = await load(a.runId);
  assert.equal(retry.executions[0].id, a.first);
  await read('control', resume(retry));
  await completed(api, a.runId, 2);
  assert.deepEqual(requests[1].probe, { nonce: a.nonce, session: a.runId });
  assert.ok(JSON.stringify(requests[1].messages).includes(hidden));
  assert.equal(await readFile(calls, 'utf8'), a.nonce + '\n');
  await load(b);
  await read('control', { runId: b, action: 'intervene', ...await branch(api, b), node: 'task', requestId: randomUUID(), instruction: 'B again' });
  await completed(api, b, 2);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].probe, other);
  assert.ok(!JSON.stringify(requests[2].messages).includes(hidden));
  assert.equal(await visit(), other.nonce + ':2');
});

scenario('A Direct opening survives worker preparation failure and hot service eviction', async fixture => {
  const { api, read, requests, starts, calls, config } = fixture;
  const { runId, nonce, first } = await failBeforeLaunch(fixture);
  for (let i = 0; i < 3; i++) {
    await read('save_graph', { config, graph: { nodes: [{ id: 'other', task: 'wait' }], edges: [] } });
  }
  const conflict = await fixture.post('control', {
    action: 'intervene', runId, ...await branch(api, runId), node: 'task', requestId: randomUUID(), instruction: 'must not replace the native call',
  });
  assert.equal(conflict.ok, false);
  assert.match((await conflict.json()).error, /prepared Pi input/);
  await read('control', resume(await api('snapshot', { runId })));
  const next = await completed(api, runId, 2);
  assert.notEqual(next.id, first);
  assert.equal(next.sessionId, runId);
  assert.deepEqual(starts(), [runId]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].probe.nonce, nonce);
  assert.ok(JSON.stringify(requests[0].messages).includes(hidden));
  assert.equal(await readFile(calls, 'utf8'), nonce + '\n');
});

scenario('Direct D5 losing the reserved process before promotion cannot become a cold launch', async fixture => {
  const { read, post, api, requests, source, starts, t } = fixture;
  const { runId, nonce } = await failBeforeLaunch(fixture);
  const display = async () => (await read('session_ui', { operation: 'run', runId, sessionId: runId })).display;
  assert.ok((await display()).some(row => row.text === nonce));
  const before = await api('snapshot', { runId, withVersion: true, detail: 'metadata' });
  assert.equal(before.snapshot.workbench.directRecovery.action, 'resume');
  await writeFile(join(source, 'exit-' + nonce), '');
  await t.waitFor(async () => assert.equal((await display()).length, 0), { timeout: 10_000 });
  // Once the host is known gone, a versioned poll must retire the grant
  // even if the business event cursor has not moved.
  let after;
  await t.waitFor(async () => {
    after = await api('snapshot_if_changed', { runId, version: before.version, detail: 'metadata' });
    assert.equal(after.snapshot?.workbench.directRecovery.action, 'reinvoke');
  }, { timeout: 10_000 });
  assert.notEqual(after.version, before.version);
  assert.equal(after.snapshot.eventCursor, before.snapshot.eventCursor);
  const retry = await post('control', resume(before.snapshot));
  assert.equal((await api('snapshot', { runId })).executions.length, 1);
  assert.equal(retry.status, 409);
  assert.match((await retry.json()).error, /original Pi host/);
  assert.deepEqual(starts(), [runId]);
  assert.equal(requests.length, 0);
});

scenario('Deleting a Direct Run retires its unconsumed launch and display', async fixture => {
  const { read, requests, t } = fixture;
  const { runId, nonce } = await failBeforeLaunch(fixture);
  const display = async () => (await read('session_ui', { operation: 'run', runId, sessionId: runId })).display;
  assert.ok((await display()).some(row => row.text === nonce));
  await read('delete_run', { runId });
  await t.waitFor(async () => assert.deepEqual(await display(), []), { timeout: 10_000 });
  assert.equal(requests.length, 0);
});

for (const committed of [false, true]) {
  scenario('Direct edit restart after retirement and ' + (committed ? 'committed cut' : 'refused cut'),
    async fixture => {
      const { t, api, source, db, post, requests } = fixture;
      const { runId, worker } = await savedNodeMenu(fixture, true);
      const nonce = requests[0].probe.nonce;
      await writeFile(join(source, 'serve-' + nonce), '');
      const visit = await visitService(t, join(source, 'port-' + nonce));
      assert.equal(await visit(), nonce + ':1');
      const before = await api('snapshot', { runId });
      // Interrupt either side of the transaction. Neither failure is
      // permission to rerun an extension, replay an edit or reset history.
      db.exec(`CREATE TRIGGER interrupt_cut BEFORE INSERT ON events
        WHEN NEW.kind='${committed ? 'prepared' : 'conversation_edited'}'
        BEGIN SELECT RAISE(ABORT, 'interrupt history handoff'); END`);
      try {
        const reply = await post('edit_node', { runId, node: 'task', executionId: worker.id,
          branchSequence: before.eventCursor, oldText: 'create task', instruction: 'committed replacement' });
        const body = await reply.json();
        assert.equal(reply.ok, committed, JSON.stringify(body.errorInfo));
        if (committed) {
          await t.waitFor(async () => assert.equal((await api('snapshot', { runId })).executions[1]?.status, 'failed'),
            { timeout: 20000 });
        } else {
          assert.match(body.error, /interrupt history handoff/);
          assert.equal((await api('snapshot', { runId })).eventCursor, before.eventCursor);
        }
      } finally { db.exec('DROP TRIGGER interrupt_cut'); }
      assert.equal(requests.length, 1);
      assert.equal(await visit(), nonce + ':2');
      return { runId, nonce };
    },
    async ({ api, read, requests }, { runId, nonce }) => {
      const state = await api('snapshot', { runId });
      assert.equal(requests.length, 1);
      assert.equal(state.executions.length, committed ? 2 : 1);
      if (committed) await read('control', resume(state));
      else await read('control', { action: 'intervene', runId, ...await branch(api, runId), node: 'task', requestId: randomUUID(), instruction: 'continue original' });
      await completed(api, runId, committed ? 3 : 2);
      assert.equal(requests.length, 2);
      assert.notEqual(requests[1].probe.nonce, nonce);
      assert.equal(requests[1].probe.session, runId);
      const users = requests[1].messages.filter(m => m.role === 'user').map(m => JSON.stringify(m));
      assert.equal(users.filter(row => row.includes('committed replacement')).length, committed ? 1 : 0);
      assert.equal(users.filter(row => row.includes('create task')).length, committed ? 0 : 1);
    });
}

scenario('A settled Direct opening does not block follow-ups after restart',
  async ({ open, select, plan, api, requests }) => {
    const { runId } = await frames(await plan(await select(await open()), 'original question'));
    await completed(api, runId, 1);
    assert.equal(requests.length, 1);
    return runId;
  },
  async ({ read, api, requests, starts }, runId) => {
    await read('control', { action: 'intervene', runId, ...await branch(api, runId), node: 'task', requestId: randomUUID(), instruction: 'follow-up' });
    const next = await completed(api, runId, 2);
    assert.equal(next.sessionId, runId);
    assert.equal(requests.length, 2);
    const users = requests[1].messages.filter(row => row.role === 'user');
    assert.equal(users.length, 2);
    assert.match(JSON.stringify(users[1]), /follow-up/);
    assert.deepEqual(starts(), [runId]);
  });

scenario('A restarted Direct Run cannot replay a lost native opening as its title', failBeforeLaunch,
  async ({ api, post, requests, starts, calls }, { runId, nonce }) => {
    const failed = await api('snapshot', { runId });
    assert.equal(failed.workbench.directRecovery.action, 'reinvoke');
    const response = await post('control', resume(failed));
    const body = await response.json();
    assert.equal(response.status, 409, JSON.stringify(body));
    assert.match(body.error, /original Pi host/);
    assert.equal((await api('snapshot', { runId })).executions.length, 1);
    assert.deepEqual(starts(), [runId]);
    assert.equal(requests.length, 0);
    assert.equal(await readFile(calls, 'utf8'), nonce + '\n');
  });

scenario('A startup question is answerable before host selection completes', async ({ open, select, display, source, read, t, starts }) => {
  const ref = await open();
  await writeFile(join(source, 'ask-startup'), '');
  const [selected] = await Promise.all([select(ref), (async () => {
    let prompt;
    await t.waitFor(async () => {
      prompt = (await display(ref)).serial.find(row => row.request?.title === 'First turn?');
      assert.ok(prompt);
    }, { timeout: 20_000 });
    await read('session_ui', { operation: 'respond', key: prompt.key, response: { confirmed: true } });
  })()]);
  assert.equal(selected.workbenchSessionId, ref.workbenchSessionId);
  assert.deepEqual(starts(), []);
  await read('workbench_session', { operation: 'release', ...selected, repository: source });
});

for (const loss of ['logout', 'generation change', 'process exit']) {
  scenario('A stateful Home without slash commands rejects silent replacement after ' + loss,
    async ({ t, open, select, display, source, plan, requests, starts, agent, read, post }) => {
      const base = await open();
      const withPlanner = loss === 'process exit' ? await select(base, 'graph') : base;
      const ref = await select(withPlanner);
      const view = await display(ref);
      const nonce = view.serial.find(row => row.key === 'admission').text;
      if (loss === 'process exit') {
        // The extension exits its own test process, never a PID supplied by the environment.
        await writeFile(join(source, 'exit-' + nonce), '');
        await t.waitFor(async () => {
          assert.equal((await display(ref)).serial.length, 0);
        }, { timeout: 10_000 });
      } else if (loss === 'logout') {
        // Logging out a second local provider invalidates startup resources
        // without making model preflight reject the selected provider.
        const value = await read('provider_auth', { version: 1, operation: 'logout', provider: 'spare' });
        assert.equal(value.loggedOut, true);
      } else {
        const listener = { operation: 'pending_opening', ...ref, repository: source, mode: 'serial' };
        await writeFile(join(source, 'trigger-' + nonce), '');
        await t.waitFor(async () => {
          assert.equal((await read('extension_command', listener))?.goal, 'autonomous opening');
        }, { timeout: 10_000 });
        await writeFile(join(agent, 'extensions.json'), JSON.stringify({ overrides: { 'pi-n:fast': true } }));
        const check = await post('extension_command', listener);
        const observed = await check.json();
        if (check.ok) assert.equal(observed.result, null, 'must not publish a stale opening');
        else assert.equal(observed.errorInfo.code, 'SESSION_CONTINUITY_LOST');
      }
      const reply = await plan(ref, 'do not replay under another host');
      assert.equal(reply.status, 409);
      assert.equal((await reply.json()).errorInfo.code, 'SESSION_CONTINUITY_LOST');
      if (loss === 'process exit') {
        const prior = view.graph.find(row => row.key === 'admission').text;
        const planner = await select(ref, 'graph');
        assert.equal((await display(planner)).graph.find(row => row.key === 'admission').text, prior);
      }
      assert.deepEqual(starts(), []);
      assert.equal(requests.length, 0);
    });
}

scenario('A replacement backend rejects the old binding even with a fresh write token',
  async ({ open, select, post }) => {
    const ref = await select(await open());
    const response = await post('operation_epoch', {});
    await response.body.cancel();
    return { ref, epoch: response.headers.get('X-Pi-N-Instance') };
  },
  async ({ plan, open, starts, requests }, { ref, epoch }) => {
    const reply = await plan(ref, 'stale UI');
    const next = reply.headers.get('X-Pi-N-Instance');
    assert.ok(epoch && next && next !== epoch);
    assert.equal((await reply.json()).errorInfo.code, 'SESSION_NOT_FOUND');
    assert.notEqual((await open()).workbenchSessionId, ref.workbenchSessionId);
    assert.deepEqual(starts(), []);
    assert.equal(requests.length, 0);
  });

scenario('A lost Planner stream retains its admission; later completion cannot reselect over a different Run',
  async ({ t, api, post, config, requests, starts, origin, db, entered, release }) => {
    // A non-Home creation uses the same transaction without reserving a host.
    const epoch = await post('operation_epoch', {});
    await epoch.body.cancel();
    const operationId = epoch.headers.get('X-Pi-N-Instance') + ':' + Date.now() + ':' + randomUUID();
    const transport = new AbortController();
    const send = signal => fetch(origin + '/api/plan_goal_stream', {
      method: 'POST', signal,
      headers: { 'Content-Type': media, 'X-Pi-N-Request-Id': randomUUID(), 'X-Pi-N-Operation': operationId },
      body: JSON.stringify({ mode: 'graph', goal: 'hold-provider', config }),
    });
    const stream = send(AbortSignal.any([transport.signal, t.signal])).then(response => response.text()).catch(error => error);
    // The provider is the barrier. Do not infer admission from the SSE socket
    // being open and do not wait for an HTTP buffer to fill before detaching.
    await Promise.race([entered, stream.then(value => assert.fail('Planner ended before provider: ' + value))]);
    const status = () => api('operation_status', { operationId });
    const pending = await status();
    assert.equal(pending.state, 'pending');
    const { pendingRunId: run, pendingPlanningId: planning } = pending;
    assert.ok(run && planning);
    assert.deepEqual(starts(), [run]);
    const journal = db.prepare('SELECT payload FROM operation_receipts WHERE token=?').get(operationId);
    assert.deepEqual(JSON.parse(journal.payload), { kind: 'Admitted', run, planning });
    transport.abort();
    assert.equal((await stream).name, 'AbortError');
    const duplicate = await send(AbortSignal.timeout(5_000));
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).errorInfo.code, 'OPERATION_IN_PROGRESS');
    // Exceed the two-entry hot cache while the original Planner is held.
    let other;
    for (let i = 0; i < 3; i++) {
      other = await api('save_graph', { config, graph: { nodes: [{ id: 'other', task: 'wait' }], edges: [] } }, true);
    }
    assert.deepEqual(await status(), pending);
    const selected = () => db.prepare('SELECT run_id FROM workspace_selection WHERE id=1').get().run_id;
    assert.notEqual(other.runId, run);
    assert.equal(selected(), other.runId);
    release();
    let result;
    await t.waitFor(async () => {
      result = await status();
      assert.equal(result.state, 'completed');
    }, { timeout: 20_000 });
    assert.equal(result.response.status, 200, JSON.stringify(result.response.body.errorInfo));
    const snapshot = result.response.body.result.snapshot;
    assert.equal(snapshot.runId, run);
    assert.equal(snapshot.planningId, planning);
    assert.equal(selected(), other.runId);
    assert.deepEqual(starts(), [run]);
    assert.equal(requests.length, 1);
  });
// Preserve the original pixels and insert a valid ancillary PNG chunk above
// SQLite's inline threshold. The marker also distinguishes the two images.
function largeImage() {
  const png = Buffer.from(image.data, 'base64');
  const chunk = Buffer.alloc(12 + 4096);
  chunk.writeUInt32BE(4096);
  chunk.write('tEXtComment\0' + 'x'.repeat(4088), 4);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return { ...image, data: Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]).toString('base64') };
}

function eventKinds(db, run) {
  return db.prepare('SELECT kind FROM events WHERE run_id=? ORDER BY sequence').all(run).map(row => row.kind);
}

function assertDirect(state, images) {
  assert.equal(state.planType, 'serial');
  assertDirectConfig(state.config);
  assert.ok(!Object.hasOwn(state, 'approved') && !Object.hasOwn(state, 'approvalSequence'));
  assert.ok(state.planning == null && !Object.hasOwn(state, 'planningId'));
  for (const action of ['approve', 'reject', 'editGraph', 'continuePlanner']) {
    assert.equal(state.capabilities[action].allowed, false);
  }
  const openings = state.events.filter(e => e.type === 'direct_opened');
  assert.equal(openings.length, 1);
  if (Object.hasOwn(openings[0], 'config')) assert.deepEqual(openings[0].config, state.config);
  if (images) assert.deepEqual(openings[0].images.map(item => item.data), images.map(item => item.data));
}

async function settled({ t, api }, runId, attempts, phase = 'completed') {
  let state;
  await t.waitFor(async () => {
    state = await api('snapshot', { runId });
    assert.equal(state.executions.length, attempts);
    assert.equal(state.phase, phase);
    assert.notEqual(state.executions.at(-1)?.status, 'running');
  }, { timeout: 30_000 });
  return state;
}

scenario('Direct D1 image rollback leaves the exact Home reusable without changing workspace selection',
  async fixture => {
    const { open, select, display, plan, read, db, config, requests, api, starts } = fixture;
    const old = await read('save_graph', { config, graph: { nodes: [{ id: 'task', task: 'Wait' }], edges: [] } });
    const ref = await select(await open());
    const nonce = (await display(ref)).serial.find(row => row.key === 'admission').text;
    const images = [image, largeImage()];
    const submit = () => plan(ref, '', { images });
    const selected = () => db.prepare('SELECT run_id FROM workspace_selection WHERE id=1').get().run_id;
    const count = sql => db.prepare('SELECT COUNT(*) AS n FROM ' + sql).get().n;
    const before = count('events');
    for (const target of [
      "events WHEN NEW.kind='direct_opened'",
      'event_images',
      'workspace_selection',
      "operation_receipts WHEN json_extract(NEW.payload,'$.status')=200",
    ]) {
      db.exec(`CREATE TRIGGER reject_open BEFORE INSERT ON ${target}
        BEGIN SELECT RAISE(ABORT, 'Direct admission fault'); END`);
      try {
        const refusal = await submit();
        assert.equal(refusal.ok, false, target);
        assert.match(await refusal.text(), /Direct admission fault/);
      } finally { db.exec('DROP TRIGGER reject_open'); }
      assert.equal(count('events'), before, target);
      assert.equal(count('event_images'), 0, target);
      assert.equal(selected(), old.runId, target);
      assert.deepEqual(starts(), []);
      assert.equal(requests.length, 0);
      assert.equal((await display(ref)).serial.find(row => row.key === 'admission').text, nonce);
    }
    const opening = await frames(await submit());
    assertDirect(opening, images);
    const { runId } = opening;
    await completed(api, runId, 1);
    assert.equal(selected(), runId);
    assert.equal(count('event_images'), 1);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].probe, { nonce, session: runId });
    const users = requests[0].messages.filter(m => m.role === 'user');
    assert.equal(users.length, 1);
    assert.deepEqual(users[0].content.filter(item => item.image_url).map(item => item.image_url.url),
      images.map(item => 'data:image/png;base64,' + item.data));
    return runId;
  }, async ({ read, requests, starts }, runId) => {
    const state = await read('load_run', { runId });
    assertDirect(state, [image, largeImage()]);
    assert.equal(state.originalGoal, '');
    assert.deepEqual(starts(), [runId]);
    assert.equal(requests.length, 1);
  });

function assertUserImages(request, turns) {
  const users = request.messages.filter(m => m.role === 'user');
  assert.deepEqual(users.map(m => Array.isArray(m.content)
    ? m.content.filter(p => p.image_url).map(p => p.image_url.url) : []),
    turns.map(images => images.map(i => 'data:image/png;base64,' + i.data)));
}

for (const variant of ['text', 'images', 'retained prefix']) scenario(
  'Direct D3 editing the opening cannot select an equal steer: ' + variant,
  async fixture => {
    const { t, open, select, plan, api, read, entered, release, requests } = fixture;
    const imageOnly = variant !== 'text';
    const text = imageOnly ? '' : 'same text';
    const { runId } = await frames(await plan(await select(await open()), text, imageOnly ? { images: [image] } : {}));
    await entered;
    const { executions: [writer] } = await api('snapshot', { runId });
    const requestId = randomUUID();
    await read('control', { action: 'steer', node: 'task', runId, executionId: writer.id, requestId,
      instruction: text, streamingBehavior: 'followUp', ...(imageOnly && { images: [largeImage()] }) });
    await t.waitFor(async () => {
      const { events } = await api('snapshot', { runId });
      assert.ok(events.some(e => e.type === 'node_steer_status' && e.request_id === requestId && e.status === 'queued'));
    }, { timeout: 10_000 });
    release();
    const before = await settled(fixture, runId, 1);
    assert.equal(requests.length, 2);
    assertUserImages(requests[1], imageOnly ? [[image], [largeImage()]] : [[], []]);
    const target = { runId, node: 'task', executionId: writer.id, oldText: text };
    let current = before;
    if (variant === 'retained prefix') {
      const page = await api('get_execution_output', { runId, executionId: writer.id, full: true });
      const userTurnOffset = page.steerOffsets[requestId];
      assert.ok(userTurnOffset > 0);
      await read('edit_node', { ...target, branchSequence: before.eventCursor, userTurnOffset, instruction: 'new steer' });
      current = await settled(fixture, runId, 2);
      assert.equal(current.originalGoal, '');
      assertUserImages(requests.at(-1), [[image], []]);
    }
    await read('edit_node', { ...target, branchSequence: current.eventCursor, instruction: 'new opening' });
    const edited = await settled(fixture, runId, current.executions.length + 1);
    assert.equal(edited.originalGoal, 'new opening');
    const cut = edited.events.findLast(e => e.type === 'conversation_edited');
    assert.equal(cut.first_turn, true);
    assert.deepEqual(cut.retained_steer_sequences ?? [], []);
    const users = requests.at(-1).messages.filter(m => m.role === 'user');
    assert.equal(users.length, 1);
    assert.match(JSON.stringify(users[0]), /new opening/);
    assertUserImages(requests.at(-1), [[]]);
  }, undefined, { holdFirst: true });

scenario('Direct D1 image-only queue withdrawal and resend deliver the batch once in order', async fixture => {
  const { t, open, select, plan, api, read, entered, release, requests } = fixture;
  const { runId } = await frames(await plan(await select(await open()), 'hold-provider'));
  await entered;
  const live = await api('snapshot', { runId });
  const target = { runId, node: 'task', executionId: live.executions[0].id };
  const images = [image, largeImage()];
  const send = async batch => {
    const requestId = randomUUID();
    await read('control', { action: 'steer', ...target, requestId, instruction: '',
      images: batch, streamingBehavior: 'followUp' });
    await t.waitFor(async () => {
      const { events } = await api('snapshot', { runId });
      assert.ok(events.some(e => e.type === 'node_steer_status' && e.request_id === requestId && e.status === 'queued'));
    }, { timeout: 10_000 });
    return requestId;
  };
  const queuedMessageId = await send(images);
  const { messages } = await read('composer_command', { operation: 'withdraw', ...target, queuedMessageId, requestId: randomUUID() });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, '');
  assert.deepEqual(messages[0].images.map(i => i.data), images.map(i => i.data));
  await send(messages[0].images);
  release();
  await settled(fixture, runId, 1);
  assert.equal(requests.length, 2);
  assertUserImages(requests.at(-1), [[], images]);
});

scenario('Direct D1 image-only follow-ups can be edited after restart without changing the opening',
  async fixture => {
    const { open, select, plan, read, requests } = fixture;
    const { runId } = await frames(await plan(await select(await open()), '', { images: [image] }));
    const first = await settled(fixture, runId, 1);
    const images = [largeImage(), image];
    await read('control', { runId, node: 'task', action: 'intervene', requestId: randomUUID(),
      branchSequence: first.eventCursor, instruction: '', images });
    const second = await settled(fixture, runId, 2);
    assert.equal(requests.length, 2);
    assertUserImages(requests[1], [[image], images]);
    return { runId, executionId: second.executions[1].id };
  }, async (fixture, { runId, executionId }) => {
    const { read, requests } = fixture;
    const before = await read('load_run', { runId });
    const images = [image, largeImage()];
    await read('edit_node', { runId, node: 'task', branchSequence: before.eventCursor,
      oldText: '', executionId, instruction: '', images });
    const edited = await settled(fixture, runId, 3);
    assertDirect(edited, [image]);
    assert.equal(edited.originalGoal, '');
    assert.equal(edited.events.find(e => e.type === 'conversation_edited').first_turn, false);
    assert.equal(requests.length, 3);
    assertUserImages(requests[2], [[image], images]);
  });

scenario('Direct D2 has no Planner writes or approval, regardless of auto approve', async fixture => {
  const { db, open, select, plan, api, read, config, directConfig, post, requests, starts, source } = fixture;
  const preferences = () => db.prepare('SELECT payload FROM settings WHERE id=1').get().payload;
  const forbidden = ['planning_started', 'routed', 'created', 'approved', 'planning_failed'];
  db.exec(`CREATE TRIGGER refuse_planning BEFORE INSERT ON events
    WHEN NEW.kind IN ('${forbidden.join("','")}')
    BEGIN SELECT RAISE(ABORT,'Direct touched planning'); END`);
  try {
    const runs = [];
    const lease = randomUUID();
    let firstOpening;
    for (const autoApprove of [false, true]) {
      // The switch is a global Compile preference. Both Home sends use the
      // same Direct settings regardless of what was saved globally.
      const global = { ...config, autoApprove, postTaskReview: autoApprove, feedbackEnabled: autoApprove,
        isolatedWorkspacesEnabled: autoApprove, maxParallel: autoApprove ? 3 : 1, maxFeedback: autoApprove ? 2 : 0,
        roleModels: { planner: { model: 'spare/first', thinkingLevel: 'off' } } };
      const saved = await read('save_config', { config: global });
      assert.equal(saved.config.autoApprove, autoApprove);
      const settings = preferences();
      assert.equal(JSON.parse(settings).autoApprove, autoApprove);
      assert.equal(JSON.parse(settings).roleModels.planner.model, 'spare/first');
      // One page lease, a fresh one-shot Home binding after each transfer.
      const ref = await select(await open(lease));
      const opening = await frames(await plan(ref, 'caption', { images: [image] }));
      const { runId } = opening;
      runs.push(runId);
      assertDirect(opening, [image]);
      assert.deepEqual(opening.config, directConfig);
      await completed(api, runId, 1);
      const state = await settled(fixture, runId, 1);
      assertDirect(state, [image]);
      assert.equal(state.config.repository, source);
      assert.deepEqual(state.config, opening.config);
      const metadata = await api('snapshot', { runId, detail: 'metadata', compact: true });
      assertDirect(metadata, [image]);
      assert.deepEqual(metadata.config, opening.config);
      const opened = assertDirectStorage(db, runId, opening.config);
      assert.equal(opened.origin, 'home_prompt');
      firstOpening ??= opened;
      assert.deepEqual(opened, firstOpening);
      assert.equal(preferences(), settings, 'Direct must not rewrite global Compile settings');
      for (const action of ['approve', 'reject']) {
        const response = await post('control', { runId, action, draftSequence: state.eventCursor });
        assert.equal(response.status, 409, await response.text());
      }
      assert.equal((await api('snapshot', { runId })).eventCursor, state.eventCursor);
      const events = eventKinds(db, runId);
      assert.equal(events[0], 'direct_opened');
      assert.equal(events.some(kind => forbidden.includes(kind)), false);
      assert.deepEqual(events.filter(kind => ['node_input_bound', 'started', 'prepared', 'finished'].includes(kind)),
        ['node_input_bound', 'started', 'prepared', 'finished']);
      assert.equal(requests.length, runs.length);
      assert.deepEqual(starts(), runs);
    }
    for (const route of ['plan_goal', 'plan_goal_stream']) {
      const reply = await post(route, { mode: 'serial', config, goal: 'forbidden old entry' });
      assert.equal(reply.status, 400, await reply.text());
    }
    assert.equal(requests.length, 2);
    assert.deepEqual(starts(), runs);
  } finally { db.exec('DROP TRIGGER refuse_planning'); }
});

scenario('Direct D2 a lost response is recovered by its original token after restart',
  async fixture => {
    const { origin, post, api, config, db, starts, requests } = fixture;
    const epoch = await post('operation_epoch', {});
    await epoch.body.cancel();
    const operationId = epoch.headers.get('X-Pi-N-Instance') + ':' + Date.now() + ':' + randomUUID();
    // Exercise the server boundary independently of the workbench client.
    // A caller supplying full settings cannot make Compile fields durable.
    const nodeAgent = { model, thinkingLevel: 'off' };
    const full = { ...config, autoApprove: true, postTaskReview: true, feedbackEnabled: true,
      isolatedWorkspacesEnabled: true, maxParallel: 4, maxFeedback: 2,
      roleModels: { nodeAgent, planner: { model: 'spare/first', thinkingLevel: 'off' } } };
    const response = await fetch(origin + '/api/start_direct', {
      method: 'POST', signal: AbortSignal.timeout(30_000),
      headers: { 'Content-Type': media, 'X-Pi-N-Request-Id': randomUUID(), 'X-Pi-N-Operation': operationId },
      body: JSON.stringify({ goal: 'one standalone submission', config: full }),
    });
    // Discard the body without learning the Run identity. Query the original
    // operation and never replay the creation request.
    await response.body.cancel();
    const status = await api('operation_status', { operationId });
    assert.equal(status.state, 'completed');
    const runId = status.response?.body.result.runId ?? status.outcome?.runId;
    assert.ok(runId);
    const journal = JSON.parse(db.prepare('SELECT payload FROM operation_receipts WHERE token=?').get(operationId).payload);
    assert.equal(journal.kind, 'Finished');
    assert.equal(journal.run, runId);
    assert.equal(journal.projection, 'snapshot');
    assert.equal(journal.planning, null);
    const state = await settled(fixture, runId, 1);
    assertDirect(state);
    assert.deepEqual(state.config.roleModels, { nodeAgent });
    assertDirectStorage(db, runId, state.config);
    assert.deepEqual(starts(), [runId]);
    assert.equal(requests.length, 1);
    return { runId, operationId, expected: state.config };
  }, async ({ api, read, requests, starts, db }, { operationId, runId, expected }) => {
    const status = await api('operation_status', { operationId });
    assert.equal(status.state, 'completed');
    assert.equal(status.outcome.runId, runId);
    assert.equal(status.outcome.projection, 'snapshot');
    assert.equal(status.outcome.planningId, null);
    const replay = await read('load_run', { runId });
    assertDirect(replay);
    assert.deepEqual(replay.config, expected);
    assertDirectStorage(db, runId, expected);
    assert.deepEqual(starts(), [runId]);
    assert.equal(requests.length, 1);
  });

scenario('Direct D3 a delayed intervention cannot cross A to B or A to B to A', async fixture => {
  const { api, read, post, requests } = fixture;
  const { worker, runId, node } = await savedNodeMenu(fixture, true);
  const initial = await settled(fixture, runId, 1);
  const stale = { action: 'intervene', runId, node, branchSequence: initial.eventCursor,
    instruction: 'use the context I saw', requestId: randomUUID() };
  const noBranch = await post('control', { ...stale, branchSequence: undefined });
  assert.equal(noBranch.status, 409, await noBranch.text());
  const conflicting = await post('control', { ...stale, executionId: worker.id });
  assert.equal(conflicting.status, 400, await conflicting.text());
  let current = initial;
  for (const instruction of ['replacement version B', 'create task']) {
    await read('edit_node', { runId, node, branchSequence: current.eventCursor, oldText: current.originalGoal,
      executionId: current.executions.at(-1).id, instruction });
    await completed(api, runId, current.executions.length + 1);
    current = await settled(fixture, runId, current.executions.length + 1);
    assert.equal(current.originalGoal, instruction);
    const reply = await post('control', stale);
    assert.equal(reply.status, 409, await reply.text());
    assert.equal((await api('snapshot', { runId })).eventCursor, current.eventCursor);
    assert.equal(requests.length, current.executions.length);
    const users = requests.at(-1).messages.filter(m => m.role === 'user');
    assert.equal(users.length, 1);
    assert.ok(JSON.stringify(users[0]).includes(instruction));
  }
  const valid = { ...stale, requestId: randomUUID(), branchSequence: current.eventCursor };
  await read('control', { ...valid, instruction: 'other window appends first', requestId: randomUUID() });
  await completed(api, runId, 4);
  await read('control', valid);
  await completed(api, runId, 5);
  const users = requests.at(-1).messages.filter(m => m.role === 'user').map(m => JSON.stringify(m));
  assert.equal(users.length, 3);
  assert.match(users[0], /create task/);
  assert.match(users[1], /other window appends first/);
  assert.match(users[2], /use the context I saw/);
});

scenario('Direct D4 a node-shaped stop cannot change the Run or signal its writer', async fixture => {
  const { api, open, select, plan, entered, requests, db, post, read } = fixture;
  const { runId } = await frames(await plan(await select(await open()), 'hold-provider'));
  await entered;
  const snapshot = () => api('snapshot', { runId });
  const live = await snapshot();
  const executionId = live.executions[0].id;
  const stop = { action: 'stop', runId, executionId };
  for (const [body, status] of [[{ ...stop, node: 'task' }, 409], [{ action: 'stop', runId }, 409],
    [{ ...stop, directStartIndex: 0, directStartSequence: 0 }, 400]]) {
    const result = await post('control', body);
    assert.equal(result.status, status, await result.text());
    const after = await snapshot();
    assert.equal(after.eventCursor, live.eventCursor);
    assert.equal(after.executions[0].status, 'running');
    assert.ok(!after.paused && !after.stopRequested);
  }
  await read('control', stop);
  const state = await settled(fixture, runId, 1, 'paused');
  assert.equal(state.turnOutcome.status, 'stopped');
  assert.equal(state.executions[0].failureKind, 'user_stopped');
  assert.equal(state.stopRequested, true);
  const kinds = eventKinds(db, runId);
  assert.equal(kinds.filter(kind => kind === 'stop_requested').length, 1);
  assert.equal(kinds.filter(kind => kind === 'execution_stop_requested').length, 1);
  assert.equal(requests.length, 1);
});

scenario('Direct D5 an unconsumed image prompt loses its Home grant on restart',
  async fixture => {
    const { api, open, select, plan, db, requests } = fixture;
    const ref = await select(await open());
    db.exec(`CREATE TRIGGER refuse_prepare BEFORE INSERT ON events WHEN NEW.kind='prepared'
      BEGIN SELECT RAISE(ABORT, 'preparation failed'); END`);
    try {
      const { runId } = await frames(await plan(ref, 'review this', { images: [image] }));
      const state = await settled(fixture, runId, 1, 'needs_attention');
      assert.equal(state.executions[0].status, 'failed');
      assert.equal(state.workbench.directRecovery.action, 'resume');
      assert.equal(requests.length, 0);
      assertDirect(await api('snapshot', { runId }), [image]);
      return runId;
    } finally { db.exec('DROP TRIGGER refuse_prepare'); }
  }, async ({ t, read, post, api, requests }, runId) => {
    const cold = await api('snapshot', { runId });
    assert.ok(['wait', 'new'].includes(cold.workbench.directRecovery.action));
    let state;
    await t.waitFor(async () => {
      state = await read('load_run', { runId });
      assert.equal(state.workbench.directRecovery.action, 'new');
    }, { timeout: 10_000 });
    assert.equal(state.workbench.directRecovery.recoverySequence, state.eventCursor);
    assertDirect(state, [image]);
    const denied = await post('control', resume(state));
    assert.equal(denied.status, 409, await denied.text());
    assert.equal((await api('snapshot', { runId })).eventCursor, state.eventCursor);
    assert.equal(requests.length, 0);
  });

async function repeatBusinessRequest({ api, read, post, requests }, submission) {
  const { runId } = submission;
  const snapshot = () => api('snapshot', { runId });
  const state = await snapshot();
  await read('control', submission);
  for (const changes of [
    { literalSlash: false }, { instruction: 'replacement' }, { commandInstance: randomUUID() },
    { branchSequence: state.eventCursor }, { images: [...submission.images].reverse() },
    { streamingBehavior: 'followUp' },
    { action: 'interrupt_steer', executionId: state.executions.at(-1).id, branchSequence: undefined },
  ]) {
    const reply = await post('control', { ...submission, ...changes });
    assert.equal(reply.status, 409, JSON.stringify(changes) + ' ' + await reply.text());
  }
  assert.equal((await snapshot()).eventCursor, state.eventCursor);
  assert.equal(requests.length, 2);
}

scenario('Direct D6 the original message identity survives exact retries and restart',
  async fixture => {
    const { read, api, requests } = fixture;
    const { runId, node } = await savedNodeMenu(fixture, true);
    const submission = { action: 'intervene', runId, node, ...await branch(api, runId), requestId: randomUUID(),
      instruction: '/first-turn', literalSlash: true, images: [image, largeImage()], streamingBehavior: 'steer' };
    await read('control', submission);
    await completed(api, runId, 2);
    await settled(fixture, runId, 2);
    assert.match(JSON.stringify(requests.at(-1).messages), /first-turn/);
    await repeatBusinessRequest(fixture, submission);
    return submission;
  }, async (fixture, submission) => {
    await repeatBusinessRequest(fixture, submission);
    const { read, api, requests } = fixture;
    const { runId, node } = submission;
    const plain = { action: 'intervene', runId, node, ...await branch(api, runId), requestId: randomUUID(),
      instruction: 'a non-slash message' };
    await read('control', plain);
    await completed(api, runId, 3);
    await read('control', { ...plain, literalSlash: true });
    assert.equal(requests.length, 3);
  });

for (const autoApprove of [false, true]) scenario('Compile admission checks the sole task, auto approve ' + autoApprove,
  async ({ open, select, plan, config, api, requests, read, post, db }) => {
    const { runId } = await frames(await plan(await select(await open(), 'graph'), 'compile exactly one task', {
      mode: 'graph', config: { ...config, autoApprove },
    }));
    if (!autoApprove) {
      const draft = await api('snapshot', { runId });
      assert.equal(draft.planType, 'graph');
      assert.equal(draft.phase, 'awaiting_approval');
      assert.equal(draft.approved, false);
      assert.equal(draft.executions.length, 0);
      assert.equal(requests.length, 2);
      const invalid = await post('control', { runId, action: 'stop', directStartIndex: 0, directStartSequence: 0 });
      assert.equal(invalid.status, 409, await invalid.text());
      assert.equal((await api('snapshot', { runId })).eventCursor, draft.eventCursor);
      await read('control', { action: 'approve', ...graphDraft(draft) });
    }
    await completed(api, runId, 1);
    assert.equal(requests.length, 3);
    const state = await api('snapshot', { runId });
    assert.equal(state.approved, true);
    assert.equal(state.executions[0].node, 'task');
    const kinds = eventKinds(db, runId);
    assert.equal(kinds.includes('direct_opened'), false);
    assert.deepEqual(kinds.filter(kind => ['planning_started', 'created', 'approved', 'started'].includes(kind)),
      ['planning_started', 'created', 'approved', 'started']);
  }, undefined, { createGraph: ['task'] });

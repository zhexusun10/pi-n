// Production HTTP entrypoints, no model calls: invalid
// bindings must be rejected before execution or snapshot side effects.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rename, rm, readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { requireRunStore } from './fixtures/run-store.mjs';
import { fixtureDirectConfig } from './fixtures/run-snapshot.ts';
import { createInterface } from 'node:readline';
import { isRunPhase } from '../src/lib/runPhases.generated.ts';
import { API_MAJOR, API_CONTRACT_ID, BROWSER_API_MEDIA_TYPE, COMMAND_CONTRACTS } from '../src/services/apiContract.generated.ts';
import { decisionVersion, graphDraft, recoveryTarget, snapshotEventSequence } from '../engine/contracts/run-decision.ts';

await import('./ts-resolver-enhanced.ts');
const { graphApi } = await import('../src/services/backend/graph.ts');
const { plannerApi } = await import('../src/services/backend/planner.ts');
const { connectionApi } = await import('../src/services/backend/connection.ts');
const { resetApiBaseForTest } = await import('../src/services/apiBase.ts');
const { jsonRequest, requestPolicy } = await import('../src/services/apiClient.ts');
const realFetch = globalThis.fetch;
const root = await mkdtemp(join(tmpdir(), 'pi-n-binding-'));
const source = join(root, 'source');
const moved = join(root, 'moved');
let child;
let diagnostics = '';
try {
  const home = join(root, 'home');
  const install = join(root, 'empty-install');
  await Promise.all([source, home, install].map(path => mkdir(path)));
  // No provider, Engine entrypoint, user configuration or credentials.
  // A Planner admission can be observed, but it cannot contact a model.
  const env = {
    ...Object.fromEntries(['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec', 'ProgramFiles', 'TMP', 'TEMP']
      .map(key => [key, process.env[key]])),
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'empty.gitconfig'), GIT_TERMINAL_PROMPT: '0',
    PI_N_INSTALLATION_ROOT: install, PI_N_CACHE_DIR: join(root, 'cache'), PI_N_DATA_DIR: join(root, 'data'),
    PI_N_GLOBAL_PI_AGENT_DIR: join(root, 'global'), PI_CODING_AGENT_DIR: join(root, 'agent'),
    PI_N_ISOLATED_PI_MODELS: '1', PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1',
  };
  await writeFile(join(source, 'value'), 'base');
  const hooksPath = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const git = (...args) => execFileSync('git', ['-c', `core.hooksPath=${hooksPath}`, '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Test', '-c', 'user.email=test@localhost', ...args], { cwd: source, encoding: 'utf8', env }).trim();
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  let port = 0, origin, currentEpoch, journal;
  const target = resolve(process.env.CARGO_TARGET_DIR || process.env.CARGO_BUILD_TARGET_DIR || 'backend/target',
    process.env.CARGO_BUILD_TARGET || '');
  const post = (command, body, mediaType, headers = {}, withOrigin = true) => realFetch(`${origin}/api/${command}`, {
    method: 'POST', headers: { ...(withOrigin && { Origin: origin }), 'Content-Type': mediaType, ...headers }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  // Consume through EOF, not just the terminal event. Both paths must close
  // the chunked response and publish exactly one terminal for this admission.
  function plannerFrames(text, route, terminal) {
    assert.ok(text.endsWith('\n\n'), 'incomplete SSE frame');
    const frames = text.slice(0, -2).split('\n\n').map(frame => {
      const [type, data] = frame.split('\ndata: ');
      return { type, body: JSON.parse(data) };
    });
    assert.equal(frames[0].type, 'event: run_started');
    assert.equal(frames[1].type, 'event: route_decision');
    assert.equal(frames[1].body.planType, route);
    assert.ok(frames.slice(2, -1).every(frame => frame.type === 'event: planner'));
    assert.equal(frames.at(-1).type, 'event: ' + terminal);
    return [frames[0].body, frames.at(-1).body];
  }
  const writeHeaders = (token = `${currentEpoch}:${Date.now()}:${randomUUID()}`) =>
    ({ 'X-Pi-N-Request-Id': randomUUID(), 'X-Pi-N-Operation': token });
  async function api(command, body = {}) {
    const headers = requestPolicy(command, body).identity === 'connectionToken'
      ? writeHeaders() : { 'X-Pi-N-Request-Id': randomUUID() };
    const response = await post(command, body, BROWSER_API_MEDIA_TYPE, headers);
    const data = await response.json();
    if (!response.ok || data.error) {
      throw Object.assign(new Error(data.error || String(response.status)), { code: data.errorInfo?.code });
    }
    return data.result;
  }
  // Package checks pass the admitted executable explicitly. Never probe another profile on failure.
  const binary = process.env.PI_N_ENV_TEST_BACKEND_BIN === undefined
    ? join(target, `debug/pi-n${process.platform === 'win32' ? '.exe' : ''}`)
    : resolve(process.env.PI_N_ENV_TEST_BACKEND_BIN);
  const previousRoot = process.env.PI_N_TEST_PREVIOUS_CLIENT;
  const previousModule = name => import(pathToFileURL(resolve(previousRoot, 'src/services', name + '.ts')).href);
  const previous = previousRoot ? (await previousModule('apiContract.generated')).BROWSER_API_MEDIA_TYPE
    : BROWSER_API_MEDIA_TYPE.replace('.v1.', '.v0.');
  assert.notEqual(previous, BROWSER_API_MEDIA_TYPE);
  async function storeBytes(file) {
    return Promise.all(['', '-wal', '-journal'].map(async suffix => {
      try { return createHash('sha256').update(await readFile(file + suffix)).digest('hex'); }
      catch (error) {
        if (suffix && error.code === 'ENOENT') return null;
        throw error;
      }
    }));
  }
  function evidence() {
    const db = new DatabaseSync(journal, { readOnly: true });
    try {
      requireRunStore(db);
      return { ...db.prepare(`SELECT
        (SELECT count(*) FROM run_heads) AS runs,
        (SELECT count(*) FROM events) AS events,
        (SELECT count(*) FROM operation_receipts) AS receipts,
        (SELECT run_id FROM workspace_selection WHERE id=1) AS selected`).get() };
    } finally { db.close(); }
  }
  // Check the actual executable, not just two exports from the same checkout.
  const inventory = JSON.parse(execFileSync(binary, ['--api-inventory'], { env, cwd: install, encoding: 'utf8' }));
  assert.equal(inventory.schema, 1);
  assert.equal(inventory.apiMajor, API_MAJOR);
  assert.equal(inventory.contractId, API_CONTRACT_ID);
  assert.equal(inventory.browserMediaType, BROWSER_API_MEDIA_TYPE);
  const callable = inventory.commands.filter(row => row.callable);
  assert.equal(callable.length, Object.values(COMMAND_CONTRACTS).reduce((n, ops) => n + Object.keys(ops).length, 0));
  for (const row of callable) {
    const key = row.command + '.' + row.operation;
    const contract = COMMAND_CONTRACTS[row.command]?.[row.operation];
    assert.ok(contract, 'Unbound API operation: ' + key);
    for (const [field, expected] of Object.entries(contract)) {
      assert.deepEqual(row[field], expected, key + ' contract drift: ' + field);
    }
  }
  async function startBackend(executable = binary, media = BROWSER_API_MEDIA_TYPE) {
    assert.equal(execFileSync(executable, ['--browser-api-media-type'], { env, cwd: install, encoding: 'utf8' }).trim(), media);
    child = spawn(executable, ['--ready-protocol'], {
      cwd: install, env: { ...env, PI_N_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr.on('data', data => { diagnostics += data; });
    const lines = createInterface({ input: child.stdout });
    const [line] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(15000) }),
      once(child, 'exit').then(() => { throw new Error(diagnostics || 'Backend did not start'); }),
    ]);
    const ready = JSON.parse(line);
    assert.equal(ready.type, 'pi_n_ready');
    assert.ok(ready.port > 0 && (!port || port === ready.port));
    // The configured directory can hold an incompatible store. Read evidence
    // and inject faults only in the database the running backend actually chose.
    const configured = await realpath(env.PI_N_DATA_DIR);
    const active = await realpath(ready.dataDir);
    assert.ok(active === configured || dirname(active) === configured, 'store outside the test data root');
    journal = await realpath(join(active, 'events.sqlite'));
    assert.equal(dirname(journal), active);
    port = ready.port;
    origin = `http://127.0.0.1:${port}`;
    currentEpoch = await getEpoch(media);
    assert.ok(currentEpoch);
    if (media === BROWSER_API_MEDIA_TYPE) {
      // Cargo integration tests can replace debug/pi-n with a fixture build.
      // Its default piArgs point into the source tree, bypassing the empty
      // installation. Check the running process on every start, before writes.
      const { config } = await api('bootstrap', { detail: 'metadata' });
      assert.ok(!('piCommand' in config || 'piArgs' in config || 'engine' in config),
        'Fixture backend detected. Rebuild pi-n without --features fixture before the production binding check.');
    }
  }
  async function crash() {
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }
  const graph = { nodes: [{ id: 'worker', task: 'unused' }], edges: [] };
  const config = { repository: source, model: 'test/unused', thinkingLevel: 'low', maxParallel: 2, maxFeedback: 1 };
  async function incompatible(media, observe = evidence) {
    const before = await observe();
    let refused = 0;
    for (const [command, body] of [['bootstrap', {}], ['save_graph', { graph, config }],
      ['plan_goal_stream', { goal: 'no admission', config, mode: 'graph' }]]) {
      for (const [headers, origin] of [[{}, true], [{}, false], [writeHeaders(), true]]) {
        const res = await post(command, body, media, headers, origin);
        assert.equal(res.status, 415);
        assert.equal((await res.json()).errorInfo.code, 'PROTOCOL_MISMATCH');
        refused++;
      }
    }
    assert.deepEqual(await observe(), before);
    console.log(`${media}: ${refused} refused before admission; unchanged`, before);
  }
  const oldCalls = [];
  let previousStore;
  try {
    if (process.env.PI_N_TEST_PREVIOUS_BACKEND) {
      await startBackend(resolve(process.env.PI_N_TEST_PREVIOUS_BACKEND), previous);
      await incompatible(BROWSER_API_MEDIA_TYPE, () => storeBytes(journal));
      if (previousRoot) {
        globalThis.fetch = async (input, init) => {
          const url = new URL(input, origin);
          const headers = new Headers(init.headers);
          headers.set('Origin', origin);
          assert.equal(headers.get('Content-Type'), previous);
          const res = await realFetch(url, { ...init, headers });
          oldCalls.push([url.pathname, res.status, !!headers.get('X-Pi-N-Operation')]);
          return res;
        };
        await (await previousModule('backend/settings')).settingsApi.bootstrap();
      }
      await crash();
      previousStore = { journal, bytes: await storeBytes(journal) };
    }
    await startBackend();
    if (previousStore) {
      assert.notEqual(journal, previousStore.journal);
      assert.deepEqual(await storeBytes(previousStore.journal), previousStore.bytes);
    }
    if (previousRoot) {
      assert.equal(oldCalls.length, 1, 'old client requires an old backend for the initial bootstrap');
      const before = evidence();
      const { graphApi: oldGraph } = await previousModule('backend/graph');
      const { plannerApi: oldPlanner } = await previousModule('backend/planner');
      const refused = error => error.code === 'PROTOCOL_MISMATCH' && error.status === 415 && !error.outcomeUnknown;
      await assert.rejects(oldGraph.saveGraph(graph, config), refused);
      await assert.rejects(oldPlanner.planGoalStream({ goal: 'old', config, mode: 'graph' }, () => {}), refused);
      assert.deepEqual(oldCalls, [['/api/bootstrap', 200, false], ['/api/save_graph', 415, true],
        ['/api/plan_goal_stream', 415, true]]);
      assert.deepEqual(evidence(), before);
      console.log('Previous client, same port, no retry:', oldCalls);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  await incompatible(previous);
  assert.equal((await api('repository_status', { repository: source })).valid, true);
  assert.equal((await api('repository_status', { repository: 'relative' })).valid, false);
  const plain = join(root, 'plain');
  await mkdir(plain);
  assert.equal((await api('repository_status', { repository: plain })).valid, true);
  assert.deepEqual(await readdir(plain), []);
  async function getEpoch(media) {
    const res = await post('operation_epoch', {}, media, { 'X-Pi-N-Request-Id': randomUUID() });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).result, null);
    return res.headers.get('X-Pi-N-Instance');
  }
  const epoch = currentEpoch;
  const empty = (await api('bootstrap', { detail: 'metadata' })).snapshot;
  assert.equal(empty.runId, '');
  assert.equal(empty.eventCursor, 0);
  assert.equal(empty.capabilities.version, 0);
  assert.deepEqual(empty.capabilities.approve, { allowed: false, reason: 'no_run' });
  assert.deepEqual(empty.turnOutcome, { status: 'pending' });
  const invalidModel = await post('save_graph', { graph, config: { ...config, model: 'unused' } }, BROWSER_API_MEDIA_TYPE, writeHeaders());
  assert.equal(invalidModel.status, 400);
  assert.match((await invalidModel.json()).error, /provider\/model/);
  assert.deepEqual((await api('bootstrap')).runs, []);
  const initial = evidence();
  // A different descriptor with the same major and release must not learn
  // the epoch or reserve a write. Nor may invalid targets open a cold owner.
  const unboundMedia = BROWSER_API_MEDIA_TYPE.replace(API_CONTRACT_ID, '0'.repeat(64));
  for (const [command, body, media, status] of [
    ['operation_epoch', {}, unboundMedia, 415],
    ['save_graph', { config, graph }, unboundMedia, 415],
    ['control', { action: 'pause', runId: randomUUID(), instruction: 'wrong field' }, BROWSER_API_MEDIA_TYPE, 400],
    ['delete_run', { runId: randomUUID(), node: 'one' }, BROWSER_API_MEDIA_TYPE, 400],
    ['snapshot', { runId: [randomUUID()] }, BROWSER_API_MEDIA_TYPE, 400],
    ['history', { runId: randomUUID(), view: 'unknown' }, BROWSER_API_MEDIA_TYPE, 400],
  ]) {
    const headers = requestPolicy(command, body).identity === 'read' ? {} : writeHeaders();
    const refused = await post(command, body, media, headers, false);
    assert.equal(refused.status, status, command);
    assert.equal(refused.headers.get('X-Pi-N-Instance'), null);
    assert.equal((await refused.json()).errorInfo.code, status === 415 ? 'PROTOCOL_MISMATCH' : 'INVALID_REQUEST');
  }
  const ambiguous = await realFetch(origin + '/api/clear_history', {
    method: 'POST', headers: { 'Content-Type': BROWSER_API_MEDIA_TYPE, ...writeHeaders() },
    body: '{"compact":true,"compact":false}', signal: AbortSignal.timeout(5000),
  });
  assert.equal(ambiguous.status, 400);
  assert.equal(ambiguous.headers.get('X-Pi-N-Instance'), null);
  assert.deepEqual(evidence(), initial);
  // No caller can skip the protocol and write identity checks.
  for (const command of ['save_graph', 'plan_goal_stream', 'start_direct']) {
    for (const [headers, withOrigin] of [[{}, true], [{}, false], [{ 'X-Pi-N-Request-Id': randomUUID() }, true]]) {
      const body = command === 'save_graph' ? { graph, config } : { goal: 'unbound', ...(command !== 'start_direct' && { mode: 'graph' }), config };
      const unbound = await post(command, body, BROWSER_API_MEDIA_TYPE, headers, withOrigin);
      assert.equal(unbound.status, 400);
      assert.match((await unbound.json()).error, /Missing operation identity/);
    }
  }
  for (const command of ['save_graph', 'plan_goal_stream', 'start_direct']) {
    const body = command === 'save_graph' ? { graph, config } : { goal: 'must not run', config, ...(command !== 'start_direct' && { mode: 'graph' }) };
    for (const [headers, origin] of [[{}, true], [{}, false], [{ 'Sec-Fetch-Site': 'same-origin' }, false], [writeHeaders(), false]]) {
      const res = await post(command, body, 'application/json', headers, origin);
      assert.equal(res.status, 415);
      assert.equal((await res.json()).errorInfo.code, 'PROTOCOL_MISMATCH');
    }
  }
  for (const operation of ['withdraw', 'recover_withdrawal', 'recover_stopped']) {
    const business = { operation, requestId: randomUUID(), runId: randomUUID(), node: 'worker', executionId: randomUUID() };
    for (const headers of [{}, writeHeaders()]) {
      // A valid business key cannot replace the correlation header or be
      // mixed with a token. Routing this request would find no such Run.
      const res = await post('composer_command', business, BROWSER_API_MEDIA_TYPE, headers, false);
      assert.equal(res.status, 400);
      assert.equal(res.headers.get('X-Pi-N-Instance'), null);
      assert.equal((await res.json()).errorInfo.code, 'INVALID_REQUEST');
    }
    for (const requestId of [undefined, 'invalid', randomUUID().replaceAll('-', ''), [randomUUID()]]) {
      const res = await post('composer_command', { operation, requestId }, BROWSER_API_MEDIA_TYPE, writeHeaders());
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /business requestId/);
    }
  }
  assert.deepEqual((await api('bootstrap')).runs, []);

  assert.deepEqual(evidence(), initial, 'invalid identities cannot reserve even a failed receipt');
  // Invalid contenders must not reserve the token, even in memory.
  // Count actual journal admissions, not just successful response codes.
  function admission(run, token) {
    const db = new DatabaseSync(journal, { readOnly: true });
    try {
      requireRunStore(db);
      const kinds = db.prepare('SELECT kind FROM events WHERE run_id=? ORDER BY sequence').all(run).map(row => row.kind);
      const receipt = db.prepare('SELECT run_id, sealed FROM operation_receipts WHERE token=?').get(token);
      return { kinds, run: receipt?.run_id, sealed: receipt?.sealed };
    } finally { db.close(); }
  }
  for (const [name, body] of [['save_graph', { graph, config }],
    ['plan_goal_stream', { goal: 'race', config, mode: 'graph' }]]) {
    const receiptsBefore = evidence().receipts;
    const token = writeHeaders()['X-Pi-N-Operation'];
    const send = (headers = writeHeaders(token), media = BROWSER_API_MEDIA_TYPE) => post(name, body, media, headers, false);
    const [missing, old, ...race] = await Promise.all([
      send({ 'X-Pi-N-Operation': token }), send(writeHeaders(token), previous),
      ...Array.from({ length: 4 }, () => send()),
    ]);
    assert.equal(missing.status, 400);
    assert.equal(missing.headers.get('X-Pi-N-Instance'), null);
    assert.equal(old.status, 415);
    assert.equal(old.headers.get('X-Pi-N-Instance'), null);
    const originals = race.filter(r => r.headers.get('X-Pi-N-Replayed') !== '1');
    assert.equal(originals.length, 1);
    assert.equal(originals[0].status, 200);
    for (const reply of race) {
      const text = await reply.text();
      if (reply === originals[0]) {
        if (name === 'plan_goal_stream') {
          const [started, failure] = plannerFrames(text, 'graph', 'error');
          assert.equal(failure.summary.runId, started.runId);
          assert.equal(failure.summary.planningId, started.planningId);
          assert.equal(started.runId, evidence().selected);
          assert.match(failure.error, /empty-install[\\/]engine[\\/]entrypoint\.mjs/);
          const receipt = await api('operation_status', { operationId: token });
          assert.equal(receipt.state, 'completed');
          assert.equal(receipt.response.status, 500);
          assert.deepEqual(receipt.response.body, failure);
        }
      } else if (reply.status === 409) {
        assert.equal(JSON.parse(text).errorInfo.code, 'OPERATION_IN_PROGRESS');
      } else {
        assert.equal(reply.status, name === 'save_graph' ? 200 : 500);
      }
    }
    const { selected, runs, receipts } = evidence();
    assert.equal(runs, 1);
    assert.equal(receipts, receiptsBefore + 1);
    const row = admission(selected, token);
    assert.equal(row.run, selected);
    assert.equal(row.sealed, Number(name === 'save_graph'));
    if (name === 'save_graph') {
      assert.deepEqual(row.kinds, ['created', 'workspace_isolation_selected', 'environment_policy_requested', 'routed']);
    } else {
      assert.deepEqual(row.kinds.filter(k => ['created', 'routed', 'planning_started', 'planning_failed', 'started'].includes(k)),
        ['planning_started', 'routed', 'planning_failed']);
    }
    console.log(name, '4 concurrent duplicates + missing ID + incompatible media:', race.map(r => r.status), row.kinds);
    await api('delete_run', { runId: selected });
  }
  // Observe real writes before the existing restart and concurrent-edit checks.
  for (const desktop of [false, true]) {
    for (const read of ['none', 'pending', 'ready']) for (const command of ['save_graph', 'plan_goal_stream']) {
      if (desktop) globalThis.__TAURI_INTERNALS__ = { invoke: async () => origin };
      resetApiBaseForTest();
      const calls = [], runs = [];
      const release = Promise.withResolvers();
      let token, sent, bootstrap, cancelled;
      globalThis.fetch = async (input, init) => {
        const url = new URL(input, origin);
        assert.equal(url.origin, origin);
        const name = url.pathname.split('/').at(-1);
        calls.push(name);
        const headers = new Headers(init.headers);
        headers.set('Origin', origin);
        if (name === command) {
          token = headers.get('X-Pi-N-Operation');
          sent = JSON.parse(init.body);
        }
        const response = await realFetch(url, { ...init, headers });
        if (name === 'bootstrap' && read === 'pending') await release.promise;
        return response;
      };
      try {
        if (read !== 'none') bootstrap = jsonRequest('bootstrap');
        if (read === 'ready') await bootstrap;
        if (read === 'pending') {
          // Two writers share the cold probe; only the surviving one may
          // create a Run. Hold the older bootstrap through the entire write.
          const abort = new AbortController();
          cancelled = assert.rejects(jsonRequest('save_graph', { graph, config }, { signal: abort.signal }),
            { name: 'AbortError' });
          abort.abort();
        }
        if (command === 'save_graph') {
          runs.push((await graphApi.saveGraph(graph, config, undefined, 'cold save')).runId);
        } else {
          await assert.rejects(plannerApi.planGoalStream({ goal: 'cold plan', mode: 'graph', config }, event => {
            if (event.type === 'run_started') runs.push(event.runId);
          }), error => error.disposition === 'accepted' && error.status === 500);
        }
      } finally {
        release.resolve();
        globalThis.fetch = realFetch;
        delete globalThis.__TAURI_INTERNALS__;
        resetApiBaseForTest();
      }
      await Promise.all([bootstrap, cancelled]);
      assert.deepEqual(calls, [...(bootstrap ? ['bootstrap'] : []), ...(read === 'ready' ? [] : ['operation_epoch']), command]);
      assert.ok(token?.startsWith(epoch + ':'));
      assert.equal(runs.length, 1);
      // Explicit duplicate with the original token must replay the outcome,
      // including an admitted Planner failure, without creating another Run.
      const replay = await post(command, sent, BROWSER_API_MEDIA_TYPE, writeHeaders(token));
      assert.equal(replay.headers.get('X-Pi-N-Replayed'), '1');
      assert.equal(replay.status, command === 'save_graph' ? 200 : 500);
      const replayBody = await replay.json();
      if (command === 'save_graph') assertWire(replayBody.result, runs[0]);
      assert.equal((await api('bootstrap')).runs.length, 1);
      assert.equal((await api('snapshot')).runId, runs[0]);
      assert.equal((await api('operation_status', { operationId: token })).state, 'completed');
      console.log(`${desktop ? 'IPC' : 'browser'} ${read} ${calls.join(' -> ')}: one dispatch, one replay, one Run`);
      await api('delete_run', { runId: runs[0] });
      assert.deepEqual((await api('bootstrap')).runs, []);
    }
  }
  globalThis.__TAURI_INTERNALS__ = { invoke: async () => origin };
  await jsonRequest('operation_epoch');
  const operationId = `${epoch}:${Date.now()}:${randomUUID()}`;
  const create = () => post('save_graph', { originalGoal: 'binding regression', graph, config },
    BROWSER_API_MEDIA_TYPE, writeHeaders(operationId));
  const created = await create();
  assert.equal(created.status, 200);
  const { result: draft } = await created.json();
  function assertWire(snapshot, runId) {
    assert.equal(snapshot.runId, runId);
    assert.ok(Number.isSafeInteger(snapshot.eventCursor) && snapshot.eventCursor > 0);
    assert.equal(snapshot.capabilities.runId, runId);
    assert.equal(snapshot.capabilities.version, snapshot.eventCursor);
    assert.ok(snapshot.eventCursor >= snapshotEventSequence(snapshot));
    assert.equal(typeof snapshot.activityFacts.plannerRunning, 'boolean');
    assert.equal(typeof snapshot.turnOutcome.status, 'string');
    return snapshot;
  }
  assertWire(draft, draft.runId);
  const view = async runId => {
    const snapshot = await api('snapshot', { runId, detail: 'metadata', compact: true });
    assert.ok(isRunPhase(snapshot.phase));
    const { capabilities } = snapshot;
    assertWire(snapshot, runId);
    const full = assertWire(await api('snapshot', { runId }), runId);
    assert.equal(capabilities.version, snapshotEventSequence(full));
    for (const key of ['capabilities', 'turnOutcome', 'activityFacts', 'approvalSequence']) {
      assert.deepEqual(snapshot[key], full[key]);
    }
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
  // A write failure after the first event is still a refusal. Check both
  // later writes with an existing selection so a partial COMMIT is visible.
  // The rejected operation may retain a diagnostic, never an admitted pair.
  for (const [stage, statement] of [
    ['selection', 'AFTER UPDATE OF run_id ON workspace_selection WHEN NEW.run_id IS NOT NULL'],
    ['admission', "AFTER INSERT ON operation_receipts WHEN json_extract(NEW.payload,'$.kind')='Admitted'"],
  ]) {
    const prior = evidence();
    const headers = writeHeaders();
    const token = headers['X-Pi-N-Operation'];
    const body = { goal: 'reject before dispatch', config, mode: 'graph' };
    const fault = new DatabaseSync(journal);
    let reply;
    try {
      requireRunStore(fault);
      fault.exec(`CREATE TRIGGER reject_plan ${statement}
        BEGIN SELECT RAISE(ABORT,'fault at ${stage}'); END`);
      try {
        const result = await post('plan_goal_stream', body, BROWSER_API_MEDIA_TYPE, headers);
        reply = await result.text();
      } finally { fault.exec('DROP TRIGGER reject_plan'); }
    } finally { fault.close(); }
    assert.deepEqual(evidence(), { ...prior, receipts: prior.receipts + 1 }, stage);
    assert.doesNotMatch(reply, /event: run_started/);
    assert.match(reply, new RegExp('fault at ' + stage));
    assert.match(reply, /PLANNING_NOT_ADMITTED/);
    const status = await api('operation_status', { operationId: token });
    assert.equal(status.state, 'completed');
    assert.equal(status.response.body.errorInfo.code, 'PLANNING_NOT_ADMITTED');
    assert.equal(status.response.body.runId, undefined);
    assert.equal(status.response.body.planningId, undefined);
    const replay = await post('plan_goal_stream', body, BROWSER_API_MEDIA_TYPE, writeHeaders(token));
    assert.equal(replay.headers.get('X-Pi-N-Replayed'), '1');
    assert.deepEqual(await replay.json(), status.response.body);
    assert.deepEqual(evidence(), { ...prior, receipts: prior.receipts + 1 });
  }
  // SQLite sees all three writes before the injected fault. The error
  // itself may be journalled, but the sealed success and new Run may not.
  const beforeFault = evidence();
  const rolledBack = writeHeaders();
  const rejectedToken = rolledBack['X-Pi-N-Operation'];
  const db = new DatabaseSync(journal);
  try {
    requireRunStore(db);
    db.exec(`CREATE TRIGGER reject_creation AFTER INSERT ON operation_receipts
      WHEN NEW.sealed=1 AND NEW.run_id=(SELECT run_id FROM workspace_selection WHERE id=1)
        AND EXISTS(SELECT 1 FROM events WHERE run_id=NEW.run_id AND kind='routed')
      BEGIN SELECT RAISE(ABORT,'interrupted after receipt'); END`);
    const failed = await post('save_graph', { graph, config }, BROWSER_API_MEDIA_TYPE, rolledBack);
    assert.equal(failed.status, 500);
    assert.match((await failed.json()).error, /interrupted after receipt/);
    db.exec('DROP TRIGGER reject_creation');
  } finally { db.close(); }
  const afterFault = { ...beforeFault, receipts: beforeFault.receipts + 1 };
  assert.deepEqual(evidence(), afterFault);
  assert.deepEqual(admission(draft.runId, rejectedToken), {
    run: null, sealed: 0, kinds: draft.events.map(event => event.type),
  });
  assert.equal(admission(draft.runId, operationId).sealed, 1);
  // No orderly shutdown. The next process must read terminal evidence from
  // the same data directory, and must not dispatch an old write token.
  const committedJournal = journal;
  await crash();
  await startBackend();
  assert.equal(journal, committedJournal, 'restart must select the same admitted store');
  await incompatible(previous);
  const refusedCreation = await api('operation_status', { operationId: rejectedToken });
  assert.equal(refusedCreation.state, 'completed');
  assert.equal(refusedCreation.outcome.status, 500);
  assert.equal(refusedCreation.outcome.errorInfo.code, 'INTERNAL_ERROR');
  assert.deepEqual(evidence(), afterFault);
  if (previousStore) {
    assert.deepEqual(await storeBytes(previousStore.journal), previousStore.bytes);
  }
  assert.deepEqual(admission(draft.runId, operationId).kinds, draft.events.map(event => event.type));
  const nextEpoch = currentEpoch;
  assert.notEqual(nextEpoch, epoch);
  await connectionApi.retryDesktopBackend();
  assert.deepEqual((await view(draft.runId)).capabilities, preview.capabilities);
  const homeSettings = writeHeaders();
  const homeSave = await post('save_config', { config: { ...config, autoApprove: false }, detail: 'metadata' },
    BROWSER_API_MEDIA_TYPE, homeSettings);
  assert.equal(homeSave.status, 200);
  const detached = (await homeSave.json()).result;
  const homeReceipt = admission(draft.runId, homeSettings['X-Pi-N-Operation']);
  assert.equal(homeReceipt.run, null);
  assert.equal(homeReceipt.sealed, 1);
  assert.equal(detached.snapshot, null);
  assert.equal('runs' in detached, false);
  assert.deepEqual(await api('get_settings'), detached);
  const beforeSettings = evidence();
  await assert.rejects(api('save_config', { runId: draft.runId, config }), { code: 'INVALID_REQUEST' });
  const wrapped = await post('provider_auth', { version: 1, operation: 'extension_command',
    command: { operation: 'catalog', repository: 'relative' } }, BROWSER_API_MEDIA_TYPE, writeHeaders());
  assert.equal((await wrapped.json()).errorInfo.code, 'INVALID_REQUEST');
  assert.deepEqual(evidence(), beforeSettings, 'invalid requests cannot reserve receipts or approve a draft');
  assert.equal((await api('bootstrap')).config.autoApprove, false);
  assert.equal((await view(draft.runId)).approved, false);
  assert.equal(evidence().selected, draft.runId);
  const receipt = await api('operation_status', { operationId });
  assert.equal(receipt.state, 'completed');
  assert.equal(receipt.response, null);
  assert.equal(receipt.outcome.projection, 'snapshot');
  assert.equal(receipt.outcome.runId, draft.runId);
  assert.ok(!JSON.stringify(receipt).includes('binding regression'));
  assert.equal((await (await create()).json()).errorInfo.code, 'OPERATION_OUTCOME_UNKNOWN');
  const obsolete = await post('plan_goal_stream', { goal: 'stale', mode: 'graph', config: { ...config, repository: 'invalid' } },
    BROWSER_API_MEDIA_TYPE, writeHeaders(`${epoch}:${Date.now()}:${randomUUID()}`));
  assert.equal((await obsolete.json()).errorInfo.code, 'OPERATION_OUTCOME_UNKNOWN', 'token check precedes Planner preflight');
  assert.equal((await api('bootstrap')).runs.length, 1);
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
    if (proposal) {
      // A Run cursor is not the displayed proposal, even on the selected Run.
      await assert.rejects(api('control', { action, runId, draftSequence: recoverySequence }), { code: 'CONFLICT' });
    }
    await invalid({ ...target, [cursor]: recoverySequence });
    await invalid({ ...target, runId });
    for (const value of [null, 0, -1, 1.5, String(recoverySequence)]) {
      await invalid({ ...target, runId, [cursor]: value });
    }
    await invalid({ ...target, runId, [wrong]: recoverySequence });
    await invalid({ ...target, runId, draftSequence, recoverySequence });
    await assert.rejects(api('control', { ...target, runId, [cursor]: recoverySequence + 1 }), { code: 'CONFLICT' });
  }
  for (const action of ['pause', 'stop', 'stop_planner', 'cancel', 'intervene']) {
    await invalid({ action, ...(action === 'intervene' && { node: 'worker', instruction: 'never', requestId: randomUUID() }) });
  }
  await assert.rejects(api('load_run'), { code: 'INVALID_REQUEST' });
  await invalid({ action: 'stop', runId, executionId: null });
  await invalid({ action: 'stop', runId, execution_id: 'foreign' });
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
  const workbench = { workbenchSessionId: 'home:' + randomUUID(), sessionBinding: randomUUID() };
  for (const selection of [
    { runId }, { revision_run_id: runId }, { revisionRunId: [runId] }, { continuePlanningId: 'p' }, { editSequence: 1 },
    { revisionRunId: null }, { revisionRunId: runId, editSequence: null }, { extensionDraftId: 'draft' },
    { workbenchSessionId: workbench.workbenchSessionId }, { sessionBinding: workbench.sessionBinding },
    { openingTicket: randomUUID() }, { ...workbench, openingTicket: null }, { ...workbench, mode: undefined },
    { revisionRunId: runId, ...workbench }, { revisionRunId: runId, mode: 'serial' },
    { revisionRunId: runId, editSequence: 5, continuePlanningId: 'p' },
    { revisionRunId: runId, editSequence: 5, images: [] },
  ]) {
    for (const command of ['plan_goal', 'plan_goal_stream']) {
      await assert.rejects(api(command, { ...planner, ...selection }), { code: 'INVALID_REQUEST' });
    }
  }
  for (const selection of [{ revisionRunId: runId }, workbench]) {
    await assert.rejects(api('plan_goal', { ...planner, ...selection }), { code: 'INVALID_REQUEST' });
  }
  for (const selection of [
    { ...workbench, mode: 'serial' }, { openingTicket: randomUUID() }, { runId }, { revisionRunId: runId },
    { commandInstance: 'fake' }, { workbenchSessionId: workbench.workbenchSessionId },
    { sessionBinding: workbench.sessionBinding }, { continuePlanningId: 'p' },
  ]) {
    await assert.rejects(api('start_direct', { goal: 'must not create a Run', config, ...selection }), { code: 'INVALID_REQUEST' });
  }
  assert.equal((await api('snapshot')).runId, runId);
  for (const invalidDraft of [{ runId: null }, { runId: [runId] }, { draftSequence }]) {
    await assert.rejects(api('save_graph', { ...invalidDraft, config, graph }), { code: 'INVALID_REQUEST' });
  }
  // Omission selects a new graph, global settings or the Run-wide model.
  // An invalid narrower target must never authorize these broader writes.
  for (const [command, payload] of [
    ['save_graph', { run_id: runId, draft_sequence: draftSequence, graph, config }],
    ['save_config', { runId: null, config: { ...config, autoApprove: false } }],
    ['composer_models', { runId, node: null, role: 'nodeAgent', settings: { model: 'test/other' } }],
  ]) {
    await assert.rejects(api(command, payload), { code: 'INVALID_REQUEST' }, command);
  }
  assert.equal(evidence().runs, 1);
  const opening = { runId, node: 'worker', oldTask: 'unused', task: 'revised' };
  const saveTask = body => api('update_unstarted_node_task', body);
  const branchSequence = decisionVersion(draft);
  const originalEdit = { ...opening, branchSequence };
  for (const incompatible of ['application/json', BROWSER_API_MEDIA_TYPE.replace(API_CONTRACT_ID, '0'.repeat(64)), BROWSER_API_MEDIA_TYPE.replace(/\.v\d+\./, '.v0.'), 'application/vnd.pi-n.v999+json']) {
    const rejected = await post('update_unstarted_node_task', originalEdit, incompatible);
    assert.equal(rejected.status, 415);
    await rejected.arrayBuffer();
  }
  await assert.rejects(saveTask(opening), { code: 'INVALID_REQUEST' });
  await assert.rejects(saveTask({ ...opening, branchSequence: branchSequence + 1 }), { code: 'CONFLICT' });
  assert.equal(evidence().runs, 1);
  const unchanged = assertWire(await api('snapshot'), runId);
  assert.deepEqual(unchanged.events, draft.events);
  assert.equal(evidence().selected, runId);
  console.log('After malformed, stale, and unscoped requests:', evidence().events, 'events, same draft and selection.');
  assert.deepEqual(graphDraft(unchanged), graphDraft(draft));
  assert.deepEqual(recoveryTarget(unchanged), recoveryTarget(draft));
  // Two editors opened on the same task. Even returning to the original
  // text cannot re-authorize the editor that stayed open in the other view.
  const revised = await saveTask({ ...originalEdit, task: 'second window' });
  await assert.rejects(saveTask(originalEdit), { code: 'CONFLICT' });
  const restored = await saveTask({ ...opening, branchSequence: decisionVersion(revised),
    oldTask: 'second window', task: 'unused' });
  await assert.rejects(saveTask(originalEdit), { code: 'CONFLICT' });
  assert.equal(snapshotEventSequence(await api('snapshot')), snapshotEventSequence(restored));
  await writeFile(join(source, 'planner.txt'), 'planner must survive reject');
  const latest = await view(runId);
  assert.ok(latest.capabilities.version > preview.capabilities.version);
  await assert.rejects(api('control', { action: 'reject', ...graphDraft(preview) }), { code: 'CONFLICT' });
  await assert.rejects(api('control', { action: 'approve', ...graphDraft(preview) }), { code: 'CONFLICT' });
  assert.equal((await view(runId)).eventCursor, latest.eventCursor);
  const rejectedView = await api('control', { action: 'reject', ...graphDraft(latest), compact: true, detail: 'metadata' });
  assert.equal(rejectedView.phase, 'rejected');
  assert.deepEqual(rejectedView.capabilities.approve, { allowed: false, reason: 'not_draft' });
  assert.deepEqual(rejectedView.capabilities, (await view(runId)).capabilities);
  assert.equal(await readFile(join(source, 'planner.txt'), 'utf8'), 'planner must survive reject');
  assertWire(rejectedView, runId);
  const loaded = assertWire(await api('load_run', { runId }), runId);
  assert.deepEqual(loaded.capabilities, rejectedView.capabilities);
  const history = assertWire(await api('history', { runId, detail: 'metadata' }), runId);
  assert.deepEqual(history.turnOutcome, rejectedView.turnOutcome);
  const trace = await api('history', { runId });
  assert.equal(trace.capabilities, undefined, 'raw trace is not a decision source');
  assert.deepEqual(trace.events, loaded.events);

  // Two independent windows authorize the same proposal. The source and
  // Run locks must permit exactly one approval, even with distinct tokens.
  // These two workers can outlive their admission receipts. Keep their
  // working directories independent of the later moved-binding fixture.
  const work = join(root, 'workers');
  git('clone', '--quiet', '--no-local', source, work);
  const workerConfig = { ...config, repository: work };
  const race = await api('save_graph', { graph, config: workerConfig, detail: 'metadata' });
  const clients = await Promise.all([view(race.runId), view(race.runId)]);
  const approvals = await Promise.all(clients.map(client =>
    post('control', { action: 'approve', ...graphDraft(client), detail: 'metadata' }, BROWSER_API_MEDIA_TYPE, writeHeaders())));
  assert.deepEqual(approvals.map(r => r.status).sort(), [200, 409]);
  for (const reply of approvals) {
    const body = await reply.json();
    if (reply.ok) assertWire(body.result, race.runId);
    else assert.equal(body.errorInfo.code, 'CONFLICT');
  }
  const committed = await api('history', { runId: race.runId });
  assert.equal(committed.events.filter(e => e.type === 'approved').length, 1);
  assert.equal((await view(runId)).eventCursor, loaded.eventCursor);
  console.log('Two approval writes: 200 + 409, one approved event, original Run unchanged.');
  // A durable Direct receipt proves admission, even when the worker
  // cannot run in this deliberately empty installation.
  const direct = { goal: 'direct', config: fixtureDirectConfig(workerConfig) };
  const token = `${nextEpoch}:${Date.now()}:${randomUUID()}`;
  const sendDirect = () => post('start_direct', direct, BROWSER_API_MEDIA_TYPE, writeHeaders(token));
  const response = await sendDirect();
  assert.equal(response.status, 200);
  const { result: terminal } = await response.json();
  assertWire(terminal, terminal.runId);
  assert.ok(terminal.runId);
  assert.equal(terminal.planType, 'serial');
  assert.deepEqual(terminal.config, direct.config);
  assert.equal(terminal.phase, 'running');
  assert.ok(!('approved' in terminal) && !('approvalSequence' in terminal) && !('planningId' in terminal));
  assert.equal(terminal.events.filter(event => event.type === 'direct_opened').length, 1);
  assert.equal(terminal.events.some(event => ['planning_started', 'created', 'approved'].includes(event.type)), false);
  const replayed = await sendDirect();
  assert.equal(replayed.headers.get('X-Pi-N-Replayed'), '1');
  assert.deepEqual((await replayed.json()).result, terminal);
  const completed = await api('operation_status', { operationId: token });
  assert.deepEqual(completed.response.body.result, terminal);
  const fresh = assertWire(await api('snapshot', { detail: 'metadata', runId: terminal.runId }), terminal.runId);
  assert.ok(fresh.eventCursor >= terminal.eventCursor);
  console.log('Direct admission, replay, receipt cursor:', terminal.eventCursor, 'fresh:', fresh.eventCursor);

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

  // Fault the final statement after both the model event and settings row
  // have been written. Neither may escape a rejected operation receipt.
  const edit = { runId: savedRun, detail: 'metadata', hideCompileMode: true,
    config: { ...config, model: 'test/changed', maxParallel: 7, autoApprove: false } };
  const settingsDb = new DatabaseSync(journal);
  try {
    // A Direct worker can still be committing its terminal events.
    settingsDb.exec('PRAGMA busy_timeout=5000');
    const readDefaults = () => settingsDb.prepare('SELECT payload FROM settings WHERE id=1').get().payload;
    const prior = readDefaults();
    settingsDb.exec(`CREATE TRIGGER reject_settings_receipt AFTER INSERT ON operation_receipts
      WHEN NEW.sealed=1 AND json_extract(NEW.payload,'$.projection')='bootstrap'
      BEGIN SELECT RAISE(ABORT, 'rejected settings receipt'); END`);
    const rejected = await post('save_config', edit, BROWSER_API_MEDIA_TYPE, writeHeaders());
    assert.equal(rejected.status, 500);
    assert.match((await rejected.json()).error, /rejected settings receipt/);
    settingsDb.exec('DROP TRIGGER reject_settings_receipt');
    assert.equal(readDefaults(), prior);
    assert.equal((await view(savedRun)).eventCursor, before.eventCursor);
  } finally { settingsDb.close(); }
  const settingsHeaders = writeHeaders();
  const settingsToken = settingsHeaders['X-Pi-N-Operation'];
  const accepted = await post('save_config', edit, BROWSER_API_MEDIA_TYPE, settingsHeaders);
  assert.equal(accepted.status, 200);
  await accepted.body.cancel();
  await crash();
  await startBackend();
  const recovered = await api('operation_status', { operationId: settingsToken });
  assert.equal(recovered.outcome.projection, 'bootstrap');
  assert.equal(recovered.outcome.runId, savedRun);
  assert.equal(recovered.outcome.status, 200);
  assert.equal(admission(savedRun, settingsToken).sealed, 1);
  const savedDefaults = await api('bootstrap', { detail: 'metadata' });
  assert.equal(savedDefaults.config.model, config.model);
  assert.equal(savedDefaults.config.maxParallel, 7);
  assert.equal(savedDefaults.hideCompileMode, true);
  assert.equal((await view(savedRun)).modelConfig.model, edit.config.model);
  assert.equal((await api('operation_status', { operationId: homeSettings['X-Pi-N-Operation'] })).outcome.runId, null);
  console.log('Settings rollback and restart: global defaults, Run model and both sealed receipts verified.');
  // Looking at another binding cannot rebind the active run.
  await api('repository_status', { repository: plain });
  assert.equal((await api('snapshot')).config.repository, source);
  await rename(source, moved);
  assert.equal((await api('repository_status', { repository: source })).valid, false);
  await assert.rejects(api('control', { action: 'approve', ...graphDraft(before) }), /项目绑定已失效/);
  await assert.rejects(api('plan_goal', { goal: 'must not run', config }), /项目绑定已失效/);
  await assert.rejects(api('start_direct', { goal: 'must not run', config: fixtureDirectConfig(config) }), /项目绑定已失效/);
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
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}

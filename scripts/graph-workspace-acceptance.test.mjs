// Production backend, pinned Pi and native platform launchers. Only the
// provider's responses are scripted; no model, credentials or fixture engine.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cargoTestEnv } from './cargo.mjs';
import { graphColdStartMs, waitForGraphTools } from './fixtures/graph-launch.mjs';
import { removeSandboxMasks } from './fixtures/sandbox-masks.mjs';
import { graphDraft, recoveryTarget } from '../engine/contracts/run-decision.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const windows = process.platform === 'win32';
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const toolText = result => (typeof result.content === 'string' ? result.content
  : result.content.map(part => part.text).join('\n')).trim();
const tool = (name, args, expect) => ({ name, args, expect });

test('private Graph paths stay separate from the source Planner across recovery', { timeout: 300_000 + graphColdStartMs }, async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pin-paths-')));
  const source = join(directory, '源 project # %');
  const data = join(directory, 'data');
  const agent = join(directory, 'agent');
  const runtime = join(directory, 'runtime');
  const filename = '状态 marker.txt';
  // On macOS tools may use $TMPDIR (/var/...) even when the project picker
  // supplied its canonical /private/var/... spelling. Keep both across resume.
  const toolRoot = process.platform === 'darwin' ? source.replace(/^\/private(?=\/(?:var|tmp)\/)/, '') : source;
  const sourcePath = join(toolRoot, filename);
  const uri = pathToFileURL(sourcePath).href;
  const write = content => tool('write', { path: sourcePath, content });
  const edit = (oldText, newText) => tool('edit', { path: sourcePath, edits: [{ oldText, newText }] });
  const read = expect => tool('read', { path: uri }, expect);
  const bash = expect => tool('bash', { command: `cd sub && cat ${quote(windows ? sourcePath.replaceAll('\\', '/') : sourcePath)}` }, expect);
  const initialTools = [write(`draft\n${sourcePath}`), edit('draft', 'worker'), read('worker'), bash('worker')];
  const ids = ['worker', 'peer', 'backup', 'spare'];
  const modelId = 'workspace-paths/probe';
  let backend, ready, spawnError, providerError, held, releaseWorker;
  let recovering = false, diagnostics = '', calls = 0, observedDelivery = false;
  function answer(response, model, next) {
    const id = `path-probe-${++calls}`;
    const delta = next ? { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function',
      function: { name: next.name, arguments: JSON.stringify(next.args) } }] }
      : { role: 'assistant', content: 'Path probe finished.' };
    const chunk = (value, finish_reason) => ({ id, object: 'chat.completion.chunk', created: 1,
      model, choices: [{ index: 0, delta: value, finish_reason }] });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify(chunk(delta, null))}\n\ndata: ${JSON.stringify(chunk({}, next ? 'tool_calls' : 'stop'))}\n\ndata: [DONE]\n\n`);
  }
  const provider = createServer(async (request, response) => {
    try {
      assert.equal(request.url, '/v1/chat/completions');
      let raw = ''; request.setEncoding('utf8');
      for await (const chunk of request) raw += chunk;
      const { model, messages, tools } = JSON.parse(raw);
      assert.equal(model, 'probe');
      const lastUser = messages.findLastIndex(message => message.role === 'user');
      const input = JSON.stringify(messages[lastUser]?.content);
      const label = /PATH_WORKER:(\w+)/.exec(input)?.[1];
      const results = messages.slice(lastUser + 1).filter(message => message.role === 'tool');
      const turn = results.length;
      let steps;
      if (input?.includes('PATH_PLANNER_POLL')) {
        if (!turn) return answer(response, model, tool('read_graph', {}));
        const text = toolText(results.at(-1));
        if (text === 'integrated') {
          observedDelivery = true;
          return answer(response, model);
        }
        const { nodes } = JSON.parse(text);
        const peer = nodes.find(node => node.id === 'peer');
        if (turn === 1) {
          assert.equal(peer.status, 'awaiting_integration');
          assert.equal(nodes.find(node => node.id === 'worker').status, 'running');
          releaseWorker();
        }
        if (peer.status === 'completed') {
          assert.ok(nodes.every(node => node.status === 'completed'));
          return answer(response, model, read('integrated'));
        }
        assert.equal(peer.status, 'awaiting_integration');
        assert.ok(turn < 100, 'Private results did not publish during this Planner turn');
        // Three sequential conflict resolutions can exceed 40s on hosted Windows.
        // Back off so the 90s stream deadline, not 100 rapid tool calls, bounds the wait.
        await delay(Math.min(400 * turn, 1_200), undefined, { signal: t.signal });
        return answer(response, model, tool('read_graph', {}));
      } else if (input?.includes('Resolve merge conflicts')) {
        steps = [tool('write', { path: filename, content: 'integrated' })];
      } else if (input?.includes('PATH_PLANNER_SOURCE')) {
        assert.ok(!tools.some(tool => tool.function.name === 'switch_workspace'));
        if (turn === 1) {
          const { nodes } = JSON.parse(toolText(results[0]));
          assert.deepEqual(nodes.find(node => node.id === 'peer'), { id: 'peer', status: 'awaiting_integration', isolatedWorkspace: true });
          assert.deepEqual(nodes.find(node => node.id === 'worker'), { id: 'worker', status: 'running', isolatedWorkspace: true });
        }
        steps = [tool('read_graph', {}), read('source'), bash('source')];
      } else if (label === 'worker') {
        if (recovering) assert.ok(turn >= initialTools.length, 'Resume must retain the original tool exchanges');
        steps = recovering ? [...initialTools, read('worker'), write(`checkpoint\n${sourcePath}`),
          edit('checkpoint', 'resumed'), bash('resumed')] : initialTools;
      } else {
        assert.ok(ids.includes(label), `Unexpected test task: ${input}`);
        steps = [write(label)];
      }
      assert.ok(turn <= steps.length, `Unexpected tool count: ${label ?? 'Planner'} / ${turn}`);
      const expected = steps[turn - 1]?.expect;
      if (expected !== undefined) {
        assert.equal(toolText(results.at(-1)).split(/\r?\n/)[0], expected,
          `${label ?? 'Planner'} ${steps[turn - 1].name} must use the selected workspace`);
      }
      if (label === 'worker' && turn === steps.length) {
        // Hold publication until the Planner has inspected the private results.
        held = recovering ? 'recovered' : 'initial';
        releaseWorker = () => answer(response, model);
        return;
      }
      answer(response, model, steps[turn]);
    } catch (error) {
      providerError ??= error;
      response.writeHead(400); response.end(String(error));
    }
  });
  const signal = (ms = 90_000) => AbortSignal.any([t.signal, AbortSignal.timeout(ms)]);
  async function until(check, description, ms = 90_000) {
    const deadline = signal(ms);
    for (;;) {
      if (providerError) throw providerError;
      if (spawnError) throw spawnError;
      assert.equal(backend.exitCode, null, 'Backend exited unexpectedly');
      assert.equal(backend.signalCode, null, 'Backend was stopped unexpectedly');
      const value = await check();
      if (value) return value;
      await delay(50, undefined, { signal: deadline }).catch(error => { throw new Error(description, { cause: error }); });
    }
  }
  const inherited = cargoTestEnv();
  for (const key of Object.keys(inherited)) {
    if (/^(?:GIT_|(?:BASH_ENV|ENV|NODE_OPTIONS|NODE_PATH|PLANNER_SYSTEM_PROMPT|PLAYWRIGHT_BROWSERS_PATH|RUSTUP_HOME|CARGO_HOME)$)/i.test(key)) delete inherited[key];
  }
  // Seed the host-tool paths in the disposable HOME/cache, never the user's.
  const env = { ...inherited, HOME: directory, USERPROFILE: directory,
    APPDATA: join(directory, 'appdata'), LOCALAPPDATA: join(directory, 'local-appdata'),
    XDG_CONFIG_HOME: join(directory, 'xdg-config'), XDG_CACHE_HOME: join(directory, 'xdg-cache'),
    PI_N_INSTALLATION_ROOT: root, PI_N_DATA_DIR: data, PI_N_CACHE_DIR: join(directory, 'cache'),
    PI_N_PORT: '0', PI_N_SHUTDOWN_ON_STDIN_EOF: '1',
    PI_CODING_AGENT_DIR: agent, PI_N_GLOBAL_PI_AGENT_DIR: join(directory, 'global-agent'), PI_N_ISOLATED_PI_MODELS: '1',
    PI_N_TRUSTED_NODE: process.execPath, PI_N_NATIVE_RUNTIME_PARENT: runtime, PI_N_WORKSPACE_PARENT: join(directory, 'workspaces'),
    PLANNER_MODEL: modelId, NODE_AGENT_MODEL: modelId, MERGER_MODEL: modelId,
    PLANNER_THINKING: 'off', NODE_AGENT_THINKING: 'off', MERGER_THINKING: 'off' };
  const target = resolve(process.env.CARGO_TARGET_DIR || join(root, 'backend/target'));
  const executable = join(target, 'debug', windows ? 'pi-n.exe' : 'pi-n');
  async function start() {
    ready = undefined;
    backend = spawn(executable, [], { cwd: directory, env, stdio: 'pipe', windowsHide: true });
    backend.on('error', error => { spawnError = error; });
    backend.stdin.on('error', () => {}); // Already exited/closed during shutdown.
    backend.stderr.setEncoding('utf8').on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-24_000); });
    createInterface({ input: backend.stdout }).on('line', line => {
      if (!line.startsWith('{')) return;
      const message = JSON.parse(line);
      if (message.type === 'pi_n_ready') ready = message;
    });
    await until(() => ready, 'Backend did not announce readiness');
    assert.equal(await realpath(ready.dataDir), await realpath(data));
  }
  async function stop() {
    if (backend?.pid && backend.exitCode === null && backend.signalCode === null) {
      const exited = once(backend, 'exit', { signal: AbortSignal.timeout(15_000) });
      backend.stdin.end();
      try {
        await exited;
      } catch (error) {
        const killed = once(backend, 'exit', { signal: AbortSignal.timeout(5_000) });
        backend.kill('SIGKILL');
        await killed;
        throw error;
      }
    }
    backend?.stdout.destroy();
    backend?.stderr.destroy();
  }
  async function post(command, body) {
    const response = await fetch(`http://127.0.0.1:${ready.port}/api/${command}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: signal(),
    });
    assert.ok(response.ok, `${command}: ${response.status} ${response.ok ? '' : await response.text()}`);
    return response;
  }
  async function api(command, body) {
    const payload = await (await post(command, body)).json();
    assert.ok(!payload.error, `${command}: ${payload.error}`);
    return payload.result;
  }
  try {
    await mkdir(join(source, 'sub'), { recursive: true });
    await mkdir(agent);
    // Exercise the backend's automatic host-path discovery in private workspaces
    // without installing Playwright, Rust or any toolchain files.
    const browserCache = windows ? env.LOCALAPPDATA : process.platform === 'darwin'
      ? join(directory, 'Library', 'Caches') : env.XDG_CACHE_HOME;
    for (const path of [join(browserCache, 'ms-playwright'), join(directory, '.rustup'), join(directory, '.cargo')]) {
      await mkdir(path, { recursive: true });
    }
    // Do not load any developer .env from the installation checkout.
    await writeFile(join(directory, '.env'), '');
    await writeFile(join(source, 'sub', 'keep.txt'), 'subdirectory');
    await writeFile(sourcePath, 'source');
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Path Test', '-c', 'user.email=path-test@localhost',
      '-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${windows ? 'NUL' : '/dev/null'}`, ...args],
    { cwd: source, env, stdio: 'pipe', timeout: 15_000 });
    git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'source marker');
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { 'workspace-paths': {
      baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, api: 'openai-completions', apiKey: 'loopback-only',
      models: [{ id: 'probe', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    } } }));
    await start();
    const config = { repository: source, model: modelId, thinkingLevel: 'off', maxParallel: ids.length,
      autoApprove: false, postTaskReview: false, plannerWriteTools: true };
    const graph = { edges: [],
      nodes: ids.map(id => ({ id, task: `PATH_WORKER:${id}`, isolatedWorkspace: true })) };
    const created = await api('save_graph', { config, originalGoal: 'Verify private workspace paths', graph });
    const { runId } = created;
    const snapshot = () => api('snapshot', { runId, detail: 'metadata' });
    await api('control', { action: 'approve', ...graphDraft(created) });
    const active = await waitForGraphTools({ t, until, snapshot, started: () => calls > 0 },
      state => held === 'initial' && state.executions.filter(execution => execution.status === 'completed').length === ids.length - 1 && state,
      'Private Graph tools did not finish', 120_000);
    assert.deepEqual(active.privateBatch, [], 'Explicit workspace choices must not reserve a legacy batch');
    const slots = Object.fromEntries(active.executions.map(execution => [execution.node, execution]));
    const physical = await Promise.all(ids.map(id => realpath(slots[id].worktree)));
    assert.equal(new Set([await realpath(source), ...physical]).size, ids.length + 1);
    const assertMarkers = async worker => {
      assert.equal(await readFile(sourcePath, 'utf8'), 'source', 'Source must remain unchanged before publication');
      for (const id of ids) {
        const expected = id === 'worker' ? `${worker}\n${sourcePath}` : id;
        assert.equal(await readFile(join(slots[id].worktree, filename), 'utf8'), expected, id);
      }
    };
    await assertMarkers('worker');

    async function revise(goal) {
      const revision = await post('plan_goal_stream', { goal, mode: 'graph', revisionRunId: runId,
        config: { ...config, repository: created.config.repository } });
      for (const frame of (await revision.text()).split(/\r?\n\r?\n/)) {
        const event = /^event: (.+)$/m.exec(frame)?.[1]?.trim();
        if (event !== 'complete' && event !== 'error') continue;
        const payload = JSON.parse(/^data: (.+)$/m.exec(frame)[1]);
        if (event === 'error') throw new Error(payload.error);
        return payload.snapshot;
      }
      assert.fail('Missing Planner completion');
    }
    // Completed peers remain private while the last worker is running.
    const planned = await revise('PATH_PLANNER_SOURCE');
    assert.equal(await realpath(planned.planning.worktree), await realpath(source));
    assert.equal(planned.planning.workspaceExecutionId, undefined);
    await assertMarkers('worker');

    await api('control', { action: 'pause', runId });
    await until(async () => {
      const state = await snapshot();
      return state.paused && state.executions.find(execution => execution.id === slots.worker.id)?.status === 'paused';
    }, 'Pause did not settle the retained worker', 20_000);
    await stop();
    assert.equal(backend.exitCode, 0);
    await start();
    const retained = await snapshot();
    assert.equal(retained.paused, true);
    assert.deepEqual(retained.graph.nodes, graph.nodes, 'Planner inspection and restart preserve each workspace choice');
    assert.equal(await realpath(retained.planning.worktree), await realpath(source));
    assert.equal(retained.planning.workspaceExecutionId, undefined);
    recovering = true;
    await api('control', { action: 'resume', ...recoveryTarget(retained) });
    const resumed = await until(async () => {
      const state = await snapshot();
      const execution = state.executions.find(value => value.node === 'worker' && value.id !== slots.worker.id);
      assert.notEqual(execution?.status, 'failed', JSON.stringify(execution));
      if (held !== 'recovered' || !execution) return false;
      assert.equal(state.executions.length, ids.length + 1, 'Resume must not rerun completed peers');
      return execution;
    }, 'Resumed worker did not finish its tool exchanges');
    assert.equal(resumed.sessionId, slots.worker.sessionId);
    assert.equal(await realpath(resumed.worktree), await realpath(slots.worker.worktree));
    await assertMarkers('resumed');
    // One real Planner turn polls through conflict resolution and reads the
    // installed file via Pi's source tool before returning to the user.
    await revise('PATH_PLANNER_POLL');
    assert.equal(observedDelivery, true);
    assert.equal(await readFile(sourcePath, 'utf8'), 'integrated');
  } catch (error) {
    const failure = providerError ?? error;
    throw new Error(`Graph workspace acceptance failed\n${failure.stack ?? failure}\n${diagnostics}`, { cause: failure });
  } finally {
    try {
      await stop();
    } finally {
      if (provider.listening) {
        const closed = once(provider, 'close');
        provider.close(); provider.closeAllConnections();
        await closed;
      }
      if (process.platform === 'linux') removeSandboxMasks(runtime);
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
    }
  }
});

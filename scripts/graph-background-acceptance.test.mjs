// Production backend, pinned Pi and native platform launchers. A real Graph
// node launches a background Bash job; only the provider's responses are
// scripted. Verifies the node stays running while the job is pending and only
// completes after the job finishes and the wake turn settles.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { cargoTestEnv } from './cargo.mjs';
import { graphColdStartMs, waitForGraphTools } from './fixtures/graph-launch.mjs';
import { removeSandboxMasks } from './fixtures/sandbox-masks.mjs';
import { graphDraft } from '../engine/contracts/run-decision.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const windows = process.platform === 'win32';
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;

test('a Graph node stays running until its background Bash job finishes', { timeout: 180_000 + graphColdStartMs }, async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pin-graph-bg-')));
  const source = join(directory, 'source');
  const data = join(directory, 'data');
  const agent = join(directory, 'agent');
  const runtime = join(directory, 'runtime');
  const finish = join(directory, 'finish');
  const modelId = 'graph-bg/probe';
  // The job waits for this marker file, then prints a distinctive result.
  const command = `until test -f ${quote(windows ? finish.replaceAll('\\', '/') : finish)}; do sleep 0.05; done; printf BG_RESULT_MARKER_777`;
  let backend, ready, spawnError, providerError, diagnostics = '', workerCalls = 0;

  function answer(response, model, delta, finishReason) {
    const id = `graph-bg-${workerCalls}`;
    const chunk = (value, reason) => ({ id, object: 'chat.completion.chunk', created: 1,
      model, choices: [{ index: 0, delta: value, finish_reason: reason }] });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify(chunk(delta, null))}\n\ndata: ${JSON.stringify(chunk({}, finishReason))}\n\ndata: [DONE]\n\n`);
  }
  const provider = createServer(async (request, response) => {
    try {
      assert.equal(request.url, '/v1/chat/completions');
      let raw = ''; request.setEncoding('utf8');
      for await (const chunk of request) raw += chunk;
      const { model, messages } = JSON.parse(raw);
      assert.equal(model, 'probe');
      // The original task stays in history across the wake turn, so detect the
      // worker by its marker rather than the last user message.
      if (!JSON.stringify(messages).includes('BG_WORKER')) {
        return answer(response, model, { role: 'assistant', content: 'ok' }, 'stop');
      }
      workerCalls++;
      if (workerCalls === 1) {
        return answer(response, model, { role: 'assistant', tool_calls: [{ index: 0, id: 'bg-1', type: 'function',
          function: { name: 'bash', arguments: JSON.stringify({ command, background: true, timeout: 90 }) } }] }, 'tool_calls');
      }
      // Request 2 settles the foreground turn while the job is still pending;
      // request 3 is the wake after the job delivers its result.
      return answer(response, model, { role: 'assistant', content: workerCalls === 2 ? 'waiting' : 'done' }, 'stop');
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
    backend.stdin.on('error', () => {});
    backend.stderr.setEncoding('utf8').on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-24_000); });
    createInterface({ input: backend.stdout }).on('line', line => {
      if (!line.startsWith('{')) return;
      const message = JSON.parse(line);
      if (message.type === 'pi_n_ready') ready = message;
    });
    await until(() => ready, 'Backend did not announce readiness');
  }
  async function stop() {
    if (backend?.pid && backend.exitCode === null && backend.signalCode === null) {
      const exited = once(backend, 'exit', { signal: AbortSignal.timeout(15_000) });
      backend.stdin.end();
      try { await exited; } catch (error) {
        const killed = once(backend, 'exit', { signal: AbortSignal.timeout(5_000) });
        backend.kill('SIGKILL'); await killed; throw error;
      }
    }
    backend?.stdout.destroy(); backend?.stderr.destroy();
  }
  async function api(command, body) {
    const response = await fetch(`http://127.0.0.1:${ready.port}/api/${command}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: signal(),
    });
    assert.ok(response.ok, `${command}: ${response.status} ${response.ok ? '' : await response.text()}`);
    const payload = await response.json();
    assert.ok(!payload.error, `${command}: ${payload.error}`);
    return payload.result;
  }
  try {
    await mkdir(source, { recursive: true });
    await mkdir(agent);
    await writeFile(join(directory, '.env'), '');
    await writeFile(join(source, 'keep.txt'), 'source');
    const git = (...args) => execFileSync('git', ['-c', 'user.name=BG Test', '-c', 'user.email=bg-test@localhost',
      '-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${windows ? 'NUL' : '/dev/null'}`, ...args],
    { cwd: source, env, stdio: 'pipe', timeout: 15_000 });
    git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'source');
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { 'graph-bg': {
      baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, api: 'openai-completions', apiKey: 'loopback-only',
      models: [{ id: 'probe', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    } } }));
    await start();
    const config = { repository: source, model: modelId, thinkingLevel: 'off', maxParallel: 1,
      autoApprove: false, postTaskReview: false, plannerWriteTools: true };
    const graph = { edges: [], nodes: [{ id: 'worker', task: 'BG_WORKER', isolatedWorkspace: true }] };
    const created = await api('save_graph', { config, originalGoal: 'Graph background job hold', graph });
    const { runId } = created;
    const snapshot = () => api('snapshot', { runId, detail: 'metadata' });
    const execution = async () => (await snapshot()).executions.find(value => value.node === 'worker');
    await api('control', { action: 'approve', ...graphDraft(created) });

    // Wait until the foreground turn has settled (the model answered the launch
    // receipt), which means the background job is now pending.
    await waitForGraphTools({ t, until, snapshot, started: () => workerCalls > 0 },
      () => workerCalls >= 2, 'Background Bash job was not launched');
    const pending = await execution();
    assert.equal(pending?.status, 'running', 'the node must stay running while its background job is pending');

    // Give the backend ample time to (incorrectly) complete the node. It must not.
    await delay(2_000, undefined, { signal: signal() });
    assert.equal(workerCalls, 2, 'no wake turn may run before the job finishes');
    assert.equal((await execution())?.status, 'running', 'a pending background job must keep the node running');

    // Release the job; its result wakes the node, which then completes.
    await writeFile(finish, '');
    const done = await until(async () => {
      const value = await execution();
      assert.notEqual(value?.status, 'failed', `Node failed: ${JSON.stringify(value)}`);
      return value?.status === 'completed' && value;
    }, 'Node did not complete after the background job finished');
    assert.equal(workerCalls, 3, 'the job result must wake exactly one follow-up turn');
    assert.equal(done.status, 'completed');
  } catch (error) {
    const failure = providerError ?? error;
    throw new Error(`Graph background acceptance failed\n${failure.stack ?? failure}\n${diagnostics}`, { cause: failure });
  } finally {
    try { await stop(); } finally {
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

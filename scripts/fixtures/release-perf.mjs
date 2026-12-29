// Windows, like check-project-binding.mjs, but with the production ready/EOF
// protocol. Nothing here imports the working tree's browser contract.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

export const seed = {
  turns: 64, lines: 24, file: 'probe.txt', text: 'Synthetic write v1',
  goal: 'PERF-WRITE', model: 'loopback/probe', date: '2024-01-01T00:00:00Z',
};

export function answer(key) {
  const body = key.startsWith('LONG') ? Array.from({ length: seed.lines }, (_, i) =>
    `Row ${i}: deterministic local conversation, no dependencies or remote content. **Result**: ${i * i}.`
  ).join('\n\n') : '';
  return `BEGIN-${key}.\n\n${body}\n\nANSWER-${key}-END`.trim();
}

export async function fixture(root, runtime, dist) {
  const path = name => join(root, name);
  const source = path('source');
  const install = path('install');
  const home = path('home');
  const agent = path('agent');
  for (const dir of [source, install, join(home, '.pi', 'agent'), agent, path('temp'), path('local'), path('roaming')]) {
    await mkdir(dir, { recursive: true });
  }
  // Explicit mounts only; in particular never load an installation .env.
  for (const name of ['engine', 'scripts', 'pi', 'node_modules', 'backend/resources']) {
    if (name === 'backend/resources') await mkdir(join(install, 'backend'));
    await symlink(resolve(runtime, name), join(install, name), 'junction');
  }
  // Pi's resource generation reads the root manifest. Without it each
  // lookup invalidates prewarmed workers, even on a warm navigation.
  await cp(resolve(runtime, 'package.json'), join(install, 'package.json'));
  // The static server correctly refuses reparse points at its web root.
  await cp(resolve(dist), join(install, 'dist'), { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(systemroot|windir|comspec|path|pathext|systemdrive|programfiles(\(x86\))?|programdata|number_of_processors|processor_architecture)$/i.test(key)));
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: path('roaming'), LOCALAPPDATA: path('local'),
    TEMP: path('temp'), TMP: path('temp'), PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path('no-gitconfig'), GIT_TERMINAL_PROMPT: '0',
    PI_N_DATA_DIR: path('data'), PI_N_CACHE_DIR: path('cache'), PI_N_PORT: '0',
    PI_N_INSTALLATION_ROOT: install, PI_N_TRUSTED_NODE: process.execPath,
    PI_N_NATIVE_RUNTIME_PARENT: path('native'), PI_N_WORKSPACE_PARENT: path('workspaces'),
    PI_CODING_AGENT_DIR: agent, PI_N_GLOBAL_PI_AGENT_DIR: path('global-agent'), PI_N_ISOLATED_PI_MODELS: '0',
    NODE_AGENT_MODEL: seed.model, PLANNER_MODEL: seed.model, MERGER_MODEL: seed.model,
    NODE_AGENT_THINKING: 'off', PLANNER_THINKING: 'off', MERGER_THINKING: 'off',
  });
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=NUL', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Test', '-c', 'user.email=test@localhost', ...args],
    { cwd: source, encoding: 'utf8', env: { ...env, GIT_AUTHOR_DATE: seed.date, GIT_COMMITTER_DATE: seed.date } }).trim();
  git('init', '-q', '-b', 'main');
  await writeFile(join(source, 'base.txt'), 'Synthetic base');
  git('add', 'base.txt');
  git('commit', '-qm', 'base');
  const head = git('rev-parse', 'HEAD');
  const clean = () => {
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.equal(git('status', '--porcelain'), '');
  };
  return { env, source, clean, head, root };
}

// One OpenAI SSE reply per seeded turn. Direct writes must go through
// production Pi tools, never a file written by this HTTP handler.
export async function provider({ env }) {
  const calls = [];
  const server = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const part of req) raw += part;
      const { model, messages, tools } = JSON.parse(raw);
      assert.equal(model, 'probe');
      const last = messages.findLastIndex(m => m.role === 'user');
      const key = JSON.stringify(messages[last].content).match(/PERF-(LONG-\d+|SHORT|BASE|WRITE)/)?.[1];
      assert.ok(key, 'Unexpected model request');
      const tool = key === 'WRITE' && !messages.slice(last).some(m => m.role === 'tool');
      calls.push(tool ? 'tool' : key);
      const args = JSON.stringify({ path: seed.file, content: seed.text });
      const fn = tools?.some(t => t.function.name === 'write') ? { name: 'write', arguments: args }
        : { name: 'codemode', arguments: JSON.stringify({ code: `return await tools.write(${args})` }) };
      const delta = tool ? { tool_calls: [{ index: 0, id: 'probe-write', type: 'function', function: fn }] }
        : { content: answer(key) };
      const chunk = (delta, finish_reason) => 'data: ' + JSON.stringify({ id: 'perf', object: 'chat.completion.chunk',
        created: 1, model, choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(chunk({ role: 'assistant', ...delta }, null) + chunk({}, tool ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
    } catch (error) {
      calls.push(String(error));
      res.writeHead(400).end('Unexpected probe request');
    }
  });
  const models = port => JSON.stringify({ providers: { loopback: {
    baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture',
    models: [{ id: 'probe', reasoning: false, input: ['text'], contextWindow: 512000, maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  } } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    for (const dir of [env.PI_CODING_AGENT_DIR, join(env.HOME, '.pi', 'agent')]) {
      await writeFile(join(dir, 'models.json'), models(server.address().port));
    }
    return { server, calls };
  } catch (error) {
    server.close();
    throw error;
  }
}

export async function backend({ exe, media, env, source, onDiagnostic }, action) {
  const start = performance.now();
  const child = spawn(exe, ['--stdin-shutdown'], { env, cwd: source, windowsHide: true });
  const exited = once(child, 'exit');
  let diagnostics = '';
  child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-1500); });
  if (onDiagnostic) createInterface({ input: child.stderr }).on('line', onDiagnostic);
  const lines = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([once(lines, 'line', { signal: AbortSignal.timeout(20000) }),
      exited.then(() => { throw Error('Backend exited before ready'); })]);
    const ready = JSON.parse(line);
    assert.equal(ready.type, 'pi_n_ready');
    assert.equal(resolve(ready.dataDir), env.PI_N_DATA_DIR);
    const origin = 'http://127.0.0.1:' + ready.port;
    // Bind untimed seed writes to this installation, not the checkout used
    // to launch the probe. Timed writes still come from the actual bundle.
    let epoch;
    const api = async (name, body = {}, write = false) => {
      const headers = { 'Content-Type': media, 'X-Pi-N-Request-Id': randomUUID() };
      if (write) {
        if (!epoch) await api('operation_epoch');
        assert.ok(epoch, 'Missing backend epoch');
        headers['X-Pi-N-Operation'] = epoch + ':' + Date.now() + ':' + randomUUID();
      }
      const response = await fetch(origin + '/api/' + name, { method: 'POST',
        headers, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
      epoch = response.headers.get('X-Pi-N-Instance');
      const { result, error } = await response.json();
      assert.ok(response.ok && !error, name + ': ' + (error || response.status));
      return result;
    };
    return await action({ api, origin, start, pid: child.pid });
  } catch (error) {
    throw Error(error.message + '\n' + diagnostics, { cause: error });
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 10000);
      try { assert.deepEqual(await exited, [0, null], 'Unclean backend shutdown'); }
      finally { clearTimeout(timer); }
    }
  }
}

export async function completed(api, runId, count) {
  for (let i = 0; i < 600; i++) {
    const state = await api('snapshot', { runId });
    assert.equal(state.runId, runId);
    const execution = state.executions[count - 1];
    if (execution?.status === 'completed') {
      assert.equal(state.executions.length, count);
      return execution;
    }
    assert.notEqual(execution?.status, 'failed', execution?.error);
    await delay(50);
  }
  throw Error('Missing completed execution ' + count);
}

export async function history({ api }, { source, calls }) {
  const config = { repository: source, model: seed.model, thinkingLevel: 'off' };
  await api('save_config', { config: { ...config, maxParallel: 1,
    maxFeedback: 0, autoApprove: false, postTaskReview: false } }, true);
  async function run(key, count) {
    const { runId } = await api('start_direct', { goal: 'PERF-' + key, config }, true);
    let execution = await completed(api, runId, 1);
    const first = execution.id;
    for (let i = 2; i <= count; i++) {
      const { eventCursor: branchSequence } = await api('snapshot', { runId });
      await api('control', { action: 'intervene', runId, node: 'task', branchSequence, instruction: 'PERF-LONG-' + i, requestId: randomUUID() }, true);
      execution = await completed(api, runId, i);
    }
    return { runId, first, tail: execution.id, marker: 'ANSWER-' + calls.at(-1) + '-END' };
  }
  const long = await run('LONG-1', seed.turns);
  const short = await run('SHORT', 1);
  await run('BASE', 1); // neither timed target should be selected on initial boot
  assert.deepEqual(calls, [...Array.from({ length: seed.turns }, (_, i) => 'LONG-' + (i + 1)), 'SHORT', 'BASE']);
  return { long, short };
}

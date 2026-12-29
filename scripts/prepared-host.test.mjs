// Production Pi, isolated resources, loopback model only; no paid providers.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { chmod, mkdtemp, mkdir, writeFile, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { root } from './pi-baseline.mjs';
import { EXECUTION, HOST_BINDING } from '../engine/contracts/execution.generated.ts';

const delay = ms => new Promise(completed => setTimeout(completed, ms));
function host(role, cwd, env, nodeArgs = [], installation = root, contract = HOST_BINDING) {
  const child = spawn(process.execPath, [...nodeArgs, join(installation, 'engine/entrypoint.mjs'), '--pi-n-prewarm', role], {
    // A test run inside another Pi instance must use this build's binding.
    cwd, env: { ...env, PI_N_EXECUTION_CONTRACT: contract ?? undefined }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const events = [];
  let diagnostics = '';
  let spawnError;
  child.on('error', error => { spawnError = error; });
  child.stdin.on('error', () => {});
  child.stderr.on('data', bytes => { diagnostics += bytes; });
  createInterface({ input: child.stdout }).on('line', line => {
    try { events.push(JSON.parse(line)); } catch { diagnostics += line; }
  });
  const wait = async (predicate, label = role, timeout = 30_000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (spawnError) throw spawnError;
      const value = predicate();
      if (value) return value;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${label} exited: ${diagnostics}`);
      await delay(10);
    }
    throw new Error(`${label} timed out after ${timeout} ms: ${diagnostics}`);
  };
  const request = async (message, timeout) => {
    const id = randomUUID();
    child.stdin.write(`${JSON.stringify({ ...message, id })}\n`);
    return wait(() => events.find(event => event.id === id && event.type === 'response'), message.type, timeout);
  };
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      if (process.platform === 'win32') {
        try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      } else child.kill('SIGTERM');
      await closed;
    }
  };
  return { child, events, request, wait, stop, get diagnostics() { return diagnostics; } };
}

for (const binding of [undefined, 'wrong']) test(`execution binding mismatch stops a spare before preparation or session creation (${binding})`, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-n-contract-'));
  const value = host('node', cwd, { ...process.env, PI_N_MODE: 'node', PI_OFFLINE: '1',
    PI_CODING_AGENT_DIR: join(cwd, 'agent') }, [], root, binding ?? null);
  t.after(async () => { await value.stop(); await rm(cwd, { recursive: true, force: true }); });
  await assert.rejects(value.request({ type: 'pi_n_prepare', role: 'node' }), /Unsupported Piⁿ execution contract/);
  assert.deepEqual(value.events, []);
  await assert.rejects(readFile(join(cwd, 'agent', 'sessions')), { code: 'ENOENT' });
});

// Cold verification and compile-cache seeding can take longer on hosted Windows.
const cachePrimingTimeout = process.platform === 'win32' ? 90_000 : 30_000;
test('runtime cache priming creates no session and a new private temp can consume read-only seeds', { timeout: cachePrimingTimeout + 45_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pi-n-cache-seed-'));
  const source = join(directory, 'source');
  const cache = join(directory, 'runtime-cache');
  const agent = join(directory, 'agent');
  const temp = join(directory, 'private-temp');
  for (const path of [source, agent, temp]) await mkdir(path);
  const env = { ...process.env, HOME: directory, USERPROFILE: directory, PI_CODING_AGENT_DIR: agent,
    PI_N_ISOLATED_PI_MODELS: '1', PI_OFFLINE: '1', PI_N_BASELINE_CONTEXT: `seed:${randomUUID()}`,
    PI_N_RUNTIME_CACHE_DIR: cache, PI_N_EXECUTION_CONTRACT: HOST_BINDING };
  delete env.PI_N_VERIFIED_BASELINE;
  const entries = [];
  let value;
  try {
    execFileSync(process.execPath, [join(root, 'engine/entrypoint.mjs'), '--pi-n-prepare-runtime-cache'], {
      cwd: source, env, timeout: cachePrimingTimeout, stdio: 'pipe',
    });
    assert.deepEqual(await readdir(source), [], 'priming must not write to the project');
    assert.ok((await readdir(join(cache, 'baseline'))).some(name => name.endsWith('.json')));
    assert.ok((await readdir(join(cache, 'compile'), { recursive: true })).length > 1);
    assert.ok(!(await readdir(agent)).includes('sessions'), 'priming must not create a Pi session');
    const protect = async path => {
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const child = join(path, entry.name);
        if (entry.isDirectory()) await protect(child);
        else { entries.push([child, 0o644]); await chmod(child, 0o444); }
      }
      entries.push([path, 0o755]);
      await chmod(path, 0o555);
    };
    if (process.platform !== 'win32') await protect(cache);
    value = host('planner', source, { ...env, TMPDIR: temp, TMP: temp, TEMP: temp,
      PI_N_TRUSTED_GIT: join(directory, 'missing-git') });
    assert.equal((await value.request({ type: 'pi_n_prepare', role: 'planner' })).success, true);
    assert.deepEqual(await readdir(temp), [], 'read-only seeds must avoid per-session baseline/compile caches');
  } finally {
    await value?.stop();
    for (const [path, mode] of entries.reverse()) await chmod(path, mode);
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
});

test('relocated extension manifest: cold and prepared /probe use only the pinned package and live opt-in', { timeout: 180000 }, async t => {
  const { stageDesktopEngine, stageLeanPiRuntime } = await import('./desktop-stage.mjs');
  // The extension host resolves its installation through Node's real module path.
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pi-n-probe-')));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const installation = join(base, '离线 # %');
  const cwd = join(base, 'project');
  const agent = join(base, 'agent');
  const log = join(base, 'effects');
  const json = async path => JSON.parse(await readFile(path, 'utf8'));
  const save = (path, value) => writeFile(path, JSON.stringify(value));
  for (const path of [cwd, agent, join(base, 'global')]) await mkdir(path);
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: base, USERPROFILE: base,
    TMPDIR: base, TMP: base, TEMP: base, PI_N_DATA_DIR: join(base, 'data'), PI_N_NATIVE_RUNTIME_PARENT: base,
    PI_CODING_AGENT_DIR: agent, PI_N_GLOBAL_PI_AGENT_DIR: join(base, 'global'), PI_N_ISOLATED_PI_MODELS: '1',
    PI_N_ISOLATED_PI_SEARCH: '1', PI_N_MODE: 'node', PI_OFFLINE: '1', PI_N_BASELINE_CONTEXT: randomUUID() };
  await save(join(agent, 'models.json'), { providers: { fixture: {
    baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'offline' }],
  } } });
  stageLeanPiRuntime({ destinationPiDir: join(installation, 'pi'), target: process });
  stageDesktopEngine(root, installation);
  const file = join(installation, 'engine/contracts/bundled-extensions.json');
  const manifest = await json(file);
  const name = 'pi-n-fixture-probe', id = 'npm:' + name, entry = 'lib/command.ts';
  assert.ok(!Object.values(manifest.extensions).some(item => item.commands.includes('probe')));
  manifest.extensions.probe = { id, name, entry, defaultEnabled: false, roles: ['direct'], commands: ['probe'] };
  await save(file, manifest);
  const pkg = join(installation, 'node_modules', name);
  await mkdir(join(pkg, 'lib'), { recursive: true });
  const release = async version => {
    await save(join(pkg, 'package.json'), { name, version });
    const project = await json(join(installation, 'package.json'));
    const lock = await json(join(installation, 'package-lock.json'));
    project.dependencies[name] = lock.packages[''].dependencies[name] = version;
    lock.packages['node_modules/' + name] = { version };
    await save(join(installation, 'package.json'), project);
    await save(join(installation, 'package-lock.json'), lock);
  };
  await release('1.0.0');
  await writeFile(log, '');
  await writeFile(join(pkg, entry), `
    import { appendFileSync } from 'node:fs';
    const emit = value => appendFileSync(${JSON.stringify(log)}, value);
    emit('I');
    export default pi => {
      emit('R');
      pi.registerCommand('probe', { handler: async () => emit('C') });
    };
  `);
  const effects = () => readFile(log, 'utf8');
  const run = (args, options = {}) => execFileSync(process.execPath, args,
    { env, cwd, encoding: 'utf8', timeout: 60000, ...options }).trim();
  const prepare = join(installation, 'scripts/prepare-native-runtime.mjs');
  const runtime = run([prepare]);
  const key = (...args) => run([prepare, '--cache-key', ...args]);
  const first = key();
  assert.equal(key(runtime), first);
  assert.equal(run([join(runtime, 'engine/entrypoint.mjs'), '--version']), '1.12.0');
  const catalog = (enabled, dir = installation) => {
    const body = enabled === undefined ? { operation: 'catalog' } : { operation: 'set_enabled', id, enabled };
    const { result } = JSON.parse(run([join(dir, 'engine/extensions-host.ts')], { input: JSON.stringify({ version: 1, ...body }) }));
    const rows = result.extensions.filter(item => item.id === id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].path, join(dir, 'node_modules', name, entry));
    return rows[0].enabled;
  };
  const advertised = () => JSON.parse(run(['--input-type=module', '-e', `
    import { verifyRuntimeBaseline } from './scripts/pi-baseline.mjs';
    verifyRuntimeBaseline();
    const { discover } = await import('./engine/headless/catalog.mjs');
    console.log(JSON.stringify((await discover(${JSON.stringify(cwd)}, false)).commands));
  `], { cwd: installation })).filter(item => item.name === 'probe').length;
  const cold = (dir = runtime, role = 'node') => {
    const output = run([join(dir, 'engine/extension-command-worker.ts')], {
      env: { ...env, PI_N_MODE: role, PI_N_COMMAND_PROJECT: '1' },
      input: '{"type":"prompt","id":"probe","message":"/probe"}\n',
    });
    return JSON.parse(output.split('\n').find(line => line.includes('"id":"probe"')));
  };
  const warm = async enabled => {
    const before = await effects();
    const value = host('direct', cwd, env, [], runtime);
    try {
      assert.equal((await value.request({ type: 'pi_n_prepare', role: 'direct' })).success, true);
      assert.equal(catalog(enabled), enabled, 'switch after prewarm');
      assert.equal(advertised(), Number(enabled));
      assert.equal(await effects(), before, 'neither discovery nor prewarm may evaluate the probe');
      const bound = await value.request({ type: 'pi_n_bind', role: 'node', cwd,
        args: ['--mode', 'rpc', '--no-approve', '--no-tools', '--no-context-files', '--session-dir', join(base, randomUUID()),
          '--extension', join(runtime, 'node_modules', name, entry)],
        environment: { PI_N_EXECUTION_CONTRACT: HOST_BINDING, PI_N_AGENT_KIND: 'serial', PI_N_MODE: 'node', PI_N_EXECUTION_KIND: 'source',
          PI_N_SOURCE_ALIAS: cwd, PI_N_WORKSPACE_ROOT: cwd, PI_N_ORIGINAL_ROOT: cwd } });
      assert.equal(bound.success, true, bound.error);
      const reply = await value.request({ type: 'get_commands' });
      assert.equal(reply.data.commands.filter(item => item.name === 'probe').length, Number(enabled));
      if (enabled) {
        const result = await value.request({ type: 'prompt', message: '/probe' });
        assert.equal(result.data.disposition, 'handled');
      }
      const closed = once(value.child, 'close');
      value.child.stdin.end();
      assert.equal((await closed)[0], 0, value.diagnostics);
    } finally { await value.stop(); }
  };

  assert.equal(catalog(), false);
  assert.equal(advertised(), 0);
  assert.match(cold().error, /Only registered extension commands/);
  assert.equal(await effects(), '');
  await warm(true);
  assert.equal(await effects(), 'IRC');
  assert.match(cold(runtime, 'planner').error, /Only registered extension commands/, 'Direct only');
  assert.equal(cold().success, true);
  assert.equal(await effects(), 'IRCIRC');
  await warm(false);
  assert.equal(await effects(), 'IRCIRC');
  assert.equal(key(), first, 'switches do not churn shared code caches');
  await release('1.0.1');
  const upgraded = key();
  assert.notEqual(upgraded, first);
  manifest.extensions.probe.defaultEnabled = true;
  await save(file, manifest);
  const changed = key();
  assert.notEqual(changed, upgraded);
  assert.notEqual(changed, key(runtime), 'old private runtime must miss admission');
  assert.equal(catalog(), false, 'explicit opt-out survives new default and package version');
  assert.match(cold(installation).error, /Only registered extension commands/);
  assert.equal(advertised(), 0);
  assert.equal(await effects(), 'IRCIRC');
  t.diagnostic(`/probe effects=IRCIRC (import/register/call), cache keys=${[first, upgraded, changed].map(k => k.slice(0, 12))}`);
});

async function homeGrantFixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pi-n-home-grants-')));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  const project = join(directory, 'project'), agent = join(directory, 'agent');
  const marker = join(directory, 'started');
  await mkdir(project);
  await mkdir(join(agent, 'extensions'), { recursive: true });
  await writeFile(join(agent, 'extensions/test.ts'), `import { writeFileSync } from 'node:fs';
    export default function() { writeFileSync(${JSON.stringify(marker)}, 'started'); }`);
  const env = { ...process.env, HOME: directory, USERPROFILE: directory, PI_OFFLINE: '1',
    PI_CODING_AGENT_DIR: agent, PI_N_GLOBAL_PI_AGENT_DIR: join(directory, 'global'),
    PI_N_ISOLATED_PI_MODELS: '1', PI_N_BASELINE_CONTEXT: 'test:' + randomUUID(), PI_N_RUNTIME_CACHE_DIR: undefined };
  return { directory, project, marker, env };
}

test('prepared Home rejects a foreign role or private runtime at bootstrap', { timeout: 100000 }, async t => {
  const { directory, project, marker, env } = await homeGrantFixture(t);
  for (const [role, requested, cache] of [
    ['node', 'node'], ['planner', 'direct'], ['planner', 'planner', join(directory, 'private-cache')],
  ]) {
    const worker = host(role, project, { ...env, PI_N_RUNTIME_CACHE_DIR: cache });
    try {
      const reply = await worker.request({ type: EXECUTION.opening.bootstrap, role: requested });
      assert.equal(reply.success, false, JSON.stringify(reply));
      assert.match(reply.error, /Invalid Home bootstrap/);
      await assert.rejects(readFile(marker), { code: 'ENOENT' });
    } finally { await worker.stop(); }
  }
});

test('prepared Home rejects foreign roles, projects and task grants before extension startup', { timeout: 120000 }, async t => {
  const { directory, project, marker, env } = await homeGrantFixture(t);
  const base = ['--mode', 'rpc', '--no-session', '--session-id', randomUUID(), '--no-prompt-templates',
    '--no-themes', '--offline', '--session-dir', join(directory, 'sessions')];
  for (const [role, change] of [
    ['node', { role: 'direct' }],
    ['direct', { args: [...base, '--approve', '--extension', 'unexpected'] }],
    ['direct', { environment: { PI_N_ACTIVE_RUN_ID: randomUUID() } }],
    ['planner', { cwd: directory }],
    ['planner', { args: [...base, '--approve', '--no-context-files'] }],
  ]) {
    const worker = host(role, project, env);
    try {
      // Exercise the same grant validation for early and fully warmed bindings.
      const type = change.environment || change.cwd ? EXECUTION.opening.bootstrap : 'pi_n_prepare';
      assert.equal((await worker.request({ type, role })).success, true);
      const args = role === 'planner' ? [...base, '--no-approve', '--no-context-files'] : [...base, '--approve'];
      const reply = await worker.request({ type: EXECUTION.opening.bindHome, role, cwd: project,
        caseInsensitive: process.platform === 'win32', args, ...change });
      assert.equal(reply.success, false, JSON.stringify(reply));
      assert.match(reply.error, /prepared Home/);
      await assert.rejects(readFile(marker), { code: 'ENOENT' });
    } finally { await worker.stop(); }
  }
});

test('an early Home imports only its chosen transport before any turn', { timeout: 60000 }, async t => {
  const { directory, project, env } = await homeGrantFixture(t);
  const imports = join(directory, 'imports.txt');
  await writeFile(join(env.PI_CODING_AGENT_DIR, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'unused', models: [{ id: 'first' }],
  } } }));
  const observe = `data:text/javascript,${encodeURIComponent(`
    import { registerHooks } from 'node:module';
    import { appendFileSync } from 'node:fs';
    registerHooks({ load(url, ctx, next) {
      const result = next(url, ctx);
      if (url.includes('/ai/src/api/') && ['openai-completions.ts', 'openai-responses.ts',
        'openai-codex-responses.ts', 'anthropic-messages.ts'].includes(url.split('/').at(-1))) {
        appendFileSync(${JSON.stringify(imports)}, url.split('/').at(-1) + '\\n');
      }
      return result;
    }});
  `)}`;
  const worker = host('direct', project, env, ['--import', observe]);
  try {
    assert.equal((await worker.request({ type: EXECUTION.opening.bootstrap, role: 'direct' })).success, true);
    await assert.rejects(readFile(imports), { code: 'ENOENT' });
    const id = randomUUID();
    const args = ['--mode', 'rpc', '--no-session', '--session-id', id, '--no-prompt-templates',
      '--no-themes', '--offline', '--session-dir', join(directory, 'sessions'), '--approve', '--model', 'fixture/first'];
    const bind = await worker.request({ type: EXECUTION.opening.bindHome, role: 'direct', cwd: project,
      caseInsensitive: process.platform === 'win32', args });
    assert.equal(bind.success, true, bind.error);
    const state = await worker.request({ type: 'get_state' });
    assert.equal(state.data.model.id, 'first');
    await t.waitFor(async () => assert.equal((await readFile(imports, 'utf8')).trim(), 'openai-completions.ts'),
      { timeout: 10000 });
    assert.ok(!worker.events.some(event => event.type === 'agent_start'));
  } finally { await worker.stop(); }
});

test('Direct prepares transport code before binding without requiring a model or running extensions', { timeout: 45000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pi-n-direct-imports-'));
  const neutral = join(directory, 'neutral');
  const agent = join(directory, 'agent');
  const imports = join(directory, 'imports.txt');
  const observe = `data:text/javascript,${encodeURIComponent(`
    import { registerHooks } from 'node:module';
    import { appendFileSync } from 'node:fs';
    registerHooks({ load(url, context, next) {
      if (url.endsWith('/ai/src/api/openai-responses.ts')) {
        appendFileSync(${JSON.stringify(imports)}, 'responses\\n');
        throw new Error('Optional transport unavailable');
      }
      const result = next(url, context);
      if (url.endsWith('/ai/src/api/openai-completions.ts')) appendFileSync(${JSON.stringify(imports)}, 'completions\\n');
      return result;
    }});
  `)}`;
  let value;
  try {
    await mkdir(neutral);
    await mkdir(join(agent, 'extensions'), { recursive: true });
    await writeFile(join(agent, 'extensions/probe.ts'), `export default () => process.exit(42);`);
    value = host('direct', neutral, { ...process.env, HOME: directory, USERPROFILE: directory,
      PI_CODING_AGENT_DIR: agent, PI_N_ISOLATED_PI_MODELS: '1', PI_OFFLINE: '1',
      PI_N_RUNTIME_CACHE_DIR: undefined }, ['--import', observe]);
    const boot = await value.request({ type: EXECUTION.opening.bootstrap, role: 'direct' });
    assert.equal(boot.success, true);
    await assert.rejects(readFile(imports), { code: 'ENOENT' }, 'bootstrap must not import optional transports');
    const prepared = await value.request({ type: 'pi_n_prepare', role: 'direct' });
    assert.equal(prepared.success, true, value.diagnostics);
    assert.deepEqual((await readFile(imports, 'utf8')).trim().split('\n').sort(), ['completions', 'responses']);
    assert.deepEqual(await readdir(neutral), []);
    assert.ok(!(await readdir(agent)).includes('sessions'));
  } finally {
    await value?.stop();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
});

test('prepared host loads the latest Pi overlay from the task binding', { timeout: cachePrimingTimeout + 15_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pi-n-prepared-overlay-'));
  const source = join(directory, 'source');
  const agent = join(directory, 'agent');
  const upstream = join(directory, 'upstream-models.json');
  const sessions = join(directory, 'sessions');
  for (const path of [source, agent, sessions]) await mkdir(path);
  await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: {} }));
  const cache = join(directory, 'runtime-cache');
  const env = { ...process.env, HOME: directory, USERPROFILE: directory, PI_CODING_AGENT_DIR: agent,
    PI_N_RUNTIME_CACHE_DIR: cache,
    PI_N_ISOLATED_PI_MODELS: '0', PI_OFFLINE: '1' };
  delete env.PI_N_UPSTREAM_PI_MODELS;
  const value = host('planner', source, env);
  try {
    // This host must populate and flush an empty compile cache before replying.
    const prepared = await value.request({ type: 'pi_n_prepare', role: 'planner' }, cachePrimingTimeout);
    assert.equal(prepared.success, true, prepared.error);
    const compiled = await readdir(join(cache, 'compile'), { recursive: true });
    assert.ok(compiled.some(name => /(?:^|[/\\])[0-9a-f]{8,}$/i.test(name)), 'ready must publish compiled code while the prepared host is still alive');
    // This file and its binding only appear after the process is prepared.
    await writeFile(upstream, JSON.stringify({ providers: { 'prepared-overlay': {
      baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'latest' }],
    } } }));
    const reply = await value.request({ type: 'pi_n_bind', role: 'planner', cwd: source,
      args: ['--mode', 'rpc', '--no-tools', '--no-extensions', '--no-skills', '--no-approve',
        '--model', 'prepared-overlay/latest', '--session-dir', sessions],
      environment: { PI_N_EXECUTION_CONTRACT: HOST_BINDING, PI_N_MODE: 'planner', PI_N_EXECUTION_KIND: 'source', PI_N_SOURCE_ALIAS: source,
        PI_N_WORKSPACE_ROOT: source, PI_N_ORIGINAL_ROOT: source, PI_CODING_AGENT_DIR: agent,
        PI_N_BASELINE_CONTEXT: 'prepared-test-context', PI_N_VERIFIED_BASELINE: null,
        PI_N_UPSTREAM_PI_MODELS: upstream } });
    assert.equal(reply.success, true, reply.error);
    const state = await value.request({ type: 'get_state' });
    assert.equal(state.success, true, value.diagnostics);
    assert.equal(state.data.model.id, 'latest');
    // Exercise the installed clear_queue binding through production Pi RPC,
    // without starting a model call. One-at-a-time mode must still recall all.
    for (const message of ['same queued text', 'same queued text']) {
      assert.equal((await value.request({ type: 'steer', message })).success, true);
    }
    assert.equal((await value.request({ type: 'follow_up', message: 'later' })).success, true);
    const cleared = await value.request({ type: 'clear_queue' });
    assert.equal(cleared.success, true, cleared.error);
    assert.deepEqual(cleared.data, { steering: ['same queued text', 'same queued text'], followUp: ['later'],
      messages: ['same queued text', 'same queued text', 'later'].map(text => ({ text, images: [] })) });
    assert.deepEqual((await value.request({ type: 'clear_queue' })).data, { steering: [], followUp: [], messages: [] });
    const closed = once(value.child, 'close');
    value.child.stdin.end();
    assert.equal((await closed)[0], 0, value.diagnostics);
  } finally {
    await value.stop();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
});

test('prepared queue identities survive async input rewriting without recalling read turns', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pi-n-queue-identity-'));
  const source = join(directory, 'source');
  const agent = join(directory, 'agent');
  const sessions = join(directory, 'sessions');
  const extension = join(directory, 'rewrite.ts');
  const settleGate = join(directory, 'release-settle');
  const inputGate = join(directory, 'release-input');
  const frame = (text, requestId) =>
    '\0pi-n-v1:' + JSON.stringify({ kind: 'queue', text, requestId, planner: false, literal: false });
  const extensionInput = frame(`extension injected\n\n<pi-n-node-steer-id>${randomUUID()}</pi-n-node-steer-id>`, randomUUID());
  let release, releaseNext;
  const hold = new Promise(resolve => { release = resolve; });
  const nextHold = new Promise(resolve => { releaseNext = resolve; });
  let requestBody, modelCalls = 0;
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    requestBody = JSON.parse(raw);
    await (++modelCalls === 1 ? hold : nextHold);
    if (response.destroyed) return;
    const chunk = (delta, finish_reason) => ({ id: 'queue-test', object: 'chat.completion.chunk', created: 1,
      model: 'test', choices: [{ index: 0, delta, finish_reason }] });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify(chunk({ role: 'assistant', content: 'finished' }, null))}\n\ndata: ${JSON.stringify(chunk({}, 'stop'))}\n\ndata: [DONE]\n\n`);
  });
  let value;
  try {
    for (const path of [source, agent, sessions]) await mkdir(path);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { 'queue-test': {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'local-only',
      models: [{ id: 'test', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    } } }));
    await writeFile(extension, `import { existsSync } from 'node:fs';
    export default function(pi) {
      let settling = true;
      pi.on('agent_settled', async (_event, ctx) => {
        if (!settling) return;
        settling = false;
        ctx.ui.notify('settlement held', 'info');
        while (!existsSync(${JSON.stringify(settleGate)})) await new Promise(resolve => setTimeout(resolve, 10));
      });
      pi.registerCommand('queue-noop', { description: 'No-op', handler: async (args, ctx) => {
        if (args) ctx.ui.notify('command args:' + args, 'info');
      } });
      pi.on('input', async (event, ctx) => {
        if (event.text.startsWith('deferred queued')) {
          ctx.ui.notify('deferred input:' + event.text, 'info');
          while (!existsSync(${JSON.stringify(inputGate)})) await new Promise(resolve => setTimeout(resolve, 10));
          return { action: 'transform', text: 'read first' };
        }
        if (event.text === 'first queued') {
          pi.sendUserMessage(${JSON.stringify(extensionInput)}, { deliverAs: 'steer' });
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        if (event.text.endsWith('queued')) return { action: 'transform', text: 'read first' };
        return { action: 'continue' };
      });
    }`);
    const env = { ...process.env, HOME: directory, USERPROFILE: directory, PI_CODING_AGENT_DIR: agent,
      PI_N_ISOLATED_PI_MODELS: '1', PI_OFFLINE: '1' };
    value = host('node', source, env);
    assert.equal((await value.request({ type: 'pi_n_prepare', role: 'node' })).success, true);
    const bound = await value.request({ type: 'pi_n_bind', role: 'node', cwd: source,
      args: ['--mode', 'rpc', '--no-tools', '--no-extensions', '--no-skills', '--no-approve', '--extension', extension,
        '--model', 'queue-test/test', '--session-dir', sessions],
      environment: { PI_N_EXECUTION_CONTRACT: HOST_BINDING, PI_N_MODE: 'node', PI_N_AGENT_KIND: 'serial', PI_N_EXECUTION_KIND: 'source', PI_N_SOURCE_ALIAS: source,
        PI_N_WORKSPACE_ROOT: source, PI_N_ORIGINAL_ROOT: source, PI_CODING_AGENT_DIR: agent,
        PI_N_PREVIOUS_AGENT_ENVIRONMENT_HINTS: 'python3=/usr/bin/python3' } });
    assert.equal(bound.success, true, bound.error);
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const marked = (text, id) => `${text}\n\n<pi-n-node-steer-id>${id}</pi-n-node-steer-id>`;
    const submit = (text, requestId) => value.request({ type: 'prompt', streamingBehavior: 'steer', message: frame(text, requestId) });
    const first = await submit('read first', ids[0]);
    assert.equal(first.data.disposition, 'started');
    await value.wait(() => requestBody, 'model began reading the first turn');
    const replies = await Promise.all([1, 2].map(index =>
      submit(index === 1 ? 'first queued' : 'second queued', ids[index])));
    for (const reply of replies) assert.equal(reply.data.disposition, 'queued', reply.error);
    const args = marked('inspect', randomUUID());
    const noop = await value.request({ type: 'prompt', message: '/queue-noop ' + args, streamingBehavior: 'steer' });
    assert.ok(value.events.some(event => event.type === 'extension_ui_request' && event.message === 'command args:' + args));
    assert.equal(noop.data.disposition, 'handled');
    const tagged = await submit('/queue-noop', randomUUID());
    assert.equal(tagged.data.disposition, 'handled', 'identity must not break slash-command dispatch');
    const cleared = await value.request({ type: 'clear_queue' });
    assert.equal(cleared.success, true, cleared.error);
    const owned = cleared.data.messages.filter(message => message.requestId);
    assert.deepEqual(owned, [ids[1], ids[2]].map(requestId => ({ requestId, text: 'read first', images: [] })),
      'a delayed input hook must preserve submission order and identity even after rewriting to identical text');
    assert.deepEqual(cleared.data.messages.filter(message => !message.requestId), [{ text: extensionInput, images: [] }],
      'nested extension input must not inherit an ID or interpret literal marker-shaped content');
    assert.ok(ids.every(id => !JSON.stringify(requestBody).includes(id)), 'private identity never enters model context');
    assert.deepEqual((await value.request({ type: 'clear_queue' })).data.messages, []);
    // Both inputs become "read first". Only an actual removal may return
    // handled. Inspect B by draining it explicitly, never by retrying a batch.
    for (const selected of [true, false]) {
      const a = randomUUID(), b = randomUUID();
      const withdraw = () => value.request({ type: 'prompt',
        message: '\0pi-n-v1:' + JSON.stringify({ kind: 'withdraw', requestId: a }) });
      assert.equal((await submit('A queued', a)).data.disposition, 'queued');
      const removed = await (selected ? withdraw() : value.request({ type: 'clear_queue' }));
      assert.equal(removed.success, true, removed.error);
      assert.equal(removed.command, selected ? 'prompt' : 'clear_queue');
      if (selected) assert.equal(removed.data.disposition, 'handled');
      else assert.deepEqual(removed.data.messages, [{ requestId: a, text: 'read first', images: [] }]);
      assert.equal((await submit('B queued', b)).data.disposition, 'queued');
      const stale = await withdraw();
      assert.equal(stale.success, false);
      assert.match(stale.error, /no longer queued/);
      const remaining = await value.request({ type: 'clear_queue' });
      assert.deepEqual(remaining.data.messages, [{ requestId: b, text: 'read first', images: [] }]);
      t.diagnostic(JSON.stringify({ selected, a, b, command: removed.command, proof: removed.data,
        stale: stale.error, remaining: remaining.data.messages }));
    }
    release();
    await value.wait(() => value.events.find(event => event.type === 'extension_ui_request' && event.message === 'settlement held'));
    const deferredId = randomUUID();
    const literal = marked('deferred queued', randomUUID()); // literal user text, not this send's envelope
    const deferredReply = submit(literal, deferredId)
      .catch(error => ({ success: false, error: String(error) }));
    await value.request({ type: 'get_state' }); // ordered after Pi has deferred the prompt
    await writeFile(settleGate, 'release');
    const observedInput = await value.wait(() => value.events.find(event => event.type === 'extension_ui_request' && event.message?.startsWith('deferred input:')));
    assert.equal(observedInput.message, `deferred input:${literal}`, 'deferred dispatch must not strip a second envelope from literal user text');
    // No queue lane: the exact same bytes are ordinary user text.
    const ordinary = marked('next active turn', randomUUID());
    assert.equal((await value.request({ type: 'prompt', message: ordinary })).success, true);
    await value.wait(() => modelCalls === 2);
    assert.ok(JSON.stringify(requestBody).includes(JSON.stringify(ordinary)), 'the model sees the complete ordinary input');
    await writeFile(inputGate, 'release');
    const deferredResult = await deferredReply;
    assert.equal(deferredResult.data?.disposition, 'queued', deferredResult.error);
    assert.deepEqual((await value.request({ type: 'clear_queue' })).data.messages,
      [{ requestId: deferredId, text: 'read first', images: [] }], 'deferred input keeps its original identity after another turn starts');
    releaseNext();
    await value.wait(() => value.events.filter(event => event.type === 'agent_settled').length === 2, 'both read turns completed');
    const users = value.events.filter(event => event.type === 'message_start' && event.message?.role === 'user');
    assert.equal(users[0].piNRequestId, ids[0], 'an idle mailbox delivery still owns its ID');
    assert.ok(!('piNRequestId' in users[1]), 'ordinary input cannot claim the quoted ID');
    assert.deepEqual(users.map(event => event.message.content[0].text), ['read first', ordinary],
      'read turns stay; recalled turns never enter the transcript');
  } finally {
    // Pi waits for hooks on SIGTERM. An early assertion must not leave the
    // extension waiting forever and hide the failure behind a test timeout.
    await Promise.allSettled([settleGate, inputGate].map(path => writeFile(path, 'release')));
    release();
    releaseNext();
    await value?.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
});

test('prepared Planner and Node roles bind real isolated sessions; paths, extensions, tools and RPC bytes are task-scoped', { timeout: 180000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pi-n-prepared-host-'));
  const children = [];
  const requests = [];
  const errors = [];
  const server = createServer(async (request, response) => {
    try {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const value = JSON.parse(raw);
      requests.push(value);
      const toolResults = value.messages.filter(message => message.role === 'tool');
      const editGraph = value.model === 'planner' && toolResults.length < 2;
      const edits = toolResults.length === 0 ? [{ name: 'edit_graph', args: { nodes: [{ id: 'published', delete: true }] } }] : [
        { name: 'read_graph', args: {} },
        { name: 'edit_graph', args: { nodes: [{ id: 'A', task: 'Return completed', isolatedWorkspace: true }] } },
        { name: 'edit_graph', args: { nodes: [{ id: 'missing', task: {} }] } },
        { name: 'edit_graph', args: { edges: [{ from: 'A', to: 'missing' }] } },
        { name: 'edit_graph', args: { nodes: [{ id: 'B', task: 'Check completed work', isolatedWorkspace: false }], edges: [{ from: 'A', to: 'B' }] } },
        { name: 'edit_graph', args: { edges: [{ from: 'A', to: 'B' }] } },
        { name: 'read_graph', args: {} },
        { name: 'read_graph', args: { node_id: 'B' } },
      ];
      const delta = editGraph ? { role: 'assistant', tool_calls: edits.map((edit, index) => ({ index,
        id: `edit-${toolResults.length}-${index}`, type: 'function',
        function: { name: edit.name, arguments: JSON.stringify(edit.args) } })) }
        : { role: 'assistant', content: `completed-${value.model}` };
      const chunk = (delta, finish_reason) => ({ id: 'prepared-test', object: 'chat.completion.chunk', created: 1,
        model: value.model, choices: [{ index: 0, delta, finish_reason }] });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify(chunk(delta, null))}\n\ndata: ${JSON.stringify(chunk({}, editGraph ? 'tool_calls' : 'stop'))}\n\ndata: [DONE]\n\n`);
    } catch (error) { errors.push(error); response.writeHead(500); response.end(String(error)); }
  });
  try {
    const source = join(directory, 'source spaces # 中文');
    const other = join(directory, 'other');
    const agent = join(directory, 'agent');
    const global = join(directory, 'global');
    const marker = join(directory, 'loaded.jsonl');
    const bashSources = join(directory, 'bash-sources.jsonl');
    for (const path of [source, other, agent, join(global, 'extensions')]) await mkdir(path, { recursive: true });
    const probePath = join(global, 'extensions/probe.ts');
    // The timeout plugin binds during session_start, after external extensions.
    // Inspect the final tool selection once per prompt, before the first model request.
    await writeFile(probePath, `import { appendFileSync } from 'node:fs';
export default function(pi) {
  const env = process.env;
  const identity = { role: env.PI_N_MODE, agentKind: env.PI_N_AGENT_KIND };
  appendFileSync(${JSON.stringify(marker)}, JSON.stringify({
    ...identity, run: env.PI_N_ACTIVE_RUN_ID, execution: env.PI_N_NODE_EXECUTION_ID,
    nodeName: env.PI_N_NODE_NAME, graph: env.PI_N_GRAPH_PATH, continuation: env.PI_N_CONTINUE_INTERRUPTED,
    commandProject: env.PI_N_COMMAND_PROJECT, commandRun: env.PI_N_COMMAND_RUN_ID, timeoutRun: env.PI_N_TIMEOUT_RUN_ID,
    feedback: env.PI_N_FEEDBACK_SOURCE, unremovableNodes: env.PI_N_UNREMOVABLE_NODES,
  }) + '\\n');
  pi.on('agent_start', () => appendFileSync(${JSON.stringify(bashSources)}, JSON.stringify({
    ...identity, bash: pi.getAllTools().find(tool => tool.name === 'bash')?.sourceInfo,
  }) + '\\n'));
}`);
    const { pathKey } = await import('../engine/path-identity.mjs');
    await writeFile(join(agent, 'extensions.json'), JSON.stringify({ overrides: { [pathKey(probePath)]: true } }));
    await new Promise(completed => server.listen(0, '127.0.0.1', completed));
    const model = id => ({ id, reasoning: false, input: ['text', 'image'], contextWindow: 128000, maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { 'prepared-test': {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'loopback-only',
      models: ['planner', 'node'].map(model),
    } } }));
    const env = { ...process.env, PI_CODING_AGENT_DIR: agent, PI_N_GLOBAL_PI_AGENT_DIR: global,
      PI_TIMEOUT_SETTINGS: join(agent, 'pi-timeout.json'),
      PI_N_ISOLATED_PI_MODELS: '1', PI_OFFLINE: '1', PI_N_ACTIVE_RUN_ID: 'outer-must-not-leak',
      PI_N_AGENT_KIND: 'outer-agent-kind-must-not-leak',
      PI_N_COMMAND_PROJECT: '1', PI_N_COMMAND_RUN_ID: 'outer-command', PI_N_TIMEOUT_RUN_ID: 'outer-command',
      PI_N_GRAPH_PATH: join(other, 'outer-graph.json'), PI_N_NODE_NAME: 'outer-node-must-not-leak',
      PI_N_CONTINUE_INTERRUPTED: 'outer-continuation-must-not-leak', PI_N_FEEDBACK_SOURCE: 'outer-feedback-must-not-leak',
      PI_N_FEEDBACK_ENABLED: 'true',
      PI_N_UNREMOVABLE_NODES: JSON.stringify(['outer-node-must-not-leak']) };
    const roles = ['planner', 'node'];
    const started = performance.now();
    const prepared = roles.map(role => { const value = host(role, source, env); children.push(value); return value; });
    await Promise.all(prepared.map((value, index) => value.request({ type: 'pi_n_prepare', role: roles[index] })
      .then(response => assert.equal(response.success, true))));
    t.diagnostic(`three-role concurrent process preparation: ${(performance.now() - started).toFixed(0)}ms`);
    assert.deepEqual(requests, []);
    assert.deepEqual(await readdir(source), [], 'process preparation must not snapshot or alter the project');
    await assert.rejects(readFile(marker), { code: 'ENOENT' }, 'extension factories must not run before binding');
    await assert.rejects(readFile(join(agent, 'sessions')), { code: 'ENOENT' });
    const checkBash = (body, background) => {
      const bash = body.tools.find(tool => tool.function.name === 'bash').function;
      assert.match(bash.parameters.properties.timeout.description, /default 120s/);
      assert.equal(Object.hasOwn(bash.parameters.properties, 'background'), background);
    };
    const sessionIds = [];
    let plannerBinding;
    let nodeBinding;
    for (let index = 0; index < roles.length; index++) {
      const role = roles[index];
      const value = prepared[index];
      const session = join(directory, `sessions-${role}`);
      const graph = join(directory, `graph-${role}.json`);
      const sessionId = randomUUID();
      sessionIds.push(sessionId);
      await mkdir(session);
      await writeFile(graph, JSON.stringify({
        nodes: role === 'planner' ? [{ id: 'published', task: 'Already published' }] : [], edges: [] }));
      const target = process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR) : join(root, 'backend/target');
      const args = ['--mode', 'rpc', '--no-prompt-templates', '--no-themes', '--model', `prepared-test/${role}`,
        '--thinking', 'off', '--session-id', sessionId, '--session-dir', session];
      if (role === 'planner') args.push('--no-approve', '--no-context-files',
        '--system-prompt', join(root, 'backend/resources/prompts/planner.md'),
        '--extension', join(root, 'backend/resources/planner.ts'));
      else args.push('--approve');
      const binding = { type: 'pi_n_bind', role, cwd: source, args, environment: {
        PI_N_EXECUTION_CONTRACT: HOST_BINDING, PI_N_MODE: role, PI_N_EXECUTION_KIND: 'source', PI_N_SOURCE_ALIAS: source,
        ...(role === 'node' ? { PI_N_AGENT_KIND: 'serial' } : { PI_N_AGENT_KIND: null }),
        PI_N_WORKSPACE_ROOT: source, PI_N_ORIGINAL_ROOT: source, PI_N_GRAPH_PATH: graph,
        PI_N_ACTIVE_RUN_ID: `run-${role}`, PI_N_NODE_EXECUTION_ID: `execution-${role}`,
        ...(role === 'planner' ? { PI_N_UNREMOVABLE_NODES: JSON.stringify(['published']), PI_N_PLANNER_MCP_ROOT: source } : {}),
        PI_N_FEEDBACK_SOURCE: role === 'node' ? 'true' : null,
        PI_N_FEEDBACK_ENABLED: role === 'planner' ? 'false' : null,
        PI_N_ISOLATED_WORKSPACES_ENABLED: role === 'planner' ? 'true' : null,
        ...(role === 'node' ? { PI_N_NODE_NAME: null, PI_N_CONTINUE_INTERRUPTED: 'false' } : {}),
        PI_N_COMPILER_PATH: join(target, `debug/pi-n${process.platform === 'win32' ? '.exe' : ''}`),
        PI_N_TRUSTED_GIT: process.env.PI_N_TRUSTED_GIT ?? 'git',
        PI_MODEL: null, PI_SESSION_ID: null, GIT_CEILING_DIRECTORIES: null, GIT_CONFIG_PARAMETERS: null,
      } };
      if (role === 'planner') plannerBinding = binding;
      if (role === 'node') nodeBinding = binding;
      const bindStarted = performance.now();
      const bindId = randomUUID();
      const stateId = randomUUID();
      // Exercise control/RPC handoff with both lines in the same pipe write.
      value.child.stdin.write(`${JSON.stringify({ ...binding, id: bindId })}\n${JSON.stringify({ type: 'get_state', id: stateId })}\n`);
      const bound = await value.wait(() => value.events.find(event => event.id === bindId));
      assert.equal(bound.success, true, bound.error);
      const state = await value.wait(() => value.events.find(event => event.id === stateId));
      t.diagnostic(`${role} binding + session RPC readiness: ${(performance.now() - bindStarted).toFixed(0)}ms`);
      assert.equal(state.success, true);
      assert.equal(state.data.sessionId, sessionId);
      assert.equal(state.data.messageCount, 0, 'new task must not inherit another conversation');
      assert.equal(state.data.model.id, role);
      assert.ok(state.data.sessionFile.startsWith(session));
      const before = requests.length;
      // Batch two frames into one write: controlLine must not steal later bytes.
      const prompt = { id: randomUUID(), type: 'prompt', message: `SENTINEL-${role}` };
      value.child.stdin.write(`${JSON.stringify({ id: 'commands', type: 'get_commands' })}\n${JSON.stringify(prompt)}\n`);
      await value.wait(() => value.events.find(event => event.type === 'agent_settled'));
      assert.deepEqual(errors, []);
      assert.equal(requests.length, before + (role === 'planner' ? 3 : 1));
      const body = requests[before];
      checkBash(body, true);
      const text = content => typeof content === 'string' ? content : (content ?? []).map(part => part.text ?? '').join('\n');
      assert.ok(body.messages.some(message => message.role === 'user' && text(message.content) === `SENTINEL-${role}`));
      const system = body.messages.filter(message => ['system', 'developer'].includes(message.role)).map(message => text(message.content)).join('\n');
      assert.doesNotMatch(system, /If \.venv is present|copied activate\/pip wrappers|Filesystem inheritance does not rewrite paths inside programs/);
      if (role === 'node') {
        assert.doesNotMatch(system, /End your response with exactly one standalone final line:[\s\S]*<ACCEPT>[\s\S]*<FEEDBACK>/,
          'this Serial turn has no graph feedback protocol');
        assert.ok(body.messages.filter(message => message.role === 'user').every(message => !text(message.content).includes('<ACCEPT>')));
      } else assert.doesNotMatch(system, /End your response with exactly one standalone final line/);
      const tools = body.tools?.map(tool => tool.function.name) ?? [];
      if (role === 'planner') {
        assert.match(system, /You are (?:a|the) planner operating inside (?:Pi\^n, )?a (?:graph-based )?coding agent harness/);
        assert.ok(['edit_graph', 'read_graph', 'read', 'bash', 'write', 'edit'].every(tool => tools.includes(tool)));
        assert.ok(!tools.includes('switch_workspace'), 'Planner stays in source');
        assert.ok(['node', 'edge'].every(tool => !tools.includes(tool)), 'retired mutation tools are not advertised');
        assert.ok(['ls', 'find', 'grep'].every(tool => !tools.includes(tool)));
        const edgeDescription = body.tools.find(tool => tool.function.name === 'edit_graph').function.description;
        assert.match(system, /Nodes do not inherit this conversation and cannot communicate with you during execution\./);
        assert.doesNotMatch(system, /after your planning turn ends/);
        assert.match(edgeDescription, /Edits update the draft immediately and take effect after your planning turn ends\./,
          'Custom prompts still receive the tool contract through the normal provider declaration');
        assert.doesNotMatch(edgeDescription, /feedback|ignored|non-Git|drain|fork/i);
        const graphSchema = body.tools.find(tool => tool.function.name === 'edit_graph').function.parameters;
        assert.deepEqual(Object.keys(graphSchema.properties), ['nodes', 'edges']);
        assert.deepEqual(Object.keys(graphSchema.properties.edges.items.properties), ['from', 'to', 'delete']);
        assert.deepEqual(Object.keys(graphSchema.properties.nodes.items.properties), ['id', 'task', 'isolatedWorkspace', 'delete']);
        const rejected = requests[before + 1].messages.find(message => message.role === 'tool').content;
        assert.match(rejected, /Cannot remove node 'published'.*already published/);
        assert.match(rejected, /The graph is unchanged/);
        const results = requests[before + 2].messages.filter(message => message.role === 'tool');
        assert.deepEqual(JSON.parse(results[1].content), {
          nodes: [{ id: 'published', status: 'waiting', isolatedWorkspace: false }], edges: [] }, 'the graph overview observes the earlier rejection');
        assert.match(results[2].content, /created node "A"/, 'a rejected deletion must not prevent later edits');
        assert.match(results[3].content, /task/, 'Pi validates the malformed node call before execute');
        assert.match(results[4].content, /Missing: missing/, 'a dependent failure must still be reported');
        assert.match(results[4].content, /edit-1-2/, 'the dependent edge identifies the failed node call, including schema failures');
        assert.match(results[5].content, /Successfully applied 1 node edit\(s\) and 1 edge edit\(s\)/, 'a mixed node/edge transaction succeeds after earlier failures');
        assert.match(results[6].content, /"A" → "B"/, 'the final edge sees both earlier node calls');
        const graphEvents = value.events.filter(event => event.type === 'tool_execution_end'
          && event.toolName === 'edit_graph');
        const graphEventsById = new Map(graphEvents.map(event => [event.toolCallId, event]));
        const mutations = results.filter(result => graphEventsById.has(result.tool_call_id));
        for (const result of mutations) {
          assert.throws(() => JSON.parse(result.content), 'only explicit reads return snapshots');
          assert.doesNotMatch(result.content, /"topology"|"rootNodes"|"from: \[to\]"/);
        }
        assert.deepEqual(mutations.map(result => graphEventsById.get(result.tool_call_id).isError !== true), [false, true, false, false, true, true]);
        // Exercise the actual agent-loop schedule, not just the extension's
        // direct-execute queue: each end precedes the next start in call order.
        const scheduling = value.events.filter(event => ['tool_execution_start', 'tool_execution_end'].includes(event.type)
          && ['edit_graph', 'read_graph'].includes(event.toolName));
        assert.deepEqual(scheduling.map(event => [event.type, event.toolCallId]), results.flatMap(result => [
          ['tool_execution_start', result.tool_call_id], ['tool_execution_end', result.tool_call_id],
        ]));
        assert.deepEqual(graphEvents.filter(event => event.isError).flatMap(event => event.result.details?.diagnosticCodes ?? []).sort(), ['E204', 'E210']);
        assert.deepEqual(graphEventsById.get(results[4].tool_call_id).result.details.relatedFailures,
          [{ nodeId: 'missing', toolCallId: 'edit-1-2' }]);
        const savedGraph = JSON.parse(await readFile(graph, 'utf8'));
        assert.deepEqual(savedGraph.nodes.map(node => node.id), ['published', 'A', 'B']);
        assert.deepEqual(savedGraph.nodes.map(node => node.isolatedWorkspace), [undefined, true, false]);
        assert.deepEqual(savedGraph.edges, [{ from: 'A', to: 'B', feedback: false }]);
        assert.deepEqual(Object.keys(savedGraph).sort(), ['edges', 'nodes']);
        assert.deepEqual(JSON.parse(results[7].content), {
          nodes: [
            { id: 'published', status: 'waiting', isolatedWorkspace: false },
            { id: 'A', status: 'waiting', isolatedWorkspace: true },
            { id: 'B', status: 'waiting', isolatedWorkspace: false },
          ], edges: [{ from: 'A', to: 'B' }],
        }, 'a read later in the same response sees only successful mutations without echoing tasks, the goal, or disabled feedback');
        assert.deepEqual(JSON.parse(results[8].content), { status: 'waiting', task: 'Check completed work', isolatedWorkspace: false });
      } else {
        assert.ok(['read', 'write', 'edit', 'bash'].every(tool => tools.includes(tool)));
        assert.ok(!tools.includes('read_graph'), 'graph inspection is Planner-only');
        assert.ok(!tools.includes('switch_workspace'));
        assert.ok(['ls', 'find', 'grep'].every(tool => !tools.includes(tool)), 'Pi leaves optional search tools inactive by default');
      }
      // Match Rust's Planner/Node steer handoff window before closing RPC.
      await delay(500);
      const closed = once(value.child, 'close');
      value.child.stdin.end();
      assert.equal((await closed)[0], 0, value.diagnostics);
    }
    assert.equal(new Set(sessionIds).size, 2);
    const loaded = (await readFile(marker, 'utf8')).trim().split(/\r?\n/).map(JSON.parse);
    assert.deepEqual(loaded.map(value => value.role).sort(), ['node', 'planner']);
    assert.ok(loaded.every(value => value.commandProject === undefined && value.commandRun === undefined && value.timeoutRun === undefined),
      'an outer command worker cannot select Fast or timeout settings for this session');
    assert.equal(loaded.find(value => value.role === 'node').nodeName, undefined, 'node extensions must not inherit an outer node identity');
    assert.equal(loaded.find(value => value.role === 'node').agentKind, 'serial');
    assert.equal(loaded.find(value => value.role === 'planner').agentKind, undefined, 'the prepared Planner must not inherit a node agent kind');
    assert.equal(loaded.find(value => value.role === 'node').continuation, 'false');
    assert.equal(loaded.find(value => value.role === 'node').feedback, 'true');
    assert.equal(loaded.find(value => value.role === 'planner').feedback, undefined, 'prepared roles must not inherit an outer feedback flag');
    assert.equal(loaded.find(value => value.role === 'planner').nodeName, undefined, 'prepared roles must not inherit an outer node identity');
    assert.equal(loaded.find(value => value.role === 'planner').continuation, undefined, 'prepared roles must not inherit an outer continuation flag');
    assert.equal(loaded.find(value => value.role === 'planner').unremovableNodes, JSON.stringify(['published']));
    assert.equal(loaded.find(value => value.role === 'node').unremovableNodes, undefined, 'prepared roles must not inherit another Run\'s published-node constraints');
    assert.ok(loaded.every(value => value.run === `run-${value.role}` && value.execution === `execution-${value.role}` && value.graph === join(directory, `graph-${value.role}.json`)));
    const bashToolSources = (await readFile(bashSources, 'utf8')).trim().split(/\r?\n/).map(JSON.parse);
    assert.deepEqual(bashToolSources.map(value => value.role).sort(), ['node', 'planner']);
    const serialBashPath = bashToolSources.find(value => value.role === 'node' && value.agentKind === 'serial').bash.path;
    assert.ok(!serialBashPath.includes('pi-n-workspace-policy'),
      `a bound Serial Agent must not use the Pi^n workspace Bash adapter (got ${serialBashPath})`);
    assert.match(serialBashPath, /pi-simple-timeout/,
      'a bound Serial Agent uses bundled pi-simple-timeout directly when enabled');
    assert.match(bashToolSources.find(value => value.role === 'planner').bash.path, /pi-n-workspace-policy/,
      'Planner keeps the Pi^n Bash adapter');

    // A source-direct Graph Node Agent has the same Pi model role and cwd as
    // Serial, but its explicit agent identity must still select Pi^n Bash.
    const sourceNode = host('node', source, env);
    children.push(sourceNode);
    assert.equal((await sourceNode.request({ type: 'pi_n_prepare', role: 'node' })).success, true);
    const sourceNodeSession = join(directory, 'sessions-source-node');
    await mkdir(sourceNodeSession);
    const sourceNodeId = randomUUID();
    const sourceNodeArgs = [...nodeBinding.args];
    sourceNodeArgs[sourceNodeArgs.indexOf('--session-id') + 1] = sourceNodeId;
    sourceNodeArgs[sourceNodeArgs.indexOf('--session-dir') + 1] = sourceNodeSession;
    const sourceNodeBinding = { ...nodeBinding, args: sourceNodeArgs, environment: {
      ...nodeBinding.environment,
      PI_N_AGENT_KIND: 'node',
      PI_N_NODE_EXECUTION_ID: 'source-direct-graph-node',
      PI_N_ISOLATED_WORKSPACES_ENABLED: 'false',
      PI_N_FEEDBACK_SOURCE: null,
    } };
    const sourceNodeReply = await sourceNode.request(sourceNodeBinding);
    assert.equal(sourceNodeReply.success, true, sourceNodeReply.error);
    const sourceNodeState = await sourceNode.request({ type: 'get_state' });
    assert.equal(sourceNodeState.success, true, sourceNode.diagnostics);
    sourceNode.child.stdin.write(`${JSON.stringify({ id: 'source-node-prompt', type: 'prompt', message: 'SENTINEL-source-direct-node' })}\n`);
    await sourceNode.wait(() => sourceNode.events.find(event => event.type === 'agent_settled'));
    // Graph nodes own background jobs uniformly, even when bound source-direct.
    checkBash(requests.at(-1), true);
    const sourceNodeSystem = requests.at(-1).messages
      .filter(message => ['system', 'developer'].includes(message.role)).map(message => message.content).join('\n');
    assert.match(sourceNodeSystem, /Show file paths clearly when working with files/);
    assert.doesNotMatch(sourceNodeSystem, /Use project-root-relative paths/);
    const boundSources = (await readFile(bashSources, 'utf8')).trim().split(/\r?\n/).map(JSON.parse);
    const sourceNodeTool = boundSources.find(value => value.role === 'node' && value.agentKind === 'node')?.bash;
    assert.ok(sourceNodeTool?.path.includes('pi-n-workspace-policy'), 'source-direct Graph Node Agent uses Pi^n Bash');
    assert.deepEqual(await readdir(other), [], 'outer Run graph path must never be touched');

    // A failed bind must not initialize resources, create a session or invoke a model.
    for (const change of [{ role: 'node' }, { cwd: other }, { environment: { NODE_OPTIONS: '--eval bad' } },
      { environment: { ...plannerBinding.environment, PI_N_PLANNER_MCP_ROOT: other } },
      { environment: { ...plannerBinding.environment, PI_N_COMMAND_PROJECT: '1', PI_N_COMMAND_RUN_ID: 'stale' } }]) {
      const value = host('planner', source, env);
      children.push(value);
      assert.equal((await value.request({ type: 'pi_n_prepare', role: 'planner' })).success, true);
      const before = requests.length;
      const reply = await value.request({ ...plannerBinding, ...change });
      assert.equal(reply.success, false);
      assert.equal(requests.length, before);
    }
    // Start from a valid node binding: an incomplete binding would be rejected
    // anyway and would not prove that an injected node name is forbidden.
    const namedNode = host('node', source, env);
    children.push(namedNode);
    assert.equal((await namedNode.request({ type: 'pi_n_prepare', role: 'node' })).success, true);
    const before = requests.length;
    const rejectedName = await namedNode.request({
      ...nodeBinding,
      environment: { ...nodeBinding.environment, PI_N_NODE_NAME: 'forbidden' },
    });
    assert.equal(rejectedName.success, false);
    assert.match(rejectedName.error, /Unsupported task environment: PI_N_NODE_NAME/);
    assert.equal(requests.length, before);
  } finally {
    await Promise.all(children.map(value => value.stop()));
    server.closeAllConnections();
    await new Promise(completed => server.close(completed));
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
});

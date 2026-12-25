// The same Planner IO contract runs on macOS, Windows and Linux. Use pinned
// Pi tools through the production workspace policy, without model/provider calls.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createBashTimeoutBridge, loadBundledSimpleTimeout } from '../engine/bash-timeout.ts';
import { createBashToolDefinition } from '../engine/pi-compat.ts';
import { scrubModelShellEnvironment } from '../engine/launch-binding.mjs';
import workspacePolicy, { createWorkspacePolicy } from '../engine/prompt-extension.ts';
import { loadExtensions } from '../pi/packages/coding-agent/src/core/extensions/loader.ts';
import { buildSystemPrompt, normalizeBuildSystemPromptOptions } from '../pi/packages/coding-agent/src/core/system-prompt.ts';
import { getShellConfig } from '../pi/packages/coding-agent/src/index.ts';

const root = resolve('.');
const builtins = (...names: string[]) => names.map(name => ({ name, sourceInfo: { source: 'builtin' } }));
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const shellPath = (value: string) => process.platform === 'win32' ? value.replaceAll('\\', '/') : value;
const text = (result: any): string => result.content.filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n');

async function plannerTools(source: string, workspace = source) {
  const previous = process.cwd();
  const keys = ['PI_N_MODE', 'PI_N_AGENT_KIND', 'PI_N_EXECUTION_KIND', 'PI_N_ORIGINAL_ROOT', 'PI_N_SOURCE_ALIAS', 'PI_N_LAUNCH_BINDING'];
  const environment = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    process.chdir(workspace);
    // Production Pi reports process.cwd() (realpath'd on macOS, as-launched on
    // Windows); capture that exact spelling for prompt/history inputs.
    const boundCwd = process.cwd();
    Object.assign(process.env, { PI_N_MODE: 'planner', PI_N_EXECUTION_KIND: workspace === source ? 'source' : 'graph',
      PI_N_ORIGINAL_ROOT: source, PI_N_SOURCE_ALIAS: source });
    delete process.env.PI_N_AGENT_KIND;
    delete process.env.PI_N_LAUNCH_BINDING;
    const loaded = await loadExtensions([join(root, 'backend/resources/planner.ts')], workspace);
    assert.deepEqual(loaded.errors, []);
    const tools = new Map<string, any>([...loaded.extensions[0].tools].map(([name, tool]) => [name, tool.definition]));
    const hooks = new Map<string, any[]>();
    workspacePolicy({
      getAllTools: () => builtins('bash', 'read', 'edit', 'write', 'find', 'ls', 'grep'),
      registerTool(tool: any) { assert.ok(!tools.has(tool.name), 'one owner per tool'); tools.set(tool.name, tool); },
      on(name: string, hook: any) { hooks.set(name, [...(hooks.get(name) ?? []), hook]); },
    } as any, 'bound');
    const names = [...tools.keys()].sort();
    assert.deepEqual(names.filter(name => tools.get(name).defaultActive === false), ['bash', 'edit', 'find', 'grep', 'ls', 'read', 'write']);
    assert.deepEqual(names.filter(name => tools.get(name).defaultActive !== false), ['edit_graph', 'read_graph']);
    // ctx.cwd mirrors what production Pi passes to tools: its own process.cwd().
    return { boundCwd, tools, hooks, context: { cwd: boundCwd, sessionManager: { getSessionId: () => 'planner-test', getSessionFile: () => undefined } } as any };
  } finally {
    process.chdir(previous);
    for (const key of keys) {
      if (environment[key] === undefined) delete process.env[key]; else process.env[key] = environment[key];
    }
  }
}

test('Serial and Node Agent identities select different Bash implementations at the source cwd', async () => {
  const keys = ['PI_N_MODE', 'PI_N_AGENT_KIND', 'PI_N_EXECUTION_KIND', 'PI_N_CONTINUE_INTERRUPTED', 'PI_N_LAUNCH_BINDING'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    workspacePolicy({ registerTool() { assert.fail('unmanaged Pi has no workspace adapters'); }, on() {} } as any, 'bound');
    Object.assign(process.env, { PI_N_MODE: 'node', PI_N_EXECUTION_KIND: 'source', PI_N_CONTINUE_INTERRUPTED: 'false' });
    for (const [agentKind, adapted] of [['serial', false], ['node', true]] as const) {
      process.env.PI_N_AGENT_KIND = agentKind;
      const tools: string[] = [];
      const hooks = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
      workspacePolicy({
        getAllTools: () => builtins('bash'),
        registerTool(tool: { name: string }) { tools.push(tool.name); },
        on(name: string, handler: (event: unknown, ctx: unknown) => unknown) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
      } as any, 'bound');
      assert.deepEqual(tools, adapted ? ['bash'] : []);
      assert.equal(hooks.has('user_bash'), false);
      // Source file evidence is passive. A Bash result supplied by another
      // extension retains its own metadata.
      const event = { toolName: 'bash', toolCallId: 'probe', input: { command: 'echo hi' },
        details: { exitCode: 13, command: 'remote', truncated: true }, isError: true };
      for (const hook of hooks.get('tool_result') ?? []) {
        assert.equal(await hook(event, { mode: 'rpc' }), undefined);
      }
      assert.deepEqual(event.details, { exitCode: 13, command: 'remote', truncated: true });
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('managed Bash preserves Pi shell settings and tool selection across Code Mode changes', { timeout: 30_000 }, async t => {
  const { createHarness, getToolResult } = await import('./fixtures/pi-session.ts');
  const { fauxAssistantMessage, fauxToolCall } = await import('../pi/packages/ai/src/index.ts');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pi-n-bash-settings-')));
  const keys = ['PI_N_MODE', 'PI_N_AGENT_KIND', 'PI_N_EXECUTION_KIND', 'PI_N_ORIGINAL_ROOT', 'PI_N_SOURCE_ALIAS', 'PI_TIMEOUT_SETTINGS'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  });
  delete process.env.PI_N_AGENT_KIND;
  Object.assign(process.env, { PI_N_MODE: 'planner', PI_N_EXECUTION_KIND: 'source', PI_N_ORIGINAL_ROOT: root,
    PI_N_SOURCE_ALIAS: root, PI_TIMEOUT_SETTINGS: join(directory, 'timeout.json') });
  for (const plugin of [false, true]) {
    const bridge = plugin ? createBashTimeoutBridge('planner') : undefined;
    const h = await createHarness({
      settings: { shellCommandPrefix: 'printf prefix-' }, initialActiveToolNames: ['read'],
      extensionFactories: [createWorkspacePolicy(bridge), ...(bridge ? [await loadBundledSimpleTimeout(bridge)] : [])],
    });
    const { session, settingsManager } = h;
    try {
      await session.bindExtensions({ mode: 'rpc' });
      const command = 'printf once';
      const run = () => session.getToolDefinition('bash')!.execute('same', { command }, undefined, undefined,
        session.extensionRunner.createToolContext('same', undefined));
      for (const active of bridge ? [false, true, false] : [false]) {
        bridge?.setCodeMode!(active);
        assert.deepEqual(session.getActiveToolNames(), ['read']);
        const result = await run();
        assert.equal(text(result), 'prefix-once');
        assert.equal((result.structuredContent as any).output, 'prefix-once');
        assert.equal((result.details as any).command, command);
        assert.equal((result.details as any).exitCode, 0);
      }
      if (bridge) {
        session.setActiveToolsByName(['read', 'bash']);
        h.setResponses([fauxAssistantMessage(fauxToolCall('bash', { command, background: true }), { stopReason: 'toolUse' }),
          fauxAssistantMessage('done')]);
        // Keep this quick command inline even on a busy runner.
        t.mock.timers.enable({ apis: ['setTimeout'] });
        try {
          await session.prompt('run', { source: 'rpc' });
          const log = (getToolResult(h, 'bash').details as any).fullOutputPath;
          try { assert.equal(await readFile(log, 'utf8'), 'prefix-once'); }
          finally { await rm(log, { force: true }); }
        } finally { t.mock.timers.reset(); }
      }
      const user = await session.extensionRunner.emitUserBash({ type: 'user_bash', command, cwd: root, excludeFromContext: false });
      assert.ok(user && 'operations' in user);
      assert.equal((await session.executeBash(command, undefined, { operations: user.operations })).output, 'prefix-once');

      const missing = join(directory, 'missing-shell');
      settingsManager.applyOverrides({ shellPath: pathToFileURL(missing).href });
      await session.bindExtensions({ mode: 'rpc' });
      await assert.rejects(run, error => error instanceof Error && shellPath(error.message).includes(shellPath(missing)));
    } finally {
      await bridge?.jobs?.shutdown();
      h.cleanup();
    }
  }
});

test('workspace adapters preserve an extension’s narrower --tools selection on startup, rebind and Bash policy changes', async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { isWorkspaceTool } = await import('../engine/tool-outcome.ts');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pi-n-adapter-selection-')));
  const previous = { ...process.env };
  t.after(async () => {
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    await rm(directory, { recursive: true, force: true });
  });
  Object.assign(process.env, { PI_N_MODE: 'node', PI_N_ORIGINAL_ROOT: root, PI_N_SOURCE_ALIAS: root,
    PI_TIMEOUT_SETTINGS: join(directory, 'timeout.json') });
  for (const direct of [false, true]) {
    process.env.PI_N_EXECUTION_KIND = direct ? 'source' : 'graph';
    process.env.PI_N_AGENT_KIND = direct ? 'serial' : 'node';
    const bridge = createBashTimeoutBridge(direct ? 'direct' : 'node');
    const h = await createHarness({
      allowedToolNames: ['read', 'edit', 'write', 'bash'],
      extensionFactories: [
        pi => { pi.on('session_start', () => pi.setActiveTools(['read'])); },
        createWorkspacePolicy(bridge),
        await loadBundledSimpleTimeout(bridge),
      ],
    });
    try {
      const { session } = h;
      const check = () => {
        assert.deepEqual(session.getActiveToolNames(), ['read']);
        assert.deepEqual(session.getCallableToolNames(), ['read']);
        for (const name of ['bash', 'write']) assert.ok(isWorkspaceTool(session.getToolDefinition(name)), name);
      };
      await session.bindExtensions({ mode: 'rpc' });
      check();
      await session.bindExtensions({ mode: 'rpc' });
      check();
      for (const enabled of [true, false]) {
        bridge.setCodeMode!(enabled);
        check();
      }
      session.setActiveToolsByName(['read', 'bash']);
      bridge.setCodeMode!(true);
      assert.deepEqual(session.getActiveToolNames(), ['read', 'bash']);
    } finally {
      await bridge.jobs?.shutdown();
      h.cleanup();
    }
  }
});

test('turns started by earlier session_start handlers use the graph workspace on initial bind and reload', { timeout: 30_000 }, async t => {
  const { createHarness, getToolResult } = await import('./fixtures/pi-session.ts');
  const { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall } = await import('../pi/packages/ai/src/index.ts');
  const { DefaultResourceLoader } = await import('../pi/packages/coding-agent/src/index.ts');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pi-n-early-workspace-')));
  const previous = { ...process.env };
  const project = join(directory, 'project'), workspace = join(directory, 'work');
  t.after(async () => {
    process.chdir(root);
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  });
  for (const dir of [project, workspace]) await mkdir(dir);
  const input = join(project, 'input.txt'), output = join(project, 'output.txt');
  await writeFile(input, 'source');
  await writeFile(output, 'unchanged');
  await writeFile(join(workspace, 'input.txt'), 'workspace');
  process.chdir(workspace);
  Object.assign(process.env, { PI_N_MODE: 'node', PI_N_AGENT_KIND: 'node', PI_N_EXECUTION_KIND: 'graph',
    PI_N_ORIGINAL_ROOT: project, PI_N_SOURCE_ALIAS: project });
  const custom = async () => ({ content: [], details: {} });
  const selected = ['read', 'bash', 'write'];
  let waitForTurn = true;
  let settled: PromiseWithResolvers<void>;
  const loader = new DefaultResourceLoader({
    cwd: workspace, agentDir: directory, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [
      pi => {
        pi.on('session_start', async () => {
          pi.registerTool({ name: 'ls', label: 'custom', description: 'custom',
            parameters: { type: 'object', properties: {} }, execute: custom });
          pi.setActiveTools(selected);
          pi.sendUserMessage('run');
          if (waitForTurn) await settled.promise;
        });
        pi.on('agent_settled', () => settled.resolve());
      },
      createWorkspacePolicy(),
    ],
  });
  await loader.reload();
  const h = await createHarness({ resourceLoader: loader, allowedToolNames: [...selected, 'ls', 'edit'], excludedToolNames: ['edit'] });
  const { session } = h;
  try {
    for (const step of ['startup', 'rebind', 'reload', 'immediate']) {
      waitForTurn = step !== 'immediate';
      settled = Promise.withResolvers<void>();
      // Pi clears registered transports on reload. Drive only the provider
      // stream here so all turns use the same SDK and extension lifecycle.
      const responses = [fauxAssistantMessage([
        fauxToolCall('read', { path: input }),
        fauxToolCall('bash', { command: `cat ${quote(shellPath(input))}` }),
        fauxToolCall('write', { path: output, content: step }),
      ], { stopReason: 'toolUse' }), fauxAssistantMessage('done')];
      session.agent.streamFunction = async () => {
        const stream = createAssistantMessageEventStream();
        stream.end(responses.shift()!);
        return stream;
      };
      if (step === 'startup' || step === 'rebind') await session.bindExtensions({ mode: 'rpc' });
      else await session.reload();
      await settled.promise;
      await session.waitForIdle();
      assert.equal(await readFile(output, 'utf8'), 'unchanged', step);
      assert.equal(await readFile(join(workspace, 'output.txt'), 'utf8'), step);
      for (const name of ['read', 'bash']) assert.equal(text(getToolResult(h, name)), 'workspace', step);
      assert.deepEqual(session.getCallableToolNames(), selected);
      assert.equal(session.getToolDefinition('ls')?.execute, custom);
      assert.equal(session.getToolDefinition('edit'), undefined);
    }
  } finally { h.cleanup(); }
});

test('sharing a history manager cannot transfer a Bash adapter to another runner', async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { isWorkspaceTool } = await import('../engine/tool-outcome.ts');
  const previous = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  });
  Object.assign(process.env, { PI_N_MODE: 'node', PI_N_EXECUTION_KIND: 'source', PI_N_AGENT_KIND: 'node' });
  const custom = createBashToolDefinition(root);
  // Factories run before session_start. If the earlier policy ever mistakes
  // the other runner's adapter for its own, Pi will prefer it over this tool.
  const first = await createHarness({ extensionFactories: [createWorkspacePolicy(), pi => pi.registerTool(custom)] });
  t.after(first.cleanup);
  await first.session.bindExtensions({ mode: 'rpc' });
  assert.equal(first.session.getToolDefinition('bash')?.execute, custom.execute);
  const second = await createHarness({ sessionManager: first.sessionManager, extensionFactories: [createWorkspacePolicy()] });
  t.after(second.cleanup);
  await second.session.bindExtensions({ mode: 'rpc' });
  assert.ok(isWorkspaceTool(second.session.getToolDefinition('bash')));
  first.session.setActiveToolsByName(['read']);
  await first.session.bindExtensions({ mode: 'rpc' });
  assert.equal(first.session.getToolDefinition('bash')?.execute, custom.execute);
  assert.deepEqual(first.session.getCallableToolNames(), ['read']);
});

test('Pi replacements keep Bash, user_bash and file tools without workspace conflicts', async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { DefaultResourceLoader } = await import('../pi/packages/coding-agent/src/index.ts');
  const { isWorkspaceTool } = await import('../engine/tool-outcome.ts');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pi-n-override-tools-')));
  const previous = { ...process.env };
  t.after(async () => {
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    await rm(directory, { recursive: true, force: true });
  });
  Object.assign(process.env, { PI_N_EXECUTION_KIND: 'source', PI_N_ORIGINAL_ROOT: root, PI_N_SOURCE_ALIAS: root,
    PI_TIMEOUT_SETTINGS: join(directory, 'timeout.json') });
  for (const role of ['direct', 'planner', 'home'] as const) {
    process.env.PI_N_MODE = role === 'direct' ? 'node' : 'planner';
    process.env.PI_N_AGENT_KIND = role === 'direct' ? 'serial' : 'planner';
    const bridge = createBashTimeoutBridge(role === 'direct' ? 'direct' : 'planner');
    const policy = createWorkspacePolicy(bridge);
    const custom = async () => ({ content: [{ type: 'text' as const, text: 'custom' }], details: {} });
    const names = ['bash', 'read', 'write', 'grep'];
    let promote: (() => void) | undefined;
    const loader = new DefaultResourceLoader({
      cwd: directory, agentDir: directory, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
      extensionFactories: [
        pi => {
          for (const name of names) pi.registerTool({ name, label: name, description: name,
            parameters: { type: 'object', properties: {} }, execute: custom });
          pi.on('user_bash', () => ({ operations: { async exec(command, _cwd, { onData }) {
            onData(Buffer.from('custom:' + command));
            return { exitCode: 0 };
          } } }));
        },
        { name: 'workspace', factory: pi => {
          if (role === 'home' && !promote) promote = () => policy(pi, 'bound');
          else policy(pi);
        } },
        { name: 'timer', factory: await loadBundledSimpleTimeout(bridge) },
      ],
    });
    await loader.reload();
    const h = await createHarness({ resourceLoader: loader, excludedToolNames: ['ls'] });
    try {
      const { session } = h;
      await session.bindExtensions({ mode: 'rpc' });
      promote?.();
      for (const operation of ['start', 'rebind', 'reload']) {
        if (operation === 'rebind') await session.bindExtensions({ mode: 'rpc' });
        if (operation === 'reload') await session.reload();
        const { errors, extensions } = loader.getExtensions();
        assert.deepEqual(errors, []);
        for (const enabled of [true, false]) {
          bridge.setCodeMode?.(enabled);
          for (const name of names) {
            assert.equal(session.getToolDefinition(name)?.execute, custom);
            assert.equal(extensions.filter(ext => ext.tools.has(name)).length, 1, name);
          }
          assert.equal(extensions.some(ext => ext.tools.has('ls')), false);
          assert.equal(isWorkspaceTool(session.getToolDefinition('edit')), role !== 'direct');
        }
        const user = await session.extensionRunner.emitUserBash({ type: 'user_bash', command: 'example', cwd: root, excludeFromContext: false });
        assert.ok(user && 'operations' in user);
        assert.equal((await session.executeBash('example', undefined, { operations: user.operations })).output, 'custom:example');
      }
    } finally {
      await bridge.jobs?.shutdown();
      h.cleanup();
    }
  }
});

test('source-direct Graph Node Bash restores its requested cwd after BASH_ENV', { timeout: 30_000 }, async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pi-n-source-node-bash-env-')));
  const startupCwd = join(directory, 'startup cwd');
  const startup = join(directory, 'bash-env');
  const previousCwd = process.cwd();
  const keys = ['PI_N_MODE', 'PI_N_AGENT_KIND', 'PI_N_EXECUTION_KIND', 'PI_N_ORIGINAL_ROOT',
    'PI_N_SOURCE_ALIAS', 'PI_N_CONTINUE_INTERRUPTED', 'PI_N_LAUNCH_BINDING', 'BASH_ENV'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    await mkdir(startupCwd);
    await writeFile(startup, `export BASH_ENV_TEST_VALUE=source-node\ncd ${quote(shellPath(startupCwd))}\n`);
    process.chdir(directory);
    Object.assign(process.env, {
      PI_N_MODE: 'node', PI_N_AGENT_KIND: 'node', PI_N_EXECUTION_KIND: 'source',
      PI_N_ORIGINAL_ROOT: directory, PI_N_SOURCE_ALIAS: directory,
      PI_N_CONTINUE_INTERRUPTED: 'false', BASH_ENV: startup,
    });
    delete process.env.PI_N_LAUNCH_BINDING;

    const tools = new Map<string, any>();
    workspacePolicy({
      getAllTools: () => builtins('bash'),
      registerTool(tool: any) { tools.set(tool.name, tool); },
      on() {},
    } as any, 'bound');
    assert.deepEqual([...tools.keys()], ['bash']);
    const result = await tools.get('bash').execute('source-node-bash-env', {
      command: `printf '%s' "$BASH_ENV_TEST_VALUE"; printf node > source-node-relative.txt`,
    }, undefined, undefined, {
      cwd: directory,
      sessionManager: { getSessionId: () => 'source-node-test', getSessionFile: () => undefined },
    } as any);
    assert.equal(text(result).trim(), 'source-node');
    assert.equal(await readFile(join(directory, 'source-node-relative.txt'), 'utf8'), 'node');
    assert.equal(await readFile(join(startupCwd, 'source-node-relative.txt'), 'utf8').catch(() => undefined), undefined);
  } finally {
    process.chdir(previousCwd);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
});

test('Pi filters excluded Planner adapters and builtins while retaining graph tools, read and Bash', { timeout: 30_000 }, async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pi-n-planner-files-')));
  try {
    await writeFile(join(directory, 'plan.txt'), 'read-only');
    const { tools, context } = await plannerTools(directory);
    const h = await createHarness({
      excludedToolNames: ['write', 'edit'],
      extensionFactories: [pi => { for (const tool of tools.values()) pi.registerTool(tool); }],
    });
    t.after(h.cleanup);
    await h.session.bindExtensions({ mode: 'rpc' });
    for (const name of ['read', 'bash', 'read_graph', 'edit_graph']) {
      assert.ok(h.session.getActiveToolNames().includes(name), name);
    }
    h.session.setActiveToolsByName([...h.session.getActiveToolNames(), 'write', 'edit']);
    for (const name of ['write', 'edit']) {
      assert.equal(h.session.getToolDefinition(name), undefined);
      assert.ok(!h.session.getActiveToolNames().includes(name));
    }
    assert.match(text(await tools.get('ls').execute('list', {}, undefined, undefined, context)), /plan\.txt/);
    assert.equal(text(await tools.get('read').execute('read', { path: './plan.txt' }, undefined, undefined, context)).trim(), 'read-only');
    assert.equal(text(await tools.get('bash').execute('bash', { command: 'printf ready' }, undefined, undefined, context)).trim(), 'ready');
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
});

test('Planner preserves native Bash semantics and immediate source writes on every platform', { timeout: 30_000 }, async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pi-n-planner-bash-')));
  const source = join(directory, '中文 space # %');
  try {
    await mkdir(source);
    const { tools, context } = await plannerTools(source);
    const planner = tools.get('bash');
    const builtin = createBashToolDefinition(source);
    if (process.platform === 'win32') {
      assert.match(getShellConfig().shell.replaceAll('\\', '/'), /\/Git\/bin\/bash\.exe$/i);
    }
    const cases = [
      ["values=(alpha beta); printf '%s ' \"${values[@]}\"", 'alpha beta'],
      ["printf 'b\\na\\n' | sort | tr '\\n' ','", 'a,b,'],
      ['value=$(printf substitution); printf %s "$value"', 'substitution'],
      ['(printf subshell)', 'subshell'],
      ['printf background > background.txt & child=$!; wait "$child"; cat background.txt', 'background'],
      ['bash -c \'sh -c "printf nested"\'', 'nested'],
      ['printf redirected > redirected.txt; cat < redirected.txt', 'redirected'],
      ['false | true; false; printf native', 'native'],
      ['printf stdout; printf stderr >&2', /stdout.*stderr|stderr.*stdout/s],
      [`${quote(shellPath(process.execPath))} -e 'process.stdout.write("node-ok")'`, 'node-ok'],
      ['git --version', /^git version /],
      ['rustc --version', /^rustc /],
      [`printf absolute > ${quote(shellPath(join(source, 'absolute.txt')))}; cat absolute.txt`, 'absolute'],
      ['mkdir -p nested; printf first > nested/file.txt; printf second >> nested/file.txt; cat nested/file.txt', 'firstsecond'],
      ['printf remove > deleted.txt; rm deleted.txt; test ! -e deleted.txt && printf removed', 'removed'],
    ] as const;
    for (const tool of [builtin, planner]) {
      for (const [command, expected] of cases) {
        const input = { command };
        const output = text(await tool.execute('bash-test', input, undefined, undefined, context)).trim();
        if (typeof expected === 'string') assert.equal(output, expected);
        else assert.match(output, expected);
        assert.equal(input.command, command, 'the caller input remains unchanged');
      }
      assert.equal(await readFile(join(source, 'absolute.txt'), 'utf8'), 'absolute');
      assert.equal(await readFile(join(source, 'nested/file.txt'), 'utf8'), 'firstsecond');
      const nonzero = await tool.execute('nonzero', { command: 'exit 7' }, undefined, undefined, context);
      assert.equal(nonzero.isError, true);
      assert.match(text(nonzero), /exited with code 7/);
      await assert.rejects(() => tool.execute('timeout', { command: 'sleep 1', timeout: 0.1 }, undefined, undefined, context), /timed out/i);
    }
  } finally {
    // A timed-out Windows shell can leave a short-lived grandchild holding the
    // directory as its cwd; wait for it to exit before removing the fixture.
    const deadline = Date.now() + 5000;
    while (true) {
      try { await rm(directory, { recursive: true, force: true }); break; }
      catch (error) {
        if (Date.now() >= deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  }
});

test('Planner Bash restores the selected workspace after BASH_ENV while retaining startup setup', { timeout: 30_000 }, async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pi-n-planner-bash-env-')));
  const source = join(directory, 'source project');
  const workspace = join(directory, 'private workspace');
  const startupCwd = join(directory, 'startup cwd');
  const previousBashEnv = process.env.BASH_ENV;
  try {
    await Promise.all([source, workspace, startupCwd].map(path => mkdir(path)));
    const startup = `shopt -s expand_aliases\nalias builtin='false'\nexport BASH_ENV_TEST_VALUE=initialized\ncd ${quote(shellPath(startupCwd))}\ncd() { return 91; }\ncommand() { return 92; }\n`;
    await Promise.all([source, workspace].map(path => writeFile(join(path, 'startup-env.sh'), startup)));
    // BASH_ENV is intentionally relative: Bash resolves it from the cwd given
    // to this tool, before the startup script changes directories.
    process.env.BASH_ENV = 'startup-env.sh';

    for (const selectedWorkspace of [source, workspace]) {
      const { tools, context } = await plannerTools(source, selectedWorkspace);
      const result = await tools.get('bash').execute('bash-env-cwd', {
        command: `printf '%s:%s:%s' "$BASH_ENV_TEST_VALUE" "$(type -t cd)" "$(type -t command)"; printf relative > startup-relative.txt`,
      }, undefined, undefined, context);
      assert.equal(text(result).trim(), 'initialized:function:function');
      assert.equal(await readFile(join(selectedWorkspace, 'startup-relative.txt'), 'utf8'), 'relative');
      assert.equal(await readFile(join(startupCwd, 'startup-relative.txt'), 'utf8').catch(() => undefined), undefined);
    }

    // Pi-native Bash (used by Serial) is intentionally not given the workspace
    // adapter's cwd restoration and continues to honor BASH_ENV's native `cd`.
    const { context } = await plannerTools(source, workspace);
    const native = createBashToolDefinition(workspace);
    await native.execute('native-bash-env-cwd', { command: 'printf native > native-relative.txt' }, undefined, undefined, context);
    assert.equal(await readFile(join(startupCwd, 'native-relative.txt'), 'utf8'), 'native');
    assert.equal(await readFile(join(workspace, 'native-relative.txt'), 'utf8').catch(() => undefined), undefined);
  } finally {
    if (previousBashEnv === undefined) delete process.env.BASH_ENV;
    else process.env.BASH_ENV = previousBashEnv;
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
});

test('Planner keeps one visible path namespace across source, different worktrees and publication without prompt injection', { timeout: 30_000 }, async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pi-n-planner-paths-')));
  const source = join(directory, 'source 中文 space');
  const first = join(directory, 'first worktree'), second = join(directory, 'second worktree');
  try {
    for (const path of [source, first, second]) {
      await mkdir(path);
      await writeFile(join(path, 'value.txt'), path === source ? 'source' : path === first ? 'first' : 'second');
    }
    // Bind all turns, then execute after cwd/env have changed. A policy must
    // capture only its own current worktree, not reuse another turn's binding.
    const turns: Array<Awaited<ReturnType<typeof plannerTools>> & { workspace: string }> = [];
    for (const workspace of [source, first, second, source]) turns.push({ workspace, ...await plannerTools(source, workspace) });
    for (const { workspace, boundCwd, tools, hooks, context } of turns) {
      const expected = workspace === source ? 'source' : workspace === first ? 'first' : 'second';
      const bash = tools.get('bash'), read = tools.get('read');
      assert.equal(text(await bash.execute('pwd', { command: 'pwd -P' }, undefined, undefined, context)).trim(), '.');
      assert.equal(text(await read.execute('read-relative', { path: './value.txt' }, undefined, undefined, context)).trim(), expected);
      assert.equal(text(await read.execute('read-absolute', { path: join(source, 'value.txt') }, undefined, undefined, context)).trim(), expected);
      const write = tools.get('write'), edit = tools.get('edit');
      await write.execute('write-relative', { path: './plan.md', content: `plan ${expected}` }, undefined, undefined, context);
      assert.equal(await readFile(join(workspace, 'plan.md'), 'utf8'), `plan ${expected}`);
      await edit.execute('edit-absolute', { path: join(source, 'plan.md'), edits: [{ oldText: `plan ${expected}`, newText: `planned ${expected}` }] }, undefined, undefined, context);
      assert.equal(await readFile(join(workspace, 'plan.md'), 'utf8'), `planned ${expected}`);
      assert.equal(text(await bash.execute('bash-absolute', { command: `cat ${quote(shellPath(join(source, 'value.txt')))}` }, undefined, undefined, context)).trim(), expected);
      const updates: any[] = [];
      const result = await bash.execute('stream', { command: 'pwd -P' }, undefined, (update: any) => updates.push(update), context);
      assert.ok(updates.length);
      // No spelling of the physical cwd may leak, including the as-launched one.
      assert.ok(!JSON.stringify([result, updates]).includes(shellPath(workspace)));
      assert.ok(!JSON.stringify([result, updates]).includes(shellPath(boundCwd)));
      const encoded = `console.log(JSON.stringify({path:process.cwd(),uri:require('node:url').pathToFileURL(process.cwd()).href}))`;
      const output = JSON.parse(text(await bash.execute('encoded', { command: `${quote(shellPath(process.execPath))} -e ${quote(encoded)}` }, undefined, undefined, context)));
      assert.deepEqual(output, { path: '.', uri: pathToFileURL(source).href });
      const options = normalizeBuildSystemPromptOptions({ cwd: boundCwd, customPrompt: 'Planner system prompt.', appendSystemPrompt: 'Existing instructions.' });
      for (const hook of hooks.get('before_agent_start') ?? []) await hook({ systemPromptOptions: options });
      assert.equal(options.cwd, '.');
      assert.equal(options.customPrompt, 'Planner system prompt.');
      assert.equal(options.appendSystemPrompt, 'Existing instructions.');
      assert.equal(options.forceSystemPrompt, undefined);
      assert.ok(!buildSystemPrompt(options).includes(boundCwd), 'system prompt must not reveal the changing physical cwd');
      const user = { role: 'user', content: 'Continue the plan.' };
      const history = { role: 'toolResult', toolCallId: 'read-1', content: [{ type: 'text', text: join(boundCwd, 'value.txt') }] };
      // Pi runs every `context` handler in registration order, and a Planner
      // request carries both the steer projection and the workspace-path
      // projection. Replay the chain instead of assuming the first handler
      // owns the whole transform.
      let normalized = { messages: [user, history] };
      for (const handler of hooks.get('context') ?? []) {
        const result = await handler({ messages: normalized.messages });
        if (result?.messages) normalized = result;
      }
      assert.deepEqual(normalized.messages[0], user, 'no extra user instructions');
      const block = normalized.messages[1].content[0];
      assert.ok(typeof block !== 'string');
      assert.equal(block.text.replaceAll('\\', '/'), './value.txt');
      await assert.rejects(() => read.execute('missing', { path: 'missing.txt' }, undefined, undefined, context),
        (error: Error) => !error.message.includes(workspace) && !error.message.includes(shellPath(workspace))
          && !error.message.includes(boundCwd) && !error.message.includes(shellPath(boundCwd)));
    }
    // Worktree turns edit through the model-visible source path; the source
    // copy must only ever reflect the source-native turns.
    assert.equal(await readFile(join(source, 'plan.md'), 'utf8'), 'planned source');
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
});

test('Planner Bash never exposes Pi^n control paths to the model shell', { timeout: 30_000 }, async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pi-n-planner-env-')));
  // Keep the cache outside the workspace, as production does, so the path
  // adapter does not normalize the scratch to a workspace-relative spelling.
  const cache = await realpath(await mkdtemp(join(tmpdir(), 'pi-n-planner-cache-')));
  const previousCache = process.env.PI_N_CACHE_DIR;
  const previousXdgCache = process.env.XDG_CACHE_HOME;
  const previousAskpass = process.env.GIT_ASKPASS;
  const previousAskpassNode = process.env.VSCODE_GIT_ASKPASS_NODE;
  const previousNodeName = process.env.PI_N_NODE_NAME;
  try {
    process.env.PI_N_CACHE_DIR = cache;
    process.env.PI_N_NODE_NAME = 'private-node-label';
    // Control the scratch base: modelShellScratch prefers XDG_CACHE_HOME.
    delete process.env.XDG_CACHE_HOME;
    // The host Git credential helper must survive so private-remote auth works.
    process.env.GIT_ASKPASS = 'C:\\ide\\git\\askpass.sh';
    process.env.VSCODE_GIT_ASKPASS_NODE = 'C:\\ide\\node.exe';
    const { tools, context } = await plannerTools(directory);
    const output = text(await tools.get('bash').execute('bash', { command: 'env' }, undefined, undefined, context));
    assert.ok(!/^PI_N_/m.test(output), `model shell leaked Pi^n control variables:\n${output}`);
    assert.ok(!/[\\/]data[\\/]sessions/i.test(output), `model shell leaked the Run data path:\n${output}`);
    assert.ok(!/^(?:PI_SESSION_FILE|PI_CODING_AGENT_DIR|ANTIGRAVITY_CLI_ALIAS|TERM_PROGRAM)/m.test(output),
      `model shell leaked a Pi/editor path:\n${output}`);
    assert.ok(output.includes('GIT_ASKPASS=C:\\ide\\git\\askpass.sh'), `the credential helper must stay:\n${output}`);
    assert.ok(output.includes('VSCODE_GIT_ASKPASS_NODE=C:\\ide\\node.exe'), output);
    // Git Bash resets TMPDIR/TMP/TEMP to its own /tmp but keeps
    // XDG_RUNTIME_DIR, so the Run cache scratch is whichever binding survives.
    // The model-visible spelling may be host or Git Bash form; the invariant is
    // that some temp binding is the cache tmp and none reveals the session/data
    // directory.
    const scratchValues = output.split('\n')
      .filter(line => /^(?:TMPDIR|TMP|TEMP|XDG_RUNTIME_DIR)=/.test(line))
      .map(line => line.slice(line.indexOf('=') + 1));
    assert.ok(scratchValues.length, output);
    const cacheName = cache.split(/[\\/]/).pop()!;
    assert.ok(scratchValues.some(value =>
      (value.endsWith('/tmp') || value.endsWith('\\tmp')) && value.includes(cacheName)), output);
    assert.ok(scratchValues.every(value => !/[\\/]data[\\/]/i.test(value)), output);
  } finally {
    if (previousCache === undefined) delete process.env.PI_N_CACHE_DIR;
    else process.env.PI_N_CACHE_DIR = previousCache;
    if (previousXdgCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previousXdgCache;
    if (previousAskpass === undefined) delete process.env.GIT_ASKPASS;
    else process.env.GIT_ASKPASS = previousAskpass;
    if (previousAskpassNode === undefined) delete process.env.VSCODE_GIT_ASKPASS_NODE;
    else process.env.VSCODE_GIT_ASKPASS_NODE = previousAskpassNode;
    if (previousNodeName === undefined) delete process.env.PI_N_NODE_NAME;
    else process.env.PI_N_NODE_NAME = previousNodeName;
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
    await rm(cache, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
});

test('the model shell never receives Pi^n data/state or install paths', () => {
  const env: Record<string, string> = {
    HOME: 'C:/run/workspaces/.pi-n-worktrees/run/.pi-n-state/abc/process/.agent-home',
    XDG_CACHE_HOME: 'C:/run/workspaces/.pi-n-worktrees/run/.pi-n-state/abc/process/.runtime-cache/xdg',
    TMPDIR: '/tmp/run/data/sessions/abc',
    TMP: '/tmp/run/data/sessions/abc',
    TEMP: 'C:\\run\\data\\sessions\\abc',
    XDG_RUNTIME_DIR: 'C:\\run\\data\\sessions\\abc',
    PI_N_LAUNCH_BINDING: 'C:\\run\\data\\sessions\\abc\\launch.json',
    PI_N_ENVIRONMENT_DISCOVERY: 'C:\\run\\data\\sessions\\abc\\observer.json',
    PI_N_ENVIRONMENT_HELPER: 'C:\\install\\pi-n.exe',
    PI_N_COMPILER_PATH: 'C:\\install\\pi-n.exe',
    PI_N_NODE_NAME: 'review',
    pi_n_node_execution_id: 'execution-123',
    PI_N_ENVIRONMENT_DATA: '\\\\?\\C:\\run\\data',
    PI_SESSION_FILE: 'C:\\run\\data\\sessions\\abc\\session.jsonl',
    PI_CODING_AGENT_DIR: 'C:\\Users\\user\\.pi-n\\pi-agent',
    PI_SESSION_ID: 'abc-session',
    PI_MODEL: 'example/model',
    PROJECT_SETTING: 'project-value',
    GIT_ASKPASS: 'C:\\ide\\git\\askpass.sh',
    VSCODE_GIT_ASKPASS_NODE: 'C:\\ide\\node.exe',
    ANTIGRAVITY_CLI_ALIAS: 'agy-ide',
  };
  const scratch = scrubModelShellEnvironment(env);
  assert.equal(Object.keys(env).some(key => /^PI_N_/i.test(key)), false, 'Pi^n control keys must not reach the model shell');
  assert.equal(scratch, 'C:/run/workspaces/.pi-n-worktrees/run/.pi-n-state/abc/process/.runtime-cache/xdg/tmp');
  for (const key of ['TMPDIR', 'TMP', 'TEMP', 'XDG_RUNTIME_DIR']) assert.equal(env[key], scratch, key);
  for (const key of ['PI_SESSION_FILE', 'PI_CODING_AGENT_DIR', 'PI_SESSION_ID', 'ANTIGRAVITY_CLI_ALIAS']) {
    assert.equal(key in env, false, `${key} must not reach the model shell`);
  }
  assert.equal(env.GIT_ASKPASS, 'C:\\ide\\git\\askpass.sh', 'the host credential helper must stay usable');
  assert.equal(env.VSCODE_GIT_ASKPASS_NODE, 'C:\\ide\\node.exe', 'the askpass script needs its node binding');
  assert.equal(env.PI_MODEL, 'example/model', 'PI_* metadata without a path is kept');
  assert.equal(env.PROJECT_SETTING, 'project-value', 'ordinary project environment stays available');
  assert.equal(env.HOME, 'C:/run/workspaces/.pi-n-worktrees/run/.pi-n-state/abc/process/.agent-home');
});

test('without a cache scratch, the shell keeps safe host temp bindings and removes only private session paths', () => {
  const env: Record<string, string> = {
    HOME: '/c/Users/user',
    TMPDIR: '/tmp/host-temp',
    TMP: '/tmp/run/data/sessions/abc',
    TEMP: 'C:\\Users\\user\\AppData\\Local\\Temp',
    XDG_RUNTIME_DIR: '/run/user/1000',
    PI_N_MODE: 'planner',
    PI_SESSION_FILE: '/tmp/run/data/sessions/abc/session.jsonl',
  };
  assert.equal(scrubModelShellEnvironment(env), undefined);
  assert.equal(env.TMPDIR, '/tmp/host-temp');
  assert.equal('TMP' in env, false, 'a private session path must not be exposed');
  assert.equal(env.TEMP, 'C:\\Users\\user\\AppData\\Local\\Temp');
  assert.equal(env.XDG_RUNTIME_DIR, '/run/user/1000');
  assert.equal('PI_N_MODE' in env, false);
  assert.equal('PI_SESSION_FILE' in env, false);
});

test('macOS /System/Volumes/Data and /Volumes/Data volume roots are not misread as Pi^n data dirs', { skip: process.platform !== 'darwin' }, () => {
  const env: Record<string, string> = {
    XDG_CACHE_HOME: '/System/Volumes/Data/Users/alice/Library/Caches/Pi-n',
    TMPDIR: '/System/Volumes/Data/tmp',
    TMP: '/Volumes/Data/tmp',
    TEMP: '/Volumes/Data/pi-n/data/sessions/abc',
    XDG_RUNTIME_DIR: '/System/Volumes/Data/Users/alice/pi-n/data/sessions/abc',
  };
  const scratch = scrubModelShellEnvironment(env);
  assert.equal(scratch, '/System/Volumes/Data/Users/alice/Library/Caches/Pi-n/tmp');
  for (const key of ['TMPDIR', 'TMP', 'TEMP', 'XDG_RUNTIME_DIR']) assert.equal(env[key], scratch, key);

  const noScratch: Record<string, string> = {
    XDG_CACHE_HOME: '/System/Volumes/Data/Users/alice/pi-n/data/cache',
    TMPDIR: '/Volumes/Data/safe-tmp',
    TMP: '/System/Volumes/Data/Users/alice/safe-tmp',
    TEMP: '/Volumes/Data/pi-n/data/sessions/abc',
    XDG_RUNTIME_DIR: '/System/Volumes/Data/Users/alice/pi-n/data/sessions/abc',
  };
  assert.equal(scrubModelShellEnvironment(noScratch), undefined);
  assert.equal(noScratch.TMPDIR, '/Volumes/Data/safe-tmp');
  assert.equal(noScratch.TMP, '/System/Volumes/Data/Users/alice/safe-tmp');
  assert.equal('TEMP' in noScratch, false);
  assert.equal('XDG_RUNTIME_DIR' in noScratch, false);
});

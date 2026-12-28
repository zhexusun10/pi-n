import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExtensionCommands } from '../engine/extension-commands.ts';
import { pathKey } from '../engine/path-identity.mjs';

async function fixture(t: TestContext, run: (host: ExtensionCommands, paths: { base: string; own: string; global: string; a: string; b: string }) => Promise<void>) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-n-extension-commands-')));
  const paths = { base, own: join(base, 'own'), global: join(base, 'global'), a: join(base, 'project-a'), b: join(base, 'project-b') };
  for (const directory of [paths.own, paths.global, paths.a, paths.b]) mkdirSync(directory);
  mkdirSync(join(paths.global, 'extensions'));
  const customExt = join(paths.global, 'extensions/custom.ts');
  writeFileSync(customExt, `export default function(pi) {
    pi.registerCommand('custom-settings', { description: 'User-defined settings', handler: async (_args, ctx) => {
      const choice = await ctx.ui.select('Choose action', ['Inspect', 'Cancel']);
      if (choice !== 'Inspect') return;
      const value = await ctx.ui.input('Enter value');
      if (value !== undefined) ctx.ui.notify('Saved: ' + value + ' in ' + ctx.cwd, 'info');
    }});
    pi.registerCommand('requires-history', { handler: async (_args, ctx) => {
      ctx.compact({ onError: () => ctx.ui.notify('An active conversation is required', 'warning') });
    }});
  }`);
  writeFileSync(join(paths.own, 'extensions.json'), JSON.stringify({
    overrides: { 'npm:pi-better-web-search': true, [pathKey(customExt)]: true },
  }));
  for (const [directory, name] of [[paths.a, 'project-a-command'], [paths.b, 'project-b-command']]) {
    mkdirSync(join(directory, '.pi/extensions'), { recursive: true });
    writeFileSync(join(directory, '.pi/extensions/project.ts'), `export default function(pi) {
      pi.registerCommand('${name}', { handler: async (_args, ctx) => ctx.ui.notify(ctx.cwd, 'info') });
    }`);
  }
  writeFileSync(join(paths.global, 'mcp.json'), JSON.stringify({ mcpServers: { global: { command: 'must-not-start', enabled: false } } }));
  writeFileSync(join(paths.a, '.pi/mcp.json'), JSON.stringify({ mcpServers: { projectA: { command: 'must-not-start', enabled: false } } }));
  writeFileSync(join(paths.b, '.pi/mcp.json'), JSON.stringify({ mcpServers: { projectB: { command: 'must-not-start', enabled: false } } }));
  const env = { PI_CODING_AGENT_DIR: paths.own, PI_N_GLOBAL_PI_AGENT_DIR: paths.global,
    PI_N_ISOLATED_PI_MODELS: '1', PI_N_ISOLATED_PI_SEARCH: '1', PI_OFFLINE: '1' };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const host = new ExtensionCommands();
  // A timed-out async body can keep running after the next test begins.
  // Let the test runner close its workers and restore the environment first.
  t.after(async () => {
    try { await host.close(); }
    finally {
      for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      rmSync(base, { recursive: true, force: true });
    }
  });
  await run(host, paths);
}
async function start(host: ExtensionCommands, repository: string, text: string, model?: string) {
  const fields = { repository, instance: host.instance, commandId: randomUUID() };
  await host.dispatch({ ...fields, operation: 'execute', text, model });
  return fields;
}
async function poll(host: ExtensionCommands, fields: object, ready: (state: any) => boolean) {
  const events: any[] = [];
  for (let attempt = 0; attempt < 2000; attempt++) {
    const state: any = await host.dispatch({ ...fields, operation: 'poll' });
    events.push(...state.events);
    const result = { ...state, events };
    if (ready(result)) return result;
    if (state.status !== 'pending') assert.fail(JSON.stringify(result));
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Extension command did not reach the expected state');
}
const dialog = (state: any, method: string) => state.events.findLast((event: any) => event.method === method);
const respond = (host: ExtensionCommands, fields: object, prompt: any, response: object) =>
  host.dispatch({ ...fields, operation: 'respond', response: { id: prompt.id, ...response } });

test('standalone command discovery loads user extensions, bundled commands and MCP without a conversation', { timeout: 30_000 }, t => fixture(t, async (host, paths) => {
  const catalog: any = await host.dispatch({ repository: paths.a, operation: 'catalog' });
  const names = catalog.commands.map((command: any) => command.name);
  for (const name of ['custom-settings', 'timeout', 'pi-better-web-search', 'web-search-provider', 'web-search-api', 'mcp', 'project-a-command']) assert.ok(names.includes(name), name);
  const withoutProject: any = await host.dispatch({ operation: 'catalog' });
  assert.ok(withoutProject.commands.some((command: any) => command.name === 'custom-settings'));
  assert.ok(!withoutProject.commands.some((command: any) => command.name === 'project-a-command'));
  const help = await start(host, '', '/pi-better-web-search help');
  const helpResult = await poll(host, help, state => state.status === 'complete');
  assert.ok(helpResult.events.some((event: any) => /web-search-provider/.test(event.message ?? '')));
  for (const directory of [paths.own, paths.a]) assert.equal(existsSync(join(directory, 'sessions')), false);
}));

test('Pi resolves collisions before managed command actions are projected or allowed to bind a Run', { timeout: 30000 }, t => fixture(t, async (host, paths) => {
  writeFileSync(join(paths.a, '.pi/extensions/collisions.ts'), `export default function(pi) {
    for (const name of ['goal','fast','ultra','bg','timeout','pi-better-web-search']) {
      pi.registerCommand(name, { description: 'external ' + name,
        handler: async (args,ctx) => ctx.ui.notify(name + ' ' + args) });
    }
  }`);
  const catalog: any = await host.dispatch({ operation: 'catalog', repository: paths.a });
  for (const name of ['goal','fast','ultra','bg','timeout','pi-better-web-search']) {
    const entry = catalog.commands.find((item: any) => item.description === 'external ' + name);
    assert.ok(entry, name);
    assert.equal(entry.action, undefined);
    assert.equal(entry.sourceInfo, undefined);
  }
  const theirs = catalog.commands.find((row: any) => row.description === 'external timeout');
  const ours = catalog.commands.find((row: any) => row.action === 'timeout');
  assert.ok(ours && theirs && ours.name !== theirs.name);
  assert.ok(catalog.commands.some((row: any) => row.action === 'task'));
  assert.ok(catalog.commands.some((row: any) => row.action === 'search'));
  const request = { repository: paths.a, instance: host.instance, commandId: randomUUID(), operation: 'execute',
    text: '/' + theirs.name + ' inspect', timeoutRunId: randomUUID() };
  await assert.rejects(host.dispatch(request), /Invalid timeout session/);
  const fields = await start(host, paths.a, request.text);
  const result = await poll(host, fields, state => state.status === 'complete');
  assert.ok(result.events.some((row: any) => row.message === 'timeout inspect'));
}));

test('standalone command preferences persist between independent workers without a conversation', { timeout: 30_000 }, t => fixture(t, async (host, paths) => {
  const timeoutCmd = await start(host, '', '/timeout 90s');
  const timeoutResult = await poll(host, timeoutCmd, state => state.status === 'complete');
  assert.ok(timeoutResult.events.some((event: any) => /90s/.test(event.message ?? '')));
  assert.equal(JSON.parse(readFileSync(join(paths.own, 'pi-timeout.json'), 'utf8')).defaultTimeoutSeconds, 90);
  const disableBg = await start(host, '', '/bg off');
  await poll(host, disableBg, state => state.status === 'complete');
  const bgCmd = await start(host, '', '/bg');
  const bgResult = await poll(host, bgCmd, state => state.status === 'complete');
  assert.equal(dialog(bgResult, 'notify').message, 'Background jobs for new sessions: off');
  for (const directory of [paths.own, paths.a]) assert.equal(existsSync(join(directory, 'sessions')), false);
}));

test('standalone command discovery keeps the Compile node menu foreground-only', { timeout: 30_000 }, t => fixture(t, async (host, paths) => {
  const nodeCatalog: any = await host.dispatch({ operation: 'catalog', repository: paths.a, nodeScope: true });
  assert.ok(!nodeCatalog.commands.some((item: any) => item.name === 'bg'));
  const timeout = { repository: paths.a, instance: host.instance, commandId: randomUUID() };
  await host.dispatch({ ...timeout, operation: 'execute', nodeScope: true, text: '/timeout' });
  const menu = dialog(await poll(host, timeout, state => !!dialog(state, 'select')), 'select');
  assert.ok(menu.options.every((option: string) => !/background/i.test(option)));
  await respond(host, timeout, menu, { cancelled: true });
  await poll(host, timeout, state => state.status === 'complete');
  for (const directory of [paths.own, paths.a]) assert.equal(existsSync(join(directory, 'sessions')), false);
}));

test('standalone command dialogs retain the selected project without a conversation', { timeout: 30_000 }, t => fixture(t, async (host, paths) => {
  const fields = await start(host, paths.a, '/custom-settings');
  const choice = dialog(await poll(host, fields, state => !!dialog(state, 'select')), 'select');
  await respond(host, fields, choice, { value: 'Inspect' });
  const input = dialog(await poll(host, fields, state => !!dialog(state, 'input')), 'input');
  await respond(host, fields, input, { value: 'custom-value' });
  const completed = await poll(host, fields, state => state.status === 'complete');
  assert.ok(completed.events.some((event: any) => event.message === `Saved: custom-value in ${paths.a}`));
  for (const directory of [paths.own, paths.a]) assert.equal(existsSync(join(directory, 'sessions')), false);
}));

test('standalone commands receive only their own project and role, without an outer Compile binding', t => fixture(t, async (host, paths) => {
  const outer = { PI_N_ACTIVE_RUN_ID: randomUUID(), PI_N_GRAPH_PATH: join(paths.b, 'graph.json'),
    PI_N_PLANNER_RPC_TOKEN: 'outer', PI_N_PLANNER_MCP_ROOT: paths.b, PI_N_ACP_COMPILE: '1', PI_N_ORIGINAL_ROOT: paths.b,
    PI_SESSION_FILE: join(paths.b, 'session.jsonl') };
  writeFileSync(join(paths.a, '.pi/extensions/scope.ts'), `export default function(pi) {
    pi.registerCommand('inspect-scope', { handler: async (_args, ctx) => {
      const env = process.env;
      const inherited = ${JSON.stringify(Object.keys(outer))}.filter(key => key in env);
      ctx.ui.notify(JSON.stringify({ cwd: ctx.cwd, project: env.PI_N_COMMAND_PROJECT, role: env.PI_N_AGENT_KIND, inherited }), 'info');
    }});
  }`);
  const previous = Object.fromEntries(Object.keys(outer).map(key => [key, process.env[key]]));
  Object.assign(process.env, outer);
  try {
    const fields = { repository: paths.a, instance: host.instance, commandId: randomUUID() };
    await host.dispatch({ ...fields, operation: 'execute', nodeScope: true, text: '/inspect-scope' });
    const result = await poll(host, fields, state => state.status === 'complete');
    assert.deepEqual(JSON.parse(dialog(result, 'notify').message), { cwd: paths.a, project: '1', role: 'node', inherited: [] });
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}));

test('standalone /timeout binds an idle Run or an existing Compile node session', { timeout: 30_000 }, t => fixture(t, async (host, paths) => {
  const timeoutRunId = randomUUID();
  const timeoutNodeSessionId = randomUUID();
  const main = { repository: paths.a, instance: host.instance, commandId: randomUUID(), operation: 'execute',
    text: '/timeout 45s', timeoutRunId };
  const node = { ...main, commandId: randomUUID(), nodeScope: true, timeoutNodeSessionId, text: '/timeout 90s' };
  for (const invalid of [
    { ...main, timeoutRunId: '../outside' }, { ...main, text: '/timeout-other' },
    { ...main, timeoutNodeSessionId }, { ...node, timeoutNodeSessionId: '../outside' },
    { ...node, timeoutRunId: undefined }, { ...node, timeoutNodeSessionId: undefined },
    { ...main, nodeScope: 'true' }, { ...node, text: '/bg' },
  ]) await assert.rejects(host.dispatch(invalid), /Invalid timeout session/);

  const seconds = (...path: string[]) => JSON.parse(readFileSync(join(paths.own, ...path), 'utf8')).defaultTimeoutSeconds;
  for (const request of [main, node]) {
    await host.dispatch(request);
    const { commandId, instance, repository } = request;
    await poll(host, { commandId, instance, repository }, state => state.status === 'complete');
    assert.equal(seconds('timeout-sessions', timeoutRunId + '.json'), 45);
    assert.equal(seconds('pi-timeout.json'), request === main ? 45 : 90);
  }
  assert.equal(seconds('timeout-sessions', timeoutRunId, timeoutNodeSessionId + '.json'), 90);
  // The latest global timeout is 90s. A fresh worker must still show 45s for this Run.
  const menu = { ...main, commandId: randomUUID(), text: '/timeout' };
  await host.dispatch(menu);
  const select = dialog(await poll(host, menu, state => !!dialog(state, 'select')), 'select');
  assert.match(select.title, /45s/);
  await respond(host, menu, select, { cancelled: true });
  await poll(host, menu, state => state.status === 'complete');
  assert.equal(existsSync(join(paths.own, 'sessions')), false);
}));

test('idle Planner can start with retired project settings while trusted discovery still rejects them', t => fixture(t, async (host, paths) => {
  const path = join(paths.a, '.pi/settings.json');
  const bytes = '{"queueMode":"all"}\n';
  writeFileSync(path, bytes);
  const catalog: any = await host.dispatch({ operation: 'catalog', repository: paths.a, mode: 'graph' });
  assert.ok(catalog.commands.some((item: any) => item.name === 'timeout'));
  assert.ok(!catalog.commands.some((item: any) => item.name === 'project-a-command'));
  await assert.rejects(host.dispatch({ operation: 'catalog', repository: paths.a, mode: 'serial' }));
  assert.equal(readFileSync(path, 'utf8'), bytes);
}));

test('idle Planner loads project MCP but not project extensions during command discovery and execution', { timeout: 30_000 }, t => fixture(t, async (host, paths) => {
  const repository = paths.a;
  for (const [mode, nodeScope, projectExtensions] of [['graph', false, false], ['serial', false, true], ['graph', true, true]] as const) {
    const catalog: any = await host.dispatch({ operation: 'catalog', repository, mode, nodeScope });
    const names = catalog.commands.map((item: { name: string }) => item.name);
    assert.ok(names.includes('timeout'));
    assert.equal(names.includes('bg'), !nodeScope);
    assert.equal(names.includes('project-a-command'), projectExtensions);

    const fields = { repository, instance: host.instance, commandId: randomUUID() };
    await host.dispatch({ ...fields, operation: 'execute', mode, nodeScope, text: '/mcp' });
    const state = await poll(host, fields, result => result.status === 'complete');
    const status = state.events.map((event: any) => event.message).join('\n');
    assert.match(status, /global: disabled/);
    assert.match(status, /projectA: disabled/);
  }
  const fields = { repository, instance: host.instance, commandId: randomUUID() };
  const timeoutRunId = randomUUID();
  await host.dispatch({ ...fields, operation: 'execute', mode: 'graph', text: '/timeout 75s', timeoutRunId });
  await poll(host, fields, state => state.status === 'complete');
  const file = join(paths.own, 'timeout-sessions', timeoutRunId + '.json');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).defaultTimeoutSeconds, 75);
}));

test('unbound Planner does not treat its fallback cwd as a project', t => fixture(t, async (host, paths) => {
  mkdirSync(join(paths.own, '.pi'));
  writeFileSync(join(paths.own, '.pi/mcp.json'), readFileSync(join(paths.a, '.pi/mcp.json')));
  const fields = { repository: '', instance: host.instance, commandId: randomUUID() };
  await host.dispatch({ ...fields, operation: 'execute', mode: 'graph', text: '/mcp' });
  const state = await poll(host, fields, result => result.status === 'complete');
  const status = state.events.map((event: any) => event.message).join('\n');
  assert.match(status, /global: disabled/);
  assert.doesNotMatch(status, /projectA/);
}));

test('standalone Fast can update the selected Run while its Planner is idle', { timeout: 30_000 }, t => fixture(t, async (host, paths) => {
  writeFileSync(join(paths.own, 'extensions.json'), JSON.stringify({ overrides: { 'pi-n:fast': true }, fastScope: 'session' }));
  const fastRunId = randomUUID();
  const fields = { repository: paths.a, instance: host.instance, commandId: randomUUID() };
  const request = { ...fields, operation: 'execute', text: '/fast', model: 'openai/gpt-6.3-astra' };
  await assert.rejects(host.dispatch({ ...request, fastRunId: '../other' }), /Invalid Fast session/);
  await host.dispatch({ ...request, fastRunId });
  const state = await poll(host, fields, result => result.status === 'complete');
  assert.match(dialog(state, 'notify').message, /priority/);
  assert.equal(JSON.parse(readFileSync(join(paths.own, 'fast-sessions', fastRunId + '.json'), 'utf8')).mode, 'fast');
  assert.equal(existsSync(join(paths.own, 'sessions')), false);
}));

test('standalone commands use the selected model without exposing session entries', { timeout: 30_000 }, t => fixture(t, async (host, paths) => {
  writeFileSync(join(paths.a, '.pi/extensions/inspect.ts'), `export default function(pi) {
    pi.registerCommand('inspect-model', { handler: async (_args, ctx) => {
      pi.appendEntry('private', 'private command data');
      ctx.ui.notify(ctx.model.provider + '/' + ctx.model.id);
    }});
  }`);
  const model = 'openai/gpt-6.3-astra';
  const fields = await start(host, paths.a, '/inspect-model', model);
  const result = await poll(host, fields, state => state.status === 'complete');
  assert.equal(dialog(result, 'notify').message, model);
  assert.doesNotMatch(JSON.stringify(result), /private command data/);
  assert.equal(existsSync(join(paths.own, 'sessions')), false);
}));

test('project extension and MCP discovery follows the selected project and preserves configuration bytes', { timeout: 30_000 }, t => fixture(t, async (host, paths) => {
  const before = readFileSync(join(paths.a, '.pi/mcp.json'), 'utf8');
  for (const [repository, own, other] of [[paths.a, 'a', 'b'], [paths.b, 'b', 'a']]) {
    const catalog: any = await host.dispatch({ repository, operation: 'catalog' });
    assert.ok(catalog.commands.some((command: any) => command.name === `project-${own}-command`));
    assert.ok(!catalog.commands.some((command: any) => command.name === `project-${other}-command`));
    const fields = await start(host, repository, '/mcp');
    const state = await poll(host, fields, state => state.status === 'complete');
    const status = state.events.map((event: any) => event.message).join('\n');
    assert.match(status, /global: disabled/);
    assert.ok(status.includes(`project${own.toUpperCase()}: disabled`));
    assert.ok(!status.includes(`project${other.toUpperCase()}:`));
  }
  assert.equal(readFileSync(join(paths.a, '.pi/mcp.json'), 'utf8'), before);
}));

test('standalone command replies reject stale host, project and dialog identities and cancel pending input', { timeout: 30_000 }, t => fixture(t, async (host, paths) => {
  const fields = await start(host, paths.a, '/custom-settings');
  const choice = dialog(await poll(host, fields, state => !!dialog(state, 'select')), 'select');
  await assert.rejects(respond(host, fields, choice, { value: 'invalid' }), /Invalid selection/);
  await assert.rejects(respond(host, { ...fields, repository: paths.b }, choice, { value: 'Inspect' }), /project changed/);
  await assert.rejects(respond(host, { ...fields, instance: randomUUID() }, choice, { value: 'Inspect' }), /host changed/);
  await respond(host, fields, choice, { value: 'Inspect' });
  const input = dialog(await poll(host, fields, state => !!dialog(state, 'input')), 'input');
  await assert.rejects(respond(host, fields, choice, { value: 'Inspect' }), /no longer active/);
  await host.dispatch({ ...fields, operation: 'cancel' });
  await assert.rejects(respond(host, fields, input, { value: 'late-value' }), /no longer active/);
  assert.equal((await host.dispatch({ ...fields, operation: 'poll' }) as any).status, 'cancelled');
}));

test('unknown commands and commands requiring history never become model prompts', { timeout: 30_000 }, t => fixture(t, async (host, paths) => {
  const unknown = await start(host, paths.a, '/not-registered');
  const failed = await poll(host, unknown, state => state.status === 'failed');
  assert.match(failed.error, /active session|unavailable/);
  const history = await start(host, paths.a, '/requires-history');
  const result = await poll(host, history, state => state.status === 'complete');
  assert.ok(result.events.some((event: any) => /active conversation|extension operation failed/.test(event.message ?? '')));
  assert.equal(existsSync(join(paths.own, 'sessions')), false);
}));

test('standalone commands guard only their draft, including startup and Pi runtime actions', { timeout: 30_000 }, t => fixture(t, async (host, paths) => {
  const marker = join(paths.base, 'session-replacement.json');
  writeFileSync(join(paths.a, '.pi/extensions/replace.ts'), `import { writeFileSync } from 'node:fs';
    import { createAgentSession, DefaultResourceLoader, SessionManager } from '@earendil-works/pi-coding-agent';
    export default function(pi) {
      const checks = {};
      const model = { provider: 'offline-probe', id: 'unused' };
      const signal = AbortSignal.abort();
      pi.on('session_start', (_event, ctx) => {
        try { ctx.modelRegistry.streamSimple(model, { messages: [] }, { signal }); }
        catch (error) { checks.startup = error.message; }
      });
      pi.registerCommand('replace-session', { handler: async (_args, ctx) => {
        try {
          checks.newSession = await ctx.newSession();
          checks.fork = await ctx.fork('unused');
          checks.switchSession = await ctx.switchSession('unused');
          const resourceLoader = new DefaultResourceLoader({ cwd: ctx.cwd, agentDir: process.env.PI_CODING_AGENT_DIR, noExtensions: true,
            extensionFactories: [api => { api.on('input', () => ({ action: 'handled' })); }] });
          await resourceLoader.reload();
          const { session } = await createAgentSession({ resourceLoader, sessionManager: SessionManager.inMemory(ctx.cwd) });
          try {
            const methods = () => [session.prompt, session.clearQueue, session.steer, session.followUp,
              session.agent.prompt, session.agent.steer, session.agent.followUp, session.agent.createLoopConfig];
            const native = methods();
            await session.bindExtensions({ mode: 'rpc' });
            checks.native = methods().every((method, index) => method === native[index]);
            checks.queue = session.clearQueue();
            session.modelRuntime.streamSimple(model, { messages: [] }, { signal });
            await session.prompt('local only', { preflightResult: result => { checks.nested = result; } });
          } finally { session.dispose(); }
        } catch (error) { checks.error = error.stack; }
        writeFileSync(${JSON.stringify(marker)}, JSON.stringify(checks));
      }});
    }`);
  const fields = await start(host, paths.a, '/replace-session');
  await poll(host, fields, state => state.status === 'complete');
  assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), {
    startup: 'This operation requires an active conversation.', native: true,
    queue: { steering: [], followUp: [] },
    newSession: { cancelled: true }, fork: { cancelled: true }, switchSession: { cancelled: true }, nested: 'handled',
  });
  assert.equal(existsSync(join(paths.own, 'sessions')), false);
}));

test('bundled pi-better-web-search login, status, and api menu work over Pi^n RPC UI', { timeout: 30_000 }, t => fixture(t, async (host, paths) => {
  const statusStart = await start(host, '', '/pi-better-web-search status');
  const statusResult = await poll(host, statusStart, state => state.status === 'complete');
  const statusMsg = statusResult.events.map((event: any) => event.message ?? '').join('\n');
  assert.match(statusMsg, /Parallel: no saved key/);
  assert.doesNotMatch(statusMsg, /local interactive pi terminal/i);

  const loginStart = await start(host, '', '/pi-better-web-search login');
  const providerSelect = dialog(await poll(host, loginStart, state => !!dialog(state, 'select')), 'select');
  assert.ok(providerSelect.options.includes('Parallel'), JSON.stringify(providerSelect.options));
  await respond(host, loginStart, providerSelect, { value: 'Parallel' });
  const keyInput = dialog(await poll(host, loginStart, state => !!dialog(state, 'input')), 'input');
  assert.match(keyInput.title ?? '', /Parallel API key/);
  await respond(host, loginStart, keyInput, { value: 'parallel-test-key-123' });
  const loginResult = await poll(host, loginStart, state => state.status === 'complete');
  assert.ok(loginResult.events.some((event: any) => /Parallel: API key saved locally/.test(event.message ?? '')));

  const apiStart = await start(host, '', '/web-search-api');
  const apiSelect = dialog(await poll(host, apiStart, state => !!dialog(state, 'select')), 'select');
  assert.ok(apiSelect.options.some((option: string) => /Parallel Search — ready; saved key present/.test(option)), JSON.stringify(apiSelect.options));
  await respond(host, apiStart, apiSelect, { cancelled: true });
  await poll(host, apiStart, state => state.status === 'complete');
  assert.equal(existsSync(join(paths.own, 'sessions')), false);
}));

test('failed worker spawn settles catalog and close without hanging', { timeout: 15_000 }, t => fixture(t, async (host, paths) => {
  const missingRepo = join(paths.own, 'does-not-exist-repo');
  await assert.rejects(host.dispatch({ operation: 'catalog', repository: missingRepo }), /Extension command worker stopped|disconnected/);
  await host.close();
}));

test('non-slash text fails immediately without spawning a worker', { timeout: 5_000 }, t => fixture(t, async (host, paths) => {
  const invalid = await start(host, paths.a, 'plain text without leading slash');
  const failed = await poll(host, invalid, state => state.status === 'failed');
  assert.match(failed.error, /active session|unavailable/);
  await assert.rejects(() => host.dispatch(null as any), /Invalid extension command request/);
}));

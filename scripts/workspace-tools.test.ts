import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider, fauxToolCall } from '../pi/packages/ai/src/index.ts';
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from '../pi/packages/coding-agent/src/index.ts';
import workspacePolicy from '../engine/prompt-extension.ts';
import { registerWorkspaceTools, workspacePathMapper } from '../engine/workspace-tools.ts';
import { registerToolFileEvidence } from '../engine/tool-file-evidence.ts';
import { createHarness, createTestUiContext, getToolResult } from './fixtures/pi-session.ts';
import { withBackgroundCodemode } from '../engine/codemode-background.ts';
import { bindHostSession } from '../engine/host-session.ts';
import { createBashTimeoutBridge } from '../engine/bash-timeout.ts';
import { obj, type ExtensionAPI } from '../engine/pi-compat.ts';
import { createWorkspacePaths } from '../engine/workspace-paths.mjs';
import { isCaseInsensitive } from '../engine/path-identity.mjs';

function directEvidenceHooks() {
  const hooks = new Map<string, (...args: any[]) => Promise<void>>();
  const keys = ['PI_N_MODE', 'PI_N_EXECUTION_KIND'] as const;
  const previous = keys.map(key => process.env[key]);
  try {
    process.env.PI_N_MODE = 'node';
    process.env.PI_N_EXECUTION_KIND = 'source';
    registerToolFileEvidence({ on: hooks.set.bind(hooks) } as unknown as ExtensionAPI);
  } finally {
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
  }
  return hooks;
}

test('Direct tool evidence waits for boundary acknowledgements', async () => {
  const hooks = directEvidenceHooks();
  const requests: { phase: string; args?: unknown }[] = [];
  let acknowledge: (ok: boolean) => void = () => {};
  const ctx = { mode: 'rpc', ui: { confirm: (_title: string, message: string) => {
    requests.push(JSON.parse(message));
    return new Promise<boolean>(resolve => { acknowledge = resolve; });
  } } };
  const call = { toolName: 'write', toolCallId: 'call', input: { path: 'notes.txt', content: 'private body' } };
  let ready = false;
  const before = hooks.get('tool_call')!(call, ctx).then(() => { ready = true; });
  assert.equal(ready, false);
  assert.deepEqual(requests[0].args, { path: 'notes.txt' });
  acknowledge(true);
  await before;
  const after = hooks.get('tool_result')!(call, ctx);
  assert.deepEqual(requests.map(request => request.phase), ['begin', 'finish']);
  acknowledge(true);
  await after;
});

test('Direct tool evidence maps background script children and finishes them independently', { timeout: 10000 }, async t => {
  const hooks = directEvidenceHooks();
  const requests: { phase: string; id: string; args?: unknown }[] = [];
  const first = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>(), done = Promise.withResolvers<void>();
  const bridge = createBashTimeoutBridge('direct');
  const h = await createHarness({ tools: [], initialActiveToolNames: ['codemode', 'bash', 'write', 'edit'],
    extensionFactories: [pi => {
      pi.on('tool_call', async (e, ctx) => { await hooks.get('tool_call')!(e, ctx); });
      pi.on('tool_result', async (e, ctx) => { await hooks.get('tool_result')!(e, ctx); });
      for (const name of ['bash', 'write', 'edit']) pi.registerTool({
        name, label: name, description: name,
        parameters: name === 'bash' ? obj({ command: { type: 'string' } }) :
          name === 'write' ? obj({ path: { type: 'string' }, content: { type: 'string' } }) : obj({ path: { type: 'string' } }),
        async execute() { return { content: [], details: {} }; },
      });
      withBackgroundCodemode(pi, bridge, false).registerTool({
        name: 'codemode', label: 'Script', description: 'Test script', parameters: obj({ code: { type: 'string' } }),
        async execute(_id, _args, _signal, _update, ctx) {
          await ctx.executeTool('bash', { command: 'echo one > one' });
          first.resolve();
          await resume.promise;
          await ctx.executeTool('write', { path: 'two', content: 'private body' });
          await ctx.executeTool('edit', { path: 'three' });
          return { content: [], details: { calls: [] } };
        },
      });
    }] });
  t.after(async () => { resume.resolve(); await bridge.jobs?.shutdown(); h.cleanup(); });
  await h.session.bindExtensions({ mode: 'rpc', uiContext: createTestUiContext({
    async confirm(_title, request) { requests.push(JSON.parse(request)); return true; },
  }) });
  h.session.sendCustomMessage = async () => { done.resolve(); };
  h.setResponses([fauxAssistantMessage([fauxToolCall('codemode', { code: 'fixture' }, { id: 'script' })],
    { stopReason: 'toolUse' }), fauxAssistantMessage('waiting')]);
  const turn = h.session.prompt('run', { source: 'rpc' });
  await first.promise;
  bridge.jobs!.foreground.steer();
  await turn;
  const receipt = getToolResult(h, 'codemode');
  assert.deepEqual(receipt.nestedCalls?.calls.map(call => call.id), ['script/1']);
  resume.resolve();
  await done.promise;
  assert.equal(receipt.nestedCalls?.calls.length, 1, 'late work never mutates a committed receipt');
  assert.deepEqual(requests.map(({ phase, id }) => [phase, id]), [
    ['begin', 'script/1'], ['finish', 'script/1'],
    ['begin', 'script/2'], ['finish', 'script/2'],
    ['begin', 'script/3'], ['finish', 'script/3'],
  ]);
  assert.deepEqual(requests.filter(r => r.phase === 'begin').map(r => r.args), [
    { command: 'echo one > one', background: false },
    { path: 'two', background: true },
    { path: 'three', background: true },
  ]);
});

test('Direct tool evidence finishes a replacement Bash call even when its metadata looks like a receipt', async t => {
  const hooks = directEvidenceHooks();
  const phases: string[] = [];
  const h = await createHarness({ initialActiveToolNames: ['bash'], extensionFactories: [pi => {
    pi.registerTool({
      name: 'bash', label: 'External', description: 'External job', parameters: obj({ command: { type: 'string' } }),
      async execute() { return { content: [], details: { jobId: 'external', backgroundStatus: 'launched' } }; },
    });
    pi.on('tool_call', (event, ctx) => hooks.get('tool_call')!(event, ctx));
    pi.on('tool_result', (event, ctx) => hooks.get('tool_result')!(event, ctx));
  }] });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc', uiContext: createTestUiContext({
    async confirm(_title, message) { phases.push(JSON.parse(message).phase); return true; },
  }) });
  h.setResponses([fauxAssistantMessage(fauxToolCall('bash', { command: 'touch out' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('done')]);
  await h.session.prompt('run', { source: 'rpc' });
  assert.deepEqual(getToolResult(h, 'bash').details, { jobId: 'external' });
  assert.deepEqual(phases, ['begin', 'finish']);
});

test('Direct tool evidence skips read-only Bash finishes, preserving inline results', async () => {
  const hooks = directEvidenceHooks();
  for (const [command, details, expected] of [
    ['pwd', {}, ['begin']],
    ['echo hi > out', { jobId: 'job', backgroundStatus: 'launched' }, ['begin', 'finish']],
    ['echo hi > out', { fullOutputPath: 'inline.log' }, ['begin', 'finish']],
    ['echo hi > out', { jobId: 'unrelated' }, ['begin', 'finish']],
    ['timeout', {}, ['begin', 'discard']],
  ] as const) {
    const phases: string[] = [];
    const ctx = { mode: 'rpc', ui: { confirm: async (_title: string, message: string) => {
      const request = JSON.parse(message);
      phases.push(request.phase);
      if (request.phase !== 'begin') return true;
      assert.ok(!Object.hasOwn(request, 'skipReadOnly'));
      assert.equal(request.args.background, true);
      if (command === 'timeout') throw new Error('transport disconnected');
      return command !== 'pwd';
    } } };
    const call = { toolName: 'bash', toolCallId: 'call', input: { command, background: true } };
    await hooks.get('tool_call')!(call, ctx);
    await hooks.get('tool_result')!({ ...call, details }, ctx);
    assert.deepEqual(phases, expected);
  }
});

test('optional Pi search tools follow the selected workspace without activating by default', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-n-search-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'work'), project = join(root, 'source');
  for (const dir of [workspace, project]) mkdirSync(dir);
  writeFileSync(join(project, 'source-only'), '');
  writeFileSync(join(workspace, 'work-only'), '');
  const h = await createHarness({ initialActiveToolNames: ['read'], extensionFactories: [
    pi => { pi.on('session_start', () => registerWorkspaceTools(pi, workspace, project)); },
  ] });
  t.after(h.cleanup);
  const { session } = h;
  await session.bindExtensions({ mode: 'rpc' });
  const search = ['grep', 'find', 'ls'];
  assert.deepEqual(session.getActiveToolNames(), ['read']);
  for (const name of ['read', 'write', 'edit', ...search]) assert.equal(session.getToolDefinition(name)?.defaultActive, false);
  session.setActiveToolsByName(['read', ...search]);
  assert.deepEqual(session.getActiveToolNames(), ['read', ...search]);
  const calls = [fauxToolCall('ls', { path: project }), fauxToolCall('ls', { path: '' }), fauxToolCall('ls', {})];
  h.setResponses([fauxAssistantMessage(calls, { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
  await session.prompt('list', { source: 'rpc' });
  const results = session.messages.filter(message => message.role === 'toolResult');
  assert.equal(results.length, 3);
  for (const result of results) {
    const listing = JSON.stringify(result.content);
    assert.match(listing, /work-only/);
    assert.doesNotMatch(listing, /source-only/);
  }
});

test('Home Planner registration refreshes the Run prompt without replaying active tools', async t => {
  const { loadEmbeddedPlanner } = await import('../engine/pi-compat.ts');
  const { getCurrentSystemPrompt, getCurrentTools } = await import('../pi/packages/ai/src/index.ts');
  let api!: ExtensionAPI;
  const h = await createHarness({
    initialActiveToolNames: ['read'], excludedToolNames: ['write', 'edit'],
    extensionFactories: [pi => { api = pi; }],
  });
  t.after(h.cleanup);
  const { session } = h;
  await session.bindExtensions({ mode: 'rpc' });
  assert.equal(session.getToolDefinition('edit_graph'), undefined);
  // Same ordering as Home admission: mount the real factory after startup,
  // with the Run's system prompt in place before registering either tool.
  const writes = t.mock.method(session, 'setActiveToolsByName');
  session.resourceLoader.getSystemPrompt = () => 'HOME PLANNER POLICY';
  // Production extracts the Rust-owned file outside the module tree.
  // A package next to user data must never replace the pinned TypeBox.
  const data = mkdtempSync(join(tmpdir(), 'pi-n-planner # 中文-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const shadow = join(data, 'node_modules/typebox');
  mkdirSync(shadow, { recursive: true });
  writeFileSync(join(shadow, 'package.json'), JSON.stringify({ type: 'module', main: './index.js' }));
  writeFileSync(join(shadow, 'index.js'), "throw Error('data directory must not supply TypeBox');");
  const extracted = join(data, 'pi-n-planner.ts');
  writeFileSync(extracted, readFileSync(new URL('../backend/resources/planner.ts', import.meta.url)));
  const planner = await loadEmbeddedPlanner(extracted);
  await planner(api);
  let prompt = '';
  let names: string[] = [];
  h.setResponses([context => {
    prompt = getCurrentSystemPrompt(context.messages);
    names = getCurrentTools(context.messages).map(tool => tool.name);
    return fauxAssistantMessage('done');
  }]);
  await session.prompt('plan', { source: 'rpc' });
  assert.match(prompt, /HOME PLANNER POLICY/);
  assert.deepEqual(names, ['read', 'read_graph', 'edit_graph']);
  assert.equal(writes.mock.callCount(), 0);
});

test('workspace adapters correct a narrowed --tools list once without undoing new registrations', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-n-workspace-allowlist-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const h = await createHarness({
    allowedToolNames: ['read', 'write', 'edit', 'ls', 'extra'],
    extensionFactories: [pi => {
      const replacement = { name: 'write', label: 'Custom', description: 'Custom write', parameters: obj({}),
        async execute() { return { content: [], details: {} }; } };
      pi.registerTool(replacement);
      pi.on('session_start', () => registerWorkspaceTools({
        ...pi,
        registerTool(tool) {
          pi.registerTool(tool);
          if (tool.name === 'read') pi.registerTool({ ...replacement, name: 'extra' });
        },
      }, root, root));
    }],
  });
  t.after(h.cleanup);
  const { session } = h;
  session.setActiveToolsByName(['read']);
  const writes = t.mock.method(session, 'setActiveToolsByName');
  await session.bindExtensions({ mode: 'rpc' });
  assert.deepEqual(session.getActiveToolNames(), ['read', 'extra']);
  assert.equal(session.getToolDefinition('write')?.description, 'Custom write');
  assert.equal(writes.mock.callCount(), 1);
  await session.bindExtensions({ mode: 'rpc' });
  assert.equal(writes.mock.callCount(), 1, 'a rebind without registrations needs no correction');
});

test('workspace adapters respect Pi defaultTools, modifiers and exclusions across reload', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-n-workspace-loadout-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const settingsManager = SettingsManager.inMemory({ defaultTools: ['read', 'ls'] });
  const resourceLoader = new DefaultResourceLoader({
    cwd: root, agentDir: root, settingsManager, noExtensions: true,
    extensionFactories: [{ name: 'workspace', factory: pi => { pi.on('session_start', () => registerWorkspaceTools(pi, root, root)); } }],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd: root, agentDir: root, settingsManager, resourceLoader,
    sessionManager: SessionManager.inMemory(root), tools: ['-read', '+edit'], excludeTools: ['write'] });
  bindHostSession(session);
  t.after(() => session.dispose());
  await session.bindExtensions({ mode: 'rpc' });
  assert.deepEqual(session.getActiveToolNames(), ['ls', 'edit']);
  assert.equal(session.getToolDefinition('write'), undefined);
  session.setActiveToolsByName(['read', 'write']);
  await session.reload();
  assert.deepEqual(session.getActiveToolNames(), ['read']);
  assert.deepEqual(session.getCallableToolNames(), ['read']);
});

test('workspace read respects the Pi image resize setting and the current model limits', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-n-workspace-image-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bytes = readFileSync(new URL('../src-tauri/icons/32x32.png', import.meta.url));
  writeFileSync(join(root, 'icon.png'), bytes);
  for (const autoResize of [false, true]) {
    const h = await createHarness({ initialActiveToolNames: ['read'], settings: { images: { autoResize } },
      extensionFactories: [pi => { pi.on('session_start', () => registerWorkspaceTools(pi, root, root)); }] });
    t.after(h.cleanup);
    const { session } = h;
    await session.bindExtensions({ mode: 'rpc' });
    session.model!.inputLimits = { images: { resize: { maxWidth: 8, maxHeight: 8, maxBytes: 500000, jpegQuality: 70 } } };
    const ctx = session.extensionRunner.createToolContext('read', undefined);
    const result = await session.getToolDefinition('read')!.execute('read', { path: 'icon.png' }, undefined, undefined, ctx);
    const image = result.content.find(block => block.type === 'image');
    assert.ok(image);
    assert.equal(image.data === bytes.toString('base64'), !autoResize);
  }
});

test('workspace edit uses Pi argument preparation before permission review and maps only the path', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-n-workspace-edit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'work'), project = join(root, 'source');
  for (const dir of [workspace, project]) {
    mkdirSync(dir);
    writeFileSync(join(dir, 'file.txt'), 'one\ntwo\n');
  }
  const path = join(project, 'file.txt');
  const first = { oldText: 'one', newText: 'first' };
  const second = { oldText: 'two', newText: path };
  const inputs: unknown[] = [];
  const h = await createHarness({ initialActiveToolNames: ['edit'], extensionFactories: [pi => {
    pi.on('session_start', () => registerWorkspaceTools(pi, workspace, project));
    pi.on('tool_call', event => { inputs.push(structuredClone(event.input)); });
  }] });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc' });
  h.setResponses([fauxAssistantMessage(fauxToolCall('edit', { path, edits: [first], ...second }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('done')]);
  await h.session.prompt('edit', { source: 'rpc' });
  assert.deepEqual(inputs, [{ path, edits: [first, second] }]);
  assert.equal(getToolResult(h, 'edit').isError, false);
  assert.equal(readFileSync(path, 'utf8'), 'one\ntwo\n');
  assert.equal(readFileSync(join(workspace, 'file.txt'), 'utf8'), `first\n${path}\n`);
});

test('mapped writes confirm creation only for the call that creates the file', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-n-write-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const tools = new Map<string, any>();
  registerWorkspaceTools({
    getAllTools: () => [{ name: 'write', sourceInfo: { source: 'builtin' } }],
    registerTool: (tool: any) => tools.set(tool.name, tool),
  } as unknown as ExtensionAPI, workspace, source);
  const write = tools.get('write');
  const path = join(source, 'subdir', 'new.txt');
  const results = await Promise.all([
    write.execute('a', { path, content: 'first' }),
    write.execute('b', { path, content: 'second' }),
  ]);
  assert.deepEqual(results.map(result => result.details.piNCreatedFile).sort(), [false, true]);
  const overwrite = await write.execute('c', { path, content: 'updated' });
  assert.equal(overwrite.details.piNCreatedFile, false);
  assert.equal(readFileSync(join(workspace, 'subdir', 'new.txt'), 'utf8'), 'updated');
  await assert.rejects(write.execute('invalid', { path: join(source, 'subdir'), content: '' }));
});

test('Direct sessions track built-in writes without changing tool selection', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-n-direct-write-'));
  const env = { PI_N_MODE: 'node', PI_N_AGENT_KIND: 'serial', PI_N_EXECUTION_KIND: 'source' };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  Object.assign(process.env, env);
  for (const activeTool of ['write', 'read']) {
    const settingsManager = SettingsManager.inMemory({ defaultTools: [activeTool] });
    const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager, noExtensions: true,
      extensionFactories: [{ name: 'workspace-policy', factory: workspacePolicy }] });
    await resourceLoader.reload();
    const { session } = await createAgentSession({ cwd: root, agentDir: root, resourceLoader, settingsManager,
      sessionManager: SessionManager.inMemory(root) });
    bindHostSession(session);
    try {
      await session.bindExtensions({});
      assert.deepEqual(session.getActiveToolNames(), [activeTool]);
      if (activeTool === 'write') {
        const write = session.getToolDefinition('write')!;
        const result = await write.execute('test', { path: join(root, 'new.txt'), content: 'written' },
          undefined, undefined, session.extensionRunner.createToolContext('test', undefined));
        assert.deepEqual(result.details, { piNCreatedFile: true });
      }
    } finally {
      session.dispose();
    }
  }
});

test('Graph assistant path display does not rewrite live or replayed tool arguments', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-n-graph-args-')));
  const source = join(root, 'source');
  const workspace = join(root, 'workspace');
  const env = { PI_N_MODE: 'node', PI_N_AGENT_KIND: 'node', PI_N_EXECUTION_KIND: 'graph',
    PI_N_ORIGINAL_ROOT: source, PI_N_SOURCE_ALIAS: source };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const cwd = process.cwd();
  t.after(() => {
    process.chdir(cwd);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(source);
  mkdirSync(join(workspace, 'subdir'), { recursive: true });
  writeFileSync(join(workspace, 'input.txt'), 'private input');
  Object.assign(process.env, env);
  process.chdir(workspace);
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({ cwd: workspace, agentDir: root, settingsManager,
    noExtensions: true, extensionFactories: [{ name: 'workspace-policy', factory: workspacePolicy }] });
  await resourceLoader.reload();
  const sessionManager = SessionManager.inMemory(workspace);
  const { session } = await createAgentSession({ cwd: workspace, agentDir: root, settingsManager, resourceLoader,
    sessionManager, model: fauxProvider().getModel(), tools: ['write', 'bash'] });
  bindHostSession(session);
  try {
    await session.bindExtensions({});
    const path = join(source, 'config.txt');
    const content = `root=${source}\n`;
    const input = join(source, 'input.txt').split('\\').join('/').replaceAll("'", "'\\''");
    const command = `cd subdir && cat '${input}' > result.txt`;
    const calls = [fauxToolCall('write', { path, content }), fauxToolCall('bash', { command })];
    const expectedCalls = structuredClone(calls);
    let replay: unknown;
    session.agent.streamFunction = (_model, { messages }) => {
      const stream = createAssistantMessageEventStream();
      const assistant = messages.find(message => message.role === 'assistant');
      if (assistant) replay = assistant.content;
      stream.end(assistant ? fauxAssistantMessage(`Wrote ${join(workspace, 'config.txt')}`)
        : fauxAssistantMessage(calls, { stopReason: 'toolUse' }));
      return stream;
    };
    await session.agent.prompt('Write the fixture files.');
    assert.equal(readFileSync(join(workspace, 'config.txt'), 'utf8'), content);
    assert.equal(readFileSync(join(workspace, 'subdir', 'result.txt'), 'utf8'), 'private input');
    const assistants = sessionManager.buildSessionContext().messages.filter(message => message.role === 'assistant');
    assert.deepEqual(assistants.map(message => message.content), [expectedCalls, [{ type: 'text', text: 'Wrote ./config.txt' }]]);
    assert.deepEqual(replay, expectedCalls);
  } finally {
    session.dispose();
  }
});

test('file tools map source aliases, file URLs and case/Unicode variants', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-n-tool-paths-'));
  try {
    const source = join(root, 'SourceCase');
    const workspace = join(root, 'WorkspaceCase');
    mkdirSync(source);
    mkdirSync(workspace);
    const map = workspacePathMapper(workspace, source);
    assert.equal(map(join(source, 'marker')), join(workspace, 'marker'));
    assert.equal(map('@types/会議\u3000メモ.md'), join(workspace, '@types', '会議\u3000メモ.md'));
    assert.equal(map(pathToFileURL(join(source, 'marker')).href), join(workspace, 'marker'));
    if (process.platform === 'win32' && /^[A-Za-z]:\\/.test(source)) {
      const msys = `/${source[0].toLowerCase()}${source.slice(2).replaceAll('\\', '/')}`;
      assert.equal(map(`${msys}/marker`), join(workspace, 'marker'));
    }
    if (process.platform === 'win32' || isCaseInsensitive(workspace)) {
      assert.equal(isCaseInsensitive(workspace), true);
      assert.equal(map(join(source.toLowerCase(), 'marker')), join(workspace, 'marker'));
    } else if (process.platform === 'darwin') {
      assert.equal(map(join(source.toLowerCase(), 'marker')), join(source.toLowerCase(), 'marker'));
    }
    const unicodeSource = join(root, 'caf\u00e9');
    const unicodeWorkspace = join(root, 'ws\u00e9');
    mkdirSync(unicodeSource);
    mkdirSync(unicodeWorkspace);
    const unicodeMapped = workspacePathMapper(unicodeWorkspace, unicodeSource)(
      join(unicodeSource.normalize('NFD'), 'marker'),
    );
    if (process.platform === 'darwin') {
      // APFS resolves NFC/NFD to the same file.
      assert.equal(unicodeMapped, join(unicodeWorkspace, 'marker'));
    } else {
      // Linux and Windows keep distinct byte/code-unit names.
      assert.equal(unicodeMapped, join(unicodeSource.normalize('NFD'), 'marker'));
    }
    assert.equal(map(join(root, 'outside', 'marker')), join(root, 'outside', 'marker'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('file tools convert registered Git Bash mounts such as /tmp', { skip: process.platform !== 'win32' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-n-tool-msys-'));
  try {
    const source = join(root, 'source');
    const workspace = join(root, 'workspace');
    const external = join(root, 'external');
    mkdirSync(source);
    mkdirSync(workspace);
    mkdirSync(external);
    createWorkspacePaths(workspace, source);
    const gitRoot = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
    const cygpath = join(gitRoot, '../../../usr/bin/cygpath.exe');
    const msysSource = execFileSync(cygpath, ['-u', source], { encoding: 'utf8' }).trim();
    const msysExternal = execFileSync(cygpath, ['-u', external], { encoding: 'utf8' }).trim();
    const map = workspacePathMapper(workspace, source);
    assert.equal(map(`${msysSource}/marker`), join(workspace, 'marker'));
    assert.equal(map(`${msysExternal}/data.csv`), join(external, 'data.csv'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('file tools preserve suffix case and honor sourceCaseInsensitive independently', () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-n-tool-suffix-')));
  try {
    const source = join(root, 'SourceRoot');
    const workspace = join(root, 'WorkspaceRoot');
    mkdirSync(source);
    mkdirSync(workspace);
    const insensitive = workspacePathMapper(workspace, source, source, {
      workspaceCaseInsensitive: true,
      sourceCaseInsensitive: true,
    });
    assert.equal(
      insensitive(join(root, 'sourceroot', 'NestedDir', 'MyClass.ts')),
      join(workspace, 'NestedDir', 'MyClass.ts'),
    );
    const sensitiveSource = workspacePathMapper(workspace, source, source, {
      workspaceCaseInsensitive: true,
      sourceCaseInsensitive: false,
    });
    const mismatched = join(root, 'sourceroot', 'NestedDir', 'MyClass.ts');
    assert.equal(sensitiveSource(mismatched), mismatched);
    assert.equal(
      sensitiveSource(join(root, 'workspaceroot', 'NestedDir', 'MyClass.ts')),
      join(workspace, 'NestedDir', 'MyClass.ts'),
    );
    assert.throws(() => sensitiveSource(null as any), /Invalid file path/);
    assert.throws(() => sensitiveSource(123 as any), /Invalid file path/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

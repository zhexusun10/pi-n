import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, symlinkSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundledTrim, bundledContinuity, bundledGoalRail, goalRailId, bundledSimpleTimeout, bundledWebSearch, bundledFast, fastId, continuityId, simpleTimeoutId, simpleTimeoutName, extensionCatalog, executionResources, prepareHostExtensions, setExtensionEnabled, mcpAutoCodemodeId, openaiCodeModeOnlyId, trimId, webSearchId, webSearchExtension, workspacePolicyName } from '../engine/global-extensions.ts';
import { pathKey } from '../engine/path-identity.mjs';
import workspacePolicy from '../engine/prompt-extension.ts';
import { loadPiNMcpConfig, projectMcpCatalog } from '../engine/mcp-config.ts';
import { contentText, createBashToolDefinition, loadMcpConfig, type ToolDefinition } from '../engine/pi-compat.ts';
import { getHostPackageManager } from '../engine/pi-cli-compat.ts';
import { createBashTimeoutBridge } from '../engine/bash-timeout.ts';
import { parseArgs } from '../pi/packages/coding-agent/src/index.ts';
import { buildSystemPromptState, normalizeBuildSystemPromptOptions, diffSystemPromptSections } from '../pi/packages/coding-agent/src/core/system-prompt.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const builtinBash = () => [{ name: 'bash', sourceInfo: { source: 'builtin' } }];
function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'pi-n-global-extensions-'));
  const global = join(base, 'global');
  const own = join(base, 'own');
  const workspace = join(base, 'workspace');
  for (const path of [global, own, workspace, join(global, 'extensions'), join(global, 'skills/probe')]) mkdirSync(path, { recursive: true });
  const extension = join(global, 'extensions/probe.ts');
  writeFileSync(extension, 'throw new Error("Discovery must not execute extensions");');
  writeFileSync(join(global, 'skills/probe/SKILL.md'), '---\nname: global-skill\ndescription: global skill probe\n---\nUse the probe.\n');
  const previous = process.env.PI_N_GLOBAL_PI_AGENT_DIR;
  process.env.PI_N_GLOBAL_PI_AGENT_DIR = global;
  return { base, global, own, workspace, extension, close() {
    if (previous === undefined) delete process.env.PI_N_GLOBAL_PI_AGENT_DIR;
    else process.env.PI_N_GLOBAL_PI_AGENT_DIR = previous;
    rmSync(base, { recursive: true, force: true });
  } };
}

test('Planner and Node discovery use Pi flag parsing for trust, resource switches and RPC', async () => {
  const f = fixture();
  const cwd = process.cwd();
  try {
    process.chdir(f.workspace);
    const local = join(process.cwd(), '.pi/extensions/project.ts');
    mkdirSync(join(process.cwd(), '.pi/extensions'), { recursive: true });
    writeFileSync(local, 'throw new Error("Discovery must not execute project extensions");');
    const discover = async (args: string[], role = 'node') => {
      const result = await executionResources(args, f.own, role);
      return {
        local: result.extensions.includes(local),
        skills: result.skills.length > 0,
        rpc: result.extensionFactories.some(item => typeof item === 'object' && item.name === 'pi-n-composer-commands'),
      };
    };
    const untrusted = { local: false, skills: true, rpc: false };
    assert.deepEqual(await discover(['--no-approve', '--', '--approve', '--mode', 'rpc'], 'planner'), untrusted);
    assert.deepEqual(await discover(['--approve', '-na', '--mode', 'rpc', '--mode', 'json']), untrusted);
    assert.deepEqual(await discover(['--system-prompt', '--approve']), untrusted);
    assert.deepEqual(await discover(['-a', '--mode', 'rpc', '--', '--no-extensions', '-ns']),
      { local: true, skills: true, rpc: true });
    assert.deepEqual(await discover(['--approve', '-ne', '--no-skills']), { ...untrusted, skills: false });
  } finally {
    process.chdir(cwd);
    f.close();
  }
});

test('CLI resource forwarding preserves literal -- values, explicit resources and the real separator', async () => {
  const f = fixture();
  try {
    for (const options of [
      ['--name', '--'], ['--system-prompt', '--'], ['-n', '--', '--append-system-prompt', '--'],
    ]) {
      const flags = [...options, '--no-approve', '--mode', 'rpc', '--exclude-tools', 'write,edit',
        '-e', 'explicit.ts', '--skill', 'explicit-skill'];
      for (const tail of [[], ['--', '--approve', '--mode', 'json', '--', '@file']]) {
        const input = [...flags, ...tail];
        const original = parseArgs(input);
        const paths = await executionResources(Object.freeze(input) as string[], f.own, 'planner');
        assert.deepEqual(parseArgs(input), original);
        assert.deepEqual(original.extensions, ['explicit.ts']);
        assert.deepEqual(original.skills, ['explicit-skill']);
        assert.ok(!paths.extensions.includes('explicit.ts'), 'Pi owns explicit extensions');
        assert.ok(!paths.skills.includes('explicit-skill'), 'Pi owns explicit skills');
        assert.ok(paths.extensions.includes(bundledTrim));
        assert.ok(paths.skills.length);
      }
    }
  } finally { f.close(); }
});

test('missing CLI values never consume the resource policy or load a disabled extension', { timeout: 30_000 }, async () => {
  const f = fixture();
  try {
    const extension = join(f.own, 'extensions/disabled.ts');
    const loaded = join(f.base, 'loaded');
    mkdirSync(join(f.own, 'extensions'));
    writeFileSync(extension, `import { writeFileSync } from 'node:fs';
      export default function() { writeFileSync(${JSON.stringify(loaded)}, 'loaded'); }`);
    writeFileSync(join(f.own, 'extensions.json'), JSON.stringify({ overrides: { [pathKey(extension)]: false } }));
    const flags = ['--mode', 'rpc', '--no-approve', '--no-session', '--offline', '--no-context-files'];
    const child = spawnSync(process.execPath, [join(root, 'engine/entrypoint.mjs'), ...flags, '--name'], {
      cwd: f.workspace, encoding: 'utf8', timeout: 20_000, input: '{"id":"ready","type":"get_commands"}\n',
      env: { ...process.env, PI_CODING_AGENT_DIR: f.own, PI_N_GLOBAL_PI_AGENT_DIR: f.global,
        PI_N_MODE: 'node', PI_N_AGENT_KIND: 'serial', PI_N_EXECUTION_KIND: 'source', PI_N_ISOLATED_PI_MODELS: '1' },
    });
    assert.equal(existsSync(loaded), false, 'Pi must not fall back to automatic discovery');
    assert.equal(child.status, 1, child.stderr);
    assert.match(child.stderr, /--name requires a value/);
    const help = spawnSync(process.execPath, [join(root, 'engine/entrypoint.mjs'), '--offline', '--help', '--no-approve'], {
      cwd: f.workspace, encoding: 'utf8', timeout: 20_000,
      env: { ...process.env, PI_CODING_AGENT_DIR: f.own, PI_N_GLOBAL_PI_AGENT_DIR: f.global,
        PI_N_MODE: 'node', PI_N_AGENT_KIND: 'serial', PI_N_EXECUTION_KIND: 'source', PI_N_ISOLATED_PI_MODELS: '1' },
    });
    assert.equal(help.status, 0, help.stderr);
    assert.equal(existsSync(loaded), false, 'help loads extensions for flags and must observe the same policy');
    for (const flag of ['--name', '-n', '-e', '--extension', '--skill', '--system-prompt']) {
      const input = [...flags, flag];
      const before = parseArgs(input);
      const paths = await executionResources(input, f.own, 'node');
      assert.deepEqual(parseArgs(input), before, flag);
      assert.ok(!paths.extensions.includes(extension));
      assert.ok(paths.extensions.includes(bundledTrim));
    }
  } finally { f.close(); }
});

test('CLI discovery respects --agent-dir without rebinding the caller or interpreting its value as trust', async () => {
  const f = fixture();
  const cwd = process.cwd();
  const previous = process.env.PI_CODING_AGENT_DIR;
  try {
    process.chdir(f.workspace);
    const project = join(process.cwd(), '.pi/extensions/project.ts');
    const selected = join(process.cwd(), '--approve/extensions/selected.ts');
    for (const path of [project, selected]) {
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, 'export default function() {}');
    }
    const flags = ['--no-approve', '--agent-dir', '--approve', '--', '--agent-dir', 'literal'];
    const { extensions } = await executionResources(flags, f.own, 'node');
    assert.ok(extensions.includes(selected));
    assert.ok(!extensions.includes(project));
    assert.deepEqual(flags.slice(-3), ['--', '--agent-dir', 'literal']);
    await assert.rejects(executionResources(['--agent-dir'], f.own, 'node'), /--agent-dir requires a directory/);
    assert.equal(process.env.PI_CODING_AGENT_DIR, previous);
  } finally {
    process.chdir(cwd);
    f.close();
  }
});

test('CLI --agent-dir selects one directory for startup, extension discovery and Pi RPC', { timeout: 45_000 }, () => {
  const f = fixture();
  try {
    const alternate = join(f.workspace, 'other agent');
    const flagDirectory = join(f.workspace, '--approve');
    for (const [name, directory] of [['outer', f.own], ['alternate', alternate], ['flag', flagDirectory],
      ['project', join(f.workspace, '.pi')]]) {
      mkdirSync(join(directory, 'extensions'), { recursive: true });
      writeFileSync(join(directory, 'extensions/dir.ts'), `export default pi => {
        pi.registerCommand("dir-probe-${name}", { description: "Directory probe", handler: async () => {} });
      }`);
    }
    const commands = (...flags: string[]) => {
      const output = execFileSync(process.execPath, [join(root, 'engine/entrypoint.mjs'),
        '--mode', 'rpc', '--no-session', '--no-context-files', '--no-approve', ...flags], {
        cwd: f.workspace, encoding: 'utf8', timeout: 20_000, input: '{"id":"ready","type":"get_commands"}\n',
        env: { ...process.env, PI_CODING_AGENT_DIR: f.own, PI_N_GLOBAL_PI_AGENT_DIR: f.global,
          PI_N_MODE: 'node', PI_N_AGENT_KIND: 'serial', PI_N_EXECUTION_KIND: 'source', PI_N_ISOLATED_PI_MODELS: '1', PI_OFFLINE: '1' },
      });
      const ready = JSON.parse(output.split('\n').find(line => line.includes('"id":"ready"'))!);
      return ready.data.commands.map((command: { name: string }) => command.name)
        .filter((name: string) => name.startsWith('dir-probe-'));
    };
    assert.deepEqual(commands('--agent-dir', f.own, '--agent-dir', 'other agent'), ['dir-probe-alternate']);
    assert.equal(existsSync(join(f.own, 'models.json')), false, 'never initialize the superseded directory');
    assert.ok(existsSync(join(alternate, 'models.json')));
    assert.deepEqual(commands('--agent-dir', '--approve'), ['dir-probe-flag'], 'a directory name cannot grant project trust');
  } finally { f.close(); }
});

test('task discovery overlaps global and local reads without running factories', { timeout: 10000 }, async () => {
  const f = fixture();
  const probe = (await extensionCatalog(f.own)).extensions.find(extension => !extension.bundled)!;
  await setExtensionEnabled(f.own, probe.id, true);
  const DefaultPackageManager = await getHostPackageManager();
  const original = DefaultPackageManager.prototype.resolve;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  DefaultPackageManager.prototype.resolve = async function (...args) {
    if (++calls === 2) release();
    await gate;
    assert.equal(await args[0]?.('npm:missing'), 'skip', 'catalog discovery must not install packages');
    return original.apply(this, args);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const resources = await Promise.race([
      executionResources([], f.own, 'node'),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Discovery serialized behind the first read')), 5000); }),
    ]);
    assert.equal(calls, 2);
    assert.ok(resources.extensions.includes(f.extension), 'fresh discovery retains the throwing factory without executing it');
    assert.ok(resources.extensions.includes(bundledTrim));
  } finally {
    clearTimeout(timer);
    release();
    DefaultPackageManager.prototype.resolve = original;
    f.close();
  }
});

test('global auto-discovery defaults external extensions to disabled and persists add/remove without editing global settings/files', async () => {
  const f = fixture();
  try {
    const settings = JSON.stringify({ packages: ['npm:missing-pi-n-extension-probe'] });
    writeFileSync(join(f.global, 'settings.json'), settings);
    let catalog = await extensionCatalog(f.own);
    assert.equal(catalog.globalDirectory, f.global);
    const probe = catalog.extensions.find(extension => !extension.bundled)!;
    assert.ok(probe);
    assert.equal(probe.enabled, false, 'discovered external extensions start unmounted in the available list');
    assert.ok(!(await executionResources([], f.own, 'node')).extensions.includes(f.extension), 'unselected external extensions are not mounted');
    assert.equal(catalog.extensions.filter(extension => extension.id === trimId).length, 1);
    catalog = await setExtensionEnabled(f.own, probe.id, true);
    assert.equal(catalog.extensions.find(extension => extension.id === probe.id)?.enabled, true);
    const enabled = await executionResources([], f.own, 'planner');
    assert.ok(enabled.extensions.includes(f.extension));
    assert.ok(enabled.skills.includes(join(f.global, 'skills/probe/SKILL.md')) || enabled.skills.includes(join(f.global, 'skills/probe')));
    await setExtensionEnabled(f.own, probe.id, false);
    assert.equal((await extensionCatalog(f.own)).extensions.find(extension => extension.id === probe.id)?.enabled, false);
    assert.ok(!(await executionResources([], f.own, 'node')).extensions.includes(f.extension));
    await setExtensionEnabled(f.own, probe.id, true);
    assert.ok((await executionResources([], f.own, 'node')).extensions.includes(f.extension));
    assert.equal(readFileSync(join(f.global, 'settings.json'), 'utf8'), settings);
    assert.ok(existsSync(f.extension));
    await assert.rejects(setExtensionEnabled(f.own, 'not-a-discovered-extension', true), /Unknown Pi extension/);
  } finally { f.close(); }
});

test('pi-goal-rail defaults on only for Direct, Planner and idle command discovery', async () => {
  const f = fixture();
  const previous = { ...process.env };
  const mounted = async (role: string, flags: string[] = []) =>
    (await executionResources(flags, f.own, role)).extensions.includes(bundledGoalRail);
  try {
    const row = (await extensionCatalog(f.own)).extensions.find(item => item.id === goalRailId);
    assert.ok(row?.bundled && row.enabled && !row.required);
    delete process.env.PI_N_COMMAND_PROJECT;
    delete process.env.PI_N_AGENT_KIND;
    assert.ok(await mounted('planner'));
    assert.ok(!await mounted('planner', ['--no-extensions']));
    assert.ok(!await mounted('merger'));
    process.env.PI_N_COMMAND_PROJECT = '1';
    assert.ok(await mounted('node'));
    delete process.env.PI_N_COMMAND_PROJECT;
    process.env.PI_N_AGENT_KIND = 'node';
    assert.ok(!await mounted('node'));
    process.env.PI_N_AGENT_KIND = 'serial';
    assert.ok(await mounted('node'));
    await setExtensionEnabled(f.own, goalRailId, false);
    assert.ok(!await mounted('node'));
    assert.ok(!await mounted('planner'));
  } finally {
    for (const key of ['PI_N_AGENT_KIND', 'PI_N_COMMAND_PROJECT']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    f.close();
  }
});

test('Merger loads continuity and simple-timeout as exceptions; trim is mandatory for all roles', async () => {
  const f = fixture();
  try {
    // Even malformed/unreadable user config must not affect restricted roles.
    writeFileSync(join(f.global, 'settings.json'), 'invalid json');
    for (const role of ['merger']) {
      const resources = await executionResources([], f.own, role);
      assert.ok(resources.extensions.includes(bundledTrim));
      assert.deepEqual(resources.skills, []);
      assert.deepEqual(
        resources.extensionFactories.map(factory => typeof factory === 'object' ? factory.name : ''),
        [workspacePolicyName, simpleTimeoutName],
        'Merger loads workspace policy and timeout, no MCP factory',
      );
      assert.ok(resources.extensions.includes(bundledContinuity), 'Merger loads continuity as an exception');
      assert.equal(resources.extensions.length, 2);
    }
    writeFileSync(join(f.global, 'settings.json'), '{}');
    const legacy = JSON.stringify({ overrides: { [trimId]: false } });
    writeFileSync(join(f.own, 'extensions.json'), legacy);
    assert.equal((await extensionCatalog(f.own)).extensions.find(item => item.id === trimId)?.enabled, true);
    for (const enabled of [false, true]) {
      await assert.rejects(setExtensionEnabled(f.own, trimId, enabled), /pi-trim is required/);
    }
    assert.equal(readFileSync(join(f.own, 'extensions.json'), 'utf8'), legacy, 'rejected changes do not write settings');
    for (const role of ['merger', 'planner', 'node']) {
      assert.equal((await executionResources([], f.own, role)).extensions.filter(arg => arg === bundledTrim).length, 1);
    }
  } finally { f.close(); }
});

test('mandatory workspace policy reuses native ESM code but binds fresh tools and paths for each task', async () => {
  const f = fixture();
  const cwd = process.cwd();
  const keys = ['PI_N_MODE', 'PI_N_AGENT_KIND', 'PI_N_EXECUTION_KIND', 'PI_N_ORIGINAL_ROOT', 'PI_N_SOURCE_ALIAS'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    delete process.env.PI_N_AGENT_KIND;
    const project = join(f.base, 'project');
    const second = join(f.base, 'second-workspace');
    mkdirSync(project);
    mkdirSync(second);
    writeFileSync(join(project, 'file.txt'), 'SOURCE MUST NOT BE READ');
    writeFileSync(join(f.workspace, 'file.txt'), 'FIRST WORKSPACE');
    writeFileSync(join(second, 'file.txt'), 'SECOND WORKSPACE');
    Object.assign(process.env, { PI_N_MODE: 'node', PI_N_EXECUTION_KIND: 'graph', PI_N_ORIGINAL_ROOT: project, PI_N_SOURCE_ALIAS: project });
    const bound = [];
    for (const workspace of [f.workspace, second]) {
      process.chdir(workspace);
      const resources = await executionResources(['--no-extensions', '--no-skills'], f.own, 'node');
      assert.ok(!resources.extensions.some(arg => arg.endsWith('prompt-extension.ts')), 'do not reload the SDK graph through jiti');
      assert.deepEqual(resources.extensionFactories, [{ name: workspacePolicyName, factory: workspacePolicy }]);
      const tools: ToolDefinition[] = [];
      workspacePolicy({
        getAllTools: () => [...builtinBash(), { name: 'read', sourceInfo: { source: 'builtin' } }],
        registerTool: (tool: ToolDefinition) => tools.push(tool), on() {},
      } as any, 'bound');
      assert.equal(tools.filter(tool => tool.name === 'bash').length, 1);
      const read = tools.find(tool => tool.name === 'read');
      assert.ok(read);
      bound.push(read);
    }
    // Execute after cwd/env changed: each factory retains only its own task root.
    for (let index = 0; index < bound.length; index++) {
      const output = await bound[index].execute('read', { path: join(project, 'file.txt') }, undefined, undefined,
        {} as Parameters<ToolDefinition['execute']>[4]);
      const text = contentText(output.content);
      assert.match(text, index === 0 ? /FIRST WORKSPACE/ : /SECOND WORKSPACE/);
      assert.ok(!text.includes('SOURCE MUST NOT BE READ'));
    }
  } finally {
    process.chdir(cwd);
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
    f.close();
  }
});

test('execution path guidance directly follows existing prompts without a blank line', async () => {
  const keys = ['PI_N_MODE', 'PI_N_EXECUTION_KIND', 'PI_N_ORIGINAL_ROOT', 'PI_N_SOURCE_ALIAS', 'PI_N_FEEDBACK_SOURCE', 'PI_N_ISOLATED_WORKSPACES_ENABLED'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    process.env.PI_N_ISOLATED_WORKSPACES_ENABLED = 'true';
    for (const role of ['node', 'merger', 'planner']) {
      const guideline = role === 'merger'
        ? 'Use project-root-relative paths when working with files'
        : 'Use project-root-relative paths when referencing files.';
      for (const kind of ['source', 'graph']) {
        Object.assign(process.env, { PI_N_MODE: role, PI_N_EXECUTION_KIND: kind,
          PI_N_ORIGINAL_ROOT: process.cwd(), PI_N_SOURCE_ALIAS: process.cwd() });
        const hooks = new Map<string, any>();
        workspacePolicy({ registerTool() {}, on(name: string, handler: any) { hooks.set(name, handler); } } as any);
        const hook = hooks.get('before_agent_start');
        if (role === 'planner') {
          assert.ok(hook, 'Planner normalizes paths without an addendum');
          const options = { cwd: process.cwd(), appendSystemPrompt: 'Keep existing instructions.', forceSystemPrompt: 'Existing override.' };
          await hook({ systemPromptOptions: options });
          assert.equal(options.cwd, '.');
          assert.equal(options.appendSystemPrompt, 'Keep existing instructions.');
          assert.equal(options.forceSystemPrompt, 'Existing override.');
          continue;
        }
        assert.ok(hook, `${role}/${kind}: prompt hook registered`);
        // Serial is a normal Pi source session, not a mapped execution.
        const serial = role === 'node' && kind === 'source';
        process.env.PI_N_FEEDBACK_SOURCE = serial ? 'true' : 'false';
        for (const preceding of ['', 'Task instructions.', 'Task instructions.\n\n']) {
          const expected = preceding.trimEnd() ? `${preceding.trimEnd()}\n${guideline}` : guideline;
          const options = { appendSystemPrompt: preceding, forceSystemPrompt: undefined };
          assert.equal(await hook({ systemPromptOptions: options }), undefined);
          assert.equal(options.appendSystemPrompt, role === 'node' ? preceding : expected,
            `${role}/${kind}: append prompt`);
          assert.equal(options.forceSystemPrompt, undefined, 'preserve structured prompts for pi-trim');
          const forced = { appendSystemPrompt: 'Unchanged addendum.', forceSystemPrompt: preceding };
          assert.equal(await hook({ systemPromptOptions: forced }), undefined);
          assert.equal(forced.forceSystemPrompt, serial ? preceding : expected, `${role}/${kind}: forced prompt`);
          assert.equal(forced.appendSystemPrompt, 'Unchanged addendum.');
        }
        const custom = { customPrompt: 'Custom system prompt.', appendSystemPrompt: 'Base.', forceSystemPrompt: undefined };
        assert.equal(await hook({ messageType: 'custom', message: { role: 'custom' }, systemPromptOptions: custom }), undefined);
        assert.equal(custom.appendSystemPrompt, serial ? 'Base.' : `Base.\n${guideline}`,
          `${role}/${kind}: custom system prompt`);
        assert.equal(custom.appendSystemPrompt.includes(guideline), !serial,
          `${role}/${kind}: only mapped roles receive path guidance`);
        assert.equal(custom.appendSystemPrompt.includes('End your response with exactly one standalone final line'), false,
          `${role}/${kind}: feedback instructions are limited to Graph nodes`);
      }
    }
  } finally {
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  }
});

test('model section names only the model display name', async () => {
  const keys = ['PI_N_MODE', 'PI_N_EXECUTION_KIND', 'PI_N_ORIGINAL_ROOT', 'PI_N_SOURCE_ALIAS'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    const hooks: Array<(event: any, ctx?: any) => any> = [];
    workspacePolicy({
      registerTool() {},
      on(name: string, handler: (event: any) => any) { if (name === 'before_agent_start') hooks.push(handler); },
    } as any);
    assert.ok(hooks.length > 0);
    const run = async (options: any) => {
      for (const hook of hooks) await hook({ systemPromptOptions: options }, { modelRegistry: {} });
    };
    const promptOptions = (model: { id: string; name: string; provider: string }, sections?: Record<string, string>) =>
      normalizeBuildSystemPromptOptions({ cwd: '/workspace', selectedTools: [], sections, model });
    let options = promptOptions({ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', provider: 'anthropic' },
      { custom: 'kept' });
    await run(options);
    assert.equal(buildSystemPromptState(options).sections?.model,
      '<model>\nYou are powered by the model Claude Sonnet 4.6.\n</model>');
    assert.equal(buildSystemPromptState(options).sections?.custom, '<custom>\nkept\n</custom>');
    options = promptOptions({ id: 'openrouter/qwen4', name: '', provider: 'openrouter' });
    await run(options);
    assert.equal(buildSystemPromptState(options).sections?.model,
      '<model>\nYou are powered by the model openrouter/qwen4.\n</model>');
    options = promptOptions({ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', provider: 'anthropic' },
      { model: 'Custom model section.' });
    await run(options);
    assert.equal(buildSystemPromptState(options).sections?.model, '<model>\nCustom model section.\n</model>');
  } finally {
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  }
});

test('graph node projects the handoff rule and replaces the path rule only with workspace isolation enabled', async () => {
  const keys = ['PI_N_MODE', 'PI_N_EXECUTION_KIND', 'PI_N_AGENT_KIND', 'PI_N_ISOLATED_WORKSPACES_ENABLED', 'PI_N_ORIGINAL_ROOT', 'PI_N_SOURCE_ALIAS', 'PI_N_PREVIOUS_AGENT_ENVIRONMENT_HINTS'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const oldRule = '- Show file paths clearly when working with files';
  const conciseRule = '- Be concise in your responses';
  const handoffRule = `${conciseRule}. Others can see the files but not this conversation. Document non-obvious decisions, constraints, or known issues in the relevant files when needed to understand or continue your work.`;
  const newRule = '- Use project-root-relative paths when referencing files.';
  try {
    delete process.env.PI_N_PREVIOUS_AGENT_ENVIRONMENT_HINTS;
    for (const [role, kind, agentKind, isolate] of [
      ['node', 'graph', 'node', 'true'], ['node', 'source', 'node', 'true'],
      ['node', 'graph', 'node', 'false'], ['node', 'source', 'node', 'false'],
      ['node', 'source', 'serial', 'true'], ['planner', 'graph', '', 'true'], ['merger', 'graph', '', 'true'],
    ]) {
      Object.assign(process.env, { PI_N_MODE: role, PI_N_EXECUTION_KIND: kind, PI_N_AGENT_KIND: agentKind,
        PI_N_ISOLATED_WORKSPACES_ENABLED: isolate, PI_N_ORIGINAL_ROOT: process.cwd(), PI_N_SOURCE_ALIAS: process.cwd() });
      const hooks = new Map<string, any>();
      workspacePolicy({ registerTool() {}, on(name: string, handler: any) { hooks.set(name, handler); } } as any);
      const hook = hooks.get('context_with_system');
      if (role === 'planner') {
        const messages = [{ role: 'user', content: 'Earlier request' }, { role: 'system', sections: { rules: oldRule } }];
        assert.equal(await hook({ messages }, { sessionManager: { getHeader: () => ({}) } }), undefined,
          'ordinary Planner histories must not be reordered or receive Node rules');
        continue;
      }
      if (role !== 'node' || agentKind !== 'node') {
        assert.equal(hook, undefined, `${role}/${agentKind} must not replace rules`);
        continue;
      }
      const replacesPath = isolate === 'true';
      assert.equal(typeof hook, 'function');
      const options = { appendSystemPrompt: '', forceSystemPrompt: undefined };
      await hooks.get('before_agent_start')({ systemPromptOptions: options });
      assert.equal(options.appendSystemPrompt, '', 'default graph node does not create an addendum');
      const state = buildSystemPromptState({ cwd: process.cwd(), appendSystemPrompt: options.appendSystemPrompt,
        contextFiles: [{ path: 'AGENTS.md', content: `${oldRule}\n${conciseRule}` }] });
      assert.equal(state.sections?.addendum, undefined);
      const projectContext = state.sections?.project_context;
      assert.ok(projectContext?.includes(oldRule), 'fixture embeds the original rule in project context');
      const messages = [
        { role: 'system', ...state, timestamp: 1 },
        { role: 'user', content: conciseRule, timestamp: 2 },
        { role: 'system', content: '', sections: { rules: `<rules>\n${oldRule}\n${conciseRule}\r\n</rules>`, obsolete: null }, timestamp: 3 },
        { role: 'system', content: `Custom prompt:\n${conciseRule}\n${oldRule}`, timestamp: 4 },
      ];
      const snapshot = structuredClone(messages);
      const result = await hook({ messages });
      assert.deepEqual(messages, snapshot, 'request projection must not mutate stored messages');
      for (const index of [0, 2]) {
        const lines = result.messages[index].sections.rules.split(/\r?\n/);
        assert.ok(lines.includes(handoffRule));
        assert.ok(!lines.includes(conciseRule));
        assert.equal(lines.includes(newRule), replacesPath);
        assert.equal(lines.includes(oldRule), !replacesPath);
      }
      assert.ok(result.messages[2].sections.rules.includes(`${handoffRule}\r\n`));
      assert.equal(result.messages[0].sections.project_context, projectContext);
      assert.strictEqual(result.messages[1], messages[1]);
      assert.equal(result.messages[2].sections.obsolete, null);
      assert.strictEqual(result.messages[3], messages[3]);
      assert.equal(await hook({ messages: result.messages }), undefined, 'projection is idempotent');
      process.env.PI_N_PREVIOUS_AGENT_ENVIRONMENT_HINTS = 'previous agent environment hint';
      const hinted = { appendSystemPrompt: 'Existing user addendum.', forceSystemPrompt: undefined };
      await hooks.get('before_agent_start')({ systemPromptOptions: hinted });
      assert.equal(hinted.appendSystemPrompt, 'Existing user addendum.\nprevious agent environment hint');
      delete process.env.PI_N_PREVIOUS_AGENT_ENVIRONMENT_HINTS;
      const custom = { customPrompt: 'Custom prompt.', appendSystemPrompt: 'Existing addendum.' };
      const forced = { forceSystemPrompt: 'Forced prompt.' };
      await hooks.get('before_agent_start')({ systemPromptOptions: custom });
      await hooks.get('before_agent_start')({ systemPromptOptions: forced });
      const addendum = replacesPath ? `\n${newRule.slice(2)}` : '';
      assert.equal(custom.appendSystemPrompt, `Existing addendum.${addendum}`);
      assert.equal(forced.forceSystemPrompt, `Forced prompt.${addendum}`);
    }
  } finally {
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  }
});

test('feedback protocol is a per-turn system rule, scoped to the feedback source and removable on revision', async () => {
  const keys = ['PI_N_MODE', 'PI_N_EXECUTION_KIND', 'PI_N_ORIGINAL_ROOT', 'PI_N_SOURCE_ALIAS', 'PI_N_FEEDBACK_SOURCE', 'PI_N_CONTINUE_INTERRUPTED'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const rule = 'End your response with exactly one standalone final line:\n<ACCEPT>\nor\n<FEEDBACK>\nIf sending <FEEDBACK>, clearly describe the additional instruction for the target before the marker.';
  try {
    Object.assign(process.env, { PI_N_EXECUTION_KIND: 'graph', PI_N_ORIGINAL_ROOT: process.cwd(), PI_N_SOURCE_ALIAS: process.cwd() });
    let withFeedback: ReturnType<typeof buildSystemPromptState> | undefined;
    for (const [role, enabled, continuation] of [
      ['node', 'true', 'false'], ['node', 'true', 'true'], ['node', 'false', 'false'],
      ['planner', 'true', 'false'], ['merger', 'true', 'false'],
    ]) {
      Object.assign(process.env, { PI_N_MODE: role, PI_N_FEEDBACK_SOURCE: enabled, PI_N_CONTINUE_INTERRUPTED: continuation });
      const hooks = new Map<string, any>();
      workspacePolicy({ registerTool() {}, on(name: string, handler: any) { hooks.set(name, handler); } } as any);
      const options = normalizeBuildSystemPromptOptions({ cwd: process.cwd() });
      await hooks.get('before_agent_start')?.({ systemPromptOptions: options });
      const state = buildSystemPromptState(options);
      const expected = role === 'node' && enabled === 'true';
      assert.equal(state.sections?.rules.includes(rule), expected, `${role}/${enabled}/${continuation}`);
      assert.ok(!state.sections?.addendum?.includes(rule), 'feedback protocol never belongs to addendum');
      if (expected && !withFeedback) withFeedback = state;
      if (role === 'node' && !expected) {
        const update = diffSystemPromptSections(withFeedback!.sections!, state.sections!);
        assert.ok(update?.rules && !update.rules.includes(rule), 'removing an edge updates the persisted rules section');
      }
    }
    Object.assign(process.env, { PI_N_MODE: 'node', PI_N_FEEDBACK_SOURCE: 'true', PI_N_CONTINUE_INTERRUPTED: 'false' });
    const hooks = new Map<string, any>();
    workspacePolicy({ registerTool() {}, on(name: string, handler: any) { hooks.set(name, handler); } } as any);
    const custom = normalizeBuildSystemPromptOptions({ cwd: process.cwd(), customPrompt: 'Custom identity', sections: { rules: '- Existing custom rule' } });
    await hooks.get('before_agent_start')({ systemPromptOptions: custom });
    assert.equal(buildSystemPromptState(custom).sections?.rules, `<rules>\n- Existing custom rule\n- ${rule}\n</rules>`);
    const forced = normalizeBuildSystemPromptOptions({ cwd: process.cwd(), forceSystemPrompt: 'Forced system prompt' });
    await hooks.get('before_agent_start')({ systemPromptOptions: forced });
    assert.ok(buildSystemPromptState(forced).content.includes(`<rules>\n- ${rule}\n</rules>`));
  } finally {
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  }
});

test('extension-supplied rules follow workspace isolation and retain the feedback protocol', async () => {
  const keys = ['PI_N_MODE', 'PI_N_EXECUTION_KIND', 'PI_N_ISOLATED_WORKSPACES_ENABLED', 'PI_N_ORIGINAL_ROOT', 'PI_N_SOURCE_ALIAS', 'PI_N_FEEDBACK_SOURCE'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const pathRule = '- Use project-root-relative paths when referencing files.';
  const oldPathRule = '- Show file paths clearly when working with files';
  const feedbackRule = 'End your response with exactly one standalone final line:';
  try {
    Object.assign(process.env, { PI_N_MODE: 'node', PI_N_EXECUTION_KIND: 'graph',
      PI_N_ORIGINAL_ROOT: process.cwd(), PI_N_SOURCE_ALIAS: process.cwd() });
    for (const [existing, feedback, isolate] of [
      ['- Extension rule', 'true', 'true'],
      [`- Extension rule\n${oldPathRule}`, 'true', 'true'],
      [`- Extension rule\n${pathRule}`, 'true', 'true'],
      ['- Extension rule', 'false', 'true'],
      [`- Extension rule\n${oldPathRule}`, 'true', 'false'],
    ]) {
      Object.assign(process.env, { PI_N_FEEDBACK_SOURCE: feedback, PI_N_ISOLATED_WORKSPACES_ENABLED: isolate });
      const hooks = new Map<string, any>();
      workspacePolicy({ registerTool() {}, on(name: string, handler: any) { hooks.set(name, handler); } } as any);
      const options = normalizeBuildSystemPromptOptions({ cwd: process.cwd(), sections: { rules: existing } });
      await hooks.get('before_agent_start')({ systemPromptOptions: options });
      const state = buildSystemPromptState(options);
      assert.ok(state.sections!.rules.includes('- Extension rule'));
      assert.equal(state.sections!.rules.split(pathRule).length - 1, isolate === 'true' ? 1 : 0);
      assert.equal(state.sections!.rules.includes(oldPathRule), isolate === 'false');
      assert.equal(state.sections!.rules.includes(feedbackRule), feedback === 'true');
      assert.ok(!state.sections?.addendum?.includes(feedbackRule));
      assert.ok(!state.sections?.addendum?.includes(pathRule));
    }
    // Serial and non-node roles must not get the Graph-specific replacement.
    for (const [role, kind] of [['node', 'source'], ['planner', 'graph'], ['merger', 'graph']]) {
      Object.assign(process.env, { PI_N_MODE: role, PI_N_EXECUTION_KIND: kind, PI_N_FEEDBACK_SOURCE: 'false' });
      const hooks = new Map<string, any>();
      workspacePolicy({ registerTool() {}, on(name: string, handler: any) { hooks.set(name, handler); } } as any);
      const options = normalizeBuildSystemPromptOptions({ cwd: process.cwd(), sections: { rules: oldPathRule } });
      await hooks.get('before_agent_start')?.({ systemPromptOptions: options });
      assert.equal(options.sections.rules, oldPathRule, `${role}/${kind} retains its own rules`);
    }
  } finally {
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  }
});

test('previous agent environment hints are appended to system prompt guidance when present', async () => {
  const previousMode = process.env.PI_N_MODE;
  const previousKind = process.env.PI_N_EXECUTION_KIND;
  const previousRoot = process.env.PI_N_ORIGINAL_ROOT;
  const previousAlias = process.env.PI_N_SOURCE_ALIAS;
  const previousHints = process.env.PI_N_PREVIOUS_AGENT_ENVIRONMENT_HINTS;
  const hint = 'previous agent used: conda name:ml (conda)';
  try {
    Object.assign(process.env, { PI_N_MODE: 'node', PI_N_EXECUTION_KIND: 'graph',
      PI_N_ORIGINAL_ROOT: process.cwd(), PI_N_SOURCE_ALIAS: process.cwd() });
    process.env.PI_N_PREVIOUS_AGENT_ENVIRONMENT_HINTS = hint;
    const hooks = new Map<string, any>();
    workspacePolicy({ registerTool() {}, on(name: string, handler: any) { hooks.set(name, handler); } } as any);
    const hook = hooks.get('before_agent_start');
    assert.ok(hook);
    const options = { appendSystemPrompt: 'Base instructions.', forceSystemPrompt: undefined };
    await hook({ systemPromptOptions: options });
    assert.equal(options.appendSystemPrompt, `Base instructions.\n${hint}`,
      'default graph rules already carry the path convention; only hints are appended');
  } finally {
    for (const [key, value] of [['PI_N_MODE', previousMode], ['PI_N_EXECUTION_KIND', previousKind],
      ['PI_N_ORIGINAL_ROOT', previousRoot], ['PI_N_SOURCE_ALIAS', previousAlias],
      ['PI_N_PREVIOUS_AGENT_ENVIRONMENT_HINTS', previousHints]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('bundled continuity defaults on, supports persistent removal/restore and obeys role/CLI exclusions', async () => {
  const f = fixture();
  try {
    const settings = JSON.stringify({ extensions: ['-extensions/probe.ts'] });
    writeFileSync(join(f.global, 'settings.json'), settings);
    const continuity = (await extensionCatalog(f.own)).extensions.find(extension => extension.id === continuityId)!;
    assert.ok(continuity);
    assert.equal(continuity.path, bundledContinuity);
    assert.equal(continuity.bundled, true);
    assert.equal(continuity.required, false);
    assert.equal(continuity.enabled, true);
    assert.equal((await extensionCatalog(f.own)).extensions.find(extension => extension.id === trimId)?.required, true);
    const planner = await executionResources([], f.own, 'planner');
    assert.ok(planner.extensions.indexOf(bundledContinuity) < planner.extensions.indexOf(bundledGoalRail));
    for (const role of ['direct', 'planner', 'node', 'merger']) {
      const resources = await executionResources([], f.own, role);
      assert.equal(resources.extensions.filter(arg => arg === bundledContinuity).length, 1);
      assert.deepEqual(resources.filterExplicit([bundledContinuity]), []);
      for (const flag of ['--no-extensions', '-ne']) {
        assert.ok(!(await executionResources([flag], f.own, role)).extensions.includes(bundledContinuity));
      }
    }
    const removed = await setExtensionEnabled(f.own, continuityId, false);
    assert.equal(removed.extensions.find(extension => extension.id === continuityId)?.enabled, false);
    assert.equal(JSON.parse(readFileSync(join(f.own, 'extensions.json'), 'utf8')).overrides[continuityId], false);
    assert.ok(!(await planner.refreshPaths()).extensions.includes(bundledContinuity));
    for (const role of ['direct', 'planner', 'node', 'merger']) {
      const resources = await executionResources([], f.own, role);
      assert.ok(!resources.extensions.includes(bundledContinuity));
      assert.ok(resources.extensions.includes(bundledTrim), 'removal must not affect mandatory trim');
    }
    assert.equal((await extensionCatalog(f.own)).extensions.find(extension => extension.id === continuityId)?.enabled, false);
    await setExtensionEnabled(f.own, continuityId, true);
    assert.ok((await planner.refreshPaths()).extensions.includes(bundledContinuity));
    assert.equal((await executionResources([], f.own, 'node')).extensions.filter(arg => arg === bundledContinuity).length, 1);
    assert.equal(readFileSync(join(f.global, 'settings.json'), 'utf8'), settings);
    assert.ok(existsSync(bundledContinuity), 'removal must not uninstall the bundled package');
  } finally { f.close(); }
});

test('bundled Fast requires explicit opt-in even with an enabled standalone copy', async () => {
  const f = fixture();
  try {
    const legacy = join(f.global, 'extensions/openai-fast.ts');
    const config = join(f.global, 'extensions/openai-fast.json');
    writeFileSync(legacy, 'throw new Error("must not mount");');
    writeFileSync(config, '{"enabled":true}');
    writeFileSync(join(f.own, 'extensions.json'), JSON.stringify({ overrides: { [pathKey(legacy)]: true, [pathKey(f.extension)]: true } }));
    const catalog = await extensionCatalog(f.own);
    const fast = catalog.extensions.find(item => item.id === fastId)!;
    assert.equal(fast.path, bundledFast);
    assert.equal(fast.bundled, true);
    assert.equal(fast.required, false);
    assert.equal(fast.enabled, false);
    assert.equal(fast.fastScope, 'session');
    assert.ok(!catalog.extensions.some(item => item.path === legacy));
    for (const enabled of [undefined, true, false]) {
      if (enabled !== undefined) await setExtensionEnabled(f.own, fastId, enabled);
      for (const role of ['planner', 'node']) {
        const { extensions } = await executionResources([], f.own, role);
        assert.equal(extensions.filter(path => path === bundledFast).length, enabled ? 1 : 0);
        assert.ok(!extensions.includes(legacy));
        assert.ok(extensions.includes(f.extension), 'unrelated selected extensions stay mounted');
      }
    }
    const configured = await setExtensionEnabled(f.own, fastId, false, { fastScope: 'global' });
    const pending = configured.extensions.find(item => item.id === fastId)!;
    assert.equal(pending.enabled, false);
    assert.equal(pending.fastScope, 'global');
    assert.ok(!(await executionResources([], f.own, 'planner')).extensions.includes(bundledFast));
    const global = await setExtensionEnabled(f.own, fastId, true);
    assert.equal(global.extensions.find(item => item.id === fastId)?.fastScope, 'global');
    await setExtensionEnabled(f.own, webSearchId, false);
    assert.equal((await extensionCatalog(f.own)).extensions.find(item => item.id === fastId)?.fastScope, 'global');
    assert.ok(!(await executionResources([], f.own, 'merger')).extensions.includes(bundledFast));
    assert.ok(!(await executionResources(['--no-extensions'], f.own, 'node')).extensions.includes(bundledFast));
    const removed = await setExtensionEnabled(f.own, fastId, false);
    assert.equal(removed.extensions.find(item => item.id === fastId)?.fastScope, 'session');
    assert.equal(readFileSync(config, 'utf8'), '{"enabled":true}');
  } finally { f.close(); }
});

test('Direct preloads only bundled code and binds current preferences and timeout settings', async () => {
  const f = fixture();
  const keys = ['PI_CODING_AGENT_DIR', 'PI_TIMEOUT_SETTINGS', 'PI_N_AGENT_KIND', 'PI_N_ACTIVE_RUN_ID',
    'PI_BETTER_WEB_SEARCH_SETTINGS', 'PI_BETTER_WEB_SEARCH_AUTH'];
  const previous = new Map(keys.map(key => [key, process.env[key]]));
  try {
    process.env.PI_CODING_AGENT_DIR = f.own;
    process.env.PI_N_AGENT_KIND = 'serial';
    delete process.env.PI_N_ACTIVE_RUN_ID; // each load here is a fresh, unbound session
    delete process.env.PI_BETTER_WEB_SEARCH_SETTINGS;
    delete process.env.PI_BETTER_WEB_SEARCH_AUTH;
    const prepared = await prepareHostExtensions(f.own, 'direct');
    assert.ok(prepared?.search && prepared.timeout);
    const preferences = join(f.own, 'extensions.json');
    const live = await executionResources([], f.own, 'node');
    writeFileSync(preferences, JSON.stringify({ overrides: { [webSearchId]: false, [simpleTimeoutId]: false } }));
    await assert.rejects(live.refreshPaths(), /factories changed/, 'Pi cannot reuse the original inline grants on reload');
    const disabled = await executionResources([], f.own, 'node', prepared);
    assert.ok(!disabled.extensionFactories.some(item => [simpleTimeoutName, webSearchExtension.name].includes(item.name)));
    const skipped = await prepareHostExtensions(f.own, 'direct');
    assert.ok(!skipped?.search && !skipped?.timeout);
    writeFileSync(preferences, JSON.stringify({ overrides: {} }));
    const fresh = await executionResources([], f.own, 'node', skipped);
    assert.ok(fresh.extensionFactories.includes(webSearchExtension));
    const planner = await executionResources([], f.own, 'planner', prepared);
    assert.ok(planner.extensionFactories.includes(webSearchExtension), 'Direct adapters do not carry into Planner');
    const enabled = await executionResources([], f.own, 'node', prepared);
    assert.ok(enabled.extensionFactories.includes(prepared.search));
    assert.ok(enabled.extensionFactories.includes(prepared.timeout));
    const timeoutFile = join(f.own, 'late-timeout.json');
    process.env.PI_TIMEOUT_SETTINGS = timeoutFile;
    const load = async (seconds: number) => {
      writeFileSync(timeoutFile, JSON.stringify({ version: 1, defaultTimeoutSeconds: seconds }));
      const tools = new Map(), commands = new Map();
      const starts: Function[] = [];
      let active = ['bash'];
      const pi = {
        registerTool(tool: any) { tools.set(tool.name, tool); },
        registerCommand(name: string, command: any) { commands.set(name, command); },
        on(name: string, fn: Function) { if (name === 'session_start') starts.push(fn); },
        getAllTools: builtinBash, appendEntry() {},
        getActiveTools: () => active,
        setActiveTools(next: string[]) { active = next; },
      };
      for (const item of [prepared.search, prepared.timeout]) {
        assert.ok(item && typeof item === 'object');
        await item.factory(pi as any);
      }
      for (const start of starts) await start({}, { cwd: f.workspace, sessionManager: { getBranch: () => [] } });
      assert.deepEqual(pi.getActiveTools(), ['bash', 'web_search']);
      let title = '';
      await commands.get('timeout').handler('', {
        hasUI: true, ui: { select(value: string) { title = value; } },
      });
      assert.match(title, new RegExp(`\\b${seconds}s\\b`));
      return { render: tools.get('web_search').renderCall, schema: tools.get('bash').parameters };
    };
    const first = await load(31), next = await load(42);
    assert.notEqual(first.render, next.render, 'a reload must import a fresh search module');
    assert.match(first.schema.properties.timeout.description, /default 31s/);
    assert.match(next.schema.properties.timeout.description, /default 42s/);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    f.close();
  }
});

test('Direct chooses background Bash from the session entry, not a later system loadout', async t => {
  const f = fixture();
  const keys = ['PI_TIMEOUT_SETTINGS', 'PI_N_ACTIVE_RUN_ID'];
  const prior = new Map(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    f.close();
  });
  delete process.env.PI_N_ACTIVE_RUN_ID;
  process.env.PI_TIMEOUT_SETTINGS = join(f.own, 'timeout.json');
  const { loadBundledSimpleTimeout } = await import('../engine/bash-timeout.ts');
  const bridge = createBashTimeoutBridge('direct');
  const starts: Function[] = [];
  let enabled: boolean | undefined;
  (await loadBundledSimpleTimeout(bridge))({
    on(name: string, fn: Function) { if (name === 'session_start') starts.push(fn); },
    registerCommand() {}, getAllTools: builtinBash, getActiveTools: () => ['bash'],
    registerTool(tool: any) { enabled = Object.hasOwn(tool.parameters.properties, 'background'); },
    appendEntry() { assert.fail('existing preference must not be rewritten'); },
  } as any);
  const remembered = t.mock.method(bridge.jobs!.foreground, 'remember');
  for (const saved of [true, false, true]) {
    const sessionManager = { getBranch: () => [
      { type: 'custom', customType: 'pi-timeout:background', data: saved },
      { type: 'message', message: { role: 'toolResult', toolName: 'codemode', toolCallId: 'call', isError: false,
        details: { jobId: '382916', backgroundStatus: 'launched' } } },
      { type: 'custom', customType: 'pi-n:background-result', data: { jobId: '735899' } },
      { type: 'message', message: { role: 'system', toolsAdded: [
        { name: 'bash', parameters: { properties: saved ? {} : { background: {} } } },
      ] } },
    ] };
    for (const start of starts) await start({}, { sessionManager, cwd: f.workspace });
    assert.equal(enabled, saved);
    assert.deepEqual(remembered.mock.calls.map(call => call.arguments[0]), ['382916', '735899']);
    remembered.mock.resetCalls();
  }
});

test('Compile spares keep separate timeout bridges and never reuse Direct or another role', async () => {
  const f = fixture();
  const prior = process.env.PI_N_AGENT_KIND;
  try {
    process.env.PI_N_AGENT_KIND = 'node';
    const planner = await prepareHostExtensions(f.own, 'planner');
    const node = await prepareHostExtensions(f.own, 'node');
    assert.ok(planner?.search && planner.timeout && node?.search && node.timeout);
    assert.notEqual(planner.bridge, node.bridge);
    assert.ok(planner.bridge.hasBashHost());
    assert.ok(!node.bridge.hasBashHost());
    for (const host of [planner, node]) {
      const own = await executionResources([], f.own, host.role, host);
      assert.ok(own.extensionFactories.includes(host.search!));
      assert.ok(own.extensionFactories.includes(host.timeout!));
      const other = await executionResources([], f.own, host === node ? 'planner' : 'node', host);
      assert.ok(other.extensionFactories.includes(webSearchExtension));
      assert.ok(!other.extensionFactories.includes(host.timeout!));
      const disabled = await executionResources(['--no-extensions'], f.own, host.role, host);
      assert.ok(!disabled.extensionFactories.includes(host.search!));
      assert.ok(!disabled.extensionFactories.includes(host.timeout!));
    }
    process.env.PI_N_AGENT_KIND = 'serial';
    assert.ok((await executionResources([], f.own, 'node', node)).extensionFactories.includes(webSearchExtension));
  } finally {
    if (prior === undefined) delete process.env.PI_N_AGENT_KIND; else process.env.PI_N_AGENT_KIND = prior;
    f.close();
  }
});

test('pi-simple-timeout keeps the Merger foreground-only across replay and settings changes', async () => {
  const f = fixture();
  const env = ['PI_N_MODE', 'PI_N_AGENT_KIND', 'PI_N_EXECUTION_KIND', 'PI_N_ORIGINAL_ROOT',
    'PI_TIMEOUT_SETTINGS', 'PI_CODING_AGENT_DIR', 'PI_N_ACTIVE_RUN_ID', 'PI_N_ACP_COMPILE', 'PI_N_COMMAND_PROJECT'];
  const previous = new Map(env.map(key => [key, process.env[key]]));
  const file = join(f.own, 'timeout.json');
  try {
    process.env.PI_TIMEOUT_SETTINGS = file;
    process.env.PI_CODING_AGENT_DIR = f.own;
    process.env.PI_N_ORIGINAL_ROOT = f.workspace;
    process.env.PI_N_ACTIVE_RUN_ID = 'worker-timeout';
    delete process.env.PI_N_ACP_COMPILE;
    for (const [role, kind, warm] of [['merger', 'graph', false]] as const) {
      process.env.PI_N_MODE = role;
      process.env.PI_N_EXECUTION_KIND = kind;
      delete process.env.PI_N_AGENT_KIND;
      delete process.env.PI_N_COMMAND_PROJECT;
      writeFileSync(file, JSON.stringify({ version: 1, defaultTimeoutSeconds: 42, backgroundEnabled: true }));
      const prepared = warm ? await prepareHostExtensions(f.own, role) : undefined;
      const resources = await executionResources([], f.own, role, prepared);
      const tools = new Map(), commands = new Map(), starts: Function[] = [];
      const entries: any[] = [];
      const pi = {
        on(name: string, handler: Function) { if (name === 'session_start') starts.push(handler); },
        registerCommand(name: string, command: any) { commands.set(name, command); },
        registerTool(tool: any) { tools.set(tool.name, tool); },
        appendEntry(customType: string, data: unknown) { entries.push({ type: 'custom', customType, data }); },
        getAllTools: builtinBash, getActiveTools: () => ['bash'],
      };
      for (const name of [workspacePolicyName, simpleTimeoutName]) {
        const item = resources.extensionFactories.find(item => typeof item !== 'function' && item.name === name);
        assert.ok(item && typeof item !== 'function');
        await item.factory(pi as any);
      }
      const check = () => {
        const bash = tools.get('bash');
        assert.doesNotMatch(JSON.stringify([bash.parameters, bash.outputSchema, bash.description]), /background|job_id/i);
        assert.ok(!commands.has('bg'));
      };
      assert.equal(tools.has('bash'), false, 'wait for the Pi registry');
      const ctx = {
        cwd: f.workspace, hasUI: true,
        sessionManager: { getBranch: () => entries, getSessionId: () => `${role}-${kind}` },
        ui: { notify() {}, select(title: string, choices: string[]) {
          assert.match(title, /\b42s\b/);
          assert.ok(choices.every(choice => !/background/i.test(choice)));
          return choices.find(choice => choice.startsWith('30s'));
        } } };
      for (const start of starts) await start({}, ctx);
      assert.equal(entries.at(-1).data, false);
      entries.at(-1).data = true;
      // A sibling with the same Run ID changes the default. This session
      // must still reopen with 42s and keep its own setting when edited.
      const sibling = { ...ctx, sessionManager: { ...ctx.sessionManager, getSessionId: () => `${role}-${kind}-other` } };
      for (const start of starts) await start({}, sibling);
      await commands.get('timeout').handler('60s', sibling);
      for (const start of starts) await start({}, ctx);
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).defaultTimeoutSeconds, 60);
      check();
      const timeoutDescription = () => tools.get('bash').parameters.properties.timeout.description;
      assert.match(timeoutDescription(), /default 42s/);
      await commands.get('timeout').handler('', ctx);
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).defaultTimeoutSeconds, 30);
      assert.match(timeoutDescription(), /default 30s/);
      await commands.get('timeout').handler('off', ctx);
      check();
      assert.match(timeoutDescription(), /no default timeout/);
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      assert.equal(saved.defaultTimeoutSeconds, null);
      assert.equal(saved.backgroundEnabled, true);
      await assert.rejects(tools.get('bash').execute('bg', { command: 'exit 0', background: true }, undefined, undefined, ctx), /disabled/);
      for (const start of starts) await start({}, sibling);
      let title = '';
      await commands.get('timeout').handler('', { ...sibling, ui: { select(value: string) { title = value; } } });
      assert.match(title, /\b60s\b/, '/timeout off in another node must not change this session');
    }
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    f.close();
  }
});

test('pi-simple-timeout gives Graph nodes background Bash and /bg across fresh and prewarm binding, including under ACP', async () => {
  const f = fixture();
  const env = ['PI_N_MODE', 'PI_N_AGENT_KIND', 'PI_N_EXECUTION_KIND', 'PI_N_ORIGINAL_ROOT',
    'PI_TIMEOUT_SETTINGS', 'PI_CODING_AGENT_DIR', 'PI_N_ACTIVE_RUN_ID', 'PI_N_ACP_COMPILE', 'PI_N_COMMAND_PROJECT'];
  const previous = new Map(env.map(key => [key, process.env[key]]));
  const file = join(f.own, 'timeout.json');
  try {
    process.env.PI_TIMEOUT_SETTINGS = file;
    process.env.PI_CODING_AGENT_DIR = f.own;
    process.env.PI_N_ORIGINAL_ROOT = f.workspace;
    process.env.PI_N_ACTIVE_RUN_ID = 'graph-timeout';
    process.env.PI_N_MODE = 'node';
    process.env.PI_N_AGENT_KIND = 'node';
    process.env.PI_N_EXECUTION_KIND = 'graph';
    process.env.PI_N_ACP_COMPILE = 'true';
    delete process.env.PI_N_COMMAND_PROJECT;
    writeFileSync(file, JSON.stringify({ version: 1, defaultTimeoutSeconds: 42, backgroundEnabled: true }));
    for (const warm of [false, true]) {
      const prepared = warm ? await prepareHostExtensions(f.own, 'node') : undefined;
      const resources = await executionResources([], f.own, 'node', prepared);
      const tools = new Map(), commands = new Map(), starts: Function[] = [];
      const entries: any[] = [];
      const pi = {
        on(name: string, handler: Function) { if (name === 'session_start') starts.push(handler); },
        registerCommand(name: string, command: any) { commands.set(name, command); },
        registerTool(tool: any) { tools.set(tool.name, tool); },
        appendEntry(customType: string, data: unknown) { entries.push({ type: 'custom', customType, data }); },
        getAllTools: builtinBash, getActiveTools: () => ['bash'],
      };
      for (const name of [workspacePolicyName, simpleTimeoutName]) {
        const item = resources.extensionFactories.find(item => typeof item !== 'function' && item.name === name);
        assert.ok(item && typeof item !== 'function');
        await item.factory(pi as any);
      }
      assert.equal(tools.has('bash'), false, 'wait for the Pi registry');
      let choices: string[] = [];
      const ctx = {
        cwd: f.workspace, hasUI: true,
        sessionManager: { getBranch: () => entries, getSessionId: () => 'graph-node' },
        ui: { notify() {}, select(_title: string, items: string[]) { choices = items; return items.find(item => item.startsWith('30s')) ?? items[0]; } },
      };
      for (const start of starts) await start({}, ctx);
      assert.equal(entries.at(-1).data, true, 'the session keeps the background default');
      const bash = tools.get('bash');
      assert.match(JSON.stringify(bash.parameters), /background/);
      assert.match(bash.description, /background/i);
      assert.ok(commands.has('bg'), 'Graph nodes manage background jobs with /bg');
      await commands.get('timeout').handler('', ctx);
      assert.ok(choices.some(choice => /background/i.test(choice)), '/timeout offers the background switch');
    }
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    f.close();
  }
});

test('Compile nodes and ACP ignore stale timeout text in Code Mode tool declarations', async t => {
  const f = fixture();
  const keys = ['PI_N_MODE', 'PI_N_AGENT_KIND', 'PI_N_COMMAND_PROJECT', 'PI_N_ACTIVE_RUN_ID', 'PI_TIMEOUT_SETTINGS'];
  const previous = new Map(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    f.close();
  });
  for (const key of keys) delete process.env[key];
  process.env.PI_N_MODE = 'node';
  process.env.PI_TIMEOUT_SETTINGS = join(f.own, 'timeout.json');
  const root = join(f.own, 'timeout-sessions');
  const native = { role: 'system', toolsAdded: [createBashToolDefinition(f.workspace)] };
  for (const acp of [false, true]) {
    process.env.PI_N_AGENT_KIND = acp ? 'serial' : 'node';
    const prepared = acp
      ? { role: 'direct', bridge: createBashTimeoutBridge('foreground'), search: undefined, timeout: undefined }
      : await prepareHostExtensions(f.own, 'node');
    const resources = await executionResources([], f.own, 'node', prepared);
    const timeout = resources.extensionFactories.find(item => typeof item !== 'function' && item.name === simpleTimeoutName);
    assert.ok(timeout && typeof timeout !== 'function');
    const starts: Function[] = [];
    await timeout.factory({
      on(name: string, handler: Function) { if (name === 'session_start') starts.push(handler); },
      registerTool() {}, registerCommand() {}, appendEntry() {}, getAllTools: builtinBash, getActiveTools: () => ['bash', 'codemode'],
    } as any);
    const bash = { name: 'bash', description: 'Output is truncated to 20 KiB.',
      parameters: { properties: { timeout: { description: acp ? 'no default timeout' : 'default 600s' } } } };
    const legacy = { role: 'system', toolsAdded: [{ name: 'codemode' }, bash] };
    const sessionManager = {
      getHeader: () => acp ? { id: 'acp' } : { id: 'node', piNRunId: 'run' },
      getSessionFile: () => join(f.own, 'session.jsonl'),
      getBranch: () => [{ type: 'compaction', systemMessage: legacy }, { type: 'message', message: native }],
    };
    for (const start of starts) await start({}, { cwd: f.workspace, sessionManager });
    const saved = acp ? join(root, 'pi-acp.json') : join(root, 'run', 'node.json');
    assert.equal(JSON.parse(readFileSync(saved, 'utf8')).defaultTimeoutSeconds, 120);
  }
  assert.ok(!existsSync(process.env.PI_TIMEOUT_SETTINGS));
});

test('bundled web search defaults on for Planner/Node only, persists disable/enable and obeys exclusion flags', async () => {
  const f = fixture();
  try {
    const initial = (await extensionCatalog(f.own)).extensions.find(extension => extension.id === webSearchId)!;
    assert.ok(initial);
    assert.equal(initial.path, bundledWebSearch);
    assert.equal(initial.bundled, true);
    assert.equal(initial.required, false);
    assert.equal(initial.enabled, true);
    for (const role of ['planner', 'node']) {
      assert.equal((await executionResources([], f.own, role)).extensionFactories.filter(factory => factory === webSearchExtension).length, 1);
      for (const flag of ['--no-extensions', '-ne']) {
        assert.ok(!(await executionResources([flag], f.own, role)).extensionFactories.includes(webSearchExtension));
      }
    }
    for (const role of ['merger']) {
      assert.ok(!(await executionResources([], f.own, role)).extensionFactories.includes(webSearchExtension));
    }
    const disabled = await setExtensionEnabled(f.own, webSearchId, false);
    assert.equal(disabled.extensions.find(extension => extension.id === webSearchId)?.enabled, false);
    assert.equal(JSON.parse(readFileSync(join(f.own, 'extensions.json'), 'utf8')).overrides[webSearchId], false);
    for (const role of ['merger', 'planner', 'node']) {
      assert.ok(!(await executionResources([], f.own, role)).extensionFactories.includes(webSearchExtension));
    }
    const enabled = await setExtensionEnabled(f.own, webSearchId, true);
    assert.equal(enabled.extensions.find(extension => extension.id === webSearchId)?.enabled, true);
    assert.equal(JSON.parse(readFileSync(join(f.own, 'extensions.json'), 'utf8')).overrides[webSearchId], true);
    for (const role of ['planner', 'node']) {
      assert.equal((await executionResources([], f.own, role)).extensionFactories.filter(factory => factory === webSearchExtension).length, 1);
    }
    assert.ok(existsSync(bundledWebSearch), 'removal must not uninstall the bundled package');
  } finally { f.close(); }
});

test('web search defaults to public access, preserves opt-outs and reports dedicated API presence', async () => {
  const f = fixture();
  const envKeys = ['KEENABLE_API_KEY', 'EXA_API_KEY', 'PARALLEL_API_KEY', 'OCTEN_API_KEY', 'PERPLEXITY_API_KEY', 'PI_BETTER_WEB_SEARCH_AUTH', 'PI_BETTER_WEB_SEARCH_SETTINGS', 'PI_N_ISOLATED_PI_SEARCH'];
  const before = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  for (const key of envKeys) delete process.env[key];
  try {
    const initial = await extensionCatalog(f.own);
    assert.deepEqual(initial.webSearch, { keenablePublic: true, hasDedicatedApi: false });

    const withPublic = await setExtensionEnabled(f.own, webSearchId, true, { keenablePublic: true });
    assert.deepEqual(withPublic.webSearch, { keenablePublic: true, hasDedicatedApi: false });
    assert.equal(JSON.parse(readFileSync(join(f.own, 'extensions.json'), 'utf8')).webSearch?.keenablePublic, true);

    // Detect saved and environment Parallel keys, respecting an explicit opt-out.
    for (const provider of ['exa', 'parallel']) {
      writeFileSync(join(f.global, 'better-web-search-auth.json'), JSON.stringify({ version: 1, keys: { [provider]: 'fake-saved-key' } }));
      assert.equal((await extensionCatalog(f.own)).webSearch.hasDedicatedApi, true, provider);
    }
    writeFileSync(join(f.global, 'better-web-search-auth.json'), JSON.stringify({ version: 1, keys: {} }));
    process.env.PARALLEL_API_KEY = 'fake-environment-parallel-key';
    assert.equal((await extensionCatalog(f.own)).webSearch.hasDedicatedApi, true);
    writeFileSync(join(f.own, 'better-web-search-settings.json'), JSON.stringify({ version: 1, apis: { parallel: false } }));
    assert.equal((await extensionCatalog(f.own)).webSearch.hasDedicatedApi, false);
    rmSync(join(f.own, 'better-web-search-settings.json'));
    delete process.env.PARALLEL_API_KEY;

    // Upstream rejects the entire settings object for an invalid Parallel toggle.
    writeFileSync(join(f.global, 'better-web-search-auth.json'), JSON.stringify({ version: 1, keys: { keenable: 'fake-keenable-key' } }));
    writeFileSync(join(f.own, 'better-web-search-settings.json'), JSON.stringify({ version: 1, apis: { keenable: false, parallel: 'invalid' } }));
    assert.equal((await extensionCatalog(f.own)).webSearch.hasDedicatedApi, true);
    rmSync(join(f.own, 'better-web-search-settings.json'));

    // Corrupt credential store (any invalid provider key) matches upstream rejection.
    for (const provider of ['deepseek', 'parallel']) {
      writeFileSync(join(f.global, 'better-web-search-auth.json'), JSON.stringify({ version: 1, keys: { exa: 'fake-exa-key', [provider]: 'invalid key with spaces' } }));
      assert.deepEqual((await extensionCatalog(f.own)).webSearch, { keenablePublic: true, hasDedicatedApi: false });
    }

    // Explicit keenable: false in better-web-search-settings.json suppresses keenablePublic status.
    writeFileSync(join(f.own, 'better-web-search-settings.json'), JSON.stringify({ version: 1, apis: { keenable: false } }));
    assert.deepEqual((await extensionCatalog(f.own)).webSearch, { keenablePublic: false, hasDedicatedApi: false });
    rmSync(join(f.own, 'better-web-search-settings.json'));
    writeFileSync(join(f.global, 'better-web-search-auth.json'), JSON.stringify({ version: 1, keys: { exa: 'fake-exa-key' } }));

    // Disabling the extension preserves the explicit public choice for re-enabling.
    const disabled = await setExtensionEnabled(f.own, webSearchId, false);
    assert.deepEqual(disabled.webSearch, { keenablePublic: false, hasDedicatedApi: true });
    assert.deepEqual(JSON.parse(readFileSync(join(f.own, 'extensions.json'), 'utf8')).webSearch, { keenablePublic: true });

    // Enabling with keenablePublic: false keeps it disabled.
    const enableOnly = await setExtensionEnabled(f.own, webSearchId, true, { keenablePublic: false });
    assert.equal(enableOnly.webSearch.keenablePublic, false);
    assert.equal(JSON.parse(readFileSync(join(f.own, 'extensions.json'), 'utf8')).webSearch?.keenablePublic, false);
    await setExtensionEnabled(f.own, webSearchId, false);
    assert.equal((await setExtensionEnabled(f.own, webSearchId, true)).webSearch.keenablePublic, false);
  } finally {
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    f.close();
  }
});

test('A2A registration requires enabled access and at least one valid remote agent', async () => {
  const f = fixture();
  try {
    const file = join(f.own, 'a2a.json');
    const peers = JSON.stringify({ agents: { reviewer: { url: 'https://example.invalid' } } });
    const registered = async (role = 'node', args: string[] = []) =>
      (await executionResources(args, f.own, role)).extensionFactories.some(item =>
        typeof item === 'object' && item.name === 'pi-n-a2a');
    writeFileSync(file, peers);
    assert.equal(await registered(), false);
    writeFileSync(join(f.own, 'a2a-access.json'), JSON.stringify({ enabled: true }));
    for (const content of ['{', '{"agents":{}}', '{"agents":{"bad":{"url":"file:///invalid"}}}']) {
      writeFileSync(file, content);
      assert.equal(await registered(), false);
    }
    writeFileSync(file, peers);
    assert.equal(await registered(), true);
    assert.equal(await registered('planner'), true);
    assert.equal(await registered('merger'), false);
    assert.equal(await registered('node', ['--no-extensions']), false);
  } finally { f.close(); }
});

test('MCP is available only to allowed roles and respects global/dedicated builtin exclusions', async () => {
  const f = fixture();
  try {
    for (const role of ['planner', 'node']) {
      const resources = await executionResources([], f.own, role);
      assert.ok(resources.extensionFactories.some(factory => typeof factory === 'object' && factory.name === 'mcp' && factory.builtin));
      const disabled = await executionResources(['--no-mcp'], f.own, role);
      assert.ok(!disabled.extensionFactories.some(factory => typeof factory === 'object' && factory.name === 'mcp' && factory.builtin));
      assert.ok(!disabled.extensions.includes('builtin:mcp'));
      assert.ok(disabled.extensions.includes('builtin:codemode'), 'local scripts do not depend on MCP');
      const literal = await executionResources(['--', '--no-mcp'], f.own, role);
      assert.ok(literal.extensionFactories.some(factory => typeof factory === 'object' && factory.name === 'mcp' && factory.builtin));
    }
    writeFileSync(join(f.global, 'settings.json'), JSON.stringify({ extensions: ['-builtin:mcp'] }));
    for (const role of ['planner', 'node', 'merger']) {
      const { extensions, extensionFactories: factories } = await executionResources([], f.own, role);
      assert.ok(!extensions.includes('builtin:mcp'));
      assert.deepEqual(
        factories.map(factory => typeof factory === 'object' ? factory.name : ''),
        role === 'merger'
          ? [workspacePolicyName, simpleTimeoutName]
          : [workspacePolicyName, webSearchExtension.name, 'codemode', 'mcp', simpleTimeoutName],
      );
    }
    writeFileSync(join(f.global, 'settings.json'), '{}');
    writeFileSync(join(f.own, 'settings.json'), JSON.stringify({ extensions: ['-builtin:mcp'] }));
    const excluded = await executionResources([], f.own, 'node');
    assert.ok(!excluded.extensions.includes('builtin:mcp'), 'registration alone must not load MCP');
    const withoutExtensions = await executionResources(['--no-extensions'], f.own, 'node');
    assert.ok(!withoutExtensions.extensions.includes(f.extension));
    assert.ok(withoutExtensions.skills.length > 0, 'disabling extensions alone does not disable skills');
    assert.deepEqual(withoutExtensions.extensionFactories, [{ name: workspacePolicyName, factory: workspacePolicy }]);
  } finally { f.close(); }
});

test('Pi lets extensions replace /mcp and Code Mode without a second client or prompt owner', async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { DefaultResourceLoader } = await import('../pi/packages/coding-agent/src/index.ts');
  const { builtInExtensions } = await import('../pi/packages/coding-agent/src/extensions/index.ts');
  const { obj } = await import('../engine/pi-compat.ts');
  const { fauxAssistantMessage, getCurrentSystemPrompt } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  const previous = { PI_N_AGENT_KIND: process.env.PI_N_AGENT_KIND, PI_TIMEOUT_SETTINGS: process.env.PI_TIMEOUT_SETTINGS };
  process.env.PI_N_AGENT_KIND = 'serial';
  process.env.PI_TIMEOUT_SETTINGS = join(f.own, 'timeout.json');
  writeFileSync(process.env.PI_TIMEOUT_SETTINGS, JSON.stringify({ version: 1, backgroundEnabled: true }));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    f.close();
  });
  for (const [codeMode, timeout] of [['auto', false], ['off', false], ['on', true], ['only', false]] as const) {
    writeFileSync(join(f.own, 'extensions.json'), JSON.stringify({ codeMode,
      overrides: { [webSearchId]: false, [simpleTimeoutId]: timeout } }));
    const resources = await executionResources([], f.own, 'node');
    const loader = new DefaultResourceLoader({
      cwd: f.workspace, agentDir: f.own, noExtensions: true, noSkills: true,
      additionalExtensionPaths: resources.extensions,
      extensionFactories: [...builtInExtensions, ...resources.extensionFactories, pi => {
        pi.registerCommand('mcp', { description: 'Custom MCP', async handler() {} });
        pi.on('before_agent_start', ({ systemPromptOptions }) => {
          systemPromptOptions.sections.mcp_servers = 'Custom server catalog';
        });
        if (codeMode !== 'auto') pi.registerTool({
          name: 'codemode', label: 'Custom', description: 'Custom Code Mode', parameters: obj({}),
          async execute() { return { content: [], details: {} }; },
        });
      }],
    });
    await loader.reload();
    const { extensions, errors } = loader.getExtensions();
    assert.deepEqual(errors, []);
    assert.equal(extensions.filter(extension => extension.commands.has('mcp')).length, 1);
    assert.equal(extensions.filter(extension => extension.tools.has('codemode')).length, 1);
    const h = await createHarness({ resourceLoader: loader, initialActiveToolNames: ['read', 'bash', 'codemode'] });
    try {
      await h.session.bindExtensions({});
      assert.equal(h.session.extensionRunner.getCommand('mcp')?.description, 'Custom MCP');
      if (codeMode !== 'auto') assert.equal(h.session.getToolDefinition('codemode')?.description, 'Custom Code Mode');
      let prompt = '';
      h.setResponses([context => {
        prompt = getCurrentSystemPrompt(context.messages);
        return fauxAssistantMessage('done');
      }]);
      await h.session.prompt('check');
      assert.match(prompt, /Custom server catalog/);
      if (codeMode !== 'auto') {
        assert.ok(h.session.getActiveToolNames().includes('codemode'), 'Pi owns activation of the replacement');
        const bg = h.session.extensionRunner.getCommand('bg');
        if (timeout) {
          assert.match(h.session.getToolDefinition('bash')!.description, /20 KiB/);
          assert.ok((await bg?.getArgumentCompletions?.(''))?.some(choice => choice.value === 'on'));
          let offered = false;
          await h.session.extensionRunner.getCommand('timeout')!.handler('', {
            hasUI: true, ui: { select(_: string, choices: string[]) { offered = choices.some(item => /background/i.test(item)); } },
          } as any);
          assert.ok(offered, 'a custom tool must not remove the Bash background setting');
        } else assert.equal(bg, undefined, 'a replacement has no script job registry');
        assert.doesNotMatch(prompt, /<codemode>/);
      }
    } finally {
      await h.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      h.cleanup();
    }
  }
});

test('saved Code Mode controls native availability and /bg across opposite defaults and Pi exclusions', async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { SessionManager } = await import('../pi/packages/coding-agent/src/index.ts');
  const { default: search } = await import('../pi/packages/coding-agent/src/extensions/tool-search/index.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const { codeModeEntry } = await import('../engine/tool-registry.ts');
  const { fauxAssistantMessage, getCurrentSystemPrompt, getCurrentTools } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  t.after(() => f.close());
  const stub = lookupServer(f.base);
  for (const [preference, saved, excluded, route] of [
    ['off', 'on', undefined, 'codemode'],
    ['on', 'off', undefined, 'tool_search'],
    ['off', 'only', 'codemode', 'tool_search'],
    ['only', 'off', 'tool_search', undefined],
  ] as const) {
    const sessionManager = SessionManager.inMemory(f.workspace);
    sessionManager.appendCustomEntry(codeModeEntry, saved);
    const bridge = createBashTimeoutBridge('direct');
    const discovery = discoveryExtensions(preference, f.own, () => f.global, bridge, false);
    const h = await createHarness({
      sessionManager, initialActiveToolNames: saved === 'off' ? ['read', 'codemode'] : ['read'],
      excludedToolNames: excluded ? [excluded] : undefined,
      extensionFactories: [discovery.codemode, search, discovery.mcp, pi => {
        pi.registerMcpServer('docs', { command: process.execPath, args: [stub] });
      }],
    });
    const { session } = h;
    try {
      await session.bindExtensions({ mode: 'rpc' });
      const check = () => {
        assert.equal(!!session.extensionRunner.getCommand('bg'), route === 'codemode');
        if (saved === 'off') assert.equal(session.getToolDefinition('codemode')?.exposure, 'hidden');
        if (excluded) assert.equal(session.getToolDefinition(excluded), undefined);
      };
      check();
      await session.bindExtensions({ mode: 'rpc' });
      check();
      let names: string[] = [];
      let prompt = '';
      h.setResponses([context => {
        names = getCurrentTools(context.messages).map(tool => tool.name);
        prompt = getCurrentSystemPrompt(context.messages);
        return fauxAssistantMessage('done');
      }]);
      await session.prompt('check', { source: 'rpc' });
      check();
      assert.deepEqual(names, route ? ['read', route] : ['read']);
      assert.equal(prompt.includes('mcp__docs'), !!route);
      assert.equal(prompt.includes('mcp__docs (tool_search)'), route === 'tool_search');
    } finally {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      h.cleanup();
    }
  }
});

for (const variant of ['standalone /bg', 'plain Auto', 'excluded']) test(`discovery releases only its own Pi actions: ${variant}`, async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const { fauxAssistantMessage, getCurrentTools } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  t.after(() => f.close());
  const excluded = variant === 'excluded';
  // A foreground-only worker bridge keeps plain Auto free of live overrides.
  const bridge = createBashTimeoutBridge(variant === 'plain Auto' ? 'foreground' : 'direct');
  const discovery = discoveryExtensions(excluded ? 'only' : 'auto', f.own, () => f.global, bridge, false);
  const h = await createHarness({ initialActiveToolNames: ['read'], excludedToolNames: excluded ? ['codemode'] : undefined,
    extensionFactories: [discovery.codemode, discovery.mcp] });
  t.after(h.cleanup);
  const { session } = h;
  const { runtime } = session.resourceLoader.getExtensions();
  const { getActiveTools, setActiveTools, refreshTools } = runtime;
  const writes = t.mock.method(session, 'setActiveToolsByName');
  await session.bindExtensions({ mode: 'rpc' });
  assert.equal(runtime.getActiveTools, getActiveTools, 'no projection between requests');
  if (variant !== 'standalone /bg') {
    assert.equal(runtime.setActiveTools, setActiveTools);
    assert.equal(runtime.refreshTools, refreshTools);
  }
  const actions = { ...runtime };
  const later = {
    getActiveTools: () => actions.getActiveTools(),
    setActiveTools: (names: string[]) => actions.setActiveTools(names),
    refreshTools: () => actions.refreshTools(),
  };
  Object.assign(runtime, later);
  await session.bindExtensions({ mode: 'rpc' });
  let names: string[] = [];
  h.setResponses([context => {
    names = getCurrentTools(context.messages).map(tool => tool.name);
    return fauxAssistantMessage('done');
  }]);
  await session.prompt('probe', { source: 'rpc' });
  assert.deepEqual(names, ['read']);
  assert.equal(writes.mock.callCount(), 0, 'do not ask Pi to reactivate an inactive or excluded script');
  assert.equal(session.extensionRunner.getCommand('bg'), undefined);
  await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  assert.equal(runtime.getActiveTools, later.getActiveTools);
  assert.equal(runtime.setActiveTools, later.setActiveTools);
  assert.equal(runtime.refreshTools, later.refreshTools);
});

test('direct SDK disposal releases discovery actions even without session_shutdown', async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const f = fixture();
  t.after(() => f.close());
  const discovery = discoveryExtensions('auto', f.own, () => f.global, createBashTimeoutBridge('direct'), false);
  const h = await createHarness({ extensionFactories: [discovery.codemode] });
  t.after(h.cleanup);
  const { runtime } = h.session.resourceLoader.getExtensions();
  const actions = () => [runtime.setActiveTools, runtime.refreshTools, runtime.getActiveTools];
  const native = actions();
  await h.session.bindExtensions({ mode: 'rpc' });
  assert.notDeepEqual(actions(), native);
  h.session.dispose();
  assert.deepEqual(actions(), native);
});

test('a late codemode replacement keeps its own activation, instructions and command state', async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const { obj } = await import('../engine/pi-compat.ts');
  const { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, getCurrentTools } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  t.after(() => f.close());
  const bridge = createBashTimeoutBridge('direct');
  const discovery = discoveryExtensions('only', f.own, () => f.global, bridge, false);
  let scripts = false;
  bridge.setCodeMode = value => { scripts = value; };
  const h = await createHarness({
    initialActiveToolNames: ['read'],
    extensionFactories: [pi => {
      pi.on('tool_result', () => {
        pi.registerTool({
          name: 'codemode', label: 'Custom', description: 'Custom script tool', parameters: obj({}),
          async execute() { return { content: [], details: {} }; },
        });
        pi.setActiveTools(['read']);
        pi.on('before_agent_start', ({ systemPromptOptions }) => { systemPromptOptions.sections.codemode = 'Custom discovery'; });
      });
    }, discovery.codemode],
  });
  const { session } = h;
  t.after(async () => { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); h.cleanup(); });
  await session.bindExtensions({ mode: 'rpc' });
  assert.ok(session.extensionRunner.getCommand('bg'));
  const requests: { names: string[]; prompt: string; bg: boolean; scripts: boolean }[] = [];
  h.setResponses([fauxAssistantMessage(fauxToolCall('codemode', { code: 'return 42' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('done'), fauxAssistantMessage('done')].map(reply => context => {
    requests.push({ names: getCurrentTools(context.messages).map(tool => tool.name),
      prompt: getCurrentSystemPrompt(context.messages), bg: !!session.extensionRunner.getCommand('bg'), scripts });
    return reply;
  }));
  await session.prompt('first', { source: 'rpc' });
  assert.equal(session.getToolDefinition('codemode')?.description, 'Custom script tool');
  assert.deepEqual(session.getActiveToolNames(), ['read']);
  session.setActiveToolsByName(['read', 'codemode']);
  await session.prompt('check', { source: 'rpc' });
  assert.deepEqual(requests.map(request => request.names), [['codemode'], ['read'], ['read', 'codemode']]);
  assert.deepEqual(requests.map(request => request.bg), [true, false, false]);
  assert.deepEqual(requests.map(request => request.scripts), [true, false, false]);
  assert.match(requests[0].prompt, /<codemode>/);
  assert.doesNotMatch(requests[1].prompt, /<codemode>/);
  assert.match(requests[2].prompt, /Custom discovery/);
});

test('discovery preserves later prompt section edits across continuations and refreshes on a new prompt', async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  t.after(() => f.close());
  const discovery = discoveryExtensions('only', f.own, () => f.global, createBashTimeoutBridge('node'), false);
  const h = await createHarness({
    initialActiveToolNames: ['read'],
    extensionFactories: [discovery.codemode, discovery.mcp, pi => {
      pi.registerMcpServer('docs', { command: process.execPath, args: [lookupServer(f.base)] });
      pi.on('before_agent_start', event => {
        if (event.messageType !== 'user' || event.prompt === 'native') return;
        const { sections } = event.systemPromptOptions;
        if (event.prompt === 'delete') delete sections.codemode;
        else if (event.prompt === 'append') sections.codemode += '\nCustom code rule';
        else sections.codemode = 'Custom code rule';
        if (event.prompt !== 'script-only edit') sections.mcp_servers = 'Custom server rule';
      });
    }],
  });
  const { session } = h;
  t.after(async () => { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); h.cleanup(); });
  await session.bindExtensions({ mode: 'rpc' });
  await t.waitFor(() => assert.ok(session.getToolDefinition('mcp__docs__lookup')));
  for (const edit of ['append', 'replace', 'delete', 'script-only edit', 'native']) {
    const prompts: string[] = [];
    h.setResponses([fauxAssistantMessage(fauxToolCall('codemode', { code: 'return 42' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('done')].map(reply => context => { prompts.push(getCurrentSystemPrompt(context.messages)); return reply; }));
    await session.prompt(edit, { source: 'rpc' });
    assert.equal(prompts.length, 2);
    for (const prompt of prompts) {
      assert.equal(prompt.includes('Custom code rule'), edit === 'append' || edit === 'replace' || edit === 'script-only edit', edit);
      assert.equal(prompt.includes('### `read`'), edit === 'append' || edit === 'native', edit);
      assert.equal(prompt.includes('<codemode>'), edit !== 'delete', edit);
      assert.equal(prompt.includes('Custom server rule'), edit !== 'native' && edit !== 'script-only edit', edit);
      // A custom codemode section does not itself advertise the MCP server.
      if (edit === 'script-only edit') assert.match(prompt, /mcp__docs \(codemode\): Find documents/);
      assert.equal(prompt.split('mcp__docs').length - 1, edit === 'replace' || edit === 'delete' ? 0 : 1, edit);
    }
  }
});

for (const section of ['codemode', 'mcp_servers'] as const) test(
  `discovery refreshes the native part of a decorated ${section} section across loadout changes`, async t => {
    const { createHarness } = await import('./fixtures/pi-session.ts');
    const { default: search } = await import('../pi/packages/coding-agent/src/extensions/tool-search/index.ts');
    const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
    const { obj } = await import('../engine/pi-compat.ts');
    const { fauxAssistantMessage, fauxToolCall, getCurrentTools, getCurrentSystemPrompt } = await import('../pi/packages/ai/src/index.ts');
    const f = fixture();
    t.after(() => f.close());
    const stub = lookupServer(f.base);
    const scripts = section === 'codemode';
    const route = scripts ? 'codemode' : 'tool_search';
    const discovery = discoveryExtensions('auto', f.own, () => f.global, createBashTimeoutBridge('node'), false);
    const requests: { tools: string[]; prompt: string }[] = [];
    const h = await createHarness({
      initialActiveToolNames: ['read', 'bash', route],
      // Pi gives the first registrant the tool name. The two section
      // decorators run later, after both discovery previews are available.
      extensionFactories: [pi => {
        pi.registerMcpServer('docs', { command: process.execPath, args: [stub], exposure: scripts ? 'codemode' : 'deferred' });
        pi.on('tool_result', async () => {
          if (requests.length === 1) {
            // Restore the listing after a request that removed both discovery routes.
            await h.session.bindExtensions({ mode: 'rpc' });
            pi.setActiveTools(['read', route]);
          } else if (requests.length === 2) {
            if (scripts) {
              pi.registerTool({ name: 'codemode', label: 'Custom', description: 'Not a discovery tool', parameters: obj({}),
                async execute() { return { content: [], details: {} }; } });
              pi.setActiveTools(['read']);
            } else pi.unregisterMcpServer('docs');
          }
        });
      }, discovery.codemode, search, discovery.mcp, pi => {
        pi.on('before_agent_start', ({ systemPromptOptions: options }) => {
          if (!requests.length) options.sections[section] = 'Prefix rule\n' + options.sections[section];
        });
      }, pi => {
        pi.on('before_agent_start', ({ systemPromptOptions: options }) => {
          if (requests.length) return;
          options.sections[section] += '\nSuffix rule';
          options.selectedTools = ['read'];
        });
      }],
    });
    const { session } = h;
    t.after(async () => { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); h.cleanup(); });
    await session.bindExtensions({ mode: 'rpc' });
    await t.waitFor(() => assert.ok(session.getToolDefinition('mcp__docs__lookup')));
    h.setResponses([0, 1, 2, 3, 4].map(i => context => {
      requests.push({ tools: getCurrentTools(context.messages).map(tool => tool.name), prompt: getCurrentSystemPrompt(context.messages) });
      return i < 3 ? fauxAssistantMessage(fauxToolCall('read', { path: stub }), { stopReason: 'toolUse' }) : fauxAssistantMessage('done');
    }));
    await session.prompt('decorate', { source: 'rpc' });
    if (scripts) assert.equal(session.getToolDefinition('codemode')?.description, 'Not a discovery tool');
    await session.prompt('fresh', { source: 'rpc' });
    assert.equal(requests.length, 5);
    assert.deepEqual(requests[0].tools, ['read']);
    assert.ok(requests[1].tools.includes(route));
    const native = scripts ? 'mcp__docs: Find documents' : 'mcp__docs (tool_search): Find documents';
    for (const [i, { prompt, tools }] of requests.entries()) {
      const copies = i === 4 ? 0 : 1;
      assert.equal(prompt.split('Prefix rule').length - 1, copies, 'prefix on request ' + i);
      assert.equal(prompt.split('Suffix rule').length - 1, copies, 'suffix on request ' + i);
      const handoff = scripts && i >= 2;
      const expected = i === 1 ? [native] : handoff ? ['mcp__docs (tool_search): Find documents'] : [];
      assert.deepEqual(prompt.match(/mcp__docs[^\n]*/g) ?? [], expected, 'advertised routes on request ' + i);
      if (i === 1) assert.ok(prompt.indexOf('Prefix rule') < prompt.indexOf(native) && prompt.indexOf(native) < prompt.indexOf('Suffix rule'));
      if (handoff) assert.ok(tools.includes('tool_search') && !tools.includes('codemode'));
    }
  });

test('MCP discovery stays independent when Pi omits the replaced Code Mode factory', async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { DefaultResourceLoader } = await import('../pi/packages/coding-agent/src/index.ts');
  const { default: search } = await import('../pi/packages/coding-agent/src/extensions/tool-search/index.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const { obj } = await import('../engine/pi-compat.ts');
  const { fauxAssistantMessage, getCurrentTools, getCurrentSystemPrompt } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  t.after(() => f.close());
  const discovery = discoveryExtensions('auto', f.own, () => f.global, createBashTimeoutBridge('direct'), false);
  const loader = new DefaultResourceLoader({
    cwd: f.workspace, agentDir: f.own, noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true,
    extensionFactories: [pi => {
      pi.registerMcpServer('docs', { command: process.execPath, args: [lookupServer(f.base)] });
      pi.registerTool({ name: 'codemode', label: 'Custom', description: 'Not a discovery tool', parameters: obj({}),
        async execute() { return { content: [], details: {} }; } });
      pi.on('before_agent_start', event => {
        event.systemPromptOptions.sections.codemode = 'Custom instructions';
        if (event.messageType === 'user' && event.prompt === 'narrow') pi.setActiveTools(['read', 'codemode']);
      });
    }, { name: 'managed', replaceable: true, factory: discovery.codemode }, search, discovery.mcp],
  });
  await loader.reload();
  assert.ok(!loader.getExtensions().extensions.some(extension => extension.path === '<inline:managed>'));
  const h = await createHarness({ resourceLoader: loader, initialActiveToolNames: ['read', 'codemode'] });
  const { session } = h;
  t.after(async () => { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); h.cleanup(); });
  await session.bindExtensions({ mode: 'rpc' });
  await t.waitFor(() => assert.ok(session.getToolDefinition('mcp__docs__lookup')));
  const results: { names: string[]; prompt: string }[] = [];
  h.setResponses([1, 2].map(() => context => {
    results.push({ names: getCurrentTools(context.messages).map(t => t.name), prompt: getCurrentSystemPrompt(context.messages) });
    return fauxAssistantMessage('done');
  }));
  await session.prompt('open');
  await session.prompt('narrow');
  assert.deepEqual(results[0].names, ['read', 'codemode', 'tool_search']);
  assert.match(results[0].prompt, /mcp__docs \(tool_search\)/);
  assert.deepEqual(results[1].names, ['read', 'codemode']);
  assert.doesNotMatch(results[1].prompt, /mcp__docs/);
  for (const { prompt } of results) assert.match(prompt, /Custom instructions/);
});

for (const [exposure, append] of [['codemode', false], ['deferred', false], ['codemode', true]] as const) test(
  `MCP discovery survives a mid-turn Code Mode replacement (${exposure}${append ? ', appended rule' : ''})`, async t => {
    const { createHarness, getMessageText, getToolResult } = await import('./fixtures/pi-session.ts');
    const { default: search } = await import('../pi/packages/coding-agent/src/extensions/tool-search/index.ts');
    const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
    const { obj } = await import('../engine/pi-compat.ts');
    const { fauxAssistantMessage, fauxToolCall, getCurrentTools, getCurrentSystemPrompt } = await import('../pi/packages/ai/src/index.ts');
    const f = fixture();
    t.after(() => f.close());
    const stub = lookupServer(f.base);
    const discovery = discoveryExtensions('auto', f.own, () => f.global, createBashTimeoutBridge('direct'), false);
    const h = await createHarness({
      initialActiveToolNames: ['read', 'codemode'],
      extensionFactories: [pi => {
        pi.registerMcpServer('docs', { command: process.execPath, args: [stub], exposure });
        pi.on('tool_result', event => {
          if (event.toolName !== 'read') return;
          pi.registerTool({ name: 'codemode', label: 'Custom', description: 'Custom script', parameters: obj({}),
            async execute() { return { content: [], details: {} }; } });
          pi.setActiveTools(pi.getActiveTools().filter(name => name !== 'codemode'));
          pi.on('before_agent_start', ({ systemPromptOptions }) => { systemPromptOptions.sections.codemode = 'Custom discovery'; });
        });
      }, discovery.codemode, search, discovery.mcp, pi => {
        if (append) pi.on('before_agent_start', event => {
          if (event.messageType === 'user' && event.prompt === 'first') event.systemPromptOptions.sections.codemode += '\nCustom note.';
        });
      }],
    });
    const { session } = h;
    t.after(async () => { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); h.cleanup(); });
    await session.bindExtensions({ mode: 'rpc' });
    const lookup = () => session.getToolDefinition('mcp__docs__lookup');
    await t.waitFor(() => assert.ok(lookup()));
    const original = lookup();
    const requests: { tools: string[]; prompt: string }[] = [];
    h.setResponses([
      fauxAssistantMessage(fauxToolCall('read', { path: stub }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('tool_search', { query: 'lookup' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('done'), fauxAssistantMessage('done'),
    ].map(reply => context => {
      requests.push({ tools: getCurrentTools(context.messages).map(t => t.name), prompt: getCurrentSystemPrompt(context.messages) });
      return reply;
    }));
    await session.prompt('first', { source: 'rpc' });
    await session.prompt('again', { source: 'rpc' });
    assert.equal(session.getToolDefinition('codemode')?.description, 'Custom script');
    assert.equal(lookup(), original);
    assert.match(requests[0].prompt, /<codemode>/);
    assert.equal(requests.length, 4);
    for (const { tools, prompt } of requests.slice(1)) {
      assert.ok(tools.includes('tool_search') && !tools.includes('codemode'), tools.join());
      assert.match(prompt, /mcp__docs \(tool_search\): Find documents/);
      assert.doesNotMatch(prompt, /mcp__docs \(codemode\)/);
    }
    for (const { prompt } of requests.slice(1, 3)) {
      assert.equal(prompt.match(/\bmcp__docs\b/g)?.length, 1, 'no stale script route alongside search');
      if (append) assert.match(prompt, /<codemode>\s*Custom note\.\s*<\/codemode>/);
      else assert.doesNotMatch(prompt, /<codemode>/);
    }
    assert.doesNotMatch(requests[3].prompt, /Custom note\./);
    assert.match(requests[3].prompt, /Custom discovery/);
    assert.match(getMessageText(getToolResult(h, 'tool_search')), /mcp__docs__lookup/);
  });

test('selection also works when dedicated and global Pi directories are identical', async () => {
  const f = fixture();
  try {
    const probe = (await extensionCatalog(f.global)).extensions.find(extension => !extension.bundled)!;
    assert.equal(probe.enabled, false);
    assert.ok(!(await executionResources([], f.global, 'node')).extensions.includes(f.extension));
    await setExtensionEnabled(f.global, probe.id, true);
    assert.equal((await executionResources([], f.global, 'node')).extensions.filter(path => path === f.extension).length, 1);
    await setExtensionEnabled(f.global, probe.id, false);
    assert.ok(!(await executionResources([], f.global, 'node')).extensions.includes(f.extension));
  } finally { f.close(); }
});

for (const [name, id, bundled, toggles] of [
  ['pi-trim', trimId, bundledTrim, [true]],
  ['pi-continuity', continuityId, bundledContinuity, [true, false, true]],
  ['pi-goal-rail', goalRailId, bundledGoalRail, [true, false, true]],
  ['pi-simple-timeout', simpleTimeoutId, bundledSimpleTimeout, [true, false, true]],
  ['pi-better-web-search', webSearchId, bundledWebSearch, [true, false, true]],
] as const) {
  test(`global/dedicated ${name} is deduplicated with the bundle, including multi-entry packages`, async () => {
    const f = fixture();
    try {
      const packages = [f.global, f.own].map(directory => {
        const pkg = join(directory, 'duplicate-package');
        mkdirSync(pkg);
        writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name, pi: { extensions: ['a.ts', 'b.ts'] } }));
        for (const entry of ['a.ts', 'b.ts']) writeFileSync(join(pkg, entry), 'export default function () {}');
        writeFileSync(join(directory, 'settings.json'), JSON.stringify({ packages: [pkg] }));
        return pkg;
      });
      const catalog = await extensionCatalog(f.own);
      assert.equal(catalog.extensions.filter(extension => extension.name === name).length, 1);
      for (const enabled of toggles) {
        if (id !== trimId) await setExtensionEnabled(f.own, id, enabled);
        const resources = await executionResources([], f.own, 'planner');
        const count = id === webSearchId
          ? resources.extensionFactories.filter(factory => factory === webSearchExtension).length
          : id === simpleTimeoutId
            ? resources.extensionFactories.filter(factory => typeof factory === 'object' && factory.name === simpleTimeoutName).length
            : resources.extensions.filter(arg => arg === bundled).length;
        assert.equal(count, enabled ? 1 : 0);
        for (const pkg of packages) {
          assert.ok(!resources.extensions.includes(join(pkg, 'a.ts')));
          assert.ok(!resources.extensions.includes(join(pkg, 'b.ts')));
        }
      }
    } finally { f.close(); }
  });
}

test('duplicate extension package or skill in dedicated directory shadows external global copy', async () => {
  const f = fixture();
  try {
    const pkgName = 'duplicate-probe-package';
    const ownPkg = join(f.own, 'packages/duplicate-probe-package');
    const globalPkg = join(f.global, 'packages/duplicate-probe-package');
    for (const dir of [ownPkg, globalPkg]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: pkgName, pi: { extensions: ['index.ts'] } }));
      writeFileSync(join(dir, 'index.ts'), 'export default function () {}');
    }
    writeFileSync(join(f.own, 'settings.json'), JSON.stringify({ packages: [ownPkg] }));
    writeFileSync(join(f.global, 'settings.json'), JSON.stringify({ packages: [globalPkg] }));

    const ownSkill = join(f.own, 'skills/probe');
    mkdirSync(ownSkill, { recursive: true });
    writeFileSync(join(ownSkill, 'SKILL.md'), '---\nname: own-skill\ndescription: dedicated probe\n---\n');

    // Global-origin package stays unmounted until opted in, then the dedicated copy shadows global.
    assert.ok(!(await executionResources([], f.own, 'node')).extensions.includes(join(ownPkg, 'index.ts')));
    const discovered = (await extensionCatalog(f.own)).extensions.find(ext => ext.name === pkgName)!;
    assert.ok(discovered);
    await setExtensionEnabled(f.own, discovered.id, true);

    const resources = await executionResources([], f.own, 'node');
    assert.ok(resources.extensions.includes(join(ownPkg, 'index.ts')));
    assert.ok(!resources.extensions.includes(join(globalPkg, 'index.ts')));
    assert.equal(resources.extensions.filter(arg => arg.endsWith('index.ts') && arg.includes(pkgName)).length, 1);

    assert.ok(resources.skills.some(arg => arg.startsWith(ownSkill)));
    assert.ok(!resources.skills.some(arg => arg.startsWith(join(f.global, 'skills/probe'))));
  } finally { f.close(); }
});

test('scoped skill packages keep their full name instead of colliding on the directory basename', async () => {
  const f = fixture();
  try {
    const packages = [
      { directory: join(f.own, 'packages/@a/tools'), name: '@a/tools' },
      { directory: join(f.global, 'packages/@b/tools'), name: '@b/tools' },
    ];
    for (const pkg of packages) {
      mkdirSync(join(pkg.directory, 'skills/probe'), { recursive: true });
      writeFileSync(join(pkg.directory, 'package.json'), JSON.stringify({ name: pkg.name }));
      writeFileSync(join(pkg.directory, 'skills/probe/SKILL.md'), '---\nname: probe\ndescription: scoped probe\n---\n');
    }
    writeFileSync(join(f.own, 'settings.json'), JSON.stringify({ packages: [packages[0].directory] }));
    writeFileSync(join(f.global, 'settings.json'), JSON.stringify({ packages: [packages[1].directory] }));

    const resources = await executionResources([], f.own, 'node');
    assert.ok(resources.skills.includes(join(packages[0].directory, 'skills/probe/SKILL.md')));
    assert.ok(resources.skills.includes(join(packages[1].directory, 'skills/probe/SKILL.md')),
      'a different scoped package with the same directory basename must not be shadowed');
  } finally { f.close(); }
});

test('Pi 1.0.1 project MCP overrides apply to external globals without moving credentials or editing files', () => {
  const f = fixture();
  try {
    mkdirSync(join(f.workspace, '.pi'));
    const globalConfig = { mcpServers: { docs: { url: 'https://example.com/mcp', auth: { provider: 'anthropic' },
      headers: { Authorization: 'Bearer ${DOCS_TOKEN}' }, exposure: 'direct', toolExposure: { read: 'direct' },
      oauth: { clientRegistration: 'cimd' } } } };
    const projectConfig = { mcpServers: { docs: { enabled: false, exposure: 'hidden', toolExposure: { read: 'hidden' } } } };
    const globalFile = join(f.global, 'mcp.json');
    const projectFile = join(f.workspace, '.pi/mcp.json');
    writeFileSync(globalFile, JSON.stringify(globalConfig));
    writeFileSync(projectFile, JSON.stringify(projectConfig));
    const options = { globalDir: f.global, agentDir: f.own, cwd: f.workspace, projectTrusted: true };
    const loaded = loadPiNMcpConfig(options);
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.projectConfig, projectFile);
    assert.deepEqual(loaded.servers, [{ name: 'docs', config: { ...globalConfig.mcpServers.docs, ...projectConfig.mcpServers.docs },
      scope: 'global', source: globalFile, override: projectFile }]);
    const untrusted = loadPiNMcpConfig({ ...options, projectTrusted: false });
    assert.equal(untrusted.projectConfig, undefined);
    assert.deepEqual(untrusted.servers[0].config, globalConfig.mcpServers.docs);
    assert.equal(readFileSync(globalFile, 'utf8'), JSON.stringify(globalConfig));
    assert.equal(readFileSync(projectFile, 'utf8'), JSON.stringify(projectConfig));
    assert.equal(existsSync(join(f.own, 'mcp.json')), false, 'global credentials must not be copied into Pi^n config');
  } finally { f.close(); }
});

test('project MCP catalog reports effective scopes and enabled state without connection settings', () => {
  const f = fixture();
  try {
    mkdirSync(join(f.workspace, '.pi'));
    writeFileSync(join(f.global, 'mcp.json'), JSON.stringify({ mcpServers: {
      docs: { command: 'never-launch' }, private: { url: 'https://example.com', headers: { Authorization: 'private' } },
    } }));
    writeFileSync(join(f.own, 'mcp.json'), JSON.stringify({ mcpServers: { docs: { command: 'local' } } }));
    writeFileSync(join(f.workspace, '.pi/mcp.json'), JSON.stringify({ mcpServers: {
      docs: { enabled: false }, local: { command: 'project' }, invalid: { enabled: false },
    } }));
    const defaults = { exposure: 'codemode', hasToolOverrides: false };
    assert.deepEqual(projectMcpCatalog(f.global, f.own, f.workspace), {
      errorCount: 1, autoEnableCodemode: true, policySource: undefined, needsManualDiscovery: false,
      servers: [
        { name: 'docs', enabled: false, sources: ['global', 'dedicated', 'project'], ...defaults },
        { name: 'local', enabled: true, sources: ['project'], ...defaults },
        { name: 'private', enabled: true, sources: ['global'], ...defaults },
      ],
    });
    assert.deepEqual(projectMcpCatalog(f.global, f.own, f.base, 'off').servers[0],
      { name: 'docs', enabled: true, sources: ['global', 'dedicated'], exposure: 'deferred', hasToolOverrides: false });
  } finally { f.close(); }
});

test('Code Mode preferences ignore retired switches and persist across other settings writes', async () => {
  const f = fixture();
  try {
    const file = join(f.own, 'extensions.json');
    assert.equal((await extensionCatalog(f.own)).codeMode, 'auto');
    for (const enabled of [true, false]) {
      writeFileSync(file, JSON.stringify({ overrides: { [mcpAutoCodemodeId]: enabled } }));
      assert.equal((await extensionCatalog(f.own)).codeMode, 'auto');
    }
    writeFileSync(file, JSON.stringify({ codeMode: 'obsolete', fastScope: 'unsupported',
      overrides: { [fastId]: false, [trimId]: false, invalid: 'yes' } }));
    const defaults = await extensionCatalog(f.own);
    assert.equal(defaults.codeMode, 'auto');
    assert.equal(defaults.extensions.find(item => item.id === fastId)?.enabled, false);
    assert.equal(defaults.extensions.find(item => item.id === fastId)?.fastScope, 'session');
    await assert.rejects(setExtensionEnabled(f.own, mcpAutoCodemodeId, true), /Invalid.*Code Mode/);
    for (const codeMode of ['only', 'on', 'off', 'auto'] as const) {
      const enabled = codeMode !== 'off';
      const catalog = await setExtensionEnabled(f.own, mcpAutoCodemodeId, enabled, { codeMode });
      assert.equal(catalog.codeMode, codeMode);
      assert.equal(Object.hasOwn(catalog, 'mcpAutoCodemode'), false);
      assert.equal((await setExtensionEnabled(f.own, fastId, false)).codeMode, codeMode);
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).overrides[simpleTimeoutId], undefined);
    }
    for (const codeMode of ['off', 'unknown', null]) {
      await assert.rejects(setExtensionEnabled(f.own, mcpAutoCodemodeId, true, { codeMode: codeMode as any }), /Invalid.*Code Mode/);
    }
    assert.equal((await extensionCatalog(f.own)).codeMode, 'auto');
  } finally { f.close(); }
});

test('OpenAI Code Mode only pins the first provider’s mode across model switches and restarts', async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { fauxAssistantMessage, getCurrentTools, getCurrentSystemPrompt } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  t.after(() => f.close());
  type Harness = Awaited<ReturnType<typeof createHarness>>;
  async function open(provider: string, sessionManager?: Harness['sessionManager']) {
    const { extensionFactories } = await executionResources([], f.own, 'planner');
    const h = await createHarness({
      provider, sessionManager, initialActiveToolNames: ['read'],
      extensionFactories: extensionFactories.filter(factory => typeof factory === 'object' && factory.name.endsWith('codemode')),
    });
    await h.session.bindExtensions({ mode: 'rpc' });
    return h;
  }
  async function check(h: Harness, expected: string[]) {
    let tools: string[] = [];
    let prompt = '';
    h.setResponses([context => {
      tools = getCurrentTools(context.messages).map(tool => tool.name);
      prompt = getCurrentSystemPrompt(context.messages);
      return fauxAssistantMessage('done');
    }]);
    await h.session.prompt('probe', { source: 'rpc' });
    assert.deepEqual(tools, expected);
    assert.equal(prompt.includes('### `read`'), !expected.includes('read'));
    assert.equal(!!h.session.extensionRunner.getCommand('bg'), expected.includes('codemode'));
  }
  async function switchTo(h: Harness, provider: string) {
    await h.authStorage.modify(provider, async () => ({ type: 'api_key', key: 'faux-key' }));
    await h.session.setModel({ ...h.getModel(), provider });
  }

  assert.equal((await extensionCatalog(f.own)).openaiCodeModeOnly, true);
  await setExtensionEnabled(f.own, simpleTimeoutId, false);
  const first = await open('openai-codex');
  try {
    await check(first, ['codemode']);
    await switchTo(first, 'anthropic');
    await check(first, ['codemode']);
  } finally { first.cleanup(); }

  const preview = await open('openai');
  try {
    await switchTo(preview, 'anthropic');
    await check(preview, ['read']);
  } finally { preview.cleanup(); }
  const reopened = await open('openai', preview.sessionManager);
  try { await check(reopened, ['read']); } finally { reopened.cleanup(); }

  assert.equal((await setExtensionEnabled(f.own, openaiCodeModeOnlyId, false)).codeMode, 'auto');
  assert.equal((await setExtensionEnabled(f.own, mcpAutoCodemodeId, true, { codeMode: 'on' })).openaiCodeModeOnly, false);
  const resumed = await open('anthropic', first.sessionManager);
  try { await check(resumed, ['codemode']); } finally { resumed.cleanup(); }
  const disabled = await open('openai-codex');
  try { await check(disabled, ['read', 'codemode']); } finally { disabled.cleanup(); }

  await setExtensionEnabled(f.own, mcpAutoCodemodeId, false, { codeMode: 'off' });
  assert.equal((await setExtensionEnabled(f.own, openaiCodeModeOnlyId, true)).codeMode, 'off');
  const off = await open('anthropic');
  try {
    await check(off, ['read']);
    await switchTo(off, 'openai');
    await check(off, ['read']);
  } finally { off.cleanup(); }
  const draft = await open('anthropic');
  try {
    await switchTo(draft, 'openai');
    await check(draft, ['codemode']);
    await switchTo(draft, 'anthropic');
    await check(draft, ['codemode']);
  } finally { draft.cleanup(); }
});

test('MCP follows the first send across Off and OpenAI draft changes without reconnecting', async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { default: search } = await import('../pi/packages/coding-agent/src/extensions/tool-search/index.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const { fauxAssistantMessage, getCurrentTools, getCurrentSystemPrompt } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  t.after(() => f.close());
  const server = { command: process.execPath, args: [lookupServer(f.base)] };
  for (const variant of ['default', 'reverse', 'reverse excluded', 'excluded', 'explicit search', 'deferred']) {
    const reverse = variant.startsWith('reverse');
    const excluded = variant.endsWith('excluded');
    const provider = reverse ? 'openai' : 'anthropic';
    const first = reverse ? 'anthropic' : 'openai';
    writeFileSync(join(f.own, 'mcp.json'), JSON.stringify({
      ...(reverse ? { autoEnableCodemode: false } : {}),
      mcpServers: { docs: { ...server, exposure: reverse ? 'codemode' : undefined, toolExposure: {
        secret: variant === 'deferred' ? 'deferred' : 'hidden',
      } } },
    }));
    const discovery = discoveryExtensions('off', f.own, () => f.global, createBashTimeoutBridge('direct'), false);
    let addServer!: () => void;
    let refreshed = false;
    const h = await createHarness({
      provider, initialActiveToolNames: variant === 'explicit search' ? ['read', 'tool_search'] : ['read'],
      excludedToolNames: excluded ? ['codemode'] : undefined,
      extensionFactories: [discovery.codemode, search, discovery.mcp, pi => {
        pi.registerMcpServer('extra', { ...server, exposure: 'hidden', toolExposure: { lookup: 'codemode' } });
        addServer = () => pi.registerMcpServer('late', { ...server, enabled: false });
        pi.on('mcp_servers_change', ({ servers }) => { refreshed = servers.some(server => server.name === 'late'); });
      }],
    });
    const { session } = h;
    const select = async (provider: string) => {
      await h.authStorage.modify(provider, async () => ({ type: 'api_key', key: 'faux-key' }));
      await session.setModel({ ...h.getModel(), provider });
    };
    try {
      await session.bindExtensions({ mode: 'rpc' });
      const lookup = (name: string) => session.getToolDefinition('mcp__' + name + '__lookup');
      await t.waitFor(() => assert.ok(lookup('docs') && lookup('extra')));
      const original = lookup('extra');
      const writes = t.mock.method(session, 'setActiveToolsByName');
      await select(first);
      assert.ok(writes.mock.callCount() <= 1, 'a draft switch changes both discovery routes together: ' + variant);
      // Pi compares the registered configs on every registry refresh.
      addServer();
      await t.waitFor(() => assert.ok(refreshed));
      const searchOnly = reverse || excluded;
      const expected = searchOnly ? ['read', 'tool_search'] : variant === 'default' ? ['codemode'] : ['tool_search', 'codemode'];
      const requests: { tools: string[]; prompt: string }[] = [];
      h.setResponses([1, 2].map(() => context => {
        requests.push({ tools: getCurrentTools(context.messages).map(tool => tool.name), prompt: getCurrentSystemPrompt(context.messages) });
        return fauxAssistantMessage('done');
      }));
      await session.prompt('first', { source: 'rpc' });
      await select(provider);
      await session.prompt('pinned', { source: 'rpc' });
      assert.deepEqual(requests.map(r => r.tools), [expected, expected], variant);
      for (const name of ['docs', 'extra']) {
        assert.equal(lookup(name)?.exposure, 'deferred');
        for (const { prompt } of requests) {
          assert.ok(prompt.includes('mcp__' + name + (searchOnly ? ' (tool_search)' : ': Find documents')), variant);
        }
      }
      assert.equal(lookup('extra'), original, variant);
      assert.equal(session.getToolDefinition('mcp__extra__secret')?.exposure, 'hidden');
    } finally {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      h.cleanup();
    }
  }
});

test('OpenAI drafts retire only automatic MCP search when the last deferred server goes away', async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { default: search } = await import('../pi/packages/coding-agent/src/extensions/tool-search/index.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const { fauxAssistantMessage, getCurrentTools, getCurrentSystemPrompt } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  t.after(() => f.close());
  const server = { command: process.execPath, args: [lookupServer(f.base)] };
  const temporary = { ...server, exposure: 'deferred' as const };
  for (const variant of ['late', 'startup', 'auto', 'explicit', 'disabled', 'excluded', 'remaining']) {
    const d = discoveryExtensions(variant === 'auto' ? 'auto' : 'off', f.own, () => f.global, createBashTimeoutBridge('direct'), false);
    let api!: import('../engine/pi-compat.ts').ExtensionAPI;
    let removed = false;
    const h = await createHarness({
      provider: 'anthropic', initialActiveToolNames: ['read'],
      excludedToolNames: variant === 'excluded' ? ['tool_search'] : undefined,
      extensionFactories: [d.codemode, search, d.mcp, pi => {
        api = pi;
        pi.registerMcpServer('docs', server);
        if (variant === 'startup') pi.registerMcpServer('temp', temporary);
        if (variant === 'remaining') pi.registerMcpServer('other', temporary);
        pi.on('mcp_servers_change', ({ servers }) => {
          removed = !servers.some(({ name, config }) => name === 'temp' && config.enabled !== false);
        });
      }],
    });
    const { session } = h;
    try {
      await session.bindExtensions({ mode: 'rpc' });
      const lookup = (name: string) => session.getToolDefinition('mcp__' + name + '__lookup');
      await t.waitFor(() => assert.ok(lookup('docs')));
      const original = lookup('docs');
      if (variant !== 'startup') api.registerMcpServer('temp', temporary);
      await t.waitFor(() => assert.ok(lookup('temp')));
      if (variant === 'explicit') {
        api.setActiveTools(['read']);
        api.setActiveTools(['read', 'tool_search']);
      }
      await session.bindExtensions({ mode: 'rpc' });
      if (variant === 'disabled') api.registerMcpServer('temp', { ...temporary, enabled: false });
      else api.unregisterMcpServer('temp');
      await t.waitFor(() => assert.ok(removed));
      await h.authStorage.modify('openai', async () => ({ type: 'api_key', key: 'faux-key' }));
      await session.setModel({ ...h.getModel(), provider: 'openai' });
      const requests: string[][] = [];
      h.setResponses([context => {
        requests.push(getCurrentTools(context.messages).map(tool => tool.name));
        assert.doesNotMatch(getCurrentSystemPrompt(context.messages), /mcp__temp/);
        return fauxAssistantMessage('done');
      }]);
      await session.prompt('first', { source: 'rpc' });
      const keepSearch = variant === 'explicit' || variant === 'remaining';
      assert.deepEqual(requests, [keepSearch ? ['tool_search', 'codemode'] : ['codemode']], variant);
      assert.equal(lookup('docs'), original);
    } finally {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      h.cleanup();
    }
  }
});

test('idle commands update /timeout and /bg immediately when managed Code Mode changes owner or activation', async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const { loadBundledSimpleTimeout } = await import('../engine/bash-timeout.ts');
  const { obj } = await import('../engine/pi-compat.ts');
  const f = fixture();
  t.after(() => f.close());
  for (const shared of [true, false]) {
    const bridge = createBashTimeoutBridge('direct');
    const discovery = discoveryExtensions('auto', f.own, () => f.global, bridge, shared);
    const h = await createHarness({
      initialActiveToolNames: ['read', 'bash', 'codemode'],
      extensionFactories: [pi => {
        pi.registerCommand('change', { async handler(action) {
          if (action === 'replace') {
            pi.registerTool({ name: 'codemode', label: 'Custom', description: 'Custom', parameters: obj({}),
              async execute() { return { content: [], details: {} }; } });
          } else pi.setActiveTools(action === 'on' ? ['read', 'bash', 'codemode'] : ['read', 'bash']);
        } });
      }, discovery.codemode, ...(shared ? [await loadBundledSimpleTimeout(bridge)] : [])],
    });
    const { session } = h;
    try {
      await session.bindExtensions({ mode: 'rpc' });
      for (const action of ['off', 'on', 'replace']) {
        await session.prompt('/change ' + action, { source: 'rpc' });
        const managed = action === 'on';
        const bg = session.extensionRunner.getCommand('bg');
        if (!shared) {
          assert.equal(!!bg, managed, action);
          continue;
        }
        assert.equal((await bg?.getArgumentCompletions?.(''))?.some(choice => choice.value === 'on'), !managed, action);
        let offered: boolean | undefined;
        await session.extensionRunner.getCommand('timeout')!.handler('', {
          hasUI: true, ui: { select(_: string, choices: string[]) { offered = choices.some(choice => /background/i.test(choice)); } },
        } as any);
        assert.equal(offered, !managed, action);
      }
    } finally {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      h.cleanup();
    }
  }
});

test('Code Mode uses native Bash with the session timeout and hides direct declarations only for the script-only setting', async () => {
  const { createHarness, getToolResult, getMessageText } = await import('./fixtures/pi-session.ts');
  const { DefaultResourceLoader } = await import('../pi/packages/coding-agent/src/index.ts');
  const { parsePiArgs } = await import('../engine/pi-compat.ts');
  const { restoreCodeMode } = await import('../engine/tool-registry.ts');
  const { builtInExtensions } = await import('../pi/packages/coding-agent/src/extensions/index.ts');
  const { fauxAssistantMessage, fauxToolCall, getCurrentTools, getCurrentSystemPrompt } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  const env = { PI_N_AGENT_KIND: 'serial', PI_N_MODE: 'node', PI_CODING_AGENT_DIR: f.own,
    PI_N_EXECUTION_KIND: 'source', PI_N_ORIGINAL_ROOT: f.workspace, PI_TIMEOUT_SETTINGS: join(f.own, 'timeout.json') };
  const original = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    const mcp = join(f.global, 'mcp.json');
    const server = { command: process.execPath, args: ['-e', 'process.exit(0)'] };
    for (const [codeMode, exposure, expected, role = 'direct', autoOnly = false] of [
      ['off', 'codemode', 'tool_search'], ['auto', 'deferred', 'tool_search'],
      ['auto', 'codemode', 'codemode'], ['auto', undefined, 'bash', 'direct', true],
      ['auto', undefined, 'bash', 'direct'], ['auto', undefined, 'bash', 'planner'],
      ['on', undefined, 'codemode'], ['only', undefined, 'codemode'],
      ['only', undefined, 'codemode', 'planner'], ['auto', 'codemode', 'codemode', 'graph'],
    ] as const) {
      process.env.PI_N_MODE = role === 'planner' ? 'planner' : 'node';
      process.env.PI_N_AGENT_KIND = role === 'direct' ? 'serial' : 'node';
      process.env.PI_N_EXECUTION_KIND = role === 'graph' ? 'graph' : 'source';
      writeFileSync(mcp, JSON.stringify({ mcpServers: exposure ? { demo: { ...server, exposure } } : {} }));
      await setExtensionEnabled(f.own, mcpAutoCodemodeId, codeMode !== 'off', { codeMode });
      const restricted = role === 'planner' ? ['--exclude-tools', 'write,edit'] : [];
      const resources = await executionResources(restricted, f.own, process.env.PI_N_MODE);
      const args = parsePiArgs(restricted);
      const resourceLoader = new DefaultResourceLoader({
        cwd: f.workspace, agentDir: f.own, noExtensions: true, noSkills: true,
        additionalExtensionPaths: resources.extensions,
        extensionFactories: [...builtInExtensions, ...resources.extensionFactories],
      });
      await resourceLoader.reload();
      assert.deepEqual(resourceLoader.getExtensions().errors, []);
      const harness = await createHarness({
        // An explicit Harness mode wins over the opposite Pi setting.
        settings: { codemode: { mode: codeMode === 'on' || autoOnly ? 'only' : 'on' } },
        initialActiveToolNames: ['read', 'bash'],
        resourceLoader, excludedToolNames: args.excludeTools,
      });
      const { session } = harness;
      try {
        await session.bindExtensions({});
        const active = session.getActiveToolNames();
        assert.ok(active.includes(expected), codeMode + ': ' + active);
        const usingCode = expected === 'codemode';
        const bashSchema = () => session.getToolDefinition('bash')!.parameters as ReturnType<typeof createBashToolDefinition>['parameters'];
        assert.equal(active.includes('codemode'), usingCode);
        assert.ok(session.extensionRunner.getCommand('timeout'));
        assert.ok(session.extensionRunner.getCommand('bg'));
        if (usingCode) {
          const description = session.getToolDefinition('codemode')!.description;
          assert.match(description, /To discover tools, `return await api/);
          assert.ok(description.includes('"background":true'));
          assert.equal(Object.hasOwn(bashSchema().properties, 'background'), false);
        }
        assert.equal(session.getToolDefinition('bash')!.description.includes('20 KiB'), !usingCode);
        if (codeMode === 'off') {
          assert.equal(session.getToolDefinition('codemode')?.exposure, 'hidden');
          assert.ok(!session.getCallableToolNames().includes('codemode'));
        }
        if (!usingCode && expected !== 'bash') continue;
        // Even a retained Bash executor must respect activation before the next prompt.
        const originalBash = session.getToolDefinition('bash')!;
        if (!usingCode) session.setActiveToolsByName([...active, 'codemode']);
        await assert.rejects(originalBash.execute('stale', { command: 'exit 0', background: true }, undefined, undefined,
          session.extensionRunner.createToolContext('stale', undefined)), /Background bash jobs are disabled/);
        let declared: string[] = [];
        let prompt = '';
        harness.setResponses([context => {
          declared = getCurrentTools(context.messages).map(tool => tool.name);
          prompt = getCurrentSystemPrompt(context.messages);
          return fauxAssistantMessage([fauxToolCall('codemode', {
            code: `
              text(await api(["bash", "read"]));
              text(await describeTool("bash"));
              text(ALL_TOOLS.find(tool => tool.name === "bash").description);
              const r = await tools.bash({command:"printf %030720d 1; exit 7"});
              return [r.output.length,r.exit_code,r.truncated];
            `,
          })], { stopReason: 'toolUse' });
        }, fauxAssistantMessage('done')]);
        await session.prompt('probe');
        assert.ok(declared.includes('codemode'));
        const bash = session.getToolDefinition('bash')!;
        const { properties } = bashSchema();
        assert.equal(Object.hasOwn(properties, 'background'), false);
        assert.ok('description' in properties.timeout && typeof properties.timeout.description === 'string');
        assert.match(properties.timeout.description, /default 120s/);
        const timeout = session.extensionRunner.getCommand('timeout')!;
        let choices: string[] | undefined;
        await timeout.handler('', { hasUI: true, ui: { select(_: string, items: string[]) { choices = items; } } } as any);
        assert.ok(choices?.length && !choices.some(label => /background/i.test(label)));

        assert.ok(!declared.includes('grep'));
        const only = codeMode === 'only' || autoOnly;
        assert.equal(declared.includes('bash'), !only);
        assert.equal(restoreCodeMode(session.sessionManager), codeMode);
        const messages = session.sessionManager.getBranch().filter(entry => entry.type === 'message');
        assert.equal(restoreCodeMode({ getBranch: () => messages }), undefined, 'no guessing from prompt text');
        if (role === 'planner') assert.doesNotMatch(prompt, /### `(?:write|edit)`/);
        if (only) {
          assert.match(prompt, /<codemode>[\s\S]*### `bash`/);
          assert.doesNotMatch(prompt, /20 KiB|background=true/, 'the first script must see native Bash');
          assert.doesNotMatch(prompt, /You can inspect PI_\*/);
        }
        const resultText = getMessageText(getToolResult(harness, 'codemode'));
        assert.match(resultText, /\[30720,7,false\]/);
        assert.equal(resultText.match(/\bbash\(args:/g)?.length, 3, 'api, describeTool and ALL_TOOLS retain Bash signatures');
        assert.match(resultText, /Use read to examine files/);
        assert.doesNotMatch(resultText, /You can inspect PI_\*/, 'script lookups must not reintroduce the trimmed environment hint');
        assert.match(bash.promptGuidelines!.join('\n'), /You can inspect PI_\*/, 'the registered tool stays intact');
        if (role === 'planner' && codeMode === 'only') {
          const ctx = session.extensionRunner.createToolContext('timer', undefined);
          const commandCtx = { hasUI: false, ui: { notify() {} } } as any;
          const run = () => bash.execute('timer', { command: 'sleep 0.4; printf done' }, undefined, undefined, ctx);
          const schema = structuredClone(bash.parameters);
          await timeout.handler('0.1s', commandCtx);
          harness.setResponses([context => {
            assert.match(getCurrentSystemPrompt(context.messages), /Timeout in seconds \(optional, default 0\.1s\)/);
            return fauxAssistantMessage('done');
          }]);
          await session.prompt('check the timeout');
          await assert.rejects(run(), /Default timeout: Command timed out after 0\.1/);
          await timeout.handler('off', commandCtx);
          const result = (await run()).structuredContent;
          assert.ok(result && typeof result === 'object' && 'output' in result);
          assert.equal(result.output, 'done');
          await timeout.handler('reset', commandCtx);
          assert.equal(JSON.parse(readFileSync(env.PI_TIMEOUT_SETTINGS, 'utf8')).defaultTimeoutSeconds, 120);
          assert.deepEqual(session.getToolDefinition('bash')!.parameters, schema);
        }
        if (!usingCode) {
          const toggle = async (enable: boolean) => {
            const names = enable ? [...active, 'codemode'] : active;
            session.setActiveToolsByName(names);
            await session.extensionRunner.emitBeforeAgentStart(
              { messageType: 'user', prompt: 'change Auto activation' },
              { cwd: f.workspace, selectedTools: names },
            );
            assert.ok(session.extensionRunner.getCommand('timeout'));
            assert.equal(session.getActiveToolNames().includes('codemode'), enable);
            assert.equal(session.getToolDefinition('bash')!.description.includes('20 KiB'), !enable);
          };
          await toggle(false);
          await session.reload();
          assert.ok(session.extensionRunner.getCommand('timeout'));
          assert.ok(!session.getActiveToolNames().includes('codemode'));
          assert.match(session.getToolDefinition('bash')!.description, /20 KiB/);
          await toggle(true);
          if (role === 'direct' && !autoOnly) {
            // Leaving Code Mode must not disturb the script registry or stop handle.
            const tool = session.getToolDefinition('codemode')!;
            const receipt = await tool.execute('across', {
              code: '// @options: {"background":true}\nawait tools.bash({command:"exec sleep 20"})',
            }, undefined, undefined, session.extensionRunner.createToolContext('across', undefined));
            const { jobId, fullOutputPath } = receipt.details as any;
            assert.ok(jobId, JSON.stringify(receipt));
            try {
              await toggle(false);
              const notices: string[] = [];
              const ctx = { ui: { notify: (msg: string) => notices.push(msg) } } as any;
              const bg = session.extensionRunner.getCommand('bg')!;
              await bg.handler('', ctx);
              assert.ok(notices.at(-1)!.includes(jobId));
              await bg.handler(`stop ${jobId}`, ctx);
              assert.equal(notices.at(-1), `Stopped background codemode job ${jobId}.`);
            } finally {
              rmSync(fullOutputPath, { force: true });
            }
          } else await toggle(false);
        }
      } finally { harness.cleanup(); }
    }
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    f.close();
  }
});

test('Code Mode resolves first-request tool edits and defers agent_start switches until the next request', { timeout: 15000 }, async t => {
  const { createHarness, getMessageText, getToolResult } = await import('./fixtures/pi-session.ts');
  const { DefaultResourceLoader } = await import('../pi/packages/coding-agent/src/index.ts');
  const { builtInExtensions } = await import('../pi/packages/coding-agent/src/extensions/index.ts');
  const { obj } = await import('../engine/pi-compat.ts');
  const { fauxAssistantMessage, fauxToolCall, getCurrentTools, getCurrentSystemPrompt } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  const env = { PI_N_AGENT_KIND: 'serial', PI_N_MODE: 'node', PI_CODING_AGENT_DIR: f.own,
    PI_N_EXECUTION_KIND: 'source', PI_TIMEOUT_SETTINGS: join(f.own, 'timeout.json') };
  const original = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    f.close();
  });
  // File extensions run before inline handlers. By agent_start Pi has already
  // snapshotted the request, so even an earlier handler must not change its mode.
  mkdirSync(join(f.own, 'extensions'), { recursive: true });
  writeFileSync(join(f.own, 'extensions', 'toggle.ts'), `
    export default pi => pi.on('agent_start', () => {
      const names = pi.getActiveTools();
      pi.setActiveTools(names.includes('codemode') ? names.filter(name => name !== 'codemode') : [...names, 'codemode']);
    });
  `);
  for (const [codeMode, edit, timeout] of [
    ['auto', 'add', false], ['auto', 'activate', true], ['only', 'remove', true], ['auto', 'remove', false],
    ['only', 'excluded', false], ['only', 'hidden', false], ['auto', 'stay-off', false],
  ] as const) {
    writeFileSync(join(f.own, 'extensions.json'), JSON.stringify({ codeMode, overrides: {
      [webSearchId]: false, [simpleTimeoutId]: timeout,
    } }));
    const resources = await executionResources([], f.own, 'node');
    const loader = new DefaultResourceLoader({
      cwd: f.workspace, agentDir: f.own, noExtensions: true, noSkills: true, additionalExtensionPaths: resources.extensions,
      extensionFactories: [...builtInExtensions, pi => {
        // A dynamic registration happens after Pi's load-time replacement pass.
        if (edit === 'hidden') pi.on('session_start', () => pi.registerTool({
          name: 'codemode', label: 'Hidden', description: 'Hidden script tool', exposure: 'hidden',
          parameters: obj({}), async execute() { throw new Error('hidden'); },
        }));
      }, ...resources.extensionFactories, pi => {
        pi.on('before_agent_start', ({ systemPromptOptions }) => {
          if (edit === 'activate') pi.setActiveTools(['bash', 'codemode']);
          else systemPromptOptions.selectedTools = edit === 'add' ? ['bash', 'codemode'] : ['bash'];
        });
      }],
    });
    await loader.reload();
    const h = await createHarness({ host: { transport: 'mailbox' }, resourceLoader: loader, settings: { codemode: { mode: 'only' } },
      initialActiveToolNames: edit === 'remove' ? ['bash', 'read', 'codemode'] : ['bash', 'read'],
      excludedToolNames: edit === 'excluded' ? ['codemode'] : undefined });
    const { session } = h;
    const setActive = session.setActiveToolsByName;
    const { beforeToolCall, afterToolCall } = session.agent;
    try {
      await session.bindExtensions({ mode: 'rpc' });
      const enabled = !['excluded', 'hidden', 'stay-off'].includes(edit) && (codeMode === 'only' || edit !== 'remove');
      const requests: { tools: string[]; prompt: string; bg: boolean }[] = [];
      h.setResponses([0, 1].map(index => context => {
        requests.push({ tools: getCurrentTools(context.messages).map(tool => tool.name),
          prompt: getCurrentSystemPrompt(context.messages), bg: !!session.extensionRunner.getCommand('bg') });
        if (!enabled || index) return fauxAssistantMessage('done');
        return fauxAssistantMessage([fauxToolCall('codemode', {
          code: `// @options: {"background":${timeout}}\nreturn 42`,
        })], { stopReason: 'toolUse' });
      }));
      // A cold worker may finish after the inline launch window.
      const delivered = Promise.withResolvers<string>();
      session.sendCustomMessage = async message => { delivered.resolve(String(message.content)); };
      await session.prompt('probe', { source: 'rpc' });
      assert.equal(requests.length, enabled ? 2 : 1);
      for (const [index, request] of requests.entries()) {
        const scripts = enabled && (!index || codeMode !== 'auto');
        assert.deepEqual(request.tools, scripts ? ['codemode'] : ['bash']);
        assert.equal(request.prompt.includes('### `bash`'), scripts);
        assert.doesNotMatch(request.prompt, /### `read`|20 KiB|background=true/);
        assert.equal(request.bg, scripts || timeout, 'the command must follow the request');
      }
      if (enabled) {
        const result = getToolResult(h, 'codemode');
        const details = result.details as { jobId?: string; fullOutputPath?: string } | undefined;
        if (details?.fullOutputPath) t.after(() => rmSync(details.fullOutputPath!, { force: true }));
        assert.match(details?.jobId ? await delivered.promise : getMessageText(result), /42/);
      }
      const pins = session.sessionManager.getBranch().flatMap(entry =>
        entry.type === 'custom' && entry.customType === 'pi-n:code-mode' ? [entry.data] : []);
      assert.deepEqual(pins, [codeMode]);
    } finally {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      assert.equal(session.setActiveToolsByName, setActive);
      assert.equal(session.agent.beforeToolCall, beforeToolCall);
      assert.equal(session.agent.afterToolCall, afterToolCall);
      h.cleanup();
    }
  }
});

test('Auto preserves agent_start switches across a Pi registry rebuild without changing the in-flight Only projection', async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const { obj } = await import('../engine/pi-compat.ts');
  const { fauxAssistantMessage, fauxToolCall, getCurrentTools } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  t.after(() => f.close());
  for (const enable of [true, false]) {
    const discovery = discoveryExtensions('auto', f.own, () => f.global, createBashTimeoutBridge('direct'), false);
    const live: boolean[] = [];
    const h = await createHarness({
      settings: { codemode: { mode: 'only' } },
      initialActiveToolNames: enable ? ['bash'] : ['codemode', 'bash'],
      extensionFactories: [pi => {
        pi.on('agent_start', () => {
          pi.setActiveTools(enable ? ['bash', 'codemode'] : ['bash']);
          live.push(pi.getActiveTools().includes('codemode'));
          pi.registerTool({ name: 'other', label: 'Other', description: 'Other', parameters: obj({}),
            async execute() { return { content: [], details: {} }; } });
          live.push(pi.getActiveTools().includes('codemode'));
        });
      }, discovery.codemode],
    });
    const { session } = h;
    const getActive = session.getActiveToolNames;
    const { runtime } = session.resourceLoader.getExtensions();
    const actions = () => [runtime.getActiveTools, runtime.setActiveTools, runtime.refreshTools];
    const original = actions();
    const writes = t.mock.method(session, 'setActiveToolsByName');
    try {
      await session.bindExtensions({ mode: 'rpc' });
      await session.bindExtensions({ mode: 'rpc' });
      assert.equal(session.getActiveToolNames, getActive, 'Pi retains its native view of the executable tools');
      const requests: string[][] = [];
      const call = enable ? fauxToolCall('bash', { command: 'printf ok' }) : fauxToolCall('codemode', { code: 'return "ok"' });
      h.setResponses([fauxAssistantMessage(call, { stopReason: 'toolUse' }), fauxAssistantMessage('done')].map(reply => context => {
        requests.push(getCurrentTools(context.messages).map(tool => tool.name));
        return reply;
      }));
      await session.prompt('switch', { source: 'rpc' });
      assert.deepEqual(requests, enable ? [['bash'], ['codemode']] : [['codemode'], ['bash', 'other']]);
      assert.deepEqual(live, [enable, enable]);
      assert.equal(writes.mock.callCount(), 1, 'commit the pending switch once, without replaying the current selection');
      assert.equal(runtime.getActiveTools, original[0], 'restore Pi’s getter as soon as the request consumes the mask');
      assert.equal(h.eventsOfType('tool_execution_end')[0].isError, false);
    } finally {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      assert.equal(session.getActiveToolNames, getActive);
      assert.deepEqual(actions(), original, 'rebinding releases the previous extension actions');
      h.cleanup();
    }
  }
});

test('an agent_start allowlist refresh reaches the next request, not the current one', async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const { obj } = await import('../engine/pi-compat.ts');
  const { fauxAssistantMessage, getCurrentTools } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  t.after(() => f.close());
  const bridge = createBashTimeoutBridge('direct');
  const discovery = discoveryExtensions('auto', f.own, () => f.global, bridge, false);
  const h = await createHarness({
    initialActiveToolNames: ['read', 'codemode'], allowedToolNames: ['read', 'codemode'],
    extensionFactories: [pi => {
      let first = true;
      pi.on('before_agent_start', ({ systemPromptOptions }) => {
        if (first) systemPromptOptions.selectedTools = ['read'];
        first = false;
      });
      pi.on('agent_start', () => pi.registerTool({
        name: 'late', label: 'Late', description: 'Late', parameters: obj({}),
        async execute() { return { content: [], details: {} }; },
      }));
    }, discovery.codemode],
  });
  t.after(async () => { await h.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); h.cleanup(); });
  await h.session.bindExtensions({ mode: 'rpc' });
  const requests: string[][] = [];
  h.setResponses([context => {
    requests.push(getCurrentTools(context.messages).map(tool => tool.name));
    return fauxAssistantMessage('done');
  }]);
  await h.session.prompt('probe', { source: 'rpc' });
  assert.deepEqual(requests, [['read']]);
  assert.equal(h.session.extensionRunner.getCommand('bg'), undefined);
  h.setResponses([context => {
    requests.push(getCurrentTools(context.messages).map(tool => tool.name));
    return fauxAssistantMessage('done');
  }]);
  await h.session.prompt('again', { source: 'rpc' });
  assert.deepEqual(requests[1], ['read', 'codemode']);
  assert.deepEqual(h.session.getActiveToolNames(), ['read', 'codemode']);
  assert.ok(h.session.extensionRunner.getCommand('bg'));
});

test('Code Mode refreshes changed schemas, indirect tools and pending namespaces without active-name changes', async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, getCurrentTools } = await import('../pi/packages/ai/src/index.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const { obj } = await import('../engine/pi-compat.ts');
  const f = fixture();
  t.after(() => f.close());
  const ready = Promise.withResolvers<void>();
  t.after(() => ready.resolve());
  const discovery = discoveryExtensions('only', f.own, () => f.global, createBashTimeoutBridge('node'), false);
  const h = await createHarness({
    initialActiveToolNames: ['probe'],
    extensionFactories: [discovery.codemode, pi => {
      const probe = (key: string) => pi.registerTool({
        name: 'probe', label: 'Probe', description: 'Check a value', parameters: obj({ [key]: { type: 'string' } }),
        async execute() { return { content: [], details: {} }; },
      });
      probe('oldArg');
      pi.on('before_agent_start', ({ systemPromptOptions }) => {
        systemPromptOptions.sections.codemode += '\nAdditional script rule';
        probe('newArg');
      });
      pi.on('tool_result', event => {
        if (event.toolName === 'probe') pi.registerTool({
          name: 'late__lookup', label: 'Lookup', description: 'Find a document',
          parameters: obj({}), exposure: 'codemode', namespace: { name: 'late' },
          async execute() { return { content: [], details: {} }; },
        });
        if (event.toolName === 'late__lookup') pi.registerPendingNamespace({ name: 'incoming' }, ready.promise);
      });
    }],
  });
  t.after(() => h.cleanup());
  await h.session.bindExtensions({});
  const prompts: string[] = [];
  const tools: string[][] = [];
  h.setResponses(['return await tools.probe({newArg:"ok"})', 'return await tools.late__lookup({})', ''].map(code => context => {
    prompts.push(getCurrentSystemPrompt(context.messages));
    tools.push(getCurrentTools(context.messages).map(tool => tool.name));
    return code ? fauxAssistantMessage([fauxToolCall('codemode', { code })], { stopReason: 'toolUse' }) : fauxAssistantMessage('done');
  }));
  await h.session.prompt('check');
  assert.deepEqual(tools, [['codemode'], ['codemode'], ['codemode']]);
  assert.match(prompts[0], /newArg/);
  assert.doesNotMatch(prompts[0], /oldArg/);
  assert.match(prompts[1], /- late\b/);
  assert.match(prompts[2], /- incoming \(connecting/);
  for (const prompt of prompts) assert.equal(prompt.split('Additional script rule').length, 2);
});

test('Code Mode refreshes in-place schema edits before an Only request', async t => {
  const { createHarness, getMessageText, getToolResult } = await import('./fixtures/pi-session.ts');
  const { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt } = await import('../pi/packages/ai/src/index.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const { obj } = await import('../engine/pi-compat.ts');
  const f = fixture();
  t.after(() => f.close());
  const discovery = discoveryExtensions('only', f.own, () => f.global, createBashTimeoutBridge('node'), false);
  const h = await createHarness({
    initialActiveToolNames: ['probe'],
    extensionFactories: [discovery.codemode, pi => {
      const parameters = obj({ oldArg: { type: 'string' } });
      const register = () => pi.registerTool({
        name: 'probe', label: 'Probe', description: 'Check a value', parameters,
        async execute() { return { content: [], details: {} }; },
      });
      register();
      pi.on('before_agent_start', () => {
        Object.assign(parameters, obj({ newArg: { type: 'string' } }));
        register();
      });
    }],
  });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc' });
  let prompt = '';
  h.setResponses([context => {
    prompt = getCurrentSystemPrompt(context.messages);
    return fauxAssistantMessage([fauxToolCall('codemode', { code: "return await api('probe')" })], { stopReason: 'toolUse' });
  }, fauxAssistantMessage('done')]);
  await h.session.prompt('check', { source: 'rpc' });
  assert.match(getMessageText(getToolResult(h, 'codemode')), /newArg/);
  assert.match(prompt, /newArg/);
  assert.doesNotMatch(prompt, /oldArg/);
});

test('Auto follows late MCP and extension changes within and between RPC prompts', { timeout: 15000 }, async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { DefaultResourceLoader } = await import('../pi/packages/coding-agent/src/index.ts');
  const { builtInExtensions } = await import('../pi/packages/coding-agent/src/extensions/index.ts');
  const { fauxAssistantMessage, fauxToolCall, getCurrentTools, getCurrentSystemPrompt } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  const env = { PI_N_AGENT_KIND: 'serial', PI_N_MODE: 'node', PI_CODING_AGENT_DIR: f.own,
    PI_N_EXECUTION_KIND: 'source', PI_TIMEOUT_SETTINGS: join(f.own, 'timeout.json') };
  const original = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    f.close();
  });
  for (const timeout of [true, false]) {
    writeFileSync(join(f.own, 'extensions.json'), JSON.stringify({ codeMode: 'auto', overrides: {
      [webSearchId]: false, [simpleTimeoutId]: timeout,
    } }));
    const resources = await executionResources([], f.own, 'node');
    const loader = new DefaultResourceLoader({
      cwd: f.workspace, agentDir: f.own, noExtensions: true, noSkills: true, additionalExtensionPaths: resources.extensions,
      extensionFactories: [...builtInExtensions, ...resources.extensionFactories, pi => {
        pi.on('tool_result', async event => {
          if (event.toolName !== 'read') return;
          if (timeout) {
            pi.registerMcpServer('late', { command: process.execPath, args: ['-e', 'process.exit(0)'] });
            await t.waitFor(() => assert.ok(pi.getActiveTools().some(name => name === 'codemode' || name === 'tool_search')));
          } else pi.setActiveTools([...pi.getActiveTools(), 'codemode']);
        });
      }],
    });
    await loader.reload();
    const harness = await createHarness({ host: { transport: 'mailbox' }, resourceLoader: loader, initialActiveToolNames: ['bash', 'read'],
      settings: { codemode: { mode: timeout ? 'on' : 'only' } } });
    const { session } = harness;
    try {
      await session.bindExtensions({ mode: 'rpc' });
      const requests: { tools: string[]; prompt: string; background: boolean; bg: boolean; bash?: string }[] = [];
      const responses = [
        fauxAssistantMessage([fauxToolCall('read', { path: join(f.own, 'extensions.json') })], { stopReason: 'toolUse' }),
        fauxAssistantMessage('done'),
        fauxAssistantMessage('next'),
      ];
      harness.setResponses(responses.map(reply => context => {
        const tools = getCurrentTools(context.messages);
        const bash = tools.find(tool => tool.name === 'bash');
        requests.push({ tools: tools.map(tool => tool.name), prompt: getCurrentSystemPrompt(context.messages),
          bash: bash?.description, background: !!(bash?.parameters as any)?.properties?.background, bg: !!session.extensionRunner.getCommand('bg') });
        return reply;
      }));
      await session.prompt('probe', { source: 'rpc' });
      session.setActiveToolsByName(['bash', 'read']);
      await session.prompt('follow-up', { source: 'rpc' });
      assert.equal(requests.length, 3);
      const pins = session.sessionManager.getBranch().flatMap(entry =>
        entry.type === 'custom' && entry.customType === 'pi-n:code-mode' ? [entry.data] : []);
      assert.deepEqual(requests.map(r => r.tools.includes('codemode')), [false, true, timeout]);
      assert.deepEqual(requests.map(r => r.bg), [timeout, true, timeout]);
      assert.deepEqual(requests.map(r => r.background), [timeout, false, false]);
      assert.doesNotMatch(requests[0].prompt, /<codemode>/);
      if (timeout) {
        assert.ok(requests[1].tools.includes('bash'));
        assert.ok(!requests[1].tools.includes('tool_search'));
        assert.match(requests[0].bash!, /20 KiB/);
        assert.doesNotMatch(requests[1].bash!, /20 KiB|background=true/);
        assert.doesNotMatch(requests[1].prompt, /20 KiB|background=true/);
        assert.match(requests[1].prompt, /mcp__late/);
      } else {
        assert.deepEqual(requests[1].tools, ['codemode']);
        assert.match(requests[1].prompt, /<codemode>[\s\S]*### `bash`/);
        assert.doesNotMatch(requests[2].prompt, /<codemode>/);
      }
      assert.deepEqual(pins, ['auto']);
    } finally {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      harness.cleanup();
    }
  }
});

test('Auto keeps a running script stoppable after deactivation without the Bash plugin', { timeout: 15000 }, async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const { fauxAssistantMessage, fauxToolCall, getCurrentTools } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  t.after(() => f.close());
  const bridge = createBashTimeoutBridge('direct');
  const discovery = discoveryExtensions('auto', f.own, () => f.global, bridge, false);
  const h = await createHarness({ initialActiveToolNames: ['bash', 'codemode'], extensionFactories: [discovery.codemode] });
  const { session } = h;
  t.after(async () => { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); h.cleanup(); });
  await session.bindExtensions({ mode: 'rpc' });
  const requests: string[][] = [];
  h.setResponses([fauxAssistantMessage(fauxToolCall('codemode', {
    code: '// @options: {"background":true}\nawait tools.bash({command:"exec sleep 15"})',
  }), { stopReason: 'toolUse' }), ...Array.from({ length: 3 }, () => fauxAssistantMessage('done'))].map(reply => context => {
    requests.push(getCurrentTools(context.messages).map(tool => tool.name));
    return reply;
  }));
  await session.prompt('start', { source: 'rpc' });
  const job = session.messages.find(m => m.role === 'toolResult')?.details as any;
  assert.ok(job?.jobId);
  if (job.fullOutputPath) t.after(() => rmSync(job.fullOutputPath, { force: true }));
  session.setActiveToolsByName(['bash']);
  await session.prompt('direct', { source: 'rpc' });
  assert.deepEqual(requests[2], ['bash']);
  const notices: string[] = [];
  const bg = session.extensionRunner.getCommand('bg');
  assert.ok(bg);
  await bg.handler('stop ' + job.jobId, { ui: { notify: (s: string) => notices.push(s) } } as any);
  assert.deepEqual(notices, ['Stopped background codemode job ' + job.jobId + '.']);
  await session.prompt('done', { source: 'rpc' });
  assert.equal(session.extensionRunner.getCommand('bg'), undefined);
});

test('first prompt includes late MCP tools in Code Mode and discovers extension servers with auto activation disabled', async t => {
  const { createHarness, getToolResult, getMessageText } = await import('./fixtures/pi-session.ts');
  const { DefaultResourceLoader } = await import('../pi/packages/coding-agent/src/index.ts');
  const { builtInExtensions } = await import('../pi/packages/coding-agent/src/extensions/index.ts');
  const { fauxAssistantMessage, fauxToolCall, getCurrentTools, getCurrentSystemPrompt } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  const env = { PI_N_AGENT_KIND: 'serial', PI_N_MODE: 'node', PI_CODING_AGENT_DIR: f.own,
    PI_N_EXECUTION_KIND: 'source', PI_TIMEOUT_SETTINGS: join(f.own, 'timeout.json') };
  const original = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    f.close();
  });
  const stub = join(f.base, 'tools.mjs');
  writeFileSync(stub, `
    import { createInterface } from 'node:readline';
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) continue;
      let result = {};
      if (method === 'initialize') result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'demo', version: '1.0.0' } };
      if (method === 'tools/list') result = { tools: [{ name: 'lookup', description: 'Look up a document',
        inputSchema: { type: 'object', properties: { [process.argv[2]]: { type: 'integer' } } } }] };
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    }
  `);
  for (const [source, codeMode = 'auto', timeout = true] of [
    ['direct', 'only'], ['demoted'], ['demoted', 'only'], ['extension'], ['late-extension'],
    ['default', 'auto', false], ['demoted', 'auto', false], ['late-auto-extension', 'auto', false],
  ] as const) {
    const registered = source.endsWith('extension');
    const deferred = registered && source !== 'late-auto-extension';
    // A parameter name with spaces forces Pi to demote a direct tool to Code Mode.
    const server = { command: process.execPath, args: [stub, source === 'demoted' ? 'document id' : 'id'] };
    writeFileSync(join(f.own, 'extensions.json'), JSON.stringify({ codeMode, overrides: { [webSearchId]: false, [simpleTimeoutId]: timeout } }));
    writeFileSync(join(f.global, 'mcp.json'), JSON.stringify(registered ? { autoEnableCodemode: !deferred }
      : { mcpServers: { demo: { ...server, exposure: source === 'default' ? undefined : 'direct' } } }));
    const resources = await executionResources([], f.own, 'node');
    let register!: () => void;
    const resourceLoader = new DefaultResourceLoader({
      cwd: f.workspace, agentDir: f.own, noExtensions: true, noSkills: true, additionalExtensionPaths: resources.extensions,
      extensionFactories: [...builtInExtensions, ...resources.extensionFactories, pi => {
        register = () => pi.registerMcpServer('demo', server);
        if (source === 'extension') register();
      }],
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const harness = await createHarness({ resourceLoader,
      settings: { codemode: { mode: source === 'demoted' || !timeout ? 'only' : 'on' } } });
    const { session } = harness;
    try {
      await session.bindExtensions({});
      assert.equal(!!session.extensionRunner.getCommand('timeout'), timeout);
      if (source === 'default') assert.ok(session.extensionRunner.getCommand('bg'), '/bg available before the first prompt');
      if (source.startsWith('late-')) {
        assert.ok(!session.getActiveToolNames().includes('tool_search'));
        assert.equal(!!session.extensionRunner.getCommand('bg'), timeout);
        register();
        if (!timeout) await t.waitFor(() => assert.ok(session.extensionRunner.getCommand('bg')));
      }
      if (registered || source === 'default') await t.waitFor(() => assert.ok(session.getToolDefinition('mcp__demo__lookup')));
      // A cold sandbox can take longer than the inline launch window. Capture
      // the actual result without starting another model turn in this fixture.
      const completions = new Map<string, string>();
      if (!timeout) session.sendCustomMessage = async message => {
        if (message.customType !== 'codemode-background-result') return;
        const { jobId } = message.details as { jobId: string };
        completions.set(jobId, String(message.content));
      };
      let declared: string[] = [];
      let prompt = '';
      harness.setResponses([context => {
        declared = getCurrentTools(context.messages).map(tool => tool.name);
        prompt = getCurrentSystemPrompt(context.messages);
        if (timeout) return fauxAssistantMessage('done');
        return fauxAssistantMessage([fauxToolCall('codemode', {
          code: '// @options: {"background":true}\nreturn 42',
        })], { stopReason: 'toolUse' });
      }, fauxAssistantMessage('done')]);
      await session.prompt('probe');
      if (deferred) {
        assert.ok(declared.includes('tool_search') && !declared.includes('codemode'), source);
        assert.match(prompt, /mcp__demo \(tool_search\)/);
      } else {
        if (!timeout) {
          assert.ok(session.extensionRunner.getCommand('bg'));
          const result = getToolResult(harness, 'codemode');
          const { jobId, fullOutputPath } = result.details as { jobId?: string; fullOutputPath?: string };
          if (jobId) {
            if (fullOutputPath) t.after(() => rmSync(fullOutputPath, { force: true }));
            await t.waitFor(() => assert.ok(completions.has(jobId)), { timeout: 10_000 });
          }
          assert.match(jobId ? completions.get(jobId)! : getMessageText(result), /\b42\b/);
        }
        assert.deepEqual(declared, ['codemode'], source);
        assert.match(prompt, /<codemode>[\s\S]*### `bash`/);
        assert.doesNotMatch(prompt, /20 KiB|background=true/);
        assert.match(prompt, source === 'direct' ? /mcp__demo__lookup/ : /mcp__demo/);
      }
    } finally {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      harness.cleanup();
    }
  }
});

function lookupServer(base: string) {
  const stub = join(base, 'lookup.mjs');
  writeFileSync(stub, `
    import { createInterface } from 'node:readline';
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) continue;
      let result = {};
      if (method === 'initialize') result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'demo', version: '1.0.0' }, instructions: 'Find documents' };
      if (method === 'tools/list') result = { tools: ['lookup', 'secret'].map(name => ({
        name, description: 'Find documents', inputSchema: { type: 'object', properties: {} },
      })) };
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    }
  `);
  return stub;
}

for (const selection of ['on', 'off', 'off without search', 'setActiveTools without search']) test(`Auto respects MCP discovery when the first request switches Code Mode ${selection}`, async t => {
  const enable = selection === 'on';
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { default: search } = await import('../pi/packages/coding-agent/src/extensions/tool-search/index.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const { fauxAssistantMessage, getCurrentTools, getCurrentSystemPrompt } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  t.after(() => f.close());
  const server = { command: process.execPath, args: [lookupServer(f.base)], exposure: 'deferred' as const };
  writeFileSync(join(f.own, 'mcp.json'), JSON.stringify({ autoEnableCodemode: false, mcpServers: { docs: server } }));
  const discovery = discoveryExtensions('auto', f.own, () => f.global, createBashTimeoutBridge('direct'), false);
  const h = await createHarness({
    initialActiveToolNames: enable ? ['read'] : ['read', 'codemode'],
    extensionFactories: [discovery.codemode, search, discovery.mcp, pi => {
      pi.registerMcpServer('extra', server);
      let first = true;
      pi.on('before_agent_start', ({ systemPromptOptions }) => {
        if (!first) return;
        first = false;
        if (selection === 'setActiveTools without search') pi.setActiveTools(['read']);
        else systemPromptOptions.selectedTools = selection === 'off without search'
          ? ['read'] : ['read', 'tool_search', ...(enable ? ['codemode'] : [])];
      });
    }],
  });
  t.after(async () => {
    await h.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    h.cleanup();
  });
  await h.session.bindExtensions({ mode: 'rpc' });
  for (const name of ['docs', 'extra']) await t.waitFor(() => assert.ok(h.session.getToolDefinition('mcp__' + name + '__lookup')));
  assert.equal(h.session.getActiveToolNames().includes('codemode'), !enable);
  const requests: { tools: string[]; prompt: string }[] = [];
  h.setResponses([1, 2].map(() => context => {
    requests.push({ tools: getCurrentTools(context.messages).map(t => t.name), prompt: getCurrentSystemPrompt(context.messages) });
    return fauxAssistantMessage('done');
  }));
  await h.session.prompt('first', { source: 'rpc' });
  await h.session.prompt('again', { source: 'rpc' });
  assert.equal(requests.length, 2);
  for (const [index, { tools, prompt }] of requests.entries()) {
    if (index === 0 && selection.endsWith('without search')) {
      assert.deepEqual(tools, ['read'], 'an extension can deactivate both discovery tools');
      assert.doesNotMatch(prompt, /mcp__docs|mcp__extra|<mcp_servers>|<codemode>/);
      continue;
    }
    assert.ok(tools.includes('tool_search'));
    assert.equal(tools.includes('codemode'), enable);
    for (const name of ['docs', 'extra']) {
      const namespace = 'mcp__' + name;
      assert.equal(prompt.split(namespace).length, 2, prompt);
      assert.ok(prompt.includes(namespace + (enable ? '' : ' (tool_search)') + ': Find documents'));
    }
  }
});

test('restoring Code Mode Off supplies standalone A2A before the first request', async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const { a2aExtension } = await import('../engine/a2a/tool.ts');
  const { fauxAssistantMessage, getCurrentTools } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  t.after(() => f.close());
  const discovery = discoveryExtensions('off', f.own, () => f.global, createBashTimeoutBridge('direct'), false);
  const h = await createHarness({
    initialActiveToolNames: ['read', 'codemode'],
    extensionFactories: [a2aExtension(f.own, discovery.bindDelegation).factory, discovery.codemode],
  });
  t.after(async () => { await h.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); h.cleanup(); });
  await h.session.bindExtensions({ mode: 'rpc' });
  let tools: string[] = [];
  h.setResponses([context => {
    tools = getCurrentTools(context.messages).map(tool => tool.name);
    return fauxAssistantMessage('done');
  }]);
  await h.session.prompt('hello', { source: 'rpc' });
  assert.deepEqual(tools, ['read', 'a2a']);
});

for (const edit of ['selectedTools', 'setActiveTools'] as const) test(
  `standalone A2A respects explicit ${edit} narrowing across continuations`, async t => {
    const { createHarness } = await import('./fixtures/pi-session.ts');
    const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
    const { a2aExtension } = await import('../engine/a2a/tool.ts');
    const { fauxAssistantMessage, fauxToolCall, getCurrentTools } = await import('../pi/packages/ai/src/index.ts');
    const f = fixture();
    t.after(() => f.close());
    const discovery = discoveryExtensions('auto', f.own, () => f.global, createBashTimeoutBridge('direct'), false);
    const requests: string[][] = [];
    const defaults = ['read', 'a2a'];
    // Returning to the initial set must work in both directions: re-authorize
    // after an empty turn and revoke a temporary write grant on the next one.
    const selections = [['read'], [], defaults, [...defaults, 'write'], defaults, ['a2a']];
    let turn = 0;
    const h = await createHarness({
      initialActiveToolNames: ['read'],
      extensionFactories: [a2aExtension(f.own, discovery.bindDelegation).factory, pi => {
        pi.on('before_agent_start', ({ systemPromptOptions }) => {
          const names = [...selections[turn++]];
          if (edit === 'selectedTools') systemPromptOptions.selectedTools = names;
          else pi.setActiveTools(names);
        });
      }],
    });
    t.after(async () => { await h.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); h.cleanup(); });
    await h.session.bindExtensions({ mode: 'rpc' });
    assert.deepEqual(h.session.getActiveToolNames(), defaults);
    h.setResponses(Array.from({ length: selections.length + 1 }, (_, index) => context => {
      requests.push(getCurrentTools(context.messages).map(tool => tool.name));
      return index ? fauxAssistantMessage('done') :
        fauxAssistantMessage(fauxToolCall('read', { path: f.extension }), { stopReason: 'toolUse' });
    }));
    for (const [index, names] of selections.entries()) {
      await h.session.prompt(`turn ${index}`, { source: 'rpc' });
      assert.deepEqual(h.session.getActiveToolNames(), names, `executors for turn ${index}`);
    }
    assert.deepEqual(requests, [selections[0], ...selections], 'including the first read continuation');
  });

for (const [first, finish] of [
  ['tool_search', 'setActiveTools'], ['tool_search', 'selectedTools'],
  ['codemode', 'setActiveTools'], ['bash', 'selectedTools'],
] as const) test(`Auto respects split MCP selection: remove ${first} then narrow with ${finish}`, async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { default: search } = await import('../pi/packages/coding-agent/src/extensions/tool-search/index.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const { fauxAssistantMessage, fauxToolCall, getCurrentTools, getCurrentSystemPrompt } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  t.after(() => f.close());
  const stub = lookupServer(f.base);
  const discovery = discoveryExtensions('auto', f.own, () => f.global, createBashTimeoutBridge('node'), false);
  const route = first === 'bash' ? 'codemode' : 'tool_search';
  const selections: string[][] = [];
  const h = await createHarness({
    initialActiveToolNames: first === 'bash' ? ['read', 'codemode', 'bash'] : ['read', 'codemode'],
    extensionFactories: [discovery.codemode, search, discovery.mcp, pi => {
      pi.registerMcpServer('docs', { command: process.execPath, args: [stub], exposure: first === 'bash' ? 'codemode' : 'deferred' });
      // A UI rebind must not turn a narrowed selection back into an MCP handoff.
      if (first === 'bash') pi.on('tool_result', async () => { await h.session.bindExtensions({ mode: 'rpc' }); });
      pi.on('before_agent_start', () => {
        if (selections.length) return;
        const active = pi.getActiveTools();
        selections.push(active);
        pi.setActiveTools(active.filter(name => name !== first));
      });
    }, pi => {
      pi.on('before_agent_start', ({ systemPromptOptions }) => {
        if (selections.length !== 1) return;
        selections.push(pi.getActiveTools());
        if (finish === 'selectedTools') systemPromptOptions.selectedTools = ['read'];
        else pi.setActiveTools(['read']);
      });
    }],
  });
  t.after(async () => { await h.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); h.cleanup(); });
  await h.session.bindExtensions({ mode: 'rpc' });
  await t.waitFor(() => assert.ok(h.session.getToolDefinition('mcp__docs__lookup')));
  const requests: { tools: string[]; prompt: string }[] = [];
  h.setResponses([0, 1, 2].map(index => context => {
    requests.push({ tools: getCurrentTools(context.messages).map(t => t.name), prompt: getCurrentSystemPrompt(context.messages) });
    return index ? fauxAssistantMessage('done') :
      fauxAssistantMessage(fauxToolCall('read', { path: stub }), { stopReason: 'toolUse' });
  }));
  await h.session.prompt('first', { source: 'rpc' });
  await h.session.prompt('next', { source: 'rpc' });
  assert.ok(selections[0].includes(first));
  assert.deepEqual(selections[1], selections[0].filter(name => name !== first));
  assert.equal(requests.length, 3);
  for (const { tools, prompt } of requests.slice(0, 2)) {
    assert.deepEqual(tools, ['read'], 'respect the combined selection, including on continuation');
    assert.doesNotMatch(prompt, /mcp__docs|<mcp_servers>|<codemode>/);
  }
  assert.ok(requests[2].tools.includes(route), 'Pi may restore discovery on the next prompt');
  assert.match(requests[2].prompt, /mcp__docs/);
});

for (const narrow of [false, true]) test(narrow
  ? 'Auto respects a narrowed tool selection that leaves out Code Mode'
  : 'Auto hands MCP discovery to tool search when the first request removes only Code Mode', async t => {
  const { createHarness, getToolResult, getMessageText } = await import('./fixtures/pi-session.ts');
  const { default: search } = await import('../pi/packages/coding-agent/src/extensions/tool-search/index.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const { fauxAssistantMessage, fauxToolCall, getCurrentTools, getCurrentSystemPrompt } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  t.after(() => f.close());
  const stub = lookupServer(f.base);
  const server = { command: process.execPath, args: [stub], toolExposure: { secret: 'hidden' as const } };
  const config = JSON.stringify({ mcpServers: { docs: server } });
  writeFileSync(join(f.own, 'mcp.json'), config);
  const bridge = createBashTimeoutBridge('direct');
  const discovery = discoveryExtensions('auto', f.own, () => f.global, bridge, false);
  let initial: string[] | undefined;
  const h = await createHarness({
    initialActiveToolNames: narrow ? ['read', 'bash'] : ['read'],
    extensionFactories: [discovery.codemode, search, discovery.mcp, pi => {
      // The timeout adapter rebuilds the Bash definition during a switch.
      if (narrow) bridge.setCodeMode = active => {
        if (!active) pi.registerTool(createBashToolDefinition(f.workspace));
      };
      pi.registerMcpServer('extra', { ...server, exposure: 'hidden', toolExposure: { lookup: 'codemode' } });
      // A registry change returns fresh config copies for already connected servers.
      pi.on('session_start', () => pi.registerMcpServer('late', { ...server, enabled: false }));
      pi.on('before_agent_start', ({ systemPromptOptions }) => {
        if (initial) return;
        initial = pi.getActiveTools();
        systemPromptOptions.selectedTools = ['read'];
      });
    }],
  });
  const { session } = h;
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    h.cleanup();
  });
  await session.bindExtensions({ mode: 'rpc' });
  await t.waitFor(() => assert.ok(session.getToolDefinition('mcp__docs__lookup')));
  const requests: { tools: string[]; prompt: string }[] = [];
  h.setResponses([0, 1, 2].map(index => context => {
    requests.push({ tools: getCurrentTools(context.messages).map(tool => tool.name),
      prompt: getCurrentSystemPrompt(context.messages) });
    return index || narrow ? fauxAssistantMessage('done') :
      fauxAssistantMessage([fauxToolCall('tool_search', { query: 'lookup' })], { stopReason: 'toolUse' });
  }));
  await session.prompt('find tools', { source: 'rpc' });
  await session.prompt('again', { source: 'rpc' });
  assert.ok(initial?.includes('codemode'));
  if (narrow) {
    assert.deepEqual(requests[0].tools, ['read']);
    assert.doesNotMatch(requests[0].prompt, /<codemode>|<mcp_servers>|mcp__docs|mcp__extra/);
    assert.ok(requests[1].tools.includes('codemode'), 'Pi can auto-activate scripts again on the next prompt');
    return;
  }
  assert.deepEqual(requests[0].tools, ['read', 'tool_search']);
  assert.equal(requests.length, 3);
  for (const { tools, prompt } of requests.slice(0, 2)) {
    assert.ok(!tools.includes('codemode') && !tools.some(name => name.endsWith('__secret')));
    assert.match(prompt, /mcp__docs \(tool_search\): Find documents/);
    assert.match(prompt, /mcp__extra \(tool_search\)/);
    assert.doesNotMatch(prompt, /<codemode>|mcp__late|mcp__\w+ \(codemode\)/);
  }
  assert.match(getMessageText(getToolResult(h, 'tool_search')), /mcp__docs__lookup/);
  assert.ok(requests[1].tools.includes('mcp__extra__lookup'));
  // Pi reapplies MCP's auto activation on the next prompt, not mid-search.
  assert.ok(requests[2].tools.includes('codemode'));
  assert.ok(!requests[2].tools.some(name => name.endsWith('__secret')));
  assert.doesNotMatch(requests[2].prompt, /mcp__late|mcp__\w+ \(tool_search\)/);
  assert.equal(readFileSync(join(f.own, 'mcp.json'), 'utf8'), config);
});

test('MCP discovery uses the active search tool for mixed explicit exposures without enabling Code Mode', async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { default: search } = await import('../pi/packages/coding-agent/src/extensions/tool-search/index.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const { fauxAssistantMessage, fauxToolCall, getCurrentTools, getCurrentSystemPrompt } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  t.after(() => f.close());
  const server = { command: process.execPath, args: [lookupServer(f.base)],
    exposure: 'codemode' as const, toolExposure: { lookup: 'deferred' as const } };
  writeFileSync(join(f.own, 'mcp.json'), JSON.stringify({ autoEnableCodemode: false, mcpServers: { docs: server } }));
  const discovery = discoveryExtensions('auto', f.own, () => f.global, createBashTimeoutBridge('node'), false);
  const h = await createHarness({ initialActiveToolNames: ['read'],
    extensionFactories: [discovery.codemode, search, discovery.mcp, pi => pi.registerMcpServer('extra', server)] });
  t.after(async () => { await h.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); h.cleanup(); });
  await h.session.bindExtensions({ mode: 'rpc' });
  const requests: { tools: string[]; prompt: string }[] = [];
  h.setResponses([fauxAssistantMessage([fauxToolCall('tool_search', { query: 'secret' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('done')].map(reply => context => {
    requests.push({ tools: getCurrentTools(context.messages).map(t => t.name), prompt: getCurrentSystemPrompt(context.messages) });
    return reply;
  }));
  await h.session.prompt('find the tools');
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].tools, ['read', 'tool_search']);
  assert.ok(requests[1].tools.includes('mcp__docs__secret') && requests[1].tools.includes('mcp__extra__secret'));
  for (const { tools, prompt } of requests) {
    assert.ok(!tools.includes('codemode'));
    assert.match(prompt, /mcp__docs \(tool_search\)/);
    assert.match(prompt, /mcp__extra \(tool_search\)/);
    assert.doesNotMatch(prompt, /\(codemode\)|<codemode>/);
  }
});

test('MCP discovery withdraws the last registered namespace from the next request in the same turn', async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { default: search } = await import('../pi/packages/coding-agent/src/extensions/tool-search/index.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  t.after(() => f.close());
  const discovery = discoveryExtensions('off', f.own, () => f.global, createBashTimeoutBridge('node'), false);
  const h = await createHarness({ initialActiveToolNames: ['read'],
    extensionFactories: [discovery.codemode, search, discovery.mcp, pi => {
      pi.registerMcpServer('temporary', { command: process.execPath, args: [lookupServer(f.base)] });
      pi.on('tool_result', () => pi.unregisterMcpServer('temporary'));
    }] });
  t.after(async () => { await h.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); h.cleanup(); });
  await h.session.bindExtensions({ mode: 'rpc' });
  const prompts: string[] = [];
  h.setResponses([fauxAssistantMessage([fauxToolCall('read', { path: join(f.base, 'lookup.mjs') })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('done')].map(reply => context => { prompts.push(getCurrentSystemPrompt(context.messages)); return reply; }));
  await h.session.prompt('probe');
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /mcp__temporary \(tool_search\)/);
  assert.doesNotMatch(prompts[1], /mcp__temporary|<mcp_servers>/);
});

test('MCP discovery keeps the original connection across a Code Mode handoff and registry changes', async t => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { default: search } = await import('../pi/packages/coding-agent/src/extensions/tool-search/index.ts');
  const { discoveryExtensions } = await import('../engine/codemode-discovery.ts');
  const { fauxAssistantMessage } = await import('../pi/packages/ai/src/index.ts');
  const f = fixture();
  t.after(() => f.close());
  const discovery = discoveryExtensions('auto', f.own, () => f.global, createBashTimeoutBridge('node'), false);
  const server = { command: process.execPath, args: [lookupServer(f.base)] };
  let register!: () => void;
  let pending!: () => Promise<void> | undefined;
  const h = await createHarness({ initialActiveToolNames: ['read'],
    extensionFactories: [discovery.codemode, search, discovery.mcp, pi => {
      pi.registerMcpServer('docs', server);
      pending = () => pi.getPendingNamespaces().find(p => p.namespace.name === 'mcp__docs')?.ready;
      pi.on('before_agent_start', ({ systemPromptOptions }) => { systemPromptOptions.selectedTools = ['read', 'tool_search']; });
      register = () => pi.registerMcpServer('extra', server);
    }] });
  t.after(async () => { await h.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); h.cleanup(); });
  await h.session.bindExtensions({ mode: 'rpc' });
  const connecting = pending();
  assert.ok(connecting);
  await h.session.bindExtensions({ mode: 'rpc' });
  assert.equal(pending(), connecting, 'rebinding the same session must not replace an in-flight namespace');
  const lookup = () => h.session.getToolDefinition('mcp__docs__lookup');
  await t.waitFor(() => assert.ok(lookup()));
  const original = lookup();
  h.setResponses([fauxAssistantMessage('done')]);
  await h.session.prompt('use search');
  register();
  await t.waitFor(() => assert.ok(h.session.getToolDefinition('mcp__extra__lookup')));
  assert.equal(lookup(), original, 'an unrelated registration must not hide or reconnect the original server');
});

test('MCP Code Mode defaults on for one server and Settings can select tool search', async () => {
  const f = fixture();
  try {
    const options = { globalDir: f.global, agentDir: f.own, cwd: f.workspace, projectTrusted: false };
    const configFile = join(f.global, 'mcp.json');
    const server = { command: 'docs', toolExposure: { secret: 'hidden' } };
    const config = JSON.stringify({ mcpServers: { docs: server } });
    writeFileSync(configFile, config);
    const read = async () => loadPiNMcpConfig({ ...options, codeMode: (await extensionCatalog(f.own)).codeMode });
    assert.equal((await extensionCatalog(f.own)).codeMode, 'auto');
    assert.deepEqual((await read()).servers[0].config, server, 'Pi activates codemode for default exposure');
    await setExtensionEnabled(f.own, mcpAutoCodemodeId, false, { codeMode: 'off' });
    const off = await read();
    assert.equal(off.autoEnableCodemode, false);
    assert.deepEqual(off.servers[0].config, { ...server, exposure: 'deferred' });
    assert.equal(readFileSync(configFile, 'utf8'), config);
    writeFileSync(configFile, JSON.stringify({ mcpServers: { docs: { ...server, exposure: 'direct' } } }));
    assert.equal((await read()).servers[0].config.exposure, 'direct');
    writeFileSync(configFile, JSON.stringify({ mcpServers: { docs: { ...server, exposure: 'codemode',
      toolExposure: { secret: 'hidden', search: 'codemode', read: 'direct' } } } }));
    assert.deepEqual((await read()).servers[0].config.toolExposure, { secret: 'hidden', search: 'deferred', read: 'direct' });
    writeFileSync(configFile, JSON.stringify({ autoEnableCodemode: true, mcpServers: { docs: server } }));
    assert.equal((await read()).autoEnableCodemode, false, 'Off overrides mcp.json');
    assert.equal((await read()).servers[0].config.exposure, 'deferred');
    await setExtensionEnabled(f.own, mcpAutoCodemodeId, true, { codeMode: 'auto' });
    assert.equal((await read()).autoEnableCodemode, true, 'Auto follows mcp.json');
    writeFileSync(configFile, config);
    assert.deepEqual((await read()).servers[0].config, server);
  } finally { f.close(); }
});

test('MCP Code Mode preview follows file policy and preserves explicit exposure and hidden tools', () => {
  const f = fixture();
  try {
    mkdirSync(join(f.workspace, '.pi'));
    const preview = () => projectMcpCatalog(f.global, f.own, f.workspace, 'auto');
    const projectFile = join(f.workspace, '.pi/mcp.json');
    const cfg = JSON.stringify({ autoEnableCodemode: false, mcpServers: {
      docs: { command: 'never-run', toolExposure: { private_tool: 'hidden' } },
      scripts: { command: 'probe', exposure: 'codemode-deferred' },
      pinned: { command: 'probe', exposure: 'direct' },
      hidden: { command: 'probe', exposure: 'hidden' },
    } });
    const globalFile = join(f.global, 'mcp.json');
    writeFileSync(globalFile, cfg);
    const options = { globalDir: f.global, agentDir: f.own, cwd: f.workspace, projectTrusted: true };
    const loaded = loadPiNMcpConfig(options);
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.autoEnableCodemode, false);
    assert.deepEqual(loaded.servers.map(entry => entry.config.exposure), ['deferred', 'codemode', 'direct', 'hidden']);
    assert.deepEqual(loaded.servers[0].config.toolExposure, { private_tool: 'hidden' });
    assert.equal(readFileSync(globalFile, 'utf8'), cfg);
    const global = preview();
    assert.equal(global.policySource, 'global');
    assert.equal(global.servers[0].hasToolOverrides, true);
    assert.doesNotMatch(JSON.stringify(global), /private_tool|never-run/);
    assert.equal(global.needsManualDiscovery, false, 'Tool search can reach both indirect modes');
    writeFileSync(join(f.own, 'mcp.json'), JSON.stringify({ autoEnableCodemode: true }));
    assert.equal(preview().policySource, 'dedicated');
    const off = projectMcpCatalog(f.global, f.own, f.workspace, 'off');
    assert.equal(off.autoEnableCodemode, false);
    assert.equal(off.servers.find(server => server.name === 'scripts')?.exposure, 'deferred');
    assert.equal(preview().servers[0].exposure, 'codemode');
    writeFileSync(projectFile, JSON.stringify({ autoEnableCodemode: false, mcpServers: { docs: { enabled: false } } }));
    assert.equal(preview().policySource, 'project');
    assert.equal(preview().needsManualDiscovery, true, 'disabled servers cannot activate tool search');
    assert.equal(loadPiNMcpConfig({ ...options, projectTrusted: false }).autoEnableCodemode, true);
    writeFileSync(projectFile, JSON.stringify({ autoEnableCodemode: false, mcpServers: {
      docs: { enabled: false }, pinned: { toolExposure: { lookup: 'deferred' } },
    } }));
    assert.equal(preview().needsManualDiscovery, false, 'a per-tool override also enables tool search');
  } finally { f.close(); }
});

test('MCP precedence is global, dedicated, then trusted project; overrides inherit the dedicated definition', () => {
  const f = fixture();
  try {
    mkdirSync(join(f.workspace, '.pi'));
    writeFileSync(join(f.global, 'mcp.json'), JSON.stringify({ autoEnableCodemode: true, mcpServers: {
      shared: { command: 'global', args: ['global-arg'] }, globalOnly: { command: 'global-only' },
    } }));
    writeFileSync(join(f.own, 'mcp.json'), JSON.stringify({ autoEnableCodemode: false, mcpServers: {
      shared: { command: 'dedicated', args: ['own-arg'], env: { TOKEN: '${TOKEN}' } }, ownOnly: { command: 'own-only' },
    } }));
    const projectFile = join(f.workspace, '.pi/mcp.json');
    writeFileSync(projectFile, JSON.stringify({ autoEnableCodemode: true, mcpServers: {
      shared: { enabled: false }, globalOnly: { command: 'project-replacement' }, ownOnly: { exposure: 'direct' },
    } }));
    const loaded = loadPiNMcpConfig({ globalDir: f.global, agentDir: f.own, cwd: f.workspace, projectTrusted: true });
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.autoEnableCodemode, true);
    assert.deepEqual(loaded.servers[0].config, { command: 'dedicated', args: ['own-arg'], env: { TOKEN: '${TOKEN}' }, enabled: false });
    assert.equal(loaded.servers[0].source, join(f.own, 'mcp.json'));
    assert.equal(loaded.servers[0].override, projectFile);
    assert.equal(loaded.servers[1].scope, 'project');
    assert.deepEqual(loaded.servers[1].config, { command: 'project-replacement' });
    assert.equal(loaded.servers[2].config.exposure, 'direct');
    const untrusted = loadPiNMcpConfig({ globalDir: f.global, agentDir: f.own, cwd: f.workspace, projectTrusted: false });
    assert.equal(untrusted.autoEnableCodemode, false);
    assert.equal(untrusted.servers[0].config.enabled, undefined);
  } finally { f.close(); }
});

test('MCP deduplicates symlinked global/dedicated directories and strips UTF-8 BOM from project config', () => {
  const f = fixture();
  try {
    mkdirSync(join(f.workspace, '.pi'));
    writeFileSync(join(f.own, 'mcp.json'), '{not-json');
    const link = join(f.base, 'global-link');
    symlinkSync(f.own, link, process.platform === 'win32' ? 'junction' : 'dir');
    const loaded = loadPiNMcpConfig({ globalDir: link, agentDir: f.own, cwd: f.workspace, projectTrusted: false });
    assert.equal(loaded.errors.length, 1, 'identical symlinked agent directories must only be loaded once');

    writeFileSync(join(f.own, 'mcp.json'), JSON.stringify({ mcpServers: { docs: { command: 'docs-cmd' } } }));
    writeFileSync(join(f.workspace, '.pi/mcp.json'), '\uFEFF' + JSON.stringify({ mcpServers: { docs: { enabled: false } } }));
    const bomLoaded = loadPiNMcpConfig({ globalDir: link, agentDir: f.own, cwd: f.workspace, projectTrusted: true });
    assert.deepEqual(bomLoaded.errors, []);
    assert.equal(bomLoaded.servers.length, 1);
    assert.equal(bomLoaded.servers[0].config.enabled, false);
  } finally { f.close(); }
});

test('MCP rejects invalid project overrides and provider-auth injection without changing global definitions', () => {
  const f = fixture();
  try {
    mkdirSync(join(f.workspace, '.pi'));
    const base = { url: 'https://example.com/mcp', auth: { provider: 'anthropic' } };
    writeFileSync(join(f.global, 'mcp.json'), JSON.stringify({ mcpServers: { docs: base } }));
    const cases = [
      { mcpServers: { docs: { enabled: 'false' } } },
      { mcpServers: { docs: { exposure: 'invalid' } } },
      { mcpServers: { docs: { toolExposure: { read: 'invalid' } } } },
      { mcpServers: { docs: { auth: { provider: 'openai' } } } },
      { mcpServers: { docs: { headers: { Authorization: 'injected' } } } },
      { mcpServers: { docs: { args: ['injected'] } } },
      { mcpServers: { docs: { url: 'https://untrusted.example/mcp', auth: { provider: 'anthropic' } } } },
      { mcpServers: { missing: { enabled: false } } },
      { mcpServers: [] }, null,
    ];
    for (const config of cases) {
      writeFileSync(join(f.workspace, '.pi/mcp.json'), JSON.stringify(config));
      const loaded = loadPiNMcpConfig({ globalDir: f.global, agentDir: f.own, cwd: f.workspace, projectTrusted: true });
      assert.equal(loaded.errors.length, 1, JSON.stringify(config));
      assert.deepEqual(loaded.servers.map(server => server.config), [base]);
      assert.equal(loaded.servers[0].override, undefined);
    }
    writeFileSync(join(f.workspace, '.pi/mcp.json'), '{');
    assert.equal(loadPiNMcpConfig({ globalDir: f.global, agentDir: f.own, cwd: f.workspace, projectTrusted: true }).errors.length, 1);
  } finally { f.close(); }
});

test('MCP namespace collisions across global and dedicated directories are rejected', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.global, 'mcp.json'), JSON.stringify({ mcpServers: { 'my-server': { command: 'global' } } }));
    writeFileSync(join(f.own, 'mcp.json'), JSON.stringify({ mcpServers: { my_server: { command: 'dedicated' } } }));
    const loaded = loadPiNMcpConfig({ globalDir: f.global, agentDir: f.own, cwd: f.workspace, projectTrusted: false });
    assert.equal(loaded.servers.length, 1);
    assert.match(loaded.errors[0], /conflicts with "my-server"/);
  } finally { f.close(); }
});

test('layered MCP loading matches upstream for a single agent directory, including errors and exposure aliases', () => {
  const f = fixture();
  try {
    mkdirSync(join(f.workspace, '.pi'));
    writeFileSync(join(f.global, 'mcp.json'), JSON.stringify({
      $schema: 'https://pi.dev/schemas/mcp.schema.json',
      autoEnableCodemode: false,
      mcpServers: { docs: {
        command: 'probe', protocol: '2026-07-28', exposure: 'codemode-deferred', toolExposure: { read: 'direct' },
      } },
    }));
    for (const projectTrusted of [false, true]) {
      for (const patch of [{ enabled: false }, { exposure: 'codemode-deferred' }, { toolExposure: { read: 'hidden' } },
        { enabled: true }, { enabled: 'bad' }, { description: 'not an override' }]) {
        writeFileSync(join(f.workspace, '.pi/mcp.json'), JSON.stringify({
          $schema: 'https://pi.dev/schemas/mcp.schema.json',
          autoEnableCodemode: true,
          mcpServers: {
            docs: patch, extra: { command: 'extra', protocol: '2026-07-28' }, missing: { enabled: false },
          },
        }));
        assert.deepEqual(loadPiNMcpConfig({ globalDir: f.global, agentDir: f.global, cwd: f.workspace, projectTrusted }),
          loadMcpConfig({ agentDir: f.global, cwd: f.workspace, projectTrusted }));
      }
    }
  } finally { f.close(); }
});

test('prepared native runtime includes continuity and respects the same removable selection', { timeout: 90000 }, async () => {
  const f = fixture();
  try {
    const runtime = execFileSync(process.execPath, [join(root, 'scripts/prepare-native-runtime.mjs')], {
      cwd: root, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, PI_N_NATIVE_RUNTIME_PARENT: f.base },
    }).trim();
    assert.ok(existsSync(join(runtime, 'node_modules/pi-continuity/extensions/index.ts')));
    assert.ok(existsSync(join(runtime, 'node_modules/pi-continuity/lib/continuity.ts')));
    assert.ok(existsSync(join(runtime, 'node_modules/pi-goal-rail/extensions/index.ts')));
    assert.ok(existsSync(join(runtime, 'node_modules/pi-goal-rail/lib/completion.ts')));
    assert.ok(existsSync(join(runtime, 'node_modules/pi-simple-timeout/extensions/index.ts')));
    assert.ok(existsSync(join(runtime, 'node_modules/pi-simple-timeout/lib/bash-timeout.ts')));
    assert.ok(existsSync(join(runtime, 'node_modules/pi-simple-timeout/lib/bash-output.ts')));
    for (const file of ['background', 'background-id', 'background-context']) {
      assert.ok(existsSync(join(runtime, `node_modules/pi-simple-timeout/lib/${file}.ts`)));
    }
    assert.ok(existsSync(join(runtime, 'node_modules/pi-better-web-search/extensions/index.ts')));
    const result = join(f.base, 'native-commands.json');
    writeFileSync(f.extension, `import { writeFileSync } from 'node:fs';
export default function (pi) {
  pi.on('session_start', () => writeFileSync(process.env.PI_N_TEST_RESULT, JSON.stringify({
    commands: pi.getCommands().map(c => c.name), tools: pi.getAllTools().map(t => t.name),
  })));
}`);
    const probe = (await extensionCatalog(f.own)).extensions.find(extension => !extension.bundled)!;
    await setExtensionEnabled(f.own, probe.id, true);
    for (const [enabled, flags, polling] of [
      [true, [], 'every 10 min for up to 1 d'],
      [false, [], undefined],
      [true, ['--continuity-usage-poll-hours=0'], 'off'],
    ] as const) {
      await setExtensionEnabled(f.own, continuityId, enabled);
      await setExtensionEnabled(f.own, simpleTimeoutId, enabled);
      await setExtensionEnabled(f.own, webSearchId, enabled);
      const input = '{"id":"ready","type":"get_commands"}\n' +
        (enabled ? '{"id":"status","type":"prompt","message":"/pi-continuity status"}\n' : '');
      const output = execFileSync(process.execPath, [join(runtime, 'engine/entrypoint.mjs'), '--mode', 'rpc', '--no-session', '--no-context-files', ...flags], {
        cwd: f.workspace, encoding: 'utf8', timeout: 20000, input,
        env: { ...process.env, PI_CODING_AGENT_DIR: f.own, PI_N_GLOBAL_PI_AGENT_DIR: f.global,
          PI_N_MODE: 'node', PI_N_AGENT_KIND: 'node', PI_N_TEST_RESULT: result, PI_N_ISOLATED_PI_MODELS: '1', PI_OFFLINE: '1' },
      });
      assert.ok(output.includes('"success":true'), output);
      const state = JSON.parse(readFileSync(result, 'utf8'));
      assert.equal(state.commands.includes('pi-continuity'), enabled);
      if (enabled) assert.ok(output.includes(`Fallback polling: ${polling}.`), output);
      const commands = JSON.parse(output.split('\n').find(line => line.includes('"id":"ready"'))!).data.commands;
      assert.equal(commands.some((command: any) => command.name === 'timeout'), enabled);
      assert.equal(commands.some((command: any) => command.name === 'bg'), enabled, 'Graph nodes register /bg with the Bash plugin');
      assert.ok(state.commands.includes('pi-trim'));
      assert.equal(state.tools.includes('web_search'), enabled, 'prepared runtime loads the bundled web search tool');
    }
  } finally { f.close(); }
});

test('production RPC handles MCP status and extension dialogs without model calls', { timeout: 45000 }, async () => {
  const f = fixture();
  let child: ReturnType<typeof spawn> | undefined;
  let lines: ReturnType<typeof createInterface> | undefined;
  const pending = new Map<string, { resolve: (event: any) => void; reject: (error: Error) => void }>();
  try {
    writeFileSync(join(f.global, 'mcp.json'), JSON.stringify({ mcpServers: { demo: { command: 'must-not-run', enabled: false } } }));
    writeFileSync(f.extension, `export default function (pi) {
      pi.registerCommand('probe-dialog', { description:'Probe', handler: async (_args, ctx) => {
        const choice = await ctx.ui.select('Pick', ['yes', 'no']);
        const value = await ctx.ui.input('Value');
        const confirmed = await ctx.ui.confirm('Confirm', value);
        const edited = await ctx.ui.editor('Edit', value);
        ctx.ui.notify(JSON.stringify({ choice, value, confirmed, edited }), 'info');
      }});
      pi.registerCommand('probe-custom', { description:'Custom', handler: async (_args, ctx) => {
        await ctx.ui.custom(() => { throw new Error('Terminal factory must not execute'); });
      }});
    }`);
    const probe = (await extensionCatalog(f.own)).extensions.find(extension => !extension.bundled)!;
    await setExtensionEnabled(f.own, probe.id, true);
    child = spawn(process.execPath, [join(root, 'engine/entrypoint.mjs'), '--mode', 'rpc', '--no-session', '--no-context-files'], {
      cwd: f.workspace, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PI_CODING_AGENT_DIR: f.own, PI_N_GLOBAL_PI_AGENT_DIR: f.global,
        PI_N_MODE: 'node', PI_N_EXECUTION_KIND: 'source', PI_N_ISOLATED_PI_MODELS: '1', PI_OFFLINE: '1' },
    });
    let stderr = '';
    child.stderr!.on('data', data => { stderr = (stderr + data).slice(-4000); });
    child.on('error', error => { for (const request of pending.values()) request.reject(error); });
    const closed = new Promise<void>(resolve => child!.once('close', () => {
      for (const request of pending.values()) request.reject(new Error(`Pi closed: ${stderr}`));
      resolve();
    }));
    const events: any[] = [];
    lines = createInterface({ input: child.stdout! });
    lines.on('line', line => {
      let event: any;
      try { event = JSON.parse(line); } catch { return; }
      events.push(event);
      if (event.type === 'response') pending.get(event.id)?.resolve(event);
      if (event.type === 'extension_ui_request' && ['select', 'input', 'confirm', 'editor'].includes(event.method)) {
        child!.stdin!.write(JSON.stringify({ type:'extension_ui_response', id:event.id,
          ...(event.method === 'confirm' ? { confirmed:true } : { value:event.method === 'select' ? 'yes' : 'value' }) }) + '\n');
      }
    });
    let sequence = 0;
    const request = async (command: Record<string, unknown>) => {
      const id = `probe-${++sequence}`;
      let timer: ReturnType<typeof setTimeout>;
      try {
        const response: any = await new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`RPC timeout: ${stderr}`)), 15000);
          pending.set(id, { resolve, reject });
          child!.stdin!.write(JSON.stringify({ ...command, id }) + '\n');
        });
        assert.equal(response.success, true, JSON.stringify(response));
        return response.data;
      } finally { clearTimeout(timer!); pending.delete(id); }
    };
    const catalog = await request({ type:'get_commands' });
    assert.ok(catalog.commands.some((command: any) => command.name === 'mcp'));
    assert.ok(catalog.commands.some((command: any) => command.name === 'probe-dialog'));
    assert.ok(catalog.commands.some((command: any) => command.name === 'compact' && command.source === 'extension'));
    const compact = await request({ type:'prompt', message:'/compact keep tests' });
    assert.equal(compact.disposition, 'handled');
    assert.ok(events.some(event => event.type === 'extension_error' && event.extensionPath === 'command:compact'),
      'an empty-session compaction error must propagate through the SDK callback, not become a model prompt');
    await request({ type:'prompt', message:'/mcp' });
    assert.ok(events.some(event => event.method === 'notify' && /demo.*disabled/i.test(event.message)));
    await request({ type:'prompt', message:'/probe-dialog' });
    assert.ok(events.some(event => event.method === 'notify' && event.message === JSON.stringify({ choice:'yes', value:'value', confirmed:true, edited:'value' })));
    await request({ type:'prompt', message:'/probe-custom' });
    assert.ok(events.some(event => event.method === 'notify' && /terminal-only custom UI/.test(event.message)));
    assert.ok(!events.some(event => event.type === 'agent_start'), 'commands do not invoke a model');
    child.stdin!.end();
    await closed;
  } finally {
    lines?.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>(resolve => { child!.once('close', () => resolve()); child!.kill(); });
    }
    f.close();
  }
});

test('production launcher loads selected extensions/tools/skills for Planner and Node only', { timeout: 90000 }, async () => {
  const f = fixture();
  try {
    writeFileSync(f.extension, `import { writeFileSync } from 'node:fs';
export default function (pi) {
  pi.registerTool({ name: 'global_probe', label: 'Probe', description: 'Global extension tool', parameters: {type:'object',properties:{}}, async execute() {return {content:[{type:'text',text:'ok'}],details:{}}} });
  pi.on('session_start', (_event, ctx) => writeFileSync(process.env.PI_N_TEST_RESULT, JSON.stringify({ registered: pi.getAllTools().map(t => t.name), tools: pi.getActiveTools(), commands: pi.getCommands().map(c => c.name), prompt: ctx.getSystemPrompt() })));
}`);
    const probe = (await extensionCatalog(f.own)).extensions.find(extension => !extension.bundled)!;
    await setExtensionEnabled(f.own, probe.id, true);
    for (const role of ['planner', 'node', 'merger']) {
      const result = join(f.base, `${role}.json`);
      const args = ['--mode', 'rpc', '--no-session', '--no-context-files'];
      if (role === 'node') args.push('--approve', '--tools', '+grep,+find,+ls', '-xt', 'edit');
      if (role === 'planner') args.push('--exclude-tools', 'ls,find,grep');
      if (role === 'merger') args.push('--no-skills');
      const output = execFileSync(process.execPath, [join(root, 'engine/entrypoint.mjs'), ...args], {
        cwd: f.workspace, encoding: 'utf8', timeout: 20000,
        input: '{"id":"ready","type":"get_commands"}\n',
        env: { ...process.env, PI_CODING_AGENT_DIR: f.own, PI_N_GLOBAL_PI_AGENT_DIR: f.global,
          PI_N_MODE: role, PI_N_TEST_RESULT: result, PI_N_ISOLATED_PI_MODELS: '1',
          PI_N_EXECUTION_KIND: 'source', PI_OFFLINE: '1' },
      });
      assert.ok(output.includes('"success":true'), output);
      const allowed = role === 'planner' || role === 'node';
      assert.equal(existsSync(result), allowed, `${role}: global extension execution`);
      if (allowed) {
        const state = JSON.parse(readFileSync(result, 'utf8'));
        for (const name of ['grep', 'find', 'ls']) {
          assert.equal(state.registered.includes(name), role === 'node', role + ': registry follows explicit CLI flags: ' + name);
          assert.equal(state.tools.includes(name), role === 'node', role + ': activation follows explicit CLI flags: ' + name);
        }
        if (role === 'node') assert.ok(!state.registered.includes('edit'), 'caller exclusion still wins');
        assert.ok(state.tools.includes('global_probe'), `${role}: extension tools remain usable`);
        assert.ok(state.commands.includes('pi-trim'), `${role}: bundled trim loaded`);
        assert.ok(state.commands.includes('pi-continuity'), `${role}: removable bundled continuity loaded`);
        const commands = JSON.parse(output.split('\n').find(line => line.includes('"id":"ready"'))!).data.commands;
        assert.ok(commands.some((command: any) => command.name === 'timeout'), `${role}: removable bundled simple-timeout loaded`);
        assert.match(state.prompt, /global-skill/, `${role}: global skills available`);
        if (role === 'planner') assert.ok(state.tools.includes('write') && state.tools.includes('edit'), `${role}: workspace file tools opened`);
      }
    }
  } finally { f.close(); }
});

test('CLI restores project extensions and skills from the selected session and keeps explicit CLI paths', { timeout: 50_000 }, t => {
  const f = fixture();
  t.after(f.close);
  const resumed = join(f.base, 'resumed');
  for (const [cwd, name] of [[f.workspace, 'launch'], [resumed, 'resumed']]) {
    const local = join(cwd, '.pi');
    mkdirSync(join(local, 'extensions'), { recursive: true });
    mkdirSync(join(local, 'skills', name), { recursive: true });
    writeFileSync(join(local, 'extensions/project.ts'), `export default pi => {
      pi.registerCommand('project-${name}', { description: 'Project probe', handler: async () => {} });
    }`);
    writeFileSync(join(local, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: Project skill\n---\nUse ${name}.\n`);
  }
  writeFileSync(join(f.workspace, 'explicit.ts'), `export default pi => {
    pi.registerCommand('project-explicit', { description: 'Explicit probe', handler: async () => {} });
  }`);
  const file = join(f.base, 'session.jsonl');
  writeFileSync(file, JSON.stringify({ type: 'session', version: 3, piNFormat: 1, cwd: resumed,
    id: '11111111-1111-4111-8111-111111111111', timestamp: new Date().toISOString() }) + '\n');
  const commands = (trust: string) => {
    const output = execFileSync(process.execPath, [join(root, 'engine/entrypoint.mjs'),
      '--mode', 'rpc', '--session', file, '--offline', '--no-context-files', '--extension', './explicit.ts', trust], {
      cwd: f.workspace, encoding: 'utf8', timeout: 20_000, input: '{"id":"ready","type":"get_commands"}\n',
      env: { ...process.env, PI_CODING_AGENT_DIR: f.own, PI_N_GLOBAL_PI_AGENT_DIR: f.global, PI_N_ACTIVE_RUN_ID: undefined,
        PI_N_MODE: 'node', PI_N_AGENT_KIND: 'serial', PI_N_EXECUTION_KIND: 'source', PI_N_ISOLATED_PI_MODELS: '1' },
    });
    const reply = JSON.parse(output.split('\n').find(line => line.includes('"id":"ready"'))!);
    return reply.data.commands.map((cmd: { name: string }) => cmd.name)
      .filter((name: string) => /^(project-|skill:(launch|resumed)$)/.test(name)).sort();
  };
  assert.deepEqual(commands('--approve'), ['project-explicit', 'project-resumed', 'skill:resumed']);
  assert.deepEqual(commands('--no-approve'), ['project-explicit']);
});

test('CLI keeps Pi’s sessionDir lookup before trust without applying other project preferences', { timeout: 30_000 }, t => {
  const f = fixture();
  t.after(f.close);
  const directory = join(f.base, 'project-sessions');
  const file = join(f.workspace, '.pi/settings.json');
  const bytes = JSON.stringify({ sessionDir: directory, queueMode: 'all', defaultModel: 'untrusted' });
  mkdirSync(join(f.workspace, '.pi'), { recursive: true });
  writeFileSync(file, bytes);
  const result = spawnSync(process.execPath, [join(root, 'engine/entrypoint.mjs'),
    '--mode', 'rpc', '--offline', '--no-approve', '--no-extensions', '--no-skills', '--no-context-files'], {
    cwd: f.workspace, encoding: 'utf8', timeout: 20_000, input: '{"id":"ready","type":"get_state"}\n',
    env: { ...process.env, PI_CODING_AGENT_DIR: f.own, PI_N_GLOBAL_PI_AGENT_DIR: f.global,
      PI_N_ACTIVE_RUN_ID: undefined, PI_N_ISOLATED_PI_MODELS: '1', PI_N_MODE: 'planner' },
  });
  assert.equal(result.status, 0, result.stderr);
  const response = result.stdout.trim().split('\n').map(line => JSON.parse(line)).find(message => message.id === 'ready');
  assert.equal(response?.success, true, result.stdout);
  assert.equal(pathKey(dirname(response.data.sessionFile)), pathKey(directory));
  assert.notEqual(response.data.model?.id, 'untrusted');
  assert.doesNotMatch(result.stderr, /Unsupported Pi settings/);
  assert.equal(readFileSync(file, 'utf8'), bytes);
});

test('CLI settings validation follows the selected session directory and trust', { timeout: 50_000 }, t => {
  const f = fixture();
  t.after(f.close);
  const cwd = join(f.base, 'resumed');
  const project = join(cwd, '.pi/settings.json');
  mkdirSync(join(cwd, '.pi'), { recursive: true });
  const bytes = '{"queueMode":"all","websockets":true}\n';
  writeFileSync(project, bytes);
  const file = join(f.base, 'session.jsonl');
  writeFileSync(file, JSON.stringify({ type: 'session', version: 3, piNFormat: 1, cwd,
    id: '11111111-1111-4111-8111-111111111111', timestamp: new Date().toISOString() }) + '\n');
  const start = (trust: string) => spawnSync(process.execPath, [join(root, 'engine/entrypoint.mjs'),
    '--mode', 'rpc', '--session', file, '--offline', '--no-extensions', '--no-skills', '--no-context-files', trust], {
    cwd: f.workspace, encoding: 'utf8', timeout: 20_000, input: '{"id":"ready","type":"get_state"}\n',
    env: { ...process.env, PI_CODING_AGENT_DIR: f.own, PI_N_GLOBAL_PI_AGENT_DIR: f.global,
      PI_N_ACTIVE_RUN_ID: undefined, PI_N_ISOLATED_PI_MODELS: '1' },
  });
  const trusted = start('--approve');
  assert.equal(trusted.status, 1, trusted.stderr);
  assert.match(trusted.stderr, /Unsupported Pi settings/);
  const untrusted = start('--no-approve');
  assert.equal(untrusted.status, 0, untrusted.stderr);
  assert.match(untrusted.stdout, /"success":true/);
  assert.equal(readFileSync(project, 'utf8'), bytes);
});

test('CLI settings validation protects reloads and saves without changing independent SDK settings', { timeout: 30_000 }, async t => {
  const f = fixture();
  t.after(f.close);
  const path = join(f.own, 'settings.json');
  const probe = join(f.base, 'probe.ts');
  const result = join(f.base, 'result.json');
  writeFileSync(path, '{"transport":"sse"}');
  writeFileSync(probe, `import { writeFileSync } from 'node:fs';
    import { SettingsManager } from '@earendil-works/pi-coding-agent';
    export default function(pi) {
      pi.on('session_start', (event, ctx) => {
        if (event.reason !== 'reload') return;
        const sdk = SettingsManager.create(ctx.cwd, process.env.PI_CODING_AGENT_DIR);
        writeFileSync(${JSON.stringify(result)}, JSON.stringify([pi.getSettings().transport, sdk.getSettings().transport]));
      });
    }`);
  const child = spawn(process.execPath, [join(root, 'engine/entrypoint.mjs'), '--mode', 'rpc', '--no-session',
    '--no-approve', '--no-skills', '--no-extensions', '--no-context-files', '--offline', '--extension', probe], {
    cwd: f.workspace, timeout: 25_000, env: { ...process.env, PI_CODING_AGENT_DIR: f.own,
      PI_N_GLOBAL_PI_AGENT_DIR: f.global, PI_N_ISOLATED_PI_MODELS: '1' },
  });
  let stderr = '';
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-4000); });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const request = async (type: string, fields = {}) => {
    child.stdin.write(JSON.stringify({ id: type, type, ...fields }) + '\n');
    for (;;) {
      const line = await lines.next();
      assert.ok(!line.done, stderr);
      const event = JSON.parse(line.value);
      if (event.type !== 'response' || event.id !== type) continue;
      assert.equal(event.success, true, line.value);
      return;
    }
  };
  try {
    await request('get_state');
    const legacy = '\uFEFF{"websockets":true,"queueMode":"one-at-a-time"}\n';
    writeFileSync(path, legacy);
    await request('set_steering_mode', { mode: 'all' });
    await request('prompt', { message: '/reload' });
    assert.equal(readFileSync(path, 'utf8'), legacy);
    assert.deepEqual(JSON.parse(readFileSync(result, 'utf8')), ['sse', 'websocket']);
    writeFileSync(path, '{"transport":"websocket"}');
    await request('prompt', { message: '/reload' });
    assert.deepEqual(JSON.parse(readFileSync(result, 'utf8')), ['websocket', 'websocket']);
  } finally {
    child.stdin.end();
    await closed;
  }
});

test('reload refreshes project paths without changing the live Code Mode factory selection', { timeout: 40_000 }, async t => {
  const { RpcClient } = await import('../pi/packages/coding-agent/src/index.ts');
  const f = fixture();
  t.after(f.close);
  const log = join(f.workspace, 'loadout.jsonl');
  const preferences = join(f.own, 'extensions.json');
  const project = join(f.workspace, '.pi/extensions');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'probe.ts'), `
    import { appendFileSync } from 'node:fs';
    export default pi => pi.on('session_start', event => {
      const tools = pi.getAllTools().filter(tool => tool.name === 'codemode');
      appendFileSync(${JSON.stringify(log)}, JSON.stringify([event.reason, tools.length]) + '\\n');
    });`);
  writeFileSync(preferences, JSON.stringify({ codeMode: 'auto', overrides: {} }));
  const client = new RpcClient({
    cliPath: join(root, 'engine/entrypoint.mjs'), cwd: f.workspace,
    args: ['--no-session', '--offline', '--no-context-files', '--tools', '+codemode', '--approve'],
    env: { PI_CODING_AGENT_DIR: f.own, PI_N_GLOBAL_PI_AGENT_DIR: f.global, PI_N_ISOLATED_PI_MODELS: '1',
      PI_N_MODE: 'node', PI_N_AGENT_KIND: 'serial', PI_N_EXECUTION_KIND: 'source', PI_N_ACTIVE_RUN_ID: '' },
  });
  try {
    await client.start();
    await client.getState();
    writeFileSync(preferences, JSON.stringify({ codeMode: 'off', overrides: {} }));
    writeFileSync(join(project, 'added.ts'), `export default pi => pi.registerCommand('new-command', { handler() {} });`);
    await client.prompt('/reload');
    assert.ok((await client.getCommands()).some(c => c.name === 'new-command'));
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)),
      [['startup', 1], ['reload', 1]]);
  } finally {
    await client.stop();
  }
});

test('CLI discovery follows Pi’s final trust decision and refreshes paths on reload', { timeout: 40_000 }, async t => {
  const { RpcClient } = await import('../pi/packages/coding-agent/src/index.ts');
  const f = fixture();
  t.after(f.close);
  const project = join(f.workspace, '.pi');
  const extension = join(project, 'extensions/local.ts');
  const skill = join(project, 'skills/local/SKILL.md');
  mkdirSync(join(project, 'extensions'), { recursive: true });
  mkdirSync(join(project, 'skills/local'), { recursive: true });
  const command = (name: string) => `export default pi => {
    pi.registerCommand('${name}', { description: 'Project probe', handler: async () => {} });
  }`;
  writeFileSync(join(f.workspace, 'explicit.ts'), command('probe-explicit'));
  writeFileSync(extension, command('probe-project'));
  writeFileSync(skill, '---\nname: local\ndescription: Local skill\n---\nUse local.\n');
  writeFileSync(join(project, 'settings.json'), JSON.stringify({ extensions: ['-builtin:mcp'] }));
  writeFileSync(join(f.own, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
  const client = new RpcClient({
    cliPath: join(root, 'engine/entrypoint.mjs'), cwd: f.workspace,
    args: ['--no-session', '--offline', '--no-context-files', '--system-prompt', '--', '-e', './explicit.ts'],
    env: { PI_CODING_AGENT_DIR: f.own, PI_N_GLOBAL_PI_AGENT_DIR: f.global, PI_N_ISOLATED_PI_MODELS: '1',
      PI_N_MODE: 'node', PI_N_AGENT_KIND: 'serial', PI_N_EXECUTION_KIND: 'source', PI_N_ACTIVE_RUN_ID: '' },
  });
  const commands = async () => (await client.getCommands()).map(cmd => cmd.name)
    .filter(name => /^(probe-|mcp$|skill:local$)/.test(name)).sort();
  try {
    await client.start();
    assert.deepEqual(await commands(), ['probe-explicit', 'probe-project', 'skill:local']);
    rmSync(extension);
    rmSync(skill);
    writeFileSync(join(project, 'extensions/other.ts'), command('probe-other'));
    writeFileSync(join(project, 'settings.json'), '{}');
    await client.prompt('/reload');
    assert.deepEqual(await commands(), ['mcp', 'probe-explicit', 'probe-other']);
    writeFileSync(join(project, 'settings.json'), JSON.stringify({ extensions: ['-builtin:mcp'] }));
    await client.prompt('/reload');
    assert.deepEqual(await commands(), ['probe-explicit', 'probe-other']);
  } finally {
    await client.stop();
  }
});

test('CLI package changes honor project trust before modifying project settings', { timeout: 40_000 }, t => {
  const f = fixture();
  t.after(f.close);
  mkdirSync(join(f.workspace, '.pi'));
  const path = join(f.workspace, '.pi/settings.json');
  const plugin = join(f.workspace, 'plugin.ts');
  writeFileSync(plugin, 'export default function() {}');
  const legacy = '{"queueMode":"all"}\n';
  writeFileSync(path, legacy);
  const install = (flag: string) => spawnSync(process.execPath,
    [join(root, 'engine/entrypoint.mjs'), 'install', plugin, '--local', flag], {
      cwd: f.workspace, encoding: 'utf8', timeout: 15_000, env: { ...process.env, PI_CODING_AGENT_DIR: f.own,
        PI_N_GLOBAL_PI_AGENT_DIR: f.global, PI_N_ISOLATED_PI_MODELS: '1', PI_OFFLINE: '1' },
    });
  const denied = install('--no-approve');
  assert.equal(denied.status, 1, denied.stderr);
  assert.match(denied.stderr, /Project is not trusted/);
  assert.equal(readFileSync(path, 'utf8'), legacy);
  const rejected = install('--approve');
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /Unsupported Pi settings/);
  assert.equal(readFileSync(path, 'utf8'), legacy);
  writeFileSync(path, '{"steeringMode":"all"}');
  const current = install('--approve');
  assert.equal(current.status, 0, current.stderr);
  const settings = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(settings.steeringMode, 'all');
  assert.equal(settings.packages.length, 1);
});

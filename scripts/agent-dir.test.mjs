import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, readlinkSync, lstatSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { applyDisabledProviders, reuseManagedTools } from '../engine/agent-dir.mjs';
import { prepareModelOverlay, overlayRuntimeOptions } from '../engine/model-config-overlay.mjs';

test('configuring the agent directory creates an empty models.json without copying or linking a host model catalog', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-n-model-isolation-'));
  try {
    mkdirSync(join(root, '.pi/agent'), { recursive: true });
    writeFileSync(join(root, '.pi/agent/models.json'), '{"models":[]}');
    for (const isolated of ['0', '1']) {
      const target = join(root, `agent-${isolated}`);
      const child = spawnSync(process.execPath, ['--input-type=module', '-e',
        "import {configureAgentDir} from './engine/agent-dir.mjs'; configureAgentDir();"], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { ...process.env, HOME: root, PI_CODING_AGENT_DIR: target,
          PI_N_ISOLATED_PI_MODELS: isolated },
        encoding: 'utf8',
      });
      assert.equal(child.status, 0, child.stderr);
      const modelsPath = join(target, 'models.json');
      assert.equal(existsSync(modelsPath), true);
      assert.equal(lstatSync(modelsPath).isSymbolicLink(), false);
      assert.deepEqual(JSON.parse(readFileSync(modelsPath, 'utf8')), { providers: {} });

      // Re-configuring must never overwrite an existing models.json.
      const custom = { providers: { local: { models: [{ id: 'custom-model' }] } } };
      writeFileSync(modelsPath, JSON.stringify(custom));
      const rerun = spawnSync(process.execPath, ['--input-type=module', '-e',
        "import {configureAgentDir} from './engine/agent-dir.mjs'; configureAgentDir();"], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { ...process.env, HOME: root, PI_CODING_AGENT_DIR: target,
          PI_N_ISOLATED_PI_MODELS: isolated },
        encoding: 'utf8',
      });
      assert.equal(rerun.status, 0, rerun.stderr);
      assert.deepEqual(JSON.parse(readFileSync(modelsPath, 'utf8')), custom);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// The process contract exercises Pi's real models.json parser. This suite
// isolates the overlay's precedence, filesystem and snapshot behavior.
function loadProviders(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')).providers; }
  catch { return undefined; }
}

test('model overlay refreshes Pi models, preserves dedicated entries and backs up the original', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-n-model-overlay-'));
  const saved = process.env.PI_N_ISOLATED_PI_MODELS;
  delete process.env.PI_N_ISOLATED_PI_MODELS;
  try {
    const source = join(root, 'pi-models.json');
    const agent = join(root, 'agent');
    mkdirSync(agent);
    const target = join(agent, 'models.json');
    const dedicated = { providers: { shared: { api: 'openai-completions', apiKey: 'dedicated-key', models: [
      { id: 'same', name: 'old' }, { id: 'dedicated' }
    ] }, private: { models: [{ id: 'private' }] } } };
    writeFileSync(target, JSON.stringify(dedicated));
    const upstream = { providers: { shared: { baseUrl: 'https://example.test', models: [
      { id: 'same', name: 'new' }, { id: 'added' }
    ] } } };
    writeFileSync(source, JSON.stringify(upstream));
    for (const changed of [target, source]) {
      const original = readFileSync(changed, 'utf8');
      const selected = await prepareModelOverlay(agent, path => {
        const providers = loadProviders(path);
        if (path === changed) writeFileSync(changed, original + ' ');
        return providers;
      }, { source });
      assert.equal(selected, changed, 'a concurrent edit keeps the original file in charge of diagnostics');
      assert.equal(existsSync(join(agent, 'models.json.pi-n-backup')), false);
      writeFileSync(changed, original);
    }
    const firstPath = await prepareModelOverlay(agent, loadProviders, { source });
    const first = JSON.parse(readFileSync(firstPath, 'utf8'));
    assert.equal(await prepareModelOverlay(agent, loadProviders, { source }), firstPath, 'unchanged refresh reuses its private snapshot');
    assert.equal(first.providers.shared.apiKey, 'dedicated-key');
    assert.deepEqual(first.providers.shared.models, [{ id: 'dedicated' }, { id: 'same', name: 'new' }, { id: 'added' }]);
    assert.deepEqual(first.providers.private, dedicated.providers.private);
    assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), dedicated);
    assert.deepEqual(JSON.parse(readFileSync(join(agent, 'models.json.pi-n-backup'), 'utf8')), dedicated);
    assert.equal(await prepareModelOverlay(agent, loadProviders, { source: target }), undefined, 'same file must not overlay itself');
    assert.equal(await prepareModelOverlay(agent, loadProviders, { source: join(root, 'missing') }), undefined);
    assert.equal(await prepareModelOverlay(agent, path => path === target ? undefined : loadProviders(path), { source }), target,
      'schema failure must select the original bad file for Pi diagnostics');
    const empty = join(root, 'empty-agent');
    mkdirSync(empty);
    assert.equal(await prepareModelOverlay(empty, loadProviders, { source }), source, 'source alone is loaded directly');
    writeFileSync(join(empty, 'models.json'), '{\n  "providers": {}\n}\n');
    assert.equal(await prepareModelOverlay(empty, loadProviders, { source }), source, 'default empty target does not trigger merge or backup');
    const edited = await prepareModelOverlay(empty, path => {
      const providers = loadProviders(path);
      writeFileSync(path, JSON.stringify(dedicated));
      return providers;
    }, { source });
    assert.equal(edited, join(empty, 'models.json'), 'an edit while loading the empty default must remain visible');
    assert.equal(existsSync(join(empty, 'models.json.pi-n-backup')), false);
    assert.deepEqual(await overlayRuntimeOptions({ modelsPath: join(root, 'explicit.json') }, agent, loadProviders),
      { modelsPath: join(root, 'explicit.json') }, 'explicit model paths must not be replaced');
    upstream.providers.shared.models[0].name = 'refreshed';
    writeFileSync(source, JSON.stringify(upstream));
    const refreshed = JSON.parse(readFileSync(await prepareModelOverlay(agent, loadProviders, { source }), 'utf8'));
    assert.equal(refreshed.providers.shared.models.find(m => m.id === 'same').name, 'refreshed');
    // In Pi 1.11 a provider can use one ID for several model types.
    const image = { type: 'image', id: 'same', api: 'openrouter-images' };
    const classifier = { type: 'classifier', id: 'same', api: 'cloudflare-workers-ai-system-one', contextWindow: 8192 };
    dedicated.providers.shared.models.push(image, classifier);
    writeFileSync(target, JSON.stringify(dedicated));
    upstream.providers.shared.models = [{ type: 'chat', id: 'same', name: 'new' }, { ...image, name: 'preferred' }];
    writeFileSync(source, JSON.stringify(upstream));
    const typed = JSON.parse(readFileSync(await prepareModelOverlay(agent, loadProviders, { source }), 'utf8'));
    assert.deepEqual(typed.providers.shared.models, [{ id: 'dedicated' }, classifier, ...upstream.providers.shared.models]);
    process.env.PI_N_ISOLATED_PI_MODELS = '1';
    assert.equal(await prepareModelOverlay(agent, loadProviders, { source }), undefined);
    assert.deepEqual(await overlayRuntimeOptions({ modelsPath: null }, agent, loadProviders), { modelsPath: null });
    delete process.env.PI_N_ISOLATED_PI_MODELS;
    writeFileSync(source, '{bad');
    assert.equal(await prepareModelOverlay(agent, loadProviders, { source }), source, 'Pi receives the malformed file and reports its own warning');
    assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), dedicated);
  } finally {
    if (saved === undefined) delete process.env.PI_N_ISOLATED_PI_MODELS;
    else process.env.PI_N_ISOLATED_PI_MODELS = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test('reuses executable managed tools without replacing local tools or importing other files', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-n-managed-tools-'));
  try {
    const upstream = join(root, 'upstream');
    const target = join(root, 'target');
    mkdirSync(join(upstream, 'bin'), { recursive: true });
    const suffix = process.platform === 'win32' ? '.exe' : '';
    const rg = `rg${suffix}`;
    const fd = `fd${suffix}`;
    writeFileSync(join(upstream, 'bin', rg), '#!/bin/sh\necho rg-fixture\n');
    chmodSync(join(upstream, 'bin', rg), 0o755);
    writeFileSync(join(upstream, 'bin', fd), 'not executable');
    writeFileSync(join(upstream, 'bin', 'other'), 'not a managed tool');
    reuseManagedTools(target, upstream);
    if (process.platform === 'win32') {
      assert.deepEqual(readFileSync(join(target, 'bin', rg)), readFileSync(join(upstream, 'bin', rg)));
    } else {
      assert.equal(readlinkSync(join(target, 'bin', rg)), join(upstream, 'bin', rg));
    }
    assert.equal(existsSync(join(target, 'bin', 'other')), false);
    if (process.platform !== 'win32') assert.equal(existsSync(join(target, 'bin', fd)), false);
    rmSync(join(target, 'bin', rg));
    writeFileSync(join(target, 'bin', rg), 'local tool');
    reuseManagedTools(target, upstream);
    assert.equal(readFileSync(join(target, 'bin', rg), 'utf8'), 'local tool');
    reuseManagedTools(join(root, 'empty-target'), join(root, 'missing'));
    assert.equal(existsSync(join(root, 'empty-target', 'bin')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('applyDisabledProviders ignores inherited prototype property names and handles UTF-8 BOM', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-n-disabled-proto-'));
  try {
    writeFileSync(join(root, 'disabled-providers.json'), `\uFEFF${JSON.stringify(['toString', 'constructor', 'openai'])}`);
    const env = { PI_CODING_AGENT_DIR: root, OPENAI_API_KEY: 'secret', ANTHROPIC_API_KEY: 'keep' };
    applyDisabledProviders(env);
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.ANTHROPIC_API_KEY, 'keep');
    assert.equal(env.PYTHONDONTWRITEBYTECODE, '1');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('model overlay handles symlinked default modelsPath and recovers from removed temp directories', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-n-overlay-resilience-'));
  const saved = process.env.PI_N_ISOLATED_PI_MODELS;
  const savedUpstream = process.env.PI_N_UPSTREAM_PI_MODELS;
  delete process.env.PI_N_ISOLATED_PI_MODELS;
  try {
    const source = join(root, 'pi-models.json');
    const agent = join(root, 'agent');
    const agentLink = join(root, 'agent-link');
    mkdirSync(agent);
    writeFileSync(join(agent, 'models.json'), JSON.stringify({
      providers: { custom: { models: [{ id: 'local' }] } },
    }));
    writeFileSync(source, JSON.stringify({
      providers: { upstream: { models: [{ id: 'remote' }] } },
    }));
    process.env.PI_N_UPSTREAM_PI_MODELS = source;
    const { symlinkSync } = await import('node:fs');
    symlinkSync(agent, agentLink, process.platform === 'win32' ? 'junction' : 'dir');
    const overlaid = await overlayRuntimeOptions({ modelsPath: join(agentLink, 'models.json') }, agent, loadProviders);
    assert.notEqual(overlaid.modelsPath, join(agentLink, 'models.json'), 'symlinked default path still receives overlay');
    const mergedDir = join(overlaid.modelsPath, '..');
    rmSync(mergedDir, { recursive: true, force: true });
    const recreated = await prepareModelOverlay(agent, loadProviders, { source });
    assert.equal(existsSync(recreated), true, 'removed temp overlay directory is recreated cleanly');
  } finally {
    if (saved === undefined) delete process.env.PI_N_ISOLATED_PI_MODELS;
    else process.env.PI_N_ISOLATED_PI_MODELS = saved;
    if (savedUpstream === undefined) delete process.env.PI_N_UPSTREAM_PI_MODELS;
    else process.env.PI_N_UPSTREAM_PI_MODELS = savedUpstream;
    rmSync(root, { recursive: true, force: true });
  }
});

test('model overlay merges inherited prototype property names safely', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-n-overlay-proto-'));
  const saved = process.env.PI_N_ISOLATED_PI_MODELS;
  delete process.env.PI_N_ISOLATED_PI_MODELS;
  try {
    const source = join(root, 'pi-models.json');
    const agent = join(root, 'agent');
    mkdirSync(agent);
    writeFileSync(join(agent, 'models.json'), JSON.stringify({
      providers: { custom: { models: [{ id: 'local' }] } },
    }));
    writeFileSync(source, JSON.stringify({
      providers: {
        toString: { models: [{ id: 'upstream-toString' }] },
        constructor: { models: [{ id: 'upstream-constructor' }] },
      },
    }));
    const mergedPath = await prepareModelOverlay(agent, loadProviders, { source });
    const merged = JSON.parse(readFileSync(mergedPath, 'utf8'));
    assert.deepEqual(merged.providers.toString, { models: [{ id: 'upstream-toString' }] });
    assert.deepEqual(merged.providers.constructor, { models: [{ id: 'upstream-constructor' }] });
    assert.deepEqual(merged.providers.custom, { models: [{ id: 'local' }] });
  } finally {
    if (saved === undefined) delete process.env.PI_N_ISOLATED_PI_MODELS;
    else process.env.PI_N_ISOLATED_PI_MODELS = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promptCachePolicy, readModelVisibility, saveModelVisibility } from '../engine/model-visibility.mjs';
import { ProviderAuthAdapter } from '../engine/provider-auth-adapter.mjs';

const temporary = fn => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-n-model-visibility-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('global model visibility persists, merges deltas and restores missing model IDs without rewriting other settings', () => temporary(dir => {
  writeFileSync(join(dir, 'settings.json'), '{"defaultModel":"keep"}');
  assert.deepEqual(readModelVisibility(dir), { hiddenModels: [] });
  saveModelVisibility([{ model: 'a/model', hidden: true }], false, dir);
  saveModelVisibility([{ model: 'b/model', hidden: true }], false, dir);
  assert.deepEqual(readModelVisibility(dir), { hiddenModels: ['a/model', 'b/model'] });
  saveModelVisibility([{ model: 'a/model', hidden: false }], false, dir);
  assert.deepEqual(readModelVisibility(dir), { hiddenModels: ['b/model'] });
  saveModelVisibility([], true, dir);
  assert.deepEqual(readModelVisibility(dir), { hiddenModels: [] });
  assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), '{"defaultModel":"keep"}');
  assert.ok(readdirSync(dir).every(name => !name.endsWith('.tmp')));
}));

test('cache-key overrides are per physical model, preserve compat and can return to Pi defaults', () => temporary(dir => {
  const model = { provider: 'a/b', id: 'c', api: 'openai-completions', compat: { supportsStore: false } };
  const change = { provider: 'a/b', id: 'c', mode: 'enabled' };
  assert.equal(promptCachePolicy(dir)(model), model);
  saveModelVisibility([], false, dir, [change]);
  saveModelVisibility([{ model: 'unrelated/id', hidden: true }], false, dir);
  const policy = promptCachePolicy(dir);
  assert.deepEqual(policy(model).compat, { supportsStore: false, promptCacheKeyMode: 'enabled' });
  assert.equal(model.compat.promptCacheKeyMode, undefined);
  assert.equal(policy({ ...model, provider: 'a', id: 'b/c' }).compat, model.compat);
  assert.equal(policy({ ...model, api: 'anthropic-messages' }).compat, model.compat);
  assert.throws(() => saveModelVisibility([], false, dir, [{ ...change, mode: 'invalid' }]));
  assert.deepEqual(readModelVisibility(dir).promptCacheKeys, [change]);
  saveModelVisibility([], true, dir, [{ ...change, mode: 'disabled' }]);
  assert.equal(policy({ ...model, api: 'openai-responses' }).compat.promptCacheKeyMode, 'disabled');
  saveModelVisibility([], false, dir, [{ ...change, mode: 'auto' }]);
  assert.equal(policy(model), model);
}));

test('a broken picker file does not stop inference or discard the last valid cache policy', () => temporary(dir => {
  const file = join(dir, 'model-visibility.json');
  const model = { provider: 'a', id: 'b', api: 'openai-responses' };
  const policy = promptCachePolicy(dir);
  writeFileSync(file, '{bad');
  assert.equal(policy(model), model);
  writeFileSync(file, JSON.stringify({ hiddenModels: [], promptCacheKeys: [{ ...model, mode: 'disabled' }] }));
  assert.equal(policy(model).compat.promptCacheKeyMode, 'disabled');
  writeFileSync(file, 'invalid again');
  assert.equal(policy(model).compat.promptCacheKeyMode, 'disabled');
  assert.throws(() => readModelVisibility(dir));
  assert.equal(readFileSync(file, 'utf8'), 'invalid again');
  rmSync(file);
  assert.equal(policy(model), model);
}));

test('invalid visibility updates and corrupt files fail without erasing saved choices', () => temporary(dir => {
  saveModelVisibility([{ model: 'a/model', hidden: true }], false, dir);
  const before = readFileSync(join(dir, 'model-visibility.json'), 'utf8');
  for (const changes of [null, {}, [{ model: 'missing-provider', hidden: true }], [{ model: 'a/model', hidden: 'yes' }]]) {
    assert.throws(() => saveModelVisibility(changes, false, dir));
    assert.equal(readFileSync(join(dir, 'model-visibility.json'), 'utf8'), before);
  }
  writeFileSync(join(dir, 'model-visibility.json'), 'broken');
  assert.throws(() => readModelVisibility(dir));
  assert.throws(() => saveModelVisibility([{ model: 'b/model', hidden: true }], false, dir));
  assert.equal(readFileSync(join(dir, 'model-visibility.json'), 'utf8'), 'broken');
  writeFileSync(join(dir, 'model-visibility.json'), 'null');
  assert.throws(() => readModelVisibility(dir), /Invalid model visibility settings/);
  writeFileSync(join(dir, 'model-visibility.json'), `\uFEFF${JSON.stringify({ hiddenModels: ['a/bom'] })}`);
  assert.deepEqual(readModelVisibility(dir), { hiddenModels: ['a/bom'] });
}));

test('provider operations retire their own runtimes and shutdown drains cancelled login writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-n-runtime-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const writing = Promise.withResolvers();
  const flushed = Promise.withResolvers();
  const started = Promise.withResolvers();
  const disposed = [];
  let created = 0;
  const adapter = new ProviderAuthAdapter(async () => {
    const id = ++created;
    return {
      getProviders: () => [{ id: 'fixture', name: 'Local', auth: { oauth: { login() {} } } }],
      getAvailableSnapshot: () => [], getModels: () => [], getError: () => null,
      checkAuth: async () => undefined,
      async login(_provider, _method, { signal }) {
        started.resolve();
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      },
      async dispose() {
        disposed.push(id);
        if (id === 3) { writing.resolve(); await flushed.promise; }
      },
    };
  });
  try {
    await adapter.catalog();
    await assert.rejects(adapter.logout('missing'), /Unknown provider/);
    assert.deepEqual(disposed, [1, 2]);
    await adapter.start('fixture', 'oauth');
    await started.promise;
    let done = false;
    const closing = adapter.close().then(() => { done = true; });
    await writing.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(done, false);
    flushed.resolve();
    await closing;
    assert.deepEqual(disposed, [1, 2, 3]);
    await assert.rejects(adapter.catalog(), { name: 'AbortError' });
    assert.equal(created, 3);
  } finally {
    flushed.resolve();
    await adapter.close();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('provider catalog projects hidden models without changing credential availability, across adapter restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-n-scope-adapter-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const models = [{ provider: 'a', id: 'one', name: 'One', contextWindow: 1000 }, { provider: 'a', id: 'two', name: 'Two', contextWindow: 1000 }];
  const create = () => new ProviderAuthAdapter(async () => ({ getModels: () => models, getAvailableSnapshot: () => models,
    getProviders: () => [], getError: () => null, dispose: async () => {} }), { getThinkingCapabilities: () => ({ thinkingLevels: ['off'] }) });
  const first = create();
  try {
    await first.dispatch({ version: 1, operation: 'set_model_visibility', changes: [{ model: 'a/one', hidden: true }] });
    const second = create();
    const catalog = await second.catalog();
    assert.deepEqual(catalog.hiddenModels, ['a/one']);
    assert.equal(catalog.models[0].available, true);
    assert.equal(catalog.models[0].hidden, true);
    assert.equal(catalog.models[1].hidden, false);
    assert.deepEqual(await second.dispatch({ version: 1, operation: 'model_visibility' }), { hiddenModels: ['a/one'] });
    await assert.rejects(() => second.dispatch(null), /Unsupported Provider\/Auth Adapter protocol version/);
    second.close();
  } finally {
    first.close();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

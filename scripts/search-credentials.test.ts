import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCodemodeExtension } from '../engine/pi-compat.ts';
import { loadBundledWebSearch } from '../engine/web-search.ts';
import { webSearchSettings } from '../engine/web-search-settings.ts';
import { publicConsentInDir, withPiNSearchPreferences } from '../engine/search-credentials.mjs';

async function fixture(run: (paths: { own: string; global: string; key: (directory: string, value: string) => void; execute: () => Promise<any>; sent: string[] }) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), 'pi-n-search-credentials-'));
  const own = join(directory, 'own');
  const global = join(directory, 'global');
  mkdirSync(own); mkdirSync(global);
  const changes: Record<string, string | undefined> = {
    PI_CODING_AGENT_DIR: own, PI_N_GLOBAL_PI_AGENT_DIR: global,
    PI_BETTER_WEB_SEARCH_AUTH: undefined, PI_N_ISOLATED_PI_SEARCH: undefined,
    PI_BETTER_WEB_SEARCH_MAX_CHARS: '96000',
    PI_BETTER_WEB_SEARCH_SETTINGS: join(own, 'settings.json'), PI_BETTER_WEB_SEARCH_CACHE: join(own, 'cache.json'),
    EXA_API_KEY: 'fake-environment-key', PARALLEL_API_KEY: undefined, OCTEN_API_KEY: undefined,
    DEEPSEEK_API_KEY: undefined, PERPLEXITY_API_KEY: undefined, KEENABLE_API_KEY: undefined,
  };
  const before = Object.fromEntries(Object.keys(changes).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(changes)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  writeFileSync(join(own, 'settings.json'), JSON.stringify({ version: 1, apis: { exa: true, deepseek: false, keenable: false, parallel: false, perplexity: false } }));
  const key = (target: string, value: string) => writeFileSync(join(target, 'better-web-search-auth.json'), JSON.stringify({ version: 1, keys: { exa: value } }));
  key(global, 'fake-inherited-key');
  const fetch = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    assert.equal(String(url), 'https://api.exa.ai/search');
    sent.push(new Headers(init?.headers).get('x-api-key')!);
    return new Response(JSON.stringify({ results: [{ id: 'example', title: 'Example', url: 'https://example.com', highlights: ['Result'] }] }), { status: 200 });
  }) as typeof globalThis.fetch;
  try {
    const tools = new Map();
    const hooks = new Map();
    let active: string[] = [];
    await (await loadBundledWebSearch())({
      registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand() {},
      on: (event: string, handler: any) => hooks.set(event, handler),
      getActiveTools: () => active, setActiveTools: (next: string[]) => { active = next; },
    } as any);
    const ctx = { model: undefined, modelRegistry: { getAvailable: () => [], getProvider: () => undefined, getAll: () => [], hasConfiguredAuth: () => false } };
    const execute = async () => {
      await hooks.get('session_start')({}, ctx);
      assert.ok(active.includes('web_search'));
      assert.ok(tools.get('web_search').outputSchema?.properties.search);
      return tools.get('web_search').execute('isolated-search', { query: 'official documentation', objective: 'Find official sources' }, undefined, undefined, ctx);
    };
    await run({ own, global, key, execute, sent });
  } finally {
    globalThis.fetch = fetch;
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(directory, { recursive: true, force: true });
  }
}

test('bundled search inherits global Pi API keys, observes rotation and leaves source bytes unchanged', () => fixture(async ({ own, global, key, execute, sent }) => {
  const source = join(global, 'better-web-search-auth.json');
  const original = readFileSync(source, 'utf8');
  const result = await execute();
  assert.notEqual(result.isError, true);
  assert.equal(result.structuredContent.search.results[0].url, 'https://example.com');
  const preview = JSON.parse(result.content[0].text);
  assert.ok(!('search_status' in preview));
  assert.deepEqual(result.structuredContent, { ...preview, search_status: 'success' });
  assert.equal(sent.at(-1), 'fake-inherited-key', 'saved Pi keys precede environment fallback');
  assert.equal(readFileSync(source, 'utf8'), original);
  key(global, 'fake-rotated-key');
  assert.notEqual((await execute()).isError, true);
  assert.equal(sent.at(-1), 'fake-rotated-key');
  key(own, 'fake-pi-n-key');
  assert.notEqual((await execute()).isError, true);
  assert.equal(sent.at(-1), 'fake-pi-n-key', 'Pi^n-saved keys override inherited keys');
  assert.equal(JSON.parse(readFileSync(source, 'utf8')).keys.exa, 'fake-rotated-key');
  assert.equal(process.env.EXA_API_KEY, 'fake-environment-key', 'inherited keys never enter process environment values');
}));

test('Code Mode reads bundled search results and distinguishes partial from complete failures', () => fixture(async () => {
  const { createHarness, getMessageText, getToolResult } = await import('../pi/packages/coding-agent/test/suite/harness.ts');
  const { fauxAssistantMessage, fauxToolCall } = await import('../pi/packages/ai/src/index.ts');
  process.env.PI_BETTER_WEB_SEARCH_MAX_CHARS = '1024';
  globalThis.fetch = async (url, init) => {
    if (String(url) === 'https://api.exa.ai/contents') {
      return Response.json({ results: [{ id: 'page', url: 'https://example.com/', text: 'page' }] });
    }
    assert.equal(String(url), 'https://api.exa.ai/search');
    const { query } = JSON.parse(String(init?.body));
    if (query === 'invalid') return Response.json({ error: 'invalid input' }, { status: 400 });
    // A successful provider response may contain its own error field.
    return Response.json({ error: { source: 'provider' }, results: [{ id: 'example', url: 'https://example.com/', score: 0.9, highlights: ['x'.repeat(2000)] }] });
  };
  const harness = await createHarness({
    extensionFactories: [createCodemodeExtension(), await loadBundledWebSearch()],
    initialActiveToolNames: ['codemode'],
  });
  try {
    await harness.session.bindExtensions({});
    const code = `
      const urls = ['https://example.com/'];
      const objective = 'Find examples';
      const hit = await tools.web_search({query: 'long', objective});
      const page = await tools.web_search({urls});
      const partial = await tools.web_search({query: 'invalid', objective, urls});
      let rejected = false;
      try { await tools.web_search({query: 'invalid', objective}); } catch { rejected = true; }
      return {
        status: hit.search_status, source: hit.search.error.source, score: hit.search.results[0].score,
        truncated: hit.truncated, hasStatus: 'search_status' in page, page: page.fetched[0].data.text,
        partial: partial.search_status, retained: partial.fetched[0].data.text, rejected,
      };
    `;
    harness.setResponses([
      fauxAssistantMessage([fauxToolCall('codemode', { code })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('done'),
    ]);
    await harness.session.prompt('Check the search result');
    const result = getToolResult(harness, 'codemode');
    assert.equal(result.isError, false, getMessageText(result));
    const output = getMessageText(result).split('Output:').at(-1)!;
    assert.deepEqual(JSON.parse(output), {
      status: 'success', source: 'provider', score: 0.9, truncated: true,
      hasStatus: false, page: 'page', partial: 'failed', retained: 'page', rejected: true,
    });
  } finally { harness.cleanup(); }
}));

test('Settings changes affect runtime routing, expose only key sources and honor and clear exclusive pins', () => fixture(async ({ own, global, execute, sent }) => {
  const configure = (change?: Record<string, unknown>) => webSearchSettings(own, change);
  const row = (settings: Awaited<ReturnType<typeof configure>>, id: string) => settings.providers.find(p => p.id === id)!;
  assert.equal(row(await configure(), 'exa').source, 'global');
  let settings = await configure({ action: 'save_key', provider: 'exa', value: 'fake-ui-key' });
  assert.equal(row(settings, 'exa').source, 'local');
  assert.doesNotMatch(JSON.stringify(settings), /fake-/);
  await execute();
  assert.equal(sent.at(-1), 'fake-ui-key');
  settings = await configure({ action: 'remove_key', provider: 'exa' });
  assert.equal(row(settings, 'exa').source, 'global');
  rmSync(join(global, 'better-web-search-auth.json'));
  assert.equal(row(await configure(), 'exa').source, 'environment');

  settings = await configure({ action: 'public', value: true });
  assert.ok(settings.publicAllowed);
  assert.equal(row(settings, 'keenable').available, false);
  delete process.env.EXA_API_KEY;
  settings = await configure();
  assert.ok(row(settings, 'keenable').public);
  settings = await configure({ action: 'preferred_provider', value: 'keenable' });
  assert.equal(settings.search, 'keenable');
  assert.equal(settings.fetch, 'keenable');
  settings = await configure({ action: 'save_key', provider: 'perplexity', value: 'fake-perplexity' });
  assert.ok(row(settings, 'perplexity').available, 'saving a key re-enables a previously disabled API');
  await assert.rejects(configure({ action: 'preferred_provider', value: 'exa' }), /unavailable/);
  settings = await configure({ action: 'preferred_provider', value: 'perplexity' });
  assert.equal(settings.search, 'perplexity');
  assert.equal(settings.fetch, 'perplexity');
  await configure({ action: 'save_key', provider: 'octen', value: 'fake-octen' });
  settings = await configure({ action: 'save_key', provider: 'parallel', value: 'fake-parallel' });
  assert.equal(settings.locked, 'perplexity', 'a pin overrides Octen priority');
  assert.equal(settings.blocked, false);
  settings = await configure({ action: 'remove_key', provider: 'perplexity' });
  assert.equal(settings.locked, 'perplexity');
  assert.equal(settings.blocked, true, 'an unavailable pin must not fall back');
  settings = await configure({ action: 'preferred_provider', value: null });
  assert.equal(settings.search, null);
  assert.equal(settings.fetch, null);
  assert.equal(settings.blocked, false);
  assert.equal(settings.locked, 'octen');
  settings = await configure({ action: 'save_key', provider: 'deepseek', value: 'fake-deepseek' });
  assert.equal(row(settings, 'deepseek').selectable, false);
  await assert.rejects(configure({ action: 'preferred_provider', value: 'deepseek' }), /unavailable/);
  assert.equal((await configure({ action: 'remove_key', provider: 'octen' })).locked, 'parallel');

  // A CLI disable overrides the old public opt-in. Saving a private key
  // re-enables keyed access without reviving anonymous access after removal.
  const path = join(own, 'settings.json');
  const previous = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...previous, apis: { ...previous.apis, keenable: false } }));
  await configure({ action: 'save_key', provider: 'keenable', value: 'fake-private-keenable' });
  assert.ok(row(await configure(), 'keenable').available);
  settings = await configure({ action: 'remove_key', provider: 'keenable' });
  assert.equal(settings.publicAllowed, false);
  assert.equal(row(settings, 'keenable').available, false);
}));

test('explicit search credential paths and isolation opt out of inheritance; corrupt upstream data falls back safely', () => fixture(async ({ own, global, key, execute, sent }) => {
  process.env.PI_N_ISOLATED_PI_SEARCH = '1';
  await execute();
  assert.equal(sent.at(-1), 'fake-environment-key');
  delete process.env.PI_N_ISOLATED_PI_SEARCH;
  key(own, 'fake-explicit-key');
  process.env.PI_BETTER_WEB_SEARCH_AUTH = join(own, 'better-web-search-auth.json');
  await execute();
  assert.equal(sent.at(-1), 'fake-explicit-key');
  writeFileSync(process.env.PI_BETTER_WEB_SEARCH_AUTH, '{"version":1,"keys":{}}');
  await execute();
  assert.equal(sent.at(-1), 'fake-environment-key', 'an explicit path never borrows another directory');
  delete process.env.PI_BETTER_WEB_SEARCH_AUTH;
  writeFileSync(join(global, 'better-web-search-auth.json'), '{broken');
  await execute();
  assert.equal(sent.at(-1), 'fake-environment-key');
  assert.equal(readFileSync(join(global, 'better-web-search-auth.json'), 'utf8'), '{broken');
}));

test('bundled Parallel inherits keys, switches schema, locks routing and switches to Exa only after clearing a disabled pin', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-n-parallel-search-'));
  const own = join(directory, 'own');
  const global = join(directory, 'global');
  mkdirSync(own); mkdirSync(global);
  const changes: Record<string, string | undefined> = {
    PI_CODING_AGENT_DIR: own, PI_N_GLOBAL_PI_AGENT_DIR: global,
    PI_BETTER_WEB_SEARCH_AUTH: undefined, PI_N_ISOLATED_PI_SEARCH: undefined,
    PI_BETTER_WEB_SEARCH_SETTINGS: join(own, 'settings.json'), PI_BETTER_WEB_SEARCH_CACHE: join(own, 'cache.json'),
    PARALLEL_API_KEY: 'fake-environment-parallel-key', EXA_API_KEY: 'fake-exa-key', OCTEN_API_KEY: undefined,
    KEENABLE_API_KEY: undefined, PERPLEXITY_API_KEY: undefined, DEEPSEEK_API_KEY: undefined,
  };
  const before = Object.fromEntries(Object.keys(changes).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(changes)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  const source = join(global, 'better-web-search-auth.json');
  const original = JSON.stringify({ version: 1, keys: { parallel: 'fake-inherited-parallel-key' } });
  writeFileSync(source, original);
  const settings = (parallel: boolean) => writeFileSync(changes.PI_BETTER_WEB_SEARCH_SETTINGS!, JSON.stringify({
    version: 1, fetch: 'parallel', apis: { parallel, keenable: false, perplexity: false, deepseek: false },
  }));
  settings(true);
  const fetch = globalThis.fetch;
  const requests: Array<{ url: string; key: string | null; body: any }> = [];
  let fail = false;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const target = String(url);
    requests.push({ url: target, key: new Headers(init.headers).get('x-api-key'), body: JSON.parse(String(init.body)) });
    if (fail) return new Response(JSON.stringify({ error: 'invalid request' }), { status: 400 });
    return new Response(JSON.stringify({ results: [{ id: 'example', url: 'https://example.com', title: 'Example', excerpts: ['Result'] }] }));
  }) as typeof globalThis.fetch;
  try {
    const tools = new Map();
    const hooks = new Map();
    let active: string[] = [];
    await (await loadBundledWebSearch())({
      registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand() {},
      on: (event: string, handler: any) => hooks.set(event, handler),
      getActiveTools: () => active, setActiveTools: (next: string[]) => { active = next; },
    } as any);
    const ctx = { model: undefined, modelRegistry: { getAvailable: () => [], getProvider: () => undefined, getAll: () => [], hasConfiguredAuth: () => false } };
    await hooks.get('session_start')({}, ctx);
    assert.ok(active.includes('web_search'));
    assert.deepEqual(Object.keys(tools.get('web_search').parameters.properties).sort(), ['objective', 'search_queries', 'urls']);
    const execute = (params: object) => tools.get('web_search').execute('parallel-search', params, undefined, undefined, ctx);
    assert.equal((await execute({ query: 'legacy query' })).isError, true);
    assert.equal(requests.length, 0, 'reject stale arguments before HTTP');

    const search = { objective: 'Find official documentation', search_queries: ['official API documentation'] };
    assert.notEqual((await execute(search)).isError, true);
    assert.deepEqual(requests.at(-1), {
      url: 'https://api.parallel.ai/v1/search', key: 'fake-inherited-parallel-key', body: { mode: 'advanced', ...search },
    });
    const extract = { urls: ['https://example.com'], objective: 'Find API details' };
    assert.notEqual((await execute(extract)).isError, true);
    assert.deepEqual(requests.at(-1), {
      url: 'https://api.parallel.ai/v1/extract', key: 'fake-inherited-parallel-key', body: extract,
    });
    fail = true;
    const start = requests.length;
    assert.equal((await execute(search)).isError, true);
    assert.deepEqual(requests.slice(start).map(request => request.url), ['https://api.parallel.ai/v1/search'], 'Parallel failures never fall back to Exa');
    fail = false;

    const count = requests.length;
    writeFileSync(changes.PI_BETTER_WEB_SEARCH_SETTINGS!, JSON.stringify({
      version: 1, search: 'parallel', fetch: 'exa',
    }));
    assert.equal((await webSearchSettings(own)).blocked, true);
    assert.equal((await execute(search)).isError, true);
    assert.equal(requests.length, count, 'conflicting pins block HTTP even with both keys available');

    settings(false);
    assert.equal((await execute(search)).isError, true);
    assert.equal(requests.length, count, 'an unavailable fetch pin also blocks search');
    await webSearchSettings(own, { action: 'preferred_provider', value: null });
    await hooks.get('before_agent_start')({}, ctx);
    assert.ok(tools.get('web_search').parameters.properties.query);
    assert.equal(tools.get('web_search').parameters.properties.search_queries, undefined);
    assert.equal((await execute({ query: 'docs' })).isError, true);
    assert.equal(requests.length, count, 'Exa requires an objective before HTTP');
    assert.notEqual((await execute({ query: 'docs', objective: 'Find examples' })).isError, true);
    assert.equal(requests.at(-1)?.url, 'https://api.exa.ai/search');
    assert.equal(readFileSync(source, 'utf8'), original);
    assert.equal(process.env.PARALLEL_API_KEY, 'fake-environment-parallel-key');
  } finally {
    globalThis.fetch = fetch;
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Pi^n defaults to Keenable public until disabled and prefers configured dedicated search keys', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-n-keenable-public-'));
  const own = join(directory, 'own');
  const global = join(directory, 'global');
  mkdirSync(own); mkdirSync(global);
  const envKeys = [
    'PI_CODING_AGENT_DIR', 'PI_N_GLOBAL_PI_AGENT_DIR',
    'PI_BETTER_WEB_SEARCH_AUTH', 'PI_N_ISOLATED_PI_SEARCH',
    'PI_BETTER_WEB_SEARCH_SETTINGS', 'PI_BETTER_WEB_SEARCH_CACHE',
    'KEENABLE_API_KEY', 'EXA_API_KEY', 'PARALLEL_API_KEY', 'OCTEN_API_KEY', 'PERPLEXITY_API_KEY', 'DEEPSEEK_API_KEY',
  ];
  const before = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  for (const key of envKeys) delete process.env[key];
  Object.assign(process.env, {
    PI_CODING_AGENT_DIR: own,
    PI_N_GLOBAL_PI_AGENT_DIR: global,
    PI_BETTER_WEB_SEARCH_SETTINGS: join(own, 'better-web-search-settings.json'),
    PI_BETTER_WEB_SEARCH_CACHE: join(own, 'better-web-search-cache.json'),
  });
  const fetch = globalThis.fetch;
  const requests: Array<{ url: string; apiKey: string | null; auth: string | null }> = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const target = String(url);
    const headers = new Headers(init?.headers);
    requests.push({ url: target, apiKey: headers.get('x-api-key'), auth: headers.get('authorization') });
    const payload = target.startsWith('https://api.octen.ai/')
      ? { data: { results: [{ title: 'Result', url: 'https://example.com', highlight: 'Result' }] } }
      : { results: [{ id: 'result', title: 'Result', url: 'https://example.com' }] };
    return new Response(JSON.stringify(payload), { status: 200 });
  }) as typeof globalThis.fetch;
  try {
    const tools = new Map();
    const hooks = new Map();
    const commands = new Map();
    let active: string[] = [];
    await (await loadBundledWebSearch())({
      registerTool: (tool: any) => tools.set(tool.name, tool),
      registerCommand: (name: string, command: any) => commands.set(name, command),
      on: (event: string, handler: any) => hooks.set(event, handler),
      getActiveTools: () => active, setActiveTools: (next: string[]) => { active = next; },
    } as any);
    const ctx = { model: undefined, modelRegistry: { getAvailable: () => [], getProvider: () => undefined, getAll: () => [], hasConfiguredAuth: () => false } };
    const run = async (objective?: string) => {
      await hooks.get('session_start')({}, ctx);
      assert.ok(active.includes('web_search'));
      return tools.get('web_search').execute('search-call', { query: 'pi-n test', ...(objective && { objective }) }, undefined, undefined, ctx);
    };

    // 1. The default applies without writing an explicit choice to either settings file.
    const initial = await webSearchSettings(own);
    assert.equal(initial.publicAllowed, true);
    assert.equal(initial.providers.find(p => p.id === 'keenable')?.public, true);
    assert.equal(requests.length, 0);
    assert.notEqual((await run()).isError, true);
    assert.deepEqual(requests.at(-1), { url: 'https://api.keenable.ai/v1/search/public', apiKey: null, auth: null });
    assert.equal(existsSync(join(own, 'extensions.json')), false);
    assert.equal(existsSync(join(own, 'better-web-search-settings.json')), false);

    const path = join(own, 'better-web-search-settings.json');
    const chooseApi = (provider: string, choice: string, confirm = false) =>
      commands.get('web-search-api').handler(provider, { ...ctx, hasUI: true, ui: {
        select: async (_label: string, options: string[]) => options.find(s => s.startsWith(choice)),
        confirm: async () => confirm,
        notify() {},
      } });
    // The CLI copies all API settings even when the chosen provider is
    // already automatic. A later private key must still suppress public routing.
    await chooseApi('exa', 'Automatic');
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { version: 1 });
    process.env.EXA_API_KEY = 'fake-exa-key';
    const beforeExa = requests.length;
    assert.notEqual((await run('Find examples')).isError, true);
    assert.deepEqual(requests.slice(beforeExa), [{ url: 'https://api.exa.ai/search', apiKey: 'fake-exa-key', auth: null }]);
    delete process.env.EXA_API_KEY;
    await chooseApi('keenable', 'Enable');
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).apis?.keenable, undefined);
    await chooseApi('keenable', 'Enable', true);
    await chooseApi('exa', 'Automatic');
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).apis, { keenable: true });
    rmSync(path);

    const assertNoPublic = async () => {
      const count = requests.length;
      assert.equal(publicConsentInDir(own, undefined), false);
      const settings = await webSearchSettings(own);
      assert.equal(settings.publicAllowed, false);
      assert.equal(settings.providers.find(p => p.id === 'keenable')?.public, false);
      await hooks.get('session_start')({}, ctx);
      assert.ok(!active.includes('web_search'));
      const stale = await tools.get('web_search').execute('stale', { query: 'must stay private' }, undefined, undefined, ctx);
      assert.equal(stale.isError, true);
      assert.equal(requests.length, count);
    };
    for (const raw of ['\uFEFF{"version":1,"apis":{"keenable":false}}', '{broken', '{"version":1,"apis":[]}', '{"version":2}']) {
      writeFileSync(path, raw);
      await assertNoPublic();
    }
    rmSync(path);
    for (const [choice, keyed] of [['Automatic', false], ['Automatic', true], ['Enable', true]] as const) {
      if (keyed) process.env.KEENABLE_API_KEY = 'fake-private-key';
      await chooseApi('keenable', choice);
      await chooseApi('exa', 'Automatic');
      assert.equal(JSON.parse(readFileSync(path, 'utf8')).apis.keenableKeyRequired, true);
      if (keyed) {
        await run();
        assert.equal(requests.at(-1)?.url, 'https://api.keenable.ai/v1/search');
        delete process.env.KEENABLE_API_KEY;
      }
      await assertNoPublic();
      rmSync(path);
    }

    // 2. Exa key configured -> stops using Keenable public endpoint and uses Exa.
    process.env.EXA_API_KEY = 'fake-exa-key';
    assert.notEqual((await run('Find examples')).isError, true);
    assert.equal(requests.at(-1)?.url, 'https://api.exa.ai/search');
    assert.equal(requests.at(-1)?.apiKey, 'fake-exa-key');
    delete process.env.EXA_API_KEY;

    // 3. Octen key configured -> stops using Keenable public endpoint and uses Octen.
    process.env.OCTEN_API_KEY = 'fake-octen-key';
    assert.notEqual((await run()).isError, true);
    assert.ok(requests.at(-1)?.url.startsWith('https://api.octen.ai/'));
    assert.notEqual(requests.at(-1)?.url, 'https://api.keenable.ai/v1/search/public');
    delete process.env.OCTEN_API_KEY;

    // 4. Perplexity key inherited from global Pi -> stops using Keenable public endpoint and uses Perplexity.
    writeFileSync(join(global, 'better-web-search-auth.json'), JSON.stringify({ version: 1, keys: { perplexity: 'fake-pplx-key' } }));
    assert.notEqual((await run()).isError, true);
    assert.equal(requests.at(-1)?.url, 'https://api.perplexity.ai/search');
    assert.equal(requests.at(-1)?.auth, 'Bearer fake-pplx-key');

    // 5. Keenable private key saved -> uses Keenable private endpoint (not /public).
    writeFileSync(join(global, 'better-web-search-auth.json'), JSON.stringify({ version: 1, keys: { keenable: 'fake-keenable-key' } }));
    assert.notEqual((await run()).isError, true);
    assert.equal(requests.at(-1)?.url, 'https://api.keenable.ai/v1/search');
    assert.equal(requests.at(-1)?.apiKey, 'fake-keenable-key');

    // 6. Explicit keenable: false in better-web-search-settings.json overrides Pi^n's keenablePublic default.
    writeFileSync(join(global, 'better-web-search-auth.json'), JSON.stringify({ version: 1, keys: {} }));
    writeFileSync(join(own, 'better-web-search-settings.json'), JSON.stringify({ version: 1, apis: { keenable: false } }));
    await hooks.get('session_start')({}, ctx);
    assert.ok(!active.includes('web_search'));

    // Removing the CLI override restores the default. A Settings opt-out survives
    // a fresh settings read and adding/removing a private key.
    rmSync(join(own, 'better-web-search-settings.json'));
    assert.notEqual((await run()).isError, true);
    assert.equal(requests.at(-1)?.url, 'https://api.keenable.ai/v1/search/public');
    await webSearchSettings(own, { action: 'public', value: false });
    assert.equal((await webSearchSettings(own)).publicAllowed, false);
    const beforeStaleCall = requests.length;
    const stale = await tools.get('web_search').execute('stale', { query: 'another search' }, undefined, undefined, ctx);
    assert.equal(stale.isError, true);
    assert.equal(requests.length, beforeStaleCall, 'an already registered tool must respect the opt-out');
    await hooks.get('session_start')({}, ctx);
    assert.ok(!active.includes('web_search'));
    process.env.KEENABLE_API_KEY = 'fake-private-key';
    assert.notEqual((await run()).isError, true);
    assert.equal(requests.at(-1)?.url, 'https://api.keenable.ai/v1/search');
    delete process.env.KEENABLE_API_KEY;
    await hooks.get('session_start')({}, ctx);
    assert.ok(!active.includes('web_search'));

    await webSearchSettings(own, { action: 'public', value: true });
    assert.notEqual((await run()).isError, true);
    assert.equal(requests.at(-1)?.url, 'https://api.keenable.ai/v1/search/public');

    for (const invalid of ['{broken', '[]', '{"overrides":{},"webSearch":null}']) {
      writeFileSync(join(own, 'extensions.json'), invalid);
      await hooks.get('session_start')({}, ctx);
      assert.ok(!active.includes('web_search'), 'an unreadable opt-out must not restore public access');
    }
  } finally {
    globalThis.fetch = fetch;
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('withPiNSearchPreferences does not leak synthetic keenable:true when unrelated preferences or other APIs are saved', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-n-search-prefs-write-'));
  const envKeys = ['KEENABLE_API_KEY', 'EXA_API_KEY', 'PARALLEL_API_KEY', 'OCTEN_API_KEY', 'PERPLEXITY_API_KEY'];
  const before = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  for (const key of envKeys) delete process.env[key];
  try {
    writeFileSync(join(directory, 'extensions.json'), JSON.stringify({
      overrides: { 'npm:pi-better-web-search': true },
    }));
    let persisted: any = { version: 1 };
    const upstream = {
      readProviderPreferences: () => structuredClone(persisted),
      writeProviderPreferences: (next: any) => { persisted = structuredClone(next); return true; },
    };
    let savedParallelKey: string | undefined;
    const credentials = { savedApiKey: (provider: string) => provider === 'parallel' ? savedParallelKey : undefined };
    const prefs = withPiNSearchPreferences(upstream, credentials, () => directory);

    // A configured Parallel API suppresses the public default; an explicit
    // Parallel opt-out restores it, matching the catalog's API detection.
    savedParallelKey = 'fake-saved-parallel-key';
    assert.equal(prefs.readProviderPreferences().apis?.keenable, undefined);
    persisted = { version: 1, apis: { parallel: false } };
    assert.equal(prefs.readProviderPreferences().apis?.keenable, true);
    savedParallelKey = undefined;
    persisted = { version: 1 };
    process.env.PARALLEL_API_KEY = 'fake-environment-parallel-key';
    assert.equal(prefs.readProviderPreferences().apis?.keenable, undefined);
    delete process.env.PARALLEL_API_KEY;

    // 1. /web-search-provider pattern: mutates search while keeping same apis reference.
    const forProvider = prefs.readProviderPreferences();
    assert.equal(forProvider.apis?.keenable, true);
    forProvider.search = 'keenable';
    prefs.writeProviderPreferences(forProvider);
    assert.deepEqual(persisted, { version: 1, search: 'keenable', apis: undefined });

    // 2. /web-search-api deepseek: spreads apis and changes another provider.
    const forOtherApi = prefs.readProviderPreferences();
    prefs.writeProviderPreferences({ ...forOtherApi, apis: { ...forOtherApi.apis, deepseek: true } });
    assert.deepEqual(persisted, { version: 1, search: 'keenable', apis: { deepseek: true } });

    // 3. A no-op API edit copies the default but must not save it.
    const unchanged = prefs.readProviderPreferences();
    prefs.writeProviderPreferences({ ...unchanged, apis: { ...unchanged.apis, deepseek: true } });
    assert.deepEqual(persisted, { version: 1, search: 'keenable', apis: { deepseek: true } });

    // 4. Confirming public access explicitly clears the key requirement.
    const forExplicitKeenable = prefs.readProviderPreferences();
    const apis = { ...forExplicitKeenable.apis, keenable: true };
    delete apis.keenableKeyRequired;
    prefs.writeProviderPreferences({ ...forExplicitKeenable, apis });
    assert.deepEqual(persisted, { version: 1, search: 'keenable', apis: { deepseek: true, keenable: true } });

    // A late save of a copied default must preserve a more recent opt-out.
    persisted = { version: 1 };
    const stale = prefs.readProviderPreferences();
    persisted = { version: 1, apis: { keenable: false } };
    prefs.writeProviderPreferences({ ...stale, apis: { ...stale.apis, exa: false } });
    assert.deepEqual(persisted.apis, { keenable: false, exa: false });
  } finally {
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(directory, { recursive: true, force: true });
  }
});

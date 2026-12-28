import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BROWSER_API_MEDIA_TYPE } from '../src/services/apiContract.generated.ts';
import { catalogCodeMode, MCP_AUTO_CODEMODE_ID, OPENAI_CODEMODE_ONLY_ID, piExtensions } from '../src/services/piExtensions.ts';

import { fixtureBackend, instance } from './fixtures/settings-backend.ts';

test('extension settings use local JSON POSTs and return the persisted remove/add catalogs', async () => {
  const original = globalThis.fetch;
  const extension = { id: 'global/probe.ts', name: 'probe', enabled: true, bundled: false, required: false, source: 'auto', path: 'global/probe.ts' };
  const requests: any[] = [];
  globalThis.fetch = fixtureBackend(async (url, init) => {
    assert.equal(url, '/api/pi_extensions');
    assert.equal(init?.method, 'POST');
    // The server forbids response storage; leave the browser's preflight cache enabled.
    assert.equal(init?.cache ?? 'default', 'default');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('Content-Type'), BROWSER_API_MEDIA_TYPE);
    assert.match(headers.get('X-Pi-N-Request-Id')!, /^[0-9a-f-]{36}$/i);
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    if (body.operation === 'set_enabled') {
      assert.ok(headers.get('X-Pi-N-Operation')?.startsWith(instance + ':'));
      extension.enabled = body.enabled;
    }
    return new Response(JSON.stringify({ result: { globalDirectory: 'global', extensions: [extension] } }));
  });
  try {
    assert.equal((await piExtensions.catalog()).extensions[0].enabled, true);
    assert.equal((await piExtensions.setEnabled(extension.id, false)).extensions[0].enabled, false);
    assert.equal((await piExtensions.setEnabled(extension.id, true)).extensions[0].enabled, true);
    assert.deepEqual(requests, [
      { version: 1, operation: 'catalog' },
      { version: 1, operation: 'set_enabled', id: extension.id, enabled: false },
      { version: 1, operation: 'set_enabled', id: extension.id, enabled: true },
    ]);
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'Cannot read global settings' }), { status: 400 });
    await assert.rejects(piExtensions.catalog(true), /Cannot read global settings/);
  } finally { globalThis.fetch = original; }
});

test('malformed extension and MCP replies cannot replace the Settings catalog or crash its project list', async t => {
  const saved = { globalDirectory: '/pi', extensions: [], codeMode: 'off' };
  let result: unknown = saved;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ result }));
  const catalog = await piExtensions.catalog(true);
  const revision = piExtensions.getSelectionRevision();
  const project = () => piExtensions.projectMcpCatalog('/project', new AbortController().signal);
  const mcp = { servers: [], errorCount: 0, autoEnableCodemode: true, needsManualDiscovery: false };
  for (result of [saved, { ...mcp, servers: [null] }, { ...mcp, servers: [{ name: 'test', sources: {} }] }]) {
    await assert.rejects(project(), /Invalid project MCP catalog/);
  }
  result = mcp;
  assert.deepEqual(await project(), mcp);
  for (result of [mcp, { ...saved, extensions: [null] }, { ...saved, extensions: [{ id: 'test', enabled: 'false' }] }]) {
    await assert.rejects(piExtensions.catalog(true), /Invalid extension catalog/);
    assert.equal(await piExtensions.catalog(), catalog);
    assert.equal(piExtensions.getSelectionRevision(), revision);
  }
});

test('a reopened Settings card reads the page-session catalog instead of repainting a placeholder', async () => {
  const original = globalThis.fetch;
  const extension = { id: 'global/probe.ts', name: 'probe', enabled: true, bundled: false, required: false, source: 'auto', path: 'global/probe.ts' };
  let reads = 0;
  globalThis.fetch = (async () => {
    reads += 1;
    return new Response(JSON.stringify({ result: { globalDirectory: 'global', extensions: [extension] } }));
  }) as typeof fetch;
  try {
    const catalog = await piExtensions.catalog(true);
    assert.equal(reads, 1);
    // Reopening Settings must render the rows the reader already saw: the cached
    // catalog is served without a request, so the card never paints a shorter
    // placeholder and the pane never grows under a reader scrolled to the end.
    assert.equal(piExtensions.getCachedCatalog(), catalog);
    assert.equal(await piExtensions.catalog(), catalog);
    assert.equal(reads, 1);
    // The refresh control still bypasses the cache.
    await piExtensions.catalog(true);
    assert.equal(reads, 2);
    // A failed background refresh keeps the last good catalog on screen.
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'boom' }), { status: 500 });
    await assert.rejects(piExtensions.catalog(true), /boom/);
    assert.equal(piExtensions.getCachedCatalog()?.extensions[0].id, extension.id);
  } finally { globalThis.fetch = original; }
});

test('command consumers are notified when enabled extensions change, without duplicate notifications on unchanged reads', async () => {
  const original = globalThis.fetch;
  const entry = { id: 'subscription-fixture', name: 'Fixture', enabled: true, bundled: false, required: false, source: 'auto', path: '/fixture.ts' };
  let enabled = true;
  let fail = false;
  const changes: number[] = [];
  const unsubscribe = piExtensions.subscribeSelection(() => { changes.push(piExtensions.getSelectionRevision()); });
  globalThis.fetch = fixtureBackend(async (_url, init) => {
    if (fail) return new Response(JSON.stringify({ error: 'selection write failed' }), { status: 500 });
    const body = JSON.parse(String(init?.body));
    if (body.operation === 'set_enabled') enabled = body.enabled;
    return new Response(JSON.stringify({ result: { globalDirectory: '/pi', extensions: [{ ...entry, enabled }] } }));
  });
  try {
    await piExtensions.catalog(true);
    const before = piExtensions.getSelectionRevision();
    changes.length = 0;
    await piExtensions.catalog(true);
    assert.deepEqual(changes, []);
    await piExtensions.setEnabled(entry.id, false);
    assert.deepEqual(changes, [before + 1]);
    await piExtensions.catalog(true);
    assert.deepEqual(changes, [before + 1]);
    fail = true;
    await assert.rejects(piExtensions.setEnabled(entry.id, true), /selection write failed/);
    assert.equal(piExtensions.getSelectionRevision(), before + 1);
    unsubscribe();
    fail = false;
    await piExtensions.setEnabled(entry.id, true);
    assert.deepEqual(changes, [before + 1], 'unmounted consumers are detached');
  } finally { unsubscribe(); globalThis.fetch = original; }
});

test('a new bundled revision invalidates commands even when paths and switches are unchanged', async () => {
  const original = globalThis.fetch;
  let extensionRevision = 'previous';
  globalThis.fetch = async () => new Response(JSON.stringify({ result: {
    globalDirectory: '/pi', extensions: [], extensionRevision,
  } }));
  try {
    await piExtensions.catalog(true);
    const before = piExtensions.getSelectionRevision();
    extensionRevision = 'next';
    await piExtensions.catalog(true);
    await piExtensions.catalog(true);
    assert.equal(piExtensions.getSelectionRevision(), before + 1);
  } finally { globalThis.fetch = original; }
});

test('Code Mode defaults invalid preferences to Auto and invalidates the command catalog for changes between active modes', async () => {
  const original = globalThis.fetch;
  const base = { globalDirectory: '/pi', extensions: [] };
  assert.equal(catalogCodeMode(base), 'auto');
  assert.equal(catalogCodeMode({ ...base, codeMode: 'invalid' as never }), 'auto');
  assert.equal(catalogCodeMode({ ...base, codeMode: 'only' }), 'only');
  let codeMode = 'auto';
  let openaiCodeModeOnly = true;
  let fail = false;
  globalThis.fetch = fixtureBackend(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.operation === 'set_enabled') {
      if (fail) return Response.json({ errorInfo: { message: 'busy', retryable: true } }, { status: 503 });
      if (body.id === OPENAI_CODEMODE_ONLY_ID) openaiCodeModeOnly = body.enabled;
      else codeMode = body.codeMode;
    }
    return Response.json({ result: { ...base, codeMode, openaiCodeModeOnly } });
  });
  try {
    await piExtensions.catalog(true);
    const before = piExtensions.getSelectionRevision();
    const write = (mode: 'on' | 'only') => piExtensions.setEnabled(MCP_AUTO_CODEMODE_ID, true, { codeMode: mode });
    const change = () => piExtensions.getSettingsSnapshot().changes.get(MCP_AUTO_CODEMODE_ID);
    fail = true;
    await assert.rejects(write('on'), /busy/);
    const first = change();
    await piExtensions.catalog(true);
    assert.equal(change()?.codeMode, 'on', 'a refresh in auto mode must not clear a failed on selection');
    await assert.rejects(write('only'), /busy/);
    assert.notEqual(change()?.operationKey, first?.operationKey, 'different modes require distinct operation keys');
    fail = false;
    await write('only');
    assert.equal(change(), undefined);
    assert.equal(piExtensions.getSelectionRevision(), before + 1);
    await write('on');
    assert.equal(piExtensions.getSelectionRevision(), before + 2);
    fail = true;
    await assert.rejects(piExtensions.setEnabled(OPENAI_CODEMODE_ONLY_ID, false), /busy/);
    await piExtensions.catalog(true);
    assert.equal(piExtensions.getSettingsSnapshot().changes.get(OPENAI_CODEMODE_ONLY_ID)?.enabled, false);
    fail = false;
    await piExtensions.setEnabled(OPENAI_CODEMODE_ONLY_ID, false);
    assert.equal(piExtensions.getSelectionRevision(), before + 3);
    assert.equal(piExtensions.getCachedCatalog()?.codeMode, 'on');
  } finally { globalThis.fetch = original; }
});

for (const failed of [false, true]) {
  test(`a ${failed ? 'failed' : 'successful'} pre-toggle refresh cannot replace the saved extension selection`, async () => {
    const original = globalThis.fetch;
    const extension = { id: 'global/probe.ts', name: 'probe', enabled: true, bundled: false, required: false, source: 'auto', path: 'global/probe.ts' };
    const stale = { globalDirectory: 'global', extensions: [extension] };
    const current = { ...stale, extensions: [{ ...extension, enabled: false }] };
    let release!: (response: Response) => void;
    try {
      globalThis.fetch = fixtureBackend(async (_url, init) => JSON.parse(String(init?.body)).operation === 'catalog'
        ? new Promise<Response>(resolve => { release = resolve; })
        : new Response(JSON.stringify({ result: current })));
      const refresh = piExtensions.catalog(true);
      assert.deepEqual(await piExtensions.setEnabled(extension.id, false), current);
      release(failed ? new Response(JSON.stringify({ error: 'stale read failed' }), { status: 500 })
        : new Response(JSON.stringify({ result: stale })));
      assert.deepEqual(await refresh, current, 'the mounting Settings card must not restore an obsolete selection');
      assert.deepEqual(piExtensions.getCachedCatalog(), current);
    } finally { globalThis.fetch = original; }
  });
}

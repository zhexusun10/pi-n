import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SettingsManager } from '../pi/packages/coding-agent/src/core/settings-manager.ts';
import { DefaultResourceLoader } from '../pi/packages/coding-agent/src/core/resource-loader.ts';
import { retryDelayMs, isRetryableAssistantError } from '../pi/packages/ai/src/utils/retry.ts';
import { fauxAssistantMessage } from '../pi/packages/ai/src/index.ts';
import { createHarness as createSdkHarness } from '../pi/packages/coding-agent/test/suite/harness.ts';
import { bindHostSession } from '../engine/host-session.ts';
import { createCodemodeExtension } from '../engine/pi-compat.ts';
import { rpcQueueExtension } from '../engine/rpc-extensions.ts';
import { scriptToolOwner } from '../engine/tool-registry.ts';
import { createHarness } from './fixtures/pi-session.ts';

test('an extension name cannot claim a host retry budget', async t => {
  const retry = { enabled: false, provider: { maxRetries: 7 } };
  const h = await createHarness({ host: { transport: 'rpc' }, settings: { retry },
    extensionFactories: [{ name: 'pi-n-retry', factory() {} }],
  });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc' });
  assert.deepEqual(h.settingsManager.getSettings().retry, retry);
});

test('one session disposer retires retries and RPC ownership across mode changes', async t => {
  const { boundToolExecution } = await import('../engine/tool-execution.ts');
  const retry = { enabled: false, provider: { maxRetries: 4 } };
  const sdk = await createSdkHarness({ settings: { retry }, extensionFactories: [createCodemodeExtension()] });
  t.after(sdk.cleanup);
  const { session, settingsManager } = sdk;
  const native = session.reload;
  bindHostSession(session, { retries: true, transport: 'rpc' });
  const { dispose, reload } = session;
  assert.notEqual(reload, native);
  bindHostSession(session);
  await session.reload({ beforeSessionStart() { assert.fail('Pi has not started extensions yet'); } });
  assert.deepEqual(settingsManager.getSettings().retry, retry);
  const registry = session.extensionRunner.getModelRegistry();
  for (const mode of ['rpc', 'print', 'rpc'] as const) {
    await session.bindExtensions({ mode });
    assert.equal(scriptToolOwner(registry), 'extension');
    assert.equal(session.dispose, dispose);
    assert.equal(session.reload, reload);
    assert.equal(!!boundToolExecution(session), mode === 'rpc');
    assert.equal(settingsManager.getProviderRetrySettings().maxRetries, 0);
  }
  // Direct SDK disposal has no session_shutdown extension callback.
  session.dispose();
  assert.equal(session.reload, native);
  assert.equal(Object.hasOwn(session, 'reload'), false);
  await assert.rejects(reload(), /closed session/);
  assert.equal(scriptToolOwner(registry), undefined);
  assert.equal(boundToolExecution(session), undefined);
  assert.deepEqual(settingsManager.getSettings().retry, retry);
});

test('reusing a manager does not transfer queue or retry ownership between runners', async t => {
  const { executionRetryPolicy } = await import('../engine/retry-policy.ts');
  const settings = { retry: { enabled: false }, steeringMode: 'one-at-a-time', followUpMode: 'one-at-a-time' } as const;
  const extensionFactories = [executionRetryPolicy, rpcQueueExtension];
  const host = { retries: true };
  const old = await createHarness({ host, settings, extensionFactories });
  t.after(old.cleanup);
  await old.session.bindExtensions({ mode: 'rpc' });
  const { sessionManager } = old;
  const current = await createHarness({ host, settings, sessionManager,
    extensionFactories: [...extensionFactories, createCodemodeExtension()] });
  t.after(current.cleanup);
  await current.session.bindExtensions({ mode: 'rpc' });
  const sdk = await createSdkHarness({ sessionManager, settings, extensionFactories });
  t.after(sdk.cleanup);
  await sdk.session.bindExtensions({ mode: 'rpc' });
  assert.equal(sdk.session.steeringMode, settings.steeringMode);
  await sdk.session.bindExtensions({ mode: 'print' });
  await sdk.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  assert.equal(sdk.settingsManager.getRetryEnabled(), false);
  assert.equal(current.session.steeringMode, 'all');
  assert.equal(current.settingsManager.getRetryEnabled(), true);

  await old.session.bindExtensions({ mode: 'print' });
  assert.equal(old.session.steeringMode, settings.steeringMode);
  assert.equal(current.session.steeringMode, 'all');
  await old.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  assert.equal(old.settingsManager.getRetryEnabled(), false);
  const registry = current.session.extensionRunner.getModelRegistry();
  assert.equal(scriptToolOwner(old.session.extensionRunner.getModelRegistry()), undefined);
  assert.equal(scriptToolOwner(sdk.session.extensionRunner.getModelRegistry()), undefined);
  old.session.dispose();
  assert.equal(current.settingsManager.getRetryEnabled(), true);
  assert.equal(scriptToolOwner(registry), 'extension');
  await current.session.bindExtensions({ mode: 'print' });
  assert.equal(current.session.steeringMode, settings.steeringMode);
  await current.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  assert.equal(current.settingsManager.getRetryEnabled(), false);
  current.session.dispose();
  assert.equal(scriptToolOwner(registry), undefined);
});

test('saving unrelated settings during a failing request preserves the host retry budget', async t => {
  const { executionRetryPolicy } = await import('../engine/retry-policy.ts');
  const retry = { enabled: false, maxRetries: 12, provider: { maxRetries: 7, timeoutMs: 15000 } };
  const h = await createHarness({ host: { retries: true }, settings: { retry }, extensionFactories: [executionRetryPolicy] });
  t.after(h.cleanup);
  const { session, settingsManager } = h;
  const runner = session.extensionRunner;
  const report = runner.reportUnhandledMcpServers;
  runner.reportUnhandledMcpServers = () => { throw new Error('startup failed'); };
  await assert.rejects(session.bindExtensions({ mode: 'rpc' }), /startup failed/);
  assert.deepEqual(settingsManager.getSettings().retry, retry);
  runner.reportUnhandledMcpServers = report;
  await session.bindExtensions({ mode: 'rpc' });
  await session.bindExtensions({ mode: 'rpc' });
  session.subscribe(event => {
    if (event.type === 'auto_retry_start') setImmediate(() => session.abortRetry());
  });
  h.setResponses([() => {
    session.setAutoCompactionEnabled(false);
    return { ...fauxAssistantMessage('', { stopReason: 'error' }), errorMessage: 'fetch failed' };
  }]);
  await session.prompt('run', { source: 'rpc' });
  assert.deepEqual(h.eventsOfType('auto_retry_start').map(e => [e.attempt, e.maxAttempts, e.delayMs]), [[1, 5, 2000]]);
  assert.equal(h.eventsOfType('agent_end')[0].willRetry, true);
  assert.equal(settingsManager.getProviderRetrySettings().maxRetries, 0);
  assert.equal(settingsManager.getProviderRetrySettings().timeoutMs, 15000);
  assert.equal(settingsManager.getCompactionEnabled(), false);
  assert.deepEqual(settingsManager.getSettings().retry, {
    enabled: true, maxRetries: 5, baseDelayMs: 2000, maxAgentDelayMs: 2000, provider: { timeoutMs: 15000, maxRetries: 0 },
  });
  assert.deepEqual(settingsManager.getGlobalSettings().retry, retry);
  await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  assert.equal(settingsManager.getRetryEnabled(), false);
  assert.equal(settingsManager.getProviderRetrySettings().maxRetries, 7);
  assert.deepEqual(settingsManager.getSettings().retry, retry);
});

for (const shutdown of [false, true]) test(shutdown
  ? 'rollback after shutdown cannot release a later retry installation'
  : 'an unsuccessful initial bind cannot release retries adopted by a concurrent rebind', async t => {
  const { boundToolExecution } = await import('../engine/tool-execution.ts');
  const { executionRetryPolicy } = await import('../engine/retry-policy.ts');
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let first = true;
  const h = await createHarness({ host: { retries: true }, settings: { retry: { enabled: false } }, extensionFactories: [executionRetryPolicy, pi => {
    pi.on('session_start', async () => {
      if (!first) return;
      first = false;
      entered.resolve();
      await finish.promise;
    });
  }] });
  t.after(h.cleanup);
  const { session, settingsManager } = h;
  const initial = session.bindExtensions({ mode: 'rpc' });
  await entered.promise;
  if (shutdown) {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    assert.equal(settingsManager.getRetryEnabled(), false);
  }
  await session.bindExtensions({ mode: 'rpc' });
  session.extensionRunner.reportUnhandledMcpServers = () => { throw new Error('first bind failed'); };
  finish.resolve();
  await assert.rejects(initial, /first bind failed/);
  assert.ok(boundToolExecution(session)?.accepting);
  assert.equal(settingsManager.getRetryEnabled(), true);
  assert.equal(settingsManager.getRetrySettings().maxRetries, 5);
  session.dispose();
  assert.equal(settingsManager.getRetryEnabled(), false);
});

for (const mode of ['print', 'json'] as const) test(`draining an RPC loop keeps the live ${mode} session's retry budget`, async t => {
  const { executionRetryPolicy } = await import('../engine/retry-policy.ts');
  const retry = { enabled: false, maxRetries: 12, provider: { maxRetries: 7, timeoutMs: 15000 } };
  const h = await createHarness({ host: { retries: true }, settings: { retry }, extensionFactories: [executionRetryPolicy] });
  t.after(h.cleanup);
  const { session, settingsManager } = h;
  await session.bindExtensions({ mode: 'rpc' });
  session.subscribe(event => {
    if (event.type === 'auto_retry_start') setImmediate(() => session.abortRetry());
  });
  h.setResponses([async () => {
    await session.bindExtensions({ mode });
    return fauxAssistantMessage('first');
  }, () => ({ ...fauxAssistantMessage('', { stopReason: 'error' }), errorMessage: 'fetch failed' })]);
  await session.prompt('first', { source: 'rpc' });
  assert.equal(session.extensionRunner.createContext().mode, mode);
  session.setAutoCompactionEnabled(false);
  await session.prompt('second');
  assert.deepEqual(h.eventsOfType('auto_retry_start').map(e => [e.maxAttempts, e.delayMs]), [[5, 2000]]);
  assert.equal(settingsManager.getProviderRetrySettings().maxRetries, 0);
  assert.equal(settingsManager.getProviderRetrySettings().timeoutMs, 15000);
  if (mode === 'print') session.dispose();
  else await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  assert.deepEqual(settingsManager.getSettings().retry, retry);
});

test('execution reconnects five times with fixed two second waits only in its own Pi session', async t => {
  const settingsClass = () => [
    SettingsManager.create, SettingsManager.inMemory, SettingsManager.prototype.getRetryEnabled,
    SettingsManager.prototype.getRetrySettings, SettingsManager.prototype.getProviderRetrySettings,
  ];
  const nativeMethods = settingsClass();
  const { executionRetryPolicy } = await import('../engine/retry-policy.ts');
  const retry = { enabled: false, maxRetries: 20, baseDelayMs: 10000, provider: { maxRetries: 10, timeoutMs: 15000 } };
  const sdk = SettingsManager.inMemory({ retry });
  // Pi dispatches file extensions' startup handlers before inline ones.
  const observed: unknown[] = [];
  const root = mkdtempSync(join(tmpdir(), 'pi-n-retry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const resourceLoader = new DefaultResourceLoader({
    cwd: root, agentDir: root, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [
      pi => { pi.on('session_start', () => { observed.push(pi.getSettings().retry); }); },
      executionRetryPolicy,
    ],
  });
  await resourceLoader.reload();
  const h = await createHarness({ host: { retries: true }, settings: { retry }, resourceLoader });
  t.after(h.cleanup);
  await h.session.bindExtensions({ mode: 'rpc' });
  const settings = h.settingsManager;
  const check = () => {
    const policy = settings.getRetrySettings();
    assert.equal(settings.getRetryEnabled(), true);
    assert.equal(policy.maxRetries, 5);
    assert.deepEqual(Array.from({ length: policy.maxRetries }, (_, i) => retryDelayMs(policy, i + 1)),
      [2000, 2000, 2000, 2000, 2000]);
    assert.equal(settings.getProviderRetrySettings().maxRetries, 0);
    assert.equal(settings.getProviderRetrySettings().timeoutMs, 15000);
    assert.deepEqual(settings.getGlobalSettings().retry, retry);
  };
  check();
  await h.session.reload();
  check();
  assert.deepEqual(observed, [settings.getSettings().retry, settings.getSettings().retry]);
  settings.setDefaultThinkingLevel('low');
  h.setResponses([() => { check(); return fauxAssistantMessage('done'); }]);
  await h.session.prompt('run', { source: 'rpc' });
  check();
  assert.equal(sdk.getRetryEnabled(), false);
  assert.equal(sdk.getProviderRetrySettings().maxRetries, 10);
  assert.deepEqual(settingsClass(), nativeMethods);
  // A save during a request must not expose the persisted provider retry policy.
  h.session.setFollowUpMode('all');
  check();
  // Synchronous SDK disposal does not dispatch session_shutdown.
  h.session.dispose();
  assert.deepEqual(settings.getSettings().retry, retry);
  assert.equal(settings.getProviderRetrySettings().maxRetries, 10);
  for (const errorMessage of ['network connection lost', 'fetch failed', 'socket hang up', 'websocket closed']) {
    assert.equal(isRetryableAssistantError({ stopReason: 'error', errorMessage } as any), true);
  }
});

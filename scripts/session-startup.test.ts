import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { registerFauxProvider } from '../pi/packages/ai/src/compat.ts';
import { fauxAssistantMessage } from '../pi/packages/ai/src/index.ts';
import { createTestExtensionsResult } from '../pi/packages/coding-agent/test/utilities.ts';
import type { ExtensionFactory } from '../engine/pi-compat.ts';
import { executionRetryPolicy } from '../engine/retry-policy.ts';
import { sessionOpening } from '../engine/command-opening.ts';
import { stoppedBackgroundJobs } from '../engine/session-owner.ts';
import { boundToolExecution } from '../engine/tool-execution.ts';
import { createHarness, getAssistantTexts, getUserTexts, type Harness } from './fixtures/pi-session.ts';

const startups = ['bind', 'reload'] as const;

// Pi invalidates the old extension runtime and resets API providers on reload.
// Reusing the harness's original API would test a stale ctx, not admission.
function onReload(h: Harness, ...extensions: Parameters<typeof createTestExtensionsResult>[0]) {
  const loader = h.session.resourceLoader;
  loader.reload = async () => {
    const fresh = await createTestExtensionsResult(extensions, h.tempDir);
    loader.getExtensions = () => fresh;
  };
}

function afterReload(t: TestContext, h: Harness) {
  const provider = registerFauxProvider({ api: h.faux.api });
  t.after(() => provider.unregister());
  return provider;
}

function failReload(session: Harness['session']) {
  return assert.rejects(session.reload({ beforeSessionStart() {
    session.extensionRunner.reportUnhandledMcpServers = () => { throw new Error('after session_start'); };
  } }), /after session_start/);
}

async function failBind(session: Harness['session']) {
  const runner = session.extensionRunner;
  const report = runner.reportUnhandledMcpServers;
  runner.reportUnhandledMcpServers = () => { throw new Error('startup failed'); };
  try { await assert.rejects(session.bindExtensions({ mode: 'rpc' }), /startup failed/); }
  finally { runner.reportUnhandledMcpServers = report; }
}

for (const mode of ['rpc', 'print', 'json', 'tui'] as const) test(`only a rejected reload revokes delayed extension input (${mode})`, async t => {
  const h = await createHarness({ host: mode === 'rpc' ? { transport: 'rpc' } : {}, tools: [] });
  t.after(h.cleanup);
  const { session } = h;
  const errors: string[] = [];
  await session.bindExtensions({ mode, onError: event => errors.push(event.error) });

  for (const reject of [true, false]) {
    const release = Promise.withResolvers<void>();
    let pending: Promise<void> | undefined;
    onReload(h, pi => {
      pi.on('session_start', ({ reason }) => {
        if (reason !== 'reload') return;
        pending = release.promise.then(() => pi.sendUserMessage('delayed input'));
        // A handler exception is reported by Pi, not a failed startup.
        if (!reject) throw new Error('handler error');
      });
    });
    if (reject) await failReload(session);
    else await session.reload();
    assert.ok(pending);
    afterReload(t, h).setResponses([fauxAssistantMessage('ok')]);
    release.resolve();
    await pending;
    await new Promise(resolve => setImmediate(resolve)); // sendUserMessage is fire-and-forget
    await session.waitForIdle();
    assert.equal(h.eventsOfType('agent_start').length, reject ? 0 : 1);
    assert.deepEqual(getUserTexts(h), reject ? [] : ['delayed input']);
    assert.deepEqual(getAssistantTexts(h), reject ? [] : ['ok']);
  }
  assert.deepEqual(errors, ['handler error']);
});

test('reload retries an initial bind and follows runner replacement even if Pi fails before session_start', async t => {
  const h = await createHarness({ host: { retries: true }, settings: { retry: { enabled: false } },
    extensionFactories: [executionRetryPolicy] });
  t.after(h.cleanup);
  const { session, settingsManager } = h;
  const { resourceLoader: loader, agent } = session;
  const native = session.extensionRunner.emit;
  const prepare = agent.prepareRequest;
  await failBind(session);
  assert.equal(settingsManager.getRetryEnabled(), false);
  onReload(h, executionRetryPolicy);
  await session.reload();
  const owner = boundToolExecution(session);
  assert.ok(owner?.accepting, 'Pi retained RPC mode after the rejected bind');
  const policy = settingsManager.getRetrySettings;
  assert.equal(settingsManager.getRetrySettings().maxRetries, 5);
  const old = session.extensionRunner;
  const stops = stoppedBackgroundJobs(old.getModelRegistry());
  assert.ok(stops);
  const hooks = [old.emit, agent.prepareRequest];

  loader.reload = async () => { throw new Error('before replacement'); };
  await assert.rejects(session.reload(), /before replacement/);
  assert.equal(session.extensionRunner, old);
  assert.deepEqual([old.emit, agent.prepareRequest], hooks);

  onReload(h, executionRetryPolicy);
  const getPrompt = loader.getSystemPrompt;
  loader.getSystemPrompt = () => { throw new Error('after replacement'); };
  await assert.rejects(session.reload({ beforeSessionStart() { assert.fail('not reached'); } }), /after replacement/);
  loader.getSystemPrompt = getPrompt;
  const next = session.extensionRunner;
  assert.notEqual(next, old);
  assert.equal(stoppedBackgroundJobs(old.getModelRegistry()), undefined, 'a replaced runner cannot query its successor');
  assert.equal(stoppedBackgroundJobs(next.getModelRegistry()), undefined, 'this runner never reached startup');
  assert.equal(old.emit, native);
  assert.notEqual(next.emit, native, 'the finalizer follows Pi even without a startup callback');
  assert.equal(settingsManager.getRetrySettings, policy);
  assert.equal(boundToolExecution(session), owner);

  await session.reload({ beforeSessionStart() {
    assert.equal(next.emit, native);
    assert.equal(stoppedBackgroundJobs(session.extensionRunner.getModelRegistry()), stops);
    assert.notEqual(session.extensionRunner.emit, native);
    assert.equal(boundToolExecution(session), owner);
  } });
  assert.equal(settingsManager.getRetrySettings, policy);
  session.dispose();
  assert.equal(agent.prepareRequest, prepare);
  assert.equal(settingsManager.getRetryEnabled(), false);
});

test('overlapping RPC startups that both fail release tool hooks and retries together', async t => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let first = true;
  const h = await createHarness({ host: { retries: true }, settings: { retry: { enabled: false } },
    extensionFactories: [pi => {
      pi.on('session_start', async () => {
        if (!first) return;
        first = false;
        entered.resolve();
        await finish.promise;
      });
    }] });
  t.after(() => { finish.resolve(); h.cleanup(); });
  const { session, settingsManager } = h;
  const runner = session.extensionRunner;
  const reload = session.reload;
  const hooks = () => [runner.emit, runner.emitMessageEnd, runner.emitToolResult, session.agent.prepareRequest];
  const native = hooks();
  const report = runner.reportUnhandledMcpServers;
  runner.reportUnhandledMcpServers = () => { throw new Error('startup failed'); };
  const initial = session.bindExtensions({ mode: 'rpc' });
  await entered.promise;
  const pending = hooks();
  await assert.rejects(session.bindExtensions({ mode: 'rpc' }), /startup failed/);
  assert.deepEqual(hooks(), pending, 'the first attempt is still starting');
  assert.equal(settingsManager.getRetryEnabled(), true);
  finish.resolve();
  await assert.rejects(initial, /startup failed/);
  assert.equal(settingsManager.getRetryEnabled(), false);
  assert.equal(!!boundToolExecution(session), false, 'no successful bind owns this pipeline');
  assert.deepEqual(hooks(), native);
  assert.equal(session.reload, reload, 'the host, not the failed RPC pipeline, owns reload');

  runner.reportUnhandledMcpServers = report;
  await session.bindExtensions({});
  assert.ok(boundToolExecution(session)?.accepting, 'Pi retained RPC mode for the retry');
  assert.equal(settingsManager.getRetryEnabled(), true);
  assert.equal(session.reload, reload);
  session.dispose();
  assert.notEqual(session.reload, reload);
  assert.deepEqual(hooks(), native);
  assert.equal(settingsManager.getRetryEnabled(), false);
});

for (const kind of ['binding', 'reload']) test(`input from a failed startup cannot launch under an overlapping successful RPC ${kind}`, { timeout: 10000 }, async t => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let turn: Promise<void> | undefined;
  const h = await createHarness({ host: { retries: true }, settings: { retry: { enabled: false } }, tools: [], extensionFactories: [pi => {
    pi.on('input', async () => { entered.resolve(); await release.promise; });
    pi.on('session_start', async () => {
      if (turn) return;
      turn = h.session.prompt('abandoned', { source: 'rpc' });
      await finish.promise;
    });
  }] });
  t.after(() => { finish.resolve(); release.resolve(); h.cleanup(); });
  const { session } = h;
  const initial = session.bindExtensions({ mode: 'rpc' });
  await entered.promise;
  const owner = boundToolExecution(session);
  if (kind === 'reload') {
    onReload(h);
    await session.reload();
  } else await session.bindExtensions({ mode: 'rpc' });
  let requests = 0;
  const provider = kind === 'reload' ? afterReload(t, h) : h;
  provider.setResponses([() => { requests++; return fauxAssistantMessage('done'); }]);
  const runner = session.extensionRunner;
  const report = runner.reportUnhandledMcpServers;
  runner.reportUnhandledMcpServers = () => { throw new Error('first bind failed'); };
  finish.resolve();
  await assert.rejects(initial, /first bind failed/);
  runner.reportUnhandledMcpServers = report;
  release.resolve();
  await turn;
  assert.equal(h.eventsOfType('agent_start').length, 0, 'the old input hook no longer owns a launch');
  assert.equal(requests, 0);
  assert.equal(boundToolExecution(session), owner);
  assert.equal(h.settingsManager.getRetryEnabled(), true);
  await session.prompt('current', { source: 'rpc' });
  assert.equal(requests, 1);
});

for (const kind of startups) test(`a failed startup cannot enqueue late Steers or Follow-ups after a retry (${kind})`, { timeout: 10000 }, async t => {
  const release = Promise.withResolvers<void>();
  let stale: Promise<unknown[]> | undefined;
  function send() {
    stale ??= Promise.all([session.steer('stale steer'), session.followUp('stale follow-up')]);
  }
  const extension: ExtensionFactory = pi => {
    pi.on('input', async event => { if (event.text.startsWith('stale')) await release.promise; });
    pi.on('session_start', send);
  };
  const h = await createHarness({ host: { transport: 'rpc' }, extensionFactories: kind === 'bind' ? [extension] : [] });
  t.after(() => { release.resolve(); h.cleanup(); });
  const { session } = h;
  if (kind === 'reload') {
    await session.bindExtensions({ mode: 'rpc' });
    onReload(h, extension);
    await assert.rejects(session.reload({ async beforeSessionStart() {
      await Promise.resolve();
      send();
      throw new Error('observer failed');
    } }), /observer failed/);
  } else await failBind(session);
  assert.ok(stale);
  await session.bindExtensions({ mode: 'rpc' });
  await session.steer('current');
  release.resolve();
  assert.deepEqual(await stale, ['handled', 'handled']);
  assert.deepEqual(session.getSteeringMessages(), ['current']);
  assert.deepEqual(session.getFollowUpMessages(), []);
  assert.deepEqual(h.eventsOfType('queue_update').map(e => [e.steering, e.followUp]), [[['current'], []]]);
  assert.deepEqual(session.clearQueue(), { steering: ['current'], followUp: [],
    messages: [{ text: 'current', requestId: undefined, images: [] }] });
});

for (const streaming of [false, true]) test(`a delayed startup auth result cannot enter a newer turn (streaming: ${streaming})`, { timeout: 10000 }, async t => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const dispositions: string[] = [];
  const active = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  let turn: Promise<void> | undefined;
  const h = await createHarness({ host: { transport: 'rpc' }, extensionFactories: [pi => {
    pi.on('session_start', async () => {
      turn ??= h.session.prompt('abandoned', { source: 'rpc', streamingBehavior: 'steer', preflightResult: result => dispositions.push(result) });
      await entered.promise;
    });
  }] });
  t.after(() => { release.resolve(); done.resolve(); h.cleanup(); });
  const { session } = h;
  const { modelRuntime } = session;
  const { hasConfiguredAuth, checkAuth } = modelRuntime;
  modelRuntime.hasConfiguredAuth = () => false;
  modelRuntime.checkAuth = async () => { entered.resolve(); await release.promise; return { type: 'api_key' }; };
  await failBind(session);
  Object.assign(modelRuntime, { hasConfiguredAuth, checkAuth });
  await session.bindExtensions({});
  h.setResponses([async () => { active.resolve(); await done.promise; return fauxAssistantMessage('ok'); }]);
  const running = streaming ? session.prompt('current', { source: 'extension' }) : undefined;
  if (running) await active.promise;
  await session.steer('current');
  release.resolve();
  await turn;
  const queued = session.clearQueue();
  done.resolve();
  await running;
  assert.deepEqual(queued.steering, ['current']);
  assert.equal(h.eventsOfType('queue_update').some(e => e.steering.includes('abandoned')), false);
  assert.equal(session.isStreaming, false);
  assert.equal(h.eventsOfType('agent_start').length, streaming ? 1 : 0);
  assert.deepEqual(dispositions, ['handled']);
});

test('a failed startup releases RPC preflight before its stalled input hook returns', { timeout: 10000 }, async t => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const inputs: string[] = [];
  let stale: Promise<void> | undefined;
  const h = await createHarness({ host: { transport: 'rpc' }, tools: [], extensionFactories: [pi => {
    pi.on('input', async ({ text }) => {
      inputs.push(text);
      if (text !== 'expired') return { action: 'handled' };
      entered.resolve();
      await release.promise;
    });
    pi.on('session_start', async () => {
      if (stale) return;
      stale = h.session.prompt('expired', { source: 'rpc' });
      await entered.promise;
    });
  }] });
  t.after(() => { release.resolve(); h.cleanup(); });
  const { session } = h;
  await failBind(session);
  await session.bindExtensions({ mode: 'rpc' });
  const current = session.prompt('current', { source: 'rpc' });
  const results = Promise.allSettled([stale!, current]);
  await new Promise(resolve => setImmediate(resolve));
  const beforeRelease = [...inputs];
  release.resolve();
  const outcomes = await results;
  assert.deepEqual(beforeRelease, ['expired', 'current']);
  assert.deepEqual(outcomes.map(o => o.status), ['fulfilled', 'fulfilled']);
  assert.equal(h.eventsOfType('agent_start').length, 0);
});

test('Home cannot admit typed text while an extension input hook is still preparing the first turn', { timeout: 10_000 }, async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const inputs: string[] = [], receipts: string[] = [];
  const h = await createHarness({ host: { transport: 'mailbox' }, tools: [], extensionFactories: [pi => {
    pi.on('input', async ({ text }) => {
      inputs.push(text);
      entered.resolve();
      await release.promise;
      return { action: 'transform', text: 'prepared once' };
    });
  }] });
  const opening = sessionOpening(h.session);
  t.after(() => { release.resolve(); opening.cancel(); h.cleanup(); });
  await h.session.bindExtensions({ mode: 'rpc' });
  h.setResponses([fauxAssistantMessage('done')]);
  const external = opening.input(() => h.session.sendUserMessage('from timer'));
  await entered.promise;
  // No opening event or visible ticket yet. Checking only pending would
  // accept the other window's message and fail later, after COMMIT.
  assert.equal(opening.pending, false);
  assert.throws(() => opening.reserve(crypto.randomUUID(), false), /input changed/);
  assert.throws(() => opening.reserve(crypto.randomUUID(), true), /input changed/);
  release.resolve();
  await t.waitFor(() => assert.equal(opening.pending, true));
  assert.deepEqual(getUserTexts(h), []);
  assert.equal(h.eventsOfType('agent_start').length, 0);
  const rejected = crypto.randomUUID(), admitted = crypto.randomUUID();
  opening.reserve(rejected, true);
  opening.rollback(rejected);
  opening.reserve(admitted, true);
  opening.seal(admitted);
  const rpc = { source: 'rpc' as const, preflightResult: (result: string) => receipts.push(result) };
  const resume = () => opening.resume(rpc, { kind: 'prepared', turnId: crypto.randomUUID() });
  await Promise.all([external, resume()]);
  await assert.rejects(resume(), /admitted/);
  assert.deepEqual(inputs, ['from timer']);
  assert.deepEqual(getUserTexts(h), ['prepared once']);
  assert.deepEqual(receipts, ['started']);
  assert.equal(h.eventsOfType('agent_start').length, 1);
});

test('a cancelled opening in the middle of RPC preflight cannot reorder or reject a new opening', { timeout: 10000 }, async t => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const inputs: string[] = [];
  const receipts: string[] = [];
  const rpc = { source: 'rpc' as const, preflightResult: (result: string) => receipts.push(result) };
  let stale: Promise<void> | undefined;
  let rebinding = false;
  const h = await createHarness({ host: { transport: 'rpc' }, tools: [], extensionFactories: [pi => {
    pi.on('input', async ({ text }) => {
      inputs.push(text);
      if (text === 'first') {
        entered.resolve();
        await release.promise;
      }
      return { action: 'handled' };
    });
    pi.on('session_start', () => {
      if (rebinding) stale = h.session.prompt('expired', rpc);
    });
  }] });
  t.after(() => { release.resolve(); h.cleanup(); });
  const { session } = h;
  await session.bindExtensions({ mode: 'rpc' });
  const first = session.prompt('first', rpc);
  await entered.promise;
  rebinding = true;
  await failBind(session);
  assert.ok(stale);
  const last = session.prompt('last', rpc);
  const results = Promise.allSettled([first, stale, last]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(inputs, ['first']);
  release.resolve();
  assert.deepEqual((await results).map(o => o.status), ['fulfilled', 'fulfilled', 'fulfilled']);
  assert.deepEqual(inputs, ['first', 'last']);
  assert.deepEqual(receipts, ['handled', 'handled', 'handled']);
});

for (const kind of startups) test(`a failed startup loses the right to withdraw messages while waiting for mailbox preflight (${kind})`, { timeout: 10000 }, async t => {
  const reloading = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const active = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const frame = (input: object) => '\0pi-n-v1:' + JSON.stringify(input);
  const requestId = '12345678-1234-4123-8123-123456789abc';
  let rebinding = false;
  const acknowledgements: string[] = [];
  let stale: Promise<PromiseSettledResult<void>[]> | undefined;
  const clear = Promise.withResolvers<void>();
  let staleClear: Promise<ReturnType<typeof session.clearQueue>> | undefined;
  const extension: ExtensionFactory = pi => {
    pi.on('input', async ({ text }) => {
      if (text !== 'keep') return;
      entered.resolve();
      await release.promise;
    });
    pi.on('session_start', async ({ reason }) => {
      if (reason === 'reload') {
        reloading.resolve();
        await entered.promise;
      } else if (!rebinding) return;
      staleClear = clear.promise.then(() => session.clearQueue());
      stale = Promise.allSettled(['withdraw', 'send'].map(action => session.prompt(frame({ kind: action, requestId }), {
        source: 'rpc', preflightResult: result => acknowledgements.push(result),
      })));
    });
  };
  const h = await createHarness({ host: { transport: 'mailbox' }, tools: [], extensionFactories: [extension] });
  t.after(() => { release.resolve(); done.resolve(); h.cleanup(); });
  const { session } = h;
  await session.bindExtensions({ mode: 'rpc' });
  // Pi won't reload a streaming session. Start an unrelated turn while
  // the new session_start is suspended, then hold its Steer in preflight.
  onReload(h, extension);
  const loading = kind === 'reload' ? failReload(session) : undefined;
  if (loading) await reloading.promise;
  const provider = loading ? afterReload(t, h) : h;
  provider.setResponses([async () => { active.resolve(); await done.promise; return fauxAssistantMessage('ok'); }]);
  const running = session.prompt('initial', { source: 'rpc' });
  await active.promise;
  const valid = session.prompt(frame({ kind: 'queue', text: 'keep', literal: false, requestId, planner: false }),
    { source: 'rpc', streamingBehavior: 'steer' });
  await entered.promise;
  rebinding = true;
  await (loading ?? failBind(session));
  assert.ok(stale);
  release.resolve();
  const [, actions] = await Promise.all([valid, stale]);
  clear.resolve();
  assert.ok(staleClear);
  const cancelled = await staleClear;
  const recalled = session.clearQueue();
  done.resolve();
  await running;
  assert.deepEqual(recalled.steering, ['keep']);
  assert.deepEqual(acknowledgements, [], 'handled would authorize Rust to return a draft that Pi still owns');
  assert.ok(!('messages' in cancelled), 'a cancelled clear is not a confirmed empty queue');
  assert.deepEqual(actions.map(result => result.status), ['rejected', 'rejected']);
});

test('deferred startup sends without input hooks cannot outlive their failed bind', async t => {
  const release = Promise.withResolvers<void>();
  const dispositions: string[] = [];
  let deferred: Promise<void> | undefined;
  const h = await createHarness({ host: { transport: 'rpc' }, extensionFactories: [pi => {
    pi.on('session_start', () => {
      deferred ??= release.promise.then(async () => {
        dispositions.push(await h.session.steer('abandoned'));
        dispositions.push(await h.session.followUp('abandoned'));
        assert.equal(h.session.agent.hasQueuedMessages(), false);
        await h.session.prompt('abandoned', { source: 'rpc', preflightResult: result => dispositions.push(result) });
      });
    });
  }] });
  t.after(() => { release.resolve(); h.cleanup(); });
  const { session } = h;
  await failBind(session);
  release.resolve();
  await deferred;
  assert.deepEqual(dispositions, ['handled', 'handled', 'handled']);
  assert.equal(session.agent.hasQueuedMessages(), false);
  assert.equal(h.eventsOfType('agent_start').length, 0);
});

for (const kind of startups) test(`Pi settlement replays each startup input under the submitting binding (${kind})`, { timeout: 10000 }, async t => {
  const settling = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const receipts: string[] = [];
  const options = { source: 'rpc' as const, preflightResult: (value: string) => receipts.push(value) };
  const custom = { customType: 'startup', content: 'discarded notice', display: true };
  let rebinding = false;
  const extension: ExtensionFactory = pi => {
    pi.on('agent_settled', async () => { settling.resolve(); await release.promise; });
    pi.on('session_start', async () => {
      if (!rebinding) return;
      await h.session.prompt('failed attempt', options);
      await h.session.sendCustomMessage(custom, { triggerTurn: true });
    });
  };
  const h = await createHarness({ host: { transport: 'rpc' }, tools: [], extensionFactories: [extension] });
  t.after(() => { release.resolve(); h.cleanup(); });
  const { session } = h;
  await session.bindExtensions({ mode: 'rpc' });
  h.setResponses(['initial', 'current', 'unexpected', 'unexpected'].map(text => fauxAssistantMessage(text)));
  const initial = session.prompt('initial');
  await settling.promise;
  rebinding = true;
  if (kind === 'reload') {
    onReload(h, extension);
    await failReload(session);
    afterReload(t, h).setResponses([fauxAssistantMessage('current')]);
  } else await failBind(session);
  rebinding = false;
  // A caller can reuse the same options. Only the SDK's private copy belongs
  // to the failed startup. The later public submission must still run.
  await session.prompt('current attempt', options);
  release.resolve();
  await initial;
  assert.deepEqual(receipts, ['handled', 'started']);
  assert.equal(h.eventsOfType('agent_start').length, 2);
  assert.doesNotMatch(JSON.stringify(session.messages), /failed attempt|discarded notice/);
  assert.match(JSON.stringify(session.messages), /current attempt/);
});

for (const kind of startups) test(`nested startups keep the submitting binding for each session (${kind})`, async t => {
  const release = Promise.withResolvers<void>();
  let pending: Promise<unknown[]> | undefined;
  const inner = await createHarness({ host: { transport: 'rpc' }, extensionFactories: [pi => {
    pi.on('session_start', () => {
      pending = release.promise.then(() => Promise.all([
        outer.session.steer('expired'), inner.session.steer('accepted'),
      ]));
    });
  }] });
  t.after(inner.cleanup);
  const extension: ExtensionFactory = pi => {
    pi.on('session_start', () => inner.session.bindExtensions({ mode: 'rpc' }));
  };
  const outer = await createHarness({ host: { transport: 'rpc' }, extensionFactories: kind === 'bind' ? [extension] : [] });
  t.after(() => { release.resolve(); outer.cleanup(); });
  if (kind === 'reload') {
    await outer.session.bindExtensions({ mode: 'rpc' });
    onReload(outer, extension);
    await failReload(outer.session);
  } else await failBind(outer.session);
  release.resolve();
  assert.deepEqual(await pending, ['handled', 'queued']);
  assert.deepEqual(outer.session.getSteeringMessages(), []);
  assert.deepEqual(inner.session.getSteeringMessages(), ['accepted']);
});

test('disposal during a reload observer releases preflight and prevents startup', { timeout: 10000 }, async t => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const h = await createHarness({ host: { transport: 'rpc', retries: true }, settings: { retry: { enabled: false } } });
  t.after(() => { release.resolve(); h.cleanup(); });
  const { session } = h;
  await session.bindExtensions({ mode: 'rpc' });
  let starts = 0;
  onReload(h, pi => {
    pi.on('input', async () => { entered.resolve(); await release.promise; });
    pi.on('session_start', () => { starts++; });
  });
  const receipts: string[] = [];
  const rpc = { source: 'rpc' as const, preflightResult: (result: string) => receipts.push(result) };
  let turn: Promise<void> | undefined;
  const pending = session.reload({ async beforeSessionStart() {
    turn = session.prompt('in flight', rpc);
    await release.promise;
  } });
  await entered.promise;
  const waiting = session.prompt('waiting', rpc);
  const replacement = session.reload.bind(session);
  session.reload = replacement;
  session.dispose();
  await waiting;
  assert.deepEqual(receipts, ['handled']);
  release.resolve();
  await assert.rejects(pending, /closed session/);
  await turn;
  assert.deepEqual(receipts, ['handled', 'handled']);
  assert.equal(starts, 0);
  assert.equal(boundToolExecution(session), undefined);
  assert.equal(h.settingsManager.getRetryEnabled(), false);
  assert.equal(session.reload, replacement, 'disposal must not undo a later wrapper');
});

test('disposed session startup callbacks lose only their own permission to send', async t => {
  const release = Promise.withResolvers<void>();
  const other = await createHarness({ host: { transport: 'rpc' } });
  t.after(other.cleanup);
  await other.session.bindExtensions({ mode: 'rpc' });
  let pending: Promise<unknown[]> | undefined;
  const h = await createHarness({ host: { transport: 'rpc' }, extensionFactories: [pi => {
    pi.on('session_start', () => {
      pending = release.promise.then(() => Promise.all([
        h.session.steer('abandoned'), other.session.steer('current'),
      ]));
    });
  }] });
  t.after(() => { release.resolve(); h.cleanup(); });
  await h.session.bindExtensions({ mode: 'rpc' });
  h.session.dispose();
  release.resolve();
  assert.deepEqual(await pending, ['handled', 'queued']);
  await assert.rejects(h.session.bindExtensions({ mode: 'rpc' }), /closed session/);
  assert.equal(boundToolExecution(h.session), undefined);
  assert.equal(h.session.agent.hasQueuedMessages(), false);
  assert.deepEqual(other.session.getSteeringMessages(), ['current']);
});

for (const [owner, slot] of [
  ['session', 'dispose'], ['session', 'clearQueue'], ['agent', 'continue'],
  ['session', '_emit'], ['agent', 'createLoopConfig'],
] as const) test(`host installation rolls back every earlier hook if Pi refuses ${owner}.${slot}`, async t => {
  // Use Pi's native harness so no host policy exists before the fault.
  const { createHarness } = await import('../pi/packages/coding-agent/test/suite/harness.ts');
  const { bindHostSession } = await import('../engine/host-session.ts');
  const raw = await createHarness({ tools: [] });
  t.after(() => raw.cleanup());
  const { session } = raw;
  const { agent } = session;
  const target = owner === 'session' ? session : agent;
  const previous = Object.getOwnPropertyDescriptor(target, slot);
  const capture = () => [session, agent].map(object => Object.entries(Object.getOwnPropertyDescriptors(object))
    .filter(([, entry]) => typeof entry.value === 'function'));
  const original = capture();
  Object.defineProperty(target, slot, { value: Reflect.get(target, slot), writable: false, configurable: true });
  const locked = capture();
  assert.throws(() => bindHostSession(session, { transport: 'rpc' }));
  assert.deepEqual(capture(), locked, 'partial installation leaked methods');
  if (previous) Object.defineProperty(target, slot, previous);
  else Reflect.deleteProperty(target, slot);
  assert.deepEqual(capture(), original);

  const nativePrompt = session.prompt;
  bindHostSession(session, { transport: 'rpc' });
  assert.notEqual(session.prompt, nativePrompt, 'the refused session must still be bindable');
  const installed = capture();
  bindHostSession(session, { transport: 'rpc' });
  assert.deepEqual(capture(), installed);
  raw.faux.setResponses([fauxAssistantMessage('bound once')]);
  await session.prompt('retry the installation');
  assert.deepEqual(getUserTexts(raw), ['retry the installation']);
});

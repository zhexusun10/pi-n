import assert from 'node:assert/strict';
import test from 'node:test';
import { fauxAssistantMessage } from '../pi/packages/ai/src/index.ts';
import { boundToolExecution } from '../engine/tool-execution.ts';
import { createHarness } from './fixtures/pi-session.ts';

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
  const hooks = () => [runner.emit, runner.emitMessageEnd, runner.emitToolResult, session.agent.prepareRequest, session.reload];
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

  runner.reportUnhandledMcpServers = report;
  await session.bindExtensions({});
  assert.ok(boundToolExecution(session)?.accepting, 'Pi retained RPC mode for the retry');
  assert.equal(settingsManager.getRetryEnabled(), true);
  session.dispose();
  assert.deepEqual(hooks(), native);
  assert.equal(settingsManager.getRetryEnabled(), false);
});

test('input from a failed startup cannot launch under an overlapping successful RPC binding', { timeout: 10000 }, async t => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let turn: Promise<void> | undefined;
  const h = await createHarness({ tools: [], extensionFactories: [pi => {
    pi.on('input', async () => { entered.resolve(); await release.promise; });
    pi.on('session_start', async () => {
      if (turn) return;
      turn = h.session.prompt('abandoned', { source: 'rpc' });
      await finish.promise;
    });
  }] });
  t.after(() => { finish.resolve(); release.resolve(); h.cleanup(); });
  const { session } = h;
  const runner = session.extensionRunner;
  const report = runner.reportUnhandledMcpServers;
  let requests = 0;
  h.setResponses([() => { requests++; return fauxAssistantMessage('done'); }]);
  const initial = session.bindExtensions({ mode: 'rpc' });
  await entered.promise;
  await session.bindExtensions({ mode: 'rpc' });
  runner.reportUnhandledMcpServers = () => { throw new Error('first bind failed'); };
  finish.resolve();
  await assert.rejects(initial, /first bind failed/);
  runner.reportUnhandledMcpServers = report;
  release.resolve();
  await turn;
  assert.equal(h.eventsOfType('agent_start').length, 0, 'the old input hook no longer owns a launch');
  assert.equal(requests, 0);
  await session.prompt('current', { source: 'rpc' });
  assert.equal(requests, 1);
});

test('a failed startup cannot enqueue late Steers or Follow-ups after a retry', { timeout: 10000 }, async t => {
  const release = Promise.withResolvers<void>();
  let stale: Promise<unknown[]> | undefined;
  const h = await createHarness({ host: { transport: 'rpc' }, extensionFactories: [pi => {
    pi.on('input', async event => { if (event.text.startsWith('stale')) await release.promise; });
    pi.on('session_start', () => {
      stale ??= Promise.all([h.session.steer('stale steer'), h.session.followUp('stale follow-up')]);
    });
  }] });
  t.after(() => { release.resolve(); h.cleanup(); });
  const { session } = h;
  const runner = session.extensionRunner;
  const report = runner.reportUnhandledMcpServers;
  runner.reportUnhandledMcpServers = () => { throw new Error('startup failed'); };
  await assert.rejects(session.bindExtensions({ mode: 'rpc' }), /startup failed/);
  runner.reportUnhandledMcpServers = report;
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
  const runner = session.extensionRunner;
  const report = runner.reportUnhandledMcpServers;
  const { modelRuntime } = session;
  const { hasConfiguredAuth, checkAuth } = modelRuntime;
  modelRuntime.hasConfiguredAuth = () => false;
  modelRuntime.checkAuth = async () => { entered.resolve(); await release.promise; return { type: 'api_key' }; };
  runner.reportUnhandledMcpServers = () => { throw new Error('startup failed'); };
  await assert.rejects(session.bindExtensions({ mode: 'rpc' }), /startup failed/);
  runner.reportUnhandledMcpServers = report;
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
  session.extensionRunner.reportUnhandledMcpServers = () => { throw new Error('startup failed'); };
  await assert.rejects(session.bindExtensions({ mode: 'rpc' }), /startup failed/);
  release.resolve();
  await deferred;
  assert.deepEqual(dispositions, ['handled', 'handled', 'handled']);
  assert.equal(session.agent.hasQueuedMessages(), false);
  assert.equal(h.eventsOfType('agent_start').length, 0);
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

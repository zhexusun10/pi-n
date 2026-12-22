import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { analyzeModules, engineProgram, inspectEngine, reportDiagnostics, sourceModules } from './architecture-metrics.mjs';

// Share compiler resolution across checks without loading the working engine
// when running only a synthetic fixture.
let program, inspection;
const workingProgram = () => program ??= engineProgram();
const engine = () => inspection ??= inspectEngine(workingProgram());

test('the engine type-checks against the pinned Pi sources', () => {
  reportDiagnostics(ts.getPreEmitDiagnostics(workingProgram()));
});

test('private Pi members stay inside the reviewed compatibility operations', () => {
  const { violations, unused, members } = engine();
  assert.deepEqual(violations, []);
  assert.deepEqual(unused, [], 'Remove exceptions for private members the host no longer uses');
  assert.ok(members.length <= 17, 'Do not expand the reviewed Pi surface beyond 6c4890da');
});

test('computed engine imports stay limited to the isolated Pi CLI and manager URLs', () => {
  // The literal graph cannot follow computed imports. Only these reviewed
  // links need a separate module identity from the extension's native SDK.
  for (const [file, argument] of engine().computedImports) {
    assert.equal(file, 'engine/pi-compat.ts', file + ': use a literal import');
    assert.ok(['entry', 'hostModule(servicesPath)', "hostModule('core/session-manager.ts')",
      "hostModule('core/package-manager.ts')"].includes(argument), 'Unreviewed Pi CLI link: ' + argument);
  }
});

test('extension lookups cannot recover a full Pi session from a manager or runner key', () => {
  assert.deepEqual(engine().sites.managerToSession, [], 'Expose a scoped query or action instead');
});

test('only the session host may replace Pi session disposal, bind or reload', () => {
  const { sessionBind, sessionReload, sessionDispose } = engine().sites;
  for (const sites of [sessionBind, sessionReload, sessionDispose]) {
    assert.deepEqual(sites.filter(file => file !== 'engine/host-session.ts'), []);
  }
  assert.ok(sessionDispose.length <= 1, 'Bind disposal once, not once per service');
});

test('queue modes and tool selection stay with the queue adapter and registry respectively', () => {
  const { steeringMode, followUpMode, setActiveTools, selectedTools } = engine().sites;
  assert.deepEqual([...steeringMode, ...followUpMode].filter(file => file !== 'engine/queue-access.ts'), []);
  assert.deepEqual([...setActiveTools, ...selectedTools].filter(file => file !== 'engine/tool-registry.ts'), []);
});

test('only the queue adapter can edit raw Pi lanes or synchronize their display', () => {
  assert.deepEqual(engine().queueAccess.filter(([file]) => file !== 'engine/queue-access.ts'), []);
});

test('tool observation gives evidence an opaque loop key and display ID, not the live binding', async () => {
  const { runToolLoop, toolObservation } = await import('../engine/tool-scope.ts');
  const registry = {}, ctx = { modelRegistry: registry };
  const binding = { raw: 'native', id: 'display' };
  const channel = { active: { binding: () => binding, uis: new WeakMap() } };
  runToolLoop(registry, channel, undefined, () => {
    const { key, ...evidence } = toolObservation(ctx, binding.raw);
    assert.deepEqual(evidence, { id: binding.id, promoted: false, background: false });
    assert.notEqual(key, registry);
    assert.equal(toolObservation(ctx, binding.raw).key, key);
    runToolLoop(registry, channel, undefined, () => assert.notEqual(toolObservation(ctx, binding.raw).key, key));
    assert.equal(toolObservation({ modelRegistry: {} }, binding.raw).id, binding.raw);
    delete channel.active;
    assert.equal(toolObservation(ctx, binding.raw).id, binding.raw);
  });
});

test('Pi import targets distinguish type-only references, pinned aliases and nested indexes', () => {
  const snapshot = new Map([
    ['engine/pi-compat.ts', `
      export type { Agent } from '../pi/packages/agent/src/index.ts';
      export { Agent as PinnedAgent } from '@earendil-works/pi-agent-core';
      export type * from '../pi/packages/ai/src/index.ts';
      type Main = typeof import('../pi/packages/coding-agent/src/main.ts');
      const path = '../pi/packages/coding-agent/src/config.ts';
      import(path);
    `],
    ['engine/pi-provider-compat.ts', `
      import type { Config } from '../pi/packages/coding-agent/src/extensions/mcp/index.ts';
      import('../pi/packages/coding-agent/src/extensions/mcp/index.ts?host');
    `],
  ]);
  const { metrics } = analyzeModules(sourceModules({ snapshot }));
  assert.deepEqual(metrics.piImports, {
    targets: 4, nonRootTargets: 2, runtimeTargets: 2, runtimeNonRootTargets: 1,
  });
});

test('historical engine and browser resolution cannot borrow new working modules', () => {
  const snapshot = new Map([
    ['engine/archive.ts', "import './host-session.ts'; import '../src/types.ts'; import '../src/old/index.ts';"],
    ['src/old/index.ts', "import '@/services/apiContract.generated';"],
  ]);
  const archived = engineProgram(snapshot);
  assert.ok(archived.getSourceFile('src/old/index.ts'));
  assert.equal(archived.getSourceFile('engine/host-session.ts'), undefined);
  assert.equal(archived.getSourceFile('src/types.ts'), undefined);
  const { edges } = analyzeModules(sourceModules({ snapshot, program: archived }));
  assert.deepEqual(edges, new Map([
    ['engine/archive.ts', new Set(['src/old/index.ts'])],
    ['src/old/index.ts', new Set()],
  ]));
});

test('engine metrics resolve private keys, session returns and aliased or chained writes', () => {
  const files = new Map([
    ['pi/packages/example.d.ts', `
      declare class Agent { steer(): void; clearAllQueues(): void }
      declare class AgentSession {
        protected hidden: string; dispose(): void; reload(): void; bindExtensions(): void;
        agent: Agent; clearQueue(): void; steer(): void; private _emitQueueUpdate(): void;
      }
      declare function lookup(manager: object): AgentSession | undefined;
      declare function narrow(manager: object): { hidden: string; dispose(): void };
      declare function preserve(session: AgentSession): AgentSession;
      declare const agent: { steeringMode: string; followUpMode: string };
      declare const api: { setActiveTools(): void };
    `],
    ['engine/pi-compat.ts', `
      function bindPiQueue(session: AgentSession, hooks: { post(): void }) {
        hooks.post();
        return { sync() { session['_emitQueueUpdate'](); } };
      }
      function bypass(session: AgentSession) { session['_emitQueueUpdate'](); }
    `],
    ['engine/example.ts', `
      const key = 'hidden';
      const owner = lookup({})!;
      const part = narrow({});
      owner[key];
      part[key];
      preserve(owner)['dispose'] = part.dispose;
      owner.bindExtensions = part.dispose;
      const method = 'reload';
      owner[method] = part.dispose;
      part.dispose = () => {};
      type Enqueue = Agent['steer'];
      owner.steer();
      const post = owner.agent.steer;
      const { clearAllQueues: clear } = owner.agent;
      const wipe = 'clearQueue';
      owner[wipe] = () => {};
      const bind = bindPiQueue;
      bind(owner, { post() {} }).sync();
      ({ sync() {}, steer() {} }).steer();
      agent.steeringMode = agent['followUpMode'] = 'all';
      const select = api.setActiveTools;
      select();
      import('./literal');
      import(key);
      require('./' + key);
    `],
  ]);
  const options = { noLib: true, types: [], strict: true };
  const host = ts.createCompilerHost(options);
  host.readFile = path => files.get(path);
  const { members, violations, sites, computedImports, queueAccess } = inspectEngine(ts.createProgram([...files.keys()], options, host));
  assert.deepEqual(queueAccess.map(([, name]) => name).sort(), [
    'Agent.clearAllQueues', 'Agent.steer', 'AgentSession._emitQueueUpdate', 'AgentSession.clearQueue', 'bindPiQueue', 'sync',
  ]);
  assert.deepEqual(computedImports, [['engine/example.ts', 'key'], ['engine/example.ts', "'./' + key"]]);
  assert.deepEqual(members, ['AgentSession._emitQueueUpdate', 'AgentSession.hidden']);
  assert.equal(violations.length, 1);
  for (const group of [sites.managerToSession, sites.sessionBind, sites.sessionReload, sites.sessionDispose,
    sites.steeringMode, sites.followUpMode, sites.setActiveTools]) {
    assert.deepEqual(group, ['engine/example.ts']);
  }
});

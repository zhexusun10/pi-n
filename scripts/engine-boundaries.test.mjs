import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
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
  assert.ok(members.length <= 12, 'Keep display notifications on public snapshots and draft storage on Pi factories');
});

test('Pi inheritance is limited to the reviewed renderer overrides and protected calls', () => {
  const { inheritanceViolations, unusedInheritance } = engine();
  assert.deepEqual(inheritanceViolations, []);
  assert.deepEqual(unusedInheritance, [], 'Remove obsolete renderer grants');
});

test('public Pi methods and callbacks are replaced only by reviewed operations', () => {
  const { overrideViolations, unusedOverrides } = engine();
  assert.deepEqual(overrideViolations, []);
  assert.deepEqual(unusedOverrides, [], 'Remove obsolete public override grants');
});

test('temporary method guards restore only their own changes, including after partial installation', async () => {
  const { overrideMethods } = await import('../engine/contracts/instance-methods.ts');
  const instance = Object.create({ first: () => 1 });
  Object.defineProperty(instance, 'second', { value: () => 2, writable: true });
  const original = Object.getOwnPropertyDescriptor(instance, 'second');
  const restore = overrideMethods(instance, { first: () => 3, second: () => 4 });
  assert.equal(instance.first(), 3);
  assert.equal(instance.second(), 4);
  instance.first = () => 5;
  restore();
  assert.equal(instance.first(), 5, 'a later owner must survive release');
  assert.deepEqual(Object.getOwnPropertyDescriptor(instance, 'second'), original);
  delete instance.first;
  Object.defineProperty(instance, 'second', { writable: false });
  assert.throws(() => overrideMethods(instance, { first: () => 6, second: () => 7 }));
  assert.equal(Object.hasOwn(instance, 'first'), false);
  assert.equal(instance.first(), 1);
  assert.throws(() => overrideMethods(instance, { missing: () => 0 }), /Unsupported host method/);
});

test('computed engine imports stay limited to isolated Pi links and the extracted Planner', async () => {
  // The literal graph cannot follow isolated CLI URLs or Rust's extracted
  // Planner. User extensions still go through Pi's virtual module loader.
  assert.deepEqual([...engine().computedImports].sort(), [
    ['engine/pi-cli-compat.ts', 'entry'],
    ['engine/pi-cli-compat.ts', 'serviceEntry'],
    ['engine/pi-cli-compat.ts', 'hostPackages'],
    ['engine/pi-history-compat.ts', 'hostSessions'],
    ['engine/pi-compat.ts', 'entry'],
  ].sort());
  const { cliLinks, hostSessions, hostPackages } = await import('../engine/pi-host-urls.ts');
  const { deriveCliLinks } = await import('./pi-cli-graph.mjs');
  const { lock } = await import('./pi-baseline.mjs');
  assert.deepEqual(lock.cliLinks, deriveCliLinks(), 'Regenerate Pi host links with pi:adopt and review the factory paths');
  const bindings = new URL('../engine/pi-cli-services.ts', import.meta.url).href;
  const { entry, serviceEntry, redirects } = cliLinks(bindings);
  const base = new URL('../pi/packages/coding-agent/src/', import.meta.url).href;
  const targets = new Set();
  for (const [parent, links] of redirects) {
    assert.ok(parent.startsWith(base) && parent.endsWith('?pi-n'), 'Non-host importer: ' + parent);
    for (const [target, { url }] of links) {
      assert.ok(target.startsWith(base) && existsSync(new URL(target)), 'Missing pinned Pi link: ' + target);
      assert.ok(url === bindings || url === target + '?pi-n');
      targets.add(url);
    }
  }
  for (const url of [entry, serviceEntry]) assert.ok(redirects.has(url), 'Unlinked CLI root: ' + url);
  for (const url of [bindings, hostSessions, hostPackages]) assert.ok(targets.has(url), 'Missing host factory: ' + url);
});

test('CLI links follow new transitive factory consumers without redirecting SDK or type imports', async () => {
  const { deriveCliLinks } = await import('./pi-cli-graph.mjs');
  const files = {
    'main.ts': `
      import { createAgentSessionServices } from './core/agent-session-services.ts';
      import { SessionManager } from './core/session-manager.ts';
      import { ModelRuntime } from './core/model-runtime.ts';
      import { start } from './cli/helper.ts';
      import './index.ts';
      import './extensions/index.ts';
      import './unrelated.ts';
    `,
    'core/agent-session-services.ts': "import { SettingsManager } from './settings-manager.ts'; import './sdk.ts';",
    'cli/helper.ts': "export { start } from './nested.ts';",
    'cli/nested.ts': "import { DefaultPackageManager as Local } from '../core/package-manager.ts';",
    'unrelated.ts': `
      import type { DefaultPackageManager } from './core/package-manager.ts';
      import { CredentialSynchronizationError, type ModelRuntime } from './core/model-runtime.ts';
    `,
  };
  const graph = () => deriveCliLinks(name => files[name]);
  assert.deepEqual(graph(), {
    'main.ts': ['cli/helper.ts', 'core/agent-session-services.ts', 'core/model-runtime.ts', 'core/session-manager.ts'],
    'cli/helper.ts': ['cli/nested.ts'],
    'cli/nested.ts': ['core/package-manager.ts'],
    'core/agent-session-services.ts': ['core/settings-manager.ts'],
  });
  files['cli/helper.ts'] = "const load = () => import('./nested.ts');";
  assert.throws(graph, /lazy Pi CLI binding/);
  files['cli/helper.ts'] = "const path = './nested.ts'; const load = () => import(path);";
  assert.throws(graph, /computed Pi CLI import/);
  for (const source of [
    "import { DefaultPackageManager } from '../index.ts';",
    "import * as sdk from '@earendil-works/pi-coding-agent';",
    "const load = () => import('../index.ts');",
  ]) {
    files['cli/helper.ts'] = source;
    assert.throws(graph, /factory through SDK/);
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

test('only the pinned queue binding installs Pi input methods and the installer has no dependencies', () => {
  const members = ['Agent.steer', 'Agent.followUp', 'Agent.clearSteeringQueue',
    'Agent.clearFollowUpQueue', 'AgentSession.clearQueue'];
  assert.deepEqual(engine().queueInstalls.slice().sort(), members.map(name =>
    ['engine/pi-session-compat.ts#bindPiQueue', name]).sort());
  const installer = ts.createSourceFile('instance-methods.ts',
    readFileSync(new URL('../engine/contracts/instance-methods.ts', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest);
  assert.deepEqual(installer.statements.filter(ts.isImportDeclaration), []);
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

test('renderer grants allow direct super calls, not state, method references or other operations', () => {
  const files = new Map([
    ['pi/packages/tui.d.ts', `
      declare class TuiBase { start(): void; }
      declare class TuiMainScreen extends TuiBase {
        protected stopped: boolean;
        protected doRender(): void;
        protected resetRenderState(): void;
      }
    `],
    ['engine/virtual-terminal.ts', `
      function createSessionScreen() {
        class Screen extends TuiMainScreen {
          start() { super.start(); }
          protected doRender() {
            super.resetRenderState();
            super.doRender();
            this.stopped;
            this.resetRenderState();
            const method = super.doRender;
          }
        }
      }
      function other() {
        class Screen extends TuiMainScreen {
          start() {}
          protected doRender() { super.doRender(); }
        }
      }
    `],
  ]);
  const options = { noLib: true, types: [], strict: true };
  const host = ts.createCompilerHost(options);
  host.readFile = path => files.get(path);
  const { violations, inheritanceViolations, unusedInheritance } =
    inspectEngine(ts.createProgram([...files.keys()], options, host));
  assert.deepEqual(unusedInheritance, []);
  assert.deepEqual(violations.map(site => site.split(' ')[1]), [
    'TuiMainScreen.stopped', 'TuiMainScreen.resetRenderState', 'TuiMainScreen.doRender',
  ]);
  assert.deepEqual(inheritanceViolations.map(site => site.split(' ')[1]), [
    'override:TuiBase.start', 'override:TuiMainScreen.doRender', 'super:TuiMainScreen.doRender',
  ]);
});

test('engine metrics resolve private keys, session returns and aliased or chained writes', () => {
  const files = new Map([
    ['pi/packages/example.d.ts', `
      declare class Agent { steer(): void; clearAllQueues(): void }
      declare class ModelRuntime {
        getModel(): void; getModels(): void; getAllModels(): void; streamSimple?: () => void;
      }
      interface ObjectConstructor { assign(target: object, source: object): object }
      declare const Object: ObjectConstructor;
      declare namespace Reflect { function set(object: object, key: string, value: unknown): void }
      declare class AgentSession {
        protected hidden: string; dispose(): void; reload(): void; bindExtensions(): void;
        agent: Agent; clearQueue(): void; steer(): void; private _steeringMessages: string[];
        private _startRun(): void; private _emit(): void;
      }
      declare namespace Reflect { function get(object: object, key: string): unknown }
      declare function lookup(manager: object): AgentSession | undefined;
      declare function narrow(manager: object): { hidden: string; dispose(): void };
      declare function preserve(session: AgentSession): AgentSession;
      declare const agent: { steeringMode: string; followUpMode: string };
      declare const api: { setActiveTools(): void };
    `],
    ['engine/pi-session-compat.ts', `
      function bindPiQueue(session: AgentSession, hooks: { post(): void }) {
        hooks.post();
        return { sync() { session['_steeringMessages']; } };
      }
      function piNestedTools(session: AgentSession) {
        session['_emit']();
        session['_startRun']();
        const key = '_steeringMessages';
        Reflect.get(session, key);
      }
    `],
    ['engine/pi-compat.ts', `
      function piNestedTools(session: AgentSession) { session['_emit'](); }
    `],
    ['engine/contracts/instance-methods.ts', 'declare function overrideMethods(target: object, methods: object): void;'],
    ['engine/pi-provider-compat.ts', `
      function createPiNModelRuntime(runtime: ModelRuntime) {
        runtime.getModel = () => {}; // reviewed for this operation only
      }
      function other(runtime: ModelRuntime) {
        const install = overrideMethods;
        install(runtime, { getModel() {} });
        Object.assign(runtime, { getModels() {} });
        const name = 'getAllModels';
        Reflect.set(runtime, name, () => {});
        delete runtime.streamSimple;
        const native = runtime.getModel;
        native(); // no write
      }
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
      Reflect.get(owner, method); // An inspected method is not another lifecycle write.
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
  const { members, violations, sites, computedImports, queueAccess, overrideViolations } =
    inspectEngine(ts.createProgram([...files.keys()], options, host));
  // A source comparison across the installer move must still inspect
  // aliases at the typed call site in the historical tree.
  files.set('engine/instance-methods.ts', files.get('engine/contracts/instance-methods.ts'));
  files.delete('engine/contracts/instance-methods.ts');
  const historical = inspectEngine(ts.createProgram([...files.keys()], options, host));
  assert.deepEqual(historical.overrideViolations, overrideViolations);
  assert.deepEqual(overrideViolations.filter(site => site.includes('ModelRuntime.')).map(site => site.split(' ')[1]).sort(), [
    'ModelRuntime.getAllModels', 'ModelRuntime.getModel', 'ModelRuntime.getModels', 'ModelRuntime.streamSimple',
  ]);
  assert.deepEqual(queueAccess.map(([, name]) => name).sort(), [
    'Agent.clearAllQueues', 'Agent.steer', 'AgentSession._steeringMessages', 'AgentSession.clearQueue', 'bindPiQueue', 'sync',
  ]);
  assert.deepEqual(computedImports, [['engine/example.ts', 'key'], ['engine/example.ts', "'./' + key"]]);
  assert.deepEqual(members, ['AgentSession._emit', 'AgentSession._startRun', 'AgentSession._steeringMessages', 'AgentSession.hidden']);
  assert.deepEqual(violations.map(site => site.replace(/:\d+ /, ' ')).sort(), [
    'engine/example.ts AgentSession.hidden',
    'engine/pi-compat.ts AgentSession._emit',
    'engine/pi-session-compat.ts AgentSession._startRun',
    'engine/pi-session-compat.ts AgentSession._steeringMessages',
  ]);
  for (const group of [sites.managerToSession, sites.sessionBind, sites.sessionReload, sites.sessionDispose,
    sites.steeringMode, sites.followUpMode, sites.setActiveTools]) {
    assert.deepEqual(group, ['engine/example.ts']);
  }
});

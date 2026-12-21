import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { engineProgram, inspectEngine, reportDiagnostics } from './architecture-metrics.mjs';

// Share compiler resolution, including the pinned Pi sources, across checks.
const program = engineProgram();
let inspection;
const engine = () => inspection ??= inspectEngine(program);

test('the engine type-checks against the pinned Pi sources', () => {
  reportDiagnostics(ts.getPreEmitDiagnostics(program));
});

test('private Pi members stay inside the reviewed compatibility operations', () => {
  const { violations, unused, members } = engine();
  assert.deepEqual(violations, []);
  assert.deepEqual(unused, [], 'Remove exceptions for private members the host no longer uses');
  assert.ok(members.length <= 17, 'Do not expand the reviewed Pi surface beyond 6c4890da');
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

test('engine metrics resolve private keys, session returns and aliased or chained writes', () => {
  const files = new Map([
    ['pi/packages/example.d.ts', `
      declare class AgentSession { protected hidden: string; dispose(): void; reload(): void; bindExtensions(): void }
      declare function lookup(manager: object): AgentSession | undefined;
      declare function narrow(manager: object): { hidden: string; dispose(): void };
      declare function preserve(session: AgentSession): AgentSession;
      declare const agent: { steeringMode: string; followUpMode: string };
      declare const api: { setActiveTools(): void };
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
      agent.steeringMode = agent['followUpMode'] = 'all';
      const select = api.setActiveTools;
      select();
    `],
  ]);
  const options = { noLib: true, types: [], strict: true };
  const host = ts.createCompilerHost(options);
  host.readFile = path => files.get(path);
  const { members, violations, sites } = inspectEngine(ts.createProgram([...files.keys()], options, host));
  assert.deepEqual(members, ['AgentSession.hidden']);
  assert.equal(violations.length, 1);
  for (const group of [sites.managerToSession, sites.sessionBind, sites.sessionReload, sites.sessionDispose,
    sites.steeringMode, sites.followUpMode, sites.setActiveTools]) {
    assert.deepEqual(group, ['engine/example.ts']);
  }
});

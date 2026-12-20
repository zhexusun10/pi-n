import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deduceRouteType, resolveRunRouteType } from '../src/services/executionRoute.ts';

test('persisted graph route cannot auto-approve a single task node as serial', () => {
  const graph = { nodes: [{ id: 'task', task: 'test' }], edges: [] };
  assert.equal(deduceRouteType({ graph, planType: 'graph' }), 'graph');
  assert.equal(deduceRouteType({ graph, planType: 'serial' }), 'serial');
  assert.equal(deduceRouteType({ graph }), 'undecided', 'routing is explicit');
  assert.equal(deduceRouteType({ graph: { ...graph, nodes: [{ id: 'worker' }] } }), 'undecided');
  assert.equal(deduceRouteType({ graph: { ...graph, nodes: [] } }), 'undecided');
});

test('incomplete recovery uses committed route evidence without graph-shape inference', () => {
  const graph = { nodes: [{ id: 'task', task: 'Review' }], edges: [] };
  assert.equal(deduceRouteType({ graph, events: [{ type: 'routed', plan_type: 'graph' }] }), 'graph');
  assert.equal(deduceRouteType({ graph, planType: 'undecided', events: [{ type: 'routed', plan_type: 'graph' }] }), 'graph');
  assert.equal(deduceRouteType({ graph, planning: { planType: 'graph' } }), 'graph');
  assert.equal(deduceRouteType({ graph: { ...graph, nodes: [{ id: 'a' }, { id: 'b' }] }, planType: 'undecided' }), 'undecided');
  assert.equal(deduceRouteType({ graph, planType: 'serial', events: [{ type: 'routed', plan_type: 'graph' }] }), 'serial',
    'the persisted route remains authoritative');
});

test('resolveRunRouteType prefers active route, then cached snapshot, then persisted run mode', () => {
  assert.equal(
    resolveRunRouteType({ runId: 'run-1', activeRunId: 'run-1', activeRouteType: 'serial', runMode: 'graph' }),
    'serial'
  );
  assert.equal(
    resolveRunRouteType({
      runId: 'run-2',
      activeRunId: 'run-1',
      activeRouteType: 'serial',
      cachedSnapshot: { planType: 'graph', events: [] },
      runMode: 'serial',
    }),
    'graph'
  );
  assert.equal(
    resolveRunRouteType({ runId: 'run-3', activeRunId: 'run-1', activeRouteType: 'graph', runMode: 'serial' }),
    'serial'
  );
  assert.equal(
    resolveRunRouteType({ runId: 'run-4', activeRunId: 'run-1', activeRouteType: 'graph' }),
    'undecided'
  );
});



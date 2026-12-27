import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Use the same Graph IR and admission path as a Planner-created private graph.
export async function privateGraph(api, { graph, config }) {
  const nodes = graph.nodes.map(node => ({ ...node, isolatedWorkspace: true }));
  const created = await api('save_graph', { graph: { ...graph, nodes }, config: { ...config, isolatedWorkspacesEnabled: true } });
  assert.equal(created.phase, 'awaiting_approval');
  assert.deepEqual(created.graph.nodes, nodes);
  const state = await api('load_run', { runId: created.runId });
  assert.equal(state.runId, created.runId);
  assert.deepEqual(state.graph.nodes, nodes);
  assert.equal(Object.hasOwn(state, 'privateBatch'), false);
  return state;
}

export async function readCurrentLaunch(path) {
  const record = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(record.schema, 1, 'native launch records use the current envelope');
  assert.ok(record.launch && Array.isArray(record.launch.ownedScopes), 'native launch ownership is explicit');
  return record.launch;
}

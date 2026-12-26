import assert from 'node:assert/strict';

// Each test starts with an empty runtime cache. Allow the same cold-start
// budget as shared-native-runtime on hosted Windows, not on recovery.
export const graphColdStartMs = process.platform === 'win32' ? 180_000 : 0;

export async function waitForGraphTools({ t, until, snapshot, started }, check, description, timeout) {
  const poll = condition => async () => {
    const state = await snapshot();
    const failed = state.executions.find(execution => execution.status === 'failed');
    assert.ok(!failed, `Graph launch failed: ${JSON.stringify(failed)}`);
    return condition(state);
  };

  if (graphColdStartMs) {
    // The first loopback request proves the private runtime is usable without
    // depending on backend log wording. Keep checking for failures throughout.
    const start = Date.now();
    await until(poll(started), 'Private Graph did not reach the loopback provider', graphColdStartMs);
    t.diagnostic(`Private Graph first request after approval: ${Date.now() - start}ms`);
  }
  return until(poll(check), description, timeout);
}

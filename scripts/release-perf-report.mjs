// node scripts/release-perf-report.mjs BASE_DIR [CANDIDATE_DIR]
// Read-only. Never pool reruns or trim a slow observation.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export function stats(values) {
  assert.ok(values.length && values.every(x => Number.isFinite(x) && x > 0), 'Missing or invalid measurement');
  const sorted = [...values].sort((a, b) => a - b);
  const rank = p => sorted[Math.ceil(sorted.length * p) - 1];
  return { n: values.length, min: sorted[0], p50: rank(.5), p95: rank(.95), max: sorted.at(-1), q3: rank(.75),
    iqr: +(rank(.75) - rank(.25)).toFixed(2) };
}

export function summarize(samples, pairs) {
  const runs = new Set();
  const executions = new Set();
  const clean = samples.filter((s, i) => {
    assert.ok(s.i === i + 1 && !s.error && Array.isArray(s.builds), 'Broken sample sequence');
    assert.deepEqual(s.rows.map(row => row.mode), ['cold', 'warm']);
    for (const row of s.rows) {
      assert.ok(row.runId && row.executionId && !runs.has(row.runId) && !executions.has(row.executionId),
        'Missing or repeated write evidence');
      runs.add(row.runId);
      executions.add(row.executionId);
      assert.ok(row.replayMs >= row.tailMs, 'Replay shorter than its tail visit');
    }
    assert.ok(s.rows[1].backendPeakBytes >= s.rows[0].backendPeakBytes, 'Process high water cannot decrease');
    return !s.builds.length;
  });
  assert.equal(clean.length, pairs);
  const metrics = {};
  const highOutliers = {};
  for (const mode of ['cold', 'warm']) {
    const rows = clean.map(s => s.rows.find(r => r.mode === mode));
    for (const name of ['startupMs', 'writeMs', 'switchMs', 'replayMs', 'tailMs', 'backendPeakBytes']) {
      const key = mode + '.' + name;
      const values = rows.map(r => r[name]);
      const summary = stats(values);
      metrics[key] = summary;
      highOutliers[key] = clean.filter((_, i) => values[i] > summary.q3 + 1.5 * summary.iqr).map(s => s.i);
    }
  }
  return { metrics, highOutliers, excludedBuildPairs: samples.filter(s => s.builds.length).map(s => s.i) };
}

export function compare(base, candidate) {
  const deltas = {};
  const repeat = [];
  for (const [key, value] of Object.entries(base)) {
    const next = candidate[key].p95;
    deltas[key] = +(100 * (next / value.p95 - 1)).toFixed(3);
    // Compare unrounded hundredths. Exactly +10% is not >10%.
    if (Math.round(next * 100) * 10 > Math.round(value.p95 * 100) * 11) repeat.push(key);
  }
  return { p95ChangePct: deltas, repeat };
}

async function load(dir) {
  const read = file => readFile(join(dir, file), 'utf8');
  const meta = JSON.parse(await read('seed.json'));
  const { pairs } = JSON.parse(await read('complete.json'));
  assert.ok(pairs === meta.pairs && pairs >= 30, 'Minimum 30 clean pairs per build');
  const raw = (await read('raw.jsonl')).trim().split('\n').map(JSON.parse);
  const { seed, head, node, windows, cpu, cores, chromium, piLockSha, git, probeSha } = meta;
  const conditions = { seed, head, node, windows, cpu, cores, chromium, piLockSha, git, probeSha };
  assert.ok(Object.values(conditions).every(Boolean), 'Missing host or fixture information');
  const { exeSha, assetsSha, media } = meta;
  const summary = summarize(raw, pairs);
  const clean = raw.filter(s => !summary.excludedBuildPairs.includes(s.i));
  const load = key => {
    const values = clean.map(s => s[key]);
    assert.ok(values.every(Number.isFinite), 'Missing CPU samples');
    return { min: Math.min(...values), mean: +(values.reduce((a, b) => a + b) / pairs).toFixed(1), max: Math.max(...values) };
  };
  return { conditions, release: { exeSha, assetsSha, media },
    prePairCpuPct: load('idleCpuPct'), pairCpuPct: load('cpuPct'), ...summary };
}

if (import.meta.main) {
  const [, , base, candidate] = process.argv;
  const baseline = await load(base);
  const report = { baseline };
  if (candidate) {
    report.candidate = await load(candidate);
    assert.deepEqual(baseline.conditions, report.candidate.conditions, 'Different measurement conditions');
    Object.assign(report, compare(baseline.metrics, report.candidate.metrics));
  }
  console.log(JSON.stringify(report, null, 2));
}

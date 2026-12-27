import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { answer, fixture, seed } from './fixtures/release-perf.mjs';
import { compare, stats, summarize } from './release-perf-report.mjs';

test('the isolated installation carries the release manifest for prewarm, not its environment', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pi-n-release-perf-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const runtime = join(root, 'runtime');
  for (const name of ['engine', 'scripts', 'pi', 'node_modules', 'backend/resources', 'dist']) {
    await mkdir(join(runtime, name), { recursive: true });
  }
  const manifest = '{"name":"fixture-release"}\r\n';
  await writeFile(join(runtime, 'package.json'), manifest);
  await writeFile(join(runtime, '.env'), 'UNEXPECTED=1');
  const { env } = await fixture(join(root, 'probe'), runtime, join(runtime, 'dist'));
  const install = env.PI_N_INSTALLATION_ROOT;
  assert.equal(await readFile(join(install, 'package.json'), 'utf8'), manifest);
  await assert.rejects(readFile(join(install, '.env')), { code: 'ENOENT' });
});

test('the replay seed has distinct markers, long fixed replies and a short control', () => {
  const replies = Array.from({ length: seed.turns }, (_, i) => answer('LONG-' + (i + 1)));
  assert.equal(new Set(replies).size, 64);
  assert.ok(replies.every(value => value.length > 2000));
  assert.equal(replies.filter(value => value.includes('BEGIN-LONG-1.')).length, 1);
  assert.ok(replies.at(-1).endsWith('ANSWER-LONG-64-END'));
  assert.ok(answer('SHORT').length < 100);
});

test('nearest ranks retain outliers; p95 at 30 is the second largest', () => {
  const values = [9000, ...Array.from({ length: 29 }, (_, i) => i + 1)];
  assert.deepEqual(stats(values), { n: 30, min: 1, p50: 15, p95: 29, max: 9000, q3: 23, iqr: 15 });
  assert.throws(() => stats([1, undefined]));
  assert.throws(() => stats([]));
});

test('build overlap excludes both visits, never mixes modes or hides broken visits', () => {
  const row = (mode, ms) => ({ mode, runId: mode + ms, executionId: mode + '-' + ms,
    startupMs: ms, writeMs: ms, switchMs: ms, tailMs: ms,
    replayMs: ms, backendPeakBytes: 4096 });
  const pair = (i, builds) => ({ i, builds, rows: [row('cold', 50 * i), row('warm', 20 * i)] });
  const samples = [pair(1, ['rustc']), pair(2, [])];
  const { metrics, excludedBuildPairs } = summarize(samples, 1);
  assert.deepEqual(excludedBuildPairs, [1]);
  assert.equal(metrics['warm.writeMs'].p50, 40);
  assert.equal(metrics['cold.writeMs'].p95, 100);
  const tail = [1, 2, 3, 4, 5].map(i => pair(i, []));
  tail.at(-1).rows[0].writeMs = 5000;
  const report = summarize(tail, 5);
  assert.deepEqual(report.highOutliers['cold.writeMs'], [5]);
  assert.equal(report.metrics['cold.writeMs'].p95, 5000);
  assert.throws(() => summarize(samples, 2));
  assert.throws(() => summarize([{ ...pair(1, []), error: 'bad action' }], 1));
  const reused = pair(1, []);
  reused.rows[1].executionId = reused.rows[0].executionId;
  assert.throws(() => summarize([reused], 1), /repeated write evidence/);
  samples[1].rows.pop();
  assert.throws(() => summarize(samples, 1));
});

test('retest is strictly above ten percent before rounding', () => {
  const baseline = { a: stats([13.2]), b: stats([10000]) };
  const next = { a: stats([14.52]), b: stats([11000.01]) };
  assert.deepEqual(compare(baseline, next).repeat, ['b']);
});

// Time the first real Provider/Auth catalog response in a fresh process, with
// a fresh Pi verification/compile cache and an isolated, offline agent dir.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { root } from './pi-baseline.mjs';

const [runsArg = '5', runtimeArg = root] = process.argv.slice(2);
const runs = Number(runsArg);
assert.ok(Number.isInteger(runs) && runs >= 1 && runs <= 20,
  'Usage: node scripts/probe-provider-startup.mjs [runs 1..20] [staged runtime directory]');
const runtime = resolve(runtimeArg);
const host = join(runtime, 'engine/provider-host.ts');
const scratch = await mkdtemp(join(tmpdir(), 'pi-n-provider-startup-'));
const hostEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(path|systemroot|windir|temp|tmp|tmpdir|pi_n_trusted_git)$/i.test(key)));

async function sample(index) {
  const isolated = join(scratch, String(index));
  await mkdir(isolated);
  const started = performance.now();
  const child = spawn(process.execPath, [host], {
    cwd: runtime,
    env: { ...hostEnv, HOME: isolated, USERPROFILE: isolated,
      PI_CODING_AGENT_DIR: join(isolated, 'agent'), PI_N_ISOLATED_PI_MODELS: '1', PI_OFFLINE: '1',
      PI_N_RUNTIME_CACHE_DIR: join(isolated, 'cache'), PI_N_BASELINE_CONTEXT: scratch },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  closed.catch(() => {});
  const lines = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdin.on('error', () => {});
  const timeout = setTimeout(() => child.kill(), 45000);
  try {
    const reply = once(lines, 'line').then(([line]) => ({ line, elapsed: performance.now() - started }));
    child.stdin.end('{"version":1,"operation":"catalog","refresh":false}\n');
    const { line, elapsed } = await Promise.race([reply, closed.then(([code]) => {
      throw new Error(`Provider/Auth exited before catalog (${code}): ${stderr}`);
    })]);
    assert.ok(JSON.parse(line).result?.models?.length, `Provider/Auth did not return a catalog: ${stderr}`);
    assert.equal((await closed)[0], 0, stderr);
    return Math.round(elapsed);
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed.catch(() => {});
    lines.close();
  }
}

try {
  const samples = [];
  for (let i = 0; i < runs; i++) samples.push(await sample(i));
  const sorted = [...samples].sort((a, b) => a - b);
  const medianMs = (sorted[Math.floor((runs - 1) / 2)] + sorted[Math.floor(runs / 2)]) / 2;
  console.log(JSON.stringify({ platform: process.platform, node: process.version, medianMs, samplesMs: samples }, null, 2));
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
}

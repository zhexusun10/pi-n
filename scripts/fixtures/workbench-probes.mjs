// Opt-in probes share the native HTTP admission fixture, including its
// isolated data root, loopback-only model and graceful shutdown.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Trigger all project spares at port bind, before the first Home has
// selected a role. Keep the two foreground claims concurrent in the pair
// case. Compare the first request AND the eventual background refill.
export function startupBursts(scenario, frames, completed, rounds) {
  assert.ok(Number.isInteger(rounds) && rounds >= 1 && rounds <= 50, 'PI_N_STARTUP_BURSTS');
  for (let i = 0; i < rounds; i++) {
    for (const pair of i % 2 ? [true, false] : [false, true]) {
      scenario('Startup contention ' + (pair ? 'pair ' : 'single ') + i, async ({
        t, start, open, select, read, api, config, plan, received, requests, starts, spares, stages, imports,
      }) => {
        const ready = performance.now();
        await read('save_config', { config: { ...config, maxParallel: 1, maxFeedback: 0 } });
        const acquire = async mode => {
          const ref = await select(await open(), mode);
          return { ref, ms: Math.round(performance.now() - ready) };
        };
        const direct = acquire('serial');
        const planner = pair ? acquire('graph') : undefined;
        const send = direct.then(({ ref }) => plan(ref, 'burst-' + randomUUID()).then(frames));
        const [{ runId }, other, selected] = await Promise.all([send, planner, direct]);
        if (other) await read('workbench_session', { operation: 'release', repository: config.repository, ...other.ref });
        await completed(api, runId, 1);
        assert.deepEqual(starts(), [runId]);
        assert.equal(requests.length, 1);
        assert.equal(requests[0].probe.session, runId);
        const directTrace = stages.get(runId);
        const plannerTrace = [...stages].find(([id]) => id !== runId)?.[1];
        // A ready spare consumed just before binding needs a second ready
        // notice. A joined import was never published as an idle spare.
        const replenished = (label, trace) => spares.filter(role => role === label).length >
          Number(trace?.bind_spare !== undefined);
        const idle = () => replenished('NodeAgent', directTrace) && replenished('Planner', plannerTrace);
        await t.waitFor(() => assert.ok(idle() || imports.some(item => item.failed),
          JSON.stringify({ spares, imports })), { timeout: 90_000 });
        t.diagnostic('burst-ms ' + JSON.stringify({ pair, port: Math.round(ready - start),
          direct: selected.ms, planner: other?.ms, first: Math.round(received[0] - ready),
          replenished: idle() ? Math.round(performance.now() - ready) : null, imports,
          startup: Object.keys(directTrace ?? {}).find(k => ['bind_spare', 'join_spare', 'spawn'].includes(k)) }));
        assert.ok(idle(), 'failed to replenish both spares');
      }, undefined, { timeout: 150_000, trace: true });
    }
  }
  if (process.platform === 'win32') {
    scenario('Graph file lease contention leaves SDK imports available', graphCopyLock, undefined,
      { trace: true, timeout: 270_000 });
  }
}

// Hold the exact byte range used by native_runtime_storage::lock_parent,
// not the runtime files themselves. A second backend copying Pi can hold
// this lock for much longer than the Direct spare's readiness deadline.
async function graphCopyLock({ t, read, open, select, source, config, requests, starts, spares, imports }) {
  const parent = join(source, '..', 'native');
  await mkdir(parent, { recursive: true });
  const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const locker = spawn(shell, ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $f = [IO.File]::Open($env:PI_N_TEST_LOCK, 'OpenOrCreate', 'ReadWrite', 'ReadWrite')
    try {
      $f.Lock(0,1)
      [Console]::WriteLine('locked')
      [Console]::ReadLine() | Out-Null
    } finally { $f.Dispose() }
  `], { env: { ...process.env, PI_N_TEST_LOCK: join(parent, '.native-runtime-cache.lock') }, windowsHide: true });
  const exit = once(locker, 'exit');
  let errors = '';
  locker.stderr.on('data', bytes => { errors += bytes; });
  const priming = () => imports.some(item => item.role === 'GraphRuntime');
  try {
    const [ok] = await Promise.race([once(locker.stdout, 'data', { signal: AbortSignal.timeout(10_000) }), exit]);
    assert.equal(String(ok).trim(), 'locked', errors);
    await read('save_config', { config: { ...config, maxParallel: 1, maxFeedback: 0 } });
    await t.waitFor(() => assert.ok(imports.some(item => item.role === 'GraphCopy') &&
      spares.includes('NodeAgent') && spares.includes('Planner')), { timeout: 60_000 });
    await select(await open());
    await t.waitFor(() => assert.equal(spares.filter(role => role === 'NodeAgent').length, 2), { timeout: 45_000 });
    assert.equal(priming(), false);
    assert.equal(locker.exitCode, null);
    assert.deepEqual(starts(), []);
    assert.equal(requests.length, 0);
  } finally {
    locker.stdin.end();
    await exit;
  }
  await t.waitFor(() => assert.ok(priming()), { timeout: 150_000 });
}

export function coldStarts(scenario, frames, completed, count) {
  assert.ok(Number.isInteger(count) && count >= 1 && count <= 50, 'PI_N_COLD_SAMPLES');
  const results = { serial: [], graph: [] };
  for (let i = 0; i < count; i++) {
    for (const mode of i % 2 ? ['graph', 'serial'] : ['serial', 'graph']) {
      scenario('Fresh backend first send ' + mode + ' ' + (i + 1), async ({
        t, start, open, select, plan, api, requests, received, stages, starts,
      }) => {
        const ready = performance.now();
        const selected = await select(await open(), mode);
        const send = performance.now();
        const { runId } = await frames(await plan(selected, 'cold-' + randomUUID(), { mode }));
        if (mode === 'serial') await completed(api, runId, 1);
        assert.deepEqual(starts(), [runId]);
        assert.equal(requests.length, 1);
        assert.equal(requests[0].probe.session, runId);
        const row = stages.get(runId);
        const route = ['spawn', 'join_spare', 'bind_spare'].find(key => row?.[key] !== undefined);
        assert.ok(route && row.imports > 0 && row.verify >= 0, JSON.stringify(row));
        const first = Math.round(received[0] - start);
        results[mode].push(first);
        t.diagnostic(mode + ' cold ms ' + JSON.stringify({ route, first, ready: Math.round(ready - start),
          select: Math.round(send - ready), send: Math.round(received[0] - send),
          verify: row.verify, imports: row.imports, prepare: row.prepare_imports,
          flush: row.compile_flush, extensions: row.bind_extensions, promotion: row.promote_input }));
        if (results[mode].length === count) {
          const sorted = results[mode].slice().sort((a, b) => a - b);
          t.diagnostic(mode + ' backend spawn → loopback ms ' + JSON.stringify({
            n: count, p50: sorted[Math.ceil(count * .5) - 1], p95: sorted[Math.ceil(count * .95) - 1],
          }));
        }
      }, undefined, { trace: true });
    }
  }
}

async function resources(pid) {
  if (process.platform === 'win32') {
    const command = '$p=Get-Process -Id ' + pid +
      ';@{threads=$p.Threads.Count;handles=$p.HandleCount;rssKiB=[int]($p.WorkingSet64/1024)}|ConvertTo-Json -Compress';
    return JSON.parse(execFileSync('powershell.exe', ['-NonInteractive', '-NoProfile', '-Command', command],
      { encoding: 'utf8', windowsHide: true, timeout: 10_000 }));
  }
  if (process.platform === 'linux') {
    const root = '/proc/' + pid;
    const status = await readFile(join(root, 'status'), 'utf8');
    return { threads: (await readdir(join(root, 'task'))).length, handles: (await readdir(join(root, 'fd'))).length,
      rssKiB: Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1]) };
  }
  return { rssKiB: Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' })) };
}

export async function stressHomes({ api, t, pid, source, read, post, open, select, display, starts, config }, rounds) {
  await writeFile(join(source, 'record-pids'), '');
  const other = join(source, '..', 'second-project');
  await mkdir(other);
  await writeFile(join(other, 'record-pids'), '');
  const held = await select(await select(await open(), 'graph'));
  const stable = await display(held);
  const count = async () => (await api('get_resident_processes')).workbenchSessions;
  assert.equal(await count(), 1);
  const samples = [];
  for (let i = 0; i < rounds; i++) {
    const retired = [];
    // Two independent windows, each with the same two repositories. Reverse
    // the selected roles and cleanup order each round.
    const windows = await Promise.all([0, 1].map(async window => {
      const leases = [];
      for (const [project, repository] of [source, other].entries()) {
        const leaseId = randomUUID();
        const mode = (window + project + i) % 2 ? 'graph' : 'serial';
        const base = await read('workbench_session', { operation: 'open', leaseId, repository });
        const selectRole = ref => read('workbench_session', { operation: 'select', repository,
          ...ref, mode, model: config.model, thinkingLevel: 'off' });
        const ref = await selectRole(await selectRole(base));
        const ui = await read('session_ui', { operation: 'home', repository, workbenchSessionId: ref.workbenchSessionId });
        const child = Number(ui.display[mode].find(row => row.key === 'pid')?.text);
        assert.ok(Number.isSafeInteger(child) && child > 0);
        process.kill(child, 0);
        retired.push(child);
        leases.push({ leaseId, repository, ref, mode });
      }
      return leases;
    }));
    assert.equal(new Set(retired).size, 4);
    assert.equal(await count(), 5);
    const [leaving, releasing] = i % 2 ? windows.reverse() : windows;
    await read('workbench_session', { operation: 'abandon', leaseIds: leaving.map(item => item.leaseId) });
    assert.equal(await count(), 3);
    for (const { repository, ref } of releasing) {
      await read('workbench_session', { operation: 'release', repository, ...ref });
    }
    for (const { repository, ref, mode } of windows.flat()) {
      const old = await post('workbench_session', { operation: 'select', repository, ...ref, mode });
      assert.equal((await old.json()).errorInfo.code, 'SESSION_NOT_FOUND');
    }
    await t.waitFor(async () => {
      assert.equal(await count(), 1);
      for (const child of retired) assert.throws(() => process.kill(child, 0), { code: 'ESRCH' });
    }, { timeout: 5000 });
    assert.deepEqual(await display(held), stable);
    if (i === 0 || i === rounds - 1 || (i + 1) % 5 === 0) {
      const sample = await resources(pid);
      t.diagnostic('round ' + (i + 1) + ' backend ' + JSON.stringify(sample));
      samples.push(sample);
    }
  }
  const kept = ['serial', 'graph'].map(mode => Number(stable[mode].find(row => row.key === 'pid')?.text));
  for (const child of kept) {
    assert.ok(Number.isSafeInteger(child) && child > 0);
    process.kill(child, 0);
  }
  await read('workbench_session', { operation: 'release', repository: source, ...held });
  await t.waitFor(async () => {
    assert.equal(await count(), 0);
    for (const child of kept) assert.throws(() => process.kill(child, 0), { code: 'ESRCH' });
  }, { timeout: 5000 });
  assert.deepEqual(starts(), []);
  // Allow transient HTTP/cache workers. One leaked reader or pipe per
  // selection still fails a long run. RSS is diagnostic (allocator-dependent).
  for (const metric of ['threads', 'handles']) {
    const first = samples[0][metric];
    if (first !== undefined) assert.ok(samples.at(-1)[metric] <= first + (metric === 'threads' ? 8 : 32), metric);
  }
}

export async function measureFirstTurns({ t, api, post, open, select, plan, frames, completed,
  deleteSettled, requests, stages, received, launches, spares, read, config }, count) {
  const grouped = new Map();
  // Controlled comparison: wait OUTSIDE the measured interval for a real
  // refill (as during user think time). The ordinary probe never waits.
  const requireSpare = process.env.PI_N_WORKBENCH_READY === '1';
  if (requireSpare) await read('save_config', { config: { ...config, maxParallel: 1, maxFeedback: 0 } });
  const used = { serial: 0, graph: 0 };
  const measure = async (mode, home) => {
    if (requireSpare) {
      const label = mode === 'serial' ? 'NodeAgent' : 'Planner';
      await t.waitFor(() => assert.ok(spares.filter(role => role === label).length > used[mode],
        label + ' spare was not replenished'), { timeout: 45_000 });
      used[mode]++;
    }
    const start = performance.now();
    const ref = home ? await select(await open(), mode) : undefined;
    const ready = performance.now();
    const selected = home ? await select(ref, mode) : {};
    const index = requests.length;
    const send = performance.now();
    const { runId } = await frames(await plan(selected, 'timing-' + randomUUID(), { mode }));
    if (mode === 'serial') await completed(api, runId, 1);
    assert.equal(requests.length, index + 1, 'expected exactly one inference');
    assert.ok(received[index] > send);
    await t.waitFor(() => assert.equal(launches.length, index + 1), { timeout: 3000 });
    // Keep prewarm hits separate from headless cold fallback. Never infer
    // which path ran from latency or from a spare being ready earlier.
    const launch = launches[index];
    const spare = home && stages.get(runId)?.bind_spare !== undefined;
    const joined = home && stages.get(runId)?.join_spare !== undefined;
    const label = mode + '/' + launch + (home ? (spare ? '/prepared' : joined ? '/starting' : '/cold') : '');
    if (requireSpare) assert.ok(home ? spare : launch === 'process', 'missed expected spare: ' + label);
    const sample = { send_to_provider: received[index] - send };
    if (home) {
      assert.equal(launch, 'home');
      assert.equal(requests[index].probe.session, runId);
      const row = stages.get(runId);
      for (const stage of ['open', 'select_cold', spare ? 'bind_spare' : joined ? 'join_spare' : 'spawn', 'node_before_bind', 'bind_extensions',
        'selection_state', 'selection_model', 'select_ready', 'ready_selection_state', 'ready_selection_model',
        'reservation_wait', 'reserve_input', 'admission_commit', 'binding_transfer', 'promotion_state',
        'promotion_model', 'promote_input', 'enqueue_input']) {
        assert.ok(Number.isFinite(row?.[stage]), 'missing trace: ' + stage);
      }
      Object.assign(sample, row, { first_select_http: ready - start, ready_http: send - ready,
        // Exclude the deliberately redundant second selection.
        open_to_provider: ready - start + received[index] - send });
      // A ready process spent time parked before it ran the Home bootstrap.
      if (spare || joined) delete sample.node_before_bind;
    } else assert.notEqual(launch, 'home');
    if (!grouped.has(label)) grouped.set(label, []);
    grouped.get(label).push(sample);
    await deleteSettled(t, post, runId);
  };
  for (let i = 0; i < count; i++) {
    for (const mode of i % 2 ? ['graph', 'serial'] : ['serial', 'graph']) {
      await measure(mode, i % 2 === 0);
      await measure(mode, i % 2 !== 0);
    }
  }
  for (const [mode, rows] of grouped) {
    const summary = Object.fromEntries(Object.keys(rows[0]).map(stage => {
      const ordered = rows.map(row => row[stage]).sort((a, b) => a - b);
      return [stage, [0.5, 0.95].map(p => +ordered[Math.ceil(p * rows.length) - 1].toFixed(3))];
    }));
    t.diagnostic(mode + ' n=' + rows.length + ' ms [p50,p95] ' + JSON.stringify(summary));
  }
}

// node scripts/probe-release-perf.mjs --exe PATH --dist DIR --runtime DIR --out NEW_DIR [--pairs 30]
// Windows only. Runtime is the matching, already provisioned Engine/Pi installation.
// Cold = new backend + empty browser context; warm = reload on those live processes.
// No claim of cold OS pages, first install, desktop-shell time or physical presentation.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { cpus, release } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { backend, completed, fixture, history, provider, seed } from './fixtures/release-perf.mjs';

const { values } = parseArgs({ options: Object.fromEntries(['exe', 'dist', 'runtime', 'out', 'pairs']
  .map(name => [name, { type: 'string' }])) });
const { exe, dist, runtime, out } = values;
const pairs = Number(values.pairs ?? 30);
assert.ok(process.platform === 'win32' && Number.isInteger(pairs) && pairs > 0 && exe && dist && runtime && out);
const sha = data => createHash('sha256').update(data).digest('hex');
const json = data => JSON.stringify(data, null, 2) + '\n';
const now = () => performance.now();
const elapsed = start => +(now() - start).toFixed(2);
const frames = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));

async function identity(f) {
  const opts = { env: f.env, cwd: f.source, encoding: 'utf8' };
  const media = execFileSync(f.exe, ['--browser-api-media-type'], opts).trim();
  assert.equal((await readFile(join(dist, 'api-media-type.txt'), 'utf8')).trim(), media);
  const probeSha = sha((await Promise.all(['probe-release-perf.mjs', 'fixtures/release-perf.mjs', 'fixtures/ui-browser.mjs']
    .map(name => readFile(new URL(name, import.meta.url), 'utf8')))).join('\n'));
  const types = new Set();
  const files = {};
  for (const file of (await readdir(dist, { recursive: true })).sort()) {
    if (!/\.(js|html|css)$/.test(file)) continue;
    const data = await readFile(join(dist, file));
    files[file] = sha(data);
    for (const type of data.toString().match(/application\/vnd\.pi-n\.v[\w.-]+\+json/g) ?? []) types.add(type);
  }
  assert.deepEqual([...types], [media], 'Incompatible browser contract; refusing to issue writes');
  assert.ok(files['index.html']);
  return { media, probeSha, exeSha: sha(await readFile(f.exe)), assetsSha: sha(json(files)), indexSha: files['index.html'],
    piLockSha: sha(await readFile(join(runtime, 'engine/pi-lock.json'))), git: execFileSync('git', ['--version'], opts).trim() };
}

// A passive guard, never stop other jobs. Count build overlap even if it ends
// before a scenario finishes. The complete pair is kept and repeated separately.
function watchBuilds(env) {
  const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    while ($true) {
      $b = @(Get-Process cargo,rustc,link,cl,esbuild,cmake,ninja -ErrorAction SilentlyContinue | ForEach-Object ProcessName)
      [Console]::WriteLine('build:' + ($b -join ','))
      Start-Sleep -Milliseconds 500
    }`], { env, windowsHide: true });
  const lines = createInterface({ input: ps.stdout });
  const events = [];
  let last;
  lines.on('line', line => {
    if (line.startsWith('build:')) {
      last = Date.now();
      if (line !== 'build:') events.push({ at: last, names: line.slice(6) });
    }
  });
  return { events, ps, async idle() {
    const start = Date.now();
    while (!last || Date.now() - last > 2500 || Date.now() - (events.at(-1)?.at ?? 0) < 2000) {
      assert.ok(ps.exitCode === null && Date.now() - start < 300000, 'Build guard unavailable or host busy');
      await delay(500);
    }
  } };
}

function cpu() {
  const times = cpus().map(c => c.times);
  return { idle: times.reduce((n, t) => n + t.idle, 0), total: times.flatMap(Object.values).reduce((a, b) => a + b) };
}
function load(prev) {
  const after = cpu();
  return +(100 * (1 - (after.idle - prev.idle) / (after.total - prev.total))).toFixed(1);
}

// Use Chromium's animation-frame poll, not locator.waitFor's growing backoff.
async function rendered(page, selector, marker) {
  await page.waitForFunction(({ selector, marker }) => [...document.querySelectorAll(selector)].some(el =>
    el.getClientRects().length && el.textContent.includes(marker)), { selector, marker });
  await frames(page);
}

async function switchTo(page, { runId, tail, marker }) {
  const card = page.locator(`.run-item[data-run-id="${runId}"]`);
  const selector = `.conversation-ready [data-run-id="${runId}"][data-execution-id="${tail}"] .chat-bubble-assistant`;
  const target = page.locator(selector, { hasText: marker });
  assert.equal(await target.count(), 0);
  await card.waitFor();
  const start = now();
  await card.click();
  await rendered(page, selector, marker);
  const ms = elapsed(start);
  assert.ok(await target.isVisible());
  return ms;
}

async function measure(f, host, page, mode, row) {
  const { origin, api, pid } = host;
  const button = name => page.getByRole('button', { name, exact: true });
  const writes = [];
  const inspect = req => {
    if (req.url() === origin + '/api/plan_goal_stream') writes.push(req);
  };
  page.on('request', inspect);
  const callStart = f.calls.length;
  const start = mode === 'cold' ? host.start : now();
  const response = await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await button('New conversation').click();
  await button('Direct').click();
  const input = page.locator('.landing-screen textarea');
  await input.fill(seed.goal);
  await frames(page);
  row.startupMs = elapsed(start);
  assert.equal(await input.inputValue(), seed.goal);
  assert.equal(sha(await response.body()), f.indexSha);
  const submit = now();
  await input.press('Enter');
  const reply = page.locator('.chat-bubble-assistant', { hasText: 'ANSWER-WRITE-END' });
  await rendered(page, '.conversation-ready .chat-bubble-assistant', 'ANSWER-WRITE-END');
  row.writeMs = elapsed(submit);
  assert.equal(writes.length, 1);
  const request = writes[0];
  const operationId = request.headers()['x-pi-n-operation'];
  assert.ok(operationId && request.headers()['content-type'].startsWith(f.media));
  assert.equal(request.postDataJSON().goal, seed.goal);
  const runId = await reply.evaluate(el => el.closest('[data-run-id]').dataset.runId);
  const execution = await completed(api, runId, 1);
  const receipt = await api('operation_status', { operationId });
  assert.equal(receipt.state, 'completed');
  const evidence = receipt.response?.body.result.snapshot ?? receipt.outcome;
  assert.equal(evidence?.runId, runId);
  assert.equal((receipt.response ?? receipt.outcome).status, 200);
  assert.equal(await readFile(join(f.source, seed.file), 'utf8'), seed.text);
  row.runId = runId;
  row.executionId = execution.id;
  row.switchMs = await switchTo(page, f.targets.short);
  const replayStart = now();
  row.tailMs = await switchTo(page, f.targets.long);
  const pane = page.locator('.initial-query-scroll.conversation-ready');
  await pane.hover();
  await page.mouse.wheel(0, -100000);
  const { runId: longId, first } = f.targets.long;
  const oldest = `[data-run-id="${longId}"][data-execution-id="${first}"] .chat-bubble-assistant`;
  await rendered(page, oldest, 'BEGIN-LONG-1.');
  row.replayMs = elapsed(replayStart);
  assert.equal(await pane.locator('.serial-execution-panel').count(), seed.turns);
  // Windows kernel high-water mark, not the largest periodic RSS sample.
  row.backendPeakBytes = Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive',
    '-Command', `(Get-Process -Id ${pid}).PeakWorkingSet64`], { env: f.env, encoding: 'utf8' }));
  assert.ok(row.backendPeakBytes > 0);
  assert.equal(writes.length, 1);
  assert.deepEqual(f.calls.slice(callStart), ['tool', 'WRITE']);
  page.off('request', inspect);
  await unlink(join(f.source, seed.file));
  f.clean();
}

async function pair(f, browser, rows) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US', reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(source => {
    localStorage.setItem('pi_n_language_v1', 'en');
    localStorage.setItem('pi_n_projects', JSON.stringify([{ id: source, path: source, name: 'Probe', lastOpened: 1 }]));
  }, f.source);
  const data = f.env.PI_N_DATA_DIR;
  await cp(join(f.root, 'seed'), data, { recursive: true, errorOnExist: true, force: false });
  try {
    f.clean();
    await backend(f, async host => {
      for (const mode of ['cold', 'warm']) {
        const row = { mode };
        rows.push(row);
        try { await measure(f, host, page, mode, row); }
        catch (error) {
          const body = (await page.locator('body').innerText({ timeout: 1000 }).catch(() => '')).slice(-650);
          throw Error(error.message + '\n' + body + '\n' + JSON.stringify({ errors, calls: f.calls.slice(-4) }), { cause: error });
        }
      }
      assert.notEqual(rows[0].runId, rows[1].runId);
      assert.deepEqual(errors, []);
      await context.close();
    });
  } finally {
    await context.close();
    await rm(data, { recursive: true, force: true, maxRetries: 5 });
  }
}

await mkdir(out);
const root = await mkdtemp(resolve(out, 'work-'));
let browser, watch, f;
let stopped = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stopped = true; });
try {
  f = await fixture(root, runtime, dist);
  f.exe = resolve(exe);
  const id = await identity(f);
  Object.assign(f, id, await provider(f));
  process.env.TMP = process.env.TEMP = f.env.TEMP;
  const { connectOrLaunchBrowser } = await import('./fixtures/ui-browser.mjs');
  browser = await connectOrLaunchBrowser({ shared: false, channel: 'chromium', env: f.env,
    args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  const meta = { args: values, pairs, seed, ...id, head: f.head, node: process.version, windows: release(),
    cpu: cpus()[0].model, cores: cpus().length, chromium: browser.version() };
  await writeFile(join(out, 'seed.json'), json(meta));
  console.log('Seeding', seed.turns, 'turns...', id.media);
  f.targets = await backend(f, host => history(host, f));
  await rename(f.env.PI_N_DATA_DIR, join(root, 'seed'));
  await writeFile(join(out, 'targets.json'), json(f.targets));
  watch = watchBuilds(f.env);
  for (let i = 1, accepted = 0; accepted < pairs; i++) {
    assert.ok(!stopped && i <= pairs * 3, 'Interrupted or too many overlapping builds');
    await watch.idle();
    let idleCpuPct;
    do {
      const idle = cpu();
      await delay(1000);
      idleCpuPct = load(idle);
      await watch.idle();
      assert.ok(!stopped);
    } while (idleCpuPct > 50);
    const sample = { i, at: new Date().toISOString(), idleCpuPct, rows: [] };
    const prev = cpu();
    const offset = watch.events.length;
    try {
      await pair(f, browser, sample.rows);
      sample.cpuPct = load(prev);
      await delay(550);
      sample.builds = watch.events.slice(offset);
      if (!sample.builds.length) accepted++;
    } catch (error) {
      sample.error = error.message.replaceAll(process.cwd(), '<root>');
      throw error;
    } finally {
      await appendFile(join(out, 'raw.jsonl'), JSON.stringify(sample) + '\n');
      console.log(i, accepted, sample.rows.map(r => [r.startupMs, r.writeMs, r.switchMs, r.replayMs]));
    }
  }
  assert.deepEqual(await identity(f), id, 'Release changed during sampling');
  await writeFile(join(out, 'complete.json'), json({ pairs, at: new Date().toISOString(), builds: watch.events }));
} finally {
  if (watch?.ps.exitCode === null) {
    const exit = once(watch.ps, 'exit');
    watch.ps.kill();
    await exit;
  }
  f?.server?.close();
  await browser?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}

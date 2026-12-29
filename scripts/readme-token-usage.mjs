// Replay the published one-turn measurement, not the synthetic README demos.
// node scripts/readme-token-usage.mjs <local JSON with dataPath and runId>
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { requireRunStore } from './fixtures/run-store.mjs';
import { createServer } from 'vite';
import { fixtureExecutionPage, fixtureFileChanges, fixtureSummaries } from './fixtures/current-api.mjs';
import { fixtureConfig, homeFixture, runFixture } from './fixtures/run-snapshot.ts';
import { fixturePoll, routeFixtureApi } from './fixtures/ui-api.mjs';
import { connectOrLaunchBrowser } from './fixtures/ui-browser.mjs';
import { createDesktopCapture, createDesktopContext } from './fixtures/readme-desktop.mjs';

function loadRecording({ dataPath, runId }) {
  const db = new DatabaseSync(join(dataPath, 'events.sqlite'), { readOnly: true });
  try {
    requireRunStore(db);
    const checkpoint = db.prepare('SELECT payload FROM checkpoints WHERE run_id = ?').get(runId);
    assert.ok(checkpoint, 'No checkpoint for the recorded session');
    const snapshot = JSON.parse(checkpoint.payload);
    assert.equal(snapshot.formatVersion, 1, 'Unsupported Piⁿ checkpoint format');
    assert.equal(snapshot.runId, runId);
    const events = db.prepare('SELECT sequence, timestamp, payload FROM events WHERE run_id = ? ORDER BY sequence')
      .all(runId).map(({ payload, ...row }) => ({ ...JSON.parse(payload), ...row }));
    // The checkpoint precedes the final settled event in this recording.
    assert.equal(events.at(-1)?.type, 'settled');
    assert.equal(snapshot.entry.kind, 'direct');
    assert.equal(events[0].type, 'direct_opened');
    assert.equal(events[0].origin, snapshot.entry.origin);
    assert.equal(snapshot.originalGoal, 'Hi');
    assert.equal(snapshot.executions.length, 1);
    const [execution] = snapshot.executions;
    assert.equal(execution.status, 'completed');
    const { metrics } = execution;
    assert.equal(metrics.model, 'openai-codex/gpt-6-luna');
    assert.equal(metrics.thinkingLevel, 'max');
    assert.equal(metrics.contextUsage.tokens, 1172);
    assert.equal(metrics.contextUsage.window, 272000);
    const output = db.prepare('SELECT text FROM execution_logs WHERE run_id = ? AND execution_id = ? ORDER BY offset')
      .all(runId, execution.id).map(row => row.text).join('');
    assert.equal(Buffer.byteLength(output), execution.outputBytes);
    // A raw checkpoint is not a workbench projection. This offline, one-turn
    // display has no grants or notices; the query above includes ALL Run events.
    const { config, originalGoal, graph, nodes, plan, base, feedbackCounts } = snapshot;
    return { ...homeFixture(), ...runFixture(runId, events.at(-1).sequence, { direct: 'none' }),
      config, originalGoal, graph, plan, base, feedbackCounts, planType: 'serial',
      nodes: Object.fromEntries(Object.entries(nodes).map(([key, node]) => [key, { ...node, canResume: false }])),
      phase: 'completed', events, executions: [{ ...execution, output }] };
  } finally {
    db.close();
  }
}

async function capture(browser, origin, snapshot, lang) {
  const context = await createDesktopContext(browser, lang, 'windows');
  const { config: { repository }, runId, executions: [execution] } = snapshot;
  const { model, contextUsage, thinkingLevel } = execution.metrics;
  // The capture supplies its own app defaults. The recorded Run only
  // describes the original conversation, not the user's global settings.
  const config = fixtureConfig({ repository, model, thinkingLevel });
  const [provider, id] = model.split('/');
  const [conversation] = fixtureSummaries([snapshot]);
  const errors = [];
  await context.addInitScript(repository => {
    localStorage.setItem('pi_n_projects', JSON.stringify([{ id: repository, path: repository, name: 'Pi-n', lastOpened: 1 }]));
    localStorage.setItem('pi_n_sidebar_projects_collapsed_v1', 'true');
    localStorage.setItem('pi_n_collapse_cards_v1', '1');
  }, repository);
  const replies = {
    bootstrap: { config, runs: [runId], conversations: [{ ...conversation, updatedAt: execution.completedAt }],
      snapshot: homeFixture(),
      repositoryInfo: { path: repository, name: 'Pi-n', branch: 'main', head: '', clean: true },
      dataPath: '/recording', supportsAmbientHooks: true },
    history: snapshot, snapshot,
    repository_status: { repository, valid: true, error: null },
    pi_extensions: { mode: null }, list_plannings: [], ambient_hook_runs: { runs: [], hasHooks: false },
    provider_auth: { providers: [{ id: provider, name: 'OpenAI Codex', configured: true, methods: [] }],
      models: [{ id, provider, name: 'GPT-6 Luna', api: 'openai-codex-responses', available: true,
        contextWindow: contextUsage.window, thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'], thinkingLevelFallbacks: {} }],
      hiddenModels: [], warning: null },
  };
  await routeFixtureApi(context, async route => {
    const req = route.request();
    const command = new URL(req.url()).pathname.slice(5);
    if (command === 'events') return route.fulfill({ contentType: 'text/event-stream', body: ': ready\n\n' });
    const body = req.postDataJSON();
    let result;
    if (command === 'extension_command' && body.operation === 'catalog' && body.workbenchSessionId) {
      result = { instance: body.workbenchSessionId, commands: [] };
    }
    else if (command === 'snapshot_if_changed') result = fixturePoll(body, snapshot, 'recorded');
    else if (command === 'get_execution_output') result = fixtureExecutionPage(body, [snapshot]);
    else if (command === 'get_file_changes') result = fixtureFileChanges(body, execution.fileChanges);
    else if (Object.hasOwn(replies, command)) result = replies[command];
    else errors.push(`Unexpected API: ${command}`);
    await route.fulfill({ json: { result } });
  });

  try {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.clock.setFixedTime(new Date(execution.completedAt + 45_000));
    await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 90_000 });
    const captureFrame = await createDesktopCapture(page, 'windows');
    await page.locator(`[data-run-id="${runId}"]`).click();
    await page.getByText('Hi! What can I help you with?', { exact: true }).first().waitFor();
    await page.getByTestId('activity-summary-row').waitFor();
    await page.locator('.workspace-details-summary > .workspace-details-trigger').first().click();
    const details = page.locator('.workspace-details-body');
    await details.getByText('Context Used: 1.17k / 272k (0%)', { exact: true }).waitFor();
    await page.mouse.move(1, 1);
    await page.evaluate(() => document.fonts.ready);
    // The disclosure animates height with requestAnimationFrame. Its rows are
    // already in the DOM while the context line is still clipped.
    await page.waitForFunction(() => {
      const panel = document.querySelector('.workspace-details.open .workspace-details-animator');
      return panel?.style.height === 'auto' && getComputedStyle(panel).opacity === '1' &&
        panel.getBoundingClientRect().bottom <= document.querySelector('.pane-bottom-chat').getBoundingClientRect().top;
    });
    const text = await details.innerText();
    assert.ok(text.includes(`Model: ${model}`) && text.includes('Thinking Level: max'));
    assert.ok(await page.getByTestId('composer-model-selector').filter({ hasText: 'GPT-6 Luna' }).isVisible());
    assert.ok(!(await page.locator('body').innerText()).includes(repository), 'Do not publish the local path');
    assert.deepEqual(errors, []);
    return await captureFrame();
  } finally {
    await context.close();
  }
}

assert.ok(process.argv[2], 'Provide the local JSON recording metadata (dataPath, runId)');
const snapshot = loadRecording(JSON.parse(await readFile(process.argv[2], 'utf8')));
const server = await createServer({ cacheDir: 'node_modules/.vite-readme-replay',
  server: { host: '127.0.0.1', port: 5189, strictPort: false, open: false, hmr: false, watch: null } });
let browser;
try {
  await server.listen();
  browser = await connectOrLaunchBrowser({ shared: false });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  const en = await capture(browser, origin, snapshot, 'en');
  const zh = await capture(browser, origin, snapshot, 'zh-CN');
  await writeFile('assets/token-usage-pi-n.png', en);
  await writeFile('assets/token-usage-pi-n-zh.png', zh);
  console.log('Captured the recorded GPT-6 Luna session in both languages.');
} finally {
  await browser?.close();
  await server.close();
}

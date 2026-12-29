// End-to-end browser test. The App, HTTP transport, Pi process, event journal
// and scheduler are real. Only the model runs on the loopback fixture.
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { scenario, image, assertDirectConfig, assertDirectStorage } from './fixtures/direct-scenario.mjs';
import { completed } from './fixtures/release-perf.mjs';
import { connectOrLaunchBrowser } from './fixtures/ui-browser.mjs';

scenario('Direct browser sends, stops before acknowledgement, resumes, follows up and edits one Run',
  async ({ t, api, read, config, origin, source, requests, entered, release, starts, db }) => {
    const saved = await read('save_config', { config: {
      ...config, autoApprove: true, postTaskReview: true, feedbackEnabled: true, isolatedWorkspacesEnabled: true,
      maxParallel: 3, maxFeedback: 2, roleModels: { planner: { model: 'spare/first', thinkingLevel: 'off' } },
    } });
    assert.equal(saved.config.autoApprove, true);
    assert.equal(saved.config.roleModels.planner.model, 'spare/first');
    const vite = await createServer({
      cacheDir: 'node_modules/.vite-direct-lifecycle',
      server: {
        host: '127.0.0.1', port: 0, strictPort: false, hmr: false, open: false, watch: null,
        proxy: { '/api': { target: origin, changeOrigin: true, headers: { Origin: origin } } },
      },
    });
    const gate = Promise.withResolvers();
    let browser;
    try {
      await vite.listen();
      browser = await connectOrLaunchBrowser();
      const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US', reducedMotion: 'reduce' });
      await context.addInitScript(path => {
        localStorage.setItem('pi_n_language_v1', 'en');
        localStorage.setItem('pi_n_projects', JSON.stringify([{ id: path, path, name: 'Direct test', lastOpened: 1 }]));
      }, source);
      const page = await context.newPage();
      page.setDefaultTimeout(25_000);
      const writes = [], errors = [];
      page.on('pageerror', e => errors.push(e.message));
      page.on('request', request => {
        const name = new URL(request.url()).pathname.split('/api/')[1];
        if (name && request.method() === 'POST') writes.push({ name, body: request.postDataJSON() });
      });
      await page.route('**/api/start_direct', async route => {
        // Hold only the HTTP acknowledgement, never the backend driver.
        const response = await route.fetch();
        await gate.promise;
        await route.fulfill({ response });
      });
      await page.goto('http://127.0.0.1:' + vite.httpServer.address().port, { waitUntil: 'domcontentloaded' });
      const home = page.locator('.landing-screen textarea');
      const followUp = page.locator('.pane-bottom-chat textarea');
      const button = name => page.getByRole('button', { name, exact: true });
      const actions = name => writes.filter(({ name: command, body }) => command === 'control' && body.action === name);
      const send = async (input, text) => {
        await input.fill(text);
        await input.press('Enter');
      };
      const ready = async count => {
        await completed(api, starts()[0], count);
        await button('Send message').waitFor();
      };
      const sent = page.waitForRequest('**/api/start_direct');
      await send(home, 'hold-provider until the user stops');
      const launch = (await sent).postDataJSON();
      assertDirectConfig(launch.config);
      assert.equal(launch.config.repository, source);
      assert.ok(!Object.hasOwn(launch, 'mode'));
      await followUp.waitFor();
      await button('Click to interrupt execution').click();
      await entered;
      assert.equal(actions('stop').length, 0);
      assert.equal(starts().length, 1);
      const [runId] = starts();
      gate.resolve();
      await button('Continue this agent (without adding a message)').waitFor();
      assert.equal(actions('stop').length, 1);
      const stop = actions('stop')[0].body;
      assert.deepEqual([stop.runId, stop.directStartIndex, stop.directStartSequence], [runId, 0, 0]);
      assert.ok(!stop.node && !stop.executionId);
      assert.equal((await api('snapshot', { runId })).phase, 'paused');
      release();
      await button('Continue this agent (without adding a message)').click();
      await ready(2);
      assert.equal(actions('resume_node').length, 1);
      await send(followUp, 'follow-up from the current branch');
      await ready(3);
      assert.equal(actions('intervene').length, 1);
      const message = actions('intervene')[0].body;
      assert.equal(message.runId, runId);
      assert.ok(message.branchSequence > 0 && !message.executionId);
      const user = page.locator('.chat-message-row.user', { hasText: 'follow-up from the current branch' });
      await user.locator('.chat-user-message-card-wrapper').hover();
      await user.locator('.chat-message-edit-btn').click();
      await send(page.locator('.chat-bubble-edit-textarea'), 'replacement on a new branch');
      await ready(4);
      assert.deepEqual(writes.filter(w => w.name === 'edit_node').map(w => w.body.runId), [runId]);
      assert.deepEqual(starts(), [runId]);
      assert.equal(writes.filter(w => w.name === 'start_direct').length, 1);
      assert.equal(writes.some(w => /^plan_goal|^save_graph$|^edit_planner$/.test(w.name)), false);
      const directTraffic = writes.slice(writes.findIndex(w => w.name === 'start_direct'));
      assert.deepEqual(directTraffic.filter(w => /^(get_planning|list_plannings|compile_graph)/.test(w.name)), []);
      assert.deepEqual(directTraffic.filter(w => w.name === 'control' && /planner/.test(w.body.action)), []);
      assert.deepEqual(actions('approve'), []);
      assert.deepEqual(actions('reject'), []);
      const final = await api('snapshot', { runId });
      assertDirectConfig(final.config);
      assertDirectStorage(db, runId, final.config);
      const kinds = db.prepare('SELECT kind FROM events WHERE run_id=? ORDER BY sequence').all(runId).map(row => row.kind);
      assert.deepEqual(kinds.filter(k => ['planning_started', 'created', 'approved', 'routed'].includes(k)), []);
      assert.equal(kinds.filter(k => k === 'direct_opened').length, 1);
      assert.equal(requests.length, 4);
      const users = requests.at(-1).messages.filter(m => m.role === 'user').map(m => JSON.stringify(m));
      assert.equal(users.filter(m => m.includes('hold-provider')).length, 1);
      assert.equal(users.filter(m => m.includes('replacement on a new branch')).length, 1);
      assert.equal(users.some(m => m.includes('follow-up from the current branch')), false);

      // No text: Enter must send the picture, not invoke Continue.
      await page.locator('.pane-bottom-chat input[type="file"]').setInputFiles({
        name: 'only.png', mimeType: image.mimeType, buffer: Buffer.from(image.data, 'base64'),
      });
      await page.locator('.prompt-box-preview-img[alt="only.png"]').waitFor();
      assert.equal(await followUp.inputValue(), '');
      await followUp.press('Enter');
      await ready(5);
      assert.equal(actions('intervene').at(-1).body.instruction, '');
      assert.equal(requests.length, 5);
      const last = requests.at(-1).messages.filter(m => m.role === 'user').at(-1);
      assert.deepEqual(last.content.filter(p => p.image_url).map(p => p.image_url.url),
        ['data:image/png;base64,' + image.data]);
      await page.locator('.chat-message-row.user img.chat-user-img[alt="only.png"]').waitFor();

      // Removing the opening caption must clear it from the sidebar too.
      const first = page.locator('.chat-message-row.user').first();
      await first.locator('.chat-user-message-card-wrapper').hover();
      await first.locator('.chat-message-edit-btn').click();
      const editor = page.locator('.chat-bubble-edit-textarea');
      await editor.fill('');
      await editor.evaluate((element, data) => {
        const clipboardData = new DataTransfer();
        clipboardData.items.add(new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))],
          'replacement.png', { type: 'image/png' }));
        element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
      }, image.data);
      await first.locator('img[alt="replacement.png"]').waitFor();
      await editor.press('Enter');
      await ready(6);
      assert.equal((await api('snapshot', { runId })).originalGoal, '');
      const card = page.locator(`[data-run-id="${runId}"] .run-title-text`);
      assert.equal(await card.textContent(), 'Direct ' + runId.slice(0, 8));

      // A file-only follow-up has an empty editor but a real, reusable input.
      await page.locator('.pane-bottom-chat input[type="file"]').setInputFiles({
        name: 'report.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture'),
      });
      await page.locator('.pane-bottom-chat .prompt-box-file-badge').waitFor();
      await followUp.press('Enter');
      await ready(7);
      const fileInput = actions('intervene').at(-1).body.instruction;
      assert.match(fileInput, /attachment-inputs/);
      const fileRow = page.locator('.chat-message-row.user', { hasText: 'report.txt' });
      await fileRow.locator('.chat-user-message-card-wrapper').hover();
      await fileRow.locator('.chat-message-edit-btn').click();
      assert.equal(await editor.inputValue(), '');
      await fileRow.locator('.chat-bubble-action-btn.send').click();
      await ready(8);
      const edit = writes.filter(w => w.name === 'edit_node').at(-1).body;
      assert.deepEqual([edit.oldText, edit.instruction], [fileInput, fileInput]);
      assert.equal(await fileRow.count(), 1);
      assert.deepEqual(errors, []);
    } finally {
      gate.resolve();
      release();
      await browser?.close();
      vite.httpServer?.closeAllConnections();
      await vite.close();
    }
  });

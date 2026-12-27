import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { createServer } from "vite";
import { completed, fixtureConfig, homeFixture, runFixture, settledFixture } from "./fixtures/run-snapshot.ts";
import { executionFixture } from "./fixtures/execution.ts";
import { connectOrLaunchBrowser } from "./fixtures/ui-browser.mjs";

let server, browser, origin;
before(async () => {
  server = await createServer({ cacheDir: "node_modules/.vite-run-notifications",
    server: { host: "127.0.0.1", port: 0, strictPort: false, open: false, hmr: false, watch: null },
    plugins: [{ name: "run-notifications", configureServer(vite) {
      vite.middlewares.use(async (req, res, next) => {
        if (req.url !== "/__notifications") return next();
        res.setHeader("Content-Type", "text/html");
        res.end(await vite.transformIndexHtml(req.url, '<div id="root"></div><script type="module" src="/scripts/fixtures/run-notifications.tsx"></script>'));
      });
    } }],
  });
  await server.listen(); origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await connectOrLaunchBrowser();
});
after(async () => { await browser?.close(); server?.httpServer?.closeAllConnections?.(); await server?.close(); });

function executionOutput(executionId, runId = "run") {
  const content = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: executionId }] } }) + "\n";
  return { result: { runId, executionId, content, startOffset: 0,
    nextOffset: content.length, totalBytes: content.length, complete: true, status: "completed" } };
}

for (const platform of ["macOS", "Windows"]) {
  test(`${platform} badge tracks unread conversations, including the selected one while unfocused`, { timeout: 15_000 }, async () => {
    const context = await browser.newContext();
    try {
      await context.addInitScript(platform => {
        Object.defineProperty(navigator, "userAgentData", { value: { platform } });
        window.focused = true;
        document.hasFocus = () => window.focused;
        window.badges = [];
        window.__TAURI_INTERNALS__ = { invoke: async (command, { value }) => {
          window.badges.push({ command, value });
        } };
      }, platform);
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      await page.goto(`${origin}/__notifications`);
      const wait = length => page.waitForFunction(n => window.badges.length >= n, length);
      await wait(1);
      const background = ["other", "archived"];
      await page.evaluate(pairs => {
        const { select, commit, snapshot, setEnabled } = window.notificationsAudit;
        setEnabled(false); // Exercise the badge independently of desktop notifications.
        select("run");
        commit("first", true); // Focused updates are read.
        for (const [past, active] of pairs) {
          snapshot(past); // Historical baseline.
          snapshot(active);
        }
      }, background.map(id => [
        { ...settledFixture(id, 1), phase: "completed" },
        { ...runFixture(id, 2, { active: true, live: true }), phase: "running" },
      ]));
      const checkCount = async expected => {
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await page.evaluate(() => window.badges.length), expected);
      };
      await checkCount(1);
      await page.evaluate(turns => {
        for (const turn of turns) window.notificationsAudit.snapshot(turn);
      }, background.map(id => ({ ...settledFixture(id, 3), phase: "completed" })));
      await wait(2);
      await page.evaluate(() => {
        window.focused = false;
        window.dispatchEvent(new Event("blur"));
        window.notificationsAudit.commit("first", true);
        window.notificationsAudit.commit("first", true);
      });
      await checkCount(2);
      await page.evaluate(() => window.notificationsAudit.commit("first", false));
      const windows = platform === "Windows";
      if (windows) await checkCount(2); // The dot is already visible.
      else await wait(3);
      await page.evaluate(() => {
        window.focused = true;
        window.dispatchEvent(new Event("focus"));
      });
      if (windows) await checkCount(2);
      else await wait(4);
      await page.evaluate(() => window.notificationsAudit.select("other"));
      await wait(windows ? 3 : 5);
      await page.evaluate(turn => {
        Object.defineProperty(document, "hidden", { configurable: true, value: true });
        document.dispatchEvent(new Event("visibilitychange"));
        window.notificationsAudit.snapshot(turn);
      }, { ...runFixture("other", 4), phase: "paused", paused: true });
      await wait(windows ? 4 : 6);
      await page.evaluate(() => {
        delete document.hidden;
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await wait(windows ? 5 : 7);
      const badges = await page.evaluate(() => window.badges);
      const command = platform === "macOS" ? "plugin:window|set_badge_count" : "plugin:window|set_overlay_icon";
      assert.ok(badges.every(entry => entry.command === command));
      const values = badges.map(entry => entry.value);
      if (platform === "macOS") assert.deepEqual(values, [null, 1, 2, 1, null, 1, null]);
      else {
        const dot = values[1];
        assert.deepEqual(values, [null, dot, null, dot, null]);
        assert.equal(dot.rgba.length, dot.width * dot.height * 4);
        const pixel = (x, y) => {
          const index = (y * dot.width + x) * 4;
          return dot.rgba.slice(index, index + 4);
        };
        assert.deepEqual(pixel(22, 10), [43, 102, 229, 255], "Royal Blue pin near the top right");
        assert.ok(pixel(28, 10)[3] > 192, "7px pin at 2x");
        const [red, green, blue, alpha] = pixel(29, 10);
        assert.ok(red < green && green < blue && alpha > 48 && alpha < 88, "enhanced blue glow without a solid rim");
        assert.ok(pixel(30, 10)[3] < alpha, "glow fades away from the dot");
        assert.equal(pixel(0, 31)[3], 0, "the opposite corner stays clear");

        // Hiding to the tray removes the taskbar button. Its replacement
        // needs the overlay even if the unread count did not change.
        await page.evaluate(() => {
          Object.defineProperty(document, "hidden", { configurable: true, value: true });
          document.dispatchEvent(new Event("visibilitychange"));
          window.notificationsAudit.commit("second", true);
          window.notificationsAudit.commit("second", false);
        });
        await page.waitForFunction(() => window.badges.at(-1).value !== null);
        const hiddenWrites = await page.evaluate(() => window.badges.length);
        await page.evaluate(() => {
          delete document.hidden;
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await wait(hiddenWrites + 1);
        assert.deepEqual(await page.evaluate(() => window.badges.at(-1).value), dot);

        await page.emulateMedia({ colorScheme: "dark" });
        await wait(hiddenWrites + 2);
        const dark = await page.evaluate(() => window.badges.at(-1).value);
        const center = (10 * dark.width + 22) * 4;
        assert.deepEqual(dark.rgba.slice(center, center + 4), [133, 178, 255, 255], "follows the dark sidebar pin");
      }
    } finally { await context.close(); }
  });
}

async function viewOtherConversation(page, repository) {
  await page.evaluate(other => {
    const audit = window.notificationsAudit;
    audit.setWorkspace(other.config.repository);
    audit.snapshot(other);
    audit.select(other.runId);
  }, { ...settledFixture("other", 1), phase: "completed", config: fixtureConfig({ repository }) });
  await page.waitForFunction(path => document.querySelector("[data-workspace]")?.dataset.workspace === path, repository);
}

async function completeTurn(page, id, owner) {
  await page.evaluate(({ id, owner }) => {
    window.notificationsAudit.commit(id, true, owner);
    window.notificationsAudit.commit(id, false, owner);
  }, { id, owner });
}

test("focused desktop completion uses the conversation or workspace selected at delivery", { timeout: 15_000 }, async () => {
  const context = await browser.newContext();
  const requested = Promise.withResolvers(), release = Promise.withResolvers();
  try {
    await context.addInitScript(() => {
      document.hasFocus = () => true;
      window.sentNotifications = [];
      window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
        if (command === "backend_url") return location.origin;
        if (command === "send_desktop_notification") {
          window.sentNotifications.push({ title: args.title, runId: args.runId, foregroundReason: args.foregroundReason ?? null });
          return !!args.foregroundReason;
        }
        throw new Error(`Unexpected command: ${command}`);
      } };
    });
    await context.route("**/api/get_execution_output", async route => {
      const { executionId } = route.request().postDataJSON();
      if (executionId === "first") { requested.resolve(); await release.promise; }
      await route.fulfill({ json: executionOutput(executionId) });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    await page.goto(`${origin}/__notifications`);
    await page.waitForFunction(() => document.querySelector("[data-working]")?.textContent === "true");
    const owner = "C:\\Work\\Pi-n\\";
    await page.evaluate(owner => window.notificationsAudit.commit("first", false, owner), owner);
    await requested.promise;
    // Switch into the run's workspace before the final output is available.
    await page.evaluate(() => window.notificationsAudit.setWorkspace("c:/work/pi-n"));
    await page.locator('[data-workspace="c:/work/pi-n"]').waitFor({ state: "attached" });
    release.resolve();
    await page.waitForFunction(() => window.sentNotifications.length === 1);
    await page.evaluate(() => window.notificationsAudit.setWorkspace("c:/work/other"));
    await page.locator('[data-workspace="c:/work/other"]').waitFor({ state: "attached" });
    await completeTurn(page, "second", owner);
    await page.waitForFunction(() => window.sentNotifications.length === 2);
    await viewOtherConversation(page, owner);
    await completeTurn(page, "third", owner);
    await page.waitForFunction(() => window.sentNotifications.length === 3);
    assert.equal(await page.evaluate(() => window.notificationsAudit.view()), "other");
    await page.evaluate(() => window.notificationsAudit.select("run"));
    await completeTurn(page, "fourth", owner);
    await page.waitForFunction(() => window.sentNotifications.length === 4);
    assert.deepEqual(await page.evaluate(() => window.sentNotifications), [
      { title: "first", runId: "run", foregroundReason: null },
      { title: "second", runId: "run", foregroundReason: "otherWorkspace" },
      { title: "third", runId: "run", foregroundReason: "otherConversation" },
      { title: "fourth", runId: "run", foregroundReason: null },
    ]);
  } finally { release.resolve(); await context.close(); }
});

test("a focused browser notifies for another conversation in the same workspace unless opened during loading", { timeout: 15_000 }, async () => {
  const context = await browser.newContext();
  const release = Promise.withResolvers();
  try {
    await context.addInitScript(() => {
      document.hasFocus = () => true;
      window.sentNotifications = [];
      window.Notification = class {
        static permission = "granted";
        constructor(title) { window.sentNotifications.push(title); }
      };
    });
    await context.route("**/api/get_execution_output", async route => {
      const { executionId } = route.request().postDataJSON();
      if (executionId === "second") await release.promise;
      await route.fulfill({ json: executionOutput(executionId) });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    await page.goto(`${origin}/__notifications`);
    await page.waitForFunction(() => document.querySelector("[data-working]")?.textContent === "true");
    const owner = "/repo";
    await viewOtherConversation(page, owner);
    await page.evaluate(owner => window.notificationsAudit.commit("first", false, owner), owner);
    await page.waitForFunction(() => window.sentNotifications.length === 1);
    assert.equal(await page.evaluate(() => window.notificationsAudit.view()), "other");
    const request = page.waitForRequest("**/api/get_execution_output");
    await completeTurn(page, "second", owner);
    await request;
    await page.evaluate(() => window.notificationsAudit.select("run"));
    const finished = page.waitForEvent("requestfinished", req => req.url().endsWith("/get_execution_output"));
    release.resolve();
    await finished;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(await page.evaluate(() => window.sentNotifications), ["first"]);
  } finally { release.resolve(); await context.close(); }
});

test("a Planner edit during notification loading retires the discarded review and delivers only its replacement", { timeout: 20_000 }, async () => {
  const context = await browser.newContext();
  const release = Promise.withResolvers();
  const reads = [];
  const returned = Promise.withResolvers();
  try {
    await context.addInitScript(() => {
      const fetch = window.fetch;
      window.fetch = (url, init) => {
        if (String(url).endsWith("/get_planning_output")) {
          init.signal.addEventListener("abort", () => { window.reviewAborted = true; }, { once: true });
        }
        return fetch(url, init);
      };
      document.hasFocus = () => false;
      window.sentNotifications = [];
      window.Notification = class {
        static permission = "granted";
        constructor(title) { window.sentNotifications.push(title); }
      };
    });
    await context.route("**/api/get_planning_output", async route => {
      const { planningId } = route.request().postDataJSON();
      reads.push(planningId);
      if (planningId === "review") await release.promise;
      const content = executionOutput(planningId).result.content;
      await route.fulfill({ json: { result: { planningId, role: "planner", content, startOffset: 0, nextOffset: content.length,
        totalBytes: content.length, complete: true, running: false } } }).catch(() => {});
      if (planningId === "review") returned.resolve();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    await page.goto(`${origin}/__notifications`);
    await page.waitForFunction(() => document.querySelector("[data-working]")?.textContent === "true");
    const completion = (planningId, sequence) => ({ type: "planner_review_finished", sequence, timestamp: 10,
      planning: { planningId, status: "success", createdAt: 1, roles: {}, totalPlanningDuration: 0, modelDuration: 0 } });
    const events = [{ type: "finished", execution_id: "worker", sequence: 2, timestamp: 100 }, completion("review", 3)];
    const commit = (cursor, turnOutcome) => page.evaluate(turn => window.notificationsAudit.snapshot(turn), {
      ...runFixture("run", cursor, { turnOutcome }),
      planType: "graph", phase: "completed", events,
      planning: events.findLast(e => e.planning).planning,
      executions: [executionFixture({ id: "worker", startedAt: 5, completedAt: 100 })],
    });
    const request = page.waitForRequest(req => req.url().endsWith("/get_planning_output"));
    await commit(3, completed(3, { sequence: 3, source: { kind: "planning", planningId: "review" } }));
    await request;
    events.push({ type: "planner_conversation_edited", sequence: 4, timestamp: 11,
      planner_cut: {
        replacement: { planning_id: "next", request_id: "edit-243" },
        removed_planning_ids: ["review"], removed_input_sequences: [] } });
    await commit(4, { status: "pending" });
    await page.waitForFunction(() => window.reviewAborted === true);
    release.resolve();
    await returned.promise;
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.deepEqual(await page.evaluate(() => window.sentNotifications), []);
    events.push(completion("replacement", 5));
    await commit(5, completed(5, { sequence: 5, source: { kind: "planning", planningId: "replacement" } }));
    await page.waitForFunction(() => window.sentNotifications.length > 0);
    assert.deepEqual(await page.evaluate(() => window.sentNotifications), ["replacement"]);
    assert.deepEqual(reads, ["review", "replacement"]);
  } finally { release.resolve(); await context.close(); }
});

test("one notification per Run and settlement after publication, including a source-free delivery", { timeout: 20_000 }, async () => {
  const context = await browser.newContext({ locale: "en-US" });
  const release = Promise.withResolvers();
  const reads = [];
  try {
    await context.addInitScript(() => {
      document.hasFocus = () => false;
      window.sentNotifications = [];
      window.Notification = class {
        static permission = "granted";
        constructor(title, { body }) { window.sentNotifications.push({ title, body }); }
      };
    });
    await context.route("**/api/**", async route => {
      const { runId, executionId } = route.request().postDataJSON();
      reads.push([runId, executionId]);
      if (runId === "run") await release.promise;
      await route.fulfill({ json: executionOutput(executionId, runId) });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    await page.goto(`${origin}/__notifications`);
    await page.waitForFunction(() => document.querySelector("[data-working]")?.textContent === "true");
    const publish = turn => page.evaluate(turn => window.notificationsAudit.snapshot(turn), turn);
    const result = (id, notification) => ({
      ...runFixture(id, 15, { turnOutcome: completed(15, notification) }),
      title: id, phase: "completed", executions: [executionFixture({ id: "worker-" + id })],
      events: [{ type: "finished", execution_id: "worker-" + id, sequence: 11, timestamp: 20 },
        { type: "publication_completed", sequence: 14, timestamp: 10 },
        { type: "settled", sequence: 15, timestamp: 10 }],
    });
    for (const id of ["run", "other", "generic"]) {
      await publish({ ...runFixture(id, 13, { active: true, live: true, activity: ["publishing"] }), phase: "publishing" });
    }
    const first = result("run", { sequence: 15, source: { kind: "execution", executionId: "worker-run" } });
    const request = page.waitForRequest("**/api/get_execution_output");
    await publish(first);
    await request;
    await publish(result("other", { sequence: 15, source: { kind: "execution", executionId: "worker-other" } }));
    await page.waitForFunction(() => window.sentNotifications.length === 1);
    await page.evaluate(() => window.notificationsAudit.select("other"));
    await publish(result("generic", { sequence: 15 }));
    await page.waitForFunction(() => window.sentNotifications.length === 2);
    const planning = { planningId: "audit", status: "running", roles: {}, totalPlanningDuration: 0, modelDuration: 0 };
    const review = {
      ...first, ...runFixture("run", 16, { active: true, live: true, activity: ["plannerRunning"], turnOutcome: first.turnOutcome }),
      phase: "planning", approved: true, planType: "graph", planning, planningId: planning.planningId,
      events: [...first.events, { type: "planner_review_started", planning, sequence: 16, timestamp: 12 }],
    };
    await publish(review);
    const failed = { ...planning, status: "failed" };
    const replay = {
      ...review, ...runFixture("run", 18, { turnOutcome: first.turnOutcome }), planning: failed, phase: "completed",
      events: [...review.events, { type: "planner_review_finished", planning: failed, sequence: 17, timestamp: 13 }],
    };
    await publish(replay); // Same delivery while the original tail is held.
    release.resolve();
    await page.waitForFunction(() => window.sentNotifications.length === 3);
    await publish({ ...replay, executions: [executionFixture({ id: "worker-run", outputBytes: 1000 })] });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.evaluate(() => window.notificationsAudit.view()), "other");
    assert.deepEqual(await page.evaluate(() => window.sentNotifications), [
      { title: "worker-other", body: "Conversation completed" },
      { title: "Pi^n", body: "Conversation completed" },
      { title: "worker-run", body: "Conversation completed" },
    ]);
    assert.deepEqual(reads, [["run", "worker-run"], ["other", "worker-other"]]);
  } finally { release.resolve(); await context.close(); }
});

test("an evicted notification read cannot use an older cursor or select its Run over a newer page", { timeout: 20_000 }, async () => {
  const context = await browser.newContext();
  const release = Promise.withResolvers();
  const tails = [];
  try {
    await context.addInitScript(() => {
      document.hasFocus = () => false;
      window.sentNotifications = [];
      window.Notification = class {
        static permission = "granted";
        constructor(title) { window.sentNotifications.push(title); }
      };
    });
    const result = (cursor, sequence, id) => ({
      ...homeFixture(), ...runFixture("run", cursor, { turnOutcome: completed(sequence, {
        sequence, source: { kind: "execution", executionId: id },
      }) }), phase: "completed", title: "Delivery",
      events: [{ type: "finished", sequence, timestamp: sequence, execution_id: id }],
      executions: [executionFixture({ id })],
    });
    const snapshots = [];
    await context.route("**/api/snapshot", async route => {
      snapshots.push(route.request().postDataJSON().runId);
      const first = snapshots.length === 1;
      if (first) await release.promise;
      await route.fulfill({ json: { result: first ? result(2, 2, "first") : result(5, 4, "next") } });
    });
    await context.route("**/api/get_execution_output", async route => {
      const { executionId } = route.request().postDataJSON();
      tails.push(executionId);
      await route.fulfill({ json: executionOutput(executionId) });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    await page.goto(`${origin}/__notifications`);
    await page.waitForFunction(() => document.querySelector("[data-working]")?.textContent === "true");
    // Exceed the real shared LRU budget without sending a large fixture over the wire.
    const oversized = turn => page.evaluate(turn =>
      window.notificationsAudit.snapshot({ ...turn, originalGoal: "x".repeat(16 * 1024 * 1024) }), turn);
    const first = page.waitForRequest("**/api/snapshot");
    await oversized(result(3, 2, "first"));
    await first;
    await page.evaluate(other => {
      window.notificationsAudit.snapshot(other);
      window.notificationsAudit.select("other");
    }, { ...settledFixture("other", 1), phase: "completed" });
    const returned = page.waitForResponse("**/api/snapshot");
    release.resolve();
    await (await returned).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(tails, []);
    await oversized(result(5, 4, "next"));
    await page.waitForFunction(() => window.sentNotifications.length > 0);
    assert.deepEqual(await page.evaluate(() => window.sentNotifications), ["next"]);
    assert.equal(await page.evaluate(() => window.notificationsAudit.view()), "other");
    assert.deepEqual(snapshots, ["run", "run"]);
    assert.deepEqual(tails, ["next"]);
  } finally { release.resolve(); await context.close(); }
});

for (const interruption of ["restart", "batched restart", "local restart", "rejected local request", "disable", "delete",
  "unmount", "disconnect", "suspend", "suspend viewed", "changed source", "stopped"]) {
  test(`a delayed completion notification is retired on ${interruption}`, { timeout: 15_000 }, async () => {
    const context = await browser.newContext();
    await context.addInitScript(() => {
      const fetch = window.fetch;
      window.fetch = (url, init) => {
        if (String(url).endsWith("/get_execution_output") && JSON.parse(init.body).executionId === "first") {
          init.signal.addEventListener("abort", () => { window.firstAborted = true; }, { once: true });
        }
        return fetch(url, init);
      };
      document.hasFocus = () => false;
      window.sentNotifications = [];
      window.Notification = class {
        static permission = "granted";
        constructor(title) { window.sentNotifications.push(title); }
      };
    });
    const requested = Promise.withResolvers(), release = Promise.withResolvers(), delivered = Promise.withResolvers();
    await context.route("**/api/get_execution_output", async route => {
      const { executionId } = route.request().postDataJSON();
      if (executionId === "first") { requested.resolve(); await release.promise; }
      await route.fulfill({ json: executionOutput(executionId) }).catch(() => {});
      if (executionId === "first") delivered.resolve();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    const errors = [];
    page.on("pageerror", error => errors.push(String(error)));
    try {
      await page.goto(`${origin}/__notifications`);
      await page.waitForFunction(() => document.querySelector("[data-working]")?.textContent === "true");
      if (interruption === "suspend viewed") await page.evaluate(() => window.notificationsAudit.select("run"));
      await page.evaluate(() => window.notificationsAudit.commit("first", false));
      await requested.promise;
      const changed = {
        ...runFixture("run", 3, { turnOutcome: completed(2, { sequence: 2 }) }), phase: "completed",
        events: [{ type: "finished", execution_id: "first", sequence: 2, timestamp: 2 },
          { type: "conversation_renamed", sequence: 3, timestamp: 3 }],
        executions: [executionFixture({ id: "first" })],
      };
      const stopped = { ...runFixture("run", 3, { turnOutcome: { status: "stopped", sequence: 3 } }),
        phase: "needs_attention", events: [{ type: "failed", sequence: 3, timestamp: 3 }] };
      await page.evaluate(({ interruption, changed, stopped }) => {
        const audit = window.notificationsAudit;
        if (interruption === "restart") audit.commit("second", true);
        else if (interruption === "batched restart") { audit.commit("second", true); audit.commit("second", false); }
        else if (interruption === "local restart" || interruption === "rejected local request") audit.startLocal();
        else if (interruption === "disable") audit.setEnabled(false);
        else if (interruption === "delete") audit.remove();
        else if (interruption === "disconnect") audit.disconnect();
        else if (interruption.startsWith("suspend")) audit.suspend();
        else if (interruption === "changed source") audit.snapshot(changed);
        else if (interruption === "stopped") audit.snapshot(stopped);
        else audit.unmount();
      }, { interruption, changed, stopped });
      await page.waitForFunction(() => window.firstAborted === true);
      // Allow the effect for the interruption to commit before returning to idle/enabled.
      await page.evaluate(() => new Promise(requestAnimationFrame));
      if (interruption.includes("restart")) {
        if (interruption === "restart") await page.evaluate(() => window.notificationsAudit.commit("second", false));
        if (interruption === "local restart") await page.evaluate(() => window.notificationsAudit.finishLocal());
        await page.waitForFunction(() => window.sentNotifications.includes("second"));
      } else if (interruption === "rejected local request") await page.evaluate(() => window.notificationsAudit.rejectLocal());
      else if (interruption === "disable") await page.evaluate(() => window.notificationsAudit.setEnabled(true));
      release.resolve(); await delivered.promise;
      await page.waitForTimeout(100);
      assert.deepEqual(await page.evaluate(() => window.sentNotifications), interruption.includes("restart") ? ["second"] : []);
      assert.deepEqual(errors, []);
    } finally { release.resolve(); await context.close(); }
  });
}

import { fixtureGraphView } from "./fixtures/graph-view.ts";
import { homeFixture, runFixture, settledFixture } from "./fixtures/run-snapshot.ts";
import { routeFixtureApi } from "./fixtures/ui-api.mjs";
import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { connectOrLaunchBrowser } from "./fixtures/ui-browser.mjs";
import { fixtureFileChanges, fixtureSummaries } from "./fixtures/current-api.mjs";
import { createServer } from "vite";

let server, browser, origin;
before(async () => {
  server = await createServer({
    cacheDir: "node_modules/.vite-performance-acceptance",
    server: { host: "127.0.0.1", port: 0, strictPort: false, open: false, hmr: false, watch: null },
    plugins: [{ name: "performance-acceptance-fixtures", enforce: "pre",
      // Count calls in the real App, not DOM mutations (React can render and
      // produce identical markup). No instrumentation ships in the client.
      transform(code, id) {
        if (!/\/src\/(App\.tsx|hooks\/useGraphElements\.ts)$/.test(id)) return;
        return code.replace(/function (App|useGraphElements)\b[^{]*\{/, "$&\nif (window.renderCounts) window.renderCounts.$1++;");
      },
      configureServer(vite) {
        vite.middlewares.use(async (req, res, next) => {
          if (!req.url.startsWith("/__performance?")) return next();
          res.setHeader("Content-Type", "text/html");
          res.end(await vite.transformIndexHtml(req.url, '<html><body><div id="root" style="padding:32px"></div><script type="module" src="/scripts/fixtures/frontend-performance.tsx"></script></body></html>'));
        });
      },
    }],
  });
  await server.listen(); origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await connectOrLaunchBrowser();
});
after(async () => { await browser?.close(); server?.httpServer?.closeAllConnections?.(); await server?.close(); });

async function fixture(query, handler) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  const errors = [];
  await routeFixtureApi(context, async route => {
    if (handler) return handler(route, new URL(route.request().url()).pathname.slice(5), route.request().postDataJSON());
    errors.push(`Unexpected API: ${route.request().url()}`);
    await route.fulfill({ status: 500, json: { error: "Unexpected API" } });
  });
  const page = await context.newPage(); page.setDefaultTimeout(10_000);
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(`${origin}/__performance?${query}`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => !!window.performanceAudit);
    return { context, page, errors };
  } catch (error) {
    await context.close();
    throw new Error(`Performance fixture failed: ${errors.join("; ")} ${error}`);
  }
}
const scroll = (page, target) => page.locator("[data-shared-scroll]").evaluate((element, target) => {
  element.scrollTop = target === "bottom" ? element.scrollHeight : target;
}, target);

test("push wakes cannot bypass failed snapshot backoff or delay healthy Runs", { timeout: 15_000 }, async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
    await page.goto(`${origin}/__performance?case=polling`);
    await page.waitForFunction(() => !!window.performanceAudit.wake);
    await page.evaluate(() => window.performanceAudit.wake());
    await page.clock.runFor(1);
    assert.equal(await page.evaluate(() => window.performanceAudit.calls.retry), 1);
    for (let i = 0; i < 4; i++) {
      await page.evaluate(() => window.performanceAudit.wake());
      await page.clock.runFor(100);
    }
    const calls = await page.evaluate(() => window.performanceAudit.calls);
    assert.equal(calls.retry, 1, "push traffic must respect the failed Run's retry deadline");
    assert.ok(calls.healthy >= 4, "healthy Runs still service their own pushes");
    await page.clock.runFor(750);
    assert.equal(await page.evaluate(() => window.performanceAudit.calls.retry), 2, "failed Runs retry without another push");
  } finally { await context.close(); }
});

for (const live of [false, true]) {
  test(`${live ? "live" : "saved"} Planner windows a shared scroll area and retains expansion/edit/reading state`, { timeout: 45_000 }, async () => {
    const { context, page, errors } = await fixture(`case=transcript${live ? "&live=1" : ""}`);
    try {
      await page.locator('[data-transcript-id="tool-0"]').waitFor();
      await scroll(page, 350);
      const card = page.locator('[data-transcript-id="tool-2"]');
      await card.locator(".tool-call-header").click();
      await card.locator(".tool-call-body").waitFor();
      await page.waitForTimeout(350);
      assert.ok(await page.locator(".tool-call-card").count() < 60, "long history must not mount hundreds of offscreen cards");
      await scroll(page, "bottom");
      await page.locator('[data-transcript-id="tool-799"]').waitFor();
      await scroll(page, 350);
      await card.locator(".tool-call-body").waitFor();
      assert.equal(await page.evaluate(() => window.performanceAudit.resized.length), 1, "remounting cannot replay the expansion action");
      await card.locator(".tool-call-header").click();
      await page.waitForTimeout(350);
      await scroll(page, 350 + 400 * 72);
      // Height estimates converge as rows are measured; locate the middle turn by
      // the IDs actually mounted rather than assuming every card has equal height.
      for (let attempt = 0; attempt < 12; attempt++) {
        if (await page.locator(".chat-user-message-card-wrapper").count()) break;
        await page.locator("[data-shared-scroll]").evaluate(element => {
          const ids = [...element.querySelectorAll('[data-transcript-id^="tool-"]')].map(row => +row.dataset.transcriptId.slice(5));
          const middle = (Math.min(...ids) + Math.max(...ids)) / 2;
          element.scrollTop += (400 - middle) * 72;
        });
        await page.waitForTimeout(60);
      }
      const user = page.locator(".chat-user-message-card-wrapper");
      await user.waitFor(); await user.hover();
      await user.locator(".chat-message-edit-btn").click();
      const draft = page.getByRole("textbox", { name: "Edit message content" });
      await draft.fill("Rejected middle draft 中文🚀");
      await draft.press("Enter");
      await page.waitForFunction(() => window.performanceAudit.edits.length === 1);
      assert.equal(await draft.inputValue(), "Rejected middle draft 中文🚀");
      const top = await page.locator("[data-shared-scroll]").evaluate(element => element.scrollTop);
      await page.evaluate(() => window.performanceAudit.append());
      await page.waitForTimeout(150);
      assert.equal(await draft.inputValue(), "Rejected middle draft 中文🚀");
      assert.ok(Math.abs(await page.locator("[data-shared-scroll]").evaluate(element => element.scrollTop) - top) < 3,
        "new output cannot move a user reading/editing the middle of history");
      await scroll(page, "bottom");
      await page.getByText("Appended final 中文🚀", { exact: true }).waitFor();
      await page.locator("[data-after]").waitFor({ state: "visible" });
      assert.ok(await page.locator(".tool-call-card").count() < 60);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("width-only resizes skip layout reads for measured transcript rows", async () => {
  const { page, context } = await fixture("case=transcript&live=1");
  try {
    const row = page.locator('[data-transcript-id="tool-2"]');
    const { before, after, reads } = await row.evaluate(async element => {
      const rect = element.getBoundingClientRect.bind(element);
      const before = rect();
      let reads = 0;
      element.getBoundingClientRect = () => { reads++; return rect(); };
      element.closest("[data-shared-scroll]").style.width = "750px";
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return { before: before.toJSON(), after: rect().toJSON(), reads };
    });
    assert.ok(after.width < before.width);
    assert.equal(after.height, before.height);
    assert.equal(reads, 0);
  } finally { await context.close(); }
});

test("acceptance compares mounted Planner rows with the unwindowed inline layout", { timeout: 45_000 }, async () => {
  const measurements = [];
  for (const baseline of [true, false]) {
    const { context, page, errors } = await fixture(`case=transcript${baseline ? "&baseline=1" : ""}`);
    try {
      await scroll(page, "bottom"); await page.locator('[data-transcript-id="tool-799"]').waitFor();
      measurements.push({ baseline, cards: await page.locator(".tool-call-card").count(),
        ...await page.evaluate(() => ({ commits: window.performanceAudit.commits, renders: window.performanceAudit.renders })) });
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
  assert.equal(measurements[0].cards, 800);
  assert.ok(measurements[1].cards < 60);
  console.log("Planner DOM acceptance:", JSON.stringify(measurements));
});

test("frame batching preserves all 100 updates, drains before terminal/reset actions and uses current callbacks", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("case=frame");
  try {
    const before = await page.evaluate(() => window.performanceAudit.commits);
    await page.evaluate(() => window.performanceAudit.queueBurst());
    const expected = Array.from({ length: 100 }, (_, i) => `${i},`).join("");
    await page.waitForFunction(text => window.performanceAudit.text === text, expected);
    assert.equal(await page.evaluate(() => window.performanceAudit.commits) - before, 1,
      "one presentation commit, not 100 commits");
    await page.evaluate(() => { window.performanceAudit.reset(); window.performanceAudit.queueBurst(); window.performanceAudit.finish(); });
    await page.waitForFunction(text => window.performanceAudit.text === text, expected + "completed");
    await page.evaluate(() => { window.performanceAudit.queueBurst(); window.performanceAudit.reset(); });
    await page.waitForFunction(() => window.performanceAudit.text === "");
    await page.waitForTimeout(80);
    assert.equal(await page.locator("[data-frame-text]").innerText(), "", "a cancelled frame cannot restore the previous conversation");

    // While hidden, queued presentation updates fold without committing until visible again.
    await page.evaluate(() => {
      window.performanceAudit.hidden = true;
      Object.defineProperty(document, "hidden", { configurable: true, get: () => window.performanceAudit.hidden });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const commitsBeforeHiddenBurst = await page.evaluate(() => window.performanceAudit.commits);
    await page.evaluate(() => window.performanceAudit.queueBurst(true));
    await page.waitForTimeout(120);
    assert.equal(await page.evaluate(() => window.performanceAudit.commits), commitsBeforeHiddenBurst,
      "hidden document must not commit queued presentation bursts");
    assert.equal(await page.locator("[data-frame-text]").innerText(), "");
    await page.evaluate(() => {
      window.performanceAudit.hidden = false;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.waitForFunction(text => window.performanceAudit.text === text, expected);
    assert.equal(await page.evaluate(() => window.performanceAudit.commits) - commitsBeforeHiddenBurst, 1,
      "becoming visible commits all folded hidden updates once");

    const stable = await page.evaluate(() => { window.performanceAudit.originalCallback = window.performanceAudit.callback; window.performanceAudit.setFactor(7); return true; });
    assert.ok(stable);
    await page.waitForFunction(() => window.performanceAudit.callback() === 7);
    assert.equal(await page.evaluate(() => window.performanceAudit.callback === window.performanceAudit.originalCallback), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("output-only updates keep node messages stable but a replacement execution changes ownership", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("case=messages");
  try {
    await page.evaluate(() => {
      const audit = window.performanceAudit;
      audit.firstMessage = audit.message;
      audit.updateAttempt({ outputBytes: 1 });
    });
    await page.getByText("execution:1", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.performanceAudit.message?.text), "keep");
    assert.equal(await page.evaluate(() => window.performanceAudit.message === window.performanceAudit.firstMessage), true);
    // An authoritative withdrawal can change without appending any events.
    await page.evaluate(() => window.performanceAudit.updateDelivery([1]));
    await page.waitForFunction(() => window.performanceAudit.message === undefined);
    await page.evaluate(() => window.performanceAudit.updateDelivery([]));
    await page.waitForFunction(() => window.performanceAudit.message?.text === "keep");
    await page.evaluate(() => window.performanceAudit.updateAttempt({ id: "replacement" }));
    await page.getByText("replacement:1", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.performanceAudit.message), undefined);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("log-only snapshots keep graph layout/cards/edges unchanged; selection changes only one card", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("case=projection");
  try {
    await page.evaluate(() => window.performanceAudit.updateBytes());
    await page.waitForFunction(() => document.querySelector("[data-projection]").textContent === "1:");
    assert.deepEqual(await page.evaluate(() => window.performanceAudit.sharing), { graph: true, nodes: true, edges: true, first: true, second: true });
    await page.evaluate(() => window.performanceAudit.select("b"));
    await page.waitForFunction(() => document.querySelector("[data-projection]").textContent === "1:b");
    assert.deepEqual(await page.evaluate(() => window.performanceAudit.sharing), { graph: true, nodes: false, edges: true, first: true, second: false });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("first reply bypasses a pending live read timer once and keeps the UTF-8 cursor", { timeout: 20000 }, async () => {
  const context = await browser.newContext({ reducedMotion: "reduce" });
  const requests = [];
  const page = await context.newPage();
  const delta = text => JSON.stringify({ type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } }) + "\n";
  let log = JSON.stringify({ type: "message_start", message: { role: "assistant" } }) + "\n";
  const initial = Buffer.byteLength(log);
  await routeFixtureApi(page, async route => {
    const { offset, runId, executionId } = route.request().postDataJSON();
    requests.push(offset);
    const totalBytes = Buffer.byteLength(log);
    await route.fulfill({ json: { result: { runId, executionId, content: Buffer.from(log).subarray(offset).toString(),
      startOffset: offset, nextOffset: totalBytes, totalBytes, complete: true, status: "running" } } });
  });
  try {
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
    await page.goto(origin + "/__performance?case=log");
    await page.evaluate(async () => {
      const events = await import("/src/services/runtimeEvents.ts");
      window.pushLog = (totalBytes, firstText) => events.dispatchOutputAvailableForTest({
        runId: "log-run", executionId: "log-exec", totalBytes, firstText,
      });
    });
    const pull = async () => {
      const response = page.waitForResponse(res => res.url().endsWith("/api/get_execution_output"), { timeout: 3000 });
      await page.clock.runFor(3);
      await (await response).finished();
      await page.evaluate(() => new Promise(done => { const ch = new MessageChannel(); ch.port1.onmessage = () => done(); ch.port2.postMessage(0); }));
    };
    await pull();
    log += delta("首句🚀");
    const first = Buffer.byteLength(log);
    await page.evaluate(bytes => { window.pushLog(bytes - 1, false); window.pushLog(bytes, true); }, first);
    await pull(); // only 6ms elapsed, not the normal 48ms coalescing interval
    assert.deepEqual(requests, [0, initial]);
    await page.clock.runFor(15);
    await page.getByText("首句🚀", { exact: true }).waitFor({ timeout: 3000 });
    log += delta(" later");
    await page.evaluate(([seen, total]) => {
      window.pushLog(seen, true);
      for (let n = 0; n < 100; n++) window.pushLog(total, false);
    }, [first, Buffer.byteLength(log)]);
    await page.clock.runFor(10);
    assert.deepEqual(requests, [0, initial], "covered hints and later bursts must not refetch immediately");
    const tail = page.waitForRequest(req => req.url().endsWith("/api/get_execution_output"), { timeout: 3000 });
    await page.clock.runFor(50);
    assert.equal((await tail).postDataJSON().offset, first);
  } finally { await context.close(); }
});

test("hidden log polling slows down, visible resumes at the byte cursor and completion stops requests", { timeout: 30_000 }, async () => {
  const requests = [];
  const line = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Resumed 中文🚀" }] } }) + "\n";
  let complete = false;
  const { context, page, errors } = await fixture("case=log", async (route, command, body) => {
    assert.equal(command, "get_execution_output"); requests.push(body.offset);
    const content = complete && body.offset === 0 ? line : "";
    await route.fulfill({ json: { result: { runId: "log-run", executionId: "log-exec", content, startOffset: 0,
      nextOffset: complete ? Buffer.byteLength(line) : 0, totalBytes: complete ? Buffer.byteLength(line) : 0,
      complete: true, status: complete ? "completed" : "running" } } });
  });
  try {
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => window.performanceAudit.hidden });
      window.performanceAudit.hidden = true; document.dispatchEvent(new Event("visibilitychange"));
    });
    const hiddenCount = requests.length;
    await page.waitForTimeout(700); assert.equal(requests.length, hiddenCount);
    complete = true;
    await page.evaluate(() => { window.performanceAudit.hidden = false; document.dispatchEvent(new Event("visibilitychange")); });
    await page.getByText("Resumed 中文🚀", { exact: true }).waitFor();
    const completedCount = requests.length;
    await page.waitForTimeout(1400); assert.equal(requests.length, completedCount);
    assert.equal(requests.at(-1), 0, "visibility does not reset or advance the server byte cursor without bytes");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("SSE open and reconnect each check 200 settled Runs once and poll only missed changes", { timeout: 20_000 }, async () => {
  const polls = [], batches = [];
  const { context, page, errors } = await fixture("case=reconnect", async (route, command, body) => {
    if (command === "conversation_revisions") {
      batches.push(body.runIds);
      if (batches.length === 2) return route.fulfill({ status: 503, json: { error: "Temporary outage" } });
      const result = body.runIds.map(id => id === "idle-42" || (id === "idle-43" && batches.length >= 3)
        ? 201 : Number(id.slice(5)) + 1);
      return route.fulfill({ json: { result } });
    }
    polls.push([command, body.runId]);
    return route.fulfill({ json: { result: { version: "history:201", snapshot: {
      ...runFixture(body.runId, 201), originalGoal: "edited", graph: { nodes: [], edges: [] }, nodes: {}, executions: [],
      phase: "completed", events: [{ type: "conversation_renamed", sequence: 201, timestamp: 1, title: "edited" }],
    } } } });
  });
  try {
    await page.evaluate(async () => {
      const events = await import("/src/services/runtimeEvents.ts");
      window.EventSource = class extends EventTarget {
        constructor() { super(); queueMicrotask(() => this.onopen()); }
        close() {}
      };
      events.enableRuntimeEvents();
      let hidden = false;
      Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
      window.performanceAudit.reconnect = () => {
        for (const value of [true, false]) {
          hidden = value;
          document.dispatchEvent(new Event("visibilitychange"));
        }
      };
    });
    const reconnect = async () => {
      const complete = page.waitForResponse(response => response.url().endsWith("/conversation_revisions"));
      await page.evaluate(() => window.performanceAudit.reconnect());
      await (await complete).finished();
      await page.waitForTimeout(150);
    };
    await page.waitForFunction(() => window.performanceAudit.lastRun === "idle-42");
    assert.equal(batches.length, 1, "reconcile even before any disconnect");
    await reconnect();
    assert.deepEqual(polls, [["snapshot_if_changed", "idle-42"]], "a failed batch must not fan out into 200 individual reads");
    await page.waitForFunction(() => window.performanceAudit.lastRun === "idle-43");
    await reconnect();
    assert.deepEqual(batches.map(ids => new Set(ids).size), [200, 200, 200, 200]);
    assert.deepEqual(polls, [["snapshot_if_changed", "idle-42"], ["snapshot_if_changed", "idle-43"]]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

async function withRenderProbe(check) {
  const context = await browser.newContext({ locale: "en-US", reducedMotion: "reduce" });
  const config = { repository: "/perf", model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const front = { ...runFixture("front", 1), config, planType: "graph", phase: "completed", approved: true, paused: false,
    originalGoal: "Front goal", graph: { nodes: [{ id: "task", task: "Example" }], edges: [] },
    nodes: { task: { status: "completed" } }, plan: null, executions: [], events: [], base: "", feedbackCounts: {} };
  let back = { ...front, ...runFixture("back", 1), title: "Background" };
  await context.addInitScript(() => {
    localStorage.setItem("pi_n_language_v1", "en");
    window.renderCounts = { App: 0, useGraphElements: 0 };
  });
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: front, runs: ["front", "back"], conversations: fixtureSummaries([front, back]),
        repositoryInfo: { name: "Performance", path: config.repository, branch: "main", clean: true, head: "" }, dataPath: "/mock" }; break;
      case "snapshot": case "history": result = body.runId === "back" ? back : front; break;
      case "snapshot_if_changed": result = body.runId === "back" ? { version: back.title, snapshot: back }
        : { version: "front", snapshot: body.runId === "front" ? front : null }; break;
      case "repository_status": result = { repository: config.repository, valid: true }; break;
      case "get_file_changes": result = fixtureFileChanges(body); break;
      case "list_plannings": result = []; break;
      case "provider_auth": result = { providers: [], models: [], warning: null }; break;
      default: result = {};
    }
    await route.fulfill({ json: { result } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const errors = [];
  page.on("pageerror", error => errors.push(String(error)));
  const counts = () => page.evaluate(() => window.renderCounts);
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.evaluate(async () => {
      const { plannerApi } = await import("/src/services/backend/planner.ts");
      let attempt = 0;
      plannerApi.planGoalStream = ({ revisionRunId: runId }, emit, signal) => {
        if (!runId) return new Promise((_, reject) => {
          window.settlePending = failed => failed ? reject(new Error("Request rejected"))
            : emit({ type: "run_started", runId: "accepted" });
        });
        emit({ type: "run_started", runId, planningId: `${runId}-${++attempt}` });
        emit({ type: "planner", event: { type: "message_start", message: { role: "assistant", content: [] } } });
        window.delta = delta => emit({ type: "planner", event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta } } });
        window.delta("Streaming");
        return new Promise((_, reject) => {
          window.plannerSignal = signal;
          window.endStoppedStream = () => reject(new Error("Planning was stopped for this Run"));
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      };
    });
    const start = async id => {
      await page.locator(`[data-run-id="${id}"]`).click();
      await page.locator(`[data-run-id="${id}"].chosen:not(.is-loading)`).waitFor();
      await page.locator('.graph-canvas .react-flow__node[data-id="task"]').waitFor();
      const input = page.locator(".pane-bottom-chat textarea");
      await input.fill("Follow up");
      await input.press("Enter");
      await page.getByText("Streaming", { exact: true }).waitFor();
    };
    await check({ page, start, counts, setBackPhase(phase) {
      back = { ...back, ...(phase === "running"
        ? runFixture("back", 2, { live: true, active: true, scheduling: true }) : settledFixture("back", 3)),
        phase, title: `Background ${phase}` };
      return back.title;
    } });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

test("landing edits stay local, batch writes and flush the latest text on pagehide", () =>
  withRenderProbe(async ({ page, counts }) => {
    const before = await counts();
    const result = await page.locator(".landing-screen textarea").evaluate(input => {
      const key = "pi_n_landing_goal_drafts:/perf";
      const write = Storage.prototype.setItem;
      let writes = 0;
      Storage.prototype.setItem = function (name, value) {
        if (name === key) writes++;
        write.call(this, name, value);
      };
      try {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        for (const char of "hello-world-123") {
          setter.call(input, input.value + char);
          input.dispatchEvent(new InputEvent("input", { bubbles: true, data: char }));
        }
        return { writes, value: localStorage.getItem(key) };
      } finally { Storage.prototype.setItem = write; }
    });
    assert.deepEqual(result, { writes: 1, value: "h" });
    assert.deepEqual(await counts(), before);
    // pagehide itself resets the shell's terminal sessions.
    assert.equal(await page.evaluate(() => {
      window.dispatchEvent(new Event("pagehide"));
      return localStorage.getItem("pi_n_landing_goal_drafts:/perf");
    }), "hello-world-123");
  }));

for (const delayed of [false, true]) test(`the first live graph preview still enters when it arrives before workbench mount (${delayed ? "slow" : "warm"} canvas)`, { timeout: 30_000 }, () =>
  withRenderProbe(async ({ page }) => {
    if (delayed) await page.route("**/src/components/graph/GraphCanvas.tsx*", async route => {
      // Hold the canvas longer than the entrance lifetime after the pane mounts.
      await page.locator(".graph-canvas").waitFor();
      await page.waitForTimeout(1500);
      await route.continue();
    });
    const graph = { nodes: [{ id: "early", task: "early" }], edges: [] };
    await page.evaluate(async ({ graph, graphView }) => {
      const { plannerApi } = await import("/src/services/backend/planner.ts");
      plannerApi.planGoalStream = ({ goal }, emit) => {
        emit({ type: "run_started", runId: "new-graph" });
        emit({ type: "graph_preview", eventCursor: 1, graph, graphView });
        return new Promise(() => {});
      };
      new MutationObserver(() => {
        if (document.querySelector('.react-flow__node[data-id="early"].node-entering')) window.sawEntrance = true;
      }).observe(document.body, { childList: true, attributes: true, attributeFilter: ["class"], subtree: true });
    }, { graph, graphView: fixtureGraphView(graph, { layers: [["early"]] }) });
    await page.locator(".landing-screen").getByRole("button", { name: "Compile", exact: true }).click();
    const input = page.locator(".landing-screen textarea");
    await input.fill("Early preview");
    await input.press("Enter");
    const node = page.locator('.react-flow__node[data-id="early"]');
    await node.waitFor();
    assert.equal(await page.evaluate(() => !!window.sawEntrance), true);
    await page.locator('.react-flow__node[data-id="early"].node-entering').waitFor({ state: "detached" });
    assert.equal(await node.count(), 1);
  }));

test("background cards and live Planner text do not render the App shell or reproject the graph", { timeout: 30_000 }, () =>
  withRenderProbe(async ({ page, start, counts, setBackPhase }) => {
    await start("front");
    const before = await counts();
    assert.ok(before.App > 0 && before.useGraphElements > 0, "both render probes are installed");
    for (const phase of ["running", "completed"]) {
      const title = setBackPhase(phase);
      await page.evaluate(async version => {
        const events = await import("/src/services/runtimeEvents.ts");
        events.dispatchSnapshotChangedForTest({ runId: "back", version });
      }, title);
      const card = page.locator('[data-run-id="back"]');
      await card.getByText(title, { exact: true }).waitFor();
      await card.locator(".running-pulse").waitFor({ state: phase === "running" ? "visible" : "detached" });
      assert.deepEqual(await counts(), before, "sidebar activity stays out of the foreground");
    }
    for (let i = 1; i <= 3; i++) {
      await page.evaluate(() => window.delta("!"));
      await page.getByText(`Streaming${"!".repeat(i)}`, { exact: true }).waitFor();
      assert.deepEqual(await counts(), before, "only the live conversation receives the frame");
    }
  }));

test("a delayed Stop response cannot retire a newer Planner turn in the same Run", { timeout: 30_000 }, () =>
  withRenderProbe(async ({ page, start }) => {
    await start("front");
    await page.evaluate(async () => {
      const { conversationApi } = await import("/src/services/backend/conversation.ts");
      const previous = await conversationApi.snapshotForRun("front");
      conversationApi.control = (action, fields) => new Promise(resolve => {
        window.pendingStop = { action, ...fields };
        window.finishStop = () => resolve(previous);
      });
    });
    const stop = page.getByRole("button", { name: "Click to interrupt execution", exact: true });
    await stop.click();
    await page.waitForFunction(() => !!window.pendingStop);
    assert.deepEqual(await page.evaluate(() => window.pendingStop),
      { action: "stop_planner", runId: "front", planningId: "front-1" });
    // Stop can be rejected. The old stream stays attached until the backend
    // reports its terminal event, which may arrive before the control reply.
    assert.equal(await page.evaluate(() => window.plannerSignal.aborted), false);
    await page.evaluate(() => window.endStoppedStream());
    await stop.waitFor({ state: "detached" });
    const input = page.locator(".pane-bottom-chat textarea");
    await input.fill("New turn in the same Run");
    await input.press("Enter");
    await stop.waitFor();
    await page.evaluate(() => window.delta(" again"));
    await page.getByText("Streaming again", { exact: true }).waitFor();
    await page.evaluate(() => {
      window.finishStop();
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    assert.equal(await page.evaluate(() => window.plannerSignal.aborted), false);
    assert.equal(await stop.count(), 1, "Stop belongs to the new turn now");
  }));

for (const outcome of ["confirmation", "rejection", "steer receipt"]) {
  test(`a detached ${outcome} cannot flush another Planner's hidden frame`, { timeout: 30_000 }, () =>
    withRenderProbe(async ({ page, start, counts }) => {
      if (outcome === "steer receipt") {
        await start("back");
        await page.evaluate(async () => {
          const { conversationApi } = await import("/src/services/backend/conversation.ts");
          const snapshot = await conversationApi.snapshotForRun("back");
          conversationApi.control = (action, fields) => new Promise(resolve => {
            const owner = { planning_id: fields.planningId, request_id: fields.requestId };
            window.pendingSteer = { action, ...fields };
            window.settlePending = () => resolve({ ...snapshot, eventCursor: 2, capabilities: { ...snapshot.capabilities, version: 2 }, events: [
              { type: "planner_steer_submitted", ...owner, sequence: 1, timestamp: 1, instruction: fields.instruction, receipt_in_metadata: true },
              { type: "planner_steer_status", ...owner, sequence: 2, timestamp: 2, status: "queued" },
            ] });
          });
        });
      }
      const input = page.locator(outcome === "steer receipt" ? ".pane-bottom-chat textarea" : ".landing-screen textarea");
      await input.fill("Delayed request");
      await input.press("Enter");
      await page.waitForFunction(() => !!window.settlePending);
      if (outcome === "steer receipt") {
        const { action, runId, planningId, instruction, requestId } = await page.evaluate(() => window.pendingSteer);
        assert.deepEqual([action, runId, planningId, instruction], ["steer_planner", "back", "back-1", "Delayed request"]);
        assert.match(requestId, /^[0-9a-f-]{36}$/);
      }
      await start("front");
      const before = await counts();
      await page.evaluate(failed => {
        Object.defineProperty(document, "hidden", { configurable: true, value: true });
        document.dispatchEvent(new Event("visibilitychange"));
        window.delta(" hidden");
        window.settlePending(failed);
      }, outcome === "rejection");
      if (outcome === "confirmation") await page.locator('[data-run-id="accepted"]').waitFor();
      if (outcome === "rejection") await page.locator('[data-run-id^="pending-"]').waitFor({ state: "detached" });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await page.getByText("Streaming hidden", { exact: true }).count(), 0);
      assert.deepEqual(await counts(), before, "an old receipt must not change foreground messages");
      await page.evaluate(() => {
        delete document.hidden;
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await page.getByText("Streaming hidden", { exact: true }).waitFor();
    }));
}

test("bootstrap renders 24 authoritative summaries with no history or blank-title requests", { timeout: 30_000 }, async () => {
  const context = await browser.newContext({ locale: "en-US" });
  const config = { repository: "/perf", model: "", thinkingLevel: "medium", maxParallel: 0, maxFeedback: 3, autoApprove: false };
  const info = { name: "Performance", path: "/perf", branch: "main", clean: true, head: "" };
  const empty = homeFixture();

  const snapshots = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`perf-${i}`, { ...empty, ...settledFixture(`perf-${i}`, 1), config, phase: "completed",
    originalGoal: i % 3 ? `Goal ${i}` : "", graph: empty.graph }]));
  const histories = [], snapshotPolls = [], statusReads = [], discovery = [], errors = [];
  let active = 0, maximum = 0;
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    let result;
    switch (command) {
      case "bootstrap": result = { config, snapshot: snapshots["perf-0"], runs: Object.keys(snapshots), repositoryInfo: info, dataPath: "/mock",
        conversations: Object.values(snapshots).map(snapshot => ({ runId: snapshot.runId, repository: config.repository,
          title: snapshot.originalGoal, phase: snapshot.phase, hasActiveExecutions: false })) }; break;
      case "history":
        histories.push(body.runId); active++; maximum = Math.max(maximum, active);
        await new Promise(resolve => setTimeout(resolve, 50)); active--; result = snapshots[body.runId]; break;
      case "repository_status": statusReads.push(body.includeBranch); result = { repository: body.repository, valid: true, error: null }; break;
      case "snapshot_if_changed": snapshotPolls.push(body.runId); result = { version: "fixed", snapshot: snapshots[body.runId] ?? null }; break;
      case "list_plannings": discovery.push(body.activeOnly); result = []; break;
      case "provider_auth": result = { providers: [], models: [], warning: null }; break;
      default: errors.push(`Unexpected API: ${command}`); result = null;
    }
    await route.fulfill({ json: { result } });
  });
  const page = await context.newPage(); page.setDefaultTimeout(10_000); page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.waitForFunction(() => document.querySelectorAll(".run-item").length === 24);
    // Cover two disconnected polling cycles, not only the first painted frame.
    await page.waitForTimeout(5500);
    assert.equal(histories.length, 0); assert.equal(maximum, 0);
    assert.deepEqual(discovery, [true], "startup must request only active turns");
    assert.deepEqual(statusReads, [true, true], "one combined check on open, one at 2s, then idle backoff");
    assert.deepEqual(snapshotPolls, [], "settled summaries must not shift history restoration into snapshot polling");
    assert.equal(await page.locator(".run-title-text.is-resolving").count(), 0);
    assert.equal(histories.includes("perf-0"), false);
    assert.deepEqual(errors, []);
    console.log(`Bootstrap acceptance: 24 Runs, ${histories.length} history requests, ${snapshotPolls.length} snapshot polls after two polling cycles`);
  } finally { await context.close(); }
});

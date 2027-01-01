import assert from "node:assert/strict";
import test from "node:test";
import { fixtureExecutionPage } from "./fixtures/current-api.mjs";
import { registerConversationHistory, line, assistant, startTool, endTool } from "./fixtures/conversation-history-ui.mjs";

const { newPage, ui } = registerConversationHistory(import.meta.url);

async function assertHistoryWheelProgress(page, scroller) {
  await scroller.waitFor();
  await page.waitForFunction(element => element.scrollHeight - element.clientHeight > 1800, await scroller.elementHandle());
  await scroller.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await page.waitForTimeout(200);
  await scroller.hover({ position: { x: 10, y: 80 } });
  await page.mouse.wheel(0, -800);
  await page.waitForTimeout(300);
  for (let index = 0; index < 6; index++) {
    const before = await scroller.evaluate(element => {
      const view = element.getBoundingClientRect();
      const row = [...element.querySelectorAll("[data-transcript-id]")].find(item => {
        const rect = item.getBoundingClientRect();
        return rect.bottom > view.top + 1 && rect.top < view.bottom - 1;
      });
      return row && { id: row.dataset.transcriptId, top: row.getBoundingClientRect().top, scroll: element.scrollTop };
    });
    assert.ok(before, "a retained transcript row must be visible");
    await page.mouse.wheel(0, -80);
    await page.waitForTimeout(300);
    const after = await scroller.locator(`[data-transcript-id="${before.id}"]`).evaluate(row => ({
      top: row.getBoundingClientRect().top, scroll: row.closest(".initial-query-scroll").scrollTop }));
    assert.ok(Math.abs(after.top - before.top - 80) <= 4,
      `scrollback must preserve the wheel motion: ${JSON.stringify({ index, before, after })}`);
  }
}

for (const mode of ["serial", "graph", "merger", "node-merger"]) {
  test(`${mode}: execution history preserves upward wheel progress`, { timeout: 60_000 }, async () => {
    const output = Array.from({ length: 100 }, (_, index) =>
      assistant(`MODE_HISTORY_${index} ` + (index % 2 ? "wrapped content ".repeat(40) : "short"))).join("");
    const { context, page, errors } = await newPage(route => {
      const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
      const result = command === "get_merger_prompt"
        ? { runId: body.runId, executionId: body.executionId, prompt: "Merge the completed work." }
        : command === "get_execution_output"
          ? fixtureExecutionPage(body, [{ runId: "footer-run", executions: [{ id: "current", status: "completed", output }] }])
          : {};
      return route.fulfill({ json: { result } });
    });
    try {
      page.setDefaultTimeout(30_000);
      await page.goto(`${ui.origin}/__workspace-footer?mode=${mode}`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.setExecutions);
      await page.evaluate(output => {
        window.audit.startExecution();
        window.audit.setExecutions([{ id: "current", node: "task", status: "completed", output,
          revision: 1, attempt: 1, startedAt: 1, completedAt: 2, sessionId: "s", worktree: "/mock", before: "", after: "" }]);
        window.audit.finish();
      }, output);
      await page.locator('[data-execution-id="current"] [data-transcript-id]').first().waitFor({ state: "attached" });
      await page.locator(".initial-query-scroll.conversation-ready").waitFor();
      await assertHistoryWheelProgress(page, page.locator(".initial-query-scroll"));
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

for (const [attempt, interrupt] of [["older", true], ["latest", true], ["older", false]]) {
  test(`scrolling ${interrupt ? "during" : "after"} the ${attempt} attempt reveal gives control back to the reader`, { timeout: 30_000 }, async () => {
    const executions = ["older", "latest"].map((id, index) => ({
      id, node: "task", status: index ? "completed" : "failed", revision: 1, attempt: index + 1,
      startedAt: index + 1, completedAt: index + 2, sessionId: id, worktree: "/mock", before: "", after: "",
      output: Array.from({ length: 80 }, (_, i) => assistant(`${id}_ROW_${i}`)).join(""),
    }));
    const { context, page, errors } = await newPage(route => {
      const result = route.request().url().endsWith("/get_execution_output")
        ? fixtureExecutionPage(route.request().postDataJSON(), [{ runId: "footer-run", executions }]) : {};
      return route.fulfill({ json: { result } });
    });
    try {
      await page.goto(`${ui.origin}/__workspace-footer?mode=graph`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.setExecutions);
      await page.evaluate(attempts => {
        window.audit.startExecution();
        window.audit.setExecutions(attempts);
        window.audit.finish();
      }, executions);
      const pane = page.locator(".initial-query-scroll.conversation-ready");
      await pane.locator('[data-execution-id="latest"][aria-busy="false"]').waitFor();
      const header = pane.locator(".execution-record-panel .session-label-toggle").nth(attempt === "older" ? 0 : 1);
      if (await header.getAttribute("aria-expanded") === "true") {
        await header.evaluate(button => button.click());
        await page.waitForFunction(el => el.ariaExpanded === "false", await header.elementHandle());
      }
      await header.evaluate(button => button.click());
      await pane.locator(`[data-execution-id="${attempt}"][aria-busy="false"]`).waitFor();
      if (interrupt) {
        await page.waitForTimeout(75);
        const before = await pane.evaluate(el => {
          el.dispatchEvent(new WheelEvent("wheel", { deltaY: -150, bubbles: true }));
          el.scrollTop -= 150;
          return el.scrollTop;
        });
        await page.waitForTimeout(650);
        assert.ok(Math.abs(await pane.evaluate(el => el.scrollTop) - before) < 3, "timer must not reclaim scrollTop");
      } else {
        await page.waitForTimeout(650);
      }
      await pane.evaluate(el => {
        el.dispatchEvent(new WheelEvent("wheel", { deltaY: 150, bubbles: true }));
        el.scrollTop = el.scrollHeight;
      });
      await page.waitForFunction(el => el.dataset.transcriptFollowing === "true", await pane.elementHandle(), { timeout: 1000 });
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("scrolling into a deferred history loader keeps the next reply in place when older rows arrive", { timeout: 30_000 }, async () => {
  const executions = ["older", "current"].map(id => ({ id, status: "completed",
    // Together these exceed the eager history budget; each fits in one page.
    output: line({ type: "opaque", pad: "x".repeat(270_000) }) +
      Array.from({ length: 100 }, (_, i) => assistant(`${id}_ROW_${i}` + (i % 3 === 1 ? " wrapped text".repeat(60) : ""))).join("") }));
  let releaseOlder;
  const gate = new Promise(resolve => { releaseOlder = resolve; });
  const { context, page, errors } = await newPage(async route => {
    if (!route.request().url().endsWith("/get_execution_output")) return route.fulfill({ json: { result: {} } });
    const body = route.request().postDataJSON();
    if (body.executionId === "older") await gate;
    return route.fulfill({ json: { result: fixtureExecutionPage(body, [{ runId: "footer-run", executions }]) } });
  });
  try {
    await page.goto(`${ui.origin}/__workspace-footer?mode=serial`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.setExecutions);
    await page.evaluate(attempts => {
      window.audit.startExecution();
      window.audit.setExecutions(attempts);
      window.audit.finish();
    }, executions.map(({ id, output, status }, i) => ({ id, status, node: "task", output: "", outputBytes: Buffer.byteLength(output),
      revision: 1, attempt: i + 1, startedAt: i + 1, completedAt: i + 2, sessionId: "s", worktree: "/mock", before: "", after: "" })));
    const pane = page.locator(".initial-query-scroll.conversation-ready");
    await pane.locator('[data-execution-id="current"][aria-busy="false"]').waitFor();
    await pane.evaluate(el => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
      const stub = el.querySelector('[data-deferred-execution-id="older"]');
      el.scrollTop += stub.getBoundingClientRect().bottom - el.getBoundingClientRect().top + 1000;
    });
    const loader = pane.locator('[data-execution-id="older"] .transcript-loading');
    await loader.waitFor({ state: "attached" });
    await loader.evaluate(element => {
      // Move halfway into the loader while the earlier request is blocked.
      const pane = element.closest(".initial-query-scroll");
      pane.scrollTop += element.getBoundingClientRect().bottom - pane.getBoundingClientRect().top - 60;
    });
    await page.getByText("current_ROW_0", { exact: true }).waitFor();
    await pane.evaluate(el => {
      const row = el.querySelector('[data-execution-id="current"] [data-transcript-id]');
      window.audit.frames = [];
      const sample = () => {
        const older = el.querySelector('[data-execution-id="older"] .execution-transcript-content');
        window.audit.frames.push({ top: row.isConnected ? row.getBoundingClientRect().top : null,
          blank: !!older && !older.textContent.includes("older_ROW_99") });
        if (!window.audit.done) requestAnimationFrame(sample);
      };
      sample();
    });
    releaseOlder();
    await pane.locator('[data-execution-id="older"][aria-busy="false"]').waitFor();
    const frames = await page.evaluate(() => { window.audit.done = true; return window.audit.frames; });
    assert.ok(frames.length > 1 && frames.every(({ top, blank }) => !blank && top !== null && Math.abs(top - frames[0].top) <= 2),
      `reply shifted or exposed a blank spacer during reveal: ${JSON.stringify(frames)}`);
    await page.getByText("older_ROW_99", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally { releaseOlder(); await context.close(); }
});

test("Planner virtualized Markdown code blocks have no transformed row layer during scrollback", { timeout: 30_000 }, async () => {
  const content = Array.from({ length: 48 }, (_, index) => assistant(index === 30
    ? "PLANNER_CODE_ROW_" + index + "\n\n```sh\nprintf 'terminal output\\n'\n```"
    : `PLANNER_SCROLL_ROW_${index}`)).join("");
  const bytes = Buffer.from(content);
  const { context, page, errors } = await newPage(async route => {
    const body = route.request().postDataJSON();
    const command = new URL(route.request().url()).pathname.slice(5);
    if (command !== "get_planning_output") return route.fulfill({ json: { result: {} } });
    const start = body.offset ?? 0, end = body.before ?? bytes.length;
    return route.fulfill({ json: { result: { runId: body.runId, planningId: body.planningId, role: "planner",
      content: bytes.subarray(start, end).toString(), startOffset: start, nextOffset: end, totalBytes: bytes.length,
      complete: end === bytes.length, running: false } } });
  });
  try {
    await page.goto(`${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.selectHistory);
    await page.evaluate(() => {
      window.audit.setRunning(false);
      window.audit.setPlanningIds(["planner-latest"]);
      window.audit.selectHistory("planner");
    });
    const scroller = page.locator("[data-shared-scroll]");
    await page.waitForFunction(() => document.querySelector("[data-shared-scroll]")?.scrollHeight > 2000);
    await scroller.evaluate(element => { element.scrollTop = element.scrollHeight * 0.62; });
    const code = page.locator(".markdown-content pre code");
    await code.waitFor();
    const transform = await code.evaluate(element => {
      const row = element.closest(".chat-message-row");
      return row ? getComputedStyle(row).transform : null;
    });
    assert.equal(transform, "none", "virtualized Markdown rows should not promote nested terminal blocks into transformed layers");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("live Planner history preserves upward wheel progress", { timeout: 60_000 }, async () => {
  const { context, page, errors } = await newPage(route => route.fulfill({ json: { result: {} } }));
  try {
    page.setDefaultTimeout(30_000);
    await page.goto(`${ui.origin}/__history?case=plannerRoute&longThinking=1`, { waitUntil: "domcontentloaded" });
    await page.locator(".planner-transcript [data-transcript-id]").first().waitFor({ state: "attached" });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();
    await assertHistoryWheelProgress(page, page.locator(".initial-query-scroll"));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const role of ["node", "planner"]) {
  test(`${role}: upward gesture during initial history fill preserves the visible row`, { timeout: 30_000 }, async () => {
    const prefix = Array.from({ length: 50 }, (_, i) => assistant(`PREFIX_FILL_${i}`)).join("");
    const tail = Array.from({ length: 4 }, (_, i) => assistant(`TAIL_FILL_${i}`)).join("");
    const data = Buffer.from(prefix + tail), split = Buffer.byteLength(prefix);
    let releaseOlder;
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON();
      const command = new URL(route.request().url()).pathname.slice(5);
      if (command !== (role === "node" ? "get_execution_output" : "get_planning_output") ||
          (role === "planner" && body.planningId !== "planner-latest")) return route.fulfill({ json: { result: {} } });
      const end = body.before ?? data.length;
      const start = body.tail ? (body.before === undefined ? split : 0) : body.offset;
      if (body.before !== undefined) await new Promise(resolve => { releaseOlder = resolve; });
      try { await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        planningId: body.planningId, role: "planner", content: data.subarray(start, end).toString(), startOffset: start,
        nextOffset: end, totalBytes: data.length, complete: end === data.length, status: "running", running: true } } }); } catch {}
    });
    try {
      await page.goto(`${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.selectHistory);
      if (role === "planner") await page.evaluate(() => {
        window.audit.setPlanningIds(["planner-latest"]);
        window.audit.selectHistory("planner");
      });
      const cache = () => page.evaluate(role => role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning(), role);
      await page.waitForFunction(role => !!(role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning()), role);
      for (let i = 0; i < 100 && !releaseOlder; i++) await page.waitForTimeout(10);
      assert.ok(releaseOlder, "the short tail automatically requests older history");
      await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".initial-query-scroll")).opacity) > 0.99);
      const scroller = page.locator("[data-shared-scroll]");
      // Scroll away from the bottom while the automatic request is still in
      // flight. Its page then commits without the caller asking to preserve the
      // reader, so the commit itself must remember that the gesture took over.
      await scroller.hover(); await page.mouse.wheel(0, -80);
      await page.waitForTimeout(100);
      const anchor = await scroller.evaluate(element => {
        // Track the last rendered row: the page commits below and above it, and
        // a short fixture tail must not depend on an exactly full row landing in
        // the viewport for this measurement to exist.
        const row = [...element.querySelectorAll("[data-transcript-id]")].at(-1);
        return row ? { id: row.dataset.transcriptId, top: row.getBoundingClientRect().top } : null;
      });
      assert.ok(anchor, "the reader has a retained row while the page is in flight");
      releaseOlder();
      await page.waitForFunction(role => (role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning())?.startOffset === 0, role);
      await page.waitForTimeout(200);
      assert.equal((await cache()).startOffset, 0);
      const nextTop = await page.evaluate(({ id }) => {
        const row = [...document.querySelectorAll("[data-transcript-id]")].find(candidate => candidate.dataset.transcriptId === id);
        return row?.getBoundingClientRect().top ?? null;
      }, anchor);
      assert.ok(nextTop !== null, "the retained row is still mounted");
      assert.ok(Math.abs(nextTop - anchor.top) <= 3, `initial fill dragged the reading anchor ${nextTop - anchor.top}px`);
      assert.deepEqual(errors, []);
    } finally { releaseOlder?.(); await context.close(); }
  });
}

for (const role of ["node", "planner"]) {
  test(`${role}: continued scrollback joins a quiet prefetch before the loaded rows run out`, { timeout: 30_000 }, async () => {
    const replies = (label, count) => Array.from({ length: count }, (_, i) => assistant(`${label}_${i}`)).join("");
    const prefix = replies("PREVIOUS_PAGE", 50), split = Buffer.byteLength(prefix);
    const log = Buffer.from(prefix + replies("RECENT", 120));
    // A Planner page can be missing in the middle, far from the list's top.
    const previous = Buffer.from(replies("EARLIER_REVISION", 80));
    let release, reads = 0;
    const gate = new Promise(resolve => { release = resolve; });
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON();
      const data = body.planningId === "planner-previous" ? previous : log;
      const end = body.before ?? data.length;
      const start = body.tail ? (body.before === undefined && data === log ? split : 0) : body.offset;
      if (body.before !== undefined) { reads++; await gate; }
      await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        planningId: body.planningId, role: "planner", content: data.subarray(start, end).toString(),
        startOffset: start, nextOffset: end, totalBytes: data.length, complete: end === data.length,
        status: "completed", running: false } } });
    });
    try {
      await page.goto(`${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.selectHistory);
      await page.evaluate(role => { window.audit.setRunning(false); window.audit.selectHistory(role); }, role);
      const pane = page.locator("[data-shared-scroll]");
      if (role === "planner") await page.waitForFunction(() => window.audit.planningCacheKeys().includes("regression:planner-previous"));
      await pane.locator(role === "node" ? '[data-execution-id][aria-busy="false"]' : '.planning-activity[aria-busy="false"]').waitFor();
      await page.waitForFunction(role => (role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning())?.startOffset > 0, role);
      await pane.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await page.getByText("RECENT_119", { exact: true }).waitFor();
      assert.equal(reads, 0, "opening a conversation should not initiate scrollback");
      const approach = screens => pane.evaluate((el, screens) => {
        const boundary = el.querySelector('[data-transcript-source-start="planner-latest"]') ?? el.querySelector(".virtualized-transcript-container");
        el.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
        el.scrollTop += boundary.getBoundingClientRect().top - el.getBoundingClientRect().top + screens * el.clientHeight;
      }, screens);
      await approach(3.5);
      for (let i = 0; !reads && i < 50; i++) await page.waitForTimeout(20);
      assert.equal(reads, 1, "prefetch with several screens still available");
      await page.waitForTimeout(220);
      assert.equal(await pane.locator(".transcript-history-status .spin").count(), 0);
      release();
      await page.waitForTimeout(150);
      await approach(1.25);
      await page.waitForTimeout(100);
      assert.equal(await page.evaluate(role => (role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning()).startOffset, role), split);
      const anchor = await pane.evaluate(el => {
        const top = el.getBoundingClientRect().top;
        const row = [...el.querySelectorAll("[data-transcript-id]")].find(r => r.getBoundingClientRect().top >= top);
        const before = row.getBoundingClientRect().top;
        el.scrollTop -= 160;
        return { id: row.dataset.transcriptId, before };
      });
      await page.waitForFunction(role => (role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning()).startOffset === 0, role);
      const after = await pane.locator(`[data-transcript-id="${anchor.id}"]`).evaluate(row => row.getBoundingClientRect().top);
      assert.ok(Math.abs(after - anchor.before - 160) <= 2, "only the requested scroll should move the retained row");
      assert.equal(reads, 1, "reuse the held page");
      assert.deepEqual(errors, []);
    } finally { release(); await context.close(); }
  });

  test(`${role}: delayed prepend and simultaneous append preserve the current visible row`, { timeout: 30_000 }, async () => {
    const prefix = Array.from({ length: 80 }, (_, i) => assistant(`OLDER_ANCHOR_${i}`)).join("");
    const tail = Array.from({ length: 60 }, (_, i) => assistant(`VISIBLE_ANCHOR_${i}`)).join("");
    let data = prefix + tail, releaseOlder;
    const waiting = [];
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON();
      if (body.planningId === "planner-previous") {
        const text = assistant("PREVIOUS_ANCHOR_REVISION"), total = Buffer.byteLength(text);
        return route.fulfill({ json: { result: { planningId: body.planningId, role: "planner", content: text,
          startOffset: 0, nextOffset: total, totalBytes: total, complete: true, running: false } } });
      }
      if (body.before !== undefined) await new Promise(resolve => { releaseOlder = resolve; waiting.push(resolve); });
      const bytes = Buffer.from(data), end = body.before ?? bytes.length;
      const start = body.tail ? (body.before === undefined ? Buffer.byteLength(prefix) : 0) : body.offset;
      try { await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        planningId: body.planningId, role: "planner", content: bytes.subarray(start, end).toString(), startOffset: start,
        nextOffset: end, totalBytes: bytes.length, complete: end === bytes.length, status: "running", running: true } } }); } catch {}
    });
    try {
      await page.goto(`${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.selectHistory);
      if (role === "planner") await page.evaluate(() => window.audit.selectHistory("planner"));
      await page.waitForFunction(role => !!(role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning()), role);
      await page.waitForTimeout(150);
      const scroller = page.locator("[data-shared-scroll]");
      await scroller.evaluate(element => { element.scrollTop = 550; });
      await page.waitForTimeout(50);
      await scroller.evaluate(element => { element.scrollTop = 400; });
      for (let i = 0; i < 50 && !releaseOlder; i++) await page.waitForTimeout(20);
      assert.ok(releaseOlder, "upward scrolling starts an automatic older-page request before the pane top");
      const status = page.getByRole("status", { name: "Loading earlier records…" });
      await status.waitFor({ state: "attached" });
      const appearance = await status.evaluate(element => {
        const style = getComputedStyle(element), transcript = element.nextElementSibling;
        return { position: style.position,
          separated: !transcript || element.getBoundingClientRect().bottom <= transcript.getBoundingClientRect().top + 1 };
      });
      assert.equal(appearance.position, "static");
      assert.ok(appearance.separated, "the paging indicator owns a line; it never overlays a message");
      // The user keeps moving while the network is delayed. The anchor must be
      // captured at commit, not at request start.
      await scroller.hover(); await page.mouse.wheel(0, -70);
      data += assistant("LIVE_DURING_PREPEND");
      await page.waitForFunction(role => (role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning())?.text.includes("LIVE_DURING_PREPEND"), role);
      await page.waitForTimeout(100);
      const anchor = await scroller.evaluate(element => {
        const top = element.getBoundingClientRect().top;
        // The page below the preceding Planner turn lands above the newest
        // rows, so track a row under that insertion instead of the older
        // section that stays above it.
        const row = [...element.querySelectorAll("[data-transcript-id]")].filter(row => {
          const rect = row.getBoundingClientRect();
          return rect.top >= top && rect.bottom <= top + element.clientHeight;
        }).at(-1);
        return row ? { id: row.dataset.transcriptId, top: row.getBoundingClientRect().top } : null;
      });
      assert.ok(anchor, "the virtualized reader has a fully visible retained row");
      await page.evaluate(anchor => {
        window.audit.anchorSamples = [];
        const until = performance.now() + 400;
        const sample = () => {
          const row = [...document.querySelectorAll("[data-transcript-id]")].find(row => row.dataset.transcriptId === anchor.id);
          if (row) window.audit.anchorSamples.push(row.getBoundingClientRect().top);
          if (performance.now() < until) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      }, anchor);
      releaseOlder();
      await page.waitForFunction(role => (role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning())?.startOffset === 0, role);
      await page.waitForTimeout(200);
      const nextTop = await page.locator(`[data-transcript-id="${anchor.id}"]`).evaluate(row => row.getBoundingClientRect().top);
      assert.ok(Math.abs(nextTop - anchor.top) <= 3, `reading anchor moved ${nextTop - anchor.top}px`);
      const samples = await page.evaluate(() => window.audit.anchorSamples);
      assert.ok(samples.length >= 3, "sample actual painted frames, not only the final scroll position");
      assert.ok(samples.every(top => Math.abs(top - anchor.top) <= 3), `transient anchor drift: ${JSON.stringify(samples)}`);
      const cached = await page.evaluate(role => role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning(), role);
      assert.equal(cached.offset, Buffer.byteLength(data));
      assert.ok(cached.text.includes("LIVE_DURING_PREPEND"));
      assert.equal(await page.getByRole("button", { name: "Load earlier history", exact: true }).count(), 0);
      assert.deepEqual(errors, []);
    } finally { waiting.forEach(release => release()); await context.close(); }
  });
}

for (const role of ["node", "planner"]) {
  test(`${role}: a fast fling cannot expose content before an unloaded page`, { timeout: 30_000 }, async () => {
    const prefix = Array.from({ length: 40 }, (_, i) => assistant(`FLING_OLDER_${i}`)).join("");
    const tail = Array.from({ length: 60 }, (_, i) => assistant(`FLING_TAIL_${i}`)).join("");
    const data = Buffer.from(prefix + tail), split = Buffer.byteLength(prefix);
    let releaseOlder;
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON();
      if (body.before !== undefined) await new Promise(resolve => { releaseOlder = resolve; });
      const start = body.before !== undefined ? 0 : body.tail ? split : body.offset ?? 0;
      const end = body.before ?? data.length;
      try { await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        planningId: body.planningId, role: "planner", content: data.subarray(start, end).toString(),
        startOffset: start, nextOffset: end, totalBytes: data.length, complete: end === data.length,
        status: "running", running: true } } }); } catch {}
    });
    try {
      await page.goto(`${ui.origin}/__history?case=historyRegression&heading=1200`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.selectHistory);
      await page.evaluate(role => {
        if (role === "planner") window.audit.setPlanningIds(["planner-latest"]);
        window.audit.selectHistory(role);
      }, role);
      await page.waitForFunction(role => !!(role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning()), role);
      await page.waitForFunction(() => document.querySelector('[data-shared-scroll]')?.scrollHeight > 2000);
      await page.waitForFunction(role => document.querySelector(role === "node" ? "[data-execution-id]" : ".planning-activity")?.getAttribute("aria-busy") === "false", role);
      const scroller = page.locator("[data-shared-scroll]");
      await scroller.evaluate(element => { element.scrollTop = element.scrollHeight; });
      await page.waitForTimeout(100);
      await scroller.hover();
      await page.mouse.wheel(0, -100000);
      for (let i = 0; i < 100 && !releaseOlder; i++) await page.waitForTimeout(10);
      assert.ok(releaseOlder, "the fling requests the missing page");
      await page.waitForTimeout(100);
      const boundary = await scroller.evaluate((element, role) => {
        const start = role === "planner" ? element.querySelector('[data-transcript-source-start="planner-latest"]')
          : element.querySelector('.virtualized-transcript-container');
        return start.getBoundingClientRect().top - element.getBoundingClientRect().top - element.clientTop;
      }, role);
      assert.ok(boundary <= 2, `unloaded history exposed ${boundary}px of earlier content`);
      releaseOlder(); releaseOlder = undefined;
      await page.waitForFunction(role => (role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning())?.startOffset === 0, role);
      await scroller.evaluate(element => { element.scrollTop = 0; });
      await page.waitForTimeout(100);
      assert.equal(await scroller.evaluate(element => element.scrollTop), 0, "the real beginning remains reachable after loading");
      assert.deepEqual(errors, []);
    } finally { releaseOlder?.(); await context.close(); }
  });
}

for (const mode of ["node", "serial"]) {
  test(`${mode}: entering a running conversation keeps following its live reasoning`, { timeout: 40_000 }, async () => {
  // The tail window starts inside a long log, so earlier bytes exist and the
  // transcript offers a scroll-triggered older read. Only a handful of rows
  // render, so a pane resize clamps the scroller upwards while the view is
  // still pinned to the newest output. That clamp is layout motion, not the
  // reader asking for earlier history.
  const padding = count => Array.from({ length: count }, (_, index) =>
    line({ type: "pi_n_context_usage", tokens: index, pad: "x".repeat(900) })).join("");
  let data = padding(1200) +
    Array.from({ length: 24 }, (_, index) => assistant(`VISIBLE_NODE_ROW_${index} ` + "word ".repeat(30))).join("") +
    padding(380) + assistant("LAST_NODE_ANSWER");
  const { context, page, errors } = await newPage(async route => {
    const body = route.request().postDataJSON();
    const command = new URL(route.request().url()).pathname.slice(5);
    if (command !== "get_execution_output") return route.fulfill({ json: { result: {} } });
    const bytes = Buffer.from(data), total = bytes.length;
    let start, end;
    if (body.before !== undefined) {
      end = body.before;
      start = Math.max(0, end - 512 * 1024);
      const newline = bytes.subarray(0, start).lastIndexOf(0x0a);
      if (newline >= 0) start = newline + 1;
    } else if (body.tail) {
      end = total;
      start = Math.max(0, total - 512 * 1024);
      const newline = bytes.subarray(0, start).lastIndexOf(0x0a);
      if (newline >= 0) start = newline + 1;
    } else {
      start = body.offset ?? 0;
      end = Math.min(total, start + 512 * 1024);
    }
    try { await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
      content: bytes.subarray(start, end).toString(), startOffset: start, nextOffset: end,
      totalBytes: total, complete: end === total, status: "running" } } }); } catch {}
  });
  try {
    await page.goto(`${ui.origin}/__history?case=nodeEntry&mode=${mode}`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.enterNode);
    await page.evaluate(bytes => window.audit.setOutputBytes(bytes), Buffer.byteLength(data));
    await page.evaluate(() => {
      window.entryFrames = [];
      window.sampleEntry = true;
      const sample = () => {
        const scroll = document.querySelector(".initial-query-scroll");
        if (scroll) window.entryFrames.push({
          bottom: Math.round(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight),
          follow: scroll.dataset.transcriptFollowing === "true",
          reading: scroll.dataset.transcriptHistoryReading === "true",
        });
        if (window.sampleEntry) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await page.evaluate(() => window.audit.enterNode());
    await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".chat-messages-stream")).opacity) > 0.99, null, { timeout: 8000 });
    // Growing the pane lowers the maximum scrollTop, so the browser clamps it
    // upwards without any reader gesture.
    await page.setViewportSize({ width: 1280, height: 920 });
    await page.waitForTimeout(250);
    // A live Pi turn keeps streaming while the reader watches; its reasoning
    // card must grow at the bottom, not behind the viewport.
    data += line({ type: "message_start", message: { role: "assistant", content: [] } });
    data += line({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0,
      delta: "reasoning step 0 " } });
    // Streaming deltas need not update the metadata snapshot. The mounted
    // reader must fetch and render them without a parent re-render or a visit
    // to another conversation.
    const card = page.locator(".thinking-card.streaming");
    await card.locator(".thinking-card-body", { hasText: "reasoning step 0" }).waitFor({ timeout: 5000 });
    for (let index = 1; index < 20; index++) {
      data += line({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0,
        delta: `reasoning step ${index} `.repeat(12) } });
      await page.waitForTimeout(50);
    }
    await card.locator(".thinking-card-body", { hasText: "reasoning step 19" }).waitFor({ timeout: 5000 });
    await page.waitForTimeout(400);
    const visibility = await card.evaluate(element => {
      const scroller = element.closest(".initial-query-scroll");
      const composer = scroller.closest(".initial-query-view").querySelector(".pane-bottom-chat");
      const body = element.querySelector(".thinking-card-body");
      const view = scroller.getBoundingClientRect(), bounds = body.getBoundingClientRect();
      return { top: bounds.top, bottom: bounds.bottom, visibleTop: view.top,
        visibleBottom: Math.min(view.bottom, composer.getBoundingClientRect().top),
        innerGap: body.scrollHeight - body.scrollTop - body.clientHeight };
    });
    assert.ok(visibility.bottom > visibility.visibleTop && visibility.top < visibility.visibleBottom,
      `the live reasoning card must actually be in view: ${JSON.stringify(visibility)}`);
    assert.ok(visibility.innerGap <= 2, `the card follows its latest reasoning: ${JSON.stringify(visibility)}`);
    const frames = await page.evaluate(() => { window.sampleEntry = false; return window.entryFrames; });
    assert.ok(frames.length > 10);
    assert.equal(frames.some(frame => frame.reading), false,
      `a layout clamp must not start reading history: ${JSON.stringify(frames.find(frame => frame.reading))}`);
    assert.ok(frames.slice(-5).every(frame => frame.follow), "the conversation keeps following the live turn");
    assert.ok(frames.slice(-5).every(frame => frame.bottom <= 2),
      `the live reasoning stays at the bottom: ${JSON.stringify(frames.at(-1))}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
  });
}

for (const [mode, gesture] of [["node", "wheel"], ["serial", "keyboard"], ["node", "touch"]]) {
  test(`${mode}: ${gesture} scrollback still loads older history while output streams`, { timeout: 30_000 }, async () => {
    const prefix = line({ type: "opaque", pad: "x".repeat(600_000) }) + assistant("OLDER_NODE_ENTRY");
    const tail = Array.from({ length: 80 }, (_, index) => assistant(`NODE_HISTORY_${index} ` + "detail ".repeat(20))).join("");
    let data = prefix + tail, releaseOlder, olderReads = 0, sawLiveOutput = false;
    const split = Buffer.byteLength(prefix);
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON();
      if (!route.request().url().endsWith("/get_execution_output")) return route.fulfill({ json: { result: {} } });
      if (body.before !== undefined) {
        olderReads++;
        await new Promise(resolve => { releaseOlder = resolve; });
      }
      const bytes = Buffer.from(data), end = body.before ?? bytes.length;
      const start = body.before !== undefined ? 0 : body.tail ? split : body.offset;
      const content = bytes.subarray(start, end).toString();
      if (content.includes("LIVE_WHILE_READING")) sawLiveOutput = true;
      try { await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        content, startOffset: start, nextOffset: end, totalBytes: bytes.length,
        complete: end === bytes.length, status: "running" } } }); } catch {}
    });
    try {
      await page.goto(`${ui.origin}/__history?case=nodeEntry&mode=${mode}`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.enterNode);
      await page.evaluate(bytes => { window.audit.setOutputBytes(bytes); window.audit.enterNode(); }, Buffer.byteLength(data));
      const scroller = page.locator(".initial-query-scroll.conversation-ready");
      await scroller.waitFor();
      await page.waitForFunction(() => document.querySelector('[data-execution-id="worker-exec"]')?.getAttribute("aria-busy") === "false");
      assert.equal(olderReads, 0, "the initial tail already fills the viewport");
      assert.ok((await page.evaluate(() => window.audit.cachedNodeEntry())).startOffset > 0);
      if (gesture === "wheel") {
        await scroller.hover({ position: { x: 10, y: 10 } });
        await page.mouse.wheel(0, -100_000);
      } else if (gesture === "keyboard") {
        await scroller.evaluate(element => { element.tabIndex = 0; element.focus({ preventScroll: true }); });
        await page.keyboard.press("Home");
      } else {
        // Chromium's synthetic touch events do not perform the default scroll.
        await scroller.evaluate(element => {
          const touch = clientY => new Touch({ identifier: 9, target: element, clientY });
          element.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [touch(100)] }));
          element.dispatchEvent(new TouchEvent("touchmove", { bubbles: true, touches: [touch(150)] }));
          element.scrollTop = 0;
          element.dispatchEvent(new Event("scroll"));
        });
      }
      for (let index = 0; index < 100 && !releaseOlder; index++) await page.waitForTimeout(20);
      assert.ok(releaseOlder, "a genuine upward gesture must request older bytes");
      assert.equal(await scroller.getAttribute("data-transcript-history-reading"), "true");
      data += assistant("LIVE_WHILE_READING");
      for (let index = 0; index < 150 && !sawLiveOutput; index++) await page.waitForTimeout(20);
      assert.ok(sawLiveOutput, "the live reader continues fetching while history is open");
      assert.equal(await scroller.getAttribute("data-transcript-following"), null,
        "new output must not pull a reader back to the bottom");
      releaseOlder(); releaseOlder = undefined;
      await page.waitForFunction(() => window.audit.cachedNodeEntry()?.startOffset === 0 &&
        window.audit.cachedNodeEntry().text.includes("LIVE_WHILE_READING"));
      assert.ok((await page.evaluate(() => window.audit.cachedNodeEntry().text)).includes("LIVE_WHILE_READING"),
        "prepending older bytes must not discard the concurrent live output");
      assert.deepEqual(errors, []);
    } finally { releaseOlder?.(); await context.close(); }
  });
}

test("Planner restores the visible row after visiting a node in a virtualized history", { timeout: 30_000 }, async () => {
  const output = Array.from({ length: 140 }, (_, index) => assistant(`SCROLL_ROW_${index} ` +
    (index % 2 ? "A long wrapped paragraph with 中文 content. ".repeat(25) : "short"))).join("");
  const { context, page, errors } = await newPage(async route => {
    const body = route.request().postDataJSON();
    const bytes = Buffer.from(output), start = body.offset ?? 0;
    if (new URL(route.request().url()).pathname !== "/api/get_planning_output") return route.fulfill({ json: { result: {} } });
    return route.fulfill({ json: { result: { planningId: body.planningId, role: "planner", content: bytes.subarray(start).toString(),
      startOffset: start, nextOffset: bytes.length, totalBytes: bytes.length, complete: true, running: false } } });
  });
  try {
    await page.goto(`${ui.origin}/__history?case=plannerScrollRestore`, { waitUntil: "domcontentloaded" });
    await page.getByText(/SCROLL_ROW_139/).waitFor();
    const scroll = page.locator(".initial-query-scroll");
    await scroll.hover();
    // Measure many variable-height rows above the eventual reading position.
    // On remount their initial estimates differ from those measurements.
    await scroll.evaluate(element => {
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
      element.scrollTop = 0;
    });
    await page.waitForTimeout(200);
    for (let i = 0; i < 30; i++) { await page.mouse.wheel(0, 400); await page.waitForTimeout(40); }
    await page.waitForTimeout(200);
    const anchor = await scroll.evaluate(element => {
      const top = element.getBoundingClientRect().top;
      // The first visible row start is stable; a paragraph clipped at the top can rewrap above it.
      const row = [...element.querySelectorAll(".planning-activity [data-transcript-id]")].find(item => {
        const bounds = item.getBoundingClientRect();
        return bounds.top >= top && bounds.top < top + element.clientHeight;
      });
      return row && { id: row.dataset.transcriptId, top: row.getBoundingClientRect().top - top };
    });
    assert.ok(anchor, "a measured Planner row is visible before leaving");
    await page.evaluate(() => window.audit.selectPlannerScrollView("worker"));
    await page.locator(".back-to-query-btn").waitFor();
    await page.evaluate(() => window.audit.selectPlannerScrollView(""));
    await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".chat-messages-stream")).opacity) > 0.99);
    await page.waitForTimeout(250);
    const restored = await scroll.evaluate((element, id) => {
      const row = [...element.querySelectorAll(".planning-activity [data-transcript-id]")].find(item => item.dataset.transcriptId === id);
      return row ? row.getBoundingClientRect().top - element.getBoundingClientRect().top : null;
    }, anchor.id);
    assert.ok(restored !== null && Math.abs(restored - anchor.top) <= 4,
      `returning should preserve the same visible row, not only its stale pixel offset: ${JSON.stringify({ anchor, restored })}`);
    await page.evaluate(() => { window.audit.selectPlannerScrollView("worker"); window.audit.setPlannerScrollWidth("600px"); });
    await page.locator(".back-to-query-btn").waitFor();
    await page.evaluate(() => window.audit.selectPlannerScrollView(""));
    await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".chat-messages-stream")).opacity) > 0.99);
    await page.waitForTimeout(300);
    const resized = await scroll.evaluate((element, id) => {
      const row = [...element.querySelectorAll(".planning-activity [data-transcript-id]")].find(item => item.dataset.transcriptId === id);
      return row ? row.getBoundingClientRect().top - element.getBoundingClientRect().top : null;
    }, anchor.id);
    assert.ok(resized !== null && Math.abs(resized - anchor.top) <= 8,
      `resizing while away should retain the same reading anchor: ${JSON.stringify({ anchor, resized })}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const role of ["node", "planner"]) {
  test(`${role}: initial history fills two viewports despite a tall task`, { timeout: 30_000 }, async () => {
    const records = Array.from({ length: 80 }, (_, index) => assistant(`PREFILL_ROW_${index} 中文🚀`));
    const offsets = [0];
    for (const record of records) offsets.push(offsets.at(-1) + Buffer.byteLength(record));
    const bytes = Buffer.from(records.join("")), requests = [];
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON(); requests.push(body);
      const end = body.before ?? bytes.length;
      const endIndex = offsets.indexOf(end);
      const start = body.tail ? offsets[Math.max(0, endIndex - (body.before === undefined ? 2 : 8))] : body.offset;
      await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        planningId: body.planningId, role: "planner", content: bytes.subarray(start, end).toString(), startOffset: start,
        nextOffset: end, totalBytes: bytes.length, complete: end === bytes.length, status: "completed", running: false } } });
    });
    try {
      await page.goto(`${ui.origin}/__history?case=historyRegression&heading=1200&footer=1300`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.selectHistory);
      await page.evaluate(role => {
        window.audit.setRunning(false);
        if (role === "planner") { window.audit.setPlanningIds(["planner-latest"]); window.audit.selectHistory("planner"); }
      }, role);
      await page.waitForFunction(() => {
        const pane = document.querySelector("[data-shared-scroll]");
        const history = pane.querySelector(".virtualized-transcript-container");
        return history && history.getBoundingClientRect().height >= pane.clientHeight * 2;
      });
      const relevant = requests.filter(body => role === "node" ? body.executionId : body.planningId);
      assert.equal(relevant.find(body => body.tail && body.before === undefined).limit, 512 * 1024);
      assert.ok(relevant.filter(body => body.before !== undefined).length >= 2, "fill history, not surrounding task/graph chrome");
      assert.ok(relevant.filter(body => body.before !== undefined).every(body => body.limit === 1024 * 1024));
      const cached = await page.evaluate(role => role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning(), role);
      assert.ok(cached.startOffset > 0, "stop once there is a two-viewport buffer, not after downloading all history");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("an unrun Node opens at the top until its first execution exists", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await newPage(route => route.fulfill({ json: { result: { files: [], skills: [] } } }));
  try {
    await page.goto(`${ui.origin}/__history?case=unrunNode`, { waitUntil: "networkidle" });
    const scroller = page.locator(".initial-query-scroll");
    const assertAtTop = async () => {
      await page.locator(".initial-query-scroll.conversation-ready").waitFor();
      await page.waitForTimeout(150);
      const metrics = await scroller.evaluate(element => ({ top: element.scrollTop, range: element.scrollHeight - element.clientHeight }));
      assert.ok(metrics.range > 500, "the task must overflow to distinguish top from bottom");
      assert.equal(metrics.top, 0, "the newest information is the task at the top");
    };
    await assertAtTop();
    await page.evaluate(() => window.audit.growTask());
    await page.setViewportSize({ width: 1100, height: 700 });
    await page.locator(".pane-bottom-chat textarea").fill("Unsent draft\n".repeat(8));
    await assertAtTop();
    await page.evaluate(() => window.audit.selectNode(""));
    await page.locator(".node-task-card").waitFor({ state: "detached" });
    await page.evaluate(() => window.audit.selectNode("worker"));
    await assertAtTop();
    await page.evaluate(() => window.audit.startNode());
    await page.waitForFunction(() => {
      const pane = document.querySelector(".initial-query-scroll");
      return pane.scrollHeight - pane.scrollTop - pane.clientHeight <= 1;
    });
    await page.evaluate(() => window.audit.selectNode(""));
    await page.locator(".node-task-card").waitFor({ state: "detached" });
    await page.evaluate(() => window.audit.selectNode("worker"));
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();
    await page.waitForFunction(() => {
      const pane = document.querySelector(".initial-query-scroll");
      return pane.scrollHeight - pane.scrollTop - pane.clientHeight <= 1;
    });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("conversation find reads older pages and matches across Markdown formatting", async () => {
  const first = assistant("较早的 **跨格式** 匹配");
  const data = Buffer.from(first + Array.from({ length: 200 }, (_, index) => assistant("Recent " + index)).join(""));
  let olderReads = 0;
  const { context, page, errors } = await newPage(async route => {
    const body = route.request().postDataJSON();
    if (!route.request().url().endsWith("/get_execution_output")) return route.fulfill({ json: { result: {} } });
    const end = body.before ?? data.length;
    const start = body.tail ? (body.before ? 0 : Buffer.byteLength(first)) : body.offset;
    if (body.before) olderReads++;
    return route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
      content: data.subarray(start, end).toString(), startOffset: start, nextOffset: end,
      totalBytes: data.length, complete: end === data.length, status: "running" } } });
  });
  try {
    await page.goto(`${ui.origin}/__history?case=latestScroll&layout=live-paged&view=node`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.querySelector(".initial-query-scroll")?.style.opacity === "1");
    assert.equal(olderReads, 0);
    await page.keyboard.press("Meta+f");
    await page.locator(".conversation-find input").fill("较早的 跨格式 匹配");
    await page.waitForFunction(() => {
      const hit = [...CSS.highlights.get("conversation-find-current") ?? []][0];
      return hit?.toString() === "较早的 跨格式 匹配" && hit.getBoundingClientRect().top < 600;
    });
    assert.equal(olderReads, 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("conversation find visits virtualized rows in both directions and keeps the highlighted match in view", async () => {
  const { context, page, errors } = await newPage(async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    if (command === "get_execution_output") {
      const snapshot = await page.evaluate(() => window.audit.latestSnapshot);
      return route.fulfill({ json: { result: fixtureExecutionPage(route.request().postDataJSON(), [snapshot]) } });
    }
    await route.fulfill({ json: { result: command === "list_files" ? { files: [] } : { skills: [] } } });
  });
  try {
    await page.goto(`${ui.origin}/__history?case=latestScroll&layout=virtualized`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.querySelector(".initial-query-scroll")?.style.opacity === "1");
    assert.equal(await page.getByText("Virtualized message 0", { exact: true }).count(), 0);
    await page.keyboard.press("Control+f");
    const find = page.locator(".conversation-find input");
    const visible = index => page.waitForFunction(index => {
      const hit = [...CSS.highlights.get("conversation-find-current") ?? []][0];
      if (!hit || !hit.startContainer.textContent.includes("Virtualized message " + index)) return false;
      const rect = hit.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom < document.querySelector(".pane-bottom-chat").getBoundingClientRect().top;
    }, index);
    await find.fill("virtualized message");
    await visible(0);
    assert.equal(await page.locator(".conversation-find output").innerText(), "1/500");
    await find.press("Shift+Enter");
    await visible(499);
    await find.press("Enter");
    await visible(0);
    await find.fill("message 250");
    await visible(250);
    // Planner can keep a saved transcript mounted behind the live stream.
    // The handoff changes the wrapper, not the virtual rows themselves.
    const transcript = page.locator(".initial-query-scroll [data-transcript-list]").first();
    await transcript.evaluate(el => { el.parentElement.dataset.transcriptStaged = "true"; });
    await page.locator(".conversation-find output", { hasText: "0/0" }).waitFor({ timeout: 3000 });
    await transcript.evaluate(el => { delete el.parentElement.dataset.transcriptStaged; });
    await visible(250);
    await find.fill("absent[.*");
    assert.equal(await page.locator(".conversation-find output").innerText(), "0/0");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const layout of ["virtualized", "long"]) {
  test(`Latest smoothly traverses ${layout} history, tracks new output and can be interrupted`, { timeout: 30_000 }, async () => {
    const { context, page, errors } = await newPage(async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      if (command === "get_execution_output") {
        const snapshot = await page.evaluate(() => window.audit.latestSnapshot);
        return route.fulfill({ json: { result: fixtureExecutionPage(route.request().postDataJSON(), [snapshot]) } });
      }
      assert.ok(["list_files", "list_skills"].includes(command), `unexpected API ${command}`);
      await route.fulfill({ json: { result: command === "list_files" ? { files: [] } : { skills: [] } } });
    });
    try {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.goto(`${ui.origin}/__history?case=latestScroll&layout=${layout}`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => document.querySelector(".initial-query-scroll")?.style.opacity === "1");
      const scroller = page.locator(".initial-query-scroll");
      const moveUp = () => scroller.evaluate(element => {
        element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true }));
        element.scrollTop = 400;
      });
      await moveUp();
      const button = page.getByRole("button", { name: "Jump to latest message", exact: true });
      await button.waitFor({ state: "visible" });
      await page.evaluate(() => {
        window.audit.latestSamples = [];
        const pane = document.querySelector(".initial-query-scroll"), until = performance.now() + 2200;
        const sample = () => {
          window.audit.latestSamples.push({ top: pane.scrollTop, bottom: pane.scrollHeight - pane.clientHeight,
            following: pane.dataset.transcriptScrollMode === "latest" });
          if (performance.now() < until) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
      await button.click();
      await page.waitForFunction(() => document.querySelector(".initial-query-scroll").dataset.transcriptScrollMode === "latest");
      await page.waitForTimeout(100);
      await page.evaluate(() => window.audit.appendLatest());
      await page.waitForFunction(() => {
        const pane = document.querySelector(".initial-query-scroll");
        return !pane.dataset.transcriptScrollMode && pane.scrollHeight - pane.scrollTop - pane.clientHeight <= 1;
      });
      const samples = await page.evaluate(() => window.audit.latestSamples.filter(sample => sample.following));
      assert.ok(samples.length >= 6, `smooth movement must span painted frames: ${JSON.stringify(samples)}`);
      assert.ok(samples[0].top < samples[0].bottom * 0.25, "long histories must not pre-jump close to the bottom");
      assert.ok(samples.filter(sample => sample.top > 500 && sample.top < sample.bottom - 100).length >= 5,
        "intermediate rows must be traversed, not skipped by a resize-driven snap");
      await page.getByText("APPEND_WHILE_SMOOTH_SCROLLING", { exact: true }).waitFor();
      await moveUp(); await button.waitFor({ state: "visible" }); await button.click();
      await page.waitForFunction(() => document.querySelector(".initial-query-scroll").dataset.transcriptScrollMode === "latest");
      await scroller.hover(); await page.mouse.wheel(0, -100);
      await page.waitForFunction(() => !document.querySelector(".initial-query-scroll").dataset.transcriptScrollMode);
      await page.waitForTimeout(200);
      const cancelledTop = await scroller.evaluate(element => element.scrollTop);
      await page.waitForTimeout(250);
      assert.ok(Math.abs(await scroller.evaluate(element => element.scrollTop) - cancelledTop) <= 3, "upward input stops animation and automatic following");
      await moveUp(); await button.waitFor({ state: "visible" }); await button.click();
      await page.waitForFunction(() => document.querySelector(".initial-query-scroll").dataset.transcriptScrollMode === "latest");
      await page.evaluate(() => { window.audit.closedPane = document.querySelector(".initial-query-scroll"); window.audit.unmountConversation(); });
      await page.getByText("Conversation closed", { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.audit.closedPane.dataset.transcriptScrollMode), undefined);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

async function openScrollbackHistory(context, page, cardsCollapsed, bytes) {
  await context.addInitScript(value => localStorage.setItem("pi_n_collapse_cards_v1", value), cardsCollapsed ? "1" : "0");
  await page.goto(`${ui.origin}/__workspace-footer?mode=serial`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.audit?.setExecutions);
  await page.evaluate(bytes => {
    window.audit.startExecution();
    window.audit.setExecutions([{ id: "current", node: "task", status: "completed", output: "", outputBytes: bytes,
      revision: 1, attempt: 1, startedAt: 1, completedAt: 2, sessionId: "s", worktree: "/mock", before: "", after: "" }]);
    window.audit.finish();
  }, bytes);
  const scroller = page.locator(".initial-query-scroll.conversation-ready");
  await scroller.getByTestId(cardsCollapsed ? "activity-summary-trigger" : "tool-call-card").first().waitFor();
  await page.waitForTimeout(200);
  return scroller;
}

for (const interrupt of [false, true]) {
  test(`scrolling up ${interrupt ? "during" : "after"} footer expansion keeps the same cards in view`, async () => {
    // One group, larger than both the animation's clipped tail and the virtual
    // window. Provider call IDs need not start with "tool" or "call_".
    const output = assistant("Introduction\n\n".repeat(16)) + Array.from({ length: 200 }, (_, i) => {
      const id = i % 2 ? `call_${i}` : `opaque-${i}`;
      return line({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: `Step ${i}` }] } }) +
        startTool(id, `echo ${i}`) + endTool(id, "ok");
    }).join("");
    const { context, page, errors } = await newPage(route => {
      if (!route.request().url().endsWith("/get_execution_output")) return route.fulfill({ json: { result: {} } });
      const body = route.request().postDataJSON();
      const result = fixtureExecutionPage(body, [{ runId: "footer-run", executions: [{ id: "current", status: "completed", output }] }]);
      return route.fulfill({ json: { result: { ...result, projection: body.projection } } });
    });
    try {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      const scroller = await openScrollbackHistory(context, page, true, Buffer.byteLength(output));
      const result = await scroller.evaluate(async (el, interrupt) => {
        const frame = () => new Promise(requestAnimationFrame);
        const up = delta => {
          el.dispatchEvent(new WheelEvent("wheel", { deltaY: -delta, bubbles: true }));
          el.scrollTop -= delta;
        };
        el.querySelector('[data-testid="collapse-cards-trigger"]').click();
        const tail = () => [...el.querySelectorAll(".tool-call-card")].at(-1);
        let interrupted = false, lastAnimatedTop;
        for (let i = 0; i < 90; i++) {
          await frame();
          if (!el.querySelector(".activity-summary-body-track")) break;
          // The group still fills the viewport even when its last card has
          // moved below the bottom edge before the animation hands off.
          if (interrupt && !interrupted && el.scrollTop >= 320) {
            up(320);
            interrupted = true;
          }
          lastAnimatedTop = tail().getBoundingClientRect().top;
        }
        const last = el.querySelector('[data-transcript-id="call_199"]');
        if (!last) throw new Error(`lost the last card at handoff: ${tail()?.textContent}`);
        const handoff = last.getBoundingClientRect().top - lastAnimatedTop;
        await frame(); await frame();
        const start = el.scrollTop;
        const top = el.getBoundingClientRect().top;
        let drift = 0, corrections = 0;
        el.addEventListener("pi-n:transcript-scroll-adjusted", () => corrections++);
        for (let i = 0; i < 32; i++) {
          const row = [...el.querySelectorAll("[data-transcript-id]")].find(row => row.getBoundingClientRect().bottom > top);
          const before = row.getBoundingClientRect().top;
          up(160);
          await frame();
          if (!row.isConnected) throw new Error(`lost visible card at frame ${i}`);
          drift = Math.max(drift, Math.abs(row.getBoundingClientRect().top - before - 160));
        }
        return { interrupted, handoff, drift, corrections, distance: start - el.scrollTop };
      }, interrupt);
      assert.equal(result.interrupted, interrupt);
      assert.ok(Math.abs(result.handoff) <= 1 && result.drift <= 1, JSON.stringify(result));
      assert.equal(result.corrections, 0, `uniform folded cards should not interrupt native scrolling: ${JSON.stringify(result)}`);
      assert.equal(result.distance, 32 * 160);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("scrolling from short replies into collapsed history keeps summary labels steady under a stationary pointer", async () => {
  // Only one summary in the initial window: the virtualizer has no sample average yet.
  const output = Array.from({ length: 200 }, (_, i) => {
    const tool = i < 120 || i === 199 ? startTool(`step-${i}`, `echo step ${i}`) + endTool(`step-${i}`, "ok") : "";
    return tool + assistant(`Reply ${i}`);
  }).join("");
  const { context, page, errors } = await newPage(route => {
    const result = route.request().url().endsWith("/get_execution_output")
      ? fixtureExecutionPage(route.request().postDataJSON(), [{ runId: "footer-run", executions: [{ id: "current", status: "completed", output }] }])
      : {};
    return route.fulfill({ json: { result } });
  });
  try {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const scroller = await openScrollbackHistory(context, page, true, Buffer.byteLength(output));
    const header = scroller.getByTestId("activity-summary-trigger").first();
    const idle = await header.evaluate(button => getComputedStyle(button).color);
    const pointerY = (await scroller.boundingBox()).y + 300;
    await page.mouse.move((await header.boundingBox()).x + 30, pointerY);
    const samples = await scroller.evaluate(async (el, idle) => {
      const hits = new Set();
      let flashes = 0;
      const start = el.scrollTop;
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -160, bubbles: true }));
      for (let i = 0; i < 40; i++) {
        el.scrollTop -= 160;
        await new Promise(requestAnimationFrame);
        const button = el.querySelector(".activity-summary-trigger:hover");
        if (!button) continue;
        hits.add(button.textContent);
        if (getComputedStyle(button).color !== idle) flashes++;
      }
      return { hits: hits.size, flashes, distance: start - el.scrollTop };
    }, idle);
    assert.ok(samples.hits >= 3, `expected several summaries to pass the pointer: ${JSON.stringify(samples)}`);
    assert.equal(samples.flashes, 0, "passing labels should not light up mid-scroll");
    assert.equal(samples.distance, 40 * 160, "fixed-height summaries should not need scroll corrections");

    // Stop on a summary without moving the mouse. Hover must come back on its own.
    await scroller.evaluate((el, y) => {
      const button = [...el.querySelectorAll(".activity-summary-trigger")].find(row => row.getBoundingClientRect().top >= y);
      el.scrollTop += button.getBoundingClientRect().top + button.offsetHeight / 2 - y;
    }, pointerY);
    await page.waitForFunction(idle => {
      const button = document.querySelector(".activity-summary-trigger:hover");
      return button && getComputedStyle(button).color !== idle;
    }, idle);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const cardsCollapsed of [false, true]) {
  test(`upward scrollback through mixed-height virtualized history (${cardsCollapsed ? "collapsed" : "expanded"}) stays free of jumps and blank frames`, { timeout: 45_000 }, async () => {
    const rows = Array.from({ length: 160 }, (_, index) => {
      if (index >= 130) return startTool(`scroll-t-${index}`, `echo ${index}`) + endTool(`scroll-t-${index}`, "ok") + assistant(`SHORT_RECENT_${index}`);
      if (index % 3 === 0) {
        return startTool(`scroll-t-${index}`, `step ${index}`) + endTool(`scroll-t-${index}`, "ok") +
          assistant(`TALL_ANSWER_${index}\n\n` + Array.from({ length: 8 }, (__, p) => `Paragraph ${p} of ${index}: ` + "detailed explanation content ".repeat(14)).join("\n\n"));
      }
      return startTool(`scroll-t-${index}`, `check ${index}`) + endTool(`scroll-t-${index}`, "ok") + assistant(`MEDIUM_ROW_${index}: ` + "some medium text ".repeat(8));
    });
    const rowOffsets = [0];
    for (const row of rows) rowOffsets.push(rowOffsets.at(-1) + Buffer.byteLength(row));
    const fullBuf = Buffer.from(rows.join(""));
    let olderPages = 0;

    const { context, page, errors } = await newPage(async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      if (command !== "get_execution_output") return route.fulfill({ json: { result: {} } });
      let start, end;
      if (body.before !== undefined) {
        olderPages++;
        await new Promise(resolve => setTimeout(resolve, 15));
        const endIdx = rowOffsets.indexOf(body.before);
        start = rowOffsets[Math.max(0, endIdx - 25)];
        end = body.before;
      } else if (body.tail) {
        start = rowOffsets[rows.length - 35];
        end = fullBuf.length;
      } else {
        start = Math.min(body.offset ?? 0, fullBuf.length);
        end = fullBuf.length;
      }
      return route.fulfill({ json: { result: {
        runId: body.runId, executionId: body.executionId,
        content: fullBuf.subarray(start, end).toString(),
        startOffset: start, nextOffset: end, totalBytes: fullBuf.length,
        complete: end === fullBuf.length, status: "completed",
      } } });
    });
    try {
      const scroller = await openScrollbackHistory(context, page, cardsCollapsed, fullBuf.length);
      const box = await scroller.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);

      await scroller.evaluate(el => {
        window.__upwardScrollMonitor = { anomalies: [], prev: null, running: true, frames: 0 };
        function tick() {
          if (!window.__upwardScrollMonitor.running) return;
          window.__upwardScrollMonitor.frames++;
          const rect = el.getBoundingClientRect();
          const visible = [...el.querySelectorAll("[data-transcript-id]")].map(r => {
            const b = r.getBoundingClientRect();
            return { id: r.dataset.transcriptId, top: b.top, bottom: b.bottom };
          }).filter(r => r.bottom > rect.top + 2 && r.top < rect.bottom - 2);
          const cur = { scrollTop: el.scrollTop, count: visible.length, rows: visible, map: new Map(visible.map(r => [r.id, r])) };
          const prev = window.__upwardScrollMonitor.prev;
          if (cur.count === 0 && prev && prev.count > 0 && cur.scrollTop > 200) {
            window.__upwardScrollMonitor.anomalies.push({ kind: "BLANK_FRAME", scrollTop: Math.round(cur.scrollTop) });
          }
          if (prev && prev.rows.length > 0 && cur.rows.length > 0) {
            for (const pr of prev.rows) {
              const cr = cur.map.get(pr.id);
              if (!cr) continue;
              const dy = cr.top - pr.top;
              if (dy < -10 || dy > 700) {
                window.__upwardScrollMonitor.anomalies.push({ kind: "FRAME_JUMP", id: pr.id, dy: Math.round(dy), prevTop: Math.round(pr.top), curTop: Math.round(cr.top), scrollTop: Math.round(cur.scrollTop) });
                break;
              }
            }
            const overlap = prev.rows.some(pr => cur.map.has(pr.id));
            if (!overlap) {
              window.__upwardScrollMonitor.anomalies.push({ kind: "COMPLETE_SWAP", prevFirst: prev.rows[0].id, curFirst: cur.rows[0].id, prevScrollTop: Math.round(prev.scrollTop), curScrollTop: Math.round(cur.scrollTop) });
            }
          }
          window.__upwardScrollMonitor.prev = cur;
          requestAnimationFrame(tick);
        }
        requestAnimationFrame(tick);
      });

      let reachedTop = false;
      for (let step = 0; step < 260; step++) {
        await page.mouse.wheel(0, -260);
        await page.waitForTimeout(16);
        const state = await scroller.evaluate(el => ({ st: el.scrollTop, hasFirst: el.textContent.includes("TALL_ANSWER_0") }));
        if (state.st <= 2 && state.hasFirst) {
          reachedTop = true;
          break;
        }
      }
      await page.waitForTimeout(150);
      const result = await scroller.evaluate(() => {
        window.__upwardScrollMonitor.running = false;
        return { frames: window.__upwardScrollMonitor.frames, anomalies: window.__upwardScrollMonitor.anomalies };
      });
      assert.equal(reachedTop, true, "upward scrollback must reach the earliest row");
      assert.ok(olderPages >= 4, `expected multiple older-page prepends, got ${olderPages}`);
      assert.ok(result.frames > 30, `expected continuous frame sampling, got ${result.frames}`);
      assert.deepEqual(result.anomalies, [], `unexpected upward-scroll flicker/jumps: ${JSON.stringify(result.anomalies.slice(0, 5))}`);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });
}

for (const cardsCollapsed of [false, true]) {
  test(`momentum upward scrollback with concurrent row resizes and held older pages (${cardsCollapsed ? "collapsed" : "expanded"}) stays jitter-free`, { timeout: 45_000 }, async () => {
    const rows = Array.from({ length: 150 }, (_, index) => {
      if (index % 3 === 0) {
        return startTool(`mom-t-${index}`, `step ${index}`) + endTool(`mom-t-${index}`, "ok") +
          assistant(`MOM_TALL_${index}\n\n` + Array.from({ length: 7 }, (__, p) => `Paragraph ${p} of ${index}: ` + "detailed explanation content ".repeat(12)).join("\n\n"));
      }
      return startTool(`mom-t-${index}`, `check ${index}`) + endTool(`mom-t-${index}`, "ok") +
        assistant(`MOM_SHORT_${index}: ok`);
    });
    const rowOffsets = [0];
    for (const row of rows) rowOffsets.push(rowOffsets.at(-1) + Buffer.byteLength(row));
    const fullBuf = Buffer.from(rows.join(""));
    let olderPages = 0;

    const { context, page, errors } = await newPage(async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      if (command !== "get_execution_output") return route.fulfill({ json: { result: {} } });
      let start, end;
      if (body.before !== undefined) {
        olderPages++;
        const endIdx = rowOffsets.indexOf(body.before);
        start = rowOffsets[Math.max(0, endIdx - 25)];
        end = body.before;
      } else if (body.tail) {
        start = rowOffsets[rows.length - 40];
        end = fullBuf.length;
      } else {
        start = Math.min(body.offset ?? 0, fullBuf.length);
        end = fullBuf.length;
      }
      return route.fulfill({ json: { result: {
        runId: body.runId, executionId: body.executionId,
        content: fullBuf.subarray(start, end).toString(),
        startOffset: start, nextOffset: end, totalBytes: fullBuf.length,
        complete: end === fullBuf.length, status: "completed",
      } } });
    });
    try {
      const scroller = await openScrollbackHistory(context, page, cardsCollapsed, fullBuf.length);
      const box = await scroller.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      // Start with one upward wheel gesture so history reading begins, then
      // continue purely via scrollTop decrements (simulating trackpad momentum
      // after gestureRowAnchor scrolls out of view) while toggling height on a
      // below-viewport row so ResizeObserver fires alongside range prepends.
      await page.mouse.wheel(0, -180);
      await page.waitForTimeout(40);

      await scroller.evaluate(el => {
        window.__momentumMonitor = { anomalies: [], prev: null, running: true, frames: 0, lastStep: 0, stepPxSinceFrame: 0 };
        function tick() {
          if (!window.__momentumMonitor.running) return;
          window.__momentumMonitor.frames++;
          const stepBudget = Math.max(260, window.__momentumMonitor.stepPxSinceFrame + 25);
          window.__momentumMonitor.stepPxSinceFrame = 0;
          const rect = el.getBoundingClientRect();
          const visible = [...el.querySelectorAll("[data-transcript-id]")].map(r => {
            const b = r.getBoundingClientRect();
            return { id: r.dataset.transcriptId, top: b.top, bottom: b.bottom };
          }).filter(r => r.bottom > rect.top + 2 && r.top < rect.bottom - 2);
          const cur = { scrollTop: el.scrollTop, count: visible.length, rows: visible, map: new Map(visible.map(r => [r.id, r])) };
          const prev = window.__momentumMonitor.prev;
          if (cur.count === 0 && prev && prev.count > 0 && cur.scrollTop > 200) {
            window.__momentumMonitor.anomalies.push({ kind: "BLANK_FRAME", scrollTop: Math.round(cur.scrollTop) });
          }
          if (prev && prev.rows.length > 0 && cur.rows.length > 0) {
            for (const pr of prev.rows) {
              const cr = cur.map.get(pr.id);
              if (!cr) continue;
              const dy = cr.top - pr.top;
              // Momentum only moves upward (rows shift down: dy >= 0, bounded by
              // the step(s) applied since the previous rAF tick). Any backward
              // twitch (dy < -4) or double-compensated jump indicates scroll jitter.
              if (dy < -4 || dy > stepBudget) {
                window.__momentumMonitor.anomalies.push({
                  kind: "MOMENTUM_TWITCH", id: pr.id, dy: Math.round(dy),
                  prevTop: Math.round(pr.top), curTop: Math.round(cr.top), scrollTop: Math.round(cur.scrollTop),
                });
                break;
              }
            }
          }
          window.__momentumMonitor.prev = cur;
          requestAnimationFrame(tick);
        }
        requestAnimationFrame(tick);
      });

      let reachedTop = false;
      const stepDeviations = [];
      // A final older-page response can commit just after the gesture reaches
      // the current window's top. The virtualizer restores the retained row,
      // so keep the synthetic momentum going through that newly inserted page.
      for (let step = 0; step < 480; step++) {
        const state = await scroller.evaluate((el, idx) => {
          const rect = el.getBoundingClientRect();
          const allRows = [...el.querySelectorAll("[data-transcript-id]")];
          // Pick a visible row before stepping so we can verify exact visual
          // displacement (catching rubber-wall bounces and double-compensation).
          const beforeRow = allRows.find(r => {
            const b = r.getBoundingClientRect();
            return b.top >= rect.top + 20 && b.bottom <= rect.bottom - 20;
          });
          const beforeId = beforeRow?.dataset.transcriptId ?? null;
          const beforeTop = beforeRow ? beforeRow.getBoundingClientRect().top : null;
          const beforeScrollTop = el.scrollTop;
          // Periodically perturb a mounted row strictly below the viewport to
          // fire ResizeObserver concurrently with range prepends.
          const below = allRows.find(r => r.getBoundingClientRect().top > rect.bottom + 80);
          if (below) below.style.paddingBottom = idx % 2 === 0 ? "4px" : "0px";
          const stepPx = Math.min(140, el.scrollTop);
          window.__momentumMonitor.stepPxSinceFrame += stepPx;
          el.scrollTop = Math.max(0, el.scrollTop - 140);
          return {
            beforeId,
            beforeTop,
            beforeScrollTop,
            stepPx,
            st: el.scrollTop,
            hasFirst: el.textContent.includes("MOM_TALL_0"),
          };
        }, step);
        await page.waitForTimeout(16);
        if (state.beforeId && state.stepPx >= 100 && !state.hasFirst) {
          const afterTop = await scroller.evaluate((el, id) => {
            const row = [...el.querySelectorAll("[data-transcript-id]")].find(r => r.dataset.transcriptId === id);
            return row ? row.getBoundingClientRect().top : null;
          }, state.beforeId);
          if (afterTop !== null) {
            const actualDy = afterTop - state.beforeTop;
            // A held older-page boundary must not bounce the reader back or
            // swallow their upward scroll step; allow minor sub-pixel/rounding variance.
            if (Math.abs(actualDy - state.stepPx) > 25) {
              stepDeviations.push({ step, expected: Math.round(state.stepPx), actual: Math.round(actualDy), beforeScrollTop: Math.round(state.beforeScrollTop) });
            }
          }
        }
        if (state.st <= 2 && state.hasFirst) {
          reachedTop = true;
          break;
        }
      }
      await page.waitForTimeout(120);
      const result = await scroller.evaluate(() => {
        window.__momentumMonitor.running = false;
        return { frames: window.__momentumMonitor.frames, anomalies: window.__momentumMonitor.anomalies };
      });
      assert.equal(reachedTop, true, "momentum upward scrollback must reach the earliest row");
      assert.ok(olderPages >= 3, `expected multiple older-page prepends, got ${olderPages}`);
      assert.deepEqual(result.anomalies, [], `unexpected momentum upward-scroll twitch: ${JSON.stringify(result.anomalies.slice(0, 5))}`);
      assert.deepEqual(stepDeviations, [], `unexpected upward scroll step bounce/jump: ${JSON.stringify(stepDeviations.slice(0, 5))}`);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });
}

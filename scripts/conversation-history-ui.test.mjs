import assert from "node:assert/strict";
import test from "node:test";
import { fixtureExecutionPage } from "./fixtures/current-api.mjs";
import { registerConversationHistory, line, assistant, startTool, endTool } from "./fixtures/conversation-history-ui.mjs";

const { newPage, ui } = registerConversationHistory(import.meta.url);

for (const mode of ["graph", "serial"]) {
  test(`${mode}: many execution records load the newest first and slow old reads stay local`, { timeout: 30_000 }, async () => {
    const requests = [];
    let releaseOld;
    let failedOld = false;
    const text = id => Array.from({ length: 60 }, (_, index) => assistant(`${id} reply ${index}`)).join("");
    const { context, page, errors } = await newPage(async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      if (command !== "get_execution_output") return route.fulfill({ json: { result: {} } });
      const body = route.request().postDataJSON();
      requests.push(body.executionId);
      if (body.executionId === "history-0" && !failedOld) {
        failedOld = true;
        await new Promise(resolve => { releaseOld = resolve; });
        try { await route.fulfill({ status: 500, json: { error: "Deliberately slow old history" } }); } catch {}
        return;
      }
      const content = text(body.executionId), bytes = Buffer.byteLength(content);
      await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId, content,
        startOffset: 0, nextOffset: bytes, totalBytes: bytes, complete: true, status: "completed" } } });
    });
    try {
      await page.goto(`${ui.origin}/__workspace-footer?mode=${mode}&turn=follow-up`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.setExecutions);
      await page.evaluate(executions => window.audit.setExecutions(executions), Array.from({ length: 20 }, (_, index) => ({
        id: `history-${index}`, node: "task", status: "completed", output: "", outputBytes: Buffer.byteLength(text(`history-${index}`)),
        revision: 1, attempt: index + 1, startedAt: index + 1, completedAt: index + 2,
        sessionId: "session", worktree: "/mock", before: "", after: "",
      })));
      await page.getByText("history-19 reply 59", { exact: true }).waitFor();
      await page.waitForTimeout(150);
      assert.deepEqual(requests.filter(id => id.startsWith("history-")), ["history-19"],
        "offscreen records must not each download an initial tail");
      const scroller = page.locator(".initial-query-scroll");
      await scroller.evaluate(element => {
        element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
        element.scrollTop = 0;
      });
      for (let index = 0; index < 60 && !releaseOld; index++) await page.waitForTimeout(20);
      assert.ok(releaseOld, "approaching an old record starts its own reader");
      await scroller.evaluate(element => { element.scrollTop = element.scrollHeight; });
      await page.getByText("history-19 reply 59", { exact: true }).waitFor();
      assert.equal(await scroller.evaluate(element => getComputedStyle(element).opacity), "1",
        "a blocked old request cannot hide an already loaded reply");
      releaseOld();
      await page.getByRole("alert").filter({ hasText: "Deliberately slow old history" }).waitFor({ state: "attached" });
      await page.getByRole("alert").getByRole("button", { name: "Retry", exact: true }).click();
      await page.waitForFunction(() => !document.querySelector('[data-execution-id="history-0"] [role="alert"]'));
      assert.equal(requests.filter(id => id === "history-19").length, 1,
        "retrying another attempt must not restart the newest history");
      assert.deepEqual(errors, []);
    } finally { releaseOld?.(); await context.close(); }
  });
}

for (const mode of ["graph", "merger", "node-merger"]) {
  test(`${mode}: old unsuccessful attempts default closed and explicit expansion survives new turns`, { timeout: 30_000 }, async () => {
    const reads = [];
    const content = id => startTool(`${id}-tool`, `Inspect ${id}`) + endTool(`${id}-tool`, `${id} details`) + assistant(`${id} reply`);
    const attempt = (id, status, index) => ({ id, node: "task", status, output: "", outputBytes: Buffer.byteLength(content(id)),
      revision: 1, attempt: index + 1, startedAt: index + 1, completedAt: status === "running" ? null : index + 2,
      sessionId: "session", worktree: "/mock", before: "", after: "" });
    const executions = ["failed", "paused", "aborted", "cancelled", "completed", "failed"]
      .map((status, index) => attempt(index === 5 ? "latest-failed" : `old-${status}`, status, index));
    const { context, page, errors } = await newPage(async route => {
      if (!route.request().url().endsWith("/get_execution_output")) return route.fulfill({ json: { result: {} } });
      const body = route.request().postDataJSON();
      reads.push(body.executionId);
      const output = content(body.executionId), bytes = Buffer.byteLength(output);
      await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId, content: output,
        startOffset: 0, nextOffset: bytes, totalBytes: bytes, complete: true, status: "completed" } } });
    });
    const headers = () => page.locator(".session-label-toggle[aria-expanded]");
    const expansion = () => headers().evaluateAll(items => items.map(item => item.getAttribute("aria-expanded")));
    try {
      await page.goto(`${ui.origin}/__workspace-footer?mode=${mode}&turn=follow-up`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.setExecutions);
      await page.evaluate(items => window.audit.setExecutions(items), executions);
      await page.getByText("latest-failed reply", { exact: true }).waitFor();
      assert.deepEqual(await headers().locator(".status-badge").allInnerTexts(),
        ["Failed", "Paused", "Aborted", "Cancelled", "Completed", "Failed"]);
      assert.deepEqual(await expansion(), ["false", "false", "false", "false", "true", "true"],
        "only past unsuccessful attempts default closed; successful history and the newest failure stay open");
      const scroller = page.locator(".initial-query-scroll");
      await scroller.evaluate(element => {
        element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
        element.scrollTop = 0;
      });
      await page.waitForTimeout(100);
      const closedIds = executions.slice(0, 4).map(item => item.id);
      assert.equal(reads.some(id => closedIds.includes(id)), false, "even visible closed headers must not acquire readers");
      for (const id of closedIds) assert.equal(await page.locator(`[data-execution-id="${id}"]`).count(), 0);

      await headers().first().click();
      await page.getByText("old-failed reply", { exact: true }).waitFor();
      const tool = page.locator('[data-execution-id="old-failed"] .tool-call-header');
      await tool.click();
      await page.getByText("old-failed details", { exact: true }).waitFor();
      await page.evaluate(() => { window.retainedFailedRow = document.querySelector('[data-execution-id="old-failed"]'); });
      const next = [...executions, attempt("newest-success", "completed", executions.length)];
      await page.evaluate(items => window.audit.setExecutions(items), next);
      await page.getByText("newest-success reply", { exact: true }).waitFor();
      assert.deepEqual(await expansion(), ["true", "false", "false", "false", "true", "false", "true"]);
      assert.equal(await page.evaluate(() => window.retainedFailedRow === document.querySelector('[data-execution-id="old-failed"]')), true);
      await page.getByText("old-failed details", { exact: true }).waitFor();
      assert.equal(reads.filter(id => id === "old-failed").length, 1, "manual expansion keeps its mounted reader and tool state");

      await headers().first().click();
      await headers().last().click();
      await page.evaluate(items => window.audit.setExecutions(items), [...next, attempt("newest-live", "running", next.length)]);
      await page.getByText("newest-live reply", { exact: true }).waitFor();
      assert.equal(await headers().last().locator(".status-badge").innerText(), "Running");
      assert.deepEqual(await expansion(), ["false", "false", "false", "false", "true", "false", "false", "true"],
        "explicit collapse remains in force while the new active attempt opens");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

for (const [tail, previous] of [
  ["tool", startTool("t1", "Read file") + endTool("t1", "ok")],
  ["partial reply", line({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "So far" } })],
  ["reply with actions", assistant("Previous reply")],
]) {
  test(`serial: Continue leaves Working in place after a ${tail} until the next visible row`, { timeout: 30_000 }, async () => {
    const current = line({ type: "pi_n_process_started", pid: 123 });
    const executions = [{ id: "previous", status: "paused", output: previous },
      { id: "current", status: "running", output: current }];
    const { context, page, errors } = await newPage(async route => {
      if (!route.request().url().endsWith("/get_execution_output")) return route.fulfill({ json: { result: {} } });
      const body = route.request().postDataJSON();
      return route.fulfill({ json: { result: fixtureExecutionPage(body, [{ runId: body.runId, executions }]) } });
    });
    try {
      await page.goto(`${ui.origin}/__workspace-footer?mode=serial&turn=follow-up`, { waitUntil: "domcontentloaded" });
      await page.locator("[data-transcript-id]").waitFor();
      const statusOffset = () => page.locator(".working-indicator-inner").evaluate(el => el.getBoundingClientRect().top -
        document.querySelector("[data-transcript-id]").getBoundingClientRect().top);
      const before = await statusOffset();
      await page.evaluate(() => window.audit.setBatchSnapshot({ nodes: { task: { status: "dirty", revision: 1 } } }));
      await page.locator(".working-indicator").waitFor();
      assert.equal(await statusOffset(), before, "Working should replace Worked without moving the previous row");
      await page.evaluate(bytes => {
        window.audit.setBatchSnapshot({});
        window.audit.startExecution(bytes);
      }, Buffer.byteLength(current));
      await page.locator('[data-execution-id="current"][aria-busy="false"]').waitFor({ state: "attached" });
      assert.equal(await statusOffset(), before, "an attempt with only startup events should not add spacing");
      executions[1].output += assistant("Resumed reply");
      executions[1].status = "completed";
      await page.evaluate(() => window.audit.finish());
      await page.getByText("Resumed reply", { exact: true }).waitFor();
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("serial: retries continue transcripts inline without attempt record headers", { timeout: 30_000 }, async () => {
  const outputs = {
    "first-failed": startTool("t1", "Run bash") + endTool("t1", "ok"),
    "middle-empty-paused": '{"type":"pi_n_process_started"}\n{"type":"turn_start"}\n{"type":"pi_n_process_exited"}\n',
    "retry-completed": startTool("t2", "Read file A") + endTool("t2", "a") + startTool("t3", "Read file B") + endTool("t3", "b") + assistant("retry-completed reply"),
  };
  const attempt = (id, status, index) => ({
    id, node: "task", status, output: "", outputBytes: Buffer.byteLength(outputs[id]),
    revision: 1, attempt: index + 1, startedAt: index + 1, completedAt: index + 2,
    sessionId: "session", worktree: "/mock", before: "", after: "",
  });
  const executions = [
    attempt("first-failed", "failed", 0),
    attempt("middle-empty-paused", "paused", 1),
    attempt("retry-completed", "completed", 2),
  ];
  const { context, page, errors } = await newPage(async route => {
    if (!route.request().url().endsWith("/get_execution_output")) return route.fulfill({ json: { result: {} } });
    const body = route.request().postDataJSON();
    const output = outputs[body.executionId] ?? "", bytes = Buffer.byteLength(output);
    await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId, content: output,
      startOffset: 0, nextOffset: bytes, totalBytes: bytes, complete: true, status: "completed" } } });
  });
  try {
    await page.goto(`${ui.origin}/__workspace-footer?mode=serial&turn=follow-up`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.setExecutions);
    await page.evaluate(items => window.audit.setExecutions(items), executions);
    await page.getByText("retry-completed reply", { exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelectorAll(".tool-call-card").length === 3);
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-execution-id="middle-empty-paused"]');
      const panel = el?.closest(".serial-execution-panel");
      return panel != null && getComputedStyle(panel).display === "none";
    });
    assert.equal(await page.locator(".session-label-toggle").count(), 0,
      "serial retries must not render attempt/failure toggle headers");
    assert.equal(await page.locator(".execution-record-panel").count(), 0,
      "serial retries must not wrap transcripts in execution record panels");
    const gaps = await page.evaluate(() => {
      const cards = [...document.querySelectorAll(".tool-call-card")].map(el => el.getBoundingClientRect());
      return {
        acrossAttempts: Math.round(cards[1].top - cards[0].bottom),
        withinAttempt: Math.round(cards[2].top - cards[1].bottom),
      };
    });
    assert.equal(gaps.acrossAttempts, gaps.withinAttempt,
      `gap across continued/empty attempts (${gaps.acrossAttempts}px) must match intra-transcript tool card gap (${gaps.withinAttempt}px)`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("graph: explicitly expanding an old record works even while the newest request is stalled", { timeout: 30_000 }, async () => {
  let releasePrevious, releaseLatest;
  const reads = [];
  const { context, page, errors } = await newPage(async route => {
    if (!route.request().url().endsWith("/get_execution_output")) return route.fulfill({ json: { result: {} } });
    const body = route.request().postDataJSON();
    reads.push(body.executionId);
    if (body.executionId === "previous") await new Promise(resolve => { releasePrevious = resolve; });
    if (body.executionId === "blocked-latest") await new Promise(resolve => { releaseLatest = resolve; });
    const content = assistant(body.executionId === "old-record" ? "READ_OLD_WITHOUT_WAITING" : "New reply");
    const bytes = Buffer.byteLength(content);
    try { await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId, content,
      startOffset: 0, nextOffset: bytes, totalBytes: bytes, complete: true, status: "completed" } } }); } catch {}
  });
  try {
    await page.goto(`${ui.origin}/__workspace-footer?mode=graph&turn=follow-up`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.setExecutions);
    await page.evaluate(() => window.audit.setExecutions(["old-record", "blocked-latest"].map((id, index) => ({
      id, node: "task", status: index === 0 ? "failed" : "completed", output: "", outputBytes: 100,
      revision: 1, attempt: index + 1, startedAt: index + 1, completedAt: index + 2,
      sessionId: "session", worktree: "/mock", before: "", after: "",
    }))));
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();
    const header = page.locator(".session-label-toggle").first();
    assert.equal(await header.getAttribute("aria-expanded"), "false");
    await header.click(); // One explicit expansion bypasses automatic prioritization.
    await page.getByText("READ_OLD_WITHOUT_WAITING", { exact: true }).waitFor();
    assert.equal(reads.filter(id => id === "old-record").length, 1);
    assert.ok(releaseLatest, "the latest request remains in flight while old output is readable");
    const task = page.locator(".node-task-card");
    assert.equal(await task.isVisible(), false, "an older reply cannot prematurely reveal the task");
    await page.locator(".session-label-toggle").last().click();
    await task.waitFor({ state: "visible" });
    assert.deepEqual(errors, []);
  } finally { releasePrevious?.(); releaseLatest?.(); await context.close(); }
});

test("switching to a long conversation reveals the previous table without flashing history controls", { timeout: 30_000 }, async () => {
  const table = "| Item | Value |\n|---|---|\n" + Array.from({ length: 24 }, (_, i) => `| row ${i} | ${i} |`).join("\n");
  const executions = Array.from({ length: 14 }, (_, i) => ({
    id: `turn-${i}`, node: "task", status: "completed", revision: i + 1, attempt: i + 1,
    startedAt: i + 1, completedAt: i + 2, sessionId: "session", worktree: "/mock", before: "", after: "",
    output: assistant(i === 12 ? table : `reply ${i}`),
  }));
  const stalled = Promise.withResolvers();
  const { context, page, errors } = await newPage(async route => {
    if (!route.request().url().endsWith("/get_execution_output")) return route.fulfill({ json: { result: {} } });
    const body = route.request().postDataJSON();
    if (body.runId === "stalled" && body.executionId === "turn-13") await stalled.promise;
    if (body.executionId === "turn-12") await new Promise(resolve => setTimeout(resolve, 80));
    await route.fulfill({ json: { result: fixtureExecutionPage(body, [{ runId: body.runId, executions }]) } });
  });
  try {
    await page.goto(`${ui.origin}/__workspace-footer?mode=serial`, { waitUntil: "domcontentloaded" });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();
    const attempts = executions.map(({ output, ...item }) => ({ ...item, output: "", outputBytes: Buffer.byteLength(output) }));
    // Reopen with the previous reply cached while the newest turn is still live.
    for (const reducedMotion of ["reduce", "no-preference"]) {
      if (reducedMotion === "no-preference") {
        for (const newest of [executions.at(-1), attempts.at(-1)]) {
          newest.status = "running";
          newest.completedAt = null;
        }
      }
      await page.emulateMedia({ reducedMotion });
      await page.evaluate(attempts => {
        window.tableFrames = [];
        window.sampleTable = true;
        const sample = () => {
          const latest = document.querySelector('[data-execution-id="turn-13"]');
          const scroll = latest?.closest(".initial-query-scroll");
          if (scroll && Number(getComputedStyle(scroll).opacity) > 0) {
            const table = scroll.querySelector('[data-execution-id="turn-12"] table');
            window.tableFrames.push({ top: table?.getBoundingClientRect().top ?? null,
              button: !!scroll.querySelector("[data-deferred-execution-id] button") });
          }
          if (window.sampleTable) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
        window.audit.setBatchSnapshot({ runId: "table-run", executions: attempts });
      }, attempts);
      await page.waitForFunction(() => document.querySelector('[data-execution-id="turn-12"] table') &&
        getComputedStyle(document.querySelector(".initial-query-scroll")).opacity === "1");
      await page.waitForTimeout(80);
      const frames = await page.evaluate(() => { window.sampleTable = false; return window.tableFrames; });
      assert.ok(frames.length > 1 && frames.every(frame => !frame.button && frame.top !== null &&
        Math.abs(frame.top - frames.at(-1).top) <= 1), `table should be in place at first paint: ${JSON.stringify(frames)}`);
      await page.evaluate(() => window.audit.setBatchSnapshot({}));
      await page.waitForFunction(() => !document.querySelector('[data-execution-id="turn-13"]') &&
        document.querySelector(".initial-query-scroll.conversation-ready"));
    }
    // Without a manual button, even a stalled newest request must eventually
    // let visible earlier records load on their own.
    await page.evaluate(executions => window.audit.setBatchSnapshot({ runId: "stalled", executions }), attempts);
    await page.locator('.conversation-ready [data-execution-id="turn-12"] table').waitFor();
    assert.equal(await page.locator('[data-deferred-execution-id] button').count(), 0);
    stalled.resolve();
    await page.getByText("reply 13", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally { stalled.resolve(); await context.close(); }
});

test("an old record promoted to newest stays mounted when another turn is appended", { timeout: 30_000 }, async () => {
  let reads = 0;
  const content = startTool("promoted-tool", "Read retained history") + endTool("promoted-tool", "RETAINED_DETAILS") + assistant("PROMOTED_REPLY");
  const { context, page, errors } = await newPage(route => {
    reads++;
    const body = route.request().postDataJSON(), bytes = Buffer.byteLength(content);
    return route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId, content,
      startOffset: 0, nextOffset: bytes, totalBytes: bytes, complete: true, status: "completed" } } });
  });
  try {
    await page.goto(`${ui.origin}/__history?case=promotedHistory`, { waitUntil: "domcontentloaded" });
    const deferred = page.locator('[data-deferred-execution-id="retained"]');
    await deferred.waitFor();
    assert.equal(await deferred.innerText(), "", "waiting for the newest record must not paint a history prompt");
    assert.equal(await deferred.locator("button").count(), 0);
    assert.equal(reads, 0);
    await page.evaluate(() => window.audit.setDeferredHistory(false));
    await page.getByText("PROMOTED_REPLY", { exact: true }).waitFor();
    await page.locator(".tool-call-header").click();
    await page.getByText("RETAINED_DETAILS", { exact: true }).waitFor();
    await page.evaluate(() => { window.promotedRow = document.querySelector('[data-execution-id="retained"]'); window.audit.setDeferredHistory(true); });
    await page.waitForTimeout(80);
    assert.equal(await page.evaluate(() => window.promotedRow === document.querySelector('[data-execution-id="retained"]')), true,
      "append/reordering cannot demote a visible reader back into an unloaded placeholder");
    await page.getByText("RETAINED_DETAILS", { exact: true }).waitFor();
    assert.equal(reads, 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const role of ["node", "planner"]) {
  test(`${role}: scrollbar history and retry work after the automatic budget is exhausted`, { timeout: 30_000 }, async () => {
    const prefix = assistant("SCROLLBAR_OLDER_REPLY");
    const tail = Array.from({ length: 32 }, (_, index) => assistant(`SCROLLBAR_TAIL_${index}`)).join("");
    const split = Buffer.byteLength(prefix), total = split + Buffer.byteLength(tail);
    let olderReads = 0;
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON();
      if (body.before !== undefined) {
        olderReads++;
        if (olderReads === 1) return route.fulfill({ status: 500, json: { error: "Explicit scrollbar read failed" } });
      }
      const start = body.tail ? (body.before === undefined ? split : 0) : body.offset ?? 0;
      const end = body.before ?? total;
      await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        planningId: body.planningId, role: "planner", content: Buffer.from(prefix + tail).subarray(start, end).toString(),
        startOffset: start, nextOffset: end, totalBytes: total, complete: end === total, status: "completed", running: false } } });
    });
    try {
      await page.goto(`${ui.origin}/__history?case=historyRegression&heading=0`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.setRunning);
      await page.evaluate(role => {
        window.audit.setRunning(false);
        if (role === "planner") { window.audit.setPlanningIds(["planner-latest"]); window.audit.selectHistory("planner"); }
      }, role);
      await page.getByText("SCROLLBAR_TAIL_31", { exact: true }).waitFor();
      await page.locator("[data-shared-scroll]").evaluate(scroller => { scroller.scrollTop = scroller.scrollHeight; });
      await page.waitForTimeout(100);
      await page.evaluate(async () => {
        const { transcriptAutoFillBudget } = await import("/src/services/transcriptPaging.ts");
        const scroller = document.querySelector("[data-shared-scroll]");
        const budget = transcriptAutoFillBudget(scroller);
        budget.charge(budget.maximum);
        // Scrollbar dragging changes scrollTop without wheel/key/touch events.
        scroller.dataset.transcriptHistoryReading = "true";
        delete scroller.dataset.transcriptFollowing;
        delete scroller.dataset.transcriptPreparing;
        scroller.scrollTop = 0;
        scroller.dispatchEvent(new Event("scroll"));
      });
      const alert = page.getByRole("alert").filter({ hasText: "Explicit scrollbar read failed" });
      await alert.waitFor();
      await alert.getByRole("button", { name: "Retry", exact: true }).click();
      await page.waitForFunction(role => (role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning())?.startOffset === 0, role);
      assert.equal(olderReads, 2);
      await alert.waitFor({ state: "detached" });
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("concurrent sparse attempts share one automatic viewport-fill budget", { timeout: 30_000 }, async () => {
  let olderBytes = 0;
  const initialIds = new Set();
  const { context, page, errors } = await newPage(async route => {
    const body = route.request().postDataJSON();
    const end = body.before ?? 20 * 1024 * 1024;
    const bytes = Math.min(body.limit, end);
    const progress = startTool("sparse", "Sparse progress");
    const empty = line({ type: "opaque", text: "" });
    const content = progress + line({ type: "opaque", text: "x".repeat(bytes - Buffer.byteLength(progress + empty)) });
    assert.equal(Buffer.byteLength(content), bytes);
    if (body.before === undefined) initialIds.add(body.executionId);
    else olderBytes += bytes;
    await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId, content,
      startOffset: end - bytes, nextOffset: end, totalBytes: 20 * 1024 * 1024,
      complete: end === 20 * 1024 * 1024, status: "completed" } } });
  });
  try {
    await page.goto(`${ui.origin}/__history?case=historyBudget`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.querySelectorAll('[data-execution-id][aria-busy="false"]').length === 3);
    await page.waitForTimeout(200);
    assert.equal(initialIds.size, 3);
    assert.ok(olderBytes > 0);
    assert.ok(olderBytes <= 4 * 1024 * 1024,
      `three attempts must share one 4 MiB fill budget, not each spend it: ${olderBytes}`);
    const settled = olderBytes;
    await page.waitForTimeout(300);
    assert.equal(olderBytes, settled, "exhausting the shared budget settles instead of spinning more requests");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("failed node attempts keep their execution record spacing even", { timeout: 30_000 }, async () => {
  const tool = id => startTool(id, `echo ${id}`) + endTool(id, "done");
  const thinking = line({ type: "message_start", message: { role: "assistant", content: [] } }) +
    line({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } }) +
    line({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Reasoning" } }) +
    line({ type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0 } });
  const failedOutput = thinking + tool("failed-one") + tool("failed-two") + line({ type: "message_end",
    message: { role: "assistant", stopReason: "error", errorMessage: "Connection failed", content: [] } });
  // Resumed sessions can emit whitespace-only text deltas between tool calls.
  const blankDelta = line({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "\n\n" } });
  const retryOutput = tool("retry-one") + blankDelta + tool("retry-two");
  const execution = (id, attempt, status, output) => ({ id, node: "task", attempt, revision: attempt, status, output,
    outputBytes: Buffer.byteLength(output), startedAt: attempt * 1000, completedAt: attempt * 1000 + 1,
    sessionId: "session", worktree: "/mock", before: "", after: "" });
  const records = [execution("failed", 1, "failed", failedOutput), execution("retry", 2, "completed", retryOutput)];
  const snapshots = [{ runId: "footer-run", executions: [{ id: "previous", status: "completed", output: "" }, ...records] }];
  const { context, page, errors } = await newPage(route => route.fulfill({ json: { result:
    route.request().url().endsWith("/get_execution_output")
      ? fixtureExecutionPage(route.request().postDataJSON(), snapshots) : {} } }));
  try {
    await page.goto(`${ui.origin}/__workspace-footer?mode=graph&turn=follow-up`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.setExecutions);
    await page.evaluate(executions => window.audit.setExecutions(executions), records);
    const failureHeader = page.locator(".session-label-toggle").first();
    assert.equal(await failureHeader.getAttribute("aria-expanded"), "false");
    await failureHeader.click();
    const failureCard = page.locator('[data-execution-id="failed"]').getByTestId("transcript-error-card");
    await failureCard.getByText("Connection failed", { exact: true }).waitFor();
    assert.equal(await failureCard.count(), 1, "the failed attempt retains exactly one error card");
    await page.locator('[data-execution-id="retry"] .tool-call-card').last().waitFor();

    for (const width of [1280, 700]) {
      await page.setViewportSize({ width, height: 900 });
      const metrics = await page.evaluate(() => {
        const panels = [...document.querySelectorAll(".serial-execution-panel")];
        const bounds = element => element.getBoundingClientRect();
        const parts = panels.map(panel => {
          const header = panel.querySelector(".session-label-toggle");
          const rows = [...panel.querySelectorAll("[data-transcript-id]")].map(row =>
            row.querySelector(".tool-call-card, .thinking-card, .system-pill")).filter(Boolean);
          const boxes = [header, ...rows].map(bounds);
          const panelBox = bounds(panel);
          return { gaps: boxes.slice(1).map((box, i) => box.top - boxes[i].bottom),
            insets: rows.filter(row => row.matches(".tool-call-card, .thinking-card")).map(row => {
              const box = bounds(row);
              return [box.left - panelBox.left, panelBox.right - box.right];
            }), first: boxes[0].top, last: boxes.at(-1).bottom };
        });
        return { parts, between: parts[1].first - parts[0].last };
      });
      assert.deepEqual(metrics.parts.map(part => part.gaps.length), [4, 2]);
      for (const gap of [...metrics.parts.flatMap(part => part.gaps), metrics.between]) {
        assert.ok(Math.abs(gap - 10) < 0.6, `record and card gaps must be 10px at ${width}px: ${JSON.stringify(metrics)}`);
      }
      for (const [left, right] of metrics.parts.flatMap(part => part.insets)) {
        assert.ok(Math.abs(left - right) < 0.6, `card insets must be symmetric at ${width}px: ${left}, ${right}`);
      }
    }
    const firstTool = page.locator('[data-execution-id="failed"] .tool-call-card').first();
    await firstTool.locator(".tool-call-header").click();
    await firstTool.locator(".tool-call-body").waitFor();
    const expandedGaps = await firstTool.evaluate(card => {
      const row = card.closest("[data-transcript-id]");
      const previous = row.previousElementSibling.querySelector(".thinking-card").getBoundingClientRect();
      const current = card.getBoundingClientRect();
      const next = row.nextElementSibling.querySelector(".tool-call-card").getBoundingClientRect();
      return [current.top - previous.bottom, next.top - current.bottom];
    });
    assert.ok(expandedGaps.every(gap => Math.abs(gap - 10) < 0.6),
      `expanded cards keep the same spacing: ${expandedGaps}`);
    const headers = page.locator(".session-label-toggle");
    await headers.first().click();
    assert.equal(await headers.first().getAttribute("aria-expanded"), "false");
    const collapsedGap = await page.evaluate(() => {
      const headers = [...document.querySelectorAll(".session-label-toggle")].map(element => element.getBoundingClientRect());
      return headers[1].top - headers[0].bottom;
    });
    assert.ok(Math.abs(collapsedGap - 10) < 0.6, `collapsed records keep the same gap: ${collapsedGap}`);
    await headers.first().click();
    await failureCard.getByText("Connection failed", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a retry's blank streamed text stays out of layout until it has visible content", { timeout: 30_000 }, async () => {
  const tool = id => startTool(id, `echo ${id}`) + endTool(id, "done");
  const delta = text => line({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
  const execution = (id, attempt, status, output) => ({ id, node: "task", attempt, revision: attempt, status, output,
    outputBytes: Buffer.byteLength(output), startedAt: attempt * 1000, completedAt: status === "running" ? null : attempt * 1000 + 1,
    sessionId: "session", worktree: "/mock", before: "", after: "" });
  const failed = execution("failed", 1, "failed", tool("old-tool"));
  const retryOutput = tool("live-tool") + delta("\n\n");
  let records = [failed, execution("retry", 2, "running", retryOutput)];
  const { context, page, errors } = await newPage(route => route.fulfill({ json: { result:
    route.request().url().endsWith("/get_execution_output") ? fixtureExecutionPage(route.request().postDataJSON(),
      [{ runId: "footer-run", executions: [{ id: "previous", status: "completed", output: "" }, ...records] }]) : {} } }));
  try {
    await page.goto(`${ui.origin}/__workspace-footer?mode=graph&turn=follow-up`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.setExecutions);
    await page.evaluate(executions => window.audit.setExecutions(executions), records);
    const retry = page.locator('[data-execution-id="retry"]');
    await retry.locator(".tool-call-card").waitFor();
    assert.equal(await retry.locator("[data-transcript-id]").count(), 1, "blank live text must not reserve a row");
    records = [failed, execution("retry", 2, "running", retryOutput + delta("Visible after whitespace") + tool("next-tool"))];
    await page.evaluate(executions => window.audit.setExecutions(executions), records);
    await retry.getByText("Visible after whitespace", { exact: true }).waitFor();
    await retry.locator(".tool-call-card").last().waitFor();
    assert.equal(await retry.locator("[data-transcript-id]").count(), 3, "the continued text appears once in its original place");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("history status bridges page gaps without flashing for fast reads or moving history", { timeout: 20_000 }, async () => {
  const { context, page, errors } = await newPage(route => route.fulfill({ json: { result: {} } }));
  try {
    await page.goto(`${ui.origin}/__history?case=historyStatus`, { waitUntil: "networkidle" });
    await page.clock.install();
    // install() alone keeps advancing with wall time between Playwright calls.
    // Freeze it so a slow test runner cannot turn a 30 ms read into a slow one.
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10_000));
    const status = page.locator(".transcript-history-status");
    const anchorTop = await page.locator("[data-history-anchor]").evaluate(element => element.getBoundingClientRect().top);
    await page.evaluate(() => {
      window.historyStatusChanges = [];
      const status = document.querySelector(".transcript-history-status");
      new MutationObserver(() => window.historyStatusChanges.push(status.getAttribute("aria-label")))
        .observe(status, { attributes: true, attributeFilter: ["aria-label"] });
    });
    const loading = async value => {
      await page.evaluate(value => window.audit.setHistoryLoading(value), value);
      await page.waitForFunction(value => document.querySelector("[data-history-loading]").dataset.historyLoading === String(value), value);
    };
    // A fast, isolated read should never flash an indicator, even if
    // the test driver is delayed between its two browser commands.
    await loading(true); await page.clock.runFor(30);
    const pausedTime = await page.evaluate(() => Date.now());
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(await page.evaluate(() => Date.now()), pausedTime);
    await loading(false); await page.clock.runFor(1000);
    assert.equal(await status.innerText(), "");
    assert.deepEqual(await page.evaluate(() => window.historyStatusChanges), [], "a fast read must never show the indicator");
    // Once loading is visible, short per-page idle gaps must not hide it.
    await loading(true); await page.clock.runFor(1000);
    assert.equal(await status.innerText(), "", "paging must not paint loading text");
    assert.match(await status.getAttribute("aria-label"), /Loading earlier records/);
    await page.evaluate(() => {
      window.historyStatusFrames = [];
      const sample = () => {
        const icon = document.querySelector(".transcript-history-status .spin");
        window.historyStatusFrames.push(icon?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
        window.historyStatusFrame = requestAnimationFrame(sample);
      };
      window.historyStatusFrame = requestAnimationFrame(sample);
    });
    for (let i = 0; i < 5; i++) {
      const first = await page.evaluate(() => window.historyStatusFrames.length);
      await loading(false); await page.clock.runFor(60);
      const last = await page.evaluate(() => window.historyStatusFrames.length);
      assert.ok(last - first > 1, `sample the idle frames for gap ${i + 1}`);
      assert.match(await status.getAttribute("aria-label"), /Loading earlier records/);
      await loading(true); await page.clock.runFor(120);
    }
    const frames = await page.evaluate(() => {
      cancelAnimationFrame(window.historyStatusFrame);
      return window.historyStatusFrames;
    });
    assert.ok(frames.every(Boolean), "the indicator cannot disappear in intermediate painted frames");
    assert.equal(await page.locator("[data-history-anchor]").evaluate(element => element.getBoundingClientRect().top), anchorTop);
    await loading(false); await page.clock.runFor(1000);
    assert.equal(await status.getAttribute("aria-label"), null, "the status clears after the final page");
    assert.equal(await status.locator(".spin").count(), 0);
    // Pending timers belong to this mount, not the next conversation.
    await loading(true); await page.clock.runFor(20);
    await page.evaluate(() => window.audit.unmountHistoryStatus());
    await page.clock.runFor(1000);
    assert.equal(await status.count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const role of ["node", "planner"]) {
  test(`${role}: continuous upward paging advances cursors and keeps one stable loading indicator`, { timeout: 30_000 }, async () => {
    const parts = Array.from({ length: 5 }, (_, part) => Array.from({ length: 60 }, (_, row) => assistant(`PAGING_${part}_${row}`)).join(""));
    const data = Buffer.from(parts.join("")), boundaries = [0];
    for (const part of parts) boundaries.push(boundaries.at(-1) + Buffer.byteLength(part));
    const cursors = [], pending = [];
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON(), command = new URL(route.request().url()).pathname.slice(5);
      if (!["get_execution_output", "get_planning_output"].includes(command)) return route.fulfill({ json: { result: {} } });
      const relevant = role === "node" ? command === "get_execution_output" : command === "get_planning_output";
      const bytes = relevant ? data : Buffer.alloc(0);
      const end = body.before ?? bytes.length;
      const start = !relevant ? 0 : body.tail ? boundaries[Math.max(0, boundaries.indexOf(end) - 1)] : body.offset;
      if (relevant && body.before !== undefined) {
        cursors.push(body.before);
        await new Promise(resolve => pending.push(resolve));
      }
      try { await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        planningId: body.planningId, role: "planner", running: true,
        content: bytes.subarray(start, end).toString(), startOffset: start, nextOffset: end, totalBytes: bytes.length,
        complete: end === bytes.length, status: "running" } } }); } catch {}
    });
    try {
      await page.goto(`${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.selectHistory);
      if (role === "planner") await page.evaluate(() => { window.audit.setPlanningIds(["planner-latest"]); window.audit.selectHistory("planner"); });
      const cachedStart = () => page.evaluate(role => (role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning())?.startOffset, role);
      await page.waitForFunction(role => (role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning())?.startOffset > 0, role);
      const scroller = page.locator("[data-shared-scroll]"), status = page.locator(".transcript-history-status");
      for (let i = 0; i < 4; i++) {
        const before = await cachedStart();
        await scroller.evaluate(element => { element.scrollTop = 0; element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true })); });
        for (let wait = 0; wait < 100 && !pending.length; wait++) await page.waitForTimeout(10);
        assert.ok(pending.length, "upward input starts the next page");
        await status.locator(".spin").waitFor();
        pending.shift()();
        await page.waitForFunction(({ role, before }) => (role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning())?.startOffset < before, { role, before });
        // Simulate the pause between adjacent requests during continuous input.
        if (i < 3) { await page.waitForTimeout(60); assert.ok(await status.locator(".spin").isVisible()); }
      }
      assert.equal(await cachedStart(), 0, "the full history beginning is eventually reached");
      assert.equal(cursors.length, 4);
      assert.ok(cursors.every((cursor, i) => i === 0 || cursor < cursors[i - 1]), "never reread the same older byte page");
      await status.locator(".spin").waitFor({ state: "detached" });
      await scroller.evaluate(element => element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true })));
      await page.waitForTimeout(300);
      assert.equal(cursors.length, 4, "at byte zero upward input must not re-arm loading");
      assert.deepEqual(errors, []);
    } finally { pending.splice(0).forEach(release => release()); await context.close(); }
  });
}

for (const view of ["node", "serial"]) {
  test(`${view}: continuous live pages cannot starve initial history readiness`, { timeout: 30_000 }, async () => {
    const history = Array.from({ length: 80 }, (_, i) => assistant(`STREAM_HISTORY_${i}`)).join("");
    let streaming = true, forwardReads = 0;
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON();
      const command = new URL(route.request().url()).pathname.slice(5);
      if (command !== "get_execution_output") return route.fulfill({ json: { result: {} } });
      const content = body.tail ? history : streaming ? line({ type: "tool_execution_update", toolCallId: "busy-tool", partialResult: { content: [] } }) : "";
      if (!body.tail) forwardReads++;
      const start = body.tail ? 0 : body.offset;
      const end = start + Buffer.byteLength(content);
      return route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        content, startOffset: start, nextOffset: end, totalBytes: streaming ? end + 1 : end,
        complete: !streaming, status: "running" } } });
    });
    try {
      await page.goto(`${ui.origin}/__history?case=latestScroll&layout=live-paged&view=${view}`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => document.querySelector('[data-execution-id]')?.getAttribute("aria-busy") === "false", null, { timeout: 4000 });
      await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".initial-query-scroll")).opacity) > 0.99);
      // The first forward poll can race the reveal; wait bounded time for the backlog.
      for (let i = 0; i < 100 && forwardReads < 2; i++) await page.waitForTimeout(20);
      assert.ok(forwardReads > 1, "exercise an ongoing forward-page backlog");
      assert.equal(streaming, true, "history must reveal without pausing the agent or clicking the pane");
      assert.deepEqual(errors, []);
    } finally { streaming = false; await context.close(); }
  });
}

for (const role of ["node", "planner"]) {
  test(`${role}: sparse tool progress has bounded automatic history fill and remains readable`, { timeout: 30_000 }, async () => {
    const update = line({ type: "tool_execution_update", toolCallId: "long-running-tool", toolName: "bash",
      args: { command: "long-running-command" }, partialResult: { content: [{ type: "text", text: "x".repeat(64 * 1024) }] } });
    const parts = Array.from({ length: 10 }, () => update.repeat(16));
    parts[0] = assistant("OLD_CONTEXT") + startTool("long-running-tool", "long-running-command") + parts[0];
    const data = Buffer.from(parts.join(""));
    const boundaries = [0];
    for (const part of parts) boundaries.push(boundaries.at(-1) + Buffer.byteLength(part));
    let olderReads = 0;
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON();
      const command = new URL(route.request().url()).pathname.slice(5);
      if (!["get_execution_output", "get_planning_output"].includes(command)) return route.fulfill({ json: { result: {} } });
      // The Planner fixture starts on Node; do not count an unrelated Node read
      // while switching to the history under test.
      if (role === "planner" && command === "get_execution_output") return route.fulfill({ json: { result: {
        runId: body.runId, executionId: body.executionId, content: "", startOffset: 0,
        nextOffset: 0, totalBytes: 0, complete: true, status: "running",
      } } });
      // This fixture reuses one synthetic tool id across every Planner
      // revision. The earlier revision is empty so the test still measures the
      // live tail, rather than rendering two identical mock tool rows.
      if (role === "planner" && body.planningId === "planner-previous") return route.fulfill({ json: { result: {
        planningId: body.planningId, role: "planner", content: "", startOffset: 0,
        nextOffset: 0, totalBytes: 0, complete: true, running: false,
      } } });
      const end = body.before ?? data.length;
      const start = body.tail ? boundaries[Math.max(0, boundaries.indexOf(end) - 1)] : body.offset;
      if (body.before !== undefined) olderReads++;
      return route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        planningId: body.planningId, role: "planner", running: true,
        content: data.subarray(start, end).toString(), startOffset: start, nextOffset: end, totalBytes: data.length,
        complete: end === data.length, status: "running" } } });
    });
    try {
      await page.goto(role === "node" ? `${ui.origin}/__history?case=latestScroll&layout=live-paged&view=node`
        : `${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
      if (role === "planner") {
        await page.waitForFunction(() => !!window.audit?.selectHistory);
        await page.evaluate(() => window.audit.selectHistory("planner"));
      }
      const history = page.locator(role === "node" ? "[data-execution-id]" : ".planning-activity");
      await page.waitForFunction(selector => document.querySelector(selector)?.getAttribute("aria-busy") === "false",
        role === "node" ? "[data-execution-id]" : ".planning-activity");
      await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".initial-query-scroll")).opacity) > 0.99);
      await page.waitForTimeout(300);
      assert.ok(olderReads <= 5, `opening a sparse tail drained ${olderReads} old pages`);
      const stoppedAt = olderReads;
      await page.waitForTimeout(400);
      assert.equal(olderReads, stoppedAt, "automatic loading must stop even with fewer than two viewports of rows");
      assert.equal(await history.locator('[data-transcript-id="long-running-tool"]').count(), 1, "a tail starting inside tool progress still renders the running tool");
      const scroller = page.locator(role === "node" ? ".initial-query-scroll" : "[data-shared-scroll]");
      await scroller.evaluate(element => {
        element.scrollTop = 0;
        element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
      });
      for (let i = 0; i < 50 && olderReads === stoppedAt; i++) await page.waitForTimeout(20);
      assert.ok(olderReads > stoppedAt, "another upward gesture can continue past the automatic byte budget");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

for (const role of ["node", "planner"]) {
  test(`${role}: giant output stays inside one normal tool card with a small display-bounded body`, { timeout: 30_000 }, async () => {
    const output = startTool("bounded-output-tool", "long-running-command") + endTool("bounded-output-tool", "PREVIEW_HEAD\n" + "x".repeat(400_000) + "HUGE_OUTPUT_TAIL");
    const total = Buffer.byteLength(output);
    const { context, page, errors } = await newPage(async route => {
      const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
      if (!["get_execution_output", "get_planning_output"].includes(command)) return route.fulfill({ json: { result: {} } });
      const start = body.tail ? 0 : body.offset;
      return route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        planningId: body.planningId, role: "planner", running: false, content: output.slice(start), startOffset: start,
        nextOffset: total, totalBytes: total, complete: true, status: "completed" } } });
    });
    try {
      await page.goto(`${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.selectHistory);
      if (role === "planner") await page.evaluate(() => { window.audit.setPlanningIds(["planner-latest"]); window.audit.selectHistory("planner"); });
      const card = page.locator('[data-transcript-id="bounded-output-tool"] .tool-call-card');
      await card.waitFor();
      assert.doesNotMatch(await card.locator(".tool-status").innerText(), /Truncated|已截断/,
        "a bounded display preview does not append the truncated label");
      assert.equal(await card.count(), 1, "keep the tool card, not just an ellipsis in place of it");
      await card.locator(".tool-call-header").click();
      await card.locator(".tool-result-code").waitFor();
      const rendered = await card.locator(".tool-result-code").innerText();
      assert.ok(Buffer.byteLength(rendered) <= 100 * 1024);
      assert.ok(rendered.startsWith("PREVIEW_HEAD"));
      assert.ok(rendered.endsWith("..."));
      assert.ok(!rendered.includes("HUGE_OUTPUT_TAIL"));
      assert.match(await card.locator(".tool-summary").innerText(), /long-running-command/);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

for (const role of ["node", "planner"]) {
  test(`${role}: an older page lands at the beginning of the loaded history`, { timeout: 30_000 }, async () => {
    // Older bytes are inserted above the reader, so the virtualizer has to
    // compensate the scroll position. That compensation belongs at the point the
    // reader scrolled to: extending the history below them must never move the
    // rows they are reading.
    const rows = [...Array.from({ length: 80 }, (_, i) => assistant(`BOUNDARY_OLDER_${i}`)),
      ...Array.from({ length: 4 }, (_, i) => assistant(`BOUNDARY_VISIBLE_${i}`))];
    const offsets = [0];
    for (const row of rows) offsets.push(offsets.at(-1) + Buffer.byteLength(row));
    // Start with more than two viewports so initial auto-fill has finished
    // before this test asks for a separate user-driven page.
    const data = Buffer.from(rows.join("")), tailStart = offsets[50], pageRows = 8;
    const pending = [];
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON();
      const command = new URL(route.request().url()).pathname.slice(5);
      if (command !== (role === "node" ? "get_execution_output" : "get_planning_output") ||
          (role === "planner" && body.planningId !== "planner-latest")) return route.fulfill({ json: { result: {} } });
      let start, end;
      if (body.before !== undefined) {
        end = body.before;
        start = offsets[Math.max(0, offsets.indexOf(end) - pageRows)];
        await new Promise(resolve => { pending.push(resolve); });
      } else if (body.tail) {
        start = tailStart; end = data.length;
      } else {
        start = Math.min(body.offset ?? 0, data.length); end = data.length;
      }
      try { await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        planningId: body.planningId, role: "planner", content: data.subarray(start, end).toString(), startOffset: start,
        nextOffset: end, totalBytes: data.length, complete: end === data.length, status: "running", running: true } } }); } catch {}
    });
    try {
      await page.goto(`${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.selectHistory);
      await page.evaluate(role => {
        if (role === "planner") window.audit.setPlanningIds(["planner-latest"]);
        window.audit.selectHistory(role);
      }, role);
      await page.waitForFunction(role => !!(role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning()), role);
      const scroller = page.locator("[data-shared-scroll]");
      const cache = () => page.evaluate(role => role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning(), role);
      const busySelector = role === "node" ? "[data-execution-id]" : ".planning-activity";
      await page.waitForFunction(selector => document.querySelector(selector)?.getAttribute("aria-busy") === "false", busySelector);
      await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".initial-query-scroll")).opacity) > 0.99);
      assert.equal(pending.length, 0, "the initial tail already fills the viewport");
      const filled = await cache();
      assert.ok(filled.startOffset > 0, "the fixture keeps older bytes for an on-demand page");
      // Put the reader inside the loaded history, one viewport below its start.
      await scroller.evaluate(element => { element.scrollTop = element.scrollHeight; });
      await page.waitForTimeout(60);
      const listStart = await scroller.evaluate(element => {
        const list = element.querySelector(".virtualized-transcript-container");
        return element.scrollTop + list.getBoundingClientRect().top - element.getBoundingClientRect().top;
      });
      await scroller.evaluate((element, top) => {
        element.scrollTop = top;
        element.dispatchEvent(new WheelEvent("wheel", { deltaY: -60, bubbles: true }));
      }, listStart + 200);
      for (let i = 0; i < 100 && !pending.length; i++) await page.waitForTimeout(10);
      assert.ok(pending.length, "scrolling inside the loaded history requests the next older page");
      // The page is ready while the reader is still below its insertion point.
      pending.shift()();
      await page.waitForTimeout(300);
      assert.equal((await cache()).startOffset, filled.startOffset,
        "a page fetched above the reader must not take part in the layout yet");
      // Reaching the beginning of the loaded history is where the page belongs.
      await scroller.evaluate(element => { element.scrollTop = 0; });
      await page.waitForFunction(({ role, before }) => {
        const current = role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning();
        return current && current.startOffset < before;
      }, { role, before: filled.startOffset }, { timeout: 5000 });
      assert.deepEqual(errors, []);
    } finally { pending.splice(0).forEach(release => release()); await context.close(); }
  });
}

test("planner: a prefetched page waits for its revision boundary even when the first rows are tools", { timeout: 30_000 }, async () => {
  const previous = Buffer.from(Array.from({ length: 5 }, (_, i) => assistant(`BOUNDARY_PREVIOUS_${i}`)).join(""));
  const prefix = Array.from({ length: 20 }, (_, i) => assistant(`BOUNDARY_MISSING_${i}`)).join("");
  const tail = Array.from({ length: 8 }, (_, i) => startTool(`boundary-tool-${i}`, `command ${i}`) + endTool(`boundary-tool-${i}`, "done")).join("") +
    Array.from({ length: 40 }, (_, i) => assistant(`BOUNDARY_TEXT_${i}`)).join("");
  const latest = Buffer.from(prefix + tail), split = Buffer.byteLength(prefix);
  let releaseOlder;
  const { context, page, errors } = await newPage(async route => {
    const body = route.request().postDataJSON();
    const command = new URL(route.request().url()).pathname.slice(5);
    if (command !== "get_planning_output") return route.fulfill({ json: { result: {} } });
    const bytes = body.planningId === "planner-latest" ? latest : previous;
    const end = body.before ?? bytes.length;
    const start = body.before !== undefined ? 0 : body.tail && bytes === latest ? split : body.offset;
    if (body.before !== undefined) await new Promise(resolve => { releaseOlder = resolve; });
    try { await route.fulfill({ json: { result: { planningId: body.planningId, role: "planner", running: false,
      content: bytes.subarray(start, end).toString(), startOffset: start, nextOffset: end,
      totalBytes: bytes.length, complete: end === bytes.length } } }); } catch {}
  });
  try {
    await page.goto(`${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.selectHistory);
    await page.evaluate(() => { window.audit.setRunning(false); window.audit.selectHistory("planner"); });
    await page.waitForFunction(() => window.audit.planningCacheKeys().includes("regression:planner-previous"));
    await page.waitForFunction(() => document.querySelector(".planning-activity")?.getAttribute("aria-busy") === "false");
    const scroller = page.locator("[data-shared-scroll]");
    await page.waitForFunction(() => (document.querySelector("[data-shared-scroll]")?.scrollTop ?? 0) > 0 &&
      document.querySelectorAll('[data-transcript-id="boundary-tool-0"]').length === 0);
    assert.equal(await page.locator('[data-transcript-id="boundary-tool-0"]').count(), 0,
      "the revision boundary must exist even when its first row is virtualized out");
    await scroller.evaluate(element => {
      const boundary = element.querySelector('[data-transcript-source-start="planner-latest"]');
      element.scrollTop += boundary.getBoundingClientRect().top - element.getBoundingClientRect().top + 100;
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -60, bubbles: true }));
    });
    await page.locator('[data-transcript-id="boundary-tool-0"]').waitFor({ state: "attached" });
    const boundaryDelta = await scroller.evaluate(element => element.querySelector('[data-transcript-source-start="planner-latest"]').getBoundingClientRect().top -
      element.querySelector('[data-transcript-id="boundary-tool-0"]').getBoundingClientRect().top);
    assert.ok(Math.abs(boundaryDelta) <= 2, `virtualized boundary differs from its first row by ${boundaryDelta}px`);
    for (let i = 0; i < 100 && !releaseOlder; i++) await page.waitForTimeout(20);
    assert.ok(releaseOlder, "scrolling near the revision starts a prefetch");
    const before = await page.evaluate(() => window.audit.cachedPlanning().startOffset);
    releaseOlder(); releaseOlder = undefined;
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.audit.cachedPlanning().startOffset), before,
      "a later text row is not the insertion boundary when tool rows precede it");
    await scroller.evaluate(element => {
      const firstTool = element.querySelector('[data-transcript-id="boundary-tool-0"]');
      element.scrollTop += firstTool.getBoundingClientRect().top - element.getBoundingClientRect().top - 1;
    });
    await page.waitForFunction(() => window.audit.cachedPlanning().startOffset === 0);
    assert.deepEqual(errors, []);
  } finally { releaseOlder?.(); await context.close(); }
});

test("a held prefetch does not keep initial history readiness busy", { timeout: 20_000 }, async () => {
  const { context, page, errors } = await newPage(route => route.fulfill({ json: { result: {} } }));
  try {
    await page.goto(`${ui.origin}/__history?case=heldHistory`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.querySelector("[data-held-ready]")?.dataset.heldReady === "true");
    assert.equal(await page.locator("[data-held-ready]").getAttribute("data-held-loads"), "0",
      "do not repeatedly request a page that is already held");
    await page.evaluate(() => window.audit.releaseHeldHistory());
    await page.waitForFunction(() => Number(document.querySelector("[data-held-loads]")?.dataset.heldLoads) > 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("planner: slow background revision preloading does not display a paging notice", { timeout: 30_000 }, async () => {
  const latest = Buffer.from(Array.from({ length: 60 }, (_, i) => assistant(`SILENT_LATEST_${i}`)).join(""));
  const previous = Buffer.from(assistant("SILENT_PREVIOUS"));
  let releasePrevious;
  const { context, page, errors } = await newPage(async route => {
    const body = route.request().postDataJSON();
    if (!route.request().url().endsWith("/get_planning_output")) return route.fulfill({ json: { result: {} } });
    const bytes = body.planningId === "planner-previous" ? previous : latest;
    if (body.planningId === "planner-previous") await new Promise(resolve => { releasePrevious = resolve; });
    const start = body.offset ?? 0;
    try { await route.fulfill({ json: { result: { planningId: body.planningId, role: "planner", running: false,
      content: bytes.subarray(start).toString(), startOffset: start, nextOffset: bytes.length,
      totalBytes: bytes.length, complete: true } } }); } catch {}
  });
  try {
    await page.goto(`${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.selectHistory);
    await page.evaluate(() => { window.audit.setRunning(false); window.audit.selectHistory("planner"); });
    await page.getByText("SILENT_LATEST_59", { exact: true }).waitFor();
    for (let i = 0; i < 100 && !releasePrevious; i++) await page.waitForTimeout(20);
    assert.ok(releasePrevious, "the preceding revision is being preloaded");
    await page.waitForTimeout(450);
    assert.equal(await page.locator(".transcript-history-status .spin").count(), 0,
      "background reads should not suggest that the reader must wait");
    await page.locator("[data-shared-scroll]").evaluate(element => {
      element.scrollTop = 0;
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
    });
    await page.locator(".transcript-history-status .spin").waitFor();
    releasePrevious(); releasePrevious = undefined;
    await page.waitForFunction(() => window.audit.planningCacheKeys().includes("regression:planner-previous"));
    assert.deepEqual(errors, []);
  } finally { releasePrevious?.(); await context.close(); }
});

test("planner: retry repeats a failed background preload that the reader requested", { timeout: 30_000 }, async () => {
  const latest = Buffer.from(Array.from({ length: 60 }, (_, i) => assistant(`PRELOAD_RETRY_LATEST_${i}`)).join(""));
  const previous = Buffer.from(assistant("PRELOAD_RETRY_PREVIOUS"));
  let releasePrevious, previousReads = 0;
  const { context, page, errors } = await newPage(async route => {
    const body = route.request().postDataJSON();
    if (!route.request().url().endsWith("/get_planning_output")) return route.fulfill({ json: { result: {} } });
    const isPrevious = body.planningId === "planner-previous", bytes = isPrevious ? previous : latest;
    if (isPrevious && ++previousReads === 1) await new Promise(resolve => { releasePrevious = resolve; });
    const start = body.offset ?? 0;
    const content = bytes.subarray(start).toString();
    try { await route.fulfill({ json: { result: { planningId: body.planningId, role: "planner", running: false,
      content: isPrevious && previousReads === 1 ? content.slice(1) : content, startOffset: start,
      nextOffset: bytes.length, totalBytes: bytes.length, complete: true } } }); } catch {}
  });
  try {
    await page.goto(`${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.selectHistory);
    await page.evaluate(() => { window.audit.setRunning(false); window.audit.selectHistory("planner"); });
    await page.getByText("PRELOAD_RETRY_LATEST_59", { exact: true }).waitFor();
    for (let i = 0; i < 100 && !releasePrevious; i++) await page.waitForTimeout(20);
    assert.ok(releasePrevious);
    await page.locator("[data-shared-scroll]").evaluate(element => {
      element.scrollTop = 0;
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
    });
    await page.locator(".transcript-history-status .spin").waitFor();
    releasePrevious(); releasePrevious = undefined;
    await page.getByRole("alert").waitFor();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    for (let i = 0; i < 100 && previousReads < 2; i++) await page.waitForTimeout(20);
    assert.equal(previousReads, 2, "retry must issue the failed older read without another scroll gesture");
    await page.waitForFunction(() => window.audit.planningCacheKeys().includes("regression:planner-previous"));
    assert.deepEqual(errors, []);
  } finally { releasePrevious?.(); await context.close(); }
});

for (const role of ["node", "planner"]) {
  test(`${role}: retry still recovers an initial output read failure`, { timeout: 20_000 }, async () => {
    const content = assistant(`RETRY_INITIAL_${role}`), total = Buffer.byteLength(content);
    let reads = 0;
    const { context, page, errors } = await newPage(route => {
      const body = route.request().postDataJSON();
      if (++reads === 1) return route.fulfill({ status: 500, json: { error: "temporary failure" } });
      return route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        planningId: body.planningId, role: "planner", content, startOffset: 0, nextOffset: total,
        totalBytes: total, complete: true, status: "completed", running: false } } });
    });
    try {
      await page.goto(`${ui.origin}/__history?case=${role === "node" ? `transcript&bytes=${total}` : "plannerTranscript"}`, { waitUntil: "domcontentloaded" });
      await page.getByRole("alert").waitFor();
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await page.getByText(`RETRY_INITIAL_${role}`, { exact: true }).waitFor();
      assert.ok(reads >= 2);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  test(`${role}: an invalid prefetched page is reported and can be retried without scrolling to it`, { timeout: 30_000 }, async () => {
    const prefix = Array.from({ length: 20 }, (_, i) => assistant(`RETRY_OLDER_${i}`)).join("");
    const tail = Array.from({ length: 60 }, (_, i) => assistant(`RETRY_TAIL_${i}`)).join("");
    const data = Buffer.from(prefix + tail), split = Buffer.byteLength(prefix);
    let olderReads = 0;
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON();
      const command = new URL(route.request().url()).pathname.slice(5);
      if (command !== (role === "node" ? "get_execution_output" : "get_planning_output")) return route.fulfill({ json: { result: {} } });
      const end = body.before ?? data.length;
      const start = body.before !== undefined ? 0 : body.tail ? split : body.offset;
      const content = data.subarray(start, end).toString();
      if (body.before !== undefined) olderReads++;
      await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        planningId: body.planningId, role: "planner", running: false, status: "completed",
        content: body.before !== undefined && olderReads === 1 ? content.slice(1) : content,
        startOffset: start, nextOffset: end, totalBytes: data.length, complete: end === data.length } } });
    });
    try {
      await page.goto(`${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.selectHistory);
      await page.evaluate(role => {
        window.audit.setRunning(false);
        if (role === "planner") { window.audit.setPlanningIds(["planner-latest"]); window.audit.selectHistory("planner"); }
      }, role);
      await page.waitForFunction(role => (role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning())?.startOffset > 0, role);
      await page.waitForFunction(selector => document.querySelector(selector)?.getAttribute("aria-busy") === "false",
        role === "node" ? "[data-execution-id]" : ".planning-activity");
      const scroller = page.locator("[data-shared-scroll]");
      await scroller.evaluate(element => {
        const transcript = element.querySelector(".virtualized-transcript-container");
        element.scrollTop += transcript.getBoundingClientRect().top - element.getBoundingClientRect().top + 150;
        element.dispatchEvent(new WheelEvent("wheel", { deltaY: -60, bubbles: true }));
      });
      for (let i = 0; i < 100 && !olderReads; i++) await page.waitForTimeout(20);
      assert.equal(olderReads, 1, "approaching the boundary starts the older read");
      await page.getByRole("alert").waitFor({ timeout: 4000 });
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      for (let i = 0; i < 100 && olderReads < 2; i++) await page.waitForTimeout(20);
      assert.equal(olderReads, 2, "retry repeats the failed page without requiring another gesture");
      await scroller.evaluate(element => {
        element.scrollTop = 0;
        element.dispatchEvent(new WheelEvent("wheel", { deltaY: -60, bubbles: true }));
      });
      await page.waitForFunction(role => (role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning())?.startOffset === 0, role);
      assert.ok(olderReads >= 2);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

for (const role of ["node", "planner"]) {
  test(`${role}: history COT and tools start folded and open from the loaded page`, { timeout: 30_000 }, async () => {
    const reasoning = "HISTORICAL_REASONING 中文🚀 ".repeat(300);
    const output = line({ type: "message_end", message: { role: "assistant", content: [
      { type: "thinking", thinking: reasoning }, { type: "text", text: "VISIBLE_FINAL_ANSWER" },
    ] } }) + startTool("lazy-tool", "read historical file") + endTool("lazy-tool", "HISTORICAL_TOOL_RESULT") +
      line({ type: "message_start", message: { role: "assistant", content: [] } }) +
      line({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "PENDING_HISTORY_REASONING" } }) +
      line({ type: "pi_n_process_exited", success: false });
    const requests = [];
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON(); requests.push(body);
      const start = body.offset ?? 0, bytes = Buffer.from(output);
      await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        planningId: body.planningId, role: "planner", content: bytes.subarray(start).toString(), startOffset: start,
        nextOffset: bytes.length, totalBytes: bytes.length, complete: true, status: "completed", running: false } } });
    });
    try {
      await page.goto(`${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.selectHistory);
      await page.evaluate(role => {
        window.audit.setRunning(false);
        if (role === "planner") { window.audit.setPlanningIds(["planner-latest"]); window.audit.selectHistory("planner"); }
      }, role);
      await page.getByText("VISIBLE_FINAL_ANSWER", { exact: true }).waitFor();
      assert.equal(await page.locator(".thinking-card.collapsed").count(), 2);
      assert.equal(await page.locator(".thinking-card-body, .tool-call-body").count(), 0, "folded cards must not mount their large bodies");
      assert.equal(await page.getByText("PENDING_HISTORY_REASONING", { exact: true }).count(), 0);
      // Planner terminal EOF is briefly revalidated for a racing final flush;
      // distinguish those background cursor checks from a card-triggered read.
      await page.waitForTimeout(role === "planner" ? 1200 : 100);
      const count = requests.length;
      await page.locator(".thinking-card").first().locator(".thinking-card-header").click();
      await page.locator(".thinking-card-body", { hasText: "HISTORICAL_REASONING" }).waitFor();
      assert.ok((await page.locator(".thinking-card-body").innerText()).includes(reasoning.trim()));
      await page.locator(".tool-call-header").click();
      await page.locator(".tool-result-code", { hasText: "HISTORICAL_TOOL_RESULT" }).waitFor();
      assert.equal(requests.length, count, "current JSONL pages already contain details: expansion is local, not another full-history request");
      assert.equal(await page.locator(".thinking-card.collapsed").count(), 1, "opening one card never auto-opens another historical COT");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("planner: opening a reviewed run preloads the preceding planning turn", { timeout: 30_000 }, async () => {
  const earlier = Array.from({ length: 5 }, (_, i) => assistant(`EARLIER_PLAN_${i}`)).join("");
  const review = Array.from({ length: 100 }, (_, i) => assistant(`LATEST_REVIEW_${i} 中文🚀`)).join("");
  const earlierBytes = Buffer.from(earlier), reviewBytes = Buffer.from(review);
  const requests = [];
  const { context, page, errors } = await newPage(async route => {
    const body = route.request().postDataJSON();
    const command = new URL(route.request().url()).pathname.slice(5);
    if (command !== "get_planning_output") return route.fulfill({ json: { result: {} } });
    requests.push(body);
    const latest = body.planningId === "planner-latest";
    const bytes = latest ? reviewBytes : earlierBytes;
    const start = body.tail ? 0 : body.offset;
    const end = Math.min(bytes.length, start + (body.limit ?? 512 * 1024));
    return route.fulfill({ json: { result: { planningId: body.planningId, role: "planner", content: bytes.subarray(start, end).toString(),
      startOffset: start, nextOffset: end, totalBytes: bytes.length, complete: end === bytes.length, running: false } } });
  });
  try {
    await page.goto(`${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.selectHistory);
    await page.evaluate(() => { window.audit.setPlanningIds(["planner-previous", "planner-latest"]); window.audit.selectHistory("planner"); });
    await page.getByText("LATEST_REVIEW_99 中文🚀", { exact: true }).waitFor();
    // The review itself fills the viewport, so the generic two-viewport fill
    // cannot discover the preceding revision. It must be seeded explicitly.
    await page.waitForFunction(() => window.audit.planningCacheKeys().includes("regression:planner-previous"));
    const scroller = page.locator("[data-shared-scroll]");
    await scroller.evaluate(element => { element.scrollTop = 0; });
    await page.waitForTimeout(200);
    assert.equal(await page.getByText("EARLIER_PLAN_0", { exact: true }).count(), 1,
      "the preceding planning turn stays available in scrollback");
    assert.ok(requests.some(body => body.planningId === "planner-previous"),
      "opening the reviewed conversation seeds the preceding revision");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";
import { registerConversationHistory, line, assistant, startTool, endTool } from "./fixtures/conversation-history-ui.mjs";

const { newPage, ui } = registerConversationHistory(import.meta.url);

test("transcript and parser hot updates preserve the mounted conversation", { timeout: 30_000 }, async () => {
  // The other history fixtures disable HMR. Exercise real Vite/React refresh
  // boundaries here without editing source files or touching a running backend.
  const hmrServer = await createServer({ cacheDir: "node_modules/.vite-transcript-hmr",
    server: { host: "127.0.0.1", port: 0, strictPort: false, open: false, watch: null },
    plugins: [{ name: "transcript-hmr-fixture", configureServer(vite) {
      vite.middlewares.use(async (req, res, next) => {
        if (!req.url.startsWith("/__hmr")) return next();
        res.setHeader("Content-Type", "text/html");
        res.end(await vite.transformIndexHtml(req.url, '<html><body><div id="root"></div><script type="module" src="/scripts/fixtures/frontend-audit.tsx"></script></body></html>'));
      });
    } }],
  });
  const { context, page, errors } = await newPage(route => route.fulfill({ json: { result: {} } }));
  const invalidations = [];
  page.on("console", message => { if (message.text().includes("Could not Fast Refresh")) invalidations.push(message.text()); });
  try {
    await hmrServer.listen();
    await page.goto(`http://127.0.0.1:${hmrServer.httpServer.address().port}/__hmr?case=cardPresentation&type=tool&source=node`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => !!window.audit?.showCards);
    await page.evaluate(() => window.audit.showCards(true));
    await page.locator(".tool-call-header").click();
    await page.locator(".tool-call-body").waitFor();
    await page.evaluate(async () => {
      window.hmrAudit = { updates: 0, reloads: 0 };
      const { createHotContext } = await import("/@vite/client");
      const hot = createHotContext("/__transcript_hmr_probe");
      hot.on("vite:afterUpdate", () => window.hmrAudit.updates++);
      hot.on("vite:beforeFullReload", () => window.hmrAudit.reloads++);
    });
    let expectedUpdates = 0;
    for (const url of ["/src/components/VirtualizedTranscript.tsx", "/src/services/transcriptParser.ts"]) {
      const module = await hmrServer.moduleGraph.getModuleByUrl(url);
      assert.ok(module, `${url} must be loaded in the browser`);
      await hmrServer.reloadModule(module);
      await page.waitForFunction(expected => window.hmrAudit?.updates >= expected, ++expectedUpdates);
      assert.equal(await page.evaluate(() => window.hmrAudit.reloads), 0, "refresh must not reload the page");
      await page.locator(".tool-call-body").waitFor();
      assert.equal(await page.locator('[data-transcript-id="presentation-tool"]').count(), 1);
    }
    assert.deepEqual(invalidations, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); await hmrServer.close(); }
});

for (const role of ["node", "planner"]) {
  test(`${role}: tail reads, automatic scrollback, split tools and bounded recent caches`, { timeout: 45_000 }, async () => {
    const prefix = Array.from({ length: 6 }, (_, index) => startTool(`older-${index}`, `older command ${index}`) + endTool(`older-${index}`, `OLDER_RESULT_${index}`)).join("") +
      line({ type: "opaque", text: "中文🚀".repeat(260_000) }) + startTool("cross-page-tool", "cross-page command");
    const tail = endTool("cross-page-tool", "CROSS_PAGE_RESULT") + Array.from({ length: 14 }, (_, index) => assistant(`Newest message ${index}`)).join("");
    let data = prefix + tail;
    const tailStart = Buffer.byteLength(prefix);
    let running = true;
    const requests = [];
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON();
      const command = new URL(route.request().url()).pathname.slice(5);
      requests.push({ command, ...body });
      if (command === "get_planning_output" && body.planningId === "planner-previous") {
        const content = startTool("previous-plan-tool", "previous revision") + endTool("previous-plan-tool", "PREVIOUS_REVISION_RESULT");
        return route.fulfill({ json: { result: { planningId: body.planningId, role: "planner", content, startOffset: 0,
          nextOffset: Buffer.byteLength(content), totalBytes: Buffer.byteLength(content), complete: true, running: false } } });
      }
      assert.ok(["get_execution_output", "get_planning_output"].includes(command));
      const bytes = Buffer.from(data), total = bytes.length;
      const end = body.before ?? total;
      let start = body.tail ? (body.before === undefined ? tailStart : Math.max(0, end - (body.limit ?? 256 * 1024))) : body.offset;
      while (start < end && (bytes[start] & 0xc0) === 0x80) start++;
      const content = bytes.subarray(start, end).toString();
      await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        planningId: body.planningId, role: "planner", content, startOffset: start, nextOffset: end, totalBytes: total,
        complete: end === total, status: running ? "running" : "failed", running } } });
    });
    try {
      await page.goto(`${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.selectHistory);
      if (role === "planner") {
        await page.evaluate(() => window.audit.selectHistory("planner"));
        // The initial Node reader can start before the fixture switches.
      }
      await page.locator('[data-transcript-id="cross-page-tool"] .tool-call-card').waitFor();
      await page.getByText("Newest message 13", { exact: true }).waitFor();
      const relevant = () => requests.filter(item => item.command === (role === "node" ? "get_execution_output" : "get_planning_output"));
      assert.ok(relevant().some(item => item.offset === 0 && item.tail), `${role} history starts with a bounded tail`);
      assert.ok(relevant().every(item => !item.full), "ordinary history must not request full output");
      assert.equal(await page.getByRole("button", { name: "Load earlier history", exact: true }).count(), 0);
      data += assistant("APPENDED_WITHOUT_RESTART 中文🚀");
      await page.getByText("APPENDED_WITHOUT_RESTART 中文🚀", { exact: true }).waitFor();
      assert.ok(relevant().some(item => !item.tail && item.offset === Buffer.byteLength(prefix + tail)), "live reads resume at the retained end cursor");
      const endBeforeScroll = Buffer.byteLength(data);
      const scroller = page.locator("[data-shared-scroll]");
      await scroller.evaluate(element => { element.scrollTop = 440; });
      await page.waitForTimeout(70);
      await scroller.evaluate(element => { element.scrollTop = 200; });
      await page.waitForFunction(() => [...document.querySelectorAll('.tool-summary')].some(element => element.textContent.includes("older command")));
      const cache = () => page.evaluate(role => role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning(), role);
      const loaded = await cache();
      assert.equal(loaded.offset, endBeforeScroll, "prepending must not rewind the live end cursor");
      assert.ok(loaded.text.includes("OLDER_RESULT_0"));
      assert.ok(relevant().filter(item => item.before !== undefined).length >= 3, "automatic history crosses multiple bounded UTF-8 pages and a split JSONL record");
      const crossed = page.locator('[data-transcript-id="cross-page-tool"]');
      assert.match(await crossed.innerText(), /cross-page command/);
      await crossed.locator(".tool-call-header").click();
      await crossed.locator(".tool-result-code").filter({ hasText: "CROSS_PAGE_RESULT" }).waitFor();
      data += assistant("APPEND_AFTER_SCROLLBACK");
      await page.waitForFunction(role => (role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning())?.text.includes("APPEND_AFTER_SCROLLBACK"), role);
      assert.ok((await cache()).text.includes("OLDER_RESULT_0"), "a late forward page must not replace prepended history");
      running = false;
      await page.evaluate(() => window.audit.setRunning(false));
      await page.waitForTimeout(350);
      for (let index = 0; index < 5; index++) {
        await page.evaluate(() => window.audit.selectHistory("away"));
        await page.waitForTimeout(20);
        const count = requests.length;
        await page.evaluate(role => window.audit.selectHistory(role), role);
        await page.getByText("APPEND_AFTER_SCROLLBACK", { exact: true }).waitFor();
        await page.waitForTimeout(80);
        assert.equal(requests.length, count, `${role} bounded windows survive navigation without rereading settled logs`);
      }
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

for (const running of [true, false]) {
  test(`Planner ${running ? "live" : "settling"} history recovers tools and thinking after a terminal read without a push`, { timeout: 20_000 }, async () => {
    let data = assistant("POLL_INITIAL");
    const reads = [];
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON();
      const command = new URL(route.request().url()).pathname.slice(5);
      if (command !== "get_planning_output") return route.fulfill({ json: { result: {} } });
      reads.push(body.offset);
      const bytes = Buffer.from(data), start = body.offset ?? 0;
      // A concurrently replaced summary can briefly be unreadable, so the page
      // reports terminal even though the displayed Planner is still running.
      return route.fulfill({ json: { result: { planningId: body.planningId, role: "planner",
        content: bytes.subarray(start).toString(), startOffset: start, nextOffset: bytes.length,
        totalBytes: bytes.length, complete: true, running: false } } });
    });
    try {
      await page.goto(`${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.selectHistory);
      await page.evaluate(running => { window.audit.setRunning(running); window.audit.setPlanningIds(["planner-latest"]); window.audit.selectHistory("planner"); }, running);
      await page.getByText("POLL_INITIAL", { exact: true }).waitFor();
      data += line({ type: "message_start", message: { role: "assistant", content: [] } }) +
        line({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "LATE_PLANNER_THINKING" } }) +
        startTool("late-planner-tool", "echo LATE_PLANNER_TOOL");
      await page.locator('[data-transcript-id="late-planner-tool"]').waitFor({ timeout: 4000 });
      await page.locator(".thinking-card").waitFor({ timeout: 4000 });
      assert.ok(reads.some(offset => offset === Buffer.byteLength(assistant("POLL_INITIAL"))), "resume at the retained cursor without re-entering");
      if (!running) {
        await page.waitForTimeout(1600);
        const count = reads.length;
        await page.waitForTimeout(1500);
        assert.equal(reads.length, count, "a stable terminal transcript must stop timer polling");
      }
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

for (const scenario of ["final-bytes-after-last-poll", "cached-view-does-not-rewind"]) {
  test(`Planner completion: ${scenario}`, { timeout: 30_000 }, async () => {
    let data = assistant("FIRST_VISIBLE"), running = true, holdForward = true;
    const held = [], requests = [];
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON();
      const command = new URL(route.request().url()).pathname.slice(5);
      requests.push({ command, ...body });
      const latest = body.planningId === "planner-latest";
      if (latest && body.offset > 0 && holdForward) await new Promise(resolve => held.push(resolve));
      const text = command === "get_execution_output" ? assistant("NODE_OUTPUT") : latest ? data : assistant("PREVIOUS_REVISION");
      const bytes = Buffer.from(text), start = body.offset ?? 0;
      try { await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        planningId: body.planningId, role: "planner", content: bytes.subarray(start).toString(), startOffset: start,
        nextOffset: bytes.length, totalBytes: bytes.length, complete: true, status: running ? "running" : "failed", running: latest && running } } }); } catch {}
    });
    try {
      await page.goto(`${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.selectHistory);
      await page.evaluate(() => window.audit.selectHistory("planner"));
      await page.waitForFunction(() => window.audit.cachedPlanning()?.text.includes("FIRST_VISIBLE"));
      if (scenario === "cached-view-does-not-rewind") {
        await page.evaluate(() => window.audit.selectHistory("away"));
        await page.waitForTimeout(30);
        await page.evaluate(() => window.audit.selectHistory("planner"));
        data += assistant("MID_STREAM_VISIBLE"); holdForward = false;
        held.splice(0).forEach(release => release());
        await page.getByText("MID_STREAM_VISIBLE", { exact: true }).waitFor();
      } else data += assistant("FINAL_DURABLE_REPLY").trimEnd();
      running = false; holdForward = false;
      await page.evaluate(() => window.audit.setRunning(false));
      held.splice(0).forEach(release => release());
      await page.waitForFunction(() => window.audit.cachedPlanning()?.complete);
      const expected = scenario === "cached-view-does-not-rewind" ? "MID_STREAM_VISIBLE" : "FINAL_DURABLE_REPLY";
      await page.getByText(expected, { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.audit.cachedPlanning().offset), Buffer.byteLength(data));
      assert.ok(requests.some(item => item.command === "get_planning_output" && item.offset > 0), "completion must revalidate the retained end cursor");
      assert.deepEqual(errors, []);
    } finally { held.splice(0).forEach(release => release()); await context.close(); }
  });
}

for (const role of ["node", "planner"]) {
  test(`${role}: returning to a terminal transcript reuses parsing and deletion fences its unmount cache`, { timeout: 30_000 }, async () => {
    const prefix = startTool("cache-probe", "Inspect cached parse"), split = Buffer.byteLength(prefix);
    let content = prefix + endTool("cache-probe", "CACHED_PARSE_DETAILS") + assistant("CACHED_PARSE_REPLY");
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON(), bytes = Buffer.from(content);
      const start = body.before !== undefined ? 0 : body.tail ? split : body.offset ?? 0;
      const end = body.before ?? bytes.length;
      await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        planningId: body.planningId, role: "planner", content: bytes.subarray(start, end).toString(), startOffset: start,
        nextOffset: end, totalBytes: bytes.length, complete: end === bytes.length, status: "completed", running: false } } });
    });
    await context.addInitScript(() => {
      const parse = JSON.parse;
      window.cacheProbeParses = 0;
      JSON.parse = function (text, ...args) {
        if (typeof text === "string" && text.startsWith('{"type":"tool_execution_start"') && text.includes('"cache-probe"')) window.cacheProbeParses++;
        return parse(text, ...args);
      };
    });
    try {
      await page.goto(`${ui.origin}/__history?case=historyRegression&heading=0`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.selectHistory);
      await page.evaluate(role => {
        window.audit.setRunning(false);
        window.audit.setPlanningIds(["planner-latest"]);
        window.audit.selectHistory(role);
      }, role);
      await page.getByText("CACHED_PARSE_REPLY", { exact: true }).waitFor();
      await page.waitForFunction(role => (role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning())?.complete === true, role);
      await page.locator(".tool-call-header").click();
      await page.getByText("CACHED_PARSE_DETAILS", { exact: true }).waitFor();
      await page.evaluate(() => window.audit.selectHistory("exit"));
      await page.evaluate(async () => {
        window.__parseCache = (await import("/src/services/transcriptParseCache.ts")).transcriptParseCache;
      });
      await page.waitForFunction(() => window.__parseCache.size > 0);
      const count = await page.evaluate(() => window.cacheProbeParses);
      assert.ok(count > 0, "the first mount actually decoded JSONL");
      await page.evaluate(role => window.audit.selectHistory(role), role);
      await page.getByText("CACHED_PARSE_REPLY", { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.cacheProbeParses), count, "returning reuses rows rather than decoding the same JSONL again");
      assert.equal(await page.locator(".tool-call-body").count(), 0, "cached parser rows do not restore another view's expansion state");
      content += assistant("AFTER_PARSE_CACHE_APPEND");
      await page.evaluate(() => window.audit.setRunning(true));
      await page.getByText("AFTER_PARSE_CACHE_APPEND", { exact: true }).waitFor();
      assert.equal(await page.getByText("CACHED_PARSE_REPLY", { exact: true }).count(), 1);
      assert.equal(await page.locator(".tool-call-header").count(), 1);
      assert.equal(await page.evaluate(() => window.cacheProbeParses), count, "forward parsing continues from the restored cursor");
      await page.evaluate(() => window.audit.setRunning(false));
      await page.waitForFunction(role => (role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning())?.complete === true, role);
      await page.evaluate(() => window.audit.deleteConversation());
      await page.evaluate(() => window.audit.selectHistory("exit"));
      await page.waitForTimeout(600); // Include the deferred, invalidated unmount write.
      assert.equal(await page.evaluate(async () => (await import("/src/services/transcriptParseCache.ts")).transcriptParseCache.size), 0,
        "an invalidated mounted parser must not repopulate the cache on unmount");
      await page.evaluate(role => window.audit.selectHistory(role), role);
      await page.getByText("CACHED_PARSE_REPLY", { exact: true }).waitFor();
      await page.waitForFunction(role => (role === "node" ? window.audit.cachedExecution() : window.audit.cachedPlanning())?.complete === true, role);
      assert.ok(await page.evaluate(() => window.cacheProbeParses) > count, "deleted caches force a fresh parse");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("returning to a live Planner reuses terminal revisions but freshly parses its active revision", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await newPage(async route => {
    const body = route.request().postDataJSON(), id = body.planningId || "worker";
    const content = startTool(`probe-${id}`, "Inspect revision") + endTool(`probe-${id}`, "done") + assistant(`REPLY_${id}`);
    const bytes = Buffer.from(content), start = body.offset ?? 0;
    await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
      planningId: body.planningId, role: "planner", content: bytes.subarray(start).toString(), startOffset: start,
      nextOffset: bytes.length, totalBytes: bytes.length, complete: true, status: "completed", running: id === "planner-latest" } } });
  });
  await context.addInitScript(() => {
    const parse = JSON.parse;
    window.revisionParses = {};
    JSON.parse = function (text, ...args) {
      if (typeof text === "string" && text.startsWith('{"type":"tool_execution_start"')) {
        for (const id of ["planner-previous", "planner-latest"]) if (text.includes(`probe-${id}`)) window.revisionParses[id] = (window.revisionParses[id] || 0) + 1;
      }
      return parse(text, ...args);
    };
  });
  try {
    await page.goto(`${ui.origin}/__history?case=historyRegression&heading=0`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.selectHistory);
    await page.evaluate(() => window.audit.selectHistory("planner"));
    await page.getByText("REPLY_planner-previous", { exact: true }).waitFor();
    await page.getByText("REPLY_planner-latest", { exact: true }).waitFor();
    const before = await page.evaluate(() => ({ ...window.revisionParses }));
    await page.evaluate(() => window.audit.selectHistory("exit"));
    const owner = await page.evaluate(async () => {
      window.__parseCache = (await import("/src/services/transcriptParseCache.ts")).transcriptParseCache;
      const { planningTranscript } = await import("/src/services/planningTranscript.ts");
      return planningTranscript("regression", ["planner-previous", "planner-latest"]).key + ":planning";
    });
    // The initial Node may also finish loading before navigation. Check both
    // revisions under the same mounted transcript key, not a Run-only alias.
    await page.waitForFunction(owner => window.__parseCache
      .get(JSON.stringify([owner, "planner-previous"]))?.state.source === "planner-previous", owner);
    assert.equal(await page.evaluate(owner => window.__parseCache
      .has(JSON.stringify([owner, "planner-latest"])), owner), false, "the live revision is not shared");
    await page.evaluate(() => window.audit.selectHistory("planner"));
    await page.getByText("REPLY_planner-latest", { exact: true }).waitFor();
    const after = await page.evaluate(() => window.revisionParses);
    assert.equal(after["planner-previous"], before["planner-previous"]);
    assert.ok(after["planner-latest"] > before["planner-latest"], "a live segment stays reader-owned rather than entering the shared parse cache");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("bounded Node and Planner windows survive navigation; exit cancels readers and deletion clears caches", { timeout: 30_000 }, async () => {
  const requests = [];
  let releasePending;
  const { context, page, errors } = await newPage(async route => {
    const body = route.request().postDataJSON(); requests.push(body);
    if (body.planningId === "planner-pending") await new Promise(resolve => { releasePending = resolve; });
    const text = assistant(body.executionId ? "NODE_CACHE" : `PLANNER_CACHE_${body.planningId}`);
    const bytes = Buffer.from(text), start = body.offset ?? 0;
    try { await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
      planningId: body.planningId, role: "planner", content: bytes.subarray(start).toString(), startOffset: start,
      nextOffset: bytes.length, totalBytes: bytes.length, complete: true, status: "completed", running: false } } }); } catch {}
  });
  try {
    await page.goto(`${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.selectHistory);
    await page.evaluate(() => { window.audit.setRunning(false); window.audit.selectHistory("planner"); });
    await page.waitForFunction(() => window.audit.cachedPlanning()?.complete && window.audit.planningCacheKeys().length === 2);
    const keys = await page.evaluate(() => window.audit.planningCacheKeys());
    const latestReads = () => requests.filter(item => item.planningId === "planner-latest").length;
    const count = latestReads();
    await page.evaluate(() => window.audit.selectHistory("node"));
    await page.waitForFunction(() => !!window.audit.cachedExecution());
    assert.deepEqual(await page.evaluate(() => window.audit.planningCacheKeys()), keys);
    await page.evaluate(() => window.audit.selectHistory("planner"));
    assert.ok(await page.evaluate(() => !!window.audit.cachedExecution()), "recent Node windows remain in the bounded LRU");
    await page.getByText("PLANNER_CACHE_planner-latest", { exact: true }).waitFor();
    assert.equal(latestReads(), count, "Node-to-Planner must not discard Planner RAM");
    await page.evaluate(() => window.audit.setPlanningIds(["planner-previous", "planner-latest", "planner-next"]));
    await page.getByText("PLANNER_CACHE_planner-next", { exact: true }).waitFor();
    assert.equal(latestReads(), count, "adding a revision reuses existing revisions instead of rereading them");
    await page.evaluate(() => window.audit.setPlanningIds(["planner-previous", "planner-latest", "planner-next", "planner-pending"]));
    for (let i = 0; i < 50 && !releasePending; i++) await page.waitForTimeout(20);
    assert.ok(releasePending);
    await page.evaluate(() => window.audit.selectHistory("exit"));
    const retained = await page.evaluate(() => window.audit.planningCacheKeys());
    releasePending(); await page.waitForTimeout(100);
    assert.deepEqual(await page.evaluate(() => window.audit.planningCacheKeys()), retained,
      "a cancelled reader cannot add a late revision after exit");
    await page.evaluate(() => window.audit.deleteConversation());
    assert.deepEqual(await page.evaluate(() => window.audit.planningCacheKeys()), []);
    assert.equal(await page.evaluate(() => !!window.audit.cachedExecution()), false);
    assert.deepEqual(errors, []);
  } finally { releasePending?.(); await context.close(); }
});

for (const role of ["node", "planner"]) {
  test(`${role}: an empty short tail automatically reads older bytes without a button`, { timeout: 30_000 }, async () => {
    const prefix = assistant("AUTOMATIC_SHORT_HISTORY"), fragment = "split-record-fragment\n";
    const text = prefix + fragment, total = Buffer.byteLength(text);
    const requests = [];
    const { context, page, errors } = await newPage(async route => {
      const body = route.request().postDataJSON(); requests.push(body);
      const start = body.before === undefined ? Buffer.byteLength(prefix) : 0;
      const end = body.before ?? total;
      await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        planningId: body.planningId, role: "planner", content: Buffer.from(text).subarray(start, end).toString(),
        startOffset: start, nextOffset: end, totalBytes: total, complete: end === total, status: "completed", running: false } } });
    });
    try {
      await page.goto(`${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.selectHistory);
      if (role === "planner") await page.evaluate(() => { window.audit.setPlanningIds(["planner-latest"]); window.audit.selectHistory("planner"); });
      await page.getByText("AUTOMATIC_SHORT_HISTORY", { exact: true }).waitFor();
      assert.ok(requests.some(item => item.before !== undefined), "short/empty windows must not wait for an impossible scroll");
      assert.equal(await page.getByRole("button", { name: "Load earlier history", exact: true }).count(), 0);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

for (const role of ["node", "planner"]) {
  test(`${role}: a transient output failure resumes at the same byte cursor without a new push`, async () => {
    const prefix = assistant("FIRST 中文🚀"), suffix = assistant("AUTOMATIC_RESUME");
    const offsets = [];
    const { page, context, errors } = await newPage(async route => {
      const body = route.request().postDataJSON();
      const active = role === "node" ? !!body.executionId : body.planningId === "planner-latest";
      if (active) offsets.push(body.offset);
      if (active && offsets.length === 2) return route.fulfill({ status: 503, json: { error: "Temporary outage" } });
      const data = active ? prefix + (offsets.length >= 3 ? suffix : "") : "";
      const content = Buffer.from(data).subarray(body.offset).toString();
      const totalBytes = Buffer.byteLength(data);
      return route.fulfill({ json: { result: { ...body, content, startOffset: body.offset,
        nextOffset: totalBytes, totalBytes, complete: true, status: "running", running: true } } });
    });
    try {
      await page.goto(`${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.selectHistory);
      if (role === "planner") await page.evaluate(() => window.audit.selectHistory("planner"));
      await page.getByText("AUTOMATIC_RESUME", { exact: true }).waitFor({ timeout: 4000 });
      assert.deepEqual(offsets.slice(0, 3), [0, Buffer.byteLength(prefix), Buffer.byteLength(prefix)]);
      assert.equal(await page.getByText("FIRST 中文🚀", { exact: true }).count(), 1);
      assert.equal(await page.getByRole("alert").count(), 0);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  for (const returning of ["tab", "conversation"]) {
    test(`${role}: returning to a ${returning} shows completed backlog immediately and keeps new replies paced`, async () => {
      const delta = text => line({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
      const tail = "文".repeat(720) + "完成。";
      let data = delta("开头。");
      const { page, context, errors } = await newPage(async route => {
        const body = route.request().postDataJSON();
        const active = role === "node" ? !!body.executionId : body.planningId === "planner-latest";
        const bytes = Buffer.from(active ? data : "");
        return route.fulfill({ json: { result: { ...body, content: bytes.subarray(body.offset).toString(),
          startOffset: body.offset, nextOffset: bytes.length, totalBytes: bytes.length, complete: true,
          status: "running", running: true } } });
      });
      try {
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await page.goto(`${ui.origin}/__history?case=historyRegression`, { waitUntil: "domcontentloaded" });
        await page.waitForFunction(() => !!window.audit?.selectHistory);
        if (role === "planner") await page.evaluate(() => window.audit.selectHistory("planner"));
        await page.getByText("开头。", { exact: true }).waitFor();
        const away = value => page.evaluate(({ value, role, returning }) => {
          if (returning === "conversation") return window.audit.selectHistory(value ? "exit" : role);
          Object.defineProperty(document, "hidden", { configurable: true, value });
          document.dispatchEvent(new Event("visibilitychange"));
        }, { value, role, returning });
        await away(true);
        if (returning === "conversation") await page.getByText("开头。", { exact: true }).waitFor({ state: "detached" });
        data += delta(tail) + assistant("开头。" + tail);
        await away(false);
        await page.getByText("开头。" + tail, { exact: true }).waitFor({ timeout: 1200 });
        data += delta("新回复。" + "新".repeat(720) + "前台结束。");
        await page.getByText(/新回复/).first().waitFor();
        assert.equal(await page.getByText(/前台结束/).count(), 0);
        assert.deepEqual(errors, []);
      } finally { await context.close(); }
    });
  }
}

test("Planner recovery replaces stalled live rows with the running log and continues from its cursor", async () => {
  let data = assistant("FIRST_SAVED_ROW");
  const offsets = [];
  const { context, page, errors } = await newPage(async route => {
    const body = route.request().postDataJSON();
    if (!route.request().url().endsWith("/get_planning_output")) return route.fulfill({ json: { result: {} } });
    assert.equal(body.planningId, "route-plan");
    offsets.push(body.offset);
    const bytes = Buffer.from(data);
    return route.fulfill({ json: { result: { ...body, content: bytes.subarray(body.offset).toString(),
      startOffset: body.offset, nextOffset: bytes.length, totalBytes: bytes.length, complete: true, running: true } } });
  });
  try {
    await page.goto(`${ui.origin}/__history?case=plannerRoute`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.recoverPlanner);
    await page.evaluate(() => {
      window.audit.setRoute("graph");
      window.audit.setPlannerRows([{ id: "partial", role: "assistant", type: "text", content: "STALE_ROW" }]);
    });
    await page.getByText("STALE_ROW", { exact: true }).waitFor();
    await page.evaluate(() => window.audit.recoverPlanner("route-plan"));
    await page.getByText("FIRST_SAVED_ROW", { exact: true }).waitFor();
    assert.equal(await page.getByText("STALE_ROW", { exact: true }).count(), 0);
    const offset = Buffer.byteLength(data);
    data += assistant("STILL_WORKING");
    await page.getByText("STILL_WORKING", { exact: true }).waitFor();
    assert.ok(offsets.includes(offset));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

import { fixtureFileChanges } from "./fixtures/current-api.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { expect } from "@playwright/test";
import { registerWorkspaceChanges } from "./fixtures/workspace-changes-ui.mjs";

const { fixture, ui } = registerWorkspaceChanges(import.meta.url);

test("collapse cards preference is shared across conversations and persists across reloads", { timeout: 30_000 }, async () => {
  const { page, context, errors } = await fixture("planner&cards=1&settled=1");
  try {
    const collapseTrigger = page.getByTestId("collapse-cards-trigger");
    await collapseTrigger.click();
    await expect(collapseTrigger).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("activity-summary-trigger")).toHaveCount(2);

    // Switching to another conversation inherits the collapsed preference immediately.
    await page.evaluate(() => window.changesAudit.select("worker"));
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();
    await expect(collapseTrigger).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("tool-call-card")).toHaveCount(0);

    // Reloading another conversation mode (serial) still remembers the preference.
    await page.goto(`${ui.origin}/__changes?mode=serial&cards=1&settled=1`, { waitUntil: "networkidle" });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();
    await expect(collapseTrigger).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("activity-summary-trigger")).toHaveCount(2);

    // Expanding in one conversation applies back across all conversations.
    await collapseTrigger.click();
    await expect(collapseTrigger).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByTestId("tool-call-card")).toHaveCount(4);
    await page.goto(`${ui.origin}/__changes?mode=planner&cards=1&settled=1`, { waitUntil: "networkidle" });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();
    await expect(collapseTrigger).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByTestId("tool-call-card")).toHaveCount(4);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("switching conversations follows live reduced motion changes without remounting the workbench", { timeout: 30_000 }, async () => {
  const { page, context, errors } = await fixture("planner&cards=1&settled=1");
  try {
    const workbench = await page.locator(".workbench").elementHandle();
    const duration = () => page.locator(".initial-query-scroll.conversation-ready")
      .evaluate(el => parseFloat(getComputedStyle(el).transitionDuration));
    assert.equal(await duration(), 0);
    for (const [preference, target, seconds] of [["no-preference", "worker", 0.3], ["reduce", "", 0]]) {
      await page.emulateMedia({ reducedMotion: preference });
      await expect.poll(duration).toBe(seconds);
      await page.evaluate(id => window.changesAudit.select(id), target);
      await expect(page.getByTestId("tool-call-card")).toHaveCount(target ? 0 : 4);
      assert.equal(await duration(), seconds);
      assert.ok(await workbench.evaluate(el => el.isConnected));
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("collapse and expand cards animate height progressively when motion is enabled", { timeout: 30_000 }, async () => {
  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 850 }, locale: "en-US", reducedMotion: "no-preference" });
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  const errors = [];
  let page;
  await context.route("**/api/*", async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    if (command === "get_execution_output") {
      const body = route.request().postDataJSON();
      const current = await page.evaluate(() => ({ outputText: window.changesAudit.outputText, running: window.changesAudit.running }));
      const bytes = Buffer.from(current.outputText);
      const startOffset = body.tail ? 0 : Math.min(body.offset ?? 0, bytes.length);
      await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        content: bytes.subarray(startOffset).toString(), startOffset, nextOffset: bytes.length,
        totalBytes: bytes.length, complete: true, status: current.running ? "running" : "completed" } } });
      return;
    }
    if (command === "get_file_changes") {
      const body = route.request().postDataJSON();
      const summary = await page.evaluate(() => window.changesAudit.summary);
      await route.fulfill({ json: { result: fixtureFileChanges(body, summary) } });
      return;
    }
    const defaults = { list_files: { files: [] }, list_skills: { skills: [] }, get_merger_prompt: { prompt: "Resolve the conflict." } };
    await route.fulfill({ json: { result: defaults[command] ?? {} } });
  });
  page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(`${ui.origin}/__changes?mode=serial&cards=1&settled=1`, { waitUntil: "networkidle" });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();
    const collapseTrigger = page.getByTestId("collapse-cards-trigger");
    await expect(page.getByTestId("tool-call-card")).toHaveCount(4);

    // Sample the second summary row (3 tool cards + thinking) while collapsing.
    const collapseHeights = [];
    const sampleCollapse = (async () => {
      for (let i = 0; i < 10; i++) {
        collapseHeights.push(await page.evaluate(() => {
          const rows = document.querySelectorAll('[data-testid="activity-summary-row"]');
          return rows[1] ? Math.round(rows[1].getBoundingClientRect().height) : -1;
        }));
        await page.waitForTimeout(30);
      }
    })();
    await collapseTrigger.click();
    await sampleCollapse;
    await expect(page.getByTestId("tool-call-card")).toHaveCount(0);
    const settledCollapsedHeight = await page.evaluate(() =>
      Math.round(document.querySelectorAll('[data-testid="activity-summary-row"]')[1].getBoundingClientRect().height));
    assert.ok(
      collapseHeights.some(h => h > settledCollapsedHeight + 20),
      `collapsing must animate progressively down toward ${settledCollapsedHeight}px: ${JSON.stringify(collapseHeights)}`,
    );

    // Sample while expanding back to individual cards.
    const expandHeights = [];
    const sampleExpand = (async () => {
      for (let i = 0; i < 10; i++) {
        expandHeights.push(await page.evaluate(() => {
          const rows = document.querySelectorAll('[data-testid="activity-summary-row"]');
          return rows[1] ? Math.round(rows[1].getBoundingClientRect().height) : -1;
        }));
        await page.waitForTimeout(30);
      }
    })();
    await collapseTrigger.click();
    await sampleExpand;
    await expect(page.getByTestId("activity-summary-row")).toHaveCount(0);
    await expect(page.getByTestId("tool-call-card")).toHaveCount(4);
    assert.ok(
      expandHeights.some(h => h > settledCollapsedHeight + 20),
      `expanding must animate progressively upward before handing off: ${JSON.stringify(expandHeights)}`,
    );
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("scrolling up with collapsed cards preserves anchored summary rows across older page prepends", { timeout: 30_000 }, async () => {
  const padding = "x".repeat(1600);
  const fullLog = Array.from({ length: 40 }, (_, index) => [
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: `Step ${index} reasoning ${padding}` },
          { type: "toolCall", id: `call-${index}-a`, name: "read", arguments: { path: `src/file-${index}.ts` } },
          { type: "toolCall", id: `call-${index}-b`, name: "bash", arguments: { command: `echo step-${index}` } },
        ],
      },
    }),
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: `call-${index}-a`,
      toolName: "read",
      result: { content: [{ type: "text", text: `content ${index} ${padding}` }] },
      isError: false,
    }),
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: `call-${index}-b`,
      toolName: "bash",
      result: { content: [{ type: "text", text: `ok ${index}` }] },
      isError: false,
    }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: `Milestone output ${index}: completed step ${index}.` }],
      },
    }),
  ].join("\n")).join("\n") + "\n";
  const logBytes = Buffer.from(fullLog);
  let olderReads = 0;

  const { page, context, errors } = await fixture(
    `node&settled=1&bytes=${logBytes.length}`,
    { width: 1280, height: 700 },
    undefined,
    async (body) => {
      const limit = Math.min(body.limit ?? 24_000, 24_000);
      if (body.tail) {
        const end = Math.min(body.before ?? logBytes.length, logBytes.length);
        const start = Math.max(0, end - limit);
        if (body.before !== undefined) olderReads += 1;
        return {
          runId: body.runId, executionId: body.executionId,
          content: logBytes.subarray(start, end).toString(),
          startOffset: start, nextOffset: end, totalBytes: logBytes.length,
          complete: true, status: "completed",
        };
      }
      const start = Math.min(body.offset ?? 0, logBytes.length);
      return {
        runId: body.runId, executionId: body.executionId,
        content: logBytes.subarray(start).toString(),
        startOffset: start, nextOffset: logBytes.length, totalBytes: logBytes.length,
        complete: true, status: "completed",
      };
    },
  );
  try {
    const collapseTrigger = page.getByTestId("collapse-cards-trigger");
    await collapseTrigger.click();
    await expect(collapseTrigger).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("activity-summary-row").first()).toBeVisible();

    // Scroll upward repeatedly to page older history while cards stay collapsed.
    const scroller = page.locator(".initial-query-scroll");
    for (let step = 0; step < 12; step++) {
      await scroller.evaluate(el => {
        el.dispatchEvent(new WheelEvent("wheel", { deltaY: -360, bubbles: true }));
        el.scrollTop = Math.max(0, el.scrollTop - 360);
      });
      await page.waitForTimeout(100);
    }
    await expect.poll(() => olderReads).toBeGreaterThan(0);
    await expect(page.getByText("Milestone output 0: completed step 0.")).toBeVisible();
    await expect(page.getByTestId("tool-call-card")).toHaveCount(0);
    // Reset persisted preference for subsequent tests.
    await collapseTrigger.click();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("scrolling up through a tall virtualized collapsed conversation has zero frame-to-frame flicker", { timeout: 30_000 }, async () => {
  const tallAnswer = Array.from({ length: 8 }, (_, line) =>
    `Paragraph ${line}: Detailed explanation of changes, verification results, and follow-up architecture notes across multiple lines of prose.`
  ).join("\n\n");
  const fullLog = Array.from({ length: 50 }, (_, index) => [
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: `Step ${index} thinking` },
          { type: "toolCall", id: `vcall-${index}`, name: "bash", arguments: { command: `echo step-${index}` } },
        ],
      },
    }),
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: `vcall-${index}`,
      toolName: "bash",
      result: { content: [{ type: "text", text: `ok ${index}` }] },
      isError: false,
    }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: `### Turn ${index}\n\n${tallAnswer}` }],
      },
    }),
  ].join("\n")).join("\n") + "\n";
  const logBytes = Buffer.from(fullLog);

  const { page, context, errors } = await fixture(
    `node&settled=1&bytes=${logBytes.length}`,
    { width: 1280, height: 700 },
    undefined,
    async (body) => ({
      runId: body.runId, executionId: body.executionId,
      content: fullLog,
      startOffset: 0, nextOffset: logBytes.length, totalBytes: logBytes.length,
      complete: true, status: "completed",
    }),
  );
  try {
    const collapseTrigger = page.getByTestId("collapse-cards-trigger");
    await collapseTrigger.click();
    await expect(collapseTrigger).toHaveAttribute("aria-pressed", "true");
    await page.waitForTimeout(150);

    const scroller = page.locator(".initial-query-scroll");
    await scroller.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.waitForTimeout(200);

    // Scroll upward in steps (simulating momentum scroll without wheel on each frame)
    // and assert that mounting unmeasured tall Markdown rows above the viewport
    // never shifts visible rows on any animation frame.
    const maxFlicker = await scroller.evaluate(async (el) => {
      let worstShift = 0;
      for (let step = 0; step < 25; step++) {
        if (el.scrollTop <= 200) break;
        const bounds = el.getBoundingClientRect();
        const visibleRow = [...el.querySelectorAll("[data-transcript-id]")].find(row => {
          const rect = row.getBoundingClientRect();
          return rect.top >= bounds.top + 40 && rect.top < bounds.bottom - 40;
        });
        if (!visibleRow) break;
        const anchorId = visibleRow.dataset.transcriptId;
        const beforeTop = visibleRow.getBoundingClientRect().top;
        const delta = Math.min(260, el.scrollTop);
        el.scrollTop -= delta;
        const expectedTop = beforeTop + delta;
        // Sample 4 consecutive animation frames to catch any 1-frame jump/snap-back flicker.
        for (let frame = 0; frame < 4; frame++) {
          await new Promise(resolve => requestAnimationFrame(resolve));
          const current = el.querySelector(`[data-transcript-id="${anchorId}"]`);
          if (current) {
            const shift = Math.abs(current.getBoundingClientRect().top - expectedTop);
            if (shift > worstShift) worstShift = shift;
          }
        }
      }
      return Math.round(worstShift);
    });
    assert.ok(maxFlicker <= 4, `visible row flickered by ${maxFlicker}px while scrolling up with collapsed cards`);
    await collapseTrigger.click();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("collapsing and expanding cards in a tall virtualized conversation has zero vertical or horizontal jitter", { timeout: 30_000 }, async () => {
  const tallAnswer = "Paragraph 1: Detailed explanation.\n\nParagraph 2: More context.\n\nParagraph 3: Summary.";
  const fullLog = Array.from({ length: 30 }, (_, index) => [
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: `Step ${index} thinking` },
          {
            type: "toolCall",
            id: `jcall-${index}`,
            name: "bash",
            arguments: {
              command: `git log --stat --oneline --decorate --graph --all -- src/components/views/GraphWorkbench.tsx src/components/VirtualizedList.tsx ${index}`,
            },
          },
        ],
      },
    }),
    JSON.stringify({ type: "tool_execution_end", toolCallId: `jcall-${index}`, toolName: "bash", isError: false }),
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: `### Step ${index}\n\n${tallAnswer}` }] },
    }),
  ].join("\n")).join("\n") + "\n";
  const logBytes = Buffer.from(fullLog);

  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 760 }, locale: "en-US", reducedMotion: "no-preference" });
  await context.addInitScript(() => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_collapse_cards_v1", "1");
  });
  const errors = [];
  let page;
  await context.route("**/api/*", async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    if (command === "get_execution_output") {
      await route.fulfill({ json: { result: {
        runId: body.runId, executionId: body.executionId,
        content: fullLog, startOffset: 0, nextOffset: logBytes.length, totalBytes: logBytes.length,
        complete: true, status: "completed", projection: body.projection,
      } } });
      return;
    }
    if (command === "get_file_changes") {
      const summary = await page.evaluate(() => window.changesAudit.summary);
      await route.fulfill({ json: { result: fixtureFileChanges(body, summary) } });
      return;
    }
    await route.fulfill({ json: { result: {} } });
  });
  page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.clock.install();
    await page.addInitScript(() => {
      // Sample at 250 Hz so brief reversals between ordinary 60 Hz frames are reproducible.
      window.requestAnimationFrame = callback => setTimeout(() => callback(performance.now()), 4);
      window.cancelAnimationFrame = id => clearTimeout(id);
    });
    await page.goto(`${ui.origin}/__changes?mode=node&settled=1&bytes=${logBytes.length}`, { waitUntil: "domcontentloaded" });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();
    await expect(page.getByRole("heading", { name: "Step 29", exact: true })).toBeInViewport();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));
    const toggle = page.getByTestId("collapse-cards-trigger");

    const sampleMotion = async () => {
      await toggle.evaluate(button => {
        window.__motionSamples = [];
        const start = performance.now();
        function tick() {
          const textRows = button.closest(".initial-query-scroll").querySelectorAll('[data-transcript-id^="text_"]');
          const lastText = textRows[textRows.length - 1];
          const prevText = textRows[textRows.length - 2];
          const trigger = document.querySelector('[data-testid="activity-summary-trigger"]');
          const trigRect = trigger?.getBoundingClientRect();
          const rowRect = trigger?.closest('[data-testid="activity-summary-row"]')?.getBoundingClientRect();
          const footerRect = button.getBoundingClientRect();
          window.__motionSamples.push({
            lastB: lastText?.getBoundingClientRect().bottom ?? null,
            prevB: prevText?.getBoundingClientRect().bottom ?? null,
            trigW: trigRect ? Math.round(trigRect.width) : null,
            overflowX: trigRect && rowRect ? Math.round(trigRect.right - rowRect.right) : 0,
            footerTop: footerRect.top,
          });
          if (performance.now() - start < 400) requestAnimationFrame(tick);
        }
        tick();
        button.click();
      });
      await page.clock.runFor(450);
      return page.evaluate(() => window.__motionSamples);
    };

    // Expand cards: bottom button and text stay locked with zero subpixel jitter, previous text moves strictly upward, no horizontal overflow.
    const expandSamples = await sampleMotion();
    const expandFooterTops = expandSamples.map(s => s.footerTop).filter(v => v !== null);
    assert.ok(Math.max(...expandFooterTops) === Math.min(...expandFooterTops),
      `expand footer button jittered vertically: ${JSON.stringify(expandFooterTops)}`);
    assert.ok(expandSamples.every(s => s.lastB !== null && s.prevB !== null), "bottom text disappeared during expansion");
    const expandLastBs = expandSamples.map(s => s.lastB);
    assert.ok(Math.max(...expandLastBs) === Math.min(...expandLastBs), `expand lastBottom jittered: ${JSON.stringify(expandLastBs)}`);
    const expandPrevBs = expandSamples.map(s => s.prevB);
    assert.ok(expandPrevBs[0] - expandPrevBs.at(-1) > 20, "expansion should move the preceding reply upward");
    for (let i = 1; i < expandPrevBs.length; i++) {
      assert.ok(expandPrevBs[i] <= expandPrevBs[i - 1], `expand prevText jumped down: ${JSON.stringify(expandPrevBs)}`);
    }
    assert.ok(expandSamples.every(s => s.overflowX <= 1), `expand summary bar overflowed horizontally: ${JSON.stringify(expandSamples)}`);

    // Collapse cards: bottom button and text stay locked with zero subpixel jitter, previous text moves strictly downward, summary bar width stays constant.
    const collapseSamples = await sampleMotion();
    const collapseFooterTops = collapseSamples.map(s => s.footerTop).filter(v => v !== null);
    assert.ok(Math.max(...collapseFooterTops) === Math.min(...collapseFooterTops),
      `collapse footer button jittered vertically: ${JSON.stringify(collapseFooterTops)}`);
    assert.ok(collapseSamples.every(s => s.lastB !== null && s.prevB !== null), "bottom text disappeared during collapse");
    const collapseLastBs = collapseSamples.map(s => s.lastB);
    assert.ok(Math.max(...collapseLastBs) === Math.min(...collapseLastBs), `collapse lastBottom jittered: ${JSON.stringify(collapseLastBs)}`);
    const collapsePrevBs = collapseSamples.map(s => s.prevB);
    assert.ok(collapsePrevBs.at(-1) - collapsePrevBs[0] > 20, "collapse should move the preceding reply downward");
    for (let i = 1; i < collapsePrevBs.length; i++) {
      assert.ok(collapsePrevBs[i] >= collapsePrevBs[i - 1], `collapse prevText jumped up: ${JSON.stringify(collapsePrevBs)}`);
    }
    const collapseTrigWs = collapseSamples.map(s => s.trigW).filter(v => v !== null);
    assert.ok(collapseTrigWs.length > 0 && Math.max(...collapseTrigWs) - Math.min(...collapseTrigWs) <= 2,
      `summary bar width flickered horizontally: ${JSON.stringify(collapseTrigWs)}`);
    assert.ok(collapseSamples.every(s => s.overflowX <= 1), `collapse summary bar overflowed horizontally: ${JSON.stringify(collapseSamples)}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("fast upward scrolling and older-page prepends in expanded mode have zero blank frames or snap-back flicker", { timeout: 30_000 }, async () => {
  const tallAnswer = Array.from({ length: 6 }, (_, i) => `Paragraph ${i + 1}: Detailed technical explanation with enough lines to exceed row height estimates.`).join("\n\n");
  const fullLog = Array.from({ length: 50 }, (_, index) => [
    JSON.stringify({
      type: "tool_execution_start",
      toolCallId: `fast-call-${index}`,
      toolName: "bash",
      args: { command: `echo step-${index}` },
    }),
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: `fast-call-${index}`,
      toolName: "bash",
      result: { content: [{ type: "text", text: `ok ${index}` }] },
      isError: false,
    }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: `### Expanded Turn ${index}\n\n${tallAnswer}` }],
      },
    }),
  ].join("\n")).join("\n") + "\n";
  const logBytes = Buffer.from(fullLog);
  const pageSize = Math.floor(logBytes.length / 3);

  let olderPagesFetched = 0;
  const { page, context, errors } = await fixture(
    `node&settled=1&bytes=${logBytes.length}`,
    { width: 1280, height: 700 },
    undefined,
    async (body) => {
      if (body.before != null) olderPagesFetched++;
      const end = body.before ?? logBytes.length;
      let start = Math.max(0, end - pageSize);
      if (start > 0) {
        const nl = logBytes.indexOf(0x0a, start);
        if (nl >= 0 && nl + 1 < end) start = nl + 1;
      }
      return {
        runId: body.runId,
        executionId: body.executionId,
        content: logBytes.subarray(start, end).toString("utf8"),
        startOffset: start,
        nextOffset: end,
        totalBytes: logBytes.length,
        complete: end === logBytes.length,
        status: "completed",
      };
    },
  );
  try {
    const scroller = page.locator(".initial-query-scroll");
    await scroller.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.waitForTimeout(200);

    const metrics = await scroller.evaluate(async (el) => {
      let blankFrames = 0;
      let worstFrameToFrame = 0;
      let worstMidScrollShift = 0;
      let prependsObserved = 0;
      let steps = 0;
      for (let step = 0; step < 30; step++) {
        if (el.scrollTop <= 150) break;
        const bounds = el.getBoundingClientRect();
        const visibleRows = [...el.querySelectorAll("[data-transcript-id]")].filter(row => {
          const rect = row.getBoundingClientRect();
          return rect.bottom > bounds.top + 8 && rect.top < bounds.bottom - 8;
        });
        if (!visibleRows.length) { blankFrames++; break; }
        const anchor = visibleRows.find(row => {
          const rect = row.getBoundingClientRect();
          return rect.top >= bounds.top + 20 && rect.top < bounds.bottom - 120;
        }) ?? visibleRows[0];
        const anchorId = anchor.dataset.transcriptId;
        const beforeTop = anchor.getBoundingClientRect().top;
        const beforeScrollTop = el.scrollTop;
        const delta = Math.min(520, el.scrollTop);
        const expectedScrollTop = beforeScrollTop - delta;
        el.dispatchEvent(new WheelEvent("wheel", { deltaY: -delta, bubbles: true }));
        el.scrollTop -= delta;
        const hitTopBoundary = expectedScrollTop <= 120;
        const expectedTop = beforeTop + delta;
        steps++;
        let frame0Top = null;
        let frame0ScrollTop = el.scrollTop;
        let stepObservedPrepend = false;
        for (let frame = 0; frame < 3; frame++) {
          await new Promise(resolve => requestAnimationFrame(resolve));
          const nowVisible = [...el.querySelectorAll("[data-transcript-id]")].filter(row => {
            const rect = row.getBoundingClientRect();
            return rect.bottom > bounds.top + 8 && rect.top < bounds.bottom - 8;
          });
          if (!nowVisible.length) blankFrames++;
          const current = el.querySelector(`[data-transcript-id="${anchorId}"]`);
          if (current) {
            const rect = current.getBoundingClientRect();
            if (rect.top < bounds.bottom && rect.bottom > bounds.top) {
              if (frame === 0) {
                frame0Top = rect.top;
                frame0ScrollTop = el.scrollTop;
                // Synchronous prefetched-page commits (`flushSync` in scroll containment)
                // compensate `scrollTop` upward before frame 0 paints.
                if (el.scrollTop > expectedScrollTop + 500) {
                  prependsObserved++;
                  stepObservedPrepend = true;
                }
              } else {
                if (!stepObservedPrepend && el.scrollTop > frame0ScrollTop + 500) {
                  prependsObserved++;
                  stepObservedPrepend = true;
                }
                if (frame0Top !== null) {
                  const frameShift = Math.abs(rect.top - frame0Top);
                  if (frameShift > worstFrameToFrame) worstFrameToFrame = frameShift;
                }
              }
              if (!hitTopBoundary) {
                const shift = Math.abs(rect.top - expectedTop);
                if (shift > worstMidScrollShift) worstMidScrollShift = shift;
              }
            }
          }
        }
      }
      return {
        blankFrames,
        worstFrameToFrame: Math.round(worstFrameToFrame),
        worstMidScrollShift: Math.round(worstMidScrollShift),
        prependsObserved,
        steps,
      };
    });
    assert.ok(olderPagesFetched >= 1, `expected at least one older-page fetch during scrollback, got ${olderPagesFetched}`);
    assert.ok(metrics.steps >= 5, `expected multiple upward scroll steps, got ${JSON.stringify(metrics)}`);
    assert.ok(metrics.prependsObserved >= 1, `expected at least one older-page prepend during scrollback, got ${JSON.stringify(metrics)}`);
    assert.equal(metrics.blankFrames, 0, `viewport flashed blank during fast upward scroll: ${JSON.stringify(metrics)}`);
    assert.ok(metrics.worstFrameToFrame <= 4, `visible row flickered by ${metrics.worstFrameToFrame}px across prepend frames: ${JSON.stringify(metrics)}`);
    assert.ok(metrics.worstMidScrollShift <= 6, `visible row shifted by ${metrics.worstMidScrollShift}px during mid-history fast upward scroll: ${JSON.stringify(metrics)}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("clicking a collapsed card summary strip always expands downward without shifting upward", { timeout: 30_000 }, async () => {
  const fullLog = Array.from({ length: 16 }, (_, index) => [
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: `Reasoning step ${index}` },
          { type: "toolCall", id: `down-a-${index}`, name: "read", arguments: { path: `src/file_${index}.ts` } },
          { type: "toolCall", id: `down-b-${index}`, name: "bash", arguments: { command: `npm test -- step-${index}` } },
        ],
      },
    }),
    JSON.stringify({ type: "tool_execution_end", toolCallId: `down-a-${index}`, toolName: "read", isError: false }),
    JSON.stringify({ type: "tool_execution_end", toolCallId: `down-b-${index}`, toolName: "bash", isError: false }),
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: `Completed step ${index}.\n\nDetails for step ${index}.` }] },
    }),
  ].join("\n")).join("\n") + "\n";
  const logBytes = Buffer.from(fullLog);

  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 760 }, locale: "en-US", reducedMotion: "no-preference" });
  await context.addInitScript(() => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_collapse_cards_v1", "1");
  });
  const errors = [];
  let page;
  await context.route("**/api/*", async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    if (command === "get_execution_output") {
      await route.fulfill({ json: { result: {
        runId: body.runId, executionId: body.executionId,
        content: fullLog, startOffset: 0, nextOffset: logBytes.length, totalBytes: logBytes.length,
        complete: true, status: "completed", projection: body.projection,
      } } });
      return;
    }
    if (command === "get_file_changes") {
      const summary = await page.evaluate(() => window.changesAudit.summary);
      await route.fulfill({ json: { result: fixtureFileChanges(body, summary) } });
      return;
    }
    await route.fulfill({ json: { result: {} } });
  });
  page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(`${ui.origin}/__changes?mode=node&settled=1&bytes=${logBytes.length}`, { waitUntil: "domcontentloaded" });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();
    const scroller = page.locator(".initial-query-scroll");

    const gaps = await scroller.locator('.activity-summary-text').evaluateAll(labels => {
      for (const label of labels) {
        const row = label.closest('[data-transcript-id]');
        const before = row.previousElementSibling?.querySelector('.markdown-content');
        const after = row.nextElementSibling?.querySelector('.markdown-content');
        if (!before || !after) continue;
        const rect = label.getBoundingClientRect();
        return [rect.top - before.getBoundingClientRect().bottom, after.getBoundingClientRect().top - rect.bottom];
      }
    });
    assert.deepEqual(gaps, [15, 15], 'collapsed tool summaries have equal spacing between replies');

    const clickAndSampleDownward = async (rowId) => {
      const trigger = page.locator(`[data-transcript-id="${rowId}"] [data-testid="activity-summary-trigger"]`);
      await trigger.evaluate((button, id) => {
        window.__summaryToggle = new Promise(resolve => button.addEventListener("click", () => {
          const rowRect = button.closest('[data-testid="activity-summary-row"]').getBoundingClientRect();
          const before = { top: button.getBoundingClientRect().top, rowBottom: rowRect.bottom, rowHeight: rowRect.height };
          const samples = [];
          const start = performance.now();
          function tick(now) {
            const el = document.querySelector(`[data-transcript-id="${id}"] [data-testid="activity-summary-trigger"]`);
            const row = el?.closest('[data-testid="activity-summary-row"]');
            samples.push(el && row ? { top: el.getBoundingClientRect().top, height: row.getBoundingClientRect().height } : null);
            if (now - start < 450) requestAnimationFrame(tick);
            else resolve({ before, samples });
          }
          requestAnimationFrame(tick);
        }, { once: true, capture: true }));
      }, rowId);
      await trigger.click();
      const { before, samples } = await page.evaluate(() => window.__summaryToggle);
      const after = await trigger.evaluate(el => {
        const row = el.closest('[data-testid="activity-summary-row"]');
        const trigRect = el.getBoundingClientRect();
        const rowRect = row.getBoundingClientRect();
        return { top: trigRect.top, width: trigRect.width, rowBottom: rowRect.bottom, rowHeight: rowRect.height };
      });
      assert.ok(samples.every(sample => sample !== null), `summary strip disappeared during the toggle: ${JSON.stringify(samples)}`);
      const [minHeight, maxHeight] = [before.rowHeight, after.rowHeight].sort((a, b) => a - b);
      assert.ok(samples.some(({ height }) => height > minHeight + 2 && height < maxHeight - 2),
        `sample the summary strip at an intermediate height: ${JSON.stringify(samples)}`);
      return { before, after, samples };
    };

    // Case 1: At the very bottom (following output), clicking a visible summary strip
    // must keep its top stationary and grow strictly downward (never pin to bottom).
    await scroller.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.waitForTimeout(150);
    const bottomRowId = await scroller.evaluate(el => {
      const bounds = el.getBoundingClientRect();
      const rows = [...el.querySelectorAll('[data-transcript-id^="summary_"]')].filter(row => {
        const r = row.getBoundingClientRect();
        return r.top >= bounds.top + 80 && r.bottom <= bounds.bottom - 140;
      });
      return rows.at(-1)?.dataset.transcriptId ?? null;
    });
    assert.ok(bottomRowId, "expected a visible summary strip while scrolled at bottom");
    const followExpand = await clickAndSampleDownward(bottomRowId);
    assert.ok(followExpand.after.rowHeight > followExpand.before.rowHeight + 60, `summary must expand: ${JSON.stringify(followExpand)}`);
    assert.ok(Math.abs(followExpand.after.top - followExpand.before.top) <= 1.5,
      `bottom-following summary strip moved vertically instead of expanding downward: ${JSON.stringify({ before: followExpand.before, after: followExpand.after, samples: followExpand.samples })}`);
    assert.ok(followExpand.samples.every(s => Math.abs(s.top - followExpand.before.top) <= 1.5),
      `bottom-following summary strip shifted mid-animation: ${JSON.stringify(followExpand.samples)}`);
    assert.ok(followExpand.after.rowBottom > followExpand.before.rowBottom + 60,
      `summary row bottom must grow downward: ${JSON.stringify({ before: followExpand.before, after: followExpand.after })}`);

    // Collapse it back; header stays anchored in place too.
    const collapseResult = await clickAndSampleDownward(bottomRowId);
    assert.ok(Math.abs(collapseResult.after.top - collapseResult.before.top) <= 1.5,
      `collapsing summary strip shifted header: ${JSON.stringify({ before: collapseResult.before, after: collapseResult.after })}`);

    // Case 2: Scrolled up with a summary strip positioned near the lower edge of the
    // visible viewport (where card-reveal delta would otherwise shift the strip upward).
    const lowerRowId = await scroller.evaluate(el => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -320, bubbles: true }));
      el.scrollTop = Math.max(0, el.scrollTop - 320);
      const composer = el.closest(".initial-query-view")?.querySelector(".pane-bottom-chat");
      const visibleBottom = Math.min(el.getBoundingClientRect().bottom, composer?.getBoundingClientRect().top ?? el.getBoundingClientRect().bottom);
      const candidate = [...el.querySelectorAll('[data-transcript-id^="summary_"]')].find(row => {
        const r = row.getBoundingClientRect();
        return r.top > el.getBoundingClientRect().top + 120 && r.bottom < visibleBottom - 20;
      });
      if (!candidate) return null;
      // Place this strip 60px above the composer so its expanded cards extend past visibleBottom.
      const r = candidate.getBoundingClientRect();
      el.scrollTop += r.top - (visibleBottom - 60);
      return candidate.dataset.transcriptId;
    });
    await page.waitForTimeout(150);
    assert.ok(lowerRowId, "expected a lower-viewport summary strip while scrolled up");
    const scrolledExpand = await clickAndSampleDownward(lowerRowId);
    assert.ok(scrolledExpand.after.rowHeight > scrolledExpand.before.rowHeight + 60, `scrolled summary must expand: ${JSON.stringify(scrolledExpand)}`);
    assert.ok(Math.abs(scrolledExpand.after.top - scrolledExpand.before.top) <= 1.5,
      `lower-viewport summary strip shifted upward instead of expanding downward: ${JSON.stringify({ before: scrolledExpand.before, after: scrolledExpand.after, samples: scrolledExpand.samples })}`);
    assert.ok(scrolledExpand.samples.every(s => Math.abs(s.top - scrolledExpand.before.top) <= 1.5),
      `lower-viewport summary strip shifted mid-animation: ${JSON.stringify(scrolledExpand.samples)}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a new live summary enters once with the label timing, not on history remount", { timeout: 30_000 }, async () => {
  const { page, context, errors } = await fixture("planner&cards=1&settled=0");
  try {
    await page.getByTestId("collapse-cards-trigger").click();
    const trigger = page.getByTestId("activity-summary-trigger");
    await expect(trigger).toHaveCount(2);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.reload();
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();
    const command = { id: "new-command", type: "tool_call", toolName: "bash", status: "running", animateAppear: true };
    const show = item => page.evaluate(async item => {
      window.changesAudit.setPlannerItems([]);
      while (document.querySelector(".activity-summary-trigger")) await new Promise(requestAnimationFrame);
      window.changesAudit.setPlannerItems([item]);
      while (!document.querySelector(".activity-summary-trigger")) await new Promise(requestAnimationFrame);
      const header = document.querySelector(".activity-summary-trigger").parentElement;
      return header.getAnimations().map(({ effect }) => ({
        duration: effect.getTiming().duration,
        opacity: effect.getKeyframes().map(frame => Number(frame.opacity)),
        transform: effect.getKeyframes().map(frame => frame.transform),
      }));
    }, item);
    assert.deepEqual(await show(command), [{ duration: 180, opacity: [0, 1], transform: ["translateY(4px)", "none"] }]);
    assert.deepEqual(await show(command), []);
    assert.deepEqual(await show({ ...command, id: "history-command", animateAppear: false }), []);
    await page.emulateMedia({ reducedMotion: "reduce" });
    assert.deepEqual(await show({ ...command, id: "reduced-command" }), []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("live summary updates glide to the new width without replaying on mount or with reduced motion", { timeout: 30_000 }, async () => {
  const { page, context, errors } = await fixture("planner&cards=1&settled=0");
  try {
    await page.getByTestId("collapse-cards-trigger").click();
    const trigger = page.getByTestId("activity-summary-trigger");
    await expect(trigger).toHaveCount(2);
    const bash = { id: "cmd", type: "tool_call", toolName: "bash", status: "running" };
    const update = async () => {
      await page.evaluate(item => window.changesAudit.setPlannerItems([item]), bash);
      // React may still be committing the previous two rows. Wait for the
      // complete list so the width measurement starts on the new single row.
      await expect(trigger).toHaveText(["1 command"]);
      return trigger.evaluate(async (button, item) => {
        const arrow = button.querySelector(".activity-summary-chevron");
        const x = () => arrow.getBoundingClientRect().left - button.getBoundingClientRect().left;
        const start = x();
        const initial = button.getAnimations({ subtree: true }).length;
        const changed = new Promise(resolve => {
          const observer = new MutationObserver(() => { observer.disconnect(); resolve(); });
          observer.observe(button, { characterData: true, subtree: true });
        });
        window.changesAudit.setPlannerItems([item, { id: "read", type: "tool_call", toolName: "read", status: "running" }]);
        await changed;
        const animations = button.getAnimations({ subtree: true });
        const icon = button.querySelector(".activity-summary-icon-wrap");
        const label = button.querySelector(".activity-summary-text");
        const iconCount = icon.getAnimations().length;
        for (const animation of animations) {
          animation.pause();
          animation.currentTime = 0;
        }
        const opacity = [label, icon].map(el => getComputedStyle(el).opacity);
        for (const animation of animations) animation.currentTime = animation.effect.getTiming().duration / 3;
        const middle = x();
        const overflow = getComputedStyle(label).textOverflow;
        for (const animation of animations) animation.finish();
        return { initial, start, middle, end: x(), iconCount, opacity, overflow, count: animations.length };
      }, bash);
    };
    assert.equal((await update()).count, 0);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.reload();
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();
    const result = await update();
    assert.equal(result.initial, 0);
    assert.equal(result.iconCount, 1);
    assert.deepEqual(result.opacity, ["1", "1"], "a live update must not dim the label or blank the icon");
    assert.equal(result.overflow, "clip", "a fitting label must not flash an ellipsis as the arrow moves");
    assert.ok(result.start < result.middle && result.middle < result.end, JSON.stringify(result));
    // Keep the very same row mounted while the system preference changes.
    const mounted = await trigger.elementHandle();
    await page.emulateMedia({ reducedMotion: "reduce" });
    assert.equal((await update()).count, 0, "turning on reduced motion must take effect without reloading");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    assert.ok((await update()).count > 0, "animations resume on the next update");

    // When both labels already overflow, the arrow stays put and the real
    // ellipsis must remain visible throughout consecutive updates.
    await trigger.evaluate(button => { button.style.maxWidth = "80px"; });
    const clipped = await update();
    assert.equal(clipped.overflow, "ellipsis");
    assert.equal(clipped.start, clipped.end);
    assert.equal(clipped.count, clipped.iconCount, "no label animation when the width stays clamped");
    assert.ok(await mounted.evaluate(button => button.isConnected));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("live summary width progresses during bursts and stays steady for equal-length counts", { timeout: 30_000 }, async () => {
  const { page, context, errors } = await fixture("planner&cards=1&settled=0");
  try {
    await page.getByTestId("collapse-cards-trigger").click();
    const trigger = page.getByTestId("activity-summary-trigger");
    await expect(trigger).toHaveCount(2);
    const script = { id: "s", type: "tool_call", toolName: "codemode", toolCallId: "s", status: "running" };
    await page.evaluate(item => window.changesAudit.setPlannerItems([item]), script);
    await expect(trigger).toHaveText(["Code Mode"]);
    await page.emulateMedia({ reducedMotion: "no-preference" });

    const commands = Array.from({ length: 12 }, (_, i) => ({
      id: "cmd" + i, type: "tool_call", toolCallId: "cmd" + i, parentToolCallId: script.id,
      toolName: "bash", status: "success",
    }));
    const result = await trigger.evaluate(async (button, { script, commands }) => {
      const arrow = button.querySelector(".activity-summary-chevron");
      const x = () => arrow.getBoundingClientRect().left - button.getBoundingClientRect().left;
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      await frame();
      const start = x();
      for (let count = 1; count <= 9; count++) {
        window.changesAudit.setPlannerItems([script, ...commands.slice(0, count)]);
        await frame();
      }
      return { start, during: x() };
    }, { script, commands });
    assert.ok(result.during > result.start + 1, `arrow stalled until the burst ended: ${JSON.stringify(result)}`);

    const settled = [];
    for (const count of [10, 11, 12]) {
      await page.evaluate(items => window.changesAudit.setPlannerItems(items), [script, ...commands.slice(0, count)]);
      await expect(trigger).toHaveText(`Code Mode · ${count} commands`);
      settled.push(await trigger.evaluate(button => {
        for (const animation of button.getAnimations({ subtree: true })) animation.finish();
        return button.querySelector(".activity-summary-chevron").getBoundingClientRect().left - button.getBoundingClientRect().left;
      }));
    }
    assert.equal(new Set(settled).size, 1, `arrow moved between 10, 11 and 12 commands: ${settled}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Code Mode appends new activity without displacing earlier labels during the reveal", { timeout: 30_000 }, async () => {
  const { page, context, errors } = await fixture("planner&cards=1&settled=0");
  try {
    await page.getByTestId("collapse-cards-trigger").click();
    const trigger = page.getByTestId("activity-summary-trigger");
    const script = { id: "s", type: "tool_call", toolName: "codemode", toolCallId: "s", status: "running" };
    const items = [script];
    const add = toolName => {
      const id = "s/" + items.length;
      items.push({ id, type: "tool_call", toolCallId: id, parentToolCallId: "s", toolName, status: "running" });
    };
    add("bash");
    await page.evaluate(rows => window.changesAudit.setPlannerItems(rows), items);
    await expect(trigger).toHaveText(["Code Mode · 1 command"]);
    await page.emulateMedia({ reducedMotion: "no-preference" });

    // The chevron can glide correctly while the text itself jumps out of the clip.
    const commandX = () => trigger.evaluate(button => {
      const text = button.querySelector(".activity-summary-text").firstChild;
      const range = document.createRange();
      range.setStart(text, text.data.indexOf("1 command"));
      range.setEnd(text, text.data.length);
      return range.getBoundingClientRect().left;
    });
    const start = await commandX();
    for (const tool of ["read", "edit"]) {
      add(tool);
      await page.evaluate(rows => window.changesAudit.setPlannerItems(rows), items);
      await expect(trigger).toContainText(tool === "read" ? "Viewed" : "Edited");
      assert.equal(await commandX(), start);
    }
    await page.evaluate(rows => window.changesAudit.setPlannerItems([
      ...rows.map(item => ({ ...item, status: "success" })),
      { id: "reply", type: "text", role: "assistant", content: "Done." },
    ]), items);
    await expect(trigger).toHaveAttribute("aria-busy", "false");
    await expect(trigger).toHaveText("Code Mode · 1 command · Viewed 1 file · Edited 1 file");
    assert.equal(await commandX(), start);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("live Code Mode summaries don't retract when nested calls finish", { timeout: 30_000 }, async () => {
  const { page, context, errors } = await fixture("planner&cards=1&settled=0");
  try {
    await page.getByTestId("collapse-cards-trigger").click();
    const trigger = page.getByTestId("activity-summary-trigger");
    await expect(trigger).toHaveCount(2);
    const script = { id: "s", type: "tool_call", toolName: "codemode", toolCallId: "s", status: "running" };
    const child = (id, toolName, status, extra) => ({
      id, type: "tool_call", toolCallId: id, parentToolCallId: "s", toolName, status, ...extra,
    });
    const samples = [];
    const sample = async (...children) => {
      await page.evaluate(items => window.changesAudit.setPlannerItems(items), [script, ...children]);
      await expect(trigger).toHaveCount(1);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      samples.push(await trigger.evaluate(el => ({
        label: el.textContent,
        arrow: el.querySelector(".activity-summary-chevron").getBoundingClientRect().left - el.getBoundingClientRect().left,
      })));
    };
    const command = child("cmd", "bash", "success");
    const first = child("first", "write", "success", { createdFile: true, args: { path: "a.ts" } });
    const second = child("second", "write", "running", { args: { path: "b.ts" } });
    await sample();
    await sample({ ...command, status: "running" });
    await sample(command);
    await sample(command, { ...first, status: "running", createdFile: undefined });
    await sample(command, first);
    await sample(command, first, second);
    const completed = [command, first, { ...second, status: "success", createdFile: true }];
    await sample(...completed);
    assert.equal(samples.at(-1).label, "Code Mode · 1 command · Created 2 files");
    const search = child("web", "web_search", "success");
    await sample(...completed, search);
    await sample(...completed, search, child("web2", "web_search", "running"));
    assert.match(samples.at(-1).label, /2 web searches$/);
    assert.ok(samples.every(({ arrow }, i) => !i || arrow >= samples[i - 1].arrow - 1), JSON.stringify(samples));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("live collapsed summary strip stays compact without stretching horizontally and snapping back", { timeout: 30_000 }, async () => {
  const step1 = JSON.stringify({
    type: "message_update",
    assistantMessageEvent: {
      type: "toolcall_start",
      contentIndex: 0,
      id: "live-c1",
      toolName: "bash",
      arguments: {},
    },
  }) + "\n";
  const step2 = step1 + JSON.stringify({
    type: "tool_execution_start",
    toolCallId: "live-c1",
    toolName: "bash",
    args: {
      command: "rg -n 'handleExpandableContentChange|summarizeActivityGroup' src/components/views/GraphWorkbench.tsx src/components/ActivitySummaryRow.tsx src/services/activitySummary.ts",
    },
  }) + "\n";
  const step3 = step2 + JSON.stringify({
    type: "tool_execution_end",
    toolCallId: "live-c1",
    toolName: "bash",
    isError: false,
    result: { content: [{ type: "text", text: "ok" }], details: { exitCode: 0 } },
  }) + "\n";
  const step4 = step3 + JSON.stringify({
    type: "tool_execution_start",
    toolCallId: "live-c2",
    toolName: "bash",
    args: { command: "npm test" },
  }) + "\n";

  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 760 }, locale: "zh-CN" });
  await context.addInitScript(() => {
    localStorage.setItem("pi_n_language_v1", "zh-CN");
    localStorage.setItem("pi_n_collapse_cards_v1", "1");
  });
  const errors = [];
  let page;
  let currentLog = step1;
  await context.route("**/api/*", async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    if (command === "get_execution_output") {
      const bytes = Buffer.from(currentLog);
      const startOffset = body.tail ? 0 : Math.min(body.offset ?? 0, bytes.length);
      await route.fulfill({ json: { result: {
        runId: body.runId, executionId: body.executionId,
        content: bytes.subarray(startOffset).toString(),
        startOffset, nextOffset: bytes.length, totalBytes: bytes.length,
        complete: true, status: "running",
      } } });
      return;
    }
    if (command === "get_file_changes") {
      const summary = await page.evaluate(() => window.changesAudit.summary);
      await route.fulfill({ json: { result: fixtureFileChanges(body, summary) } });
      return;
    }
    await route.fulfill({ json: { result: {} } });
  });
  page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(`${ui.origin}/__changes?mode=serial&settled=0&bytes=${Buffer.byteLength(step1)}`, { waitUntil: "domcontentloaded" });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();
    const trigger = page.getByTestId("activity-summary-trigger").first();
    await expect(trigger).toBeVisible();
    await expect(trigger).toHaveText("1 条命令");
    await expect(trigger).toHaveAttribute("aria-busy", "true");
    const icon = trigger.locator(".activity-summary-icon");
    const runningIcon = await icon.evaluateHandle(el => el);
    assert.equal(await icon.evaluate(el => el.getAnimations({ subtree: true }).length), 0);
    await trigger.click();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    const expandedPosition = await trigger.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return { left: rect.left, width: rect.width };
    });
    const w1 = Math.round(expandedPosition.width);

    currentLog = step2;
    await page.evaluate(() => window.changesAudit.update());
    await page.waitForTimeout(450);
    await expect(trigger).toHaveText("1 条命令");
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    const w2 = await trigger.evaluate(el => Math.round(el.getBoundingClientRect().width));

    currentLog = step3;
    await page.evaluate(() => window.changesAudit.update());
    await expect(trigger).toHaveAttribute("aria-busy", "false");
    await expect(trigger).toHaveText("1 条命令");
    assert.ok(await icon.evaluate((el, initial) => el === initial, runningIcon), "finishing a tool keeps the same icon");
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    const w3 = await trigger.evaluate(el => Math.round(el.getBoundingClientRect().width));

    currentLog = step4;
    await page.evaluate(() => window.changesAudit.update());
    await expect(trigger).toHaveText("2 条命令");
    assert.ok(await icon.evaluate((el, initial) => el === initial, runningIcon), "the next command keeps the same icon");
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    const afterPosition = await trigger.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return { left: rect.left, width: rect.width };
    });
    const w4 = Math.round(afterPosition.width);

    const rowWidth = await trigger.evaluate(el => Math.round(el.parentElement.getBoundingClientRect().width));
    assert.ok(w1 < rowWidth * 0.6, `collapsed summary trigger should stay compact to its label instead of spanning the full row: ${JSON.stringify({ w1, rowWidth })}`);
    assert.ok(Math.abs(afterPosition.left - expandedPosition.left) <= 1.5,
      `expanded summary jumped horizontally after live updates: ${JSON.stringify({ expandedPosition, afterPosition })}`);
    assert.ok(w2 <= w1 + 20, `single running tool stretched strip horizontally: ${JSON.stringify({ w1, w2, w3, w4 })}`);
    assert.ok(Math.abs(w3 - w2) <= 1, `finishing the same command moved the arrow: ${JSON.stringify({ w1, w2, w3, w4 })}`);
    assert.ok(w4 <= w1 + 30, `summary strip stretched unexpectedly when another tool arrived: ${JSON.stringify({ w1, w2, w3, w4 })}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("expanding all cards does not replay the expand animation for already-opened summary rows", { timeout: 30_000 }, async () => {
  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 850 }, locale: "en-US", reducedMotion: "no-preference" });
  await context.addInitScript(() => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_collapse_cards_v1", "1");
  });
  const errors = [];
  let page;
  await context.route("**/api/*", async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    if (command === "get_execution_output") {
      const body = route.request().postDataJSON();
      const current = await page.evaluate(() => ({ outputText: window.changesAudit.outputText, running: window.changesAudit.running }));
      const bytes = Buffer.from(current.outputText);
      const startOffset = body.tail ? 0 : Math.min(body.offset ?? 0, bytes.length);
      await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        content: bytes.subarray(startOffset).toString(), startOffset, nextOffset: bytes.length,
        totalBytes: bytes.length, complete: true, status: current.running ? "running" : "completed" } } });
      return;
    }
    if (command === "get_file_changes") {
      const body = route.request().postDataJSON();
      const summary = await page.evaluate(() => window.changesAudit.summary);
      await route.fulfill({ json: { result: fixtureFileChanges(body, summary) } });
      return;
    }
    await route.fulfill({ json: { result: { list_files: { files: [] }, list_skills: { skills: [] } }[command] ?? {} } });
  });
  page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(`${ui.origin}/__changes?mode=serial&cards=1&settled=1`, { waitUntil: "networkidle" });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();

    const triggers = page.getByTestId("activity-summary-trigger");
    await expect(triggers).toHaveCount(2);

    // Expand only the second summary strip and open one of its nested tool cards.
    await triggers.nth(1).click();
    await page.waitForTimeout(350);
    const nestedToolHeader = page.getByTestId("activity-summary-cards").getByTestId("tool-call-card").first().locator(".tool-call-header");
    await nestedToolHeader.click();
    await page.waitForTimeout(300);
    await expect(nestedToolHeader).toHaveAttribute("aria-expanded", "true");

    const beforeOpenedCardsHeight = await page.evaluate(() => {
      const rows = document.querySelectorAll('[data-testid="activity-summary-row"]');
      const cards = rows[1]?.querySelector('[data-testid="activity-summary-cards"]');
      if (!cards) return 0;
      const paddingTop = parseFloat(getComputedStyle(cards).paddingTop) || 0;
      return Math.round(cards.getBoundingClientRect().height - paddingTop);
    });
    assert.ok(beforeOpenedCardsHeight > 80, `expected opened cards height, got ${beforeOpenedCardsHeight}`);

    // Click "Expand cards" and sample both summary rows across every rAF frame.
    await page.evaluate(() => {
      window.__globalExpandSamples = [];
      const start = performance.now();
      function tick() {
        const rows = document.querySelectorAll('[data-testid="activity-summary-row"]');
        if (rows.length === 2) {
          const r0Body = rows[0].querySelector(".activity-summary-body-track");
          const r1Body = rows[1].querySelector(".activity-summary-body-track");
          const r1Header = rows[1].querySelector(".activity-summary-header-track");
          if (r0Body && r1Body && r1Header) {
            window.__globalExpandSamples.push({
              r0BodyH: Math.round(r0Body.getBoundingClientRect().height),
              r1BodyH: Math.round(r1Body.getBoundingClientRect().height),
              r1BodyOpacity: parseFloat(getComputedStyle(r1Body).opacity),
              r1HeaderH: Math.round(r1Header.getBoundingClientRect().height),
            });
          }
        }
        if (performance.now() - start < 380) requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    });
    await page.getByTestId("collapse-cards-trigger").click();
    await page.waitForTimeout(420);
    await expect(page.getByTestId("activity-summary-row")).toHaveCount(0);

    const samples = await page.evaluate(() => window.__globalExpandSamples);
    assert.ok(samples.length > 0, "expected transition frames for expanding cards");
    // The already-opened summary row's cards must NEVER collapse to 0 or fade out.
    assert.ok(
      samples.every(s => s.r1BodyH >= beforeOpenedCardsHeight - 2 && s.r1BodyOpacity >= 0.99),
      `already-opened summary row replayed expand animation: before=${beforeOpenedCardsHeight} samples=${JSON.stringify(samples)}`,
    );
    // Its header strip still animates closed.
    assert.ok(
      samples.some(s => s.r1HeaderH > 10) && samples.some(s => s.r1HeaderH < samples[0].r1HeaderH),
      `expected opened summary header to fold away smoothly: ${JSON.stringify(samples)}`,
    );
    // The nested tool card opened inside the summary row stays expanded after transition finishes.
    await expect(page.getByTestId("tool-call-card").nth(1).locator(".tool-call-header")).toHaveAttribute("aria-expanded", "true");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("live updates after expanding a collapsed summary strip never remount it, jump back to the strip, or close open tool output", { timeout: 30_000 }, async () => {
  const longOutput = Array.from({ length: 60 }, (_, idx) => `tool-1 output line ${idx + 1}: verifying scroll stability`).join("\n");
  const step1 = [
    JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
    }),
    JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Inspecting workspace files before editing." },
    }),
    JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_end", contentIndex: 0 },
    }),
  ].join("\n") + "\n";
  const step2 = step1 + [
    JSON.stringify({ type: "tool_execution_start", toolCallId: "live-t1", toolName: "bash", args: { command: "cat build.log" } }),
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "live-t1",
      toolName: "bash",
      isError: false,
      result: { content: [{ type: "text", text: longOutput }], details: { exitCode: 0 } },
    }),
    JSON.stringify({ type: "tool_execution_start", toolCallId: "live-t2", toolName: "bash", args: { command: "npm test" } }),
  ].join("\n") + "\n";
  // Tool 2 finishes: hasRunning flips true -> false at index === 0!
  const step3 = step2 + JSON.stringify({
    type: "tool_execution_end",
    toolCallId: "live-t2",
    toolName: "bash",
    isError: false,
    result: { content: [{ type: "text", text: "LIVE_T2_DONE_OK" }], details: { exitCode: 0 } },
  }) + "\n";
  // Tool 3 starts: hasRunning flips false -> true!
  const step4 = step3 + JSON.stringify({
    type: "tool_execution_start",
    toolCallId: "live-t3",
    toolName: "bash",
    args: { command: "git status" },
  }) + "\n";
  // Tool 3 finishes and assistant text arrives after the group!
  const step5 = step4 + [
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "live-t3",
      toolName: "bash",
      isError: false,
      result: { content: [{ type: "text", text: "On branch main" }], details: { exitCode: 0 } },
    }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "All checks completed cleanly.\n\n".repeat(12) }],
      },
    }),
  ].join("\n") + "\n";

  let currentLog = step1;
  let running = true;
  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 640 }, locale: "en-US" });
  await context.addInitScript(() => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_collapse_cards_v1", "1");
  });
  const errors = [];
  let page;
  await context.route("**/api/*", async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    if (command === "get_execution_output") {
      const bytes = Buffer.from(currentLog);
      const startOffset = body.tail ? 0 : Math.min(body.offset ?? 0, bytes.length);
      await route.fulfill({ json: { result: {
        runId: body.runId, executionId: body.executionId,
        content: bytes.subarray(startOffset).toString(),
        startOffset, nextOffset: bytes.length, totalBytes: bytes.length,
        complete: true, status: running ? "running" : "completed",
      } } });
      return;
    }
    if (command === "get_file_changes") {
      const summary = await page.evaluate(() => window.changesAudit.summary);
      await route.fulfill({ json: { result: fixtureFileChanges(body, summary) } });
      return;
    }
    await route.fulfill({ json: { result: {} } });
  });
  page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(`${ui.origin}/__changes?mode=serial&settled=0&bytes=${Buffer.byteLength(step1)}`, { waitUntil: "domcontentloaded" });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();

    const trigger = page.getByTestId("activity-summary-trigger").first();
    await expect(trigger).toBeVisible();
    await trigger.click();
    await page.waitForTimeout(340);
    await expect(trigger).toHaveAttribute("aria-expanded", "true");

    // Tag the mounted ActivitySummaryRow DOM node so any unmount/remount is caught.
    await page.evaluate(() => {
      const row = document.querySelector('[data-testid="activity-summary-row"]');
      if (row) row.dataset.mountToken = "keep-alive";
    });

    // Update 1: Thinking-only group receives its first tool calls (tool 1 done + tool 2 running).
    currentLog = step2;
    await page.evaluate(() => window.changesAudit.update());
    const toolCards = page.getByTestId("activity-summary-cards").getByTestId("tool-call-card");
    await expect(toolCards).toHaveCount(2);
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    assert.equal(
      await page.evaluate(() => document.querySelector('[data-testid="activity-summary-row"]')?.dataset.mountToken),
      "keep-alive",
      "expanding a thinking-only summary must not unmount when the first tool call arrives",
    );

    // Open tool 1 to inspect its output, tag its DOM node, and scroll inside both the
    // conversation scroller and the tool output <pre> so the user is actively reading it.
    const tool1Header = toolCards.nth(0).locator(".tool-call-header");
    await tool1Header.click();
    await page.waitForTimeout(450);
    await expect(tool1Header).toHaveAttribute("aria-expanded", "true");
    await expect(toolCards.nth(0).locator("pre.tool-result-code")).toBeVisible();

    const readingPosition = await page.evaluate(() => {
      const card = document.querySelectorAll('[data-testid="activity-summary-cards"] [data-testid="tool-call-card"]')[0];
      card.dataset.toolMountToken = "tool1-alive";
      const pre = card.querySelector("pre.tool-result-code");
      if (pre && pre.scrollHeight > pre.clientHeight) pre.scrollTop = 120;
      const scroller = document.querySelector(".initial-query-scroll");
      if (scroller && scroller.scrollHeight > scroller.clientHeight) {
        scroller.scrollTop = Math.min(scroller.scrollHeight - scroller.clientHeight, Math.max(scroller.scrollTop, 90));
      }
      return {
        scrollerTop: scroller ? Math.round(scroller.scrollTop) : 0,
        preTop: pre ? Math.round(pre.scrollTop) : 0,
        cardTop: Math.round(card.getBoundingClientRect().top),
      };
    });

    // Apply each live update: tool 2 ends, tool 3 starts, tool 3 ends + text arrives, and execution settles.
    for (const [label, nextLog, nextRunning] of [
      ["tool-2-ends", step3, true],
      ["tool-3-starts", step4, true],
      ["tool-3-ends-and-text", step5, true],
      ["execution-settles", step5, false],
    ]) {
      currentLog = nextLog;
      running = nextRunning;
      await page.evaluate(() => window.changesAudit.update());
      await page.waitForTimeout(180);

      const snapshot = await page.evaluate(() => {
        const row = document.querySelector('[data-testid="activity-summary-row"]');
        const trig = document.querySelector('[data-testid="activity-summary-trigger"]');
        const card = document.querySelectorAll('[data-testid="activity-summary-cards"] [data-testid="tool-call-card"]')[0];
        const header = card?.querySelector(".tool-call-header");
        const pre = card?.querySelector("pre.tool-result-code");
        const scroller = document.querySelector(".initial-query-scroll");
        return {
          summaryMounted: row?.dataset.mountToken ?? null,
          summaryExpanded: trig?.getAttribute("aria-expanded") ?? null,
          toolMounted: card?.dataset.toolMountToken ?? null,
          toolExpanded: header?.getAttribute("aria-expanded") ?? null,
          scrollerTop: scroller ? Math.round(scroller.scrollTop) : 0,
          preTop: pre ? Math.round(pre.scrollTop) : 0,
          cardTop: card ? Math.round(card.getBoundingClientRect().top) : null,
        };
      });
      assert.equal(snapshot.summaryMounted, "keep-alive", `${label}: summary row remounted`);
      assert.equal(snapshot.summaryExpanded, "true", `${label}: summary row collapsed`);
      assert.equal(snapshot.toolMounted, "tool1-alive", `${label}: open tool card remounted`);
      assert.equal(snapshot.toolExpanded, "true", `${label}: open tool card collapsed`);
      assert.ok(
        Math.abs(snapshot.preTop - readingPosition.preTop) <= 2,
        `${label}: inner tool output scroll position jumped (${readingPosition.preTop} -> ${snapshot.preTop})`,
      );
      assert.ok(
        Math.abs(snapshot.scrollerTop - readingPosition.scrollerTop) <= 2,
        `${label}: conversation scroller jumped (${readingPosition.scrollerTop} -> ${snapshot.scrollerTop})`,
      );
      assert.ok(
        snapshot.cardTop !== null && Math.abs(snapshot.cardTop - readingPosition.cardTop) <= 2,
        `${label}: open tool card shifted visually (${readingPosition.cardTop} -> ${snapshot.cardTop})`,
      );
    }

    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("global expand and collapse in a long virtualized conversation animate only viewport rows smoothly without single-frame jumps", { timeout: 30_000 }, async () => {
  const fullLog = Array.from({ length: 50 }, (_, i) => [
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "thinking", thinking: `Step ${i} reasoning. `.repeat(12) }] },
    }),
    ...Array.from({ length: 4 }, (_, j) => [
      JSON.stringify({
        type: "tool_execution_start",
        toolCallId: `long-${i}-${j}`,
        toolName: j % 2 === 0 ? "read" : "bash",
        args: j % 2 === 0 ? { path: `src/mod_${i}_${j}.ts` } : { command: `echo step_${i}_${j}` },
      }),
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: `long-${i}-${j}`,
        toolName: j % 2 === 0 ? "read" : "bash",
        isError: false,
        result: { content: [{ type: "text", text: `ok ${i}-${j}\n`.repeat(10) }], details: { exitCode: 0 } },
      }),
    ]).flat(),
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: `Completed milestone #${i + 1}.` }] },
    }),
  ]).flat().join("\n") + "\n";
  const logBytes = Buffer.from(fullLog);

  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 850 }, locale: "en-US", reducedMotion: "no-preference" });
  await context.addInitScript(() => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_collapse_cards_v1", "1");
  });
  const errors = [];
  let page;
  await context.route("**/api/*", async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    if (command === "get_execution_output") {
      const body = route.request().postDataJSON();
      await route.fulfill({ json: { result: {
        runId: body.runId, executionId: body.executionId,
        content: fullLog, startOffset: 0, nextOffset: logBytes.length, totalBytes: logBytes.length,
        complete: true, status: "completed",
      } } });
      return;
    }
    await route.fulfill({ json: { result: {} } });
  });
  page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(`${ui.origin}/__changes?mode=node&settled=1&bytes=${logBytes.length}`, { waitUntil: "domcontentloaded" });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();

    const sampleTransition = async () => {
      await page.evaluate(() => {
        window.__smoothSamples = [];
        const start = performance.now();
        function tick(now) {
          const rows = [...document.querySelectorAll('[data-testid="activity-summary-row"]')];
          const lastRow = rows.at(-1);
          window.__smoothSamples.push({
            h: lastRow ? Math.round(lastRow.getBoundingClientRect().height) : null,
            animTracks: document.querySelectorAll(".activity-summary-body-track").length,
          });
          if (now - start < 480) requestAnimationFrame(tick);
        }
        requestAnimationFrame(tick);
      });
      await page.getByTestId("collapse-cards-trigger").click();
      await page.waitForTimeout(520);
      return page.evaluate(() => window.__smoothSamples);
    };

    const expandSamples = await sampleTransition();
    const expandTracks = Math.max(...expandSamples.map(s => s.animTracks));
    const expandHeights = expandSamples.map(s => s.h).filter(h => h !== null);
    const expandSpan = Math.max(...expandHeights) - Math.min(...expandHeights);
    const expandSteps = expandHeights.slice(1).map((h, i) => h - expandHeights[i]);
    const expandMaxStep = Math.max(...expandSteps);
    // Viewport-scoped transition must animate far fewer rows than the 25+ overscan summary rows.
    assert.ok(expandTracks > 0 && expandTracks <= 14, `expected viewport-scoped expand tracks (<=14), got ${expandTracks}`);
    assert.ok(expandSpan > 150, `expected meaningful expand span, got ${expandSpan}: ${JSON.stringify(expandHeights)}`);
    // No single frame should jump > 50% of the total height span.
    assert.ok(expandMaxStep < expandSpan * 0.5, `expand jumped ${expandMaxStep}px of ${expandSpan}px in one frame: ${JSON.stringify(expandHeights)}`);

    const collapseSamples = await sampleTransition();
    const collapseTracks = Math.max(...collapseSamples.map(s => s.animTracks));
    const collapseHeights = collapseSamples.map(s => s.h).filter(h => h !== null);
    const collapseSpan = Math.max(...collapseHeights) - Math.min(...collapseHeights);
    const collapseSteps = collapseHeights.slice(1).map((h, i) => collapseHeights[i] - h);
    const collapseMaxStep = Math.max(...collapseSteps);
    assert.ok(collapseTracks > 0 && collapseTracks <= 8, `expected viewport-scoped collapse tracks (<=8), got ${collapseTracks}`);
    assert.ok(collapseSpan > 150, `expected meaningful collapse span, got ${collapseSpan}: ${JSON.stringify(collapseHeights)}`);
    assert.ok(collapseMaxStep < collapseSpan * 0.5, `collapse jumped ${collapseMaxStep}px of ${collapseSpan}px in one frame: ${JSON.stringify(collapseHeights)}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("planner global collapse and expand keep expanded thinking cards matched with zero boundary snap", { timeout: 30_000 }, async () => {
  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 850 }, locale: "en-US", reducedMotion: "no-preference" });
  await context.addInitScript(() => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_collapse_cards_v1", "0");
  });
  const errors = [];
  let page;
  await context.route("**/api/*", async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    if (command === "get_execution_output") {
      const body = route.request().postDataJSON();
      const current = await page.evaluate(() => ({ outputText: window.changesAudit.outputText, running: window.changesAudit.running }));
      const bytes = Buffer.from(current.outputText);
      await route.fulfill({ json: { result: {
        runId: body.runId, executionId: body.executionId,
        content: current.outputText, startOffset: 0, nextOffset: bytes.length, totalBytes: bytes.length,
        complete: true, status: current.running ? "running" : "completed",
      } } });
      return;
    }
    await route.fulfill({ json: { result: {} } });
  });
  page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(`${ui.origin}/__changes?mode=planner&cards=1&settled=1`, { waitUntil: "networkidle" });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();

    const sampleTriggerTops = () => page.getByTestId("collapse-cards-trigger").evaluate(button => new Promise(resolve => {
      const samples = [];
      const start = performance.now();
      function tick(now) {
        const trigger = document.querySelector('[data-testid="collapse-cards-trigger"]');
        const thinking = document.querySelector(".activity-summary-body-track .thinking-card");
        samples.push({
          top: trigger ? Math.round(trigger.getBoundingClientRect().top) : null,
          thinkingExpanded: thinking ? thinking.classList.contains("expanded") : null,
        });
        if (now - start < 450) requestAnimationFrame(tick);
        else resolve(samples);
      }
      // Start sampling and toggle in the same task, so the first moving frame cannot be missed between browser calls.
      requestAnimationFrame(tick);
      button.click();
    }));

    const assertThinkingStaysExpanded = (samples, action) => {
      const duringTransition = samples.filter(sample => sample.thinkingExpanded !== null);
      assert.ok(duringTransition.length > 0, `sample the planner thinking card inside the ${action} transition`);
      assert.ok(duringTransition.every(sample => sample.thinkingExpanded),
        `planner thinking card must stay expanded during ${action}: ${JSON.stringify(duringTransition)}`);
    };
    assertThinkingStaysExpanded(await sampleTriggerTops(), "collapse");
    const expandSamples = await sampleTriggerTops();
    assertThinkingStaysExpanded(expandSamples, "expand");
    const expandTops = expandSamples.map(s => s.top).filter(v => v !== null);
    // Final handoff from animating summary row to individual planner cards must not snap the footer downward.
    assert.ok(expandTops.length >= 4, "sample enough visible footer frames to compare the end of the transition");
    const tailDelta = Math.abs(expandTops.at(-1) - expandTops.at(-4));
    assert.ok(tailDelta <= 3, `planner expand snapped at handoff: ${JSON.stringify(expandTops)}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("expanding a very large card group caps animated height to the viewport for calm global and single-strip transitions", { timeout: 30_000 }, async () => {
  const fullLog = [
    ...Array.from({ length: 48 }, (_, i) => [
      JSON.stringify({
        type: "tool_execution_start",
        toolCallId: `burst-${i}`,
        toolName: i % 2 === 0 ? "read" : "bash",
        args: i % 2 === 0 ? { path: `src/module_${i}.ts` } : { command: `echo burst_${i}` },
      }),
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: `burst-${i}`,
        toolName: i % 2 === 0 ? "read" : "bash",
        isError: false,
        result: { content: [{ type: "text", text: `output ${i}` }], details: { exitCode: 0 } },
      }),
    ]).flat(),
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "Finished inspecting all 48 modules." }] },
    }),
  ].join("\n") + "\n";
  const logBytes = Buffer.from(fullLog);

  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 700 }, locale: "en-US", reducedMotion: "no-preference" });
  await context.addInitScript(() => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_collapse_cards_v1", "1");
  });
  const errors = [];
  let page;
  await context.route("**/api/*", async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    if (command === "get_execution_output") {
      const body = route.request().postDataJSON();
      await route.fulfill({ json: { result: {
        runId: body.runId, executionId: body.executionId,
        content: fullLog, startOffset: 0, nextOffset: logBytes.length, totalBytes: logBytes.length,
        complete: true, status: "completed",
      } } });
      return;
    }
    await route.fulfill({ json: { result: {} } });
  });
  page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(`${ui.origin}/__changes?mode=serial&settled=1&bytes=${logBytes.length}`, { waitUntil: "domcontentloaded" });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();
    await expect(page.getByTestId("activity-summary-row")).toHaveCount(1);

    const scrollerHeight = await page.evaluate(() => document.querySelector(".initial-query-scroll").clientHeight);

    // 1. Individual summary strip expand: cap animated wrapper to viewport instead of blasting 0 -> 2400px in 2 frames.
    await page.getByTestId("activity-summary-trigger").first().evaluate(button => {
      window.__singleExpandSamples = [];
      button.click();
      const start = performance.now();
      function tick(now) {
        const cards = document.querySelector('[data-testid="activity-summary-cards"]');
        const wrapper = cards?.parentElement?.parentElement;
        if (wrapper) {
          window.__singleExpandSamples.push({
            h: Math.round(wrapper.getBoundingClientRect().height),
            overflow: wrapper.style.overflow,
          });
        }
        if (now - start < 480) requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    });
    await page.waitForTimeout(520);
    const singleSamples = await page.evaluate(() => window.__singleExpandSamples);
    const animatingSingle = singleSamples.filter(s => s.overflow === "hidden").map(s => s.h);
    const settledSingleHeight = await page.getByTestId("activity-summary-cards").evaluate(cards =>
      cards.parentElement.parentElement.getBoundingClientRect().height);
    assert.ok(settledSingleHeight > 1800, `expected 48 expanded cards to exceed 1800px, got ${settledSingleHeight}`);
    assert.ok(animatingSingle.length >= 6, `expected smooth multi-frame expansion, got ${JSON.stringify(animatingSingle)}`);
    assert.ok(
      Math.max(...animatingSingle) <= scrollerHeight + 60,
      `individual expand must cap animated travel to viewport (${scrollerHeight}px), got ${Math.max(...animatingSingle)}px: ${JSON.stringify(animatingSingle)}`,
    );

    // Collapse the individual strip cleanly before testing global expand.
    await page.getByTestId("activity-summary-trigger").first().click();
    await page.waitForTimeout(450);

    // 2. Global "Expand cards" transition: cap animated track height to viewport and keep bottom-most card stable across handoff.
    await page.getByTestId("collapse-cards-trigger").evaluate(button => {
      window.__globalBurstSamples = [];
      button.click();
      const start = performance.now();
      function tick(now) {
        const track = document.querySelector(".activity-summary-body-track");
        const cards = [...document.querySelectorAll('[data-testid="tool-call-card"]')];
        const lastCard = cards.at(-1);
        window.__globalBurstSamples.push({
          inTransition: !!track,
          trackH: track ? Math.round(track.getBoundingClientRect().height) : null,
          lastCardBottom: lastCard ? Math.round(lastCard.getBoundingClientRect().bottom) : null,
        });
        if (now - start < 520) requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    });
    await page.waitForTimeout(560);
    await expect(page.getByTestId("activity-summary-row")).toHaveCount(0);

    const burstSamples = await page.evaluate(() => window.__globalBurstSamples);
    const trackHeights = burstSamples.filter(s => s.inTransition && s.trackH !== null).map(s => s.trackH);
    assert.ok(trackHeights.length >= 6, `expected multi-frame global expand, got ${JSON.stringify(trackHeights)}`);
    assert.ok(
      Math.max(...trackHeights) <= scrollerHeight + 60,
      `global expand must cap track height to viewport (${scrollerHeight}px), got ${Math.max(...trackHeights)}px: ${JSON.stringify(trackHeights)}`,
    );
    const trackSpan = Math.max(...trackHeights) - Math.min(...trackHeights);
    const maxStep = Math.max(...trackHeights.slice(1).map((h, i) => h - trackHeights[i]));
    assert.ok(
      maxStep < trackSpan * 0.35,
      `global expand jumped too aggressively (${maxStep}px of ${trackSpan}px): ${JSON.stringify(trackHeights)}`,
    );
    // The bottom-most card should stay anchored with zero handoff snap from transition to idle.
    const lastTransitionCardBottom = burstSamples.filter(s => s.inTransition && s.lastCardBottom !== null).at(-1)?.lastCardBottom;
    const settledCardBottom = burstSamples.filter(s => !s.inTransition && s.lastCardBottom !== null).at(-1)?.lastCardBottom;
    assert.ok(
      lastTransitionCardBottom != null && settledCardBottom != null && Math.abs(settledCardBottom - lastTransitionCardBottom) <= 3,
      `global expand snapped at handoff: transition=${lastTransitionCardBottom} settled=${settledCardBottom}`,
    );
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

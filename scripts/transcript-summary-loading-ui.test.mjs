import assert from "node:assert/strict";
import test from "node:test";
import { expect } from "@playwright/test";
import { registerWorkspaceChanges } from "./fixtures/workspace-changes-ui.mjs";

const { ui, fixture } = registerWorkspaceChanges(import.meta.url);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");

test("read images open directly from isolated summaries and detailed tool cards", { timeout: 30_000 }, async () => {
  const piNReadImageId = "a".repeat(40);
  const content = ["before.txt", "shot.png", "after.txt"].flatMap(path => [
    JSON.stringify({ type: "tool_execution_start", toolCallId: path, toolName: "read", args: { path } }),
    JSON.stringify({
      type: "tool_execution_end", toolCallId: path, toolName: "read", isError: false,
      result: { content: path === "shot.png" ? [
        { type: "text", text: "Read image file [image/png]" },
        { type: "image", mimeType: "image/png", omitted: true, piNReadImageId },
      ] : [{ type: "text", text: "ok" }] },
    }),
  ]).join("\n") + "\n";
  const bytes = Buffer.byteLength(content);
  const { page, context, errors } = await fixture(`node&settled=1&bytes=${bytes}`, undefined, undefined,
    ({ runId, executionId, projection }) => ({
      runId, executionId, projection, content, startOffset: 0, nextOffset: bytes, totalBytes: bytes, complete: true, status: "completed",
    }));
  try {
    const requests = [];
    let missing = false;
    await page.route("**/api/get_attachment_image", async route => {
      requests.push(route.request().postDataJSON());
      if (missing) return route.fulfill({ status: 404, json: { error: "Missing snapshot" } });
      await route.fulfill({ contentType: "image/png", body: png });
    });
    const toggle = page.getByTestId("collapse-cards-trigger");
    await toggle.click();
    const summaries = page.getByTestId("activity-summary-trigger");
    await expect(summaries).toHaveCount(3);
    await expect(summaries.nth(1)).toContainText("View image");
    assert.deepEqual(requests, []);
    await summaries.nth(1).click();
    const image = page.locator(".read-image-preview img");
    await expect(image).toHaveJSProperty("naturalWidth", 1);
    await expect(page.getByTestId("tool-call-card")).toHaveCount(0);
    // StrictMode may abort and retry the first request when mounting the preview.
    assert.ok(requests.length > 0);
    for (const request of requests) assert.deepEqual(request, { runId: "changes-run", readImageId: piNReadImageId });
    const url = await image.getAttribute("src");
    await image.click();
    await expect(page.locator(".image-preview-dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await summaries.nth(1).click();
    await expect(image).toHaveCount(0);
    await expect.poll(() => page.evaluate(src => fetch(src).then(() => true, () => false), url)).toBe(false);

    // A missing snapshot must not silently show the workspace file instead.
    missing = true;
    await summaries.nth(1).click();
    await expect(page.locator(".read-image-preview")).toContainText("Unable to load image");
    await summaries.nth(1).click();
    missing = false;
    await toggle.click();
    const card = page.getByTestId("tool-call-card").filter({ hasText: "shot.png" });
    await card.locator(".tool-call-header").click();
    await expect(card.locator(".read-image-preview img")).toHaveJSProperty("naturalWidth", 1);
    await expect(card).toContainText("Read image file [image/png]");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("read images from legacy logs label the current file and retry when reopened", { timeout: 30_000 }, async () => {
  const path = "shots/a#50%?.png";
  const content = [
    JSON.stringify({ type: "tool_execution_start", toolCallId: "read", toolName: "read", args: { path: "@" + path } }),
    JSON.stringify({ type: "tool_execution_end", toolCallId: "read", toolName: "read", isError: false,
      result: { content: [{ type: "image", mimeType: "image/png", omitted: true }] } }),
  ].join("\n") + "\n";
  const bytes = Buffer.byteLength(content);
  const { page, context, errors } = await fixture(`node&settled=1&bytes=${bytes}`, undefined, undefined,
    ({ runId, executionId, projection }) => ({
      runId, executionId, projection, content, startOffset: 0, nextOffset: bytes, totalBytes: bytes, complete: true, status: "completed",
    }));
  try {
    let missing = true;
    const requests = [];
    await page.route("**/api/get_workspace_image", async route => {
      requests.push(route.request().postDataJSON());
      if (missing) return route.fulfill({ status: 404, json: { error: "File not found" } });
      await route.fulfill({ contentType: "image/png", body: png });
    });
    await page.getByTestId("collapse-cards-trigger").click();
    const summary = page.getByTestId("activity-summary-trigger");
    const preview = page.locator(".read-image-preview");
    await summary.click();
    await expect(preview).toContainText("Unable to load image");
    await summary.click();
    await expect(preview).toHaveCount(0);
    missing = false;
    await summary.click();
    await expect(preview.locator("img")).toHaveJSProperty("naturalWidth", 1);
    await expect(preview).toContainText("Preview of current file");
    for (const request of requests) assert.deepEqual(request, { runId: "changes-run", executionId: "execution", path: "@" + path });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("collapsed conversations fetch compact transcripts without tool results and upgrade on demand", { timeout: 30_000 }, async () => {
  const requests = [];
  const compactLog = [
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "" },
          { type: "toolCall", id: "c-1", name: "bash", arguments: { command: "npm test" } },
        ],
      },
    }),
    JSON.stringify({ type: "tool_execution_end", toolCallId: "c-1", toolName: "bash", isError: false }),
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "All tests passed." }] },
    }),
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "thinking", thinking: "" }] },
    }),
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "Final wrap-up." }] },
    }),
  ].join("\n") + "\n";
  const fullLog = [
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Full chain of thought details." },
          { type: "toolCall", id: "c-1", name: "bash", arguments: { command: "npm test" } },
        ],
      },
    }),
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "c-1",
      toolName: "bash",
      isError: false,
      result: { content: [{ type: "text", text: "FULL_TOOL_RESULT_PAYLOAD_OK " + "R".repeat(800) }], details: { exitCode: 0 } },
    }),
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "All tests passed." }] },
    }),
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "thinking", thinking: "FULL_SECOND_THINKING_BODY" }] },
    }),
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "Final wrap-up." }] },
    }),
  ].join("\n") + "\n";
  const fullBytes = Buffer.from(fullLog).length;

  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 850 }, locale: "en-US" });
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
      requests.push({ summaryOnly: Boolean(body.summaryOnly), tail: Boolean(body.tail), limit: body.limit });
      if (body.summaryOnly) {
        await route.fulfill({ json: { result: {
          runId: body.runId, executionId: body.executionId,
          content: compactLog, startOffset: 0, nextOffset: fullBytes, totalBytes: fullBytes,
          complete: true, status: "completed", summaryOnly: true,
        } } });
      } else {
        await new Promise(resolve => setTimeout(resolve, 90));
        await route.fulfill({ json: { result: {
          runId: body.runId, executionId: body.executionId,
          content: fullLog, startOffset: 0, nextOffset: fullBytes, totalBytes: fullBytes,
          complete: true, status: "completed",
        } } });
      }
      return;
    }
    if (command === "get_file_changes") {
      const body = route.request().postDataJSON();
      const summary = await page.evaluate(() => window.changesAudit.summary);
      await route.fulfill({ json: { result: { runId: body.runId, executionId: null, executionIds: body.executionIds ?? null, summary } } });
      return;
    }
    const defaults = { list_files: { files: [] }, list_skills: { skills: [] }, get_merger_prompt: { prompt: "Resolve the conflict." } };
    await route.fulfill({ json: { result: defaults[command] ?? {} } });
  });
  page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(`${ui.origin}/__changes?mode=node&settled=1&bytes=${fullBytes}`, { waitUntil: "domcontentloaded" });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();

    // Opening with cards collapsed fetches ONLY summary-only output (never full tool results)
    // and requests the larger summary history window (1 MiB compacted).
    assert.equal(requests.length, 1);
    assert.equal(requests[0].summaryOnly, true);
    assert.equal(requests[0].limit, 1024 * 1024);
    await expect(page.getByText("All tests passed.")).toBeVisible();
    const summaries = page.getByTestId("activity-summary-trigger");
    await expect(summaries).toHaveCount(2);
    await expect(summaries.nth(0)).toContainText("Ran npm test");
    await expect(summaries.nth(1)).toContainText("Thought");

    // Clicking the thinking-only summary triggers an on-demand full upgrade
    // whose response arrives mid-animation and shifts the thinking block's
    // byte offset. The summary must stay expanded (never expand halfway and
    // snap back closed) and expose the full thinking body.
    await summaries.nth(1).click();
    await expect.poll(() => requests.some(req => !req.summaryOnly)).toBe(true);
    await page.waitForTimeout(320);
    await expect(summaries.nth(1)).toHaveAttribute("aria-expanded", "true");
    const thinkingToggle = page.getByTestId("activity-summary-cards").locator(".thinking-card-header");
    await thinkingToggle.click();
    await expect(page.getByText("FULL_SECOND_THINKING_BODY")).toBeVisible();

    // Expanding the first summary exposes the already-upgraded tool result too.
    await summaries.nth(0).click();
    const toolHeader = page.getByTestId("activity-summary-cards").first().getByTestId("tool-call-card").locator(".tool-call-header");
    await toolHeader.click();
    await expect(page.getByText(/FULL_TOOL_RESULT_PAYLOAD_OK/)).toBeVisible();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("collapsed summary rows with raw ranges hydrate only the clicked group without full-log upgrade", { timeout: 30_000 }, async () => {
  const requests = [];
  const summaryLog = [
    JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "r-call-1",
      toolName: "bash",
      args: { command: "npm test" },
    }),
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "r-call-1",
      toolName: "bash",
      isError: false,
      result: { details: { exitCode: 0 } },
      piNBodyOmitted: true,
      piNRawRange: [100, 1200],
    }),
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "First step done." }] },
    }),
    JSON.stringify({
      type: "message_end",
      piNRawRange: [2000, 3200],
      message: {
        role: "assistant",
        content: [{ type: "thinking", thinking: "", piNBodyOmitted: true, piNThinkingChars: 2400 }],
      },
    }),
    JSON.stringify({ type: "tool_execution_start", toolCallId: "shot", toolName: "read", args: { path: "shot.png" } }),
    JSON.stringify({ type: "tool_execution_end", toolCallId: "shot", toolName: "read",
      result: { content: [{ type: "image", omitted: true, piNReadImageId: "c".repeat(40) }] },
      piNBodyOmitted: true, piNRawRange: [3200, 3800] }),
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "All finished." }] },
    }),
  ].join("\n") + "\n";

  const hydratedByRange = {
    "100:1200": JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "r-call-1",
      toolName: "bash",
      isError: false,
      result: { content: [{ type: "text", text: "TARGETED_BASH_RESULT_OK" }], details: { exitCode: 0 } },
      piNRawRange: [100, 1200],
    }) + "\n",
    "2000:3200": JSON.stringify({
      type: "message_end",
      piNRawRange: [2000, 3200],
      message: { role: "assistant", content: [{ type: "thinking", thinking: "TARGETED_THINKING_BODY_OK" }] },
    }) + "\n",
  };

  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 850 }, locale: "en-US" });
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
      requests.push(body);
      if (Array.isArray(body.ranges)) {
        const content = body.ranges.map(([s, e]) => hydratedByRange[`${s}:${e}`] ?? "").join("");
        await route.fulfill({ json: { result: {
          runId: body.runId, executionId: body.executionId,
          content, startOffset: body.ranges[0][0], nextOffset: body.ranges.at(-1)[1], totalBytes: 5000,
          complete: true, status: "completed", projection: "hydrated",
        } } });
        return;
      }
      await route.fulfill({ json: { result: {
        runId: body.runId, executionId: body.executionId,
        content: summaryLog, startOffset: 0, nextOffset: 5000, totalBytes: 5000,
        complete: true, status: "completed", summaryOnly: true, projection: "summary",
      } } });
      return;
    }
    if (command === "get_file_changes") {
      const summary = await page.evaluate(() => window.changesAudit.summary);
      await route.fulfill({ json: { result: { runId: body.runId, executionId: null, executionIds: body.executionIds ?? null, summary } } });
      return;
    }
    await route.fulfill({ json: { result: { list_files: { files: [] }, list_skills: { skills: [] } }[command] ?? {} } });
  });
  page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(`${ui.origin}/__changes?mode=node&settled=1&bytes=5000`, { waitUntil: "domcontentloaded" });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();

    const summaries = page.getByTestId("activity-summary-trigger");
    await expect(summaries).toHaveCount(3);

    // A compact preview needs the image only, never the omitted result text.
    await page.route("**/api/get_attachment_image", route => route.fulfill({ contentType: "image/png", body: png }));
    const before = requests.length;
    await summaries.nth(2).click();
    await expect(page.locator(".read-image-preview img")).toHaveJSProperty("naturalWidth", 1);
    assert.equal(requests.length, before);
    await summaries.nth(2).click();

    // Expanding the second summary hydrates ONLY [2000, 3200] — never re-fetching full output.
    await summaries.nth(1).click();
    await expect.poll(() => requests.some(req => Array.isArray(req.ranges))).toBe(true);
    assert.equal(requests.some(req => !req.summaryOnly && !req.ranges && req.projection !== "cards"), false,
      "must not upgrade whole execution to raw full log");
    const hydrateReq = requests.find(req => Array.isArray(req.ranges));
    assert.deepEqual(hydrateReq.ranges, [[2000, 3200]]);

    const thinkingHeader = page.getByTestId("activity-summary-cards").locator(".thinking-card-header");
    await thinkingHeader.click();
    await expect(page.getByText("TARGETED_THINKING_BODY_OK")).toBeVisible();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Code Mode groups nested calls inside a summary and loads only the opened result", { timeout: 30_000 }, async () => {
  const parent = { toolCallId: "script", toolName: "codemode" };
  const reads = ["first.md", "second.md"].map((path, index) => ({
    toolName: "read", toolCallId: `script/${index + 1}`, parentToolCallId: parent.toolCallId,
    args: { path }, isError: index === 1, range: index ? [1400, 2400] : [200, 1200],
  }));
  const summary = [
    { type: "tool_execution_start", ...parent, args: { code: "return await Promise.all(tasks)" } },
    ...reads.flatMap(({ range, ...read }) => [
      { type: "tool_execution_start", ...read },
      { type: "tool_execution_end", ...read, piNBodyOmitted: true, piNRawRange: range },
    ]),
    { type: "tool_execution_end", ...parent, result: { details: { piNCalls: { total: 2, failed: 1 } } } },
  ].map(event => JSON.stringify(event)).join("\n") + "\n";
  const requests = [];
  const context = await ui.browser.newContext({ locale: "en-US", reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("pi_n_collapse_cards_v1", "1"));
  const page = await context.newPage();
  await context.route("**/api/*", async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const { runId, executionId, executionIds, ranges, summaryOnly } = route.request().postDataJSON();
    if (command === "get_execution_output") {
      requests.push(ranges ?? (summaryOnly ? "summary" : "full"));
      const content = ranges ? ranges.map(([start]) => {
        const { range, ...read } = reads.find(item => item.range[0] === start);
        return JSON.stringify({ type: "tool_execution_end", ...read, piNRawRange: range,
          result: { content: [{ type: "text", text: `Contents of ${read.args.path}` }] } }) + "\n";
      }).join("") : summary;
      return route.fulfill({ json: { result: { runId, executionId, content, totalBytes: 3000, complete: true,
        status: "completed", startOffset: ranges?.[0][0] ?? 0, nextOffset: ranges?.at(-1)[1] ?? 3000,
        summaryOnly: !ranges, projection: ranges ? "hydrated" : "summary" } } });
    }
    if (command === "get_file_changes") {
      const summary = await page.evaluate(() => window.changesAudit.summary);
      return route.fulfill({ json: { result: { runId, executionIds: executionIds ?? null, executionId: null, summary } } });
    }
    return route.fulfill({ json: { result: {} } });
  });
  try {
    await page.goto(`${ui.origin}/__changes?mode=node&settled=1&bytes=3000`, { waitUntil: "domcontentloaded" });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();
    await page.getByTestId("activity-summary-trigger").click();
    const header = page.locator(".codemode > .tool-call-header");
    const children = page.locator(".codemode-children .tool-call-header");
    await expect(page.getByTestId("tool-call-card")).toHaveCount(1);
    await header.click();
    await expect(children).toHaveCount(2);
    assert.deepEqual(requests, ["summary"]);
    const filter = page.locator(".codemode-filter");
    await filter.click();
    await expect(children).toHaveCount(1);
    await expect(children.first()).toContainText("second.md");
    await children.first().press("Enter");
    await expect(page.getByText("Contents of second.md")).toBeVisible();
    await header.click();
    await expect(children).toHaveCount(0);
    await header.click();
    await expect(filter).toHaveAttribute("aria-pressed", "true");
    await expect(children).toHaveCount(1);
    await filter.click();
    await expect(children.nth(1)).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByText("Contents of second.md")).toBeVisible();
    assert.deepEqual(requests, ["summary", [reads[1].range]]);
  } finally { await context.close(); }
});

for (const source of ["live", "prefetched cards", "cached cards"]) {
  test(`footer toggles preserve replies and Code Mode bars when the ${source} tail is shorter than the summary`, { timeout: 30_000 }, async () => {
    const settled = source !== "live";
    const cached = source === "cached cards";
    const line = event => JSON.stringify(event) + "\n";
    const reply = text => line({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
    const script = { toolCallId: "first-script", toolName: "codemode" };
    const prefix = reply("Checking the files.") + line({ type: "tool_execution_start", ...script, args: { code: "return 42" } })
      + line({ type: "tool_execution_end", ...script });
    // Compact output spans many more raw bytes than one detailed tail page.
    // Keep the tail tall enough that viewport auto-fill won't mask lost history.
    const tailStart = 3 * 1024 * 1024;
    const tail = reply("Later output.\n\n".repeat(60));
    const originalEnd = tailStart + tail.length;
    const thought = { type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "Checking the last result." }] } };
    const range = [originalEnd, originalEnd + line(thought).length];
    const compactBody = line({ type: "message_end", piNRawRange: range, message: { role: "assistant",
      content: [{ type: "thinking", thinking: "", piNBodyOmitted: true }] } });
    let suffix = "";
    const context = await ui.browser.newContext({ locale: "en-US", reducedMotion: cached ? "reduce" : "no-preference" });
    await context.addInitScript(() => localStorage.setItem("pi_n_collapse_cards_v1", "1"));
    await context.route("**/api/*", route => {
      if (!route.request().url().endsWith("/get_execution_output")) return route.fulfill({ json: { result: {} } });
      const { runId, executionId, offset, projection, ranges } = route.request().postDataJSON();
      const totalBytes = suffix ? range[1] + suffix.length : originalEnd;
      const result = { runId, executionId, totalBytes, complete: true, status: settled ? "completed" : "running" };
      if (ranges) {
        assert.deepEqual(ranges, [range]);
        return route.fulfill({ json: { result: { ...result, startOffset: range[0], nextOffset: range[1],
          projection: "hydrated", content: line({ ...thought, piNRawRange: range }) } } });
      }
      const startOffset = offset || (projection === "summary" ? 0 : tailStart);
      const content = (offset ? "" : startOffset === 0 ? prefix + tail : tail)
        + (suffix && startOffset <= originalEnd ? (projection ? compactBody : line(thought)) + suffix : "");
      return route.fulfill({ json: { result: { ...result, projection, startOffset, content, nextOffset: totalBytes } } });
    });
    try {
      const page = await context.newPage();
      await page.goto(`${ui.origin}/__changes?mode=serial&settled=${Number(settled)}&bytes=${originalEnd}`);
      const toggle = page.getByTestId("collapse-cards-trigger");
      const summary = page.getByTestId("activity-summary-trigger");
      const firstReply = page.getByText("Checking the files.");
      await expect(firstReply).toBeVisible();
      await expect(summary).toContainText("Code Mode");
      if (cached) {
        await page.evaluate(async ({ tail, tailStart, originalEnd }) => {
          const { executionTranscriptCache } = await import("/src/services/transcriptCache.ts");
          executionTranscriptCache.set("changes-run:execution:cards", { text: tail, projection: "cards",
            startOffset: tailStart, offset: originalEnd, totalBytes: originalEnd, complete: false, status: "completed" });
        }, { tail, tailStart, originalEnd });
      }
      const detail = page.waitForResponse(response => response.url().endsWith("/get_execution_output")
        && !response.request().postDataJSON().summaryOnly, { timeout: 5_000 });
      await toggle.click();
      await (await detail).finished();
      await expect(summary).toHaveCount(0);
      await expect(firstReply).toBeVisible();
      await expect(page.locator(".codemode > .tool-call-header")).toHaveCount(1);
      if (!settled) {
        // Continue from the retained raw cursor, including an auto-open card
        // whose body must now be loaded from its individual range.
        suffix = reply("All done.");
        await page.evaluate(async totalBytes => {
          const { dispatchOutputAvailableForTest } = await import("/src/services/runtimeEvents.ts");
          dispatchOutputAvailableForTest({ runId: "changes-run", executionId: "execution", totalBytes, settled: false });
        }, range[1] + suffix.length);
        await expect(page.getByText("All done.")).toBeVisible();
        await expect(page.locator(".thinking-markdown")).toContainText("Checking the last result.");
      }
      await toggle.click();
      await expect(summary.first()).toContainText("Code Mode");
      await expect(firstReply).toBeVisible();
    } finally { await context.close(); }
  });
}

test("expanded settled history uses CardShell projection and hydrates large cards on click", { timeout: 30_000 }, async () => {
  const requests = [];
  const cardsShellLog = [
    JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "inline-read",
      toolName: "read",
      args: { path: "README.md" },
    }),
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "inline-read",
      toolName: "read",
      isError: false,
      result: { content: [{ type: "text", text: "INLINE_SMALL_BODY_OK" }] },
    }),
    JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "large-bash",
      toolName: "bash",
      args: { command: "npm run test:all" },
    }),
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "large-bash",
      toolName: "bash",
      isError: false,
      result: { details: { exitCode: 0 } },
      piNBodyOmitted: true,
      piNRawRange: [400, 8400],
      piNSubcommandWarning: true,
    }),
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "Checks completed." }] },
    }),
  ].join("\n") + "\n";

  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 850 }, locale: "en-US" });
  await context.addInitScript(() => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_collapse_cards_v1", "0");
  });
  const errors = [];
  let page;
  await context.route("**/api/*", async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    if (command === "get_execution_output") {
      requests.push(body);
      if (Array.isArray(body.ranges)) {
        await route.fulfill({ json: { result: {
          runId: body.runId, executionId: body.executionId,
          content: JSON.stringify({
            type: "tool_execution_end",
            toolCallId: "large-bash",
            toolName: "bash",
            isError: false,
            result: { content: [{ type: "text", text: "HYDRATED_LARGE_BASH_OUTPUT_OK\nnot ok 1 - detail" }], details: { exitCode: 0 } },
            piNRawRange: [400, 8400],
          }) + "\n",
          startOffset: 400, nextOffset: 8400, totalBytes: 10_000,
          complete: true, status: "completed", projection: "hydrated",
        } } });
        return;
      }
      await route.fulfill({ json: { result: {
        runId: body.runId, executionId: body.executionId,
        content: cardsShellLog, startOffset: 0, nextOffset: 10_000, totalBytes: 10_000,
        complete: true, status: "completed", projection: "cards",
      } } });
      return;
    }
    if (command === "get_file_changes") {
      const summary = await page.evaluate(() => window.changesAudit.summary);
      await route.fulfill({ json: { result: { runId: body.runId, executionId: null, executionIds: body.executionIds ?? null, summary } } });
      return;
    }
    await route.fulfill({ json: { result: { list_files: { files: [] }, list_skills: { skills: [] } }[command] ?? {} } });
  });
  page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(`${ui.origin}/__changes?mode=node&settled=1&bytes=10000`, { waitUntil: "domcontentloaded" });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();

    // Initial load requests projection="cards" with the standard 512 KiB limit.
    assert.equal(requests.length, 1);
    assert.equal(requests[0].projection, "cards");
    assert.equal(requests[0].limit, 512 * 1024);

    // The omitted bash card still displays its warning badge from shell metadata before hydration.
    const cards = page.getByTestId("tool-call-card");
    await expect(cards).toHaveCount(2);
    await expect(cards.nth(1)).toHaveClass(/warning/);

    // Clicking the small inline card opens immediately with zero extra network calls.
    await cards.nth(0).locator(".tool-call-header").click();
    await expect(page.getByText("INLINE_SMALL_BODY_OK")).toBeVisible();
    assert.equal(requests.length, 1);

    // Clicking the large omitted card hydrates ONLY [400, 8400] and renders its full output.
    await cards.nth(1).locator(".tool-call-header").click();
    await expect.poll(() => requests.some(req => Array.isArray(req.ranges))).toBe(true);
    assert.deepEqual(requests.find(req => Array.isArray(req.ranges)).ranges, [[400, 8400]]);
    await expect(page.getByText(/HYDRATED_LARGE_BASH_OUTPUT_OK/)).toBeVisible();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("already-expanded running tool card inside a collapsed summary auto-hydrates its omitted result on completion", { timeout: 30_000 },
  () => checkRunningToolResult(false));

test("Code Mode reopens a nested result that arrived while the script was folded", { timeout: 30_000 },
  () => checkRunningToolResult(true));

async function checkRunningToolResult(nested) {
  const parent = nested ? { parentToolCallId: "script" } : {};
  const step1Summary = [
    JSON.stringify({ type: "tool_execution_start", toolCallId: "hyd-t1", toolName: "bash", args: { command: "echo first" } }),
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "hyd-t1",
      toolName: "bash",
      isError: false,
      result: { details: { exitCode: 0 } },
      piNBodyOmitted: true,
      piNRawRange: [100, 220],
    }),
    ...(nested ? [JSON.stringify({ type: "tool_execution_start", toolCallId: "script", toolName: "codemode",
      args: { code: "return await tools.bash({ command: 'npm run verify' })" } })] : []),
    JSON.stringify({ type: "tool_execution_start", ...parent, toolCallId: "hyd-t2", toolName: "bash", args: { command: "npm run verify" } }),
  ].join("\n") + "\n";
  const step2Suffix = JSON.stringify({
    type: "tool_execution_end",
    ...parent, toolCallId: "hyd-t2",
    toolName: "bash",
    isError: false,
    result: { details: { exitCode: 0 } },
    piNBodyOmitted: true,
    piNRawRange: [300, 480],
  }) + "\n";

  let stage = 1;
  const hydratedRanges = [];
  const context = await ui.browser.newContext({ viewport: { width: 1280, height: 700 }, locale: "en-US" });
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
      if (Array.isArray(body.ranges)) {
        hydratedRanges.push(body.ranges);
        const lines = [];
        for (const [start] of body.ranges) {
          if (start === 100) {
            lines.push(JSON.stringify({
              type: "tool_execution_end",
              toolCallId: "hyd-t1",
              toolName: "bash",
              isError: false,
              result: { content: [{ type: "text", text: "HYDRATED_T1_BODY" }], details: { exitCode: 0 } },
              piNRawRange: [100, 220],
            }));
          } else if (start === 300) {
            lines.push(JSON.stringify({
              type: "tool_execution_end",
              ...parent, toolCallId: "hyd-t2",
              toolName: "bash",
              isError: false,
              result: { content: [{ type: "text", text: "HYDRATED_T2_LIVE_RESULT_OK" }], details: { exitCode: 0 } },
              piNRawRange: [300, 480],
            }));
          }
        }
        await route.fulfill({ json: { result: {
          runId: body.runId, executionId: body.executionId,
          content: lines.join("\n") + "\n",
          startOffset: body.ranges[0][0], nextOffset: body.ranges.at(-1)[1], totalBytes: stage === 1 ? 260 : 500,
          complete: true, status: "running", projection: "hydrated",
        } } });
        return;
      }
      const totalBytes = stage === 1 ? 260 : 500;
      const startOffset = body.tail ? 0 : (body.offset ?? 0);
      const content = startOffset === 0
        ? (stage === 1 ? step1Summary : step1Summary + step2Suffix)
        : (stage === 2 && startOffset === 260 ? step2Suffix : "");
      await route.fulfill({ json: { result: {
        runId: body.runId, executionId: body.executionId,
        content,
        startOffset, nextOffset: totalBytes, totalBytes,
        complete: true, status: "running", summaryOnly: true, projection: "summary",
      } } });
      return;
    }
    if (command === "get_file_changes") {
      const summary = await page.evaluate(() => window.changesAudit.summary);
      await route.fulfill({ json: { result: { runId: body.runId, executionId: null, executionIds: body.executionIds ?? null, summary } } });
      return;
    }
    await route.fulfill({ json: { result: {} } });
  });
  page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(`${ui.origin}/__changes?mode=serial&settled=0&bytes=260`, { waitUntil: "domcontentloaded" });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();

    const trigger = page.getByTestId("activity-summary-trigger").first();
    await trigger.click();
    await page.waitForTimeout(320);

    const toolCards = page.getByTestId("activity-summary-cards").getByTestId("tool-call-card");
    await expect(toolCards).toHaveCount(2);

    // Open the currently running second tool card before its result arrives.
    const scriptHeader = page.locator(".codemode > .tool-call-header");
    if (nested) await scriptHeader.click();
    const secondTool = nested ? page.locator(".nested-call") : toolCards.nth(1);
    const tool2Header = secondTool.locator(".tool-call-header");
    await tool2Header.click();
    await page.waitForTimeout(260);
    await expect(tool2Header).toHaveAttribute("aria-expanded", "true");

    if (nested) {
      await expect(scriptHeader).toContainText("1 running");
      await scriptHeader.click();
      await expect(tool2Header).toHaveCount(0);
    }

    // Now tool 2 completes in summary projection with piNBodyOmitted + piNRawRange.
    stage = 2;
    await page.evaluate(() => window.changesAudit.update());

    if (nested) {
      await expect(scriptHeader).not.toContainText("1 running");
      assert.ok(!hydratedRanges.flat().some(([start]) => start === 300));
      await scriptHeader.click();
    }
    await expect(tool2Header).toHaveAttribute("aria-expanded", "true");
    await expect(secondTool).toContainText("HYDRATED_T2_LIVE_RESULT_OK");
    assert.ok(hydratedRanges.some(ranges => ranges.some(([start, end]) => start === 300 && end === 480)),
      `expected targeted range hydration for completed running tool: ${JSON.stringify(hydratedRanges)}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

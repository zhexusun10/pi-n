import { runFixture, workerActivity } from "./fixtures/run-snapshot.ts";
import { fixtureEpoch, routeFixtureApi } from "./fixtures/ui-api.mjs";
import assert from "node:assert/strict";
import { fixtureExecutionPage, fixtureFileChanges } from "./fixtures/current-api.mjs";
import test, { before, after } from "node:test";
import { expect } from "@playwright/test";
import { connectOrLaunchBrowser } from "./fixtures/ui-browser.mjs";
import { createServer } from "vite";

let server, browser, origin;
before(async () => {
  server = await createServer({ cacheDir: "node_modules/.vite-steer-order", server: { host: "127.0.0.1", port: 0, strictPort: false, open: false, hmr: false, watch: null },
    plugins: [{ name: "steer-order", configureServer(vite) {
      vite.middlewares.use(async (req, res, next) => {
        if (!req.url.startsWith("/__steer")) return next();
        res.setHeader("Content-Type", "text/html");
        res.end(await vite.transformIndexHtml(req.url, '<html><body><div id="root"></div><script type="module" src="/scripts/fixtures/steer-order.tsx"></script></body></html>'));
      });
    } }] });
  await server.listen();
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await connectOrLaunchBrowser();
});
after(async () => { await browser?.close(); server?.httpServer?.closeAllConnections?.(); await server?.close(); });

async function fixturePage(context) {
  const page = await context.newPage();
  await page.route("**/api/get_file_changes", route =>
    route.fulfill({ json: { result: fixtureFileChanges(route.request().postDataJSON()) } }));
  await page.route("**/api/get_execution_output", async route => {
    if (new URL(page.url()).searchParams.get("paged") === "true") return route.fallback();
    const snapshot = await page.evaluate(() => window.steerAudit.snapshot());
    return route.fulfill({ json: { result: fixtureExecutionPage(route.request().postDataJSON(), [snapshot]) } });
  });
  return page;
}

for (const behavior of ["followUp", "steer"]) {
  test(`Ctrl+Enter interrupts without changing ${behavior} for normal Enter`, async () => {
    const context = await browser.newContext();
    try {
      await context.addInitScript(value => {
        localStorage.setItem("pi_n_streaming_behavior_v1", value);
        window.__TAURI_INTERNALS__ = { invoke: async () => location.origin };
      }, behavior);
      await routeFixtureApi(context, route => route.fulfill({ json: { result: {} } }));
      const page = await fixturePage(context);
      await page.goto(`${origin}/__steer?mode=graph`);
      const input = page.locator(".pane-bottom-chat textarea").first();
      for (const key of ["Control+Enter", "Enter"]) {
        await input.fill(key);
        await input.press(key);
        await expect(input).toHaveValue("");
      }
      assert.deepEqual(await page.evaluate(() => window.steerAudit.submissions.map(({ mode, interrupt }) => [mode, interrupt])),
        [["steer", true], [behavior, false]]);
    } finally { await context.close(); }
  });
}

function withdrawSnapshot(events, cursor) {
  return {
    ...runFixture("steer-run", cursor, workerActivity),
    phase: "running",
    approved: true,
    paused: false,
    base: "",
    feedbackCounts: {},
    originalGoal: "Original task", graph: { nodes: [{ id: "task", task: "Original task" }], edges: [] },
    config: null,
    plan: null,
    nodes: { task: { status: "running", revision: 1, instruction: "", error: null } },
    executions: [{ id: "exec", node: "task", status: "running", completedAt: null }],
    events,
  };
}

for (const mode of ["serial", "graph"]) {
  const platform = mode === "graph" ? "Windows" : "macOS";
  test(`${mode}: Alt+Q restores only queued messages and Alt+S sends an interruption on ${platform}`, { timeout: 30_000 }, async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript(platform => {
      localStorage.setItem("pi_n_language_v1", "en");
      Object.defineProperty(navigator, "userAgentData", { value: { platform } });
      window.__TAURI_INTERNALS__ = { invoke: async () => location.origin };
    }, platform);
    let withdrawals = 0;
    let fail = false;
    let failedRequest;
    const lookups = [];
    let events = [];
    await routeFixtureApi(context, async route => {
      const body = route.request().postDataJSON();
      if (body?.operation === "withdraw") {
        withdrawals++;
        assert.equal(body.runId, "steer-run");
        assert.equal(body.node, "task");
        assert.equal(body.executionId, "exec");
        if (fail) {
          failedRequest = body;
          return route.fulfill({ status: 500, json: { error: "Cannot withdraw" } });
        }
        return route.fulfill({ json: { result: { executionId: "exec", messages: withdrawals === 1 ? [{ text: "SAME" }] : [],
          snapshot: withdrawSnapshot([...events, { type: "node_steer_status", sequence: 5, timestamp: 5,
            execution_id: "exec", request_id: events[2].request_id, status: "withdrawn" }], 5) } } });
      }
      if (body?.operation === "recover_withdrawal") {
        lookups.push(body);
        assert.equal(route.request().headers()["x-pi-n-operation"], undefined);
        if (lookups.length === 1) return route.fulfill({ status: 409,
          json: { errorInfo: { code: "OPERATION_OUTCOME_UNKNOWN", retryable: false } } });
        return route.fulfill({ status: 409, json: { error: "Cannot withdraw",
          errorInfo: { code: "CONFLICT", message: "Cannot withdraw", retryable: false } } });
      }
      return route.fulfill({ json: { result: {} } });
    });
    const page = await fixturePage(context);
    const errors = [];
    page.on("pageerror", error => errors.push(String(error)));
    try {
      await page.goto(`${origin}/__steer?mode=${mode}`);
      await page.getByText("OUTPUT BEFORE STEER", { exact: true }).waitFor();
      const input = page.locator(".pane-bottom-chat textarea").first();
      const bubbles = page.locator(".chat-bubble-user", { hasText: "SAME" });
      for (let i = 0; i < 2; i++) {
        await input.fill("SAME"); await input.press("Enter");
        await expect(input).toHaveValue("");
        await expect(input).toBeFocused();
      }
      await expect(bubbles).toHaveCount(2);
      events = await page.evaluate(() => window.steerAudit.events);
      assert.equal(new Set(events.map(event => event.request_id)).size, 2);
      const expectedModifier = platform === "macOS" ? "Option" : "Alt";
      const actions = page.locator(".queued-steer-message .chat-bubble-tools").first();
      await expect(actions.getByRole("button", { name: "Recall this message to the composer" })).toHaveAttribute("title", `Recall queued messages (${expectedModifier} + Q)`);
      await expect(actions.getByRole("button", { name: "Interrupt and send this message" })).toHaveAttribute("title", `Interrupt tools and send (${expectedModifier} + S)`);
      await page.evaluate(id => window.steerAudit.consume("SAME", id), events[0].request_id);
      await page.getByText("OUTPUT AFTER STEER", { exact: true }).waitFor();
      await input.fill("EXISTING DRAFT");
      await input.evaluate(element => element.blur());
      // Option+Q / Alt+Q must recall queued messages on every platform even
      // when the composer is blurred (not only on Windows WebView2).
      await page.keyboard.press("Alt+q");
      await expect(input).toHaveValue("EXISTING DRAFT\n\nSAME");
      await expect(input).toBeFocused();
      await expect(bubbles).toHaveCount(1);
      await input.press("Alt+q");
      await expect(input).toBeEnabled();
      assert.equal(withdrawals, 2);
      await expect(input).toHaveValue("EXISTING DRAFT\n\nSAME");
      fail = true;
      await input.press("Alt+q");
      await expect.poll(() => lookups.length).toBe(1);
      await expect(input).toBeEnabled();
      await expect(page.locator(".prompt-command-notice.is-error")).toHaveCount(0);
      assert.equal(withdrawals, 3, "an uncertain withdrawal is never resubmitted");
      assert.deepEqual(lookups, [{ ...failedRequest, operation: "recover_withdrawal" }]);
      await expect(input).toHaveValue("EXISTING DRAFT\n\nSAME");
      // A new explicit action still reports a definite conflict.
      await input.press("Alt+q");
      await page.getByText("Cannot withdraw", { exact: true }).waitFor();
      assert.equal(withdrawals, 4);
      assert.notEqual(lookups[1].requestId, lookups[0].requestId);
      await expect(input).toHaveValue("EXISTING DRAFT\n\nSAME");
      await expect(bubbles).toHaveCount(1);
      await input.fill("");
      await input.press("Alt+s");
      assert.equal(await page.evaluate(() => window.steerAudit.submissions.length), 2, "empty draft with no unread queue does nothing");
      await input.fill("SAME");
      await input.evaluate(element => element.blur());
      await expect(input).not.toBeFocused();
      const body = page.locator("body");
      // With macOS Pinyin, WebKit can report keyCode 229 even when an Option
      // shortcut is no longer composing. The physical code still identifies it.
      const shortcut = platform === "macOS"
        ? { key: "ß", code: "KeyS", altKey: true, keyCode: 229 }
        : { key: "s", code: "KeyS", altKey: true };
      const pressInterrupt = () => platform === "macOS"
        ? body.dispatchEvent("keydown", shortcut)
        : page.keyboard.press("Alt+s");
      for (const extra of [{ repeat: true }, { isComposing: true }]) {
        await body.dispatchEvent("keydown", { ...shortcut, ...extra });
      }
      await page.evaluate(() => {
        const dialog = document.createElement("div");
        dialog.setAttribute("role", "dialog");
        document.body.append(dialog);
      });
      await pressInterrupt();
      await page.getByRole("dialog").evaluate(element => element.remove());
      await expect(input).toHaveValue("SAME");
      // WebView2 forwards the native accelerator as a synthetic DOM event.
      await body.dispatchEvent("keydown", shortcut);
      await expect(input).toHaveValue("");
      assert.deepEqual(await page.evaluate(() => window.steerAudit.submissions.map(item => item.interrupt)), [false, false, true]);
      await expect(bubbles).toHaveCount(2);
      await page.evaluate(() => window.steerAudit.consume("SAME", window.steerAudit.events.at(-1).request_id));
      await expect(page.getByText("OUTPUT AFTER STEER", { exact: true })).toHaveCount(2);
      await expect(bubbles).toHaveCount(2, { timeout: 3000 });
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  if (platform === "Windows") test("WebView2: recover a missing Alt+S keydown without resending on release", async () => {
    const context = await browser.newContext();
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "userAgentData", { value: { platform: "Windows" } });
      window.__TAURI_INTERNALS__ = { invoke: async () => location.origin };
    });
    await routeFixtureApi(context, route => route.fulfill({ json: { result: {} } }));
    const page = await fixturePage(context);
    try {
      await page.goto(`${origin}/__steer?mode=${mode}`);
      const input = page.locator(".pane-bottom-chat textarea").first();
      const alt = { key: "Alt", code: "AltLeft", altKey: true };
      const s = { key: "s", code: "KeyS", altKey: true };
      await input.fill("missing keydown");
      await input.dispatchEvent("keyup", s); // An unpaired release is not a shortcut.
      await expect(input).toHaveValue("missing keydown");
      await input.dispatchEvent("keydown", alt);
      await input.dispatchEvent("keyup", s);
      await expect(input).toHaveValue("");
      await input.fill("forwarded keydown");
      await input.dispatchEvent("keydown", alt);
      await input.dispatchEvent("keydown", s);
      await expect(input).toHaveValue("");
      await input.fill("keep this draft");
      await input.dispatchEvent("keyup", s);
      await expect(input).toHaveValue("keep this draft");
      assert.deepEqual(await page.evaluate(() => window.steerAudit.submissions.map(({ text, interrupt }) => [text, interrupt])),
        [["missing keydown", true], ["forwarded keydown", true]]);
    } finally { await context.close(); }
  });

  test(`${mode}: Alt+S with an empty composer sends only the oldest unread queued message`, { timeout: 30_000 }, async () => {
    const context = await browser.newContext();
    await context.addInitScript(platform => {
      localStorage.setItem("pi_n_language_v1", "en");
      Object.defineProperty(navigator, "userAgentData", { value: { platform } });
    }, platform);
    const page = await fixturePage(context);
    const sent = [];
    let cursor = 8; // Three queued steers and the priority draft each have a submission and a status.
    let events = [];
    await routeFixtureApi(context, async route => {
      if (!route.request().url().endsWith("/composer_command")) return route.fallback();
      const { operation, queuedMessageId, node, runId } = route.request().postDataJSON();
      if (operation !== "send_queued") return route.fulfill({ json: { result: {} } });
      sent.push([queuedMessageId, node, runId]);
      await page.evaluate(id => window.steerAudit.consume("SAME", id), queuedMessageId);
      return route.fulfill({ json: { result: { executionId: "exec", snapshot: withdrawSnapshot(events, ++cursor), messages: [] } } });
    });
    try {
      await page.goto(`${origin}/__steer?mode=${mode}`);
      const input = page.locator(".pane-bottom-chat textarea").first();
      const queued = page.getByRole("button", { name: "Interrupt and send this message" });
      for (let i = 0; i < 3; i++) {
        await input.fill("SAME"); await input.press("Enter"); await expect(input).toHaveValue("");
      }
      events = await page.evaluate(() => window.steerAudit.events);
      await page.evaluate(id => window.steerAudit.consume("SAME", id), events[0].request_id);
      await expect(queued).toHaveCount(2);
      // A draft takes priority; the shortcut must not also promote a queue entry.
      await input.fill("draft first"); await input.press("Alt+s"); await expect(input).toHaveValue("");
      assert.deepEqual(sent, []);
      events = await page.evaluate(() => window.steerAudit.events);
      await page.evaluate(id => window.steerAudit.consume("draft first", id), events[6].request_id);
      await expect(queued).toHaveCount(2);
      await input.evaluate(el => el.blur());
      await page.keyboard.press("Alt+s");
      await expect(queued).toHaveCount(1);
      await input.press("Alt+s");
      await expect(queued).toHaveCount(0);
      await input.press("Alt+s");
      assert.deepEqual(sent, events.filter(e => e.type === "steered").slice(1, 3).map(e => [e.request_id, "task", "steer-run"]));
      assert.equal(await page.evaluate(() => window.steerAudit.submissions.length), 4, "never re-submit the queued text");
    } finally { await context.close(); }
  });

  test(`${mode}: always-visible queue actions target one message without replacing the draft`, { timeout: 30_000 }, async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
    const page = await fixturePage(context);
    const requests = [];
    let events = [];
    await routeFixtureApi(context, async route => {
      if (!route.request().url().endsWith("/composer_command")) return route.fallback();
      const body = route.request().postDataJSON();
      assert.equal(body.executionId, "exec");
      const headers = route.request().headers();
      if (body.operation === "send_queued") {
        assert.equal(headers["x-pi-n-operation"]?.split(":")[0], fixtureEpoch);
      } else {
        assert.equal(body.operation, "withdraw");
        assert.equal(headers["x-pi-n-operation"], undefined, "withdrawal has its own business receipt");
        assert.match(body.requestId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
      }
      requests.push([body.operation, body.queuedMessageId, body.node]);
      const match = events.find(event => event.request_id === body.queuedMessageId);
      assert.ok(match, "actions must include the selected steer identity");
      if (body.operation === "send_queued") {
        await page.evaluate(id => window.steerAudit.consume("SAME", id), body.queuedMessageId);
      } else {
        events = [...events, { type: "node_steer_status", sequence: 7, timestamp: 7, execution_id: "exec", request_id: match.request_id, status: "withdrawn" }];
      }
      return route.fulfill({ json: { result: { executionId: "exec", snapshot: withdrawSnapshot(events, body.operation === "withdraw" ? 7 : 6),
        messages: body.operation === "withdraw" ? [{ text: "SAME" }] : [] } } });
    });
    try {
      await page.goto(`${origin}/__steer?mode=${mode}`);
      const input = page.locator(".pane-bottom-chat textarea").first();
      const bubbles = page.locator(".queued-steer-message", { hasText: "SAME" });
      for (let i = 0; i < 3; i++) {
        await input.fill("SAME"); await input.press("Enter");
        await expect(input).toHaveValue("");
      }
      await expect(bubbles).toHaveCount(3);
      events = await page.evaluate(() => window.steerAudit.events);
      await input.fill("KEEP MY DRAFT");
      const target = bubbles.nth(1);
      const send = target.getByRole("button", { name: "Interrupt and send this message" });
      const recall = target.getByRole("button", { name: "Recall this message to the composer" });
      const bubble = target.locator(".chat-bubble-user");
      const status = target.locator(".chat-message-queue-status");
      const copy = target.locator(".chat-message-copy-btn");
      await page.mouse.move(0, 0);
      await expect(copy).toHaveCSS("opacity", "0");
      for (const control of [send, recall, status]) await expect(control).toHaveCSS("opacity", "1");
      await expect(status).toHaveText("Queued");
      await expect(status.locator("svg")).toBeVisible();
      await expect(target.locator(".planner-steer-state")).toHaveCount(0);
      const [message, left, right, clock] = await Promise.all([bubble, send, recall, status].map(el => el.boundingBox()));
      assert.ok(left.y >= message.y + message.height && left.y === right.y && left.x < right.x);
      assert.ok(right.x + right.width <= clock.x && Math.abs(right.y + right.height / 2 - clock.y - clock.height / 2) < 1);
      await bubble.hover();
      await expect(copy).toHaveCSS("opacity", "1");
      assert.deepEqual(await status.boundingBox(), clock, "hover does not shift the queue status");
      await send.click();
      await expect(bubbles).toHaveCount(2);
      await expect(input).toHaveValue("KEEP MY DRAFT");
      await bubbles.first().getByRole("button", { name: "Recall this message to the composer" }).click();
      await expect(input).toHaveValue("KEEP MY DRAFT\n\nSAME");
      await expect(bubbles).toHaveCount(1);
      assert.deepEqual(requests, [["send_queued", events[2].request_id, "task"], ["withdraw", events[0].request_id, "task"]]);
      assert.equal(await page.evaluate(() => window.steerAudit.submissions.length), 3, "queue actions don't submit the composer draft");
    } finally { await context.close(); }
  });

  test(`${mode}: withdrawal preserves image inputs and ignores composing/repeated shortcuts`, { timeout: 30_000 }, async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript(platform => {
      Object.defineProperty(navigator, "userAgentData", { value: { platform } });
    }, platform);
    const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", name: "image.png" };
    let withdrawals = 0;
    await routeFixtureApi(context, route => {
      const body = route.request().postDataJSON();
      if (body?.operation === "withdraw") {
        withdrawals++;
        return route.fulfill({ json: { result: { executionId: "exec", messages: [{ text: "inspect queued image", images: [image] }], snapshot: withdrawSnapshot([], 5) } } });
      }
      return route.fulfill({ json: { result: {} } });
    });
    const page = await fixturePage(context);
    try {
      await page.goto(`${origin}/__steer?mode=${mode}`);
      const input = page.locator(".pane-bottom-chat textarea").first();
      await input.fill("draft");
      for (const extra of [{ isComposing: true }, { repeat: true }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }]) {
        for (const code of ["KeyQ", "KeyS"]) await input.dispatchEvent("keydown", { key: code.at(-1).toLowerCase(), code, altKey: true, ...extra });
      }
      assert.equal(withdrawals, 0);
      assert.equal(await page.evaluate(() => window.steerAudit.submissions.length), 0);
      // macOS Option changes the printable key, but the physical chord remains Alt+Q.
      const optionQ = { key: "œ", code: "KeyQ", altKey: true };
      const optionS = { key: "ß", code: "KeyS", altKey: true };
      await input.dispatchEvent("keydown", optionQ);
      await expect(input).toHaveValue("draft\n\ninspect queued image");
      await expect(page.locator(".prompt-box-preview-img")).toHaveCount(1);
      await input.dispatchEvent("compositionstart");
      await input.dispatchEvent("keydown", { ...optionS, keyCode: 229 });
      assert.equal(await page.evaluate(() => window.steerAudit.submissions.length), 0);
      await input.dispatchEvent("compositionend");
      if (platform === "Windows") {
        await input.dispatchEvent("keydown", { key: "Process", code: "Unidentified", altKey: true, keyCode: 229 });
        assert.equal(await page.evaluate(() => window.steerAudit.submissions.length), 0);
      }
      await input.dispatchEvent("keydown", { ...optionS, key: platform === "macOS" ? "ß" : "Process", keyCode: 229 });
      await expect(input).toHaveValue("");
      assert.deepEqual(await page.evaluate(() => window.steerAudit.submissions[0]), {
        text: "draft\n\ninspect queued image", mode: "steer", interrupt: true, images: [image],
      });
      await expect(page.locator(".prompt-box-preview-img")).toHaveCount(0);
    } finally { await context.close(); }
  });

  for (const mixed of [false, true]) test(`${mode}: in-flight recall survives view changes and image-only resend (new file: ${mixed})`, { timeout: 30_000 }, async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
    const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", name: "image.png" };
    let pending;
    let requests = 0;
    await routeFixtureApi(context, route => {
      if (route.request().postDataJSON()?.operation === "withdraw") { pending = route; requests++; return; }
      return route.fulfill({ json: { result: {} } });
    });
    const page = await fixturePage(context);
    const errors = [];
    page.on("pageerror", error => errors.push(String(error)));
    try {
      await page.goto(`${origin}/__steer?mode=${mode}`);
      const input = page.locator(".pane-bottom-chat textarea").first();
      await input.fill("existing draft");
      await input.press("Alt+q");
      await expect.poll(() => requests).toBe(1);
      await page.getByRole("button", { name: "Toggle view" }).click();
      await expect(input).toHaveCount(0);
      await page.getByRole("button", { name: "Toggle view" }).click();
      await expect(input).toBeDisabled();
      await pending.fulfill({ json: { result: { executionId: "exec", messages: [{ text: "recalled image", images: [image] }], snapshot: withdrawSnapshot([], 5) } } });
      await expect(input).toHaveValue("existing draft\n\nrecalled image");
      await expect(input).toBeEnabled();
      await expect(page.locator(".prompt-box-preview-img")).toHaveCount(1);
      // A second navigation must preserve the already-restored attachment too.
      await page.getByRole("button", { name: "Toggle view" }).click();
      await page.getByRole("button", { name: "Toggle view" }).click();
      await expect(input).toHaveValue("existing draft\n\nrecalled image");
      await expect(page.locator(".prompt-box-preview-img")).toHaveCount(1);
      await input.fill("");
      await expect(page.locator(".prompt-box-preview-img")).toHaveCount(1);
      const added = { type: "image", name: "new.gif", mimeType: "image/gif", data: "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" };
      if (mixed) await page.locator('input[type="file"]').first().setInputFiles({
        name: added.name, mimeType: added.mimeType, buffer: Buffer.from(added.data, "base64"),
      });
      const images = mixed ? [added, image] : [image];
      const previews = page.locator(".prompt-box-preview-img");
      await expect(previews).toHaveCount(images.length);
      const order = await previews.evaluateAll(items => items.map(img => img.alt));
      assert.deepEqual(order, images.map(item => item.name));
      await input.press("Alt+s");
      await expect.poll(() => page.evaluate(() => window.steerAudit.submissions.length)).toBe(1);
      assert.deepEqual(await page.evaluate(() => window.steerAudit.submissions[0]), {
        text: "", images, mode: "steer", interrupt: true,
      });
      await expect(page.locator(".prompt-box-preview-img")).toHaveCount(0);
      const thumbnail = page.locator("img.chat-user-img");
      await expect(thumbnail).toHaveCount(images.length);
      await page.evaluate(() => window.steerAudit.consume("", window.steerAudit.snapshot().events.at(-1).request_id));
      await page.getByText("OUTPUT AFTER STEER", { exact: true }).waitFor();
      await expect(thumbnail).toHaveCount(images.length);
      assert.deepEqual(await thumbnail.evaluateAll(items => items.map(img => img.alt)), order);
      await expect(page.locator(".chat-message-row.user", { has: thumbnail }).locator(".chat-bubble-user")).toHaveCount(0);
      assert.equal(requests, 1);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  test(`${mode}: an unread steer follows output while its final page arrives after settlement`, { timeout: 30_000 }, async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
    await routeFixtureApi(context, route => route.fulfill({ json: { result: {} } }));
    const page = await fixturePage(context);
    const errors = [];
    let releaseTerminal;
    const terminalPage = new Promise(resolve => { releaseTerminal = resolve; });
    await page.route("**/api/get_execution_output", async route => {
      if (await page.evaluate(() => window.steerAudit.snapshot().executions[0].status === "completed")) await terminalPage;
      return route.fallback();
    });
    page.on("pageerror", error => errors.push(String(error)));
    try {
      await page.goto(`${origin}/__steer?mode=${mode}`);
      const output = page.getByText("OUTPUT BEFORE STEER", { exact: true });
      await output.waitFor();
      const input = page.locator(".pane-bottom-chat textarea").first();
      await input.fill("STEER MARKER");
      await input.press("Enter");
      const steer = page.locator(".chat-bubble-user", { hasText: "STEER MARKER" });
      await steer.waitFor();
      assert.equal(await steer.evaluate(element => !element.closest(".serial-execution-panel")), true,
        "an unread steer keeps the conversation column spacing instead of nesting inside the execution panel");
      const follows = () => page.evaluate(() => {
        const output = [...document.querySelectorAll("*")].find(e => e.textContent === "OUTPUT BEFORE STEER");
        const steer = [...document.querySelectorAll(".chat-bubble-user")].find(e => e.textContent.includes("STEER MARKER"));
        return !!output && !!steer && !!(output.compareDocumentPosition(steer) & Node.DOCUMENT_POSITION_FOLLOWING);
      });
      assert.equal(await follows(), true);
      // Commit the final bytes with settlement; delay only their API delivery.
      await page.evaluate(() => { window.steerAudit.consume("STEER MARKER", window.steerAudit.events.at(-1).request_id); window.steerAudit.settle(); });
      await page.waitForTimeout(100);
      assert.equal(await follows(), true, "settlement must not move the pending steer above output");
      releaseTerminal();
      await page.getByText("OUTPUT AFTER STEER", { exact: true }).waitFor();
      assert.equal(await steer.count(), 1, "the inline turn replaces the pending card");
      assert.equal(await follows(), true);
      assert.deepEqual(errors, []);
    } finally { releaseTerminal(); await context.close(); }
  });

  test(`${mode}: a consumed steer renders once after a settled reload`, { timeout: 30_000 }, async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
    await routeFixtureApi(context, route => route.fulfill({ json: { result: {} } }));
    const page = await fixturePage(context);
    const errors = [];
    page.on("pageerror", error => errors.push(String(error)));
    try {
      await page.goto(`${origin}/__steer?mode=${mode}&presettled=true`);
      await page.getByText("OUTPUT AFTER STEER", { exact: true }).waitFor();
      const bubble = page.locator(".chat-bubble-user", { hasText: "CONSUMED STEER" });
      await bubble.waitFor();
      await page.waitForTimeout(300);
      assert.equal(await bubble.count(), 1, "the parsed inline turn must not also render as an outer fallback card");
      const row = page.locator(".chat-message-row.user", { hasText: "CONSUMED STEER" });
      assert.equal(await row.count(), 1);
      const metrics = await row.evaluate(element => {
        const style = getComputedStyle(element);
        const list = element.closest(".virtualized-transcript-container");
        return {
          marginTop: style.marginTop, marginBottom: style.marginBottom,
          inline: element.classList.contains("planner-user-turn"),
          inTranscript: !!list && !!list.closest("[data-execution-id]"),
          listGap: list ? getComputedStyle(list.querySelector(".transcript-scroll-area")?.firstElementChild ?? list).gap : "",
        };
      });
      assert.equal(metrics.inline, true);
      assert.equal(metrics.inTranscript, true);
      // 30px margin + the 10px list gap keeps the same 40px above the turn as
      // the 28px margin + 12px conversation gap used outside the transcript.
      assert.equal(metrics.marginTop, "30px");
      assert.equal(metrics.marginBottom, "16px");
      assert.equal(metrics.listGap, "10px");
      const reply = page.locator(".chat-message-assistant", { hasText: "OUTPUT AFTER STEER" });
      const before = await reply.boundingBox();
      await bubble.hover();
      const [message, tools, after] = await Promise.all([bubble, row.locator(".chat-bubble-tools"), reply].map(el => el.boundingBox()));
      assert.equal(after.y, before.y, "revealing actions must not move the reply");
      assert.ok(tools.y + tools.height <= after.y + 1, "actions must not overlap the reply");
      assert.ok(after.y - message.y - message.height <= 32, "the toolbar shares the existing gap before the reply");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  test(`${mode}: stopped history renders only the delivered steers after a resend`, { timeout: 30_000 }, async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
    await routeFixtureApi(context, route => route.fulfill({ json: { result: {} } }));
    const page = await fixturePage(context);
    try {
      await page.goto(`${origin}/__steer?mode=${mode}&stopped=true`);
      await expect(page.getByText("REPLY TO RESENT STEER", { exact: true })).toBeVisible();
      const resent = page.locator(".chat-bubble-user", { hasText: "RESENT STEER" });
      await expect(resent).toHaveCount(1);
      if (mode === "graph") await page.locator(".session-label-toggle", { has: page.locator(".status-badge.paused") }).click();
      await expect(page.getByText("OUTPUT AFTER STEER", { exact: true })).toBeVisible();
      await expect(page.locator(".chat-bubble-user", { hasText: "CONSUMED STEER" })).toHaveCount(1);
      await expect(resent).toHaveCount(1);
    } finally { await context.close(); }
  });

  for (const behavior of ["steer", "followUp"]) test(`${mode}: Working stays in place as ${behavior} moves into the transcript`, { timeout: 30_000 }, async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "no-preference" });
    await context.addInitScript(value => localStorage.setItem("pi_n_streaming_behavior_v1", value), behavior);
    await routeFixtureApi(context, route => route.fulfill({ json: { result: {} } }));
    const page = await fixturePage(context);
    try {
      await page.goto(`${origin}/__steer?mode=${mode}`);
      await page.getByText("OUTPUT BEFORE STEER", { exact: true }).waitFor();
      await page.locator(".conversation-ready").waitFor();
      // Record starts rather than racing a short animation after Enter.
      await page.evaluate(() => {
        window.bubbleEntrances = [];
        const animate = Element.prototype.animate;
        Element.prototype.animate = function (...args) {
          const animation = animate.apply(this, args);
          if (this.matches(".chat-bubble-body")) {
            const scales = animation.effect.getKeyframes().map(frame => Number(new DOMMatrix(frame.transform).a.toFixed(3)));
            window.bubbleEntrances.push({ text: this.textContent, duration: animation.effect.getTiming().duration, scales });
          }
          return animation;
        };
      });
      const input = page.locator(".pane-bottom-chat textarea").first();
      await input.fill("STEER NOW");
      await input.press("Enter");
      await page.locator(".queued-steer-message .chat-message-queue-status").waitFor();
      const id = await page.evaluate(() => window.steerAudit.events[0].request_id);
      const top = () => page.locator(".working-indicator-inner").evaluate(el => el.getBoundingClientRect().top);
      const queued = await top();
      assert.equal(await page.evaluate(() => window.steerAudit.submissions[0].mode), behavior);
      const expectedEntrances = [{ text: "STEER NOW", duration: 220, scales: [0.96, 1.006, 1] }];
      assert.deepEqual(await page.evaluate(() => window.bubbleEntrances), expectedEntrances);
      await page.evaluate(id => window.steerAudit.receive(id, "accepted"), id);
      await page.locator(".planner-steer-state").waitFor();
      assert.equal(await top(), queued, "the acceptance label shares the queue toolbar");
      await page.evaluate(id => window.steerAudit.receive(id, "consumed"), id);
      await page.locator(".planner-steer-state").waitFor({ state: "detached" });
      assert.equal(await top(), queued, "consumed before the transcript catches up");
      await page.emulateMedia({ reducedMotion: "reduce" });
      await input.fill("SECOND STEER");
      await input.press("Enter");
      await page.locator(".queued-steer-message", { hasText: "SECOND STEER" }).waitFor();
      await page.emulateMedia({ reducedMotion: "no-preference" });
      const bothQueued = await top();
      await page.evaluate(id => window.steerAudit.appendUser("STEER NOW", id), id);
      await page.locator(".planner-user-turn", { hasText: "STEER NOW" }).waitFor();
      assert.equal(await top(), bothQueued, "one steer inline, one pending");
      await page.evaluate(() => window.steerAudit.appendUser("SECOND STEER", window.steerAudit.events.at(-1).request_id));
      await page.locator(".planner-user-turn", { hasText: "SECOND STEER" }).waitFor();
      assert.equal(await top(), bothQueued, "both steers inline");
      assert.deepEqual(await page.evaluate(() => window.bubbleEntrances), expectedEntrances,
        "reduced motion skips the second entrance and neither message replays when it moves inline");
    } finally { await context.close(); }
  });

  test(`${mode}: two identical queued steers hand off one at a time`, { timeout: 30_000 }, async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
    await routeFixtureApi(context, route => route.fulfill({ json: { result: {} } }));
    const page = await fixturePage(context);
    try {
      await page.goto(`${origin}/__steer?mode=${mode}`);
      await page.getByText("OUTPUT BEFORE STEER", { exact: true }).waitFor();
      const input = page.locator(".pane-bottom-chat textarea").first();
      for (let i = 0; i < 2; i++) {
        await input.fill("SAME STEER");
        await input.press("Enter");
        await page.waitForFunction(count => [...document.querySelectorAll(".chat-bubble-user")].filter(e => e.textContent.includes("SAME STEER")).length === count, i + 1);
      }
      await page.evaluate(() => window.steerAudit.consume("SAME STEER", window.steerAudit.events[0].request_id));
      await page.getByText("OUTPUT AFTER STEER", { exact: true }).first().waitFor();
      const positions = await page.evaluate(() => {
        const output = [...document.querySelectorAll("*")].find(e => e.textContent === "OUTPUT AFTER STEER");
        return [...document.querySelectorAll(".chat-bubble-user")].filter(e => e.textContent.includes("SAME STEER"))
          .map(e => !!(output.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING));
      });
      assert.deepEqual(positions, [false, true], "only the unread second occurrence stays after the output");
    } finally { await context.close(); }
  });

  test(`${mode}: a repeated steer in a partial log stays visible at the tail`, { timeout: 30_000 }, async () => {
    const line = event => JSON.stringify(event) + "\n";
    const assistant = text => line({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
    const user = (text, piNRequestId) => line({ type: "message_start", piNRequestId, message: { role: "user", content: [{ type: "text", text }] } });
    const prefix = assistant("OLDER HISTORY");
    let data = Buffer.from(prefix + user("REPEAT") + assistant("OUTPUT BEFORE STEER"));
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
    await routeFixtureApi(context, async route => {
      const command = new URL(route.request().url()).pathname.split("/").at(-1);
      if (command !== "get_execution_output") return route.fulfill({ json: { result: {} } });
      const body = route.request().postDataJSON();
      if (body.before !== undefined) return; // Keep the older page in flight during this test.
      const start = body.tail ? Buffer.byteLength(prefix) : body.offset;
      return route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        content: data.subarray(start).toString(), startOffset: start, nextOffset: data.length,
        totalBytes: data.length, complete: true, status: "running" } } });
    });
    const page = await fixturePage(context);
    const errors = [];
    page.on("pageerror", error => errors.push(String(error)));
    try {
      await page.goto(`${origin}/__steer?mode=${mode}&paged=true`);
      await page.getByText("OUTPUT BEFORE STEER", { exact: true }).waitFor();
      const input = page.locator(".pane-bottom-chat textarea").first();
      await input.fill("REPEAT");
      await input.press("Enter");
      const bubbles = page.locator(".chat-bubble-user", { hasText: "REPEAT" });
      await page.waitForFunction(() => [...document.querySelectorAll(".chat-bubble-user")].filter(e => e.textContent.includes("REPEAT")).length === 2);
      const lastFollows = () => page.evaluate(() => {
        const output = [...document.querySelectorAll("*")].find(e => e.textContent === "OUTPUT BEFORE STEER");
        const rows = [...document.querySelectorAll(".chat-bubble-user")].filter(e => e.textContent.includes("REPEAT"));
        return !!output && rows.length === 2 && !!(output.compareDocumentPosition(rows[1]) & Node.DOCUMENT_POSITION_FOLLOWING);
      });
      assert.equal(await lastFollows(), true);
      const id = await page.evaluate(() => window.steerAudit.events.at(-1).request_id);
      data = Buffer.concat([data, Buffer.from(user("REPEAT", id) + assistant("OUTPUT AFTER STEER"))]);
      await page.getByText("OUTPUT AFTER STEER", { exact: true }).waitFor({ timeout: 15_000 });
      assert.equal(await bubbles.count(), 2);
      assert.equal(await lastFollows(), true);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  test(`${mode}: an image steer retains its preview, avoids disk upload and duplicate attachment cards, stays ordered on re-entry, and opens preview modal`, { timeout: 30_000 }, async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1.5, reducedMotion: "reduce" });
    await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
    let uploadedToDisk = 0;
    await routeFixtureApi(context, route => {
      const command = new URL(route.request().url()).pathname.split("/").at(-1);
      if (command === "write_workspace_attachment") uploadedToDisk += 1;
      return route.fulfill({ json: { result: {} } });
    });
    const page = await fixturePage(context);
    const errors = [];
    page.on("pageerror", error => errors.push(String(error)));
    try {
      await page.goto(`${origin}/__steer?mode=${mode}`);
      await page.getByText("OUTPUT BEFORE STEER", { exact: true }).waitFor();
      const [width, height] = mode === "serial" ? [1280, 128] : [128, 1280];
      const png = await page.evaluate(([w, h]) => {
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#376ec9";
        ctx.fillRect(0, 0, w, h);
        return canvas.toDataURL().split(",")[1];
      }, [width, height]);
      await page.locator('input[type="file"]').first().setInputFiles({ name: "image.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
      const input = page.locator(".pane-bottom-chat textarea").first();
      await input.fill("inspect image");
      await input.press("Enter");
      const bubble = page.locator(".chat-bubble-user", { hasText: "inspect image" });
      await bubble.waitFor();
      assert.equal(uploadedToDisk, 0, "images must travel inline via RPC without writing to disk");
      assert.equal(await bubble.locator(".. >> img.chat-user-img").count(), 1);
      assert.equal(await bubble.locator(".. >> .chat-bubble-file-badge").count(), 0,
        "image sends must not duplicate as a file attachment card");
      // Simulate Pi 1.6.0 appending a resize dimension note to the consumed user turn.
      await page.evaluate(() => window.steerAudit.consume(
        "inspect image\n\n" +
        "[Image: original 3024x1964, displayed at 2000x1299. Multiply coordinates by 1.51 to map to original image.]",
        window.steerAudit.events.at(-1).request_id
      ));
      await page.getByText("OUTPUT AFTER STEER", { exact: true }).waitFor();
      const inOrder = () => page.evaluate(() => {
        const before = [...document.querySelectorAll("*")].find(e => e.textContent === "OUTPUT BEFORE STEER");
        const steer = [...document.querySelectorAll(".chat-bubble-user")].find(e => e.textContent.includes("inspect image"));
        const after = [...document.querySelectorAll("*")].find(e => e.textContent === "OUTPUT AFTER STEER");
        return !!before && !!steer && !!after &&
          !!(before.compareDocumentPosition(steer) & Node.DOCUMENT_POSITION_FOLLOWING) &&
          !!(steer.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING);
      });
      assert.equal(await bubble.count(), 1);
      assert.equal(await bubble.locator(".. >> img.chat-user-img").count(), 1);
      assert.equal(await bubble.locator(".. >> .chat-bubble-file-badge").count(), 0);
      assert.equal(await inOrder(), true, "resized image steer must render between before-steer and after-steer output");
      assert.equal(await bubble.textContent().then(t => t?.includes("Multiply coordinates")), false);

      // Settle, leave view, and re-enter: the image steer must stay in chronological order (not jump to the top).
      await page.evaluate(() => window.steerAudit.settle());
      await page.getByRole("button", { name: "Toggle view" }).click();
      await expect(bubble).toHaveCount(0);
      await page.getByRole("button", { name: "Toggle view" }).click();
      await page.getByText("OUTPUT AFTER STEER", { exact: true }).waitFor();
      await expect(bubble).toHaveCount(1);
      assert.equal(await bubble.locator(".. >> img.chat-user-img").count(), 1);
      assert.equal(await bubble.locator(".. >> .chat-bubble-file-badge").count(), 0);
      assert.equal(await inOrder(), true, "re-entering must keep the image steer in chronological order");

      // Scaled landscape and portrait images keep their proportions and stay still on hover.
      const thumbnail = bubble.locator(".. >> button.chat-user-image-thumb");
      const image = thumbnail.locator("img");
      await image.evaluate(el => el.decode());
      await thumbnail.scrollIntoViewIfNeeded();
      const bounds = await image.boundingBox();
      assert.ok(bounds && bounds.width <= 160 && bounds.height <= 96);
      assert.ok(Math.abs(bounds.width / bounds.height - width / height) < 0.02);
      const frame = await thumbnail.boundingBox();
      // Only the border and the 32px minimum click target may add space.
      assert.ok(frame && frame.width <= Math.max(32, bounds.width + 2) + 1 &&
        frame.height <= Math.max(32, bounds.height + 2) + 1,
        `thumbnail ${frame?.width}×${frame?.height} should fit image ${bounds.width}×${bounds.height}`);
      await thumbnail.hover();
      await thumbnail.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
      assert.deepEqual(await image.boundingBox(), bounds);

      await thumbnail.click();
      const dialog = page.locator('[role="dialog"][aria-label="Image preview"]');
      await dialog.waitFor();
      assert.equal(await dialog.locator("img.image-preview-full-img").count(), 1);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  test(`${mode}: an attachment stays with its steer through transcript handoff`, { timeout: 30_000 }, async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
    const externalPath = "/data/attachment-inputs/12345678-1234-1234-1234-123456789abc/evidence.txt";
    await routeFixtureApi(context, route => {
      const command = new URL(route.request().url()).pathname.split("/").at(-1);
      return route.fulfill({ json: { result: command === "write_workspace_attachment"
        ? { name: "evidence.txt", path: externalPath } : {} } });
    });
    const page = await fixturePage(context);
    const errors = [];
    page.on("pageerror", error => errors.push(String(error)));
    try {
      await page.goto(`${origin}/__steer?mode=${mode}`);
      await page.getByText("OUTPUT BEFORE STEER", { exact: true }).waitFor();
      await page.locator('input[type="file"]').first().setInputFiles({ name: "evidence.txt", mimeType: "text/plain", buffer: Buffer.from("evidence") });
      const input = page.locator(".pane-bottom-chat textarea").first();
      await input.fill("inspect this file");
      await input.press("Enter");
      const steer = page.locator(".chat-bubble-user", { hasText: "inspect this file" });
      await steer.waitFor();
      assert.equal(await steer.locator(".. >> .chat-bubble-file-badge", { hasText: "evidence.txt" }).count(), 1);
      assert.equal(await steer.textContent().then(t => t?.includes("attachment-inputs")), false,
        "external attachment path must be hidden behind the attachment card");
      const follows = () => page.evaluate(() => {
        const output = [...document.querySelectorAll("*")].find(e => e.textContent === "OUTPUT BEFORE STEER");
        const steer = [...document.querySelectorAll(".chat-bubble-user")].find(e => e.textContent.includes("inspect this file"));
        return !!output && !!steer && !!(output.compareDocumentPosition(steer) & Node.DOCUMENT_POSITION_FOLLOWING);
      });
      assert.equal(await follows(), true);
      await page.evaluate((path) => window.steerAudit.consume(`@${path} inspect this file`, window.steerAudit.events.at(-1).request_id), externalPath);
      await page.getByText("OUTPUT AFTER STEER", { exact: true }).waitFor();
      await page.waitForTimeout(100);
      assert.equal(await steer.count(), 1);
      assert.equal(await steer.locator(".. >> .chat-bubble-file-badge", { hasText: "evidence.txt" }).count(), 1);
      assert.equal(await steer.textContent().then(t => t?.includes("attachment-inputs")), false);
      assert.equal(await follows(), true);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("queued steer shortcut hint shows Option on macOS and Alt on non-macOS platforms", { timeout: 30_000 }, async () => {
  const cases = [
    {
      platform: "MacIntel",
      userAgentPlatform: "macOS",
      language: "zh-CN",
      modifier: "Option",
    },
    {
      platform: "MacIntel",
      userAgentPlatform: "macOS",
      language: "en",
      modifier: "Option",
    },
    {
      platform: "Win32",
      userAgentPlatform: "Windows",
      language: "zh-CN",
      modifier: "Alt",
    },
    {
      platform: "Win32",
      userAgentPlatform: "Windows",
      language: "en",
      modifier: "Alt",
    },
  ];
  for (const item of cases) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript(({ platform, userAgentPlatform, language }) => {
      localStorage.setItem("pi_n_language_v1", language);
      Object.defineProperty(navigator, "platform", { value: platform, configurable: true });
      Object.defineProperty(navigator, "userAgentData", { value: { platform: userAgentPlatform }, configurable: true });
    }, item);
    await routeFixtureApi(context, route => route.fulfill({ json: { result: {} } }));
    const page = await fixturePage(context);
    try {
      await page.goto(`${origin}/__steer?mode=serial`);
      await page.getByText("OUTPUT BEFORE STEER", { exact: true }).waitFor();
      const input = page.locator(".pane-bottom-chat textarea").first();
      await input.fill("CHECK HINT");
      await input.press("Enter");
      const tools = page.locator(".queued-steer-message .chat-bubble-tools");
      const status = tools.locator(".chat-message-queue-status");
      const zh = item.language === "zh-CN";
      await expect(status).toHaveText(zh ? "已排队" : "Queued");
      await expect(status).toHaveAttribute("title", zh ? "等待当前步骤结束" : "Waiting for the current step to finish");
      await expect(tools).not.toContainText(item.modifier);
      const arrows = tools.locator(".chat-message-queue-btn");
      await expect(arrows.first()).toHaveAttribute("title", zh ? `打断工具并发送（${item.modifier} + S）` : `Interrupt tools and send (${item.modifier} + S)`);
      await expect(arrows.last()).toHaveAttribute("title", zh ? `撤回排队消息（${item.modifier} + Q）` : `Recall queued messages (${item.modifier} + Q)`);
    } finally {
      await context.close();
    }
  }
});

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { after, before } from "node:test";
import { createServer } from "vite";
import { connectOrLaunchBrowser } from "./fixtures/ui-browser.mjs";

const require = createRequire(import.meta.url);
let PNG;
// Chromium varies edge antialiasing slightly across raster tiles and platforms.
// Allow a few edge pixels while still rejecting a glyph or icon that moved.
function visuallyEqual(left, right) {
  if (left.equals(right)) return true;
  PNG ??= require("playwright-core/lib/utilsBundle").PNG;
  const a = PNG.sync.read(left), b = PNG.sync.read(right);
  if (a.width !== b.width || a.height !== b.height) return false;
  let differing = 0, maxDelta = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    const delta = Math.max(
      Math.abs(a.data[i] - b.data[i]), Math.abs(a.data[i + 1] - b.data[i + 1]),
      Math.abs(a.data[i + 2] - b.data[i + 2]), Math.abs(a.data[i + 3] - b.data[i + 3]),
    );
    if (delta === 0) continue;
    differing += 1;
    maxDelta = Math.max(maxDelta, delta);
  }
  return differing <= 16 && maxDelta <= 16;
}

let server, defaultBrowser, rasterBrowser, origin;

// Fit collapsed summaries but force expanded cards to scroll.
const OVERFLOW_TOGGLE_HEIGHT = 540;

before(async () => {
  server = await createServer({
    cacheDir: "node_modules/.vite-card-toggle",
    server: { host: "127.0.0.1", port: 0, strictPort: false, open: false, hmr: false, watch: null },
    plugins: [{
      name: "card-toggle-fixture",
      configureServer(viteServer) {
        viteServer.middlewares.use(async (req, res, next) => {
          if (req.url?.startsWith("/__changes")) {
            res.setHeader("Content-Type", "text/html");
            res.end(await viteServer.transformIndexHtml(
              req.url,
              '<html><body style="margin:0"><div id="root"></div><script type="module" src="/scripts/fixtures/workspace-changes.tsx"></script></body></html>',
            ));
            return;
          }
          return next();
        });
      },
    }],
  });
  await server.listen();
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
});

after(async () => {
  await Promise.all([defaultBrowser?.close(), rasterBrowser?.close()]);
  server?.httpServer?.closeAllConnections?.();
  await server?.close();
});

async function fixture(height = 760, deviceScaleFactor = 1, { softwareRaster = false, settled = true, reducedMotion = false, browser } = {}) {
  if (softwareRaster) {
    // At 150% DPI the read icon crosses a 256px tile boundary. Even software
    // rasterization rounds the SVG stroke differently when the layer changes.
    // Keep the crop inside one vertical tile for the exact pixel comparison.
    rasterBrowser ??= await connectOrLaunchBrowser({ shared: false,
      args: ["--disable-gpu-rasterization", "--default-tile-height=1024"] });
  } else if (!browser) {
    defaultBrowser ??= await connectOrLaunchBrowser();
  }
  browser ??= softwareRaster ? rasterBrowser : defaultBrowser;
  const context = await browser.newContext({ viewport: { width: 1280, height }, deviceScaleFactor, reducedMotion: reducedMotion ? "reduce" : "no-preference" });
  await context.addInitScript(() => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_collapse_cards_v1", "1");
  });
  await context.route("**/api/*", route => route.fulfill({ json: { result: {} } }));
  const page = await context.newPage();
  await page.goto(`${origin}/__changes?mode=planner&cards=1&settled=${settled ? 1 : 0}`, { waitUntil: "networkidle" });
  await page.locator(".initial-query-scroll.conversation-ready").waitFor();
  return { page, context };
}

test("temporary footer cards cannot take focus from a draft or leave focus on a removed control", async () => {
  const { page, context } = await fixture();
  try {
    const input = page.locator(".pane-bottom-chat textarea");
    const toggle = page.getByTestId("collapse-cards-trigger");
    const clickToggle = async () => {
      const box = await toggle.boundingBox();
      await page.mouse.click(box.x + 8, box.y + 8);
      await page.clock.runFor(128);
    };
    await input.fill("Keep editing this draft");
    await input.evaluate(el => el.setSelectionRange(5, 12));
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));
    await clickToggle();
    const controls = page.locator(".activity-summary-row.expanding :is(button, [tabindex])");
    assert.ok(await controls.count() > 1);
    await controls.evaluateAll(elements => elements.forEach(el => el.focus()));
    await page.clock.runFor(400);
    assert.deepEqual(await input.evaluate(el => [el === document.activeElement, el.selectionStart, el.selectionEnd]), [true, 5, 12]);
    for (const selector of [".tool-call-header", ".activity-summary-trigger"]) {
      await page.locator(selector).first().focus();
      await clickToggle();
      await page.clock.runFor(400);
      assert.ok(await toggle.evaluate(el => document.activeElement === el), `keep a keyboard target after replacing ${selector}`);
    }
    const header = page.locator(".tool-call-header").first();
    await header.focus();
    assert.ok(await header.evaluate(el => document.activeElement === el), "settled cards are keyboard accessible");
  } finally { await context.close(); }
});

test("opening details in expanded error and Code Mode cards leaves the draft focused", async () => {
  const { page, context } = await fixture(1100, 1, { reducedMotion: true });
  try {
    await page.evaluate(() => window.changesAudit.setPlannerItems([
      { id: "error", type: "system", status: "error", content: "Previous attempt failed." },
      { id: "script", type: "tool_call", toolName: "codemode", toolCallId: "script", status: "success" },
      ...Array.from({ length: 21 }, (_, i) => ({
        id: `call_${i}`, type: "tool_call", toolName: "bash", parentToolCallId: "script", toolCallId: `call_${i}`,
        args: { command: "pwd" }, status: i === 0 ? "error" : "success",
      })),
    ]));
    const input = page.locator(".pane-bottom-chat textarea");
    await input.fill("Keep editing this draft");
    await input.evaluate(el => el.setSelectionRange(5, 12));
    await page.getByTestId("collapse-cards-trigger").click();
    for (const selector of [".transcript-error-toggle", ".codemode > .tool-call-header", ".codemode-filter", ".codemode-filter", ".codemode-more"]) {
      await page.locator(selector).click();
      assert.deepEqual(await input.evaluate(el => [el === document.activeElement, el.selectionStart, el.selectionEnd]),
        [true, 5, 12], selector);
    }
    assert.equal(await page.locator(".nested-call").count(), 20);
    await page.locator(".codemode-more").press("Enter");
    assert.equal(await page.locator(".nested-call").count(), 21);
    assert.ok(await page.locator(".nested-call .tool-call-header").last().evaluate(el => el === document.activeElement));
    const error = page.locator(".transcript-error-toggle");
    await error.press("Space");
    assert.equal(await error.getAttribute("aria-expanded"), "false");
    assert.ok(await error.evaluate(el => document.activeElement === el));
    await page.locator(".nested-call .tool-call-header").nth(1).focus();
    const filter = page.locator(".codemode-filter");
    await filter.click();
    assert.equal(await page.locator(".nested-call").count(), 1);
    assert.ok(await filter.evaluate(el => document.activeElement === el), "hiding the focused call must not lose keyboard focus");
  } finally { await context.close(); }
});

async function openLiveTool(page, cards, grouped = false) {
  await page.evaluate(cards => window.changesAudit.setPlannerItems([
    ...Array.from({ length: 48 }, (_, i) => ({
      id: `reply_${i}`, type: "text", role: "assistant", content: `Progress ${i}`, status: "success",
    })),
    ...cards,
  ]), cards);
  await page.getByTestId(grouped ? "activity-summary-trigger" : "collapse-cards-trigger").click();
  await page.locator(".tool-call-header").click();
  // Let the disclosure release its own scroll anchor before reading the card.
  await page.waitForTimeout(450);
  await page.locator(".initial-query-scroll").evaluate(el => { el.scrollTop = el.scrollHeight; });
}

test("Code Mode copies the returned text without job notices or fallback source code", async () => {
  const { page, context } = await fixture(840, 1, { settled: false, reducedMotion: true });
  try {
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { value: {
        async writeText(text) { window.copiedScript = text; },
      } });
    });
    const prefix = "Script completed\nWall time 0.6 seconds\nOutput:\n\n";
    const body = "  🟢\nOutput:\nFull output: literal\n";
    const result = prefix + body + "\n\nFull output: job.log";
    await openLiveTool(page, [{
      id: "script", type: "tool_call", toolName: "codemode", toolCallId: "script", status: "success",
      args: { code: "return value" }, toolDelivery: "background", result,
      codeModeOutput: [prefix.length, prefix.length + body.length],
    }]);
    const copy = page.locator(".codemode .tool-copy-btn");
    await copy.click();
    assert.equal(await page.evaluate(() => window.copiedScript), body);
    await page.evaluate(() => window.changesAudit.setPlannerItems(items => items.map(item =>
      item.id === "script" ? { ...item, codeModeOutput: [0, 0] } : item)));
    await page.locator(".codemode .tool-copy-btn:disabled").waitFor();
  } finally { await context.close(); }
});

for (const grouped of [false, true]) {
  test(`live card status updates preserve the reading target in ${grouped ? "an open summary" : "separate rows"}`, async () => {
    const { page, context } = await fixture(840, 1, { settled: false, reducedMotion: grouped });
    try {
      await openLiveTool(page, [
        { id: "read", type: "tool_call", toolName: "read", args: { path: "notes.md" }, status: "running" },
        { id: "thought", type: "thinking", content: "Still reading this.", status: "running" },
      ], grouped);
      await page.locator(".tool-copy-btn").focus();
      await page.keyboard.press("Tab");
      const thought = page.locator(".thinking-card-header");
      const position = () => thought.evaluate(el => ({ focused: el === document.activeElement, top: el.getBoundingClientRect().top }));
      const before = await position();
      assert.ok(before.focused && before.top > 0 && before.top < (await page.locator(".pane-bottom-chat").boundingBox()).y);
      await page.evaluate(() => window.changesAudit.setPlannerItems(rows => [
        ...rows.map(row => row.id === "read" ? { ...row, result: "Tool result\n".repeat(12), status: "success" }
          : row.id === "thought" ? { ...row, status: "success" } : row),
        { id: "next", type: "tool_call", toolName: "bash", args: { command: "pwd" }, status: "running" },
      ]));
      await page.locator(".tool-result-code").waitFor();
      await page.locator(".card-reveal.entering").waitFor({ state: "detached" });
      assert.deepEqual(await position(), before);
    } finally { await context.close(); }
  });
}

test("finishing a thought and completing a generated command keeps the tool selection in place", async () => {
  const { page, context } = await fixture(840, 1, { settled: false, reducedMotion: true });
  try {
    await openLiveTool(page, [
      { id: "thought", type: "thinking", content: "First line.", status: "running" },
      { id: "cmd", type: "tool_call", toolName: "bash", args: { command: "ls notes" }, toolPhase: "generating", status: "running" },
    ]);
    const args = page.locator(".tool-args-code");
    const top = await args.evaluate(el => {
      const start = el.textContent.indexOf("notes");
      getSelection().setBaseAndExtent(el.firstChild, start, el.firstChild, start + 5);
      return getSelection().getRangeAt(0).getBoundingClientRect().top;
    });
    await page.waitForFunction(() => !document.querySelector(".initial-query-scroll").dataset.transcriptFollowing);
    await page.evaluate(() => window.changesAudit.setPlannerItems(rows => [
      ...rows.map(row => row.id === "thought" ? { ...row, content: row.content + "\n\nMore reasoning.".repeat(8), status: "success" }
        : row.id === "cmd" ? { ...row, args: { command: "ls notes.md\npwd" }, toolPhase: "executing" } : row),
      { id: "next", type: "thinking", content: "Next thought.", status: "running" },
    ]));
    await page.locator(".thinking-card.settled").waitFor();
    assert.match(await args.textContent(), /notes\.md/);
    assert.deepEqual(await page.evaluate(() => [getSelection().toString(), getSelection().getRangeAt(0).getBoundingClientRect().top]),
      ["notes", top]);
  } finally { await context.close(); }
});

test("expanding cards above and below selected text keeps the reading row in view through virtualization", async () => {
  const { page, context } = await fixture(600, 1.5);
  try {
    await page.evaluate(() => {
      const tools = (name, length) => Array.from({ length }, (_, i) => ({
        id: `tool_${name}_${i}`, type: "tool_call", toolName: "bash", args: { command: `echo ${name}-${i}` }, status: "success",
      }));
      window.changesAudit.setPlannerItems([
        ...tools("before", 6),
        { id: "reading", type: "text", role: "assistant", content: "Keep this sentence in view.", status: "success" },
        ...tools("after", 60),
      ]);
    });
    const text = page.locator('[data-transcript-id="reading"] p');
    await text.waitFor();
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));
    const top = await text.evaluate(el => {
      window.getSelection().selectAllChildren(el);
      return el.getBoundingClientRect().top;
    });
    const box = await page.getByTestId("collapse-cards-trigger").boundingBox();
    await page.mouse.click(box.x + 8, box.y + 8);
    for (const ms of [32, 96, 112, 80, 240]) {
      await page.clock.runFor(ms);
      const sample = await page.evaluate(() => ({
        text: window.getSelection().toString(), top: document.querySelector('[data-transcript-id="reading"] p')?.getBoundingClientRect().top,
      }));
      assert.deepEqual(sample, { text: "Keep this sentence in view.", top });
    }
    assert.equal(await page.getByTestId("activity-summary-row").count(), 0);
  } finally { await context.close(); }
});

async function prepareReadingToggle(page, content, tools = 48) {
  await page.evaluate(({ content, tools }) => window.changesAudit.setPlannerItems([
    { id: "intro", type: "text", role: "assistant", content: "Earlier progress.\n\n".repeat(20), status: "success" },
    { id: "thought", type: "thinking", role: "assistant", content: "Checking.", status: "running" },
    { id: "reading", type: "text", role: "assistant", content, status: "success" },
    ...Array.from({ length: tools }, (_, i) => ({
      id: `tool_${i}`, type: "tool_call", toolName: "bash", args: { command: `echo ${i}` }, status: "success",
    })),
  ]), { content, tools });
  await page.locator('[data-transcript-id="reading"] p').first().waitFor();
  await page.clock.install();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 300));
  const box = await page.getByTestId("collapse-cards-trigger").boundingBox();
  return () => page.mouse.click(box.x + 8, box.y + 8);
}

for (const scenario of ["selection", "keyboard focus during expansion", "double-click during expansion", "reduced motion"]) {
  test(`footer expansion preserves the reply being read when reasoning settles: ${scenario}`, async () => {
    const { page, context } = await fixture(620, 1, { settled: false, reducedMotion: scenario === "reduced motion" });
    try {
      const keyboard = scenario === "keyboard focus during expansion";
      const mouse = scenario === "double-click during expansion";
      const expand = mouse
        ? await prepareReadingToggle(page, "Readable text", 6)
        : await prepareReadingToggle(page, "[Keep reading](https://example.com)");
      const read = () => page.evaluate(() => {
        const el = document.querySelector('[data-transcript-id="reading"]');
        return { top: el?.getBoundingClientRect().top, focused: el?.contains(document.activeElement), text: getSelection().toString() };
      });
      if (keyboard || mouse) {
        await expand();
        await page.clock.runFor(64);
        if (keyboard) {
          await page.locator(".workspace-details-trigger").first().focus();
          await page.keyboard.press("Shift+Tab");
        } else {
          const box = await page.getByText("Readable text", { exact: true }).boundingBox();
          await page.mouse.dblclick(box.x + 4, box.y + 8);
        }
      } else {
        await page.getByRole("link", { name: "Keep reading" }).evaluate(el => getSelection().selectAllChildren(el));
      }
      const before = await read();
      assert.equal(before.focused, keyboard);
      assert.equal(before.text.trim(), keyboard ? "" : mouse ? "Readable" : "Keep reading");
      if (!keyboard && !mouse) await expand();
      await page.clock.runFor(480);
      assert.deepEqual(await read(), before, "the swap must not scroll away or unmount the reading target");
      const thought = page.locator(".thinking-card");
      const height = (await thought.boundingBox()).height;
      // ResizeObserver runs on the browser's rendering clock, not the mocked one.
      await page.clock.resume();
      await page.evaluate(() => window.changesAudit.setPlannerItems(rows => rows.map(row => row.id === "thought"
        ? { ...row, content: "Late reasoning.\n\n".repeat(20), status: "success" } : row)));
      await page.waitForFunction(h => document.querySelector(".thinking-card")?.getBoundingClientRect().height > h + 100, height);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
      assert.deepEqual(await read(), before, "late card growth must still respect the reading target");
    } finally { await context.close(); }
  });
}

test("Tab during expansion follows a second link in the same reply and then the footer", async () => {
  const { page, context } = await fixture(620, 1, { settled: false });
  try {
    const expand = await prepareReadingToggle(page,
      "[First](https://example.org)\n\n" + "Long reply.\n\n".repeat(28) + "[Last](https://example.com)");
    const details = page.locator(".workspace-details-trigger").first();
    const top = async el => (await el.boundingBox()).y;
    const footerTop = await top(details);
    await expand();
    await page.clock.runFor(64);
    await details.focus();
    for (const [key, name] of [["Shift+Tab", "Last"], ["Shift+Tab", "First"], ["Tab", "Last"]]) {
      await page.keyboard.press(key);
      const link = page.getByRole("link", { name, exact: true });
      const y = await top(link);
      assert.ok(y > 0 && y < footerTop);
      await page.clock.runFor(32);
      assert.ok(await link.evaluate(el => el === document.activeElement));
      assert.equal(await top(link), y, "the previous anchor must not undo keyboard navigation");
    }
    await page.keyboard.press("Tab");
    await page.clock.runFor(480);
    assert.ok(await details.evaluate(el => el === document.activeElement));
    assert.equal(await top(details), footerTop);
    assert.equal(await page.locator(".initial-query-scroll").getAttribute("data-transcript-following"), "true");
  } finally { await context.close(); }
});

test("keyboard scrolling takes over from the focused reply during expansion", async () => {
  const { page, context } = await fixture(620, 1, { settled: false });
  try {
    const expand = await prepareReadingToggle(page, "[Keep reading](https://example.com)");
    await expand();
    await page.clock.runFor(64);
    const link = page.getByRole("link", { name: "Keep reading" });
    await link.focus();
    const top = await link.evaluate(el => {
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
      el.closest(".initial-query-scroll").scrollTop -= 40;
      return el.getBoundingClientRect().top;
    });
    for (const ms of [64, 360]) {
      await page.clock.runFor(ms);
      assert.equal((await link.boundingBox()).y, top);
    }
  } finally { await context.close(); }
});

for (const scenario of ["previous link click", "reduced motion", "small scroll during animation"]) {
  test(`footer toggles keep the conversation near the button: ${scenario}`, async () => {
    const { page, context } = await fixture(620, 1, { reducedMotion: scenario === "reduced motion" });
    try {
      await page.evaluate(() => window.changesAudit.setPlannerItems(Array.from({ length: 18 }, (_, group) => [
        { id: `reply_${group}`, type: "text", role: "assistant", content: `[Result ${group}](https://example.com)`, status: "success" },
        ...Array.from({ length: 8 }, (_, i) => ({
          id: `tool_${group}_${i}`, type: "tool_call", toolName: "bash", args: { command: `echo ${group}-${i}` }, status: "success",
        })),
      ]).flat()));
      const link = page.getByRole("link", { name: "Result 15" });
      await link.waitFor();
      if (scenario === "previous link click") {
        await link.evaluate(el => el.addEventListener("click", event => event.preventDefault(), { once: true }));
        await link.click();
        assert.ok(await link.evaluate(el => document.activeElement === el));
      }
      await page.clock.install();
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));
      const toggle = page.getByTestId("collapse-cards-trigger");
      let expected = (await toggle.boundingBox()).y;
      const scrollUp = async () => {
        await page.locator(".initial-query-scroll").evaluate(el => {
          el.dispatchEvent(new WheelEvent("wheel", { deltaY: -8, bubbles: true }));
          el.scrollTop -= 8;
        });
        expected += 8;
      };
      if (scenario === "reduced motion") await scrollUp();
      for (const expanding of [true, false]) {
        const box = await toggle.boundingBox();
        await page.mouse.click(box.x + 8, box.y + 8);
        await page.clock.runFor(96);
        if (scenario === "small scroll during animation") await scrollUp();
        for (const delay of [64, 160, 240]) {
          await page.clock.runFor(delay);
          const actual = (await toggle.boundingBox()).y;
          assert.ok(Math.abs(actual - expected) <= 1, `footer jumped from ${expected} to ${actual}`);
        }
        assert.equal(await toggle.getAttribute("aria-pressed"), String(!expanding));
      }
    } finally { await context.close(); }
  });
}

for (const scenario of ["return during footer expansion", "open tool", "instant tool", "short summary"]) {
  test(`new cards keep following the bottom after expansion: ${scenario}`, async () => {
    const { page, context } = await fixture(620, 1, { settled: false, reducedMotion: scenario === "instant tool" });
    try {
      const scroll = page.locator(".initial-query-scroll");
      const input = page.locator(".pane-bottom-chat textarea");
      const gap = () => scroll.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
      const short = scenario === "short summary";
      await page.evaluate(short => window.changesAudit.setPlannerItems([
        ...Array.from({ length: short ? 0 : 16 }, (_, i) => ({
          id: `reply_${i}`, type: "text", role: "assistant", content: `Progress ${i}`, status: "success",
        })),
        ...Array.from({ length: short ? 2 : 40 }, (_, i) => ({
          id: `tool_${i}`, type: "tool_call", toolName: "bash", args: { command: `echo ${i}` }, result: "ok", status: "success",
        })),
      ]), short);
      await page.getByTestId("activity-summary-trigger").waitFor();
      await input.fill("Keep this draft");
      await input.evaluate(el => el.setSelectionRange(5, 9));
      await page.clock.install();
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 400));
      if (short) {
        await page.getByTestId("activity-summary-trigger").click();
        await page.clock.runFor(480);
      } else {
        await page.getByTestId("collapse-cards-trigger").click();
        if (scenario === "return during footer expansion") {
          await page.clock.runFor(112);
          const wheel = deltaY => scroll.evaluate((el, deltaY) => {
            el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY }));
            el.scrollTop += deltaY;
            el.dispatchEvent(new Event("scroll"));
          }, deltaY);
          await wheel(-56);
          await page.clock.runFor(32);
          assert.ok(await gap() > 50);
          await wheel(1000);
          await page.clock.runFor(520);
        } else {
          await page.clock.runFor(520);
          await page.locator(".tool-call-header").last().click();
          // The disclosure has settled, but its 400 ms fallback hasn't fired.
          await page.clock.runFor(scenario === "instant tool" ? 32 : 320);
          assert.ok(await page.locator(".tool-call-body").isVisible());
        }
      }
      assert.ok(await gap() <= 2, "the reader is at the bottom before the next batch");
      await page.evaluate(() => window.changesAudit.setPlannerItems(rows => [...rows, {
        id: "new_thought", type: "thinking", role: "assistant", content: "New reasoning.\n\n".repeat(30), status: "running",
      }, { id: "new_tool", type: "tool_call", toolName: "bash", args: { command: "pwd" }, status: "running" }]));
      for (const ms of [64, 128, 360]) {
        await page.clock.runFor(ms);
        const distance = await gap();
        assert.ok(distance <= 2, `new cards left the footer ${distance}px below the viewport`);
      }
      assert.equal(await page.locator(".thinking-card").count(), 1);
      assert.equal(await scroll.getAttribute("data-transcript-following"), "true");
      assert.deepEqual(await input.evaluate(el => [document.activeElement === el, el.selectionStart, el.selectionEnd]), [true, 5, 9]);
    } finally { await context.close(); }
  });
}

test("only the summary label changes color on hover", async () => {
  const { page, context } = await fixture();
  try {
    const header = page.getByTestId("activity-summary-trigger").first();
    const colors = () => header.evaluate(button => ({
      label: getComputedStyle(button.querySelector(".activity-summary-text")).color,
      icon: getComputedStyle(button.querySelector(".activity-summary-icon")).stroke,
      chevron: getComputedStyle(button.querySelector(".activity-summary-chevron")).stroke,
    }));
    const idle = await colors();
    assert.equal(idle.label, idle.icon);
    assert.equal(idle.label, idle.chevron);
    await header.hover();
    const hovered = await colors();
    assert.notEqual(hovered.label, idle.label);
    assert.equal(hovered.icon, idle.icon);
    assert.equal(hovered.chevron, idle.chevron);
    await page.mouse.move(0, 0);
    assert.deepEqual(await colors(), idle);
  } finally { await context.close(); }
});

test("a long leading error does not clip the later activities in a collapsed summary", async () => {
  const { page, context } = await fixture();
  try {
    await page.evaluate(() => window.changesAudit.setPlannerItems([
      { id: "error", type: "system", status: "error", content: `HTTP 429: ${"Retry after the rate limit resets. ".repeat(12)}` },
      { id: "read", type: "tool_call", toolName: "read", args: { path: "README.md" }, result: "ok", status: "success" },
      { id: "bash", type: "tool_call", toolName: "bash", args: { command: "pwd" }, result: "ok", status: "success" },
    ]));
    const label = page.locator(".activity-summary-text").filter({ hasText: "HTTP 429" });
    await label.waitFor();
    const activitiesFit = await label.evaluate(element => {
      const text = element.firstChild;
      const activities = "Viewed 1 file · Ran 1 command";
      const start = text.textContent.indexOf(activities);
      if (start === -1) return false;
      const range = document.createRange();
      range.setStart(text, start);
      range.setEnd(text, start + activities.length);
      return range.getBoundingClientRect().right <= element.getBoundingClientRect().right;
    });
    assert.ok(activitiesFit, "the error preview must not push the activity text beyond the summary's visible width");
  } finally { await context.close(); }
});

test("card header icons paint in place when a summary finishes expanding or the footer takes over", async () => {
  const { page, context } = await fixture(900, 1, { softwareRaster: true });
  try {
    await page.getByRole("separator").first().press("Enter");
    await page.locator(".graph-pane").waitFor({ state: "detached" });
    // Scale the card in layout, not just the screenshot. At 125% the centered
    // column and the icons' insets both land between physical pixels.
    await page.addStyleTag({ content: ".card-reveal { zoom: 1.25 }" });
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 400));
    const summary = page.getByTestId("activity-summary-trigger").first();
    const toggle = () => summary.evaluate(button => button.click());
    const chevron = page.locator(".tool-expand-chevron").first();
    for (const footer of [false, true]) {
      await toggle();
      await page.clock.runFor(192);
      const body = page.getByTestId("activity-summary-cards").first();
      assert.ok(await body.evaluate(el => el.parentElement.parentElement.style.height !== ""), "sample before the local reveal finishes");
      // Follow vertical travel but keep the crop's horizontal origin fixed.
      const { x, y } = await chevron.boundingBox();
      const capture = top => page.screenshot({ clip: { x: Math.floor(x) - 2, y: Math.floor(top) - 2, width: 48, height: 22 } });
      const during = await capture(y);
      if (footer) await page.getByTestId("collapse-cards-trigger").evaluate(button => button.click());
      await page.clock.runFor(400);
      const settled = await capture((await chevron.boundingBox()).y);
      assert.ok(visuallyEqual(during, settled), `chevron and tool icon shifted on ${footer ? "footer takeover" : "summary completion"}`);
      if (!footer) {
        await toggle();
        await page.clock.runFor(400);
      }
    }
  } finally { await context.close(); }
});

test("card interiors and reply text stay aligned at desktop display scaling", async () => {
  const { page, context } = await fixture(OVERFLOW_TOGGLE_HEIGHT, 1.5, { softwareRaster: true });
  try {
    await page.setViewportSize({ width: 1281, height: OVERFLOW_TOGGLE_HEIGHT });
    await page.getByRole("separator").first().press("Enter");
    await page.locator(".graph-pane").waitFor({ state: "detached" });
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 160));
    const measure = () => page.evaluate(() => {
      const rects = [...document.querySelectorAll(".tool-expand-chevron, .tool-icon, .tool-badge, .chat-message-assistant .markdown-content p")].map(element => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const { left, top, right, bottom } = element instanceof SVGElement ? element.getBoundingClientRect() : range.getBoundingClientRect();
        return { left, top, right, bottom };
      });
      const headers = [...document.querySelectorAll(".activity-summary-header-track")];
      const bodies = [...document.querySelectorAll(".activity-summary-body-track")];
      return { rects, finalFrame: headers.length > 0 && headers.every(el => el.getBoundingClientRect().height === 0) };
    });
    // Compare painted glyphs at the same screen coordinates. Matching DOM
    // rectangles alone misses a shift caused by changing raster layers.
    const capture = async rects => {
      const images = [];
      for (const { left, top, right, bottom } of rects) images.push(await page.screenshot({ clip: {
        x: Math.floor(left) - 1, y: Math.floor(top) - 1,
        width: Math.ceil(right) - Math.floor(left) + 2, height: Math.ceil(bottom) - Math.floor(top) + 2,
      } }));
      return images;
    };
    await page.getByTestId("collapse-cards-trigger").evaluate(toggle => toggle.click());
    let frame, before;
    const positions = [];
    for (let i = 0; i < 35; i++) {
      await page.clock.runFor(16);
      const next = await measure();
      if (next.rects.length === 0) break;
      frame = next;
      positions.push(frame.rects.map(rect => rect.left));
      if (frame.finalFrame) before = await capture(frame.rects);
    }
    assert.ok(before, "capture the final track frame before the normal transcript mounts");
    assert.equal(frame.rects.length, 14, "four chevrons, tool icons and labels, two replies");
    await page.clock.runFor(180);
    const settled = await measure();
    assert.equal(settled.finalFrame, false);
    assert.deepEqual(frame.rects, settled.rects);
    for (const xs of positions) assert.deepEqual(xs, settled.rects.map(rect => rect.left));
    const after = await capture(settled.rects);
    assert.ok(before.every((image, index) => image.equals(after[index])), "card interiors and replies must paint at identical pixels across the handoff");
  } finally { await context.close(); }
});

test("card toggles keep the last card, reply and footer steady at fractional browser zoom", async () => {
  // 150% desktop scaling at 90% zoom. DPR emulation alone leaves Chromium's
  // native scroll offsets on a whole CSS pixel grid.
  const scale = 1.35;
  const browser = await connectOrLaunchBrowser({ shared: false, args: [`--force-device-scale-factor=${scale}`] });
  try {
    const { page } = await fixture(760, scale, { browser });
    await page.evaluate(() => {
      const items = Array.from({ length: 12 }, (_, group) => [
        { id: `text_${group}`, type: "text", role: "assistant", content: `Progress ${group}`, status: "success" },
        ...Array.from({ length: 24 }, (_, i) => ({
          id: `tool_${group}_${i}`, type: "tool_call", toolName: "bash", args: { command: "echo ok" }, status: "success",
        })),
      ]).flat();
      window.changesAudit.setPlannerItems([...items,
        { id: "text_end", type: "text", role: "assistant", content: "Final reply", status: "success" },
      ]);
    });
    await page.locator('[data-transcript-id="text_end"]').waitFor();
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 300));
    for (const scrollUp of [0, 20]) {
      if (scrollUp) await page.locator(".initial-query-scroll").evaluate((el, amount) => {
        el.dispatchEvent(new WheelEvent("wheel", { deltaY: -amount, bubbles: true }));
        el.scrollTop -= amount;
      }, scrollUp);
      for (const action of ["expand", "collapse"]) {
        await page.getByTestId("collapse-cards-trigger").evaluate(button => button.click());
        const samples = [];
        for (let i = 0; i < 22; i++) {
          await page.clock.runFor(16);
          const sample = await page.evaluate(() => {
            const track = [...document.querySelectorAll(".activity-summary-body-track")].at(-1);
            const top = el => el.getBoundingClientRect().top;
            const card = [...document.querySelectorAll(".tool-call-card")].at(-1);
            return {
              card: card && (!track || track.offsetHeight > 60) ? top(card) : null,
              reply: top(document.querySelector('[data-transcript-id="text_end"]')),
              footer: top(document.querySelector(".workspace-details")),
            };
          });
          samples.push(sample);
        }
        for (const key of ["card", "reply", "footer"]) {
          const positions = samples.map(sample => sample[key]).filter(top => top !== null);
          assert.ok(positions.length >= 8, `${action} must animate the visible cards`);
          assert.ok(Math.max(...positions) - Math.min(...positions) < 0.1,
            `${action} at ${scrollUp}px from bottom moved ${key}: ${positions}`);
        }
      }
    }
  } finally { await browser.close(); }
});

test("footer toggles preserve the painted spacing of a bottom rich-text reply at fractional DPI", async () => {
  const { page, context } = await fixture(800, 1.25, { softwareRaster: true });
  try {
    // Emulated DPR alone leaves borders at whole CSS pixels. Reproduce the
    // fractional card heights of a scaled desktop, including offscreen rows.
    // Square only the code chip corners: raster tiles can vary their edge
    // antialiasing by 1–2 color levels. Still compare all text and fills exactly.
    await page.addStyleTag({ content: `
      .tool-call-card { zoom: 1.125 }
      [data-transcript-id="text_end"] .markdown-content code { border-radius: 0; }
    ` });
    await page.evaluate(() => {
      const reply = id => ({ id, type: "text", role: "assistant", status: "success",
        content: "## Results\n\nChecked **both** files and `index.ts`.\n\n- First `item`\n- Second `item`\n\nDone." });
      const items = Array.from({ length: 31 }, (_, i) => [reply(`text_${i}`),
        ...[1, 2, 3].map(n => ({ id: `tool_${i}_${n}`, type: "tool_call", toolName: "read",
          args: { path: "README.md" }, result: "ok", status: "success" })),
      ]).flat();
      window.changesAudit.setPlannerItems([...items, reply("text_end")]);
    });
    const reply = page.locator('[data-transcript-id="text_end"] .markdown-content');
    await reply.waitFor();
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 400));
    const box = await reply.boundingBox();
    // Exclude the round list markers: their edge antialiasing varies slightly
    // with the raster tile even when every glyph is in exactly the same place.
    const clip = { ...box, x: box.x + 22, width: box.width - 22 };
    const before = await page.screenshot({ clip });
    for (const action of ["expand", "collapse"]) {
      await page.getByTestId("collapse-cards-trigger").evaluate(button => button.click());
      for (const [phase, ms] of [["early", 48], ["late", 80], ["settled", 300]]) {
        await page.clock.runFor(ms);
        assert.equal(await page.locator(".activity-summary-body-track").count() > 0, phase !== "settled");
        assert.deepEqual(await reply.boundingBox(), box, `${action}: the reply box must stay pinned`);
        // A stationary box can still paint individual lines a pixel apart.
        assert.ok(before.equals(await page.screenshot({ clip })), `${action}: reply ink changed (${phase})`);
      }
    }
  } finally { await context.close(); }
});

test("summary label and icon paint in place during both footer toggles at fractional DPI", async () => {
  const { page, context } = await fixture(900, 1.25, { softwareRaster: true });
  try {
    await page.setViewportSize({ width: 1281, height: 900 });
    await page.getByRole("separator").first().press("Enter");
    await page.locator(".graph-pane").waitFor({ state: "detached" });
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 400));
    const header = page.getByTestId("activity-summary-trigger").first();
    const { x, y } = await header.boundingBox();
    const label = await header.locator(".activity-summary-text").boundingBox();
    // Compare the label and activity icon where the track remains visible.
    // Exclude the disclosure chevron's fractional-DPI SVG edge rasterization.
    const clip = { x: Math.floor(x), y: Math.ceil(y + 7), width: Math.floor(label.x + label.width - x), height: 6 };
    const settled = await page.screenshot({ clip });
    for (const expanding of [true, false]) {
      await page.getByTestId("collapse-cards-trigger").evaluate(button => button.click());
      const track = page.locator(".activity-summary-header-track").first();
      for (let i = 0; i < 30; i++) {
        await page.clock.runFor(16);
        const height = (await track.boundingBox())?.height;
        if (height >= 15 && height <= 23) break;
        assert.ok(i < 29, "sample a partially clipped header");
      }
      assert.ok(settled.equals(await page.screenshot({ clip })), `summary ink shifted during ${expanding ? "expand" : "collapse"}`);
      await page.clock.runFor(400);
    }
  } finally { await context.close(); }
});

test("a footer expansion shares one viewport of cards across large summary groups", async () => {
  const { page, context } = await fixture(850, 1.5);
  try {
    await page.evaluate(() => window.changesAudit.setPlannerItems(Array.from({ length: 7 }, (_, group) => [
      ...Array.from({ length: 36 }, (_, i) => ({
        id: `tool_${group}_${i}`, type: "tool_call", toolName: "bash", args: { command: `echo ${group}-${i}` }, status: "success",
      })),
      { id: `reply_${group}`, type: "text", role: "assistant", content: `Result ${group}`, status: "success" },
    ]).flat()));
    await page.locator('[data-transcript-id="reply_6"]').waitFor();
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));
    await page.getByTestId("collapse-cards-trigger").evaluate(button => button.click());
    await page.clock.runFor(80);
    const mounted = await page.locator(".activity-summary-body-track .tool-call-card").count();
    assert.ok(mounted >= 14 && mounted <= 24, `expected one viewport plus a buffer, mounted ${mounted} cards`);
    const tail = page.getByTestId("tool-call-card").last();
    assert.match(await tail.textContent(), /echo 6-35/);
    for (let frame = 0; frame < 20 && await page.locator(".activity-summary-body-track").count(); frame++) {
      await page.clock.runFor(16);
    }
    assert.equal(await page.locator(".activity-summary-body-track").count(), 0);
    assert.ok(await page.getByTestId("tool-call-card").count() <= 24, "handoff should not mount the entire overscan");
    assert.match(await tail.textContent(), /echo 6-35/);
    await page.clock.runFor(80);
    await page.locator(".initial-query-scroll").evaluate(el => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -800, bubbles: true }));
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
    });
    await page.clock.runFor(150);
    assert.match(await page.getByTestId("tool-call-card").first().textContent(), /echo 0-0/);
  } finally { await context.close(); }
});

test("the last visible cards hold their position through the end of a virtualized expansion", async () => {
  const { page, context } = await fixture(754, 1.5);
  try {
    await page.evaluate(() => window.changesAudit.setPlannerItems(Array.from({ length: 84 }, (_, i) => ({
      id: `tool_${i}`, type: "tool_call", toolName: "bash", args: { command: `echo ${i}` }, result: "ok", status: "success",
    }))));
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));
    await page.getByTestId("collapse-cards-trigger").evaluate(button => button.click());
    const frames = [];
    for (let f = 0; f < 40; f++) {
      await page.clock.runFor(16);
      frames.push(await page.evaluate(() => {
        const track = document.querySelector(".activity-summary-header-track");
        const cards = [...document.querySelectorAll(".tool-call-card")].slice(-3);
        return { phase: track ? track.getBoundingClientRect().height : "idle", tops: cards.map(card => card.getBoundingClientRect().top) };
      }));
    }
    const lastAnimated = frames.findLastIndex(frame => frame.phase !== "idle");
    assert.ok(frames.some(frame => typeof frame.phase === "number" && frame.phase > 0));
    assert.equal(frames[lastAnimated]?.phase, 0, "the summary strip closes before handoff");
    assert.ok((lastAnimated + 1) * 16 < 288, "a settled, viewport-sized expansion shouldn't linger at the end");
    const { tops } = frames[lastAnimated];
    assert.equal(tops.length, 3);
    for (const frame of frames.slice(lastAnimated + 1)) assert.deepEqual(frame.tops, tops);
  } finally { await context.close(); }
});

for (const reversals of [3, 4]) test(`global card toggles preserve the displayed height when reversed mid-animation (${reversals} reversals)`, async () => {
  const { page, context } = await fixture(reversals === 3 ? OVERFLOW_TOGGLE_HEIGHT : 760);
  try {
    const samples = await page.evaluate(async reversals => {
      const toggle = document.querySelector('[data-testid="collapse-cards-trigger"]');
      const samples = [];
      toggle.click();
      for (let reversal = 0; reversal < reversals; reversal++) {
        await new Promise(resolve => setTimeout(resolve, 100));
        const tracks = [...document.querySelectorAll('.activity-summary-body-track')];
        const before = tracks.map(track => ({ height: track.getBoundingClientRect().height, opacity: Number(getComputedStyle(track).opacity) }));
        const reply = document.querySelector('[data-transcript-id="p-text-1"]');
        const top = reply.getBoundingClientRect().top;
        for (const type of ["pointerdown", "pointerup"]) toggle.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse" }));
        toggle.click();
        await new Promise(requestAnimationFrame);
        const textShift = reply.getBoundingClientRect().top - top;
        samples.push(...tracks.map((track, index) => ({
          before: before[index], after: { height: track.getBoundingClientRect().height, opacity: Number(getComputedStyle(track).opacity) },
          reversal, textShift,
        })));
      }
      return samples;
    }, reversals);
    assert.ok(samples.length > 0);
    assert.ok(samples.every(s => s.before.height === s.after.height && Math.abs(s.before.opacity - s.after.opacity) <= 0.02), JSON.stringify(samples));
    assert.ok(samples.every(s => s.textShift === 0), JSON.stringify(samples));
    await page.waitForFunction(() => !document.querySelector('.activity-summary-row[data-transition]'));
    assert.equal(await page.getByTestId("collapse-cards-trigger").getAttribute("aria-pressed"), String(reversals % 2 === 1));
    assert.equal(await page.getByTestId("activity-summary-row").count(), reversals % 2 === 1 ? 2 : 0);
  } finally { await context.close(); }
});

test("replies do not reverse direction when a global card toggle crosses the scroll threshold", async () => {
  const { page, context } = await fixture(OVERFLOW_TOGGLE_HEIGHT, 1.5);
  try {
    const scroller = page.locator(".initial-query-scroll");
    const overflows = () => scroller.evaluate(el => el.scrollHeight > el.clientHeight);
    assert.equal(await overflows(), false);
    for (const expanding of [true, false]) {
      const tops = await page.getByTestId("collapse-cards-trigger").evaluate(async toggle => {
        const reply = document.querySelector('[data-transcript-id="p-text-1"] .chat-message-row');
        const tops = [reply.getBoundingClientRect().top];
        toggle.click();
        const start = performance.now();
        do {
          await new Promise(requestAnimationFrame);
          tops.push(reply.getBoundingClientRect().top);
        } while (performance.now() - start < 550);
        return tops;
      });
      assert.equal(await overflows(), expanding);
      const direction = Math.sign(tops.at(-1) - tops[0]);
      assert.ok(tops.slice(1).every((top, i) => (top - tops[i]) * direction >= 0), JSON.stringify(tops));
      assert.ok(Math.min(...tops) >= Math.min(tops[0], tops.at(-1)) &&
        Math.max(...tops) <= Math.max(tops[0], tops.at(-1)), JSON.stringify(tops));
    }
  } finally { await context.close(); }
});

test("streaming updates do not move the footer during global card expansion and collapse", async () => {
  const { page, context } = await fixture();
  try {
    await page.evaluate(() => window.changesAudit.setPlannerItems(Array.from({ length: 40 }, (_, i) => ([{
      id: `tool_${i}`, type: "tool_call", toolName: "bash", args: { command: `echo ${i}` }, result: "ok", status: "success",
    }, { id: `text_${i}`, type: "text", role: "assistant", content: `Step ${i}: This reply keeps the conversation taller than the viewport.`, status: "success" }])).flat()));
    await page.waitForTimeout(150);
    for (let i = 0; i < 2; i++) {
      const samples = await page.getByTestId("collapse-cards-trigger").evaluate(async toggle => {
        const tops = [toggle.getBoundingClientRect().top];
        let frame = 0;
        toggle.click();
        const start = performance.now();
        do {
          await new Promise(requestAnimationFrame);
          tops.push(toggle.getBoundingClientRect().top);
          if (++frame % 3 === 0 && performance.now() - start < 320) {
            window.changesAudit.setPlannerItems(previous => [...previous, {
              id: `live_${performance.now()}`, type: "text", role: "assistant", status: "running", content: "A streamed update arrives during the card transition.",
            }]);
          }
        } while (performance.now() - start < 650);
        return tops;
      });
      assert.ok(samples.every(top => top === samples[0]), JSON.stringify(samples));
    }
  } finally { await context.close(); }
});

test("the global cards toggle animates through the text-summary-streaming-text layout", async () => {
  const { page, context } = await fixture(660, 1.25);
  try {
    await page.evaluate(() => window.changesAudit.setPlannerItems([
      { id: "text_upper", type: "text", role: "assistant", content: `Reply above the activity strip. ${"Preserve this visible context. ".repeat(12)}`, status: "success" },
      { id: "tool_middle_1", type: "tool_call", toolName: "bash", args: { command: "echo first" }, result: "first result\\n".repeat(15), status: "success" },
      { id: "tool_middle_2", type: "tool_call", toolName: "bash", args: { command: "echo second" }, result: "second result\\n".repeat(15), status: "success" },
      { id: "text_lower", type: "text", role: "assistant", content: "Streaming final reply below the activity strip.", status: "running" },
    ]));
    await page.locator('[data-transcript-id="text_lower"]').waitFor();
    const toggle = page.getByTestId("collapse-cards-trigger");
    for (const collapsed of [false, true]) {
      const samples = await toggle.evaluate(async toggle => {
        const upper = document.querySelector('[data-transcript-id="text_upper"]');
        const lower = document.querySelector('[data-transcript-id="text_lower"]');
        const frames = [];
        toggle.click();
        const start = performance.now();
        do {
          await new Promise(requestAnimationFrame);
          frames.push({
            upper: upper.getBoundingClientRect().top,
            lower: lower.getBoundingClientRect().top,
            transitioning: Boolean(document.querySelector('.activity-summary-row[data-transition]')),
          });
        } while (performance.now() - start < 420);
        return frames;
      });
      assert.ok(samples.some(frame => frame.transitioning), "streaming output must keep the card transition visible");
      for (const key of ["upper", "lower"]) {
        const positions = samples.map(frame => frame[key]);
        const direction = Math.sign(positions.at(-1) - positions[0]);
        assert.ok(positions.slice(1).every((position, index) => direction
          ? (position - positions[index]) * direction >= 0
          : position === positions[index]), `${key} moved in both directions: ${JSON.stringify(positions)}`);
      }
      await page.waitForFunction(expected => document.querySelector('[data-testid="collapse-cards-trigger"]')
        ?.getAttribute("aria-pressed") === String(expected), collapsed);
      assert.equal(await page.locator('[data-transcript-id="text_upper"]').count(), 1);
      assert.equal(await page.locator('[data-transcript-id="text_lower"]').count(), 1);
      if (collapsed) assert.equal(await page.getByTestId("activity-summary-row").count(), 1);
      else assert.equal(await page.getByTestId("activity-summary-row").count(), 0);
    }
  } finally { await context.close(); }
});

test("a summary strip stays anchored while its live cards change and the toggle is reversed", async () => {
  const { page, context } = await fixture();
  try {
    await page.evaluate(() => window.changesAudit.setPlannerItems(Array.from({ length: 30 }, (_, i) => ([{
      id: `tool_${i}`, type: "tool_call", toolName: "bash", args: { command: `echo ${i}` }, result: "ok", status: "success",
    }, { id: `think_${i}`, type: "thinking", role: "assistant", content: "Initial reasoning.\n\n".repeat(4), status: "running" }, { id: `text_${i}`, type: "text", role: "assistant", content: `Step ${i}: A reply separating the summary strips.`, status: "success" }])).flat()));
    await page.waitForTimeout(200);
    const samples = await page.evaluate(async () => {
      const scroll = document.querySelector('.initial-query-scroll');
      const bounds = scroll.getBoundingClientRect();
      const trigger = [...scroll.querySelectorAll('[data-testid="activity-summary-trigger"]')].find(el => {
        const rect = el.getBoundingClientRect();
        return rect.top > bounds.top + 80 && rect.bottom < bounds.bottom - 180;
      });
      if (!trigger) throw new Error('No visible summary trigger');
      const tops = [trigger.getBoundingClientRect().top];
      trigger.click();
      const start = performance.now();
      let reversed = false;
      do {
        await new Promise(requestAnimationFrame);
        tops.push(trigger.getBoundingClientRect().top);
        window.changesAudit.setPlannerItems(previous => previous.map(item => item.type === 'thinking' ? { ...item, content: `${item.content}More live reasoning.\n\n` } : item));
        if (!reversed && performance.now() - start > 100) {
          trigger.click();
          reversed = true;
        }
      } while (performance.now() - start < 600);
      return tops;
    });
    assert.ok(Math.max(...samples) - Math.min(...samples) <= 2, JSON.stringify(samples));
  } finally { await context.close(); }
});

test("text above activity summaries moves monotonically during footer toggles", async () => {
  const { page, context } = await fixture(660, 1.25);
  try {
    await page.evaluate(() => window.changesAudit.setPlannerItems([
      { id: "text_upper", type: "text", role: "assistant", content: "Visible context above the summary. ".repeat(12), status: "success" },
      ...Array.from({ length: 4 }, (_, i) => ({ id: `tool_middle_${i}`, type: "tool_call", toolName: "bash", args: { command: `echo ${i}` }, result: "ok", status: "success" })),
      { id: "text_lower", type: "text", role: "assistant", content: "Final reply below the summary.", status: "success" },
    ]));
    await page.locator('[data-transcript-id="text_lower"]').waitFor();
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));
    for (const height of [900, 660, 530]) {
      await page.setViewportSize({ width: 1280, height });
      await page.clock.runFor(200);
      for (const expanding of [true, false]) {
        await page.getByTestId("collapse-cards-trigger").evaluate(button => button.click());
        const positions = [];
        const ink = [];
        for (let i = 0; i < 40; i++) {
          await page.clock.runFor(16);
          if (height === 900 && i % 4 === 0) {
            const rect = await page.locator('[data-transcript-id="text_upper"]').boundingBox();
            ink.push(await page.screenshot({ clip: { x: Math.ceil(rect.x + 15), y: Math.ceil(rect.y + 5), width: 300, height: 10 } }));
          }
          positions.push(await page.locator('[data-transcript-id="text_upper"]').evaluate(el => el.getBoundingClientRect().top));
        }
        assert.ok(ink.every(image => image.equals(ink[0])), `upper text ink moved: ${expanding}`);
        const direction = Math.sign(positions.at(-1) - positions[0]);
        assert.ok(positions.slice(1).every((top, i) => direction === 0 ? top === positions[i] : (top - positions[i]) * direction >= 0), JSON.stringify({ height, expanding, positions }));
      }
    }
  } finally { await context.close(); }
});

test("multi-summary rich text lists, card interiors, and last-card shadows stay monotonic and aligned at fractional DPI", async () => {
  for (const dpr of [1.25, 1.5]) {
    const { page, context } = await fixture(700, dpr);
    try {
      await page.setViewportSize({ width: 1281, height: 700 });
      await page.evaluate(() => window.changesAudit.setPlannerItems([
        { id: "p-text-0", type: "text", role: "assistant", content: "Lead context:\n\n- Bullet item one\n- Bullet item two with `code`\n- Bullet item three", status: "success" },
        { id: "p-tool-1", type: "tool_call", toolName: "bash", args: { command: "echo 1" }, result: "ok", status: "success" },
        { id: "p-tool-2", type: "tool_call", toolName: "read", args: { path: "src/App.tsx" }, result: "ok", status: "success" },
        { id: "p-tool-3", type: "tool_call", toolName: "bash", args: { command: "echo 3" }, result: "ok", status: "success" },
        { id: "p-text-1", type: "text", role: "assistant", content: "Middle summary:\n\n- List item A\n- List item B", status: "success" },
        { id: "p-tool-4", type: "tool_call", toolName: "edit", args: { path: "src/components/ActivitySummaryRow.tsx" }, result: "ok", status: "success" },
        { id: "p-text-2", type: "text", role: "assistant", content: "Closing notes:\n\n- Result one\n- Result two", status: "success" },
      ]));
      await page.locator('[data-transcript-id="p-text-2"] li').first().waitFor();
      await page.clock.install();
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));

      for (const expanding of [true, false]) {
        const frames = [];
        const sample = () => page.evaluate(() => {
          const scroller = document.querySelector(".initial-query-scroll");
          const rows = ["p-text-0", "p-text-1", "p-text-2"].map(id => {
            const el = document.querySelector(`[data-transcript-id="${id}"]`);
            const li = el?.querySelector("li");
            return {
              id,
              top: el?.getBoundingClientRect().top ?? null,
              liTop: li?.getBoundingClientRect().top ?? null,
            };
          });
          const tracks = [...document.querySelectorAll(".activity-summary-body-track")].map(track => {
            const clip = track.parentElement;
            const trackRect = track.getBoundingClientRect();
            const clipRect = clip.getBoundingClientRect();
            const innerH = track.firstElementChild.getBoundingClientRect().height;
            return {
              h: trackRect.height,
              innerH,
              trackBottom: trackRect.bottom,
              clipBottom: clipRect.bottom,
              clipOverflow: getComputedStyle(clip).overflow,
              clipMargin: getComputedStyle(clip).overflowClipMargin,
            };
          });
          const card0 = document.querySelector(".tool-call-card")?.getBoundingClientRect() ?? null;
          return {
            st: scroller.scrollTop,
            rows,
            tracks,
            card0Top: card0?.top ?? null,
            transitioning: Boolean(document.querySelector(".activity-summary-row[data-transition]")),
          };
        });

        frames.push(await sample());
        await page.getByTestId("collapse-cards-trigger").evaluate(button => button.click());
        for (let i = 0; i < 32; i++) {
          await page.clock.runFor(16);
          frames.push(await sample());
        }
        await page.clock.runFor(200);
        frames.push(await sample());

        // ScrollTop and every rich-text row + bullet list item move monotonically.
        for (const series of [
          { label: "scrollTop", values: frames.map(frame => frame.st) },
          ...["p-text-0", "p-text-1", "p-text-2"].flatMap(id => [
            { label: `${id}.top`, values: frames.map(frame => frame.rows.find(r => r.id === id).top) },
            { label: `${id}.liTop`, values: frames.map(frame => frame.rows.find(r => r.id === id).liTop) },
          ]),
        ]) {
          const dir = Math.sign(series.values.at(-1) - series.values[0]);
          assert.ok(
            series.values.slice(1).every((value, idx) => dir === 0
              ? Math.abs(value - series.values[idx]) <= 0.05
              : (value - series.values[idx]) * dir >= -0.05),
            `dpr=${dpr} expanding=${expanding} ${series.label} reversed: ${JSON.stringify(series.values)}`,
          );
        }

        // Tracks never overshoot intrinsic height, never reopen after hitting 0,
        // never rely on overflow-clip-margin, and never bleed mid-reveal.
        const lastTransIdx = frames.findLastIndex(frame => frame.transitioning);
        assert.ok(lastTransIdx >= 1);
        const trackCount = frames[1].tracks.length;
        for (let t = 0; t < trackCount; t++) {
          let hitZero = false;
          for (let i = 1; i <= lastTransIdx; i++) {
            const tr = frames[i].tracks[t];
            assert.equal(tr.clipMargin, "0px", "shadow preservation must not rely on overflow-clip-margin");
            assert.ok(tr.h <= tr.innerH + 0.05, `track[${t}] overshot: ${tr.h} > ${tr.innerH}`);
            if (expanding && tr.h > 0 && tr.h < tr.innerH - 0.5) {
              assert.ok(Math.abs(tr.clipBottom - tr.trackBottom) <= 0.5, `track[${t}] bled mid-reveal`);
            }
            if (!expanding) {
              if (tr.h === 0) hitZero = true;
              else assert.equal(hitZero, false, `track[${t}] reopened after hitting 0 at frame ${i}`);
            }
          }
        }

        // First card keeps a constant device-pixel phase from first visible frame through handoff.
        if (expanding) {
          const settledTop = frames.at(-1).card0Top;
          const visibleTops = frames
            .filter((frame, idx) => idx > 0 && frame.tracks[0]?.h > 0 && frame.card0Top !== null)
            .map(frame => frame.card0Top);
          assert.ok(visibleTops.length > 0);
          for (const top of visibleTops) {
            const devDelta = (top - settledTop) * dpr;
            assert.ok(Math.abs(devDelta - Math.round(devDelta)) < 0.05,
              `dpr=${dpr} card0 shifted subpixel phase: top=${top}, settled=${settledTop}`);
          }
        }
      }
    } finally { await context.close(); }
  }
});

test("scrolled-up multi-summary expansion hands off without jumping visible rich text", async () => {
  const { page, context } = await fixture(720, 1.5);
  try {
    await page.evaluate(() => window.changesAudit.setPlannerItems([
      { id: "p-text-0", type: "text", role: "assistant", content: "Intro:\n\n- Line 1\n- Line 2\n- Line 3", status: "success" },
      { id: "p-think-1", type: "thinking", role: "assistant", content: "Reasoning:\n\n- Step 1\n- Step 2\n- Step 3\n- Step 4", status: "success" },
      { id: "p-tool-1", type: "tool_call", toolName: "bash", args: { command: "echo 1" }, result: "ok", status: "success" },
      { id: "p-tool-2", type: "tool_call", toolName: "read", args: { path: "src/App.tsx" }, result: "ok", status: "success" },
      { id: "p-text-1", type: "text", role: "assistant", content: "Middle:\n\n- Point A\n- Point B", status: "success" },
      { id: "p-tool-3", type: "tool_call", toolName: "edit", args: { path: "src/a.ts" }, result: "ok", status: "success" },
      { id: "p-tool-4", type: "tool_call", toolName: "bash", args: { command: "npm test" }, result: "ok", status: "success" },
      { id: "p-text-2", type: "text", role: "assistant", content: "Outro:\n\n- Final A\n- Final B", status: "success" },
    ]));
    await page.locator('[data-transcript-id="p-text-2"]').waitFor();
    await page.evaluate(() => {
      const scroller = document.querySelector(".initial-query-scroll");
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -20, bubbles: true }));
      scroller.scrollTop = Math.max(0, scroller.scrollTop - 20);
    });
    await page.waitForTimeout(100);
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));

    await page.getByTestId("collapse-cards-trigger").evaluate(button => button.click());
    let finalAnimatedTop = null;
    for (let i = 0; i < 32; i++) {
      await page.clock.runFor(16);
      const state = await page.evaluate(() => ({
        transitioning: Boolean(document.querySelector(".activity-summary-row[data-transition]")),
        top: document.querySelector('[data-transcript-id="p-text-1"]').getBoundingClientRect().top,
        leakedTrack: [...document.querySelectorAll(".activity-summary-body-track")].some(track => {
          const h = track.getBoundingClientRect().height;
          const innerH = track.firstElementChild.getBoundingClientRect().height;
          return h > 0 && h < innerH - 0.5 && getComputedStyle(track.parentElement).overflow === "visible";
        }),
      }));
      assert.equal(state.leakedTrack, false, "capped or partially revealed tracks must stay clipped");
      if (state.transitioning) finalAnimatedTop = state.top;
    }
    await page.clock.runFor(200);
    const settledTop = await page.evaluate(() =>
      document.querySelector('[data-transcript-id="p-text-1"]').getBoundingClientRect().top,
    );
    assert.ok(finalAnimatedTop !== null);
    assert.ok(Math.abs(settledTop - finalAnimatedTop) <= 0.5,
      `visible middle reply jumped at handoff: ${finalAnimatedTop} -> ${settledTop}`);
  } finally { await context.close(); }
});

test("collapse handoff unmounts cards in one commit without scrollTop spikes or notice margin pull", async () => {
  const { page, context } = await fixture(700, 2);
  try {
    await page.evaluate(() => window.changesAudit.setPlannerItems([
      { id: "p-text-0", type: "text", role: "assistant", content: "Lead:\n\n- Bullet A\n- Bullet B", status: "success" },
      { id: "p-notice-0", type: "notice", role: "system", noticeKind: "auto_retry", title: "Retrying", content: "Attempt 2 of 3", status: "success" },
      { id: "p-text-1", type: "text", role: "assistant", content: "Middle:\n\n- Item 1\n- Item 2", status: "success" },
      { id: "p-think-1", type: "thinking", role: "assistant", content: "Steps:\n\n- Check A\n- Check B", status: "success" },
      { id: "p-tool-1", type: "tool_call", toolName: "bash", args: { command: "echo 1" }, result: "ok", status: "success" },
      { id: "p-tool-2", type: "tool_call", toolName: "read", args: { path: "src/App.tsx" }, result: "ok", status: "success" },
      { id: "p-tool-3", type: "tool_call", toolName: "edit", args: { path: "src/a.ts" }, result: "ok", status: "success" },
      { id: "p-text-2", type: "text", role: "assistant", content: "End:\n\n- Done 1\n- Done 2", status: "success" },
    ]));
    await page.locator('[data-transcript-id="p-text-2"] li').first().waitFor();
    await page.evaluate(() => {
      const scroller = document.querySelector(".initial-query-scroll");
      const desc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
      window.__scrollWrites = [];
      Object.defineProperty(scroller, "scrollTop", {
        get() { return desc.get.call(this); },
        set(value) {
          const before = desc.get.call(this);
          desc.set.call(this, value);
          const after = desc.get.call(this);
          window.__scrollWrites.push({ before, after });
        },
        configurable: true,
      });
    });

    for (const expanding of [true, false]) {
      await page.evaluate(() => { window.__scrollWrites = []; });
      await page.getByTestId("collapse-cards-trigger").click();
      await page.waitForTimeout(550);
      const writes = await page.evaluate(() => window.__scrollWrites);
      if (writes.length >= 2) {
        const overallDir = Math.sign(writes.at(-1).after - writes[0].before);
        for (const write of writes) {
          const stepDelta = write.after - write.before;
          if (Math.abs(stepDelta) <= 0.5) continue;
          assert.ok(overallDir !== 0 && Math.sign(stepDelta) === overallDir,
            `expanding=${expanding} non-monotonic scrollTop write: ${JSON.stringify(write)} in ${JSON.stringify(writes)}`);
        }
      }
    }
  } finally { await context.close(); }
});

test("virtualized expansion with error cards keeps bottom rich-text bullet lists fixed without fractional sink or unmount", async () => {
  const { page, context } = await fixture(620, 2);
  try {
    const items = [
      { id: "lead-0", type: "text", role: "assistant", status: "success", content: "Turn 1\n\n- A\n- B\n- C\n- D" },
      { id: "lead-1", type: "text", role: "assistant", status: "success", content: "Turn 2\n\n- E\n- F\n- G\n- H" },
      { id: "lead-2", type: "text", role: "assistant", status: "success", content: "Turn 3\n\n- I\n- J\n- K\n- L" },
    ];
    for (let i = 0; i < 42; i++) {
      items.push(i === 3 || i === 18
        ? { id: `err_${i}`, type: "text", role: "system", isError: true, status: "error", content: `Command failed on step ${i}\nSecond line of error output for wrapping check` }
        : { id: `tool_${i}`, type: "tool_call", toolName: "bash", args: { command: `echo step ${i}` }, result: "ok", status: "success" });
    }
    items.push({
      id: "final-reply",
      type: "text",
      role: "assistant",
      status: "success",
      content: "Summary paragraph:\n\n- Bullet item one with `inline` code\n- Bullet item two with details\n- Bullet item three\n\nClosing line.",
    });
    await page.evaluate(next => window.changesAudit.setPlannerItems(next), items);
    await page.locator('[data-transcript-id="final-reply"] li').first().waitFor();
    await page.waitForTimeout(150);

    for (const scrollUp of [0, 40]) {
      if (scrollUp > 0) {
        await page.evaluate(dy => {
          const scroller = document.querySelector(".initial-query-scroll");
          scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -dy, bubbles: true }));
          scroller.scrollTop = Math.max(0, scroller.scrollTop - dy);
        }, scrollUp);
        await page.waitForTimeout(100);
      }

      for (const expanding of [true, false]) {
        const samples = await page.evaluate(async () => {
          const trigger = document.querySelector('[data-testid="collapse-cards-trigger"]');
          const out = [];
          const read = () => {
            const reply = document.querySelector('[data-transcript-id="final-reply"]');
            const ul = reply?.querySelector("ul");
            const li = reply?.querySelector("li");
            const padTop = document.querySelector(".planner-transcript > div")?.style.paddingTop ?? "0px";
            return {
              replyTop: reply ? +reply.getBoundingClientRect().top.toFixed(3) : null,
              ulTop: ul ? +ul.getBoundingClientRect().top.toFixed(3) : null,
              liTop: li ? +li.getBoundingClientRect().top.toFixed(3) : null,
              padTop: parseFloat(padTop) || 0,
            };
          };
          out.push(read());
          trigger.click();
          const start = performance.now();
          while (performance.now() - start < 650) {
            await new Promise(requestAnimationFrame);
            out.push(read());
          }
          return out;
        });

        const base = samples[0];
        for (const sample of samples) {
          assert.equal(sample.replyTop, base.replyTop, `scrollUp=${scrollUp} expanding=${expanding} reply shifted/unmounted: ${JSON.stringify(sample)} vs ${JSON.stringify(base)}`);
          assert.equal(sample.ulTop, base.ulTop, `scrollUp=${scrollUp} expanding=${expanding} ul shifted: ${JSON.stringify(sample)} vs ${JSON.stringify(base)}`);
          assert.equal(sample.liTop, base.liTop, `scrollUp=${scrollUp} expanding=${expanding} li shifted: ${JSON.stringify(sample)} vs ${JSON.stringify(base)}`);
        assert.ok(sample.padTop === Math.round(sample.padTop), `virtualized paddingTop must stay integer: ${sample.padTop}`);
      }
    }
  }
  } finally { await context.close(); }
});

test("collapsing an expanded CoT card and standalone notice keeps rich text free of handoff jumps and dissolves the final slit", async () => {
  const { page, context } = await fixture(700, 2);
  try {
    await page.evaluate(() => window.changesAudit.setPlannerItems([
      { id: "p-text-0", type: "text", role: "assistant", content: "Lead:\n\n- A\n- B", status: "success" },
      { id: "p-think-0", type: "thinking", role: "assistant", content: "", status: "success" },
      { id: "p-think-1", type: "thinking", role: "assistant", content: "Reasoning:\n\n- Step 1\n- Step 2\n- Step 3\n- Step 4", status: "success" },
      { id: "p-text-1", type: "text", role: "assistant", content: "Bottom reply:\n\n- Point 1\n- Point 2\n- Point 3", status: "success" },
      { id: "p-notice-1", type: "notice", role: "system", noticeKind: "auto_retry", title: "Retrying", content: "Attempt 2 of 3", status: "success" },
    ]));
    await page.locator('[data-transcript-id="p-text-1"] li').first().waitFor();
    // Expand first so CoT cards and the standalone notice are visible.
    await page.getByTestId("collapse-cards-trigger").click();
    await page.waitForTimeout(450);

    const cotHeights = await page.evaluate(() =>
      [...document.querySelectorAll(".thinking-card")].map(el => el.getBoundingClientRect().height),
    );
    assert.ok(cotHeights.length === 2);
    for (const h of cotHeights) {
      assert.equal(h, Math.round(h), `CoT card height must be an integer: ${h}`);
    }

    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));
    await page.getByTestId("collapse-cards-trigger").evaluate(button => button.click());

    const frames = [];
    for (let i = 0; i < 28; i++) {
      await page.clock.runFor(16);
      frames.push(await page.evaluate(() => {
        const reply = document.querySelector('[data-transcript-id="p-text-1"]');
        const clip = document.querySelector(".activity-summary-body-clip");
        const track = document.querySelector(".activity-summary-body-track");
        return {
          trans: Boolean(document.querySelector(".activity-summary-row[data-transition]")),
          replyTop: reply ? +reply.getBoundingClientRect().top.toFixed(2) : null,
          slitH: track ? +track.getBoundingClientRect().height.toFixed(2) : null,
          clipOpacity: clip ? (clip.style.opacity ? parseFloat(clip.style.opacity) : 1) : null,
        };
      }));
    }
    await page.clock.runFor(200);
    const settledTop = await page.evaluate(() =>
      +document.querySelector('[data-transcript-id="p-text-1"]').getBoundingClientRect().top.toFixed(2),
    );

    const lastTransIdx = frames.findLastIndex(f => f.trans);
    assert.ok(lastTransIdx >= 1);
    assert.ok(Math.abs(settledTop - frames[lastTransIdx].replyTop) <= 0.5,
      `bottom reply jumped at handoff after notice+CoT collapse: ${frames[lastTransIdx].replyTop} -> ${settledTop}`);
    const slitFrames = frames.filter(f => f.slitH !== null && f.slitH > 0 && f.slitH < 16);
    assert.ok(slitFrames.length > 0, `sample the narrowing collapse slit before handoff: ${JSON.stringify(frames)}`);
    assert.ok(slitFrames.every(f => f.clipOpacity !== null && f.clipOpacity < 1),
      `disappearing collapse slit should fade instead of snapping: ${JSON.stringify(slitFrames)}`);
  } finally { await context.close(); }
});

test("global expand interrupts an in-flight local summary expand without leaving CollapsibleCardBody clipped", async () => {
  const { page, context } = await fixture(620, 1);
  try {
    const items = [
      { id: "lead", type: "text", role: "assistant", status: "success", content: "Lead message" },
    ];
    for (let i = 0; i < 6; i++) {
      items.push({
        id: `tool_${i}`,
        type: "tool_call",
        toolName: "bash",
        args: { command: `echo step ${i}` },
        result: "ok",
        status: "success",
      });
    }
    items.push({ id: "tail", type: "text", role: "assistant", status: "success", content: "Tail reply" });
    await page.evaluate(next => window.changesAudit.setPlannerItems(next), items);
    await page.locator('[data-testid="activity-summary-trigger"]').waitFor();
    await page.waitForTimeout(100);

    const result = await page.evaluate(async () => {
      const summaryTrigger = document.querySelector('[data-testid="activity-summary-trigger"]');
      const globalTrigger = document.querySelector('[data-testid="collapse-cards-trigger"]');
      summaryTrigger.click();
      // Interrupt the local CollapsibleCardBody expand mid-flight with a global expand.
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      globalTrigger.click();
      const start = performance.now();
      let stuckOpacityDuringGlobal = false;
      while (performance.now() - start < 700) {
        await new Promise(requestAnimationFrame);
        const bodyTrack = document.querySelector(".activity-summary-body-track");
        const collapsibleOuter = bodyTrack?.firstElementChild?.firstElementChild;
        if (collapsibleOuter && collapsibleOuter.style.opacity && parseFloat(collapsibleOuter.style.opacity) < 1) {
          stuckOpacityDuringGlobal = true;
        }
      }
      const cards = document.querySelectorAll(".tool-call-card");
      const firstCardRect = cards[0]?.getBoundingClientRect();
      const lastCardRect = cards[cards.length - 1]?.getBoundingClientRect();
      return {
        cardCount: cards.length,
        stuckOpacityDuringGlobal,
        cardsHeight: firstCardRect && lastCardRect ? Math.round(lastCardRect.bottom - firstCardRect.top) : 0,
      };
    });

    assert.equal(result.cardCount, 6, "all 6 tool cards should be rendered after global expand settles");
    assert.equal(result.stuckOpacityDuringGlobal, false, "CollapsibleCardBody must clear its in-flight opacity/height when durationMs drops to 0");
    assert.ok(result.cardsHeight > 120, `expanded cards should occupy full intrinsic height, got ${result.cardsHeight}`);
  } finally { await context.close(); }
});

test("expanding summaries with non-step-aligned error cards preserves device-pixel card interior alignment at fractional DPI", async () => {
  const { context, page } = await fixture(640, 1.25);
  try {
    await page.evaluate(() => {
      const makeBash = (id, n) => ({
        id,
        type: "tool_call",
        toolName: "bash",
        args: { command: `echo step ${n}` },
        result: "ok",
        status: "success",
      });
      window.changesAudit.setPlannerItems([
        { id: "intro", type: "text", role: "assistant", status: "success", content: Array.from({ length: 12 }, (_, i) => `Intro paragraph ${i + 1}.`).join("\n\n") },
        makeBash("t1", 1),
        makeBash("t2", 2),
        { id: "mid", type: "text", role: "assistant", status: "success", content: "Middle reply" },
        makeBash("t3", 3),
        {
          id: "err-bottom",
          type: "error",
          error: "The ChatGPT user has reached their Subscription Sharing usage limit. Please try again later or upgrade the account plan.",
        },
      ]);
    });
    await page.locator('[data-testid="activity-summary-row"]').nth(1).waitFor();
    await page.waitForTimeout(100);
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));

    await page.getByTestId("collapse-cards-trigger").evaluate(b => b.click());
    const frames = [];
    for (let i = 0; i < 30; i++) {
      await page.clock.runFor(16);
      frames.push(await page.evaluate(() => {
        const trans = Boolean(document.querySelector(".activity-summary-row[data-transition]"));
        const cards = [...document.querySelectorAll(".tool-call-card, .thinking-card")].map((c, idx) => ({
          idx,
          top: c.getBoundingClientRect().top,
          h: c.getBoundingClientRect().height,
        }));
        return { trans, cards };
      }));
    }
    await page.clock.runFor(300);
    const settled = await page.evaluate(() =>
      [...document.querySelectorAll(".tool-call-card, .thinking-card")].map((c, idx) => ({
        idx,
        top: c.getBoundingClientRect().top,
        h: c.getBoundingClientRect().height,
      })),
    );

    const lastTransIdx = frames.findLastIndex(f => f.trans);
    assert.ok(lastTransIdx >= 5, `expected multi-frame expand transition, got ${lastTransIdx}`);
    const phaseErrors = [];
    for (let f = 1; f <= lastTransIdx; f++) {
      for (const s of settled) {
        const cur = frames[f].cards[s.idx];
        if (!cur || cur.top < 0 || cur.top > 560) continue;
        const devDelta = (cur.top - s.top) * 1.25;
        if (Math.abs(devDelta - Math.round(devDelta)) > 0.05) {
          phaseErrors.push({ f, idx: s.idx, curTop: cur.top, settledTop: s.top, devDelta });
        }
      }
    }
    assert.deepEqual(phaseErrors, [], `expected all visible cards to match settled device-pixel phase during expand: ${JSON.stringify(phaseErrors.slice(0, 6))}`);
  } finally { await context.close(); }
});

test("single tool-card and thinking-card expand plus details disclosure keep rich text, inline code, and sibling cards aligned at 150% DPI without two-stage jump", async () => {
  const { context, page } = await fixture(680, 1.5);
  try {
    await page.evaluate(() => {
      window.changesAudit.setPlannerItems([
        { id: "intro", type: "text", role: "assistant", status: "success", content: Array.from({ length: 8 }, (_, i) => `Intro paragraph ${i + 1} with \`src/services/smoothConversationScroll.ts\` inline code.`).join("\n\n") },
        { id: "think1", type: "thinking", content: "Reasoning line 1.\n\nReasoning line 2.\n\nReasoning line 3.", status: "success" },
        { id: "t1", type: "tool_call", toolName: "bash", args: { command: "echo hello" }, result: "line 1\nline 2\nline 3", status: "success" },
        { id: "t2", type: "tool_call", toolName: "read", args: { path: "src/App.tsx" }, result: "ok", status: "success" },
        { id: "reply", type: "text", role: "assistant", status: "success", content: "Trailing rich text with `src/services/smoothConversationScroll.ts` inline code.\n\nTrailing rich text reply line two." },
      ]);
    });
    await page.getByTestId("collapse-cards-trigger").click();
    await page.waitForTimeout(450);

    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));

    // 1. Expand a ThinkingCard and verify header height stays constant and inline code + sibling card stay on exact integer device pixels
    const beforeThink = await page.evaluate(() => {
      const header = document.querySelector(".thinking-card-header");
      const code = [...document.querySelectorAll(".markdown-content code:not(pre code)")].at(-1);
      const sibling = document.querySelector(".tool-call-card");
      return {
        headerH: header?.getBoundingClientRect().height ?? null,
        codeTop: code?.getBoundingClientRect().top ?? null,
        siblingTop: sibling?.getBoundingClientRect().top ?? null,
      };
    });
    await page.locator(".thinking-card-header").first().click();
    const thinkFrames = [];
    for (let i = 0; i < 20; i++) {
      await page.clock.runFor(16);
      thinkFrames.push(await page.evaluate(() => {
        const header = document.querySelector(".thinking-card-header");
        const code = [...document.querySelectorAll(".markdown-content code:not(pre code)")].at(-1);
        const sibling = document.querySelector(".tool-call-card");
        return {
          headerH: header?.getBoundingClientRect().height ?? null,
          codeTop: code?.getBoundingClientRect().top ?? null,
          siblingTop: sibling?.getBoundingClientRect().top ?? null,
        };
      }));
    }
    await page.clock.runFor(300);
    const thinkErrs = [];
    for (let i = 0; i < thinkFrames.length; i++) {
      if (thinkFrames[i].headerH !== beforeThink.headerH) {
        thinkErrs.push({ i, kind: "headerH", before: beforeThink.headerH, cur: thinkFrames[i].headerH });
      }
      for (const key of ["codeTop", "siblingTop"]) {
        if (beforeThink[key] === null || thinkFrames[i][key] === null) continue;
        const devDelta = (thinkFrames[i][key] - beforeThink[key]) * 1.5;
        if (Math.abs(devDelta - Math.round(devDelta)) > 0.05) {
          thinkErrs.push({ i, key, before: beforeThink[key], cur: thinkFrames[i][key], devDelta });
        }
      }
    }
    assert.deepEqual(thinkErrs, [], `thinking-card expand should keep header constant and siblings phase-locked at 1.5x: ${JSON.stringify(thinkErrs.slice(0, 6))}`);

    // 2. Expand a single tool card and verify sibling card + trailing rich text stay on integer device-pixel deltas
    const beforeCard = await page.evaluate(() => {
      const cards = [...document.querySelectorAll(".tool-call-card")];
      const p = [...document.querySelectorAll(".markdown-content p")].at(-1);
      return {
        siblingTop: cards[1]?.getBoundingClientRect().top ?? null,
        replyTop: p?.getBoundingClientRect().top ?? null,
      };
    });
    await page.locator(".tool-call-header").first().click();
    const cardFrames = [];
    for (let i = 0; i < 20; i++) {
      await page.clock.runFor(16);
      cardFrames.push(await page.evaluate(() => {
        const cards = [...document.querySelectorAll(".tool-call-card")];
        const p = [...document.querySelectorAll(".markdown-content p")].at(-1);
        return {
          siblingTop: cards[1]?.getBoundingClientRect().top ?? null,
          replyTop: p?.getBoundingClientRect().top ?? null,
        };
      }));
    }
    await page.clock.runFor(300);
    const cardPhaseErrs = [];
    for (let i = 0; i < cardFrames.length; i++) {
      for (const key of ["siblingTop", "replyTop"]) {
        if (beforeCard[key] === null || cardFrames[i][key] === null) continue;
        const devDelta = (cardFrames[i][key] - beforeCard[key]) * 1.5;
        if (Math.abs(devDelta - Math.round(devDelta)) > 0.05) {
          cardPhaseErrs.push({ i, key, before: beforeCard[key], cur: cardFrames[i][key], devDelta });
        }
      }
    }
    assert.deepEqual(cardPhaseErrs, [], `single-card expand should stay on integer device-pixel grid at 1.5x: ${JSON.stringify(cardPhaseErrs.slice(0, 6))}`);

    // 3. Open workspace details disclosure and verify rich text stays on integer device-pixel deltas
    const beforeDetails = await page.evaluate(() => {
      const p = [...document.querySelectorAll(".markdown-content p")].at(-1);
      return p?.getBoundingClientRect().top ?? null;
    });
    await page.locator(".workspace-details-trigger").first().click();
    const detailFrames = [];
    for (let i = 0; i < 22; i++) {
      await page.clock.runFor(16);
      detailFrames.push(await page.evaluate(() => {
        const p = [...document.querySelectorAll(".markdown-content p")].at(-1);
        return p?.getBoundingClientRect().top ?? null;
      }));
    }
    await page.clock.runFor(300);
    const detailPhaseErrs = [];
    for (let i = 0; i < detailFrames.length; i++) {
      if (beforeDetails === null || detailFrames[i] === null) continue;
      const devDelta = (detailFrames[i] - beforeDetails) * 1.5;
      if (Math.abs(devDelta - Math.round(devDelta)) > 0.05) {
        detailPhaseErrs.push({ i, before: beforeDetails, cur: detailFrames[i], devDelta });
      }
    }
    assert.deepEqual(detailPhaseErrs, [], `details disclosure should stay on integer device-pixel grid at 1.5x: ${JSON.stringify(detailPhaseErrs.slice(0, 6))}`);

    // 4. With workspace details open, expanding and collapsing a single card must
    // keep `.workspace-details` pinned in place on every single frame (no 1-frame downward bounce).
    const detailsTopBeforeCard = await page.evaluate(() =>
      document.querySelector(".workspace-details")?.getBoundingClientRect().top ?? null,
    );
    await page.locator(".tool-call-header").nth(1).click();
    const detailsDuringExpand = [];
    for (let i = 0; i < 20; i++) {
      await page.clock.runFor(16);
      detailsDuringExpand.push(await page.evaluate(() =>
        document.querySelector(".workspace-details")?.getBoundingClientRect().top ?? null,
      ));
    }
    await page.clock.runFor(300);
    const detailsDrift = detailsDuringExpand
      .map((top, i) => ({ i, top, expected: detailsTopBeforeCard }))
      .filter(x => x.top !== null && x.expected !== null && Math.abs(x.top - x.expected) > 0.5);
    assert.deepEqual(detailsDrift, [], `open workspace details must not bounce during single-card expand: ${JSON.stringify(detailsDrift.slice(0, 6))}`);
  } finally { await context.close(); }
});

test("expanding trailing working-state summary cards keeps bottom-pinned cards free of secondary upward shift", async () => {
  const { page, context } = await fixture(620, 1.5);
  try {
    const items = [
      ...Array.from({ length: 12 }, (_, i) => ({
        id: `lead-${i}`,
        type: "text",
        role: "assistant",
        status: "success",
        content: `Milestone ${i + 1}: reviewing the graph and execution pipeline before the active tool burst.`,
      })),
      ...Array.from({ length: 18 }, (_, i) => ({
        id: `live_tool_${i}`,
        type: "tool_call",
        toolName: "bash",
        args: { command: `echo step ${i}` },
        result: "ok",
        status: "success",
      })),
    ];
    await page.evaluate(next => window.changesAudit.setPlannerItems(next), items);
    await page.locator('[data-testid="activity-summary-trigger"]').waitFor();
    await page.waitForTimeout(100);

    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));

    const before = await page.evaluate(() => ({
      detailsTop: document.querySelector(".workspace-details")?.getBoundingClientRect().top ?? null,
      summaryTextTop: document.querySelector(".activity-summary-text")?.getBoundingClientRect().top ?? null,
    }));

    await page.getByTestId("collapse-cards-trigger").evaluate(button => button.click());
    const expandFrames = [];
    for (let i = 0; i < 36; i++) {
      await page.clock.runFor(16);
      expandFrames.push(await page.evaluate(() => {
        const details = document.querySelector(".workspace-details");
        const cards = [...document.querySelectorAll(".tool-call-card")];
        const lastCard = cards.at(-1);
        return {
          trans: document.querySelectorAll(".activity-summary-row[data-transition]").length,
          detailsTop: details ? +details.getBoundingClientRect().top.toFixed(2) : null,
          detailsMarginTop: details ? details.style.marginTop : "",
          lastCardTop: lastCard ? +lastCard.getBoundingClientRect().top.toFixed(2) : null,
        };
      }));
    }
    await page.clock.runFor(160);
    const settledLastCardTop = await page.evaluate(() =>
      [...document.querySelectorAll(".tool-call-card")].at(-1)?.getBoundingClientRect().top ?? null,
    );

    const cardFrames = expandFrames.filter(f => f.lastCardTop !== null);
    assert.ok(cardFrames.length >= 6, `expected transition frames with visible cards, got ${cardFrames.length}`);
    assert.ok(settledLastCardTop !== null, "expected settled last card");
    for (const frame of cardFrames) {
      assert.equal(frame.detailsMarginTop, "", `workspace-details marginTop should not be animated: ${JSON.stringify(frame)}`);
      assert.ok(
        Math.abs(frame.detailsTop - before.detailsTop) <= 0.5,
        `workspace-details drifted during expand: before=${before.detailsTop}, frame=${JSON.stringify(frame)}`,
      );
      assert.ok(
        Math.abs(frame.lastCardTop - settledLastCardTop) <= 0.5,
        `trailing bottom-pinned card shifted during expand: settled=${settledLastCardTop}, frame=${JSON.stringify(frame)}`,
      );
    }

    // Collapsing back must also keep the footer stationary and return the
    // summary text to its exact starting vertical position without handoff jump.
    await page.getByTestId("collapse-cards-trigger").evaluate(button => button.click());
    const collapseFrames = [];
    for (let i = 0; i < 36; i++) {
      await page.clock.runFor(16);
      collapseFrames.push(await page.evaluate(() => ({
        trans: document.querySelectorAll(".activity-summary-row[data-transition]").length,
        detailsTop: document.querySelector(".workspace-details")?.getBoundingClientRect().top ?? null,
        lastCardTop: [...document.querySelectorAll(".tool-call-card")].at(-1)?.getBoundingClientRect().top ?? null,
        summaryTextTop: document.querySelector(".activity-summary-text")?.getBoundingClientRect().top ?? null,
      })));
    }
    await page.clock.runFor(160);
    const afterCollapse = await page.evaluate(() => ({
      detailsTop: document.querySelector(".workspace-details")?.getBoundingClientRect().top ?? null,
      summaryTextTop: document.querySelector(".activity-summary-text")?.getBoundingClientRect().top ?? null,
    }));
    assert.ok(collapseFrames.some(frame => frame.trans && frame.lastCardTop !== null));
    for (const frame of collapseFrames) {
      if (frame.lastCardTop !== null) {
        assert.ok(Math.abs(frame.lastCardTop - settledLastCardTop) <= 0.5,
          `trailing bottom-pinned card shifted during collapse: settled=${settledLastCardTop}, frame=${JSON.stringify(frame)}`);
      }
      assert.ok(
        Math.abs(frame.detailsTop - before.detailsTop) <= 0.5,
        `workspace-details drifted during collapse: before=${before.detailsTop}, frame=${JSON.stringify(frame)}`,
      );
    }
    assert.ok(
      Math.abs(afterCollapse.summaryTextTop - before.summaryTextTop) <= 0.5,
      `summary label should return to its starting position: before=${before.summaryTextTop}, after=${afterCollapse.summaryTextTop}`,
    );
  } finally { await context.close(); }
});

test("expanding cards while streaming new cards or text below avoids secondary upward jumps and footer drop", async () => {
  const { page, context } = await fixture(620, 1.5);
  try {
    // The footer can move legitimately if the collapsed transcript still fits.
    const leads = Array.from({ length: 12 }, (_, i) => ({
      id: `lead-${i}`,
      type: "text",
      role: "assistant",
      status: "success",
      content: `Milestone ${i + 1}: reviewing the graph and execution pipeline before streaming output.`,
    }));
    const tool = (id) => ({
      id,
      type: "tool_call",
      toolName: "bash",
      args: { command: `echo ${id}` },
      result: "ok",
      status: "success",
    });

    // 1. Mid-expand arrival of new streaming cards into an unclipped summary
    // group must ease smoothly instead of applying `delta * eased` in one frame.
    const base4 = [...leads, tool("s1"), tool("s2"), tool("s3"), tool("s4")];
    const base5 = [...base4, tool("s5")];
    const base6 = [...base5, tool("s6")];
    await page.evaluate(next => window.changesAudit.setPlannerItems(next), base4);
    await page.locator('[data-transcript-id="lead-11"]').waitFor();
    await page.waitForFunction(() => {
      const pane = document.querySelector(".initial-query-scroll");
      return pane.scrollTop > 0 && Math.abs(pane.scrollHeight - pane.clientHeight - pane.scrollTop) < 1;
    });

    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));

    const detailsBefore = await page.evaluate(() =>
      document.querySelector(".workspace-details")?.getBoundingClientRect().top ?? null,
    );
    await page.getByTestId("collapse-cards-trigger").evaluate(button => button.click());

    const frames = [];
    for (let i = 0; i < 40; i++) {
      if (i === 8) await page.evaluate(next => window.changesAudit.setPlannerItems(next), base5);
      if (i === 14) await page.evaluate(next => window.changesAudit.setPlannerItems(next), base6);
      await page.clock.runFor(16);
      frames.push(await page.evaluate(() => {
        const first = document.querySelector(".tool-call-card");
        const details = document.querySelector(".workspace-details");
        return {
          trans: document.querySelectorAll(".activity-summary-row[data-transition]").length,
          count: document.querySelectorAll(".tool-call-card").length,
          firstTop: first ? +first.getBoundingClientRect().top.toFixed(2) : null,
          detailsTop: details ? +details.getBoundingClientRect().top.toFixed(2) : null,
        };
      }));
    }

    assert.ok(frames.some(f => f.trans > 0 && f.count === 6), "expected live cards to join active expand transition");
    assert.equal(frames.at(-1)?.trans, 0, "expected expand transition to settle after live growth ramp");
    for (let i = 1; i < frames.length; i++) {
      const prev = frames[i - 1];
      const cur = frames[i];
      assert.ok(
        Math.abs(cur.detailsTop - detailsBefore) <= 0.5,
        `workspace-details drifted during live card expand at frame ${i}: before=${detailsBefore}, cur=${JSON.stringify(cur)}`,
      );
      // On the frames where a new 48px tool card arrives mid-expand (i >= 8),
      // the upward step must stay smoothly ramped (never an instant ~48px jump).
      if (i >= 8 && prev.firstTop !== null && cur.firstTop !== null) {
        const upwardStep = prev.firstTop - cur.firstTop;
        assert.ok(
          upwardStep <= 26,
          `unexpected secondary upward jump (${upwardStep.toFixed(1)}px) at frame ${i}: prev=${JSON.stringify(prev)}, cur=${JSON.stringify(cur)}`,
        );
      }
    }

    // 2. Streaming assistant text below an expanding summary group must keep
    // `.workspace-details` pinned on every frame instead of dropping + snapping back.
    await page.getByTestId("collapse-cards-trigger").evaluate(button => button.click());
    await page.clock.runFor(480);
    const textBase = [
      ...leads,
      ...Array.from({ length: 6 }, (_, i) => tool(`t${i}`)),
      { id: "live-ans", type: "text", role: "assistant", status: "running", content: "Start answer." },
    ];
    const textGrow1 = [
      ...textBase.slice(0, -1),
      { id: "live-ans", type: "text", role: "assistant", status: "running", content: "Start answer.\n\nSecond paragraph of live streaming response.\n\nThird paragraph of live streaming response." },
    ];
    const textGrow2 = [
      ...textBase.slice(0, -1),
      { id: "live-ans", type: "text", role: "assistant", status: "running", content: "Start answer.\n\nSecond paragraph of live streaming response.\n\nThird paragraph of live streaming response.\n\nFourth paragraph of live streaming response." },
    ];
    await page.evaluate(next => window.changesAudit.setPlannerItems(next), textBase);
    await page.clock.runFor(64);
    const textDetailsBefore = await page.evaluate(() =>
      document.querySelector(".workspace-details")?.getBoundingClientRect().top ?? null,
    );
    await page.getByTestId("collapse-cards-trigger").evaluate(button => button.click());
    for (let i = 0; i < 30; i++) {
      if (i === 6) await page.evaluate(next => window.changesAudit.setPlannerItems(next), textGrow1);
      if (i === 12) await page.evaluate(next => window.changesAudit.setPlannerItems(next), textGrow2);
      await page.clock.runFor(16);
      const detTop = await page.evaluate(() =>
        document.querySelector(".workspace-details")?.getBoundingClientRect().top ?? null,
      );
      assert.ok(
        Math.abs(detTop - textDetailsBefore) <= 0.5,
        `workspace-details dropped during streaming-text expand at frame ${i}: before=${textDetailsBefore}, now=${detTop}`,
      );
    }
  } finally { await context.close(); }
});

test("footer expand keeps completed Planner reasoning folded unless explicitly opened", async () => {
  const { page, context } = await fixture();
  try {
    const toggle = page.getByTestId("collapse-cards-trigger");
    const card = page.locator(".thinking-card");
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));
    await toggle.evaluate(button => button.click());
    for (const ms of [96, 400]) {
      await page.clock.runFor(ms);
      assert.equal(await card.count(), 1);
      assert.equal(await card.locator(".thinking-card-body").count(), 0, "show the header, not historical reasoning");
    }
    await card.locator(".thinking-card-header").evaluate(button => button.click());
    await page.clock.runFor(400);
    for (const expanded of [false, true]) {
      await toggle.evaluate(button => button.click());
      await page.clock.runFor(400);
      assert.equal(await card.locator(".thinking-card-body").count(), Number(expanded));
    }
  } finally { await context.close(); }
});

test("footer toggles ease into compact and tall card groups without a first-frame kick or a long stall", async () => {
  const { page, context } = await fixture(900, 1.5);
  try {
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));
    for (const count of [1, 2, 4, 14, 24]) {
      let expandFrames;
      await page.evaluate(count => window.changesAudit.setPlannerItems(Array.from({ length: count }, (_, i) => ({
        id: `tool_${i}`, type: "tool_call", toolName: "bash", args: { command: `echo ${i}` }, result: "ok", status: "success",
      }))), count);
      await page.clock.runFor(400);
      for (const action of ["expand", "collapse"]) {
        await page.getByTestId("collapse-cards-trigger").evaluate(button => button.click());
        const frames = [];
        for (let i = 0; i < 22; i++) {
          await page.clock.runFor(16);
          const frame = await page.evaluate(() => {
            const track = document.querySelector(".activity-summary-body-track");
            if (!track) return null;
            const { height, bottom } = track.getBoundingClientRect();
            const last = [...track.querySelectorAll(".tool-call-card")].at(-1);
            return {
              height, tailOffset: last.getBoundingClientRect().bottom - bottom,
              opacity: Number(getComputedStyle(track.parentElement).opacity),
            };
          });
          if (!frame) break;
          assert.ok(Math.abs(frame.tailOffset) < 0.5, `${action} ${count} cards: tail slipped by ${frame.tailOffset}px`);
          if (frame.height > 0 && frame.height <= 10) {
            assert.equal(frame.opacity, 0, `${action}: no stripe in the last ${frame.height}px`);
          } else if (frame.height > 10 && frame.height < 36) {
            assert.ok(frame.opacity > 0 && frame.opacity < 1, `${action}: fade before the card becomes a slit`);
          } else if (frame.height >= 36) {
            assert.equal(frame.opacity, 1, `${action}: keep the revealed cards opaque`);
          }
          frames.push(frame.height);
        }
        const motion = `${action} ${count} cards: ${frames.join(", ")}`;
        assert.ok(frames.length >= 15 && frames.length < 22, motion);
        if (action === "expand") expandFrames = frames.length;
        else assert.ok(Math.abs(frames.length - expandFrames) <= 1, `match the expand rhythm: ${motion}`);
        const travel = Math.abs(frames.at(-1) - frames[0]);
        const steps = frames.slice(1).map((height, i) => Math.abs(height - frames[i]));
        const peak = Math.max(...steps);
        assert.ok(steps[0] > 0 && steps[0] <= peak / 2, `accelerate gently: ${motion}`);
        assert.ok(peak < travel / 6, `limit peak velocity: ${motion}`);
        assert.ok(steps.at(-1) <= peak / 2, `settle gently: ${motion}`);
        assert.ok(steps.slice(-3).some(step => step > 0), `finish without a stalled tail: ${motion}`);
        await page.clock.runFor(80);
      }
    }
  } finally { await context.close(); }
});

test("footer expand and collapse keep multi-summary cards free of reversals, final-frame jumps, and high-Hz frame-1 leaps", async () => {
  const { page, context } = await fixture(OVERFLOW_TOGGLE_HEIGHT, 1.25);
  try {
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));

    const sampleVisibleCards = () => page.evaluate(() => {
      const scroller = document.querySelector(".initial-query-scroll");
      const sr = scroller.getBoundingClientRect();
      const rows = [...document.querySelectorAll(".activity-summary-row")];
      const cards = [...document.querySelectorAll(".tool-call-card, .thinking-card")];
      const tops = {};
      for (const el of cards) {
        const clip = el.closest(".activity-summary-body-clip");
        if (clip && getComputedStyle(clip).visibility === "hidden") continue;
        const track = el.closest(".activity-summary-body-track");
        if (track && track.getBoundingClientRect().height < 0.5) continue;
        const r = el.getBoundingClientRect();
        const cr = clip ? clip.getBoundingClientRect() : sr;
        if (r.bottom > Math.max(sr.top, cr.top) + 0.5 && r.top < Math.min(sr.bottom, cr.bottom) - 0.5) {
          const key = (el.textContent || "").trim().slice(0, 32);
          tops[key] = +r.top.toFixed(2);
        }
      }
      return {
        transitioning: rows.some(el => Boolean(el.dataset.transition)),
        tops,
      };
    });

    // 1. Both expand and collapse at 125% DPI (4px pixel step) across the scroll
    // overflow threshold must move every visible card monotonically without
    // direction reversals or a multi-frame stall followed by a final-frame jump.
    for (const label of ["expand", "collapse"]) {
      const frames = [await sampleVisibleCards()];
      await page.getByTestId("collapse-cards-trigger").evaluate(button => button.click());
      for (let i = 0; i < 20; i++) {
        await page.clock.runFor(16);
        frames.push(await sampleVisibleCards());
      }
      await page.clock.runFor(200);
      frames.push(await sampleVisibleCards());

      const byCard = new Map();
      for (let i = 0; i < frames.length; i++) {
        for (const [key, top] of Object.entries(frames[i].tops)) {
          if (!byCard.has(key)) byCard.set(key, []);
          byCard.get(key).push({ i, top, transitioning: frames[i].transitioning });
        }
      }
      assert.ok(byCard.size >= 3, `expected visible cards during ${label}`);
      for (const [key, pts] of byCard) {
        let sign = 0;
        let moved = false;
        let zeroRun = 0;
        for (let k = 1; k < pts.length; k++) {
          const delta = +(pts[k].top - pts[k - 1].top).toFixed(2);
          if (Math.abs(delta) > 0.5) {
            const curSign = Math.sign(delta);
            assert.ok(
              sign === 0 || curSign === sign,
              `${label} card "${key}" reversed direction at frame ${pts[k].i}: delta=${delta}, pts=${JSON.stringify(pts)}`,
            );
            assert.ok(
              !(moved && zeroRun >= 3),
              `${label} card "${key}" stalled for ${zeroRun} frames then jumped ${delta}px at frame ${pts[k].i}: pts=${JSON.stringify(pts)}`,
            );
            sign = curSign;
            moved = true;
            zeroRun = 0;
          } else {
            zeroRun += 1;
          }
        }
      }
    }

    // 2. On 120Hz displays (8ms rAF cadence), the first animated frame must not
    // leap ahead by a hardcoded 16ms and then slow sharply on frame 2.
    // Give the footer room to move without hitting the scroll boundary.
    await page.setViewportSize({ ...page.viewportSize(), height: 760 });
    await page.clock.runFor(200);
    await page.evaluate(() => {
      const origRaf = window.requestAnimationFrame;
      window.__origRaf = origRaf;
      window.requestAnimationFrame = cb => window.setTimeout(() => cb(performance.now()), 8);
    });
    const measureDetails = () => page.evaluate(() =>
      +(document.querySelector(".workspace-details")?.getBoundingClientRect().top ?? 0).toFixed(2),
    );
    const before120 = await measureDetails();
    await page.getByTestId("collapse-cards-trigger").evaluate(button => button.click());
    await page.clock.runFor(8); // frame 0 (awaitingFirstPaint)
    const afterF0 = await measureDetails();
    await page.clock.runFor(8); // frame 1 (8ms elapsed)
    const afterF1 = await measureDetails();
    await page.clock.runFor(8); // frame 2 (16ms elapsed)
    const afterF2 = await measureDetails();
    await page.evaluate(() => {
      if (window.__origRaf) window.requestAnimationFrame = window.__origRaf;
    });
    const step1 = Math.abs(afterF1 - afterF0);
    const step2 = Math.abs(afterF2 - afterF1);
    assert.equal(afterF0, before120, "frame 0 should not move before first paint");
    assert.ok(step1 > 0 && step2 > 0, `expected smooth motion across first two 8ms frames: step1=${step1}, step2=${step2}`);
    assert.ok(
      step1 <= step2 * 1.5 + 4,
      `120Hz frame 1 should not leap far ahead of frame 2: step1=${step1}, step2=${step2}`,
    );
  } finally { await context.close(); }
});

test("Code Mode scrolls with the card from the first frame without a final height jump", async () => {
  const { page, context } = await fixture(800);
  try {
    await page.evaluate(() => window.changesAudit.setPlannerItems([
      { id: "intro", type: "text", role: "assistant", status: "success", content: "Intro\n\n".repeat(22) },
      { id: "script", type: "tool_call", toolName: "codemode", toolCallId: "script", status: "success",
        args: { code: "return 1" }, result: "ok" },
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `read-${i}`, type: "tool_call", toolName: "read", toolCallId: `script/${i}`, parentToolCallId: "script",
        args: { path: `file-${i}` }, status: "success",
      })),
      { id: "tail", type: "text", role: "assistant", status: "success", content: "Reply\n\n".repeat(3) },
    ]));
    const summary = page.getByTestId("activity-summary-trigger").filter({ hasText: "Code Mode" });
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 300));
    await summary.evaluate(el => el.click());
    await page.clock.runFor(480);
    const header = page.locator(".codemode > .tool-call-header");
    assert.equal(await summary.locator(".activity-summary-icon").innerHTML(), await header.locator(".tool-icon").innerHTML());

    // The whole card fits in the pane, but not in the space below the header.
    const card = page.locator(".tool-call-card.codemode");
    const measure = () => card.evaluate(el => ({ top: el.getBoundingClientRect().top, height: el.offsetHeight }));
    const before = await measure();
    await header.evaluate(el => el.click());
    const frames = [];
    for (let i = 0; i < 24; i++) {
      await page.clock.runFor(16);
      frames.push(await measure());
    }
    const first = frames.find(frame => frame.height > before.height);
    assert.ok(first.top < before.top, "scrolling should start with the reveal");
    const settled = frames.at(-1);
    const composer = await page.locator(".pane-bottom-chat").boundingBox();
    assert.ok(before.top + settled.height > composer.y, "exercise a body taller than the space above the composer");
    const lastChange = frames.findLast(frame => frame.height !== settled.height || frame.top !== settled.top);
    assert.ok(Math.abs(settled.height - lastChange.height) <= 2 && Math.abs(settled.top - lastChange.top) <= 2,
      JSON.stringify(frames));
  } finally { await context.close(); }
});

test("Code Mode expands a single script card and retains nested tool results through live updates", async () => {
  const { page, context } = await fixture();
  try {
    await page.evaluate(() => window.changesAudit.setPlannerItems([
      { id: "script", type: "tool_call", toolName: "codemode", toolCallId: "script", status: "running",
        args: { code: "return await tools.bash({command:'pwd'})" } },
      { id: "inner", type: "tool_call", toolName: "bash", parentToolCallId: "script", toolCallId: "inner",
        args: { command: "pwd" }, status: "running" },
    ]));
    await page.getByTestId("activity-summary-trigger").first().click();
    const script = page.locator(".tool-call-card.codemode");
    const header = script.locator("> .tool-call-header");
    await header.waitFor();
    assert.equal(await header.locator(".tool-badge[title], .tool-summary[title], .tool-status[title]").count(), 0);
    await header.click();
    await script.locator(".tool-call-card.terminal .tool-call-header").click();
    await page.evaluate(() => window.changesAudit.setPlannerItems(items => items.map(item => ({
      ...item, result: item.id === "inner" ? "/project" : "done", status: "success", durationMs: 300,
    }))));
    await script.locator(".tool-call-card.terminal .tool-result-code").filter({ hasText: "/project" }).waitFor();
    assert.equal(await page.locator(".tool-call-card.terminal").count(), 1);
    assert.match(await script.locator("> .tool-call-header .tool-summary").textContent(), /0\.3s/);
    assert.equal(await script.locator(".terminal .nested-time").textContent(), "300 ms");
    assert.equal(await script.locator(".tool-args-code").first().textContent(), "return await tools.bash({command:'pwd'})");
  } finally { await context.close(); }
});

test("Code Mode renders failed calls even if the script supplied non-string command and path arguments", async () => {
  const { page, context } = await fixture();
  try {
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.evaluate(() => window.changesAudit.setPlannerItems([
      { id: "script", type: "tool_call", toolName: "codemode", toolCallId: "script", status: "success" },
      { id: "script/1", type: "tool_call", toolName: "read", parentToolCallId: "script", toolCallId: "script/1",
        args: { path: { invalid: true } }, result: "invalid path", status: "error" },
      { id: "script/2", type: "tool_call", toolName: "bash", parentToolCallId: "script", toolCallId: "script/2",
        args: { command: { invalid: true } }, result: "invalid command", status: "error" },
    ]));
    await page.getByTestId("activity-summary-trigger").first().click();
    const script = page.locator(".tool-call-card.codemode");
    await script.evaluate(card => { card.style.width = "400px"; });
    const failureStyle = card => card.evaluate(element => {
      const style = getComputedStyle(element);
      const label = element.querySelector(":scope > .tool-call-header .tool-status.error > span");
      return {
        border: style.border, radius: style.borderRadius, background: style.backgroundColor,
        visibleLabel: label && label.getBoundingClientRect().width > 1 ? label.textContent : null,
      };
    });
    // A script can handle a failed child and still return successfully.
    const warning = script.locator("> .tool-call-header .tool-status.warning");
    assert.equal(await warning.innerText(), "Contains errors");
    const warningIcon = await warning.locator("svg").getAttribute("class");
    await page.evaluate(() => window.changesAudit.setPlannerItems(items => items.map(item =>
      item.id === "script" ? { ...item, status: "error" } : item)));
    const failure = script.locator("> .tool-call-header .tool-status.error");
    await failure.waitFor();
    assert.equal(await failure.locator("svg").getAttribute("class"), warningIcon);
    await script.evaluate(card => Promise.all(card.getAnimations().map(animation => animation.finished)));
    const parentStyle = await failureStyle(script);
    assert.equal(parentStyle.visibleLabel, "Failed");
    await script.locator("> .tool-call-header").click();
    for (const type of ["file", "terminal"]) {
      const child = script.locator(`.tool-call-card.${type}`);
      assert.deepEqual(await failureStyle(child), parentStyle);
      await child.locator(".tool-call-header").click({ timeout: 3000 });
      await child.locator(".tool-result-code").filter({ hasText: "invalid" }).waitFor({ timeout: 3000 });
      assert.match(await child.locator(".tool-args-code").textContent(), /"invalid": true/);
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

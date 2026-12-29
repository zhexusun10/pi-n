import assert from "node:assert/strict";
import test from "node:test";
import { registerFrontendAudit } from "./fixtures/frontend-audit-ui.mjs";

const { fixture } = registerFrontendAudit(import.meta.url);

for (const [layout, step] of [["virtualized", 175], ["mixed-ends", 390]]) test(`upward scrollback through short replies avoids repeated corrections (${layout})`, async () => {
  const { context, page, errors } = await fixture(`latestScroll&layout=${layout}`, undefined, "no-preference");
  try {
    const scroller = page.locator(".initial-query-scroll.conversation-ready");
    await scroller.getByText("Virtualized message 499", { exact: true }).waitFor();
    const result = await scroller.evaluate(async (el, step) => {
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      await frame(); await frame();
      const view = el.getBoundingClientRect();
      let corrections = 0, peak = 0, total = 0, drift = 0, refills = 0, largestBatch = 0;
      const count = () => { corrections++; };
      el.addEventListener("pi-n:transcript-scroll-adjusted", count);
      try {
        el.dispatchEvent(new WheelEvent("wheel", { deltaY: -step, bubbles: true }));
        for (let i = 0; i < 36; i++) {
          const mounted = [...el.querySelectorAll("[data-transcript-id]")];
          const row = mounted.find(item => {
            const rect = item.getBoundingClientRect();
            return rect.bottom > view.top && rect.top < view.top + 20;
          });
          if (!row) throw new Error(`exposed an empty spacer at frame ${i}`);
          const before = row.getBoundingClientRect().top;
          corrections = 0;
          el.scrollTop -= step;
          await frame();
          if (!row.isConnected) throw new Error(`unmounted a visible reply at frame ${i}`);
          const added = [...el.querySelectorAll("[data-transcript-id]")].indexOf(mounted[0]);
          if (added > 0) refills++;
          largestBatch = Math.max(largestBatch, added);
          drift = Math.max(drift, Math.abs(row.getBoundingClientRect().top - before - step));
          peak = Math.max(peak, corrections);
          total += corrections;
        }
        return { drift, peak, total, refills, largestBatch };
      } finally { el.removeEventListener("pi-n:transcript-scroll-adjusted", count); }
    }, step);
    assert.ok(result.refills > 1, "exercise multiple windows of unmeasured history");
    if (layout === "virtualized") {
      assert.ok(result.largestBatch <= 8, `mounted a screen of replies at once: ${JSON.stringify(result)}`);
      assert.equal(result.total, 0, "uniform short replies should not interrupt native scrolling");
    } else {
      assert.ok(result.total > 1, "exercise multiple windows of shorter-than-estimated history");
    }
    assert.ok(result.drift <= 1 && result.peak <= 1, JSON.stringify(result));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("scrolling up to previously unmounted tools from a live batch does not replay their entrances", async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool", undefined, "no-preference");
  try {
    const scroller = page.locator(".initial-query-scroll.conversation-ready");
    await scroller.getByText("Virtualized message 79", { exact: true }).waitFor();
    await page.evaluate(() => window.audit.appendToolEvents(Array.from({ length: 100 }, (_, i) => [
      { type: "tool_execution_start", toolCallId: `batch-${i}`, toolName: "bash", args: { command: `echo ${i}` } },
      { type: "tool_execution_end", toolCallId: `batch-${i}`, toolName: "bash", isError: false, result: { content: "ok" } },
    ]).flat()));
    await page.waitForFunction(() => document.querySelector(".tool-call-card.success") && !document.querySelector(".card-reveal.entering"));
    const result = await scroller.evaluate(async el => {
      const tools = () => [...el.querySelectorAll(".tool-call-card")];
      const initial = new Set(tools());
      let replayed = 0, revealed = 0;
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -140, bubbles: true }));
      for (let i = 0; i < 24; i++) {
        el.scrollTop -= 140;
        await new Promise(resolve => requestAnimationFrame(resolve));
        const older = tools().filter(card => !initial.has(card));
        revealed = Math.max(revealed, older.length);
        replayed += older.filter(card => card.closest(".card-reveal.entering")).length;
      }
      return { revealed, replayed };
    });
    assert.ok(result.revealed > 0 && result.replayed === 0, JSON.stringify(result));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Latest keeps the virtual transcript filled on every frame at phone width", async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=mixed-ends", undefined, "no-preference");
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    const scroller = page.locator(".initial-query-scroll.conversation-ready");
    await scroller.getByText("Virtualized message 499", { exact: true }).waitFor();
    await scroller.evaluate(el => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true }));
      el.scrollTop = 400;
    });
    const button = page.getByRole("button", { name: "Jump to latest message", exact: true });
    await button.waitFor({ state: "visible" });
    const result = await button.evaluate(async button => {
      const el = document.querySelector(".initial-query-scroll");
      const gaps = [];
      let frames = 0;
      button.click();
      // Sample after the animation writes scrollTop but before the browser
      // delivers the next scroll event, when a spacer would actually paint.
      while (el.dataset.transcriptScrollMode === "latest" && frames++ < 180) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        const view = el.getBoundingClientRect();
        const rows = el.querySelectorAll("[data-transcript-id]");
        const first = rows[0], last = rows[rows.length - 1];
        const list = first.parentElement;
        const above = first.getBoundingClientRect().top - view.top;
        const below = view.bottom - last.getBoundingClientRect().bottom;
        if ((parseFloat(list.style.paddingTop) && above > 1) || (parseFloat(list.style.paddingBottom) && below > 1)) {
          gaps.push({ frame: frames, top: el.scrollTop, above, below });
        }
      }
      return { frames, gaps, remaining: el.scrollHeight - el.clientHeight - el.scrollTop };
    });
    assert.ok(result.frames > 3 && result.remaining <= 1, JSON.stringify(result));
    assert.deepEqual(result.gaps, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a fast upward fling across unmounted short replies never paints a spacer", async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=mixed-ends", undefined, "no-preference");
  try {
    const scroller = page.locator(".initial-query-scroll.conversation-ready");
    await scroller.getByText("Virtualized message 499", { exact: true }).waitFor();
    const frames = await scroller.evaluate(async el => {
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      await frame(); await frame();
      const view = el.getBoundingClientRect();
      const rows = () => [...el.querySelectorAll("[data-transcript-id]")];
      const initial = new Set(rows());
      // Jump past both overscan buffers. No mounted row can provide a DOM anchor.
      const step = 9200;
      const destination = el.scrollTop - step;
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -step, bubbles: true }));
      el.scrollTop = destination;
      const samples = [];
      for (let i = 0; i < 4; i++) {
        await frame();
        const mounted = rows();
        const first = mounted.find(row => row.getBoundingClientRect().bottom > view.top);
        samples.push({ overlap: mounted.some(row => initial.has(row)), drift: el.scrollTop - destination,
          top: mounted[0].getBoundingClientRect().top - view.top,
          bottom: mounted.at(-1).getBoundingClientRect().bottom - view.bottom,
          id: first?.dataset.transcriptId, y: first?.getBoundingClientRect().top });
      }
      return samples;
    });
    assert.equal(frames[0].overlap, false, "exercise a disjoint virtual window");
    assert.ok(frames.every(f => f.top <= 0 && f.bottom >= 0), `exposed spacer: ${JSON.stringify(frames)}`);
    assert.ok(frames.every(f => Math.abs(f.drift) <= 1 && f.id === frames[0].id && Math.abs(f.y - frames[0].y) <= 1),
      `reply moved after the fling: ${JSON.stringify(frames)}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("appending a one-line reply moves pinned history only once, with its first phrase", async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node", undefined, "no-preference");
  try {
    const scroller = page.locator(".initial-query-scroll.conversation-ready");
    const previous = scroller.getByText("Virtualized message 79", { exact: true });
    await previous.waitFor();
    const frames = await previous.evaluate(async row => {
      const list = row.closest("[data-transcript-id]").parentElement;
      const samples = [];
      const sample = () => {
        const text = list.lastElementChild.querySelector(".markdown-content").textContent.trim();
        const top = row.getBoundingClientRect().top;
        if (samples.at(-1)?.top !== top || samples.at(-1)?.text !== text) samples.push({ top, text });
        return text;
      };
      sample();
      window.audit.appendLatest();
      for (let i = 0; i < 180; i++) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        if (sample() === "APPEND_WHILE_SMOOTH_SCROLLING") break;
      }
      return samples;
    });
    assert.equal(frames.at(-1).text, "APPEND_WHILE_SMOOTH_SCROLLING");
    assert.ok(frames[0].top > frames.at(-1).top, "a pinned reply must make room for the next line");
    assert.ok(frames.slice(1).every(f => f.text && Math.abs(f.top - frames.at(-1).top) <= 1),
      `empty or partially sized reply frame: ${JSON.stringify(frames)}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a row measured before a pending wheel scroll is corrected when the gesture lands", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("virtualScroll&count=25");
  try {
    const scroller = page.locator("[data-virtual-scroll]");
    await scroller.evaluate(element => { element.scrollTop = 200; });
    await page.waitForTimeout(250);
    const resizeDuringWheel = distance => scroller.evaluate(async (element, distance) => {
      const top = element.getBoundingClientRect().top;
      const row = [...element.querySelectorAll("[data-transcript-id]")].find(row => row.getBoundingClientRect().top > top + 140);
      const previous = row.previousElementSibling;
      const start = row.getBoundingClientRect().top;
      const scrollTop = element.scrollTop;
      row.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -distance }));
      previous.firstElementChild.style.height = previous.offsetHeight + 100 + "px";
      // Let ResizeObserver and the measurement commit run while Chromium's
      // synthetic wheel is still waiting for its default scroll.
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const beforeScroll = row.getBoundingClientRect().top;
      element.scrollTop -= distance;
      element.dispatchEvent(new Event("scroll"));
      await new Promise(resolve => setTimeout(resolve, 100));
      return { start, beforeScroll, end: row.getBoundingClientRect().top, moved: scrollTop - element.scrollTop };
    }, distance);
    const result = await resizeDuringWheel(50);
    assert.ok(result.beforeScroll - result.start > 90, `the resize must actually precede the scroll: ${JSON.stringify(result)}`);
    assert.ok(Math.abs(result.end - result.start - 50) <= 3,
      `the resize must not steal or add to the pending wheel motion: ${JSON.stringify(result)}`);
    const past = await resizeDuringWheel(180);
    assert.equal(past.moved, 180, "do not compensate a pending resize once the gesture carried its target out of view");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const type of ["thinking", "tool"]) {
  test(`${type} card hands vertical scrolling back to the conversation at its edges`, { timeout: 30_000 }, async () => {
    const { context, page, errors } = await fixture(`latestScroll&layout=${type}-card`, undefined, "reduce");
    try {
      const card = page.locator(type === "thinking" ? ".thinking-card" : ".tool-call-card").last();
      await card.locator(type === "thinking" ? ".thinking-card-header" : ".tool-call-header").click();
      const body = card.locator(type === "thinking" ? ".thinking-card-body" : ".tool-result-code");
      await body.waitFor();
      await page.waitForTimeout(350);
      const scroller = page.locator(".initial-query-scroll");
      const metrics = () => body.evaluate(element => {
        const scroll = element.closest(".initial-query-scroll");
        return { inner: element.scrollTop, max: element.scrollHeight - element.clientHeight,
          outer: scroll.scrollTop, following: scroll.dataset.transcriptFollowing ?? null };
      });
      const initial = await metrics();
      assert.ok(initial.max > 200 && initial.outer > 200, `both viewports must be scrollable: ${JSON.stringify(initial)}`);
      await body.evaluate(element => { element.scrollTop = (element.scrollHeight - element.clientHeight) / 2; });
      await body.hover();
      const before = await metrics();
      await page.mouse.wheel(0, -80);
      await page.waitForTimeout(120);
      const inside = await metrics();
      assert.ok(inside.inner < before.inner - 40 && Math.abs(inside.outer - before.outer) <= 2,
        `the card consumes scrolling while it has room: ${JSON.stringify({ before, inside })}`);

      await body.evaluate(element => { element.scrollTop = 0; });
      await page.waitForTimeout(80);
      const atTop = await metrics();
      await page.mouse.wheel(0, -100);
      await page.waitForTimeout(150);
      const pastTop = await metrics();
      assert.ok(pastTop.outer < atTop.outer - 40 && pastTop.following === null,
        `upward scrolling at the card's top must continue through history: ${JSON.stringify({ atTop, pastTop })}`);

      // Reach the actual compositor boundary with a wheel rather than an
      // assigned rounded scrollHeight (the real range can be fractional).
      await body.evaluate(element => { element.scrollTop = element.scrollHeight - element.clientHeight - 5; });
      await body.hover();
      await page.mouse.wheel(0, 30);
      await page.waitForTimeout(150);
      const atBottom = await metrics();
      await page.mouse.wheel(0, 100);
      await page.waitForTimeout(150);
      const pastBottom = await metrics();
      assert.ok(pastBottom.outer > atBottom.outer + 40,
        `downward scrolling at the card's bottom must return to the conversation: ${JSON.stringify({ atBottom, pastBottom })}`);
      assert.equal(pastBottom.following, "true", "returning to the latest output resumes following");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

for (const gesture of ["touch", "keyboard"]) {
  test(`${gesture} scroll at a reasoning boundary transfers control to the conversation`, { timeout: 30_000 }, async () => {
    const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node", undefined, "reduce");
    try {
      await page.getByText("Virtualized message 79", { exact: true }).waitFor();
      await page.evaluate(() => window.audit.appendToolEvents([
        { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
        { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0,
          delta: Array.from({ length: 60 }, (_, index) => `EDGE_REASONING_${index}\n\n`).join("") } },
      ]));
      const body = page.locator(".thinking-card-body"), scroller = page.locator(".initial-query-scroll");
      await body.waitFor();
      await page.waitForTimeout(350);
      assert.ok(await body.evaluate(element => element.scrollHeight - element.clientHeight > 200));
      const send = edge => body.evaluate((element, { gesture, edge }) => {
        element.scrollTop = edge ? 0 : (element.scrollHeight - element.clientHeight) / 2;
        if (gesture === "touch") {
          const touch = clientY => new Touch({ identifier: 7, target: element, clientY });
          element.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [touch(100)] }));
          element.dispatchEvent(new TouchEvent("touchmove", { bubbles: true, touches: [touch(150)] }));
        } else {
          element.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowUp" }));
        }
      }, { gesture, edge });
      await send(false);
      assert.equal(await scroller.getAttribute("data-transcript-following"), "true",
        "a gesture the card can consume must leave the outer view following");
      await send(true);
      assert.equal(await scroller.getAttribute("data-transcript-following"), null,
        "a gesture chained past the card must release outer following before it scrolls");
      // Synthetic touch and key events do not run Chromium's default scroll.
      await scroller.evaluate(element => { element.scrollTop -= 80; element.dispatchEvent(new Event("scroll")); });
      const before = await scroller.evaluate(element => element.scrollTop);
      await page.evaluate(() => window.audit.appendToolEvents([{
        type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: " MORE_STREAMING" },
      }]));
      await page.waitForTimeout(250);
      const after = await scroller.evaluate(element => element.scrollTop);
      assert.ok(Math.abs(after - before) <= 3, `live output must not pull the history reader back: ${JSON.stringify({ before, after })}`);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("Ctrl+wheel zoom keeps both the conversation and its streaming reasoning card following", async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node");
  try {
    const scroller = page.locator(".initial-query-scroll.conversation-ready");
    await scroller.getByText("Virtualized message 79", { exact: true }).waitFor();
    const zoom = el => el.dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY: -120, bubbles: true }));
    assert.ok(await scroller.evaluate(el => el.scrollTop > 200));
    await scroller.evaluate(zoom);
    assert.equal(await scroller.getAttribute("data-transcript-following"), "true");
    const append = () => page.evaluate(() => window.audit.appendToolEvents([{
      type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0,
        delta: "Zoom while reading\n\n".repeat(40) },
    }]));
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
    ]));
    await append();
    const body = page.locator(".thinking-card-body");
    await page.waitForFunction(() => document.querySelector(".thinking-card-body")?.scrollTop > 200);
    const height = await body.evaluate(el => el.scrollHeight);
    await body.evaluate(zoom);
    await append();
    await page.waitForFunction(previous => document.querySelector(".thinking-card-body").scrollHeight > previous + 200, height);
    assert.ok(await body.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight <= 2));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("an upward gesture with no conversation scroll range keeps following", { timeout: 30_000 }, async () => {
  for (const gesture of ["wheel", "keyboard", "touch"]) {
    const { context, page, errors } = await fixture("latestScroll&layout=live-empty&view=node");
    try {
      const scroller = page.locator(".initial-query-scroll.conversation-ready");
      await scroller.waitFor();
      await page.waitForTimeout(200);
      const initial = await scroller.evaluate(el => ({ top: el.scrollTop, gap: el.scrollHeight - el.scrollTop - el.clientHeight }));
      assert.ok(initial.top <= 1 && initial.gap <= 2, `the empty conversation cannot scroll: ${JSON.stringify(initial)}`);
      await scroller.evaluate((el, gesture) => {
        if (gesture === "wheel") el.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
        else if (gesture === "keyboard") el.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
        else {
          el.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [new Touch({ identifier: 1, target: el, clientY: 100 })] }));
          el.dispatchEvent(new TouchEvent("touchmove", { bubbles: true, touches: [new Touch({ identifier: 1, target: el, clientY: 140 })] }));
        }
      }, gesture);
      await page.evaluate(() => window.audit.appendToolEvents([{
        type: "message_end", message: { role: "assistant", content: [{ type: "text",
          text: Array.from({ length: 30 }, (_, index) => `EMPTY_GESTURE_${index} ${"detail ".repeat(20)}\n\n`).join("") }] },
      }]));
      await page.getByText(/EMPTY_GESTURE_29/).waitFor({ state: "attached" });
      await page.waitForTimeout(200);
      const gap = await scroller.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
      assert.ok(gap <= 2, `${gesture} without movement must not disable following: ${gap}`);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
});

test("a scrollbar-edge click without movement does not disable following", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node");
  try {
    await page.setViewportSize({ width: 1280, height: 1100 });
    await page.getByText("Virtualized message 79", { exact: true }).waitFor();
    await page.waitForTimeout(400);
    const scroller = page.locator(".initial-query-scroll");
    const box = await scroller.boundingBox();
    await page.mouse.click(box.x + box.width - 7, box.y + box.height - 8);
    await page.waitForTimeout(100);
    assert.ok(await scroller.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight) <= 2,
      "the click must not have scrolled the conversation");
    await page.evaluate(() => window.audit.appendToolEvents([{
      type: "message_update", assistantMessageEvent: { type: "text_delta",
        delta: Array.from({ length: 35 }, (_, index) => `EDGE_ANSWER_${index} ${"detail ".repeat(20)}\n\n`).join("") },
    }]));
    await page.getByText(/EDGE_ANSWER_34/).waitFor({ state: "attached" });
    await page.waitForTimeout(300);
    const gap = await scroller.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
    assert.ok(gap <= 2, `output still follows after a stationary scrollbar click: ${gap}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a stationary scrollbar click preserves a reader just above the bottom", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node");
  try {
    await page.setViewportSize({ width: 1280, height: 1100 });
    await page.getByText("Virtualized message 79", { exact: true }).waitFor();
    await page.waitForTimeout(300);
    const scroller = page.locator(".initial-query-scroll");
    await scroller.evaluate(el => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, bubbles: true }));
      el.scrollTop -= 10;
    });
    await page.waitForTimeout(100);
    const before = await scroller.evaluate(el => el.scrollTop);
    const box = await scroller.boundingBox();
    await page.mouse.click(box.x + box.width - 7, box.y + box.height - 8);
    await page.evaluate(() => window.audit.appendToolEvents([{
      type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "NEAR_BOTTOM_READER" },
    }]));
    await page.getByText(/NEAR_BOTTOM_READER/).waitFor({ state: "attached" });
    await page.waitForTimeout(200);
    assert.ok(Math.abs(await scroller.evaluate(el => el.scrollTop) - before) <= 3,
      "a click without movement must not convert an existing reader to a follower");
    await scroller.evaluate(el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event("scroll")); });
    await page.waitForFunction(() => document.querySelector(".initial-query-scroll").dataset.transcriptFollowing === "true");
    const smallDrag = await scroller.evaluate(el => {
      const rect = el.getBoundingClientRect();
      el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 8, clientX: rect.right - 7, clientY: rect.top + 40 }));
      el.scrollTop -= 10; el.dispatchEvent(new Event("scroll"));
      window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 8 }));
      return { top: el.scrollTop, gap: el.scrollHeight - el.scrollTop - el.clientHeight, following: el.dataset.transcriptFollowing };
    });
    assert.ok(smallDrag.gap >= 8 && !smallDrag.following,
      `the small upward drag must not immediately snap back: ${JSON.stringify(smallDrag)}`);
    await page.evaluate(() => window.audit.appendToolEvents([{
      type: "message_update", assistantMessageEvent: { type: "text_delta", delta: " SMALL_DRAG_READER" },
    }]));
    await page.getByText(/SMALL_DRAG_READER/).waitFor({ state: "attached" });
    await page.waitForTimeout(200);
    assert.ok(Math.abs(await scroller.evaluate(el => el.scrollTop) - smallDrag.top) <= 3,
      "even a small intentional upward drag must take over from following");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a scrollbar drag that starts near the bottom remains a reading gesture", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node");
  try {
    await page.getByText("Virtualized message 79", { exact: true }).waitFor();
    await page.waitForTimeout(300);
    const scroller = page.locator(".initial-query-scroll");
    await scroller.evaluate(el => {
      const rect = el.getBoundingClientRect();
      el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 5, clientX: rect.right - 7, clientY: rect.top + 40 }));
      el.scrollTop -= 10;
      el.dispatchEvent(new Event("scroll"));
    });
    await page.waitForTimeout(50);
    await scroller.evaluate(el => { el.scrollTop -= 160; el.dispatchEvent(new Event("scroll")); });
    await page.waitForTimeout(50);
    await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 5 })));
    const before = await scroller.evaluate(el => ({ top: el.scrollTop, gap: el.scrollHeight - el.scrollTop - el.clientHeight }));
    assert.ok(before.gap > 100, `the drag moved away from the newest output: ${JSON.stringify(before)}`);
    await page.evaluate(() => window.audit.appendToolEvents([{
      type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "DRAG_READING_NEW_OUTPUT" },
    }]));
    await page.getByText(/DRAG_READING_NEW_OUTPUT/).waitFor({ state: "attached" });
    await page.waitForTimeout(250);
    const after = await scroller.evaluate(el => ({ top: el.scrollTop, gap: el.scrollHeight - el.scrollTop - el.clientHeight }));
    assert.ok(Math.abs(after.top - before.top) <= 3 && after.gap > 100,
      `a drag must not be mistaken for layout movement: ${JSON.stringify({ before, after })}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const gesture of ["wheel", "touch", "keyboard", "selection"]) {
  test(`${gesture} on the final answer keeps it visible during a late reasoning backfill`, { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node", undefined, "no-preference");
  try {
    await page.getByText("Virtualized message 79", { exact: true }).waitFor();
    await page.waitForTimeout(300);
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "SEED" } },
    ]));
    await page.locator(".thinking-card-body").waitFor();
    await page.waitForTimeout(80);
    const scroller = page.locator(".initial-query-scroll");
    await scroller.evaluate(el => {
      if (el.dataset.auditWheelAttached) return;
      el.dataset.auditWheelAttached = "1";
      el.addEventListener("wheel", event => {
        if (event.deltaY >= 0 || window.audit.readingAnchorStart) return;
        const marker = [...el.querySelectorAll("p")].find(p => p.textContent.includes("ANSWER_READING_ANCHOR"));
        if (!marker) return;
        window.audit.readingAnchorStart = { top: marker.getBoundingClientRect().top,
          cardHeight: el.querySelector(".thinking-card")?.getBoundingClientRect().height,
          scrollTop: el.scrollTop, target: event.target.closest("[data-transcript-id]")?.dataset.transcriptId,
          answerRow: marker.closest("[data-transcript-id]")?.dataset.transcriptId };
      }, { capture: true });
      window.audit.readingScrollSamples = [];
      el.addEventListener("scroll", () => {
        if (window.audit.readingScrollSamples.length < 30) window.audit.readingScrollSamples.push({ top: el.scrollTop,
          following: el.dataset.transcriptFollowing ?? null });
      });
    });
    await page.evaluate(() => {
      window.audit.appendToolEvents([
        { type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0 } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta",
          delta: "ANSWER_READING_ANCHOR\n\n" + "Visible answer detail ".repeat(24) } },
      ]);
      let index = 0;
      window.audit.answerStreamTimer = setInterval(() => window.audit.appendToolEvents([{
        type: "message_update", assistantMessageEvent: { type: "text_delta", delta: ` continued_${index++}` },
      }]), 90);
    });
    const marker = page.getByText(/ANSWER_READING_ANCHOR/);
    await marker.waitFor();
    if (gesture === "wheel" || gesture === "wheel-small") {
      const box = await marker.locator("xpath=ancestor::*[@data-transcript-id][1]").boundingBox();
      await page.mouse.move(box.x + 10, box.y + box.height / 2);
      await page.mouse.wheel(0, gesture === "wheel-small" ? -10 : -50);
    } else {
      await scroller.evaluate((el, gesture) => {
        const marker = [...el.querySelectorAll("p")].find(p => p.textContent.includes("ANSWER_READING_ANCHOR"));
        window.audit.readingAnchorStart = { top: marker.getBoundingClientRect().top,
          cardHeight: el.querySelector(".thinking-card").getBoundingClientRect().height };
        if (gesture === "selection") {
          getSelection().setBaseAndExtent(marker.firstChild, 0, marker.firstChild, 6);
          return;
        }
        if (gesture === "touch") {
          const touch = clientY => new Touch({ identifier: 9, target: marker, clientY });
          marker.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [touch(100)] }));
          marker.dispatchEvent(new TouchEvent("touchmove", { bubbles: true, touches: [touch(150)] }));
        } else if (gesture === "keyboard") {
          marker.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowUp" }));
        } else {
          const rect = el.getBoundingClientRect();
          el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 9, clientX: rect.right - 7, clientY: rect.top + 40 }));
        }
        el.scrollTop -= 50;
        el.dispatchEvent(new Event("scroll"));
        if (gesture === "scrollbar") window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 9 }));
      }, gesture);
    }
    if (gesture === "selection") {
      // Copying the selection is not a scroll gesture. Keep the same row
      // anchored even when the conversation receives the shortcut.
      await page.waitForFunction(() => !document.querySelector(".initial-query-scroll").dataset.transcriptFollowing);
      await scroller.dispatchEvent("keydown", { key: "c", ctrlKey: true });
    }
    // A late correction can still resize the card above an already visible
    // reply. It must neither hide the reply nor break the reading anchor.
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0,
        delta: Array.from({ length: 20 }, (_, index) => `ANCHOR_REASON_${index} ${"detail ".repeat(18)}\n\n`).join("") } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0 } },
    ]));
    await page.waitForTimeout(800);
    const state = await scroller.evaluate(el => {
      clearInterval(window.audit.answerStreamTimer);
      const marker = [...el.querySelectorAll("p")].find(p => p.textContent.includes("ANSWER_READING_ANCHOR"));
      const card = el.querySelector(".thinking-card"), view = el.getBoundingClientRect();
      const composer = el.closest(".initial-query-view").querySelector(".pane-bottom-chat")?.getBoundingClientRect();
      return { start: window.audit.readingAnchorStart, marker: marker?.getBoundingClientRect().toJSON(),
        cardHeight: card?.getBoundingClientRect().height, visibleBottom: Math.min(view.bottom, composer?.top ?? view.bottom),
        following: el.dataset.transcriptFollowing ?? null, samples: window.audit.readingScrollSamples };
    });
    assert.ok(state.start && state.cardHeight > state.start.cardHeight + 100,
      `the CoT must keep growing after the user starts reading: ${JSON.stringify(state)}`);
    assert.equal(state.following, null, `the upward gesture must stop bottom-following: ${JSON.stringify(state)}`);
    if (gesture === "wheel" || gesture === "wheel-small") assert.equal(state.start.target, state.start.answerRow,
      `the real wheel must target the answer, not the growing card: ${JSON.stringify(state)}`);
    if (gesture === "selection") assert.equal(await page.evaluate(() => getSelection().toString()), "ANSWER");
    const scrollDelta = gesture === "selection" ? 0 : gesture === "wheel-small" ? 10 : 50;
    assert.ok(state.marker && Math.abs(state.marker.top - (state.start.top + scrollDelta)) <= 25 && state.marker.bottom <= state.visibleBottom,
      `the answer being read must stay in view rather than being pushed down by CoT: ${JSON.stringify(state)}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
  });
}

test("paged Node output keeps the answer being read visible during late reasoning backfill", { timeout: 30_000 }, async () => {
  const line = event => JSON.stringify(event) + "\n";
  const history = Array.from({ length: 80 }, (_, index) => line({ type: "message_end", message: { role: "assistant",
    content: [{ type: "text", text: `Virtualized message ${index}` }] } })).join("");
  let output = history + [
    { type: "message_start", message: { role: "assistant", content: [] } },
    { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
    { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "SEED " } },
  ].map(line).join("");
  let timer;
  const { context, page, errors } = await fixture("latestScroll&layout=live-paged&view=node", async (route, command, body) => {
    if (command !== "get_execution_output") return false;
    const bytes = Buffer.from(output), start = body.tail ? 0 : body.offset, end = bytes.length;
    await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
      content: bytes.subarray(start, end).toString(), startOffset: start, nextOffset: end,
      totalBytes: end, complete: true, status: "running" } } });
    return true;
  }, "no-preference");
  try {
    await page.locator(".thinking-card-body").waitFor();
    output += [
      { type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0 } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta",
        delta: "PAGED_READING_ANCHOR\n\n" + "Visible answer detail ".repeat(24) } },
    ].map(line).join("");
    const marker = page.getByText("PAGED_READING_ANCHOR", { exact: true });
    await marker.waitFor();
    const scroller = page.locator(".initial-query-scroll");
    await scroller.evaluate(el => el.addEventListener("wheel", () => {
      const marker = [...el.querySelectorAll("p")].find(p => p.textContent === "PAGED_READING_ANCHOR");
      window.audit.pagedAnchorStart = { top: marker.getBoundingClientRect().top,
        height: el.querySelector(".thinking-card").getBoundingClientRect().height };
    }, { capture: true, once: true }));
    timer = setInterval(() => { output += line({ type: "message_update", assistantMessageEvent: {
      type: "text_delta", delta: " continued output" } }); }, 100);
    const box = await marker.locator("xpath=ancestor::*[@data-transcript-id][1]").boundingBox();
    await page.mouse.move(box.x + 10, box.y + box.height / 2);
    await page.mouse.wheel(0, -50);
    output += [
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "thought ".repeat(500) } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0 } },
    ].map(line).join("");
    await page.waitForTimeout(1200);
    const state = await scroller.evaluate(el => {
      const marker = [...el.querySelectorAll("p")].find(p => p.textContent === "PAGED_READING_ANCHOR");
      const card = el.querySelector(".thinking-card"), composer = el.closest(".initial-query-view").querySelector(".pane-bottom-chat");
      return { start: window.audit.pagedAnchorStart, top: marker?.getBoundingClientRect().top,
        bottom: marker?.getBoundingClientRect().bottom, cardHeight: card?.getBoundingClientRect().height,
        visibleBottom: composer.getBoundingClientRect().top, following: el.dataset.transcriptFollowing ?? null };
    });
    assert.ok(state.start && state.cardHeight > state.start.height + 70,
      `paged CoT must keep growing after the answer starts: ${JSON.stringify(state)}`);
    assert.ok(state.following === null && Math.abs(state.top - (state.start.top + 50)) <= 25 && state.bottom <= state.visibleBottom,
      `paged output must preserve the line being read: ${JSON.stringify(state)}`);
    assert.deepEqual(errors, []);
  } finally { clearInterval(timer); await context.close(); }
});

for (const gesture of ["wheel", "past tool", "scrollbar", "keyboard"]) {
  test(`live tool and reasoning updates below a reader do not shift earlier replies (${gesture})`, async () => {
    const inserting = gesture === "wheel" || gesture === "past tool";
    const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node", undefined,
      gesture === "wheel" || gesture === "scrollbar" ? "no-preference" : "reduce");
    try {
      const scroll = page.locator(".initial-query-scroll.conversation-ready");
      await scroll.getByText("Virtualized message 79", { exact: true }).waitFor();
      const append = events => page.evaluate(events => window.audit.appendToolEvents(events), events);
      const settled = () => scroll.locator(".card-reveal.entering").first().waitFor({ state: "detached" });
      const thinking = (type, content) => ({ type: "message_update", assistantMessageEvent: { type, contentIndex: 0, content } });
      const tool = toolCallId => ({ type: "tool_execution_start", toolCallId, toolName: "bash", args: { command: "pwd" } });
      await append([
        { type: "message_start", message: { role: "assistant", content: [] } },
        ...(inserting ? [] : [thinking("thinking_start", "Seed")]),
        tool("current"),
      ]);
      const current = scroll.locator('[data-transcript-id="current"]');
      await current.locator(".tool-call-card.running").waitFor();
      await settled();
      const reply = scroll.getByText("Virtualized message 72", { exact: true });
      const position = () => reply.evaluate(row => row.getBoundingClientRect().top);
      await reply.evaluate((row, gesture) => {
        const el = row.closest(".initial-query-scroll");
        const distance = gesture === "past tool" ? 150 : 55;
        if (gesture === "scrollbar") {
          const rect = el.getBoundingClientRect();
          el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 5, clientX: rect.right - 7, clientY: rect.bottom - 50 }));
        } else if (gesture === "keyboard") {
          el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowUp" }));
        } else {
          const target = gesture === "past tool" ? el.querySelector(".tool-call-header") : row;
          target.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -distance }));
        }
        el.scrollTop -= distance;
        el.dispatchEvent(new Event("scroll"));
        if (gesture === "scrollbar") window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 5 }));
        if (gesture === "past tool") {
          // A trackpad can still send the last fractional delta to the old
          // wheel target without producing another outer scroll event.
          el.querySelector(".tool-call-header").dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -0.25 }));
        }
      }, gesture);
      const before = await position();
      const toolTop = (await current.boundingBox()).y;
      assert.equal(toolTop > (await page.locator(".pane-bottom-chat").boundingBox()).y, gesture === "past tool");
      // Late reasoning can be inserted before an existing call or finish
      // growing in place while its result and the next call arrive together.
      await append([
        thinking("thinking_end", "Seed" + "\n\nMore reasoning".repeat(12)),
        { type: "tool_execution_end", toolCallId: "current", toolName: "bash", isError: false, result: { content: "/project" } },
        tool("next"),
      ]);
      await current.locator(".tool-call-card.success").waitFor();
      await scroll.locator('[data-transcript-id="next"]').waitFor();
      await scroll.locator(".thinking-card.settled").waitFor();
      await settled();
      assert.equal(await scroll.getAttribute("data-transcript-following"), null);
      const after = await position();
      assert.ok(Math.abs(after - before) <= 2, `earlier reply moved from ${before} to ${after}`);
      assert.ok((await current.boundingBox()).y > toolTop + 200, "the tool should move down with the new content");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("a reader who scrolls past the answer is not anchored back to it while CoT grows", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node", undefined, "no-preference");
  try {
    await page.getByText("Virtualized message 79", { exact: true }).waitFor();
    await page.waitForTimeout(300);
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "SEED" } },
    ]));
    await page.locator(".thinking-card-body").waitFor();
    await page.waitForTimeout(80);
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0 } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ANSWER_SCROLL_PAST" } },
    ]));
    const marker = page.getByText("ANSWER_SCROLL_PAST", { exact: true });
    await marker.waitFor();
    const scroller = page.locator(".initial-query-scroll");
    await scroller.evaluate(el => {
      const answer = [...el.querySelectorAll("p")].find(p => p.textContent === "ANSWER_SCROLL_PAST");
      answer.dispatchEvent(new WheelEvent("wheel", { deltaY: -180, bubbles: true }));
      el.scrollTop -= 180;
      el.dispatchEvent(new Event("scroll"));
    });
    await page.waitForTimeout(100);
    const snapshot = () => scroller.evaluate(el => {
      const card = el.querySelector(".thinking-card"), answer = [...el.querySelectorAll("p")]
        .find(p => p.textContent === "ANSWER_SCROLL_PAST"), composer = el.closest(".initial-query-view").querySelector(".pane-bottom-chat");
      return { cardTop: card.getBoundingClientRect().top, cardHeight: card.getBoundingClientRect().height,
        answerTop: answer.getBoundingClientRect().top, visibleBottom: composer.getBoundingClientRect().top,
        following: el.dataset.transcriptFollowing ?? null };
    });
    const before = await snapshot();
    assert.ok(before.answerTop > before.visibleBottom, `the reader intentionally moved past the answer: ${JSON.stringify(before)}`);
    // Deliver the remaining reasoning only after the scroll. This still checks
    // post-stream drainage, but cannot race a fast browser reaching the card's
    // height cap before the initial measurement.
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0,
        delta: Array.from({ length: 500 }, (_, index) => `PAST_REASON_${index} ${"detail ".repeat(5)}\n\n`).join("") } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0 } },
    ]));
    await page.waitForTimeout(700);
    const after = await snapshot();
    assert.ok(after.cardHeight > before.cardHeight + 100, `the CoT must still be draining: ${JSON.stringify({ before, after })}`);
    assert.ok(Math.abs(after.cardTop - before.cardTop) <= 25 && after.following === null,
      `growth must not drag the reader back toward the offscreen answer: ${JSON.stringify({ before, after })}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("selecting text in a streaming reasoning card holds its own scrollbar", async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node");
  try {
    await page.getByText("Virtualized message 79", { exact: true }).waitFor();
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0,
        delta: "前文\n\n".repeat(40) + "仔细阅读这一行\n\n" } },
    ]));
    const body = page.locator(".thinking-card-body");
    const top = await body.getByText("仔细阅读这一行").evaluate(el => {
      getSelection().setBaseAndExtent(el.firstChild, 0, el.firstChild, 4);
      return el.closest(".thinking-card-body").scrollTop;
    });
    assert.ok(top > 100);
    await page.evaluate(() => window.audit.appendToolEvents([{
      type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0,
        delta: "继续思考\n\n".repeat(10) + "追加完毕" },
    }]));
    await body.getByText("追加完毕").waitFor({ state: "attached" });
    const state = await body.evaluate(el => ({ text: getSelection().toString(), top: el.scrollTop,
      gap: el.scrollHeight - el.clientHeight - el.scrollTop }));
    assert.equal(state.text, "仔细阅读");
    assert.ok(Math.abs(state.top - top) <= 1 && state.gap > 100, JSON.stringify(state));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("live output respects link focus and selection, then follows again without moving the draft caret", async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node", undefined, "no-preference");
  try {
    await page.getByText("Virtualized message 79", { exact: true }).waitFor();
    const scroller = page.locator(".initial-query-scroll");
    const append = delta => page.evaluate(delta => window.audit.appendToolEvents([{
      type: "message_update", assistantMessageEvent: { type: "text_delta", delta },
    }]), delta);
    const bottom = async () => {
      await scroller.evaluate(el => {
        el.dispatchEvent(new WheelEvent("wheel", { deltaY: 1000, bubbles: true }));
        el.scrollTop = el.scrollHeight;
      });
      await page.waitForFunction(() => document.querySelector(".initial-query-scroll").dataset.transcriptFollowing === "true");
    };
    const url = "https://example.com/path";
    await append(`阅读这段内容\n\n${url}`);
    const link = page.locator(".markdown-content a").filter({ hasText: url });
    const top = await link.evaluate(el => { el.focus(); return el.getBoundingClientRect().top; });
    await append("/more\n\n" + "新行\n\n".repeat(4) + "第一段落");
    await page.getByText("第一段落", { exact: true }).waitFor();
    assert.equal(await link.getAttribute("href"), url + "/more");
    assert.ok(await link.evaluate((el, y) => el === document.activeElement && Math.abs(el.getBoundingClientRect().top - y) <= 1, top));
    await link.blur();
    await bottom();
    const selectedTop = await page.getByText("阅读这段内容", { exact: true }).evaluate(el => {
      getSelection().setBaseAndExtent(el.firstChild, 0, el.firstChild, 4);
      return getSelection().getRangeAt(0).getBoundingClientRect().top;
    });
    await append("\n\n" + "更多\n\n".repeat(4) + "第二段落");
    await page.getByText("第二段落", { exact: true }).waitFor();
    const selection = await page.evaluate(() => {
      const range = getSelection().getRangeAt(0);
      const result = { text: range.toString(), top: range.getBoundingClientRect().top };
      getSelection().removeAllRanges();
      return result;
    });
    assert.equal(selection.text, "阅读这段");
    assert.ok(Math.abs(selection.top - selectedTop) <= 1, JSON.stringify({ selectedTop, selection }));
    await bottom();
    const input = page.locator(".pane-bottom-chat textarea").first();
    await input.fill("正在编辑的问题");
    await input.evaluate(el => el.setSelectionRange(2, 4));
    await append("\n\n" + "补充\n\n".repeat(4) + "第三段落");
    await page.getByText("第三段落", { exact: true }).waitFor();
    assert.deepEqual(await input.evaluate(el => [document.activeElement === el, el.selectionStart, el.selectionEnd]), [true, 2, 4]);
    assert.ok(await scroller.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop <= 2));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("manual outer scrollback is preserved through streamed and completed output", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node");
  try {
    await page.getByText("Virtualized message 79", { exact: true }).waitFor();
    await page.waitForTimeout(300);
    const scroller = page.locator(".initial-query-scroll");
    await scroller.hover({ position: { x: 20, y: 80 } });
    await page.mouse.wheel(0, -300);
    await page.waitForTimeout(200);
    const before = await scroller.evaluate(el => ({ top: el.scrollTop, gap: el.scrollHeight - el.scrollTop - el.clientHeight }));
    assert.ok(before.gap > 100, `the reader intentionally scrolled back: ${JSON.stringify(before)}`);
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "READING_STREAM " } },
    ]));
    await page.getByText(/READING_STREAM/).waitFor({ state: "attached" });
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "READING_FINAL" } },
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "READING_STREAM READING_FINAL" }] } },
    ]));
    await page.getByText(/READING_FINAL/).waitFor({ state: "attached" });
    await page.waitForTimeout(200);
    const during = await scroller.evaluate(el => ({ top: el.scrollTop, gap: el.scrollHeight - el.scrollTop - el.clientHeight }));
    assert.ok(Math.abs(during.top - before.top) <= 3 && during.gap > 100,
      `new and completed output must not override scrollback: ${JSON.stringify({ before, during })}`);
    await scroller.evaluate(el => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: 1000, bubbles: true }));
      el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(100);
    await page.evaluate(() => window.audit.appendToolEvents([{
      type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "FOLLOW_RESUMED" }] },
    }]));
    await page.getByText("FOLLOW_RESUMED", { exact: true }).waitFor({ state: "attached" });
    await page.waitForTimeout(200);
    assert.ok(await scroller.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight) <= 2,
      "returning to the bottom resumes following new output");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a scrollbar drag back to the bottom releases the history-reading anchor", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node");
  try {
    await page.getByText("Virtualized message 79", { exact: true }).waitFor();
    await page.waitForTimeout(300);
    const scroller = page.locator(".initial-query-scroll");
    await scroller.evaluate(el => {
      el.scrollTop -= 300;
      el.dataset.transcriptHistoryReading = "true";
      el.dispatchEvent(new Event("pi-n:history-prepend"));
      el.dispatchEvent(new Event("scroll"));
      const rect = el.getBoundingClientRect();
      el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 6, clientX: rect.right - 7, clientY: rect.top + 40 }));
      el.scrollTop = el.scrollHeight;
      el.dispatchEvent(new Event("scroll"));
      window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 6 }));
    });
    const state = await scroller.evaluate(el => ({ gap: el.scrollHeight - el.scrollTop - el.clientHeight,
      reading: el.dataset.transcriptHistoryReading, following: el.dataset.transcriptFollowing }));
    assert.ok(state.gap <= 2 && !state.reading && state.following === "true",
      `returning to the bottom must release the history anchor: ${JSON.stringify(state)}`);
    await page.evaluate(() => window.audit.appendToolEvents([{
      type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "AFTER_HISTORY_DRAG" }] },
    }]));
    await page.getByText("AFTER_HISTORY_DRAG", { exact: true }).waitFor({ state: "attached" });
    await page.waitForTimeout(200);
    assert.ok(await scroller.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight) <= 2);
    const reversed = await scroller.evaluate(el => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -300, bubbles: true }));
      el.scrollTop -= 300; el.dispatchEvent(new Event("scroll"));
      const rect = el.getBoundingClientRect();
      el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 7, clientX: rect.right - 7, clientY: rect.top + 40 }));
      el.scrollTop -= 80; el.dispatchEvent(new Event("scroll"));
      el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event("scroll"));
      window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 7 }));
      return { gap: el.scrollHeight - el.scrollTop - el.clientHeight, following: el.dataset.transcriptFollowing };
    });
    assert.ok(reversed.gap <= 2 && reversed.following === "true",
      `a drag that reverses direction and reaches the bottom must resume following: ${JSON.stringify(reversed)}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("clicking to interrupt Latest does not let new output resume it", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node", undefined, "no-preference");
  try {
    await page.getByText("Virtualized message 79", { exact: true }).waitFor();
    await page.waitForTimeout(300);
    const scroller = page.locator(".initial-query-scroll");
    await scroller.evaluate(el => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -20, bubbles: true }));
      el.scrollTop = 400;
    });
    const button = page.getByRole("button", { name: "Jump to latest message", exact: true });
    await button.waitFor({ state: "visible" });
    await button.click();
    await page.waitForFunction(() => document.querySelector(".initial-query-scroll").dataset.transcriptScrollMode === "latest");
    const box = await scroller.boundingBox();
    await page.mouse.click(box.x + 12, box.y + 120);
    await page.waitForTimeout(100);
    const before = await scroller.evaluate(el => ({ top: el.scrollTop, gap: el.scrollHeight - el.scrollTop - el.clientHeight }));
    assert.ok(before.gap > 100, `the click interrupted Latest in transit: ${JSON.stringify(before)}`);
    await scroller.evaluate(el => {
      window.audit.outputNotifications = 0;
      el.addEventListener("pi-n:transcript-final-output", () => { window.audit.outputNotifications += 1; });
    });
    await page.evaluate(() => window.audit.appendToolEvents([{
      type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "AFTER_LATEST_CANCEL" }] },
    }]));
    await page.waitForFunction(() => window.audit.outputNotifications > 0);
    await page.waitForTimeout(200);
    const after = await scroller.evaluate(el => ({ top: el.scrollTop, gap: el.scrollHeight - el.scrollTop - el.clientHeight }));
    assert.ok(Math.abs(after.top - before.top) <= 3 && after.gap > 100,
      `output must respect a deliberate Latest cancellation: ${JSON.stringify({ before, after })}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a reflow displacement never parks a follower, and a gesture still wins", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node");
  try {
    await page.getByText("Virtualized message 79", { exact: true }).waitFor();
    await page.waitForTimeout(300);
    const state = await page.locator(".initial-query-scroll").evaluate(async el => {
      el.dispatchEvent(new Event("pi-n:transcript-content-growth"));
      el.dispatchEvent(new Event("pi-n:transcript-final-output"));
      // Model a reflow-induced upward scroll after both notifications but
      // before the shared animation frame; no reader gesture occurred.
      el.scrollTop -= 120;
      el.dispatchEvent(new Event("scroll"));
      const displaced = el.scrollHeight - el.scrollTop - el.clientHeight;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
      const following = el.dataset.transcriptFollowing;
      // A real user gesture between notification and frame must win over the
      // same scheduled recovery, even if it was queued while following.
      el.dispatchEvent(new Event("pi-n:transcript-final-output"));
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      el.scrollTop -= 120;
      el.dispatchEvent(new Event("scroll"));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return { displaced, gap, following, readingGap: el.scrollHeight - el.scrollTop - el.clientHeight };
    });
    assert.ok(state.gap <= 2 && state.following === "true",
      `a gesture-free displacement must not park the follower: ${JSON.stringify(state)}`);
    assert.ok(state.readingGap > 100, `a user gesture must cancel the pending recovery: ${JSON.stringify(state)}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const kind of ["inline", "batched", "completed-only"]) {
  test(`${kind} assistant output keeps a follower on the rendered last line after a reflow`, { timeout: 30_000 }, async () => {
    const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node");
    try {
      await page.getByText("Virtualized message 79", { exact: true }).waitFor();
      await page.waitForTimeout(300);
      const scroller = page.locator(".initial-query-scroll");
      const initial = await scroller.evaluate((el, kind) => {
        el.scrollTop -= 160;
        el.dispatchEvent(new Event("scroll"));
        const displaced = el.scrollHeight - el.scrollTop - el.clientHeight;
        const followingAfterReflow = el.dataset.transcriptFollowing;
        const answer = Array.from({ length: 20 }, (_, index) => `${kind.toUpperCase()}_OUTPUT_${index} ${"detail ".repeat(20)}\n\n`).join("");
        const events = [{ type: "message_start", message: { role: "assistant", content: [] } }];
        if (kind !== "completed-only") events.push({ type: "message_update", assistantMessageEvent: { type: "text_delta",
          delta: kind === "inline" ? `<think>reason</think>${answer}` : answer } });
        if (kind !== "inline") events.push({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: answer }] } });
        window.audit.appendToolEvents(events);
        return { displaced, followingAfterReflow };
      }, kind);
      assert.ok(initial.displaced <= 2 && initial.followingAfterReflow === "true",
        `a reflow must not disable following: ${JSON.stringify(initial)}`);
      await page.getByText(new RegExp(`${kind.toUpperCase()}_OUTPUT_19`)).waitFor({ state: "attached" });
      await page.waitForTimeout(300);
      const state = await scroller.evaluate((el, kind) => {
        const marker = [...el.querySelectorAll("p")].find(p => p.textContent.includes(`${kind.toUpperCase()}_OUTPUT_19`));
        const rect = marker?.getBoundingClientRect(), view = el.getBoundingClientRect();
        const composer = el.closest(".initial-query-view").querySelector(".pane-bottom-chat")?.getBoundingClientRect();
        return { gap: el.scrollHeight - el.scrollTop - el.clientHeight,
          visible: !!rect && rect.bottom > view.top && rect.bottom <= Math.min(view.bottom, composer?.top ?? view.bottom) + 1 };
      }, kind);
      assert.ok(state.gap <= 2 && state.visible, `the actual last paragraph must be visible: ${JSON.stringify(state)}`);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

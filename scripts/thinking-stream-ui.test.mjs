import assert from "node:assert/strict";
import test from "node:test";
import { registerFrontendAudit } from "./fixtures/frontend-audit-ui.mjs";

const { fixture } = registerFrontendAudit(import.meta.url);

test("a tall thinking card expands without pulling its visible header on a short pane", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=thinking-card", undefined, "no-preference");
  try {
    const card = page.locator(".thinking-card");
    const header = card.locator(".thinking-card-header");
    const input = page.locator(".pane-bottom-chat textarea");
    await card.waitFor();
    await page.locator(".workbench").evaluate(element => { element.parentElement.style.height = "540px"; });
    await input.fill(Array.from({ length: 12 }, (_, index) => `Unsent draft line ${index}`).join("\n"));
    await page.waitForTimeout(400);
    const geometry = () => card.evaluate(card => {
      const scroll = card.closest(".initial-query-scroll").getBoundingClientRect();
      const composer = card.closest(".initial-query-view").querySelector(".pane-bottom-chat").getBoundingClientRect();
      const header = card.querySelector(".thinking-card-header").getBoundingClientRect();
      return { top: header.top, bottom: header.bottom, height: card.getBoundingClientRect().height,
        visibleTop: Math.max(0, scroll.top), visibleBottom: Math.min(window.innerHeight, composer.top) };
    });
    // Put read content below the card so it can sit mid-screen and away from
    // the bottom while the reader is not following new output.
    await page.evaluate(() => window.audit.appendToolEvents(Array.from({ length: 6 }, (_, index) => ({
      type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `AFTER_COT_CONTENT_${index}` }] },
    }))));
    await page.getByText("AFTER_COT_CONTENT_5", { exact: true }).waitFor();
    await page.waitForTimeout(200);
    await card.evaluate(card => {
      const scroll = card.closest(".initial-query-scroll");
      const header = card.querySelector(".thinking-card-header").getBoundingClientRect();
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
      scroll.scrollTop += header.top - (scroll.getBoundingClientRect().top + 100);
    });
    await page.waitForTimeout(100);
    assert.equal(await card.evaluate(card => {
      const scroll = card.closest(".initial-query-scroll");
      return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight > 35;
    }), true, "the reader starts scrolled away from the newest output");
    const before = await geometry();
    assert.ok(before.top >= before.visibleTop && before.bottom <= before.visibleBottom,
      `the header starts visible: ${JSON.stringify(before)}`);
    const box = await header.boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(450);
    const after = await geometry();
    assert.ok(after.height > after.visibleBottom - after.visibleTop,
      "the expanded card is taller than the unobscured viewport");
    assert.ok(Math.abs(after.top - before.top) <= 2,
      `opening must keep the clicked header in place: ${JSON.stringify({ before, after })}`);
    assert.ok(after.top >= after.visibleTop && after.bottom <= after.visibleBottom,
      `the header remains visible: ${JSON.stringify(after)}`);
    await header.evaluate(element => element.click());
    await page.waitForTimeout(350);
    await card.evaluate(card => {
      const scroll = card.closest(".initial-query-scroll");
      const header = card.querySelector(".thinking-card-header").getBoundingClientRect();
      const composer = card.closest(".initial-query-view").querySelector(".pane-bottom-chat").getBoundingClientRect();
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
      scroll.scrollTop += header.top - (composer.top - 8);
    });
    await page.waitForTimeout(50);
    const partialBefore = await geometry();
    assert.ok(partialBefore.top < partialBefore.visibleBottom && partialBefore.bottom > partialBefore.visibleBottom,
      `the header starts partially visible: ${JSON.stringify(partialBefore)}`);
    const partialBox = await header.boundingBox();
    await page.mouse.click(partialBox.x + partialBox.width / 2, partialBefore.top + 4);
    await page.waitForTimeout(450);
    const partialAfter = await geometry();
    assert.ok(Math.abs(partialAfter.top - partialBefore.top) <= 2,
      `opening a partially visible header must not move it: ${JSON.stringify({ partialBefore, partialAfter })}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("expanding a thinking card while following keeps the conversation at the bottom", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=thinking-card", undefined, "no-preference");
  try {
    const card = page.locator(".thinking-card");
    const header = card.locator(".thinking-card-header");
    const input = page.locator(".pane-bottom-chat textarea");
    const scroller = page.locator(".initial-query-scroll");
    const bottomGap = () => scroller.evaluate(scroll => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight);
    await card.waitFor();
    await page.locator(".workbench").evaluate(element => { element.parentElement.style.height = "540px"; });
    await input.fill(Array.from({ length: 12 }, (_, index) => `Unsent draft line ${index}`).join("\n"));
    await page.waitForTimeout(400);
    await scroller.evaluate(scroll => { scroll.scrollTop = scroll.scrollHeight; });
    await page.waitForTimeout(100);
    assert.ok(await bottomGap() <= 2, "the reader starts at the newest output");
    const box = await header.boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(450);
    assert.ok(await bottomGap() <= 2, "opening the card keeps the expanded content visible at the bottom");
    await page.evaluate(() => window.audit.appendToolEvents([{
      type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "FOLLOW_AFTER_COT" }] },
    }]));
    await page.getByText("FOLLOW_AFTER_COT", { exact: true }).waitFor();
    await page.waitForTimeout(300);
    assert.ok(await bottomGap() <= 2, "new output still follows after the expansion");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a new tool card cannot pull an opening reasoning card away from the reader", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("plannerRoute&longThinking=1", undefined, "no-preference", false);
  try {
    const card = page.locator(".thinking-card");
    const input = page.locator(".pane-bottom-chat textarea");
    const scroll = page.locator(".initial-query-scroll");
    await card.waitFor();
    await input.fill("Keep this draft");
    await input.evaluate(el => el.setSelectionRange(5, 9));
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 500));
    const bottom = () => card.evaluate(el => el.getBoundingClientRect().bottom);
    const start = await bottom();
    assert.equal(await scroll.getAttribute("data-transcript-following"), "true");
    await card.locator(".thinking-card-header").click();
    await page.clock.runFor(96);
    await page.evaluate(() => window.audit.setPlannerRows(rows => [...rows,
      { id: "new-tool", type: "tool_call", toolName: "bash", args: { command: "pwd" }, status: "running" },
    ]));
    const positions = [];
    for (let i = 0; i < 30; i++) {
      await page.clock.runFor(16);
      positions.push(await bottom());
    }
    assert.equal(await page.locator(".tool-call-card").count(), 1);
    assert.equal(await scroll.getAttribute("data-transcript-following"), null);
    assert.ok(await card.evaluate(el => el.offsetHeight > 200), "the original card expanded");
    assert.ok(positions.every(y => Math.abs(y - start) <= 2),
      `only the reasoning card's own growth should scroll the pane: ${JSON.stringify({ start, positions })}`);
    assert.deepEqual(await input.evaluate(el => [el === document.activeElement, el.selectionStart, el.selectionEnd]), [true, 5, 9]);
    await page.evaluate(() => window.audit.setPlannerRows(rows => [...rows,
      { id: "reply", type: "text", role: "assistant", content: "New output", status: "success" },
    ]));
    await page.clock.runFor(500);
    assert.equal(await page.getByText("New output", { exact: true }).count(), 1);
    assert.ok(Math.abs(await bottom() - start) <= 2, "the final reply must not reclaim the bottom");
    await page.clock.resume();
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.locator('.initial-query-scroll[data-transcript-following="true"]').waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("thinking card reveal scrolls with the expansion from the first visible growth", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=thinking-card", undefined, "no-preference", false);
  try {
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_end", message: { role: "assistant", content: [
        { type: "thinking", thinking: Array.from({ length: 6 }, (_, i) => `Reasoning line ${i + 1}`).join("\n\n") },
      ] } },
      ...Array.from({ length: 12 }, (_, i) => ({ type: "message_end", message: { role: "assistant", content: [
        { type: "text", text: `REPLY_AFTER_REASONING_${i}` },
      ] } })),
    ]));
    const card = page.locator(".thinking-card").last();
    await page.getByText("REPLY_AFTER_REASONING_11", { exact: true }).waitFor();
    await card.evaluate(el => {
      const scroll = el.closest(".initial-query-scroll");
      const composer = scroll.parentElement.querySelector(".pane-bottom-chat");
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
      scroll.scrollTop += el.getBoundingClientRect().bottom - (composer.getBoundingClientRect().top - 110);
    });
    const geometry = () => card.evaluate(el => {
      const scroll = el.closest(".initial-query-scroll");
      return { scrollTop: scroll.scrollTop, height: el.getBoundingClientRect().height,
        bottom: el.getBoundingClientRect().bottom, composerTop: scroll.parentElement.querySelector(".pane-bottom-chat").getBoundingClientRect().top };
    });
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 100));
    const start = await geometry();
    await card.locator(".thinking-card-header").evaluate(header => header.click());
    const frames = [];
    for (let i = 0; i < 18; i++) {
      await page.clock.runFor(16);
      frames.push(await geometry());
    }
    await page.clock.runFor(200);
    const end = await geometry();
    const early = frames.find(frame => frame.height - start.height > 20);
    assert.ok(end.scrollTop - start.scrollTop > 30 && end.bottom <= end.composerTop - 10,
      `the opened card should be revealed above the composer: ${JSON.stringify({ start, end })}`);
    assert.ok(early && early.scrollTop > start.scrollTop + 4,
      `scrolling should start with the card's visible expansion: ${JSON.stringify({ start, early })}`);
    assert.ok(Math.abs(frames.at(-1).scrollTop - end.scrollTop) <= 1, "scrolling ends with the card animation");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const [view, motion] of [["serial", "reduce"], ["node", "no-preference"], ["planner", "reduce"]]) {
    test(`${view} completed reasoning opens at its newest line while following (${motion})`, { timeout: 30_000 }, async () => {
      const name = view === "planner" ? "plannerRoute&longThinking=1" : `latestScroll&layout=thinking-card&view=${view}`;
      const { context, page, errors } = await fixture(name, undefined, motion, view === "planner" ? false : undefined);
      try {
        const card = page.locator(".thinking-card");
        const header = card.locator(".thinking-card-header");
        const body = card.locator(".thinking-card-body");
        const scroller = page.locator(".initial-query-scroll");
        const input = page.locator(".pane-bottom-chat textarea");
        await card.waitFor();
        await input.fill("Unsent draft");
        await page.waitForTimeout(400);
        assert.equal(await header.getAttribute("aria-expanded"), "false");
        assert.ok(await scroller.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight) <= 2);
        await header.click();
        await body.waitFor();
        await page.waitForTimeout(450);
        const state = await body.evaluate(el => {
          const scroll = el.closest(".initial-query-scroll"), view = scroll.getBoundingClientRect();
          const composer = el.closest(".initial-query-view").querySelector(".pane-bottom-chat").getBoundingClientRect();
          const line = [...el.querySelectorAll("p")].find(p => p.textContent === "Card output line 29")?.getBoundingClientRect();
          return { innerGap: el.scrollHeight - el.scrollTop - el.clientHeight,
            outerGap: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight,
            lineVisible: !!line && line.top >= Math.max(view.top, el.getBoundingClientRect().top) &&
              line.bottom <= Math.min(view.bottom, composer.top, el.getBoundingClientRect().bottom) + 1 };
        });
        assert.ok(state.outerGap <= 2 && state.innerGap <= 2 && state.lineVisible,
          `opening must show the last reasoning line and keep the conversation at its bottom: ${JSON.stringify(state)}`);
        assert.equal(await input.evaluate(el => document.activeElement === el), true,
          "opening a card must not move keyboard focus out of the composer");
        assert.deepEqual(errors, []);
      } finally { await context.close(); }
    });
}

for (const motion of ["no-preference"]) {
  test(`an initially expanded Planner reasoning card opens on its newest line (${motion})`, { timeout: 30_000 }, async () => {
    const { context, page, errors } = await fixture("plannerRoute&longThinking=1", undefined, motion, true);
    try {
      const body = page.locator(".thinking-card-body");
      await body.waitFor();
      await page.waitForTimeout(450);
      const state = await body.evaluate(el => {
        const scroll = el.closest(".initial-query-scroll");
        const line = [...el.querySelectorAll("p")].find(p => p.textContent === "Card output line 29")?.getBoundingClientRect();
        const view = scroll.getBoundingClientRect(), body = el.getBoundingClientRect();
        const composer = el.closest(".initial-query-view").querySelector(".pane-bottom-chat").getBoundingClientRect();
        return { innerGap: el.scrollHeight - el.scrollTop - el.clientHeight,
          outerGap: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight,
          lineVisible: !!line && line.top >= Math.max(view.top, body.top) &&
            line.bottom <= Math.min(view.bottom, composer.top, body.bottom) + 1 };
      });
      assert.ok(state.innerGap <= 2 && state.outerGap <= 2 && state.lineVisible,
        `an initially expanded card must show its last line: ${JSON.stringify(state)}`);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("reopening completed reasoning resets to the newest line without overriding an inner reader", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=thinking-card&view=node", undefined, "no-preference");
  try {
    const card = page.locator(".thinking-card");
    const header = card.locator(".thinking-card-header");
    const body = card.locator(".thinking-card-body");
    const scroller = page.locator(".initial-query-scroll");
    await card.waitFor();
    await page.waitForTimeout(400);
    await header.click();
    await body.waitFor();
    await page.waitForTimeout(450);
    await body.hover();
    await page.mouse.wheel(0, -200);
    await page.waitForTimeout(200);
    const reading = await body.evaluate(el => ({ top: el.scrollTop, gap: el.scrollHeight - el.scrollTop - el.clientHeight }));
    assert.ok(reading.gap > 100, `the reader moved to an earlier line: ${JSON.stringify(reading)}`);
    await page.evaluate(() => window.audit.appendToolEvents([{
      type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "OUTPUT_AFTER_READING_COT" }] },
    }]));
    await page.getByText("OUTPUT_AFTER_READING_COT", { exact: true }).waitFor();
    await page.waitForTimeout(250);
    assert.ok(Math.abs(await body.evaluate(el => el.scrollTop) - reading.top) <= 2,
      "new conversation output must not pull an inner reader back to the latest line");
    assert.ok(await scroller.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight) <= 2,
      "an inner reader does not stop the conversation following its own output");
    await header.click();
    await body.waitFor({ state: "detached" });
    await header.click();
    await body.waitFor();
    await page.waitForTimeout(350);
    assert.ok(await body.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight) <= 2,
      "explicitly reopening the card starts at its newest line again");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("backfilled reasoning in an already open card shows its newest line", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("thinking", undefined, "reduce", true);
  try {
    const views = [page.locator('[data-thinking-view="live"]'), page.locator('[data-thinking-view="history"]')];
    await page.evaluate(() => {
      window.audit.append({ type: "message_start", message: { role: "assistant", content: [] } });
      window.audit.append({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
    });
    for (const view of views) await view.locator(".thinking-shimmer").waitFor();
    await page.evaluate(() => window.audit.append({ type: "message_update", assistantMessageEvent: {
      type: "thinking_end", contentIndex: 0, content: "",
    } }));
    for (const view of views) await view.locator(".thinking-no-output").waitFor();
    const reasoning = Array.from({ length: 40 }, (_, index) => `BACKFILLED_REASON_${index}`).join("\n\n");
    await page.evaluate(reasoning => window.audit.append({ type: "message_end", message: {
      role: "assistant", content: [{ type: "thinking", thinking: reasoning }],
    } }), reasoning);
    for (const view of views) {
      const body = view.locator(".thinking-card-body");
      await body.getByText("BACKFILLED_REASON_39", { exact: true }).waitFor({ state: "attached" });
      await page.waitForTimeout(100);
      const gap = await body.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
      assert.ok(gap <= 2, `a completed backfill should show its latest line: ${gap}`);
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a reasoning body observed after its empty placeholder follows late layout growth", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-empty&view=node");
  try {
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
    ]));
    await page.locator(".thinking-shimmer").waitFor();
    await page.evaluate(() => window.audit.appendToolEvents([{
      type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Layout seed" },
    }]));
    const body = page.locator(".thinking-card-body");
    await body.getByText("Layout seed").waitFor();
    // Model an image or other asynchronously sized Markdown content, without
    // appending another text delta that would independently pin the body.
    await body.evaluate(el => {
      const block = document.createElement("div");
      block.style.height = "1000px";
      el.querySelector(".thinking-content-container").append(block);
    });
    await page.waitForTimeout(200);
    const afterGrowth = await body.evaluate(el => ({ top: el.scrollTop, gap: el.scrollHeight - el.scrollTop - el.clientHeight }));
    assert.ok(afterGrowth.top > 100 && afterGrowth.gap <= 2,
      `late layout growth must show the newest line: ${JSON.stringify(afterGrowth)}`);
    await body.evaluate(el => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -160, bubbles: true }));
      el.scrollTop -= 160;
    });
    const readingTop = await body.evaluate(el => el.scrollTop);
    await body.evaluate(el => {
      const block = document.createElement("div");
      block.style.height = "200px";
      el.querySelector(".thinking-content-container").append(block);
    });
    await page.waitForTimeout(200);
    assert.ok(Math.abs(await body.evaluate(el => el.scrollTop) - readingTop) <= 2,
      "late layout growth must not override an inner reading gesture");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a tall live thinking card stays at the newest reasoning when the conversation pane resizes", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node", undefined, "reduce");
  try {
    const scroller = page.locator(".initial-query-scroll");
    await page.getByText("Virtualized message 79", { exact: true }).waitFor();
    await page.waitForTimeout(300);
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0,
        delta: Array.from({ length: 40 }, (_, index) => `LIVE_REASONING_${index}\n\n`).join("") } },
    ]));
    const card = page.locator(".thinking-card");
    await card.locator(".thinking-card-body").waitFor();
    await page.waitForTimeout(200);
    assert.ok(await scroller.evaluate(scroll => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight) <= 2,
      "the live reasoning starts at the bottom");
    // A shorter conversation pane reflows the card without appending more
    // reasoning. A follower must move to the new bottom, not stay anchored on
    // the card header that happened to be at the old viewport top.
    await page.locator(".workbench").evaluate(element => { element.parentElement.style.height = "540px"; });
    await page.waitForTimeout(300);
    const state = await scroller.evaluate(scroll => {
      const card = scroll.querySelector(".thinking-card");
      const body = card.querySelector(".thinking-card-body");
      const working = scroll.querySelector(".workspace-details .working-indicator");
      const composer = card.closest(".initial-query-view").querySelector(".pane-bottom-chat");
      const cardBounds = card.getBoundingClientRect();
      const scrollBounds = scroll.getBoundingClientRect();
      const workingBounds = working?.getBoundingClientRect();
      const composerBounds = composer?.getBoundingClientRect();
      return { bottomGap: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight,
        bodyGap: body ? body.scrollHeight - body.scrollTop - body.clientHeight : null,
        cardTop: cardBounds.top - scrollBounds.top, cardHeight: cardBounds.height, clientHeight: scroll.clientHeight,
        workingVisible: !!workingBounds && workingBounds.top >= scrollBounds.top && workingBounds.bottom <= scrollBounds.bottom,
        workingAboveComposer: !!workingBounds && (!composerBounds || workingBounds.bottom <= composerBounds.top) };
    });
    assert.ok(state.bottomGap <= 2, `the resize must keep the newest reasoning visible: ${JSON.stringify(state)}`);
    assert.ok(state.bodyGap <= 2, `the card body must follow its own latest line: ${JSON.stringify(state)}`);
    assert.ok(state.cardTop < 0,
      `the newest reasoning, not the card header, must be the focus after the resize: ${JSON.stringify(state)}`);
    assert.equal(state.workingVisible, true,
      `the conversation's working footer must stay in view: ${JSON.stringify(state)}`);
    assert.equal(state.workingAboveComposer, true,
      `the working footer must stay above the composer: ${JSON.stringify(state)}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const height of [24, 130]) {
  test(`measuring ${height}px older virtualized rows does not resist an upward wheel gesture`, { timeout: 30_000 }, async () => {
    const { context, page, errors } = await fixture(`virtualScroll&height=${height}`);
    try {
      const scroller = page.locator("[data-virtual-scroll]");
      await scroller.evaluate(element => { element.scrollTop = element.scrollHeight; });
      await page.waitForTimeout(300);
      // Leave room below the reader so replacing estimates cannot clamp the
      // scroller at its maximum independently of the wheel gesture.
      await scroller.evaluate(element => { element.scrollTop -= 1000; });
      await page.waitForTimeout(300);
      await scroller.hover({ position: { x: 5, y: 150 } });
      for (let i = 0; i < 12; i++) {
        const before = await scroller.evaluate(element => {
          const bounds = element.getBoundingClientRect();
          const row = [...element.querySelectorAll("[data-transcript-id]")].find(row => row.getBoundingClientRect().top >= bounds.top);
          return { id: row.dataset.transcriptId, top: row.getBoundingClientRect().top, scroll: element.scrollTop };
        });
        await page.mouse.wheel(0, -80);
        await page.waitForTimeout(220);
        const after = await scroller.locator(`[data-transcript-id="${before.id}"]`).evaluate(row => ({
          top: row.getBoundingClientRect().top, scroll: row.closest("[data-virtual-scroll]").scrollTop }));
        assert.ok(Math.abs(after.top - before.top - 80) <= 3,
          `new row measurements resisted wheel ${i}: ${JSON.stringify({ before, after })}`);
      }
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("scrolling inside a live thinking card leaves the conversation following its own bottom", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool", undefined, "reduce");
  try {
    const scroller = page.locator(".initial-query-scroll");
    await page.getByText("Virtualized message 79", { exact: true }).waitFor();
    await page.waitForTimeout(300);
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0,
        delta: Array.from({ length: 60 }, (_, index) => `INNER_SCROLL_REASONING_${index}\n\n`).join("") } },
    ]));
    const body = page.locator(".thinking-card-body");
    await body.waitFor();
    await page.waitForTimeout(200);
    const innerBefore = await body.evaluate(element => ({ top: element.scrollTop,
      max: element.scrollHeight - element.clientHeight }));
    assert.ok(innerBefore.max > 200, `the reasoning body must have its own scroll range: ${JSON.stringify(innerBefore)}`);
    await body.hover();
    // A small wheel step leaves the reader close to the bottom, but it must
    // still pause following before more reasoning appears.
    await page.mouse.wheel(0, -20);
    await page.waitForTimeout(250);
    const innerAfter = await body.evaluate(element => element.scrollTop);
    assert.ok(innerAfter < innerBefore.top - 10, `the wheel must move only the inner reasoning viewport: ${innerAfter}`);
    assert.ok(await scroller.evaluate(scroll => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight) <= 2,
      "an inner scroll must not turn off the conversation's bottom follow state");
    const appendReasoning = async (line) => {
      await page.evaluate(line => window.audit.appendToolEvents([{
        type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0,
          delta: `\n\n${line}\n\n` },
      }]), line);
      await body.getByText(line, { exact: true }).waitFor({ state: "attached" });
    };
    await appendReasoning("More reasoning while reading");
    assert.ok(Math.abs(await body.evaluate(el => el.scrollTop) - innerAfter) <= 2,
      "streaming must not force an inner reader back to the latest line after a small wheel step");

    const innerGap = () => body.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
    await page.mouse.wheel(0, Math.ceil(await innerGap()) + 2);
    await page.waitForFunction(() => {
      const el = document.querySelector(".thinking-card-body");
      return el.scrollHeight - el.scrollTop - el.clientHeight <= 1;
    });
    await appendReasoning("More reasoning after returning to bottom");
    assert.ok(await innerGap() <= 2, "returning to the bottom resumes following inside the card");
    await page.evaluate(() => window.audit.appendToolEvents([{
      type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "AFTER_INNER_CARD_SCROLL" }] },
    }]));
    await page.getByText("AFTER_INNER_CARD_SCROLL", { exact: true }).waitFor();
    await page.waitForTimeout(250);
    const state = await scroller.evaluate(scroll => {
      const marker = [...scroll.querySelectorAll("*")].find(element => element.textContent === "AFTER_INNER_CARD_SCROLL");
      const bounds = marker?.getBoundingClientRect(), view = scroll.getBoundingClientRect();
      return { bottomGap: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight,
        markerVisible: !!bounds && bounds.bottom > view.top && bounds.top < view.bottom };
    });
    assert.ok(state.bottomGap <= 2, `outer output must keep following after an inner scroll: ${JSON.stringify(state)}`);
    assert.equal(state.markerVisible, true, `the new bottom row must be visible: ${JSON.stringify(state)}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("streamed reasoning cannot override an inner reading gesture before its scroll event", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool", undefined, "reduce");
  try {
    await page.getByText("Virtualized message 79", { exact: true }).waitFor();
    await page.waitForTimeout(300);
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0,
        delta: Array.from({ length: 60 }, (_, index) => `GESTURE_REASONING_${index}\n\n`).join("") } },
    ]));
    const body = page.locator(".thinking-card-body");
    await body.waitFor();
    await page.waitForTimeout(200);
    assert.ok(await body.evaluate(element => element.scrollHeight - element.clientHeight > 200));
    await body.evaluate(element => {
      // The next streamed line can commit before the browser dispatches this
      // gesture's scroll event. The intent must still lock the inner viewport.
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -160, bubbles: true }));
      element.scrollTop = Math.max(0, element.scrollTop - 160);
      window.audit.appendToolEvents([{
        type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0,
          delta: "GESTURE_MORE_REASONING " + "detail ".repeat(80) },
      }]);
    });
    await page.waitForTimeout(250);
    const gap = await body.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight);
    assert.ok(gap > 100, `the reading gesture must not be snapped to the latest line: ${gap}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("scrolling over a short reasoning card does not leave its future content unfollowed", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node", undefined, "reduce");
  try {
    await page.getByText("Virtualized message 79", { exact: true }).waitFor();
    await page.waitForTimeout(300);
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "SHORT_REASONING" } },
    ]));
    const body = page.locator(".thinking-card-body");
    await body.waitFor();
    await page.waitForTimeout(150);
    assert.ok(await body.evaluate(element => element.scrollHeight <= element.clientHeight + 1),
      "the initial card is too short to scroll internally");
    await body.hover();
    await page.mouse.wheel(0, -160);
    await page.waitForTimeout(200);
    // The wheel moved the conversation, not the short card. It must not lock
    // the card's own follow once more reasoning makes the body scrollable.
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0,
        delta: Array.from({ length: 60 }, (_, index) => `LATER_REASONING_${index}\n\n`).join("") } },
    ]));
    await page.waitForTimeout(300);
    const gap = await body.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight);
    assert.ok(gap <= 2, `the card must resume following its own newest reasoning: ${gap}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("fast streaming reasoning preserves upper DOM nodes and stays pinned without height oscillation", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("thinking", undefined, "no-preference");
  try {
    const initial = Array.from({ length: 16 }, (_, i) =>
      `Initial reasoning step ${i}: analyzing repository structure and verifying constraints.`
    ).join("\n\n") + "\n\n";
    await page.evaluate(content => {
      window.audit.append({ type: "message_start", message: { role: "assistant", content: [] } });
      window.audit.append({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0, content } });
    }, initial);
    const body = page.locator('[data-thinking-view="live"] .thinking-card-body');
    await body.waitFor();
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-thinking-view="live"] .thinking-card-body');
      return el && el.scrollHeight > el.clientHeight + 20;
    });
    await page.evaluate(() => {
      const el = document.querySelector('[data-thinking-view="live"] .thinking-card-body');
      const md = el.querySelector(".markdown-content");
      window.firstParagraph = md.querySelector("p");
      window.streamCheck = { unpinned: 0, maxGap: 0, shrinks: 0, h2Seen: false, cursorWidth: 0 };
      let prevHeight = el.scrollHeight;
      const sample = () => {
        const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (gap > 1.5) {
          window.streamCheck.unpinned += 1;
          window.streamCheck.maxGap = Math.max(window.streamCheck.maxGap, gap);
        }
        if (el.scrollHeight < prevHeight - 1) window.streamCheck.shrinks += 1;
        if (md.querySelector("h2")) window.streamCheck.h2Seen = true;
        const cursor = md.querySelector(".thinking-streaming-cursor");
        if (cursor) window.streamCheck.cursorWidth = Math.max(window.streamCheck.cursorWidth, cursor.getBoundingClientRect().width);
        prevHeight = el.scrollHeight;
        if (!window.stopStreamCheck) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    const stream = [
      "Checking the files:\n- First item with `inline_code`\n- Second item\n\n",
      "Code check:\n```ts\nconst a = 1;\n```\n\n",
      "Next paragraph:\n- Another list item\n",
    ].join("");
    await page.evaluate(delta => {
      window.audit.append({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta } });
    }, stream);
    await body.getByText("Another list item").waitFor();
    await page.waitForTimeout(200);
    const result = await page.evaluate(() => {
      window.stopStreamCheck = true;
      const md = document.querySelector('[data-thinking-view="live"] .thinking-card-body .markdown-content');
      return { firstParagraphPreserved: md.querySelector("p") === window.firstParagraph, ...window.streamCheck };
    });
    assert.equal(result.firstParagraphPreserved, true, "settled upper paragraphs must stay mounted across streaming frames");
    assert.equal(result.unpinned, 0, `fast streaming must stay pinned before paint: ${JSON.stringify(result)}`);
    assert.equal(result.shrinks, 0, `fast streaming must not oscillate card height: ${JSON.stringify(result)}`);
    assert.equal(result.h2Seen, false, "streaming `paragraph\\n- list` must not flash a transient h2 heading");
    assert.equal(result.cursorWidth, 0, "streaming cursor must not consume inline layout width");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const view of ["node", "planner", "serial"]) {
  test(`${view}: the reply waits for visible reasoning, then reveals the buffered text in batches`, { timeout: 20_000 }, async () => {
    const planner = view === "planner";
    const { context, page, errors } = await fixture(planner ? "plannerRoute&longThinking=1" : `latestScroll&layout=live-empty&view=${view}`, undefined, "no-preference");
    try {
      const seed = { id: "ordered-thought", role: "assistant", type: "thinking", content: "Start. ", status: "running" };
      await page.evaluate(({ planner, seed }) => {
        if (planner) window.audit.setPlannerRows([seed]);
        else window.audit.appendToolEvents([
          { type: "message_start", message: { role: "assistant", content: [] } },
          { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0, content: seed.content } },
        ]);
      }, { planner, seed });
      const card = page.locator(".thinking-card");
      await card.locator(".thinking-markdown").getByText("Start.").waitFor();
      const answer = "正文开始，" + "这段内容应当在思考结束后分批出现。".repeat(4) + "正文结束。";
      await page.evaluate(({ planner, seed, answer, view }) => {
        const delta = "检查上下文，确认当前的处理方式。\n\n".repeat(30) + "思考结束。";
        const thought = seed.content + delta;
        const observer = new MutationObserver(() => {
          const card = document.querySelector(".thinking-card");
          const reply = document.querySelector(".chat-message-assistant");
          if (!reply) return;
          if (!card.classList.contains("settled") || !card.textContent.includes("思考结束。")) window.audit.overlap = true;
          const text = reply.querySelector(".markdown-content")?.textContent.trim();
          if (text) {
            window.audit.overlap ||= [...CSS.highlights].some(([name, ranges]) => name.startsWith("pi-stream-") &&
              [...ranges].some(range => card.contains(range.startContainer)));
            window.audit.firstBatch = text;
            observer.disconnect();
          }
        });
        observer.observe(document.querySelector(".initial-query-scroll"), { childList: true, characterData: true, subtree: true });
        if (planner) window.audit.setPlannerRows([{ ...seed, status: "success", content: thought },
          { id: "ordered-answer", role: "assistant", type: "text", status: "success", content: answer }]);
        else window.audit.appendToolEvents([
          { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta } },
          { type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0 } },
          { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: answer.slice(0, 5) } },
          ...(view === "serial" ? [] : [{ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: thought }, { type: "text", text: answer }] } }]),
        ]);
      }, { planner, seed, answer, view });
      await card.getByText(/检查上下文/).first().waitFor({ state: "attached" });
      if (view === "serial") await page.evaluate(delta => window.audit.appendToolEvents([
        { type: "message_update", assistantMessageEvent: { type: "text_delta", delta } },
      ]), answer.slice(5));
      assert.equal(await page.locator(".chat-message-assistant").count(), 0, "no reply or copy actions during the drain");
      await page.locator(".chat-message-assistant").getByText(answer, { exact: true }).waitFor();
      const { overlap, firstBatch } = await page.evaluate(() => ({ overlap: window.audit.overlap, firstBatch: window.audit.firstBatch }));
      assert.ok(!overlap, "the first reply commit must follow the final reasoning commit");
      assert.ok(firstBatch.length > 1 && firstBatch.length < answer.length && answer.startsWith(firstBatch));
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("folding a draining reasoning card releases the reply and reopening never replays it", async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-empty&view=node", undefined, "no-preference");
  try {
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "<think>Start. " } },
    ]));
    const card = page.locator(".thinking-card");
    await card.getByText("Start.").waitFor();
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "分析。".repeat(500) + "结尾。</think>已回答。" } },
    ]));
    await card.getByText(/分析/).waitFor();
    assert.equal(await page.locator(".chat-message-assistant").count(), 0);
    await card.locator(".thinking-card-header").evaluate(el => el.click());
    await page.getByText("已回答。", { exact: true }).waitFor({ timeout: 500 });
    await card.locator(".thinking-card-header").evaluate(el => el.click());
    await card.getByText(/结尾。/).waitFor();
    assert.ok(await page.getByText("已回答。", { exact: true }).isVisible());
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("expanded thinking card keeps its streaming glow until smooth typing finishes draining", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("thinking", undefined, "no-preference");
  try {
    const longReasoning = "Step-by-step analysis: " + "checking invariants carefully. ".repeat(45) + "FINAL_COT_MARKER";
    await page.evaluate(() => {
      window.audit.append({ type: "message_start", message: { role: "assistant", content: [] } });
      window.audit.append({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0, content: "Starting..." } });
    });
    const card = page.locator('[data-thinking-view="live"] .thinking-card').first();
    const body = card.locator(".thinking-card-body");
    await body.waitFor();
    await page.evaluate(content => {
      window.audit.append({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: content } });
      window.audit.append({ type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "Starting..." + content } });
      window.audit.append({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "Starting..." + content }] } });
    }, longReasoning);
    // Immediately after thinking_end/message_end, smooth typing is still draining
    // the long reasoning text; the expanded card must retain its glow/streaming state.
    const duringDrain = await card.evaluate(el => ({
      className: el.className,
      hasPulse: Boolean(el.querySelector(".thinking-icon-box.pulse")),
      hasStatus: Boolean(el.querySelector(".thinking-status.streaming")),
      hasCursor: Boolean(el.querySelector(".thinking-streaming-cursor")),
      hasFinal: (el.querySelector(".thinking-card-body")?.textContent ?? "").includes("FINAL_COT_MARKER"),
    }));
    assert.equal(duringDrain.hasFinal, false, "test expects typewriter drain to still be in progress");
    assert.match(duringDrain.className, /\bstreaming\b/, "expanded CoT card must keep streaming glow while typing");
    assert.equal(duringDrain.hasPulse, true, "expanded CoT icon glow must stay active while typing");
    assert.equal(duringDrain.hasStatus, true, "expanded CoT status pill must stay active while typing");
    assert.equal(duringDrain.hasCursor, true, "expanded CoT typing cursor must stay visible while typing");

    // Once the remaining characters finish typing, the card settles cleanly.
    await body.getByText("FINAL_COT_MARKER").waitFor({ timeout: 5000 });
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-thinking-view="live"] .thinking-card');
      return el && el.classList.contains("settled") && !el.classList.contains("streaming");
    }, { timeout: 3000 });
    const afterDrain = await card.evaluate(el => ({
      hasPulse: Boolean(el.querySelector(".thinking-icon-box.pulse")),
      hasCursor: Boolean(el.querySelector(".thinking-streaming-cursor")),
    }));
    assert.equal(afterDrain.hasPulse, false, "icon glow should settle once typing finishes");
    assert.equal(afterDrain.hasCursor, false, "typing cursor should clear once typing finishes");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const reducedMotion of ["no-preference"]) {
  test(`resolving a route keeps a Planner reader where they scrolled to (${reducedMotion})`, { timeout: 30_000 }, async () => {
    const { context, page, errors } = await fixture("plannerRoute", undefined, reducedMotion);
    try {
      await page.locator(".conversation-ready").waitFor();
      await page.waitForTimeout(300);
      const scroller = page.locator(".initial-query-scroll");
      const snapshot = () => scroller.evaluate(element => {
        const bounds = element.getBoundingClientRect();
        const rows = [...element.querySelectorAll("[data-transcript-id]")];
        return { top: element.scrollTop, gap: element.scrollHeight - element.scrollTop - element.clientHeight,
          following: element.dataset.transcriptFollowing ?? null,
          topRow: rows.find(row => row.getBoundingClientRect().bottom > bounds.top)?.dataset.transcriptId ?? null,
          opacity: getComputedStyle(element.querySelector(".chat-messages-stream")).opacity };
      });
      await scroller.hover();
      for (let step = 0; step < 4; step++) await page.mouse.wheel(0, -200);
      await page.waitForTimeout(150);
      const before = await snapshot();
      assert.ok(before.gap > 300, `the reader scrolled up into history: ${JSON.stringify(before)}`);
      assert.equal(before.following, null, "an upward gesture stops following the newest row");
      await page.evaluate(() => window.audit.setRoute("graph"));
      await page.waitForTimeout(250);
      const after = await snapshot();
      assert.equal(after.following, null, `the resolved route re-enabled following: ${JSON.stringify(after)}`);
      assert.ok(Math.abs(after.top - before.top) <= 3, `the resolved route moved the reader: ${JSON.stringify({ before, after })}`);
      assert.ok(after.gap > 300, `the resolved route left the newest row in view: ${JSON.stringify(after)}`);
      assert.equal(after.topRow, before.topRow, `the resolved route swapped the visible row: ${JSON.stringify({ before, after })}`);
      assert.equal(after.opacity, "1", "resolving the route must not blank the conversation");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("focusing an older reasoning card keeps keyboard navigation in place during live output", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node");
  try {
    await page.getByText("Virtualized message 79", { exact: true }).waitFor();
    await page.waitForTimeout(300);
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Read this reasoning" } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0 } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta",
        delta: Array.from({ length: 40 }, (_, index) => `FOCUS_ANSWER_${index} ${"detail ".repeat(20)}\n\n`).join("") } },
    ]));
    await page.getByText(/FOCUS_ANSWER_39/).waitFor();
    const scroller = page.locator(".initial-query-scroll");
    const header = page.locator(".thinking-card-header");
    await page.waitForTimeout(300);
    await header.evaluate(el => el.focus({ preventScroll: true }));
    const focusStyle = await header.evaluate(el => {
      const style = getComputedStyle(el);
      return { outlineStyle: style.outlineStyle, outlineOffset: style.outlineOffset };
    });
    assert.deepEqual(focusStyle, { outlineStyle: "solid", outlineOffset: "-2px" },
      "collapsed card focus outlines must stay inside the clipped card");
    await page.waitForTimeout(80);
    await page.evaluate(() => window.audit.appendToolEvents([{
      type: "message_update", assistantMessageEvent: { type: "text_delta", delta: " FOCUS_WITHOUT_SCROLL" },
    }]));
    await page.getByText(/FOCUS_WITHOUT_SCROLL/).waitFor({ state: "attached" });
    await page.waitForTimeout(100);
    assert.ok(await scroller.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight) <= 2,
      "focusing without moving the viewport must not disable following");
    await header.evaluate(el => el.blur());
    await header.focus();
    await page.waitForTimeout(150);
    const before = await scroller.evaluate(el => ({ top: el.scrollTop, gap: el.scrollHeight - el.scrollTop - el.clientHeight }));
    assert.ok(before.gap > 500, `focusing the older header scrolls away from the bottom: ${JSON.stringify(before)}`);
    await page.evaluate(() => window.audit.appendToolEvents([{
      type: "message_update", assistantMessageEvent: { type: "text_delta", delta: " NEW_AFTER_FOCUS" },
    }]));
    await page.getByText(/NEW_AFTER_FOCUS/).waitFor({ state: "attached" });
    await page.waitForTimeout(250);
    const after = await scroller.evaluate(el => ({ top: el.scrollTop, gap: el.scrollHeight - el.scrollTop - el.clientHeight }));
    assert.ok(Math.abs(after.top - before.top) <= 3 && after.gap > 500,
      `live output must not pull a focused history control away: ${JSON.stringify({ before, after })}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a layout clamp inside the thinking card resumes its newest reasoning", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node", undefined, "no-preference");
  try {
    await page.getByText("Virtualized message 79", { exact: true }).waitFor();
    await page.waitForTimeout(300);
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0,
        delta: Array.from({ length: 200 }, (_, index) => `CLAMP_REASON_${index} ${"detail ".repeat(6)}\n\n`).join("") } },
    ]));
    const body = page.locator(".thinking-card-body");
    await body.waitFor();
    await page.waitForTimeout(400);
    assert.ok(await body.evaluate(el => el.scrollTop > 1000), "the reasoning body starts at its newest line");
    // A remount or reflow can move scrollTop to the top without any gesture.
    await body.evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event("scroll")); });
    await page.waitForTimeout(120);
    const resumed = await body.evaluate(el => ({ top: el.scrollTop, max: el.scrollHeight - el.clientHeight }));
    assert.ok(resumed.top >= resumed.max - 2, `a non-gesture clamp must not park the reasoning at its top: ${JSON.stringify(resumed)}`);
    await page.evaluate(() => window.audit.appendToolEvents([{
      type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0,
        delta: "CLAMP_MORE " + "reason ".repeat(200) + "\n\n" },
    }]));
    await page.waitForTimeout(300);
    const after = await body.evaluate(el => ({ top: el.scrollTop, max: el.scrollHeight - el.clientHeight }));
    assert.ok(after.top >= after.max - 2, `later reasoning must keep following its newest line: ${JSON.stringify(after)}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a layout clamp of a live card keeps the conversation on the newest reasoning", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node", undefined, "no-preference");
  try {
    await page.getByText("Virtualized message 79", { exact: true }).waitFor();
    await page.waitForTimeout(300);
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0,
        delta: Array.from({ length: 200 }, (_, index) => `OUTER_CLAMP_${index} ${"detail ".repeat(6)}\n\n`).join("") } },
    ]));
    await page.locator(".thinking-card-body").waitFor();
    await page.waitForTimeout(400);
    const scroller = page.locator(".initial-query-scroll");
    const state = () => scroller.evaluate(el => {
      const card = el.querySelector(".thinking-card");
      return { gap: el.scrollHeight - el.scrollTop - el.clientHeight, following: el.dataset.transcriptFollowing ?? null,
        cardTop: Math.round(card.getBoundingClientRect().top), viewTop: Math.round(el.getBoundingClientRect().top) };
    });
    assert.ok((await state()).gap <= 2, "the conversation starts at the newest reasoning line");
    // Rows above the viewport reflowing shrink scrollHeight and clamp scrollTop
    // upwards without a reader gesture.
    await scroller.evaluate(el => { el.scrollTop -= 420; el.dispatchEvent(new Event("scroll")); });
    await page.waitForTimeout(150);
    const restored = await state();
    assert.ok(restored.gap <= 2 && restored.following === "true",
      `a layout clamp must restore bottom-following instead of parking on a card title: ${JSON.stringify(restored)}`);
    await page.evaluate(() => window.audit.appendToolEvents([{
      type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0,
        delta: "OUTER_CLAMP_MORE " + "reason ".repeat(120) + "\n\n" },
    }]));
    await page.waitForTimeout(300);
    const after = await scroller.evaluate(el => {
      const body = el.querySelector(".thinking-card-body"), composer = el.closest(".initial-query-view").querySelector(".pane-bottom-chat");
      return { gap: el.scrollHeight - el.scrollTop - el.clientHeight, following: el.dataset.transcriptFollowing ?? null,
        bodyGap: body.scrollHeight - body.scrollTop - body.clientHeight,
        bodyBottom: body.getBoundingClientRect().bottom, visibleBottom: Math.min(el.getBoundingClientRect().bottom, composer.getBoundingClientRect().top) };
    });
    assert.ok(after.gap <= 2 && after.following === "true" && after.bodyGap <= 2 && after.bodyBottom <= after.visibleBottom,
      `reasoning output must keep following after the clamp: ${JSON.stringify(after)}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("thinking cards keep empty blocks with an explanation and backfill text in place in live and replay views", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("thinking", undefined, "reduce", true);
  const append = event => page.evaluate(event => window.audit.append(event), event);
  const update = (type, contentIndex, extra = {}) => append({
    type: "message_update", assistantMessageEvent: { type, contentIndex, ...extra },
  });
  const views = [page.locator('[data-thinking-view="live"]'), page.locator('[data-thinking-view="history"]')];
  try {
    await append({ type: "message_start", message: { role: "assistant", content: [] } });
    await update("thinking_start", 0);
    for (const view of views) await view.locator(".thinking-shimmer").waitFor();
    const ids = await Promise.all(views.map(view => view.locator("[data-transcript-id]").first().getAttribute("data-transcript-id")));
    await update("thinking_end", 0, { content: "" });
    for (const [index, view] of views.entries()) {
      const card = view.locator(".thinking-card").first();
      await card.waitFor();
      assert.match(await card.getAttribute("class"), /settled/);
      assert.equal(await view.locator(".thinking-shimmer, .thinking-empty").count(), 0);
      // The empty block keeps its card and explains the missing text when opened.
      if (!(await card.locator(".thinking-card-body").count()))
        await card.locator(".thinking-card-header").click();
      await card.locator(".thinking-card-body", { hasText: "This reasoning produced no visible content." }).waitFor();
      if (index === 1) await card.locator(".thinking-card-header").click();
    }
    await update("thinking_start", 1);
    for (const view of views) {
      await view.locator(".thinking-shimmer").waitFor();
      assert.equal(await view.locator(".thinking-empty").count(), 0);
    }
    await update("thinking_end", 1, { content: "End-only summary 中文🚀" });
    await update("thinking_start", 2);
    await update("thinking_delta", 2, { delta: "Normalized " });
    await update("thinking_end", 2, { content: "Normalized final summary" });
    await append({ type: "message_end", message: { role: "assistant", content: [
      { type: "thinking", thinking: "Backfilled first summary" },
      { type: "thinking", thinking: "End-only summary 中文🚀" },
      { type: "thinking", thinking: "Normalized final summary" },
    ] } });
    for (let i = 0; i < views.length; i++) {
      const view = views[i];
      assert.equal(await view.locator(".thinking-card").count(), 3);
      assert.equal(await view.locator(".thinking-card.settled").count(), 3);
      assert.equal(await view.locator(".thinking-shimmer, .thinking-empty").count(), 0);
      assert.equal(await view.locator("[data-transcript-id]").first().getAttribute("data-transcript-id"), ids[i]);
      for (const [index, text] of ["Backfilled first summary", "End-only summary 中文🚀", "Normalized final summary"].entries()) {
        const card = view.locator(".thinking-card").nth(index);
        if (!(await card.locator(".thinking-card-body").count()))
          await card.locator(".thinking-card-header").click();
        await card.locator(".thinking-card-body", { hasText: text }).waitFor();
      }
    }
    await append({ type: "message_start", message: { role: "assistant", content: [] } });
    await update("thinking_start", 0);
    await update("thinking_end", 0, { content: "End-only summary 中文🚀" });
    for (const view of views) {
      const card = view.locator(".thinking-card").nth(3);
      await card.waitFor();
      assert.equal(await view.locator(".thinking-shimmer").count(), 0);
      if (!(await card.locator(".thinking-card-body").count()))
        await card.locator(".thinking-card-header").click();
      await card.locator(".thinking-card-body", { hasText: "End-only summary 中文🚀" }).waitFor();
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("completed thinking stays visible and copyable through empty or replacement summaries", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("thinking", undefined, "reduce", true);
  const append = event => page.evaluate(event => window.audit.append(event), event);
  const update = (type, extra = {}) => append({
    type: "message_update", assistantMessageEvent: { type, contentIndex: 0, ...extra },
  });
  const views = [page.locator('[data-thinking-view="live"]'), page.locator('[data-thinking-view="history"]')];
  const turns = [
    { seed: "", delta: "Streamed thinking 中文🚀: keep the first step and the detailed second step.", ending: "", final: "" },
    { seed: "Start snapshot 中文🚀: ", delta: "retain this text together with the remaining delta.", ending: "Brief final", final: "Different final summary" },
  ];
  try {
    await page.evaluate(() => {
      window.audit.copied = [];
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        writeText: async text => { window.audit.copied.push(text); },
      } });
    });
    for (const [turn, data] of turns.entries()) {
      const captured = data.seed + data.delta;
      await append({ type: "message_start", message: { role: "assistant", content: [] } });
      await update("thinking_start", data.seed ? { content: { type: "thinking", thinking: data.seed } } : {});
      await update("thinking_delta", { delta: data.delta });
      const ids = [];
      for (const view of views) {
        const card = view.locator(".thinking-card").nth(turn);
        await card.locator(".thinking-card-body", { hasText: captured }).waitFor();
        ids.push(await card.locator("xpath=ancestor::*[@data-transcript-id][1]").getAttribute("data-transcript-id"));
        await card.locator(".thinking-card-header").click();
      }
      await update("thinking_end", { content: data.ending });
      await append({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: data.final }] } });
      for (const [i, view] of views.entries()) {
        // message_end settles the card on the next render commit; do not read
        // its class immediately after the header already exists. Later cards
        // stay expanded from the copy check below, so index the card itself.
        const viewName = i === 0 ? "live" : "history";
        await page.waitForFunction(({ viewName, turn }) => {
          const card = document.querySelectorAll(`[data-thinking-view="${viewName}"] .thinking-card`)[turn];
          return card?.classList.contains("settled") && card.classList.contains("collapsed");
        }, { viewName, turn });
        const card = view.locator(".thinking-card").nth(turn);
        await card.locator(".thinking-card-header").waitFor();
        assert.match(await card.getAttribute("class"), /settled collapsed/);
        assert.equal(await card.locator("xpath=ancestor::*[@data-transcript-id][1]").getAttribute("data-transcript-id"), ids[i]);
        await card.locator(".thinking-card-header").click();
        await card.locator(".thinking-card-body", { hasText: captured }).waitFor();
        assert.equal(await view.locator(".thinking-empty, .thinking-shimmer").count(), 0);
        await card.locator(".thinking-copy-btn").click();
        assert.equal(await page.evaluate(() => window.audit.copied.at(-1)), captured);
      }
    }
    await append({ type: "message_start", message: { role: "assistant", content: [] } });
    await update("thinking_start");
    await update("thinking_end", { content: "" });
    for (const view of views) {
      await view.locator(".thinking-shimmer").waitFor({ state: "detached" });
      const empty = view.locator(".thinking-card").nth(2);
      await empty.waitFor();
      assert.match(await empty.getAttribute("class"), /settled/);
      assert.equal(await view.locator(".thinking-empty").count(), 0);
      assert.equal(await view.locator(".thinking-card").count(), 3);
      if (!(await empty.locator(".thinking-card-body").count()))
        await empty.locator(".thinking-card-header").click();
      await empty.locator(".thinking-card-body", { hasText: "This reasoning produced no visible content." }).waitFor();
      for (const data of turns) assert.ok((await view.innerText()).includes(data.seed + data.delta));
    }
    assert.equal(await views[1].locator("[data-transcript-id]").count(), 3, "empty history blocks keep their row");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("thinking stays folded while watching when disabled, until a click opens it", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("thinking", undefined, "reduce", false);
  const append = event => page.evaluate(event => window.audit.append(event), event);
  const views = [page.locator('[data-thinking-view="live"]'), page.locator('[data-thinking-view="history"]')];
  try {
    await append({ type: "message_start", message: { role: "assistant", content: [] } });
    await append({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
    await append({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "FOLDED_AUTO_COT" } });
    for (const view of views) {
      const card = view.locator(".thinking-card").first();
      await card.waitFor();
      assert.match(await card.getAttribute("class"), /streaming collapsed/);
      assert.equal(await view.locator(".thinking-card-body").count(), 0,
        "a folded COT must not render its Markdown body");
      await card.locator(".thinking-card-header").click();
      await view.locator(".thinking-card-body", { hasText: "FOLDED_AUTO_COT" }).waitFor();
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

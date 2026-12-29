import assert from "node:assert/strict";
import test from "node:test";
import { registerFrontendAudit } from "./fixtures/frontend-audit-ui.mjs";

const { fixture } = registerFrontendAudit(import.meta.url);

test("consecutive user bubbles share the toolbar gap without starting a new turn", async () => {
  const { context, page, errors } = await fixture("filteredTranscript");
  try {
    const rows = page.locator(".chat-message-row.user");
    await rows.nth(2).waitFor();
    await rows.first().locator(".chat-bubble-user").hover();
    const metrics = await rows.evaluateAll(elements => elements.map(row => ({
      top: row.querySelector(".chat-bubble-user").getBoundingClientRect().top,
      toolsBottom: row.querySelector(".chat-bubble-tools").getBoundingClientRect().bottom,
      margin: getComputedStyle(row).marginTop,
    })));
    assert.equal(metrics[0].margin, "30px");
    for (let i = 1; i < metrics.length; i++) {
      assert.ok(Math.abs(metrics[i].top - metrics[i - 1].toolsBottom) <= 1, "the next bubble starts just below the toolbar");
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("changing an unrestricted transcript filter to an empty filter hides all user turns", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("filteredTranscript");
  try {
    await page.waitForFunction(() => document.querySelectorAll(".chat-message-row.user").length === 3);
    await page.evaluate(() => window.audit.setTranscriptFilters([]));
    await page.waitForFunction(() => document.querySelectorAll(".chat-message-row.user").length === 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("transcript filter identity distinguishes embedded separators from multiple messages", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("filteredTranscript");
  try {
    await page.waitForFunction(() => !!window.audit?.setTranscriptFilters);
    await page.evaluate(() => window.audit.setTranscriptFilters(["alpha", "beta"]));
    await page.waitForFunction(() => document.querySelectorAll(".chat-message-row.user").length === 2);
    await page.evaluate(() => window.audit.setTranscriptFilters(["alpha\u0000beta"]));
    await page.waitForFunction(() => document.querySelectorAll(".chat-message-row.user").length === 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("final-response JSON renders once without empty code bars or feedback tags after history prepends", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("transcriptOutput");
  try {
    const json = '{"next_state":{"offline_wire_contract_fixed":true,"paper_candidates":[]}}';
    const answer = `Published receipt and 中文交接.\n\nOffline repair verified. Stopped.\n\n\`\`\`json\n${json}\n\`\`\`\n\n<ACCEPT>`;
    const prefix = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: answer }] } }) + "\n"
      + JSON.stringify({ type: "agent_end", messages: [{ padding: "x".repeat(600_000) }] }) + "\n";
    const output = prefix + "\n── Final response ──\n" + answer + "\n";
    const assertReply = async () => {
      await page.waitForFunction(() => document.querySelector(".markdown-content pre code")?.textContent.includes("next_state"));
      assert.equal(await page.locator(".markdown-content pre").count(), 1, "no empty black bar or marker code block");
      assert.equal(await page.locator(".markdown-content pre code").textContent(), json + "\n");
      const text = await page.locator("[data-transcript-events]").innerText();
      assert.equal((text.match(/Published receipt/g) || []).length, 1, "no repeated fallback reply");
      assert.doesNotMatch(text, /ACCEPT|FEEDBACK|Final response/);
    };
    await page.evaluate(output => window.audit.setTranscriptOutput(output), output);
    await assertReply();
    const cut = prefix.length - 64_000;
    await page.evaluate(({ text, offset }) => window.audit.setTranscriptOutput(text, offset), {
      text: output.slice(cut), offset: new TextEncoder().encode(output.slice(0, cut)).length,
    });
    await page.waitForFunction(() => !document.querySelector('[data-transcript-id="text_planner-live_0_0"]'));
    await assertReply();
    await page.evaluate(prefix => window.audit.prependTranscriptOutput(prefix), output.slice(0, cut));
    await page.locator('[data-transcript-id="text_planner-live_0_0"]').waitFor();
    await assertReply();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("session clocks display whole seconds aligned with authoritative elapsed time", { timeout: 30_000 }, async () => {
  const base = new Date("2026-10-17T08:00:00Z");
  // Install the clock before mounting: the components initialize their clock
  // state during the first render, so installing it afterwards mixes real and
  // mocked dates until React's next effect.
  const { context, page, errors } = await fixture("timeTook", undefined, undefined, undefined, base);
  try {
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
    const values = () => page.locator("[data-execution-time], [data-planner-time]").allTextContents();
    await page.evaluate(() => window.audit.start(Date.now() - 800));
    assert.deepEqual(await values(), ["0s", "0s"]);
    await page.clock.runFor(199);
    assert.deepEqual(await values(), ["0s", "0s"]);
    await page.clock.runFor(1);
    assert.deepEqual(await values(), ["1s", "1s"], "refresh at the elapsed-second boundary, not a second after mounting");
    await page.clock.runFor(9000);
    assert.deepEqual(await values(), ["10s", "10s"]);
    await page.clock.runFor(1000);
    assert.deepEqual(await values(), ["11s", "11s"]);
    await page.evaluate(() => window.audit.finish());
    assert.deepEqual(await values(), ["3s", "3s"]);
    await page.clock.runFor(2000);
    assert.deepEqual(await values(), ["3s", "3s"], "settled durations must stay fixed");
    await page.evaluate(() => window.audit.start(Date.now() - 100, "next"));
    assert.deepEqual(await values(), ["0s", "0s"]);
    await page.clock.runFor(900);
    assert.deepEqual(await values(), ["1s", "1s"]);
    await page.evaluate(() => window.audit.start(Date.now() - 5800, "late"));
    assert.deepEqual(await values(), ["5s", "5s"], "late mounting must not reset the elapsed time");
    await page.clock.runFor(200);
    assert.deepEqual(await values(), ["6s", "6s"]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("polling graph metadata cannot overwrite an open editor draft", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("editor");
  try {
    const editor = page.getByRole("textbox", { name: "Graph JSON" });
    const initial = JSON.parse(await editor.inputValue());
    assert.deepEqual(initial.nodes, [{ id: "worker", task: "Keep name as ordinary task text" }]);
    assert.equal(Object.hasOwn(initial.nodes[0], "name"), false);
    await editor.fill('{"nodes":[{"id":"draft","task":"Unsaved draft"}],"edges":[]}');
    await page.evaluate(() => window.audit.updateGraph());
    assert.equal(await editor.inputValue(), '{"nodes":[{"id":"draft","task":"Unsaved draft"}],"edges":[]}');
    await page.getByRole("button", { name: "Close dialog" }).click();
    await page.locator(".modal").waitFor({ state: "detached" });
    await page.evaluate(() => window.audit.open());
    await page.waitForFunction(() => document.querySelector(".json-editor")?.value.includes("Polled graph"));
    assert.ok((await editor.inputValue()).includes("Polled graph"), "reopening starts a new draft session");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a click outside the Graph IR editor still reaches the backdrop and closes it", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("editor");
  try {
    await page.mouse.click(5, 5);
    await page.locator(".modal").waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("inline message edits deduplicate click/Enter and preserve a rejected draft", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("bubble");
  try {
    await page.getByRole("textbox", { name: "Edit message content" }).waitFor();
    await page.evaluate(() => {
      document.querySelector(".chat-bubble-action-btn.send").click();
      document.querySelector("textarea").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    assert.equal(await page.evaluate(() => window.audit.calls), 1);
    await page.getByText("Edited message", { exact: true }).waitFor();
    assert.equal(await page.locator("textarea").count(), 0);
    await page.evaluate(() => window.audit.resolve(false));
    await page.locator("textarea:enabled").waitFor();
    assert.equal(await page.locator("textarea").inputValue(), "Edited message");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("confirming an inline message edit keeps keyboard focus on the message", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("bubble");
  try {
    const editor = page.locator(".chat-bubble-edit-textarea");
    const card = page.locator(".chat-user-message-card-wrapper");
    const focusedInCard = () => card.evaluate(element => element.contains(document.activeElement));
    await editor.fill("Edited message");
    assert.equal(await editor.evaluate(element => element === document.activeElement), true);
    await page.locator(".chat-bubble-action-btn.send").click();
    assert.equal(await focusedInCard(), true, "the pending preview must not drop focus to the page body");
    await page.evaluate(() => window.audit.resolve(true));
    await page.waitForFunction(() => !document.querySelector(".chat-bubble-edit-textarea"));
    const edit = page.locator(".chat-message-edit-btn");
    assert.equal(await edit.evaluate(element => element === document.activeElement), true,
      "a finished edit returns focus to the message action");
    await edit.click();
    await editor.waitFor();
    await editor.fill("Rejected message");
    await editor.press("Enter");
    assert.equal(await focusedInCard(), true, "confirming with Enter previews without losing focus");
    await page.evaluate(() => window.audit.resolve(false));
    await page.waitForFunction(() => {
      const textarea = document.querySelector(".chat-bubble-edit-textarea");
      return textarea && !textarea.disabled;
    });
    assert.equal(await editor.evaluate(element => element === document.activeElement), true,
      "a rejected edit returns focus to the retained draft");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const [name, draft] of [["bubble", "你好"], ["bubbleWithImage", "更新说明\n" + "请检查自动换行。".repeat(8)]]) {
  test(`${name}: inline resend keeps the editor, submitted preview and accepted bubble aligned`, { timeout: 30_000 }, async () => {
    const { context, page, errors } = await fixture(name, undefined, "no-preference");
    try {
      const editor = page.locator(".chat-bubble-edit-textarea");
      await editor.fill(draft);
      await page.evaluate(async () => {
        await document.fonts.ready;
        const image = document.querySelector(".chat-user-img");
        if (image) await image.decode();
        window.audit.thumbnail = image;
      });
      const layout = () => page.evaluate(() => {
        const bounds = selector => document.querySelector(selector)?.getBoundingClientRect().toJSON();
        return [bounds(".chat-bubble-user"), bounds(".chat-user-image-thumb"), bounds(".chat-message-row.user"),
          window.audit.thumbnail === document.querySelector(".chat-user-img")];
      });
      const before = await layout();
      assert.equal(await editor.evaluate(el => el.scrollHeight === el.clientHeight), true);
      if (name === "bubble") await page.locator(".chat-bubble-action-btn.send").click();
      else await editor.press("Enter");
      await editor.waitFor({ state: "detached" });
      assert.deepEqual(await layout(), before);
      await page.evaluate(() => window.audit.resolve(true));
      const edit = page.locator(".chat-message-edit-btn");
      await edit.waitFor({ state: "attached" });
      assert.deepEqual(await layout(), before);

      // Another edit temporarily locks every sent message's edit action.
      await page.locator(".chat-bubble-user").hover();
      const tools = () => page.locator(".chat-bubble-tools time, .chat-message-copy-btn")
        .evaluateAll(items => items.map(item => item.getBoundingClientRect().left));
      const positions = await tools();
      await page.evaluate(() => window.audit.setDisabled(true));
      await edit.waitFor({ state: "hidden" });
      assert.deepEqual(await tools(), positions, "locking edits must not move the timestamp or copy button");
      await page.evaluate(() => window.audit.setDisabled(false));
      await edit.click();
      await editor.waitFor();
      assert.deepEqual(await layout(), before, "reopening the editor keeps the same mounted thumbnail");
      if (name === "bubbleWithImage") {
        await page.locator(".chat-user-image-remove-btn").click();
        assert.equal(await page.locator(".chat-user-img").count(), 0, "removing the last image must not restore the original");
      }
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("opening a partially visible sent message keeps its position and painted outline", async () => {
  const { context, page, errors } = await fixture("bubble", undefined, "no-preference");
  try {
    const bubble = page.locator(".chat-bubble-user");
    const editor = page.locator(".chat-bubble-edit-textarea");
    await editor.press("Enter");
    await editor.waitFor({ state: "detached" });
    await page.evaluate(() => window.audit.resolve(true));
    const edit = page.locator(".chat-message-edit-btn");
    await edit.waitFor({ state: "attached" });

    // Leave the action visible but clip the first line above the scrollport.
    await page.addStyleTag({ content: `
      #root { height: 250px; overflow: auto; padding: 0 !important; }
      #root::before, #root::after { content: ""; display: block; height: 500px; }
    ` });
    await page.locator("#root").evaluate(root => { root.scrollTop = 518; });
    const outline = () => bubble.evaluate(async el => {
      await Promise.all(el.getAnimations().map(animation => animation.finished));
      return {
        top: el.getBoundingClientRect().top,
        shadow: getComputedStyle(el).boxShadow.replace(/rgba?\([^)]+\)/g, "color"),
      };
    });
    const before = await outline();
    assert.ok(before.top < 0);
    await edit.hover();
    await edit.click();
    await editor.waitFor();
    assert.deepEqual(await outline(), before);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("unchanged inline edit can rewind by checkmark or Enter but an empty draft cannot", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("unchangedBubble");
  try {
    const cancel = page.getByRole("button", { name: "Cancel edit" });
    const confirm = page.getByRole("button", { name: "Rewind and retry" });
    const [bubble, left, right] = await Promise.all([page.locator(".chat-bubble-user"), cancel, confirm].map(el => el.boundingBox()));
    assert.ok(left.y >= bubble.y + bubble.height && left.y === right.y && left.x < right.x);
    assert.ok(right.x + right.width <= bubble.x + bubble.width);
    assert.equal(await confirm.locator(".lucide-check").count(), 1);
    assert.equal(await confirm.isEnabled(), true);
    await confirm.click();
    assert.deepEqual(await page.evaluate(() => window.audit.unchangedSends), ["Initial message"]);
    const editor = page.locator("textarea");
    await editor.press("Enter");
    assert.deepEqual(await page.evaluate(() => window.audit.unchangedSends), ["Initial message", "Initial message"]);
    await editor.fill("   ");
    assert.equal(await confirm.isDisabled(), true);
    await editor.press("Enter");
    assert.equal(await page.evaluate(() => window.audit.unchangedSends.length), 2);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const name of ["bubble", "nodeTask"]) {
  test(`${name} inline editor preserves the draft when Escape dismisses IME candidates`, { timeout: 30_000 }, async () => {
    const { context, page, errors } = await fixture(name);
    try {
      if (name === "nodeTask") await page.getByRole("button", { name: "Edit task directive" }).click();
      const editor = page.locator("textarea");
      await editor.fill("保留正在编辑的草稿");
      await editor.dispatchEvent("compositionstart");
      await editor.press("Escape");
      assert.equal(await editor.inputValue(), "保留正在编辑的草稿");
      assert.equal(await page.evaluate(() => window.audit.cancels ?? 0), 0);
      await editor.dispatchEvent("compositionend");
      for (const fields of [{ isComposing: true }, { keyCode: 229 }]) {
        await editor.evaluate((element, fields) => element.dispatchEvent(new KeyboardEvent("keydown", {
          key: "Escape", bubbles: true, ...fields,
        })), fields);
        assert.equal(await editor.inputValue(), "保留正在编辑的草稿");
        assert.equal(await page.evaluate(() => window.audit.cancels ?? 0), 0);
      }
      await editor.press("Escape");
      if (name === "nodeTask") assert.equal(await editor.count(), 0, "normal Escape still cancels editing");
      else assert.equal(await page.evaluate(() => window.audit.cancels), 1);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("inline edit keeps the caret where the user typed", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("bubble");
  try {
    const editor = page.locator("textarea");
    await editor.waitFor();
    await editor.evaluate(element => element.setSelectionRange(7, 7));
    await editor.press("X");
    assert.equal(await editor.inputValue(), "Edited Xmessage");
    assert.deepEqual(
      await editor.evaluate(element => [element.selectionStart, element.selectionEnd]),
      [8, 8],
    );
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("interrupt control does not submit or clear a pending draft", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("interruptPrompt");
  try {
    const input = page.locator("textarea");
    await input.fill("Keep my follow-up draft");
    await page.getByRole("button", { name: "Click to interrupt execution" }).click();
    assert.equal(await input.inputValue(), "Keep my follow-up draft");
    assert.equal(await page.evaluate(() => window.audit.interrupts), 1);
    assert.equal(await page.evaluate(() => window.audit.submissions ?? 0), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("small settled node history opens through a bounded tail and renders tool cards without manual intervention", { timeout: 30_000 }, async () => {
  const line = event => JSON.stringify(event) + "\n";
  const tool = (id, label) => [
    line({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command: label } }),
    line({ type: "tool_execution_end", toolCallId: id, toolName: "bash", isError: false,
      result: { content: [{ type: "text", text: label }], details: { exitCode: 0 } } }),
  ].join("");
  const older = tool("older-tool", "OLDER_TOOL_OK");
  const tail = tool("tail-tool", "TAIL_TOOL_OK") + Array.from({ length: 10 }, (_, index) => line({
    type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `tail row ${index}` }] },
  })).join("");
  const fullContent = older + tail;
  const totalBytes = Buffer.byteLength(fullContent);
  const requests = [];
  const { context, page, errors } = await fixture("transcript", async (route, command, body) => {
    if (command !== "get_execution_output") return false;
    requests.push(body);
    await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId, content: fullContent,
      startOffset: 0, nextOffset: totalBytes, totalBytes, complete: true, status: "completed" } } });
    return true;
  });
  try {
    await page.locator(".tool-call-card").first().waitFor();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].full, false);
    assert.equal(requests[0].tail, true);
    assert.equal(requests[0].offset, 0);
    assert.equal(await page.locator(".tool-call-card").count(), 2, "a small history fits in its initial bounded tail");
    await page.locator(".tool-call-card").first().locator(".tool-call-header").click();
    await page.locator(".tool-call-card .tool-result-code").filter({ hasText: "OLDER_TOOL_OK" }).waitFor();
    await page.locator(".tool-call-card").last().locator(".tool-call-header").click();
    await page.locator(".tool-call-card .tool-result-code").filter({ hasText: "TAIL_TOOL_OK" }).waitFor();

    // Verify upward scrolling is smooth and uninhibited: scrolling up never pulls the user back down
    const scroller = page.locator("[data-transcript-scroll]");
    await scroller.evaluate(el => { el.scrollTop = el.scrollHeight; });
    const bottomPos = await scroller.evaluate(el => el.scrollTop);
    await scroller.evaluate(el => { el.scrollTop = 50; });
    await page.waitForTimeout(100);
    const scrolledUpPos = await scroller.evaluate(el => el.scrollTop);
    assert.ok(scrolledUpPos < bottomPos / 2, "user stays scrolled up and is not dragged back down");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

// Pause the entrance partway through so live updates cannot race its natural end.
// Assert continuity, not decorative timings or exact keyframe positions.
async function pauseCardEntrance(card) {
  return card.evaluate(card => {
    const animations = card.getAnimations();
    const entrance = animations.find(animation => animation.effect.getKeyframes()
      .some(frame => frame.opacity !== undefined && frame.transform !== undefined));
    if (!entrance) return false;
    entrance.pause();
    entrance.currentTime = Number(entrance.effect.getTiming().duration) / 3;
    window.audit.entrance = entrance;
    window.audit.cardTransform = getComputedStyle(card).transform;
    return true;
  });
}

for (const [type, source] of [["thinking", "direct"], ["tool", "node"]]) {
    test(`${source} ${type} card entrance survives live updates and completion without snapping`, { timeout: 30_000 }, async () => {
      const { context, page, errors } = await fixture(`cardPresentation&type=${type}&source=${source}`, undefined, "no-preference", type === "thinking");
      try {
        await page.addStyleTag({ content: ".appear-active { animation-duration: 10s !important; }" });
        await page.evaluate(() => window.audit.showCards());
        const card = page.locator(type === "tool" ? ".tool-call-card" : ".thinking-card");
        await card.waitFor({ state: "attached" });
        assert.ok(await pauseCardEntrance(card), "new live cards must have an entrance, including running tools");
        if (type === "tool") {
          assert.ok(await card.evaluate(element => element.getAnimations().every(animation =>
            animation.effect.getTiming().iterations !== Infinity)),
            "tool activity feedback must not run an infinite animation on the moving/measured card surface");
        }
        for (const settle of [false, true]) {
          await page.evaluate(settle => window.audit.updateCard(settle), settle);
          await page.waitForFunction(({ type, settle }) => {
            const card = document.querySelector(type === "tool" ? ".tool-call-card" : ".thinking-card");
            if (!settle) return card.textContent.includes("updated");
            return card.classList.contains(type === "tool" ? "success" : "settled");
          }, { type, settle });
          const continuous = await card.evaluate(element => element.getAnimations().includes(window.audit.entrance) &&
            getComputedStyle(element).transform === window.audit.cardTransform);
          assert.ok(continuous, "status/content/timestamp changes must not cancel or restart an in-flight entrance");
        }
        await card.evaluate(() => { window.audit.entrance.finish(); });
        await page.evaluate(() => window.audit.remountCards());
        await page.locator('[data-card-presentation="1"]').waitFor({ state: "attached" });
        assert.equal(await pauseCardEntrance(card), false, "already-presented cards do not replay on remount");
        assert.deepEqual(errors, []);
      } finally { await context.close(); }
    });

    test(`${source} ${type} card entrance works in StrictMode and respects reduced motion and old history`, { timeout: 30_000 }, async () => {
      for (const reducedMotion of ["no-preference", "reduce"]) {
        const { context, page, errors } = await fixture(`cardPresentation&type=${type}&source=${source}&strict=1`, undefined, reducedMotion, type === "thinking");
        try {
          await page.addStyleTag({ content: ".appear-active { animation-duration: 10s !important; }" });
          await page.evaluate(() => window.audit.showCards(true));
          const selector = type === "tool" ? ".tool-call-card" : ".thinking-card";
          const card = page.locator(selector);
          await card.waitFor({ state: "attached" });
          assert.equal(await pauseCardEntrance(card), false, "old settled cards must not animate");
          if (source === "node") {
            await page.evaluate(() => window.audit.appendCompletedCard());
            await page.waitForFunction(selector => document.querySelectorAll(selector).length === 2, selector);
            assert.equal(await pauseCardEntrance(card.last()), reducedMotion === "no-preference",
              "new cards delivered already-completed in a live chunk still have an entrance");
            assert.equal(await pauseCardEntrance(card.first()), false, "new output does not animate existing history");
          }
          // Reload to reset presentation history before the first live presentation.
          await page.reload({ waitUntil: "domcontentloaded" });
          await page.waitForFunction(() => !!window.audit?.showCards);
          await page.addStyleTag({ content: ".appear-active { animation-duration: 10s !important; }" });
          await page.evaluate(() => {
            window.audit.revealHeights = [];
            window.audit.showCards();
            const sample = () => {
              const reveal = document.querySelector(".card-reveal");
              if (reveal) window.audit.revealHeights.push(reveal.offsetHeight);
              if (!reveal || reveal.classList.contains("entering")) requestAnimationFrame(sample);
            };
            requestAnimationFrame(sample);
          });
          await card.waitFor({ state: "attached" });
          assert.equal(await pauseCardEntrance(card), reducedMotion === "no-preference",
            "StrictMode must not consume presentation before commit; reduced motion disables entrance");
          // The card takes its height over the entrance so the rows above are
          // pushed up instead of jumping; reduced motion reserves it at once.
          await page.waitForFunction(() => window.audit.revealHeights.length && !document.querySelector(".card-reveal.entering"));
          const heights = await page.evaluate(() => window.audit.revealHeights);
          assert.equal(Math.min(...heights) < heights.at(-1), reducedMotion === "no-preference",
            "a presented card grows into its height unless motion is reduced");
          assert.deepEqual(errors, []);
        } finally { await context.close(); }
      }
    });
}

for (const [view, completion] of [["serial", "during"], ["node", "after"]]) {
    test(`${view} tool card entrance pushes the older rows up while it completes ${completion} entrance`, { timeout: 30_000 }, async () => {
      const { context, page, errors } = await fixture(`latestScroll&layout=live-tool&view=${view}`, undefined, "no-preference");
      try {
        const scroller = page.locator(".initial-query-scroll");
        await page.getByText("Virtualized message 79", { exact: true }).waitFor();
        await page.waitForTimeout(400);
        const samples = await scroller.evaluate(async (scroll, completion) => {
          scroll.scrollTop = scroll.scrollHeight;
          const id = "natural-entrance-tool";
          const working = scroll.querySelector(".working-indicator-inner");
          const workingTop = working.getBoundingClientRect().top;
          window.audit.appendToolEvents([{ type: "message_update",
            assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id } }]);
          const samples = [];
          let executionStarted = false;
          let settledAt = null;
          let entrance = null;
          const start = performance.now();
          await new Promise(resolve => {
            const frame = () => {
              const card = scroll.querySelector(".tool-call-card");
              if (card) {
                entrance ??= card.getAnimations().find(animation => animation.effect.getKeyframes()
                  .some(frame => frame.transform !== undefined && frame.opacity !== undefined));
                const rect = card.getBoundingClientRect();
                const style = getComputedStyle(card);
                const dy = style.transform === "none" ? 0 : new DOMMatrix(style.transform).m42;
                const row = card.closest("[data-transcript-id]");
                // The row above the new card: its glide upward is the entrance.
                const priorTop = row?.previousElementSibling?.getBoundingClientRect().top ?? null;
                samples.push({ top: rect.top, layoutTop: rect.top - dy, height: card.offsetHeight,
                  scrollTop: scroll.scrollTop, rowHeight: row.offsetHeight, priorTop,
                  workingDrift: working.getBoundingClientRect().top - workingTop });
                const progress = entrance?.effect.getComputedTiming().progress;
                if (!executionStarted && (progress >= 0.2 || entrance?.playState === "finished")) {
                  executionStarted = true;
                  window.audit.appendToolEvents([{ type: "tool_execution_start", toolCallId: id, toolName: "bash",
                    args: { command: "echo live arguments arriving after toolcall_start" } }]);
                }
                const shouldSettle = executionStarted && (completion === "after" ? entrance?.playState === "finished" : progress >= 0.6);
                if (settledAt === null && shouldSettle) {
                  settledAt = performance.now();
                  window.audit.appendToolEvents([{ type: "tool_execution_end", toolCallId: id, toolName: "bash", isError: false,
                    result: { content: "completed", details: { exitCode: 0, truncated: true } } }]);
                }
              }
              if ((settledAt !== null && performance.now() - settledAt > 350) || performance.now() - start > 3000) resolve();
              else requestAnimationFrame(frame);
            };
            requestAnimationFrame(frame);
          });
          return { samples, sawEntrance: !!entrance, settled: settledAt !== null };
        }, completion);
        assert.ok(samples.sawEntrance && samples.settled, "exercise a real, unpaused entrance and tool completion");
        const frames = samples.samples;
        assert.ok(frames.every(frame => Math.abs(frame.workingDrift) <= 1),
          `card growth displaced Working…: ${JSON.stringify(frames.map(frame => frame.workingDrift))}`);
        const steps = (values, compare) => values.every((value, index) => index === 0 || compare(value, values[index - 1]));
        const rises = (value, previous) => value <= previous + 1;
        const grows = (value, previous) => value >= previous - 1;
        // The card is presented with its own height instead of reserving all of
        // it in one frame, so the rows above glide up with it and the measured
        // row follows that growth. Neither may overshoot and snap back, and a
        // later status/content update must not reverse the motion.
        assert.ok(steps(frames.map(frame => frame.top), rises) && steps(frames.map(frame => frame.layoutTop), rises),
          `the natural entrance must not bounce back down: ${JSON.stringify(frames)}`);
        assert.ok(steps(frames.map(frame => frame.height), grows) && steps(frames.map(frame => frame.rowHeight), grows),
          `the entrance must only add card height: ${JSON.stringify(frames)}`);
        const priorTops = frames.map(frame => frame.priorTop).filter(top => top !== null);
        assert.ok(priorTops.length > 2 && priorTops.every((top, index) => index === 0 || top <= priorTops[index - 1] + 1),
          `the rows above a presented card must only move up: ${JSON.stringify(frames)}`);
        const pushedUp = priorTops[0] - priorTops.at(-1);
        const biggestStep = Math.max(...priorTops.slice(1).map((top, index) => priorTops[index] - top));
        assert.ok(pushedUp > 1 && biggestStep < pushedUp,
          `a presented card must push the older rows up over its entrance, not in one frame: ${JSON.stringify(frames)}`);
        assert.deepEqual(errors, []);
      } finally { await context.close(); }
    });
}

async function sampleCardToggle(header) {
  return header.evaluate(async header => {
    const card = header.parentElement;
    const scroll = card.closest(".initial-query-scroll");
    const samples = [];
    const sample = () => {
      const value = { top: card.getBoundingClientRect().top, height: card.getBoundingClientRect().height,
        bottomGap: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight };
      if (JSON.stringify(samples.at(-1)) !== JSON.stringify(value)) samples.push(value);
    };
    sample();
    scroll.addEventListener("scroll", sample);
    header.click();
    const start = performance.now();
    await new Promise(resolve => {
      const frame = () => {
        sample();
        if (performance.now() - start < 450) requestAnimationFrame(frame);
        else resolve();
      };
      requestAnimationFrame(frame);
    });
    scroll.removeEventListener("scroll", sample);
    return samples;
  });
}

async function assertCardAboveComposer(card) {
  const bounds = await card.evaluate(card => {
    const scroll = card.closest(".initial-query-scroll").getBoundingClientRect();
    const composer = card.closest(".initial-query-view").querySelector(".pane-bottom-chat").getBoundingClientRect();
    const header = card.querySelector('[aria-expanded]').getBoundingClientRect();
    const content = card.getBoundingClientRect();
    return { viewportTop: scroll.top, visibleBottom: Math.min(scroll.bottom, composer.top),
      headerTop: header.top, headerBottom: header.bottom, cardBottom: content.bottom, cardHeight: content.height };
  });
  assert.ok(bounds.headerTop >= bounds.viewportTop - 1 && bounds.headerBottom <= bounds.visibleBottom + 1,
    `the header must remain visible above the composer: ${JSON.stringify(bounds)}`);
  if (bounds.cardHeight <= bounds.visibleBottom - bounds.viewportTop - 24) {
    assert.ok(bounds.cardBottom <= bounds.visibleBottom + 1,
      `a card that fits must not be covered by the composer: ${JSON.stringify(bounds)}`);
  }
  return bounds;
}

for (const type of ["tool", "thinking"]) {
  test(`${type} card at the conversation bottom opens and closes without a scroll jump`, { timeout: 30_000 }, async () => {
    const { context, page, errors } = await fixture(`latestScroll&layout=${type}-card`, undefined, "no-preference");
    try {
      const card = page.locator(type === "tool" ? ".tool-call-card" : ".thinking-card");
      const header = card.locator(type === "tool" ? ".tool-call-header" : ".thinking-card-header");
      const body = card.locator(type === "tool" ? ".tool-call-body" : ".thinking-card-body");
      const scroller = page.locator(".initial-query-scroll");
      await card.waitFor();
      await page.waitForTimeout(400);
      assert.equal(await body.count(), 0, "folded history must not mount the body");
      for (let repeat = 0; repeat < 2; repeat++) {
        await header.scrollIntoViewIfNeeded();
        const opening = await sampleCardToggle(header);
        assert.ok(opening.some(sample => sample.height > opening[0].height + 5 && sample.height < opening.at(-1).height - 5),
          "opening reveals content progressively");
        assert.equal(await header.getAttribute("aria-expanded"), "true");
        await body.waitFor();
        await assertCardAboveComposer(card);
        await scroller.evaluate(element => { element.scrollTop = element.scrollHeight; });
        await page.waitForTimeout(100);
        const samples = await sampleCardToggle(header);
        const first = samples[0], last = samples.at(-1);
        assert.ok(samples.every(sample => sample.bottomGap <= first.bottomGap + 3),
          `closing at the bottom must not open a transient scroll gap: ${JSON.stringify(samples)}`);
        assert.ok(first.height > last.height + 100, "the expanded card has substantial content");
        assert.ok(samples.some(sample => sample.height > last.height + 5 && sample.height < first.height - 5),
          "closing passes through intermediate heights rather than unmounting instantly");
        const min = Math.min(first.top, last.top) - 3, max = Math.max(first.top, last.top) + 3;
        assert.ok(samples.every(sample => sample.top >= min && sample.top <= max),
          `the header cannot jump outside its start/end positions: ${JSON.stringify(samples)}`);
        assert.ok(samples.every((sample, index) => index === 0 || sample.top >= samples[index - 1].top - 3),
          `bottom clamping must not bounce the header back up: ${JSON.stringify(samples)}`);
        await body.waitFor({ state: "detached" });
        assert.equal(await header.getAttribute("aria-expanded"), "false");
      }
      // Reversing a transition must retain the final requested state and content.
      await header.evaluate(async header => {
        for (let toggle = 0; toggle < 3; toggle++) {
          header.click();
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        }
      });
      await page.waitForTimeout(400);
      assert.equal(await header.getAttribute("aria-expanded"), "true");
      await body.waitFor({ state: "visible" });
      assert.equal(await scroller.getAttribute("data-transcript-following"), "true",
        "reversing an expansion without new output must not interrupt following");
      await header.press("Space");
      await body.waitFor({ state: "detached" });
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

for (const type of ["tool", "thinking"]) {
  test(`${type} card reveal respects a multiline composer and a short conversation pane`, { timeout: 30_000 }, async () => {
    const draft = Array.from({ length: 12 }, (_, index) => `Unsent draft line ${index}`).join("\n");
    for (const paneHeight of [800, 540]) {
      const { context, page, errors } = await fixture(`latestScroll&layout=${type}-card`, undefined, "no-preference");
      try {
        const card = page.locator(type === "tool" ? ".tool-call-card" : ".thinking-card");
        const header = card.locator('[aria-expanded]');
        const input = page.locator(".pane-bottom-chat textarea");
        const scroller = page.locator(".initial-query-scroll");
        await card.waitFor();
        await page.locator(".workbench").evaluate((element, height) => { element.parentElement.style.height = `${height}px`; }, paneHeight);
        await input.fill(draft);
        await page.waitForTimeout(400);
        // Read slightly above the newest output so this exercises the in-place
        // reveal rather than the follow-to-bottom expansion covered separately.
        await scroller.evaluate(scroll => {
          // Model a real reader: only a gesture takes over from following.
          scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
          scroll.scrollTop = Math.max(0, scroll.scrollTop - 40);
        });
        await page.waitForTimeout(100);
        await header.click();
        await page.waitForTimeout(450);
        const bounds = await assertCardAboveComposer(card);
        if (paneHeight === 540) {
          assert.ok(bounds.cardHeight > bounds.visibleBottom - bounds.viewportTop,
            "the short pane exercises a card taller than the unobscured viewport");
        }
        await header.press("Space");
        await page.waitForTimeout(350);
        await assertCardAboveComposer(card);
        assert.equal(await input.inputValue(), draft, "resizing cards must preserve the unsent multiline draft");
        assert.deepEqual(errors, []);
      } finally { await context.close(); }
    }
  });
}

test("clicking a reasoning card leaves keyboard focus in the composer", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=thinking-card");
  try {
    const card = page.locator(".thinking-card");
    const header = card.locator(".thinking-card-header");
    const input = page.locator(".pane-bottom-chat textarea");
    await card.waitFor();
    await input.fill("Unsaved draft");
    const before = await header.getAttribute("aria-expanded");
    await header.click();
    await page.waitForTimeout(300);
    assert.notEqual(await header.getAttribute("aria-expanded"), before, "the click still toggles the card");
    assert.equal(await input.evaluate(element => document.activeElement === element), true,
      "a disclosure click must not move Enter/Space handling away from the composer");
    assert.equal(await input.inputValue(), "Unsaved draft");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("clicking a tool card leaves keyboard focus in the composer", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=tool-card");
  try {
    const card = page.locator(".tool-call-card");
    const header = card.locator(".tool-call-header");
    const input = page.locator(".pane-bottom-chat textarea");
    await card.waitFor();
    assert.equal(await card.evaluate(element => getComputedStyle(element).borderRadius), "11px");
    await input.fill("Unsaved draft");
    const before = await header.getAttribute("aria-expanded");
    await header.click();
    await page.waitForTimeout(300);
    assert.notEqual(await header.getAttribute("aria-expanded"), before, "the click still toggles the card");
    assert.equal(await input.evaluate(element => document.activeElement === element), true,
      "a tool disclosure click must not move Enter/Space handling away from the composer");
    assert.equal(await input.inputValue(), "Unsaved draft");
    const highlight = await card.evaluate(element => {
      const hadRunning = element.classList.contains("running");
      const transition = element.style.transition;
      element.style.transition = "none";
      element.classList.remove("running");
      const idle = getComputedStyle(element).borderColor;
      element.classList.add("running");
      const { borderWidth, borderStyle, borderColor, boxShadow } = getComputedStyle(element);
      element.classList.toggle("running", hadRunning);
      element.style.transition = transition;
      return { idle, borderWidth, borderStyle, borderColor, boxShadow };
    });
    assert.notEqual(highlight.borderColor, highlight.idle, "running cards have a distinct accent border");
    assert.equal(highlight.borderWidth, "1px");
    assert.equal(highlight.borderStyle, "solid");
    assert.equal(highlight.boxShadow, "none", "the active border is a single stroke without a second ring");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Planner forward output is distinguished from a historical prepend and final settlement", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("transcriptOutput");
  try {
    await page.getByText("PLANNER_TAIL", { exact: true }).waitFor();
    await page.locator("[data-transcript-events]").evaluate(el => {
      window.audit.outputNotifications = 0;
      el.addEventListener("pi-n:transcript-final-output", () => { window.audit.outputNotifications += 1; });
    });
    await page.evaluate(() => window.audit.prependPlannerHistory());
    await page.getByText("PLANNER_PREPENDED", { exact: true }).waitFor();
    await page.waitForTimeout(80);
    assert.equal(await page.evaluate(() => window.audit.outputNotifications), 0,
      "mounting earlier history must not be treated as newly generated output");
    await page.evaluate(() => window.audit.appendPlannerOutput());
    await page.getByText("PLANNER_APPEND", { exact: true }).waitFor();
    await page.waitForFunction(() => window.audit.outputNotifications >= 1);
    const beforeFinal = await page.evaluate(() => window.audit.outputNotifications);
    await page.evaluate(() => window.audit.appendPlannerOutput(true));
    await page.getByText("PLANNER_FINAL", { exact: true }).waitFor();
    await page.waitForFunction(before => window.audit.outputNotifications > before, beforeFinal);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const view of ["node", "serial"]) {
  test(`${view} keeps bold Markdown live across pauses between text deltas until message_end`, async () => {
    const { context, page, errors } = await fixture(`latestScroll&layout=live-tool&view=${view}`, undefined, "no-preference");
    try {
      await page.getByText("Virtualized message 79", { exact: true }).waitFor();
      const row = page.locator(".chat-message-assistant .markdown-content").filter({ hasText: "建议保留" });
      let text = "";
      for (const [delta, visible, labels] of [
        ["**结论：**建议保留，*", "结论：建议保留，", ["结论："]],
        ["*风险*", "结论：建议保留，风险", ["结论：", "风险"]],
        ["*需要确认。", "结论：建议保留，风险需要确认。", ["结论：", "风险"]],
      ]) {
        text += delta;
        await page.evaluate(delta => window.audit.appendToolEvents([{
          type: "message_update", assistantMessageEvent: { type: "text_delta", delta },
        }]), delta);
        await row.filter({ hasText: visible }).waitFor();
        // Let the queue empty before the next event. No frame should switch
        // the open row back to replay mode or expose the split delimiter.
        const samples = await row.evaluate(async el => {
          const samples = [];
          for (let i = 0; i < 8; i++) {
            await new Promise(resolve => requestAnimationFrame(resolve));
            samples.push([el.classList.contains("streaming"), el.textContent.trim()]);
          }
          return samples;
        });
        assert.deepEqual(samples, Array(8).fill([true, visible]));
        assert.deepEqual(await row.locator("strong").allTextContents(), labels);
      }
      await page.evaluate(text => window.audit.appendToolEvents([{
        type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] },
      }]), text);
      await page.locator(".markdown-content:not(.streaming)").filter({ hasText: "风险需要确认。" }).waitFor();
      assert.equal(await page.locator(".chat-message-assistant .markdown-content.streaming").count(), 0);
      assert.deepEqual(await row.locator("strong").allTextContents(), ["结论：", "风险"]);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

for (const coalesced of [false, true]) {
  test(`new answers reveal the first burst and finish at a reading pace (coalesced end: ${coalesced})`, async () => {
    const layout = coalesced ? "live-tool" : "live-empty";
    const { context, page, errors } = await fixture(`latestScroll&layout=${layout}&view=node`, undefined, "no-preference");
    try {
      if (coalesced) await page.getByText("Virtualized message 79", { exact: true }).waitFor();
      else await page.locator(".execution-transcript-content").waitFor({ state: "attached" });
      const text = "慢慢展示这一段文字，保持阅读位置稳定。".repeat(4);
      await page.evaluate(({ text, coalesced }) => {
        const end = { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } };
        const frames = window.audit.revealFrames = [];
        let finished = coalesced;
        const observer = new MutationObserver(() => {
          const row = [...document.querySelectorAll(".chat-message-assistant .markdown-content p")]
            .find(el => el.textContent.startsWith("慢"));
          const length = row?.textContent.length;
          if (!length || frames.at(-1)?.length === length) return;
          frames.push({ time: performance.now(), length });
          if (!finished && length >= 12) {
            finished = true;
            window.audit.appendToolEvents([end]);
          }
          if (length === text.length) observer.disconnect();
        });
        observer.observe(document.querySelector(".initial-query-scroll"), { childList: true, subtree: true, characterData: true });
        window.audit.appendToolEvents([
          { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } },
          ...(coalesced ? [end] : []),
        ]);
      }, { text, coalesced });
      await page.locator(".markdown-content:not(.streaming) p").filter({ hasText: text }).waitFor();
      const frames = await page.evaluate(() => window.audit.revealFrames);
      const duration = frames.at(-1).time - frames[0].time;
      assert.ok(duration > 900 && duration < 6000, `expected a steady reveal, got ${duration} ms`);
      for (const [i, frame] of frames.entries()) {
        const added = frame.length - (frames[i - 1]?.length ?? 0);
        assert.ok(added >= 3 && added <= 10, `expected a phrase, got ${added} characters at commit ${i}`);
        if (i) assert.ok(frame.time - frames[i - 1].time > 65, `accelerated reveal: ${JSON.stringify(frames)}`);
      }
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("final text after a reasoning card becomes the conversation's bottom focus", { timeout: 45_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool&view=node", undefined, "no-preference");
  try {
    await page.getByText("Virtualized message 79", { exact: true }).waitFor();
    await page.waitForTimeout(300);
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0,
        delta: Array.from({ length: 50 }, (_, index) => `FINAL_COT_REASON_${index}\n\n`).join("") } },
    ]));
    await page.locator(".thinking-card-body").waitFor();
    await page.waitForTimeout(400);
    await page.evaluate(() => window.audit.appendToolEvents([
      { type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0 } },
    ]));
    for (let i = 0; i < 20; i++) {
      await page.evaluate(i => window.audit.appendToolEvents([
        { type: "message_update", assistantMessageEvent: { type: "text_delta",
          delta: `FINAL_ANSWER_LINE_${i} ` + "visible final answer text ".repeat(8) + (i === 19 ? "FINAL_BOTTOM_MARKER" : "") + "\n\n" } },
      ]), i);
      await page.waitForTimeout(100);
    }
    const fullAnswer = Array.from({ length: 20 }, (_, i) =>
      `FINAL_ANSWER_LINE_${i} ` + "visible final answer text ".repeat(8) + (i === 19 ? "FINAL_BOTTOM_MARKER" : "") + "\n\n").join("");
    await page.evaluate(fullAnswer => window.audit.appendToolEvents([{
      type: "message_end", message: { role: "assistant", content: [{ type: "text", text: fullAnswer }] },
    }]), fullAnswer);
    await page.getByText(/FINAL_BOTTOM_MARKER/).waitFor();
    await page.waitForTimeout(300);
    const state = await page.evaluate(() => {
      const scroll = document.querySelector(".initial-query-scroll");
      const card = scroll.querySelector(".thinking-card");
      const final = [...scroll.querySelectorAll(".chat-message-assistant")]
        .find(element => element.textContent?.includes("FINAL_ANSWER_LINE_0"));
      const working = scroll.querySelector(".workspace-details .working-indicator");
      const composer = scroll.closest(".initial-query-view").querySelector(".pane-bottom-chat");
      const bounds = element => element?.getBoundingClientRect();
      const view = bounds(scroll), cardBounds = bounds(card), finalBounds = bounds(final);
      const workingBounds = bounds(working), composerBounds = bounds(composer);
      const walker = document.createTreeWalker(final, NodeFilter.SHOW_TEXT);
      let text, lastLineBounds;
      while ((text = walker.nextNode())) {
        const index = text.textContent.indexOf("FINAL_BOTTOM_MARKER");
        if (index < 0) continue;
        const range = document.createRange();
        range.setStart(text, index); range.setEnd(text, index + "FINAL_BOTTOM_MARKER".length);
        lastLineBounds = range.getBoundingClientRect();
        break;
      }
      return { bottomGap: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight,
        cardAboveFinal: !!cardBounds && !!finalBounds && cardBounds.bottom <= finalBounds.top + 1,
        finalVisible: !!finalBounds && finalBounds.bottom > view.top && finalBounds.top < view.bottom,
        finalAboveComposer: !!finalBounds && (!composerBounds || finalBounds.bottom <= composerBounds.top + 1),
        lastLineVisible: !!lastLineBounds && lastLineBounds.top >= view.top &&
          lastLineBounds.bottom <= Math.min(view.bottom, composerBounds?.top ?? view.bottom) + 1,
        workingVisible: !!workingBounds && workingBounds.top >= view.top && workingBounds.bottom <= view.bottom,
        workingAboveComposer: !!workingBounds && (!composerBounds || workingBounds.bottom <= composerBounds.top) };
    });
    assert.ok(state.bottomGap <= 2, `the conversation must follow the final answer: ${JSON.stringify(state)}`);
    assert.equal(state.cardAboveFinal, true, `the reasoning card stays above the final answer: ${JSON.stringify(state)}`);
    assert.equal(state.finalVisible, true, `the final answer must be visible: ${JSON.stringify(state)}`);
    assert.equal(state.finalAboveComposer, true,
      `the final answer must stay above the composer: ${JSON.stringify(state)}`);
    assert.equal(state.lastLineVisible, true, `the final text's last line must be visible: ${JSON.stringify(state)}`);
    assert.equal(state.workingVisible, true, `the working footer must stay visible: ${JSON.stringify(state)}`);
    assert.equal(state.workingAboveComposer, true, `the working footer must stay above the composer: ${JSON.stringify(state)}`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a live transcript with accumulated reasoning shows it without replaying the typewriter", { timeout: 30_000 }, async () => {
  const history = Array.from({ length: 80 }, (_, index) => JSON.stringify({ type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: `Virtualized message ${index}` }] } }) + "\n").join("");
  const reasoning = Array.from({ length: 120 }, (_, index) => `ACCUMULATED_REASONING_${index} existing detail`).join("\n");
  const content = history +
    JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } }) + "\n" +
    JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: reasoning } }) + "\n";
  const total = Buffer.byteLength(content);
  const { context, page, errors } = await fixture("latestScroll&layout=live-paged&view=node", async (route, command, body) => {
    if (command !== "get_execution_output") return false;
    await route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
      content: (body.offset ?? 0) === 0 ? content : "", startOffset: body.offset ?? 0,
      nextOffset: total, totalBytes: total, complete: false, status: "running" } } });
    return true;
  }, "no-preference");
  try {
    const body = page.locator(".thinking-card-body");
    await body.waitFor();
    const first = await body.evaluate(element => element.innerText.length);
    await page.waitForTimeout(900);
    const later = await body.evaluate(element => element.innerText.length);
    assert.ok(first > reasoning.length * 0.8,
      `accumulated reasoning must render immediately, not type from empty: ${first}/${reasoning.length}`);
    assert.ok(later <= first + 5,
      `existing history must not keep typing after mount: ${first} -> ${later}`);
    assert.match(await page.locator(".thinking-card").getAttribute("class"), /streaming/);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Planner and Node Agent tool history both render cards in headless browser", { timeout: 30_000 }, async () => {
  const line = event => JSON.stringify(event) + "\n";
  const toolEvents = [
    line({ type: "tool_execution_start", toolCallId: "planner-tool", toolName: "edit_graph", args: { nodes: [{ id: "worker", task: "Work" }] } }),
    line({ type: "tool_execution_end", toolCallId: "planner-tool", toolName: "edit_graph", isError: false,
      result: { content: [{ type: "text", text: "PLAN_TOOL_RESULT" }], details: {} } }),
  ].join("");
  const { context, page, errors } = await fixture("plannerTranscript", async (route, command, body) => {
    if (command !== "get_planning_output") return false;
    assert.equal(body.planningId, "planner-tool-plan");
    const totalBytes = Buffer.byteLength(toolEvents);
    await route.fulfill({ json: { result: { planningId: body.planningId, role: "planner", content: toolEvents,
      startOffset: 0, nextOffset: totalBytes, totalBytes, complete: true, running: false } } });
    return true;
  });
  try {
    const card = page.locator(".tool-call-card");
    await card.waitFor();
    assert.equal(await card.count(), 1, "Planner tool output is a card, not raw JSON");
    assert.match(await card.innerText(), /edit_graph/);
    const status = card.locator(".tool-status.success");
    assert.equal(await status.locator("span").evaluate(el => getComputedStyle(el).color), "rgb(16, 185, 129)");
    assert.equal(await status.locator("svg").evaluate(el => getComputedStyle(el).stroke), "rgb(16, 185, 129)");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

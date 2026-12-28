import assert from "node:assert/strict";
import test from "node:test";
import { registerFrontendAudit, deferred, waitFor } from "./fixtures/frontend-audit-ui.mjs";

const { fixture, ui } = registerFrontendAudit(import.meta.url);

test("Send and Stop share the same accent hover without moving or dimming the icon", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("interruptPrompt");
  try {
    const snapshot = button => button.evaluate(async element => {
      await Promise.all(element.getAnimations({ subtree: true }).map(animation => animation.finished));
      const { x, y, width, height } = element.querySelector("svg").getBoundingClientRect();
      const { filter, backgroundColor, boxShadow } = getComputedStyle(element);
      const pixel = document.createElement("canvas").getContext("2d");
      pixel.fillStyle = backgroundColor;
      pixel.fillRect(0, 0, 1, 1);
      const rgb = Array.from(pixel.getImageData(0, 0, 1, 1).data).slice(0, 3);
      return { bounds: [x, y, width, height], filter, rgb, boxShadow };
    });
    const hovers = [];
    for (const state of ["Stop", "Send"]) {
      if (state === "Send") await page.locator("textarea").fill("Steer");
      const button = page.locator(`.prompt-box-send-btn${state === "Stop" ? ".working" : ".active:not(.working)"}`);
      const before = await snapshot(button);
      const stroke = await button.locator("svg > :first-child").evaluate(shape => {
        const { strokeWidth, vectorEffect } = getComputedStyle(shape);
        return [strokeWidth, vectorEffect];
      });
      assert.deepEqual(stroke, ["1.4px", "non-scaling-stroke"], `${state} uses the same rendered stroke`);
      await button.hover();
      const after = await snapshot(button);
      assert.deepEqual(after.bounds, before.bounds, `${state} icon must not move or resize`);
      assert.equal(after.filter, "none");
      assert.ok(after.rgb.every((channel, i) => channel < before.rgb[i] && channel >= 0.92 * before.rgb[i]),
        `${state} should only slightly darken the accent`);
      hovers.push([after.rgb, after.boxShadow]);
      assert.match(after.boxShadow, /0px 0px 0px 0\.\d+px/, "only the painted circle grows, by less than a pixel on each side");
      await page.mouse.move(0, 0);
    }
    assert.deepEqual(hovers[0], hovers[1], "switching to Stop must not introduce a warning fill or glow");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a pointer send does not flash the Stop control under the cursor", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("latestScroll&layout=live-tool");
  try {
    const input = page.locator(".pane-bottom-chat textarea");
    const send = page.locator(".pane-bottom-chat .prompt-box-send-btn");
    await input.fill("STEER AFTER POINTER SEND");
    await send.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
    const arrow = send.locator("span:has(.lucide-arrow-up)");
    const direction = await arrow.evaluate(element => getComputedStyle(element).transform);
    await send.click();
    assert.equal(await send.evaluate(element => element.classList.contains("working")), false,
      "the click keeps the send affordance briefly");
    assert.equal(await send.evaluate(element => getComputedStyle(element).opacity), "1",
      "pointer grace must not flash the disabled button between Send and Stop");
    assert.equal(await arrow.evaluate(element => getComputedStyle(element).transform), direction,
      "the arrow keeps its direction until Stop replaces it");
    await page.waitForTimeout(700);
    assert.equal(await send.evaluate(element => element.classList.contains("working")), true,
      "the live Stop control appears after the pointer grace period");
    await input.fill("STEER AGAIN");
    await send.click();
    assert.equal(await send.evaluate(element => element.classList.contains("working")), false);
    await page.mouse.move(0, 0);
    await page.waitForTimeout(100);
    assert.equal(await send.evaluate(element => element.classList.contains("working")), true,
      "moving the pointer away releases the grace early");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const name of ["prompt", "interruptPrompt"]) {
  test(`${name}: a new draft can be sent immediately during pointer grace`, { timeout: 30_000 }, async () => {
    const { context, page, errors } = await fixture(name);
    try {
      await page.clock.install();
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10_000));
      const input = page.locator("textarea");
      const send = page.locator(".prompt-box-send-btn");
      await input.fill("First message");
      await send.click();
      await page.clock.runFor(30);
      assert.equal(await page.evaluate(() => window.audit.submissions), 1);
      await input.fill("Immediate next message");
      assert.equal(await send.isDisabled(), false);
      await send.click();
      await page.clock.runFor(30);
      assert.equal(await page.evaluate(() => window.audit.submissions), 2,
        "a visible enabled send control must not swallow a new message");
      if (name === "interruptPrompt") assert.equal(await page.evaluate(() => window.audit.interrupts), 0,
        "sending a new steer must not interrupt the execution");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("a keyboard send exposes Stop as soon as its submission settles", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("interruptPrompt");
  try {
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10_000));
    const input = page.locator("textarea");
    await input.fill("Keyboard steer");
    await input.press("Enter");
    await page.clock.runFor(50);
    assert.equal(await page.evaluate(() => window.audit.submissions), 1);
    const stop = page.getByRole("button", { name: "Click to interrupt execution", exact: true });
    assert.equal(await stop.count(), 1, "pointer-only grace must not hide Stop after a keyboard submission");
    assert.equal(await stop.isDisabled(), false);
    await stop.click();
    assert.equal(await page.evaluate(() => window.audit.interrupts), 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("leaving the send button during a pending request releases pointer grace", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("interruptPrompt");
  try {
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10_000));
    await page.evaluate(() => { window.audit.deferSubmit = true; });
    await page.locator("textarea").fill("Pending pointer steer");
    await page.locator(".prompt-box-send-btn").click();
    const sending = page.getByRole("button", { name: "Sending…", exact: true });
    assert.equal(await sending.isDisabled(), true);
    await page.mouse.move(0, 0);
    await page.evaluate(() => window.audit.resolve(true));
    await page.clock.runFor(50);
    const stop = page.getByRole("button", { name: "Click to interrupt execution", exact: true });
    assert.equal(await stop.count(), 1, "do not restart pointer grace after the pointer has left");
    assert.equal(await stop.isDisabled(), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("an attachment-only draft can be sent immediately during pointer grace", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("prompt");
  try {
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10_000));
    const input = page.locator("textarea"), send = page.locator(".prompt-box-send-btn");
    await input.fill("First message");
    await send.click();
    await page.clock.runFor(30);
    await page.locator('input[type="file"]').setInputFiles({ name: "evidence.txt", mimeType: "text/plain", buffer: Buffer.from("evidence") });
    await page.locator(".prompt-box-file-badge").waitFor();
    assert.equal(await input.inputValue(), "");
    assert.equal(await send.isDisabled(), false);
    await send.click();
    for (let i = 0; i < 20 && await page.evaluate(() => window.audit.submissions) < 2; i++) {
      await page.clock.runFor(10);
      // The mocked upload runs on the Node side, whose wall clock is not frozen.
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.equal(await page.evaluate(() => window.audit.submissions), 2);
    assert.match(await page.evaluate(() => window.audit.lastMessage), /^@\/data\/attachment-inputs\//);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a rejected send can be retried immediately during pointer grace", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("prompt");
  try {
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 10_000));
    await page.evaluate(() => { window.audit.deferSubmit = true; });
    const input = page.locator("textarea"), send = page.locator(".prompt-box-send-btn");
    await input.fill("Retry this draft");
    await send.click();
    await page.evaluate(() => window.audit.resolve(false));
    for (let i = 0; i < 10 && await input.isDisabled(); i++) await page.clock.runFor(20);
    assert.equal(await input.inputValue(), "Retry this draft");
    assert.equal(await send.isDisabled(), false);
    await send.click();
    await page.clock.runFor(30);
    assert.equal(await page.evaluate(() => window.audit.submissions), 2,
      "an enabled retry must not be blocked by the earlier pointer grace");
    await page.evaluate(() => window.audit.resolve(true));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("pending sends keep the arrow still and expose a localized busy label", { timeout: 30_000 }, async () => {
  for (const [language, label] of [["en", "Sending…"], ["zh-CN", "正在发送…"]]) {
    const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript(value => localStorage.setItem("pi_n_language_v1", value), language);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", error => errors.push(String(error)));
    try {
      await page.goto(`${ui.origin}/__audit?case=prompt`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.setValue);
      await page.evaluate(() => { window.audit.deferSubmit = true; });
      const input = page.locator("textarea");
      await input.fill("Pending");
      const arrow = page.locator(".prompt-box-send-btn > span:has(.lucide-arrow-up)");
      const direction = await arrow.evaluate(element => getComputedStyle(element).transform);
      await input.press("Enter");
      const sending = page.getByRole("button", { name: label, exact: true });
      await sending.waitFor();
      assert.equal(await sending.isDisabled(), true);
      assert.equal(await sending.getAttribute("aria-busy"), "true");
      assert.equal(await sending.locator(".prompt-box-spin").count(), 0);
      assert.equal(await arrow.evaluate(element => getComputedStyle(element).transform), direction);
      await page.evaluate(() => window.audit.resolve(false));
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
});

for (const fixtureName of ["landingPrompt", "compactModePrompt"]) {
  for (const reducedMotion of ["no-preference"]) {
    test(`${fixtureName} mode switching keeps the selector fixed with inertia (${reducedMotion})`, { timeout: 30_000 }, async () => {
      const { context, page, errors } = await fixture(fixtureName, undefined, reducedMotion);
      try {
        const selector = page.locator(".prompt-box-mode-selector");
        await selector.waitFor();
        assert.deepEqual(await selector.locator("button").allTextContents(), ["Direct", "Compile"]);
        for (const mode of ["Compile", "Direct"]) {
          const frames = await selector.evaluate((selector, mode) => new Promise(resolve => {
            const rect = element => {
              const { x, y, width, height } = element.getBoundingClientRect();
              return [x, y, width, height];
            };
            const frames = [];
            const started = performance.now();
            const sample = () => {
              frames.push({ track: rect(selector), buttons: [...selector.querySelectorAll("button")].map(rect),
                pill: rect(selector.querySelector(".prompt-box-mode-pill-indicator")),
                target: rect(selector.querySelector(".prompt-box-mode-btn.active")) });
              if (performance.now() - started >= 450) return resolve(frames);
              requestAnimationFrame(sample);
            };
            sample();
            [...selector.querySelectorAll("button")].find(button => button.textContent === mode).click();
          }), mode);
          const first = frames[0], last = frames.at(-1);
          for (const frame of frames) {
            const geometry = [...frame.track, ...frame.buttons.flat()];
            const initialGeometry = [...first.track, ...first.buttons.flat()];
            assert.ok(geometry.every((value, index) => Math.abs(value - initialGeometry[index]) < 0.1),
              `changing the selected mode cannot shift or resize the selector or labels: ${JSON.stringify(frame)}`);
            assert.ok(frame.pill.slice(1).every((value, index) => Math.abs(value - first.pill[index + 1]) < 0.25),
              "the pill slides horizontally without resizing or vertical jitter");
          }
          if (reducedMotion === "no-preference") assert.ok(frames.some(frame =>
            Math.abs(frame.pill[0] - first.pill[0]) > 1 && Math.abs(frame.pill[0] - last.target[0]) > 1),
          "selection keeps its animated slide rather than jumping directly to the target");
          assert.ok(last.pill.every((value, index) => Math.abs(value - last.target[index]) < 0.5),
            "the pill settles on the selected mode");
          assert.equal(await selector.getByRole("button", { name: mode, exact: true }).getAttribute("aria-pressed"), "true");
        }
        // The pill reprojects from the previous button, so it paints outside the
        // button it belongs to for most of its flight. Any clipping ancestor
        // (overflow other than visible) swallows the slide into a sudden pop.
        const clippedBy = await selector.evaluate(element => [element, ...element.querySelectorAll(".prompt-box-mode-option, button")]
          .filter(node => getComputedStyle(node).overflow !== "visible").map(node => node.className));
        assert.deepEqual(clippedBy, [], "the sliding pill must not be clipped by the mode selector or its buttons");
        // Repeated reversals arrive before the spring settles, not only after
        // completed animations. The track and labels must not accumulate drift.
        const rapidFrames = await selector.evaluate(selector => new Promise(resolve => {
          const modes = ["Compile", "Direct", "Compile", "Direct", "Compile", "Direct"];
          const frames = [];
          const started = performance.now();
          let next = 0;
          const sample = () => {
            const elapsed = performance.now() - started;
            if (next < modes.length && elapsed >= next * 40) {
              const mode = modes[next++];
              [...selector.querySelectorAll("button")].find(button => button.textContent === mode).click();
            }
            frames.push([selector, ...selector.querySelectorAll("button")].flatMap(element => {
              const { x, y, width, height } = element.getBoundingClientRect();
              return [x, y, width, height];
            }));
            if (elapsed >= modes.length * 40 + 600) return resolve(frames);
            requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
        }));
        assert.ok(rapidFrames.every(frame => frame.every((value, index) => Math.abs(value - rapidFrames[0][index]) < 0.1)),
          "rapid inertial reversals do not move or resize the control or its labels");
        assert.equal(await selector.locator(".prompt-box-mode-btn.active").innerText(), "Direct");
        const alignment = await selector.evaluate(element => {
          const pill = element.querySelector(".prompt-box-mode-pill-indicator").getBoundingClientRect();
          const active = element.querySelector(".prompt-box-mode-btn.active").getBoundingClientRect();
          return [pill.x - active.x, pill.y - active.y, pill.width - active.width, pill.height - active.height];
        });
        assert.ok(alignment.every(value => Math.abs(value) < 0.5), "rapid switching keeps the pill on the final selection");
        assert.deepEqual(errors, []);
      } finally { await context.close(); }
    });
  }
}

for (const fixtureName of ["prompt", "compactPrompt"]) {
  test(`${fixtureName} expands only when full and preserves edits, selection and focus when toggled`, { timeout: 30_000 }, async () => {
    const { context, page, errors } = await fixture(fixtureName);
    try {
      const input = page.locator("textarea");
      const expand = page.getByRole("button", { name: "Expand input", exact: true });
      const collapse = page.getByRole("button", { name: "Collapse input", exact: true });
      await input.fill("Short draft");
      assert.equal(await expand.count(), 0);
      const draft = Array.from({ length: 40 }, (_, index) => `Draft line ${index}: editable 中文 content`).join("\n");
      await input.fill(draft);
      await expand.waitFor();
      const originalHeight = (await input.boundingBox()).height;
      const buttonBounds = await expand.boundingBox();
      const inputBounds = await input.boundingBox();
      const containerBounds = await page.locator(".prompt-box-container").boundingBox();
      assert.ok(buttonBounds.x >= containerBounds.x && buttonBounds.x + buttonBounds.width <= containerBounds.x + containerBounds.width,
        "toggle stays inside the composer");
      assert.ok(buttonBounds.y >= containerBounds.y && buttonBounds.y <= inputBounds.y + 4,
        "toggle sits in the top-right corner of the textarea row");
      assert.ok(buttonBounds.x > containerBounds.x + containerBounds.width / 2,
        "toggle sits on the right side of the composer");
      const textRightEdge = await input.evaluate(element => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        const scrollbar = element.offsetWidth - element.clientWidth;
        return rect.right - scrollbar - parseFloat(style.paddingRight);
      });
      assert.ok(textRightEdge <= buttonBounds.x + 1,
        `textarea right padding clears the top-right toggle (${textRightEdge} vs ${buttonBounds.x})`);
      await input.evaluate(element => { element.setSelectionRange(5, 12); element.scrollTop = 60; });
      await expand.click();
      await collapse.waitFor();
      assert.equal(await collapse.getAttribute("aria-expanded"), "true");
      assert.deepEqual(await input.evaluate(element => ({ start: element.selectionStart, end: element.selectionEnd, focused: document.activeElement === element })),
        { start: 5, end: 12, focused: true });
      assert.equal(await input.inputValue(), draft);
      assert.ok((await input.boundingBox()).height > originalHeight);
      const expandedBounds = await page.locator(".prompt-box-container").boundingBox();
      assert.ok(Math.abs(expandedBounds.height - page.viewportSize().height * 0.8) < 2, "expanded composer occupies 80% of the viewport");
      // Meta/Cmd+End has inconsistent textarea semantics across browsers and
      // hosts. Set the caret explicitly so the edit tests composer behavior.
      await input.evaluate(element => element.setSelectionRange(element.value.length, element.value.length));
      await input.press("Shift+Enter");
      await page.keyboard.insertText("Edited while expanded");
      const editedDraft = await input.inputValue();
      assert.ok(editedDraft.endsWith("\nEdited while expanded"));
      await collapse.click();
      await expand.waitFor();
      assert.equal(await input.inputValue(), editedDraft);
      assert.equal((await input.boundingBox()).height, originalHeight);
      await expand.click();
      await input.press("Escape");
      await expand.waitFor();
      assert.equal(await input.inputValue(), editedDraft);
      assert.equal(await page.evaluate(() => window.audit.cancels ?? 0), 0, "Escape collapses without cancelling the draft");
      await input.fill("Short again");
      await expand.waitFor({ state: "detached" });
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

for (const fixtureName of ["prompt"]) {
  for (const reducedMotion of ["no-preference"]) {
    test(`${fixtureName} long paste keeps the caret and last line visible (${reducedMotion})`, { timeout: 30_000 }, async () => {
      const { context, page, errors } = await fixture(fixtureName, undefined, reducedMotion);
      try {
        const input = page.locator("textarea");
        const draft = Array.from({ length: 60 }, (_, index) => `Pasted paragraph ${index}: 中文长文稿 content `.repeat(20)).join("\n") + "\nLAST_LINE\n";
        await input.focus();
        await page.evaluate(() => {
          window.pasteFrames = [];
          window.samplePaste = true;
          const sample = () => {
            const input = document.querySelector("textarea");
            if (input.value.length > 1000) window.pasteFrames.push({
              bottomGap: input.scrollHeight - input.clientHeight - input.scrollTop,
              selectionStart: input.selectionStart, selectionEnd: input.selectionEnd,
              focused: document.activeElement === input,
              contentWidth: input.clientWidth,
              overflowY: getComputedStyle(input).overflowY,
            });
            if (window.samplePaste) requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
        });
        // Native text insertion exercises caret scrolling without replacing the
        // machine's clipboard or setting a textarea value programmatically.
        await page.keyboard.insertText(draft);
        await page.waitForTimeout(650);
        const frames = await page.evaluate(() => { window.samplePaste = false; return window.pasteFrames; });
        assert.equal(await input.inputValue(), draft);
        assert.ok(frames.length > 0);
        // A visible scrollbar must not appear or disappear mid-paste: a changing
        // content width rewraps the pasted text inside the composer.
        const widths = new Set(frames.map(frame => frame.contentWidth));
        const overflows = new Set(frames.map(frame => frame.overflowY));
        assert.equal(widths.size, 1, `pasted text must keep one content width: ${JSON.stringify([...widths])}`);
        assert.equal(overflows.size, 1,
          `pasted text must not toggle its scrollbar and rewrap: ${JSON.stringify([...overflows])}`);
        for (const frame of frames) {
          assert.ok(frame.focused && frame.selectionStart === draft.length && frame.selectionEnd === draft.length,
            `pasting keeps focus and the insertion point at the end: ${JSON.stringify(frame)}`);
        }
        assert.ok(frames.every(frame => frame.bottomGap <= 2),
          `the final line must remain visible throughout resizing: ${JSON.stringify(frames.filter(frame => frame.bottomGap > 2).slice(0, 5))}`);
        // Appending to an already scrollable draft must not move the insertion
        // point or leave the viewport one line above its newly pasted ending.
        const extra = "Another pasted paragraph 中文 ".repeat(100) + "\nNEW_LAST_LINE\n";
        await page.keyboard.insertText(extra);
        await page.waitForTimeout(100);
        const ending = await input.evaluate(element => ({ start: element.selectionStart, end: element.selectionEnd,
          length: element.value.length, gap: element.scrollHeight - element.clientHeight - element.scrollTop }));
        assert.equal(await input.inputValue(), draft + extra);
        assert.equal(ending.start, ending.length);
        assert.equal(ending.end, ending.length);
        assert.ok(ending.gap <= 2, "repeated pastes keep the last line visible");
        // Shrinking back below the capped height must restore the same content
        // width, so removing the scrollbar cannot rewrap the remaining text.
        await page.keyboard.press("ControlOrMeta+a");
        await page.keyboard.press("Backspace");
        await page.keyboard.insertText("Short final draft");
        await page.waitForTimeout(120);
        const shrunk = await input.evaluate(element => ({ width: element.clientWidth, text: element.value,
          gap: element.scrollHeight - element.clientHeight - element.scrollTop }));
        assert.equal(shrunk.text, "Short final draft");
        assert.equal(shrunk.width, frames[0].contentWidth);
        assert.equal(shrunk.gap, 0);
        assert.deepEqual(errors, []);
      } finally { await context.close(); }
    });
  }
}

for (const fixtureName of ["prompt"]) {
  test(`${fixtureName} long paste does not override manual scrollback or edits in the middle`, { timeout: 30_000 }, async () => {
    const { context, page, errors } = await fixture(fixtureName, undefined, "no-preference");
    try {
      const input = page.locator("textarea");
      const draft = "Long pasted paragraph 中文 ".repeat(1500);
      await input.focus();
      await page.keyboard.insertText(draft);
      await page.waitForFunction(() => document.querySelector(".prompt-box-container").hasAttribute("data-resizing"));
      await input.evaluate(element => {
        element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
        element.scrollTop = 200;
      });
      await page.waitForFunction(() => !document.querySelector(".prompt-box-container").hasAttribute("data-resizing"));
      await page.waitForTimeout(80);
      assert.ok(Math.abs(await input.evaluate(element => element.scrollTop) - 200) <= 1,
        "manual scrollback during the resize is not pulled back to the caret");
      await input.evaluate(element => { element.setSelectionRange(10, 10); element.scrollTop = 0; });
      await page.keyboard.insertText("MIDDLE");
      await page.waitForTimeout(100);
      assert.equal(await input.inputValue(), draft.slice(0, 10) + "MIDDLE" + draft.slice(10));
      const middle = await input.evaluate(element => ({ start: element.selectionStart, end: element.selectionEnd, scroll: element.scrollTop }));
      assert.equal(middle.start, 16);
      assert.equal(middle.end, 16);
      assert.ok(middle.scroll < 10, "editing the beginning must not jump to the draft's end");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

for (const fixtureName of ["prompt"]) {
  test(`${fixtureName} restores normal autosizing after edits during animated collapse`, { timeout: 30_000 }, async () => {
    const { context, page, errors } = await fixture(fixtureName, undefined, "no-preference");
    try {
      const input = page.locator("textarea");
      await page.locator(".prompt-box-send-btn > span").evaluate(arrow => {
        arrow.addEventListener("transitionrun", event => {
          if (event.propertyName === "transform") window.audit.sendArrowMoved = true;
        });
      });
      await input.fill("Short draft");
      const defaultHeight = (await input.boundingBox()).height;
      const draft = Array.from({ length: 27 }, (_, index) => `Long draft line ${index}`).join("\n");
      await input.fill(draft);
      await page.getByRole("button", { name: "Expand input", exact: true }).click();
      await page.waitForFunction(() => !document.querySelector(".prompt-box-container").hasAttribute("data-resizing"));
      await input.evaluate(element => element.setSelectionRange(element.value.length, element.value.length));
      const expandedHeight = (await page.locator(".prompt-box-container").boundingBox()).height;
      await page.getByRole("button", { name: "Collapse input", exact: true }).click();
      await page.waitForFunction(height => {
        const box = document.querySelector(".prompt-box-container");
        return box.hasAttribute("data-resizing") && box.getBoundingClientRect().height < height - 2;
      }, expandedHeight);
      await input.press("Shift+Enter");
      await page.waitForFunction(() => !document.querySelector(".prompt-box-container").hasAttribute("data-resizing"));
      assert.equal(await input.inputValue(), `${draft}\n`);
      const bottomGap = await input.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop);
      assert.ok(bottomGap <= 2, `the new last line stays visible after collapse: ${bottomGap}px gap`);
      assert.equal(await page.evaluate(() => window.audit.sendArrowMoved), true, "typing animates the send arrow");
      await input.fill("Short again");
      await page.waitForFunction(() => !document.querySelector(".prompt-box-container").hasAttribute("data-resizing"));
      assert.equal((await input.boundingBox()).height, defaultHeight, "normal default height is restored");
      assert.equal(await page.getByRole("button", { name: "Expand input", exact: true }).count(), 0);
      assert.equal(await input.inputValue(), "Short again");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("prompt expansion responds to container width, external values and viewport height", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("prompt");
  try {
    const input = page.locator("textarea");
    const box = page.locator(".prompt-box-container");
    const expand = page.getByRole("button", { name: "Expand input", exact: true });
    await input.fill("Responsive editing text ".repeat(20));
    assert.equal(await expand.count(), 0);
    await box.evaluate(element => { element.style.width = "260px"; });
    await expand.waitFor();
    await box.evaluate(element => { element.style.width = "100%"; });
    await expand.waitFor({ state: "detached" });
    await page.evaluate(() => window.audit.setValue("Externally restored draft\n".repeat(40)));
    await expand.click();
    await page.getByRole("button", { name: "Collapse input", exact: true }).waitFor();
    await page.setViewportSize({ width: 900, height: 600 });
    await page.waitForFunction(() => Math.abs(document.querySelector(".prompt-box-container").getBoundingClientRect().height - innerHeight * 0.8) < 2);
    assert.equal(await input.inputValue(), "Externally restored draft\n".repeat(40));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const name of ["prompt"]) {
  test(`${name}: pending submissions clear immediately, restore failures and cannot clear a new workspace draft`, { timeout: 30_000 }, async () => {
    const { context, page, errors } = await fixture(name);
    try {
      const input = page.locator("textarea");
      const draft = "  Steer draft 中文🚀  ";
      await page.evaluate(() => { window.audit.deferSubmit = true; });
      await input.fill(draft); await input.press("Enter");
      await page.waitForFunction(() => window.audit.submissions === 1);
      assert.equal(await input.inputValue(), "");
      assert.equal(await input.isDisabled(), true);
      assert.equal(await page.evaluate(() => window.audit.lastMessage), draft.trim());
      await page.evaluate(() => window.audit.reject(new Error("Send failed")));
      await page.waitForFunction(() => !document.querySelector("textarea").disabled);
      assert.equal(await input.inputValue(), draft, "a thrown failure restores the exact, untrimmed draft");
      assert.equal(await page.getByRole("alert").innerText(), "Send failed");
      assert.equal(await page.locator('.prompt-box-container [role="alert"]').count(), 0);
      await input.press("Enter");
      await page.waitForFunction(() => window.audit.submissions === 2);
      assert.equal(await input.inputValue(), "");
      await page.evaluate(() => window.audit.resolve(false));
      await page.waitForFunction(() => !document.querySelector("textarea").disabled);
      assert.equal(await input.inputValue(), draft, "an explicit rejection also restores the draft");
      await input.press("Enter");
      await page.waitForFunction(() => window.audit.submissions === 3);
      await page.evaluate(() => window.audit.switchRepository());
      await input.fill("New workspace draft");
      await page.evaluate(() => window.audit.resolve(true));
      await page.waitForTimeout(100);
      assert.equal(await input.inputValue(), "New workspace draft");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("expanded prompt retains a rejected submission and collapses only after acceptance", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("prompt");
  try {
    const input = page.locator("textarea");
    const draft = "Keep the full expanded draft\n".repeat(40).trim();
    await input.fill(draft);
    await page.getByRole("button", { name: "Expand input", exact: true }).click();
    const collapse = page.getByRole("button", { name: "Collapse input", exact: true });
    await page.evaluate(() => { window.audit.deferSubmit = true; });
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await page.waitForFunction(() => typeof window.audit.resolve === "function");
    assert.equal(await collapse.count(), 0, "an expanded prompt collapses immediately while submission is pending");
    assert.equal(await input.isDisabled(), true);
    assert.equal(await input.inputValue(), "", "the submitted text does not linger while acceptance is pending");
    await page.evaluate(() => { window.audit.resolve(false); delete window.audit.resolve; });
    await page.waitForFunction(() => !document.querySelector("textarea").disabled);
    assert.equal(await input.inputValue(), draft);
    assert.equal(await collapse.getAttribute("aria-expanded"), "true");
    await input.press("Enter");
    await page.waitForFunction(() => typeof window.audit.resolve === "function");
    await page.evaluate(() => window.audit.resolve(true));
    await page.waitForFunction(() => { const input = document.querySelector("textarea"); return input.value === "" && !input.disabled; });
    assert.equal(await collapse.count(), 0);
    assert.equal(await page.getByRole("button", { name: "Expand input", exact: true }).count(), 0);
    assert.equal(await page.evaluate(() => window.audit.lastMessage), draft);
    assert.equal(await page.evaluate(() => window.audit.submissions), 2);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("the upper composer panel opens upward once, keeping the editor anchored and respecting reduced motion", async () => {
  const { context, page, errors } = await fixture("landingPrompt", async (route, command) => {
    if (command !== "list_files") return false;
    await route.fulfill({ json: { result: { files: ["alpha.ts", "beta.ts", "gamma.ts"] } } });
    return true;
  }, "no-preference");
  try {
    // Sample the same frames on slow and fast machines.
    await page.addStyleTag({ content: ".prompt-session-panel { animation-play-state: paused !important; }" });
    const input = page.locator(".prompt-box-textarea");
    const panel = page.locator(".prompt-session-panel");
    await input.fill("@");
    await panel.getByText("alpha.ts", { exact: true }).waitFor({ state: "attached" });
    const frames = await panel.evaluate(el => {
      const [animation] = el.getAnimations();
      const editor = el.closest(".prompt-box-container").querySelector(".prompt-box-textarea");
      const titles = [...el.querySelectorAll(".suggestion-item-title")];
      return [0, 0.1, 0.2, 0.35, 0.5, 0.75, 1].map(progress => {
        animation.currentTime = animation.effect.getTiming().duration * progress;
        const { top, bottom, height } = el.getBoundingClientRect();
        const content = el.firstElementChild.getBoundingClientRect();
        return { top, bottom, height, opacity: Number(getComputedStyle(el).opacity),
          editor: editor.getBoundingClientRect().top, divider: content.bottom, content: content.height,
          labels: titles.map(title => title.getBoundingClientRect().top) };
      });
    });
    const start = frames[0], middle = frames[2], end = frames.at(-1);
    assert.ok(start.height < 1 && start.top > middle.top && middle.top > end.top);
    assert.ok(start.opacity === 0 && middle.opacity > 0 && middle.opacity < end.opacity);
    for (const frame of frames) {
      assert.ok(Math.abs(frame.bottom - end.bottom) < 1 && Math.abs(frame.editor - end.editor) < 1);
      assert.ok(frame.labels.every((y, i) => Math.abs(y - end.labels[i]) < 0.5),
        "labels must stay at their final positions while the panel reveals them");
      assert.ok(Math.abs(frame.divider - end.divider) < 0.5, "the divider stays anchored above the editor");
      assert.equal(frame.content, end.content, "opening does not squash the contents");
    }
    await input.fill("@alpha");
    assert.equal(await panel.evaluate(el => getComputedStyle(el).opacity), "1", "filtering does not restart the reveal");
    await input.press("Escape");
    await panel.waitFor({ state: "detached" });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await input.fill("/");
    await panel.waitFor();
    assert.equal(await panel.evaluate(el => el.getAnimations().length), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("closing the last composer notice fades and clips it against the stationary editor", async () => {
  const { context, page, errors } = await fixture("landingPrompt", undefined, "no-preference");
  try {
    const input = page.locator(".prompt-box-textarea");
    const panel = page.locator(".prompt-session-panel");
    const showNotice = async () => {
      await input.fill("/name Before run");
      await input.press("Escape");
      await input.press("Enter");
      await panel.locator(".prompt-command-notice").waitFor();
    };
    await showNotice();
    const frames = await panel.evaluate(async el => {
      await Promise.all(el.getAnimations().map(animation => animation.finished));
      const label = el.querySelector("pre");
      const editor = document.querySelector(".prompt-box-textarea");
      const measure = () => ({
        height: el.getBoundingClientRect().height, opacity: Number(getComputedStyle(el).opacity),
        label: label.getBoundingClientRect().top, editor: editor.getBoundingClientRect().top,
      });
      const start = measure();
      el.querySelector(".prompt-command-notice-close").click();
      await new Promise(requestAnimationFrame);
      const [exit] = el.getAnimations();
      exit.pause();
      const frames = [start];
      for (const progress of [0.25, 0.5, 0.75]) {
        exit.currentTime = exit.effect.getTiming().duration * progress;
        frames.push(measure());
      }
      exit.finish();
      return frames;
    });
    for (const [i, frame] of frames.entries()) {
      assert.ok(Math.abs(frame.editor - frames[0].editor) < 0.5 && Math.abs(frame.label - frames[0].label) < 0.5);
      if (i) assert.ok(frame.height < frames[i - 1].height && frame.opacity < frames[i - 1].opacity);
    }
    await panel.waitFor({ state: "detached" });
    await showNotice();
    await panel.locator(".prompt-command-notice-close").click();
    await input.fill("@");
    await panel.locator(".prompt-session-suggestions").waitFor();
    await panel.locator(".prompt-command-notice").waitFor({ state: "detached" });
    await panel.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
    assert.equal(await panel.evaluate(el => getComputedStyle(el).opacity), "1");
    await input.press("Escape");
    await panel.waitFor({ state: "detached" });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await showNotice();
    await panel.locator(".prompt-command-notice-close").click();
    await panel.waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Escape dismisses suggestions before collapsing the expanded prompt and does not interrupt IME", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("prompt");
  try {
    const input = page.locator("textarea");
    await input.fill("Multiline draft\n".repeat(40) + "@");
    await page.getByRole("button", { name: "Expand input", exact: true }).click();
    const collapse = page.getByRole("button", { name: "Collapse input", exact: true });
    await page.locator(".prompt-session-suggestions").waitFor();
    await input.press("Escape");
    await page.locator(".prompt-session-suggestions").waitFor({ state: "detached" });
    assert.equal(await collapse.getAttribute("aria-expanded"), "true");
    await input.dispatchEvent("compositionstart");
    await input.press("Escape");
    assert.equal(await collapse.getAttribute("aria-expanded"), "true");
    await input.dispatchEvent("compositionend");
    await input.press("Escape");
    await page.getByRole("button", { name: "Expand input", exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.audit.cancels ?? 0), 0);
    assert.equal(await page.evaluate(() => window.audit.submissions ?? 0), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("IME candidate navigation and its final Enter never select composer completions", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("prompt", async (route, command) => {
    if (command !== "list_files") return false;
    await route.fulfill({ json: { result: { files: ["alpha.ts", "beta.ts"] } } });
    return true;
  });
  try {
    const input = page.locator("textarea");
    await input.fill("@");
    await page.locator(".prompt-box-suggestion-item").nth(1).waitFor();
    const secondFile = await page.locator(".suggestion-item-title").nth(1).innerText();
    const result = await input.evaluate(element => {
      element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      const prevented = ["ArrowDown", "ArrowUp", "Tab", "Enter"].map(key => {
        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        element.dispatchEvent(event);
        return event.defaultPrevented;
      });
      element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      return prevented;
    });
    assert.deepEqual(result, [false, false, false, false], "candidate keys belong to the IME");
    assert.equal(await input.inputValue(), "@", "the IME's final Enter must not insert a file mention");
    assert.equal(await page.evaluate(() => window.audit.submissions ?? 0), 0);
    await page.waitForTimeout(60);
    await input.press("ArrowDown");
    await input.press("Enter");
    assert.equal(await input.inputValue(), `@${secondFile} `, "normal completion resumes after composition");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("late workspace completions cannot replace current files/skills; controlled input clears on accepted send", { timeout: 30_000 }, async () => {
  let oldRequests = 0, oldReplies = 0;
  const gate = deferred();
  const { context, page, errors } = await fixture("prompt", async (route, command, body) => {
    if (!["list_files", "list_skills"].includes(command)) return false;
    const isOld = body.repository === "/a";
    if (isOld) { oldRequests += 1; await gate.promise; }
    const name = isOld ? "alpha" : "beta";
    const result = command === "list_files" ? { files: [`${name}.ts`] }
      : { skills: [{ name, description: `${name} skill`, path: `/${name}`, scope: "workspace" }] };
    await route.fulfill({ json: { result } });
    if (isOld) oldReplies += 1;
    return true;
  });
  try {
    // Completions are lazy: explicitly trigger the old workspace request first.
    await page.locator("textarea").fill("@");
    await waitFor(() => oldRequests === 1);
    await page.locator("textarea").fill("/skill:alpha");
    await waitFor(() => oldRequests === 2);
    await page.evaluate(() => window.audit.switchRepository());
    const input = page.locator("textarea");
    await input.fill("@");
    await page.locator(".suggestion-item-title-row", { hasText: "beta.ts" }).waitFor();
    assert.equal(await page.locator(".suggestions-header-title svg").count(), 0);
    gate.resolve();
    await waitFor(() => oldReplies === 2);
    assert.ok(!(await page.locator(".prompt-box-suggestions-list").innerText()).includes("alpha.ts"));
    await input.fill("/");
    await page.locator(".suggestion-item-title-row", { hasText: "/skill:beta" }).waitFor();
    assert.equal(await page.locator(".suggestions-header-title svg").count(), 0);
    assert.ok(!(await page.locator(".prompt-box-suggestions-list").innerText()).includes("/help"));
    assert.ok(!(await page.locator(".prompt-box-suggestions-list").innerText()).includes("alpha"));
    await input.press("Escape");
    await waitFor(async () => (await page.locator(".prompt-session-suggestions").count()) === 0);
    await input.fill("");
    await input.fill("/nonexistent");
    await page.locator(".prompt-box-suggestions-empty").waitFor();
    await input.press("Escape");
    await waitFor(async () => (await page.locator(".prompt-session-suggestions").count()) === 0);
    await input.fill("");
    await input.fill("/");
    await page.locator(".suggestion-item-title-row", { hasText: "/skill:beta" }).waitFor();
    await page.locator(".suggestions-header-close-btn").click();
    await waitFor(async () => (await page.locator(".prompt-session-suggestions").count()) === 0);
    await input.fill("Accepted message");
    await input.press("Enter");
    await page.waitForFunction(() => window.audit.value === "");
    assert.equal(await input.inputValue(), "");
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

for (const type of ["files", "skills"]) {
  test(`an open ${type} completion menu recovers from a transient metadata failure without retyping`, { timeout: 30_000 }, async () => {
    let reads = 0;
    const commandName = type === "files" ? "list_files" : "list_skills";
    const { context, page, errors } = await fixture("prompt", async (route, command) => {
      if (command !== commandName) return false;
      reads++;
      await route.fulfill(reads === 1 ? { status: 503, json: { error: "Temporary completion outage" } }
        : { json: { result: type === "files" ? { files: ["recovered.ts"] }
          : { skills: [{ name: "recovered", description: "Available again", path: "/skill", scope: "workspace" }] } } });
      return true;
    });
    try {
      const input = page.locator("textarea");
      const draft = type === "files" ? "@rec" : "/skill:rec";
      await input.fill(draft);
      await page.locator(".suggestion-item-title").filter({ hasText: type === "files" ? "recovered.ts" : "/skill:recovered" }).waitFor();
      assert.equal(await input.inputValue(), draft, "metadata recovery must not modify the draft");
      assert.equal(reads, 2, "retry only the failed lookup, then retain the successful result");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("file completion ignores skills, waits for its pending scan and stops retrying on dismissal", { timeout: 30_000 }, async () => {
  const gate = deferred();
  let files = 0, skills = 0;
  const { context, page, errors } = await fixture("prompt", async (route, command) => {
    if (command === "list_files") {
      files++;
      if (files === 1) await gate.promise;
      await route.fulfill(files === 1 ? { status: 503, json: { error: "Temporary outage" } }
        : { json: { result: { files: ["recovered.ts"] } } });
      return true;
    }
    if (command === "list_skills") {
      skills++;
      await route.fulfill({ json: { result: { skills: [] } } });
      return true;
    }
    return false;
  });
  try {
    const input = page.locator("textarea");
    await input.fill("@rec");
    await waitFor(() => files === 1);
    await page.waitForTimeout(2200);
    assert.equal(files, 1, "no second read while a scan is still pending");
    assert.equal(skills, 0);
    await input.press("Escape");
    await page.locator(".prompt-session-suggestions").waitFor({ state: "detached" });
    gate.resolve();
    await page.waitForTimeout(2200);
    assert.equal(files, 1, "dismissing suggestions cancels the retry timer");
    assert.equal(await input.inputValue(), "@rec");
    await input.fill("No trigger"); await input.fill("@rec");
    await page.locator(".suggestion-item-title").filter({ hasText: "recovered.ts" }).waitFor();
    assert.equal(files, 2);
    assert.equal(skills, 0, "file retries do not request skills");
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

test("completion retry backs off in hidden tabs and resumes when the composer becomes visible", { timeout: 30_000 }, async () => {
  let reads = 0;
  const { context, page, errors } = await fixture("prompt", async (route, command) => {
    if (command !== "list_files") return false;
    reads++;
    await route.fulfill(reads === 1 ? { status: 503, json: { error: "Temporary outage" } }
      : { json: { result: { files: ["recovered.ts"] } } });
    return true;
  });
  try {
    await page.locator("textarea").fill("@rec");
    await waitFor(() => reads === 1);
    await page.evaluate(() => {
      window.audit.hidden = true;
      Object.defineProperty(document, "hidden", { configurable: true, get: () => window.audit.hidden });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.waitForTimeout(2200);
    assert.equal(reads, 1, "hidden tabs must not keep the visible retry cadence");
    await page.evaluate(() => { window.audit.hidden = false; document.dispatchEvent(new Event("visibilitychange")); });
    await page.locator(".suggestion-item-title").filter({ hasText: "recovered.ts" }).waitFor();
    assert.equal(reads, 2);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("file completions search Unicode names and quote paths containing spaces", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("prompt", async (route, command) => {
    if (command !== "list_files") return false;
    await route.fulfill({ json: { result: { files: ["中文说明.txt", "with spaces.txt"] } } });
    return true;
  });
  try {
    const input = page.locator("textarea");
    await input.fill("@中文");
    await page.locator(".suggestion-item-title-row", { hasText: "中文说明.txt" }).click();
    assert.equal(await input.inputValue(), "@中文说明.txt ");
    await input.fill("@with");
    await page.locator(".suggestion-item-title-row", { hasText: "with spaces.txt" }).click();
    assert.equal(await input.inputValue(), '@"with spaces.txt" ');
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

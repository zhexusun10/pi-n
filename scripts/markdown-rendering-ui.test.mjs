import assert from "node:assert/strict";
import test from "node:test";
import { registerFrontendAudit, deferred, waitFor } from "./fixtures/frontend-audit-ui.mjs";

const { fixture } = registerFrontendAudit(import.meta.url, { classicScrollbars: true });

test("Markdown cannot execute HTML handlers or reach local APIs in live or replay views", { timeout: 30_000 }, async () => {
  const apiCalls = [];
  const { context, page, errors } = await fixture("markdownCopy", async (_route, command) => {
    apiCalls.push(command);
    return false;
  });
  try {
    for (const streaming of [true, false]) {
      await page.evaluate(streaming => {
        window.audit.xss = 0;
        const handler = "window.audit.xss++;fetch('/api/control',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})";
        window.audit.setMarkdown(`<img src="data:image/png;base64,AA==" onerror="${handler}">` +
          `<svg onload="${handler}"></svg><a href="&#x6a;avascript:window.audit.xss++">unsafe link</a>` +
          '<iframe srcdoc="<script>parent.audit.xss++</script>"></iframe>', streaming);
      }, streaming);
      // A non-web href is reduced to its text, so nothing here is navigable.
      await page.getByText("unsafe link", { exact: true }).waitFor();
      await page.getByText("unsafe link", { exact: true }).click();
      await page.waitForTimeout(100);
      assert.equal(await page.evaluate(() => window.audit.xss), 0);
      assert.equal(await page.locator(".markdown-content [onerror], .markdown-content [onload], .markdown-content iframe, .markdown-content svg").count(), 0);
      assert.equal(await page.locator(".markdown-content a").count(), 0);
    }
    assert.deepEqual(apiCalls, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Markdown status icons preserve selected text, code and other emoji while streaming", async () => {
  const { context, page, errors } = await fixture("markdownCopy");
  try {
    const source = "✅ 🟢🟡🔴 ⚪ ❌ ⚠️ ℹ️ 🙂";
    const statuses = ["✅", "⏸️", "⏸", "▶️", "⏹️", "⏯️", "🔄", "⏳", "⚠️", "🔵", "🟠", "🟣", "🟤", "⚫"];
    const rows = statuses.map(icon => `| ${icon} 状态 |`).join("\n");
    const markdown = `${source}\n\n\`⏸️\`\n\n\`\`\`txt\n🟡\n\`\`\`\n\n| 状态 |\n| --- |\n${rows}`;
    for (const streaming of [true, false]) {
      await page.evaluate(({ markdown, streaming }) => window.audit.setMarkdown(markdown, streaming), { markdown, streaming });
      const root = page.locator(".markdown-content");
      await root.locator("td .markdown-status-icon svg").first().waitFor();
      assert.deepEqual(await root.locator("td .markdown-status-icon").allTextContents(), statuses);
      assert.equal(await root.locator(".markdown-status-icon svg[aria-hidden=true]").count(), 8 + statuses.length);
      assert.equal(await root.locator("code .markdown-status-icon").count(), 0);
      assert.deepEqual(await root.locator("code").allTextContents(), ["⏸️", "🟡\n"]);
      assert.equal(await root.locator("p").first().evaluate(p => {
        const selection = window.getSelection();
        selection.selectAllChildren(p);
        return selection.toString();
      }), source);
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("streaming Markdown appends in place and shades only fresh text without moving the selection", async () => {
  const { context, page, errors } = await fixture("markdownCopy", undefined, "no-preference");
  try {
    await page.evaluate(() => window.audit.setMarkdown("- 已验证 **渲染", true));
    const bold = page.locator(".markdown-content.streaming li strong");
    await bold.waitFor();
    const result = await bold.evaluate(async el => {
      const text = el.firstChild;
      const cursor = el.nextSibling;
      const selection = window.getSelection();
      selection.setBaseAndExtent(text, 0, text, 2);
      window.audit.setMarkdown("- 已验证 **渲染效果**", true);
      for (let frame = 0; frame < 60 && el.textContent !== "渲染效果"; frame++) {
        await new Promise(resolve => requestAnimationFrame(resolve));
      }
      const ranges = Array.from(CSS.highlights.get("pi-stream-new") ?? []);
      return {
        mounted: text.isConnected && cursor.isConnected, selection: selection.toString(),
        shaded: ranges.map(range => [range.startContainer === text, range.startOffset, range.endOffset]),
      };
    });
    assert.deepEqual(result, { mounted: true, selection: "渲染", shaded: [[true, 2, 4]] });
    const clear = () => [...CSS.highlights].every(([name, ranges]) => !name.startsWith("pi-stream-") || !ranges.size);
    await page.waitForFunction(clear);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.evaluate(() => window.audit.setMarkdown("- 已验证 **渲染效果稳定**", true));
    await page.getByText("渲染效果稳定", { exact: true }).waitFor();
    assert.ok(await page.evaluate(clear));
    await page.evaluate(() => window.audit.setMarkdown("- 已验证 **渲染效果稳定**"));
    await page.locator(".markdown-content:not(.streaming) li strong").waitFor();
    assert.equal(await page.evaluate(() => window.getSelection().toString()), "渲染");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("streaming Markdown fades from each element's own foreground in dark and light mode", async () => {
  const { context, page, errors } = await fixture("markdownCopy", undefined, "no-preference");
  try {
    await page.evaluate(() => window.audit.setMarkdown("正文 **加粗** [链接](https://example.org)\n\n```txt\ncode\n```", true));
    const root = page.locator(".markdown-content.streaming");
    await root.locator("pre code").waitFor();
    for (const dark of [true, false]) {
      const colors = await root.evaluate((el, dark) => {
        document.documentElement.classList.toggle("dark", dark);
        const probe = document.body.appendChild(document.createElement("span"));
        const result = ["p", "strong", "a", "pre code"].map(selector => {
          const node = el.querySelector(selector);
          probe.style.color = `color-mix(in srgb, ${getComputedStyle(node).color} 45%, transparent)`;
          return { selector, expected: getComputedStyle(probe).color, actual: getComputedStyle(node, "::highlight(pi-stream-new)").color };
        });
        probe.remove();
        return result;
      }, dark);
      for (const { selector, expected, actual } of colors) assert.equal(actual, expected, `${selector}, dark=${dark}`);
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a final batch of paragraphs fades as one range without recoloring earlier text", async () => {
  const { context, page, errors } = await fixture("markdownCopy", undefined, "no-preference");
  try {
    await page.evaluate(() => window.audit.setMarkdown("Earlier text", true));
    const paragraph = page.getByText("Earlier text", { exact: true });
    const state = await paragraph.evaluate(async first => {
      const host = first.closest(".markdown-blocks-host");
      const blocks = host.childNodes.length;
      window.audit.setMarkdown("Earlier text\n\nNext paragraph\n\nLast paragraph", false);
      for (let i = 0; i < 30 && !host.textContent.includes("Last paragraph"); i++) {
        await new Promise(resolve => requestAnimationFrame(resolve));
      }
      const ranges = [...CSS.highlights].flatMap(([name, ranges]) => name.startsWith("pi-stream-") ? [...ranges] : []);
      return { retained: first.isConnected, count: ranges.length, onlyNew: ranges.every(range =>
        range.startContainer === host && range.startOffset === blocks && range.endOffset === host.childNodes.length) };
    });
    assert.deepEqual(state, { retained: true, count: 1, onlyNew: true });
    await page.waitForFunction(() => [...CSS.highlights].every(([name, ranges]) => !name.startsWith("pi-stream-") || !ranges.size));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("recognizing a streamed URL keeps the selection in the unchanged paragraph prefix", async () => {
  const { context, page, errors } = await fixture("markdownCopy");
  try {
    await page.evaluate(() => window.audit.setMarkdown("请选中这一段 https://", true));
    const paragraph = page.locator(".markdown-content.streaming p");
    await paragraph.evaluate(el => {
      getSelection().setBaseAndExtent(el.firstChild, 3, el.firstChild, 0);
      window.audit.setMarkdown("请选中这一段 https://example.com", true);
    });
    await paragraph.locator("a").waitFor();
    assert.deepEqual(await page.evaluate(() => {
      const s = getSelection();
      return [s.toString(), s.anchorOffset, s.focusOffset];
    }), ["请选中", 3, 0]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a streamed hostname can gain and lose the GitHub icon without losing link focus", async () => {
  const { context, page, errors } = await fixture("markdownCopy");
  try {
    const link = page.locator(".markdown-content a");
    for (const host of ["github.co", "github.com", "github.com.example.org"]) {
      const url = `https://${host}`;
      await page.evaluate(url => window.audit.setMarkdown(url, true), url);
      await page.getByRole("link", { name: url, exact: true }).waitFor();
      if (host === "github.co") await link.focus();
      assert.ok(await link.evaluate(el => el === document.activeElement));
      assert.equal(await link.evaluate(el => getComputedStyle(el, "::before").backgroundImage !== "none"), host === "github.com");
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a second streamed bold label at the wrap edge never flashes a line or shifts the first label", async () => {
  const { context, page, errors } = await fixture("markdownCopy", undefined, "no-preference");
  try {
    await page.evaluate(() => {
      const root = document.querySelector("#root");
      root.className = "chat-message-assistant";
      root.style.cssText = "width:360px;padding:0";
      window.audit.setMarkdown("**结论", true);
    });
    const first = page.locator(".markdown-content strong").first();
    await first.waitFor();
    const result = await first.evaluate(async label => {
      const p = label.parentElement;
      const root = document.querySelector("#root");
      const render = async (text, live = true) => {
        window.audit.setMarkdown(text, live);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      };
      const top = element => element.getBoundingClientRect().top - p.getBoundingClientRect().top;
      const firstTop = top(label);
      const base = "**结论：**建议保留，";
      await render(base);
      // Fit the first line exactly, so even one transient asterisk wraps.
      const range = new Range();
      range.selectNodeContents(p);
      root.style.width = `${Math.ceil(range.getBoundingClientRect().width) + 1}px`;
      const line = p.offsetHeight;
      const frames = [];
      for (const suffix of ["*", "**", "**风", "**风险", "**风险*", "**风险**", "**风险**需", "**风险**需确认"]) {
        await render(base + suffix, !suffix.endsWith("确认"));
        const second = p.querySelectorAll("strong")[1];
        frames.push({ height: p.offsetHeight, text: p.textContent, top: top(label), second: second && top(second) });
      }
      return { line, firstTop, frames, retained: label.isConnected };
    });
    assert.ok(result.retained);
    const { line, firstTop, frames } = result;
    assert.deepEqual(frames.map(f => f.height), [line, line, ...Array(6).fill(2 * line)]);
    assert.ok(frames.every(f => !f.text.includes("*") && f.top === firstTop), JSON.stringify(frames));
    assert.ok(frames.slice(2).every(f => f.second === firstTop + line), JSON.stringify(frames));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("streaming mixed prose keeps earlier glyphs on the same line as a path grows and prose resumes", async () => {
  const { context, page, errors } = await fixture("markdownCopy", undefined, "no-preference");
  try {
    const shifts = await page.evaluate(async () => {
      const root = document.querySelector("#root");
      root.className = "chat-message-assistant";
      root.style.cssText = "width:240px;padding:0";
      const base = "一个行内示例 `src/";
      const tail = "components/views/workbench/MainConversationView.tsx` 后续";
      let previous = [];
      const shifts = [];
      for (let i = 0; i <= tail.length; i++) {
        window.audit.setMarkdown(base + tail.slice(0, i), i !== tail.length);
        await new Promise(resolve => requestAnimationFrame(resolve));
        const code = root.querySelector("p code");
        const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
        const positions = [];
        for (let text = walker.nextNode(); text; text = walker.nextNode()) {
          for (let j = 0; j < text.length; j++) {
            const range = new Range();
            range.setStart(text, j);
            range.setEnd(text, j + 1);
            positions.push(range.getBoundingClientRect().top);
          }
        }
        // Growing the inline box can pull the single trailing glyph onto the
        // previous line when its end padding stops applying; that "anywhere"
        // wrap is intentional. Earlier glyphs must never re-segment.
        const limit = positions.length > previous.length ? previous.length - 1 : previous.length;
        if (previous.some((top, j) => j < limit && Math.abs(top - positions[j]) > 1)) shifts.push(code.textContent);
        previous = positions;
      }
      return shifts;
    });
    assert.deepEqual(shifts, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("streaming fenced code keeps its horizontal position across append and completion", async () => {
  const { context, page, errors } = await fixture("markdownCopy");
  try {
    const code = "```ts\nconst example = " + "x".repeat(320);
    await page.evaluate(code => window.audit.setMarkdown(code, true), code);
    const pre = page.locator(".markdown-content.streaming pre");
    const height = await pre.evaluate(el => { el.scrollLeft = 120; return el.offsetHeight; });
    for (const streaming of [true, false]) {
      await page.evaluate(({ code, streaming }) => window.audit.setMarkdown(code + ";" + (streaming ? "" : "\n```"), streaming), { code, streaming });
      const target = page.locator(`.markdown-content${streaming ? ".streaming" : ":not(.streaming)"} pre`).filter({ hasText: "xxx;" });
      assert.deepEqual(await target.evaluate(el => [el.scrollLeft, el.offsetHeight]), [120, height]);
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a corrected code block can remove a trailing blank line without leaving stale text", async () => {
  const { context, page, errors } = await fixture("markdownCopy");
  try {
    const code = page.locator("pre code");
    await page.evaluate(() => window.audit.setMarkdown("```text\nx\n\n\n\n```"));
    await page.waitForFunction(() => document.querySelector("pre code")?.textContent === "x\n\n\n");
    await page.evaluate(() => window.audit.setMarkdown("```text\nx\n\n\n```\n\nCorrected."));
    await page.getByText("Corrected.", { exact: true }).waitFor();
    assert.equal(await code.textContent(), "x\n\n");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Markdown task checkboxes replace only their own bullets and keep wrapped text aligned", async () => {
  const { context, page, errors } = await fixture("markdownCopy");
  try {
    const markdown = "- Parent\n  - [x] Nested\n\n- [ ] **" + "word ".repeat(60) + "end**\n\n1. Ordered";
    await page.evaluate(text => window.audit.setMarkdown(text), markdown);
    await page.locator(".markdown-content li strong").last().waitFor();
    const items = page.locator(".markdown-content li");
    const markers = await items.evaluateAll(nodes => nodes.map(node => getComputedStyle(node).listStyleType));
    assert.deepEqual(markers, ["disc", "none", "none", "decimal"]);
    const boxes = items.locator('input[type="checkbox"]');
    assert.deepEqual(await boxes.evaluateAll(nodes => nodes.map(box => [box.disabled, box.checked])), [[true, true], [true, false]]);
    const box = await boxes.last().boundingBox();
    const lines = await items.locator("strong").evaluate(el => Array.from(el.getClientRects(), rect => rect.x));
    assert.ok(lines.length > 1 && lines.every(x => x === lines[0]));
    assert.ok(box.x + box.width < lines[0]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Markdown workspace screenshots load through scoped POSTs, survive streaming and release URLs", { timeout: 30_000 }, async () => {
  const calls = [];
  const nextScope = deferred();
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  const { context, page, errors } = await fixture("markdownCopy", async (route, command, body) => {
    if (command !== "get_workspace_image") return false;
    calls.push({ ...body, method: route.request().method() });
    if (body.runId === "next-run") await nextScope.promise;
    if (body.path === "missing.png") await route.fulfill({ status: 400, json: { error: "File no longer exists" } });
    else await route.fulfill({ contentType: "image/png", body: png });
    return true;
  });
  try {
    const unexpectedGets = [];
    page.on("request", request => {
      if (request.method() === "GET" && new URL(request.url()).pathname.startsWith("/artifacts/")) unexpectedGets.push(request.url());
    });
    const markdown = '<img src="artifacts/user-preview-current/中文 space/01-main-menu.png" alt="Screenshot" width="1600">\n\n![Missing](missing.png)';
    await page.evaluate(markdown => {
      window.audit.revokedImages = [];
      const revoke = URL.revokeObjectURL.bind(URL);
      URL.revokeObjectURL = url => { window.audit.revokedImages.push(url); revoke(url); };
      window.audit.setImageScope("image-run", "image-execution");
      window.audit.setMarkdown(markdown, true);
    }, markdown);
    await page.waitForFunction(() => document.querySelector('.markdown-content img[src^="blob:"]')?.naturalWidth === 1);
    await page.getByRole("img", { name: "Unable to load image · Missing", exact: true }).waitFor();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], { runId: "image-run", executionId: "image-execution",
      path: "artifacts/user-preview-current/中文 space/01-main-menu.png", method: "POST" });
    const firstUrl = await page.locator('.markdown-content img').getAttribute("src");
    const bounds = await page.locator('.markdown-content img').evaluate(image => ({
      image: image.getBoundingClientRect().width, container: image.parentElement.getBoundingClientRect().width,
    }));
    assert.ok(bounds.image <= bounds.container, "screenshots fit the transcript width");
    for (const streaming of [true, false]) {
      await page.evaluate(({ markdown, streaming }) => window.audit.setMarkdown(markdown + "\n\nMore output.", streaming), { markdown, streaming });
      await page.waitForFunction(() => document.querySelector('.markdown-content img')?.naturalWidth === 1);
      assert.equal(await page.locator('.markdown-content img').getAttribute("src"), firstUrl);
    }
    assert.equal(calls.length, 2, "stream updates reuse mounted image resources");
    await page.evaluate(() => window.audit.setImageScope("next-run", "next-execution"));
    await waitFor(() => calls.some(call => call.runId === "next-run"));
    assert.equal(await page.locator('.markdown-content img[src^="blob:"]').count(), 0, "old scope cannot leak into the next conversation");
    assert.ok((await page.evaluate(() => window.audit.revokedImages)).includes(firstUrl));
    nextScope.resolve();
    await page.waitForFunction(() => document.querySelector('.markdown-content img')?.naturalWidth === 1);
    const nextUrl = await page.locator('.markdown-content img').getAttribute("src");
    assert.notEqual(nextUrl, firstUrl);
    await page.evaluate(() => window.audit.setMarkdownVisible(false));
    await page.waitForFunction(url => window.audit.revokedImages.includes(url), nextUrl);
    assert.deepEqual(unexpectedGets, []);
    assert.deepEqual(errors, []);
  } finally { nextScope.resolve(); await context.close(); }
});

test("streaming charts reserve space, hydrate once and reuse their size when joining a deck or reopening", async () => {
  const first = deferred(), reopen = deferred();
  let requests = 0;
  let png;
  const { context, page, errors } = await fixture("markdownCopy", async (route, command, body) => {
    if (command !== "get_workspace_image") return false;
    if (body.path === "chart.png") await (++requests === 1 ? first : reopen).promise;
    await route.fulfill({ contentType: "image/png", body: png });
    return true;
  }, "no-preference");
  try {
    png = Buffer.from(await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 600;
      canvas.height = 300;
      return canvas.toDataURL().split(",")[1];
    }), "base64");
    const source = "![Chart](chart.png)";
    await page.evaluate(source => {
      const root = document.querySelector("#root");
      root.style.cssText = "width: 360px; padding: 0";
      window.audit.settled = 0;
      root.addEventListener("pi-n:workspace-image-settled", () => window.audit.settled++);
      window.audit.setImageScope("chart-run", "chart-execution");
      window.audit.setMarkdown(source, true);
    }, source);
    const chart = page.locator('img[alt="Chart"]');
    const initial = await chart.evaluate(img => {
      window.audit.original = img;
      return [img.offsetWidth, img.offsetHeight];
    });
    assert.equal(initial[0], 360);
    assert.ok(initial[1] >= 180 && initial[1] <= 210, `landscape placeholder: ${initial}`);
    await page.evaluate(source => window.audit.setMarkdown(source + " first", true), source);
    await page.getByText("first", { exact: true }).waitFor();
    first.resolve();
    await page.waitForFunction(() => window.audit.settled === 1);
    await page.evaluate(source => window.audit.setMarkdown(source + " first result", true), source);
    await page.getByText("first result", { exact: true }).waitFor();
    assert.deepEqual(await chart.evaluate(img => [img === window.audit.original, img.offsetHeight,
      getComputedStyle(img).animationName, window.audit.settled]), [true, 180, "markdown-image-reveal", 1]);
    const pair = source + "\n\n![B](b.png)";
    await page.evaluate(pair => window.audit.setMarkdown(pair, true), pair);
    await page.waitForFunction(() => document.querySelector('img[alt="B"]')?.naturalWidth === 600);
    const handoff = await page.locator(".markdown-content").evaluate(async (root, pair) => {
      await new Promise(resolve => requestAnimationFrame(resolve));
      const before = root.offsetHeight;
      window.audit.setMarkdown(pair + "\n\n![C](c.png)", true);
      for (let i = 0; i < 30 && !root.querySelector(".markdown-image-stack"); i++) {
        await new Promise(resolve => requestAnimationFrame(resolve));
      }
      const animation = root.getAnimations()[0];
      const start = parseFloat(animation?.effect.getKeyframes()[0].minHeight);
      await animation?.finished;
      return { before, start, after: root.offsetHeight };
    }, pair);
    assert.ok(Math.abs(handoff.start - handoff.before) <= 1 && handoff.after < handoff.before, JSON.stringify(handoff));
    await page.locator('.markdown-image-stack[data-count="3"]').waitFor();
    assert.deepEqual(await chart.evaluate(img => [img.closest(".markdown-image-stack-card").style.getPropertyValue("--card-ratio"),
      img.hasAttribute("data-image-reveal")]), ["2", false]);
    assert.equal(requests, 1);
    await page.evaluate(() => window.audit.setMarkdownVisible(false));
    await chart.waitFor({ state: "detached" });
    await page.evaluate(source => { window.audit.setMarkdown(source); window.audit.setMarkdownVisible(true); }, source);
    await waitFor(() => requests === 2);
    assert.deepEqual(await chart.evaluate(img => [img.offsetWidth, img.offsetHeight]), [360, 180]);
    reopen.resolve();
    await page.waitForFunction(() => document.querySelector('img[alt="Chart"]')?.naturalWidth === 600);
    assert.deepEqual(await chart.evaluate(img => [img.offsetHeight, getComputedStyle(img).animationName]), [180, "none"]);
    assert.deepEqual(errors, []);
  } finally { first.resolve(); reopen.resolve(); await context.close(); }
});

test("large chart decks request only neighbors, limit concurrent decodes and hydrate a jumped-to card", async () => {
  const gate = deferred();
  const paths = [];
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  const { context, page, errors } = await fixture("markdownCopy", async (route, command, body) => {
    if (command !== "get_workspace_image") return false;
    paths.push(body.path);
    await gate.promise;
    await route.fulfill({ contentType: "image/png", body: png });
    return true;
  });
  try {
    await page.evaluate(() => {
      window.audit.setImageScope("deck-run");
      window.audit.setDeckSize = count => window.audit.setMarkdown(Array.from({ length: count }, (_, i) => `![${i}](${i}.png)`).join("\n\n"), true);
      window.audit.setDeckSize(8);
    });
    const deck = page.locator(".markdown-image-stack");
    await waitFor(() => paths.length >= 3);
    assert.deepEqual(new Set(paths), new Set(["0.png", "1.png", "2.png"]));
    await page.evaluate(() => window.audit.setDeckSize(12));
    await page.locator('.markdown-image-stack[data-count="12"]').waitFor();
    await deck.locator(".markdown-image-stack-dot").nth(6).evaluate(button => button.click());
    await page.waitForTimeout(80);
    assert.equal(paths.length, 3);
    gate.resolve();
    await page.waitForFunction(() => document.querySelector('.markdown-image-stack img[alt="6"]')?.naturalWidth === 1);
    await waitFor(() => paths.length >= 6);
    assert.deepEqual(new Set(paths.slice(3)), new Set(["5.png", "6.png", "7.png"]));
    await deck.hover();
    await deck.locator(".markdown-image-stack-expand").click();
    await page.waitForFunction(() => document.querySelector(".image-preview-counter")?.textContent === "7 / 12");
    assert.equal(paths.length, 12);
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

test("the deck context menu preview includes deferred cards without resetting keyboard navigation", async () => {
  const gate = deferred();
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  const { context, page, errors } = await fixture("markdownCopy", async (route, command, body) => {
    if (command !== "get_workspace_image") return false;
    if (body.path.startsWith("late")) await gate.promise;
    await route.fulfill({ contentType: "image/png", body: png });
    return true;
  });
  try {
    await page.evaluate(() => {
      window.audit.setImageScope("repeated-deck");
      window.audit.setMarkdown("![First](a.png)\n\n![Second](b.png)\n\n![Third](a.png)\n\n![Fourth](late1.png)\n\n![Fifth](late2.png)");
    });
    await page.waitForFunction(() => document.querySelectorAll('.markdown-image-stack img[src]:not([aria-busy])').length === 3);
    const deck = page.locator(".markdown-image-stack");
    await deck.locator(".markdown-image-stack-card.is-active").click({ button: "right" });
    await page.getByRole("menuitem", { name: "View full image" }).click();
    await page.locator(".image-preview-dialog").waitFor();
    await page.keyboard.press("ArrowLeft");
    await page.locator('.image-preview-full-img[alt="Third"]').waitFor();
    gate.resolve();
    await page.waitForFunction(() => document.querySelector(".image-preview-counter")?.textContent.endsWith(" / 5"));
    assert.equal(await page.locator(".image-preview-counter").textContent(), "3 / 5");
    assert.equal(await page.locator(".image-preview-full-img").getAttribute("alt"), "Third");
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

test("an HTML comment after a workspace image keeps the decoded image visible in both render modes", async () => {
  let requests = 0;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  const { context, page, errors } = await fixture("markdownCopy", async (route, command) => {
    if (command !== "get_workspace_image") return false;
    requests++;
    await route.fulfill({ contentType: "image/png", body: png });
    return true;
  });
  try {
    const source = "![Image](chart.png)";
    await page.evaluate(source => {
      window.audit.setImageScope("image-comment");
      window.audit.setMarkdown(source, true);
    }, source);
    const img = page.locator('img[alt="Image"]');
    await page.waitForFunction(() => document.querySelector('img[alt="Image"]')?.naturalWidth === 1);
    const url = await img.getAttribute("src");
    for (const text of [source + "\n\n<!-- hidden -->", source]) {
      await page.evaluate(async text => {
        window.audit.setMarkdown(text, true);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }, text);
      assert.equal(await img.getAttribute("src"), url);
    }
    assert.equal(requests, 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("chart decks handle missing scope and keep the selected duplicate when another slide resolves", async () => {
  const gate = deferred();
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  const { context, page, errors } = await fixture("markdownCopy", async (route, command, body) => {
    if (command !== "get_workspace_image") return false;
    if (body.path === "late.png") await gate.promise;
    await route.fulfill({ contentType: "image/png", body: png });
    return true;
  });
  try {
    await page.evaluate(() => window.audit.setMarkdown("![First](same.png)\n\n![Second](same.png)\n\n![Last](late.png)", true));
    const deck = page.locator(".markdown-image-stack");
    await deck.locator(".markdown-image-error").nth(2).waitFor({ state: "attached" });
    await page.evaluate(() => window.audit.setImageScope("duplicates"));
    await page.waitForFunction(() => document.querySelector('img[alt="Second"]')?.naturalWidth === 1);
    await deck.hover();
    await deck.locator(".markdown-image-stack-dot").nth(1).click();
    await deck.locator(".markdown-image-stack-expand").click();
    await page.getByText("2 / 2", { exact: true }).waitFor();
    gate.resolve();
    await page.waitForFunction(() => document.querySelector(".image-preview-counter")?.textContent.endsWith(" / 3"));
    assert.equal(await page.locator(".image-preview-counter").textContent(), "2 / 3");
    assert.equal(await page.locator(".image-preview-full-img").getAttribute("alt"), "Second");
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

test("a late portrait above the reader preserves the visible paragraph", async () => {
  const gate = deferred();
  let png;
  const { context, page, errors } = await fixture("markdownCopy", async (route, command) => {
    if (command !== "get_workspace_image") return false;
    await gate.promise;
    await route.fulfill({ contentType: "image/png", body: png });
    return true;
  }, "no-preference");
  try {
    png = Buffer.from(await page.evaluate(() => {
      const root = document.querySelector("#root");
      root.className = "chat-message-assistant";
      root.style.cssText = "width:360px;height:240px;padding:0;overflow-y:auto;overflow-anchor:none";
      window.audit.setImageScope("portrait-run");
      window.audit.setMarkdown("![Tall](tall.png)\n\n" + "Reading text.\n\n".repeat(40), true);
      const canvas = document.createElement("canvas");
      canvas.width = 600;
      canvas.height = 1200;
      return canvas.toDataURL().split(",")[1];
    }), "base64");
    const marker = page.locator(".markdown-content p").nth(12);
    const start = await marker.evaluate(p => {
      document.querySelector("#root").scrollTop = p.getBoundingClientRect().top - 40;
      return p.getBoundingClientRect().top;
    });
    gate.resolve();
    await page.waitForFunction(() => document.querySelector('img[alt="Tall"]')?.naturalHeight === 1200);
    const end = await marker.evaluate(p => p.getBoundingClientRect().top);
    assert.ok(Math.abs(end - start) <= 1, `reading position moved from ${start} to ${end}`);
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

async function trackWorkspaceImageResources(page) {
  await page.evaluate(() => {
    window.audit.createdImages = [];
    window.audit.revokedImages = [];
    window.audit.abortedImagePaths = [];
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    const originalFetch = window.fetch.bind(window);
    URL.createObjectURL = blob => { const url = create(blob); window.audit.createdImages.push(url); return url; };
    URL.revokeObjectURL = url => { window.audit.revokedImages.push(url); revoke(url); };
    window.fetch = (input, init) => {
      if (String(input).endsWith('/api/get_workspace_image')) {
        const { path } = JSON.parse(init.body);
        init.signal?.addEventListener('abort', () => window.audit.abortedImagePaths.push(path), { once: true });
      }
      return originalFetch(input, init);
    };
  });
}

test("Markdown releases removed workspace images while retaining displayed paths across streaming", { timeout: 30_000 }, async () => {
  const calls = [];
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  const { context, page, errors } = await fixture("markdownCopy", async (route, command, body) => {
    if (command !== 'get_workspace_image') return false;
    calls.push(body.path);
    await route.fulfill({ contentType: 'image/png', body: png });
    return true;
  });
  try {
    await trackWorkspaceImageResources(page);
    await page.evaluate(() => {
      window.audit.setImageScope('resource-run', 'resource-execution');
      window.audit.setMarkdown('![Keep](keep.png)\n\n![Duplicate](keep.png)\n\n![Remove](remove.png)', true);
    });
    await page.waitForFunction(() => [...document.querySelectorAll('.markdown-content img')].filter(image => image.naturalWidth === 1).length === 3);
    const keepUrl = await page.getByRole('img', { name: 'Keep', exact: true }).getAttribute('src');
    const removedUrl = await page.getByRole('img', { name: 'Remove', exact: true }).getAttribute('src');
    await page.evaluate(() => window.audit.setMarkdown('![Keep](keep.png)\n\nThe second image was removed.', true));
    await page.waitForFunction(url => window.audit.revokedImages.includes(url), removedUrl, { timeout: 3000 });
    assert.equal(await page.getByRole('img', { name: 'Keep', exact: true }).getAttribute('src'), keepUrl);
    assert.equal(await page.evaluate(url => window.audit.revokedImages.includes(url), keepUrl), false);
    assert.equal(calls.filter(path => path === 'keep.png').length, 1);
    await page.evaluate(() => window.audit.setMarkdown('![Keep](keep.png)\n\n![Remove](remove.png)', true));
    await page.waitForFunction(old => {
      const image = document.querySelector('img[alt="Remove"]');
      return image?.naturalWidth === 1 && image.src !== old;
    }, removedUrl);
    assert.equal(calls.filter(path => path === 'remove.png').length, 2);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Markdown cancels removed workspace-image requests and can load the path again", { timeout: 30_000 }, async () => {
  const release = deferred();
  const calls = [];
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  const { context, page, errors } = await fixture("markdownCopy", async (route, command, body) => {
    if (command !== 'get_workspace_image') return false;
    calls.push(body.path);
    await release.promise;
    await route.fulfill({ contentType: 'image/png', body: png });
    return true;
  });
  try {
    await trackWorkspaceImageResources(page);
    await page.evaluate(() => {
      window.audit.setImageScope('pending-image-run');
      window.audit.setMarkdown('![Pending](pending.png)', true);
    });
    await waitFor(() => calls.length === 1);
    await page.evaluate(() => window.audit.setMarkdown('The image was removed.', true));
    await page.waitForFunction(() => window.audit.abortedImagePaths.includes('pending.png'), null, { timeout: 3000 });
    release.resolve();
    await page.waitForTimeout(100);
    assert.deepEqual(await page.evaluate(() => window.audit.createdImages), []);
    await page.evaluate(() => window.audit.setMarkdown('![Pending](pending.png)', true));
    await page.waitForFunction(() => document.querySelector('img[alt="Pending"]')?.naturalWidth === 1);
    assert.equal(calls.length, 2);
    assert.deepEqual(errors, []);
  } finally { release.resolve(); await context.close(); }
});

test("Markdown retries a failed workspace image after its reference is removed and reintroduced", { timeout: 30_000 }, async () => {
  let calls = 0;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  const { context, page, errors } = await fixture("markdownCopy", async (route, command) => {
    if (command !== 'get_workspace_image') return false;
    if (++calls === 1) await route.fulfill({ status: 400, json: { error: 'Unavailable' } });
    else await route.fulfill({ contentType: 'image/png', body: png });
    return true;
  });
  try {
    await page.evaluate(() => {
      window.audit.setImageScope('image-retry-run');
      window.audit.setMarkdown('![Retry](retry.png)', true);
    });
    await page.getByRole('img', { name: 'Unable to load image · Retry', exact: true }).waitFor();
    await page.evaluate(() => window.audit.setMarkdown('Removed.'));
    await page.getByText('Removed.', { exact: true }).waitFor();
    await page.evaluate(() => window.audit.setMarkdown('![Retry](retry.png)', true));
    await page.waitForFunction(() => document.querySelector('img[alt="Retry"]')?.naturalWidth === 1);
    assert.equal(calls, 2);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

async function openImagePreview(page) {
  await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 640;
    canvas.height = 360;
    const url = canvas.toDataURL();
    window.audit.setMarkdown(`![First](${url})\n\n![Second](${url})`);
  });
  await page.locator('.markdown-content img[alt="First"]').click();
  const image = page.locator(".image-preview-full-img");
  await image.evaluate(img => img.decode());
  return image;
}

test("image preview focuses the dialog on click and highlights Close only after Tab", async () => {
  const { context, page, errors } = await fixture("markdownCopy");
  try {
    await openImagePreview(page);
    const dialog = page.locator(".image-preview-dialog");
    assert.ok(await dialog.evaluate(el => el === document.activeElement));
    await page.keyboard.press("Tab");
    assert.ok(await dialog.locator(".image-preview-close-btn").evaluate(el => el.matches(":focus-visible")));
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("image preview zoom follows the cursor, pans and resets on navigation or reopening", async () => {
  const { context, page, errors } = await fixture("markdownCopy");
  try {
    const image = await openImagePreview(page);
    const fit = await image.boundingBox();
    const clientX = fit.x + fit.width * 0.75, clientY = fit.y + fit.height / 2;
    const wheel = (deltaY, ctrlKey) => image.evaluate((img, init) => !img.dispatchEvent(
      new WheelEvent("wheel", { ...init, bubbles: true, cancelable: true })
    ), { clientX, clientY, deltaY, ctrlKey });
    assert.ok(await wheel(-60, true));
    const enlarged = await image.boundingBox();
    assert.ok(enlarged.width > fit.width);
    assert.ok(Math.abs(enlarged.x + enlarged.width * 0.75 - clientX) < 1);
    await page.mouse.move(clientX, clientY);
    await page.mouse.down();
    await page.mouse.move(clientX + 50, clientY + 20);
    await page.mouse.up();
    const panned = await image.boundingBox();
    assert.ok(Math.abs(panned.x - enlarged.x - 50) < 1 && Math.abs(panned.y - enlarged.y - 20) < 1);
    assert.ok(await wheel(1000, false));
    assert.deepEqual(await image.boundingBox(), fit);
    await image.dblclick();
    assert.equal((await image.boundingBox()).width, fit.width * 2);
    await page.locator(".image-preview-nav-btn.next").click();
    assert.equal(await image.getAttribute("alt"), "Second");
    assert.deepEqual(await image.boundingBox(), fit);
    await wheel(-100, false);
    assert.ok((await image.boundingBox()).width > fit.width);
    await image.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Download" }).waitFor();
    await page.keyboard.press("Escape");
    await page.locator(".image-preview-close-btn").click();
    await page.locator('.markdown-content img[alt="Second"]').click();
    assert.deepEqual(await image.boundingBox(), fit);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("image preview handles cumulative WebKit gestures and two-finger touchscreen pinches", async () => {
  const { context, page, errors } = await fixture("markdownCopy");
  try {
    const image = await openImagePreview(page);
    const fit = await image.boundingBox();
    const x = fit.x + fit.width / 2, y = fit.y + fit.height / 2;
    const canceled = await image.evaluate(img => {
      const gesture = (type, scale) => !img.dispatchEvent(Object.assign(
        new Event(type, { bubbles: true, cancelable: true }), { scale }));
      return [gesture("gesturestart", 1), gesture("gesturechange", 1.5),
        gesture("gesturechange", 2), gesture("gestureend", 2)];
    });
    assert.ok(canceled.every(Boolean));
    assert.equal((await image.boundingBox()).width, fit.width * 2);
    await image.dblclick();
    assert.deepEqual(await image.boundingBox(), fit);

    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 2 });
    const pinch = (type, radius, center = x) => cdp.send("Input.dispatchTouchEvent", {
      type, touchPoints: radius ? [{ x: center - radius, y, id: 1 }, { x: center + radius, y, id: 2 }] : [],
    });
    await pinch("touchStart", 50);
    await pinch("touchMove", 100, x + 30);
    const enlarged = await image.boundingBox();
    assert.ok(Math.abs(enlarged.width - fit.width * 2) < 1);
    assert.ok(Math.abs(enlarged.x + enlarged.width / 2 - (x + 30)) < 1);
    await pinch("touchMove", 40);
    await pinch("touchEnd");
    assert.deepEqual(await image.boundingBox(), fit);
    assert.equal(await page.evaluate(() => visualViewport.scale), 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Markdown image stack cards keep their individual aspect ratios when flipped and resized", async () => {
  const { context, page, errors } = await fixture("markdownCopy");
  try {
    await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      const images = [[80, 40], [40, 80], [40, 40]].map(([width, height]) => {
        canvas.width = width;
        canvas.height = height;
        return `![${width}x${height}](${canvas.toDataURL()})`;
      });
      window.audit.setMarkdown(images.join("\n\n"));
    });
    const stack = page.locator(".markdown-image-stack");
    await stack.waitFor();
    await stack.locator("img").evaluateAll(images => Promise.all(images.map(img => img.decode())));
    const checkCards = async () => {
      const cards = await stack.locator(".markdown-image-stack-card").evaluateAll(nodes => nodes.map(card => ({
        width: card.offsetWidth, height: card.offsetHeight,
        stageWidth: card.parentElement.clientWidth, stageHeight: card.parentElement.clientHeight,
      })));
      assert.equal(cards.length, 3);
      for (const [i, ratio] of [2, 0.5, 1].entries()) {
        const { width, height, stageWidth, stageHeight } = cards[i];
        assert.ok(Math.abs(width - height * ratio) <= 1, `card ${i}: ${width}x${height}`);
        assert.ok(width > 0 && width <= stageWidth && height <= stageHeight && height <= 460);
      }
    };
    await checkCards();
    await stack.press("ArrowRight");
    assert.equal(await stack.getAttribute("data-active-index"), "1");
    await checkCards();
    await page.setViewportSize({ width: 440, height: 800 });
    await checkCards();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Markdown stacks more than two consecutive images and flips through them on hover", { timeout: 30_000 }, async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  const { context, page, errors } = await fixture("markdownCopy", async (route, command, body) => {
    if (command !== "get_workspace_image") return false;
    if (body.path === "broken.png") await route.fulfill({ status: 400, json: { error: "Missing" } });
    else await route.fulfill({ contentType: "image/png", body: png });
    return true;
  });
  try {
    await page.evaluate(() => {
      window.audit.setImageScope("stack-run");
      window.audit.setMarkdown("![One](a.png)\n\n![Two](b.png)");
    });
    await page.waitForFunction(() => [...document.querySelectorAll(".markdown-content img")].filter(i => i.naturalWidth === 1).length === 2);
    assert.equal(await page.locator(".markdown-image-stack").count(), 0, "two images stay unstacked");

    await page.evaluate(() => {
      window.audit.setMarkdown([
        "Gallery:",
        "![Alpha](a.png)",
        "![Beta](b.png)",
        "![Gamma](c.png)",
        "![Delta](d.png)",
      ].join("\n"));
    });
    const stack = page.locator(".markdown-image-stack");
    await stack.waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll(".markdown-image-stack img")].filter(i => i.naturalWidth === 1).length === 4);
    assert.equal(await stack.getAttribute("data-count"), "4");
    assert.equal(await stack.getAttribute("data-browse"), "false");
    assert.equal(await stack.getAttribute("data-active-index"), "0");

    await stack.hover();
    await page.waitForFunction(() => document.querySelector(".markdown-image-stack")?.getAttribute("data-browse") === "true");

    await stack.locator(".markdown-image-stack-nav.next").click();
    assert.equal(await stack.getAttribute("data-active-index"), "1");

    await stack.locator(".markdown-image-stack-nav.prev").click();
    assert.equal(await stack.getAttribute("data-active-index"), "0");

    // Click the peeking right-wing card to flip forward.
    const wing = stack.locator('.markdown-image-stack-card[data-slot="1"]');
    const bounds = await wing.boundingBox();
    await wing.click({ position: { x: bounds.width - 12, y: 60 } });
    assert.equal(await stack.getAttribute("data-active-index"), "1");

    // Jump via pagination dot and flip with keyboard arrow.
    await stack.locator(".markdown-image-stack-dot").nth(3).click();
    assert.equal(await stack.getAttribute("data-active-index"), "3");
    await stack.focus();
    await page.keyboard.press("ArrowLeft");
    assert.equal(await stack.getAttribute("data-active-index"), "2");

    // Open fullscreen lightbox from the stack and close it.
    await stack.locator(".markdown-image-stack-expand").click();
    await page.locator(".image-preview-dialog").waitFor();
    assert.equal(await page.locator(".image-preview-counter").textContent(), "3 / 4");
    await page.keyboard.press("Escape");
    await page.locator(".image-preview-dialog").waitFor({ state: "detached" });

    // A failed workspace image inside a stack renders its error fallback cleanly without crashing React.
    await page.evaluate(() => {
      window.audit.setMarkdown("![Alpha](a.png)\n\n![Broken](broken.png)\n\n![Gamma](c.png)");
    });
    await page.getByRole("img", { name: "Unable to load image · Broken", exact: true }).waitFor();
    assert.equal(await stack.getAttribute("data-count"), "3");

    // Leaving hover returns to resting stacked state.
    await page.mouse.move(1, 1);
    await page.evaluate(() => (document.activeElement instanceof HTMLElement) && document.activeElement.blur());
    await page.waitForFunction(() => document.querySelector(".markdown-image-stack")?.getAttribute("data-browse") === "false");

    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("agent prose shares the full conversation column with code and screenshots and fits split panes", async () => {
  const { context, page, errors } = await fixture("markdownCopy");
  try {
    const path = "src/components/views/workbench/MainConversationView.tsx";
    const markdown = ["## 验证结果", "**结论：**建议保留。", `查看 [\`${path}\`](${path})。`, "### 范围",
      "- 第一项\n- 第二项", "1. 步骤一\n2. 步骤二", "> 说明", "##### 备选方案", "###### 注意事项",
      "![Screenshot](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=)",
      `\`\`\`text\n${path}\n\`\`\``].join("\n\n");
    for (const streaming of [true, false]) {
      await page.evaluate(({ markdown, streaming }) => {
        const root = document.querySelector("#root");
        root.className = streaming ? "chat-bubble-assistant" : "chat-message-assistant";
        root.style.cssText = "width:800px; padding:0";
        window.audit.setMarkdown(markdown, streaming);
      }, { markdown, streaming });
      await page.locator(`.markdown-content${streaming ? ".streaming" : ":not(.streaming)"} h6`).waitFor();
      const metrics = await page.locator(".markdown-content").evaluate(root => {
        const style = selector => getComputedStyle(root.querySelector(selector));
        const code = root.querySelector("p code");
        const range = document.createRange();
        range.selectNodeContents(code);
        return {
          widths: [...root.querySelectorAll(".markdown-blocks-host > :is(h2,h3,h5,h6,p:not(:has(img)),ul,ol,blockquote)")].map(el => el.offsetWidth),
          image: root.querySelector("img").parentElement.offsetWidth,
          block: [root.querySelector(".code-block-wrapper").offsetWidth, style("pre code").fontSize],
          body: [style("p").fontSize, style("p").fontWeight, style("p").lineHeight, style("p").marginBottom],
          listRowSpacing: [...root.querySelectorAll("ul, ol")].map(list => {
            const [first, second] = list.children;
            return second.getBoundingClientRect().top - first.getBoundingClientRect().top;
          }),
          headings: [style("h2").marginTop, style("h3").marginTop, style("h3").marginBottom, style("h5").fontSize, style("h6").fontWeight],
          label: root.querySelector("p strong").textContent,
          inline: [style("p code").fontSize, style("p code").fontWeight, style("p code").backgroundColor, code.parentElement.textContent, range.toString()],
          softBreaks: [!!code.querySelector("wbr"), !!root.querySelector("pre wbr")],
        };
      });
      assert.deepEqual(metrics.widths, Array(9).fill(800));
      assert.equal(metrics.image, 800);
      assert.deepEqual(metrics.block, [800, "13px"]);
      assert.deepEqual(metrics.body, ["14px", "500", "22px", "10px"]);
      assert.deepEqual(metrics.listRowSpacing, [24, 24]);
      assert.deepEqual(metrics.headings, ["0px", "20px", "8px", "14px", "600"]);
      assert.equal(metrics.label, "结论：");
      assert.deepEqual(metrics.inline, ["13px", "400", "rgb(242, 242, 242)", `查看 ${path}。`, path]);
      assert.deepEqual(metrics.softBreaks, [true, false]);
      const split = await page.locator(".markdown-content").evaluate(root => {
        document.querySelector("#root").style.width = "360px";
        return [root.querySelector("p").offsetWidth, root.scrollWidth, root.querySelector(".code-block-wrapper").offsetWidth];
      });
      assert.deepEqual(split, [360, 360, 360]);
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Markdown tables keep neutral headers, alignment, measurements and the reader's column while streaming", async () => {
  const { context, page, errors } = await fixture("markdownCopy");
  try {
    const markdown = [
      "| 变更范围 | 状态 | 成功率 | 耗时 | 大小 | 数据 | 说明 |",
      "| :--- | :---: | ---: | ---: | ---: | ---: | --- |",
      "| `src/components/views/workbench/MainConversationView.tsx` | 通过 | 98.6% | `123.4ms` | **1,024 MB** | -22.338 | 需要复核长文本在分屏下的表现 |",
    ].join("\n");
    await page.evaluate(header => {
      const root = document.querySelector("#root");
      root.className = "chat-message-assistant";
      root.style.cssText = "width:360px; padding:0";
      window.audit.setMarkdown(header + "\n| :--- | :", true);
    }, markdown.split("\n")[0]);
    const region = page.locator(".markdown-table-scroll");
    await region.locator("th").nth(6).waitFor();
    await region.evaluate(el => { window.audit.header = el.querySelector("thead"); });
    await page.evaluate(md => window.audit.setMarkdown(md.slice(0, md.lastIndexOf("\n") + 2), true), markdown);
    await region.locator("tbody tr").waitFor();
    assert.equal(await region.locator("table").evaluate(el => getComputedStyle(el).tableLayout), "auto");
    await page.evaluate(markdown => window.audit.setMarkdown(markdown, true), markdown);
    await region.getByText("通过", { exact: true }).waitFor();
    assert.ok(await region.evaluate(el => el.querySelector("thead") === window.audit.header));
    await page.getByRole("group", { name: "Horizontally scrollable table" }).waitFor();
    const layout = await region.evaluate(wrapper => {
      const table = wrapper.querySelector("table");
      const data = table.rows[1].cells;
      const lines = [2, 3, 4, 5].map(index => {
        const range = document.createRange();
        range.selectNodeContents(data[index].firstElementChild ?? data[index]);
        return range.getClientRects().length;
      });
      return {
        localOverflow: wrapper.scrollWidth > wrapper.clientWidth && wrapper.parentElement.scrollWidth === wrapper.offsetWidth,
        radius: getComputedStyle(wrapper).borderRadius,
        table: [getComputedStyle(table).display, getComputedStyle(table).fontSize, getComputedStyle(data[2]).fontVariantNumeric],
        alignment: [...table.rows].map(row => [...row.cells].map(cell => getComputedStyle(cell).textAlign)),
        lines, pathWidth: data[0].offsetWidth, explanationWidth: data[6].offsetWidth,
      };
    });
    assert.ok(layout.localOverflow, "wide data must not widen the transcript");
    assert.equal(layout.radius, "11px");
    assert.deepEqual(layout.table, ["table", "13px", "tabular-nums"]);
    const alignment = ["left", "center", "right", "right", "right", "right", "left"];
    assert.deepEqual(layout.alignment, [alignment, alignment]);
    assert.deepEqual(layout.lines, [1, 1, 1, 1]);
    assert.ok(layout.pathWidth >= 150 && layout.explanationWidth >= 150, "paths and prose should not become vertical strips");
    for (const accent of ["blue", "black"]) {
      const color = await region.locator("th").first().evaluate((header, accent) => {
        document.documentElement.dataset.accentColor = accent;
        return getComputedStyle(header).backgroundColor;
      }, accent);
      assert.equal(color, "rgb(252, 252, 252)", `${accent} accent: table header should match the conversation surface`);
    }
    assert.equal(await region.getAttribute("tabindex"), "0");
    await region.focus();
    await region.evaluate(el => {
      el.scrollLeft = 100;
      window.audit.firstRow = el.querySelector("tbody tr");
      const text = window.audit.firstRow.cells[1].firstChild;
      window.getSelection().setBaseAndExtent(text, 0, text, 2);
    });
    const updated = markdown + "\n| `App.tsx` | 警告 | 82.6% | 10.5 ms | 14 KB | 1,222.324 | 有 3 项需确认 |";
    for (const streaming of [true, false]) {
      await page.evaluate(({ updated, streaming }) => window.audit.setMarkdown(updated, streaming), { updated, streaming });
      await page.locator(`.markdown-content${streaming ? ".streaming" : ":not(.streaming)"} tbody tr:nth-child(2)`).waitFor();
      assert.deepEqual(await region.evaluate(el => [el.scrollLeft, el === document.activeElement,
        el.querySelector("tbody tr") === window.audit.firstRow, window.getSelection().toString()]), [100, true, true, "通过"]);
      assert.equal(await region.locator("table").evaluate(table => getComputedStyle(table).tableLayout), "fixed");
    }
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction(() => document.querySelector(".markdown-table-scroll").scrollLeft > 100);
    await page.evaluate(() => { document.querySelector("#root").style.width = "800px"; });
    await page.waitForFunction(() => !document.querySelector(".markdown-table-scroll").hasAttribute("tabindex"));
    assert.equal(await region.locator("table").evaluate(el => getComputedStyle(el).tableLayout), "auto");
    assert.deepEqual(await region.evaluate(el => [el.offsetWidth, el.scrollWidth, el.clientWidth, el.querySelector("table").offsetWidth]), [800, 798, 798, 798]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("long streaming table updates keep earlier columns and append rows in order", async () => {
  const { context, page, errors } = await fixture("markdownCopy");
  try {
    const initial = "| 名称 | 状态 | 进度 | 耗时 | 说明 |\n| --- | --- | ---: | ---: | --- |\n" +
      "| 主任务 | 通过 | 99% | 12 ms | 正常 |\n".repeat(100) + "| 追加 | 通过 | 100% | 14 ms | 新";
    await page.evaluate(md => {
      document.querySelector("#root").style.cssText = "width:640px;padding:0";
      window.audit.setMarkdown(md, true);
    }, initial);
    const table = page.locator("table");
    const widths = table => [...table.rows[0].cells].map(cell => cell.offsetWidth);
    const before = await table.evaluate(widths);
    const completed = initial + "增说明内容".repeat(20) + " |\n| 第二项 | 剩余 | 0% | 0 ms | 等待 |";
    await page.evaluate(md => window.audit.setMarkdown(md, true), completed);
    await table.locator("tbody tr:nth-child(102)").waitFor();
    assert.deepEqual(await table.evaluate(widths), before);
    const height = await table.evaluate(el => el.offsetHeight);
    await page.evaluate(md => window.audit.setMarkdown(md, false), completed);
    await page.locator(".markdown-content:not(.streaming) table").waitFor();
    assert.deepEqual(await table.evaluate(widths), before);
    assert.equal(await table.evaluate(el => el.offsetHeight), height);
    assert.equal(await table.locator("tr").last().locator("td").first().textContent(), "第二项");
    assert.equal(await table.locator("tbody tr:nth-child(101) td").last().textContent(), "新" + "增说明内容".repeat(20));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Markdown tables keep inline code unboxed without changing prose or fenced code", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("markdownCopy");
  try {
    const markdown = [
      "Outside table: `P6_006_v1`.", "",
      "| `Profile` | Net (USDT) | 核心失败原因 |",
      "| --- | --- | --- |",
      "| `P6_006_v1` | `-22.338` | 三组均亏（**`long -6.029`**）；[`h03`](https://example.com) `8` 条硬风险 |",
      "", "```text", "P6_006_v1", "```",
    ].join("\n");
    await page.evaluate(markdown => {
      document.documentElement.dataset.accentColor = "black";
      window.audit.setMarkdown(markdown);
    }, markdown);
    await page.locator(".markdown-content table").waitFor();

    for (const shell of ["", "chat-message-assistant", "transcript-message-bubble", "thinking-card-body"]) {
      await page.evaluate(shell => {
        document.querySelector("#root").className = shell;
        document.querySelector(".markdown-content").classList.toggle("thinking-markdown", shell === "thinking-card-body");
      }, shell);
      const appearance = await page.locator(".markdown-content").evaluate(markdown => {
        const style = element => {
          const css = getComputedStyle(element);
          return {
            background: css.backgroundColor, border: css.borderTopWidth,
            radius: css.borderTopLeftRadius, padding: css.padding,
            font: css.fontFamily, color: css.color,
          };
        };
        return {
          cells: [...markdown.querySelectorAll("table code")].map(code => ({
            ...style(code), surroundingColor: getComputedStyle(code.parentElement).color,
          })),
          prose: style(markdown.querySelector("p code")),
          blockText: markdown.querySelector("pre code").textContent,
        };
      });
      assert.equal(appearance.cells.length, 6);
      for (const cell of appearance.cells) {
        assert.equal(cell.background, "rgba(0, 0, 0, 0)", `${shell}: no inline card background`);
        assert.equal(cell.border, "0px", `${shell}: no inline card border`);
        assert.equal(cell.radius, "0px");
        assert.equal(cell.padding, "0px", `${shell}: no extra inset around table values`);
        assert.equal(cell.color, cell.surroundingColor);
        assert.equal(cell.font, appearance.prose.font, "keep code in the shared monospace font");
      }
      assert.notEqual(appearance.prose.background, "rgba(0, 0, 0, 0)", `${shell}: prose inline code keeps its chip background`);
      assert.notEqual(appearance.prose.padding, "0px", "prose inline code keeps its chip padding");
      assert.notEqual(appearance.prose.radius, "0px", "prose inline code keeps its chip radius");
      assert.equal(appearance.blockText, "P6_006_v1\n");
      assert.equal(await page.locator(".code-copy-btn").count(), 1, "fenced code keeps its copy control");
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Markdown block copy controls copy only their current code and recover from clipboard denial", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("markdownCopy");
  try {
    await page.evaluate(() => {
      window.audit.copies = [];
      const originalExecCommand = document.execCommand?.bind(document);
      document.execCommand = (command, ...args) => {
        if (command === "copy" && window.audit.rejectCopy) return false;
        return originalExecCommand ? originalExecCommand(command, ...args) : false;
      };
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        writeText: async text => {
          if (window.audit.rejectCopy) throw new Error("Clipboard denied");
          window.audit.copies.push(text);
        },
      } });
    });
    const buttons = page.locator(".code-copy-btn");
    assert.equal(await buttons.count(), 2);
    assert.equal(await page.locator("p .code-copy-btn").count(), 0);
    await buttons.first().locator("svg.code-copy-icon").click();
    await page.waitForFunction(() => document.querySelector(".code-copy-btn").classList.contains("copied"));
    assert.equal(await buttons.first().getAttribute("aria-label"), "Copied");
    assert.deepEqual(await page.evaluate(() => window.audit.copies), ['printf "<tag> & 中文"\npwd\n']);
    await buttons.last().focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.audit.copies.length === 2);
    assert.equal(await page.evaluate(() => window.audit.copies.at(-1)), 'print("second")\n');

    await page.evaluate(() => window.audit.setMarkdown("```sh\necho streaming", true));
    await page.waitForFunction(() => document.querySelectorAll(".code-copy-btn").length === 1);
    assert.equal(await buttons.count(), 1);
    await buttons.first().click();
    await page.waitForFunction(() => window.audit.copies.length === 3);
    assert.equal(await page.evaluate(() => window.audit.copies.at(-1)), "echo streaming\n");
    await buttons.first().focus();
    await page.evaluate(() => window.audit.setMarkdown("```sh\necho streaming updated\n```\n\nNext paragraph", true));
    await page.waitForFunction(() => document.querySelector("pre code")?.textContent === "echo streaming updated\n");
    assert.ok(await buttons.first().evaluate(el => el === document.activeElement), "finishing the block must keep copy focus");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.audit.copies.length === 4);
    assert.equal(await page.evaluate(() => window.audit.copies.at(-1)), "echo streaming updated\n");

    await page.evaluate(() => {
      window.audit.setMarkdown("```\nretry after denial\n```");
      window.audit.rejectCopy = true;
    });
    await buttons.first().click();
    assert.equal(await buttons.first().getAttribute("aria-label"), "Copy to clipboard");
    assert.equal(await page.evaluate(() => window.audit.copies.length), 4);
    await page.evaluate(() => { window.audit.rejectCopy = false; });
    await buttons.first().click();
    await page.waitForFunction(() => window.audit.copies.length === 5);
    assert.equal(await page.evaluate(() => window.audit.copies.at(-1)), "retry after denial\n");
    await page.waitForFunction(() => !document.querySelector(".code-copy-btn").classList.contains("copied"));
    assert.equal(await buttons.first().getAttribute("aria-label"), "Copy to clipboard");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Markdown long code blocks reserve horizontal scroll inside the card from first render and react to resize", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("markdownCopy");
  try {
    const longLine = "Search the live web and return the most relevant URLs and content. ".repeat(8);
    await page.evaluate(longLine => {
      window.audit.setMarkdown(`\`\`\`text\n${longLine}\n\`\`\`\n\n\`\`\`bash\npwd\n\`\`\``, false);
    }, longLine);
    const longBlock = page.locator(".code-block-wrapper pre").filter({ hasText: longLine.trim() });
    await longBlock.waitFor();
    const initial = await page.evaluate(() => [...document.querySelectorAll(".code-block-wrapper")].map(wrapper => {
      const pre = wrapper.querySelector("pre");
      const wr = wrapper.getBoundingClientRect();
      const pr = pre.getBoundingClientRect();
      const ws = getComputedStyle(wrapper);
      const ps = getComputedStyle(pre);
      return {
        overflowAttr: wrapper.getAttribute("data-overflow-x"),
        wrapperOverflow: ws.overflow,
        preOverflowX: ps.overflowX,
        preOverflowY: ps.overflowY,
        preInsideWrapper: pr.bottom <= wr.bottom + 0.5 && pr.top >= wr.top - 0.5,
      };
    }));
    assert.equal(initial[0].overflowAttr, "true", "overflowing code block must synchronously reserve horizontal scroll");
    assert.equal(initial[0].wrapperOverflow, "hidden");
    assert.equal(initial[0].preOverflowX, "scroll");
    assert.equal(initial[0].preOverflowY, "hidden");
    assert.equal(initial[0].preInsideWrapper, true);
    assert.equal(initial[1].overflowAttr, null, "short code block should not reserve an empty horizontal scrollbar");
    assert.equal(initial[1].preOverflowX, "auto");
    assert.equal(initial[1].preOverflowY, "hidden");
    assert.equal(initial[1].preInsideWrapper, true);

    // Sample the painted scrollbar at rest, away from the code above it.
    const screenshot = await longBlock.screenshot({ scale: "css" });
    const hasVisibleThumb = await page.evaluate(async png => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width - 8;
      canvas.height = 6;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image, -4, canvas.height - image.height + 2);
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      return pixels.some((channel, i) => i % 4 === 0 && channel >= 96);
    }, screenshot.toString("base64"));
    assert.ok(hasVisibleThumb, "the horizontal scrollbar thumb stands out against the dark block");

    // Narrowing the viewport until the short line overflows must promote it,
    // and widening it again must restore the compact state.
    await page.evaluate(() => {
      window.audit.setMarkdown("```bash\necho medium_length_command_for_resize_test\n```", false);
      const root = document.querySelector(".markdown-content");
      root.style.width = "160px";
    });
    await page.waitForFunction(() => document.querySelector(".code-block-wrapper")?.getAttribute("data-overflow-x") === "true");
    await page.evaluate(() => {
      const root = document.querySelector(".markdown-content");
      root.style.width = "640px";
    });
    await page.waitForFunction(() => document.querySelector(".code-block-wrapper")?.getAttribute("data-overflow-x") === null);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

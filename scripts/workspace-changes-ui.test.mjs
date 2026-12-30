import { fixtureFileChanges } from "./fixtures/current-api.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { expect } from "@playwright/test";
import { registerWorkspaceChanges, expectClosed, filePaths, defaultDiffFor, changesResult } from "./fixtures/workspace-changes-ui.mjs";

const { fixture, ui } = registerWorkspaceChanges(import.meta.url);

for (const mode of ["serial", "node"]) {
  test(`Markdown file references preview unchanged files in the ${mode} review pane`, async () => {
    const text = ["- [main.rs](/project/src/main.rs#L538)", "- `docs/guide.md:7`", "- Button.tsx (line 12)",
      "", "[web.ts](https://example.org/web.ts) `value.map` `../outside.ts`", "", "```ts", "sample.ts", "```"].join("\n");
    const content = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n";
    const bytes = Buffer.byteLength(content);
    const { page, context, errors } = await fixture(`${mode}&settled=1&bytes=${bytes}`, undefined, () => changesResult([]),
      body => ({ runId: body.runId, executionId: body.executionId, startOffset: 0, nextOffset: bytes, totalBytes: bytes,
        complete: true, status: "completed", content }));
    try {
      const requests = [];
      let revised = false;
      await page.route("**/api/get_workspace_file_preview", async route => {
        const body = route.request().postDataJSON();
        requests.push(body);
        const path = body.path.replace(/^\/project\//, "");
        // Growing the file shifts the 300-line preview window around line 538.
        const lines = Array.from({ length: revised ? 850 : 550 }, (_, i) => `let n = ${i + 1};`);
        if (revised) lines[537] = "let revised = true;";
        await route.fulfill({ json: { result: { path, content: lines.join("\r\n") } } }).catch(() => {});
      });
      const links = page.locator(".markdown-file-link");
      await expect(links).toHaveCount(3);
      await expect(page.locator(".markdown-file-link[title]")).toHaveCount(0);
      await expect(links.first()).toHaveAccessibleDescription("/project/src/main.rs:538");
      await expect(links.first()).toHaveText("main.rs (line 538)");
      assert.deepEqual(requests, []);
      await links.first().click();
      const preview = page.getByTestId("workspace-file-preview");
      const active = preview.locator('[aria-current="location"]');
      await expect(active).toHaveAttribute("data-line", "538");
      await expect(active).toBeInViewport();
      await expect(active.locator(".diff-tok-keyword")).toHaveText("let");
      await expect(preview.locator(".diff-line")).toHaveCount(300);
      assert.partialDeepStrictEqual(requests.at(-1), { runId: "changes-run", path: "/project/src/main.rs", executionId: "execution" });
      revised = true;
      await links.first().click();
      await expect(active.locator(".diff-line-code")).toHaveText("let revised = true;");
      await expect(active).toBeInViewport();
      await links.nth(1).press("Enter");
      await expect(active).toHaveAttribute("data-line", "7");
      assert.equal(requests.at(-1).path, "docs/guide.md");
      await preview.getByRole("button", { name: "File changes" }).click();
      await expect(page.getByTestId("workspace-changes-panel")).toContainText("No file changes to show");
      await links.last().click();
      await expect(active).toHaveAttribute("data-line", "12");
      await preview.getByRole("button", { name: "Close file preview" }).click();
      await expect(page.getByTestId("workspace-changes-panel")).toBeVisible();
      await page.getByTestId("workspace-changes-close").click();
      await expect(preview).toHaveCount(0);
      assert.deepEqual(await page.evaluate(() => window.changesAudit.openRequests), []);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("Markdown opens as a document, toggles source locally and keeps the matched diff available", async () => {
  const { page, context, errors } = await fixture("planner&cards=1", undefined, () => changesResult(["docs/Guide.MARKDOWN"]));
  try {
    const requests = [];
    await page.route("**/api/get_workspace_file_preview", route => {
      const { path } = route.request().postDataJSON();
      requests.push(path);
      const content = path === "docs/Guide.MARKDOWN"
        ? "# Guide\r\n\r\nRead **this**. [Next](./next.md) [Jump](#more-info)\r\n\r\n| Key | Value |\n| --- | --- |\n| A | B |\n\n```js\nlet a = 1;\n```\n\n" + "Text\n\n".repeat(40) + "## More info"
        : "# Next page";
      return route.fulfill({ json: { result: { path, content } } });
    });
    await page.evaluate(() => window.changesAudit.setPlannerItems([
      { id: "doc", type: "text", role: "assistant", status: "success", content: "Guide.MARKDOWN" },
    ]));
    await page.getByRole("link", { name: "Guide.MARKDOWN" }).click();
    const preview = page.getByTestId("workspace-file-preview");
    const reader = preview.getByRole("article", { name: "Markdown reader" });
    await expect(reader.getByRole("heading", { name: "Guide" })).toBeInViewport();
    await expect(reader.locator("strong")).toHaveText("this");
    await expect(reader.getByRole("cell", { name: "B" })).toBeVisible();
    await expect(reader.locator("pre code")).toHaveText("let a = 1;");
    await expect(preview.locator(".diff-line")).toHaveCount(0);
    assert.equal(requests.at(-1), "docs/Guide.MARKDOWN");
    const initialReads = requests.length;
    await preview.getByRole("button", { name: "View source" }).click();
    await expect(preview.locator('[data-line="1"] .diff-line-code')).toHaveText("# Guide");
    await preview.getByRole("button", { name: "Open Markdown reader" }).click();
    await expect(reader).toBeVisible();
    assert.equal(requests.length, initialReads, "switching views reuses the loaded document");
    await reader.getByRole("link", { name: "Jump" }).click();
    await expect(reader.getByRole("heading", { name: "More info" })).toBeInViewport();
    assert.equal(new URL(page.url()).hash, "");
    await reader.getByRole("link", { name: "Next" }).press("Enter");
    await expect(reader.getByRole("heading", { name: "Next page" })).toBeVisible();
    assert.equal(requests.at(-1), "docs/next.md");
    await page.getByRole("link", { name: "Guide.MARKDOWN" }).click();
    await expect(reader.getByRole("heading", { name: "Guide" })).toBeVisible();
    await preview.getByRole("button", { name: "File changes" }).click();
    await expect(page.locator('[data-file-path="docs/Guide.MARKDOWN"]').getByTestId("changed-file-diff")).toBeInViewport();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Markdown links use the node's own change scope for lookup and diff", async () => {
  const text = "legacy.ts other.ts";
  const content = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n";
  const bytes = Buffer.byteLength(content);
  const diffs = [];
  const { page, context, errors } = await fixture(`node&settled=1&bytes=${bytes}`, undefined,
    body => changesResult(body.executionIds ? ["src/legacy.ts"] : ["other.ts"]),
    body => ({ runId: body.runId, executionId: body.executionId, startOffset: 0, nextOffset: bytes, totalBytes: bytes,
      complete: true, status: "completed", content }), "networkidle",
    body => { diffs.push(body); return defaultDiffFor(body); });
  try {
    await page.route("**/api/get_workspace_file_preview", route => route.fulfill({ json: { result: {
      path: route.request().postDataJSON().path, content: "not changed here",
    } } }));
    const links = page.locator(".markdown-file-link");
    await links.first().click();
    await expect(page.getByTestId("changed-file-diff")).toBeInViewport();
    assert.partialDeepStrictEqual(diffs.at(-1), { path: "src/legacy.ts", executionIds: ["execution"] });
    await links.last().click();
    await expect(page.getByTestId("workspace-file-preview")).toContainText("not changed here");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Markdown references reveal the matching conversation diff, including another page, without previewing", async () => {
  const paths = [...Array.from({ length: 65 }, (_, i) => `src/a${100 + i}.ts`), "src/target.ts"];
  const previews = [];
  const { page, context, errors } = await fixture("planner&cards=1", undefined, () => changesResult(paths));
  try {
    await page.route("**/api/get_workspace_file_preview", route => {
      const { path } = route.request().postDataJSON();
      previews.push(path);
      return route.fulfill({ json: { result: { path, content: "unmodified" } } });
    });
    await page.evaluate(() => window.changesAudit.setPlannerItems([
      { id: "ref", type: "text", role: "assistant", status: "success",
        content: "src/a159.ts [Target](/project/src/target.ts#L5) `target.ts` [Outside](/elsewhere/src/target.ts)" },
    ]));
    const links = page.locator(".markdown-file-link");
    await links.first().click();
    const panel = page.getByTestId("workspace-changes-panel");
    const row = panel.locator('[data-file-path="src/a159.ts"]');
    await expect(row.getByTestId("changed-file-diff")).toBeInViewport({ ratio: 0.7 });
    await row.locator(".changed-file-row").click();
    await expect(row.getByTestId("changed-file-diff")).toHaveCount(0);
    await links.first().press("Enter");
    await expect(row.getByTestId("changed-file-diff")).toBeVisible();
    const target = panel.locator('[data-file-path="src/target.ts"]');
    for (const index of [1, 2]) {
      await links.nth(index).click();
      await expect(target.getByTestId("changed-file-diff")).toBeInViewport();
      await expect(row.locator(".changed-file-row")).toHaveAttribute("aria-expanded", "true");
      await target.locator(".changed-file-row").click();
    }
    assert.deepEqual(previews, []);
    await expect(panel.getByTestId("changed-file-item")).toHaveCount(60);
    await panel.getByTestId("workspace-changes-load-more").click();
    await expect.poll(() => filePaths(page)).toEqual(paths);
    await links.last().click();
    await expect(page.getByTestId("workspace-file-preview")).toContainText("unmodified");
    assert.deepEqual([...new Set(previews)], ["/elsewhere/src/target.ts"]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("A later Markdown click supersedes an in-flight lookup and removed off-page rows disappear", { timeout: 20_000 }, async () => {
  const prefix = Array.from({ length: 60 }, (_, i) => `src/a${100 + i}.ts`);
  let tail = "src/last.ts";
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { page, context, errors } = await fixture("planner&cards=1", undefined, async body => {
    if (body.offset > 0) {
      started.resolve();
      await release.promise;
    }
    return changesResult([...prefix, tail]);
  });
  try {
    await page.evaluate(() => window.changesAudit.setPlannerItems([
      { id: "ref", type: "text", role: "assistant", status: "success", content: "src/last.ts src/a100.ts" },
    ]));
    const links = page.locator(".markdown-file-link");
    await links.first().click();
    await started.promise;
    await links.last().click();
    const panel = page.getByTestId("workspace-changes-panel");
    const first = panel.locator('[data-file-path="src/a100.ts"]');
    const last = panel.locator('[data-file-path="src/last.ts"]');
    await expect(first.getByTestId("changed-file-diff")).toBeVisible();
    release.resolve();
    await expect(last).toHaveCount(0);
    await links.first().click();
    await expect(last.getByTestId("changed-file-diff")).toBeVisible();
    tail = "src/replacement.ts";
    await page.evaluate(() => window.changesAudit.update());
    await expect(last).toHaveCount(0);
    await expect(first.getByTestId("changed-file-diff")).toBeVisible();
    assert.deepEqual(errors, []);
  } finally { release.resolve(); await context.close(); }
});

test("File preview and diffs share compact typography and wrap long lines automatically", async () => {
  const source = '\tconst title = "文件预览"; // ' + "abcdefghij".repeat(14);
  const { page, context, errors } = await fixture("planner&cards=1", undefined,
    () => changesResult(["src/other.ts"]), undefined, "networkidle",
    body => ({ ...defaultDiffFor(body), lines: [{ kind: "added", text: source }] }));
  try {
    await page.route("**/api/get_workspace_file_preview", route => route.fulfill({ json: { result: {
      path: "src/sample.ts", content: Array(500).fill(source).join("\n"),
    } } }));
    await page.evaluate(() => window.changesAudit.setPlannerItems([
      { id: "ref", type: "text", role: "assistant", status: "success", content: "[Sample](src/sample.ts#L320)" },
    ]));
    await page.getByRole("link", { name: "Sample (line 320)" }).click();
    const preview = page.getByTestId("workspace-file-preview");
    const typography = el => {
      const { fontFamily, fontSize, lineHeight, fontWeight } = getComputedStyle(el);
      return { fontFamily, fontSize, lineHeight, fontWeight };
    };
    const body = await page.locator(".markdown-content p").filter({ hasText: "Sample" }).first().evaluate(typography);
    const codeStyle = { ...body, fontSize: "13px", lineHeight: "20px" };
    async function expectWrappedLine(panel, line) {
      const box = panel.getByTestId("changed-file-diff");
      const code = box.locator(line).locator(".diff-line-code");
      await expect(code).toBeInViewport();
      assert.deepEqual(await code.evaluate(typography), codeStyle);
      await expect(code).toHaveCSS("tab-size", "4");
      assert.equal(await code.textContent(), source);
      await expect(code.locator(".diff-tok-keyword")).toHaveText("const");
      assert.ok(await box.evaluate(el => el.scrollWidth === el.clientWidth));
      assert.ok((await code.boundingBox()).height > parseFloat(codeStyle.lineHeight));
    }
    await expectWrappedLine(preview, '[aria-current="location"]');
    await expect(preview.getByRole("button", { name: "Wrap lines" })).toHaveCount(0);
    await preview.getByRole("button", { name: "File changes" }).click();
    const panel = page.getByTestId("workspace-changes-panel");
    await panel.locator(".changed-file-row").click();
    await expectWrappedLine(panel, ".diff-line-added");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Markdown links use destination icons and hover underlines even with a black accent", async () => {
  const { page, context, errors } = await fixture("planner&cards=1");
  try {
    await page.evaluate(() => {
      document.documentElement.dataset.accentColor = "black";
      window.changesAudit.setPlannerItems([
        { id: "question", type: "text", role: "user", status: "success", content: "Show files" },
        { id: "links", type: "text", role: "assistant", status: "success",
          content: "[Source](src/main.RS#L42) lib.rs `docs/guide.md:7` README README.md Button.tsx [Other](logo.unknown) CHANGELOG.md\n\n" +
            "[**Repository**](https://GitHub.com/example/project) [Gist](https://gist.github.com/example) " +
            "[GitHub](https://github.com.example.org/) [Docs](https://example.org/github.com)",
        },
      ]);
    });
    const links = page.locator(".markdown-content [role=link], .markdown-content a");
    await expect(links).toHaveCount(12);
    const fileIcons = () => page.locator(".markdown-file-link").evaluateAll(links => links.map(link => {
      const svg = link.querySelector('[aria-hidden="true"] > svg');
      return { shape: svg.innerHTML, color: getComputedStyle(svg.querySelector("path[fill]")).fill };
    }));
    const icons = await fileIcons();
    assert.equal(icons[0].shape, icons[1].shape, "Rust icon comes from the target, ignoring case and line number");
    assert.deepEqual([icons[3], icons[4], icons[7]], [icons[2], icons[2], icons[2]],
      "README, README.md and CHANGELOG.md use the Markdown icon");
    assert.equal(new Set(icons.map(icon => icon.shape)).size, 4, "file extensions still get distinct icons");
    assert.ok(icons.every(icon => icon.color === "rgb(114, 114, 114)"));
    const firstIcon = links.first().locator("svg");
    const before = await firstIcon.screenshot();
    await page.getByText("Show files", { exact: true }).hover();
    assert.deepEqual(await firstIcon.screenshot(), before, "hovering a user message preserves the painted icon");
    await page.evaluate(() => document.documentElement.classList.add("dark"));
    await expect(firstIcon.locator("path").first()).toHaveCSS("fill", "rgb(182, 182, 190)");
    await page.evaluate(() => document.documentElement.classList.remove("dark"));
    const webIcons = await page.locator(".markdown-content a").evaluateAll(links => links.map(link => getComputedStyle(link, "::before").backgroundImage));
    assert.ok(webIcons[0].startsWith("url("));
    assert.equal(webIcons[0], webIcons[1], "GitHub subdomains share the GitHub mark");
    assert.deepEqual(webIcons.slice(2), ["none", "none"]);
    const repo = page.getByRole("link", { name: "Repository" });
    await expect(repo.locator("strong")).toHaveCSS("color", "rgb(43, 102, 229)");
    await links.first().focus();
    await expect(links.first()).toHaveCSS("outline-style", "solid");
    for (const link of [links.first(), repo, links.last()]) {
      await expect(link).toHaveCSS("color", "rgb(43, 102, 229)");
      await expect(link).toHaveCSS("text-decoration-line", "none");
      await link.hover();
      await expect(link).toHaveCSS("text-decoration-line", "underline");
      await expect(link).toHaveCSS("text-decoration-thickness", "1px");
      await expect(link).not.toHaveCSS("color", "rgb(43, 102, 229)");
      assert.deepEqual(await fileIcons(), icons, "file icons stay monochrome on hover");
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Planner file preview retries in place and closes back to the conversation on narrow screens", async () => {
  const { page, context, errors } = await fixture("planner&cards=1", { width: 660, height: 760 }, () => changesResult([]));
  try {
    let request;
    await page.route("**/api/get_workspace_file_preview", async route => {
      request = route.request().postDataJSON();
      if (request.path === "README") {
        return route.fulfill({ status: 404, json: { errorInfo: { code: "NOT_FOUND", retryable: false,
          message: "文件或许已不在当前的工作区或仓库中。" } } });
      }
      await route.fulfill({ status: 503, json: { error: "Workspace temporarily unavailable" } }).catch(() => {});
    });
    await page.evaluate(() => window.changesAudit.setPlannerItems([
      { id: "ref", type: "text", role: "assistant", status: "success", content: "README and [Guide](docs/guide.md#L2)" },
    ]));
    await page.getByRole("link", { name: "README" }).click();
    const preview = page.getByTestId("workspace-file-preview");
    await expect(preview.getByRole("alert")).toHaveText("The file may no longer be in the current workspace or repository.");
    await expect(preview.getByRole("button", { name: "Retry" })).toHaveCount(0);
    await preview.getByRole("button", { name: "Close file preview" }).click();
    await page.getByRole("link", { name: "Guide (line 2)" }).click();
    await expect(preview.getByRole("alert")).toContainText("Workspace temporarily unavailable");
    assert.equal(request.path, "docs/guide.md");
    assert.equal(request.runId, "changes-run");
    assert.equal(request.executionId, undefined);
    await page.route("**/api/get_workspace_file_preview", route => route.fulfill({ json: { result: {
      path: "docs/guide.md", content: "# Guide\n<script>throw new Error('unsafe')</script>\n",
    } } }));
    await preview.getByRole("button", { name: "Retry" }).click();
    await expect(preview.locator('[data-line="2"] .diff-line-code')).toHaveText("<script>throw new Error('unsafe')</script>");
    await preview.getByRole("button", { name: "Open Markdown reader" }).click();
    await expect(preview.getByRole("heading", { name: "Guide" })).toBeInViewport();
    await expect(preview.locator("script")).toHaveCount(0);
    await preview.getByRole("button", { name: "View source" }).click();
    await expect(preview.locator('[aria-current="location"]')).toHaveAttribute("data-line", "2");
    await preview.getByRole("button", { name: "Close file preview" }).click();
    await expect(page.getByRole("link", { name: "Guide (line 2)" })).toBeVisible();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("conversation defaults to no changes and updates when the first read finds files", { timeout: 30_000 }, async () => {
  let release;
  const response = new Promise(resolve => { release = resolve; });
  const { page, context, errors } = await fixture("node&metadata=1&settled=1", undefined, async () => {
    await response;
    return changesResult(["src/node.ts"]);
  }, undefined, "domcontentloaded");
  try {
    const trigger = page.getByTestId("workspace-changes-trigger");
    await expect(trigger).toHaveText("No file changes");
    await expect(trigger).toBeDisabled();
    release();
    await expect(trigger).toContainText("1 files changed");
    await expect(trigger).toBeEnabled();
    assert.deepEqual(errors, []);
  } finally { release(); await context.close(); }
});

for (const paths of [[], ["src/node.ts"]]) {
  test(`Direct file changes show no coverage warning with ${paths.length} confirmed files`, async () => {
    const result = changesResult(paths);
    result.summary.incomplete = true;
    const { page, context } = await fixture("node&metadata=1&settled=1", undefined, async () => result);
    try {
      const trigger = page.getByTestId("workspace-changes-trigger");
      await expect(trigger).toHaveText(paths.length ? /1 files changed/ : /No file changes/);
      await trigger.click();
      await expect(page.getByTestId("workspace-changes-summary")).toHaveText(
        paths.length ? /^1 file\b/ : "No file changes",
      );
      const panel = page.getByTestId("workspace-changes-panel");
      await expect(panel.getByTestId("changed-file-item")).toHaveCount(paths.length);
      assert.deepEqual(await filePaths(page), paths);
      if (!paths.length) await expect(panel).toContainText("No file changes to show");
      await expect(panel).not.toContainText(/incomplete|could not be verified/i);
    } finally { await context.close(); }
  });
}

test("Direct snapshot changes are listed without a workspace scope notice", async () => {
  const result = changesResult(["src/node.ts"]);
  result.summary.files[0].source = "workspace-snapshot";
  const { page, context } = await fixture("node&metadata=1&settled=1", undefined, async () => result);
  try {
    const trigger = page.getByTestId("workspace-changes-trigger");
    await expect(trigger).toBeEnabled();
    await trigger.click();
    const panel = page.getByTestId("workspace-changes-panel");
    await expect(panel).not.toContainText("Workspace snapshots may include edits made by you during execution");
    await expect(panel.getByTestId("changed-file-item")).toHaveCount(1);
  } finally { await context.close(); }
});

test("running empty node reveals immediately and shows the result after a slow read", { timeout: 30_000 }, async () => {
  let release;
  const response = new Promise(resolve => { release = resolve; });
  const { page, context, errors } = await fixture("node&metadata=1", undefined, async () => {
    await response;
    return changesResult([]);
  }, undefined, "domcontentloaded");
  try {
    const trigger = page.getByTestId("workspace-changes-trigger");
    await expect(page.locator(".initial-query-scroll")).toHaveClass(/conversation-ready/);
    await expect(trigger).toHaveText("No file changes");
    await expect(trigger).toBeDisabled();
    const pendingStyle = await trigger.evaluate(element => {
      const style = getComputedStyle(element);
      return { opacity: style.opacity, color: style.color };
    });
    assert.equal(pendingStyle.opacity, "1");
    release();
    await expect(trigger).toBeEnabled();
    await expect(trigger).toHaveText("No file changes");
    assert.deepEqual(await trigger.evaluate(element => {
      const style = getComputedStyle(element);
      return { opacity: style.opacity, color: style.color };
    }), pendingStyle);
    await trigger.click();
    await expect(page.getByTestId("workspace-changes-panel")).toContainText("No file changes to show");
    assert.deepEqual(errors, []);
  } finally { release(); await context.close(); }
});

test("failed initial metadata read releases the conversation and retries", { timeout: 30_000 }, async () => {
  let calls = 0;
  const { page, context, errors } = await fixture("node&metadata=1", undefined, () => {
    if (++calls === 1) throw Error("unavailable");
    return changesResult([]);
  }, undefined, "domcontentloaded");
  try {
    const trigger = page.getByTestId("workspace-changes-trigger");
    await expect(trigger).toHaveText("No file changes");
    await expect(trigger).toBeDisabled();
    await expect(trigger).toBeEnabled();
    await expect(trigger).toHaveText("No file changes");
    assert.ok(calls >= 2);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("metadata changes refresh during a running execution and after a settled snapshot", { timeout: 30_000 }, async () => {
  let current = changesResult(["src/first.ts"]);
  const requests = [];
  const { page, context, errors } = await fixture("node&metadata=1", undefined, body => {
    requests.push(body);
    return current;
  });
  try {
    const trigger = page.getByTestId("workspace-changes-trigger");
    await expect(trigger).toContainText("1 files changed");
    await trigger.click();
    current = changesResult(["src/first.ts", "src/live.ts"]);
    // No new execution, phase change or snapshot: the bounded watchdog must
    // still discover fresh backend changes while this same writer is alive.
    await expect(trigger).toContainText("2 files changed");
    await expect.poll(() => filePaths(page)).toEqual(["src/first.ts", "src/live.ts"]);
    assert.ok(requests.every(body => JSON.stringify(body.executionIds) === '["execution"]'));
    const beforeBurst = requests.length;
    await page.evaluate(() => { for (let n = 0; n < 20; n++) window.changesAudit.update(); });
    await page.waitForTimeout(350);
    assert.ok(requests.length <= beforeBurst + 1, "snapshot bursts must not cause unbounded change reads");
    current = changesResult(["src/final.ts"]);
    await page.evaluate(() => window.changesAudit.settle());
    await expect.poll(() => filePaths(page)).toEqual(["src/final.ts"]);
    current = changesResult(["src/after-settle.ts"]);
    await page.evaluate(() => window.changesAudit.update());
    await expect.poll(() => filePaths(page)).toEqual(["src/after-settle.ts"]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const [mode, phase] of [["merger", "completed"], ["node", "followup"]]) {
  test(`metadata main view refreshes during ${mode} work in phase ${phase}`, { timeout: 30_000 }, async () => {
    let current = changesResult(["src/first.ts"]);
    const requests = [];
    const { page, context, errors } = await fixture(`${mode}&metadata=1&phase=${phase}`, undefined, body => {
      requests.push(body);
      return current;
    });
    try {
      await page.evaluate(() => window.changesAudit.select(""));
      const trigger = page.getByTestId("workspace-changes-trigger");
      await expect.poll(() => requests.filter(body => body.executionIds === undefined).length).toBeGreaterThan(0);
      await expect(trigger).toContainText("1 files changed");
      current = changesResult(["src/first.ts", "src/live.ts"]);
      // No snapshot or phase update: actual execution state must keep polling
      // alive even when this Run does not have an ordinary running phase.
      await expect(trigger).toContainText("2 files changed");
      current = changesResult(["src/final.ts"]);
      await page.evaluate(() => window.changesAudit.settle());
      await expect(trigger).toContainText("1 files changed");
      const settledReads = requests.length;
      await page.waitForTimeout(2300);
      assert.equal(requests.length, settledReads, "terminal work must suspend idle timer reads again");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("loading a second file page keeps the backend's path order across case and Unicode", async () => {
  const first = Array.from({ length: 60 }, (_, i) => `Z/${String(i).padStart(2, "0")}.ts`);
  const paths = [...first, "a.ts", "Ａ.ts", "😀.ts"];
  const { page, context, errors } = await fixture("serial&settled=1", undefined, () => changesResult(paths));
  try {
    await page.getByTestId("workspace-changes-trigger").click();
    await expect.poll(() => filePaths(page)).toEqual(first);
    await page.getByTestId("workspace-changes-load-more").click();
    await expect(page.getByTestId("changed-file-item")).toHaveCount(paths.length);
    assert.deepEqual(await filePaths(page), paths);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("metadata scoped aggregation preserves capped totals without double-counting attempts", { timeout: 30_000 }, async () => {
  const requests = [];
  const result = changesResult(Array.from({ length: 60 }, (_, i) => `src/file-${i}.ts`), 120);
  const { page, context, errors } = await fixture("node&metadata=1&attempts=2", undefined, body => {
    requests.push(body);
    return result;
  });
  try {
    const trigger = page.getByTestId("workspace-changes-trigger");
    await expect(trigger).toContainText("120 files changed");
    await trigger.click();
    await expect(page.getByTestId("changed-file-item")).toHaveCount(60);
    await expect(page.getByTestId("workspace-changes-truncated")).toContainText("60 more file changes not shown");
    await expect(page.getByTestId("workspace-changes-load-more")).toContainText("Load 60 more");
    assert.ok(requests.length > 0);
    assert.ok(requests.every(body => JSON.stringify(body.executionIds) === '["execution-prior","execution"]'));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("inline repeated attempts count shared files once", { timeout: 30_000 }, async () => {
  const { page, context, errors } = await fixture("node&attempts=2");
  try {
    const trigger = page.getByTestId("workspace-changes-trigger");
    await expect(trigger).toContainText("6 files changed");
    await trigger.click();
    await expect(page.getByTestId("changed-file-item")).toHaveCount(6);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("metadata scope switches reject late responses from the previous conversation", { timeout: 30_000 }, async () => {
  let hold = false, pending = false, release;
  const delayed = new Promise(resolve => { release = resolve; });
  const { page, context, errors } = await fixture("node&metadata=1", undefined, async body => {
    if (!body.executionIds) return changesResult(["src/main.ts"]);
    if (hold) {
      pending = true;
      await delayed;
      return changesResult(["src/stale.ts"]);
    }
    return changesResult(["src/node.ts"]);
  });
  try {
    const trigger = page.getByTestId("workspace-changes-trigger");
    await expect(trigger).toContainText("1 files changed");
    await trigger.click();
    await expect.poll(() => filePaths(page)).toEqual(["src/node.ts"]);
    hold = true;
    await page.evaluate(() => window.changesAudit.update());
    await expect.poll(() => pending).toBe(true);
    await page.evaluate(() => window.changesAudit.select(""));
    await expect(trigger).toContainText("1 files changed");
    await expect.poll(() => filePaths(page)).toEqual(["src/main.ts"]);
    release();
    await page.waitForTimeout(250);
    await expect.poll(() => filePaths(page)).toEqual(["src/main.ts"]);
    assert.deepEqual(errors, []);
  } finally { release(); await context.close(); }
});

test("file changes summary stays blank while a scope switch is still loading", { timeout: 30_000 }, async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const { page, context, errors } = await fixture("node&metadata=1", undefined, async body => {
    if (!body.executionIds) {
      await pending;
      return changesResult([]);
    }
    return changesResult(["src/node.ts"]);
  });
  try {
    const trigger = page.getByTestId("workspace-changes-trigger");
    await expect(trigger).toContainText("1 files changed");
    await trigger.click();
    await expect(page.getByTestId("workspace-changes-summary")).toHaveText(/^1 file\b/);
    await page.evaluate(() => window.changesAudit.select(""));
    await expect(page.getByTestId("workspace-changes-panel").getByRole("status", { name: "Reading file changes…" })).toBeVisible();
    await expect(page.getByTestId("workspace-changes-summary")).toHaveText("");
    release();
    await expect(page.getByTestId("workspace-changes-summary")).toHaveText("No file changes");
    assert.deepEqual(errors, []);
  } finally { release(); await context.close(); }
});

test("metadata waiting scope stays empty and failed reads retain the last projection", { timeout: 30_000 }, async () => {
  let failing = false;
  let attempts = 0;
  const { page, context, errors } = await fixture("waiting&metadata=1", undefined, body => {
    attempts++;
    if (failing) throw Error("unavailable");
    return changesResult(body.executionIds ? [] : ["src/run.ts"]);
  });
  try {
    const trigger = page.getByTestId("workspace-changes-trigger");
    await expect(trigger).toContainText("No file changes");
    assert.equal(attempts, 0, "an empty execution scope must not need a backend read");
    await page.evaluate(() => window.changesAudit.select(""));
    await expect(trigger).toContainText("1 files changed");
    failing = true;
    const beforeFailure = attempts;
    await page.evaluate(() => window.changesAudit.update());
    await expect.poll(() => attempts).toBeGreaterThan(beforeFailure);
    await expect(trigger).toContainText("1 files changed");
    failing = false;
    const beforeRetry = attempts;
    await expect.poll(() => attempts).toBeGreaterThan(beforeRetry);
    await expect(trigger).toContainText("1 files changed");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const mode of ["serial", "planner", "node", "merger"]) {
  test(`${mode}: bottom trigger opens pi-gpui-style Changes in the right pane without inline downward list`, { timeout: 30_000 }, async () => {
    const { page, context, errors } = await fixture(mode);
    try {
      const trigger = page.getByTestId("workspace-changes-trigger");
      const session = page.locator(".workspace-details-summary > .workspace-details-trigger").first();
      await expect(trigger).toHaveCount(1);
      await trigger.scrollIntoViewIfNeeded();
      const aligned = await trigger.evaluate(button => {
        const session = button.closest(".workspace-details-summary").querySelector(".workspace-details-trigger");
        const a = button.getBoundingClientRect(), b = session.getBoundingClientRect();
        return { dy: Math.abs(a.y + a.height / 2 - b.y - b.height / 2), inConversation: !!button.closest(".initial-query-scroll"), inComposer: !!button.closest(".pane-bottom-chat") };
      });
      assert.ok(aligned.dy <= 1, JSON.stringify(aligned));
      assert.equal(aligned.inConversation, true);
      assert.equal(aligned.inComposer, false);
      // Zero DOM mounted for changes while closed.
      await expect(page.getByTestId("workspace-changes-panel")).toHaveCount(0);

      await trigger.click();
      const pane = page.getByTestId("workspace-changes-pane");
      const panel = page.getByTestId("workspace-changes-panel");
      await expect(pane).toBeVisible();
      await expect(panel).toBeVisible();
      await expect(trigger).toHaveAttribute("aria-expanded", "true");
      assert.equal(await trigger.getAttribute("aria-controls"), await panel.getAttribute("id"));
      // Panel lives in the right-side .graph-pane, never inline inside .initial-query-scroll.
      const placement = await panel.evaluate(element => ({
        inGraphPane: !!element.closest(".graph-pane"),
        inConversation: !!element.closest(".initial-query-scroll"),
        inComposer: !!element.closest(".pane-bottom-chat"),
        rightOfConversation: element.getBoundingClientRect().left >= document.querySelector(".conversation-pane").getBoundingClientRect().right - 2,
      }));
      assert.deepEqual(placement, { inGraphPane: true, inConversation: false, inComposer: false, rightOfConversation: true });
      await expect(panel.getByTestId("changed-file-item")).toHaveCount(6);
      await expect(pane.getByTestId("workspace-changes-summary")).toContainText("6 files");

      // Session details can open independently without closing the right-side Changes pane.
      await session.click();
      await expect(session).toHaveAttribute("aria-expanded", "true");
      await expect(page.locator(".workspace-details-body")).toBeVisible();
      await expect(panel).toBeVisible();

      // Empty state still renders cleanly in the right pane.
      await page.evaluate(() => window.changesAudit.empty());
      await expect(panel.getByTestId("changed-file-item")).toHaveCount(0);
      await expect(panel).toContainText("No file changes to show");
      await expect(trigger).toHaveText("No file changes");

      // Toggle closed via bottom trigger, and toggle via keyboard Enter/Space.
      await trigger.click();
      await expectClosed(page, trigger);
      if (mode !== "serial") {
        await expect(page.locator(".graph-canvas")).toBeVisible();
      } else {
        await expect(page.locator(".graph-pane")).toHaveCount(0);
      }
      await trigger.focus();
      await page.keyboard.press("Enter");
      await expect(panel).toBeVisible();
      await page.keyboard.press("Space");
      await expectClosed(page, trigger);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("graph mode right pane switches cleanly between Execution graph and File changes tabs", { timeout: 30_000 }, async () => {
  const { page, context, errors } = await fixture("planner");
  try {
    await expect(page.locator(".graph-canvas")).toBeVisible();
    const trigger = page.getByTestId("workspace-changes-trigger");
    await trigger.click();
    await expect(page.getByTestId("workspace-changes-pane")).toBeVisible();
    await expect(page.locator(".graph-canvas")).not.toBeVisible();
    await expect(page.getByTestId("right-pane-tab-changes")).toHaveAttribute("aria-selected", "true");
    await page.getByTestId("right-pane-tab-graph").click();
    await expect(page.getByTestId("workspace-changes-pane")).toHaveCount(0);
    await expect(page.locator(".graph-canvas")).toBeVisible();
    await trigger.click();
    await expect(page.getByTestId("workspace-changes-pane")).toBeVisible();
    await page.getByTestId("workspace-changes-close").click();
    await expect(page.getByTestId("workspace-changes-pane")).toHaveCount(0);
    await expect(page.locator(".graph-canvas")).toBeVisible();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const mode of ["serial", "planner"]) {
  test(`${mode}: closing File changes animates smoothly when motion is enabled`, { timeout: 30_000 }, async () => {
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
      if (command === "get_file_diff") {
        await route.fulfill({ json: { result: defaultDiffFor(route.request().postDataJSON()) } });
        return;
      }
      const defaults = { list_files: { files: [] }, list_skills: { skills: [] }, get_merger_prompt: { prompt: "Resolve the conflict." } };
      await route.fulfill({ json: { result: defaults[command] ?? {} } });
    });
    page = await context.newPage();
    page.on("pageerror", error => errors.push(String(error)));
    try {
      await page.goto(`${ui.origin}/__changes?mode=${mode}`, { waitUntil: "networkidle" });
      await page.locator(".initial-query-scroll.conversation-ready").waitFor();
      const trigger = page.getByTestId("workspace-changes-trigger");
      await trigger.click();
      await expect(page.getByTestId("workspace-changes-pane")).toBeVisible();
      await page.waitForTimeout(500);

      const samples = [];
      const sampling = (async () => {
        for (let i = 0; i < 12; i++) {
          samples.push(await page.evaluate((m) => {
            if (m === "serial") {
              const conv = document.querySelector(".conversation-pane")?.getBoundingClientRect().width ?? 0;
              const wb = document.querySelector(".workbench")?.getBoundingClientRect().width ?? 1;
              const pane = document.querySelector(".graph-pane");
              const opacity = pane ? Number(getComputedStyle(pane).opacity) : 0;
              return { ratio: conv / wb, opacity };
            }
            const overlay = document.querySelector(".changes-pane-overlay");
            return {
              mounted: !!overlay,
              opacity: overlay ? Number(getComputedStyle(overlay).opacity) : 0,
            };
          }, mode));
          await page.waitForTimeout(30);
        }
      })();
      await page.getByTestId("workspace-changes-close").click();
      await sampling;
      await expect(page.getByTestId("workspace-changes-pane")).toHaveCount(0);

      if (mode === "serial") {
        assert.ok(
          samples.some(s => s.ratio > 0.62 && s.ratio < 0.98) || samples.some(s => s.opacity > 0.05 && s.opacity < 0.95),
          `serial close must animate progressively: ${JSON.stringify(samples)}`,
        );
      } else {
        assert.ok(
          samples.some(s => s.mounted && s.opacity > 0.05 && s.opacity < 0.95),
          `graph overlay close must fade/slide smoothly: ${JSON.stringify(samples)}`,
        );
        await expect(page.locator(".graph-canvas")).toBeVisible();
      }
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("expanding a file row lazy-loads its unified diff, caches re-expansions, and refreshes on panel reopen", { timeout: 30_000 }, async () => {
  const diffRequests = [];
  let changeRequests = 0;
  const { page, context, errors } = await fixture(
    "node&metadata=1",
    undefined,
    () => {
      changeRequests += 1;
      return {
        runId: "changes-run",
        executionId: null,
        summary: {
          files: [
            { path: "src/components/Button.tsx", status: "modified", additions: 2, deletions: 1, owners: [{ kind: "task", value: "worker" }] },
            { path: "src/assets/logo.bin", status: "added", additions: 0, deletions: 0, owners: [{ kind: "task", value: "worker" }] },
          ],
          totalFiles: 2, addedCount: 1, modifiedCount: 1, deletedCount: 0, renamedCount: 0,
          totalAdditions: 2, totalDeletions: 1, isRunning: false,
        },
      };
    },
    undefined,
    "networkidle",
    (body) => {
      diffRequests.push(body);
      return defaultDiffFor(body);
    },
  );
  try {
    const trigger = page.getByTestId("workspace-changes-trigger");
    await trigger.click();
    const panel = page.getByTestId("workspace-changes-panel");
    await expect(panel.getByTestId("changed-file-item")).toHaveCount(2);
    // Zero diff fetches before user expands a row.
    assert.equal(diffRequests.length, 0);

    const buttonRow = panel.locator('[data-file-path="src/components/Button.tsx"] .changed-file-row');
    const fileIcon = buttonRow.locator(".changed-file-icon");
    await expect(fileIcon).toHaveAttribute("aria-label", "Modified");
    await expect(fileIcon.locator("svg")).toHaveCount(1);
    const buttonIcon = await fileIcon.locator("svg").innerHTML();
    const logoIcon = await panel.locator('[data-file-path="src/assets/logo.bin"] .changed-file-icon svg').innerHTML();
    assert.notEqual(buttonIcon, logoIcon, "file-type icons follow the extension");
    await expect(buttonRow.locator(".changed-file-name")).toHaveText("Button.tsx");
    await expect(buttonRow.locator(".changed-file-dir")).toHaveText("src/components/");
    await expect(buttonRow.locator(".diff-stat-add")).toHaveText("+2");
    await expect(buttonRow.locator(".diff-stat-del")).toHaveText("−1");

    await buttonRow.click();
    const diffBox = panel.locator('[data-file-path="src/components/Button.tsx"]').getByTestId("changed-file-diff");
    await expect(diffBox).toBeVisible();
    await expect(diffBox.locator(".diff-line-hunk")).toHaveCount(1);
    await expect(diffBox.locator(".diff-line-added")).toHaveCount(2);
    await expect(diffBox.locator(".diff-line-removed")).toHaveCount(1);
    assert.equal(diffRequests.length, 1);
    assert.deepEqual(diffRequests[0].executionIds, ["execution"]);

    // Collapse & re-expand hits client LRU cache with zero extra network call.
    await buttonRow.click();
    await expect(diffBox).toHaveCount(0);
    await buttonRow.click();
    await expect(diffBox).toBeVisible();
    assert.equal(diffRequests.length, 1);

    // Binary file renders binary indicator cleanly.
    await panel.locator('[data-file-path="src/assets/logo.bin"] .changed-file-row').click();
    await expect(panel.locator('[data-file-path="src/assets/logo.bin"]')).toContainText("Binary file");

    // Reopening the pane refreshes the summary and invalidates stale diff data.
    const beforeChangeReads = changeRequests;
    const beforeDiffReads = diffRequests.length;
    await trigger.click();
    await expect(page.getByTestId("workspace-changes-pane")).toHaveCount(0);
    await trigger.click();
    await expect.poll(() => changeRequests).toBeGreaterThan(beforeChangeReads);
    await panel.locator('[data-file-path="src/components/Button.tsx"] .changed-file-row').click();
    await expect.poll(() => diffRequests.length).toBeGreaterThan(beforeDiffReads);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("file rows show file-type icons and preview image files", { timeout: 30_000 }, async () => {
  const paths = [
    "src/components/Button.tsx",
    "src/assets/logo.png",
    "src/assets/icon.svg",
    "src/assets/blob.bin",
  ];
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  const { page, context, errors } = await fixture("node&metadata=1", undefined, () => ({
    runId: "changes-run",
    executionId: null,
    summary: {
      files: paths.map(path => ({ path, status: "modified", additions: 1, deletions: 0, owners: [{ kind: "task", value: "worker" }] })),
      totalFiles: paths.length, addedCount: 0, modifiedCount: paths.length, deletedCount: 0, renamedCount: 0,
      totalAdditions: paths.length, totalDeletions: 0, isRunning: false,
    },
  }));
  try {
    await page.route("**/api/get_workspace_image", async route => {
      const body = route.request().postDataJSON();
      assert.equal(body.path, "src/assets/logo.png");
      await route.fulfill({ status: 200, contentType: "image/png", body: png });
    });
    await page.getByTestId("workspace-changes-trigger").click();
    const panel = page.getByTestId("workspace-changes-panel");
    const iconHtml = (path) => panel.locator(`[data-file-path="${path}"] .changed-file-icon svg`).innerHTML();
    const [typescript, image, svg, generic] = await Promise.all(paths.map(iconHtml));
    assert.equal(new Set([typescript, image, svg, generic]).size, 4, "each file type has its own icon");
    assert.match(image, /#ab47bc/i, "PNG uses the picture-frame image icon, not the generic fallback");
    const row = panel.locator('[data-file-path="src/components/Button.tsx"]');
    await expect(row.locator(".changed-file-row")).not.toHaveAttribute("title");
    await expect(row.locator(".changed-file-open-btn")).not.toHaveAttribute("title");

    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async text => { window.copiedText = text; } },
      });
    });
    const fileRow = row.locator(".changed-file-row");
    await fileRow.click({ button: "right" });
    const menu = page.getByRole("menu", { name: "File actions" });
    await menu.getByRole("menuitem", { name: "Copy file name" }).click();
    await expect(menu).toHaveCount(0);
    assert.equal(await page.evaluate(() => window.copiedText), "Button.tsx");
    await fileRow.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Copy file path" }).click();
    assert.equal(await page.evaluate(() => window.copiedText), "src/components/Button.tsx");

    const imageRow = panel.locator('[data-file-path="src/assets/logo.png"]');
    await imageRow.locator(".changed-file-row").click();
    const thumbnail = imageRow.locator(".changed-file-image-preview img");
    await expect(thumbnail).toBeVisible();
    await thumbnail.evaluate(image => image.decode());
    await expect(imageRow).not.toContainText("Binary file");
    await imageRow.locator(".changed-file-image-preview-btn").click();
    const dialog = page.getByRole("dialog", { name: "Image preview" });
    await expect(dialog.locator(".image-preview-full-img")).toBeVisible();
    await dialog.getByRole("button", { name: "Close preview" }).click();
    await expect(dialog).toHaveCount(0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("partial historical diffs keep the available patch visible", { timeout: 30_000 }, async () => {
  const { page, context } = await fixture("node&metadata=1&settled=1", undefined,
    () => changesResult(["notes.txt"]), undefined, "domcontentloaded", body => ({
      ...defaultDiffFor(body), partial: true,
      lines: [{ kind: "added", text: "Recorded text" }, { kind: "note", text: "No newline at end of file" }],
    }));
  try {
    await page.getByTestId("workspace-changes-trigger").click();
    const row = page.getByTestId("changed-file-item");
    await row.locator(".changed-file-row").click();
    await expect(row).toContainText("Some historical changes are unavailable");
    const patch = row.getByTestId("changed-file-diff");
    await expect(patch).toContainText("Recorded text");
    await expect(patch).toContainText("No newline at end of file");
  } finally { await context.close(); }
});

test("an expanded file diff survives live updates that add an execution attempt", { timeout: 30_000 }, async () => {
  const changeRequests = [];
  const diffRequests = [];
  const { page, context, errors } = await fixture("node&metadata=1&grow-attempts=1", undefined, body => {
    changeRequests.push(body);
    return changesResult(["src/live.ts"]);
  }, undefined, "networkidle", body => {
    diffRequests.push(body);
    return defaultDiffFor(body);
  });
  try {
    await page.getByTestId("workspace-changes-trigger").click();
    const panel = page.getByTestId("workspace-changes-panel");
    const item = panel.locator('[data-file-path="src/live.ts"]');
    const row = item.locator(".changed-file-row");
    await row.click();
    await expect(row).toHaveAttribute("aria-expanded", "true");

    await page.evaluate(() => window.changesAudit.update());
    await expect.poll(() => changeRequests.some(request => request.executionIds?.includes("execution-prior"))).toBe(true);
    await expect(row).toHaveAttribute("aria-expanded", "true");
    await expect(item.getByTestId("changed-file-diff")).toBeVisible();
    await expect.poll(() => diffRequests.some(request => request.executionIds?.includes("execution-prior"))).toBe(true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("large file diffs render progressively in chunks to keep DOM cost low", { timeout: 30_000 }, async () => {
  const largeLines = Array.from({ length: 420 }, (_, i) => ({
    kind: "added",
    text: `export const line_${i} = ${i};`,
  }));
  const { page, context, errors } = await fixture("serial", undefined, undefined, undefined, "networkidle", (body) => ({
    runId: body.runId,
    path: body.path,
    oldPath: null,
    binary: false,
    truncated: false,
    hiddenLines: 0,
    lines: largeLines,
  }));
  try {
    await page.getByTestId("workspace-changes-trigger").click();
    const item = page.locator('[data-file-path="src/components/Button.tsx"]');
    await item.locator(".changed-file-row").click();
    const diff = item.getByTestId("changed-file-diff");
    await expect(diff.locator(".diff-line")).toHaveCount(300);
    const moreBtn = diff.locator(".changed-file-diff-more-btn");
    await expect(moreBtn).toBeVisible();
    await moreBtn.click();
    await expect(diff.locator(".diff-line")).toHaveCount(420);
    await expect(moreBtn).toHaveCount(0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("clicking the open action opens a file in scope; deleted files omit the open action", { timeout: 30_000 }, async () => {
  const { page, context, errors } = await fixture("node");
  try {
    const trigger = page.getByTestId("workspace-changes-trigger");
    await trigger.click();
    const panel = page.getByTestId("workspace-changes-panel");
    const item = panel.locator('[data-file-path="src/components/Button.tsx"]');
    const open = item.locator(".changed-file-open-btn");
    await item.locator(".changed-file-row").click();
    await page.mouse.move(0, 0);
    await expect(open).toHaveCSS("opacity", "0");
    await open.click();
    await page.mouse.move(0, 0);
    await expect(open).toHaveCSS("opacity", "0");
    await page.keyboard.press("Shift+Tab");
    await expect(open).toHaveCSS("opacity", "1");
    await expect.poll(() => page.evaluate(() => window.changesAudit.openRequests.length)).toBe(1);
    const scoped = await page.evaluate(() => window.changesAudit.openRequests[0]);
    assert.deepEqual(scoped, {
      runId: "changes-run", path: "src/components/Button.tsx",
      executionIds: ["execution"], owners: [{ kind: "task", value: "worker" }],
    });

    // A deleted path has no surviving file to hand to the opener.
    await expect(panel.locator('[data-file-path="src/legacy.ts"] .changed-file-open-btn')).toHaveCount(0);

    // Switching to main view updates scope to run-level.
    await page.evaluate(() => window.changesAudit.select(""));
    await panel.locator('[data-file-path="src/components/Button.tsx"] .changed-file-open-btn').click();
    await expect.poll(() => page.evaluate(() => window.changesAudit.openRequests.length)).toBe(2);
    const aggregate = await page.evaluate(() => window.changesAudit.openRequests[1]);
    assert.equal(aggregate.runId, "changes-run");
    assert.equal(aggregate.path, "src/components/Button.tsx");
    assert.equal("executionIds" in aggregate, false);
    assert.deepEqual(aggregate.owners, [{ kind: "task", value: "worker" }]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("open and diff preserve colliding task, Planner and Merger identities in a shared row", async () => {
  const path = "src/identity.ts";
  const owners = [
    { kind: "task", value: "planner" },
    { kind: "planner" },
    { kind: "task", value: "merge:join" },
    { kind: "merger", value: { kind: "node", value: "join" } },
    { kind: "task", value: "merger" },
    { kind: "merger", value: { kind: "publication" } },
  ];
  const changes = changesResult([path]);
  changes.summary.files[0].owners = owners;
  const diffs = [];
  const { page, context, errors } = await fixture("graph", undefined, () => changes,
    undefined, "networkidle", body => { diffs.push(body); return defaultDiffFor(body); });
  try {
    await page.getByTestId("workspace-changes-trigger").click();
    const item = page.getByTestId("changed-file-item");
    await item.locator(".changed-file-row").click();
    await expect(item.getByTestId("changed-file-diff")).toContainText("return next;");
    await item.locator(".changed-file-open-btn").click();
    const target = { runId: "changes-run", path, owners };
    assert.deepEqual(diffs[0], { ...target, status: "modified", compact: true, detail: "metadata" });
    assert.deepEqual(await page.evaluate(() => window.changesAudit.openRequests), [target]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("waiting node scopes to its own (empty) executions, not the run aggregate", { timeout: 30_000 }, async () => {
  const { page, context, errors } = await fixture("waiting");
  try {
    const trigger = page.getByTestId("workspace-changes-trigger");
    await expect(trigger).toHaveText(/No file changes/);
    await trigger.click();
    const panel = page.getByTestId("workspace-changes-panel");
    await expect(panel.getByTestId("changed-file-item")).toHaveCount(0);
    await expect(panel).toContainText("No file changes to show");
    // The main view still reads the run-level projection.
    await page.evaluate(() => window.changesAudit.select(""));
    await expect(trigger).toContainText("6 files changed");
    await expect(panel.getByTestId("changed-file-item")).toHaveCount(6);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("trigger matches the session disclosure; files list alphabetically with pi-gpui stats", { timeout: 30_000 }, async () => {
  const { page, context, errors } = await fixture("serial&reference=1");
  try {
    const trigger = page.getByTestId("workspace-changes-trigger");
    const session = page.locator(".workspace-details-trigger").first();
    await expect(trigger).toContainText("3 files changed");
    await expect(trigger).not.toHaveAttribute("title");
    await expect(trigger.locator(".change-diff-stats")).toHaveCount(0);
    const fonts = await Promise.all([trigger, session].map(element => element.evaluate(node => {
      const style = getComputedStyle(node);
      return { size: style.fontSize, line: style.lineHeight, weight: style.fontWeight, family: style.fontFamily,
        letter: style.letterSpacing, color: style.color, pad: style.padding, height: style.height };
    })));
    assert.deepEqual(fonts[0], fonts[1]);
    await trigger.click();
    const panel = page.getByTestId("workspace-changes-panel");
    await expect.poll(() => filePaths(page)).toEqual([
      "src/components/Chat.tsx",
      "src/hooks/useChat.ts",
      "src/styles/chat.css",
    ]);
    // Zero-change row omits +0 / -0 stats just like pi-gpui.
    const zeroFile = panel.locator('[data-file-path="src/hooks/useChat.ts"]');
    await expect(zeroFile.locator(".change-diff-stats")).toHaveCount(0);
    const colors = await panel.evaluate(element => {
      const tokens = getComputedStyle(document.documentElement);
      return { add: getComputedStyle(element.querySelector(".diff-stat-add")).color, del: getComputedStyle(element.querySelector(".diff-stat-del")).color,
        addToken: tokens.getPropertyValue("--status-success-strong").trim(), delToken: tokens.getPropertyValue("--status-danger-strong").trim() };
    });
    const normalize = hex => {
      const value = hex.replace("#", "");
      return `rgb(${parseInt(value.slice(0, 2), 16)}, ${parseInt(value.slice(2, 4), 16)}, ${parseInt(value.slice(4, 6), 16)})`;
    };
    assert.deepEqual([colors.add, colors.del], [normalize(colors.addToken), normalize(colors.delToken)]);
    await trigger.click();
    await expectClosed(page, trigger);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("serial node selection does not capture or restore the conversation scroll position", { timeout: 30_000 }, async () => {
  const { page, context, errors } = await fixture("serial&long=1");
  try {
    const scroller = page.locator(".initial-query-scroll");
    await scroller.evaluate(element => { element.scrollTop = (element.scrollHeight - element.clientHeight) * 0.4; });
    await page.waitForTimeout(300);
    const before = await scroller.evaluate(element => element.scrollTop);
    assert.ok(await scroller.evaluate(element => element.scrollHeight - element.clientHeight) > 500,
      "the conversation must be scrollable");
    // Selecting a graph node does not change the visible Serial conversation.
    await page.evaluate(() => window.changesAudit.select("worker"));
    await page.waitForTimeout(400);
    assert.equal(await scroller.evaluate(element => element.scrollTop), before,
      "node selection must not capture or move the serial scroll position");
    await page.evaluate(() => window.changesAudit.select(""));
    await page.waitForTimeout(400);
    assert.equal(await scroller.evaluate(element => element.scrollTop), before,
      "deselecting must not restore an intermediate serial offset");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const mode of ["serial", "planner", "node", "merger"]) test(`${mode}: README and CHANGELOG lead Markdown files before the visible row limit`, async () => {
  const code = Array.from({ length: 60 }, (_, i) => `a/${String(i).padStart(2, "0")}.ts`);
  const docs = ["readme.MD", ".gitignore", "CHANGELOG.md", "docs/README.zh-CN.md", "docs/Changelog", "b.md", "guides/z.MARKDOWN", "index.mdx"];
  // The backend ranks before paging. Shuffle within its first page so the
  // UI still has to rank the documents, but never invents unseen rows.
  const split = 60 - docs.length;
  const paths = [...code.slice(0, split), ...docs.toReversed(), ...code.slice(split), "changelog.ts"];
  const { page, context, errors } = await fixture(mode, undefined, () => changesResult(paths));
  try {
    await page.getByTestId("workspace-changes-trigger").click();
    await expect.poll(() => filePaths(page)).toEqual([...docs, ...code].slice(0, 60));
    await page.getByTestId("workspace-changes-load-more").click();
    await expect.poll(() => filePaths(page)).toEqual([...docs, ...code, "changelog.ts"]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("large change sets mount zero rows while closed and render at most 60 rows when opened", { timeout: 30_000 }, async () => {
  const { page, context, errors } = await fixture("serial&many=1");
  try {
    const trigger = page.getByTestId("workspace-changes-trigger");
    await expect(trigger).toContainText("1205 files changed");
    await expect(page.getByTestId("changed-file-item")).toHaveCount(0);
    await trigger.click();
    const panel = page.getByTestId("workspace-changes-panel");
    await expect(panel.getByTestId("changed-file-item")).toHaveCount(60);
    const truncated = panel.getByTestId("workspace-changes-truncated");
    await expect(truncated).toHaveCount(1);
    await expect(truncated).toContainText("1145 more file changes not shown");
    await panel.getByTestId("workspace-changes-load-more").click();
    await expect(panel.getByTestId("changed-file-item")).toHaveCount(120);
    await expect(truncated).toContainText("1085 more file changes not shown");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("narrow conversation: file changes cover the conversation without reflow on open or return", { timeout: 30_000 }, async () => {
  const { page, context, errors } = await fixture("serial&long=1&settled=1", { width: 420, height: 640 });
  try {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const trigger = page.getByTestId("workspace-changes-trigger");
    const panel = page.getByTestId("workspace-changes-panel");
    const conversation = page.locator(".conversation-pane");
    await trigger.waitFor();
    const initialTop = await conversation.evaluate(async pane => {
      const scroll = pane.querySelector(".initial-query-scroll");
      const elements = [pane, scroll, pane.querySelector(".chat-messages-stream"), pane.querySelector(".pane-bottom-chat")];
      const measure = () => [scroll.scrollTop, ...elements.flatMap(el => {
        const { x, y, width, height } = el.getBoundingClientRect();
        return [x, y, width, height];
      })];
      await new Promise(resolve => requestAnimationFrame(resolve));
      const layouts = new Set();
      const sample = () => layouts.add(JSON.stringify(measure()));
      const observer = new ResizeObserver(sample);
      for (const el of elements) observer.observe(el);
      sample();
      window.conversationLayouts = () => {
        sample();
        return [...layouts];
      };
      return scroll.scrollTop;
    });
    assert.ok(initialTop > 0, "exercise a scrolled, virtualized conversation");
    for (const back of [page.getByTestId("workspace-changes-close"), page.locator(".workbench-view-switcher button").first()]) {
      await trigger.click();
      await expect(panel).toBeVisible();
      await expect(conversation).toBeHidden();
      await expect(panel.getByTestId("changed-file-item")).toHaveCount(6);
      await back.click();
      await expectClosed(page, trigger);
      await expect(trigger).toBeVisible();
      const layouts = await page.evaluate(() => window.conversationLayouts());
      assert.equal(layouts.length, 1, JSON.stringify(layouts.slice(0, 4)));
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const mode of ["serial", "planner", "node", "merger"]) {
  test(`${mode}: collapse cards toggle sits beside file changes and swaps cards for Codex-style summaries`, { timeout: 30_000 }, async () => {
    const { page, context, errors } = await fixture(`${mode}&cards=1&settled=1`);
    try {
      const collapseTrigger = page.getByTestId("collapse-cards-trigger");
      await expect(collapseTrigger).toHaveCount(1);
      await expect(collapseTrigger).toHaveAttribute("aria-pressed", "false");
      await expect(collapseTrigger).toContainText("Collapse cards");

      // Aligned on the same footer row, directly to the right of the file-changes trigger.
      const layout = await collapseTrigger.evaluate(button => {
        const changes = button.closest(".workspace-details-summary")?.querySelector('[data-testid="workspace-changes-trigger"]');
        const a = button.getBoundingClientRect(), b = changes.getBoundingClientRect();
        return { toRight: a.left >= b.right, dy: Math.abs(a.y + a.height / 2 - b.y - b.height / 2) };
      });
      assert.equal(layout.toRight, true, JSON.stringify(layout));
      assert.ok(layout.dy <= 1, JSON.stringify(layout));

      // Before collapsing: thinking/tool cards and both assistant text milestones are visible.
      await expect(page.getByTestId("tool-call-card")).toHaveCount(4);
      await expect(page.getByTestId("activity-summary-row")).toHaveCount(0);
      await expect(page.locator(".chat-bubble-assistant")).toHaveCount(2);

      // Click "Collapse cards": cards collapse into inline summaries interleaved with model text.
      await collapseTrigger.click();
      await expect(collapseTrigger).toHaveAttribute("aria-pressed", "true");
      await expect(collapseTrigger).toContainText("Expand cards");
      await expect(page.getByTestId("tool-call-card")).toHaveCount(0);
      await expect(page.locator(".thinking-card")).toHaveCount(0);
      await expect(page.locator(".chat-bubble-assistant")).toHaveCount(2);

      const summaries = page.getByTestId("activity-summary-trigger");
      await expect(summaries).toHaveCount(2);
      await expect(summaries.nth(0)).toContainText("Ran cat docs/index.md && cat package.json");
      await expect(summaries.nth(1)).toContainText("Viewed 1 file · Ran 2 commands");

      // Clicking one summary expands only that group's cards in place, and
      // expanding/collapsing a nested card keeps the parent summary open.
      await summaries.nth(1).click();
      await expect(summaries.nth(1)).toHaveAttribute("aria-expanded", "true");
      const nestedToolCards = page.getByTestId("activity-summary-cards").getByTestId("tool-call-card");
      await expect(nestedToolCards).toHaveCount(3);
      const nestedHeader = nestedToolCards.first().locator(".tool-call-header");
      await nestedHeader.click();
      await expect(nestedHeader).toHaveAttribute("aria-expanded", "true");
      await nestedHeader.click();
      await expect(nestedHeader).toHaveAttribute("aria-expanded", "false");
      await expect(summaries.nth(1)).toHaveAttribute("aria-expanded", "true");
      await summaries.nth(1).click();
      await expect(summaries.nth(1)).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByTestId("tool-call-card")).toHaveCount(0);

      // Clicking "Expand cards" restores all cards cleanly.
      await collapseTrigger.click();
      await expect(collapseTrigger).toHaveAttribute("aria-pressed", "false");
      await expect(page.getByTestId("activity-summary-row")).toHaveCount(0);
      await expect(page.getByTestId("tool-call-card")).toHaveCount(4);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

for (const viewportWidth of [1000, 1280]) test(`toggling File changes resizes the reply and user bubble with the divider at ${viewportWidth}px`, { timeout: 30_000 }, async () => {
  const longProse = Array.from({ length: 8 }, (_, i) =>
    `Paragraph ${i + 1}: Opening the right-hand workspace changes pane should keep conversation text calm and readable while its column narrows, and let it grow with the divider when returning to the full conversation.`
  ).join("\n\n");
  const fullLog = JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: longProse }] },
  }) + "\n";
  const userText = "Please review the implementation and explain how the layout handles long messages while the file changes pane opens or closes. ".repeat(3).trim();
  const logBytes = Buffer.from(fullLog);

  const context = await ui.browser.newContext({ viewport: { width: viewportWidth, height: 760 }, locale: "en-US", reducedMotion: "no-preference" });
  await context.addInitScript(width => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_collapse_cards_v1", "0");
    // Make the split narrow enough to force a line break with different platform fonts.
    if (width > 1000) localStorage.setItem("pi_n_changes_split_ratio", "0.5");
  }, viewportWidth);
  const errors = [];
  let page;
  await context.route("**/api/*", async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON() ?? {};
    if (command === "get_execution_output") {
      await route.fulfill({ json: { result: {
        runId: body.runId, executionId: body.executionId,
        content: fullLog, startOffset: 0, nextOffset: logBytes.length, totalBytes: logBytes.length,
        complete: true, status: "completed",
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
    await page.goto(`${ui.origin}/__changes?mode=serial&settled=1&bytes=${logBytes.length}&goal=${encodeURIComponent(userText)}`, { waitUntil: "domcontentloaded" });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();

    await page.locator(".serial-execution-body p").first().waitFor();
    await expect(page.locator(".initial-query-scroll")).toHaveCSS("opacity", "1");
    const sampleToggle = testId => page.getByTestId(testId).evaluate(async button => {
      const pane = document.querySelector(".conversation-pane");
      const stream = pane.querySelector(".chat-messages-stream");
      const scroll = stream.parentElement;
      const paragraph = stream.querySelector(".serial-execution-body p");
      const bubble = stream.querySelector(".chat-bubble-user");
      const sample = () => ({
        paneW: pane.getBoundingClientRect().width,
        streamW: stream.getBoundingClientRect().width,
        streamLeft: stream.getBoundingClientRect().left,
        opacity: Number(getComputedStyle(scroll).opacity),
        bottomGap: scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop,
        paraH: paragraph.getBoundingClientRect().height,
        paraRight: paragraph.getBoundingClientRect().right,
        userW: bubble.getBoundingClientRect().width,
        userH: bubble.getBoundingClientRect().height,
        userRight: bubble.getBoundingClientRect().right,
        paneRight: pane.getBoundingClientRect().right,
      });
      // Sample each reflow after the viewport's own ResizeObserver, before
      // paint. A timeout can force the next layout before its observers run.
      const frames = [sample()];
      const observer = new ResizeObserver(() => frames.push(sample()));
      observer.observe(pane);
      observer.observe(stream);
      button.click();
      await new Promise(resolve => setTimeout(resolve, 600));
      observer.disconnect();
      frames.push(sample());
      return frames;
    });

    for (const opening of [true, false]) {
      const [before, ...frames] = await sampleToggle(opening ? "workspace-changes-trigger" : "workspace-changes-close");
      const settled = frames.at(-1);
      assert.notEqual(before.paraH, settled.paraH, "the reply wraps differently in split and full width");
      assert.notEqual(before.userH, settled.userH, "the user message wraps differently in split and full width");
      const narrow = opening ? settled : before;
      const wide = opening ? before : settled;
      assert.equal(wide.streamW, 800, "sent messages and replies share the narrower conversation column");
      const inset = narrow.paneW - narrow.streamW;
      assert.ok(frames.every(frame => Math.abs(frame.streamW - Math.min(wide.streamW, frame.paneW - inset)) <= 2),
        "the transcript follows the available pane width on every frame");
      for (const frame of [before, ...frames]) {
        const left = frame.streamLeft - (frame.paneRight - frame.paneW);
        const right = frame.paneRight - (frame.streamLeft + frame.streamW);
        assert.ok(Math.abs(left - right) < 0.1, `uneven transcript margins: ${left}px vs ${right}px`);
        assert.ok(Math.abs(frame.paraRight - frame.userRight) < 0.1,
          `reply and user bubble must share the right edge: ${frame.paraRight} vs ${frame.userRight}`);
      }
      assert.ok(frames.some(frame => frame.userW > narrow.userW + 2 && frame.userW < wide.userW - 2),
        "the user bubble also passes through intermediate widths");
      assert.ok(frames.every(frame => frame.userRight <= frame.paneRight + 1 && frame.opacity >= 0.99),
        "the text stays visible and unclipped");
      assert.ok(before.bottomGap <= 2 && frames.every(frame => frame.bottomGap <= 2),
        `a reader following the latest reply stays at the bottom: ${frames.map(frame => frame.bottomGap)}`);
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const reducedMotion of ["no-preference", "reduce"]) test(`toggling File changes while reading a tall virtualized conversation keeps the anchored row steady (${reducedMotion})`, { timeout: 30_000 }, async () => {
  const fullLog = Array.from({ length: 60 }, (_, i) => JSON.stringify({
    type: "message",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: `Thinking step ${i}: reviewing layout changes.` },
        { type: "text", text: `Paragraph ${i}: Opening the right-hand workspace changes pane while scrolled up in a virtualized transcript must not double-compensate scrollTop as the conversation changes width.` },
      ],
    },
  })).join("\n") + "\n";
  const logBytes = Buffer.from(fullLog);

  const context = await ui.browser.newContext({ viewport: { width: 1000, height: 850 }, locale: "en-US", reducedMotion });
  await context.addInitScript(() => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_collapse_cards_v1", "1");
  });
  const errors = [];
  let page;
  await context.route("**/api/*", async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON() ?? {};
    if (command === "get_execution_output") {
      await route.fulfill({ json: { result: {
        runId: body.runId, executionId: body.executionId,
        content: fullLog, startOffset: 0, nextOffset: logBytes.length, totalBytes: logBytes.length,
        complete: true, status: "completed",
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
    await page.goto(`${ui.origin}/__changes?mode=serial&settled=1&bytes=${logBytes.length}`, { waitUntil: "domcontentloaded" });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();
    await page.mouse.move(400, 300);
    await page.mouse.wheel(0, -1800);
    await page.waitForTimeout(200);

    const before = await page.evaluate(() => {
      const scroll = document.querySelector(".initial-query-scroll");
      const sr = scroll.getBoundingClientRect();
      const rows = [...scroll.querySelectorAll("[data-transcript-id]")];
      const vis = rows.find(r => r.getBoundingClientRect().top >= sr.top - 4 && r.getBoundingClientRect().top < sr.bottom);
      return {
        visId: vis?.getAttribute("data-transcript-id") ?? null,
        visTop: vis ? Math.round(vis.getBoundingClientRect().top) : null,
      };
    });
    assert.ok(before.visId && before.visTop !== null, `expected an anchored visible row, got ${JSON.stringify(before)}`);

    for (const testId of ["workspace-changes-trigger", "workspace-changes-close"]) {
      const samples = await page.getByTestId(testId).evaluate(async (button, visId) => {
        button.click();
        const frames = [];
        const start = performance.now();
        do {
          await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
          const row = document.querySelector(`[data-transcript-id="${visId}"]`);
          frames.push(row?.getBoundingClientRect().top ?? null);
        } while (performance.now() - start < 600);
        return frames;
      }, before.visId);
      assert.ok(samples.every(top => top !== null && Math.abs(top - before.visTop) <= 4),
        `anchored row drifted from ${before.visTop}px on ${testId}: ${JSON.stringify(samples)}`);
    }
    // A deliberate scroll partway through the next open must own the viewport.
    await page.getByTestId("workspace-changes-trigger").evaluate(button => button.click());
    await page.mouse.wheel(0, -160);
    await page.locator(".conversation-pane").evaluate(pane => Promise.allSettled(pane.getAnimations().map(a => a.finished)));
    if (reducedMotion === "reduce") {
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    }
    const movedTop = await page.locator(`[data-transcript-id="${before.visId}"]`).evaluate(el => el.getBoundingClientRect().top);
    assert.ok(movedTop > before.visTop + 50, "the width transition must not undo a reader's wheel gesture");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("standalone File changes pane defaults to the sidebar width, resizes independently, and resets on double-click", { timeout: 30_000 }, async () => {
  const { page, context, errors } = await fixture("serial", { width: 1280, height: 850 });
  try {
    await page.getByTestId("workspace-changes-trigger").click();
    await expect(page.getByTestId("workspace-changes-pane")).toBeVisible();

    const paneWidth = () => page.locator(".graph-pane").evaluate(el => Math.round(el.getBoundingClientRect().width));
    const sidebarWidth = () => page.evaluate(() => Math.round(parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--sidebar-default-width"))));
    assert.equal(await paneWidth(), await sidebarWidth());

    const splitter = page.getByRole("separator", { name: "Resize file changes panel", exact: true });
    await splitter.focus();
    await splitter.press("ArrowLeft");
    assert.equal(await paneWidth(), await sidebarWidth() + 24);
    assert.equal(await page.evaluate(() => localStorage.getItem("pi_n_workbench_split_ratio")), null, "resizing File changes does not overwrite the graph split ratio");
    assert.ok(await page.evaluate(() => localStorage.getItem("pi_n_changes_split_ratio")) !== null, "resizing File changes persists its own split ratio");

    await splitter.dblclick();
    assert.equal(await paneWidth(), await sidebarWidth());
    await page.setViewportSize({ width: 1920, height: 850 });
    await expect.poll(paneWidth).toBe(await sidebarWidth());
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

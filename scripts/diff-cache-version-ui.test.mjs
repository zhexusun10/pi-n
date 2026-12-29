import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { expect } from "@playwright/test";
import { connectOrLaunchBrowser } from "./fixtures/ui-browser.mjs";
import { fixtureFileChangeSummary, fixtureFileChanges } from "./fixtures/current-api.mjs";
import { createServer } from "vite";

let server, browser, origin;
before(async () => {
  server = await createServer({
    cacheDir: "node_modules/.vite-diff-cache-version",
    server: { host: "127.0.0.1", port: 0, strictPort: false, open: false, hmr: false, watch: null },
    plugins: [{
      name: "diff-cache-version-fixture",
      configureServer(vite) {
        vite.middlewares.use(async (req, res, next) => {
          if (!req.url.startsWith("/__changes")) return next();
          res.setHeader("Content-Type", "text/html");
          res.end(await vite.transformIndexHtml(
            req.url,
            '<html><body style="margin:0"><div id="root"></div><script type="module" src="/scripts/fixtures/workspace-changes.tsx"></script></body></html>',
          ));
        });
      },
    }],
  });
  await server.listen();
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await connectOrLaunchBrowser();
});
after(async () => {
  await browser?.close();
  server?.httpServer?.closeAllConnections?.();
  await server?.close();
});

async function openFixture(mode, handlers) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 850 }, locale: "en-US", reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
  const errors = [];
  let page;
  await context.route("**/api/*", async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    if (command === "get_file_changes" && handlers.getFileChanges) {
      const result = handlers.getFileChanges(body);
      await route.fulfill(result === null
        ? { status: 503, json: { error: "temporary read failure" } }
        : { json: { result } });
      return;
    }
    if (command === "get_file_diff" && handlers.getFileDiff) {
      await route.fulfill({ json: { result: handlers.getFileDiff(body) } });
      return;
    }
    if (command === "get_execution_output") {
      const current = await page.evaluate(() => ({ outputText: window.changesAudit.outputText, running: window.changesAudit.running }));
      const bytes = Buffer.from(current.outputText);
      const startOffset = body.tail ? 0 : Math.min(body.offset ?? 0, bytes.length);
      await route.fulfill({
        json: {
          result: {
            runId: body.runId,
            executionId: body.executionId,
            content: bytes.subarray(startOffset).toString(),
            startOffset,
            nextOffset: bytes.length,
            totalBytes: bytes.length,
            complete: true,
            status: current.running ? "running" : "completed",
          },
        },
      });
      return;
    }
    const defaults = { list_files: { files: [] }, list_skills: { skills: [] }, get_merger_prompt: { prompt: "Resolve." } };
    await route.fulfill({ json: { result: defaults[command] ?? {} } });
  });
  page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  page.setDefaultTimeout(10_000);
  await page.goto(`${origin}/__changes?mode=${mode}`, { waitUntil: "networkidle" });
  await page.locator(".initial-query-scroll.conversation-ready").waitFor();
  return { page, context, errors };
}

test("same-line-count diffs refresh when content, owning actors, attempts or completion changes", { timeout: 30_000 }, async () => {
  let stage = {
    contentVersion: "git:base..v1",
    isRunning: false,
    line: "first",
  };
  let diffRequests = 0;
  let owner = { kind: "task", value: "worker" };
  let ownerExecution = "attempt-1";

  const { page, context, errors } = await openFixture("serial", {
    getFileChanges: (body) => ({
      offset: body.offset, limit: body.limit, orderVersion: "one-file",
      runId: body.runId,
      executionId: null,
      executionIds: null,
      summary: {
        files: [{
          path: "src/note.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
          isRunning: stage.isRunning,
          source: "git",
          ...(stage.contentVersion !== undefined ? { contentVersion: stage.contentVersion } : {}),
          owners: [owner],
          executionIds: [ownerExecution],
        }],
        totalFiles: 1,
        addedCount: 0,
        modifiedCount: 1,
        deletedCount: 0,
        renamedCount: 0,
        totalAdditions: 1,
        totalDeletions: 1,
        isRunning: stage.isRunning,
      },
    }),
    getFileDiff: (body) => {
      diffRequests += 1;
      assert.equal("nodes" in body, false);
      assert.equal(body.owners.length, 1);
      const [requested] = body.owners;
      const label = requested.kind === "task" ? requested.value : "Planner";
      return {
        runId: body.runId,
        path: body.path,
        oldPath: null,
        binary: false,
        truncated: false,
        hiddenLines: 0,
        lines: [
          { kind: "hunk", text: "@@ -1,1 +1,1 @@" },
          { kind: "removed", text: "base" },
          { kind: "added", text: `${label}: ${stage.line}` },
        ],
      };
    },
  });

  try {
    await page.getByTestId("workspace-changes-trigger").click();
    await page.getByTestId("changed-file-item").locator(".changed-file-row").click();
    const diff = page.getByTestId("changed-file-diff");
    await expect(diff).toContainText("worker: first");
    assert.equal(diffRequests, 1);

    // Same line counts (+1 -1), not running, but new contentVersion -> must re-fetch.
    stage = { contentVersion: "git:base..v2", isRunning: false, line: "second" };
    await page.evaluate(() => window.changesAudit.update());
    await expect(diff).toContainText("worker: second");
    assert.equal(diffRequests, 2);

    owner = { kind: "task", value: "reviewer" };
    await page.evaluate(() => window.changesAudit.update());
    await expect(diff).toContainText("reviewer: second");
    assert.equal(diffRequests, 3);

    // A Planner and a task literally called planner can write the same path.
    // The owner alone must be sufficient to refresh both the row and the diff.
    owner = { kind: "task", value: "planner" };
    await page.evaluate(() => window.changesAudit.update());
    await expect(diff).toContainText("planner: second");
    assert.equal(diffRequests, 4);
    owner = { kind: "planner" };
    await page.evaluate(() => window.changesAudit.update());
    await expect(diff).toContainText("Planner: second");
    assert.equal(diffRequests, 5);
    owner = { kind: "task", value: "reviewer" };

    // Transition into running with same content.
    stage = { contentVersion: "git:base..v2", isRunning: true, line: "second" };
    await page.evaluate(() => window.changesAudit.update());
    await expect(diff).toContainText("reviewer: second");
    const runningRequests = diffRequests;

    // Completion with same line counts (+1 -1) and NO contentVersion must still
    // invalidate the cache and show "third" instead of resurrecting "first".
    stage = { contentVersion: undefined, isRunning: false, line: "third" };
    await page.evaluate(() => window.changesAudit.settle());
    await expect(diff).toContainText("reviewer: third");
    assert.ok(diffRequests > runningRequests, "completion must re-fetch updated diff");

    // A new owning attempt can change the patch without changing its line
    // counts or providing a content fingerprint (e.g. historical fallback).
    const completedRequests = diffRequests;
    ownerExecution = "attempt-2";
    stage = { ...stage, line: "replacement attempt" };
    await page.evaluate(() => window.changesAudit.update());
    await expect(diff).toContainText("reviewer: replacement attempt");
    assert.ok(diffRequests > completedRequests, "new execution ownership must invalidate the diff");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("refreshing a large file diff preserves the lines the reader has revealed", { timeout: 30_000 }, async () => {
  let version = "initial";
  const { page, context, errors } = await openFixture("serial&settled=1", {
    getFileChanges: body => fixtureFileChanges(body, fixtureFileChangeSummary([
      { path: "large.ts", status: "modified", additions: 420, deletions: 0, contentVersion: version },
    ])),
    getFileDiff: body => ({ runId: body.runId, path: body.path, oldPath: null, binary: false,
      truncated: false, hiddenLines: 0,
      lines: Array.from({ length: 420 }, (_, i) => ({ kind: "added", text: `${version} line ${i}` })),
    }),
  });
  try {
    await page.getByTestId("workspace-changes-trigger").click();
    await page.getByTestId("changed-file-item").locator(".changed-file-row").click();
    const diff = page.getByTestId("changed-file-diff");
    await expect(diff.locator(".diff-line")).toHaveCount(300);
    await diff.locator(".changed-file-diff-more-btn").click();
    await expect(diff.locator(".diff-line")).toHaveCount(420);
    version = "updated";
    await page.evaluate(() => window.changesAudit.update());
    await expect(diff.locator(".diff-line").first()).toContainText("updated line 0");
    await expect(diff.locator(".diff-line")).toHaveCount(420);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("failed file-change reads back off and reopening requests a fresh projection", { timeout: 30_000 }, async () => {
  let failing = false, attempts = 0;
  const { page, context } = await openFixture("serial&settled=1", {
    getFileChanges(body) {
      attempts++;
      if (failing) return null;
      const path = attempts === 1 ? "src/before.ts" : "src/after.ts";
      return fixtureFileChanges(body, fixtureFileChangeSummary([{ path, status: "modified", additions: 1, deletions: 0 }]));
    },
  });
  try {
    const trigger = page.getByTestId("workspace-changes-trigger");
    const rows = page.getByTestId("changed-file-item");
    await expect(trigger).toBeEnabled();
    const now = new Date();
    await page.clock.install({ time: now });
    await page.clock.pauseAt(new Date(+now + 100));
    failing = true;
    const waitForFailure = () => page.waitForResponse(response =>
      response.url().endsWith("/api/get_file_changes") && response.status() === 503);
    const openRead = waitForFailure();
    await trigger.click();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await page.clock.runFor(100);
    await (await openRead).finished();
    const retry = waitForFailure();
    await page.clock.runFor(2_100);
    await (await retry).finished();
    await page.clock.runFor(2_100);
    assert.equal(attempts, 3, "a second failure waits longer than the normal polling interval");
    await expect(rows).toHaveText(/before\.ts/);
    failing = false;
    await trigger.click();
    await trigger.click();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await page.clock.runFor(100);
    await expect(rows).toHaveText(/after\.ts/);
    assert.equal(attempts, 4);
  } finally { await context.close(); }
});

for (const scenario of ["stable", "changed", "updated", "same totals", "short page", "multi-page", "settled on expansion"]) test(
  `remote file-change pagination with ${scenario} order metadata`,
  { timeout: 30_000 }, async () => {
  const allFiles = Array.from({ length: scenario === "multi-page" ? 505 : 85 }, (_, i) => ({
    path: `src/page-${String(i).padStart(3, "0")}.ts`,
    status: "modified",
    additions: 1,
    deletions: 0,
    contentVersion: `v:${i}`,
  }));
  const seenOffsets = [];
  let orderVersion = "initial";
  let shortPage = false;
  let changeBetweenPages = false;
  let summaryRunning = scenario === "settled on expansion";

  const { page, context, errors } = await openFixture("serial&settled=1", {
    getFileChanges: (body) => {
      const offset = body.offset ?? 0;
      const limit = body.limit ?? 60;
      seenOffsets.push({ offset, limit });
      return {
        runId: body.runId,
        executionId: null,
        executionIds: null,
        offset,
        limit,
        orderVersion,
        summary: {
          files: shortPage && offset + limit > 60 ? [] : allFiles.slice(offset, offset + limit),
          totalFiles: allFiles.length,
          addedCount: 0,
          modifiedCount: allFiles.length,
          deletedCount: 0,
          renamedCount: 0,
          totalAdditions: allFiles.reduce((total, file) => total + file.additions, 0) + Number(offset >= 500 && changeBetweenPages),
          totalDeletions: 0,
          isRunning: summaryRunning,
        },
      };
    },
    getFileDiff: body => ({
      runId: body.runId, path: body.path, oldPath: null, binary: false, truncated: false, hiddenLines: 0,
      lines: [{ kind: "added", text: allFiles[0].contentVersion === "updated" ||
        (scenario === "settled on expansion" && !summaryRunning) ? "new content" : "old content" }],
    }),
  });

  try {
    await page.getByTestId("workspace-changes-trigger").click();
    const rows = page.getByTestId("changed-file-item");
    await expect(rows).toHaveCount(60);
    if (scenario === "multi-page") {
      const more = page.getByTestId("workspace-changes-load-more");
      for (let count = 120; count <= 480; count += 60) {
        await more.click();
        await expect(rows).toHaveCount(count);
      }
      assert.ok(seenOffsets.some(request => request.offset === 420 && request.limit === 60));
      assert.ok(seenOffsets.every(request => request.limit <= 60), "stable expansion never re-reads the growing prefix");
      orderVersion = "reordered";
      changeBetweenPages = true;
      const tail = page.waitForResponse(response => response.url().endsWith("/api/get_file_changes") &&
        response.request().postDataJSON().offset === 500);
      await more.click();
      await tail;
      await expect(more).toBeEnabled();
      await expect(rows).toHaveCount(480);
      changeBetweenPages = false;
      await more.click();
      await expect(rows).toHaveCount(505);
      assert.deepEqual(seenOffsets.slice(-2), [{ offset: 0, limit: 500 }, { offset: 500, limit: 40 }]);
      assert.deepEqual(errors, []);
      return;
    }
    await expect(page.getByTestId("workspace-changes-load-more")).toContainText("Load 25 more");
    if (scenario === "changed") {
      const removed = allFiles.shift();
      allFiles.push({ ...removed, path: "src/page-new.ts" });
      orderVersion = "updated";
    } else if (scenario === "updated") {
      // The first row stays first when its line count increases.
      allFiles[0] = { ...allFiles[0], additions: 2, contentVersion: "updated" };
    }
    const firstRow = rows.filter({ hasText: "page-000.ts" });
    const loadMore = page.getByTestId("workspace-changes-load-more");
    const expectUpdatedDiff = scenario === "same totals" || scenario === "settled on expansion";
    if (expectUpdatedDiff) {
      await firstRow.locator(".changed-file-row").click();
      await expect(firstRow.getByTestId("changed-file-diff")).toContainText("old content");
      if (scenario === "same totals") allFiles[0] = { ...allFiles[0], contentVersion: "updated" };
      summaryRunning = false;
    }
    shortPage = scenario === "short page";
    const expansion = page.waitForResponse(response => response.url().endsWith("/api/get_file_changes") &&
      (response.request().postDataJSON().offset > 0 || response.request().postDataJSON().limit > 60));
    await loadMore.click();
    await expansion;
    if (scenario === "short page") {
      await expect(loadMore).toBeEnabled();
      await expect(rows).toHaveCount(60);
      shortPage = false;
      await loadMore.click();
    }
    await expect(rows).toHaveCount(85);
    await expect(page.getByTestId("workspace-changes-truncated")).toHaveCount(0);
    if (scenario === "changed") {
      await expect(rows.filter({ hasText: "page-000.ts" })).toHaveCount(0);
      await expect(rows.filter({ hasText: "page-060.ts" })).toHaveCount(1);
      await expect(rows.filter({ hasText: "page-new.ts" })).toHaveCount(1);
    }
    if (scenario === "updated") {
      await expect(rows.filter({ hasText: "page-000.ts" }).locator(".diff-stat-add")).toHaveText("+2");
    }
    if (expectUpdatedDiff) {
      await expect(firstRow.getByTestId("changed-file-diff")).toContainText("new content");
    }
    const expanded = seenOffsets.filter(entry => entry.offset > 0 || entry.limit > 60);
    const nextPage = { offset: 60, limit: 60 };
    const rebuilt = { offset: 0, limit: 120 };
    assert.deepEqual(expanded, [nextPage, ...(["changed", "updated", "settled on expansion"].includes(scenario) ? [rebuilt] :
        scenario === "short page" ? [nextPage] : [])]);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("live file-change polling sweeps bounded pages without losing loaded rows or stale tail diffs", { timeout: 30_000 }, async () => {
  const files = Array.from({ length: 2000 }, (_, i) => ({ path: `file-${String(i).padStart(4, "0")}.ts`,
    status: "modified", additions: 2 * (2000 - i), deletions: 0, contentVersion: `v${i}` }));
  const totals = fixtureFileChangeSummary(files, true);
  const requests = [];
  const { page, context, errors } = await openFixture("serial", {
    getFileChanges: body => {
      const { offset, limit } = body;
      requests.push({ offset, limit });
      return fixtureFileChanges(body, totals);
    },
    getFileDiff: body => ({ runId: body.runId, path: body.path, lines: [{ kind: "added", text: files[510].contentVersion }] }),
  });
  try {
    await page.clock.install();
    await page.getByTestId("workspace-changes-trigger").click();
    const rows = page.getByTestId("changed-file-item");
    await expect(rows).toHaveCount(60);
    for (let count = 120; count <= 540; count += 60) {
      await page.getByTestId("workspace-changes-load-more").click();
      await expect(rows).toHaveCount(count);
    }
    const row = rows.filter({ hasText: "file-0510.ts" });
    await row.locator(".changed-file-row").click();
    await expect(row.getByTestId("changed-file-diff")).toContainText("v510");
    files[510] = { ...files[510], additions: files[510].additions + 1, contentVersion: "fresh tail" };
    totals.totalAdditions++;
    requests.length = 0;
    await page.clock.runFor(2_100);
    await expect.poll(() => requests.length).toBe(1);
    await page.clock.runFor(2_100);
    await expect(row.getByTestId("changed-file-diff")).toContainText("fresh tail");
    await expect(row.locator(".diff-stat-add")).toHaveText(`+${files[510].additions}`);
    assert.deepEqual(requests, [{ offset: 0, limit: 500 }, { offset: 500, limit: 40 }]);
    await expect(rows).toHaveCount(540);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

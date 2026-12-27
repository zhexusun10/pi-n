import { expect } from "@playwright/test";
import { fixtureFileChanges } from "./current-api.mjs";
import { routeFixtureApi } from "./ui-api.mjs";
import { registerUiFixtureServer } from "./ui-fixture-server.mjs";

export async function expectClosed(page, trigger) {
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByTestId("workspace-changes-panel")).toHaveCount(0);
}

export async function filePaths(page) {
  return page.getByTestId("changed-file-item").evaluateAll(items => items.map(item => item.getAttribute("data-file-path")));
}

export function defaultDiffFor(body) {
  return {
    runId: body.runId,
    path: body.path,
    oldPath: body.oldPath ?? null,
    binary: body.path.endsWith(".bin") || body.path.endsWith(".png"),
    truncated: false,
    hiddenLines: 0,
    lines: body.path.endsWith(".bin") ? [] : [
      { kind: "hunk", text: "@@ -1,3 +1,4 @@ export function sample() {" },
      { kind: "context", text: "  const keep = true;" },
      { kind: "removed", text: "  return oldValue;" },
      { kind: "added", text: "  const next = compute();" },
      { kind: "added", text: "  return next;" },
    ],
  };
}

export function changesResult(paths, totalFiles = paths.length) {
  return { runId: "changes-run", executionId: null, summary: {
    files: paths.map(path => ({ path, status: "modified", additions: 1, deletions: 0, source: "git" })),
    totalFiles, addedCount: 0, modifiedCount: totalFiles, deletedCount: 0, renamedCount: 0,
    totalAdditions: totalFiles, totalDeletions: 0, isRunning: false,
  } };
}

export function registerWorkspaceChanges(file) {
  const ui = registerUiFixtureServer(file, ["scripts/fixtures/workspace-changes.tsx"], {
    name: "workspace-changes-fixture",
    configureServer(vite) {
      vite.middlewares.use(async (req, res, next) => {
        if (!req.url.startsWith("/__changes")) return next();
        res.setHeader("Content-Type", "text/html");
        res.end(await vite.transformIndexHtml(req.url, '<html><body style="margin:0"><div id="root"></div><script type="module" src="/scripts/fixtures/workspace-changes.tsx"></script></body></html>'));
      });
    },
  });

  async function fixture(mode, viewport = { width: 1280, height: 850 }, getFileChanges, getExecutionOutput, waitUntil = getExecutionOutput ? "domcontentloaded" : "networkidle", getFileDiff) {
    const context = await ui.browser.newContext({ viewport, locale: "en-US", reducedMotion: "reduce" });
    await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
    const errors = [];
    let page;
    await routeFixtureApi(context, async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      if (command === "get_execution_output" && getExecutionOutput) {
        const result = await getExecutionOutput(route.request().postDataJSON());
        await route.fulfill({ json: { result } }).catch(() => {});
        return;
      }
      if (command === "get_file_changes" && getFileChanges) {
        const body = route.request().postDataJSON();
        let result;
        try { result = await getFileChanges(body); }
        catch {
          await route.fulfill({ status: 503, json: { error: "temporary read failure" } });
          return;
        }
        await route.fulfill({ json: { result: fixtureFileChanges(body, result.summary) } });
        return;
      }
      if (command === "get_file_diff") {
        const body = route.request().postDataJSON();
        const result = getFileDiff ? await getFileDiff(body) : defaultDiffFor(body);
        await route.fulfill({ json: { result } });
        return;
      }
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
      const defaults = { list_files: { files: [] }, list_skills: { skills: [] }, get_merger_prompt: { prompt: "Resolve the conflict." } };
      if (!(command in defaults)) errors.push(`Unexpected API: ${command}`);
      await route.fulfill({ json: { result: defaults[command] ?? {} } });
    });
    page = await context.newPage();
    page.on("pageerror", error => errors.push(String(error)));
    page.setDefaultTimeout(10_000);
    // A cold Vite dependency scan can outlast the interaction timeout.
    await page.goto(`${ui.origin}/__changes?mode=${mode}`, { waitUntil, timeout: 20_000 });
    await page.locator(".initial-query-scroll.conversation-ready").waitFor();
    return { page, context, errors };
  }
  return { ui, fixture };
}

import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixtureSummaries, fixtureFileChanges, fixtureFileChangeSummary } from "./fixtures/current-api.mjs";
import { connectOrLaunchBrowser } from "./fixtures/ui-browser.mjs";
import test, { before, after } from "node:test";
import { createServer } from "vite";

let server;
let browser;
let origin;

before(async () => {
  server = await createServer({
    cacheDir: "node_modules/.vite-workspace-ui",
    // The fixture serves only the app. Don't scan every HTML file in the Pi submodule on a cold start.
    optimizeDeps: { entries: ["index.html"] },
    server: { host: "127.0.0.1", port: 0, strictPort: false, open: false, hmr: false, watch: null },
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

// Observe the full transition, not just its final rectangle: a position projection
// can otherwise hide a jump behind an eventually correct composer layout.
async function sampleHomeComposerToggle(page, expanded, collapsedHeight) {
  await page.waitForFunction(() => {
    const box = document.querySelector(".landing-screen .prompt-box-container");
    if (!box) return false;
    const t = getComputedStyle(box).transform;
    return (t === "none" || t === "matrix(1, 0, 0, 1, 0, 0)" || t === "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)") && box.getAnimations().length === 0;
  });
  return page.evaluate(({ expanded, collapsedHeight }) => new Promise((resolve, reject) => {
    const box = document.querySelector(".landing-screen .prompt-box-container");
    const title = document.querySelector(".landing-title-copy");
    const samples = [];
    const started = performance.now();
    let settled = 0;
    const sample = () => {
      const rect = box.getBoundingClientRect();
      const style = getComputedStyle(title);
      const activeMode = box.querySelector(".prompt-box-mode-btn.active").getBoundingClientRect();
      const pill = box.querySelector(".prompt-box-mode-pill-indicator").getBoundingClientRect();
      const frame = { top: rect.top, bottom: rect.bottom, height: rect.height,
        opacity: Number(style.opacity), visibility: style.visibility,
        pillOffsetX: pill.left - activeMode.left, pillOffsetY: pill.top - activeMode.top,
        pillWidthError: pill.width - activeMode.width, pillHeightError: pill.height - activeMode.height };
      samples.push(frame);
      // Cursor updates cause React renders while height is animated, as in real editing.
      if (box.hasAttribute("data-resizing")) {
        const input = box.querySelector("textarea");
        const cursor = samples.length % input.value.length;
        input.setSelectionRange(cursor, cursor);
        input.dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowRight", bubbles: true }));
      }
      const targetHeight = expanded ? innerHeight * 0.8 : collapsedHeight;
      const atTarget = Math.abs(rect.height - targetHeight) < 1 && !box.hasAttribute("data-resizing") &&
        (expanded ? frame.visibility === "hidden" : frame.visibility === "visible" && frame.opacity === 1);
      settled = atTarget ? settled + 1 : 0;
      if (settled >= 4) return resolve(samples);
      if (performance.now() - started > 5000) return reject(new Error(`Composer did not settle: ${JSON.stringify(frame)}`));
      requestAnimationFrame(sample);
    };
    sample();
    box.querySelector(".prompt-box-expand-btn").click();
  }), { expanded, collapsedHeight });
}

for (const reducedMotion of ["reduce", "no-preference"]) test(`workspace card Local changes uses the shared sidebar on Home and in Direct and Compile (${reducedMotion})`, { timeout: 45_000 }, async () => {
  const alpha = { path: "/mock/alpha", name: "Alpha" };
  const beta = { path: "/mock/beta", name: "Beta" };
  const config = { repository: alpha.path, model: "test/model" };
  const empty = { runId: "", phase: "draft", originalGoal: "", graph: { nodes: [], edges: [] }, nodes: {},
    executions: [], events: [], mergers: [], approved: false, paused: false, base: "", feedbackCounts: {} };
  const runs = ["serial", "graph"].map(planType => ({
    ...empty, config, runId: planType, originalGoal: planType, planType, phase: "completed",
    graph: { nodes: [{ id: "task", task: "Test" }], edges: [] },
    nodes: { task: { status: "completed", revision: 0, instruction: "" } },
  }));
  const shared = { path: "src/shared.ts", status: "modified", additions: 1, deletions: 1 };
  const untracked = { path: "z-notes.md", status: "added", source: "untracked", additions: 2, deletions: 0 };
  let version = "first";
  let plain = false;
  const calls = [], errors = [];
  const context = await browser.newContext({ viewport: { width: 1280, height: 768 }, locale: "en-US", reducedMotion });
  try {
    await context.addInitScript(projects => {
      localStorage.setItem("pi_n_language_v1", "en");
      localStorage.setItem("pi_n_projects", JSON.stringify(projects.map((p, i) => ({ ...p, id: p.path, lastOpened: 2 - i }))));
    }, [alpha, beta]);
    await context.route("**/api/*", async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      calls.push({ command, body });
      const snapshot = runs.find(run => run.runId === body.runId) ?? empty;
      const data = {
        bootstrap: { config, snapshot: empty, runs: runs.map(r => r.runId), conversations: fixtureSummaries(runs),
          repositoryInfo: alpha, dataPath: "/mock/.pi-n" },
        history: snapshot, snapshot, snapshot_if_changed: { version: "fixed", snapshot: null },
        repository_status: { repository: body.repository, valid: true,
          ...(body.repository === alpha.path && { localChangeCount: plain ? null : 2 }) },
        list_plannings: [], list_files: { files: [] },
        list_skills: { skills: [] }, provider_auth: { providers: [], models: [] },
        get_file_changes: fixtureFileChanges(body, fixtureFileChangeSummary([{ ...shared, path: "run-only.ts" }])),
        get_local_file_changes: plain ? null : { repository: body.repository, branch: "main",
          staged: fixtureFileChangeSummary([shared]),
          unstaged: { ...fixtureFileChangeSummary([{ ...shared, contentVersion: version }, untracked]), incomplete: true } },
        get_local_file_diff: { path: body.path, runId: "", lines: [{ kind: "added", text: body.staged ? "index" : version }] },
        open_local_file: { path: body.path },
      };
      await route.fulfill({ json: { result: data[command] ?? null } }).catch(() => {});
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    page.on("pageerror", error => errors.push(String(error)));
    await page.goto(origin, { timeout: 20_000 });
    const card = name => page.locator(".project-workspace-item", { hasText: name });
    const open = async name => {
      await card(name).click({ button: "right" });
      await expect(page.getByRole("menu").getByRole("status")).toHaveCount(0);
      await page.getByRole("menuitem", { name: "Local changes", exact: true }).click();
      await expect(page.getByTestId("workspace-changes-summary")).toContainText(name);
    };
    const pane = page.getByTestId("workspace-changes-pane");
    const close = page.getByTestId("workspace-changes-close");
    const draft = page.locator(".landing-screen textarea");
    await draft.fill("Keep this draft");
    assert.ok(!calls.some(c => c.command === "get_local_file_changes"));
    // An older backend without localChangeCount still reports both groups on hover.
    await card("Beta").hover();
    await expect(page.getByRole("tooltip")).toContainText("2 files changed");
    await open("Beta");
    await expect(card("Alpha")).toHaveAttribute("aria-current", "true");
    await expect(pane.getByText("main")).toBeVisible();
    const fileIcons = pane.locator(".changed-file-icon");
    assert.deepEqual(await fileIcons.evaluateAll(icons => icons.map(icon => icon.getAttribute("aria-label"))),
      ["Modified", "Untracked", "Modified"]);
    const iconShapes = await fileIcons.locator("svg").evaluateAll(svgs => svgs.map(svg => svg.innerHTML));
    assert.equal(iconShapes.length, 3);
    assert.equal(iconShapes[0], iconShapes[2], "the same file type shares an icon");
    assert.notEqual(iconShapes[0], iconShapes[1], "Markdown and TypeScript use different icons");
    await expect(pane).toHaveCSS("animation-name", reducedMotion === "reduce" ? "none" : "local-changes-enter");
    await pane.evaluate(el => Promise.allSettled(el.getAnimations().map(animation => animation.finished)));
    // Incomplete totals omit the right-hand +/- stats, not the left alignment.
    const insets = await pane.locator(".local-changes-heading").evaluateAll(headings =>
      headings.map(button => button.querySelector("svg").getBoundingClientRect().left - button.getBoundingClientRect().left));
    assert.ok(insets.length === 2 && insets[0] === insets[1] && insets[1] < 12, JSON.stringify(insets));
    assert.ok(!calls.some(c => c.command === "get_file_changes" || c.command === "get_local_file_diff"));
    const gripStyle = (el, pseudo) => {
      const style = getComputedStyle(el, pseudo);
      return [style.width, style.height, style.borderRadius, style.backgroundColor, style.transitionDuration];
    };
    const sidebarGrip = await page.locator(".sidebar-resizer").evaluate(gripStyle, "::before");
    const expectSidebarGrip = async divider => {
      const grip = divider.locator(".resizer-handle");
      await expect(grip).toHaveCSS("opacity", "0");
      await divider.hover();
      await expect(grip).toHaveCSS("opacity", "1");
      assert.deepEqual(await grip.evaluate(gripStyle), sidebarGrip);
      await expect(divider).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    };
    const divider = page.getByRole("separator", { name: "Resize file changes panel" });
    await expect(pane).toHaveCSS("width", "320px");
    await expectSidebarGrip(divider);
    // Drag past the minimum so the pointer leaves the grip without closing the pane.
    const { x, y, height } = await divider.boundingBox();
    await page.mouse.down();
    await page.mouse.move(x + 30, y + height / 2);
    await expect(divider.locator(".resizer-handle")).toHaveCSS("opacity", "1");
    await page.mouse.up();
    await expect(divider.locator(".resizer-handle")).toHaveCSS("opacity", "0");
    await divider.press("ArrowLeft");
    await expect(pane).toHaveCSS("width", "344px");
    const input = await draft.boundingBox();
    assert.ok(input.x + input.width < (await pane.boundingBox()).x);
    const both = pane.locator('[data-file-path="src/shared.ts"]');
    for (const row of await both.all()) await row.locator(".changed-file-row").click();
    await expect(pane.locator(".diff-line-code")).toHaveText(["index", "first"]);
    version = "second";
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(pane.locator(".diff-line-code")).toHaveText(["index", "second"]);
    await both.last().locator(".changed-file-open-btn").click();
    await expect.poll(() => calls.find(c => c.command === "open_local_file")?.body).toMatchObject({
      repository: beta.path, staged: false, path: shared.path,
    });
    assert.ok(calls.filter(c => c.command.includes("local_file")).every(c => c.body.repository === beta.path && !c.body.runId));
    plain = true;
    await open("Alpha");
    await expect(pane).toContainText("This workspace is not a Git repository.");
    await expect(both).toHaveCount(0);
    plain = false;
    const refresh = pane.getByRole("button", { name: "Refresh local changes" });
    // Park the pointer off the workspace cards so a hover-preview read does not
    // consume the pane's single injected failure.
    await page.mouse.move(600, 400);
    await page.waitForTimeout(400);
    await page.route("**/api/get_local_file_changes", route =>
      route.fulfill({ status: 503, json: { error: "Checkout unavailable" } }), { times: 1 });
    await refresh.click();
    await expect(pane.getByRole("alert")).toContainText("Checkout unavailable");
    await pane.getByRole("button", { name: "Retry" }).click();
    await expect(both).toHaveCount(2);
    await page.setViewportSize({ width: 600, height: 768 });
    await expect(divider).toBeHidden();
    await expect(draft).toBeHidden();
    await close.click();
    await expect(pane).toHaveCount(0);
    await expect(draft).toBeVisible();
    await expect(draft).toHaveValue("Keep this draft");
    await page.setViewportSize({ width: 1280, height: 768 });

    for (const mode of ["serial", "graph"]) {
      await page.locator(`.run-item[data-run-id="${mode}"]`).click();
      const trigger = page.getByTestId("workspace-changes-trigger");
      await expect(trigger).toBeEnabled();
      await open("Beta");
      await expect(both).toHaveCount(2);
      if (mode === "serial") await expect(pane).toHaveCSS("animation-name", reducedMotion === "reduce" ? "none" : "local-changes-enter");
      await expect(trigger).toHaveAttribute("aria-expanded", "false");
      await trigger.click();
      await expect(pane).toContainText("run-only.ts");
      await expect(trigger).toHaveAttribute("aria-expanded", "true");
      await open("Alpha");
      await expect(both).toHaveCount(2);
      await expect(pane).toHaveCount(1);
      if (mode === "graph") await page.getByTestId("right-pane-tab-graph").click();
      else await close.click();
      await expect(pane).toHaveCount(0);
      if (mode === "graph") {
        await expect(page.locator(".graph-view-layer")).toBeVisible();
        await expectSidebarGrip(page.getByRole("separator", { name: "Resize execution graph" }));
      }
    }
    await open("Alpha");
    await card("Beta").click();
    await expect(pane).toHaveCount(0);
    await expect(card("Beta")).toHaveAttribute("aria-current", "true");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const active of [true, false]) test(`workspace preview loads once per hover without polling and hands off to the pane (active: ${active})`, { timeout: 30_000 }, async () => {
  const project = { path: "/mock/project", name: "Project" };
  const checkout = active ? project : { path: "/mock/other", name: "Other" };
  const config = { repository: project.path, model: "test/model" };
  const snapshot = { runId: "", phase: "draft", graph: { nodes: [], edges: [] }, nodes: {}, executions: [], events: [] };
  const context = await browser.newContext({ viewport: { width: 1280, height: 768 }, locale: "en-US", reducedMotion: "reduce" });
  let counts = 0, lists = 0, branches = 0;
  let localCount = 1, commit = "12345678";
  const firstCount = Promise.withResolvers();
  const secondCount = Promise.withResolvers();
  const firstBranch = Promise.withResolvers();
  const listGates = Array.from({ length: 4 }, () => Promise.withResolvers());
  try {
    await context.addInitScript(projects => {
      localStorage.setItem("pi_n_language_v1", "en");
      localStorage.setItem("pi_n_projects", JSON.stringify(projects.map((p, i) => ({ ...p, id: p.path, lastOpened: 2 - i }))));
    }, active ? [project] : [project, checkout]);
    await context.route("**/api/*", async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      let result = {
        bootstrap: { config, snapshot, runs: [], conversations: [], repositoryInfo: project, dataPath: "/mock/.pi-n" },
        repository_status: { repository: body.repository, valid: true, branchStatus: { branch: "main", commit: "12345678" } },
        list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] }, provider_auth: { providers: [], models: [] },
      }[command] ?? null;
      if (!active && command === "repository_status" && body.repository === checkout.path && body.includeBranch) {
        result.branchStatus.commit = branches++ === 0 ? await firstBranch.promise : commit;
      }
      if (command === "repository_status" && body.includeLocalChangeCount) {
        const n = counts++;
        result.localChangeCount = body.repository === checkout.path
          ? (n === 0 ? await firstCount.promise : n === 1 ? await secondCount.promise : localCount) : 0;
      }
      if (command === "get_local_file_changes") {
        const path = await listGates[lists++]?.promise;
        result = { repository: checkout.path, branch: "main", staged: fixtureFileChangeSummary([]),
          unstaged: fixtureFileChangeSummary([{ path, status: "modified", additions: 1, deletions: 1 }]) };
      }
      await route.fulfill({ json: { result } }).catch(() => {});
    });
    const page = await context.newPage();
    await page.clock.install();
    await page.goto(origin);
    const card = page.locator(".project-workspace-item", { hasText: checkout.name });
    await expect(page.locator(".project-workspace-item.active")).toContainText("main");
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
    const count = page.getByRole("tooltip").locator(".workspace-branch-changes");
    const action = page.getByRole("menuitem", { name: "Local changes", exact: true });
    const pane = page.getByTestId("workspace-changes-pane");
    const preview = async () => {
      await card.hover();
      await page.clock.runFor(360);
      await expect(count).toBeVisible();
      await page.clock.runFor(10);
    };
    const tooltip = page.getByRole("tooltip");
    const skeleton = tooltip.locator(".sidebar-skeleton-line");
    assert.equal(counts, 0, "no worktree scan before the first hover");
    await preview();
    await expect.poll(() => counts).toBe(1);
    await expect(skeleton).toHaveCount(active ? 1 : 5);
    firstBranch.resolve("12345678");
    await expect(tooltip).toContainText("12345678");
    await expect(skeleton).toHaveCount(1);
    firstCount.resolve(1);
    await expect(count).toHaveText("1 file changed");
    await expect(skeleton).toHaveCount(0);
    // No polling: time passing while hovered must not re-read the count or refs.
    await page.clock.runFor(10_000);
    assert.equal(counts, 1, "hovering does not poll the count");
    assert.equal(branches, active ? 0 : 1, "hovering does not poll branch refs");
    await page.mouse.move(600, 300);
    await expect(tooltip).toHaveCount(0);
    await preview();
    // Even with a cached count, re-hover shows the skeleton, not a stale number.
    await expect.poll(() => counts).toBe(2);
    await expect(count.locator(".sidebar-skeleton-line")).toBeVisible();
    await expect(count).not.toHaveText("1 file changed");
    secondCount.resolve(1);
    await expect(count).toHaveText("1 file changed");
    await expect(tooltip).toContainText("12345678");
    await expect(skeleton).toHaveCount(0);
    assert.equal(lists, 0, "the preview count does not trigger a full list");
    await card.click({ button: "right" });
    await expect(count).toHaveCount(0);
    await action.hover();
    await expect.poll(() => lists).toBe(1);
    await action.click();
    await expect(pane).toBeVisible();
    await page.clock.runFor(180);
    await expect(pane.locator(".spin")).toHaveCount(0);
    await page.clock.runFor(30);
    await expect(pane.locator(".spin")).toHaveCount(1);
    listGates[0].resolve("first.ts");
    await expect(pane).toContainText("first.ts");
    assert.equal(lists, 1, "the menu and pane share the first read");
    await page.getByTestId("workspace-changes-close").click();
    await expect(pane).toHaveCount(0);

    localCount = 2; commit = "87654321";
    await preview();
    await expect.poll(() => counts).toBe(3);
    await expect(count).toHaveText("2 files changed");
    if (!active) await expect(tooltip).toContainText("87654321");
    await card.click({ button: "right" });
    await action.focus();
    await expect.poll(() => lists).toBe(2);
    await action.press("Enter");
    await expect(pane).toContainText("first.ts");
    await page.clock.runFor(300);
    await expect(pane.locator(".spin")).toHaveCount(0);
    listGates[1].resolve("updated.ts");
    await expect(pane).toContainText("updated.ts");
    await expect(pane).not.toContainText("first.ts");
    assert.equal(lists, 2);

    // A manual refresh supersedes the current poll, even when Git has
    // not returned the older list yet.
    await page.clock.runFor(3_100);
    await expect.poll(() => lists).toBe(3);
    await pane.getByRole("button", { name: "Refresh local changes" }).click();
    await page.clock.runFor(20);
    await expect.poll(() => lists).toBe(4);
    listGates[3].resolve("refreshed.ts");
    await expect(pane).toContainText("refreshed.ts");
    listGates[2].resolve("stale.ts");
    await page.route("**/api/get_local_file_changes", route =>
      route.fulfill({ status: 503, json: { error: "Temporary error" } }), { times: 1 });
    await page.clock.runFor(3_100);
    await expect(pane.getByRole("alert")).toContainText("Temporary error");
    await expect(pane).toContainText("refreshed.ts");
    await expect(pane.locator(".spin")).toHaveCount(0);
  } finally {
    firstCount.resolve(); secondCount.resolve(); firstBranch.resolve();
    for (const gate of listGates) gate.resolve();
    await context.close();
  }
});

test("open Local changes pane backs off a stable worktree poll and speeds up on change", { timeout: 30_000 }, async () => {
  const project = { path: "/mock/project", name: "Project" };
  const config = { repository: project.path, model: "test/model" };
  const snapshot = { runId: "", phase: "draft", graph: { nodes: [], edges: [] }, nodes: {}, executions: [], events: [] };
  const context = await browser.newContext({ viewport: { width: 1280, height: 768 }, locale: "en-US", reducedMotion: "reduce" });
  let reads = 0;
  let changing = false;
  try {
    await context.addInitScript(project => {
      localStorage.setItem("pi_n_language_v1", "en");
      localStorage.setItem("pi_n_projects", JSON.stringify([{ ...project, id: project.path, lastOpened: 1 }]));
    }, project);
    await context.route("**/api/*", async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      let result = {
        bootstrap: { config, snapshot, runs: [], conversations: [], repositoryInfo: project, dataPath: "/mock/.pi-n" },
        repository_status: { repository: body.repository, valid: true, branchStatus: { branch: "main", commit: "12345678" } },
        list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] }, provider_auth: { providers: [], models: [] },
      }[command] ?? null;
      if (command === "get_local_file_changes") {
        reads++;
        result = { repository: project.path, branch: "main", staged: fixtureFileChangeSummary([]),
          unstaged: fixtureFileChangeSummary([{ path: "a.ts", status: "modified", additions: 1, deletions: 1, contentVersion: changing ? String(reads) : "stable" }]) };
      }
      await route.fulfill({ json: { result } }).catch(() => {});
    });
    const page = await context.newPage();
    await page.clock.install();
    await page.goto(origin);
    const card = page.locator(".project-workspace-item.active");
    await expect(card).toContainText("main");
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
    await card.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Local changes", exact: true }).click();
    const pane = page.getByTestId("workspace-changes-pane");
    await expect(pane).toContainText("a.ts");
    await page.mouse.move(600, 400);
    // Settle into the backoff, then anchor timing on a manual refresh (idle reset).
    await page.clock.runFor(20_000);
    const refresh = pane.getByRole("button", { name: "Refresh local changes" });
    const beforeRefresh = reads;
    await refresh.click();
    await page.clock.runFor(100); // fire the refresh read's zero-delay timer
    await expect.poll(() => reads).toBe(beforeRefresh + 1);
    await page.mouse.move(600, 400);
    const base = reads;
    // Stable checkout: no fast (2s) poll, and reads stay sparse (backoff cap ~9s).
    await page.clock.runFor(3_000);
    assert.equal(reads, base, "stable checkout must not poll at the fast cadence");
    await page.clock.runFor(29_000);
    const sparse = reads - base;
    assert.ok(sparse >= 1 && sparse <= 4, `expected ~1 read per 9s while stable, got ${sparse} in 29s`);
    // A detected change returns to the fast cadence. Refresh reads fresh
    // (bypassing any in-flight poll) so the new contentVersion is sampled.
    changing = true;
    const beforeChange = reads;
    await refresh.click();
    await page.clock.runFor(100); // fire the refresh read's zero-delay timer
    await expect.poll(() => reads).toBe(beforeChange + 1);
    // Continuous changes hold the ~2s cadence: each short advance yields a read,
    // whereas the stable ~9s backoff would skip most of these windows.
    let fastReads = 0;
    for (let i = 0; i < 5; i++) {
      const before = reads;
      await page.clock.runFor(3_500);
      await page.waitForTimeout(30);
      if (reads > before) fastReads++;
    }
    assert.ok(fastReads >= 3, `continuous changes keep the fast cadence, got ${fastReads} reads in 5 windows`);
  } finally { await context.close(); }
});

test("new workspace refreshes Git locally and throttles upstream fetches on switch and hover", { timeout: 30_000 }, async () => {
  const alpha = { path: "/mock/alpha", name: "Alpha" };
  const beta = { path: "/mock/beta", name: "Beta" };
  const config = { repository: alpha.path, model: "test/model" };
  const snapshot = { runId: "", phase: "draft", graph: { nodes: [], edges: [] }, nodes: {}, executions: [], events: [] };
  const context = await browser.newContext({ viewport: { width: 1280, height: 768 }, locale: "en-US", reducedMotion: "reduce" });
  let betaBranch = null;
  let commit = "1234abcd";
  let localCount = 83;
  const countReads = [];
  const remoteOps = [];
  let fetchGate;
  const status = branch => branch === null ? null : { branch, commit,
    upstream: branch.startsWith("tracked") ? `origin/${branch}` : null, ahead: null, behind: null };
  try {
    await context.addInitScript(({ alpha }) => {
      localStorage.setItem("pi_n_language_v1", "en");
      localStorage.setItem("pi_n_projects", JSON.stringify([{ ...alpha, id: alpha.path, lastOpened: 1 }]));
    }, { alpha });
    await context.route("**/api/*", async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      let result = null;
      switch (command) {
        case "bootstrap": result = { config, snapshot, runs: [], conversations: [], repositoryInfo: alpha, dataPath: "/mock/.pi-n" }; break;
        case "pick_repository": result = { supported: true, repository: beta }; break;
        case "repository_status":
          result = { repository: body.repository, valid: true,
            ...(body.includeBranch && { branchStatus: status(body.repository === beta.path ? betaBranch : "main") }),
          };
          if (body.includeLocalChangeCount) {
            countReads.push(body.repository);
            result.localChangeCount = body.repository === beta.path ? localCount : 7;
          }
          break;
        case "list_plannings": result = []; break;
        case "list_files": result = { files: [] }; break;
        case "list_skills": result = { skills: [] }; break;
        case "provider_auth": result = { providers: [], models: [] }; break;
        case "sync_workspace_branch":
          remoteOps.push(body.operation);
          result = { ...status(body.branch), behind: body.branch === "tracked-other" ? 4 : 3 };
          if (fetchGate) await fetchGate.promise;
          break;
      }
      await route.fulfill({ json: { result } });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    await page.clock.install();
    await page.goto(origin, { timeout: 20_000 });
    const card = page.locator(".project-workspace-item.active");
    const add = page.getByRole("button", { name: "Add or open a local Git repository" });
    const branchChip = name => card.locator(".proj-branch-name").getByText(name, { exact: true });
    const nextBetaStatus = () => page.waitForResponse(response => response.url().endsWith("/api/repository_status") &&
      response.request().postDataJSON().repository === beta.path && response.request().postDataJSON().includeBranch, { timeout: 5_000 });
    const textOffsets = workspace => workspace.evaluate(el => {
      const card = el.getBoundingClientRect();
      const title = el.querySelector(".proj-name-row strong").getBoundingClientRect();
      return [title.left - card.left, title.top - card.top];
    });
    await branchChip("main").waitFor();
    assert.ok(await card.evaluate(el => {
      const row = el.querySelector(".proj-name-row").getBoundingClientRect();
      const branch = el.querySelector(".proj-branch-name").getBoundingClientRect();
      return branch.top > row.top && branch.bottom === row.bottom;
    }), "the smaller branch label aligns to the bottom of the workspace title row");
    const alphaOffsets = await textOffsets(card);
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
    // Give user-triggered zero-delay timers a tick without reaching the two-second poll.
    const readAfter = async action => {
      await Promise.all([nextBetaStatus(), (async () => {
        await action();
        await page.clock.runFor(20);
      })()]);
    };
    const openBeta = async () => {
      await Promise.all([page.waitForResponse(response => response.url().endsWith("/api/pick_repository")), add.click()]);
      await add.and(page.locator('[aria-busy="false"]')).waitFor();
    };
    await readAfter(openBeta);
    await card.getByText("Beta", { exact: true }).waitFor();
    assert.equal(await card.locator(".proj-branch").count(), 0, "plain folders do not inherit another workspace’s branch");

    const inactiveAlpha = page.locator(".project-workspace-item", { hasText: "Alpha" });
    assert.deepEqual(await textOffsets(inactiveAlpha), alphaOffsets, "removing the branch must not move the workspace name");
    const betaOffsets = await textOffsets(card);
    betaBranch = "initialized";
    await Promise.all([nextBetaStatus(), page.clock.runFor(2_000)]);
    await branchChip("initialized").waitFor({ timeout: 5_000 });
    assert.deepEqual(await textOffsets(card), betaOffsets, "loading the branch must not move the workspace name");
    betaBranch = "reopened";
    await readAfter(openBeta);
    await branchChip("reopened").waitFor({ timeout: 5_000 });

    assert.deepEqual(countReads, [], "opening a workspace does not scan the worktree");
    const tooltip = page.getByRole("tooltip");
    const hover = async target => {
      await target.hover();
      await page.clock.runFor(370);
      await expect(tooltip).toBeVisible();
      await page.clock.runFor(10); // Fire the active workspace's zero-delay poll.
    };
    const count = tooltip.locator(".workspace-branch-changes");
    betaBranch = "hovered";
    await hover(card);
    await expect(count).toHaveText("83 files changed");
    await expect(tooltip).toContainText("hovered");
    await expect(card.locator(".proj-branch-name")).toHaveText("hovered");
    assert.deepEqual(countReads, [beta.path], "the first hover loads the count");
    await expect(tooltip).toContainText("1234abcd");
    const menu = page.getByRole("menu", { name: "Beta" });
    betaBranch = "opened-menu";
    await readAfter(async () => {
      await card.click({ button: "right" });
      await menu.waitFor();
    });
    await branchChip("opened-menu").waitFor({ timeout: 5_000 });
    await expect(tooltip).toHaveCount(0);
    await expect(menu).not.toContainText("1234abcd");
    await expect(menu).not.toContainText("files changed");
    const local = menu.getByRole("menuitem", { name: "Local changes", exact: true });
    await expect(local).toBeVisible();
    assert.equal(await local.evaluate(item => item.previousElementSibling.textContent.trim()), "Refresh Git status");
    localCount = 1;
    betaBranch = "refreshed";
    await readAfter(() => menu.getByRole("menuitem", { name: "Refresh Git status" }).click());
    await branchChip("refreshed").waitFor({ timeout: 5_000 });
    await page.keyboard.press("Escape");
    await hover(card);
    await expect(count).toHaveText("1 file changed");
    localCount = 0;
    await page.mouse.move(600, 300);
    await hover(card);
    await expect(count).toHaveText("0 files changed");
    assert.deepEqual(remoteOps, [], "branches without upstreams never fetch or pull");

    await hover(inactiveAlpha);
    await expect(tooltip).toContainText("main");
    await expect(count).toHaveText("7 files changed");
    await expect(card).toContainText("Beta");
    await page.keyboard.press("Escape");
    await expect(tooltip).toHaveCount(0);
    const reads = countReads.length;
    await page.clock.runFor(4_000);
    assert.equal(countReads.length, reads, "the count is never read in the background");
    const switchTo = async name => {
      await page.locator(".project-workspace-item", { hasText: name }).click();
      await card.getByText(name, { exact: true }).waitFor();
      await page.clock.runFor(20);
    };
    betaBranch = "tracked";
    await switchTo("Alpha");
    await switchTo("Beta");
    const incoming = card.locator(".proj-branch", { hasText: "3↓" });
    await incoming.waitFor();
    assert.deepEqual(remoteOps, ["fetch"]);
    await switchTo("Alpha");
    await Promise.all([nextBetaStatus(), switchTo("Beta")]);
    await incoming.waitFor({ state: "hidden" });
    await switchTo("Alpha");
    assert.deepEqual(remoteOps, ["fetch"], "quick switches only read local refs");
    betaBranch = "tracked-other";
    await switchTo("Beta");
    await card.locator(".proj-branch", { hasText: "4↓" }).waitFor();
    await switchTo("Alpha");
    betaBranch = "tracked";
    await Promise.all([nextBetaStatus(), switchTo("Beta")]);
    await branchChip("tracked").waitFor();
    await switchTo("Alpha");
    assert.deepEqual(remoteOps, ["fetch", "fetch"], "each upstream keeps its own freshness window");
    await page.clock.fastForward(300_001);
    await switchTo("Beta");
    await incoming.waitFor();
    assert.deepEqual(remoteOps, ["fetch", "fetch", "fetch"], "expired status fetches again without pulling");

    await page.mouse.move(600, 300);
    await hover(card);
    await expect(incoming).toHaveCount(0); // Fresh local refs, no second fetch.
    const summary = tooltip.locator(".workspace-branch-summary");
    const divergenceSkeleton = tooltip.locator(".workspace-branch-status .sidebar-skeleton-line");
    await expect(divergenceSkeleton).toHaveCount(0);
    assert.equal(remoteOps.length, 3, "the preview shares the workspace's fetch window");
    const hoverDuringFetch = async target => {
      fetchGate = Promise.withResolvers();
      try {
        await hover(target);
        await expect(divergenceSkeleton).toBeVisible();
        await expect(tooltip.locator(".workspace-branch-title strong")).toHaveText(betaBranch);
        await expect(tooltip.locator(".workspace-branch-title code")).toHaveText("1234abcd");
        await expect(tooltip.locator(".workspace-branch-upstream")).toHaveText(`origin/${betaBranch}`);
        await expect(count).toHaveText("0 files changed");
        await expect(summary).toHaveAttribute("aria-busy", "true");
        await expect(summary.locator(".sidebar-skeleton-line")).toHaveCount(1);
      } finally {
        fetchGate.resolve();
        fetchGate = undefined;
      }
      await expect(summary).toHaveAttribute("aria-busy", "false");
      await expect(divergenceSkeleton).toHaveCount(0);
    };
    await page.mouse.move(600, 300);
    await page.clock.fastForward(300_001);
    await hoverDuringFetch(card);
    await expect(tooltip).toContainText("3↓");
    await expect(incoming).toBeVisible();
    assert.equal(remoteOps.length, 4, "hover checks a stale upstream before the next poll");

    await switchTo("Alpha");
    betaBranch = "tracked-other";
    await hoverDuringFetch(page.locator(".project-workspace-item", { hasText: "Beta" }));
    await expect(tooltip).toContainText("4↓");
    await expect(card.locator(".proj-branch-name")).toHaveText("main");
    await Promise.all([nextBetaStatus(), switchTo("Beta")]);
    await expect(card.locator(".proj-branch-detail")).toHaveCount(0);
    assert.deepEqual(remoteOps, Array(5).fill("fetch"), "opening a previewed workspace reuses its upstream check");

    // An inactive card may be reopened while the first hover is still
    // fetching. The new preview joins the fetch but owns its own local HEAD.
    await switchTo("Alpha");
    await page.mouse.move(600, 300);
    const inactive = page.locator(".project-workspace-item", { hasText: "Beta" });
    betaBranch = "tracked-inactive";
    fetchGate = Promise.withResolvers();
    const pending = fetchGate;
    const beforeInactive = remoteOps.length;
    try {
      await hover(inactive);
      await expect(divergenceSkeleton).toBeVisible();
      await page.mouse.move(600, 300);
      await page.clock.runFor(400);
      await expect(tooltip).toHaveCount(0);
      commit = "5678abcd";
      await hover(inactive);
      await expect(tooltip).toContainText(commit);
      const reread = nextBetaStatus();
      pending.resolve();
      await reread;
      await expect(divergenceSkeleton).toHaveCount(0);
      await expect(tooltip).toContainText(commit);
      assert.equal(remoteOps.length, beforeInactive + 1);
    } finally {
      pending.resolve();
      fetchGate = undefined;
    }
    commit = "1234abcd";
    await switchTo("Beta");

    // A slow remote must not block sampling the checkout again on hover.
    for (const change of ["commit", "branch"]) {
      await page.mouse.move(600, 300);
      const originalBranch = `tracked-slow-${change}`;
      betaBranch = originalBranch;
      const slow = Promise.withResolvers();
      fetchGate = slow;
      const before = remoteOps.length;
      try {
        await hover(card);
        await expect(divergenceSkeleton).toBeVisible();
        await expect.poll(() => remoteOps.length).toBe(before + 1);
        await page.mouse.move(600, 300);
        if (change === "branch") betaBranch = "tracked-new";
        else commit = "5678abcd";
        fetchGate = undefined;
        await hover(card);
        await expect(tooltip.locator(".workspace-branch-title strong")).toHaveText(betaBranch);
        await expect(tooltip).toContainText(commit);
        if (change === "branch") await expect(tooltip).toContainText("3↓");
        else await expect(divergenceSkeleton).toBeVisible();
        assert.deepEqual(remoteOps, Array(before + (change === "branch" ? 2 : 1)).fill("fetch"),
          "only a new upstream needs a separate fetch");
        const reply = page.waitForResponse(response => response.url().endsWith("/api/sync_workspace_branch") &&
          response.request().postDataJSON().branch === originalBranch);
        slow.resolve();
        await (await reply).finished();
        await expect(divergenceSkeleton).toHaveCount(0);
        await page.clock.runFor(40);
        await expect(card.locator(".proj-branch-name")).toHaveText(betaBranch);
        await expect(tooltip).toContainText(commit);
      } finally { slow.resolve(); }
    }
  } finally {
    await context.close();
  }
});

// Mocked API only: no backend, credentials, or real workspace files are touched.
test("workspace isolation, accessible home and delayed planning ownership", { timeout: 120_000 }, async () => {
  const repositoryA = "C:\\Projects\\Alpha";
  const repositoryB = "C:\\Projects\\Beta";
  const config = { repository: repositoryA, model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const makeSnapshot = (runId, repository, goal) => ({
    runId, config: { ...config, repository }, planType: "graph",
    originalGoal: goal, graph: { nodes: [], edges: [] }, nodes: {},
    plan: null, executions: [], events: [], approved: false, paused: false,
    phase: "completed", base: "", feedbackCounts: {},
  });
  const snapshots = {
    "run-a": makeSnapshot("run-a", "\\\\?\\C:\\Projects\\Alpha", "Alpha conversation"),
    "run-b": makeSnapshot("run-b", repositoryB, "Beta conversation"),
    "new-a": makeSnapshot("new-a", repositoryA, "Detached Alpha conversation"),
  };
  const empty = { ...makeSnapshot("", repositoryA, ""), config: null, phase: "draft" };
  const info = repository => ({ path: repository, name: repository.includes("Beta") ? "Beta" : "Alpha", branch: "main", head: "", clean: true });
  const bootstrap = { config, snapshot: empty, runs: ["run-a", "run-b"], conversations: fixtureSummaries([snapshots["run-a"], snapshots["run-b"]]), repositoryInfo: info(repositoryA), dataPath: "/mock/.pi-n" };
  const errors = [];
  let releasePlanning;
  let planningRequested = false;
  const planningGate = new Promise(resolve => { releasePlanning = resolve; });
  let context;
  try {
    context = await browser.newContext({ viewport: { width: 1280, height: 768 }, locale: "en-US", reducedMotion: "no-preference" });
    await context.addInitScript(({ repositoryA, repositoryB, config }) => {
      localStorage.setItem("pi_n_language_v1", "en");
      localStorage.setItem("pi_n_projects", JSON.stringify([
        { id: repositoryA, path: repositoryA, name: "Alpha", branch: "main", clean: true, lastOpened: 2 },
        { id: repositoryB, path: repositoryB, name: "Beta", branch: "main", clean: true, lastOpened: 1 },
      ]));
      // Unversioned hints are ignored; the current index supplies ownership.
      localStorage.setItem("pi_n_workspace_runs", JSON.stringify({
        [repositoryA]: ["run-a", "run-b", "pending-stale"],
        [repositoryB]: ["run-b", "run-a"],
        "\\\\?\\C:\\Projects\\Alpha": ["run-a"],
      }));
      localStorage.setItem("pi_n_run_labels", JSON.stringify({ "run-a": "Alpha conversation", "run-b": "Beta conversation" }));
      localStorage.setItem("pi_n_config", JSON.stringify(config));
    }, { repositoryA, repositoryB, config });
    await context.route("**/api/*", async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      let result;
      switch (command) {
        case "bootstrap": case "save_config": result = bootstrap; break;
        case "get_file_changes": result = fixtureFileChanges(body); break;
        case "extension_command": result = { instance: "standalone", commands: [] }; break;
        case "load_run": case "history": case "snapshot": result = snapshots[body.runId] || empty; break;
        case "snapshot_if_changed": result = { version: "mock-1", snapshot: snapshots[body.runId] || null }; break;
        case "repository_status": result = { repository: body.repository, valid: true, error: null }; break;
        case "detect_repository":
          await new Promise(resolve => setTimeout(resolve, 120));
          result = info(body.path || body.repository); break;
        case "list_plannings": result = []; break;
        case "list_files": result = { files: [] }; break;
        case "list_skills": result = { skills: [] }; break;
        case "provider_auth": result = { providers: [{ id: "test", name: "Test", methods: [], configured: true }], models: [], warning: null }; break;
        case "pi_extensions": result = { globalDirectory: "mock", extensions: [] }; break;
        case "plan_goal_stream":
          assert.equal(body.config.repository, repositoryA);
          planningRequested = true;
          await planningGate;
          await route.fulfill({ contentType: "text/event-stream", body:
            `event: run_started\ndata: ${JSON.stringify({ runId: "new-a" })}\n\nevent: complete\ndata: ${JSON.stringify({ snapshot: snapshots["new-a"] })}\n\n` });
          return;
        default:
          errors.push(`Unexpected API: ${command}`);
          return route.fulfill({ status: 400, json: { error: `Unexpected API: ${command}` } });
      }
      await route.fulfill({ json: { result } });
    });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(String(error)));
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.waitForFunction(() => {
      const index = JSON.parse(localStorage.getItem("pi-n-format-1:/mock/.pi-n:pi_n_workspace_runs"));
      return index?.["c:/projects/alpha"]?.join() === "run-a" && index?.["c:/projects/beta"]?.join() === "run-b";
    });
    assert.deepEqual(await page.locator(".runs-list [data-run-id]").evaluateAll(cards => cards.map(card => card.dataset.runId)), ["run-a"]);

    // Home is viewport-bound even on shorter screens; wheel must not move it.
    for (const height of [900, 768, 480, 360]) {
      await page.setViewportSize({ width: 1280, height });
      await page.locator(".landing-screen").waitFor();
      const metrics = await page.evaluate(() => {
        const home = document.querySelector(".landing-screen");
        const shell = document.querySelector(".app-shell");
        const prompt = home.querySelector(".prompt-box-container").getBoundingClientRect();
        return { shellOverflow: getComputedStyle(shell).overflowY,
          shellScrollTop: shell.scrollTop, shellScrollLeft: shell.scrollLeft,
          documentHeight: document.documentElement.scrollHeight, viewport: innerHeight, promptTop: prompt.top, promptBottom: prompt.bottom };
      });
      // The shell clips both columns to the viewport without scrolling.
      assert.ok(metrics.shellOverflow === "hidden" || metrics.shellOverflow === "clip", `expected hidden/clip overflowY, got ${metrics.shellOverflow}`);
      assert.equal(metrics.shellScrollTop, 0);
      assert.equal(metrics.shellScrollLeft, 0);
      assert.equal(metrics.documentHeight, metrics.viewport);
      assert.ok(metrics.promptTop >= 0 && metrics.promptBottom <= height, "composer remains visible");
      const layout = await page.evaluate(() => {
        const home = document.querySelector(".landing-screen");
        return { client: home.clientHeight, scroll: home.scrollHeight };
      });
      assert.equal(layout.client, layout.scroll, "home content stays viewport-bound");
      await page.mouse.move(1200, 100);
      await page.mouse.wheel(0, 600);
      assert.equal(await page.evaluate(() => document.querySelector(".landing-screen").scrollTop), 0);
      assert.equal(await page.evaluate(() => document.querySelector(".app-shell").scrollTop), 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollTop), 0);
    }
    await page.setViewportSize({ width: 1280, height: 768 });

    // Expanded editing stays inside the real home layout without welcome-copy overlap.
    const homeInput = page.locator(".landing-screen textarea");
    const defaultTextareaHeight = (await homeInput.boundingBox()).height;
    await page.waitForFunction(() => {
      const box = document.querySelector(".landing-screen .prompt-box-container");
      if (!box) return false;
      const t = getComputedStyle(box).transform;
      return (t === "none" || t === "matrix(1, 0, 0, 1, 0, 0)" || t === "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)") && box.getAnimations().length === 0;
    });
    await page.evaluate(() => {
      window.autosizeFrames = [];
      window.sampleAutosize = true;
      const sample = () => {
        const box = document.querySelector(".landing-screen .prompt-box-container");
        const bounds = box.getBoundingClientRect();
        const actions = box.querySelector(".prompt-box-actions-row").getBoundingClientRect();
        const mode = box.querySelector(".prompt-box-mode-btn.active").getBoundingClientRect();
        const pill = box.querySelector(".prompt-box-mode-pill-indicator").getBoundingClientRect();
        const textarea = box.querySelector("textarea");
        const input = textarea.getBoundingClientRect();
        window.autosizeFrames.push({ height: bounds.height, bottom: bounds.bottom, actionsBottom: actions.bottom,
          inputInset: input.top - bounds.top, inputWidth: input.width, text: textarea.value,
          scrollbarVisible: getComputedStyle(textarea).overflowY !== "hidden" && textarea.scrollHeight > textarea.clientHeight,
          inputBottomGap: textarea.scrollHeight - textarea.clientHeight - textarea.scrollTop,
          caretAtEnd: textarea.selectionStart === textarea.value.length && textarea.selectionEnd === textarea.value.length,
          focused: document.activeElement === textarea,
          pillX: pill.left - mode.left, pillY: pill.top - mode.top,
          pillWidth: pill.width - mode.width, pillHeight: pill.height - mode.height });
        if (window.sampleAutosize) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    for (const text of ["Short draft", "Two\nlines", "More lines\n".repeat(5), "Scrollable draft\n".repeat(40), "Two\nlines", ""]) {
      const first = await page.evaluate(() => window.autosizeFrames.length);
      const before = (await page.locator(".landing-screen .prompt-box-container").boundingBox()).height;
      await homeInput.fill(text);
      await page.waitForFunction(() => !document.querySelector(".landing-screen .prompt-box-container").hasAttribute("data-resizing"));
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const step = await page.evaluate(({ first, text }) => window.autosizeFrames.slice(first).filter(frame => frame.text === text), { first, text });
      const after = step.at(-1).height;
      if (!step.at(-1).scrollbarVisible) {
        assert.ok(step.every(frame => !frame.scrollbarVisible), "text that fits its final height must not flash a scrollbar while growing");
      }
      if (Math.abs(after - before) > 2) {
        assert.ok(step.some(frame => frame.height > Math.min(before, after) + 1 && frame.height < Math.max(before, after) - 1),
          "ordinary textarea growth and shrinking animate through intermediate heights");
      }
    }
    // Native insertion into the real controlled home composer must keep its
    // final line visible while the shared-anchor box grows and afterwards.
    const pastedDraft = "超长粘贴段落 with wrapping content ".repeat(1200) + "\nLAST_LINE\n";
    await homeInput.focus();
    const pasteStart = await page.evaluate(() => window.autosizeFrames.length);
    await page.keyboard.insertText(pastedDraft);
    await page.waitForFunction(() => !document.querySelector(".landing-screen .prompt-box-container").hasAttribute("data-resizing"));
    await page.waitForTimeout(100);
    const pastedFrames = await page.evaluate(({ pasteStart, pastedDraft }) =>
      window.autosizeFrames.slice(pasteStart).filter(frame => frame.text === pastedDraft), { pasteStart, pastedDraft });
    assert.ok(pastedFrames.length > 0);
    for (const frame of pastedFrames) {
      assert.ok(frame.focused && frame.caretAtEnd && frame.inputBottomGap <= 2,
        `pasting must not scroll away from the last line: ${JSON.stringify(frame)}`);
    }
    await homeInput.fill("");
    await page.waitForFunction(() => !document.querySelector(".landing-screen .prompt-box-container").hasAttribute("data-resizing"));
    const autosizeFrames = await page.evaluate(() => { window.sampleAutosize = false; return window.autosizeFrames; });
    const initialFrame = autosizeFrames[0];
    assert.ok(autosizeFrames.length > 0);
    for (const frame of autosizeFrames) {
      assert.ok(Math.abs(frame.bottom - initialFrame.bottom) < 1 && Math.abs(frame.actionsBottom - initialFrame.actionsBottom) < 1,
        `ordinary auto-growing and shrinking keep the input and controls bottom-anchored: ${JSON.stringify(frame)}`);
      assert.ok(Math.abs(frame.inputInset - initialFrame.inputInset) < 1 && Math.abs(frame.inputWidth - initialFrame.inputWidth) < 1,
        "ordinary text edits do not project or stretch the textarea");
      assert.ok(Math.abs(frame.pillX) < 1 && Math.abs(frame.pillY) < 1 && Math.abs(frame.pillWidth) < 1 && Math.abs(frame.pillHeight) < 1,
        `mode pill does not move independently during ordinary autosizing: ${JSON.stringify(frame)}`);
    }
    const longDraft = "Editable home draft\n".repeat(40);
    await homeInput.fill(longDraft);
    await page.waitForFunction(() => !document.querySelector(".landing-screen .prompt-box-container").hasAttribute("data-resizing"));
    const collapsedHeight = (await page.locator(".landing-screen .prompt-box-container").boundingBox()).height;
    const expanding = await sampleHomeComposerToggle(page, true, collapsedHeight);
    assert.ok(expanding.some(frame => frame.opacity > 0 && frame.opacity < 1 && Math.abs(frame.height - collapsedHeight) < 1),
      "welcome copy fades out before the composer grows");
    assert.ok(expanding.some(frame => frame.height > collapsedHeight + 2 && frame.height < 768 * 0.8 - 2),
      "expansion animates through intermediate heights");
    for (const frame of expanding) {
      assert.ok(Math.abs(frame.bottom - expanding[0].bottom) < 1, `expansion keeps the composer's bottom anchored: ${JSON.stringify(expanding)}`);
      if (frame.height > collapsedHeight + 2) assert.ok(frame.opacity < 0.01, "copy is gone before expansion");
      assert.ok(Math.abs(frame.pillOffsetX) < 1 && Math.abs(frame.pillOffsetY) < 1 &&
        Math.abs(frame.pillWidthError) < 1 && Math.abs(frame.pillHeightError) < 1,
        `mode pill stays attached to its selected button while expanding: ${JSON.stringify(frame)}`);
    }
    for (const height of [900, 768, 480, 360]) {
      await page.setViewportSize({ width: 1280, height });
      const metrics = await page.evaluate(() => {
        const prompt = document.querySelector(".landing-screen .prompt-box-container").getBoundingClientRect();
        const title = document.querySelector(".landing-title-copy");
        const titleRect = title.getBoundingClientRect();
        return { top: prompt.top, bottom: prompt.bottom, height: prompt.height,
          titleOverlaps: title.checkVisibility({ checkVisibilityCSS: true }) && titleRect.bottom > prompt.top && titleRect.top < prompt.bottom,
          documentHeight: document.documentElement.scrollHeight };
      });
      assert.ok(Math.abs(metrics.height - height * 0.8) < 2);
      assert.ok(metrics.top >= 0 && metrics.bottom <= height, `expanded editor remains in the viewport: ${JSON.stringify(metrics)}`);
      assert.equal(metrics.documentHeight, height);
      assert.equal(metrics.titleOverlaps, false);
      assert.equal(await homeInput.inputValue(), longDraft);
    }
    await page.setViewportSize({ width: 1280, height: 768 });
    const collapsing = await sampleHomeComposerToggle(page, false, collapsedHeight);
    assert.ok(collapsing.some(frame => frame.height > collapsedHeight + 2 && frame.height < 768 * 0.8 - 2),
      "collapse animates through intermediate heights instead of snapping");
    assert.ok(collapsing.some(frame => frame.height > collapsedHeight + 2 && frame.opacity > 0.05 && frame.visibility === "visible"),
      "welcome copy returns during collapse rather than waiting for the height animation to finish");
    for (const frame of collapsing) {
      assert.ok(Math.abs(frame.bottom - collapsing[0].bottom) < 1, `collapse keeps the composer's bottom anchored without a jump: ${JSON.stringify(collapsing)}`);
      assert.ok(Math.abs(frame.pillOffsetX) < 1 && Math.abs(frame.pillOffsetY) < 1 &&
        Math.abs(frame.pillWidthError) < 1 && Math.abs(frame.pillHeightError) < 1,
        `mode pill stays attached to its selected button while collapsing: ${JSON.stringify(frame)}`);
    }
    assert.equal(await homeInput.inputValue(), longDraft);

    // Escape can reverse expansion, including while the copy is still fading.
    await page.getByRole("button", { name: "Expand input", exact: true }).evaluate(button => button.click());
    await homeInput.press("Escape");
    await page.waitForFunction(() => {
      const box = document.querySelector(".landing-screen .prompt-box-container");
      const title = document.querySelector(".landing-title-copy");
      return !box.classList.contains("expanded") && !box.hasAttribute("data-resizing") && getComputedStyle(title).opacity === "1";
    });
    assert.ok(Math.abs((await page.locator(".landing-screen .prompt-box-container").boundingBox()).height - collapsedHeight) < 1);
    assert.equal(await homeInput.inputValue(), longDraft);
    await homeInput.fill("");
    await page.waitForFunction(() => !document.querySelector(".landing-screen .prompt-box-container").hasAttribute("data-resizing"));
    assert.ok(Math.abs((await homeInput.boundingBox()).height - defaultTextareaHeight) < 0.1, "the default textarea height is unchanged");

    // Landing input box draft persists when switching to other pages (conversations) and across reloads.
    const persistentDraft = "Draft that must survive switching to other pages and reload";
    await homeInput.fill(persistentDraft);
    await page.locator('[data-run-id="run-a"]').click();
    await page.locator(".chat-messages-stream", { hasText: "Alpha conversation" }).waitFor();
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await page.locator(".landing-screen textarea").waitFor();
    assert.equal(await page.locator(".landing-screen textarea").inputValue(), persistentDraft,
      "landing draft survives switching to conversation page and returning via New conversation");
    await page.reload({ waitUntil: "networkidle" });
    await page.locator(".landing-screen textarea").waitFor();
    assert.equal(await page.locator(".landing-screen textarea").inputValue(), persistentDraft,
      "landing draft survives full page reload");
    await page.locator(".landing-screen textarea").fill("");

    await page.locator('[data-run-id="run-a"]').click();
    await page.locator(".chat-messages-stream", { hasText: "Alpha conversation" }).waitFor();

    // Keyboard selection follows the same workspace switching path. Switching
    // while repository detection yields cannot bind Alpha to Beta, and always
    // lands on home instead of opening the newest conversation.
    await page.locator(".project-workspace-item", { hasText: "Beta" }).focus();
    await page.keyboard.press("Enter");
    await page.locator(".landing-screen").waitFor();
    await page.waitForFunction(() => !document.querySelector(".chat-messages-stream"));
    assert.equal(await page.locator(".run-item.chosen").count(), 0);
    await page.locator('[data-run-id="run-b"]').waitFor();
    assert.equal(await page.locator('.runs-list [data-run-id="run-a"]').count(), 0);
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("pi-n-format-1:/mock/.pi-n:pi_n_workspace_runs"))), {
      "c:/projects/alpha": ["run-a"], "c:/projects/beta": ["run-b"],
    });

    // Opening a conversation remains an explicit action inside the workspace.
    await page.locator('[data-run-id="run-b"]').click();
    await page.locator(".chat-messages-stream", { hasText: "Beta conversation" }).waitFor();

    // Space also activates workspace cards without a mouse.
    // Start Alpha planning, navigate away, then release its delayed SSE result.
    await page.locator(".project-workspace-item", { hasText: "Alpha" }).focus();
    await page.keyboard.press("Space");
    await page.locator(".landing-screen").waitFor();
    await page.waitForFunction(() => !document.querySelector(".chat-messages-stream"));
    assert.equal(await page.locator(".run-item.chosen").count(), 0);
    await page.locator(".landing-screen textarea").fill("Detached Alpha conversation");
    await page.locator(".landing-screen textarea").press("Enter");
    await page.waitForFunction(() => !!document.querySelector('.run-item[data-run-id^="pending-"]'));
    await page.locator('.run-item[data-run-id^="pending-"]').click({ button: "right" });
    assert.equal(await page.locator(".context-menu-item.danger").isDisabled(), true);
    await page.locator(".main-view-stage").click({ position: { x: 10, y: 10 } });
    for (let i = 0; !planningRequested && i < 250; i++) await page.waitForTimeout(20);
    assert.equal(planningRequested, true, "detached planning request should start");
    await page.locator(".project-workspace-item", { hasText: "Beta" }).click();
    await page.locator(".landing-screen").waitFor();
    await page.waitForFunction(() => !document.querySelector(".chat-messages-stream"));
    await page.locator('[data-run-id="run-b"]').click();
    await page.locator(".chat-messages-stream", { hasText: "Beta conversation" }).waitFor();
    releasePlanning();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("pi-n-format-1:/mock/.pi-n:pi_n_workspace_runs"))["c:/projects/alpha"]?.includes("new-a"));
    assert.deepEqual(await page.locator(".runs-list [data-run-id]").evaluateAll(cards => cards.map(card => card.dataset.runId)), ["run-b"]);
    assert.ok((await page.locator(".chat-messages-stream").innerText()).includes("Beta conversation"));
    assert.ok(!(await page.locator(".chat-messages-stream").innerText()).includes("Detached Alpha"));

    assert.deepEqual(errors, []);
  } finally {
    releasePlanning();
    await context?.close();
  }
});

test("workspace removal commits backend deletion before pruning indexes and survives failure, navigation and reload", { timeout: 90_000 }, async () => {
  const repositoryA = "C:\\Projects\\Alpha";
  const repositoryB = "C:\\Projects\\Beta";
  const config = { repository: repositoryA, model: "test/model", maxParallel: 1, maxFeedback: 3 };
  const makeSnapshot = (runId, repository, goal) => ({
    runId, config: { ...config, repository }, planType: "graph", phase: "completed",
    originalGoal: goal, graph: { nodes: [], edges: [] }, nodes: {}, plan: null,
    executions: [], mergers: [], events: [], approved: false, paused: false, base: "", feedbackCounts: {},
  });
  const snapshots = {
    "run-a": makeSnapshot("run-a", repositoryA, "Alpha conversation"),
    "run-b": makeSnapshot("run-b", repositoryB, "Beta conversation"),
  };
  const empty = { ...makeSnapshot("", repositoryA, ""), config: null, phase: "draft" };
  const info = repository => ({ path: repository, name: repository.includes("Beta") ? "Beta" : "Alpha", branch: "main", head: "", clean: true });
  const errors = [];
  const removals = [];
  let rejectDeletion = true;
  let releaseDeletion;
  const deletionGate = new Promise(resolve => { releaseDeletion = resolve; });
  let context;
  try {
    context = await browser.newContext({ locale: "en-US", reducedMotion: "no-preference" });
    await context.addInitScript(({ repositoryA, repositoryB, config }) => {
      if (localStorage.getItem("deletion-fixture-seeded")) return;
      localStorage.setItem("deletion-fixture-seeded", "true");
      localStorage.setItem("pi_n_language_v1", "en");
      localStorage.setItem("pi_n_projects", JSON.stringify([
        { id: repositoryA, path: repositoryA, name: "Alpha", branch: "main", clean: true, lastOpened: 2 },
        { id: repositoryB, path: repositoryB, name: "Beta", branch: "main", clean: true, lastOpened: 1 },
      ]));
      localStorage.setItem("pi_n_workspace_runs", JSON.stringify({ [repositoryA]: ["run-a"], [repositoryB]: ["run-b"] }));
      localStorage.setItem("pi_n_run_labels", JSON.stringify({ "run-a": "Alpha conversation", "run-b": "Beta conversation", "server-only-a": "old hidden label" }));
      localStorage.setItem("pi_n_run_modes", JSON.stringify({ "run-a": "graph", "run-b": "graph", "server-only-a": "graph" }));
      localStorage.setItem("pi_n_config", JSON.stringify(config));
    }, { repositoryA, repositoryB, config });
    await context.route("**/api/*", async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      let result;
      switch (command) {
        case "bootstrap": case "save_config":
          // Keep a stale backend default after removing the final entry: an
          // explicitly empty browser workspace list must not be repopulated.
          result = { config, snapshot: empty, runs: Object.keys(snapshots), conversations: fixtureSummaries(Object.values(snapshots)), repositoryInfo: info(repositoryA), dataPath: "/mock/.pi-n" }; break;
        case "get_file_changes": result = fixtureFileChanges(body); break;
        case "extension_command": result = { instance: "standalone", commands: [] }; break;
        case "load_run": case "history": case "snapshot": result = snapshots[body.runId] || empty; break;
        case "snapshot_if_changed": result = { version: "mock-1", snapshot: snapshots[body.runId] || null }; break;
        case "repository_status": result = { repository: body.repository, valid: true, error: null, localChangeCount: null }; break;
        case "detect_repository": result = info(body.path || body.repository); break;
        case "list_plannings": result = []; break;
        case "list_files": result = { files: [] }; break;
        case "list_skills": result = { skills: [] }; break;
        case "provider_auth": result = { providers: [{ id: "test", name: "Test", methods: [], configured: true }], models: [], warning: null }; break;
        case "pi_extensions": result = { globalDirectory: "mock", extensions: [] }; break;
        case "delete_workspace":
          removals.push(body.repository);
          if (rejectDeletion) return route.fulfill({ status: 400, json: { error: "Cannot remove workspace while tasks are active" } });
          if (body.repository === repositoryA) {
            await deletionGate;
            delete snapshots["run-a"];
            result = ["run-a", "server-only-a"];
          } else {
            assert.equal(body.repository, repositoryB);
            delete snapshots["run-b"];
            result = ["run-b"];
          }
          break;
        default:
          errors.push(`Unexpected API: ${command}`);
          return route.fulfill({ status: 400, json: { error: `Unexpected API: ${command}` } });
      }
      await route.fulfill({ json: { result } });
    });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(String(error)));
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="run-a"]').waitFor();
    const remove = async name => {
      await page.locator(".project-workspace-item", { hasText: name }).click({ button: "right" });
      await page.locator(".context-menu-item.danger").click();
      const dialog = page.getByRole("alertdialog");
      await dialog.getByText(/All session logs and caches/).waitFor();
      await dialog.getByRole("button", { name: "Remove workspace", exact: true }).click();
    };
    await remove("Alpha");
    await page.getByText("Cannot remove workspace while tasks are active", { exact: true }).waitFor();
    assert.equal(await page.locator(".project-workspace-item").count(), 2);
    assert.equal(await page.locator('[data-run-id="run-a"]').count(), 1);
    rejectDeletion = false;
    await remove("Alpha");
    for (let i = 0; removals.length < 2 && i < 500; i++) await page.waitForTimeout(10);
    assert.equal(removals.length, 2, "second workspace removal request should start");
    assert.equal(await page.locator(".project-workspace-item").count(), 2, "pending deletion must not hide the workspace");
    await page.locator(".project-workspace-item", { hasText: "Beta" }).click();
    await page.locator(".landing-screen").waitFor();
    await page.locator('[data-run-id="run-b"]').click();
    await page.locator(".chat-messages-stream", { hasText: "Beta conversation" }).waitFor();
    releaseDeletion();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("pi_n_projects")).length === 1);
    assert.ok((await page.locator(".chat-messages-stream").innerText()).includes("Beta conversation"));
    for (const key of ["pi-n-format-1:/mock/.pi-n:pi_n_run_labels", "pi-n-format-1:/mock/.pi-n:pi_n_run_modes"]) {
      const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
      assert.deepEqual(Object.keys(saved), ["run-b"]);
    }
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("pi-n-format-1:/mock/.pi-n:pi_n_workspace_runs"))), { "c:/projects/beta": ["run-b"] });
    await page.evaluate(() => {
      window.workspaceScrollbarFrames = [];
      window.sampleWorkspaceScrollbar = true;
      const sample = () => {
        const list = document.querySelector(".projects-list");
        if (list) window.workspaceScrollbarFrames.push({
          scrollable: list.scrollHeight > list.clientHeight,
          scrollHeight: list.scrollHeight,
          clientHeight: list.clientHeight,
          overflowY: getComputedStyle(list).overflowY,
          removing: list.classList.contains("is-removing"),
        });
        if (window.sampleWorkspaceScrollbar) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await remove("Beta");
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("pi_n_projects")).length === 0);
    await page.waitForTimeout(300);
    const workspaceScrollbarFrames = await page.evaluate(() => {
      window.sampleWorkspaceScrollbar = false;
      return window.workspaceScrollbarFrames;
    });
    assert.ok(workspaceScrollbarFrames.length > 0);
    assert.ok(workspaceScrollbarFrames.every(frame => !frame.scrollable || frame.overflowY === "hidden"),
      `workspace removal must not flash a scrollbar: ${JSON.stringify(workspaceScrollbarFrames)}`);
    await page.reload({ waitUntil: "networkidle" });
    assert.equal(await page.locator(".project-workspace-item").count(), 0);
    assert.equal(await page.locator(".runs-list [data-run-id]").count(), 0);
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("pi-n-format-1:/mock/.pi-n:pi_n_workspace_runs"))), {});
    assert.deepEqual(errors, []);
  } finally {
    releaseDeletion();
    await context?.close();
  }
});

test("desktop allows selecting Compile but rejects sending without clearing the draft", { timeout: 30_000 }, async () => {
  const desktop = { path: "/mock/Desktop", name: "Desktop", directOnly: true };
  const project = { path: "/mock/Desktop/Project", name: "Project" };
  const sent = [];
  const config = { repository: project.path, model: "test/model" };
  const snapshot = { runId: "", phase: "draft", graph: { nodes: [], edges: [] }, nodes: {}, executions: [], events: [] };
  const context = await browser.newContext({ locale: "en-US", reducedMotion: "reduce" });
  try {
    await context.addInitScript(() => localStorage.setItem("pi_n_language_v1", "en"));
    await context.route("**/api/*", async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      if (command === "plan_goal_stream" || command === "write_workspace_attachment") sent.push(body);
      const responses = {
        bootstrap: { config, snapshot, conversations: [], repositoryInfo: project, dataPath: "/mock/.pi-n" },
        pick_repository: { supported: true, repository: desktop },
        repository_status: { repository: body.repository, valid: true, directOnly: body.repository === desktop.path },
        list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] },
        provider_auth: { providers: [], models: [] },
      };
      await route.fulfill({ json: { result: responses[command] ?? null } });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(origin, { timeout: 15_000 });
    const compile = page.locator(".landing-screen").getByRole("button", { name: "Compile", exact: true });
    const active = page.locator(".project-workspace-item.active");
    await page.getByRole("button", { name: "Add or open a local Git repository" }).click();
    await expect(active).toContainText("Desktop");
    const composer = page.locator(".landing-screen textarea").first();
    const alert = page.locator(".floating-error-banner");
    const blocked = async () => {
      await compile.click();
      await expect(compile).toHaveAttribute("aria-pressed", "true");
      await expect(alert).toHaveCount(0);
      await composer.fill("Keep this draft");
      await composer.press("Enter");
      await expect(alert).toContainText("The system desktop only supports Direct mode");
      await expect(composer).toHaveValue("Keep this draft");
      await expect(compile).toHaveAttribute("aria-pressed", "true");
      assert.deepEqual(sent, []);
    };
    await page.locator(".landing-screen input[type=file]").setInputFiles({
      name: "draft.txt", mimeType: "text/plain", buffer: Buffer.from("local only"),
    });
    await blocked();
    await expect(page.locator(".landing-screen")).toContainText("draft.txt");
    await page.reload();
    await expect(active).toContainText("Desktop");
    await blocked();
    await page.locator(".landing-screen").getByRole("button", { name: "Direct", exact: true }).click();
    await composer.fill("Work directly on the desktop");
    const request = page.waitForRequest("**/api/plan_goal_stream");
    await composer.press("Enter");
    const submitted = (await request).postDataJSON();
    assert.equal(submitted.mode, "serial");
    assert.equal(submitted.config.repository, desktop.path);
  } finally { await context.close(); }
});

test("Compile reaches the plan without restoring retired workspace settings or showing a size warning", { timeout: 30_000 }, async () => {
  const repository = "C:\\Projects\\Alpha";
  let config = { repository, model: "test/model", maxParallel: 1, maxFeedback: 3, isolateParallelNodes: true };
  const empty = {
    runId: "", config, planType: "undecided", phase: "draft",
    originalGoal: "", graph: { nodes: [], edges: [] }, nodes: {}, plan: null,
    executions: [], mergers: [], events: [], approved: false, paused: false, base: "", feedbackCounts: {},
  };
  let current = empty;
  const info = { path: repository, name: "Alpha", branch: "main", head: "", clean: true };
  const errors = [];
  const planRequests = [];
  let context;
  try {
    context = await browser.newContext({ locale: "en-US", reducedMotion: "reduce" });
    await context.addInitScript(({ repository, config }) => {
      localStorage.setItem("pi_n_language_v1", "en");
      localStorage.setItem("pi_n_projects", JSON.stringify([{ id: repository, path: repository, name: "Alpha", lastOpened: 1 }]));
      localStorage.setItem("pi_n_config", JSON.stringify(config));
    }, { repository, config });
    await context.route("**/api/*", async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      if (command === "plan_goal_stream") {
        planRequests.push(body);
        current = {
          ...empty,
          runId: "admitted-isolated-run",
          config: body.config,
          planType: "graph",
          phase: "awaiting_approval",
          originalGoal: body.goal, graph: { nodes: [{ id: "task", task: body.goal }], edges: [] },
          plan: { executionBatches: [["task"]], rootNodes: ["task"], terminals: ["task"], warnings: [] },
          nodes: { task: { status: "waiting", revision: 0, head: null, instruction: "", error: null } },
        };
        await route.fulfill({
          status: 200,
          contentType: "text/event-stream",
          body: [
            `event: run_started\ndata: ${JSON.stringify({ runId: current.runId })}\n\n`,
            `event: route_decision\ndata: ${JSON.stringify({ planType: "graph" })}\n\n`,
            `event: complete\ndata: ${JSON.stringify({ snapshot: current })}\n\n`,
          ].join(""),
        });
        return;
      }
      let result;
      switch (command) {
        case "bootstrap": result = { config, snapshot: current, runs: current.runId ? [current.runId] : [], conversations: current.runId ? fixtureSummaries([current]) : [], repositoryInfo: info, dataPath: "/mock/.pi-n" }; break;
        case "save_config": config = { ...config, ...body.config }; result = { config, snapshot: current, runs: [], conversations: [], repositoryInfo: info, dataPath: "/mock/.pi-n" }; break;
        case "host_preflight": result = { gitAvailable: true, gitError: null }; break;
        case "extension_command": result = { instance: "standalone", commands: [] }; break;
        case "snapshot": case "history": case "load_run": result = current; break;
        case "snapshot_if_changed": result = { version: current.runId || "draft", snapshot: current }; break;
        case "get_file_changes": result = fixtureFileChanges(body); break;
        case "repository_status": result = { repository: body.repository, valid: true, error: null, sizeLimitExceeded: false }; break;
        case "detect_repository": result = info; break;
        case "list_plannings": result = []; break;
        case "list_files": result = { files: [] }; break;
        case "list_skills": result = { skills: [] }; break;
        case "provider_auth": result = { providers: [{ id: "test", name: "Test", methods: [], configured: true }], models: [{ id: "model", provider: "test", name: "Model", api: "mock", contextWindow: 1000, available: true, thinkingLevels: ["off", "low"], thinkingLevelFallbacks: { minimal: "low", medium: "low", high: "low", xhigh: "low", max: "low" } }], warning: null }; break;
        case "pi_extensions": result = { globalDirectory: "mock", extensions: [] }; break;
        default: errors.push(`Unexpected API: ${command}`); result = null;
      }
      await route.fulfill({ json: { result } });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on("pageerror", error => errors.push(String(error)));
    await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 15_000 });
    const compile = page.locator(".landing-screen").getByRole("button", { name: "Compile", exact: true });
    await compile.waitFor({ timeout: 10_000 });
    const alert = page.locator(".floating-error-banner");
    assert.equal(await alert.count(), 0, "joining or selecting a workspace must not show a size warning");

    const composer = page.locator("textarea").first();
    await compile.click();
    await composer.fill("Plan a multi-node build");
    await composer.press("Enter");
    await page.locator('[data-run-id="admitted-isolated-run"]').waitFor();
    await page.locator('.task-node[data-node-id="task"]').waitFor();
    assert.equal(planRequests.length, 1);
    assert.equal(planRequests[0].mode, "graph");
    assert.ok(!("isolateParallelNodes" in planRequests[0].config));
    assert.equal(await alert.count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await context?.close();
  }
});

test("removing active workspace returns to home landing page instead of switching to remaining workspace conversation", { timeout: 90_000 }, async () => {
  const repositoryA = "C:\\Projects\\Alpha";
  const repositoryB = "C:\\Projects\\Beta";
  const config = { repository: repositoryA, model: "test/model", maxParallel: 1, maxFeedback: 3 };
  const makeSnapshot = (runId, repository, goal) => ({
    runId, config: { ...config, repository }, planType: "graph", phase: "completed",
    originalGoal: goal, graph: { nodes: [], edges: [] }, nodes: {}, plan: null,
    executions: [], mergers: [], events: [], approved: false, paused: false, base: "", feedbackCounts: {},
  });
  const snapshots = {
    "run-a": makeSnapshot("run-a", repositoryA, "Alpha conversation"),
    "run-b": makeSnapshot("run-b", repositoryB, "Beta conversation"),
  };
  const empty = { ...makeSnapshot("", repositoryA, ""), config: null, phase: "draft" };
  const info = repository => ({ path: repository, name: repository.includes("Beta") ? "Beta" : "Alpha", branch: "main", head: "", clean: true });
  const errors = [];
  let context;
  try {
    context = await browser.newContext({ locale: "en-US", reducedMotion: "reduce" });
    await context.addInitScript(({ repositoryA, repositoryB }) => {
      localStorage.setItem("pi_n_language_v1", "en");
      localStorage.setItem("pi_n_projects", JSON.stringify([
        { id: repositoryA, path: repositoryA, name: "Alpha", branch: "main", clean: true, lastOpened: 2 },
        { id: repositoryB, path: repositoryB, name: "Beta", branch: "main", clean: true, lastOpened: 1 },
      ]));
    }, { repositoryA, repositoryB });
    await context.route("**/api/*", async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      let result;
      switch (command) {
        case "bootstrap": case "save_config":
          result = { config, snapshot: empty, runs: Object.keys(snapshots), conversations: fixtureSummaries(Object.values(snapshots)), repositoryInfo: info(repositoryA), dataPath: "/mock/.pi-n" }; break;
        case "get_file_changes": result = fixtureFileChanges(body); break;
        case "extension_command": result = { instance: "standalone", commands: [] }; break;
        case "load_run": case "history": case "snapshot": result = snapshots[body.runId] || empty; break;
        case "snapshot_if_changed": result = { version: "mock-1", snapshot: snapshots[body.runId] || null }; break;
        case "repository_status": result = { repository: body.repository, valid: true, error: null, localChangeCount: null }; break;
        case "detect_repository": result = info(body.path || body.repository); break;
        case "list_plannings": result = []; break;
        case "list_files": result = { files: [] }; break;
        case "list_skills": result = { skills: [] }; break;
        case "provider_auth": result = { providers: [{ id: "test", name: "Test", methods: [], configured: true }], models: [], warning: null }; break;
        case "pi_extensions": result = { globalDirectory: "mock", extensions: [] }; break;
        case "delete_workspace":
          assert.equal(body.repository, repositoryA);
          delete snapshots["run-a"];
          result = ["run-a"];
          break;
        default:
          errors.push(`Unexpected API: ${command}`);
          return route.fulfill({ status: 400, json: { error: `Unexpected API: ${command}` } });
      }
      await route.fulfill({ json: { result } });
    });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(String(error)));
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="run-a"]').waitFor();
    await page.locator('[data-run-id="run-a"]').click();
    await page.locator(".chat-messages-stream", { hasText: "Alpha conversation" }).waitFor();

    // Remove active workspace Alpha
    await page.locator(".project-workspace-item", { hasText: "Alpha" }).click({ button: "right" });
    await page.locator(".context-menu-item.danger").click();
    const dialog = page.getByRole("alertdialog");
    await dialog.getByRole("button", { name: "Remove workspace", exact: true }).click();

    // Verify it returns to home landing screen rather than navigating into Beta conversation
    await page.locator(".landing-screen").waitFor();
    await page.waitForFunction(() => !document.querySelector(".chat-messages-stream"));
    assert.equal(await page.locator(".chat-messages-stream").count(), 0);
    await page.waitForFunction(() => document.querySelectorAll(".project-workspace-item").length === 1);
    assert.equal(await page.locator(".project-workspace-item").count(), 1);
    assert.equal(await page.locator(".project-workspace-item.active").count(), 0);
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("pi_n_projects")).map(p => p.name)), ["Beta"]);
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("pi-n-format-1:/mock/.pi-n:pi_n_config")).repository), "");

    // Switching to Beta still starts at home; the user opens its conversation explicitly.
    await page.locator(".project-workspace-item", { hasText: "Beta" }).click();
    await page.locator(".landing-screen").waitFor();
    await page.waitForFunction(() => !document.querySelector(".chat-messages-stream"));
    assert.equal(await page.locator(".run-item.chosen").count(), 0);
    await page.locator('[data-run-id="run-b"]').click();
    await page.locator(".chat-messages-stream", { hasText: "Beta conversation" }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await context?.close();
  }
});

test("home composer accepts dragged image attachments and preserves them across history navigation", { timeout: 60_000 }, async () => {
  const repositoryA = "/projects/alpha";
  const repositoryB = "/projects/beta";
  const config = { repository: repositoryA, model: "test/model", thinkingLevel: "medium", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const makeSnapshot = (runId, repository, goal) => ({
    runId, config: { ...config, repository }, planType: "graph",
    originalGoal: goal, graph: { nodes: [], edges: [] }, nodes: {},
    plan: null, executions: [], events: [], approved: false, paused: false,
    phase: "completed", base: "", feedbackCounts: {},
  });
  const snapshots = {
    "run-a": makeSnapshot("run-a", repositoryA, "Alpha history conversation"),
    "run-b": makeSnapshot("run-b", repositoryB, "Beta history conversation"),
  };
  const empty = { ...makeSnapshot("", repositoryA, ""), config: null, phase: "draft" };
  const info = repository => ({ path: repository, name: repository.includes("beta") ? "Beta" : "Alpha", branch: "main", head: "", clean: true });
  const errors = [];
  let context;
  try {
    context = await browser.newContext({ viewport: { width: 1280, height: 768 }, locale: "en-US", reducedMotion: "reduce" });
    await context.addInitScript(({ repositoryA, repositoryB }) => {
      localStorage.setItem("pi_n_language_v1", "en");
      localStorage.setItem("pi_n_projects", JSON.stringify([
        { id: repositoryA, path: repositoryA, name: "Alpha", branch: "main", clean: true, lastOpened: 2 },
        { id: repositoryB, path: repositoryB, name: "Beta", branch: "main", clean: true, lastOpened: 1 },
      ]));
    }, { repositoryA, repositoryB });
    await context.route("**/api/*", async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      let result;
      switch (command) {
        case "bootstrap": case "save_config":
          result = { config, snapshot: empty, runs: Object.keys(snapshots), conversations: fixtureSummaries(Object.values(snapshots)), repositoryInfo: info(repositoryA), dataPath: "/mock/.pi-n" }; break;
        case "get_file_changes": result = fixtureFileChanges(body); break;
        case "extension_command": result = { instance: "standalone", commands: [] }; break;
        case "load_run": case "history": case "snapshot": result = snapshots[body.runId] || empty; break;
        case "snapshot_if_changed": result = { version: "mock-1", snapshot: snapshots[body.runId] || null }; break;
        case "repository_status": result = { repository: body.repository, valid: true, error: null }; break;
        case "detect_repository": result = info(body.path || body.repository); break;
        case "list_plannings": result = []; break;
        case "list_files": result = { files: [] }; break;
        case "list_skills": result = { skills: [] }; break;
        case "provider_auth": result = { providers: [{ id: "test", name: "Test", methods: [], configured: true }], models: [], warning: null }; break;
        case "pi_extensions": result = { globalDirectory: "mock", extensions: [] }; break;
        default:
          errors.push(`Unexpected API: ${command}`);
          return route.fulfill({ status: 400, json: { error: `Unexpected API: ${command}` } });
      }
      await route.fulfill({ json: { result } });
    });

    const page = await context.newPage();
    page.on("pageerror", error => errors.push(String(error)));
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.locator(".landing-screen .prompt-box-container").waitFor();

    // Drag a PNG image into the home composer via HTML5 drag-and-drop.
    await page.evaluate(() => {
      const target = document.querySelector(".landing-screen .prompt-box-container");
      const pngBytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), c => c.charCodeAt(0));
      const file = new File([pngBytes], "dropped-shot.png", { type: "image/png" });
      const dt = new DataTransfer();
      dt.items.add(file);
      target.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt }));
      target.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
      target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    });
    const previewImg = page.locator('.landing-screen .prompt-box-preview-img[alt="dropped-shot.png"]');
    await previewImg.waitFor();
    await previewImg.evaluate(image => image.decode());

    // Navigate into a historical conversation (unmounts LandingView).
    await page.locator('[data-run-id="run-a"]').click();
    await page.locator(".chat-messages-stream", { hasText: "Alpha history conversation" }).waitFor();
    assert.equal(await page.locator(".landing-screen").count(), 0);

    // Return to home via New Conversation and verify the image attachment is still present.
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await page.locator(".landing-screen").waitFor();
    await previewImg.waitFor();
    await previewImg.evaluate(image => image.decode());

    // Workspace isolation: switching to Beta hides Alpha's attachment; returning to Alpha restores it.
    await page.locator(".project-workspace-item", { hasText: "Beta" }).click();
    await page.locator(".project-workspace-item.active", { hasText: "Beta" }).waitFor();
    await previewImg.waitFor({ state: "detached" });
    assert.equal(await page.locator(".landing-screen .prompt-box-preview-img").count(), 0);

    await page.locator(".project-workspace-item", { hasText: "Alpha" }).click();
    await page.locator(".project-workspace-item.active", { hasText: "Alpha" }).waitFor();
    await previewImg.waitFor();
    await previewImg.evaluate(image => image.decode());

    // Window-level file drop guard prevents default browser navigation outside the composer.
    const dropPrevented = await page.evaluate(() => {
      const outside = document.querySelector(".landing-title-space");
      const dt = new DataTransfer();
      dt.items.add(new File(["hello"], "outside.txt", { type: "text/plain" }));
      const event = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt });
      outside.dispatchEvent(event);
      return event.defaultPrevented;
    });
    assert.equal(dropPrevented, true);
    assert.deepEqual(errors, []);
  } finally {
    await context?.close();
  }
});

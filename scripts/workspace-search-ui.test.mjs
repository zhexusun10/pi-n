import { homeFixture, settledFixture } from "./fixtures/run-snapshot.ts";
import { fixturePoll, routeFixtureApi } from "./fixtures/ui-api.mjs";
import assert from "node:assert/strict";
import { fixtureSummaries, fixtureFileChanges } from "./fixtures/current-api.mjs";
import test, { before, after } from "node:test";
import { connectOrLaunchBrowser } from "./fixtures/ui-browser.mjs";
import { createRequire } from "node:module";
import { createServer } from "vite";

const require = createRequire(import.meta.url);
let PNG;
// Chromium can vary a few antialiased pixels at raster edges; ignore that noise
// while still detecting the painted scrollbar thumb.
function pixelsEqual(left, right) {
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
  return differing <= 24 && maxDelta <= 8;
}

let server, browser, origin;
const repository = "/search-workspace";
const config = {
  repository,
  model: "test/model",
  thinkingLevel: "off",
  maxParallel: 2,
  maxFeedback: 3,
  autoApprove: false,
};
const empty = homeFixture();

const runOne = {
  ...empty,
  ...settledFixture("run-search-1", 1),
  config,
  planType: "graph",
  phase: "completed",
  approved: true,
  originalGoal: "Optimize database queries",
  graph: {
    nodes: [{ id: "db-node", task: "Add composite index" }],
    edges: [],
  },
  nodes: {
    "db-node": { status: "completed", revision: 1, head: "abc", error: null },
  },
  executions: [
    {
      id: "exec-db-1",
      node: "db-node",
      revision: 1,
      attempt: 1,
      sessionId: "sess-1",
      worktree: repository,
      before: "000",
      after: "abc",
      workspaceLineage: [],
      input: null,
      result: null,
      status: "completed",
      startedAt: 1000,
      completedAt: 2000,
      output: "",
      outputBytes: 0,
      pid: null,
      metrics: null,
    },
  ],
};
const runTwo = {
  ...empty,
  ...settledFixture("run-search-2", 2),
  config,
  planType: "serial",
  phase: "completed",
  nodes: { task: { status: "completed", revision: 1 } },
  originalGoal: "Fix sidebar layout",
  graph: {
    nodes: [{ id: "task", task: "Fix sidebar layout" }],
    edges: [],
  },
};
const runArchived = {
  ...empty,
  ...settledFixture("run-search-archived", 2),
  config,
  planType: "serial",
  phase: "completed",
  nodes: { task: { status: "completed", revision: 1 } },
  originalGoal: "Archived legacy migration",
  graph: {
    nodes: [{ id: "task", task: "Archived legacy migration" }],
    edges: [],
  },
};
const runsById = {
  [runOne.runId]: runOne,
  [runTwo.runId]: runTwo,
  [runArchived.runId]: runArchived,
};
const bootstrap = {
  config,
  snapshot: runTwo,
  runs: [runTwo.runId, runOne.runId, runArchived.runId],
  conversations: fixtureSummaries([runTwo, runOne, runArchived]),
  repositoryInfo: { path: repository, name: "SearchWorkspace", branch: "main", clean: true, head: "" },
  dataPath: "/mock",
  envOverrides: {},
};
const catalog = {
  providers: [{ id: "test", name: "Test", methods: [], configured: true }],
  warning: null,
  models: [
    {
      provider: "test",
      id: "model",
      name: "Model",
      api: "mock",
      available: true,
      contextWindow: 1000,
      thinkingLevels: ["off"],
      thinkingLevelFallbacks: {},
    },
  ],
};

before(async () => {
  server = await createServer({
    cacheDir: "node_modules/.vite-workspace-search",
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

async function openSearchHarness({ failureGate, bootstrapGate, dataPath = bootstrap.dataPath, browserInstance = browser } = {}) {
  const context = await browserInstance.newContext({
    viewport: { width: 1280, height: 900 },
    locale: "en-US",
    reducedMotion: "reduce",
  });
  const searchRequests = [];
  const errors = [];

  await context.addInitScript(({ repository, archivedId }) => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_data_path", "/mock");
    localStorage.setItem(
      "pi_n_projects",
      JSON.stringify([{ id: repository, path: repository, name: "SearchWorkspace", lastOpened: 1 }]),
    );
    localStorage.setItem("pi-n-format-v1:/mock:pi_n_archived_runs", JSON.stringify([archivedId]));
  }, { repository, archivedId: runArchived.runId });

  await routeFixtureApi(context, async (route) => {
    const command = new URL(route.request().url()).pathname.slice(5);
    if (command === "events") {
      return route.abort("failed");
    }
    const body = route.request().postDataJSON();
    if (command === "search_conversations") {
      if (body.warm) {
        return route.fulfill({
          json: {
            result: { query: "", matches: [], totalMatches: 0, matchedConversations: 0, truncated: false },
          },
        });
      }
      searchRequests.push(body);
      if (failureGate && body.query === "unavailable") {
        await failureGate;
        return route.fulfill({ status: 500, json: { error: "Search index unavailable" } });
      }
      const query = body.query;
      const matches =
        query === "nomatch"
          ? []
          : query === "many"
            ? Array.from({ length: 24 }, (_, index) => ({
                runId: `run-many-${index}`,
                conversationTitle: `Long result ${index}`,
                planType: "serial",
                role: "user",
                sourceKind: "serial",
                snippetBefore: "Match ",
                snippetMatch: query,
                snippetAfter: ` in conversation ${index}`,
                timestamp: 1000 + index,
              }))
          : query === "archived"
            ? [
                {
                  runId: runArchived.runId,
                  conversationTitle: "Archived legacy migration",
                  planType: "serial",
                  role: "user",
                  sourceKind: "serial",
                  snippetBefore: "",
                  snippetMatch: query,
                  snippetAfter: "",
                  timestamp: 1500,
                },
              ]
            : [
                {
                  runId: runTwo.runId,
                  conversationTitle: "Fix sidebar layout",
                  planType: "serial",
                  role: "user",
                  sourceKind: "serial",
                  snippetBefore: "Fix ",
                  snippetMatch: query,
                  snippetAfter: " alignment",
                  timestamp: 3000,
                },
                {
                  runId: runOne.runId,
                  conversationTitle: "Optimize database queries",
                  planType: "graph",
                  role: "assistant",
                  sourceKind: "node",
                  node: "db-node",
                  executionId: "exec-db-1",
                  snippetBefore: "Added ",
                  snippetMatch: query,
                  snippetAfter: " on users table",
                  timestamp: 2000,
                },
              ];
      return route.fulfill({
        json: {
          result: {
            query,
            matches,
            totalMatches: matches.length,
            matchedConversations: matches.length,
            truncated: false,
          },
        },
      });
    }
    if (command === "snapshot" && body?.runId && runsById[body.runId]) {
      return route.fulfill({ json: { result: runsById[body.runId] } });
    }
    if (command === "bootstrap" && bootstrapGate) await bootstrapGate;
    const defaults = {
      bootstrap: { ...bootstrap, dataPath },
      history: runTwo,
      snapshot: runTwo,
      load_run: runTwo,
      get_execution_output: {
        runId: body?.runId || runOne.runId,
        executionId: body?.executionId || "exec-db-1",
        content: "",
        startOffset: 0,
        nextOffset: 0,
        totalBytes: 0,
        complete: true,
        status: "completed",
      },
      get_file_changes: fixtureFileChanges(body),
      extension_command: { instance: "standalone", commands: [] },
      snapshot_if_changed: fixturePoll(body, runsById[body.runId] ?? runTwo),
      repository_status: { repository, valid: true, error: null },
      list_plannings: [],
      list_files: { files: [] },
      list_skills: { skills: [] },
      provider_auth: catalog,
      pi_extensions: { globalDirectory: "mock", extensions: [] },
    };
    return route.fulfill({ json: { result: defaults[command] ?? null } });
  });

  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", (error) => errors.push(String(error)));
  // A cold Vite transform of the full app can exceed the default 10s timeout on Windows.
  await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.locator(".sidebar").waitFor();
  return { context, page, searchRequests, errors };
}

test("conversation shortcuts find message text, respect dialogs and start a new conversation without dropping drafts", async () => {
  const { context, page, errors, searchRequests } = await openSearchHarness();
  try {
    const run = page.locator('.run-item[data-run-id="run-search-2"]');
    const composer = page.locator(".pane-bottom-chat textarea");
    const find = page.getByRole("textbox", { name: "Find in conversation" });
    for (const modifier of ["Control", "Meta"]) {
      await run.click();
      await composer.fill("layout draft");
      const message = page.locator(".initial-query-scroll.conversation-ready .chat-bubble-user").first();
      const before = await message.boundingBox();
      await composer.press(modifier + "+f");
      await find.waitFor();
      assert.deepEqual(await message.boundingBox(), before, "opening Find must not shift the transcript");
      await find.fill("LAYOUT");
      assert.equal(await page.locator(".conversation-find output").innerText(), "1/1");
      assert.equal(await page.evaluate(() => [...CSS.highlights.get("conversation-find-current")][0].toString()), "layout");
      await find.press(modifier + "+f");
      assert.equal(await find.evaluate(el => el.selectionEnd - el.selectionStart), 6);
      await find.press("Escape");
      await find.waitFor({ state: "detached" });
      assert.deepEqual(await message.boundingBox(), before, "closing Find must not shift the transcript");
      assert.ok(await composer.evaluate(el => el === document.activeElement));
      assert.equal(await page.evaluate(() => CSS.highlights.has("conversation-find")), false);
      await composer.press(modifier + "+n");
      await page.locator(".landing-screen textarea").waitFor();
    }
    assert.equal(searchRequests.length, 0);
    await run.click();
    assert.equal(await composer.inputValue(), "layout draft");
    await page.locator(".runs-label .sidebar-section-title").hover();
    await page.getByRole("button", { name: /Search workspace conversations/ }).click();
    await page.locator(".workspace-search-input").waitFor();
    await page.keyboard.press("Control+f");
    await page.keyboard.press("Meta+n");
    assert.equal(await find.count(), 0);
    assert.ok(await composer.isVisible());
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("opening a search result during startup waits for the validated draft directory and full index", async () => {
  const gate = Promise.withResolvers();
  const { context, page, errors } = await openSearchHarness({ bootstrapGate: gate.promise, dataPath: "/new" });
  try {
    await page.keyboard.press("Control+g");
    await page.locator(".workspace-search-input").fill("layout");
    await page.getByRole("option", { name: /Fix sidebar layout/ }).click();
    await page.locator(".workspace-search-modal").waitFor({ state: "detached" });
    gate.resolve();
    await page.locator('[data-run-id="run-search-1"]').waitFor();
    await page.locator('[data-run-id="run-search-2"].chosen').waitFor();
    const composer = page.locator(".pane-bottom-chat textarea");
    await composer.fill("saved under the validated path");
    assert.equal(await page.evaluate(() => localStorage.pi_n_data_path), "/new");
    assert.equal(await page.evaluate(() => localStorage.getItem("pi-n-format-v1:/mock:pi_n_composer_drafts:run-search-2")), null);
    await page.reload();
    await page.locator('[data-run-id="run-search-2"]').click();
    assert.equal(await composer.inputValue(), "saved under the validated path");
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

test("a new conversation cancels a pending startup search selection but not bootstrap", async () => {
  const gate = Promise.withResolvers();
  const { context, page, errors } = await openSearchHarness({ bootstrapGate: gate.promise, dataPath: "/new" });
  try {
    await page.keyboard.press("Control+g");
    await page.locator(".workspace-search-input").fill("layout");
    await page.getByRole("option", { name: /Fix sidebar layout/ }).click();
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    gate.resolve();
    await page.locator('[data-run-id="run-search-1"]').waitFor();
    await page.locator('[data-run-id="run-search-2"]').waitFor();
    assert.equal(await page.evaluate(() => localStorage.pi_n_data_path), "/new");
    assert.equal(await page.locator(".run-item.chosen").count(), 0);
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

test("search retains the Archived badge while the authoritative sidebar index is loading", async () => {
  const { promise: bootstrapGate, resolve: releaseBootstrap } = Promise.withResolvers();
  const { context, page, errors } = await openSearchHarness({ bootstrapGate });
  try {
    await page.keyboard.press("Control+g");
    await page.locator(".workspace-search-input").fill("archived");
    const result = page.getByRole("option", { name: /Archived legacy migration/ });
    await result.waitFor();
    assert.equal(await result.locator(".workspace-search-item-tag").count(), 1);
    assert.equal(await page.locator(".runs-list [data-run-id]").count(), 0, "preferences must not create unverified cards");
    releaseBootstrap();
    await page.locator('[data-run-id="run-search-1"]').waitFor();
    assert.equal(await result.locator(".workspace-search-item-tag").textContent(), "Archived");
    assert.deepEqual(errors, []);
  } finally {
    releaseBootstrap();
    await context.close();
  }
});

test("Cmd+G / Ctrl+G toggles minimalist search, flushes Enter during debounce, and opens matched conversation", { timeout: 30_000 }, async () => {
  const { context, page, searchRequests, errors } = await openSearchHarness();
  const modal = page.locator(".workspace-search-modal");
  const input = modal.locator(".workspace-search-input");
  const options = modal.locator('[role="option"]');

  try {
    // Open with Meta+g -> compact input-only state (no listbox until query is typed)
    await page.keyboard.press("Meta+g");
    await modal.waitFor();
    await page.waitForFunction(() => document.activeElement?.classList.contains("workspace-search-input"));
    assert.equal(await modal.locator('[role="listbox"]').count(), 0);
    assert.equal(await modal.locator("footer").count(), 0);

    // Toggle closed with Meta+g, reopen with Control+g, close with Escape
    await page.keyboard.press("Meta+g");
    await modal.waitFor({ state: "detached" });
    await page.keyboard.press("Control+g");
    await modal.waitFor();
    await page.keyboard.press("Escape");
    await modal.waitFor({ state: "detached" });

    // Archive, Select and Search form one compact group in the Conversation header.
    const searchButton = page.getByRole("button", { name: "Search workspace conversations (⌘G / Ctrl+G)" });
    const selectButton = page.getByRole("button", { name: "Select conversations", exact: true });
    const archiveButton = page.getByRole("button", { name: "View archived conversations" });
    const [archiveBox, selectBox, searchBox] = await Promise.all([archiveButton, selectButton, searchButton].map(button => button.boundingBox()));
    for (const [left, right] of [[archiveBox, selectBox], [selectBox, searchBox]]) {
      const gap = right.x - (left.x + left.width);
      assert.ok(gap >= 0 && gap <= 4, `expected adjacent action buttons, got ${gap}px`);
    }
    const openFromSidebar = async () => {
      await page.locator(".runs-label .sidebar-section-title").hover();
      await searchButton.click();
    };
    await openFromSidebar();
    await modal.waitFor();
    await input.fill("index");
    await options.nth(1).waitFor();
    assert.equal(await options.count(), 2);
    assert.equal(searchRequests.at(-1)?.repository, repository);
    assert.equal(searchRequests.at(-1)?.query, "index");
    assert.equal(await options.nth(0).locator(".workspace-search-item-title").textContent(), "Fix sidebar layout");
    assert.equal(await options.nth(0).locator("mark.workspace-search-highlight").textContent(), "index");
    assert.equal(await options.nth(1).locator(".workspace-search-item-title").textContent(), "Optimize database queries");
    assert.equal(await options.nth(1).locator(".workspace-search-item-snippet").textContent(), "Added index on users table");

    // Verify items stay left-aligned inside the modal card with no horizontal overflow
    const geometry = await modal.evaluate((el) => {
      const card = el.getBoundingClientRect();
      const item = el.querySelector(".workspace-search-item").getBoundingClientRect();
      const head = el.querySelector(".workspace-search-item-head").getBoundingClientRect();
      const snippet = el.querySelector(".workspace-search-item-snippet").getBoundingClientRect();
      const results = el.querySelector(".workspace-search-results");
      return {
        cardLeft: card.left,
        cardRight: card.right,
        itemLeft: item.left,
        itemRight: item.right,
        headLeft: head.left,
        headRight: head.right,
        snippetLeft: snippet.left,
        snippetRight: snippet.right,
        horizontalOverflow: results.scrollWidth - results.clientWidth,
      };
    });
    assert.ok(geometry.itemLeft >= geometry.cardLeft && geometry.itemRight <= geometry.cardRight + 1, JSON.stringify(geometry));
    assert.ok(geometry.headLeft - geometry.itemLeft <= 16, `expected left-aligned title row: ${JSON.stringify(geometry)}`);
    assert.ok(geometry.headRight <= geometry.cardRight + 1 && geometry.snippetRight <= geometry.cardRight + 1, JSON.stringify(geometry));
    assert.equal(geometry.horizontalOverflow, 0, JSON.stringify(geometry));

    // Clear button resets query, collapses results, and keeps focus in input
    await modal.getByRole("button", { name: "Clear search" }).click();
    assert.equal(await input.inputValue(), "");
    assert.equal(await modal.locator('[role="listbox"]').count(), 0);
    await page.waitForFunction(() => document.activeElement?.classList.contains("workspace-search-input"));

    // Typing a new query and immediately pressing Enter during debounce
    // flushes the new query instead of navigating to a stale result
    await input.fill("index");
    await options.nth(1).waitFor();
    await input.fill("nomatch");
    await page.keyboard.press("Enter");
    await modal.getByText("No matching conversations").waitFor();
    assert.equal(searchRequests.at(-1)?.query, "nomatch");
    assert.equal(await modal.count(), 1);

    // Select second conversation via keyboard ArrowDown + Enter
    await input.fill("index");
    await options.nth(1).waitFor();
    await input.focus();
    await page.keyboard.press("ArrowDown");
    assert.equal(await options.nth(1).getAttribute("aria-selected"), "true");
    await page.keyboard.press("Enter");
    await modal.waitFor({ state: "detached" });
    await page.locator('[data-run-id="run-search-1"].chosen').waitFor();
    // Enter on the default (first) result navigates without focusing the whole
    // workbench, even briefly during dialog exit, or returning to the search icon.
    await openFromSidebar();
    await input.fill("index");
    await options.first().waitFor();
    await page.evaluate(() => {
      window.workbenchFocused = false;
      document.addEventListener("focusin", event => {
        if (event.target.matches("main, .workbench")) window.workbenchFocused = true;
      });
    });
    await input.press("Enter");
    await modal.waitFor({ state: "detached" });
    await page.locator('[data-run-id="run-search-2"].chosen').waitFor();
    assert.equal(await page.evaluate(() => window.workbenchFocused), false);
    assert.equal(await searchButton.evaluate(button => button === document.activeElement), false);

    await openFromSidebar();
    await input.press("Escape");
    await modal.waitFor({ state: "detached" });
    assert.ok(await searchButton.evaluate(button => button === document.activeElement));

    // Reopening Search while its post-Enter exit animation is still running
    // must reset opener restoration so a subsequent Escape returns focus.
    await openFromSidebar();
    await input.fill("index");
    await options.first().waitFor();
    await input.press("Enter");
    await openFromSidebar();
    await modal.waitFor({ state: "visible" });
    await input.press("Escape");
    await modal.waitFor({ state: "detached" });
    assert.ok(await searchButton.evaluate(button => button === document.activeElement));

    // Archived conversation is tagged and opens directly on click
    await page.keyboard.press("Meta+g");
    await modal.waitFor();
    await input.fill("archived");
    await options.first().waitFor();
    assert.equal(await options.first().locator(".workspace-search-item-tag").textContent(), "Archived");
    await options.first().click();
    await modal.waitFor({ state: "detached" });

    // Cmd+G does not hijack when Settings modal is open
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.locator(".settings-modal").waitFor();
    await page.keyboard.press("Meta+g");
    assert.equal(await modal.count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("Enter activates the tabbable clear button and the focused search result", async () => {
  const { context, page } = await openSearchHarness();
  try {
    await page.keyboard.press("Control+g");
    const input = page.locator(".workspace-search-input");
    const second = page.getByRole("option").nth(1);
    await input.fill("index");
    await second.waitFor();
    await input.press("Tab");
    await page.keyboard.press("Enter");
    assert.equal(await input.inputValue(), "");

    await input.fill("index");
    await second.waitFor();
    await input.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    assert.ok(await second.evaluate(el => el === document.activeElement));
    assert.equal(await second.getAttribute("aria-selected"), "true");
    await second.press("ArrowUp");
    const first = page.getByRole("option").first();
    assert.ok(await first.evaluate(el => el === document.activeElement));
    await first.press("ArrowDown");
    assert.ok(await second.evaluate(el => el === document.activeElement));
    await page.keyboard.press("Enter");
    await page.locator('[data-run-id="run-search-1"].chosen').waitFor();
  } finally { await context.close(); }
});

test("conversation search results reveal their scrollbar only over the right-side hover region", { timeout: 30_000 }, async (t) => {
  const withScrollbars = await connectOrLaunchBrowser({ shared: false, ignoreDefaultArgs: ["--hide-scrollbars"] });
  t.after(() => withScrollbars.close());
  const { context, page, errors } = await openSearchHarness({ browserInstance: withScrollbars });
  try {
    await page.keyboard.press("Control+g");
    const modal = page.locator(".workspace-search-modal");
    await modal.waitFor();
    // The dialog's initial 0.985 scale can still be on screen when the
    // debounced results arrive; measure only after its entrance has settled.
    await page.waitForFunction(() => {
      const transform = getComputedStyle(document.querySelector(".workspace-search-modal")).transform;
      return transform === "none" || transform === "matrix(1, 0, 0, 1, 0, 0)";
    });
    await modal.locator(".workspace-search-input").fill("many");
    const results = modal.locator(".workspace-search-results");
    await results.locator('[role="option"]').nth(12).waitFor();
    const geometry = await results.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const gutter = el.offsetWidth - el.clientWidth - el.clientLeft;
      const thumb = getComputedStyle(el, "::-webkit-scrollbar-thumb");
      return {
        left: rect.left, right: rect.right, y: rect.top + rect.height / 2, gutter,
        thumbWidth: gutter - parseFloat(thumb.borderLeftWidth) - parseFloat(thumb.borderRightWidth),
        overflow: el.scrollHeight - el.clientHeight,
      };
    });
    assert.ok(geometry.overflow > 0, "the mock query overflows the result list");
    assert.equal(geometry.gutter, 6, "the results reserve the sidebar-width scrollbar gutter");
    assert.equal(geometry.thumbWidth, 4, "the revealed thumb keeps the sidebar thumb width");
    const hidden = "rgba(0, 0, 0, 0)";
    const paint = () => results.evaluate(el => getComputedStyle(el).getPropertyValue("--edge-scrollbar-color"));
    const track = async () => {
      const box = await results.boundingBox();
      return page.screenshot({ clip: { x: geometry.right - geometry.gutter, y: box.y, width: geometry.gutter, height: box.height } });
    };
    const beforeHover = await track();
    assert.equal(await paint(), hidden, "the thumb starts hidden");
    await page.mouse.move(geometry.left + 40, geometry.y);
    await page.waitForTimeout(50);
    assert.ok(pixelsEqual(beforeHover, await track()), "content hover leaves the thumb hidden");
    await page.mouse.move(geometry.right - 12, geometry.y);
    await page.waitForTimeout(50);
    assert.notEqual(await paint(), hidden, "right-side hover reveals the thumb");
    assert.ok(!pixelsEqual(beforeHover, await track()), "right-side hover paints the thumb");
    await page.mouse.move(geometry.right - 40, geometry.y);
    await page.waitForTimeout(50);
    assert.equal(await paint(), hidden, "leaving the right edge hides the thumb");
    assert.ok(pixelsEqual(beforeHover, await track()), "the thumb hides again over content");
    await page.mouse.move(geometry.right - geometry.gutter / 2, geometry.y);
    await page.waitForTimeout(50);
    assert.ok(!pixelsEqual(beforeHover, await track()), "hovering the track itself reveals the thumb");
    await results.hover();
    await page.mouse.wheel(0, 240);
    await page.waitForFunction(() => document.querySelector(".workspace-search-results").scrollTop > 0);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("workspace search surfaces backend failures cleanly as an alert", { timeout: 30_000 }, async () => {
  const failure = Promise.withResolvers();
  const { context, page, errors } = await openSearchHarness({ failureGate: failure.promise });
  const modal = page.locator(".workspace-search-modal");

  try {
    await page.keyboard.press("Meta+g");
    await modal.waitFor();
    const input = modal.locator(".workspace-search-input");
    await input.fill("index");
    await modal.getByRole("option").first().waitFor();
    await input.fill("unavailable");
    assert.equal(await modal.getByRole("option").count(), 0);
    failure.resolve();
    await modal.getByRole("alert").filter({ hasText: "Search index unavailable" }).waitFor();
    await input.press("Enter");
    await input.fill("archived");
    await modal.getByRole("option").filter({ hasText: "Archived legacy migration" }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { registerConversationHistory, line, assistant } from "./fixtures/conversation-history-ui.mjs";

const { newPage, ui } = registerConversationHistory(import.meta.url);

for (const [mode, language] of [["graph", "en"], ["planner", "zh-CN"], ["merger", "en"]]) {
  test(`${mode}: workspace and session details are tooltip-free`, { timeout: 30_000 }, async () => {
    {
      const { context, page, errors } = await newPage(route => route.fulfill({ json: {
        result: route.request().url().endsWith("/get_merger_prompt") ? { prompt: "Merge the completed work." } : {},
      } }), language);
      try {
        await page.goto(`${ui.origin}/__workspace-footer?mode=${mode}`, { waitUntil: "domcontentloaded" });
        await page.waitForFunction(() => !!window.audit?.startExecution);
        if (mode !== "planner") await page.evaluate(() => { window.audit.startExecution(); window.audit.finish(); });
        const name = language === "en"
          ? (mode === "planner" ? "Planning session details" : "Workspace and session details")
          : (mode === "planner" ? "规划会话信息" : "工作区与会话信息");
        await page.getByRole("button", { name, exact: true }).click();
        const details = page.locator(".workspace-details");
        await details.getByText("Uncached Input: —", { exact: true }).waitFor();
        await details.getByText("Context Used: —", { exact: true }).waitFor();
        assert.equal(await page.locator(".workspace-details[title], .workspace-details [title]").count(), 0);
        assert.deepEqual(errors, []);
      } finally { await context.close(); }
    }
  });
}

test("graph resize and expand controls are tooltip-free and remain keyboard accessible", { timeout: 30_000 }, async () => {
  for (const language of ["en", "zh-CN"]) {
    const { context, page, errors } = await newPage(route => route.fulfill({ json: { result: {} } }), language);
    try {
      await page.goto(`${ui.origin}/__workspace-footer?mode=graph`, { waitUntil: "domcontentloaded" });
      const splitter = page.getByRole("separator", { name: language === "en" ? "Resize execution graph" : "调整执行拓扑图宽度", exact: true });
      await splitter.waitFor();
      assert.equal(await splitter.getAttribute("title"), null);
      assert.equal(await splitter.locator("[title]").count(), 0);
      assert.match(await splitter.getAttribute("aria-description"), /Enter/);
      const originalWidth = await splitter.getAttribute("aria-valuenow");
      await splitter.press("ArrowLeft");
      await page.waitForFunction(value => document.querySelector(".workbench-resizer")?.getAttribute("aria-valuenow") !== value, originalWidth);
      const resizedWidth = await splitter.getAttribute("aria-valuenow");
      await splitter.press("Enter");
      const expand = page.getByRole("button", { name: language === "en" ? "Expand execution graph" : "展开执行拓扑图", exact: true });
      await expand.waitFor();
      assert.equal(await expand.getAttribute("title"), null);
      await expand.press("Enter");
      await splitter.waitFor();
      assert.equal(await splitter.getAttribute("aria-valuenow"), resizedWidth);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
});

for (const [mode, language] of [["graph", "en"], ["serial", "zh-CN"], ["planner", "en"]]) {
  test(`${mode}: session detail attributes use capitalized initials`, { timeout: 30_000 }, async () => {
    {
      const { context, page, errors } = await newPage(route => route.fulfill({ json: { result: {} } }), language);
      try {
        await page.goto(`${ui.origin}/__workspace-footer?mode=${mode}`, { waitUntil: "domcontentloaded" });
        await page.waitForFunction(() => !!window.audit?.startExecution);
        if (mode !== "planner") await page.evaluate(() => {
          window.audit.startExecution();
          window.audit.setExecutionMetrics({ model: "test/model", thinkingLevel: "low" });
          window.audit.finish();
        });
        const name = language === "en"
          ? (mode === "planner" ? "Planning session details" : mode === "serial" ? "Session details" : "Workspace and session details")
          : (mode === "planner" ? "规划会话信息" : mode === "serial" ? "会话信息" : "工作区与会话信息");
        await page.getByRole("button", { name, exact: true }).click();
        const details = page.locator(".workspace-details-body");
        await details.getByText("Context Used: —", { exact: true }).waitFor();
        const labels = (await details.locator("p").allTextContents()).map(text => text.split(":")[0]);
        for (const label of labels) assert.match(label, /^[A-Z]\w*(?: [A-Z]\w*)*$/, `${mode}: ${label}`);
        for (const label of [
          ...(mode === "serial" ? [] : ["Workspace"]),
          ...(mode === "graph" ? ["Session ID", "Commit"] : []),
          "Start Time", "Time Took",
          "Uncached Input", "Output", "Cached Input", "Hit Rate", "Model", "Thinking Level", "Context Used",
        ]) assert.ok(labels.includes(label), `${mode}: missing ${label}`);
        if (mode === "serial") {
          assert.equal(labels[0], "Start Time");
          assert.ok(!labels.includes("Workspace"), "serial: should not show Workspace row");
          assert.equal(await details.getByText(/^Session ID:/i).count(), 0);
        } else {
          await details.getByText("Workspace: /mock", { exact: true }).waitFor();
        }
        await details.getByText("Model: test/model", { exact: true }).waitFor();
        await details.getByText(`Thinking Level: ${mode === "planner" ? "high" : "low"}`, { exact: true }).waitFor();
        if (mode === "graph") {
          await details.getByText("Session ID: session", { exact: true }).waitFor();
          await details.getByText("Commit: not snapshotted → direct modification (no snapshot)", { exact: true }).waitFor();
        }
        assert.deepEqual(errors, []);
      } finally { await context.close(); }
    }
  });
}

test("Planner details show the backend-selected cwd for every turn", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await newPage(route => route.fulfill({ json: { result: {} } }));
  try {
    await page.goto(`${ui.origin}/__workspace-footer?mode=planner`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Planning session details", exact: true }).click();
    const details = page.locator(".workspace-details-body");
    await details.getByText("Workspace: /mock", { exact: true }).waitFor();
    for (const worktree of ["/worktrees/run/root", "/worktrees/run/right", "/mock"]) {
      await page.evaluate(path => window.audit.selectPlannerWorkspace(path), worktree);
      await details.getByText(`Workspace: ${worktree}`, { exact: true }).waitFor();
    }
    assert.equal(await details.getByText("workspace history", { exact: true }).count(), 0);
    assert.doesNotMatch(await details.innerText(), /\/worktrees\/run\/(?:root|right)/,
      "planning details show the current workspace, not historical workspaces");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("legacy private batch progress includes capped and failed peers until the whole visible batch publishes", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await newPage(route => route.fulfill({ json: { result: {} } }));
  const members = ["a", "b", "c", "d", "e"];
  const nodes = Object.fromEntries([...members, "child"].map(name => [name,
    { status: ["a", "b"].includes(name) ? "completed" : name === "c" ? "failed" : "waiting", revision: 1, instruction: "", error: null }]));
  const snapshot = {
    phase: "needs_attention", isolatedWorkspaces: true, privateBatch: members, nodes,
    originalGoal: "whole batch", graph: { nodes: [...members, "child"].map(name => ({ id: name, task: name })), edges: [{ from: "a", to: "child", feedback: false }] },
    plan: { executionBatches: [members, ["child"]], rootNodes: members, terminals: ["child"], warnings: [] },
  };
  try {
    await context.addInitScript(() => localStorage.setItem("pi_n_execution_overview_v1", "1"));
    await page.goto(`${ui.origin}/__workspace-footer?mode=planner`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.setBatchSnapshot);
    await page.evaluate(value => window.audit.setBatchSnapshot(value), snapshot);
    const overview = page.locator(".plan-summary-card");
    const status = overview.getByRole("status");
    await status.getByText("Current private batch: 2/5 completed; publish after all succeed.", { exact: true }).waitFor();
    assert.deepEqual(await overview.locator(".plan-batch-label").allTextContents(), ["Batch 1", "Batch 2"]);
    assert.equal(await overview.locator(".plan-batch-row").first().locator(".node-chip").count(), 5);
    assert.equal(await overview.getByTestId("publication-completed-details").count(), 0);
    const publishing = { ...snapshot, phase: "publishing", publication: { repository: "/mock", heads: members, status: "publishing", startedAt: 1 },
      nodes: { ...nodes, ...Object.fromEntries(members.map(name => [name, { ...nodes[name], status: "completed" }])) } };
    await page.evaluate(value => window.audit.setBatchSnapshot(value), publishing);
    await status.getByText("Current private batch: 5/5 completed; publishing together.", { exact: true }).waitFor();
    for (const [phase, label] of [["capture", "Preparing the source snapshot for publication"], ["verify_result", "Verifying published files"]]) {
      await page.evaluate(step => window.audit.setActivity([{ kind: "publication", nodes: [], phase: step }]), phase);
      await page.getByText(label, { exact: true }).first().waitFor();
    }
    await page.evaluate(value => window.audit.setBatchSnapshot({ ...value, privateBatch: [], isolatedWorkspaces: false, phase: "running", publication: null }), publishing);
    assert.equal(await status.count(), 0, "shared mode must not claim deferred batch delivery");
    await page.getByText("Verifying published files", { exact: true }).first().waitFor({ state: "hidden" });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Compile overview waits for follow-up delivery and times the last successful node", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await newPage(route => route.fulfill({ json: { result: {} } }));
  const completedAt = Date.UTC(2025, 4, 6, 12, 34, 56);
  const attempt = { node: "task", revision: 1, sessionId: "session", worktree: "/mock", status: "completed",
    output: "", startedAt: completedAt - 10_000, before: "", after: "" };
  const graph = { nodes: [{ id: "task", task: "Work", isolatedWorkspace: false }], edges: [] };
  const snapshot = { originalGoal: "Question", graph, phase: "completed", approved: true,
    nodes: { task: { status: "completed" }, removed: { status: "completed" } },
    executions: [{ ...attempt, id: "old", attempt: 1, completedAt: completedAt - 5000 },
      { ...attempt, id: "latest", attempt: 2, completedAt },
      { ...attempt, id: "abandoned", attempt: 3, completedAt: completedAt + 5000 }],
    supersededExecutionIds: ["abandoned"] };
  try {
    await context.addInitScript(() => localStorage.setItem("pi_n_execution_overview_v1", "1"));
    await page.goto(`${ui.origin}/__workspace-footer?mode=planner`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.setBatchSnapshot);
    await page.evaluate(value => window.audit.setBatchSnapshot(value), snapshot);
    const details = page.getByTestId("publication-completed-details");
    await details.waitFor();
    assert.equal(await page.locator(".graph-bottom [role=progressbar]").getAttribute("aria-valuenow"), "1");
    assert.equal(await details.locator(".pub-card-time").innerText(), await page.evaluate(stamp =>
      new Date(stamp).toLocaleString("en-US"), completedAt));
    await page.evaluate(value => window.audit.setBatchSnapshot({ ...value, phase: "followup",
      publication: { status: "completed", repository: "/mock", heads: [], completedAt: 1 } }), snapshot);
    await details.waitFor({ state: "detached" });
    await page.evaluate(() => window.audit.setBatchSnapshot({ phase: "completed", approved: false, nodes: {},
      originalGoal: "No tasks", graph: { nodes: [], edges: [] } }));
    await page.locator(".plan-summary-card").waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("completed write-back details live inside the topology overview with copy and merger history", { timeout: 30_000 }, async () => {
  const mergerReads = [];
  const { context, page, errors } = await newPage(route => {
    if (route.request().url().endsWith("/get_execution_output")) {
      const body = route.request().postDataJSON();
      mergerReads.push(body.executionId);
      const content = assistant(`PUBLICATION_LOG_${body.executionId}`);
      return route.fulfill({ json: { result: { runId: body.runId, executionId: body.executionId,
        content, startOffset: 0, nextOffset: Buffer.byteLength(content), totalBytes: Buffer.byteLength(content),
        complete: true, status: "completed" } } });
    }
    return route.fulfill({ json: { result: {} } });
  });
  const completedAt = Date.UTC(2025, 4, 6, 12, 34, 56);
  const publication = { repository: "/published/source-workspace", heads: ["terminal-1"],
    status: "completed", head: null, error: null, startedAt: completedAt - 18_000, completedAt };
  const attempts = [1, 2].map(attempt => ({ id: `publication-${attempt}`, node: "merger", attempt,
    revision: 1, sessionId: `merger-session-${attempt}`, worktree: `/worktrees/merger-${attempt}`,
    before: "before", after: "", status: "completed", output: "",
    outputBytes: Buffer.byteLength(assistant(`PUBLICATION_LOG_publication-${attempt}`)),
    startedAt: completedAt - 1000, completedAt }));
  try {
    await context.addInitScript(() => localStorage.setItem("pi_n_execution_overview_v1", "1"));
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ui.origin });
    await page.goto(`${ui.origin}/__workspace-footer?mode=planner`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.setPublicationResult);
    await page.evaluate(() => {
      window.audit.startExecution();
      window.audit.finish();
      window.audit.setRunSummary("completed", null);
      window.audit.setPublicationResult({ status: "failed" });
    });
    const overview = page.locator(".plan-summary-card");
    const details = overview.getByTestId("publication-completed-details");
    await overview.waitFor();
    for (const [status, label] of [
      ["failed", "Publication failed. Action required"],
      ["publishing", "Writing to the workspace"],
      ["merging", "merger is resolving conflicts"],
    ]) {
      await page.evaluate(async status => {
        window.audit.setPublicationResult({ status });
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }, status);
      assert.equal(await details.count(), 0, `${status} must not claim results were written back`);
      // Write-back progress and failure live in the topology footer, not a banner.
      const footer = page.locator(".graph-bottom .approval-row");
      assert.equal(await footer.locator(":scope > span").innerText(), label);
      assert.equal(await footer.getByRole("button", { name: "Retry publication", exact: true }).count(),
        status === "failed" ? 1 : 0);
      assert.equal(await page.locator(".publication-panel").count(), 0,
        "write-back must not render as a separate banner");
    }
    await page.evaluate(({ publication, attempts }) => window.audit.setPublicationResult(publication, attempts), { publication, attempts });
    await details.waitFor();
    const duration = details.locator(".pub-card-row").filter({ hasText: "Publication time" });
    assert.equal(await duration.locator(".pub-card-time").textContent(), "18s");
    assert.equal(await overview.count(), 1);
    assert.equal(await page.getByTestId("workspace-written-completed-card").count(), 0,
      "there is no separate execution-completed card");
    assert.match(await overview.locator(".plan-summary-header").innerText(), /Execution graph overview/);
    assert.equal(await details.locator(".pub-card-path").innerText(), publication.repository);
    // The write-back details show the target workspace and completion time; the
    // former summary line was removed with its copy.
    assert.doesNotMatch(await details.innerText(), /Completed all|terminal nodes|Results have been combined/);
    const timestamp = details.locator(".pub-card-row").filter({ hasText: "Completed at" });
    assert.equal(await timestamp.locator(".pub-card-time").innerText(), await page.evaluate(stamp =>
      new Date(stamp).toLocaleString("en-US"), completedAt));
    await details.getByRole("button", { name: "Copy workspace directory", exact: true }).click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), publication.repository);
    await details.locator(".pub-card-mergers-summary").click();
    await details.getByText("PUBLICATION_LOG_publication-2", { exact: true }).waitFor();
    await details.getByLabel("Select execution:", { exact: true }).selectOption("publication-1");
    await details.getByText("PUBLICATION_LOG_publication-1", { exact: true }).waitFor();
    assert.match(await details.locator(".pub-card-merger-info").innerText(), /merger-session-1/);
    assert.deepEqual([...new Set(mergerReads)].sort(), ["publication-1", "publication-2"]);
    // Older runs may have no publication projection; their completion details
    // still belong to the same overview, using the configured workspace.
    await page.evaluate(() => window.audit.setPublicationResult(null));
    await details.locator(".pub-card-path").filter({ hasText: "/mock" }).waitFor();
    assert.equal(await overview.count(), 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("completed topology reports task token totals and cache percentage only after completion", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await newPage(route => route.fulfill({ json: { result: {} } }));
  const emptyUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, consumedTokens: 0 };
  const totalUsage = { ...emptyUsage, input: 99_990_000, cacheRead: 899_910_000, totalTokens: 999_900_000, consumedTokens: 99_990_000 };
  const metrics = { totalDurationSeconds: 1, planningDurationSeconds: 0, executionDurationSeconds: 1,
    assistantMessages: 1, tools: 0, toolErrors: 0, totalUsage, planningUsage: emptyUsage, executionUsage: totalUsage };
  try {
    await page.goto(`${ui.origin}/__workspace-footer?mode=graph`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.setRunSummary);
    await page.evaluate(metrics => {
      window.audit.startExecution();
      window.audit.finish();
      // The current node is not the source of the conversation-wide total.
      window.audit.setExecutionMetrics({ durationSeconds: 1, assistantMessages: 1, tools: 0, toolErrors: 0,
        usage: { input: 100, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 200, consumedTokens: 200 } });
      window.audit.setRunSummary("running", metrics);
    }, metrics);
    const status = page.locator(".graph-bottom .approval-row > span");
    await status.waitFor();
    assert.doesNotMatch(await status.innerText(), /Tokens used|cached:/);
    await page.evaluate(metrics => window.audit.setRunSummary("completed", metrics), metrics);
    await status.filter({ hasText: /Run completed - Tokens used: 99\.99M\s+cached:90%/ }).waitFor();
    await page.setViewportSize({ width: 600, height: 900 });
    assert.equal(await page.locator(".graph-bottom").evaluate(element => element.scrollWidth > element.clientWidth), false,
      "the completed usage summary must fit or wrap inside the topology footer");
    await page.evaluate(metrics => window.audit.setRunSummary("completed", metrics), { ...metrics, totalUsage: emptyUsage });
    await status.filter({ hasText: /Tokens used: 0k\s+cached:0%/ }).waitFor();
    await page.evaluate(() => window.audit.setRunSummary("completed", null));
    await status.filter({ hasText: /Tokens used: —\s+cached:—/ }).waitFor();
    await page.evaluate(metrics => window.audit.setRunSummary("running", metrics), metrics);
    await status.filter({ hasNotText: "Tokens used" }).waitFor();
    assert.doesNotMatch(await status.innerText(), /cached:/);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const mode of ["serial", "planner", "merger"]) {
  test(`${mode}: session usage and context share three rows without retaining stale counts`, { timeout: 30_000 }, async () => {
    const { context, page, errors } = await newPage(route => route.fulfill({ json: {
      result: route.request().url().endsWith("/get_merger_prompt") ? { prompt: "Merge the completed work." } : {},
    } }));
    try {
      await page.goto(`${ui.origin}/__workspace-footer?mode=${mode}`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !!window.audit?.startExecution);
      if (mode !== "planner") await page.evaluate(() => { window.audit.startExecution(); window.audit.finish(); });
      await page.getByRole("button", { name: mode === "planner" ? "Planning session details" : mode === "serial" ? "Session details" : "Workspace and session details", exact: true }).click();
      const details = page.locator(".workspace-details-body");
      const rowFor = label => details.locator(".session-details-row").filter({ has: page.getByText(new RegExp(`^${label}:`)) });
      const usageRow = rowFor("Uncached Input"), cacheRow = rowFor("Cached Input"), modelRow = rowFor("Context Used");
      const expectUsage = async (input, output, cached, written, hitRate, contextUsed) => {
        for (const [row, texts] of [
          [usageRow, [`Uncached Input: ${input}`, `Output: ${output}`]],
          [cacheRow, [`Cached Input: ${cached}`, `Output: ${written}`, `Hit Rate: ${hitRate}`]],
          [modelRow, [`Context Used: ${contextUsed}`]],
        ]) for (const text of texts) await row.getByText(text, { exact: true }).waitFor();
      };
      const expectUnknown = () => expectUsage("—", "—", "—", "—", "—", "—");
      await expectUnknown();
      const update = (usage, context) => page.evaluate(({ mode, usage, context }) => {
        const metrics = {
          durationSeconds: 1, assistantMessages: 1, tools: 0, toolErrors: 0, usage,
          ...(context ? { contextTokens: context.tokens, contextPeak: context.peak } : {}),
        };
        if (mode === "planner") window.audit.setPlannerRoles({
          // Other planning roles must not leak into the Planner's own counters.
          partition: { ...metrics, model: "partition/model", usage: { ...usage, totalTokens: 999_999 } },
          ...(usage ? { planner: { ...metrics, model: "planner/model" } } : {}),
        });
        else window.audit.setExecutionMetrics(usage || context ? metrics : null);
      }, { mode, usage, context });
      // Legacy Planner summaries without a session id have no model window.
      await update({ totalTokens: 18_000, input: 12_000, output: 1_800, cacheRead: 4_000, cacheWrite: 200, reasoning: 600, consumedTokens: 14_000 }, { tokens: 8_000, peak: 8_000 });
      await expectUsage("12k", "1.8k (0.6k Reasoning)", "4k", "0.2k", "25%", mode === "planner" ? "8k" : "8k / 100k (8%)");
      const heavy = { totalTokens: 1_234_567, input: 1_000_000, output: 200_000, cacheRead: 30_000, cacheWrite: 4_000, reasoning: 567, consumedTokens: 1_204_000 };
      await update(heavy, { tokens: 40_000, peak: 90_000 });
      await expectUsage("1M", "200k (0.57k Reasoning)", "30k", "4k", "3%", mode === "planner" ? "40k" : "40k / 100k (40%)");
      assert.equal(await details.getByText(/Cumulative Tokens|90k/).count(), 0);
      let previousTop = -Infinity;
      for (const [row, labels] of [
        [rowFor("Start Time"), ["Start Time", "Time Took"]],
        [usageRow, ["Uncached Input", "Output"]],
        [cacheRow, ["Cached Input", "Output", "Hit Rate"]],
        [modelRow, ["Model", "Thinking Level", "Context Used"]],
      ]) {
        const fields = await row.locator("p").evaluateAll(elements => elements.map(element => {
          const { top, left, right } = element.getBoundingClientRect();
          return { label: element.textContent.split(":")[0], top, left, right };
        }));
        assert.deepEqual(fields.map(field => field.label), labels);
        assert.ok(fields[0].top > previousTop, "the groups occupy successive rows");
        previousTop = fields[0].top;
        for (let index = 1; index < fields.length; index++) {
          assert.ok(Math.abs(fields[index].top - fields[0].top) <= 1, `${labels.join(", ")} must share a row`);
          assert.ok(fields[index].left > fields[index - 1].right, `${labels[index]} must be to the right of ${labels[index - 1]}`);
        }
      }
      await page.setViewportSize({ width: 600, height: 900 });
      const overflows = await details.evaluate(element => element.scrollWidth > element.clientWidth);
      assert.equal(overflows, false, "narrow session panels wrap fields instead of overflowing horizontally");
      await update({ totalTokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, consumedTokens: 0 });
      await expectUsage("0k", "0k", "0k", "0k", "0%", "—");
      await update(null);
      await expectUnknown();
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("a resumed session keeps earlier attempts in the session token totals", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await newPage(route => route.fulfill({ json: { result: {} } }));
  try {
    await page.goto(`${ui.origin}/__workspace-footer?mode=serial&turn=follow-up`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.startExecution);
    await page.evaluate(() => { window.audit.startExecution(); window.audit.finish(); });
    await page.evaluate(() => {
      const metrics = (usage, contextTokens) => ({ durationSeconds: 1, assistantMessages: 1, tools: 0, toolErrors: 0, usage,
        contextTokens, contextPeak: contextTokens });
      // A follow-up resumes the first attempt's Pi session, so the panel shows
      // the session total rather than only the latest attempt's delta.
      window.audit.setExecutionMetrics(metrics({
        input: 12_000, output: 1_800, cacheRead: 4_000, cacheWrite: 200, reasoning: 600, totalTokens: 18_000, consumedTokens: 14_000,
      }, 18_000), "previous");
      window.audit.setExecutionMetrics(metrics({
        input: 3_000, output: 200, cacheRead: 15_000, cacheWrite: 0, reasoning: 40, totalTokens: 18_200, consumedTokens: 3_200,
      }, 19_000));
    });
    await page.getByRole("button", { name: "Session details", exact: true }).click();
    const details = page.locator(".workspace-details-body");
    for (const text of [
      "Uncached Input: 15k", "Output: 2k (0.64k Reasoning)", "Cached Input: 19k", "Hit Rate: 56%",
      // Context follows the newest turn of the resumed session, not the sum.
      "Context Used: 19k / 100k (19%)",
    ]) await details.getByText(text, { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

const sessionStamp = ms => {
  const date = new Date(ms), pad = part => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};

test("the Planner session keeps its first start and accumulates time took across turns", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await newPage(route => route.fulfill({ json: { result: {} } }));
  try {
    await page.goto(`${ui.origin}/__workspace-footer?mode=planner`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.selectPlannerWorkspace);
    // A follow-up Planner turn resumes the same Pi session.
    await page.evaluate(() => window.audit.selectPlannerWorkspace("/mock/next"));
    const firstStart = new Date(2026, 9, 21, 14, 55, 45).getTime();
    const secondStart = new Date(2026, 9, 21, 15, 5, 0).getTime();
    await page.evaluate(({ firstStart, secondStart }) => {
      const role = (sessionId, sessionStart, durationSeconds) => ({
        model: "planner/model", sessionId, sessionStart: String(sessionStart), durationSeconds,
        assistantMessages: 1, tools: 0, toolErrors: 0,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0 },
      });
      window.audit.setPlannerRoles({ planner: role("planner-session", firstStart, 60) }, 0);
      window.audit.setPlannerRoles({ planner: role("planner-session", secondStart, 30) }, 1);
    }, { firstStart, secondStart });
    await page.getByRole("button", { name: "Planning session details", exact: true }).click();
    const details = page.locator(".workspace-details-body");
    await details.getByText(`Start Time: ${sessionStamp(firstStart)}`, { exact: true }).waitFor();
    await details.getByText("Time Took: 1m 30s", { exact: true }).waitFor();
    // An edited Planner conversation forks the Pi session: the new branch does
    // not inherit the abandoned branch's clock.
    await page.evaluate(({ secondStart }) => {
      const role = (sessionId, sessionStart, durationSeconds) => ({
        model: "planner/model", sessionId, sessionStart: String(sessionStart), durationSeconds,
        assistantMessages: 1, tools: 0, toolErrors: 0,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0 },
      });
      window.audit.setPlannerRoles({ planner: role("old-session", secondStart + 60_000, 5) }, 0);
      window.audit.setPlannerRoles({ planner: role("planner-session", secondStart, 30) }, 1);
    }, { secondStart });
    await details.getByText(`Start Time: ${sessionStamp(secondStart)}`, { exact: true }).waitFor();
    await details.getByText("Time Took: 30s", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Planner usage without a session ID is not merged into a tracked session", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await newPage(route => route.fulfill({ json: { result: {} } }));
  try {
    await page.goto(`${ui.origin}/__workspace-footer?mode=planner`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.selectPlannerWorkspace);
    // Only the second turn has a proven owner in the tracked session.
    await page.evaluate(() => window.audit.selectPlannerWorkspace("/mock/next"));
    await page.evaluate(() => {
      const usage = input => ({ input, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
        totalTokens: input, consumedTokens: input });
      const role = (sessionId, input) => ({
        model: "planner/model", sessionId, durationSeconds: 1, assistantMessages: 1, tools: 0, toolErrors: 0,
        usage: usage(input),
      });
      window.audit.setPlannerRoles({ planner: role(undefined, 5_000) }, 0);
      window.audit.setPlannerRoles({ planner: role("planner-session", 3_000) }, 1);
    });
    await page.getByRole("button", { name: "Planning session details", exact: true }).click();
    const details = page.locator(".workspace-details-body");
    await details.getByText("Uncached Input: 3k", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("an older attempt shows usage only through that attempt", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await newPage(route => route.fulfill({ json: {
    result: route.request().url().endsWith("/get_merger_prompt") ? { prompt: "Merge the completed work." } : {},
  } }));
  try {
    await page.goto(`${ui.origin}/__workspace-footer?mode=merger&turn=follow-up`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.selectMerger);
    await page.evaluate(() => { window.audit.startExecution(); window.audit.finish(); });
    await page.evaluate(() => {
      const usage = (input, output) => ({ input, output, cacheRead: 0, cacheWrite: 0, reasoning: 0,
        totalTokens: input + output, consumedTokens: input + output });
      const metrics = value => ({ durationSeconds: 1, assistantMessages: 1, tools: 0, toolErrors: 0, usage: value });
      // The follow-up resumes the first Merger's session.
      window.audit.setExecutionTiming("previous", 1_000, 2_000);
      window.audit.setExecutionTiming("current", 10_000, 11_000);
      window.audit.setExecutionMetrics(metrics(usage(1_000, 100)), "previous");
      window.audit.setExecutionMetrics(metrics(usage(2_000, 200)), "current");
    });
    await page.getByRole("button", { name: "Workspace and session details", exact: true }).click();
    const details = page.locator(".workspace-details-body");
    // The newest attempt keeps the whole resumed session's usage.
    await details.getByText("Uncached Input: 3k", { exact: true }).waitFor();
    // Selecting the first attempt must not inherit the later attempt's usage.
    await page.evaluate(() => window.audit.selectMerger("previous"));
    await details.getByText("Uncached Input: 1k", { exact: true }).waitFor();
    assert.equal(await details.getByText("Uncached Input: 3k", { exact: true }).count(), 0);
    // When the usage prefix is unknowable, omit both usage rows.
    await page.evaluate(() => window.audit.setExecutionMetrics(null, "previous"));
    await details.getByText(/^Uncached Input:/).waitFor({ state: "detached" });
    assert.equal(await details.getByText(/^Cached Input:/).count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a resumed node session keeps its first start and accumulates time took", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await newPage(route => route.fulfill({ json: { result: {} } }));
  try {
    await page.goto(`${ui.origin}/__workspace-footer?mode=serial&turn=follow-up`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.audit?.startExecution);
    await page.evaluate(() => window.audit.startExecution());
    const firstStart = new Date(2026, 9, 21, 14, 55, 45).getTime();
    const secondStart = new Date(2026, 9, 21, 15, 5, 0).getTime();
    await page.evaluate(({ firstStart, secondStart }) => {
      const metrics = durationSeconds => ({ durationSeconds, assistantMessages: 1, tools: 0, toolErrors: 0,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0 } });
      window.audit.setExecutionTiming("previous", firstStart, firstStart + 60_000);
      window.audit.setExecutionTiming("current", secondStart, secondStart + 30_000);
      window.audit.setExecutionMetrics(metrics(60), "previous");
      window.audit.setExecutionMetrics(metrics(30), "current");
    }, { firstStart, secondStart });
    await page.getByRole("button", { name: "Session details", exact: true }).click();
    const details = page.locator(".workspace-details-body");
    await details.getByText(`Start Time: ${sessionStamp(firstStart)}`, { exact: true }).waitFor();
    await details.getByText("Time Took: 1m 30s", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("opening workspace details while streaming output stays pinned without vertical jitter", async () => {
  let output = Array.from({ length: 18 }, (_, i) => assistant(`Initial line ${i + 1}\n\nParagraph text for line ${i + 1}.`)).join("")
    + line({ type: "message_start", message: { role: "assistant", content: [] } });
  let streamCount = 0;
  const { context, page, errors } = await newPage(route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON?.() ?? {};
    if (command === "get_execution_output") {
      const bytes = Buffer.from(output);
      const start = Math.min(bytes.length, body.offset ?? 0);
      return route.fulfill({ json: { result: {
        runId: body.runId, executionId: body.executionId,
        content: bytes.subarray(start).toString(),
        startOffset: start, nextOffset: bytes.length, totalBytes: bytes.length,
        complete: true, status: "running",
      } } });
    }
    return route.fulfill({ json: { result: command === "list_files" ? { files: [] } : { skills: [] } } });
  });
  let interval;
  try {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto(`${ui.origin}/__workspace-footer?mode=graph&turn=follow-up`, { waitUntil: "domcontentloaded" });
    const trigger = page.getByRole("button", { name: "Workspace and session details", exact: true });
    await trigger.waitFor();
    await page.waitForTimeout(250);
    await page.evaluate(() => { window.audit.send(); window.audit.startExecution(100); });
    await page.waitForTimeout(250);
    interval = setInterval(() => {
      streamCount += 1;
      output += line({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `Streamed line ${streamCount}.\n` } });
    }, 30);
    await page.waitForTimeout(100);
    await page.evaluate(() => {
      window.__jitterSamples = [];
      const start = performance.now();
      const scroll = document.querySelector(".initial-query-scroll");
      const stream = document.querySelector(".chat-messages-stream");
      const sample = () => {
        const anchor = document.querySelector(".workspace-details");
        const streamBox = stream?.getBoundingClientRect();
        window.__jitterSamples.push({
          t: Math.round(performance.now() - start),
          scrollTop: scroll.scrollTop,
          distBottom: Math.round((scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight) * 10) / 10,
          anchorTop: anchor ? anchor.getBoundingClientRect().top : null,
          streamLeft: streamBox ? Math.round(streamBox.left * 10) / 10 : null,
          streamWidth: streamBox ? Math.round(streamBox.width * 10) / 10 : null,
          overflowY: getComputedStyle(scroll).overflowY,
        });
        if (performance.now() - start < 700) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await trigger.click();
    await page.waitForTimeout(750);
    clearInterval(interval);
    interval = undefined;
    const samples = await page.evaluate(() => window.__jitterSamples);
    assert.ok(streamCount >= 10, `expected concurrent streaming chunks, got ${streamCount}`);
    assert.ok(samples.length >= 10, `expected painted frame samples, got ${samples.length}`);
    assert.equal(samples[0].overflowY, "scroll", "conversation scroller reserves scrollbar gutter persistently");
    let reversals = 0;
    let prevDir = 0;
    let maxDistBottom = 0;
    for (let i = 1; i < samples.length; i += 1) {
      assert.equal(samples[i].streamLeft, samples[0].streamLeft, "conversation column must not shift horizontally");
      assert.equal(samples[i].streamWidth, samples[0].streamWidth, "conversation column width must not change");
      if (samples[i].distBottom > maxDistBottom) maxDistBottom = samples[i].distBottom;
      const delta = samples[i].anchorTop - samples[i - 1].anchorTop;
      const dir = Math.abs(delta) >= 1 ? Math.sign(delta) : 0;
      if (dir !== 0 && prevDir !== 0 && dir !== prevDir) reversals += 1;
      if (dir !== 0) prevDir = dir;
    }
    assert.equal(reversals, 0, `footer direction reversed while opening during stream: ${JSON.stringify(samples)}`);
    assert.ok(maxDistBottom <= 1, `bottom-pinned scroll drifted (${maxDistBottom}px) while opening during stream`);
    assert.equal(await trigger.getAttribute("aria-expanded"), "true");
    assert.deepEqual(errors, []);
  } finally {
    if (interval) clearInterval(interval);
    await context.close();
  }
});

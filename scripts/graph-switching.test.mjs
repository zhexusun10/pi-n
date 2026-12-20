import assert from "node:assert/strict";
import zlib from "node:zlib";
import { fixtureSummaries, fixtureFileChanges } from "./fixtures/current-api.mjs";
import { connectOrLaunchBrowser } from "./fixtures/ui-browser.mjs";
import test, { before, after } from "node:test";
import { createServer } from "vite";

let server;
let browser;

before(async () => {
  server = await createServer({ cacheDir: "node_modules/.vite-graph-switching", server: { host: "127.0.0.1", port: 0, strictPort: false, open: false, hmr: false, watch: null } });
  await server.listen();
  browser = await connectOrLaunchBrowser();
});

after(async () => {
  await browser?.close();
  server?.httpServer?.closeAllConnections?.();
  await server?.close();
});

async function waitForComposerSettled(page, selector) {
  await page.locator(selector).evaluate(box => new Promise((resolve, reject) => {
    let previous = box.getBoundingClientRect();
    let stable = 0;
    const started = performance.now();
    const sample = () => {
      const rect = box.getBoundingClientRect();
      const movement = Math.abs(rect.x - previous.x) + Math.abs(rect.bottom - previous.bottom);
      stable = movement < 0.1 ? stable + 1 : 0;
      previous = rect;
      if (stable >= 4) return resolve();
      if (performance.now() - started > 5000) return reject(new Error("Composer did not settle"));
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }));
}

// Include ancestors: an input with opacity:1 still disappears under a fading view.
async function assertOpaqueComposerNavigation(page, navigate) {
  await page.evaluate(() => {
    window.navigationComposerFrames = [];
    window.sampleNavigationComposer = true;
    const sample = () => {
      const homeActive = document.querySelector(".app-shell").classList.contains("landing-active");
      const view = document.querySelector(homeActive ? ".landing-screen" : ".workspace-view-wrapper");
      const box = view?.querySelector(".prompt-box-container");
      let opacity = box ? 1 : 0;
      for (let element = box; element; element = element.parentElement) {
        const style = getComputedStyle(element);
        opacity *= Number(style.opacity);
        if (style.visibility === "hidden" || style.display === "none") opacity = 0;
      }
      const send = box?.querySelector(".prompt-box-send-btn");
      const rect = send?.getBoundingClientRect();
      const painted = rect && document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      const attach = box?.querySelector(".prompt-box-left-actions .prompt-box-icon-btn");
      const attachRect = attach?.getBoundingClientRect();
      const attachPainted = attachRect && document.elementFromPoint(attachRect.x + attachRect.width / 2, attachRect.y + attachRect.height / 2);
      const boxRect = box?.getBoundingClientRect();
      const visibleButtons = [...document.querySelectorAll(".prompt-box-send-btn")].filter(button =>
        button.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })).length;
      window.navigationComposerFrames.push({ homeActive, opacity, visibleButtons,
        inert: !!box?.closest("[inert]"),
        sendPainted: !!painted && send.contains(painted), paintedClass: painted?.getAttribute("class"),
        sendTop: rect?.top, sendBottom: rect?.bottom, viewportHeight: innerHeight,
        attachPainted: !!attachPainted && attach.contains(attachPainted),
        boxTop: boxRect?.top, boxBottom: boxRect?.bottom,
        controlsVisible: [send, attach].every(control => control?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })),
        controlsInViewport: [rect, attachRect].every(bounds => bounds && bounds.top >= 0 &&
          bounds.bottom <= innerHeight && bounds.left >= 0 && bounds.right <= innerWidth) });
      if (window.sampleNavigationComposer) requestAnimationFrame(sample);
    };
    sample();
  });
  try {
    await navigate();
    await page.waitForTimeout(400);
  } finally {
    await page.evaluate(() => { window.sampleNavigationComposer = false; });
  }
  const frames = await page.evaluate(() => window.navigationComposerFrames);
  assert.ok(frames.length > 0);
  assert.equal(frames.at(-1).inert, false, "settled navigation restores composer interactivity");
  for (const frame of frames) {
    // A retained view is deliberately inert until its replacement snapshot is
    // validated. It is still painted, but browser hit-testing skips its controls.
    assert.ok(frame.opacity > 0.99 && frame.visibleButtons === 1 && frame.controlsVisible && frame.controlsInViewport &&
      (frame.inert || (frame.sendPainted && frame.attachPainted)),
      `navigation keeps the input and both controls visible, even when draft heights differ: ${JSON.stringify(frame)}`);
    assert.ok(Math.abs(frame.boxBottom - frames[0].boxBottom) < 1 &&
      Math.abs(frame.sendBottom - frames[0].sendBottom) < 1,
      `different-height drafts keep the composer and controls bottom-anchored: ${JSON.stringify(frame)}`);
  }
}

for (const reducedMotion of ["no-preference"]) {
  test(`conversation switching opens the final layout and centered graph (${reducedMotion})`, { timeout: 60_000 }, async () => {
    const repository = "/mock/project";
    const config = { repository, model: "test/model", maxParallel: 2, maxFeedback: 3, autoApprove: false };
    const makeSnapshot = (runId, names) => ({
      runId, config, planType: "graph", phase: "completed", approved: true, paused: false,
      planningId: `plan-${runId}`,
      originalGoal: `Goal ${runId}`, graph: { nodes: names.map(name => ({ id: name, task: `Task ${name}` })),
        edges: names.slice(1).map((name, index) => ({ from: names[index], to: name, feedback: false })) },
      nodes: Object.fromEntries(names.map(name => [name, { status: "completed" }])),
      plan: null, executions: [], events: [], base: "", feedbackCounts: {},
    });
    const snapshots = {
      a: makeSnapshot("a", ["shared", "alpha"]), b: makeSnapshot("b", ["shared", "beta", "gamma"]),
      c: makeSnapshot("c", []), d: { ...makeSnapshot("d", ["task"]), planType: "serial", planningId: undefined,
        config: { ...config, model: "openai/model" },
        executions: [{ id: "exec-d", node: "task", status: "completed", output: "", revision: 1, attempt: 1,
          startedAt: 1, completedAt: 2, sessionId: "session-d", worktree: repository, before: "", after: "" }] },
    };
    const hasGraph = id => snapshots[id].planType === "graph" && snapshots[id].graph.nodes.length > 0;
    const transcript = id => {
      const text = `TRANSCRIPT_${id}: ` + "Conversation text should wrap at its final width. 中文内容也不应在显示后重新换行。 ".repeat(16);
      return JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n";
    };
    const empty = { ...makeSnapshot("", []), planningId: undefined, config: null, phase: "draft", approved: false };
    const repositoryInfo = { path: repository, name: "Project", branch: "main", head: "", clean: true };
    const errors = [];
    let rejectNodeMessage = false;
    let context;
    try {
      context = await browser.newContext({ viewport: { width: 1280, height: 768 }, reducedMotion });
      await context.addInitScript(({ repository }) => {
        localStorage.setItem("pi_n_language_v1", "en");
        localStorage.setItem("pi_n_execution_overview_v1", "1");
        localStorage.setItem("pi_n_workbench_split_ratio", "0.55");
        localStorage.setItem("pi_n_projects", JSON.stringify([{ id: repository, path: repository, name: "Project", lastOpened: 1 }]));
      }, { repository });
      await context.route("**/api/*", async route => {
        const command = new URL(route.request().url()).pathname.slice(5);
        const body = route.request().postDataJSON();
        let result;
        switch (command) {
          case "bootstrap": case "save_config": result = { config, snapshot: empty, runs: Object.keys(snapshots), conversations: fixtureSummaries(Object.values(snapshots)), repositoryInfo, dataPath: "/mock/.pi-n" }; break;
          case "get_file_changes": result = fixtureFileChanges(body); break;
          case "load_run": case "history": result = snapshots[body.runId] || empty; break;
          // Paint the previous view while metadata is in flight, as on a cold history read.
          case "snapshot": await new Promise(resolve => setTimeout(resolve, 80)); result = snapshots[body.runId] || empty; break;
          case "snapshot_if_changed": result = { version: "1", snapshot: snapshots[body.runId] || null }; break;
          case "get_planning_output": {
            // The overview must remain hidden through a slow cold-history read.
            await new Promise(resolve => setTimeout(resolve, 450));
            const id = body.planningId.slice(5);
            const content = transcript(id);
            result = { planningId: body.planningId, role: "planner", content, startOffset: 0,
              nextOffset: Buffer.byteLength(content), totalBytes: Buffer.byteLength(content), complete: true, running: false }; break;
          }
          case "get_execution_output": {
            const content = transcript(body.runId);
            result = { runId: body.runId, executionId: body.executionId, content, startOffset: 0,
              nextOffset: Buffer.byteLength(content), totalBytes: Buffer.byteLength(content), complete: true, status: "completed" }; break;
          }
          case "control":
            assert.equal(body.action, "intervene");
            if (rejectNodeMessage) {
              await route.fulfill({ status: 500, json: { error: "Mock rejected draft" } });
              return;
            }
            result = snapshots[body.runId]; break;
          case "repository_status": result = { repository, valid: true, error: null }; break;
          case "detect_repository": result = repositoryInfo; break;
          case "list_plannings": result = []; break;
          case "list_files": result = { files: [] }; break;
          case "list_skills": result = { skills: [] }; break;
          case "provider_auth": result = { providers: [], models: [], warning: null }; break;
          case "pi_extensions":
            assert.equal(body.operation, "fast_status");
            // Fast availability arrives after the model picker has begun moving.
            await new Promise(resolve => setTimeout(resolve, 40));
            result = { mode: "fast" }; break;
          default: errors.push(`Unexpected API: ${command}`); result = null;
        }
        try { await route.fulfill({ json: { result } }); } catch { /* Superseded navigation can abort a request. */ }
      });
      snapshots.d.executions[0].outputBytes = Buffer.byteLength(transcript("d"));
      const page = await context.newPage();
      page.on("pageerror", error => errors.push(String(error)));
      await page.goto(`http://127.0.0.1:${server.httpServer.address().port}`, { waitUntil: "networkidle" });
      const assertGraphVisible = async id => {
        const expected = Object.keys(snapshots[id].nodes).sort();
        await page.waitForFunction(expected => {
          const nodes = [...document.querySelectorAll(".graph-canvas .react-flow__node")];
          const names = nodes.map(node => node.dataset.id).sort();
          return JSON.stringify(names) === JSON.stringify(expected) && nodes.every(node => {
            const rect = node.getBoundingClientRect();
            const canvas = node.closest(".graph-canvas").getBoundingClientRect();
            return node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
              rect.right > canvas.left && rect.left < canvas.right && rect.bottom > canvas.top && rect.top < canvas.bottom;
          });
        }, expected);
        assert.deepEqual(await page.locator(".graph-canvas .react-flow__node").evaluateAll(nodes => nodes.map(node => node.dataset.id).sort()), expected);
      };
      const assertGraphCollapsible = async id => {
        const pane = page.locator(".conversation-pane");
        const draft = await page.locator(".pane-bottom-chat textarea").inputValue();
        const originalWidth = (await pane.boundingBox()).width;
        const storedRatio = await page.evaluate(() => localStorage.getItem("pi_n_workbench_split_ratio"));
        assert.equal(await page.getByRole("button", { name: "Collapse execution graph", exact: true }).count(), 0,
          "the graph toolbar no longer has a collapse button");
        const splitter = page.getByRole("separator", { name: "Resize execution graph", exact: true });
        const handle = await splitter.boundingBox(), bounds = await page.locator(".workbench").boundingBox();
        const boundary = Math.max(0.5, Math.min(0.85, (bounds.width - 320) / bounds.width)) * bounds.width;
        const dragY = handle.y + handle.height / 2;
        await page.mouse.move(handle.x + handle.width / 2, dragY);
        await page.mouse.down();
        await page.mouse.move(bounds.x + boundary, dragY, { steps: 6 });
        assert.equal(await page.locator(".workbench.graph-collapsed").count(), 0,
          "reaching minimum graph width does not accidentally collapse it");
        await page.mouse.move(bounds.x + boundary + 16, dragY, { steps: 3 });
        assert.equal(await page.locator(".workbench.graph-collapsed").count(), 0,
          "small overshoots leave room to stop or reverse the drag");
        // Let the viewport settle at the actual dragged width before sampling
        // the transition; restoring the saved ratio must not jump back to it.
        await page.waitForTimeout(150);
        const beforeCollapse = await page.evaluate(() => ({
          conversation: document.querySelector(".conversation-pane").getBoundingClientRect().width,
          graph: document.querySelector(".graph-pane").getBoundingClientRect().width,
          canvas: document.querySelector(".graph-canvas").clientWidth,
          transform: getComputedStyle(document.querySelector(".react-flow__viewport")).transform,
        }));
        await page.evaluate(() => {
          window.collapseFrames = [];
          window.sampleCollapse = true;
          const sample = () => {
            const workbench = document.querySelector(".workbench");
            if (workbench.classList.contains("graph-collapsed")) {
              const graph = workbench.querySelector(".graph-pane");
              const flow = graph?.querySelector(".react-flow");
              window.collapseFrames.push({
                width: workbench.querySelector(".conversation-pane").getBoundingClientRect().width,
                fullWidth: workbench.clientWidth,
                opacity: graph ? Number(getComputedStyle(graph).opacity) : 0,
                graphWidth: graph?.getBoundingClientRect().width,
                canvasWidth: graph?.querySelector(".graph-canvas")?.clientWidth,
                viewport: flow && getComputedStyle(flow.querySelector(".react-flow__viewport")).transform,
                canvasPainted: flow && Number(getComputedStyle(flow).opacity) > 0.99,
              });
            }
            if (window.sampleCollapse) requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
        });
        await page.mouse.move(bounds.x + boundary + 64, dragY, { steps: 4 });
        await page.mouse.up();
        await page.getByRole("button", { name: "Expand execution graph", exact: true }).waitFor();
        assert.equal(await page.locator(".workbench.resizing").count(), 0,
          "automatic collapse ends the active drag and releases its listeners");
        await page.locator(".graph-pane").waitFor({ state: "detached" });
        assert.equal(await page.locator(".graph-pane, .workbench-resizer").count(), 0,
          "collapse removes both the graph and its minimum-width splitter");
        await page.waitForFunction(() => {
          const workbench = document.querySelector(".workbench");
          const pane = workbench.querySelector(".conversation-pane");
          return Math.abs(pane.clientWidth - workbench.clientWidth) <= 1;
        });
        const frames = await page.evaluate(() => { window.sampleCollapse = false; return window.collapseFrames; });
        if (reducedMotion === "no-preference") {
          assert.ok(frames.some(frame => frame.width > originalWidth + 2 && frame.width < frame.fullWidth - 2),
            "conversation expands through intermediate widths rather than jumping to full width");
          assert.ok(frames.some(frame => frame.opacity > 0.05 && frame.opacity < 0.95 && frame.canvasPainted),
            "the graph canvas stays painted while its panel fades out");
          assert.ok(frames.every(frame => frame.width >= beforeCollapse.conversation - 2),
            `the divider never jumps back to the saved split before collapsing: ${JSON.stringify({ beforeCollapse, frames })}`);
          const painted = frames.filter(frame => frame.opacity > 0.05 && frame.canvasPainted);
          assert.ok(painted.every(frame => Math.abs(frame.graphWidth - beforeCollapse.graph) < 1 &&
            frame.canvasWidth === beforeCollapse.canvas && frame.viewport === beforeCollapse.transform),
            `the exiting graph is clipped at its original size instead of repeatedly reflowing and refitting: ${JSON.stringify({ beforeCollapse, painted })}`);
        }
        assert.equal(await page.locator(".pane-bottom-chat textarea").inputValue(), draft,
          "collapsing preserves the current conversation draft");
        assert.equal(await page.getByRole("button", { name: "Expand execution graph", exact: true }).evaluate(button =>
          button === document.activeElement), true, "keyboard focus moves to the expand control");
        await page.evaluate(() => {
          window.openFrames = [];
          window.sampleOpen = true;
          const sample = () => {
            const workbench = document.querySelector(".workbench");
            const graph = workbench.querySelector(".graph-pane");
            const flow = graph?.querySelector(".react-flow");
            if (graph) window.openFrames.push({
              conversation: workbench.querySelector(".conversation-pane").getBoundingClientRect().width,
              graph: graph.getBoundingClientRect().width,
              canvas: graph.querySelector(".graph-canvas").clientWidth,
              ready: Number(getComputedStyle(flow).opacity) > 0.99,
              viewport: getComputedStyle(flow.querySelector(".react-flow__viewport")).transform,
              progress: graph.querySelector(".progress-track > div").getBoundingClientRect().width /
                graph.querySelector(".progress-track").getBoundingClientRect().width,
            });
            if (window.sampleOpen) requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
        });
        await page.keyboard.press("Enter");
        await assertGraphVisible(id);
        await page.waitForFunction(width => Math.abs(document.querySelector(".conversation-pane").getBoundingClientRect().width - width) < 1, originalWidth);
        await page.waitForTimeout(100);
        const openFrames = await page.evaluate(() => { window.sampleOpen = false; return window.openFrames; });
        assert.ok(openFrames.length > 0 && openFrames.every(frame => Math.abs(frame.progress - 1) < 0.005),
          "reopening a completed graph shows its full progress from the first frame");
        if (reducedMotion === "reduce") {
          const durations = await pane.evaluate(element => getComputedStyle(element).transitionDuration.split(",").map(parseFloat));
          assert.ok(durations.every(duration => duration === 0), "reduced motion also disables the reopening width transition");
        }
        if (reducedMotion === "no-preference") {
          const final = openFrames.at(-1);
          assert.ok(openFrames.some(frame => frame.conversation > originalWidth + 2 && frame.conversation < bounds.width - 2),
            "opening the graph also moves through intermediate split widths");
          assert.ok(openFrames.every(frame => Math.abs(frame.graph - final.graph) < 1 && frame.canvas === final.canvas),
            `the opening graph is measured at its final width from its first frame: ${JSON.stringify(openFrames)}`);
          const ready = openFrames.filter(frame => frame.ready);
          assert.ok(ready.length > 1 && ready.every(frame => frame.viewport === ready.at(-1).viewport),
            `the opening animation does not continuously zoom or recenter the graph: ${JSON.stringify(ready)}`);
        }
        assert.equal(await page.evaluate(() => localStorage.getItem("pi_n_workbench_split_ratio")), storedRatio,
          "reopening preserves the saved split ratio");
        assert.equal(await page.locator(".pane-bottom-chat textarea").inputValue(), draft);
        assert.equal(await splitter.evaluate(element => element === document.activeElement), true,
          "keyboard focus returns to the resizable separator");
        // The separator retains keyboard access without a toolbar collapse icon.
        // Reopen before the exit ends: reverse the same canvas, without a blank
        // pause or allowing the exiting graph to retain interactive controls.
        if (reducedMotion === "no-preference") await page.locator(".react-flow__controls-zoomin").click();
        await page.evaluate(() => {
          window.canvasBeforeReversal = document.querySelector(".react-flow");
          window.viewportBeforeReversal = getComputedStyle(document.querySelector(".react-flow__viewport")).transform;
        });
        await splitter.press("Enter");
        if (reducedMotion === "no-preference") {
          assert.equal(await page.locator(".graph-pane-presence").getAttribute("inert"), "");
          assert.equal(await page.locator(".graph-pane-presence").getAttribute("aria-hidden"), "true");
        }
        await page.keyboard.press("Enter");
        await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Resize execution graph");
        await assertGraphVisible(id);
        assert.equal(await page.locator(".graph-pane").count(), 1,
          "interrupting an exit leaves exactly one visible graph");
        if (reducedMotion === "no-preference") {
          assert.equal(await page.evaluate(() => window.canvasBeforeReversal === document.querySelector(".react-flow")), true,
            "reversing an unfinished exit keeps the existing canvas and viewport");
          assert.equal(await page.locator(".graph-pane-presence").getAttribute("inert"), null,
            "the reopened graph becomes interactive again");
        }
        await page.waitForFunction(width => Math.abs(document.querySelector(".conversation-pane").getBoundingClientRect().width - width) < 1, originalWidth);
        if (reducedMotion === "no-preference") {
          await page.waitForTimeout(150);
          assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".react-flow__viewport")).transform),
            await page.evaluate(() => window.viewportBeforeReversal), "a reversed exit keeps the user's zoom and pan");
        }

        // The same reversal must work after an overshoot drag, when the canvas
        // started exiting at the minimum width rather than the saved split.
        await page.evaluate(() => { window.canvasBeforeDragReversal = document.querySelector(".react-flow"); });
        const nextHandle = await splitter.boundingBox();
        await page.mouse.move(nextHandle.x + nextHandle.width / 2, dragY);
        await page.mouse.down();
        await page.mouse.move(bounds.x + boundary + 64, dragY, { steps: 8 });
        await page.mouse.up();
        await page.getByRole("button", { name: "Expand execution graph", exact: true }).waitFor();
        await page.keyboard.press("Enter");
        await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Resize execution graph");
        await assertGraphVisible(id);
        if (reducedMotion === "no-preference") {
          assert.equal(await page.evaluate(() => window.canvasBeforeDragReversal === document.querySelector(".react-flow")), true,
            "reversing a drag collapse does not unmount the graph");
        }
        await page.waitForFunction(width => Math.abs(document.querySelector(".conversation-pane").getBoundingClientRect().width - width) < 1, originalWidth);
        assert.equal(await page.evaluate(() => localStorage.getItem("pi_n_workbench_split_ratio")), storedRatio);
        assert.equal(await page.locator(".pane-bottom-chat textarea").inputValue(), draft);
      };
      const switchAndMeasure = async id => {
        await page.waitForFunction(() => !document.querySelector(".pane-bottom-chat .prompt-box-container")?.hasAttribute("data-resizing"));
        const sourceComposer = await page.evaluate(() => {
          const workbench = document.querySelector(".workbench");
          const box = workbench?.querySelector(".prompt-box-container");
          if (!box) return null;
          const rect = box.getBoundingClientRect();
          return { x: rect.x, y: rect.y, graph: !!workbench.querySelector(".graph-pane") };
        });
        // Sample painted target content from the first frame, not after Playwright
        // has waited for the layout/animation to become stable.
        await page.evaluate(({ id, expectedNames }) => {
          window.switchFrames = [];
          window.surfaceFrames = [];
          window.sidebarCardFrames = [];
          window.summaryFrames = [];
          window.progressFrames = [];
          window.composerFrames = [];
          window.workbenchChanges = 0;
          window.switchSamplingCompleted = false;
          let previousWorkbench = document.querySelector(".workbench");
          const sourceWorkbench = previousWorkbench;
          const started = performance.now();
          let enteredAt = null;
          const opacity = element => {
            let value = element ? 1 : 0;
            for (; element; element = element.parentElement) value *= Number(getComputedStyle(element).opacity);
            return value;
          };
          const sample = () => {
            const card = document.querySelector(`[data-run-id="${id}"]`);
            if (card) window.sidebarCardFrames.push(opacity(card));
            const workbench = document.querySelector(".workbench");
            if (workbench !== previousWorkbench) {
              if (workbench) {
                window.workbenchChanges++;
                if (enteredAt === null) enteredAt = performance.now();
              }
              previousWorkbench = workbench;
            }
            if (workbench && workbench !== sourceWorkbench) {
              const pane = workbench.querySelector(".conversation-pane");
              const surfaces = [pane, ...workbench.querySelectorAll(".graph-toolbar, .graph-bottom")];
              const footerNodes = [...workbench.querySelectorAll(".graph-bottom .progress-label > span, .graph-bottom .approval-row > span, .graph-bottom .approval-row > div")];
              window.surfaceFrames.push({
                surfaces: surfaces.map(element => ({ opacity: opacity(element), background: getComputedStyle(element).backgroundColor })),
                footerNodes: footerNodes.map(element => ({ opacity: opacity(element), transform: getComputedStyle(element).transform })),
                content: opacity(workbench.querySelector(".initial-query-scroll")),
                graph: opacity(workbench.querySelector(".graph-pane")),
                flow: opacity(workbench.querySelector(".react-flow")),
              });
            }
            const progress = workbench !== sourceWorkbench && workbench?.querySelector(".progress-track");
            if (progress) window.progressFrames.push(progress.firstElementChild.getBoundingClientRect().width /
              progress.getBoundingClientRect().width);
            const composer = workbench !== sourceWorkbench && workbench?.querySelector(".prompt-box-container");
            if (composer) {
              const rect = composer.getBoundingClientRect();
              const arrow = composer.querySelector(".prompt-box-send-btn > span");
              const transform = arrow ? new DOMMatrixReadOnly(getComputedStyle(arrow).transform) : null;
              const angle = transform ? Math.atan2(transform.b, transform.a) * 180 / Math.PI : 0;
              const expectedAngle = composer.querySelector("textarea").value.trim() ? -90 : 0;
              const send = composer.querySelector(".prompt-box-send-btn");
              const sendRect = send.getBoundingClientRect();
              const attach = composer.querySelector(".prompt-box-left-actions .prompt-box-icon-btn");
              const attachRect = attach.getBoundingClientRect();
              const attachIcon = attach.querySelector("svg").getBoundingClientRect();
              const sendIcon = send.querySelector("svg").getBoundingClientRect();
              const painted = document.elementFromPoint(sendRect.x + sendRect.width / 2, sendRect.y + sendRect.height / 2);
              window.composerFrames.push({ x: rect.x, y: rect.y,
                controlInsets: [attachRect.left - rect.left, rect.bottom - attachRect.bottom,
                  rect.right - sendRect.right, rect.bottom - sendRect.bottom],
                controlSizes: [attachRect.width, attachRect.height, sendRect.width, sendRect.height],
                iconInsets: [attachIcon.left - attachRect.left, attachIcon.top - attachRect.top,
                  sendIcon.left - sendRect.left, sendIcon.top - sendRect.top],
                iconSizes: [attachIcon.width, attachIcon.height, sendIcon.width, sendIcon.height],
                sendPainted: !!painted && send.contains(painted), paintedTag: painted?.getAttribute("class"),
                arrowPresent: !!arrow, attachOpacity: Number(getComputedStyle(attach).opacity),
                opacity: Number(getComputedStyle(composer).opacity), arrowError: Math.abs(angle - expectedAngle),
                visible: composer.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) });
            }
            const output = [...document.querySelectorAll(".planning-activity-output, [data-execution-id]")].find(el => el.textContent.includes(`TRANSCRIPT_${id}:`));
            const stream = output?.closest(".chat-messages-stream");
            const scroll = document.querySelector(".initial-query-scroll");
            const summary = document.querySelector(".plan-summary-card");
            const summaryNames = [...(summary?.querySelectorAll(".chip-name") ?? [])].map(el => el.textContent).sort();
            if (summary && JSON.stringify(summaryNames) === JSON.stringify(expectedNames) && +getComputedStyle(scroll).opacity > 0) {
              const rect = summary.getBoundingClientRect();
              window.summaryFrames.push({ width: rect.width, height: rect.height, top: rect.top, historyReady: !!stream && +getComputedStyle(stream).opacity > 0 });
            }
            if (stream && +getComputedStyle(stream).opacity > 0 && +getComputedStyle(scroll).opacity > 0) {
              const pane = stream.closest(".conversation-pane");
              const content = output.getBoundingClientRect();
              const frame = { width: pane.getBoundingClientRect().width, textWidth: content.width, textHeight: content.height,
                graphPanes: document.querySelectorAll(".graph-pane").length };
              const flow = document.querySelector(".graph-canvas .react-flow");
              const graphPane = flow?.closest(".graph-pane");
              const nodes = [...document.querySelectorAll(".graph-canvas .react-flow__node")];
              if (flow && +getComputedStyle(flow).opacity > 0 && +getComputedStyle(graphPane).opacity > 0 && nodes.length) {
                const canvas = flow.getBoundingClientRect(), rects = nodes.map(node => node.getBoundingClientRect());
                frame.centerX = (Math.min(...rects.map(r => r.left)) + Math.max(...rects.map(r => r.right))) / 2 - (canvas.left + canvas.right) / 2;
                frame.centerY = (Math.min(...rects.map(r => r.top)) + Math.max(...rects.map(r => r.bottom))) / 2 - (canvas.top + canvas.bottom) / 2;
              }
              window.switchFrames.push(frame);
            }
            // A cold, on-demand workbench can still be loading while the
            // landing composer stays visible. Measure 900ms after its first
            // paint, while retaining a bound if the module never arrives.
            const now = performance.now();
            if (enteredAt === null ? now - started < 10_000 : now - enteredAt < 900) requestAnimationFrame(sample);
            else window.switchSamplingCompleted = true;
          };
          requestAnimationFrame(sample);
          document.querySelector(`[data-run-id="${id}"]`).click();
        }, { id, expectedNames: Object.keys(snapshots[id].nodes).sort() });
        await page.waitForFunction(() => window.switchSamplingCompleted);
        const { frames, surfaces, sidebarCards, summaries, changes, composers, progress } = await page.evaluate(() => ({
          frames: window.switchFrames, surfaces: window.surfaceFrames,
          sidebarCards: window.sidebarCardFrames,
          summaries: window.summaryFrames, changes: window.workbenchChanges,
          composers: window.composerFrames, progress: window.progressFrames,
        }));
        assert.ok(sidebarCards.length > 0 && sidebarCards.every(cardOpacity => cardOpacity > 0.99),
          `${id}: clicked sidebar conversation card stays opaque without flickering: ${JSON.stringify(sidebarCards)}`);
        assert.ok(surfaces.length > 0, `${id}: sample the workbench from its first frame`);
        const background = surfaces.at(-1).surfaces[0].background;
        assert.notEqual(background, "rgba(0, 0, 0, 0)", "the conversation paints an opaque surface");
        for (const frame of surfaces) {
          assert.ok(frame.surfaces.every(surface => surface.opacity > 0.99 && surface.background === background),
            `${id}: grey pane backgrounds paint immediately, without fading with content: ${JSON.stringify(frame)}`);
          if (hasGraph(id)) {
            assert.ok(frame.graph > 0.99, `${id}: topology chrome appears with the conversation surface`);
            assert.ok(frame.footerNodes.length >= 2 && frame.footerNodes.every(node => node.opacity > 0.99 && node.transform === "none"),
              `${id}: topology footer labels paint at their final state instead of replaying an entrance animation: ${JSON.stringify(frame.footerNodes)}`);
          }
        }
        assert.ok(surfaces.some(frame => frame.content === 0), `${id}: content stays hidden while preparing history`);
        if (reducedMotion === "no-preference") {
          assert.ok(surfaces.some(frame => frame.content > 0.05 && frame.content < 0.95),
            `${id}: only conversation content fades in after preparation`);
        }
        if (hasGraph(id)) {
          assert.ok(surfaces.some(frame => frame.flow > 0.99 && frame.content === 0),
            `${id}: transcript loading does not delay the topology or pane backgrounds`);
        }
        if (sourceComposer && sourceComposer.graph !== hasGraph(id) && reducedMotion === "no-preference") {
          const distance = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
          const destination = composers.at(-1);
          assert.ok(destination && distance(sourceComposer, destination) > 4, `${id}: split and full-width inputs occupy different positions`);
          assert.ok(composers.some(frame => distance(frame, sourceComposer) > 1 && distance(frame, destination) > 1),
            `${id}: graph/full-width navigation preserves the composer's position animation in both directions`);
          const dx = destination.x - sourceComposer.x, dy = destination.y - sourceComposer.y;
          const length = Math.hypot(dx, dy);
          let previousProgress = -1;
          for (const frame of composers) {
            const progress = ((frame.x - sourceComposer.x) * dx + (frame.y - sourceComposer.y) * dy) / (length * length);
            assert.ok(progress + 1 / length >= previousProgress, `${id}: input movement must not jump backwards or restart mid-handoff`);
            previousProgress = Math.max(previousProgress, progress);
          }
        }
        if (sourceComposer) {
          assert.ok(composers.length > 0, `${id}: incoming input must be painted`);
          for (const frame of composers) {
            assert.ok(frame.visible && frame.opacity > 0.99, `${id}: the shared input stays opaque instead of flashing during navigation`);
            assert.ok(frame.arrowPresent && frame.arrowError < 0.1, `${id}: navigation must not replay or replace the idle send arrow`);
            assert.ok(frame.attachOpacity > 0.99, `${id}: navigation must not briefly dim the restored input controls`);
            assert.ok(frame.sendPainted, `${id}: the moving input must not be clipped or covered: ${JSON.stringify(frame)}`);
            const destination = composers.at(-1);
            assert.ok(frame.controlInsets.every((value, index) => Math.abs(value - destination.controlInsets[index]) < 0.5) &&
              frame.controlSizes.every((value, index) => Math.abs(value - destination.controlSizes[index]) < 0.5) &&
              frame.iconInsets.every((value, index) => Math.abs(value - destination.iconInsets[index]) < 0.5) &&
              frame.iconSizes.every((value, index) => Math.abs(value - destination.iconSizes[index]) < 0.5),
              `${id}: attachment/send buttons must stay attached to the moving composer, without their own twitch: ${JSON.stringify(frame)}`);
          }
        }
        assert.equal(changes, 1, `${id}: switching must not remount the previous conversation while metadata loads`);
        assert.ok(frames.length > 0, `target ${id} must be painted`);
        const last = frames.at(-1);
        for (const frame of frames) {
          assert.ok(Math.abs(frame.width - last.width) <= 1, `${id}: conversation width changed after reveal (${frame.width} -> ${last.width})`);
          assert.ok(Math.abs(frame.textWidth - last.textWidth) <= 1 && Math.abs(frame.textHeight - last.textHeight) <= 1,
            `${id}: conversation text rewrapped after reveal`);
          if (!hasGraph(id)) assert.equal(frame.graphPanes, 0, `${id}: no departing graph should affect the new conversation`);
        }
        if (hasGraph(id)) {
          assert.ok(progress.length > 0 && progress.every(value => Math.abs(value - 1) < 0.005),
            `${id}: completed progress is full from the first frame instead of replaying a fill animation`);
          assert.ok(summaries.length > 0, `${id}: overview must be painted`);
          const finalSummary = summaries.at(-1);
          for (const summary of summaries) {
            assert.ok(summary.historyReady, `${id}: overview appeared before history was ready`);
            assert.ok(Math.abs(summary.width - finalSummary.width) <= 1 && Math.abs(summary.height - finalSummary.height) <= 1 &&
              Math.abs(summary.top - finalSummary.top) <= 2, `${id}: overview moved or rewrapped after reveal`);
          }
          const graphFrames = frames.filter(frame => frame.centerX !== undefined);
          assert.ok(graphFrames.length > 0, `${id}: graph must be painted`);
          for (const frame of graphFrames) {
            assert.ok(Math.abs(frame.centerX) <= 3 && Math.abs(frame.centerY) <= 3,
              `${id}: graph is not centered when visible (${frame.centerX}, ${frame.centerY})`);
          }
          await assertGraphVisible(id);
        }
      };
      // Cover every direction, including both no-graph entry and return paths.
      // Drafts are owned by their conversation, not by the currently mounted input.
      const drafts = new Map();
      const composer = page.locator(".pane-bottom-chat textarea");
      for (const id of ["c", "d", "c", "d", "a", "b", "c", "a", "d"]) {
        await switchAndMeasure(id);
        assert.equal(await composer.inputValue(), drafts.get(id) ?? "", `${id}: restores only its own unsent text`);
        if (!drafts.has(id)) {
          const draft = id === "b" ? "Long graph draft\n".repeat(24) : `Unsent draft for ${id}\n中文内容 and a second line`;
          await composer.fill(draft);
          drafts.set(id, draft);
        }
      }
      await page.locator('[data-run-id="b"]').click();
      await assertGraphVisible("b");
      await waitForComposerSettled(page, ".pane-bottom-chat .prompt-box-container");
      await assertGraphCollapsible("b");
      await waitForComposerSettled(page, ".pane-bottom-chat .prompt-box-container");
      await page.evaluate(() => {
        window.recordComposerFrames = [];
        window.sampleRecordComposer = true;
        const sample = () => {
          const box = document.querySelector(".pane-bottom-chat .prompt-box-container");
          const rect = box.getBoundingClientRect();
          const actions = box.querySelector(".prompt-box-actions-row").getBoundingClientRect();
          window.recordComposerFrames.push({ x: rect.x, bottom: rect.bottom, width: rect.width, actionsBottom: actions.bottom,
            visible: box.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) });
          if (window.sampleRecordComposer) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
      for (const text of ["More lines\n".repeat(4), "Short", "Scrollable input\n".repeat(40), drafts.get("b")]) {
        await composer.fill(text);
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      }
      const recordFrames = await page.evaluate(() => { window.sampleRecordComposer = false; return window.recordComposerFrames; });
      assert.ok(recordFrames.length > 0);
      for (const frame of recordFrames) {
        const first = recordFrames[0];
        assert.ok(frame.visible, "the record-page input never disappears while editing");
        assert.ok(Math.abs(frame.x - first.x) < 1 && Math.abs(frame.width - first.width) < 1 &&
          Math.abs(frame.bottom - first.bottom) < 1 && Math.abs(frame.actionsBottom - first.actionsBottom) < 1,
          `record-page auto-growing/shrinking does not displace the input or controls: ${JSON.stringify(frame)}`);
      }
      await page.locator('.react-flow__node[data-id="shared"]').click();
      await assertGraphVisible("b");
      assert.equal(await composer.inputValue(), "", "node draft is separate from Planner");
      await composer.fill("Unsent shared-node draft");
      await assertGraphCollapsible("b");
      assert.equal(await page.locator(".conversation-heading h2").textContent(), "shared",
        "collapsing and reopening the graph keeps the selected node conversation");
      await page.locator(".back-to-query-btn").click();
      assert.equal(await composer.inputValue(), drafts.get("b"));
      await page.locator('.react-flow__node[data-id="shared"]').click();
      assert.equal(await composer.inputValue(), "Unsent shared-node draft");
      rejectNodeMessage = true;
      await composer.press("Enter");
      await page.getByRole("alert").filter({ hasText: "Mock rejected draft" }).waitFor();
      await page.locator(".floating-error-close").click();
      await page.getByRole("alert").filter({ hasText: "Mock rejected draft" }).waitFor({ state: "detached" });
      await page.waitForFunction(() => !document.querySelector(".pane-bottom-chat textarea").disabled);
      await page.locator(".back-to-query-btn").click();
      await page.locator('.react-flow__node[data-id="shared"]').click();
      assert.equal(await composer.inputValue(), "Unsent shared-node draft", "rejection preserves the target's draft across navigation");
      rejectNodeMessage = false;
      await composer.press("Enter");
      await page.waitForFunction(() => document.querySelector(".pane-bottom-chat textarea").value === "");
      await page.locator(".back-to-query-btn").click();
      assert.equal(await composer.inputValue(), drafts.get("b"), "acceptance does not clear Planner's draft");
      await page.locator('.react-flow__node[data-id="shared"]').click();
      assert.equal(await composer.inputValue(), "", "an accepted draft does not reappear on return");
      await composer.fill("Unsent shared-node draft");

      const assertHomeVisible = (titleVisible = true) => page.waitForFunction(expectedTitleVisible => {
        const home = document.querySelector(".landing-screen");
        const title = home?.querySelector(".landing-title-copy");
        const input = home?.querySelector("textarea");
        return home && getComputedStyle(home).opacity === "1" && !home.inert && title &&
          title.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) === expectedTitleVisible &&
          input?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      }, titleVisible, { timeout: 5000 });
      await waitForComposerSettled(page, ".pane-bottom-chat .prompt-box-container");
      const sourceComposer = await page.locator(".pane-bottom-chat .prompt-box-container").boundingBox();
      await page.evaluate(() => {
        window.homeComposerFrames = [];
        window.sampleHomeComposer = true;
        const sample = () => {
          const box = document.querySelector(".landing-screen .prompt-box-container");
          if (box) {
            const rect = box.getBoundingClientRect();
            let opacity = 1;
            for (let element = box; element; element = element.parentElement) {
              const style = getComputedStyle(element);
              opacity *= Number(style.opacity);
              if (style.visibility === "hidden" || style.display === "none") opacity = 0;
            }
            const send = box.querySelector(".prompt-box-send-btn");
            const sendRect = send.getBoundingClientRect();
            const painted = document.elementFromPoint(sendRect.x + sendRect.width / 2, sendRect.y + sendRect.height / 2);
            const modeSelector = box.querySelector(".prompt-box-mode-selector");
            const picker = box.querySelector(".prompt-box-model-picker").getBoundingClientRect();
            const mode = modeSelector?.getBoundingClientRect();
            window.homeComposerFrames.push({ x: rect.x, y: rect.y, width: rect.width, opacity,
              pickerGap: sendRect.left - picker.right,
              modeGap: mode && sendRect.left - mode.right,
              clearance: mode && mode.left - picker.right,
              modeOpacity: modeSelector ? Number(getComputedStyle(modeSelector).opacity) : null,
              sendPainted: !!painted && send.contains(painted) });
          }
          if (window.sampleHomeComposer) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
      await page.getByRole("button", { name: "New conversation", exact: true }).click();
      await page.locator(".graph-pane").waitFor({ state: "detached" });
      await assertHomeVisible();
      await waitForComposerSettled(page, ".landing-screen .prompt-box-container");
      await page.waitForFunction(() => window.homeComposerFrames.at(-1)?.modeOpacity === 1);
      const homeFrames = await page.evaluate(() => { window.sampleHomeComposer = false; return window.homeComposerFrames; });
      const destinationComposer = await page.locator(".landing-screen .prompt-box-container").boundingBox();
      assert.ok(homeFrames.length > 0, "returning home samples the input from its first mounted frame");
      for (const frame of homeFrames) {
        assert.ok(frame.opacity > 0.99 && frame.sendPainted,
          `returning home must not fade, hide or cover the input through any ancestor: ${JSON.stringify(frame)}`);
      }
      if (reducedMotion === "no-preference") {
        const distance = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
        assert.ok(distance(sourceComposer, destinationComposer) > 4, "node and home composers have different positions");
        assert.ok(homeFrames.some(frame => distance(frame, sourceComposer) > 1 && distance(frame, destinationComposer) > 1),
          "returning home preserves the shared composer position animation, not just a crossfade");
        if (Math.abs(sourceComposer.width - destinationComposer.width) > 4) {
          const minW = Math.min(sourceComposer.width, destinationComposer.width);
          const maxW = Math.max(sourceComposer.width, destinationComposer.width);
          assert.ok(homeFrames.some(frame => frame.width > minW + 1 && frame.width < maxW - 1),
            "returning home smoothly interpolates composer width instead of snapping on frame 0");
        }
        const settled = homeFrames.at(-1);
        assert.ok(homeFrames.some(frame => frame.pickerGap > settled.modeGap + 1 &&
          frame.pickerGap < settled.pickerGap - 1 && frame.modeOpacity === 0),
          "the model picker glides away from Send before the mode selector appears");
        assert.ok(homeFrames.some(frame => frame.modeOpacity > 0 && frame.modeOpacity < 0.95),
          "returning home smoothly fades in the landing mode selector");
        assert.ok(homeFrames.filter(frame => frame.modeOpacity > 0).every(frame =>
          frame.clearance >= 0 && Math.abs(frame.modeGap - settled.modeGap) < 0.5),
          "the selector stays anchored beside Send without overlapping the moving model picker");
      }
      assert.equal(await page.locator(".landing-screen textarea").inputValue(), "", "node draft does not leak into home");
      await page.locator('[data-run-id="b"]').click();
      await assertGraphVisible("b");
      assert.equal(await composer.inputValue(), drafts.get("b"));

      // Re-enter while the previous home is still exiting, not only after a
      // completed transition. Its copy and composer must recover their opacity.
      await page.getByRole("button", { name: "New conversation", exact: true }).click();
      await assertHomeVisible();
      await page.locator('[data-run-id="b"]').evaluate(card => card.click());
      await page.waitForFunction(() => !document.querySelector(".app-shell").classList.contains("landing-active"));
      await page.getByRole("button", { name: "New conversation", exact: true }).evaluate(button => button.click());
      await assertHomeVisible();
      await page.locator('[data-run-id="b"]').click();
      await assertGraphVisible("b");
      assert.equal(await composer.inputValue(), drafts.get("b"));

      // Switching from home to a conversation without a graph (serial / no graph)
      // must preserve the composer's resting position without abrupt vertical jitter
      // and without ghosting duplicate send buttons during the handoff.
      await page.getByRole("button", { name: "New conversation", exact: true }).click();
      await assertHomeVisible();
      await waitForComposerSettled(page, ".landing-screen .prompt-box-container");
      const homeBox = await page.locator(".landing-screen .prompt-box-container").boundingBox();
      const homeMode = await page.locator(".landing-screen .prompt-box-mode-btn.active").innerText();

      await page.evaluate(() => {
        window.homeToNoGraphFrames = [];
        window.sampleHomeToNoGraph = true;
        const start = performance.now();
        const sample = () => {
          const homeActive = document.querySelector(".app-shell").classList.contains("landing-active");
          const box = document.querySelector(homeActive
            ? ".landing-screen .prompt-box-container" : ".pane-bottom-chat .prompt-box-container");
          if (box) {
            const rect = box.getBoundingClientRect();
            const visibleSendButtons = [...document.querySelectorAll(".prompt-box-send-btn")].filter(
              btn => btn.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
            );
            let opacity = 1;
            for (let element = box; element; element = element.parentElement) {
              const style = getComputedStyle(element);
              opacity *= Number(style.opacity);
              if (style.visibility === "hidden" || style.display === "none") opacity = 0;
            }
            const slot = !homeActive && box.querySelector(".prompt-box-mode-slot");
            const selector = slot && slot.querySelector(".prompt-box-mode-selector");
            const sendLeft = box.querySelector(".prompt-box-send-btn").getBoundingClientRect().left;
            const controls = box.querySelector(".prompt-box-model-controls");
            const picker = box.querySelector(".prompt-box-model-picker").getBoundingClientRect();
            const fast = box.querySelector(".prompt-box-fast-toggle");
            window.homeToNoGraphFrames.push({
              pickerGap: sendLeft - picker.right,
              pickerLayout: controls.offsetLeft + controls.offsetWidth,
              fastGap: fast && picker.left - fast.getBoundingClientRect().right,
              fastOpacity: fast?.checkVisibility({ checkVisibilityCSS: true }) ? Number(getComputedStyle(fast).opacity) : 0,
              mode: slot ? { opacity: Number(getComputedStyle(slot).opacity), inert: slot.inert,
                gap: sendLeft - selector.getBoundingClientRect().right,
                selected: selector.querySelector(".prompt-box-mode-btn.active")?.innerText } : null,
              time: Math.round(performance.now() - start),
              x: rect.x, y: rect.y, width: rect.width, height: rect.height,
              visibleButtons: visibleSendButtons.length, opacity,
            });
          }
          if (window.sampleHomeToNoGraph) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });

      await page.locator('.run-item[data-run-id="d"]').click();
      await page.waitForFunction(() => !document.querySelector(".app-shell").classList.contains("landing-active"));
      await page.waitForFunction(() => {
        const stream = document.querySelector(".chat-messages-stream");
        const scroll = document.querySelector(".initial-query-scroll");
        return stream && scroll && +getComputedStyle(stream).opacity > 0 && +getComputedStyle(scroll).opacity > 0;
      });
      await waitForComposerSettled(page, ".pane-bottom-chat .prompt-box-container");
      await page.locator(".pane-bottom-chat .prompt-box-mode-slot").waitFor({ state: "detached", timeout: 2000 });
      await page.waitForFunction(() => window.homeToNoGraphFrames.at(-1)?.fastOpacity === 1 &&
        !document.querySelector(".pane-bottom-chat .prompt-box-model-controls").getAnimations().length);

      const switchFrames = await page.evaluate(() => {
        window.sampleHomeToNoGraph = false;
        return window.homeToNoGraphFrames;
      });
      assert.ok(switchFrames.length > 0, "frames captured during Home -> No-graph transition");
      const modeFrames = switchFrames.map(frame => frame.mode).filter(Boolean);
      if (reducedMotion === "no-preference") {
        assert.ok(modeFrames.some(mode => mode.opacity > 0 && mode.opacity < 1),
          "opening a conversation fades out the Home mode selector");
        assert.ok(modeFrames.every(mode => mode.gap > 0 && Math.abs(mode.gap - modeFrames[0].gap) < 0.5),
          "the switch fades in place without sliding its labels into the model picker");
        const startGap = switchFrames[0].pickerGap;
        assert.ok(switchFrames.some(frame => frame.mode?.opacity > 0 && frame.pickerGap < startGap - 0.5),
          "the model picker starts moving before the switch finishes fading");
        const settled = switchFrames.at(-1);
        const glide = switchFrames.filter(frame => !frame.mode && frame.pickerGap < startGap - 1 &&
          frame.pickerGap > settled.pickerGap + 1);
        assert.ok(glide.length > 1 && glide.every(frame => frame.pickerLayout === settled.pickerLayout),
          "the model name glides toward Send while its layout position stays fixed");
        const movingFast = glide.filter(frame => frame.fastGap !== null);
        assert.ok(movingFast.length > 0 && movingFast.every(frame => frame.fastOpacity === 1 &&
          Math.abs(frame.fastGap) < 0.5), "Fast joins the moving model name at full opacity without a separate fade");
        assert.ok(modeFrames.every(mode => mode.inert && mode.selected === homeMode),
          "the outgoing selector preserves the Home selection without accepting input");
      }
      const finalSwitchBox = switchFrames.at(-1);
      const homeBottom = homeBox.y + homeBox.height;
      const finalSwitchBottom = finalSwitchBox.y + finalSwitchBox.height;
      assert.ok(Math.abs(homeBox.x - finalSwitchBox.x) <= 2, "composer stays centered horizontally");
      assert.ok(Math.abs(homeBottom - finalSwitchBottom) <= 2, "composer bottom remains viewport-anchored between home and conversation");
      for (const frame of switchFrames) {
        assert.ok(frame.visibleButtons === 1 && frame.opacity > 0.99,
          `home/history navigation keeps one opaque input instead of a full-view fade: ${JSON.stringify(frame)}`);
      }

      // Serial history, Planner history and restored multiline home drafts must
      // stay opaque too, including a reversal before the previous home exits.
      const newConversation = page.getByRole("button", { name: "New conversation", exact: true });
      await assertOpaqueComposerNavigation(page, () => newConversation.click());
      await assertHomeVisible();
      const homeDraft = "Restored very long home draft 中文\n".repeat(40);
      await page.locator(".landing-screen textarea").fill(homeDraft);
      await page.waitForFunction(() => !document.querySelector(".landing-screen .prompt-box-container").hasAttribute("data-resizing"));
      await assertOpaqueComposerNavigation(page, () => page.locator('[data-run-id="a"]').click());
      await assertGraphVisible("a");
      await assertOpaqueComposerNavigation(page, () => newConversation.click());
      assert.equal(await page.locator(".landing-screen textarea").inputValue(), homeDraft);
      await assertOpaqueComposerNavigation(page, async () => {
        await page.locator('[data-run-id="d"]').evaluate(card => card.click());
        await page.waitForFunction(() => !document.querySelector(".app-shell").classList.contains("landing-active"));
        await newConversation.evaluate(button => button.click());
      });
      await assertHomeVisible();
      assert.equal(await page.locator(".landing-screen textarea").inputValue(), homeDraft);

      // Run-to-Run handoffs must also handle a tall destination, not only a tall
      // departing draft. Node-specific drafts must not change Planner's draft.
      await assertOpaqueComposerNavigation(page, () => page.locator('[data-run-id="b"]').click());
      await assertGraphVisible("b");
      await assertOpaqueComposerNavigation(page, () => page.locator('.react-flow__node[data-id="shared"]').click());
      const nodeDraft = "Very long node draft 中文\n".repeat(40);
      await composer.fill(nodeDraft);
      await page.waitForFunction(() => !document.querySelector(".pane-bottom-chat .prompt-box-container").hasAttribute("data-resizing"));
      await assertOpaqueComposerNavigation(page, () => page.locator(".back-to-query-btn").click());
      assert.equal(await composer.inputValue(), drafts.get("b"));
      await assertOpaqueComposerNavigation(page, () => page.locator('[data-run-id="d"]').click());
      await assertOpaqueComposerNavigation(page, () => page.locator('[data-run-id="b"]').click());
      await assertOpaqueComposerNavigation(page, () => page.locator('.react-flow__node[data-id="shared"]').click());
      assert.equal(await composer.inputValue(), nodeDraft);
      await assertOpaqueComposerNavigation(page, () => newConversation.click());

      // A smaller viewport must not hide either control, including a handoff
      // from the 80dvh expanded editor into a short history input and back.
      for (const height of [480, 360]) {
        await page.setViewportSize({ width: 1280, height });
        await waitForComposerSettled(page, ".landing-screen .prompt-box-container");
        await page.getByRole("button", { name: "Expand input", exact: true }).click();
        await page.waitForFunction(() => !document.querySelector(".landing-screen .prompt-box-container").hasAttribute("data-resizing"));
        await assertOpaqueComposerNavigation(page, () => page.locator('[data-run-id="d"]').click());
        await assertOpaqueComposerNavigation(page, () => newConversation.click());
        // At 360px the long draft leaves no room for readable welcome copy;
        // only that copy is hidden, never the restored editor or its controls.
        await assertHomeVisible(height !== 360);
        assert.equal(await page.locator(".landing-screen textarea").inputValue(), homeDraft);
      }
      await page.setViewportSize({ width: 1280, height: 768 });
      await assertHomeVisible();

      // Superseded initialization callbacks must not restore an older graph.
      for (const id of ["a", "c", "b", "d"]) {
        await page.locator(`.run-item[data-run-id="${id}"]`).evaluate(card => card.click());
      }
      await page.locator('.run-item[data-run-id="a"]').click();
      await assertGraphVisible("a");
      assert.deepEqual(errors, []);
    } finally { await context?.close(); }
  });
}

function makeTestPng(width, height) {
  function crc32(buf) {
    let crc = 0xffffffff;
    for (const byte of buf) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    return (crc ^ 0xffffffff) >>> 0;
  }
  function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const tag = Buffer.from(type);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
    return Buffer.concat([len, tag, data, crc]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const idx = y * (width * 3 + 1) + 1 + x * 3;
      raw[idx] = 80;
      raw[idx + 1] = 140;
      raw[idx + 2] = 210;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("history Markdown images settle before first reveal and returning home stays opaque", { timeout: 60_000 }, async () => {
  const repository = "/mock/project";
  const config = { repository, model: "test/model", maxParallel: 2, maxFeedback: 3, autoApprove: false };
  const pngBuf = makeTestPng(600, 400);
  const portrait = makeTestPng(200, 400);
  let holdPortrait;
  const text = `${"Historical context paragraph.\n\n".repeat(12)}Preview:\n\n![chart](chart.png)\n\n` +
    `Gallery:\n\n![One](one.png)\n![Two](two.png)\n![Tall](tall.png)\n\nClosing notes.`;
  const content = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n";
  const snapshot = {
    runId: "img-run", config, planType: "serial", phase: "completed", approved: true, paused: false,
    originalGoal: "Render chart", graph: { nodes: [{ id: "task", task: "Render chart" }], edges: [] },
    nodes: { task: { status: "completed" } },
    plan: null,
    executions: [{
      id: "exec-img", node: "task", status: "completed", output: "", outputBytes: Buffer.byteLength(content),
      revision: 1, attempt: 1, startedAt: 1, completedAt: 2, sessionId: "session-img",
      worktree: repository, before: "", after: "",
    }],
    events: [], base: "", feedbackCounts: {},
  };
  const empty = {
    runId: "", config: null, planType: "graph", phase: "draft", approved: false, paused: false,
    originalGoal: "", graph: { nodes: [], edges: [] }, nodes: {}, plan: null,
    executions: [], events: [], base: "", feedbackCounts: {},
  };
  const repositoryInfo = { path: repository, name: "Project", branch: "main", head: "", clean: true };
  const errors = [];
  let context;
  try {
    context = await browser.newContext({ viewport: { width: 1280, height: 768 } });
    await context.addInitScript(({ repository }) => {
      localStorage.setItem("pi_n_language_v1", "en");
      localStorage.setItem("pi_n_projects", JSON.stringify([{ id: repository, path: repository, name: "Project", lastOpened: 1 }]));
    }, { repository });
    await context.route("**/api/*", async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      if (command === "get_workspace_image") {
        const tall = body.path === "tall.png";
        if (tall && holdPortrait) await holdPortrait.promise;
        else await new Promise(resolve => setTimeout(resolve, tall ? 240 : 120));
        await route.fulfill({ status: 200, contentType: "image/png", body: tall ? portrait : pngBuf });
        return;
      }
      let result;
      switch (command) {
        case "bootstrap": case "save_config":
          result = { config, snapshot: empty, runs: ["img-run"], conversations: fixtureSummaries([snapshot]), repositoryInfo, dataPath: "/mock/.pi-n" }; break;
        case "get_file_changes": result = fixtureFileChanges(body); break;
        case "load_run": case "history": case "snapshot": result = body.runId === "img-run" ? snapshot : empty; break;
        case "snapshot_if_changed": result = { version: "1", snapshot: body.runId === "img-run" ? snapshot : null }; break;
        case "get_execution_output":
          result = { runId: body.runId, executionId: body.executionId, content, startOffset: 0,
            nextOffset: Buffer.byteLength(content), totalBytes: Buffer.byteLength(content), complete: true, status: "completed" }; break;
        case "repository_status": result = { repository, valid: true, error: null }; break;
        case "detect_repository": result = repositoryInfo; break;
        case "list_plannings": result = []; break;
        case "list_files": result = { files: [] }; break;
        case "list_skills": result = { skills: [] }; break;
        case "provider_auth": result = { providers: [], models: [], warning: null }; break;
        default: errors.push(`Unexpected API: ${command}`); result = null;
      }
      try { await route.fulfill({ json: { result } }); } catch {}
    });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(String(error)));
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}`, { waitUntil: "networkidle" });
    await page.locator('[data-run-id="img-run"]').waitFor();

    await page.evaluate(() => {
      window.imageRevealFrames = [];
      document.addEventListener("pi-n:workspace-image-settled", event => {
        const img = event.target.querySelector('.markdown-image-stack img[alt="Tall"]');
        if (img?.naturalWidth && !img.hasAttribute("aria-busy")) {
          const card = img.closest(".markdown-image-stack-card");
          window.settledTallRatio ??= card.offsetWidth / card.offsetHeight;
        }
      });
      window.sampleImageReveal = true;
      const sample = () => {
        const scroller = document.querySelector(".initial-query-scroll");
        const img = scroller?.querySelector(".markdown-content img");
        if (scroller) {
          const opacity = Number(getComputedStyle(scroller).opacity);
          if (opacity > 0) {
            window.imageRevealFrames.push({
              opacity,
              scrollTop: Math.round(scroller.scrollTop),
              scrollHeight: Math.round(scroller.scrollHeight),
              imgHeight: img ? Math.round(img.getBoundingClientRect().height) : 0,
              stackTop: scroller.querySelector(".markdown-image-stack-stage")?.getBoundingClientRect().top,
              stackHeight: scroller.querySelector(".markdown-image-stack-stage")?.offsetHeight,
              natWidth: img?.naturalWidth ?? 0,
              busy: img?.getAttribute("aria-busy") ?? null,
            });
          }
        }
        if (window.sampleImageReveal) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await page.locator('[data-run-id="img-run"]').click();
    await page.waitForFunction(() => {
      const scroller = document.querySelector(".initial-query-scroll");
      const img = scroller?.querySelector(".markdown-content img");
      return scroller && Number(getComputedStyle(scroller).opacity) >= 0.99 && img && img.naturalWidth === 600;
    });
    await page.waitForTimeout(80);
    const revealFrames = await page.evaluate(() => {
      window.sampleImageReveal = false;
      return window.imageRevealFrames;
    });
    assert.ok(revealFrames.length > 0, "captured visible frames during image history reveal");
    const firstVisible = revealFrames[0];
    const lastVisible = revealFrames.at(-1);
    assert.equal(firstVisible.natWidth, 600, `first visible frame already has decoded image: ${JSON.stringify(firstVisible)}`);
    assert.equal(firstVisible.busy, null, `first visible frame is no longer aria-busy: ${JSON.stringify(firstVisible)}`);
    assert.ok(Math.abs(firstVisible.imgHeight - lastVisible.imgHeight) <= 1,
      `image height stays stable from first visible frame (${firstVisible.imgHeight} vs ${lastVisible.imgHeight})`);
    assert.ok(Math.abs(firstVisible.scrollTop - lastVisible.scrollTop) <= 1,
      `scrollTop does not jump after reveal (${firstVisible.scrollTop} vs ${lastVisible.scrollTop})`);

    const settledRatio = await page.evaluate(() => window.settledTallRatio);
    assert.ok(Math.abs(settledRatio - 0.5) < 0.01, `portrait card still using placeholder ratio at image settlement: ${settledRatio}`);
    assert.ok(lastVisible.stackHeight > 0 && revealFrames.every(frame =>
      frame.stackHeight === lastVisible.stackHeight && Math.abs(frame.stackTop - lastVisible.stackTop) <= 1),
      `the stack should be stationary from first paint: ${JSON.stringify([firstVisible, lastVisible])}`);

    // Returning home must unmount the workspace in the same commit and keep the
    // landing composer strictly opaque on every frame.
    await assertOpaqueComposerNavigation(page, () =>
      page.getByRole("button", { name: "New conversation", exact: true }).click()
    );
    assert.equal(await page.locator(".workspace-view-wrapper").count(), 0);

    // A slow re-fetch can outlast the history reveal deadline. The stack should
    // already reserve its previous footprint before the portrait arrives.
    holdPortrait = Promise.withResolvers();
    await page.locator('[data-run-id="img-run"]').click();
    const tall = page.locator('.markdown-image-stack img[alt="Tall"]');
    await tall.waitFor({ state: "attached" });
    await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".initial-query-scroll")).opacity) >= 0.99);
    const cardSize = img => [img.closest(".markdown-image-stack-card").offsetWidth, img.closest(".markdown-image-stack-card").offsetHeight];
    const reserved = await tall.evaluate(cardSize);
    holdPortrait.resolve();
    await page.waitForFunction(() => document.querySelector('.markdown-image-stack img[alt="Tall"]')?.naturalWidth === 200);
    assert.deepEqual(await tall.evaluate(cardSize), reserved);
    assert.deepEqual(errors, []);
  } finally {
    holdPortrait?.resolve();
    await context?.close();
  }
});

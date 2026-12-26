import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadExtensions } from "../pi/packages/coding-agent/src/core/extensions/loader.ts";
import { createCodemodeExtension } from "../pi/packages/coding-agent/src/index.ts";
import { createHarness, getMessageText, getToolResult } from "./fixtures/pi-session.ts";
import { fauxAssistantMessage, fauxToolCall } from "../pi/packages/ai/src/index.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-n-rpc-ext-"));
const graphPath = join(dir, "graph.json");
writeFileSync(graphPath, JSON.stringify({ nodes: [], edges: [] }));

const calls: Array<{ url: string; auth: string | undefined; body: any }> = [];
let committedWithoutAck: { id: string; task: string } | undefined;
let returnEmptyGraph = false;
const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", chunk => chunks.push(chunk));
  req.on("end", () => {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    calls.push({ url: req.url!, auth: req.headers.authorization, body });
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/internal/planner/edit_graph" && body.nodes?.[0]?.id === "lost-ack") {
      committedWithoutAck = body.nodes[0];
      res.destroy();
      return;
    }
    if (req.url === "/internal/planner/edit_graph" && body.nodes?.[0]?.id === "bad") {
      res.end(JSON.stringify({
        ok: false,
        diagnostics: [{ code: "E203", message: "Empty task" }],
        existingNodeIds: [],
      }));
    } else if (req.url === "/internal/planner/edit_graph" && body.edges?.[0]?.to === "bad") {
      res.end(JSON.stringify({
        ok: false,
        diagnostics: [{ code: "E204", message: "Unknown endpoint" }],
        existingNodeIds: ["ok"],
      }));
    } else if (req.url === "/internal/planner/edit_graph") {
      res.end(JSON.stringify({
        ok: true,
        summary: 'Successfully created node "ok".',
        warnings: [],
        notes: ["Auto-removed 1 redundant direct dependency:"],
        rerunRisk: 2,
      }));
    } else if (req.url === "/internal/planner/read_graph") {
      if (body.node_id !== undefined) {
        if (body.node_id === "ok") {
          res.end(JSON.stringify({ ok: true, status: "completed", task: "Do work", isolatedWorkspace: false }));
        } else if (committedWithoutAck && body.node_id === committedWithoutAck.id) {
          res.end(JSON.stringify({ ok: true, status: "waiting", task: committedWithoutAck.task, isolatedWorkspace: false }));
        } else {
          res.statusCode = 404;
          res.end(JSON.stringify({ ok: false, error: "Node does not exist in the current planning candidate." }));
        }
      } else {
        const nodes = returnEmptyGraph ? [] : [
          { id: "ok", status: "awaiting_integration", isolatedWorkspace: false },
          ...(committedWithoutAck ? [{ id: committedWithoutAck.id, status: "waiting", isolatedWorkspace: false }] : []),
        ];
        res.end(JSON.stringify({ ok: true, nodes, edges: [] }));
      }
    } else {
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: "not found" }));
    }
  });
});

await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address() as { port: number };

try {
  process.env.PI_N_GRAPH_PATH = graphPath;
  process.env.PI_N_COMPILER_PATH = join(dir, "must-never-be-spawned");
  process.env.PI_N_PLANNER_RUN_ID = "live-run-without-impact-file";
  process.env.PI_N_PLANNER_RPC_URL = `http://127.0.0.1:${port}/internal/planner`;
  process.env.PI_N_PLANNER_RPC_TOKEN = "secret-turn-token";
  process.env.PI_N_FEEDBACK_ENABLED = "true";

  const requirements = [{ id: "goal-1-0", source: "goal", text: "Check source" }];
  writeFileSync(graphPath + ".requirements", JSON.stringify({ planningId: "turn", executionId: "delivered", items: requirements }));
  const loaded = await loadExtensions([join(process.cwd(), "backend/resources/planner.ts")], dir);
  assert.deepEqual(loaded.errors, []);
  assert.equal(process.env.PI_N_PLANNER_RPC_TOKEN, undefined, "RPC token must be scrubbed from process.env");
  assert.equal(process.env.PI_N_PLANNER_RPC_URL, undefined, "RPC URL must be scrubbed from process.env");

  const ext = loaded.extensions[0];
  const editTool = ext.tools.get("edit_graph")!.definition;
  const readTool = ext.tools.get("read_graph")!.definition;

  const reviewTool = ext.tools.get("review_goals")!.definition;
  const review = (observations?: unknown[]) => reviewTool.execute("review", { observations } as any, undefined, undefined, {} as any);
  assert.deepEqual(JSON.parse(getMessageText(await review())), { items: requirements });
  const evidence = { id: "goal-1-0", verdict: "passed", evidence: "Read src/main.ts" };
  await assert.rejects(review([]), /one observation/);
  await assert.rejects(review([evidence, evidence]), /duplicate/);
  await assert.rejects(review([{ ...evidence, evidence: "   " }]), /Evidence/);
  assert.deepEqual(JSON.parse(getMessageText(await review([evidence]))), { submitted: 1 });
  assert.deepEqual(JSON.parse(readFileSync(graphPath + ".verdicts", "utf8")), {
    planningId: "turn", executionId: "delivered", graph: { nodes: [], edges: [] }, observations: [evidence],
  });
  const okRes = await editTool.execute("call-1", { nodes: [{ id: "ok", task: "Do work", isolatedWorkspace: false }] } as any, undefined, undefined, {} as any);
  assert.equal((okRes as any).isError, undefined);
  assert.match(getMessageText(okRes), /Successfully created node/);
  assert.equal(calls[0].body.nodes[0].isolatedWorkspace, false);
  assert.deepEqual((okRes.details as any).notes, ["Auto-removed 1 redundant direct dependency:"]);
  assert.deepEqual(okRes.structuredContent, {
    summary: 'Successfully created node "ok".', notes: ["Auto-removed 1 redundant direct dependency:"],
    rerun_count: 2, truncated: false,
  });

  // Record an E203 node creation failure, then verify E204 links relatedFailures via existingNodeIds.
  for (const h of ext.handlers.get("tool_execution_start") ?? []) {
    await h({ toolName: "edit_graph", toolCallId: "fail-bad", args: { nodes: [{ id: "bad", task: "" }] } } as any, {} as any);
  }
  const badRes = await editTool.execute("fail-bad", { nodes: [{ id: "bad", task: "" }] } as any, undefined, undefined, {} as any);
  assert.equal((badRes as any).isError, true);
  for (const h of ext.handlers.get("tool_execution_end") ?? []) {
    await h({ toolName: "edit_graph", toolCallId: "fail-bad", isError: true } as any, {} as any);
  }

  const missingRes = await editTool.execute("call-e204", { edges: [{ from: "ok", to: "bad" }] } as any, undefined, undefined, {} as any);
  assert.equal((missingRes as any).isError, true);
  assert.deepEqual((missingRes.details as any).relatedFailures, [{ nodeId: "bad", toolCallId: "fail-bad" }]);

  const uncertain = await editTool.execute("lost", { nodes: [{ id: "lost-ack", task: "Saved" }] } as any, undefined, undefined, {} as any);
  assert.equal((uncertain as any).isError, true);
  assert.equal(uncertain.structuredContent, undefined);
  assert.match(getMessageText(uncertain), /outcome unknown.*read_graph/i);
  assert.doesNotMatch(getMessageText(uncertain), /graph is unchanged/i);

  const readRes = await readTool.execute("call-read", {}, undefined, undefined, {} as any);
  assert.deepEqual(JSON.parse(getMessageText(readRes)), {
    nodes: [{ id: "ok", status: "awaiting_integration", isolatedWorkspace: false }, { id: "lost-ack", status: "waiting", isolatedWorkspace: false }], edges: [],
  });
  const delivered = await readTool.execute("read-delivered", { node_id: "ok" }, undefined, undefined, {} as any);
  assert.deepEqual(JSON.parse(getMessageText(delivered)), { status: "completed", task: "Do work", isolatedWorkspace: false });
  const detail = await readTool.execute("read-detail", { node_id: "lost-ack" }, undefined, undefined, {} as any);
  assert.deepEqual(JSON.parse(getMessageText(detail)), { status: "waiting", task: "Saved", isolatedWorkspace: false });
  await assert.rejects(readTool.execute("read-missing", { node_id: "missing" }, undefined, undefined, {} as any), /does not exist/);
  returnEmptyGraph = true;
  const emptyRead = await readTool.execute("empty-read", {}, undefined, undefined, {} as any);
  assert.equal(getMessageText(emptyRead), "The graph is currently empty.");
  assert.deepEqual(emptyRead.details, {});
  assert.deepEqual(calls.filter(call => call.url.endsWith("/read_graph")).map(call => call.body), [
    {}, { node_id: "ok" }, { node_id: "lost-ack" }, { node_id: "missing" }, {},
  ]);
  // Use Pi's real nested call bridge: returning structuredContent alone without
  // an outputSchema would still give the script a string.
  returnEmptyGraph = false;
  const harness = await createHarness({
    extensionFactories: [createCodemodeExtension({ mode: "only" }), pi => {
      pi.registerTool(readTool);
      pi.registerTool(editTool);
    }],
    initialActiveToolNames: ["codemode", "read_graph", "edit_graph"],
  });
  try {
    await harness.session.bindExtensions({});
    const code = `
      const edit = await tools.edit_graph({nodes: [{id: "ok", task: "Do work"}]});
      const graph = await tools.read_graph({});
      const node = await tools.read_graph({node_id: "ok"});
      let rejected = false;
      try { await tools.edit_graph({nodes: [{id: "bad", task: ""}]}); }
      catch (error) { rejected = error.message.includes("Empty task"); }
      return { note: edit.notes[0], nodes: graph.nodes, task: node.task, shared: node.isolatedWorkspace === false, rejected };
    `;
    harness.setResponses([
      fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    await harness.session.prompt("Inspect the candidate");
    const result = getToolResult(harness, "codemode");
    assert.equal(result.isError, false, getMessageText(result));
    assert.deepEqual(JSON.parse(getMessageText(result).split("Output:").at(-1)!), {
      note: "Auto-removed 1 redundant direct dependency:", nodes: JSON.parse(getMessageText(readRes)).nodes,
      task: "Do work", shared: true, rejected: true,
    });
  } finally { harness.cleanup(); }
  assert.ok(calls.every(call => call.auth === "Bearer secret-turn-token"));
  console.log("planner-rpc.test.ts passed");
} finally {
  server.close();
  rmSync(dir, { recursive: true, force: true });
}

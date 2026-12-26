import { Type, type Static } from "typebox";
import { defineTool, formatSize, truncateHead, truncateLine, withFileMutationQueue, type AgentToolResult, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

type Graph = { nodes: { id: string; task: string; isolatedWorkspace?: boolean }[]; edges: { from: string; to: string; feedback: boolean }[] };

// Windows can transiently deny replacement while antivirus, an indexer or an
// editor briefly holds the old candidate. Retry only sharing-style errors.
const RETRYABLE_RENAME = new Set(["EPERM", "EACCES", "EBUSY"]);
const renamePause = new Int32Array(new SharedArrayBuffer(4));
function replaceCandidate(from: string, to: string) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt === 5 || !code || !RETRYABLE_RENAME.has(code)) throw error;
      Atomics.wait(renamePause, 0, 0, 20 * (attempt + 1));
    }
  }
}

// Keep script results separate from the text and UI details. Only complete
// snapshots have nodes/edges or a task; a partial JSON preview is not a graph.
const nodeState = { status: Type.String(), isolatedWorkspace: Type.Boolean() };
const nodeSummary = Type.Object({ id: Type.String(), ...nodeState });
const nodeDetail = Type.Object({ task: Type.String(), ...nodeState });
const edgeEndpoints = { from: Type.String(), to: Type.String() };
const editOutputSchema = Type.Object({
  summary: Type.String(),
  warnings: Type.Optional(Type.Array(Type.String())),
  notes: Type.Optional(Type.Array(Type.String())),
  rerun_count: Type.Optional(Type.Number()),
  truncated: Type.Boolean(),
  full_output_path: Type.Optional(Type.String()),
  full_output_error: Type.Optional(Type.String()),
});

function workspaceField(isolatedWorkspace?: boolean) {
  return { isolatedWorkspace: isolatedWorkspace ?? false };
}

type NodeEdit = { id: string; task?: string; isolatedWorkspace?: boolean; delete?: boolean };
type EdgeEdit = { from: string; to: string; feedback?: boolean; delete?: boolean };
type GraphEdit = { nodes?: NodeEdit[]; edges?: EdgeEdit[] };
type MutationTool = "edit_graph";
type Diagnostic = { code: string; message: string; dependencyPath?: string[] };
type FailedNodeCall = { nodeId: string; toolCallId: string };
// A change either succeeds with a summary or is rejected before compilation.
type Change = { summary: string; notes?: string[] };
// Structured effects for logs and the UI. The model reads `content`; failure is
// carried by the result's `isError`, as in Pi's bash tool.
type GraphToolDetails = {
  diagnosticCodes?: string[];
  diagnostics?: string[];
  warnings?: string[];
  notes?: string[];
  relatedFailures?: FailedNodeCall[];
  truncation?: ReturnType<typeof truncateHead>;
  fullOutputPath?: string;
};

function stripDiagnosticCode(message: string): string {
  return message.replace(/^(?:\[?[A-Za-z]{1,5}[-_]?\d+\]?[:\-]?\s*)/, "");
}

// Disabled tools still validate the complete saved graph. Preserve the error
// (and its internal code), but do not reintroduce an unavailable protocol in a
// repair instruction. Existing routes must never be silently dropped to pass.
function diagnosticText(diagnostic: Diagnostic, feedbackEnabled: boolean): string {
  if (!feedbackEnabled && diagnostic.code === "E207") {
    return "This batch removes a dependency path required by a retained graph constraint. Preserve the required path, including any replacement path in the same batch. If the constraint cannot be preserved, ask the user to repair the graph in the Graph IR editor. The graph is unchanged.";
  }
  if (!feedbackEnabled && diagnostic.code === "E208") {
    return "The saved graph contains incompatible retained routes. Ask the user to repair the graph in the Graph IR editor before continuing. The graph is unchanged.";
  }
  return stripDiagnosticCode(diagnostic.message);
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDiagnostic(value: unknown): value is Diagnostic {
  return isRecord(value) && typeof value.code === "string" && typeof value.message === "string"
    && (value.dependencyPath === undefined || (Array.isArray(value.dependencyPath) && value.dependencyPath.every(id => typeof id === "string")));
}

function parseArguments(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

// Like Pi's edit, tolerate stringified collections and single collection items.
// Field types, nullable optionals and unknown fields remain Pi's responsibility.
function graphArguments(raw: unknown): GraphEdit {
  const value = parseArguments(raw);
  if (!isRecord(value)) return value as GraphEdit;
  const prepared = { ...value };
  for (const key of ["nodes", "edges"] as const) {
    if (!Object.hasOwn(value, key)) continue;
    const parsed = parseArguments(value[key]);
    const items = isRecord(parsed) ? [parsed] : parsed;
    prepared[key] = items;
  }
  return prepared as GraphEdit;
}

// Lifecycle start events precede Pi's validator. Record only unambiguous
// identity/deletion intent using the same primitive meanings, never task text.
function nodeIntent(value: unknown): NodeEdit | undefined {
  if (!isRecord(value) || !Object.hasOwn(value, "id")) return;
  const id = value.id;
  if (id !== null && typeof id !== "string" && typeof id !== "boolean"
    && !(typeof id === "number" && Number.isFinite(id))) return;
  let deleting = false;
  const flag = typeof value.delete === "string" ? value.delete.toLowerCase() : value.delete;
  if (flag === true || flag === 1 || flag === "true" || flag === "1") deleting = true;
  else if (flag !== undefined && flag !== null && flag !== false && flag !== 0 && flag !== "false" && flag !== "0") return;
  return String(id) ? { id: String(id), delete: deleting } : undefined;
}

function duplicateTargets(label: string, targets: string[]): Diagnostic[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const target of targets) {
    if (seen.has(target)) duplicates.add(target);
    seen.add(target);
  }
  return [...duplicates].map(target => ({ code: "duplicate-target", message: `Duplicate ${label} target ${target}. Include each target only once per batch.` }));
}

function applyNode(graph: Graph, edit: NodeEdit): Graph["edges"] {
  if (edit.delete) {
    graph.nodes = graph.nodes.filter(node => node.id !== edit.id);
    const removed = graph.edges.filter(edge => edge.from === edit.id || edge.to === edit.id);
    if (removed.length > 0) {
      graph.edges = graph.edges.filter(edge => edge.from !== edit.id && edge.to !== edit.id);
    }
    return removed;
  }
  let node = graph.nodes.find(node => node.id === edit.id);
  if (!node) {
    node = { id: edit.id, task: "" };
    graph.nodes.push(node);
  }
  if (edit.task !== undefined) node.task = edit.task;
  if (edit.isolatedWorkspace !== undefined) node.isolatedWorkspace = edit.isolatedWorkspace;
  return [];
}

type EdgeEffect = { kind: "created" | "deleted" | "missing" | "unchanged" } | { kind: "updated"; previousFeedback: boolean };

function applyEdge(graph: Graph, edit: EdgeEdit): EdgeEffect {
  const existing = graph.edges.find(edge => edge.from === edit.from && edge.to === edit.to);
  if (edit.delete) {
    if (!existing) return { kind: "missing" };
    graph.edges = graph.edges.filter(edge => edge !== existing);
    return { kind: "deleted" };
  }
  const feedback = edit.feedback ?? false;
  if (existing && existing.feedback === feedback) return { kind: "unchanged" };
  graph.edges = graph.edges.filter(edge => edge !== existing);
  graph.edges.push({ from: edit.from, to: edit.to, feedback });
  return existing ? { kind: "updated", previousFeedback: existing.feedback } : { kind: "created" };
}

function shortestDependencyPath(outgoing: Map<string, string[]>, from: string, to: string): string[] | undefined {
  const queue = [from];
  const previous = new Map<string, string | undefined>([[from, undefined]]);
  let head = 0;
  while (head < queue.length) {
    const id = queue[head++];
    for (const next of outgoing.get(id) ?? []) {
      if ((id === from && next === to) || previous.has(next)) continue;
      previous.set(next, id);
      if (next === to) {
        const path = [next];
        let current: string | undefined = next;
        while ((current = previous.get(current)) !== undefined) path.push(current);
        path.reverse();
        return path;
      }
      queue.push(next);
    }
  }
  return undefined;
}

function dependencyDagOutgoing(graph: Graph): Map<string, string[]> | undefined {
  const ids = new Set(graph.nodes.map(node => node.id));
  if (ids.size !== graph.nodes.length) return undefined;
  const degrees = new Map<string, number>(graph.nodes.map(node => [node.id, 0]));
  const outgoing = new Map<string, string[]>(graph.nodes.map(node => [node.id, []]));
  const seenPairs = new Map<string, Set<string>>();
  for (const edge of graph.edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to) || edge.from === edge.to) return undefined;
    let targets = seenPairs.get(edge.from);
    if (!targets) {
      targets = new Set();
      seenPairs.set(edge.from, targets);
    }
    if (targets.has(edge.to)) return undefined;
    targets.add(edge.to);
    if (edge.feedback) continue;
    degrees.set(edge.to, (degrees.get(edge.to) ?? 0) + 1);
    outgoing.get(edge.from)!.push(edge.to);
  }
  const ready = Array.from(degrees.entries()).filter(([, degree]) => degree === 0).map(([id]) => id);
  let head = 0;
  while (head < ready.length) {
    const id = ready[head++];
    for (const next of outgoing.get(id) ?? []) {
      const remaining = degrees.get(next)! - 1;
      degrees.set(next, remaining);
      if (remaining === 0) ready.push(next);
    }
  }
  return head === ids.size ? outgoing : undefined;
}

function pruneRedundantEdges(graph: Graph): { from: string; to: string; path: string[] }[] {
  const outgoing = dependencyDagOutgoing(graph);
  if (!outgoing) return [];
  // In a finite DAG, direct edge u → v is redundant iff v is reachable in >= 1
  // step from some direct dependency neighbor of u.
  const redundantTargets = new Map<string, Set<string>>();
  for (const [source, neighbors] of outgoing) {
    if (neighbors.length <= 1) continue;
    const indirectlyReachable = new Set<string>();
    const expanded = new Set<string>();
    const queue = neighbors.slice();
    let head = 0;
    while (head < queue.length) {
      const current = queue[head++];
      if (expanded.has(current)) continue;
      expanded.add(current);
      for (const next of outgoing.get(current) ?? []) {
        if (!indirectlyReachable.has(next)) {
          indirectlyReachable.add(next);
          queue.push(next);
        }
      }
    }
    if (indirectlyReachable.size > 0) {
      redundantTargets.set(source, indirectlyReachable);
    }
  }
  if (redundantTargets.size === 0) return [];
  const removed: { from: string; to: string }[] = [];
  const kept: Graph["edges"] = [];
  for (const edge of graph.edges) {
    if (!edge.feedback && redundantTargets.get(edge.from)?.has(edge.to)) {
      removed.push({ from: edge.from, to: edge.to });
    } else {
      kept.push(edge);
    }
  }
  if (removed.length === 0) return [];
  graph.edges = kept;
  // Recompute alternate paths against the final reduced graph in sorted
  // neighbor order so every edge cited in the explanation exists in the saved
  // topology and matches the compiler's deterministic shortest path.
  const keptOutgoing = new Map<string, string[]>();
  for (const edge of kept) {
    if (edge.feedback) continue;
    let list = keptOutgoing.get(edge.from);
    if (!list) {
      list = [];
      keptOutgoing.set(edge.from, list);
    }
    list.push(edge.to);
  }
  for (const list of keptOutgoing.values()) list.sort();
  return removed.map(edge => ({
    ...edge,
    path: shortestDependencyPath(keptOutgoing, edge.from, edge.to) ?? [edge.from, edge.to],
  }));
}

export default function piNPlanner(pi: ExtensionAPI) {
  const graphPath = process.env.PI_N_GRAPH_PATH!;
  const feedbackEnabled = process.env.PI_N_FEEDBACK_ENABLED === "true";
  // Capture the turn-scoped internal backend RPC credentials once and remove
  // them from process.env so child bash commands never inherit the token.
  const rpcUrl = process.env.PI_N_PLANNER_RPC_URL || "";
  const rpcToken = process.env.PI_N_PLANNER_RPC_TOKEN || "";
  if (rpcUrl) delete process.env.PI_N_PLANNER_RPC_URL;
  if (rpcToken) delete process.env.PI_N_PLANNER_RPC_TOKEN;
  const hasBackendRpc = Boolean(rpcUrl && rpcToken);
  // Runtime-owned constraint: node ids this run may not remove because their
  // results are already published. Graph structure cannot express it, so the
  // server passes it beside the graph and the edit is rejected where the
  // Planner can still react instead of failing the commit afterwards.
  const initialUnremovableNodes: string[] = JSON.parse(process.env.PI_N_UNREMOVABLE_NODES || '[]');
  async function callBackendRpc(endpoint: "read_graph" | "edit_graph", payload: unknown, signal?: AbortSignal): Promise<{ ok: boolean; status: number; body?: JsonRecord; error?: string }> {
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) controller.abort();
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 10000);
    timer.unref();
    try {
      const response = await fetch(`${rpcUrl}/${endpoint}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rpcToken}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const text = await response.text();
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch {
        return { ok: false, status: response.status, error: `Backend planner RPC returned invalid JSON (status ${response.status}).` };
      }
      if (!isRecord(parsed)) {
        return { ok: false, status: response.status, error: "Backend planner RPC returned an invalid response object." };
      }
      if (!response.ok) {
        return { ok: false, status: response.status, body: parsed, error: typeof parsed.error === "string" ? parsed.error : `Backend planner RPC failed with status ${response.status}.` };
      }
      return { ok: true, status: response.status, body: parsed };
    } catch (error) {
      if (signal?.aborted) throw new Error("Operation aborted");
      if (timedOut) return { ok: false, status: 0, error: "Backend planner RPC timed out after 10000 ms." };
      return { ok: false, status: 0, error: (error as Error)?.message || "Backend planner RPC request failed." };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
  // Only read_graph returns graph contents. Mutations follow Pi's native tools:
  // concise feedback, with structured local effects/diagnostics for UI and logs.
  const outputFilePath = (tool: MutationTool | "read_graph") => join(dirname(graphPath),
    tool === "read_graph" ? `planner-graph-snapshot-${randomUUID()}.json` : `planner-${tool}-result-${randomUUID()}.txt`,
  ).replaceAll("\\", "/");
  const outputNotice = (path: string, truncation: ReturnType<typeof truncateHead>, text: string) => {
    // Pi's read-style head ranges with bash's full-output file handoff. Graph
    // tools have no offset parameter; further inspection uses read or bash.
    if (truncation.firstLineExceedsLimit) {
      const lineSize = formatSize(Buffer.byteLength(text.split("\n", 1)[0], "utf8"));
      return `[Line 1 is ${lineSize}, exceeds ${formatSize(truncation.maxBytes)} limit. Full output: ${path}]`;
    }
    const limit = truncation.truncatedBy === "bytes" ? ` (${formatSize(truncation.maxBytes)} limit)` : "";
    return `[Showing lines 1-${truncation.outputLines} of ${truncation.totalLines}${limit}. Full output: ${path}]`;
  };
  // Prepare output before publishing the candidate: a report-write failure must
  // never turn an already-committed edit into an apparent rejection/rollback.
  const result = (tool: MutationTool, text: string, details: GraphToolDetails, isError = false, rerunRisk?: number) => {
    const truncation = truncateHead(text);
    if (!truncation.truncated) return { content: [{ type: "text" as const, text }], details };
    const fullOutputPath = outputFilePath(tool);
    try {
      writeFileSync(fullOutputPath, text, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        try { unlinkSync(fullOutputPath); } catch { /* Clean up a partial report. */ }
      }
      throw error;
    }
    // Pin status and bounded cumulative risk outside the truncated body. A long
    // node id or diagnostic must not hide either; affected-node lists stay in it.
    const status = isError
      ? "Edit rejected. The graph is unchanged. Earlier successful edits remain."
      : "The edit succeeded.";
    const risk = rerunRisk === undefined ? ""
      : `\nWarning: The current draft will invalidate and rerun ${rerunRisk} finished ${rerunRisk === 1 ? "node" : "nodes"} because it changes their tasks or execution inputs. Nodes with changed tasks use the new tasks; other affected nodes use their original tasks and the latest workspace after dependencies complete. See the full output for grouped node lists.`;
    const preview = truncation.content || truncateLine(text.split("\n", 1)[0], 512).text;
    return {
      content: [{ type: "text" as const, text: `${status}${risk}\n\n${preview}\n\n${outputNotice(fullOutputPath, truncation, text)}` }],
      // Do not put the unbounded report back into details. Small results retain
      // their ordinary structured messages; overflow results carry a file link.
      details: {
        ...(details.diagnosticCodes ? { diagnosticCodes: [...new Set(details.diagnosticCodes)] } : {}),
        truncation, fullOutputPath,
      } as GraphToolDetails,
    };
  };
  // Both the local compiler and the RPC report the same effects. Never put
  // unbounded warnings, notes or identifiers back into an overflow result.
  const editSuccess = (summary: string, warnings: string[], notes: string[], rerunRisk?: number) => {
    const effects = {
      ...(warnings.length ? { warnings } : {}),
      ...(notes.length ? { notes } : {}),
    };
    const text = [summary, ...warnings.map(warning => `Warning: ${warning}`), ...notes].join("\n");
    const report = result("edit_graph", text, effects, false, rerunRisk);
    const { fullOutputPath } = report.details;
    const structuredContent: Static<typeof editOutputSchema> = {
      ...(fullOutputPath
        ? { summary: truncateLine(summary, 512).text, truncated: true, full_output_path: fullOutputPath }
        : { summary, truncated: false, ...effects }),
      ...(rerunRisk !== undefined ? { rerun_count: rerunRisk } : {}),
    };
    return { ...report, structuredContent };
  };
  const discardReport = (details: GraphToolDetails) => {
    if (details.fullOutputPath) {
      try { unlinkSync(details.fullOutputPath); } catch { /* Best-effort cleanup of an unpublished result. */ }
    }
  };
  // No structuredContent on rejection or lost acknowledgement: Code Mode
  // must throw instead of letting the script continue as if the edit applied.
  const rejection = (tool: MutationTool, diagnostics: Diagnostic[], relatedFailures: FailedNodeCall[] = []) => {
    const messages = diagnostics.map(diagnostic => diagnosticText(diagnostic, feedbackEnabled));
    const text = messages.join("\n");
    const related = relatedFailures.map(({ nodeId, toolCallId }) =>
      `Earlier edit_graph call ${JSON.stringify(toolCallId)} failed to create node ${JSON.stringify(nodeId)}; this endpoint is still absent.`);
    const diagnosticCodes = diagnostics.map(diagnostic => diagnostic.code);
    try {
      return {
        ...result(tool, [
          text.endsWith("The graph is unchanged.") ? text : `${text}\nThe graph is unchanged.`,
          ...related,
          "Earlier successful edits remain.",
        ].join("\n"), {
          diagnostics: messages, diagnosticCodes,
          ...(relatedFailures.length ? { relatedFailures } : {}),
        }, true),
        isError: true,
      };
    } catch (error) {
      // The edit was already rejected. Keep that fact and the primary reason
      // visible even when the full diagnostic report cannot be persisted.
      const summary = truncateLine(text.split("\n", 1)[0], 512).text;
      const reportError = `Cannot save the full diagnostic report: ${(error as NodeJS.ErrnoException).code ?? "file write failed"}.`;
      return {
        content: [{ type: "text" as const, text: `Edit rejected. The graph is unchanged. Earlier successful edits remain.\n${summary}\n${reportError}` }],
        details: { diagnostics: [summary, reportError], diagnosticCodes: [...new Set([...diagnosticCodes, "graph-report"])] },
        isError: true,
      };
    }
  };

  // Planner's custom preamble replaces Pi's generated rules. Restore Code Mode's
  // guidance after tool activation (including MCP auto-activation), for requests only.
  pi.on("context_with_system", ({ messages }) => {
    if (!pi.getActiveTools().includes("codemode")) return;
    const guidelines = pi.getAllTools().find(tool => tool.name === "codemode")?.promptGuidelines;
    if (!guidelines?.length) return;
    let changed = false;
    const projected = messages.map(message => {
      if (message.role !== "system" || !message.sections?.preamble) return message;
      const { preamble, rules } = message.sections;
      const missing = guidelines.filter(rule => !preamble.includes(rule) && !rules?.includes(rule));
      if (!missing.length) return message;
      const bullets = missing.map(rule => `- ${rule}`).join("\n");
      const end = preamble.lastIndexOf("</rules>");
      const updated = end < 0
        ? `${preamble}\n\n<rules>\n${bullets}\n</rules>`
        : `${preamble.slice(0, end).trimEnd()}\n${bullets}\n${preamble.slice(end)}`;
      changed = true;
      return { ...message, sections: { ...message.sections, preamble: updated } };
    });
    return changed ? { messages: projected } : undefined;
  });

  // Pi reports finalized calls even when argument validation prevented execute().
  // Remember only identifiable node targets within this assistant turn. Never
  // infer a dependency on the last error, parse compiler prose, or retain tasks.
  const pendingNodes = new Map<string, NodeEdit[]>();
  const failedNodes = new Map<string, FailedNodeCall>();
  pi.on("turn_start", () => { pendingNodes.clear(); failedNodes.clear(); });
  pi.on("tool_execution_start", event => {
    if (event.toolName !== "edit_graph") return;
    try {
      const edits = graphArguments(event.args)?.nodes;
      if (!Array.isArray(edits)) return;
      // Keep only identity and deletion intent, never tasks or raw arguments.
      pendingNodes.set(event.toolCallId, edits.flatMap(edit => {
        const intent = nodeIntent(edit);
        return intent ? [intent] : [];
      }));
    } catch { /* Ambiguous/invalid targets cannot explain a later missing endpoint. */ }
  });
  pi.on("tool_execution_end", event => {
    if (event.toolName !== "edit_graph") return;
    const edits = pendingNodes.get(event.toolCallId);
    pendingNodes.delete(event.toolCallId);
    for (const edit of edits ?? []) {
      if (!event.isError) failedNodes.delete(edit.id);
      else if (!edit.delete) failedNodes.set(edit.id, { nodeId: edit.id, toolCallId: event.toolCallId });
    }
  });
  // Runtime publishes one live committed-graph snapshot per tool start. The
  // filename is bounded even for provider ids containing separators or very
  // long strings; the response also carries the full id to detect collisions.
  function revisionContextPath(id: string): string {
    let hash = 0xcbf29ce484222325n;
    for (const byte of Buffer.from(id, "utf8")) {
      hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
    }
    return `${graphPath}.impact-${hash.toString(16).padStart(16, "0")}.json`;
  }
  // Without Backend RPC, the server provides the requested Runtime snapshot
  // at tool start. A missing snapshot must not be mistaken for a fresh graph.
  async function plannerToolSnapshot(id: string, field: "revisionContext" | "nodeStatuses", signal?: AbortSignal): Promise<JsonRecord | undefined> {
    if (!process.env.PI_N_PLANNER_RUN_ID) return;
    const path = revisionContextPath(id);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("Operation aborted");
      try {
        const value: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (isRecord(value) && value.toolCallId === id) {
          const snapshot = value[field];
          if (isRecord(snapshot)) {
            try { unlinkSync(path); } catch { }
            return value;
          }
        }
      } catch { }
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    throw new Error("Timed out waiting for the runtime's graph snapshot. Retry the call. The graph is unchanged.");
  }
  function readCandidate(): Graph {
    let graph: unknown;
    try {
      graph = JSON.parse(readFileSync(graphPath, "utf8"));
    } catch (error) {
      const reason = error instanceof SyntaxError ? "invalid JSON"
        : (error as NodeJS.ErrnoException).code ?? "unreadable file";
      throw new Error(`Cannot read the current planning candidate: ${reason}.`);
    }
    // Check the stored shape, not topology: even an invalid graph must remain
    // inspectable. Reading never invokes the compiler or repairs saved data.
    if (!isRecord(graph) || !Object.keys(graph).every(key => key === "nodes" || key === "edges")
      || !Array.isArray(graph.nodes) || !graph.nodes.every(node => isRecord(node) && Object.keys(node).every(key => key === "id" || key === "task" || key === "isolatedWorkspace")
        && typeof node.id === "string" && typeof node.task === "string" && (node.isolatedWorkspace === undefined || typeof node.isolatedWorkspace === "boolean"))
      || !Array.isArray(graph.edges) || !graph.edges.every(edge => isRecord(edge) && Object.keys(edge).every(key => key === "from" || key === "to" || key === "feedback")
        && typeof edge.from === "string" && typeof edge.to === "string" && typeof edge.feedback === "boolean")) {
      throw new Error("Cannot read the current planning candidate: invalid Graph IR structure.");
    }
    return graph as Graph;
  }
  // Same-directory replacement publishes a complete candidate to external
  // preview readers too. Never truncate the authoritative file or unlink it
  // before rename; a failed write/rename leaves the previous candidate intact.
  function saveCandidate(graph: Graph) {
    const temporary = `${graphPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(graph), { flag: "wx", mode: 0o600 });
      replaceCandidate(temporary, graphPath);
    } finally {
      try { unlinkSync(temporary); } catch { /* Renamed or best-effort cleanup after failure. */ }
    }
  }
  // The host creates this manifest only for an admitted review attempt.
  // Keep the tool available to headless Planner sessions without an HTTP port.
  const requirementsPath = graphPath + ".requirements";
  if (existsSync(requirementsPath)) {
    // Pi restores tools removed by an intervening ordinary turn as inactive.
    // Only this admitted review owns the manifest and needs its tool back.
    pi.on("session_start", () => {
      const active = pi.getActiveTools();
      if (!active.includes("review_goals") && pi.getAllTools().some(tool => tool.name === "review_goals")) {
        pi.setActiveTools([...active, "review_goals"]);
      }
    });
    const { planningId, executionId, items } = JSON.parse(readFileSync(requirementsPath, "utf8")) as {
      planningId: string; executionId: string; items: { id: string; source: string; text: string; imageIndex?: number }[];
    };
    const requirements = items.map(({ id, source, text, imageIndex }) => ({
      id, source, text, ...(imageIndex !== undefined ? { imageIndex } : {}),
    }));
    pi.registerTool(defineTool({
      name: "review_goals", label: "Review requirements",
      description: "Read the user's original requirements with {}. After verifying the delivered work and making any graph edits, "
        + "submit observations for every listed ID exactly once. imageIndex identifies an image on that user message (zero-based). "
        + "Inspect the original image, or mark it unverified if unavailable. Cite the file, check or observed behavior, or explain the evidence gap.",
      parameters: Type.Object({
        observations: Type.Optional(Type.Array(Type.Object({
          id: Type.String(),
          verdict: Type.Union([Type.Literal("passed"), Type.Literal("failed"), Type.Literal("unverified")]),
          evidence: Type.String({ description: "Concrete evidence or reason verification was not possible (up to 4096 UTF-8 bytes)." }),
        }, { additionalProperties: false }))),
      }, { additionalProperties: false }),
      outputSchema: Type.Union([
        Type.Object({ items: Type.Array(Type.Object({ id: Type.String(), source: Type.String(), text: Type.String(), imageIndex: Type.Optional(Type.Number()) })) }),
        Type.Object({ submitted: Type.Number() }),
      ]),
      async execute(_id, { observations }, signal) {
        return withFileMutationQueue(graphPath, async () => {
          if (signal?.aborted) throw new Error("Operation aborted");
          if (observations === undefined) {
            const result = { items: requirements };
            return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: {}, structuredContent: result };
          }
          const pending = new Set(requirements.map(item => item.id));
          for (const { id, evidence } of observations) {
            if (!pending.delete(id)) throw new Error("Unknown or duplicate requirement. Read review_goals({}) again.");
            if (!evidence.trim() || Buffer.byteLength(evidence) > 4096) throw new Error("Evidence must contain 1–4096 bytes.");
          }
          if (pending.size || !observations.length) throw new Error("Submit one observation per requirement.");
          const path = graphPath + ".verdicts";
          const temporary = path + "." + randomUUID();
          try {
            const receipt = JSON.stringify({ planningId, executionId, graph: readCandidate(), observations });
            writeFileSync(temporary, receipt, { flag: "wx", mode: 0o600 });
            replaceCandidate(temporary, path);
          } finally {
            try { unlinkSync(temporary); } catch { /* Renamed or best-effort cleanup. */ }
          }
          const result = { submitted: observations.length };
          return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: {}, structuredContent: result };
        });
      },
    }));
  }

  const overview = Type.Object({
    nodes: Type.Array(nodeSummary),
    edges: Type.Array(feedbackEnabled ? Type.Object({ ...edgeEndpoints, feedback: Type.Boolean() }) : Type.Object(edgeEndpoints)),
  });
  type GraphRead = Static<typeof overview> | Static<typeof nodeDetail>;
  pi.registerTool(defineTool({
    name: "read_graph", label: "Read graph",
    outputSchema: Type.Union([
      overview,
      nodeDetail,
      Type.Object({ truncated: Type.Literal(true), full_output_path: Type.String(), output: Type.String() }),
    ]),
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    description:
      "Read the graph you have planned as JSON. Returns edges and each node's id, status and isolatedWorkspace by default."
      + " Use node_id to read one node with its full task instead."
      + " Status is read-only: waiting (for dispatch or dependencies), running (execution in progress),"
      + " awaiting_integration (finished, not yet integrated into the source workspace), completed (integrated), paused (interrupted), or failed.",
    parameters: Type.Object({
      node_id: Type.Optional(Type.String({ description: "id of the node to inspect (omit for the graph overview)" })),
    }, { additionalProperties: false }),
    async execute(id, { node_id }, signal): Promise<AgentToolResult<GraphToolDetails>> {
      return withFileMutationQueue(graphPath, async () => {
        if (signal?.aborted) throw new Error("Operation aborted");
        let projected: GraphRead;
        if (hasBackendRpc) {
          const rpc = await callBackendRpc("read_graph", { node_id }, signal);
          if (signal?.aborted) throw new Error("Operation aborted");
          if (!rpc.ok || rpc.body?.ok !== true) {
            throw new Error(rpc.error || "Cannot read the current planning candidate.");
          }
          if (node_id !== undefined) {
            const { status, task, isolatedWorkspace } = rpc.body;
            if (typeof status !== "string" || typeof task !== "string" || typeof isolatedWorkspace !== "boolean") {
              throw new Error("Backend planner RPC returned an invalid node.");
            }
            projected = { status, task, ...workspaceField(isolatedWorkspace) };
          } else {
            const { nodes, edges } = rpc.body;
            if (!Array.isArray(nodes) || !Array.isArray(edges)
              || !nodes.every((node): node is Static<typeof nodeSummary> => isRecord(node) && typeof node.id === "string" && typeof node.status === "string"
                && typeof node.isolatedWorkspace === "boolean")) {
              throw new Error("Backend planner RPC returned an invalid graph overview.");
            }
            projected = {
              nodes: nodes.map(({ id, status, isolatedWorkspace }) => ({ id, status, ...workspaceField(isolatedWorkspace) })),
              edges: edges.map(edge => {
                if (!isRecord(edge) || typeof edge.from !== "string" || typeof edge.to !== "string"
                  || (feedbackEnabled ? typeof edge.feedback !== "boolean" : edge.feedback !== undefined)) {
                  throw new Error("Backend planner RPC returned an invalid graph edge.");
                }
                const { from, to, feedback } = edge;
                return typeof feedback === "boolean" ? { from, to, feedback } : { from, to };
              }),
            };
          }
        } else {
          const { nodes, edges } = readCandidate();
          const node = node_id === undefined ? undefined : nodes.find(node => node.id === node_id);
          if (node_id !== undefined && !node) {
            throw new Error(`Node ${JSON.stringify(node_id)} does not exist in the current planning candidate.`);
          }
          const snapshot = await plannerToolSnapshot(id, "nodeStatuses", signal);
          const statuses = snapshot?.nodeStatuses as JsonRecord | undefined;
          if (signal?.aborted) throw new Error("Operation aborted");
          const statusOf = (id: string) => {
            const status = statuses?.[id];
            return typeof status === "string" ? status : "waiting";
          };
          projected = node ? { status: statusOf(node.id), task: node.task, ...workspaceField(node.isolatedWorkspace) } : {
            nodes: nodes.map(({ id, isolatedWorkspace }) => ({ id, status: statusOf(id), ...workspaceField(isolatedWorkspace) })),
            edges: feedbackEnabled ? edges
              : edges.filter(edge => !edge.feedback).map(({ from, to }) => ({ from, to })),
          };
        }
        if ("nodes" in projected && projected.nodes.length === 0 && projected.edges.length === 0) {
          return { content: [{ type: "text", text: "The graph is currently empty." }], details: {}, structuredContent: projected };
        }
        const text = JSON.stringify(projected, null, 2);
        const truncation = truncateHead(text);
        if (truncation.truncated) {
          // Follow Pi's large-output convention, not a second live graph mirror.
          // This per-read snapshot lives with the planning attempt, outside project
          // snapshots; editing it can never modify the authoritative candidate.
          const fullOutputPath = outputFilePath("read_graph");
          writeFileSync(fullOutputPath, text, { flag: "wx", mode: 0o600 });
          return {
            content: [{ type: "text", text: `${truncation.content}\n\n${outputNotice(fullOutputPath, truncation, text)}` }],
            details: { truncation, fullOutputPath },
            structuredContent: { truncated: true, full_output_path: fullOutputPath, output: truncation.content },
          };
        }
        return { content: [{ type: "text", text }], details: {}, structuredContent: projected };
      });
    },
  }));
  // Compilation must yield to Pi's abort/RPC events. Keep the queue until the
  // child closes, including cancellation, timeout, early exit and output overflow.
  function compileCandidate(input: string, signal?: AbortSignal): Promise<{ status: number | null; stdout: string; stderr: string; error?: Error }> {
    return new Promise(resolve => {
      const child = spawn(process.env.PI_N_COMPILER_PATH!, ["--compile"], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let error: Error | undefined;
      let outputBytes = 0;
      let settled = false;
      const finish = (status: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
        resolve({ status, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"), error });
      };
      const stop = (reason: Error) => {
        error ??= reason;
        child.kill("SIGKILL");
      };
      const collect = (target: Buffer[], chunk: Buffer) => {
        if (error) return;
        outputBytes += chunk.length;
        if (outputBytes > 1024 * 1024) stop(new Error("Compiler output exceeded 1 MiB."));
        else target.push(chunk);
      };
      child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk));
      child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk));
      child.on("error", reason => {
        error ??= reason;
        if (child.pid === undefined) finish(null);
      });
      child.stdin.on("error", stop);
      const abort = () => stop(new Error("Operation aborted"));
      const timeout = setTimeout(() => stop(new Error("Compiler timed out after 10000 ms.")), 10000);
      timeout.unref();
      child.once("close", finish);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      else child.stdin.end(input);
    });
  }
  // The shared engine policy owns file read/bash and their stable path view.
  // Graph reads and edits share Pi's native file-mutation queue, even for direct
  // SDK callers that bypass agent-loop scheduling. Hold it through revision
  // waits and compilation, including cancellation/failure.
  function mutate(tool: MutationTool, id: string, signal: AbortSignal | undefined, change: (graph: Graph) => Change | Diagnostic[], endpoints: readonly string[] = []) {
    return withFileMutationQueue(graphPath, async () => {
      const throwIfAborted = () => {
        if (signal?.aborted) throw new Error("Operation aborted");
      };
      throwIfAborted();
      const snapshot = await plannerToolSnapshot(id, "revisionContext", signal);
      const revision = snapshot?.revisionContext;
      // Running source writers and newly delivered results can become protected mid-turn.
      const unremovableNodes = snapshot?.unremovableNodes ?? initialUnremovableNodes;
      throwIfAborted();
      const previousGraph = readCandidate();
      const graph = structuredClone(previousGraph);
      const rejected = (diagnostics: Diagnostic[]) => rejection(tool, diagnostics,
        diagnostics.some(diagnostic => diagnostic.code === "E204")
          ? [...new Set(endpoints)].filter(endpoint => !graph.nodes.some(node => node.id === endpoint))
            .flatMap(endpoint => failedNodes.has(endpoint) ? [failedNodes.get(endpoint)!] : [])
          : []);
      const changed = change(graph);
      if (Array.isArray(changed)) return rejected(changed);
      const checked = await compileCandidate(JSON.stringify({ graph, previousGraph, finalCheck: false, unremovableNodes, ...(revision ? { revisionContext: revision } : {}) }), signal);
      throwIfAborted();
      if (checked.error || checked.status !== 0) return rejected([{ code: "compiler-unavailable", message: checked.error?.message || checked.stderr || `Compiler exited with status ${checked.status}` }]);
      let output: unknown;
      try { output = JSON.parse(checked.stdout); }
      catch { return rejected([{ code: "compiler-response", message: "Compiler returned invalid JSON." }]); }
      if (!isRecord(output)) return rejected([{ code: "compiler-response", message: "Compiler returned an invalid response object." }]);
      const diagnostics = output.diagnostics ?? [];
      if (!Array.isArray(diagnostics) || !diagnostics.every(isDiagnostic)) {
        return rejected([{ code: "compiler-response", message: "Compiler returned invalid diagnostics." }]);
      }
      if (diagnostics.length) {
        return rejected(diagnostics);
      }
      const plan = output.plan;
      const stringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string");
      if (!isRecord(plan) || Object.keys(plan).some(key => !["executionBatches", "rootNodes", "terminals", "warnings"].includes(key))
        || !Array.isArray(plan.executionBatches) || !plan.executionBatches.every(stringList)
        || !stringList(plan.rootNodes) || !stringList(plan.terminals)) {
        return rejected([{ code: "compiler-response", message: "Compiler returned no valid plan." }]);
      }
      if (!Array.isArray(output.mutationWarnings) || !output.mutationWarnings.every(isDiagnostic)
        || !stringList(plan.warnings)) {
        return rejected([{ code: "compiler-response", message: "Compiler returned invalid warnings." }]);
      }
      // Risk counts are structured Runtime evidence, never warning-prose parsing.
      const hasRerunRisk = output.mutationWarnings.some(warning => warning.code === "W304");
      let rerunRisk: number | undefined;
      if (hasRerunRisk || output.revisionImpact !== undefined) {
        const impact = output.revisionImpact;
        if (!isRecord(impact) || typeof impact.rerunCount !== "number"
          || !Number.isSafeInteger(impact.rerunCount) || impact.rerunCount <= 0 || !hasRerunRisk) {
          return rejected([{ code: "compiler-response", message: "Compiler returned invalid revision impact." }]);
        }
        rerunRisk = impact.rerunCount;
      }
      // Compare advisory facts with the saved candidate, not a session cache.
      // W304 remains cumulative against the runtime's committed graph.
      const warnings = output.mutationWarnings
        .filter(warning => warning.code !== "W303" && (feedbackEnabled || warning.code !== "W302"))
        .map(warning => warning.message);
      const notes = changed.notes ?? [];
      throwIfAborted();
      let response;
      try {
        // Keep cumulative risk and advisory warnings ahead of local-effect
        // note sections without splitting a note header from its edge list.
        response = editSuccess(changed.summary, warnings, notes, rerunRisk);
      } catch (error) {
        return rejected([{ code: "graph-report", message: `Cannot save the operation report: ${(error as NodeJS.ErrnoException).code ?? "file write failed"}.` }]);
      }
      try {
        throwIfAborted();
        saveCandidate(graph);
      } catch (error) {
        discardReport(response.details);
        if (signal?.aborted) throw error;
        return rejected([{ code: "graph-write", message: `Cannot save the planning candidate: ${(error as NodeJS.ErrnoException).code ?? "file replacement failed"}.` }]);
      }
      return response;
    });
  }
  const nodeSchema = Type.Object({
    id: Type.String(),
    task: Type.Optional(Type.String({ description: "Complete non-empty task (required for new nodes)" })),
    isolatedWorkspace: Type.Optional(Type.Boolean({ description: "Set for each new node: true for an isolated workspace, false to share the source workspace." })),
    delete: Type.Optional(Type.Boolean()),
  }, { additionalProperties: false });
  // Compose complete schemas so feedback stays optional in TypeBox's inference.
  const edgeSchema = Type.Object({
    ...edgeEndpoints,
    feedback: Type.Optional(Type.Boolean()),
    delete: Type.Optional(Type.Boolean()),
  }, { additionalProperties: false });
  pi.registerTool(defineTool({
    name: "edit_graph", label: "Edit graph",
    executionMode: "sequential",
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    description:
      "Create, replace, or delete nodes and edges. Only one edge per ordered pair. For dependencies, `to` waits for `from` to finish."
      + (feedbackEnabled ? " With feedback: true, the `from` node can optionally send a feedback message to the `to` node, which must be an ancestor of the `from` node. Each feedback source has at most one target. When feedback is sent, the target resumes its own context with the source's completed workspace and feedback. Once their dependencies finish, the source and other previously run descendants recheck their tasks in their own contexts using the updated workspace." : "")
      + " Changing tasks, isolatedWorkspace or inputs reruns affected nodes."
      + " Replacements overwrite the full task or existing edge. Deleting a node removes its incident edges. List each node id and ordered pair once. Edges may reference nodes created in the same batch.",
    parameters: Type.Object({
      nodes: Type.Optional(Type.Array(nodeSchema)),
      edges: Type.Optional(Type.Array(feedbackEnabled ? edgeSchema : Type.Omit(edgeSchema, ["feedback"], { additionalProperties: false }))),
    }, { additionalProperties: false }),
    outputSchema: editOutputSchema,
    prepareArguments: graphArguments,
    async execute(id, parameters, signal) {
      const nodes: NodeEdit[] = parameters.nodes ?? [];
      const edges: EdgeEdit[] = parameters.edges ?? [];
      if (nodes.length + edges.length === 0) throw new Error("edit_graph requires at least one node or edge edit.");
      if (hasBackendRpc) {
        return withFileMutationQueue(graphPath, async () => {
          if (signal?.aborted) throw new Error("Operation aborted");
          const endpoints = edges.flatMap(edit => [edit.from, edit.to]);
          const rpc = await callBackendRpc("edit_graph", { nodes, edges }, signal);
          if (signal?.aborted) throw new Error("Operation aborted");
          // A lost/malformed acknowledgement is not a rejected edit. The
          // candidate may already have been atomically replaced by the server.
          const unconfirmed = (reason: string) => {
            pendingNodes.delete(id); // not evidence that these node creations failed
            return {
              content: [{ type: "text" as const, text: `${reason}\nEdit outcome unknown. Use read_graph to check the current candidate before retrying.` }],
              details: { diagnosticCodes: ["edit-outcome-unknown"] },
              isError: true,
            };
          };
          if (!rpc.body || (!rpc.ok && rpc.body.ok !== false)) {
            return unconfirmed(rpc.error || "Backend planner RPC unavailable.");
          }
          const body = rpc.body;
          if (body.ok === false) {
            const diagnostics = Array.isArray(body.diagnostics) && body.diagnostics.every(isDiagnostic)
              ? body.diagnostics
              : [{ code: "compiler-response", message: typeof body.error === "string" ? body.error : "Backend planner RPC returned invalid diagnostics." }];
            const existingIds = new Set(Array.isArray(body.existingNodeIds) ? body.existingNodeIds.filter((item): item is string => typeof item === "string") : []);
            const related = diagnostics.some(diagnostic => diagnostic.code === "E204")
              ? [...new Set(endpoints)].filter(endpoint => !existingIds.has(endpoint))
                .flatMap(endpoint => failedNodes.has(endpoint) ? [failedNodes.get(endpoint)!] : [])
              : [];
            return rejection("edit_graph", diagnostics, related);
          }
          const stringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string");
          if (body.ok !== true || typeof body.summary !== "string" || !stringList(body.warnings) || !stringList(body.notes)) {
            return unconfirmed("Backend planner RPC returned an invalid acknowledgement.");
          }
          const rerunRisk = typeof body.rerunRisk === "number" && Number.isSafeInteger(body.rerunRisk) && body.rerunRisk > 0
            ? body.rerunRisk
            : undefined;
          try {
            return editSuccess(body.summary, body.warnings, body.notes, rerunRisk);
          } catch (error) {
            // The RPC already committed the candidate atomically on disk; never
            // claim the graph is unchanged if writing an overflow report fails.
            const preview = truncateLine(body.summary, 512).text;
            const reportError = `Cannot save the full operation report: ${(error as NodeJS.ErrnoException).code ?? "file write failed"}.`;
            return {
              content: [{ type: "text" as const, text: `The edit succeeded.\n${preview}\n${reportError}` }],
              details: {},
              structuredContent: {
                summary: preview, truncated: true, full_output_error: reportError,
                ...(rerunRisk !== undefined ? { rerun_count: rerunRisk } : {}),
              } satisfies Static<typeof editOutputSchema>,
            };
          }
        });
      }
      return mutate("edit_graph", id, signal, graph => {
        const duplicates = [
          ...duplicateTargets("node", nodes.map(edit => JSON.stringify(edit.id))),
          ...duplicateTargets("edge", edges.map(edit => JSON.stringify([edit.from, edit.to]))),
        ];
        if (duplicates.length) return duplicates;
        const missing: Diagnostic[] = [];
        for (const edit of nodes) {
          if (edit.delete && !graph.nodes.some(node => node.id === edit.id)) {
            missing.push({ code: "not-found", message: `Node ${JSON.stringify(edit.id)} does not exist; nothing to delete.` });
          }
        }
        // Resolve deletion targets against the saved graph, before cascades.
        // Explicit edge deletion plus deletion of its endpoint is not an error.
        // When Feedback is disabled, retained feedback edges are hidden from
        // read_graph and must not be silently deleted or overwritten.
        for (const edit of edges) {
          const existing = graph.edges.find(edge => edge.from === edit.from && edge.to === edit.to);
          if (edit.delete) {
            if (!existing || (!feedbackEnabled && existing.feedback)) {
              missing.push({ code: "not-found", message: `Edge ${JSON.stringify(edit.from)} → ${JSON.stringify(edit.to)} does not exist; nothing to delete.` });
            }
          } else if (!feedbackEnabled && existing?.feedback) {
            missing.push({
              code: "retained-constraint",
              message: `Edge ${JSON.stringify(edit.from)} → ${JSON.stringify(edit.to)} conflicts with a retained graph constraint and cannot be replaced here. Ask the user to repair the graph in the Graph IR editor. The graph is unchanged.`,
            });
          }
        }
        if (missing.length) return missing;
        const summaries: string[] = [];
        for (const edit of edges.filter(edit => edit.delete)) {
          applyEdge(graph, edit);
          summaries.push(`Successfully deleted edge ${JSON.stringify(edit.from)} → ${JSON.stringify(edit.to)}.`);
        }
        const removedEdges: Graph["edges"] = [];
        for (const edit of nodes) {
          const existed = graph.nodes.some(node => node.id === edit.id);
          removedEdges.push(...applyNode(graph, edit));
          summaries.push(`Successfully ${edit.delete ? "deleted" : existed ? "updated" : "created"} node ${JSON.stringify(edit.id)}.`);
        }
        for (const edit of edges.filter(edit => !edit.delete)) {
          const label = `${JSON.stringify(edit.from)} → ${JSON.stringify(edit.to)}`;
          const effect = applyEdge(graph, edit);
          if (effect.kind === "unchanged") summaries.push(`Edge ${label} already exists with these settings; no change.`);
          else if (effect.kind === "updated") summaries.push(`Successfully updated edge ${label}${feedbackEnabled ? ` (feedback: ${effect.previousFeedback} → ${edit.feedback ?? false})` : ""}.`);
          else summaries.push(`Successfully created edge ${label}${feedbackEnabled && edit.feedback ? " (feedback)" : ""}.`);
        }
        const pruned = pruneRedundantEdges(graph);
        const visibleRemovals = removedEdges.filter(edge => feedbackEnabled || !edge.feedback);
        const notes: string[] = [
          ...(visibleRemovals.length
            ? [`Removed ${visibleRemovals.length} incident ${visibleRemovals.length === 1 ? "edge" : "edges"}:`,
            ...visibleRemovals.map(edge => `${edge.from} → ${edge.to}${edge.feedback ? " (feedback)" : ""}`)]
            : []),
          ...(pruned.length
            ? [`Auto-removed ${pruned.length} redundant direct ${pruned.length === 1 ? "dependency" : "dependencies"} (already provided by indirect ${pruned.length === 1 ? "path" : "paths"}):`,
            ...pruned.map(edge => `${edge.from} → ${edge.to} (via ${edge.path.join(" → ")})`)]
            : []),
        ];
        const singlePrunedEdge = nodes.length === 0 && edges.length === 1 && !edges[0].delete && !edges[0].feedback
          && pruned.some(edge => edge.from === edges[0].from && edge.to === edges[0].to);
        return {
          summary: singlePrunedEdge
            ? `Edit succeeded; redundant direct ${pruned.length === 1 ? "dependency was" : "dependencies were"} automatically removed.`
            : summaries.length === 1 ? summaries[0] : `Successfully applied ${nodes.length} node edit(s) and ${edges.length} edge edit(s).`,
          notes,
        };
      }, edges.flatMap(edit => [edit.from, edit.to]));
    },
  }));
}

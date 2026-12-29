import { isRunPhase } from "../../src/lib/runPhases.generated";
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { GraphWorkbench } from "../../src/components/views/GraphWorkbench";
import { homeFixture, planningActivity, runFixture } from "./run-snapshot";
import { executionFixture } from "./execution";
import { fixtureGraphView } from "./graph-view";
import { workbenchDefaults } from "./workbench";
import { fixtureFileChangeSummary } from "./current-api.mjs";
import { defaultConfig, emptySnapshot, type Execution, type FileChangeItem, type OpenWorkspaceFileRequest, type Snapshot } from "../../src/types";
import { tokens } from "../../src/tokens";
import "../../src/styles.css";
import "../../src/styles-workbench.css";
import "../../src/styles-planning.css";

const config = { ...defaultConfig, repository: "/project", model: "test/model" };
const files: FileChangeItem[] = [
  { path: "src/components/Button.tsx", status: "modified", additions: 2, deletions: 1, source: "edit", owners: [{ kind: "task", value: "worker" }] },
  { path: "src/hooks/usePreview.ts", status: "added", additions: 24, deletions: 0, source: "write" , owners: [{ kind: "task", value: "worker" }] },
  { path: "src/legacy.ts", status: "deleted", additions: 0, deletions: 18, owners: [{ kind: "task", value: "worker" }] },
  { path: "docs/guide.md", oldPath: "docs/readme.md", status: "renamed", additions: 0, deletions: 0, owners: [{ kind: "planner" }] },
  { path: "src/styles/theme.css", status: "modified", additions: 6, deletions: 2, owners: [{ kind: "task", value: "worker" }] },
  { path: "src/components/a-very-long-file-name-for-a-small-conversation-pane.tsx", status: "modified", additions: 1, deletions: 1, owners: [{ kind: "task", value: "worker" }] },
];

const referenceFiles: FileChangeItem[] = [
  { path: "src/components/Chat.tsx", status: "modified", additions: 24, deletions: 8 },
  { path: "src/styles/chat.css", status: "modified", additions: 18, deletions: 10 },
  { path: "src/hooks/useChat.ts", status: "modified", additions: 0, deletions: 0 },
];

/** Enough rows to exceed the render cap without making the fixture unwieldy. */
const manyFiles: FileChangeItem[] = Array.from({ length: 1205 }, (_, index) => ({
  path: `src/generated/file-${String(index).padStart(4, "0")}.ts`,
  status: "modified" as const, additions: 1, deletions: 0,
}));

/** Mixed statuses and sizes to pin the added/deleted-first, lines-descending order. */
const mixedFiles: FileChangeItem[] = [
  { path: "src/mod-small.ts", status: "modified", additions: 1, deletions: 0 },
  { path: "src/added-large.ts", status: "added", additions: 40, deletions: 0 },
  { path: "src/deleted-small.ts", status: "deleted", additions: 0, deletions: 2 },
  { path: "src/added-small.ts", status: "added", additions: 3, deletions: 1 },
  { path: "src/mod-large.ts", status: "modified", additions: 30, deletions: 5 },
  { path: "src/deleted-large.ts", status: "deleted", additions: 0, deletions: 25 },
];

const longConversationOutput = Array.from({ length: 80 }, (_, index) => JSON.stringify({
  type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `Review message ${index}: the implementation is ready for inspection.` }] },
})).join("\n") + "\n";

const cardsConversationOutput = [
  JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Inspect docs and package configuration first." },
        { type: "toolCall", id: "call-bash-1", name: "bash", arguments: { command: "cat docs/index.md && cat package.json" } },
      ],
    },
  }),
  JSON.stringify({
    type: "tool_execution_end",
    toolCallId: "call-bash-1",
    toolName: "bash",
    result: { content: [{ type: "text", text: "ok" }] },
    isError: false,
  }),
  JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "First assistant milestone text." }],
    },
  }),
  JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Read source files and run checks." },
        { type: "toolCall", id: "call-read-1", name: "read", arguments: { path: "src/App.tsx" } },
        { type: "toolCall", id: "call-bash-2", name: "bash", arguments: { command: "npm run check" } },
        { type: "toolCall", id: "call-bash-3", name: "bash", arguments: { command: "npm test" } },
      ],
    },
  }),
  JSON.stringify({
    type: "tool_execution_end",
    toolCallId: "call-read-1",
    toolName: "read",
    result: { content: [{ type: "text", text: "export default App;" }] },
    isError: false,
  }),
  JSON.stringify({
    type: "tool_execution_end",
    toolCallId: "call-bash-2",
    toolName: "bash",
    result: { content: [{ type: "text", text: "ok" }] },
    isError: false,
  }),
  JSON.stringify({
    type: "tool_execution_end",
    toolCallId: "call-bash-3",
    toolName: "bash",
    result: { content: [{ type: "text", text: "ok" }] },
    isError: false,
  }),
  JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Second assistant milestone text." }],
    },
  }),
].join("\n") + "\n";

const plannerCardItems = [
  { id: "p-think-1", type: "thinking" as const, role: "assistant" as const, content: "Plan the architecture.", status: "success" as const },
  { id: "p-tool-1", type: "tool_call" as const, toolName: "bash", args: { command: "cat docs/index.md && cat package.json" }, result: "ok", status: "success" as const },
  { id: "p-text-1", type: "text" as const, role: "assistant" as const, content: "First assistant milestone text.", status: "success" as const },
  { id: "p-tool-2", type: "tool_call" as const, toolName: "read", args: { path: "src/App.tsx" }, result: "ok", status: "success" as const },
  { id: "p-tool-3", type: "tool_call" as const, toolName: "bash", args: { command: "npm run check" }, result: "ok", status: "success" as const },
  { id: "p-tool-4", type: "tool_call" as const, toolName: "bash", args: { command: "npm test" }, result: "ok", status: "success" as const },
  { id: "p-text-2", type: "text" as const, role: "assistant" as const, content: "Second assistant milestone text.", status: "success" as const },
];

const openRequests: OpenWorkspaceFileRequest[] = [];

function Fixture() {
  const params = new URLSearchParams(location.search);
  const mode = params.get("mode") || "serial";
  const shownFiles = params.get("many") === "1" ? manyFiles
    : params.get("mix") === "1" ? mixedFiles
    : params.get("reference") === "1" ? referenceFiles : files;
  const writeDebug = params.get("write") === "1";
  const repeatedAttempts = params.get("attempts") === "2";
  const livePhase = params.get("phase") || "running";
  if (!isRunPhase(livePhase)) throw new Error("Unknown Run phase");
  const [running, setRunning] = useState(params.get("settled") !== "1");
  const [empty, setEmpty] = useState(false);
  const [plannerItems, setPlannerItems] = useState(plannerCardItems);
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState(mode === "node" || mode === "waiting" ? "worker" : mode === "merger" ? "merger:publication" : "");
  const [selectedMergerId, setSelectedMergerId] = useState(mode === "merger" ? "merger-execution" : "");
  const summary = fixtureFileChangeSummary(empty ? [] : (writeDebug ? [{ path: "src/components/WriteOnly.tsx", status: "added" as const, additions: 2, deletions: 0, source: "write" as const }] : shownFiles).map((file, index) => ({
    ...file, additions: file.additions + (index === 0 ? revision : 0),
  })), false);
  const cardsMode = params.get("cards") === "1";
  const outputText = params.has("bytes") ? "" : cardsMode ? cardsConversationOutput : params.get("long") === "1" ? longConversationOutput
    : JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "The implementation is ready for review." }] } }) + "\n";
  const execution = executionFixture({
    id: "execution", node: "worker", revision: 1, attempt: 1,
    sessionId: "session", worktree: "/project", before: "", after: "",
    status: running ? "running" : "completed", startedAt: repeatedAttempts ? 2 : 1, completedAt: running ? null : 3,
    outputBytes: params.has("bytes") ? Number(params.get("bytes")) : new TextEncoder().encode(outputText).length,
  });
  const attempts: Execution[] = repeatedAttempts || (params.get("grow-attempts") === "1" && revision > 0)
    ? [{ ...execution, id: "execution-prior", attempt: 1, status: "completed", startedAt: 1, completedAt: 2 }, { ...execution, attempt: 2 }]
    : [execution];
  const preview: Snapshot = {
    ...emptySnapshot, runId: "changes-run", config, planType: mode === "serial" ? "serial" : "graph",
    ...(mode !== "serial" && { approved: true }), phase: running ? livePhase : "completed",
    originalGoal: params.get("goal") ?? "Review the file changes in this conversation.", graph: { nodes: [{ id: "worker", task: "Implement the preview component." }], edges: [] },
    nodes: { worker: { canResume: false, status: mode === "waiting" ? "waiting" : running && livePhase !== "completed" ? "running" : "completed", revision: 1, head: null, instruction: "", error: null } },
    executions: mode === "planner" || mode === "merger" || mode === "waiting" ? [] : attempts,
    mergers: mode === "merger" ? [{ ...execution, id: "merger-execution", node: "merger", mergerTarget: { kind: "publication" } }] : [],
    fileChangesOmitted: true,
    events: mode === "serial"
      ? [{ sequence: 1, timestamp: 1, type: "direct_opened" }, { sequence: revision + 2, timestamp: 2, type: "test_projection_changed" }]
      : [{ sequence: revision + 1, timestamp: 1, type: "test_projection_changed" }],
  };
  if (mode === "merger") {
    preview.workbench = { ...homeFixture().workbench, graphView: fixtureGraphView(preview.graph, {
      publication: { producers: ["worker"], consumers: [], handoff: false },
    }) };
  }
  // The phase alone cannot tell the main view whether a specific writer is
  // still active. Supply the same live observation that a real poll returns.
  if (params.has("phase") && (mode === "node" || mode === "merger")) {
    Object.assign(preview, runFixture(preview.runId, preview.events.at(-1)!.sequence, {
      active: running, live: running, workbench: preview.workbench,
      activity: !running ? [] : mode === "merger" ? ["mergerRunning"] : ["executionRunning", "nodeRunning"],
    }));
  }
  // Both saved and streaming Planner card tests edit a draft during the toggle.
  const state = cardsMode && (!running || mode === "planner")
    ? { ...preview, ...runFixture(preview.runId, preview.events.at(-1)!.sequence,
      mode === "serial" ? { direct: "none" } : running ? planningActivity : { workbench: preview.workbench }) }
    : preview;
  (window as any).changesAudit = {
    settle: () => setRunning(false), empty: () => setEmpty(true),
    update: () => setRevision(value => value + 1), select: setSelected,
    openRequests, summary, outputText, running, setPlannerItems,
  };

  return <div style={{ height: "100dvh", display: "flex", padding: "12px", boxSizing: "border-box", container: "workspace-stage / inline-size" }}>
    <GraphWorkbench {...workbenchDefaults} state={state} routeType={mode === "serial" ? "serial" : "graph"}
      selected={selected} setSelected={setSelected} selectedMergerId={selectedMergerId} setSelectedMergerId={setSelectedMergerId}
      effectiveMessages={[]} isPlanning={mode === "planner" && running}
      plannerStream={mode === "planner" ? { ...workbenchDefaults.plannerStream, runId: state.runId,
        stage: running ? "planning" : "completed", items: cardsMode ? plannerItems : [] } : workbenchDefaults.plannerStream}
      config={config}
      onOpenFile={request => { openRequests.push(request); }}
      locked={false} pendingRequest={false}
      nodes={[]} edges={[]} nodeTypes={{}} edgeTypes={{}} tokens={tokens} />
  </div>;
}
createRoot(document.getElementById("root")!).render(<React.StrictMode><Fixture /></React.StrictMode>);

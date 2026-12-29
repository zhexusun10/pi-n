import { runFixture, workerActivity } from "./run-snapshot.ts";
import React, { Profiler, useCallback, useEffect, useState } from "react";
import { executionFixture } from "./execution";
import { createRoot } from "react-dom/client";
import { VirtualizedTranscript } from "../../src/components/VirtualizedTranscript";
import { UnwindowedTranscript } from "./unwindowed-transcript";
import { PlannerTranscript } from "../../src/components/PlannerTranscript";
import { ExecutionTranscript } from "../../src/components/ExecutionTranscript";
import { useFrameBatchedState } from "../../src/hooks/useFrameBatchedState";
import { useSnapshotState } from "../../src/hooks/useSnapshotState";
import { useGraphElements } from "../../src/hooks/useGraphElements";
import { useStableCallback } from "../../src/hooks/useStableCallback";
import { useSnapshotPolling } from "../../src/hooks/useSnapshotPolling";
import { RunSnapshotStore } from "../../src/services/runSnapshotStore";
import { runQueries } from "../../src/services/backend/runs";
import { defaultConfig, emptySnapshot, type ChatMessage, type Execution, type Snapshot, type TranscriptItem } from "../../src/types";
import { useSelectedNodeState } from "../../src/components/views/workbench/useSelectedNodeState";
import { indexExecutionEvents } from "../../src/services/executionIndex";
import "../../src/styles.css";
import "../../src/styles-planning.css";
import "../../src/styles-workbench.css";

const audit: Record<string, unknown> & {
  commits: number;
  edits: { text: string; replacement: string }[];
  resized: (boolean | undefined)[];
  renders: { phase: string; duration: number }[];
} = { commits: 0, edits: [], resized: [], renders: [] };
Object.assign(window, { performanceAudit: audit });
const count = 800;
const tools: TranscriptItem[] = Array.from({ length: count }, (_, index) => ({
  id: `tool-${index}`, type: "tool_call", toolName: "bash", toolCallId: `tool-${index}`,
  args: { command: `echo performance-row-${index}` }, result: `Result ${index}\n${"Line\n".repeat(12)}`, status: "success", exitCode: 0,
}));
const user: TranscriptItem = { id: "user-middle", type: "text", role: "user", content: "Editable middle turn" };
const items = [...tools.slice(0, 400), user, ...tools.slice(400)];
const jsonl = items.map(item => item.role === "user" ? JSON.stringify({ type: "message_start", message: {
  id: item.id, role: "user", content: [{ type: "text", text: item.content }],
} }) : [JSON.stringify({ type: "tool_execution_start", toolCallId: item.id, toolName: item.toolName, args: item.args }),
  JSON.stringify({ type: "tool_execution_end", toolCallId: item.id, toolName: item.toolName,
    result: { content: [{ type: "text", text: item.result }], details: { exitCode: 0 } } })].join("\n")).join("\n") + "\n";
const queries = new URLSearchParams(location.search);

function TranscriptFixture() {
  const [output, setOutput] = useState(jsonl);
  const [liveItems, setLiveItems] = useState(items);
  const [editingMessage, setEditingMessage] = useState<ChatMessage | null>(null);
  const [draft, setDraft] = useState("");
  audit.append = () => {
    setOutput(previous => previous + JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Appended final 中文🚀" }] } }) + "\n");
    setLiveItems(previous => [...previous, { id: "appended", type: "text", role: "assistant", content: "Appended final 中文🚀" }]);
  };
  const resize = useCallback((expanded?: boolean) => { audit.resized.push(expanded); }, []);
  const edit = useCallback((text: string, replacement: string) => { audit.edits.push({ text, replacement }); return false; }, []);
  const editTranscript = useCallback((item: TranscriptItem) => ({
    message: { id: item.id, role: "user" as const, text: item.content ?? "" },
    submit: (message: ChatMessage, replacement: string) => edit(message.text, replacement),
  }), [edit]);
  return <div data-shared-scroll style={{ overflowY: "auto", height: 420, width: 900, border: "1px solid black" }}>
    <div>
      <div data-before style={{ height: 350 }}>Content before the transcript</div>
      <Profiler id="transcript" onRender={(_, phase, duration) => { audit.commits++; audit.renders.push({ phase, duration }); }}>
        <div className="planning-activity-output">
        {queries.get("baseline") ? <UnwindowedTranscript items={items} /> : queries.get("live") ? <PlannerTranscript items={liveItems} isPlanning={false} locked={false}
          editingMessage={editingMessage} draft={draft} onDraftChange={setDraft}
          onEditMessage={message => { setEditingMessage(message); setDraft(message.text); }} onCancelEdit={() => setEditingMessage(null)}
          onEditSubmit={(message, replacement) => edit(message.text, replacement)} onUserResize={resize} /> :
          <VirtualizedTranscript output={output} inline showUserTurns onUserResize={resize} onEditUser={editTranscript} />}
        </div>
      </Profiler>
      <div data-after style={{ height: 250 }}>Content after the transcript</div>
    </div>
  </div>;
}

function FrameFixture() {
  const [text, setText, queue] = useFrameBatchedState("");
  const [factor, setFactor] = useState(1);
  const callback = useStableCallback(() => factor);
  audit.queueBurst = (leading = false) => { for (let i = 0; i < 100; i++) queue(previous => previous + `${i},`, leading && i === 0); };
  audit.finish = () => setText(previous => previous + "completed");
  audit.reset = () => setText("");
  audit.setFactor = setFactor;
  audit.callback = callback;
  useEffect(() => { audit.text = text; audit.commits++; }, [text]);
  return <output data-frame-text>{text}</output>;
}

const initial: Snapshot = { ...emptySnapshot, ...runFixture("projection", 1, workerActivity), planType: "graph", approved: true, phase: "running",
  originalGoal: "projection", graph: { nodes: [{ id: "a", task: "a" }, { id: "b", task: "b" }], edges: [{ from: "a", to: "b", feedback: false }] },
  nodes: { a: { status: "running", canResume: false, revision: 1, head: null, instruction: "", error: null } },
  executions: [executionFixture({ id: "execution", node: "a", status: "running", completedAt: null, worktree: "/mock" })] };
function ProjectionFixture() {
  const [snapshot, setSnapshot] = useSnapshotState(initial);
  const [selected, setSelected] = useState("");
  const [newEdges] = useState(new Set<string>());
  const projection = useGraphElements(snapshot, selected, newEdges);
  const last = React.useRef<{ snapshot: Snapshot; projection: typeof projection }>(null);
  audit.updateBytes = () => setSnapshot(previous => {
    const next = structuredClone(previous); next.executions[0].outputBytes!++; return next;
  });
  audit.select = setSelected;
  useEffect(() => {
    const previous = last.current;
    if (previous) audit.sharing = {
      graph: previous.snapshot.graph === snapshot.graph,
      nodes: previous.projection.nodes === projection.nodes,
      edges: previous.projection.edges === projection.edges,
      first: previous.projection.nodes[0] === projection.nodes[0],
      second: previous.projection.nodes[1] === projection.nodes[1],
    };
    last.current = { projection, snapshot };
  });
  return <output data-projection>{snapshot.executions[0].outputBytes}:{selected}</output>;
}
function MessageProjectionFixture() {
  const [state, setState] = useSnapshotState({ ...initial, events: [
    { sequence: 1, timestamp: 1, type: "steered", node: "a", execution_id: "execution", request_id: "keep", instruction: "keep" },
  ] });
  const index = React.useMemo(() => indexExecutionEvents(state), [state.events, state.deliveryFacts]);
  const [stable] = useState(() => ({ effectiveMessages: [] }));
  const { nodeTurns, execution } = useSelectedNodeState({ ...stable, state, index, selected: "a", selectedMergerId: "",
    attemptId: "", pendingRequest: false, compactingAttempts: {}, config: defaultConfig, envOverrides: {} });
  audit.message = nodeTurns[0]?.steerMessages?.[0];
  audit.updateDelivery = (withdrawnSequences: number[]) => setState(previous => ({
    ...previous, deliveryFacts: { rows: [{ submission: 1 }], withdrawnSequences, stoppedQueues: [] },
  }));
  audit.updateAttempt = (patch: Partial<Execution>) => setState(previous => ({
    ...previous, executions: [{ ...previous.executions[0], ...patch }],
  }));
  return <output data-node-message>{execution?.id}:{execution?.outputBytes}</output>;
}
function LogFixture() {
  return <ExecutionTranscript runId="log-run" execution={executionFixture({ id: "log-exec", status: "running", completedAt: null, outputBytes: 100 })} />;
}
function PollingRetryFixture() {
  const [store] = useState(() => new RunSnapshotStore({ ...emptySnapshot, ...runFixture("retry", 1, { live: true, active: true }), planType: "graph", approved: true, phase: "running" }));
  const [ids] = useState(["retry", "healthy"]);
  useEffect(() => {
    const original = runQueries.snapshotIfChanged;
    const calls: Record<string, number> = {};
    Object.assign(audit, { calls, wake: () => { store.push("retry"); store.push("healthy"); } });
    runQueries.snapshotIfChanged = async (_version, _signal, id) => {
      calls[id!] = (calls[id!] ?? 0) + 1;
      if (id === "retry") throw new Error("temporary failure");
      return { version: "healthy", activity: [], snapshot: { ...emptySnapshot, ...runFixture(id!, 1, { live: true, active: true }), planType: "graph", approved: true, phase: "running" } };
    };
    return () => { runQueries.snapshotIfChanged = original; };
  }, [store]);
  useSnapshotPolling(store, ids, "retry", "running");
  return <output>Polling retry</output>;
}
function ReconnectFixture() {
  const [ids] = useState(() => Array.from({ length: 200 }, (_, i) => `idle-${i}`));
  const [store] = useState(() => {
    const store = new RunSnapshotStore(emptySnapshot);
    store.seedSummaries(ids.map((runId, i) => ({ runId, repository: "/repo", title: runId,
      phase: "completed", lastSequence: i + 1 })), store.capture());
    return store;
  });
  useEffect(() => store.onCommit(snapshot => { audit.lastRun = snapshot.runId; }), [store]);
  useSnapshotPolling(store, ids, "", "");
  return <output>Reconnect</output>;
}
const cases: Record<string, React.ComponentType> = { transcript: TranscriptFixture, frame: FrameFixture, projection: ProjectionFixture, messages: MessageProjectionFixture, log: LogFixture, polling: PollingRetryFixture, reconnect: ReconnectFixture };
const Component = cases[queries.get("case") || "transcript"];
createRoot(document.getElementById("root")!).render(<React.StrictMode><Component /></React.StrictMode>);

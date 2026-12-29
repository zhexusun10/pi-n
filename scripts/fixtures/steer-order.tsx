import React, { useRef, useState } from "react";
import { conversationApi } from "../../src/services/backend/conversation";
import { ComposerDrafts } from "../../src/services/composerDrafts";
import { createRoot } from "react-dom/client";
import { GraphWorkbench } from "../../src/components/views/GraphWorkbench";
import { fixtureDeliveries } from "./delivery";
import { runFixture, workerActivity } from "./run-snapshot";
import { executionFixture } from "./execution";
import { workbenchDefaults } from "./workbench";
import { defaultConfig, emptySnapshot, type ChatMessage, type Snapshot } from "../../src/types";
import { tokens } from "../../src/tokens";
import "../../src/styles.css";
import "../../src/styles-workbench.css";
import "../../src/styles-planning.css";

const config = { ...defaultConfig, repository: "/mock", model: "test/model" };
const line = (event: unknown) => JSON.stringify(event) + "\n";
const user = (text: string, requestId?: string) => line({ type: "message_start", piNRequestId: requestId, message: { role: "user", content: [{ type: "text", text }] } });
const assistant = (text: string) => line({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });

function Fixture() {
  const [visible, setVisible] = useState(true);
  const params = new URLSearchParams(location.search);
  const graph = params.get("mode") === "graph";
  const paged = params.get("paged") === "true";
  const stopped = params.get("stopped") === "true";
  // A settled reload with a consumed steer already in the transcript.
  const presettled = stopped || params.get("presettled") === "true";
  const consumedId = "e09bf10c-abbd-4142-a90a-da74b5acc872";
  const beforeSteer = (stopped ? user("Original task") : "") + assistant("OUTPUT BEFORE STEER");
  const [output, setOutput] = useState(presettled
    ? beforeSteer + user("CONSUMED STEER", consumedId) + assistant("OUTPUT AFTER STEER")
    : beforeSteer);
  const [messages, setMessages] = useState<ChatMessage[]>(presettled && !stopped
    ? [{ id: "initial", role: "user", text: "Original task" },
      { id: "consumed", role: "user", text: "CONSUMED STEER", node: "task", runId: "steer-run",
        delivery: "steered", executionId: "exec", steerRequestId: consumedId }]
    : [{ id: "initial", role: "user", text: "Original task" }]);
  const [events, setEvents] = useState<Snapshot["events"]>(() => {
    const consumed = { type: "steered", sequence: 1, timestamp: 1, node: "task", execution_id: "exec", instruction: "CONSUMED STEER", request_id: consumedId };
    if (!stopped) return presettled ? [consumed] : paged ? [{ ...consumed, instruction: "REPEAT" }] : [];
    return [
      { type: "started", sequence: 1, timestamp: 0, execution: { id: "exec", node: "task" } },
      { ...consumed, sequence: 2 },
      { type: "steered", sequence: 3, timestamp: 2, node: "task", execution_id: "exec", instruction: "RESENT STEER", request_id: "eeb6ba12-f49d-489f-b261-f116933a0396" },
      { type: "execution_stop_requested", sequence: 4, timestamp: 3, execution_ids: ["exec"] },
      { type: "failed", sequence: 5, timestamp: 4, node: "task", execution_id: "exec" },
      { type: "node_steer_status", sequence: 6, timestamp: 5, execution_id: "exec", request_id: "eeb6ba12-f49d-489f-b261-f116933a0396", status: "withdrawn" },
      { type: "invalidated", sequence: 7, timestamp: 6, target: "task", human: true, instruction: "RESENT STEER", request_id: "172b340c-3f20-4c62-beef-26dae07871ad" },
      { type: "started", sequence: 8, timestamp: 7, execution: { id: "after-stop", node: "task" }, message_sequences: [7] },
    ];
  });
  const [running, setRunning] = useState(!presettled);
  const [cursor, setCursor] = useState(stopped ? 8 : 1);
  const submissions = useRef<unknown[]>([]);
  const drafts = useRef(new ComposerDrafts());
  const audit = { submissions: submissions.current, events,
    consume: (text: string, requestId?: string) => setOutput(previous => previous + user(text, requestId) + assistant("OUTPUT AFTER STEER")),
    receive: (requestId: string, status: "accepted" | "consumed") => {
      setCursor(n => n + 1);
      setEvents(previous => [...previous,
        { type: "node_steer_status", sequence: previous.length + 1, timestamp: Date.now(), execution_id: "exec", request_id: requestId, status }]);
    },
    appendUser: (text: string, requestId: string) => setOutput(previous => previous + user(text, requestId)),
    settle: () => { setCursor(n => n + 1); setRunning(false); },
  };
  // The mailbox audit addresses submissions by queue position. Direct
  // also has a committed opening before those rows and their claims.
  const journal = graph ? events : [
    { type: "direct_opened", sequence: 1, timestamp: 0 },
    ...events.map(event => ({ ...event, sequence: event.sequence + 1,
      message_sequences: event.message_sequences?.map(sequence => sequence + 1) })),
  ];
  const state: Snapshot = { ...emptySnapshot, ...runFixture("steer-run", cursor + Number(!graph), {
    ...(running && workerActivity), ...(!graph && { direct: "none" }),
  }), config, phase: running ? "running" : "completed", ...(graph && { approved: true }),
    deliveryFacts: fixtureDeliveries(journal, running ? ["exec"] : []),
    planType: graph ? "graph" : "serial", events: journal, originalGoal: "Original task", graph: { nodes: [{ id: "task", task: "Original task" }], edges: [] },
    nodes: { task: { canResume: false, status: running ? "running" : "completed", revision: 1, head: null, instruction: "", error: null } },
    executions: [executionFixture({ id: "exec", node: "task", status: running ? "running" : "completed", revision: 1, attempt: 1,
      output: "", outputBytes: paged ? 100 : new TextEncoder().encode(output).length, startedAt: 1, completedAt: running ? null : 2, sessionId: "session", worktree: "/mock", before: "", after: "" })] };
  const retryOutput = user("RESENT STEER") + assistant("REPLY TO RESENT STEER");
  if (stopped) {
    const first = state.executions[0];
    state.executions = [
      { ...first, status: "paused", completedAt: 4 },
      { ...first, id: "after-stop", attempt: 2, outputBytes: new TextEncoder().encode(retryOutput).length, startedAt: 6, completedAt: 7 },
    ];
  }
  const snapshot = () => ({ ...state, executions: state.executions.map(execution => ({
    ...execution, output: execution.id === "after-stop" ? retryOutput : output,
  })) });
  Object.assign(window, { steerAudit: { ...audit, snapshot } });
  return <><button style={{ position: "fixed", top: 0, left: 0, zIndex: 100 }} onClick={() => setVisible(value => !value)}>Toggle view</button>
    <div style={{ height: 800, display: "flex" }}>{visible && <GraphWorkbench {...workbenchDefaults} state={state} routeType={graph ? "graph" : "serial"}
    selected={graph ? "task" : ""}
    effectiveMessages={messages} isPlanning={false} composerDrafts={drafts.current}
    onWithdrawMessages={async (owner, requestId, queued) => {
      const result = await conversationApi.withdrawMessages(owner, requestId, queued);
      if (!result.snapshot) return result.messages;
      if (!result.snapshot.eventCursor) throw new Error("Missing withdrawal observation");
      setCursor(result.snapshot.eventCursor);
      setEvents(result.snapshot.events);
      return result.messages;
    }}
    onSendMessage={(text, options) => {
      setCursor(n => n + 2); // Submission and queue status.
      submissions.current.push({ text, mode: options?.mode, interrupt: options?.interrupt, images: options?.images });
      setMessages(previous => [...previous, { id: `msg-${options?.requestId}`, role: "user", text, node: "task", runId: "steer-run",
        delivery: "steered", executionId: "exec", steerRequestId: options?.requestId,
        animateAppear: true,
        images: options?.images, files: options?.files?.map(file => ({ name: file.name, size: file.size, type: file.type })) }]);
      setEvents(previous => [...previous, { type: "steered", sequence: previous.length + 1, timestamp: Date.now(),
        node: "task", execution_id: "exec", instruction: text, request_id: options?.requestId, images: options?.images },
        { type: "node_steer_status", sequence: previous.length + 2, timestamp: Date.now(),
          execution_id: "exec", request_id: options?.requestId, status: "queued" }]);
      return true;
    }}
    config={config} locked={false} pendingRequest={false}
    nodes={[]} edges={[]} nodeTypes={{}} edgeTypes={{}} tokens={tokens} />}</div></>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);

import { fixtureGraphView } from "./graph-view";
import { fixtureConfig, planningActivity, runFixture, workerActivity } from "./run-snapshot.ts";
import React, { useCallback, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { SettingsModal } from "../../src/components/modals/SettingsModal";
import { EditorModal } from "../../src/components/modals/EditorModal";
import { EditableUserBubble } from "../../src/components/views/ChatBubbles";
import { NodeTaskCard } from "../../src/components/views/NodeTaskCard";
import { PromptBox } from "../../src/components/ui/chatgpt-prompt-input";
import { SubmissionErrorContext } from "../../src/components/ui/prompt-input/shared";
import { LandingView } from "../../src/components/views/LandingView";
import { useSnapshotState } from "../../src/hooks/useSnapshotState";
import { useSnapshotPolling } from "../../src/hooks/useSnapshotPolling";
import { useAutoTranscriptHistory } from "../../src/hooks/useAutoTranscriptHistory";
import { settingsApi } from "../../src/services/backend/settings";
import { ThinkingCard } from "../../src/components/ThinkingCard";
import { MarkdownRenderer } from "../../src/components/MarkdownRenderer";
import { WorkspaceImageProvider } from "../../src/components/WorkspaceImages";
import { ExecutionTimeTookText, PlannerTimeTookText } from "../../src/components/ExecutionTimeTook";
import { ToolCallCard } from "../../src/components/ToolCallCard";
import { VirtualizedTranscript } from "../../src/components/VirtualizedTranscript";
import { VirtualizedList } from "../../src/components/VirtualizedList";
import { TranscriptHistoryStatus } from "../../src/components/TranscriptHistoryStatus";
import { ExecutionTranscript as CurrentExecutionTranscript, executionTranscriptCache } from "../../src/components/ExecutionTranscript";
import { PlanningActivity } from "../../src/components/PlanningActivity";
import { useConversationTranscriptCache } from "../../src/hooks/useConversationTranscriptCache";
import { planningTranscript } from "../../src/services/planningTranscript";
import { planningTranscriptCache, invalidateTranscriptCaches, planningTranscriptKey } from "../../src/services/transcriptCache";
import { GraphWorkbench as CurrentGraphWorkbench } from "../../src/components/views/GraphWorkbench";
import { executionFixture } from "./execution";
import { workbenchDefaults } from "./workbench";
import { tokens } from "../../src/tokens";
import { closeThinkingItems, finalizeThinkingItems, updateThinkingItems } from "../../src/services/thinkingTranscript";
import type { Execution, TranscriptItem } from "../../src/types";
import { defaultConfig, emptyGraph, emptySnapshot, type Snapshot } from "../../src/types";
import "../../src/styles.css";
import "../../src/styles-workbench.css";
import "../../src/styles-planning.css";

// Playwright installs and reads fixture-specific callbacks on this object.
const audit: Record<string, unknown> & {
  calls: number; cancels: number; pastes: number; submissions: number; interrupts: number;
  saves: string[]; unchangedSends: string[]; observed: string[];
} = { calls: 0, cancels: 0, pastes: 0, submissions: 0, interrupts: 0, saves: [], unchangedSends: [], observed: [] };
Object.assign(window, { audit });
// Fixture text is the backing log store. Publish current byte metadata and let
// the browser read scoped pages through the mocked API.
const fixtureLogRuns = new Map<string, Map<string, Execution>>();
function registerExecution(runId: string, execution: Execution): Execution {
  let records = fixtureLogRuns.get(runId);
  if (!records) fixtureLogRuns.set(runId, records = new Map());
  records.set(execution.id, execution);
  return execution;
}
audit.fixtureSnapshots = () => [...fixtureLogRuns].map(([runId, records]) => ({ runId, executions: [...records.values()] }));
function ExecutionTranscript(props: Omit<React.ComponentProps<typeof CurrentExecutionTranscript>, "execution"> & { execution: Execution }) {
  return <CurrentExecutionTranscript {...props} execution={registerExecution(props.runId ?? "", props.execution)} />;
}
function GraphWorkbench(props: React.ComponentProps<typeof CurrentGraphWorkbench>) {
  const state = { ...props.state,
    executions: props.state.executions.map(execution => registerExecution(props.state.runId, execution)),
    mergers: props.state.mergers?.map(execution => registerExecution(props.state.runId, execution)) };
  return <CurrentGraphWorkbench {...props} state={state} />;
}
const config = { ...defaultConfig, repository: "/a", model: "test/old" };
function SettingsFixture() {
  const [committed, setCommitted] = useState(config);
  const [open, setOpen] = useState(true);
  audit.open = () => setOpen(true);
  audit.committed = committed;
  return <>
    <output data-committed-model>{committed.model}</output>
    {open && <SettingsModal config={committed} isOpen onClose={() => setOpen(false)} dataPath="/mock"
      onSaveConfig={async next => {
        try {
          await settingsApi.saveConfig(next);
          setCommitted(next);
          setOpen(false);
          return true;
        } catch { return false; }
      }} />}
  </>;
}
function EditorFixture() {
  const [graph, setGraph] = useState({ ...emptyGraph,
    nodes: [{ id: "worker", task: "Keep name as ordinary task text" }] });
  const [open, setOpen] = useState(true);
  audit.updateGraph = () => setGraph({ ...emptyGraph, nodes: [{ id: "worker", task: "Polled graph" }] });
  audit.open = () => setOpen(true);
  return <EditorModal isOpen={open} onClose={() => setOpen(false)} initialGraph={graph} busy={false} active={false} onSave={() => {}} onError={() => {}} />;
}
function BubbleFixture({ withImage = false }: { withImage?: boolean }) {
  const [draft, setDraft] = useState("Edited message");
  const [sent, setSent] = useState<string>();
  const [disabled, setDisabled] = useState(false);
  audit.setDisabled = setDisabled;
  const images = withImage ? [{ type: "image" as const, mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" }] : undefined;
  return <div className="chat-message-row user" style={{ maxWidth: 540 }}>
    <EditableUserBubble text={sent ?? "Initial message"} images={images} timestamp={1} editing={sent === undefined} disabled={disabled}
      draft={draft} onDraftChange={setDraft} onEdit={() => setSent(undefined)}
      onCancel={() => { audit.cancels++; }}
      onSend={async value => {
        audit.calls += 1;
        const accepted = await new Promise<boolean>(resolve => { audit.resolve = resolve; });
        if (accepted) setSent(value);
        return accepted;
      }} />
  </div>;
}
function NodeTaskFixture() {
  const [task, setTask] = useState("Original objective");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  audit.setTask = setTask;
  return <div style={{ maxWidth: 720 }}>
    <NodeTaskCard taskText={task} editing={editing} draft={draft}
      onDraftChange={setDraft}
      onEdit={() => { setDraft(task); setEditing(true); }}
      onCancel={() => setEditing(false)}
      onSave={value => { audit.saves.push(value); setTask(value); setEditing(false); }} />
  </div>;
}

function PromptFixture({ compact = false, uncontrolled = false }: { compact?: boolean; uncontrolled?: boolean }) {
  const [repository, setRepository] = useState("/a");
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  audit.switchRepository = () => { setRepository("/b"); setValue(""); };
  audit.setValue = setValue;
  audit.value = value;
  return <SubmissionErrorContext.Provider value={setError}>
    {error && <div role="alert">{error}</div>}
    <PromptBox compact={compact} repository={repository} value={uncontrolled ? undefined : value}
      onChange={uncontrolled ? undefined : event => setValue(event.target.value)}
      onCancel={() => { audit.cancels++; }}
      onPaste={() => { audit.pastes++; }}
      onSubmit={async (message, options) => {
        audit.submissions++;
        audit.lastMessage = message;
        audit.lastOptions = options;
        if (audit.deferSubmit) return new Promise<boolean>((resolve, reject) => { audit.resolve = resolve; audit.reject = reject; });
        return true;
      }} />
  </SubmissionErrorContext.Provider>;
}

function ModePromptFixture({ compact = false }: { compact?: boolean }) {
  const [goal, setGoal] = useState("");
  const [planMode, setPlanMode] = useState<"serial" | "graph">("serial");
  if (compact) return <PromptBox compact value={goal} onChange={event => setGoal(event.target.value)}
    planMode={planMode} onPlanModeChange={setPlanMode} />;
  return <div style={{ position: "fixed", inset: 0 }}>
    <LandingView goal={goal} setGoal={setGoal} onOpenConversation={() => true} isBusy={false} repository="/a"
      planMode={planMode} onPlanModeChange={setPlanMode} />
  </div>;
}

function UnchangedBubbleFixture() {
  const [draft, setDraft] = useState("Initial message");
  return <EditableUserBubble text="Initial message" editing draft={draft} onDraftChange={setDraft}
    onCancel={() => {}} onSend={value => { audit.unchangedSends.push(value); return true; }} />;
}
function InterruptPromptFixture() {
  const [value, setValue] = useState("");
  return <PromptBox isWorking value={value} onChange={event => setValue(event.target.value)}
    onInterrupt={() => { audit.interrupts += 1; }} onSubmit={() => {
      audit.submissions++;
      if (audit.deferSubmit) return new Promise<boolean>(resolve => { audit.resolve = resolve; });
      return true;
    }} />;
}
function TranscriptFixture() {
  const outputBytes = Number(new URLSearchParams(location.search).get("bytes"));
  return <div className="initial-query-scroll" data-transcript-scroll style={{ height: 300, overflowY: "auto" }}>
    <ExecutionTranscript runId="tail-run" execution={executionFixture({ id: "tail-exec", node: "worker", status: "completed",
      output: "", outputBytes, startedAt: 1, completedAt: 2 })} />
  </div>;
}

function PlannerTranscriptFixture() {
  return <div className="initial-query-scroll" data-transcript-scroll style={{ height: 300, overflowY: "auto" }}>
    <PlanningActivity transcript={planningTranscript("", ["planner-tool-plan"], { livePlanningId: "planner-tool-plan" })} showUserTurns />
  </div>;
}

function VirtualScrollFixture() {
  const params = new URLSearchParams(location.search);
  const count = Number(params.get("count") ?? 240);
  const height = Number(params.get("height") ?? 24);
  const items = React.useMemo(() => Array.from({ length: count }, (_, index) => ({ id: `row-${index}` })), [count]);
  return <div data-virtual-scroll style={{ height: 300, width: 400, overflowY: "auto" }}>
    <VirtualizedList items={items} renderRow={item => <div style={{ height }}>{item.id}</div>} />
  </div>;
}

function TranscriptOutputFixture() {
  const line = (event: unknown) => JSON.stringify(event) + "\n";
  const marker = (startOffset: number) => line({ type: "pi_n_planning_source", planningId: "planner-live", startOffset });
  const answer = (text: string) => line({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
  const [state, setState] = useState(() => ({ offset: 100, text: answer("PLANNER_TAIL"), live: true }));
  audit.setTranscriptOutput = (text: string, offset = 0) => setState({ text, offset, live: false });
  audit.prependTranscriptOutput = (prefix: string) => setState(previous => ({ ...previous, offset: 0, text: prefix + previous.text }));
  audit.prependPlannerHistory = () => setState(previous => ({ ...previous, offset: 0, text: answer("PLANNER_PREPENDED") + previous.text }));
  audit.appendPlannerOutput = (finish = false) => setState(previous => ({ ...previous, live: !finish,
    text: previous.text + answer(finish ? "PLANNER_FINAL" : "PLANNER_APPEND") }));
  return <div className="initial-query-scroll" data-transcript-events style={{ height: 300, overflowY: "auto" }}>
    <VirtualizedTranscript inline output={marker(state.offset) + state.text} liveSource={state.live ? "planner-live" : undefined} />
  </div>;
}

function FilteredTranscriptFixture() {
  const [filters, setFilters] = useState<readonly string[] | undefined>();
  audit.setTranscriptFilters = setFilters;
  const output = ["alpha", "beta", "alpha\u0000beta"].map(text => JSON.stringify({
    type: "message_start", piNRequestId: text, message: { role: "user", content: [{ type: "text", text }] },
  }) + "\n").join("");
  return <div className="initial-query-scroll" style={{ height: 400, overflowY: "auto" }}>
    <VirtualizedTranscript output={output} inline compact settled showUserTurns executionId="filter" onlyTaggedUserTurns userTurnRequestIds={filters} />
  </div>;
}

function HistoryStatusFixture() {
  const [loading, setLoading] = useState(false);
  const [mounted, setMounted] = useState(true);
  // Commit the prop and its effects before a paused test clock advances.
  audit.setHistoryLoading = (value: boolean) => flushSync(() => setLoading(value));
  audit.unmountHistoryStatus = () => flushSync(() => setMounted(false));
  return <div data-history-loading={loading}>
    {mounted && <TranscriptHistoryStatus loading={loading} />}
    <div data-history-anchor>History below the reserved status line</div>
  </div>;
}

function HeldHistoryFixture() {
  const ref = React.useRef<HTMLDivElement>(null);
  const [holding, setHolding] = useState(true);
  const [loads, setLoads] = useState(0);
  const ready = useAutoTranscriptHistory(ref, true, false, "", null, () => setLoads(value => value + 1), true, 0, holding);
  audit.releaseHeldHistory = () => setHolding(false);
  return <div data-held-scroller data-transcript-history-reading="true" style={{ height: 300, overflowY: "auto" }}>
    <div ref={ref} data-held-ready={ready} data-held-loads={loads}>
      <div className="virtualized-transcript-container" style={{ height: 100 }}><div data-transcript-id="held-row">Retained row</div></div>
    </div>
  </div>;
}

function PromotedHistoryFixture() {
  const [defer, setDefer] = useState(true);
  audit.setDeferredHistory = setDefer;
  return <div className="initial-query-scroll" data-shared-scroll style={{ height: 380, width: 850, overflowY: "auto" }}>
    <ExecutionTranscript runId="promotion" defer={defer} foregroundReady={false} execution={executionFixture({
      id: "retained", node: "worker", status: "completed", output: "", outputBytes: 100,
      revision: 1, attempt: 1, startedAt: 1, completedAt: 2, sessionId: "promotion", worktree: "/mock", before: "", after: "",
    })} />
  </div>;
}

function HistoryBudgetFixture() {
  return <div className="initial-query-scroll" data-shared-scroll style={{ height: 380, width: 850, overflowY: "auto" }}>
    {[0, 1, 2].map(index => <ExecutionTranscript key={index} runId="budget" execution={executionFixture({
      id: `budget-${index}`, node: "worker", status: "completed", output: "", outputBytes: 20 * 1024 * 1024,
      revision: 1, attempt: index + 1, startedAt: 1, completedAt: 2, sessionId: "budget", worktree: "/mock", before: "", after: "",
    })} />)}
  </div>;
}

function HistoryRegressionFixture() {
  const [view, setView] = useState("node");
  const [running, setRunning] = useState(true);
  const [planningIds, setPlanningIds] = useState(["planner-previous", "planner-latest"]);
  useConversationTranscriptCache(view === "exit" ? "" : "regression");
  const scroll = React.useRef<HTMLDivElement>(null);
  const params = new URLSearchParams(location.search);
  const headingHeight = Number(params.get("heading") ?? 300);
  const footerHeight = Number(params.get("footer") ?? 0);
  audit.selectHistory = setView;
  audit.setRunning = setRunning;
  audit.cachedExecution = () => executionTranscriptCache.get("regression:worker");
  const transcript = planningTranscript("regression", planningIds, { livePlanningId: running ? planningIds.at(-1) : undefined });
  audit.setPlanningIds = setPlanningIds;
  audit.cachedPlanning = () => {
    const latest = planningTranscriptCache.get(planningTranscriptKey("regression", planningIds.at(-1)!));
    return latest ? { ...latest, text: transcript.cachedOutput() } : undefined;
  };
  audit.planningCacheKeys = () => [...planningTranscriptCache.keys()];
  audit.deleteConversation = () => invalidateTranscriptCaches("regression");
  const ready = useCallback(() => {
    if (scroll.current) {
      delete scroll.current.dataset.transcriptHistoryReading;
      scroll.current.scrollTop = scroll.current.scrollHeight;
    }
    requestAnimationFrame(() => {
      if (scroll.current) {
        delete scroll.current.dataset.transcriptHistoryReading;
        scroll.current.scrollTop = scroll.current.scrollHeight;
      }
    });
  }, [view]);
  return <div className="initial-query-scroll" data-shared-scroll ref={scroll} style={{ height: 380, width: 850, flex: "none", overflowY: "auto" }}>
    <div style={{ height: headingHeight, flexShrink: 0 }}>Conversation heading and task above the transcript</div>
    {view === "node" && <ExecutionTranscript runId="regression" execution={executionFixture({ id: "worker", node: "worker", status: running ? "running" : "failed",
      output: "", outputBytes: 0, startedAt: 1, completedAt: running ? null : 2 })} onInitialOutputReady={ready} />}
    {view === "planner" && <PlanningActivity transcript={transcript} showUserTurns onReady={ready} />}
    {footerHeight > 0 && <div style={{ height: footerHeight }}>Graph summary below the transcript</div>}
  </div>;
}

function LatestScrollFixture() {
  const layout = new URLSearchParams(location.search).get("layout");
  const pagedLive = layout === "live-paged";
  const live = layout === "live-tool" || layout === "live-empty" || pagedLive;
  const initialStreaming = live || layout === "long" || layout === "virtualized";
  const nodeView = (live || layout === "thinking-card") && new URLSearchParams(location.search).get("view") === "node";
  const assistant = (text: string) => JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n";
  const [output, setOutput] = useState(() => {
    if (layout === "long") return assistant(Array.from({ length: 300 }, (_, index) => `Paragraph ${index}: long message 中文🚀 with enough text to span the viewport.\n\n`).join("")) + assistant("LATEST_VISIBLE_MARKER");
    if (layout === "live-empty") return "";
    const history = Array.from({ length: 80 }, (_, index) => assistant(`Virtualized message ${index}`)).join("");
    if (live) return history;
    const content = Array.from({ length: 30 }, (_, index) => `Card output line ${index}`).join("\n\n");
    if (layout === "thinking-card") return history + JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: content }] } }) + "\n";
    if (layout === "tool-card") return history + [
      { type: "tool_execution_start", toolCallId: "bottom-tool", toolName: "bash", args: { command: "echo bottom-card" } },
      { type: "tool_execution_end", toolCallId: "bottom-tool", toolName: "bash", isError: false, result: { content: [{ type: "text", text: content }], details: { exitCode: 0 } } },
    ].map(event => JSON.stringify(event) + "\n").join("");
    // Leave short replies in the middle so an upward fling can outrun the
    // estimated window even after the first measured rows seed its heights.
    return Array.from({ length: 500 }, (_, index) => {
      const extra = layout === "mixed-ends" && (index < 40 || index >= 460) ? "\n\nMore detail.".repeat(2) : "";
      return assistant(`Virtualized message ${index}${extra}`);
    }).join("");
  });
  const [mounted, setMounted] = useState(true);
  const [appended, setAppended] = useState(false);
  const streaming = initialStreaming || appended;
  audit.appendLatest = () => { setAppended(true); setOutput(previous => previous + assistant("APPEND_WHILE_SMOOTH_SCROLLING")); };
  audit.appendToolEvents = (events: unknown[]) => { setAppended(true); setOutput(previous => previous + events.map(event => JSON.stringify(event) + "\n").join("")); };
  audit.unmountConversation = () => setMounted(false);
  const state: Snapshot = { ...emptySnapshot, ...runFixture("latest-run", streaming ? 2 : 1, {
    ...(streaming && workerActivity), ...(!nodeView && { direct: "none" }),
  }), config, phase: streaming ? "running" : "paused", paused: !streaming,
    ...(nodeView ? { planType: "graph", approved: true } : {
      planType: "serial", events: [{ type: "direct_opened", sequence: 1, timestamp: 1 }],
    }),
    originalGoal: "Latest-scroll regression", graph: { nodes: [{ id: "task", task: "Inspect the long conversation" }], edges: [] },
    nodes: { task: { canResume: false, status: streaming ? "running" : "completed", revision: 1, head: null, instruction: "", error: null } },
    executions: [executionFixture({ id: "latest-execution", node: "task", status: streaming ? "running" : "completed", revision: 1, attempt: 1, output,
      outputBytes: pagedLive ? 10_000_000 : new TextEncoder().encode(output).length,
      startedAt: 1, completedAt: streaming ? null : 2, sessionId: "latest-session", worktree: "/mock", before: "", after: "" })] };
  audit.latestSnapshot = state;
  return mounted ? <div style={{ height: 800, display: "flex" }}>
    <GraphWorkbench {...workbenchDefaults} state={state} routeType={nodeView ? "graph" : "serial"} selected={nodeView ? "task" : ""}
      effectiveMessages={[]} isPlanning={false}
      config={config}
      locked={false} pendingRequest={false}
      nodes={[]} edges={[]} nodeTypes={{}} edgeTypes={{}} tokens={tokens} />
  </div> : <p>Conversation closed</p>;
}

function plannerMetrics(sessionId: string, durationSeconds: number) {
  return { totalPlanningDuration: durationSeconds, modelDuration: durationSeconds,
    roles: { planner: { model: config.model, sessionId, sessionStart: "1", durationSeconds,
      assistantMessages: 0, tools: 0, toolErrors: 0, contextTokens: 0, contextPeak: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, consumedTokens: 0 } } } };
}

function PlannerRouteFixture() {
  const [route, setRoute] = React.useState<"undecided" | "graph">("undecided");
  audit.setRoute = setRoute;
  const [messages] = React.useState([{ id: "msg-goal", role: "user" as const, text: "ROUTE_FLIP_GOAL" }]);
  const longThinking = new URLSearchParams(location.search).get("longThinking") === "1";
  const [items, setItems] = React.useState<TranscriptItem[]>(() => longThinking ? [
    ...Array.from({ length: 60 }, (_, index): TranscriptItem => ({
      id: `planner-history-${index}`, type: "text", role: "assistant", content: `Planner history ${index}`, status: "success",
    })),
    { id: "planner-thinking", type: "thinking", role: "assistant", status: "success",
      content: Array.from({ length: 30 }, (_, index) => `Card output line ${index}`).join("\n\n") } as TranscriptItem,
  ] : Array.from({ length: 60 }, (_, index): TranscriptItem => ({
    id: `flip-${index}`, type: index % 2 ? "thinking" : "text", role: "assistant",
    content: `LIVE_FLIP_ROW_${index} ` + "reasoning detail ".repeat(6), status: "running",
  })));
  audit.setPlannerRows = setItems;
  const [recoveringPlanningId, setRecoveringPlanningId] = React.useState<string>();
  audit.recoverPlanner = setRecoveringPlanningId;
  const state: Snapshot = { ...emptySnapshot, ...runFixture("planner-route", 1, planningActivity),
    planningId: "route-plan", config, planType: "graph", phase: "planning", paused: false, approved: false,
    planning: { planningId: "route-plan", status: "running", createdAt: 1, repository: "/mock", runId: "planner-route",
      ...plannerMetrics("route-session", 0) },
    originalGoal: "ROUTE_FLIP_GOAL", graph: { nodes: [], edges: [] },
    events: [{ type: "created", sequence: 1, planning_id: "route-plan", timestamp: 1,
      planning: { planningId: "route-plan", status: "running", createdAt: 1, roles: {}, totalPlanningDuration: 0, modelDuration: 0 } }] };
  return <div style={{ height: 800, display: "flex" }}>
    <GraphWorkbench {...workbenchDefaults} state={state} routeType={route}
      effectiveMessages={messages} isPlanning streamingPlanner plannerBase={state}
      plannerStream={{ ...workbenchDefaults.plannerStream, runId: state.runId, planningId: state.planningId, stage: "planning", items, recoveringPlanningId }}
      config={config} locked={false} pendingRequest={false}
      nodes={[]} edges={[]} nodeTypes={{}} edgeTypes={{}} tokens={tokens} />
  </div>;
}

function PlannerReviewFixture() {
  const reviewMode = new URLSearchParams(location.search).get("reviewMode");
  const background = reviewMode === "background";
  const [phase, setPhase] = useState<"initial" | "review" | "done">("initial");
  audit.startReview = () => setPhase("review");
  audit.finishReview = () => setPhase("done");
  const initial = { planningId: "plan-initial", status: "completed", createdAt: 1, repository: "/mock/review",
    runId: "review-run", ...plannerMetrics("review-session", 1) };
  const review = { planningId: "plan-review", status: phase === "review" ? "running" : "completed", createdAt: 2,
    repository: "/mock/review", runId: "review-run", ...plannerMetrics("review-session", 1) };
  const events: Snapshot["events"] = [{ type: "created", sequence: 1, timestamp: 1, planning_id: initial.planningId, planning: initial }];
  if (phase !== "initial") events.push({ type: "planner_review_started", sequence: 2, timestamp: 2, planning: review });
  if (phase === "done") events.push({ type: "planner_review_finished", sequence: 3, timestamp: 3, planning: review });
  const state: Snapshot = { ...emptySnapshot, runId: "review-run", config: { ...config, repository: "/mock/review" }, planType: "graph",
    phase: phase === "review" ? "planning" : "completed", approved: true,
    planningId: phase === "initial" ? "plan-initial" : "plan-review",
    planning: phase === "initial" ? initial : review,
    originalGoal: "Review this run", graph: { nodes: [{ id: "worker", task: "Do the work" }], edges: [] },
    nodes: { worker: { status: "completed", revision: 1, head: null, instruction: "", error: null } },
    events };
  return <div style={{ height: "calc(100vh - 64px)", display: "flex" }}>
    <GraphWorkbench {...workbenchDefaults} state={state} routeType="graph"
      effectiveMessages={[]} isPlanning={phase === "review"}
      plannerStream={{ ...workbenchDefaults.plannerStream, runId: "review-run", stage: phase === "review" && !background ? "planning" : "completed",
        items: reviewMode === "foreground" && phase !== "initial" ? [{ id: "review-live", type: "text", role: "assistant",
          content: "LIVE_REVIEW_OUTPUT", status: "success" }] : [] }}
      onAddManualNode={async () => true}
      config={{ ...config, repository: "/mock/review" }} locked={false} pendingRequest={false}
      nodes={[]} edges={[]} nodeTypes={{}} edgeTypes={{}} tokens={tokens} />
  </div>;
}

function PlannerHistoryOrderFixture() {
  const turns = ["goal", "one", "two", "three"].map((name, index) => ({
    planningId: `order-${name}`, status: "success", createdAt: (index + 1) * 100 + 10,
    goal: index ? `FOLLOW_${index}` : "ORDER_GOAL", roles: {}, totalPlanningDuration: 0, modelDuration: 0,
  }));
  const state: Snapshot = { ...emptySnapshot, ...runFixture("order-run", turns.length), config, planType: "graph", phase: "completed", approved: true,
    planningId: turns.at(-1)!.planningId, planning: turns.at(-1),
    originalGoal: "ORDER_GOAL", graph: { nodes: [], edges: [] },
    events: turns.map((planning, index) => ({ type: index ? "graph_revised" : "created",
      sequence: index + 1, timestamp: planning.createdAt, planning_id: planning.planningId, planning })) };
  const messages = turns.map(({ goal, planningId }, index) => ({
    id: `order-message-${index}`, role: "user" as const, text: goal, timestamp: (index + 1) * 100,
    runId: state.runId, plannerAttemptId: planningId,
  }));
  const plannerSteerId = new URLSearchParams(location.search).get("steer")!;
  return <React.StrictMode><div style={{ height: "calc(100vh - 64px)", display: "flex" }}>
    <GraphWorkbench {...workbenchDefaults} state={state} routeType="graph"
      effectiveMessages={[...messages,
        { id: `msg-${plannerSteerId}`, role: "user", text: "RECORDED_FOLLOW_UP", runId: state.runId,
          plannerAttemptId: state.planningId, plannerSteerId, plannerSteerStatus: "accepted" },
        { id: "unsaved", role: "user", text: "UNSAVED_FOLLOW_UP", runId: state.runId },
      ]} isPlanning={false}
      onAddManualNode={async () => true}
      config={config} locked={false} pendingRequest={false}
      nodes={[]} edges={[]} nodeTypes={{}} edgeTypes={{}} tokens={tokens} />
  </div></React.StrictMode>;
}

function NodeEntryFixture() {
  const serial = new URLSearchParams(location.search).get("mode") === "serial";
  const [selected, setSelected] = useState("");
  const [bytes, setBytes] = useState(0);
  audit.enterNode = () => setSelected("worker");
  audit.setOutputBytes = (value: number) => setBytes(value);
  audit.cachedNodeEntry = () => executionTranscriptCache.get("node-entry:worker-exec");
  const execution = executionFixture({ id: "worker-exec", node: "worker", status: "running",
    output: "", outputBytes: bytes, revision: 1, attempt: 1, startedAt: 1, completedAt: null,
    sessionId: "worker-session", worktree: "/mock", before: "", after: null });
  const state: Snapshot = { ...emptySnapshot, runId: "node-entry", config, planType: serial ? "serial" : "graph", phase: "running",
    ...(!serial && { approved: true, planningId: "node-entry-plan" }), paused: false,
    originalGoal: "Node entry goal", graph: { nodes: [{ id: "worker", task: "Worker task" }], edges: [] },
    nodes: { worker: { status: "running", revision: 1, head: null, instruction: "", error: null } },
    executions: [execution],
    events: serial ? [{ type: "direct_opened", sequence: 1, timestamp: 1 }]
      : [{ type: "created", sequence: 1, timestamp: 1, planning_id: "node-entry-plan" }] };
  return <div style={{ height: "calc(100vh - 64px)", display: "flex" }}>
    {(!serial || selected) && <GraphWorkbench {...workbenchDefaults} state={state} routeType={serial ? "serial" : "graph"} selected={serial ? "" : selected} setSelected={setSelected}
      effectiveMessages={[]} isPlanning={false}
      onAddManualNode={async () => true}
      config={config} locked={false} pendingRequest={false}
      nodes={[]} edges={[]} nodeTypes={{}} edgeTypes={{}} tokens={tokens} />}
  </div>;
}

function PlannerScrollRestoreFixture() {
  const [selected, setSelected] = useState("");
  const [width, setWidth] = useState("100%");
  audit.selectPlannerScrollView = setSelected;
  audit.setPlannerScrollWidth = setWidth;
  const state: Snapshot = { ...emptySnapshot, runId: "scroll-run", config, planType: "graph", phase: "completed", approved: true,
    planningId: "scroll-plan", originalGoal: "Planner scroll goal", graph: { nodes: [{ id: "worker", task: "Worker" }], edges: [] },
    nodes: { worker: { status: "completed", revision: 1, head: null, instruction: "", error: null } },
    events: [{ type: "created", sequence: 1, timestamp: 1, planning_id: "scroll-plan" }] };
  return <div style={{ height: "calc(100vh - 64px)", width, display: "flex" }}>
    <GraphWorkbench {...workbenchDefaults} state={state} routeType="graph" selected={selected} setSelected={setSelected}
      effectiveMessages={[]} isPlanning={false}
      onAddManualNode={async () => true}
      config={config} locked={false} pendingRequest={false}
      nodes={[]} edges={[]} nodeTypes={{}} edgeTypes={{}} tokens={tokens} />
  </div>;
}

function UnrunNodeFixture() {
  const [selected, setSelected] = useState("worker");
  const [started, setStarted] = useState(false);
  const [lines, setLines] = useState(60);
  audit.selectNode = setSelected;
  audit.startNode = () => setStarted(true);
  audit.growTask = () => setLines(previous => previous + 20);
  const output = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "FIRST_EXECUTION_OUTPUT" }] } }) + "\n";
  const state: Snapshot = { ...emptySnapshot, ...runFixture("unrun-node", started ? 2 : 1, { allow: ["resume"] }), config, phase: "paused", paused: true, approved: true, planType: "graph",
    originalGoal: "Unrun node regression", graph: { nodes: [{ id: "worker", task: Array.from({ length: lines }, (_, index) => `Task paragraph ${index}\n\n`).join("") }], edges: [] },
    nodes: { worker: { status: started ? "completed" : "waiting", canResume: false, revision: 1, head: null, instruction: "", error: null } },
    executions: started ? [executionFixture({ id: "first-execution", node: "worker", status: "completed", revision: 1, attempt: 1, output,
      startedAt: 1, completedAt: 2, sessionId: "first-session", worktree: "/mock", before: "", after: "" })] : [] };
  return <div style={{ height: "calc(100vh - 64px)", display: "flex" }}>
    <GraphWorkbench {...workbenchDefaults} state={state} routeType="graph" selected={selected} setSelected={setSelected}
      effectiveMessages={[]} isPlanning={false}
      config={config}
      locked={false} pendingRequest={false}
      nodes={[]} edges={[]} nodeTypes={{}} edgeTypes={{}} tokens={tokens} />
  </div>;
}

function PollingFixture() {
  const initial = (runId: string): Snapshot => ({
    ...emptySnapshot, ...runFixture(runId, 1, {
      active: true, live: true, scheduling: true,
      workbench: { graphView: fixtureGraphView(emptyGraph) },
    }),
    config: fixtureConfig({ repository: "/a" }), planType: "graph", approved: true, phase: "running", title: "Initial",
    events: [{ type: "created", sequence: 1, timestamp: 1 }],
  });
  const [snapshot, setSnapshot, store] = useSnapshotState(initial("view"));
  const [ids, setIds] = useState(["broken", "background", "view"]);
  const observe = useCallback((next: Snapshot) => {
    audit.observed.push(next.runId);
  }, []);
  React.useEffect(() => store.onCommit(observe), [store, observe]);
  useSnapshotPolling(store, ids, snapshot.runId, snapshot.phase);
  // The test observes display metadata without replacing the opening input at a fixed cursor.
  audit.acceptAction = () => store.commit({ ...snapshot, title: "Action result", graph: emptyGraph });
  audit.removeBroken = () => setIds(["background", "view"]);
  audit.setPollingRuns = setIds;
  audit.setPollingView = (runId: string) => flushSync(() => setSnapshot(store.latest(runId) ?? initial(runId)));
  audit.setPollingPhase = (phase: Snapshot["phase"]) => setSnapshot(previous => ({ ...previous, phase }));
  return <output data-viewed-goal data-viewed-phase={snapshot.phase}>{snapshot.title}</output>;
}
function ThinkingFixture() {
  const [output, setOutput] = useState("");
  const [items, setItems] = useState<TranscriptItem[]>([]);
  const [cardsCollapsed, setCardsCollapsed] = useState(false);
  const [hydratedCards, setHydratedCards] = useState<Map<string, any>>(() => new Map());
  const messageStart = React.useRef(0);
  audit.setCardsCollapsed = setCardsCollapsed;
  audit.setHydratedCards = (entries: Array<[string, any]>) => setHydratedCards(new Map(entries));
  audit.append = (event: any) => {
    setOutput(previous => previous + JSON.stringify(event) + "\n");
    setItems(previous => {
      if (event.type === "message_start" && event.message?.role === "assistant") {
        messageStart.current = previous.length;
        return closeThinkingItems(previous);
      }
      if (event.type === "message_update" && event.assistantMessageEvent.type.startsWith("thinking_")) {
        return updateThinkingItems(previous, event.assistantMessageEvent, messageStart.current);
      }
      if (event.type === "message_end" && event.message?.role === "assistant") {
        const next = finalizeThinkingItems(previous, event.message.content, messageStart.current);
        messageStart.current = next.length;
        return next;
      }
      return previous;
    });
  };
  return <>
    <section data-thinking-view="live">{items.map(item => <div key={item.id} data-transcript-id={item.id}><ThinkingCard item={item} /></div>)}</section>
    <section data-thinking-view="history"><VirtualizedTranscript output={output} inline cardsCollapsed={cardsCollapsed} hydratedCards={hydratedCards} /></section>
  </>;
}
function CardPresentationFixture() {
  const params = new URLSearchParams(location.search);
  const type = params.get("type") === "tool" ? "tool" : "thinking";
  const node = params.get("source") === "node";
  const [visible, setVisible] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [item, setItem] = useState<TranscriptItem>();
  const [output, setOutput] = useState("");
  const line = (event: unknown) => JSON.stringify(event) + "\n";
  audit.showCards = (historical = false) => {
    const id = `presentation-${type}`;
    setItem({ id, type: type === "tool" ? "tool_call" : "thinking", status: historical ? "success" : "running",
      content: "Already generated reasoning", toolName: "bash", args: { command: "echo presentation" },
      timestamp: historical ? 1 : Date.now() });
    const initial = type === "tool"
      ? line({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command: "echo presentation" } })
      : line({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Already generated reasoning" } });
    const completed = type === "tool"
      ? line({ type: "tool_execution_end", toolCallId: id, toolName: "bash", isError: false, result: { content: "completed" } })
      : line({ type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0 } });
    setOutput(initial + (historical ? completed : ""));
    setVisible(true);
  };
  audit.updateCard = (settle = false) => {
    setItem(previous => previous && { ...previous, status: settle ? "success" : "running",
      content: previous.content + " updated", args: { command: "echo updated" }, timestamp: Date.now() });
    setOutput(previous => previous + (type === "tool"
      ? line(settle
        ? { type: "tool_execution_end", toolCallId: "presentation-tool", toolName: "bash", isError: false, result: { content: "completed" } }
        : { type: "tool_execution_start", toolCallId: "presentation-tool", toolName: "bash", args: { command: "echo updated" } })
      : line({ type: "message_update", assistantMessageEvent: { type: settle ? "thinking_end" : "thinking_delta", contentIndex: 0, delta: " updated" } })));
  };
  // A fast operation can start and finish inside the same polled JSONL chunk.
  audit.appendCompletedCard = () => setOutput(previous => previous + (type === "tool" ? [
    { type: "tool_execution_start", toolCallId: "next-tool", toolName: "bash", args: { command: "echo next" } },
    { type: "tool_execution_end", toolCallId: "next-tool", toolName: "bash", isError: false, result: { content: "completed" } },
  ] : [
    { type: "message_start", message: { role: "assistant", content: [] } },
    { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "New reasoning" } },
    { type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0 } },
  ]).map(line).join(""));
  audit.remountCards = () => setGeneration(previous => previous + 1);
  const Mode = params.has("strict") ? React.StrictMode : React.Fragment;
  return <Mode><section key={generation} data-card-presentation={generation}>
    {visible && (node ? <VirtualizedTranscript output={output} compact /> : item && (type === "tool"
      ? <ToolCallCard item={item} /> : <ThinkingCard item={item} />))}
  </section></Mode>;
}

function MarkdownCopyFixture() {
  const [markdown, setMarkdown] = useState({
    content: 'Run `pwd` first.\n\n```bash\nprintf "<tag> & 中文"\npwd\n```\n\n```python\nprint("second")\n```',
    streaming: false,
  });
  const [scope, setScope] = useState({ runId: "", executionId: undefined as string | undefined });
  const [visible, setVisible] = useState(true);
  audit.setImageScope = (runId: string, executionId?: string) => setScope({ runId, executionId });
  audit.setMarkdownVisible = setVisible;
  audit.setMarkdown = (content: string, streaming = false) => setMarkdown({ content, streaming });
  return <WorkspaceImageProvider {...scope}>{visible &&
    <MarkdownRenderer content={markdown.content} isStreaming={markdown.streaming} streamingCursor={markdown.streaming} />
  }</WorkspaceImageProvider>;
}

function TimeTookFixture() {
  const [clock, setClock] = useState({ running: false, startedAt: 0, id: "first" });
  audit.start = (startedAt: number, id = "first") => setClock({ running: true, startedAt, id });
  audit.finish = () => setClock(previous => ({ ...previous, running: false }));
  const execution = clock.startedAt ? executionFixture({
    id: clock.id, node: "worker", revision: 1, attempt: 1,
    sessionId: "session", worktree: "/a", before: "", after: "", output: "",
    status: clock.running ? "running" : "completed", startedAt: clock.startedAt,
    completedAt: clock.running ? null : clock.startedAt + 3500,
  }) : undefined;
  return <>
    <output data-execution-time><ExecutionTimeTookText execution={execution} /></output>
    <output data-planner-time><PlannerTimeTookText isPlanning={clock.running}
      startedAt={clock.startedAt} durationSeconds={clock.startedAt ? 3.5 : null} /></output>
  </>;
}

const cases: Record<string, React.ComponentType> = {
  settings: SettingsFixture, editor: EditorFixture, bubble: BubbleFixture, unchangedBubble: UnchangedBubbleFixture,
  bubbleWithImage: () => <BubbleFixture withImage />, nodeTask: NodeTaskFixture,
  prompt: PromptFixture, compactPrompt: () => <PromptFixture compact uncontrolled />,
  landingPrompt: ModePromptFixture, compactModePrompt: () => <ModePromptFixture compact />,
  interruptPrompt: InterruptPromptFixture, transcript: TranscriptFixture, plannerTranscript: PlannerTranscriptFixture,
  transcriptOutput: TranscriptOutputFixture, filteredTranscript: FilteredTranscriptFixture, virtualScroll: VirtualScrollFixture, polling: PollingFixture, historyStatus: HistoryStatusFixture, heldHistory: HeldHistoryFixture, historyRegression: HistoryRegressionFixture, nodeEntry: NodeEntryFixture, latestScroll: LatestScrollFixture, plannerRoute: PlannerRouteFixture, plannerReview: PlannerReviewFixture, plannerHistoryOrder: PlannerHistoryOrderFixture, plannerScrollRestore: PlannerScrollRestoreFixture,
  thinking: ThinkingFixture, cardPresentation: CardPresentationFixture, unrunNode: UnrunNodeFixture,
  timeTook: TimeTookFixture, markdownCopy: MarkdownCopyFixture, historyBudget: HistoryBudgetFixture,
  promotedHistory: PromotedHistoryFixture,
};
const Component = cases[new URLSearchParams(location.search).get("case") || "settings"];
createRoot(document.getElementById("root")!).render(<Component />);

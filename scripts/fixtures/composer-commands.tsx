import { runFixture } from "./run-snapshot.ts";
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { WorkspaceBannerContext } from "../../src/components/ui/prompt-input/shared";
import { PromptBox } from "../../src/components/ui/chatgpt-prompt-input";
import { useWorkbenchRefs, useWorkbenchSession, WorkbenchSessionContext } from "../../src/hooks/useWorkbenchSession";
import { ComposerModels, type ComposerModelPatch, type ComposerScope } from "../../src/features/conversation/composerModels";
import type { ComposerDestination } from "../../src/features/conversation/domain/composerTarget";
import { piExtensions } from "../../src/services/piExtensions";
import { conversationApi } from "../../src/services/backend/conversation";
import { defaultConfig, emptySnapshot, type Snapshot } from "../../src/types";
import { roleModelConfig, updateRoleModelConfig } from "../../src/modelConfig";
import "../../src/styles.css";
import "../../src/styles-workbench.css";
import "../../src/tailwind.css";

function Fixture() {
  const params = new URLSearchParams(location.search);
  const [node, setNode] = useState<string | undefined>(params.get("node") || undefined);
  const conversationModel = params.has("conversationModel");
  const [showComposer, setShowComposer] = useState(true);
  const [bannerHost, setBannerHost] = useState<HTMLDivElement | null>(null);
  const [mode, setMode] = useState<"graph" | "serial">("graph");
  const [config, setConfig] = useState({ ...defaultConfig, repository: "/project", model: "test/one" });
  const composerRun = (runId: string) => ({
    ...runFixture(runId, 1, { active: true, live: true, activity: ["nodeRunning"] }),
    planType: "graph" as const, approved: true, phase: "running" as const,
  });
  const initial: Snapshot = { ...emptySnapshot,
    nodes: { a: { status: "running", revision: 1, head: null, instruction: "", error: null }, b: { status: "waiting", revision: 1, head: null, instruction: "", error: null } } };
  const [snapshot, setSnapshot] = useState<Snapshot>(() =>
    params.has("run") ? { ...initial, ...composerRun("run-a") } : initial);
  const working = params.has("working");
  const home = useWorkbenchSession(useWorkbenchRefs(), config, {}, mode,
    params.has("ready") && !working && !snapshot.runId && !node && showComposer);
  const [attempt, setAttempt] = useState("A");
  const [publication, setPublication] = useState(false);
  const { runId } = snapshot;
  const destination: ComposerDestination | null | undefined = !working ? undefined : params.has("unresolved") ? null
    : node ? { kind: "steer", role: publication ? "merger" : "task",
      target: { runId, node, executionId: publication ? "publication" : `exec-${node}-${attempt}` } }
    : { kind: "planner", target: { runId, planningId: `plan-${attempt}` } };
  const [calls, setCalls] = useState<unknown[]>([]);
  const [value, setValue] = useState("");
  const save = async (scope: ComposerScope, settings: ComposerModelPatch) => {
    setCalls(calls => [...calls, { scope, settings }]);
    const node = scope.node;
    if (node) setSnapshot(snapshot => {
      const current = snapshot.nodes[node];
      const modelConfig = { ...roleModelConfig(config, scope.role), ...current.modelConfig, ...settings };
      return { ...snapshot, nodes: { ...snapshot.nodes, [node]: { ...current, modelConfig, modelOverride: true } } };
    });
    else setConfig(config => updateRoleModelConfig(config, scope.role, settings));
  };
  const rename = async (runId: string, title: string) => {
    const next = await conversationApi.composerRename({ runId, title });
    setCalls(calls => [...calls, { rename: { runId, title } }]);
    setSnapshot(next);
  };
  return <ComposerModels.Provider value={{ config, snapshot, envOverrides: {}, save, rename, supportsAmbientHooks: true, ready: params.has("ready") || undefined,
    authorHook: (author, sourceRunId) => { setCalls(previous => [...previous, { author, sourceRunId }]); return true; } }}>
    <div style={{ margin: "16px auto 0", maxWidth: 700 }}>
      <button onClick={() => setMode(mode === "graph" ? "serial" : "graph")}>Switch mode</button>
      <button onClick={() => setNode(node === "a" ? "b" : "a")}>Switch node</button>
      {working && <button onClick={() => setAttempt("B")}>Switch attempt</button>}
      {node === "merger" && <button onClick={() => setPublication(true)}>View publication</button>}
      {params.has("replace") && <button onClick={() => setValue("newer draft")}>Replace draft</button>}
      <button onClick={() => setSnapshot(previous => ({ ...previous, ...composerRun(previous.runId === "run-a" ? "run-b" : "run-a") }))}>Switch run</button>
      <button onClick={() => setConfig(previous => ({ ...previous, repository: previous.repository === "/project" ? "/other-project" : "/project" }))}>Switch project</button>
      <button onClick={() => { void piExtensions.setEnabled('fixture-extension', false); }}>Disable fixture extension</button>
      <button onClick={() => setShowComposer(previous => !previous)}>Toggle composer</button>
      <button onClick={() => setConfig(previous => updateRoleModelConfig(previous, "planner", { model: "test/two", thinkingLevel: "off" }))}>Apply newer settings</button>
    </div>
    <div style={{ margin: "320px auto 0", maxWidth: 700 }}>
      <div className="floating-error-banner-container" ref={setBannerHost} />
      <WorkspaceBannerContext.Provider value={bannerHost}>
      <WorkbenchSessionContext.Provider value={home}>
      {showComposer && <PromptBox repository={config.repository} runId={snapshot.runId || undefined} node={node}
        nodeSessionId={params.get("nodeSessionId") ?? undefined}
        conversationModel={conversationModel} planMode={mode} isWorking={working} isMerger={publication} destination={destination}
        value={value} onChange={event => setValue(event.target.value)}
        onSubmit={async (text, options) => {
          const ref = await (options?.opening ? home?.scope.ready() : home?.scope.readyForNewConversation());
          if (home && (!ref || !home.scope.current(ref))) return false;
          setCalls(calls => [...calls, { prompt: text, ...ref, openingTicket: options?.opening?.ticket,
            ...(options?.commandInstance && { commandInstance: options.commandInstance, requestId: options.requestId }),
            ...(params.has('intent') ? { literalSlash: options?.literalSlash } : {}) }]);
          return true;
        }} />}
      </WorkbenchSessionContext.Provider>
      </WorkspaceBannerContext.Provider>
      {/* Keep test data out of layout so focusing a control cannot scroll the fixture sideways. */}
      <output hidden>{JSON.stringify({ calls, config, nodes: snapshot.nodes, title: snapshot.title })}</output>
    </div>
  </ComposerModels.Provider>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);

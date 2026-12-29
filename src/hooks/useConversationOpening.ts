import { useState } from "react";
import { t } from "../i18n";
import type { Config, PlanMode } from "../types";
import type { WorkbenchSessionRef } from "../services/apiContract.generated";
import type { RunForeground } from "./useRunForeground";
import type { ConversationWorkbench } from "../features/conversation/useConversationWorkbench";
import type { WorkbenchSession } from "./useWorkbenchSession";
import type { RepositoryAccess } from "./useRepositoryStatus";
import type { ProviderCatalog } from "../services/providerAuth";
import { ownsOpening } from "../features/conversation/application/workbenchRefs";
import { openingPreflight } from "../features/conversation/application/openingPreflight";
import { openingView, userMessage, type OpeningOptions, type OpeningView, type StartResult } from "../features/conversation/application/openingLifecycle";

type StartOpening = (launch: { goal: string; options: OpeningOptions; workbench: WorkbenchSessionRef },
  preview?: OpeningView) => StartResult;

interface Options {
  config: Config;
  runId: string;
  workbench: Pick<ConversationWorkbench, "planMode" | "starts">;
  foreground: Pick<RunForeground, "foregroundGeneration" | "setError">;
  home: WorkbenchSession;
  onHomeSelection: () => void;
  repositoryStatus: RepositoryAccess["repositoryStatus"];
  compileError?: string;
  setModal: (modal: "settings") => void;
  getCatalog: () => ProviderCatalog | null | undefined;
  envOverrides: Record<string, string>;
}

export function useConversationOpening(inputs: Options) {
  const { home, runId, workbench, foreground, onHomeSelection, config, repositoryStatus,
    compileError, envOverrides, getCatalog, setModal } = inputs;
  const { planMode, starts } = workbench;
  const { foregroundGeneration, setError } = foreground;
  const visit = foregroundGeneration.current;
  const [preview, setPreview] = useState<{
    scope: NonNullable<WorkbenchSession>["scope"]; visit: number; view: OpeningView; cancel?: () => void;
  }>();
  // The snapshot store can publish the provisional identity one render before
  // React commits its messages. Keep the same opening row across that boundary.
  const opening = preview && preview.visit === visit &&
    (preview.scope === home?.scope || preview.view.state.runId === runId) ? preview.view : undefined;

  const preflight = (mode: PlanMode) => {
    const problem = mode === "graph" && compileError ? { error: compileError }
      : openingPreflight(config, mode, envOverrides, repositoryStatus, getCatalog());
    if (!problem) return true;
    if (problem.settings) setModal("settings");
    setError(problem.error);
    return false;
  };

  const openConversation = async (input: string, options: OpeningOptions | undefined,
    launchers: Record<PlanMode, StartOpening>) => {
    const scope = home?.scope;
    if (!scope || scope.repository !== config.repository || scope.mode !== planMode) {
      setError(t("正在加载后端设置，请稍后重试；若加载失败，请在侧边栏重试。"));
      return false;
    }
    // A held plugin opening already has a binding. Remember it before any
    // refusal; only an explicit retry may offer it a second time.
    const held = options?.opening;
    const previewNeeded = !held && !home.ref;
    if (previewNeeded && !preflight(planMode)) return false;
    const selection = held ? scope.ready() : scope.readyForNewConversation();
    // Selection has no Run yet. Cancel this local send alone, preserving
    // the draft and Home binding for the user's next explicit action.
    let cancel: (() => void) | undefined;
    const selected = previewNeeded && planMode === "serial" ? Promise.race([
      selection, new Promise<undefined>(resolve => { cancel = () => resolve(undefined); }),
    ]) : selection;
    onHomeSelection();
    // Present the actual workbench, but do not publish a Run, claim Home's
    // draft or create an interrupt target until selection succeeds.
    let view: OpeningView | undefined;
    if (previewNeeded) {
      const id = starts.nextProvisionalId();
      const goal = input.trim();
      view = openingView(id, planMode, config, goal, userMessage(goal, options ?? {}, id));
      setPreview({ scope, visit, view, cancel });
    }
    try {
      // Home owns selection errors and their recovery actions. Do not also
      // forward the raw refusal to the composer's generic submission banner.
      const ref = await selected.catch(() => undefined);
      if (!ref || !scope.current(ref) || visit !== foregroundGeneration.current) return false;
      if (held) {
        if (!ownsOpening(ref, held)) return false;
        scope.hold(ref, held);
      }
      return launchers[planMode]({ goal: input, options: { ...options, fromHome: true }, workbench: ref }, view).completion;
    } finally {
      if (view) setPreview(current => current?.view === view ? undefined : current);
    }
  };
  return { preflight, openConversation, opening, cancelSelection: preview?.cancel };
}

import { useEffect, useState } from "react";
import type { StartDirect } from "../direct/application/launch";
import { submissionId, type ComposerSubmission } from "../conversation/application/submission";
import { useStableCallback } from "../../hooks/useStableCallback";
import { t } from "../../i18n";
import type { HookAuthorOptions } from "../conversation/composerModels";
import { ambientApi } from "../../services/backend/ambient";
import { notifyHookRunChanges, subscribeHookRunChanges, subscribeRuntimeEventsStatus } from "../../services/runtimeEvents";
import type { PlanRouteType, Snapshot } from "../../types";
import type { ConversationIndex } from "../conversation/conversationIndex";

export function useAmbientHookRuns(repository: string, index: ConversationIndex, ready: boolean) {
  const [hooks, setHooks] = useState<{
    hookAuthors?: ReadonlySet<string>;
    hookTargets?: ReadonlySet<string>;
    hasProjectHooks?: boolean;
  }>({});
  useEffect(() => {
    setHooks({});
    if (!repository || !ready) return;
    let generation = 0;
    const refresh = async () => {
      const ticket = ++generation;
      try {
        const { runs, hasHooks } = await ambientApi.ambientHookRuns(repository);
        if (ticket !== generation) return;
        setHooks({ ...index.recordHookRuns(repository, runs), hasProjectHooks: hasHooks });
      } catch { /* Reconcile on reconnect or when the workspace regains focus. */ }
    };
    void refresh();
    const unsubscribe = subscribeHookRunChanges(refresh);
    const stopStatus = subscribeRuntimeEventsStatus(status => { if (status.connected) void refresh(); });
    window.addEventListener("focus", refresh);
    return () => { generation++; unsubscribe(); stopStatus(); window.removeEventListener("focus", refresh); };
  }, [repository, ready, index]);
  return hooks;
}

export function useAmbientHookAuthor(state: Snapshot, setError: (message: string) => void, routeType: PlanRouteType,
  startDirect: StartDirect, send: (prompt: string, submission?: ComposerSubmission) => boolean | Promise<boolean>) {
  return useStableCallback((prompt: string, sourceRunId: string | undefined, { separateWriter, preserveLandingDraft, directCursor }: HookAuthorOptions) => {
    if (sourceRunId && sourceRunId !== state.runId) return false;
    // Only slash commands and edits reuse the current Direct. The dialog never does.
    if (sourceRunId && !separateWriter && (state.planType ?? routeType) === "serial") {
      if (!state.graph.nodes.length || sourceRunId.startsWith("pending-")) {
        setError(t("Direct 会话正在启动，请稍后再提交 Hook。"));
        return false;
      }
      return Promise.resolve(send(prompt, directCursor && submissionId(directCursor))).then(accepted => {
        if (accepted) notifyHookRunChanges();
        return accepted;
      });
    }
    if (!sourceRunId) return startDirect({ goal: prompt,
      options: { fromHome: !preserveLandingDraft, onRunStarted: notifyHookRunChanges } }).accepted;
    // Keep the original binding until the separate writer has a durable Run ID.
    return new Promise<boolean>(resolve => {
      const { completion } = startDirect({ goal: prompt, options: {
        onRunStarted: () => { notifyHookRunChanges(); resolve(true); },
      } });
      void completion.then(() => resolve(false));
    });
  });
}

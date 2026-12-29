import { useEffect } from "react";
import { t } from "../i18n";
import type { CommandOpening, WorkbenchSessionRef } from "../services/apiContract.generated";
import { ApiRequestError, isTransientReadError } from "../services/apiErrors";
import { conversationApi } from "../services/backend/conversation";
import { subscribeCommandOpenings, subscribeRuntimeEventsStatus, isRuntimeEventsConnected } from "../services/runtimeEvents";
import { startVisibilityPolling } from "../services/visibilityPolling";
import type { PlanMode } from "../types";
import { useStableCallback } from "./useStableCallback";
import { useBackendLifetime } from "./useBackendLifetime";
import type { WorkbenchSession } from "./useWorkbenchSession";
import { sessionProblem } from "../features/conversation/application/workbenchRefs";
import type { ConversationCursor } from "../features/conversation/domain/composerTarget";
import { validOpening } from "../features/conversation/application/submission";

// Observe Pi's held input independently of slash commands. Only reads are
// retried. A rejected Home opening belongs to Pi until explicit resolution.
export function useSessionOpenings(
  home: WorkbenchSession, saved: { sessionRunId: string; sessionId?: string } | undefined,
  repository: string | undefined, mode: PlanMode | undefined, enabled: boolean, readKey: unknown,
  receive: (turn: CommandOpening, ref?: WorkbenchSessionRef, observed?: ConversationCursor) => Promise<boolean>,
  warn: (message: string) => void, observe: () => ConversationCursor | undefined,
) {
  const backend = useBackendLifetime();
  const submit = useStableCallback(receive);
  const capture = useStableCallback(observe);
  const warning = useStableCallback(warn);
  const scope = home?.scope, ref = home?.ref, refused = home?.refused;
  useEffect(() => {
    if (!enabled || !mode || !repository || (!ref && !saved) || refused) return;
    let retired = false;
    let failures = 0;
    const current = () => !retired && !backend.aborted && (!scope || !!ref && scope.current(ref));
    const poll = startVisibilityPolling(async () => {
      if (!current()) return null;
      // A pending saved command can cross an edit without changing the
      // Pi session ID. Never refresh its destination after the async read.
      const observed = saved && mode === "serial" ? capture() : undefined;
      let turn: CommandOpening | null;
      try {
        turn = await conversationApi.extensionCommand(ref
          ? { operation: "pending_opening", ...ref, repository, mode }
          : { operation: "pending_opening", ...saved!, repository, mode });
      } catch (error) {
        if (!current()) return null;
        if (isTransientReadError(error)) return Math.min(1000 * 2 ** failures++, 10000);
        if (error instanceof ApiRequestError && error.code === "RUN_NOT_FOUND") return null;
        if (ref && scope && sessionProblem(error)) { scope.report(error, ref); return null; }
        throw error;
      }
      if (!current()) return null;
      failures = 0;
      if (!turn || document.hidden) return isRuntimeEventsConnected() ? 10000 : 1500;
      if (!validOpening(turn, ref)) {
        warning(t("扩展返回的消息无效，未发送。"));
        return null;
      }
      const accepted = await submit(turn, ref, observed);
      if (!accepted && saved && !backend.aborted) await conversationApi.extensionCommand({
        ...saved, operation: "cancel", commandId: turn.ticket, repository, instance: turn.instance,
      });
      return null;
    }, 0, document, Infinity, () => {
      if (current()) warning(t("无法检查扩展消息，请打开 / 菜单重试。"));
    });
    const offOpening = subscribeCommandOpenings(poll.wake);
    const offTransport = subscribeRuntimeEventsStatus(poll.wake);
    return () => { retired = true; offOpening(); offTransport(); poll(); };
  }, [backend, enabled, mode, repository, saved, scope, ref, refused, readKey, submit, warning, capture]);
}

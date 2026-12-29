import { t } from "../../i18n";
import type { PlanMode } from "../../types";
import { CompletedWithoutResultError } from "../../services/apiErrors";
import type { ConversationPort } from "../../services/conversationCommands";
import { projectionReadStart } from "../../services/observationOrder";
import { dispatchTiming } from "../../services/turnTiming";
import type { RunForeground } from "../../hooks/useRunForeground";
import { beginOpening, rejected, type OpeningContext, type OpeningView } from "../conversation/application/openingLifecycle";
import { isExpiredSession, sessionProblem } from "../conversation/application/workbenchRefs";
import type { PublishRunReceipt } from "../conversation/application/runPublication";
import { directFailureDisposition, directRequest, type DirectLaunch } from "./application/launch";

interface DirectInputs extends OpeningContext {
  conversation: Pick<ConversationPort, "startDirect">;
  publishRunReceipt: PublishRunReceipt;
  foreground: Pick<RunForeground, "run" | "setError" | "foregroundGeneration" | "runNavigation">;
  preflight: (mode: PlanMode) => boolean;
  isBootstrapReady: boolean;
}

/** One JSON write, owned by its Home claim and provisional conversation.
 * A lost reply can promote only the ID verified by the operation receipt. */
export function useDirectStart(context: DirectInputs) {
  const { foreground, session, snapshots, config, conversation, publishRunReceipt, index } = context;
  const { foregroundGeneration, runNavigation, setError } = foreground;
  const generation = foregroundGeneration.current;
  return (launch: DirectLaunch, preview?: OpeningView) => {
    if (generation !== foregroundGeneration.current || runNavigation.pendingId !== null) return rejected();
    if (!context.isBootstrapReady) {
      setError(t("正在加载后端设置，请稍后重试；若加载失败，请在侧边栏重试。"));
      return rejected();
    }
    const request = directRequest(launch, config);
    const { goal } = request;
    if ((!goal && !request.images?.length) || !context.preflight("serial")) return rejected();
    const since = snapshots.capture();
    const opening = beginOpening(context, "serial", goal, launch.options, directFailureDisposition,
      launch.workbench, preview, launch.editedMessage);
    if (!opening.provisionalId) {
      setError(opening.error ?? t("会话已切换，请重试。"));
      return rejected();
    }
    const { provisionalId, submission } = opening;
    runNavigation.cancel();
    const current = () => generation === foregroundGeneration.current && runNavigation.pendingId === null;
    const bindTiming = dispatchTiming("direct", launch.options.sentAt ?? performance.now());
    const completion = foreground.run(async () => {
      let admitted: string | undefined;
      const promote = (id: string, observed = since) => {
        if (admitted || snapshots.isDeleted(id) || !snapshots.connected(observed)) return;
        admitted = id;
        opening.promote(id);
        bindTiming(id);
        index.noteRunMessage(id, config.repository, false);
        index.rememberMode(id, "serial");
      };
      try {
        if (!current() || !snapshots.connected(since)) return false;
        const accepted = submission.dispatch();
        const snapshot = await conversation.startDirect(request);
        accepted();
        // A status lookup can follow a restart. Only the receipt's named
        // read, never a stale write response, can cross that connection.
        const observed = projectionReadStart(snapshot) ?? since;
        promote(snapshot.runId, observed);
        if (!admitted) return true;
        publishRunReceipt(snapshot, { runId: admitted, generation }, { since: observed });
        snapshots.push(admitted);
        return true;
      } catch (error) {
        const disposition = submission.fail(error);
        if (error instanceof CompletedWithoutResultError && error.confirmedRunId) promote(error.confirmedRunId);
        if (admitted) snapshots.push(admitted);
        if (current() && snapshots.connected(since)) {
          if (disposition !== "rejected") setError(t("无法打开对话，请刷新对话列表。"));
          else if (!launch.workbench || !isExpiredSession(error)) {
            setError(sessionProblem(error) ?? (error instanceof Error ? error.message : String(error)));
          }
        }
        return disposition !== "rejected";
      } finally {
        opening.finish();
        if (!admitted) session.removeProvisionalRunId(provisionalId);
      }
    }, { acceptWhenDetached: true });
    return { accepted: true, completion };
  };
}

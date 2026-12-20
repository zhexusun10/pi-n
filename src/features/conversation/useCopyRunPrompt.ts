import { useRef } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { t } from "../../i18n";
import { runtimeService } from "../../services/runtime";
import { ambientHookSummary } from "../../services/ambientHookMessage";
import type { RunOperations } from "./useRunOperations";

export function useCopyRunPrompt(setError: RunOperations["setError"]) {
  const copyPromptRequestRef = useRef(0);
  const handleCopyRunPrompt = async (runId: string, provisionalPrompt?: string) => {
    const request = ++copyPromptRequestRef.current;
    const loadError = t("获取对话提示词失败，请稍后重试。");
    const emptyError = t("此对话没有可复制的提示词。");
    const clipboardError = t("复制提示词失败，请检查剪贴板权限。");
    setError(previous => [loadError, emptyError, clipboardError].includes(previous) ? "" : previous);

    const clipboard = navigator.clipboard;
    if (!clipboard || (!clipboard.write && !clipboard.writeText)) {
      setError(clipboardError);
      return;
    }
    const promptPromise = (async () => {
      let prompt = provisionalPrompt;
      if (!runId.startsWith("pending-")) {
        try {
          // Labels are display caches and may be stale. Read the selected Run
          // without switching conversations or falling back to a cached title.
          const snapshot = await runtimeService.history(runId);
          if (snapshot.runId !== runId) throw new Error("Run identity mismatch");
          prompt = snapshot.originalGoal;
        } catch {
          throw new Error(loadError);
        }
      }
      // A slower request must not overwrite a newer copy selection.
      if (request !== copyPromptRequestRef.current) throw new Error("Copy superseded");
      if (!prompt) throw new Error(emptyError);
      return ambientHookSummary(prompt);
    })();
    // ClipboardItem lets the browser receive the write during the user gesture,
    // even if reading the backend takes longer than transient activation lasts.
    try {
      if (clipboard.write && typeof ClipboardItem !== "undefined") {
        const blob = promptPromise.then(prompt => new Blob([prompt], { type: "text/plain" }));
        // A synchronous ClipboardItem/write failure can occur before Promise.all
        // subscribes; still consume a later backend rejection in that case.
        void blob.catch(() => {});
        await Promise.all([promptPromise, clipboard.write([new ClipboardItem({ "text/plain": blob })])]);
      } else {
        await clipboard.writeText(await promptPromise);
      }
    } catch (error) {
      if (request === copyPromptRequestRef.current) {
        setError(error instanceof Error && (error.message === loadError || error.message === emptyError) ? error.message : clipboardError);
      }
    }
  };
  return {
    copyRunPrompt: useStableCallback(handleCopyRunPrompt),
    cancelPromptCopy: useStableCallback(() => { copyPromptRequestRef.current += 1; }),
  };
}

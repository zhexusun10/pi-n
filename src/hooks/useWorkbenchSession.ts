import { createContext, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { t } from "../i18n";
import { roleModelConfig } from "../modelConfig";
import type { Config, PlanMode } from "../types";
import { piExtensions } from "../services/piExtensions";
import { ApiRequestError } from "../services/apiErrors";
import type { WorkbenchSessionRef } from "../services/apiContract.generated";
import { conversationApi } from "../services/backend/conversation";
import { sessionProblem, WorkbenchRefs, type WorkbenchOpening } from "../features/conversation/application/workbenchRefs";
import { useBackendLifetime } from "./useBackendLifetime";

export function useWorkbenchRefs() {
  const backend = useBackendLifetime();
  const refs = useMemo(() => new WorkbenchRefs(conversationApi.workbenchSession, backend), [backend]);
  useLayoutEffect(() => {
    const leave = (event: PageTransitionEvent) => { if (!event.persisted) refs.leave(); };
    window.addEventListener("pagehide", leave);
    return () => window.removeEventListener("pagehide", leave);
  }, [refs]);
  return refs;
}

type View = { id?: string; ref?: WorkbenchSessionRef; problem?: string; retryable?: boolean };

// A scope is one visible selection, not just a project or mode string.
// The command menu, display and ordinary submit all observe the same scope.
export function useWorkbenchSession(refs: WorkbenchRefs, config: Config, env: Record<string, string>,
  mode: PlanMode, visible: boolean) {
  const { repository } = config;
  const { model, thinkingLevel } = roleModelConfig(config, mode === "serial" ? "nodeAgent" : "planner", env);
  const revision = useSyncExternalStore(piExtensions.subscribeSelection, piExtensions.getSelectionRevision);
  const [generation, renew] = useState(0);
  // Model changes rotate the selected binding, not the editor or the
  // mounted extension form. Only a different logical owner retires them.
  const owner = useMemo(() => ({}), [refs, repository, generation]);
  const [snapshot, publish] = useState<{ owner: object; view: View }>();
  const scope = useMemo(() => {
    if (!visible) return;
    let active = false;
    let pending: Promise<WorkbenchSessionRef> | undefined;
    const view: View = {};
    const update = (patch: View) => {
      Object.assign(view, patch);
      if (active && !refs.lifetime.aborted) publish({ owner: scope, view: { ...view } });
    };
    const current = (ref: WorkbenchSessionRef) =>
      active && view.ref === ref && refs.owns(repository, ref);
    const report = (error: unknown, ref: WorkbenchSessionRef) => {
      const message = sessionProblem(error);
      if (message && current(ref) && error instanceof ApiRequestError &&
          error.code !== "SESSION_IN_USE" && error.code !== "SESSION_INPUT_CHANGED") update({ problem: message });
    };
    const ready = (refresh = false) => {
      if (!active || refs.lifetime.aborted) return Promise.reject(new Error(t("会话已切换，请重试。")));
      if (pending && !refresh) return pending;
      if (refresh) update({ ref: undefined });
      const task = refs.select(repository, { mode, model, thinkingLevel }, revision, id => update({ id }), refresh, () => active)
        .then(ref => {
          if (!active || !ref || task !== pending) throw new Error(t("会话已切换，请重试。"));
          update({ ref, problem: undefined, retryable: false });
          return ref;
        }, error => {
          if (task === pending) update({
            ref: undefined, problem: sessionProblem(error) ?? t("无法打开会话，输入已保留。"),
            retryable: !!view.id && error instanceof ApiRequestError && error.code === "SESSION_IN_USE",
          });
          throw error;
        });
      pending = task;
      return task;
    };
    const scope = {
      owner, repository, mode, ready, current, report,
      hold(ref: WorkbenchSessionRef, opening: WorkbenchOpening) {
        if (!current(ref)) return;
        refs.hold(repository, ref, mode, opening);
        update({});
      },
      mount() {
        active = true;
        void ready().catch(() => {});
        return () => { active = false; };
      },
      retry() {
        if (!active || !view.retryable) return;
        // Only a definitive busy response may be retried in place. Do
        // not reload Pi resources or let an observer retry it implicitly.
        pending = undefined;
        update({ retryable: false, problem: undefined });
        void ready().catch(() => {});
      },
      restart() {
        if (!active) return;
        active = false;
        refs.forget(repository);
        renew(n => n + 1);
      },
    };
    return scope;
  }, [visible, refs, repository, mode, model, thinkingLevel, revision, owner]);
  useLayoutEffect(() => scope?.mount(), [scope]);
  const view = snapshot?.owner === scope ? snapshot?.view : undefined;
  return scope && { scope, id: refs.displayId(repository), ...view, refused: refs.refused(repository)?.opening };
}

export type WorkbenchSession = ReturnType<typeof useWorkbenchSession>;
export const WorkbenchSessionContext = createContext<WorkbenchSession>(undefined);

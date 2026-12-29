import { createContext, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { t } from "../i18n";
import { roleModelConfig } from "../modelConfig";
import type { Config, PlanMode } from "../types";
import { piExtensions } from "../services/piExtensions";
import { ApiRequestError } from "../services/apiErrors";
import type { WorkbenchSessionRef } from "../services/apiContract.generated";
import { conversationApi } from "../services/backend/conversation";
import { watchWorkbenchPage } from "../services/workbenchPage";
import { isExpiredSession, sessionProblem, WorkbenchRefs, type SelectionIntent, type WorkbenchOpening } from "../features/conversation/application/workbenchRefs";
import { useBackendLifetime } from "./useBackendLifetime";

export function useWorkbenchRefs() {
  const backend = useBackendLifetime();
  const refs = useMemo(() => new WorkbenchRefs(conversationApi.workbenchSession, backend), [backend]);
  useLayoutEffect(() => {
    const page = watchWorkbenchPage(refs.lifetime, {
      onOrphans: ids => refs.reclaimOrphans(ids),
      onLeave: () => refs.leave(),
    });
    const unsubscribe = refs.watchLeases(page.update);
    return () => {
      unsubscribe();
      page.dispose();
    };
  }, [refs]);
  return refs;
}

type View = {
  id?: string;
  ref?: WorkbenchSessionRef;
  problem?: { message: string; retryable: boolean };
};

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
    let expired: unknown;
    const view: View = {};
    const update = (patch: View) => {
      Object.assign(view, patch);
      if (active && !refs.lifetime.aborted) publish({ owner: scope, view: { ...view } });
    };
    const current = (ref: WorkbenchSessionRef) =>
      active && view.ref === ref && refs.owns(repository, ref);
    const expire = (error: unknown) => {
      expired = error;
      pending = undefined;
      update({ id: undefined, ref: undefined, problem: undefined });
    };
    const report = (error: unknown, ref: WorkbenchSessionRef) => {
      if (current(ref) && isExpiredSession(error)) expire(error);
    };
    const start = (intent: SelectionIntent | "newConversation") => {
      if (!active || refs.lifetime.aborted) return Promise.reject(new Error(t("会话已切换，请重试。")));
      if (expired) {
        // Never replay an opening or restart plugins on a background read.
        // Only a new user submission or explicit catalog refresh can start fresh.
        if ((intent !== "newConversation" && intent !== "refresh") || refs.refused(repository)) {
          return Promise.reject(expired);
        }
        refs.forget(repository);
        expired = undefined;
        intent = "select";
      }
      if (pending && intent !== "refresh") return pending;
      if (intent === "refresh") update({ ref: undefined });
      const display = (id: string) => { if (id !== view.id) update({ id }); };
      const selection = intent === "newConversation" ? "select" : intent;
      const task = refs.select(repository, { mode, model, thinkingLevel }, revision, display, selection, () => active)
        .then(ref => {
          if (!active || !ref || task !== pending) throw new Error(t("会话已切换，请重试。"));
          update({ ref, problem: undefined });
          return ref;
        }, error => {
          if (task !== pending) throw error;
          if (isExpiredSession(error)) expire(error);
          else update({
            ref: undefined,
            problem: {
              message: sessionProblem(error) ?? t("无法打开会话，输入已保留。"),
              retryable: !!view.id && error instanceof ApiRequestError && error.code === "SESSION_IN_USE",
            },
          });
          throw error;
        });
      pending = task;
      return task;
    };
    const ready = (refresh = false) => start(refresh ? "refresh" : "select");
    const scope = {
      owner, repository, mode, ready, current, report,
      get expired() { return !!expired; },
      readyForNewConversation: () => start("newConversation"),
      hold(ref: WorkbenchSessionRef, opening: WorkbenchOpening) {
        if (!current(ref)) return;
        refs.hold(repository, ref, mode, opening);
        update({});
      },
      mount() {
        active = true;
        // A new composer initially renders the previous mode. Do not
        // serialize the user's actual choice behind a speculative startup.
        // Explicit sends/catalog reads call ready() immediately; existing
        // Homes (including suspended inputs) never wait for this window.
        const prepare = () => { if (!pending) void start("speculate").catch(() => {}); };
        let timer: number | undefined;
        let frame: number | undefined;
        if (refs.displayId(repository)) prepare();
        else {
          // In a hidden desktop shell the clock can run well before the
          // first content frame. Give the composer a paint opportunity.
          frame = requestAnimationFrame(() => {
            frame = requestAnimationFrame(() => { timer = window.setTimeout(prepare, 150); });
          });
        }
        return () => {
          active = false;
          if (frame !== undefined) cancelAnimationFrame(frame);
          window.clearTimeout(timer);
        };
      },
      retry() {
        if (!active || !view.problem?.retryable) return;
        // Only a definitive busy response may be retried in place. Do
        // not reload Pi resources or let an observer retry it implicitly.
        pending = undefined;
        update({ problem: undefined });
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

import { useCallback, useEffect, useState } from "react";
import type { HookArtifacts } from "../../services/ambientHook";
import { ambientApi } from "../../services/backend/ambient";
import { subscribeHookActivity, subscribeRuntimeEventsStatus } from "../../services/runtimeEvents";

export function useHookArtifacts(repository: string, ids: string, working = false) {
  const load = useCallback((signal: AbortSignal) =>
    ambientApi.ambientHookArtifacts(repository, ids.split(","), signal), [repository, ids]);
  return useHookGroups(load, ids, working);
}

// Both the project view and conversation cards need the same acknowledgement
// ordering. A project view also listens for Hooks that were not in its last read.
export function useHookGroups<T extends Pick<HookArtifacts, "id" | "status" | "activity">>(
  fetchGroups: (signal: AbortSignal) => Promise<T[]>, ids = "", working = false,
) {
  // A read covers all Hooks, but each write needs its own acknowledgement.
  // Keep its identity until a read started after that write has settled.
  const [request, setRequest] = useState(() => new Map<string, { paused: boolean }>());
  const [read, setRead] = useState({ groups: [] as T[], ids: null as string | null, failed: false, request });
  const refresh = (hookId: string, paused: boolean) =>
    setRequest(previous => new Map(previous).set(hookId, { paused }));
  useEffect(() => {
    // Retain the keyed editors (including a rejected submission's draft), but
    // do not read or display the previous turn's artifacts during a new turn.
    if (working) {
      setRead(previous => previous.ids ? { ...previous, ids: null } : previous);
      return;
    }
    const controller = new AbortController();
    const hookIds = ids ? ids.split(",") : null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let loading = false, dirty = false, checks = 0;
    const scheduleActivity = () => {
      if (dirty) return;
      dirty = true;
      clearTimeout(timer);
      if (!loading) timer = setTimeout(load, 180);
    };
    const load = async () => {
      if (loading) { dirty = true; return; }
      clearTimeout(timer);
      dirty = false;
      loading = true;
      let pending = false;
      try {
        const result = await fetchGroups(controller.signal);
        if (controller.signal.aborted) return;
        setRead({ groups: result, ids, failed: false, request });
        pending = result.some(group => group.status === "pending" || group.activity?.some(item => item.status === "accepted"));
      } catch {
        if (controller.signal.aborted) return;
        // A failed read on a different branch must not expose its predecessor's cards.
        setRead(previous => ({ ids, failed: true, request,
          groups: previous.ids === ids ? previous.groups : previous.groups.filter(group => group.id && hookIds?.includes(group.id)),
        }));
      }
      loading = false;
      // A receipt may finish during this read. Coalesce bursts and briefly
      // poll for pending activation or delivery if events are disconnected.
      if (dirty) timer = setTimeout(load, 180);
      else if (pending && checks++ < 3) timer = setTimeout(load, 1200);
      else timer = undefined;
    };
    const stopActivity = subscribeHookActivity(id => {
      if (!hookIds || hookIds.includes(id)) scheduleActivity();
    });
    const stopStatus = subscribeRuntimeEventsStatus(status => { if (status.connected) void load(); });
    window.addEventListener("focus", load);
    void load();
    return () => {
      controller.abort(); clearTimeout(timer); stopActivity(); stopStatus();
      window.removeEventListener("focus", load);
    };
  }, [fetchGroups, ids, working, request]);

  const visible = !working && read.ids === ids;
  const confirmedPause = (id?: string) => {
    if (!id || request.get(id) === read.request.get(id)) return;
    return request.get(id)?.paused;
  };
  return { groups: read.groups, visible, failed: read.failed, refreshing: read.request !== request,
    confirmedPause, refresh, retry: () => setRequest(new Map()) };
}

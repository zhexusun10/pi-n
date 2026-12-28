import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  createDesktopTerminal,
  isWorkspaceTerminalSupported,
  killDesktopTerminal,
  resizeDesktopTerminal,
  subscribeDesktopTerminalEvents,
  writeDesktopTerminal,
} from "../services/desktopTerminal";
import { workspaceKey } from "../services/workspaceConversations";
import { t } from "../i18n";

export type WorkspaceTerminalMode = "open" | "minimized" | "maximized";
export type WorkspaceTerminalStatus = "starting" | "running" | "exited" | "error";

export interface WorkspaceTerminalEntry {
  workspaceKey: string;
  number: number; // Stable session identity within its dock, including across restarts.
  group: number; // Panes in the same group are visible side by side.
  workspacePath: string;
  instanceId: number; // Unique PTY generation; late async replies must match this ID.
  sessionId: string | null;
  shell: string;
  ptyBackend?: "conpty" | "unix";
  closing: boolean;
  status: WorkspaceTerminalStatus;
  exitCode: number | null;
  error: string | null;
}

export interface WorkspaceTerminalDock {
  key: string;
  mode: WorkspaceTerminalMode;
  height: number;
  tabs: WorkspaceTerminalEntry[];
  selected: number;
  nextNumber: number;
}

export interface WorkspaceTerminalControl {
  supported: boolean;
  active: boolean;
  running: boolean;
  disabled: boolean;
  onToggle: () => void;
}

export const WorkspaceTerminalContext = createContext<WorkspaceTerminalControl | null>(null);

export function useWorkspaceTerminalControl(): WorkspaceTerminalControl | null {
  return useContext(WorkspaceTerminalContext);
}

const DEFAULT_HOME_TERMINAL_KEY = "__pi_n_default_home__";
const DEFAULT_TERMINAL_HEIGHT = 240;
const MAX_BUFFERED_CHUNKS_BYTES = 256 * 1024;

type OutputListener = (chunk: Uint8Array) => void | Promise<void>;

// An early channel frame is not consumed just because it fits in memory.
// Carry its completion through both handoffs: session registration and
// renderer attachment. Native delivery waits here; HTTP has its own cursor
// and can keep appending to the bounded buffer while the renderer loads.
class PendingBuffer {
  private chunks: Uint8Array[] = [];
  private bytes = 0;
  private finish!: (done: void | PromiseLike<void>) => void;
  private readonly rendered = new Promise<void>(resolve => { this.finish = resolve; });
  exit?: number | null;

  append(bytes: Uint8Array) {
    this.chunks.push(bytes);
    this.bytes += bytes.length;
    while (this.bytes > MAX_BUFFERED_CHUNKS_BYTES && this.chunks.length > 1) {
      this.bytes -= this.chunks.shift()!.length;
    }
    return this.rendered;
  }

  drain(listener: OutputListener) {
    this.finish(Promise.all(this.chunks.map(async chunk => listener(chunk))).then(() => {}));
  }

  discard() {
    this.finish();
  }
}

function discardBuffers(buffers: Map<string, PendingBuffer> | Map<number, PendingBuffer>) {
  for (const buffer of buffers.values()) buffer.discard();
  buffers.clear();
}

export function selectedTerminal(dock: WorkspaceTerminalDock) {
  return dock.tabs.find(tab => tab.number === dock.selected)!;
}

export function useWorkspaceTerminals(activeWorkspacePath: string) {
  const supported = isWorkspaceTerminalSupported();
  const trimmedWorkspacePath = activeWorkspacePath.trim();
  const activeKey = trimmedWorkspacePath ? workspaceKey(trimmedWorkspacePath) : DEFAULT_HOME_TERMINAL_KEY;

  const [byWorkspace, setByWorkspace] = useState(() => new Map<string, WorkspaceTerminalDock>());
  const [failedDock, setFailedDock] = useState<string | null>(null);
  // PTY replies, startup output and rapid UI actions can arrive before React commits.
  // Publish each immutable update to both readers; never reset the ref during render.
  const docksRef = useRef(byWorkspace);
  const putDock = useCallback((key: string, dock: WorkspaceTerminalDock | null) => {
    const next = new Map(docksRef.current);
    if (dock) next.set(key, dock);
    else next.delete(key);
    docksRef.current = next;
    setByWorkspace(next);
  }, []);
  const latestEntry = useCallback((entry: WorkspaceTerminalEntry) =>
    docksRef.current.get(entry.workspaceKey)?.tabs.find(tab => tab.instanceId === entry.instanceId), []);
  const patchEntry = useCallback((entry: WorkspaceTerminalEntry, patch: Partial<WorkspaceTerminalEntry>) => {
    const dock = docksRef.current.get(entry.workspaceKey);
    if (!dock) return;
    putDock(dock.key, { ...dock, tabs: dock.tabs.map(tab => tab.instanceId === entry.instanceId ? { ...tab, ...patch } : tab) });
  }, [putDock]);

  const nextInstanceIdRef = useRef(1);
  const sessionsRef = useRef(new Map<string, WorkspaceTerminalEntry>());
  const listenersByInstanceRef = useRef(new Map<number, OutputListener>());
  const pendingBuffersRef = useRef(new Map<number, PendingBuffer>());
  const sizesRef = useRef(new Map<number, { cols: number; rows: number }>());
  const eventUnsubscribeRef = useRef<(() => void) | null>(null);
  const eventSubscribePromiseRef = useRef<Promise<void> | null>(null);
  const mountedRef = useRef(true);
  const pendingCreatesRef = useRef(0);
  const closedSessionIdsRef = useRef(new Set<string>());
  const earlyEventsRef = useRef(new Map<string, PendingBuffer>());

  const killSession = useCallback((sessionId: string) => {
    sessionsRef.current.delete(sessionId);
    earlyEventsRef.current.get(sessionId)?.discard();
    earlyEventsRef.current.delete(sessionId);
    const closed = closedSessionIdsRef.current;
    if (closed.size >= 128) closed.delete(closed.values().next().value!);
    closed.add(sessionId);
    void killDesktopTerminal(sessionId).catch(() => {});
  }, []);

  const pushOutputForInstance = useCallback((instanceId: number, bytes: Uint8Array) => {
    if (bytes.length === 0) return;
    const listener = listenersByInstanceRef.current.get(instanceId);
    if (listener) {
      return listener(bytes);
    }
    let buffer = pendingBuffersRef.current.get(instanceId);
    if (!buffer) {
      buffer = new PendingBuffer();
      pendingBuffersRef.current.set(instanceId, buffer);
    }
    return buffer.append(bytes);
  }, []);

  const attachOutputListener = useCallback((instanceId: number, listener: OutputListener) => {
    listenersByInstanceRef.current.set(instanceId, listener);
    const pending = pendingBuffersRef.current.get(instanceId);
    if (pending) {
      pendingBuffersRef.current.delete(instanceId);
      pending.drain(listener);
    }
    return () => {
      if (listenersByInstanceRef.current.get(instanceId) === listener) listenersByInstanceRef.current.delete(instanceId);
    };
  }, []);

  const handleExit = useCallback((sessionId: string, exitCode: number | null) => {
    const entry = sessionsRef.current.get(sessionId);
    sessionsRef.current.delete(sessionId);
    if (entry) patchEntry(entry, { status: "exited", sessionId: null, exitCode });
  }, [patchEntry]);

  const earlyEvents = useCallback((sessionId: string) => {
    if (pendingCreatesRef.current <= 0 || closedSessionIdsRef.current.has(sessionId)) return;
    let pending = earlyEventsRef.current.get(sessionId);
    if (!pending) {
      if (earlyEventsRef.current.size >= 32) {
        const oldest = earlyEventsRef.current.keys().next().value!;
        earlyEventsRef.current.get(oldest)?.discard();
        earlyEventsRef.current.delete(oldest);
      }
      pending = new PendingBuffer();
      earlyEventsRef.current.set(sessionId, pending);
    }
    return pending;
  }, []);

  const ensureEventSubscription = useCallback((): Promise<void> => {
    if (eventUnsubscribeRef.current) return Promise.resolve();
    if (eventSubscribePromiseRef.current) return eventSubscribePromiseRef.current;
    const task = subscribeDesktopTerminalEvents({
      onOutput: (event) => {
        const entry = sessionsRef.current.get(event.sessionId);
        if (entry) return pushOutputForInstance(entry.instanceId, event.data);
        return earlyEvents(event.sessionId)?.append(event.data);
      },
      onExit: (event) => {
        if (sessionsRef.current.has(event.sessionId)) handleExit(event.sessionId, event.exitCode);
        else {
          const pending = earlyEvents(event.sessionId);
          if (pending) pending.exit = event.exitCode;
        }
      },
    }).then((unlisten) => {
      if (!mountedRef.current) unlisten();
      else eventUnsubscribeRef.current = unlisten;
    }).finally(() => { eventSubscribePromiseRef.current = null; });
    eventSubscribePromiseRef.current = task;
    return task;
  }, [pushOutputForInstance, earlyEvents, handleExit]);

  useEffect(() => {
    mountedRef.current = true;
    const releaseSessions = () => {
      for (const sessionId of sessionsRef.current.keys()) killSession(sessionId);
      discardBuffers(earlyEventsRef.current);
      discardBuffers(pendingBuffersRef.current);
      sizesRef.current.clear();
    };
    const handlePageHide = () => {
      // Invalidate pending creates too (including navigation into the back-forward cache).
      docksRef.current = new Map();
      setByWorkspace(docksRef.current);
      releaseSessions();
    };
    window.addEventListener("pagehide", handlePageHide);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("pagehide", handlePageHide);
      eventUnsubscribeRef.current?.();
      eventUnsubscribeRef.current = null;
      releaseSessions();
      listenersByInstanceRef.current.clear();
    };
  }, [killSession]);

  const releaseEntry = useCallback((entry: WorkspaceTerminalEntry) => {
    if (entry.sessionId) killSession(entry.sessionId);
    pendingBuffersRef.current.get(entry.instanceId)?.discard();
    pendingBuffersRef.current.delete(entry.instanceId);
    listenersByInstanceRef.current.delete(entry.instanceId);
    sizesRef.current.delete(entry.instanceId);
  }, [killSession]);

  const spawn = useCallback(async (entry: WorkspaceTerminalEntry, size?: { cols: number; rows: number }) => {
    pendingCreatesRef.current++;
    try {
      await ensureEventSubscription();
      if (!mountedRef.current || latestEntry(entry)?.closing !== false) return;
      const info = await createDesktopTerminal(entry.workspacePath, size?.cols, size?.rows);
      const current = latestEntry(entry);
      if (!mountedRef.current || !current || current.closing) {
        killSession(info.sessionId);
        return;
      }
      sessionsRef.current.set(info.sessionId, entry);
      // Make this instance writable before xterm can respond to ConPTY startup output.
      patchEntry(entry, {
        workspacePath: info.cwd,
        sessionId: info.sessionId,
        shell: info.shell,
        ptyBackend: info.ptyBackend,
        status: "running",
      });
      const early = earlyEventsRef.current.get(info.sessionId);
      earlyEventsRef.current.delete(info.sessionId);
      if (early) {
        early.drain(chunk => pushOutputForInstance(entry.instanceId, chunk));
        if (early.exit !== undefined) handleExit(info.sessionId, early.exit);
      }
    } catch (error) {
      const current = latestEntry(entry);
      if (mountedRef.current && current && !current.closing) {
        patchEntry(entry, { status: "error", error: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      if (--pendingCreatesRef.current === 0) discardBuffers(earlyEventsRef.current);
    }
  }, [ensureEventSubscription, latestEntry, killSession, patchEntry, pushOutputForInstance, handleExit]);

  const createTerminal = useCallback((splitFrom?: WorkspaceTerminalEntry) => {
    if (!supported) return;
    const previous = docksRef.current.get(activeKey);
    const dock = previous && !selectedTerminal(previous).closing ? previous : null;
    const source = splitFrom && dock?.tabs.find(tab => tab.instanceId === splitFrom.instanceId);
    if (splitFrom && !source) return;
    setFailedDock(null);
    const number = dock?.nextNumber ?? 1;
    const entry: WorkspaceTerminalEntry = {
      workspaceKey: activeKey, number, group: source?.group ?? number, instanceId: nextInstanceIdRef.current++,
      workspacePath: source?.workspacePath ?? trimmedWorkspacePath,
      status: "starting", closing: false, shell: "", sessionId: null, error: null, exitCode: null,
    };
    const tabs = [...(dock?.tabs ?? [])];
    tabs.splice(source ? tabs.indexOf(source) + 1 : tabs.length, 0, entry);
    putDock(activeKey, {
      key: activeKey,
      mode: dock?.mode === "maximized" ? "maximized" : "open",
      height: previous?.height ?? DEFAULT_TERMINAL_HEIGHT,
      tabs,
      selected: number,
      nextNumber: number + 1,
    });
    void spawn(entry, dock ? sizesRef.current.get((source ?? selectedTerminal(dock)).instanceId) : undefined);
  }, [supported, activeKey, trimmedWorkspacePath, putDock, spawn]);

  const toggleActiveTerminal = useCallback(() => {
    const dock = docksRef.current.get(activeKey);
    if (!dock || selectedTerminal(dock).closing) createTerminal();
    else putDock(activeKey, { ...dock, mode: dock.mode === "minimized" ? "open" : "minimized" });
  }, [activeKey, createTerminal, putDock]);

  const selectTerminal = useCallback((entry: WorkspaceTerminalEntry) => {
    const dock = docksRef.current.get(entry.workspaceKey);
    if (dock && dock.selected !== entry.number && latestEntry(entry)) putDock(dock.key, { ...dock, selected: entry.number });
  }, [latestEntry, putDock]);

  const minimizeTerminal = useCallback((key: string) => {
    const dock = docksRef.current.get(key);
    if (dock) putDock(key, { ...dock, mode: "minimized" });
  }, [putDock]);

  const toggleMaximizeTerminal = useCallback((key: string) => {
    const dock = docksRef.current.get(key);
    if (dock) putDock(key, { ...dock, mode: dock.mode === "maximized" ? "open" : "maximized" });
  }, [putDock]);

  const finishCloseTerminal = useCallback((entry: WorkspaceTerminalEntry) => {
    if (latestEntry(entry)?.closing) putDock(entry.workspaceKey, null);
  }, [latestEntry, putDock]);

  const closeTerminal = useCallback((entry: WorkspaceTerminalEntry) => {
    const current = latestEntry(entry);
    if (!current || current.closing) return;
    const dock = docksRef.current.get(entry.workspaceKey)!;
    releaseEntry(current);
    if (dock.tabs.length === 1) {
      if (dock.mode === "minimized" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) putDock(dock.key, null);
      else patchEntry(entry, { closing: true, sessionId: null }); // Last tab animates the entire dock out.
      return;
    }
    const index = dock.tabs.indexOf(current);
    const tabs = dock.tabs.filter(tab => tab !== current);
    // Prefer a surviving pane of this split over jumping to the next unrelated shell.
    const neighbor = tabs[index]?.group === current.group ? tabs[index]
      : tabs[index - 1]?.group === current.group ? tabs[index - 1] : tabs[index] ?? tabs[index - 1];
    const selected = current.number === dock.selected ? neighbor.number : dock.selected;
    putDock(dock.key, { ...dock, selected, tabs });
  }, [latestEntry, releaseEntry, patchEntry, putDock]);

  const discardDock = useCallback((key: string) => {
    const dock = docksRef.current.get(key);
    if (!dock) return;
    // A failed host cannot animate a close. Removing its entries also fences
    // outstanding creates: spawn will kill any late session by instance ID.
    for (const tab of dock.tabs) releaseEntry(tab);
    putDock(key, null);
  }, [releaseEntry, putDock]);
  const closeTerminalForPath = useCallback((path: string) => discardDock(workspaceKey(path)), [discardDock]);
  const handleDockFailure = useCallback((key: string) => {
    discardDock(key);
    setFailedDock(key);
  }, [discardDock]);

  const handleSurfaceFailure = useCallback((entry: WorkspaceTerminalEntry) => {
    const current = latestEntry(entry);
    if (!current || current.closing || current.status === "error") return;
    const dock = docksRef.current.get(current.workspaceKey)!;
    if (dock.tabs.length === 1) return handleDockFailure(dock.key);
    // The dock and sibling shells are healthy. Keep this tab as a restart target.
    releaseEntry(current);
    patchEntry(current, { status: "error", sessionId: null, error: t("无法加载终端界面。") });
  }, [latestEntry, handleDockFailure, releaseEntry, patchEntry]);

  const restartTerminal = useCallback((entry: WorkspaceTerminalEntry) => {
    const current = latestEntry(entry);
    if (!current || current.closing || (current.status !== "error" && current.status !== "exited")) return;
    const size = sizesRef.current.get(current.instanceId);
    releaseEntry(current);
    const next: WorkspaceTerminalEntry = {
      ...current, instanceId: nextInstanceIdRef.current++, status: "starting",
      sessionId: null, ptyBackend: undefined, error: null, exitCode: null,
    };
    patchEntry(current, next);
    void spawn(next, size);
  }, [latestEntry, releaseEntry, patchEntry, spawn]);

  const setTerminalHeight = useCallback((key: string, height: number) => {
    const dock = docksRef.current.get(key);
    const clamped = Math.round(Math.max(160, Math.min(600, height)));
    if (dock && Number.isFinite(clamped) && dock.height !== clamped) putDock(key, { ...dock, height: clamped });
  }, [putDock]);

  const writeTerminalInput = useCallback((entry: WorkspaceTerminalEntry, data: string) => {
    const current = latestEntry(entry);
    if (!current?.sessionId || current.status !== "running") return;
    const showError = (error: string | null) => {
      const latest = latestEntry(entry);
      if (latest?.sessionId === current.sessionId && latest?.status === "running" && latest.error !== error) patchEntry(entry, { error });
    };
    void writeDesktopTerminal(current.sessionId, data).then(
      () => showError(null), error => showError(error instanceof Error ? error.message : String(error)),
    );
  }, [latestEntry, patchEntry]);

  const resizeTerminal = useCallback((entry: WorkspaceTerminalEntry, cols: number, rows: number) => {
    const current = latestEntry(entry);
    if (!current || current.closing || cols <= 0 || rows <= 0) return;
    sizesRef.current.set(entry.instanceId, { cols, rows });
    if (current.sessionId) void resizeDesktopTerminal(current.sessionId, cols, rows).catch(() => {});
  }, [latestEntry]);

  const docks = useMemo(() => Array.from(byWorkspace.values()), [byWorkspace]);
  const activeDock = byWorkspace.get(activeKey);
  const running = Boolean(activeDock && !selectedTerminal(activeDock).closing);
  const active = running && activeDock?.mode !== "minimized";
  const control = useMemo<WorkspaceTerminalControl | null>(() => supported
    ? { supported, active, running, disabled: false, onToggle: toggleActiveTerminal } : null,
  [supported, active, running, toggleActiveTerminal]);

  return {
    supported, activeWorkspaceKey: activeKey, docks, hasDockedTerminal: running && activeDock?.mode === "open", control,
    handleDockFailure, handleSurfaceFailure, dockFailed: failedDock === activeKey, dismissDockFailure: () => setFailedDock(null),
    createTerminal, selectTerminal, minimizeTerminal, toggleMaximizeTerminal, closeTerminal, finishCloseTerminal,
    closeTerminalForPath, restartTerminal, setTerminalHeight, writeTerminalInput, resizeTerminal, attachOutputListener,
  };
}

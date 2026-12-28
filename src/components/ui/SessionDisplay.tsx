import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AnimatePresence } from "motion/react";
import { Pin, X } from "lucide-react";
import { t } from "../../i18n";
import type { PlanMode } from "../../types";
import type { SessionComponent } from "../../services/apiContract.generated";
import { conversationApi } from "../../services/backend/conversation";
import { useBackendLifetime } from "../../hooks/useBackendLifetime";
import { connectionApi } from "../../services/backend/connection";
import { isProtocolMismatch } from "../../services/apiErrors";
import { isRuntimeEventsConnected, RUNTIME_EVENTS_WATCHDOG_MS, subscribeRuntimeEventsStatus, subscribeSessionUi } from "../../services/runtimeEvents";
import { startVisibilityPolling, type PollingController } from "../../services/visibilityPolling";
import { PromptSuggestions, type PromptSuggestionProps } from "./prompt-input/PromptSuggestions";
import { pluginText, type PluginLabel } from "./prompt-input/pluginText";
import { copyPluginText, PluginText } from "./prompt-input/PluginLabel";
import { SessionInteraction, type SessionEditor } from "./SessionInteraction";
import { loadXtermSurface } from "../terminal/loadXterm";
import { loadableSurface } from "./lazySurface";
import type { SessionTuiProps } from "./SessionTui";
import { interactionKind, type InteractionKind, type ExtensionUIRequest } from "../../services/composerCommands";

const SessionTui = loadableSurface(
  loadXtermSurface<SessionTuiProps>("SessionTui", () => import("./SessionTui")),
  (_, retry) => <button type="button" className="prompt-session-stale" onClick={retry}>{t("重新加载扩展界面")}</button>,
);

type Props = {
  onBinding: (binding?: EditorBinding) => void;
  onCapture: (focused: boolean) => void;
  workbenchSessionId?: string; repository?: string; mode?: PlanMode;
  runId?: string; node?: string; sessionId?: string;
  busy: boolean; children: ReactNode; editor: SessionEditor;
};
type TextRow = { key: string; area: "toolbar" | "upper"; label: PluginLabel };
type RequestRow = { mode?: PlanMode; key: string; area: InteractionKind; request: ExtensionUIRequest };
export type EditorBinding = Extract<SessionComponent, { kind: "editor" }>;
type NativeRow = { mode?: PlanMode; key: string; area: "inline" | "panel"; focus: string | null };
type Row = TextRow | RequestRow | NativeRow | { key: string; mode?: PlanMode; area: "editor"; binding: EditorBinding };

function isRequest(value: unknown): value is ExtensionUIRequest {
  if (!value || typeof value !== "object") return false;
  const request = value as Partial<ExtensionUIRequest>;
  return request.type === "extension_ui_request" && typeof request.id === "string" &&
    typeof request.method === "string" &&
    [request.title, request.message, request.placeholder, request.prefill, request.text].every(v => v === undefined || typeof v === "string") &&
    (request.options === undefined || (Array.isArray(request.options) && request.options.every(v => typeof v === "string")));
}

// Project one Pi process at a time. Replacing a status cannot replace a
// widget with the same key, and each role has its own waiting interactions.
function rows(items: SessionComponent[], mode?: PlanMode): Row[] {
  if (!Array.isArray(items)) throw new Error("Invalid Pi session display");
  const result: Row[] = [];
  const pending = new Set<RequestRow["area"]>();
  for (const item of items) {
    if (typeof item?.key !== "string") throw new Error("Invalid Pi component key");
    if (item.kind === "tui") {
      if ((item.area !== "above" && item.area !== "below") || typeof item.multiline !== "boolean" ||
          !(item.focus === null || typeof item.focus === "string")) throw new Error("Invalid Pi terminal");
      const inline = item.area === "below" && !item.multiline && !item.focus;
      result.push({ key: item.key, mode, area: inline ? "inline" : "panel", focus: item.focus });
      continue;
    }
    if (item.kind === "editor") {
      if (![item.shortcuts, item.triggers, item.arguments].every(list =>
        Array.isArray(list) && list.every(value => typeof value === "string"))) throw new Error("Invalid Pi editor");
      result.push({ key: item.key, mode, area: "editor", binding: item });
      continue;
    }
    if (item.kind === "interaction") {
      if (!isRequest(item.request)) throw new Error("Invalid Pi interaction");
      const area = interactionKind(item.request.method);
      if (!area) throw new Error("Invalid Pi interaction");
      if (!pending.has(area)) result.push({ mode, area, key: item.key, request: item.request });
      pending.add(area);
      continue;
    }
    // Scope identical plugin keys to their Home sessions without adding
    // session metadata to the text the extension chose to display.
    const key = JSON.stringify([mode, item.kind, item.key]);
    let label: PluginLabel;
    if (item.kind === "status" && typeof item.text === "string") label = pluginText(item.text);
    else if (item.kind === "widget" && Array.isArray(item.lines) && item.lines.every(line => typeof line === "string")) {
      label = pluginText(item.lines);
    } else throw new Error("Invalid Pi session display");
    if (label.text.trim()) result.push({ key, label, area: item.kind === "status" || item.below ? "toolbar" : "upper" });
  }
  return result;
}

const DisplayContext = createContext<{ items: Row[]; mode?: PlanMode; stale?: boolean; editor?: SessionEditor }>({ items: [] });

function DisplayRow({ row }: { row: TextRow }) {
  const inline = row.area === "toolbar";
  return <div className="prompt-session-item" dir="auto" title={inline ? row.label.text : undefined}>
    <PluginText value={row.label} inline={inline} />
  </div>;
}

export function SessionStatus() {
  const { items } = useContext(DisplayContext);
  const statuses = items.filter((row): row is TextRow | NativeRow => row.area === "toolbar" || row.area === "inline");
  if (!statuses.length) return null;
  return <StatusStrip statuses={statuses} />;
}

// Consume only the gap between the tools and the model controls.
function StatusStrip({ statuses }: { statuses: (TextRow | NativeRow)[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  // A status stays unpinned across progress updates, until Pi withdraws its key.
  const [unpinned, setUnpinned] = useState<Map<string, "hidden" | "preview">>(() => new Map());
  const [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    if (!unpinned.size) return;
    const active = new Set(statuses.map(row => row.key));
    const remaining = new Map([...unpinned].filter(([key]) => active.has(key)));
    if (remaining.size !== unpinned.size) setUnpinned(remaining);
  }, [unpinned, statuses]);
  const togglePin = (key: string) => {
    const strip = ref.current!;
    if (strip.contains(document.activeElement)) strip.focus({ preventScroll: true });
    setUnpinned(current => {
      const next = new Map(current);
      if (!next.delete(key)) next.set(key, "hidden");
      return next;
    });
  };
  useLayoutEffect(() => {
    const strip = ref.current!;
    // Only re-entering the status strip previews a dismissed item. The tools,
    // unused space and model controls are outside this hit target.
    const preview = (show: boolean) => setUnpinned(current => {
      const state = show ? "preview" : "hidden";
      if (![...current.values()].some(value => value !== state)) return current;
      return new Map([...current.keys()].map(key => [key, state]));
    });
    // Layout changes alone can fire pointerenter under a stationary cursor.
    // Wait for actual movement and only preview once per visit.
    let inside = false;
    const move = (event: PointerEvent) => {
      if (inside || event.pointerType === "touch") return;
      inside = true;
      preview(true);
    };
    const leave = (event: PointerEvent) => {
      inside = false;
      if (event.pointerType !== "touch" && !strip.matches(":focus-visible, :has(:focus-visible)")) preview(false);
    };
    const tap = (event: PointerEvent) => {
      if (event.pointerType === "touch") preview(strip.contains(event.target as Node));
    };
    const focus = () => preview(true);
    const blur = (event: FocusEvent) => {
      if (event.relatedTarget instanceof Node && strip.contains(event.relatedTarget)) return;
      if (!strip.matches(":hover")) preview(false);
    };
    document.addEventListener("pointerdown", tap);
    strip.addEventListener("pointermove", move);
    strip.addEventListener("pointerleave", leave);
    strip.addEventListener("focusin", focus);
    strip.addEventListener("focusout", blur);
    // The available width can change when the model or tool menu changes,
    // even if the plugin has not published a new status.
    const measure = () => {
      setOverflow(strip.clientWidth > 0 && strip.scrollWidth > strip.clientWidth);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    observer.observe(content.current!);
    measure();
    let timer: number | undefined;
    const scroll = () => {
      strip.toggleAttribute("data-scrolling", true);
      clearTimeout(timer);
      timer = window.setTimeout(() => strip.removeAttribute("data-scrolling"), 650);
    };
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.shiftKey || event.deltaX || !event.deltaY || strip.scrollWidth <= strip.clientWidth) return;
      event.preventDefault();
      strip.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : 1);
    };
    strip.addEventListener("scroll", scroll, { passive: true });
    strip.addEventListener("wheel", wheel, { passive: false });
    return () => {
      observer.disconnect();
      document.removeEventListener("pointerdown", tap);
      strip.removeEventListener("pointermove", move);
      strip.removeEventListener("pointerleave", leave);
      strip.removeEventListener("focusin", focus);
      strip.removeEventListener("focusout", blur);
      clearTimeout(timer);
      strip.removeEventListener("scroll", scroll);
      strip.removeEventListener("wheel", wheel);
    };
  }, []);
  return <div className="prompt-session-status-slot">
    <div className="prompt-session-status" ref={ref} onClick={event => event.stopPropagation()} onCopy={copyPluginText}
      role="group" aria-label={t("扩展状态")} tabIndex={overflow || unpinned.size ? 0 : -1}
      onKeyDown={event => {
        if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
        const strip = event.currentTarget;
        if (event.key === "Home") strip.scrollLeft = 0;
        else if (event.key === "End") strip.scrollLeft = strip.scrollWidth;
        else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          strip.scrollLeft += (event.key === "ArrowLeft" ? -1 : 1) * Math.min(strip.clientWidth, 48);
        } else return;
        event.preventDefault();
        event.stopPropagation();
      }}>
      <div className="prompt-session-status-content" ref={content}>
        {statuses.map(row => {
          const state = unpinned.get(row.key);
          const action = state ? t("固定扩展状态") : t("隐藏扩展状态");
          return <div className="prompt-status-entry" key={row.key} data-state={state}
            inert={state === "hidden"} aria-hidden={state === "hidden" || undefined}>
            <div className="prompt-status-line">
              {"label" in row ? <DisplayRow row={row} /> : <SessionTui screen={row.key} inline />}
              <button type="button" className="prompt-status-action" aria-label={action} title={action}
                onMouseDown={event => event.preventDefault()} onClick={() => togglePin(row.key)}>
                <X size={13} /><Pin size={12} />
              </button>
            </div>
          </div>;
        })}
      </div>
    </div>
  </div>;
}

function subscribeVisibility(changed: () => void) {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
}

export function SessionPanel({ suggestions, notice, dialog }: {
  suggestions?: PromptSuggestionProps; notice?: ReactNode; dialog?: ReactNode;
}) {
  const { items, mode, stale, editor } = useContext(DisplayContext);
  const visible = useSyncExternalStore(subscribeVisibility, () => !document.hidden, () => false);
  const widgets = items.filter((row): row is TextRow => row.area === "upper");
  const panels = items.filter((row): row is NativeRow => row.area === "panel");
  const requests = items.filter((row): row is RequestRow => "request" in row);
  const open = panels.length || widgets.length || requests.length || suggestions || notice || dialog || stale;
  const foreground = (row: RequestRow) => visible && (!row.mode || row.mode === mode);
  // Exactly one question may own focus. An editor write is a proposal,
  // so it must not block a plugin waiting for an answer.
  const question = !dialog && requests.find(row => row.area === "dialog" && foreground(row));
  const capture = panels.find(row => row.focus);
  return <AnimatePresence>{!!open && <div className="prompt-session-panel" data-placement="above"
    onClick={event => event.stopPropagation()} onCopy={copyPluginText}>
    <div className="prompt-session-content">
      {suggestions && !capture && <PromptSuggestions {...suggestions} />}
      {stale && <div className="prompt-session-stale" role="status">
        {t("扩展状态暂时无法更新，正在重试。")}
      </div>}
      {widgets.length > 0 && <div className="prompt-session-widgets">
        {widgets.map(row => <DisplayRow key={row.key} row={row} />)}
      </div>}
      {panels.map(row => <SessionTui key={row.key} screen={row.key}
        focus={visible && !dialog && !question && capture === row ? row.focus : null} />)}
      <AnimatePresence propagate={!!notice || requests.length > 0}>
        {notice}
        {editor && requests.map(row =>
          <SessionInteraction key={row.key} kind={row.area} receipt={row.key} editor={editor} request={row.request}
            active={foreground(row) && (row.area === "notice" || row === question || (row.area === "write" && !dialog && !question))} />)}
      </AnimatePresence>
      {dialog}
    </div>
  </div>}</AnimatePresence>;
}

// Updates rerender just the display. The editor is always the same child,
// including while the selected Home role or the displayed items change.
export function SessionDisplay({ workbenchSessionId, repository, mode, runId, node, sessionId, busy, children, editor, onBinding, onCapture }: Props) {
  // A display's scopes, version and input handles expire with its backend.
  const backend = useBackendLifetime();
  const target = useMemo(() => {
    if (workbenchSessionId && !runId) return { operation: "home", workbenchSessionId, repository } as const;
    if (!runId || runId.startsWith("pending-") || (node && !sessionId)) return;
    return { operation: "run", runId, sessionId } as const;
  }, [workbenchSessionId, repository, runId, node, sessionId, backend]);
  const [view, setView] = useState<{ target: typeof target; items: Row[]; stale: boolean }>();
  const controller = useRef<PollingController | null>(null);
  useEffect(() => {
    if (!target) return;
    const abort = new AbortController();
    const signal = connectionApi.untilBackendChange(abort.signal);
    let version: string | undefined, scopes: string[] | undefined;
    let unchanged = 0, hasItems = false;
    const poll = startVisibilityPolling(async () => {
      try {
        const reply = await conversationApi.sessionUi({ ...target, version }, signal);
        if (signal.aborted) return null;
        const data = reply.display;
        if (data !== null) {
          const items = Array.isArray(data) ? rows(data) : [...rows(data.serial, "serial"), ...rows(data.graph, "graph")];
          version = reply.version;
          scopes = reply.scopes;
          unchanged = 0;
          hasItems = items.length > 0;
          setView({ target, items, stale: false });
        } else unchanged++;
        // Pushes wake the serial reader even during an in-flight read. If
        // events are unavailable, fall back to short polls for moving widgets.
        if (isRuntimeEventsConnected()) return RUNTIME_EVENTS_WATCHDOG_MS;
        return hasItems ? Math.min(650, 60 * 2 ** Math.min(4, unchanged)) : 1200;
      } catch (error) {
        if (signal.aborted) return null;
        version = scopes = undefined;
        if (isProtocolMismatch(error)) {
          console.error(error.message);
          setView(undefined);
          return null;
        }
        setView(current => current?.target === target && !current.stale ? { ...current, stale: true } : current);
        return 2000;
      }
    });
    controller.current = poll;
    const unsubscribe = subscribeSessionUi(poll.wake, () => scopes);
    const disconnect = subscribeRuntimeEventsStatus(poll.wake);
    return () => {
      unsubscribe();
      disconnect();
      controller.current = null;
      abort.abort();
      poll();
    };
  }, [target]);
  useEffect(() => { controller.current?.wake(); }, [busy, mode]);
  const items = view && view.target === target ? view.items : [];
  const binding = items.find(row => row.area === "editor" && (!row.mode || row.mode === mode));
  useLayoutEffect(() => {
    onBinding(binding?.area === "editor" ? binding.binding : undefined);
  }, [binding, onBinding]);
  // Keep background roles alive in Pi. Only the selected role mounts a
  // terminal, so switching views cannot send input to the previous one.
  const display = items.filter(row => row.area !== "editor" && (!("focus" in row) || !row.mode || row.mode === mode));
  const captured = display.some(row => "focus" in row && row.focus);
  useLayoutEffect(() => { onCapture(captured); }, [captured, onCapture]);
  return <DisplayContext.Provider value={{ items: display, mode, editor, stale: view?.stale && display.length > 0 }}>
    {children}
  </DisplayContext.Provider>;
}

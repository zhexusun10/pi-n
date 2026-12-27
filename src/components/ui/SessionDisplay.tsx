import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { t } from "../../i18n";
import type { PlanMode } from "../../types";
import type { SessionComponent } from "../../services/apiContract.generated";
import { conversationApi } from "../../services/backend/conversation";
import { isRuntimeEventsConnected, RUNTIME_EVENTS_WATCHDOG_MS, subscribeRuntimeEventsStatus, subscribeSessionUi } from "../../services/runtimeEvents";
import { startVisibilityPolling, type PollingController } from "../../services/visibilityPolling";
import { PromptSuggestions, type PromptSuggestionProps } from "./prompt-input/PromptSuggestions";
import { pluginText } from "./prompt-input/pluginText";
import { SessionInteraction, type SessionEditor } from "./SessionInteraction";
import { SessionTui } from "./SessionTui";
import { interactionKind, type InteractionKind, type ExtensionUIRequest } from "../../services/composerCommands";

type Props = {
  onBinding: (binding?: EditorBinding) => void;
  onCapture: (focused: boolean) => void;
  instance?: string; repository?: string; mode?: PlanMode;
  runId?: string; node?: string; sessionId?: string;
  busy: boolean; children: ReactNode; editor: SessionEditor;
};
type TextRow = { mode?: PlanMode; key: string; area: "toolbar" | "upper"; text: string };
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
    const key = JSON.stringify([mode, item.kind, item.key]);
    let text: string;
    if (item.kind === "status" && typeof item.text === "string") text = pluginText(item.text);
    else if (item.kind === "widget" && Array.isArray(item.lines) && item.lines.every(line => typeof line === "string")) {
      text = pluginText(item.lines.join("\n"));
    } else throw new Error("Invalid Pi session display");
    if (text.trim()) result.push({ mode, key, text, area: item.kind === "status" || item.below ? "toolbar" : "upper" });
  }
  return result;
}

const DisplayContext = createContext<{ items: Row[]; mode?: PlanMode; stale?: boolean; editor?: SessionEditor }>({ items: [] });

function DisplayRow({ row, mode }: { row: TextRow; mode?: PlanMode }) {
  const { mode: owner, text } = row;
  const background = owner && owner !== mode;
  const inline = row.area === "toolbar";
  const label = owner === "serial" ? "Direct" : "Compile";
  return <div className="prompt-session-item" data-mode={owner} data-background={background || undefined}
    title={inline ? text : undefined}>
    {owner && (background || !inline) && <span className="prompt-session-role">
      {label}{background && " · " + t("后台")}
    </span>}
    <span dir="auto">{inline ? text.replace(/\r?\n/g, "   ") : text}</span>
  </div>;
}

export function SessionStatus() {
  const { items, mode } = useContext(DisplayContext);
  const statuses = items.filter((row): row is TextRow | NativeRow => row.area === "toolbar" || row.area === "inline");
  if (!statuses.length) return null;
  return <StatusStrip statuses={statuses} mode={mode} />;
}

// Consume only the gap between the tools and the model controls.
function StatusStrip({ statuses, mode }: { statuses: (TextRow | NativeRow)[]; mode?: PlanMode }) {
  const ref = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const strip = ref.current!;
    // The available width can change when the model or tool menu changes,
    // even if the plugin has not published a new status.
    const measure = () => {
      strip.tabIndex = strip.clientWidth > 0 && strip.scrollWidth > strip.clientWidth ? 0 : -1;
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
      clearTimeout(timer);
      strip.removeEventListener("scroll", scroll);
      strip.removeEventListener("wheel", wheel);
    };
  }, []);
  return <div className="prompt-session-status-slot">
    <div className="prompt-session-status" ref={ref} onClick={event => event.stopPropagation()}
      role="group" aria-label={t("扩展状态")}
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
      }}
      title={statuses.flatMap(row => "text" in row ? [row.text] : []).join(" · ")}>
      <div className="prompt-session-status-content" ref={content}>
        {statuses.map(row => "text" in row ? <DisplayRow key={row.key} mode={mode} row={row} />
          : <SessionTui key={row.key} screen={row.key} inline />)}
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
  if (!panels.length && !widgets.length && !requests.length && !suggestions && !notice && !dialog && !stale) return null;
  const foreground = (row: RequestRow) => visible && (!row.mode || row.mode === mode);
  // Exactly one question may own focus. An editor write is a proposal,
  // so it must not block a plugin waiting for an answer.
  const question = !dialog && requests.find(row => row.area === "dialog" && foreground(row));
  const capture = panels.find(row => row.focus);
  return <div className="prompt-session-panel" data-placement="above"
    onClick={event => event.stopPropagation()}>
    <div className="prompt-session-content">
      {suggestions && !capture && <PromptSuggestions {...suggestions} />}
      {stale && <div className="prompt-session-stale" role="status">
        {t("扩展状态暂时无法更新，正在重试。")}
      </div>}
      {widgets.length > 0 && <div className="prompt-session-widgets">
        {widgets.map(row => <DisplayRow key={row.key} mode={mode} row={row} />)}
      </div>}
      {panels.map(row => <SessionTui key={row.key} screen={row.key}
        focus={visible && !dialog && !question && capture === row ? row.focus : null} />)}
      {notice}
      {editor && requests.map(row =>
        <SessionInteraction key={row.key} kind={row.area} receipt={row.key} editor={editor} request={row.request}
          active={foreground(row) && (row.area === "notice" || row === question || (row.area === "write" && !dialog && !question))} />)}
      {dialog}
    </div>
  </div>;
}

// Updates rerender just the display. The editor is always the same child,
// including while the selected Home role or the displayed items change.
export function SessionDisplay({ instance, repository, mode, runId, node, sessionId, busy, children, editor, onBinding, onCapture }: Props) {
  const target = useMemo(() => {
    if (instance && !runId) return { operation: "home", instance, repository } as const;
    if (!runId || runId.startsWith("pending-") || (node && !sessionId)) return;
    return { operation: "run", runId, sessionId } as const;
  }, [instance, repository, runId, node, sessionId]);
  const [view, setView] = useState<{ target: typeof target; items: Row[]; stale: boolean }>();
  const controller = useRef<PollingController | null>(null);
  useEffect(() => {
    if (!target) return;
    const abort = new AbortController();
    let previous = "", unchanged = 0;
    const poll = startVisibilityPolling(async () => {
      try {
        const read = async () => {
          if (target.operation === "run") return rows(await conversationApi.sessionUi(target, abort.signal));
          const home = await conversationApi.sessionUi(target, abort.signal);
          return [...rows(home.serial, "serial"), ...rows(home.graph, "graph")];
        };
        const items = await read();
        if (abort.signal.aborted) return null;
        const snapshot = JSON.stringify(items);
        if (snapshot !== previous) {
          previous = snapshot;
          unchanged = 0;
          setView({ target, items, stale: false });
        } else unchanged++;
        // Pushes wake the serial reader even during an in-flight read. If
        // events are unavailable, fall back to short polls for moving widgets.
        if (isRuntimeEventsConnected()) return RUNTIME_EVENTS_WATCHDOG_MS;
        return items.length ? Math.min(650, 60 * 2 ** Math.min(4, unchanged)) : 1200;
      } catch {
        if (abort.signal.aborted) return null;
        previous = "";
        setView(current => current?.target === target && !current.stale ? { ...current, stale: true } : current);
        return 2000;
      }
    });
    controller.current = poll;
    const unsubscribe = subscribeSessionUi(poll.wake);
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

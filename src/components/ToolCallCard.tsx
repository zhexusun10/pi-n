import { t } from "../i18n";
import React, { useState, useMemo, useRef, useLayoutEffect, useEffect } from "react";
import { CollapsibleCardBody } from "./CollapsibleCardBody";
import { ReadImagePreview } from "./ReadImagePreview";
import { CardReveal } from "./CardReveal";
import { useCardAppear } from "../services/cardAnimations";
import {
  Terminal,
  Code2,
  CornerDownRight,
  FileText,
  ImageIcon,
  FileCode,
  FileEdit,
  GitFork,
  Network,
  Globe,
  Wrench,
  ChevronDown,
  ChevronRight,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  ArrowUpRight,
  Loader2,
  Copy,
  Check,
} from "lucide-react";
import { TranscriptItem } from "../types";
import { codeModeActivity, hasCallIssue } from "../services/codeModeGroups";
import { formatToolDuration } from "../utils/toolTiming";
import { copyTextToClipboard } from "../services/externalLink";
import { toolResultTruncated, truncateToolText } from "../services/toolOutput";
import { isExecutingBackgroundBash } from "../services/transcriptSettle";
import { syncOverscrollContainment } from "../services/transcriptScroll";
import { observeElementResize } from "../services/sharedResizeObserver";

interface NestedCallControls {
  getChildExpanded?: (id: string) => boolean | undefined;
  onChildResize?: (expanded: boolean, card?: HTMLElement) => void;
  onChildExpandedChange?: (child: TranscriptItem, expanded: boolean, card?: HTMLElement) => void;
}

interface ToolCallCardProps extends NestedCallControls {
  nested?: boolean;
  item: TranscriptItem;
  defaultExpanded?: boolean;
  expanded?: boolean;
  animateAppear?: boolean;
  onExpandedChange?: (expanded: boolean, card?: HTMLElement) => void;
}

function compactText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/g, " ").trim();
  return text || undefined;
}

/** One-line summary for the bundled web_search extension tool. */
function webSearchSummary(args: Record<string, any>): string {
  const query = compactText(args.query) || compactText(args.objective);
  const urls = Array.isArray(args.urls)
    ? args.urls.map(compactText).filter((url): url is string => url !== undefined)
    : [];
  if (query) {
    return urls.length
      ? `${query} · ${urls.length === 1 ? urls[0] : t("{0} 个链接", urls.length)}`
      : query;
  }
  if (urls.length === 1) return urls[0];
  if (urls.length > 1) return t("{0} 个链接", urls.length);
  return t("搜索网络或分析指定链接");
}

const CALL_PAGE = 10;
type StepView = { issuesOnly: boolean; limit: number };
const StepViews = React.createContext<Map<string, StepView> | null>(null);

// Rows unmount when a script folds or leaves the virtual window. Keep the
// reader's position and filter scoped to this transcript, like card expansion.
export function CodeModeViews({ children }: { children: React.ReactNode }) {
  const [views] = useState(() => new Map<string, StepView>());
  return <StepViews.Provider value={views}>{children}</StepViews.Provider>;
}

const NestedCall = React.memo(function NestedCall({ item, getChildExpanded, onChildResize, onChildExpandedChange }:
  NestedCallControls & { item: TranscriptItem }) {
  return <ToolCallCard item={item} nested animateAppear={false} defaultExpanded={getChildExpanded?.(item.id)}
    onExpandedChange={(open, card) => {
      onChildExpandedChange?.(item, open, card);
      onChildResize?.(open, card);
    }} />;
});

function CodeModeSteps({ id, calls, total, ...controls }:
  NestedCallControls & { id: string; calls: TranscriptItem[]; total: number }) {
  const views = React.useContext(StepViews);
  const [{ issuesOnly, limit }, setView] = useState(() => views?.get(id) ?? { issuesOnly: false, limit: CALL_PAGE });
  const pendingFocus = useRef<{ from: Element; button: HTMLButtonElement; firstNew: number } | null>(null);
  const steps = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const pending = pendingFocus.current;
    pendingFocus.current = null;
    if (!pending || pending.from.isConnected) return;
    const doc = pending.from.ownerDocument;
    if (doc.activeElement !== doc.body) return;
    // Filtering may hide the focused call. On the last page the More
    // button itself disappears; continue at the first newly shown call.
    const next = pending.button.isConnected ? pending.button
      : steps.current?.children[pending.firstNew]?.querySelector<HTMLElement>(".tool-call-header");
    next?.focus({ preventScroll: true });
  }, [issuesOnly, limit]);
  const changeView = (view: StepView, button: HTMLButtonElement) => {
    const from = button.ownerDocument.activeElement;
    if (from && button.closest(".codemode-children")?.contains(from)) {
      pendingFocus.current = { from, button, firstNew: limit };
    }
    views?.set(id, view);
    setView(view);
    controls.onChildResize?.(!view.issuesOnly || view.limit > limit, button);
  };
  const issues = useMemo(() => calls.filter(hasCallIssue), [calls]);
  const filter = issuesOnly && issues.length > 0;
  const rows = filter ? issues : calls;
  const remaining = rows.length - limit;
  return <section className="codemode-children" aria-label={t("工具调用")}>
    <div className="codemode-steps-heading">
      <span className="section-label">{t("工具调用")}</span>
      {calls.length < total && <span>{t("当前记录含 {0}/{1} 次调用", calls.length, total)}</span>}
      {issues.length > 0 && <button type="button" className="codemode-filter" aria-pressed={filter}
        onMouseDown={event => event.preventDefault()}
        onClick={e => changeView({ issuesOnly: !filter, limit }, e.currentTarget)}>
        <AlertCircle size={12} aria-hidden="true" />{t("只看异常 ({0})", issues.length)}
      </button>}
    </div>
    <div className="codemode-steps" ref={steps}>
      {rows.slice(0, limit).map(child => <NestedCall key={child.id} item={child} {...controls} />)}
    </div>
    {remaining > 0 && <button type="button" className="codemode-more"
      onMouseDown={event => event.preventDefault()}
      onClick={e => changeView({ issuesOnly, limit: limit + CALL_PAGE }, e.currentTarget)}>
      <ChevronDown size={13} aria-hidden="true" />{t("显示更多调用（剩余 {0} 次）", remaining)}
    </button>}
  </section>;
}

// Replacing a text node's entire value clears the browser's selection. Tool
// deltas can also rewrite the closing quotes/braces of partially generated JSON.
function ToolCode({ className, children: text }: { className: string; children: string }) {
  const ref = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    const pre = ref.current!;
    const node = pre.firstChild;
    if (!(node instanceof Text)) {
      pre.textContent = text;
      return;
    }
    const before = node.data;
    if (before === text) return;
    const selection = pre.ownerDocument.getSelection();
    if (selection?.anchorNode !== node && selection?.focusNode !== node) {
      node.data = text;
      return;
    }
    let start = 0;
    const limit = Math.min(before.length, text.length);
    while (start < limit && before[start] === text[start]) start++;
    node.replaceData(start, before.length - start, text.slice(start));
  }, [text]);
  return <pre ref={ref} className={className}>{typeof document === "undefined" ? text : null}</pre>;
}

function scriptPurpose(script?: string) {
  // The first line may be a Pi options directive, never a task description.
  const line = script?.slice(0, 512).replace(/^\s*\/\/\s*@options:.*\n/, "").trimStart().split(/\r?\n/, 1)[0];
  return line?.startsWith("//") && !line.startsWith("// @") ? line.slice(2).trim() : undefined;
}

export const ToolCallCard: React.FC<ToolCallCardProps> = React.memo(
  ({ item, defaultExpanded = false, expanded, animateAppear: directAnimateAppear, onExpandedChange,
    nested = false, getChildExpanded, onChildResize, onChildExpandedChange }) => {
    const [isCopied, setIsCopied] = useState(false);
    const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const mountedRef = useRef(true);
    const cardRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      };
    }, []);
    const [localExpanded, setLocalExpanded] = useState(defaultExpanded);
    const isExpanded = expanded ?? localExpanded;

    // Only observe `<pre>` overflow while the card body is actually mounted.
    // Historical conversations can render dozens of collapsed tool cards;
    // skipping per-card ResizeObserver/MutationObserver until expanded keeps
    // scrollback and layout free of idle observer overhead.
    useLayoutEffect(() => {
      const card = cardRef.current;
      if (!card || !isExpanded) return;
      const selector = "pre.tool-command-code, pre.tool-args-code, pre.tool-result-code";
      const observed = new Map<HTMLElement, () => void>();
      const sync = () => {
        const current = new Set(Array.from(card.querySelectorAll<HTMLElement>(selector))
          .filter(node => node.closest(".tool-call-card") === card));
        for (const node of current) {
          if (!observed.has(node)) {
            observed.set(node, observeElementResize(node, () => syncOverscrollContainment(node)));
          }
          syncOverscrollContainment(node);
        }
        for (const [node, unobserve] of observed) {
          if (current.has(node)) continue;
          unobserve();
          observed.delete(node);
        }
      };
      sync();
      if (typeof MutationObserver === "undefined") {
        return () => {
          for (const unobserve of observed.values()) unobserve();
          observed.clear();
        };
      }
      // Text deltas mutate the existing <pre> content without changing its
      // identity, so watch character data as well as inserted/removed blocks.
      // Mutation callbacks are delivered at the microtask checkpoint before
      // paint, so syncing there updates containment in the same frame; deferring
      // to requestAnimationFrame would leave one frame with stale overscroll.
      const mutations = new MutationObserver(sync);
      mutations.observe(card, { childList: true, characterData: true, subtree: true });
      return () => {
        mutations.disconnect();
        for (const unobserve of observed.values()) unobserve();
        observed.clear();
      };
    }, [isExpanded]);

    const toolName = item.toolName || "tool";
    const args = item.args || {};
    // Pi reports child arguments before validation. Preserve malformed values
    // in JSON without trying to render an object directly as a React child.
    const command = typeof args.command === "string" ? args.command : "";
    const path = typeof args.path === "string" ? args.path : "";
    const missingOutput = item.parentToolCallId && !item.readImage && item.result === undefined && item.status !== "running";
    const activity = toolName === "codemode" ? codeModeActivity(item) : undefined;
    const failedCalls = activity?.failed ?? 0;
    const runningCalls = activity?.running ?? 0;
    // A child may still be running or have failed inside a successful script.
    // Its activity is separate from the parent's committed status.
    const status = item.status ?? (item.isError ? "error" : "success");
    const script = toolName === "codemode" && typeof args.code === "string" && Object.keys(args).length === 1
      ? args.code : undefined;
    // Also protect direct/live card callers that do not use the JSONL parser.
    const resultPreview = useMemo(() => (item.result ? truncateToolText(item.result) : { text: "", truncated: false }), [item.result]);
    const resultText = resultPreview.text;
    // Direct callers may still hand us whole file bodies as arguments.
    // Skip JSON serialization while collapsed so historical lists stay fast.
    const argsText = useMemo(
      () => (isExpanded ? truncateToolText(script ?? JSON.stringify(args, null, 2)) : { text: "", truncated: false }),
      [args, script, isExpanded],
    );

    // Extract structured exit code
    const exitCode = useMemo(() => {
      if (typeof item.exitCode === "number") return item.exitCode;
      return null;
    }, [item.exitCode]);

    const isError = status === "error";

    // Only the tool's own result truncation matters here. Bounded previews for
    // display (the 100 KiB result/argument cap) are an implementation detail and
    // must not present the tool call as truncated.
    const isTruncated = useMemo(() => item.truncated ?? toolResultTruncated(undefined, resultText), [item.truncated, resultText]);

    // Detect masked subcommand step errors or real test failures (avoiding false positives from mere word FAIL)
    const hasWarning = useMemo(() => {
      if (failedCalls > 0 && status === "success" && !runningCalls) return true;
      if (isError || exitCode !== 0) return false;
      if (item.subcommandWarning) return true;
      if (!resultText) return false;
      const text = resultText;
      return (
        text.includes("[pi-n:step_error") ||
        /\b(?:not ok\s+\d+|✖\s+[^\n]+|AssertionError:)\b/.test(text)
      );
    }, [isError, exitCode, item.subcommandWarning, resultText, failedCalls, status, runningCalls]);

    const toggleExpanded = () => {
      setLocalExpanded(!isExpanded);
      onExpandedChange?.(!isExpanded, cardRef.current ?? undefined);
    };

    // Select icon & title based on tool type
    const getToolMeta = () => {
      switch (toolName) {
        case "codemode": {
          const total = activity?.total;
          const summary = [
            total ? (total === 1 ? t("1 次子调用") : t("{0} 次子调用", total)) : "JavaScript",
            failedCalls ? t("{0} 次失败或取消", failedCalls) : undefined,
            typeof item.durationMs === "number" ? formatToolDuration(item.durationMs) : undefined,
          ].filter(Boolean).join(" · ");
          return {
            icon: <Code2 size={14} className="tool-icon read" />,
            badge: "Code Mode",
            summary,
            type: "codemode",
          };
        }
        case "bash":
          return {
            icon: <Terminal size={14} className="tool-icon bash" />,
            badge: "bash",
            summary: command ? `> ${command}` : t("执行系统终端命令"),
            type: "terminal",
          };
        case "read":
          return {
            icon: item.readImage ? <ImageIcon size={14} className="tool-icon read" /> : <FileText size={14} className="tool-icon read" />,
            badge: "read",
            summary: path || t("读取工作区文件"),
            type: "file",
          };
        case "write":
          return {
            icon: <FileCode size={14} className="tool-icon write" />,
            badge: "write",
            summary: path || t("写入或创建文件"),
            type: "file",
          };
        case "edit":
          return {
            icon: <FileEdit size={14} className="tool-icon edit" />,
            badge: "edit",
            summary: path || t("代码编辑与修改"),
            type: "file",
          };
        case "read_graph":
          return {
            icon: <Network size={14} className="tool-icon read" />,
            badge: "read_graph",
            summary: t("读取任务图"),
            type: "graph",
          };
        case "edit_graph":
          return {
            icon: <GitFork size={14} className="tool-icon edge" />,
            badge: "edit_graph",
            summary: t("编辑任务图"),
            type: "graph",
          };
        case "web_search":
          return {
            icon: <Globe size={14} className="tool-icon web" />,
            badge: "web_search",
            summary: webSearchSummary(args),
            type: "web",
          };
        default: {
          const mcp = nested && /^mcp__(.+?)__(.+)$/.exec(toolName);
          return {
            icon: <Wrench size={14} className="tool-icon default" />,
            badge: mcp ? mcp[1] : toolName,
            summary: mcp ? mcp[2] : nested ? "" : t("工具调用"),
            type: "custom",
          };
        }
      }
    };

    const meta = getToolMeta();
    const purpose = scriptPurpose(script);

    const handleCopy = (e: React.MouseEvent) => {
      e.stopPropagation();
      const textToCopy = item.codeModeOutput ? resultText.slice(...item.codeModeOutput)
        : resultText || argsText.text || truncateToolText(script ?? JSON.stringify(args, null, 2)).text;
      if (!textToCopy) return;
      void copyTextToClipboard(textToCopy).then((ok) => {
        if (!ok || !mountedRef.current) return;
        setIsCopied(true);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => { if (mountedRef.current) setIsCopied(false); }, 1800);
      }).catch(() => {});
    };

    const failureLabel = () => {
      if (toolName === "bash") {
        if (item.bashStatus === "cancelled") return t("已取消");
        if (item.bashStatus === "timed_out") return t("已超时");
        if (exitCode !== null && exitCode !== 0) return t("失败 (Exit {0})", exitCode);
      }
      return t("失败");
    };

    const animateAppear = useCardAppear(item.id, status === "running", item.timestamp, directAnimateAppear ?? item.animateAppear);

    // Only the duration the runtime measured and the backend relayed is
    // shown; a command that is still running has no such value yet.
    const timing = useMemo(() => {
      if (typeof item.durationMs !== "number") return null;
      if (item.parentToolCallId) {
        const value = item.durationMs < 1000 ? `${item.durationMs} ms` : formatToolDuration(item.durationMs);
        return { label: t("耗时"), value };
      }
      return toolName === "bash" ? { label: t("命令耗时:"), value: formatToolDuration(item.durationMs) } : null;
    }, [toolName, item.durationMs, item.parentToolCallId]);

    return (
      <CardReveal animate={animateAppear}>
        <div
          ref={cardRef}
          className={`tool-call-card ${meta.type} ${isError ? "error" : status}${nested ? " nested-call" : ""}${
            hasWarning ? " warning" : ""
          }${animateAppear ? " appear-active" : ""}`}
          data-testid="tool-call-card"
        >
          <div
            className="tool-call-header"
            onClick={toggleExpanded}
            onMouseDown={(event) => {
              // Match the reasoning cards: a pointer click is only a disclosure
              // toggle, so it must not pull keyboard focus (and its Enter/Space
              // handling) out of the composer. Tab still focuses the header.
              if ((event.target as HTMLElement).closest("button")) return;
              event.preventDefault();
            }}
            onKeyDown={event => { if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); toggleExpanded(); } }}
            role="button"
            aria-expanded={isExpanded}
            tabIndex={0}
          >
            <div className="tool-header-left">
              <span className="tool-expand-icon">
                {isExpanded ? <ChevronDown size={14} className="tool-expand-chevron" /> : <ChevronRight size={14} className="tool-expand-chevron" />}
              </span>
              {item.parentToolCallId && !nested && (
                <span className="tool-expand-icon" title={t("父调用 ID 为 {0}", item.parentToolCallId)}>
                  <CornerDownRight size={14} aria-label={t("子调用")} />
                </span>
              )}
              {meta.icon}
              <span className="tool-badge" title={nested ? toolName : undefined}>{meta.badge}</span>
              <span className="tool-summary" title={nested ? meta.summary : undefined}>
                {meta.summary}{purpose && <span className="codemode-purpose"> · {purpose}</span>}
              </span>
            </div>

            <div className="tool-header-right">
              {nested && timing && <span className="nested-time">{timing.value}</span>}
              {item.toolDelivery === "background" && status !== "running" && (
                <span className="tool-status background">
                  <ArrowUpRight size={13} />
                  <span>{t("后台")}</span>
                </span>
              )}
              {(status === "running" || runningCalls > 0) && (
                <span className="tool-status running">
                  <Loader2 size={12} className="spin" />
                  {runningCalls > 0 && <b className="codemode-count compact-only" aria-hidden="true">{runningCalls}</b>}
                  <span>{runningCalls ? t("{0} 次运行中", runningCalls)
                    : item.toolPhase === "generating" ? t("正在生成调用…")
                    : item.toolPhase === "pending" ? t("等待执行…")
                    : isExecutingBackgroundBash(item) ? t("后台执行中…") : t("执行中...")}</span>
                </span>
              )}
              {status === "interrupted" && (
                <span className="tool-status interrupted">
                  <AlertCircle size={13} />
                  <span>{toolName === "bash" && item.bashStatus === "cancelled" ? t("已取消") : t("已中断")}</span>
                </span>
              )}
              {status === "success" && !isError && !hasWarning && (
                <span className="tool-status success">
                  <CheckCircle2 size={13} />
                  <span>{isTruncated ? t("完成（已截断）") : t("完成")}</span>
                </span>
              )}
              {status === "success" && !isError && hasWarning && (
                <span className="tool-status warning">
                  {toolName === "codemode" ? <AlertCircle size={13} /> : <AlertTriangle size={13} />}
                  <span>{toolName === "codemode" ? t("包含错误") : t("包含警告/错误")}</span>
                </span>
              )}
              {isError && (
                <span className="tool-status error">
                  <AlertCircle size={13} />
                  <span>{failureLabel()}</span>
                </span>
              )}
              <button
                type="button"
                className="tool-copy-btn"
                disabled={toolName === "codemode" && (item.resultOmitted ||
                  !!item.codeModeOutput && item.codeModeOutput[0] === item.codeModeOutput[1])}
                onClick={handleCopy}
                aria-label={t("复制调用参数与结果")}
              >
                {isCopied ? <Check size={12} className="copy-icon-check" /> : <Copy size={12} className="copy-icon-copy" />}
              </button>
            </div>
          </div>

          <CollapsibleCardBody expanded={isExpanded}>{() => (
            <div className="tool-call-body">
              {toolName === "bash" && status !== "background" && !missingOutput && (
                <div className="tool-meta-bar">
                  {exitCode !== null && (
                    <div className="tool-meta-item">
                      <span className="meta-lbl">{t("退出码:")}</span>
                      <span className={`meta-val ${exitCode === 0 ? "success" : "error"}`}>{exitCode}</span>
                    </div>
                  )}
                  <div className="tool-meta-item">
                    <span className="meta-lbl">{t("输出状态:")}</span>
                    <span className={`meta-val ${isTruncated ? "warning" : "neutral"}`}>
                      {isTruncated ? t("已截断 (Truncated)") : t("完整 (Complete)")}
                    </span>
                  </div>
                </div>
              )}

              {command && (
                <div className="tool-command-section">
                  <div className="section-label">{t("命令 (Command)")}</div>
                  <ToolCode className="tool-command-code">{command}</ToolCode>
                </div>
              )}

              {Object.keys(args).length > 0 && (
                <div className="tool-args-section">
                  <div className="section-label">{script !== undefined ? "JavaScript" : t("参数 (Arguments)")}</div>
                  <ToolCode className="tool-args-code">{argsText.text}</ToolCode>
                </div>
              )}

              {activity && activity.total > 0 && (item.codeModeChildren?.length
                ? <CodeModeSteps id={item.id} calls={item.codeModeChildren} total={activity.total}
                    getChildExpanded={getChildExpanded} onChildResize={onChildResize} onChildExpandedChange={onChildExpandedChange} />
                : <div className="codemode-steps-heading">{t("当前记录未包含子调用详情")}</div>)}

              {item.hydrating && item.bodyOmitted && (
                <div className="tool-result-section">
                  <div className="tool-status running" style={{ padding: "6px 0" }} role="status" aria-label={t("正在加载…")}>
                    <Loader2 size={12} className="spin" aria-hidden="true" />
                  </div>
                </div>
              )}

              {missingOutput && status === "success" && (
                <div className="section-label">{t("历史记录未保留此调用的输出。")}</div>
              )}
              {(item.readImage || (item.result != null && !(item.hydrating && item.resultOmitted))) && (
                <div className="tool-result-section">
                  <div className="section-label">
                    {isError ? t("错误输出 (Error Output)") : t("执行结果 (Result Output)")}
                  </div>
                  {item.readImage && <ReadImagePreview image={item.readImage} path={path} />}
                  {(!item.readImage || resultText.trim()) && (
                    <ToolCode className={`tool-result-code ${isError ? "error" : ""}`}>
                      {resultText.trim() || t("(无文本输出)")}
                    </ToolCode>
                  )}
                </div>
              )}
              {!nested && timing && (
                <div className="tool-timing">
                  <span className="tool-timing-lbl">{timing.label}</span>
                  <span className="tool-timing-val">{timing.value}</span>
                </div>
              )}
            </div>
          )}</CollapsibleCardBody>
        </div>
      </CardReveal>
    );
  }
);

ToolCallCard.displayName = "ToolCallCard";

export default ToolCallCard;

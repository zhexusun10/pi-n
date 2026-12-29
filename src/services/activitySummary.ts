import { t } from "../i18n";
import type { TranscriptItem } from "../types";
import { codeModeActivity } from "./codeModeGroups";
import { isActiveCodeModeScript } from "./codeModeOwners";
import { fileActivityPathKey, fileToolKind, isConfirmedFileCreation, observedFileActivityPath } from "./fileChangeActivity";

export type ActivitySummaryIcon =
  | "folder"
  | "search"
  | "read"
  | "image"
  | "write"
  | "edit"
  | "terminal"
  | "web"
  | "graph"
  | "codemode"
  | "tool"
  | "compaction"
  | "error"
  | "thinking";

export interface ActivitySummary {
  icon: ActivitySummaryIcon;
  text: string;
  isRunning: boolean;
  hasError: boolean;
  itemCount: number;
}

type TranslateFn = (key: string, ...values: unknown[]) => string;

function activity(icon: ActivitySummaryIcon) {
  return { icon, count: 0, first: Infinity };
}

type Activity = ReturnType<typeof activity>;

const MAX_INLINE_DETAIL_CHARS = 160;

const LIST_TOOLS = new Set(["ls", "find", "list_dir", "list_files"]);
const SEARCH_TOOLS = new Set(["grep", "search", "search_files", "rg"]);
const WEB_TOOLS = new Set(["web_search", "web_fetch", "fetch"]);

function compactText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > MAX_INLINE_DETAIL_CHARS ? `${text.slice(0, MAX_INLINE_DETAIL_CHARS)}…` : text;
}

function inlineFilePath(item: TranscriptItem): string | undefined {
  const path = observedFileActivityPath(item);
  if (path === undefined) return compactText(item.args?.path);
  return path.length > MAX_INLINE_DETAIL_CHARS ? `${path.slice(0, MAX_INLINE_DETAIL_CHARS)}…` : path;
}

export function webSearchQuery(args: Record<string, unknown>): string | undefined {
  const values = Array.isArray(args.query) ? args.query : [args.query];
  return values.filter((v): v is string => typeof v === "string" && !!v.trim()).join(" · ")
    || (typeof args.objective === "string" ? args.objective : undefined);
}

function webSearchDetail(args: Record<string, unknown>): string | undefined {
  const query = compactText(webSearchQuery(args));
  if (query) return query;
  if (Array.isArray(args.urls)) {
    const firstUrl = args.urls.map(compactText).find((url): url is string => Boolean(url));
    if (firstUrl) return firstUrl;
  }
  return compactText(args.url);
}

export function isActivitySummaryError(item: TranscriptItem): boolean {
  if (item.errorItems?.length) return true;
  return (item.type === "system" || (item.type === "text" && item.role === "assistant")) &&
    Boolean(item.isError || item.status === "error");
}

/** Build a compact, Codex-style one-line summary for a contiguous group of
 * collapsed transcript cards (thinking, tool calls, compactions, and errors). */
export function summarizeActivityGroup(
  items: readonly TranscriptItem[],
  tr: TranslateFn = t,
  options?: { isOpen?: boolean },
): ActivitySummary {
  if (items.length === 1 && items[0].readImage) {
    const path = inlineFilePath(items[0]);
    return {
      icon: "image",
      text: path ? tr("查看图片 {0}", path) : tr("查看图片"),
      isRunning: false,
      hasError: false,
      itemCount: 1,
    };
  }
  const script = activity("codemode");
  const list = activity("folder");
  const search = activity("search");
  const read = activity("read");
  const created = activity("write");
  const write = activity("write");
  const pendingWrite = activity("write");
  const edit = activity("edit");
  const bash = activity("terminal");
  const web = activity("web");
  const readGraph = activity("graph");
  const editGraph = activity("graph");
  const otherTool = activity("tool");
  const compaction = activity("compaction");
  let errorCount = 0;
  let isRunning = false;

  const readPaths = new Set<string>();
  const createdPaths = new Set<string>();
  const writePaths = new Set<string>();
  const editPaths = new Set<string>();
  let readWithoutPathCount = 0;
  let createdWithoutPathCount = 0;
  let writeWithoutPathCount = 0;
  let editWithoutPathCount = 0;

  let totalTools = 0;
  let scriptCalls = 0;
  let position = 0;
  function record(category: Activity) {
    if (category.count === 0) category.first = position++;
    category.count++;
  }

  function visit(item: TranscriptItem, nested = false) {
    if (item.status === "running" || isActiveCodeModeScript(item)) isRunning = true;

    if (item.type === "tool_call") {
      totalTools += 1;
      const toolName = (item.toolName || "tool").trim().toLowerCase();
      const fileTool = fileToolKind(toolName);
      if (toolName === "codemode") {
        record(script);
        scriptCalls += codeModeActivity(item).total;
        if (!nested && item.codeModeChildren) {
          for (const child of item.codeModeChildren) visit(child, true);
        }
      } else if (LIST_TOOLS.has(toolName)) {
        record(list);
      } else if (SEARCH_TOOLS.has(toolName)) {
        record(search);
      } else if (fileTool === "read") {
        record(read);
        // Generating calls may have empty or partial arguments; wait until the
        // call arguments finalize so file counts stay monotonic (never 2 -> 3 -> 2).
        if (item.toolPhase !== "generating") {
          const path = fileActivityPathKey(item);
          if (path) readPaths.add(path);
          else readWithoutPathCount += 1;
        }
      } else if (fileTool === "write") {
        const path = item.toolPhase === "generating" ? undefined : fileActivityPathKey(item);
        if (isConfirmedFileCreation(item)) {
          record(created);
          if (path) createdPaths.add(path);
          else createdWithoutPathCount += 1;
        } else if (item.status === "running") {
          // A write may turn out to be another creation. Don't add a temporary
          // second category (or inflate the existing count) before its result.
          record(pendingWrite);
        } else {
          record(write);
          if (path) writePaths.add(path);
          else writeWithoutPathCount += 1;
        }
      } else if (fileTool === "edit") {
        record(edit);
        if (item.toolPhase !== "generating") {
          const path = fileActivityPathKey(item);
          if (path) editPaths.add(path);
          else editWithoutPathCount += 1;
        }
      } else if (fileTool === "bash") {
        record(bash);
      } else if (WEB_TOOLS.has(toolName)) {
        record(web);
      } else if (toolName === "read_graph") {
        record(readGraph);
      } else if (toolName === "edit_graph") {
        record(editGraph);
      } else if (!nested && item.toolPhase !== "generating") {
        // Code Mode already counts nested tools without a more specific category.
        // Generating calls may carry the placeholder name "tool" or a partial
        // name until toolcall_end / tool_execution_start finalizes the real
        // tool name. Wait until the call leaves "generating" so "Called 1 tool"
        // never flashes and then disappears once the real name arrives.
        record(otherTool);
      }
    } else if (item.type === "compaction") {
      record(compaction);
    } else if (isActivitySummaryError(item)) {
      errorCount += item.errorItems?.length || 1;
    }
  }
  for (const item of items) visit(item);

  // Tool result failures stay attached to their tool card. Only transcript
  // errors, such as a failed assistant tool-call generation, contribute here.
  const hasError = errorCount > 0;

  // Single-tool group with no transcript error: surface the concrete
  // command/path/query once the group is closed (not actively running or able
  // to receive more tool calls). Expanding inline details while a live group
  // can still append a second tool makes the summary bar stretch horizontally
  // and then abruptly snap back to a short aggregate label.
  const groupOpen = Boolean(options?.isOpen || isRunning);
  const singleTool = !groupOpen && totalTools === 1 && !hasError && !compaction.count && !script.count
    ? items.find(item => item.type === "tool_call")
    : undefined;
  if (singleTool) {
    const toolName = (singleTool.toolName || "tool").trim();
    const normalizedToolName = toolName.toLowerCase();
    const fileTool = fileToolKind(normalizedToolName);
    const args = singleTool.args || {};
    const generating = singleTool.toolPhase === "generating";

    if (fileTool === "bash") {
      const command = generating ? undefined : compactText(args.command);
      return {
        icon: "terminal",
        text: command ? tr("运行 {0}", command) : tr("运行 1 条命令"),
        isRunning,
        hasError,
        itemCount: items.length,
      };
    }

    if (fileTool === "read") {
      const path = generating ? undefined : inlineFilePath(singleTool);
      return {
        icon: "read",
        text: path ? tr("浏览 {0}", path) : tr("浏览 1 个文件"),
        isRunning,
        hasError,
        itemCount: items.length,
      };
    }

    if (fileTool === "write") {
      const path = generating ? undefined : inlineFilePath(singleTool);
      if (path) {
        const text = isConfirmedFileCreation(singleTool) ? tr("新建 {0}", path) : tr("写入 {0}", path);
        return { icon: "write", text, isRunning, hasError, itemCount: items.length };
      }
    }

    if (fileTool === "edit") {
      const path = generating ? undefined : inlineFilePath(singleTool);
      if (path) {
        const text = tr("编辑 {0}", path);
        return { icon: "edit", text, isRunning, hasError, itemCount: items.length };
      }
    }

    if (WEB_TOOLS.has(normalizedToolName)) {
      const detail = generating ? undefined : webSearchDetail(args);
      return {
        icon: "web",
        text: detail ? tr("搜索 {0}", detail) : tr("搜索网络"),
        isRunning,
        hasError,
        itemCount: items.length,
      };
    }

    if (otherTool.count === 1 && toolName && normalizedToolName !== "tool") {
      return {
        icon: "tool",
        text: tr("调用 {0}", toolName),
        isRunning,
        hasError,
        itemCount: items.length,
      };
    }
  }

  const segments: Array<Activity & { label: string }> = [];
  function add(category: Activity, label: string, count = category.count) {
    segments.push({ ...category, label, count });
  }

  if (script.count) add(script, "Code Mode", scriptCalls || script.count);
  if (list.count) add(list, tr("列出文件"));
  if (search.count) add(search, tr("搜索代码"));
  if (read.count) {
    const count = Math.max(1, readPaths.size + readWithoutPathCount);
    add(read, count === 1 ? tr("浏览 1 个文件") : tr("浏览 {0} 个文件", count), count);
  }
  // Parallel writes can finish in reverse order. The first known result
  // replaces “Writing…” in its original slot, even if that call is still busy.
  if (pendingWrite.count && (created.count || write.count)) {
    const firstResult = created.first < write.first ? created : write;
    firstResult.first = Math.min(firstResult.first, pendingWrite.first);
  }
  if (created.count) {
    const count = createdPaths.size + createdWithoutPathCount;
    add(created, count === 1 ? tr("新建 1 个文件") : tr("新建 {0} 个文件", count), count);
  }
  if (write.count) {
    const count = writePaths.size + writeWithoutPathCount;
    add(write, count === 1 ? tr("写入 1 个文件") : tr("写入 {0} 个文件", count), count);
  } else if (pendingWrite.count && !created.count) {
    add(pendingWrite, tr("写入中"), 1);
  }
  if (edit.count) {
    const count = Math.max(1, editPaths.size + editWithoutPathCount);
    add(edit, count === 1 ? tr("修改 1 个文件") : tr("修改 {0} 个文件", count), count);
  }
  if (bash.count) {
    // A script can finish before its background children. Keep the same
    // compact label across those gaps and when the group closes.
    add(bash, groupOpen || script.count
      ? (bash.count === 1 ? tr("1 条命令") : tr("{0} 条命令", bash.count))
      : (bash.count === 1 ? tr("运行 1 条命令") : tr("运行 {0} 条命令", bash.count)));
  }
  if (web.count) {
    add(web, web.count === 1 ? tr("网络搜索 1 次") : tr("网络搜索 {0} 次", web.count));
  }
  if (readGraph.count) add(readGraph, tr("读取任务图"));
  if (editGraph.count) add(editGraph, tr("更新任务图"));
  if (otherTool.count) {
    add(otherTool, otherTool.count === 1 ? tr("调用 1 个工具") : tr("调用 {0} 个工具", otherTool.count));
  }
  if (compaction.count) {
    add(compaction, compaction.count === 1 ? tr("压缩上下文") : tr("压缩上下文 {0} 次", compaction.count));
  }

  const firstActivity = hasError ? items.find(item => item.type !== "thinking" && item.type !== "notice") : undefined;
  const leadingErrorPreview = firstActivity && isActivitySummaryError(firstActivity)
    ? compactText(firstActivity.errorItems?.[0]?.content ?? firstActivity.content)
    : undefined;
  if (hasError) {
    // Keep activity ahead of the error preview when the line is clipped.
    const label = leadingErrorPreview
      ? (errorCount === 1 ? tr("错误：{0}", leadingErrorPreview) : tr("发生 {0} 个错误：{1}", errorCount, leadingErrorPreview))
      : (errorCount === 1 ? tr("发生 1 个错误") : tr("发生 {0} 个错误", errorCount));
    add(activity("error"), label, errorCount);
  }

  if (segments.length === 0) {
    return {
      icon: "thinking",
      text: tr("思考"),
      isRunning,
      hasError,
      itemCount: items.length,
    };
  }

  // Keep the category priority for icon ties, independent of display order.
  const primary = segments.reduce((best, segment) =>
    segment.icon !== "error" && segment.count > best.count ? segment : best,
  );
  // The width transition reveals the right edge, not text inserted in the
  // middle. Append new script activities in call order, also on replay.
  if (script.count) segments.sort((a, b) => a.first - b.first);
  return {
    icon: leadingErrorPreview ? "error" : primary.icon,
    text: segments.map(segment => segment.label).join(" · "),
    isRunning,
    hasError,
    itemCount: items.length,
  };
}

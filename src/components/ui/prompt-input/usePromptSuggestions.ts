import { fileMention } from "../../../utils/fileDrop";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { t } from "../../../i18n";
import { workspaceCatalog } from "../../../services/backend/catalog";
import type { PluginTextSource } from "../../../services/composerCommands";
import { startVisibilityPolling } from "../../../services/visibilityPolling";
import type { SuggestionCandidate } from "./shared";
import type { PiEditor } from "./usePiEditor";
import { usePiCompletions } from "./usePiCompletions";

interface ComposerCommandSuggestions {
  query: string | undefined;
  argumentMode: boolean;
  notice: PluginTextSource;
  ui: unknown;
  suggestions: Array<{
    title: string;
    subtitle?: string;
    value: string;
    score?: number;
  }>;
}

interface UsePromptSuggestionsParams {
  piEditor: PiEditor;
  typedSlash: boolean;
  composing: boolean;
  repository?: string;
  draftText: string;
  currentText: string;
  cursorPos: number;
  disabled: boolean;
  isBusy: boolean;
  commandError: string;
  commands: ComposerCommandSuggestions;
  dismissedTrigger: { mode: "@" | "/" | "plugin"; start: number; query?: string } | null;
  setDismissedTrigger: Dispatch<SetStateAction<{ mode: "@" | "/" | "plugin"; start: number; query?: string } | null>>;
  setInternalValue: (value: string) => void;
  setCursorPos: (pos: number) => void;
  onChange?: (e: any) => void;
  internalTextareaRef: MutableRefObject<HTMLTextAreaElement | null>;
  animateSendArrowRef: MutableRefObject<boolean>;
}

export function usePromptSuggestions({
  piEditor, typedSlash, composing,
  repository,
  draftText,
  currentText,
  cursorPos,
  disabled,
  isBusy,
  commandError,
  commands,
  dismissedTrigger,
  setDismissedTrigger,
  setInternalValue,
  setCursorPos,
  onChange,
  internalTextareaRef,
  animateSendArrowRef,
}: UsePromptSuggestionsParams) {
  const readCatalog = () => workspaceCatalog.snapshot(repository);
  const catalog = useSyncExternalStore(workspaceCatalog.subscribe, readCatalog, readCatalog);
  const [activeIndex, setActiveIndex] = useState<number>(0);
  const activeItemRef = useRef<HTMLDivElement | null>(null);
  const suggestionsListRef = useRef<HTMLDivElement | null>(null);
  // Arrow keys move the selection past the visible rows, so only they may
  // scroll the list. Mouse hover must not shift the rows under the pointer.
  const keyboardNavRef = useRef(false);

  // 分析光标左侧文本中是否存在 @ 或 /
  const textBeforeCursor = currentText.slice(0, cursorPos);
  const atMatch = textBeforeCursor.match(/(?:^|\s)@([^\s@]*)$/);
  const query = cursorPos === currentText.length ? commands.query : undefined;

  let triggerMode: "@" | "/" | "plugin" | null = null;
  let triggerQuery = "";
  let triggerStart = -1;

  if (atMatch && atMatch.index !== undefined) {
    triggerMode = "@";
    triggerQuery = atMatch[1];
    triggerStart = atMatch.index + (atMatch[0].startsWith("@") ? 0 : 1);
  } else if (query !== undefined) {
    triggerMode = "/";
    triggerQuery = query;
    triggerStart = 0;
  }

  if (commands.argumentMode) {
    triggerMode = "/";
    triggerQuery = currentText.slice(1);
    triggerStart = 0;
  }

  const [forced, setForced] = useState<string>();
  const force = forced === piEditor.revision;
  const binding = piEditor.binding;
  const argument = typedSlash && textBeforeCursor.match(/^\/([^\s]+) /);
  const token = textBeforeCursor.match(/(?:^|[\s([{<])([^\s]*)$/u)?.[1] ?? "";
  if (!triggerMode && binding && (force || (argument && binding.arguments.includes(argument[1])) ||
    (token && binding.triggers.includes(token[0])))) {
    triggerMode = "plugin";
    triggerStart = argument ? argument[0].length : cursorPos - token.length;
    triggerQuery = textBeforeCursor.slice(triggerStart);
  }

  const isDismissed =
    dismissedTrigger !== null &&
    dismissedTrigger.mode === triggerMode &&
    dismissedTrigger.start === triggerStart &&
    (dismissedTrigger.query === undefined || dismissedTrigger.query === triggerQuery);
  const open = triggerMode !== null && !isDismissed && !disabled && !isBusy && !commandError && !commands.notice && !commands.ui;

  const dismissSuggestions = () => {
    if (triggerMode) setDismissedTrigger({ mode: triggerMode, start: triggerStart, query: triggerMode === "/" ? undefined : triggerQuery });
  };

  useEffect(() => {
    if (!dismissedTrigger) return;
    // Esc or the close button suppresses this slash even as its query changes.
    // Blur and accepting a suggestion still dismiss only the exact query.
    const keepDismissed = dismissedTrigger.query === undefined
      ? draftText[dismissedTrigger.start] === "/"
      : isDismissed;
    if (!keepDismissed) setDismissedTrigger(null);
  }, [draftText, dismissedTrigger, isDismissed, setDismissedTrigger]);

  // Fetch on entry or catalog invalidation. A successful read publishes to
  // the external store. Only a failed read needs a visibility-aware retry.
  const missing = !open || commands.argumentMode ? undefined
    : triggerMode === "@" ? !catalog.files && workspaceCatalog.listFiles
    : triggerMode === "/" ? !catalog.skills && workspaceCatalog.listSkills : undefined;
  useEffect(() => {
    if (!missing) return;
    return startVisibilityPolling(async () => {
      try { await missing(repository); return null; }
      catch { return 2000; }
    });
  }, [missing, repository]);

  const local = useMemo<SuggestionCandidate[]>(() => {
    if (!triggerMode || triggerMode === "plugin") return [];
    const commandItems: SuggestionCandidate[] = triggerStart === 0 ? commands.suggestions.map(item => ({
      ...item, id: `command-${item.value}`, type: "command", _score: item.score,
      isModel: commands.argumentMode && item.value.startsWith("/model "),
    })) : [];
    if (commands.argumentMode) return commandItems;

    if (triggerMode === "@") {
      const q = triggerQuery.toLowerCase();
      const items: SuggestionCandidate[] = [];

      // 项目工作区源码文件（严格排除技能内部文件与隐藏目录）
      const validFiles = (catalog.files ?? []).filter((file) => {
        const lower = file.toLowerCase();
        return (
          !lower.startsWith(".agents/") &&
          !lower.startsWith(".pi/") &&
          !lower.startsWith(".git/") &&
          !lower.startsWith(".pi-n/") &&
          !lower.startsWith(".gemini/") &&
          !lower.startsWith(".codex/") &&
          !lower.startsWith("node_modules/") &&
          !lower.startsWith("target/") &&
          !lower.startsWith("dist/") &&
          !lower.startsWith("build/")
        );
      });

      const hasPathQuery = q.includes("/");
      const scoredFiles = validFiles
        .map((file) => {
          const parts = file.split("/");
          const fileName = parts[parts.length - 1];
          const dotIndex = fileName.lastIndexOf(".");
          const lowerName = fileName.toLowerCase();
          const lowerStem = (dotIndex > 0 ? fileName.slice(0, dotIndex) : fileName).toLowerCase();
          const lowerPath = file.toLowerCase();
          let score = 0;
          if (!q) {
            // 浅层根目录文件在无 query 时优先展示（如 package.json, README.md, src/App.tsx）
            score = Math.max(1, 20 - parts.length * 2);
          } else if (hasPathQuery) {
            if (lowerPath === q) score = 120;
            else if (lowerPath.startsWith(q)) score = 90;
            else if (lowerPath.includes(`/${q}`)) score = 75;
            else if (lowerPath.includes(q)) score = 50;
          } else if (lowerName === q) {
            score = 120;
          } else if (lowerStem === q) {
            score = 100;
          } else if (lowerName.startsWith(q)) {
            score = 80;
          } else if (lowerName.split(/[-_.\s]/).some((part) => part.startsWith(q))) {
            score = 65;
          } else if (lowerName.includes(q)) {
            score = 50;
          } else if (lowerPath.includes(q)) {
            score = 30;
          }
          if (score > 0 && q) {
            score += Math.max(0, 5 - parts.length);
          }
          return { file, fileName, dir: parts.slice(0, -1).join("/"), score };
        })
        .filter((item) => item.score > 0);

      scoredFiles.sort((a, b) =>
        b.score - a.score ||
        a.fileName.length - b.fileName.length ||
        a.fileName.localeCompare(b.fileName) ||
        a.file.localeCompare(b.file)
      );
      const topFiles = scoredFiles.slice(0, 30);

      for (const f of topFiles) {
        const ext = f.fileName.split(".").pop()?.toUpperCase() || "FILE";
        items.push({
          id: `file-${f.file}`,
          type: "file",
          title: f.fileName,
          subtitle: f.dir ? `${f.dir}/` : undefined,
          value: `${fileMention(f.file)} `,
          badge: ext,
          _score: f.score,
        });
      }

      return items;
    }

    if (triggerMode === "/") {
      const q = triggerQuery.toLowerCase().replace(/^skill:/, "");
      const scoredSkills = (catalog.skills ?? [])
        .map((skill) => {
          const lowerName = skill.name.toLowerCase();
          const lowerDesc = skill.description.toLowerCase();
          let score = 0;
          if (!q) {
            score = 10;
          } else if (lowerName === q) {
            score = 100;
          } else if (lowerName.startsWith(q)) {
            score = 80;
          } else if (lowerName.split(/[-_:]/).some((part) => part.startsWith(q))) {
            score = 65;
          } else if (lowerName.includes(q)) {
            score = 50;
          } else if (lowerDesc.includes(q)) {
            score = 30;
          }
          return { skill, score };
        })
        .filter((item) => item.score > 0);

      scoredSkills.sort((a, b) =>
        b.score - a.score ||
        a.skill.name.length - b.skill.name.length ||
        a.skill.name.localeCompare(b.skill.name)
      );
      const topSkills = scoredSkills.slice(0, 25);

      const skillItems = topSkills.map((s): SuggestionCandidate => ({
        id: `skill-${s.skill.name}`,
        type: "skill",
        title: `/skill:${s.skill.name}`,
        subtitle: s.skill.description || t("无描述"),
        value: `/skill:${s.skill.name} `,
        badge: s.skill.scope === "workspace" ? t("工作区") : t("全局"),
        _score: s.score,
      }));
      const combined = [...commandItems, ...skillItems];
      if (q) {
        combined.sort((a, b) => (b._score ?? 0) - (a._score ?? 0));
      }
      return combined;
    }

    return [];
  }, [triggerMode, triggerQuery, triggerStart, catalog, commands.suggestions, commands.argumentMode]);

  const remote = open && !composing && (triggerMode === "plugin" || !!binding?.providers);
  const pi = usePiCompletions(piEditor, remote, force, local, textBeforeCursor.slice(triggerStart), (value, caret) => {
    setInternalValue(value);
    setCursorPos(caret);
    onChange?.({ target: { value } });
    setDismissedTrigger(null);
    requestAnimationFrame(() => {
      const el = internalTextareaRef.current;
      if (!el || el.value !== value) return;
      el.focus();
      el.setSelectionRange(caret, caret);
    });
  });
  const suggestions = (remote && pi.items) || local;
  const showSuggestions = open && !composing && (triggerMode !== "plugin" || suggestions.length > 0);

  useEffect(() => {
    setActiveIndex(0);
    // Queries and refreshed catalogs can replace/reorder the candidates.
    // Reset the selection so Enter never points beyond a shortened list.
    suggestionsListRef.current?.scrollTo({ top: 0 });
  }, [triggerMode, triggerQuery, suggestions]);

  useEffect(() => {
    if (!keyboardNavRef.current) return;
    keyboardNavRef.current = false;
    if (activeItemRef.current) {
      activeItemRef.current.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex]);

  const applySuggestion = useCallback(
    (item: SuggestionCandidate) => {
      if (!item || triggerStart === -1) return;
      if (item.completion) { void pi.apply(item); return; }
      const before = currentText.slice(0, triggerStart);
      const after = commands.argumentMode ? "" : currentText.slice(cursorPos);
      const nextText = `${before}${item.value}${after}`;
      const newCursor = before.length + item.value.length;

      animateSendArrowRef.current = true;
      setInternalValue(nextText);
      setCursorPos(newCursor);
      if (onChange) {
        onChange({ target: { value: nextText } } as any);
      }
      setDismissedTrigger(item.type === "command" && commands.argumentMode
        ? { mode: "/", start: 0, query: nextText.slice(1) }
        : triggerMode !== null && triggerStart !== -1 ? { mode: triggerMode, start: triggerStart, query: triggerQuery } : null);

      requestAnimationFrame(() => {
        const textarea = internalTextareaRef.current;
        if (textarea) {
          textarea.focus();
          textarea.setSelectionRange(newCursor, newCursor);
        }
      });
    },
    [currentText, triggerMode, triggerStart, triggerQuery, cursorPos, onChange, commands.argumentMode, setInternalValue, setCursorPos, setDismissedTrigger, internalTextareaRef, animateSendArrowRef, pi]
  );

  return {
    forceCompletion: binding?.providers && !force && currentText && !showSuggestions
      ? () => { setDismissedTrigger(null); setForced(piEditor.revision); } : undefined,
    triggerMode,
    triggerQuery,
    triggerStart,
    isDismissed,
    showSuggestions,
    dismissSuggestions,
    suggestions,
    activeIndex,
    setActiveIndex,
    activeItemRef,
    suggestionsListRef,
    keyboardNavRef,
    applySuggestion,
  };
}

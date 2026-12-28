import { memo, useMemo, type ClipboardEvent, type ReactNode } from "react";
import type { PluginTextSource } from "../../../services/composerCommands";
import { useDarkMode } from "../../../services/displayPreferences";
import { ansiColor } from "../../terminal/terminalTheme";
import { pluginText, type PluginLabel } from "./pluginText";

type Props = { value: PluginTextSource | PluginLabel; links?: boolean; inline?: boolean };

// The browser otherwise offers rich HTML alongside the text. Leave native
// fields, xterm's own clipboard and selections spanning other views alone.
export function copyPluginText(event: ClipboardEvent<HTMLElement>) {
  if (event.defaultPrevented || !event.clipboardData) return;
  if (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable], .prompt-session-tui")) return;
  const selection = event.currentTarget.ownerDocument.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed ||
      !event.currentTarget.contains(selection.getRangeAt(0).commonAncestorContainer)) return;
  event.clipboardData.setData("text/plain", selection.toString());
  event.preventDefault();
}

// Use native text nodes, including inside links. Copy and selection see only
// the original text, and no plugin-supplied markup or CSS is interpreted.
export const PluginText = memo(function PluginText({ value, links, inline }: Props) {
  const { text, runs } = useMemo(() => typeof value === "object" && "runs" in value ? value : pluginText(value), [value]);
  const dark = useDarkMode();
  const resolve = (color?: string | number) => typeof color === "number" ? ansiColor(color, dark) : color;
  const display = (part: string) => inline ? part.replace(/\n/g, "   ") : part;
  let offset = 0, index = 0;
  const renderTo = (end: number, nodes: ReactNode[] = []) => {
    while (offset < end) {
      const start = offset;
      const run = runs[index];
      offset = Math.min(end, run?.end ?? end);
      if (run && offset === run.end) index++;
      const part = display(text.slice(start, offset));
      const style = run?.style;
      if (!style || !Object.keys(style).length) nodes.push(part);
      else nodes.push(<span key={start} style={{
        color: resolve(style.foreground),
        backgroundColor: resolve(style.background),
        fontWeight: style.bold ? "bold" : undefined,
        fontStyle: style.italic ? "italic" : undefined,
        textDecorationLine: style.underline ? "underline" : undefined,
      }}>{part}</span>);
    }
    return nodes;
  };

  if (!links) return runs.length ? renderTo(text.length) : display(text);
  const nodes: ReactNode[] = [];
  for (const match of text.matchAll(/https?:\/\/[^\s]+/g)) {
    renderTo(match.index, nodes);
    nodes.push(<a key={match.index} href={match[0]} target="_blank" rel="noopener noreferrer">
      {renderTo(match.index + match[0].length)}
    </a>);
  }
  return renderTo(text.length, nodes);
});

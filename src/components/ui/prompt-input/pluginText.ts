import { scanAnsi } from "../../../../engine/contracts/ansi.ts";
import type { PluginTextSource } from "../../../services/composerCommands";

type TextStyle = {
  foreground?: number | string;
  background?: number | string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
};

// Offsets refer to the visible string, so a color change cannot split a
// search match, a URL or the value exposed to accessibility tools.
export type PluginLabel = { text: string; runs: { end: number; style: TextStyle }[] };

function color(mode: string, channels: string[]) {
  if (channels.some(value => !/^\d+$/.test(value) || Number(value) > 255)) return;
  if (mode === "5" && channels.length === 1) return Number(channels[0]);
  if (mode === "2" && channels.length === 3) return "rgb(" + channels.map(Number).join(", ") + ")";
}

// Only SGR styling has meaning in a GUI label. Resets remove the override
// so the enclosing notice, option or widget supplies its normal style.
function applyStyle(previous: TextStyle, sequence: string): TextStyle {
  if (!/^[\d;:]*m$/.test(sequence)) return previous;
  let style = { ...previous };
  const fields = sequence.slice(0, -1).split(";");
  for (let i = 0; i < fields.length; i++) {
    const [head, ...args] = fields[i].split(":");
    const code = Number(head);
    if (code === 38 || code === 48 || code === 58) {
      // Accept both 38;2;r;g;b and 38:2:[color space]:r:g:b. Consume
      // underline colors too, so their channels never become style codes.
      const nested = args.length > 0;
      const mode = nested ? args.shift() : fields[++i];
      if (mode !== "2" && mode !== "5") {
        if (nested) continue;
        break;
      }
      const count = mode === "2" ? 3 : 1;
      const channels = nested ? args : fields.slice(i + 1, i + 1 + count);
      if (!nested) i += count;
      if (mode === "2" && channels.length === 4) channels.shift();
      const value = color(mode, channels);
      if (value !== undefined && code !== 58) style[code === 38 ? "foreground" : "background"] = value;
    } else if (code === 0) style = {};
    else if (code === 1) style.bold = true;
    else if (code === 22) delete style.bold;
    else if (code === 3) style.italic = true;
    else if (code === 23) delete style.italic;
    else if (code === 24 || (code === 4 && args[0] === "0")) delete style.underline;
    else if (code === 4) style.underline = true;
    else if (code === 39) delete style.foreground;
    else if (code === 49) delete style.background;
    else if (code >= 30 && code <= 37) style.foreground = code - 30;
    else if (code >= 40 && code <= 47) style.background = code - 40;
    else if (code >= 90 && code <= 97) style.foreground = code - 90 + 8;
    else if (code >= 100 && code <= 107) style.background = code - 100 + 8;
  }
  return style;
}

function sameStyle(a: TextStyle, b: TextStyle) {
  return a === b || (a.foreground === b.foreground && a.background === b.background &&
    a.bold === b.bold && a.italic === b.italic && a.underline === b.underline);
}

export function pluginText(input: PluginTextSource): PluginLabel {
  const runs: PluginLabel["runs"] = [];
  if (typeof input === "string" && !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(input)) return { text: input, runs };
  let text = "";
  const plain: TextStyle = {};
  let style = plain;
  const append = (part: string) => {
    const visible = part.replace(/\r/g, "");
    if (!visible) return;
    text += visible;
    const last = runs.at(-1);
    if (last && sameStyle(last.style, style)) last.end = text.length;
    else runs.push({ end: text.length, style });
  };
  // A literal newline in one message can carry formatting. Distinct widget
  // lines cannot carry styling or an unfinished control string into each other.
  const lines = typeof input === "string" ? [input] : input;
  for (let i = 0; i < lines.length; i++) {
    style = plain;
    if (i) append("\n");
    scanAnsi(lines[i], append, sequence => { style = applyStyle(style, sequence); });
  }
  return { text, runs };
}

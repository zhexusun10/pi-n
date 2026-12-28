import { tokens } from "../../tokens";

export const LIGHT_TERMINAL_THEME = {
  background: "#FFFFFF",
  foreground: tokens.textPrimary,
  cursor: tokens.textPrimary,
  cursorAccent: "#FFFFFF",
  selectionBackground: "rgba(37, 99, 235, 0.22)",
  selectionInactiveBackground: "rgba(114, 114, 114, 0.16)",
  black: tokens.textPrimary,
  red: "#DC2626",
  green: "#059669",
  yellow: "#B45309",
  blue: "#2563EB",
  magenta: "#7C3AED",
  cyan: "#0891B2",
  white: "#545454",
  brightBlack: tokens.textSecondary,
  brightRed: "#EF4444",
  brightGreen: "#10B981",
  brightYellow: "#D97706",
  brightBlue: "#3B82F6",
  brightMagenta: "#8B5CF6",
  brightCyan: "#06B6D4",
  brightWhite: "#292929",
} as const;

// xterm parses concrete colors rather than CSS variables.
export const DARK_TERMINAL_THEME = {
  background: "#1C1C1E",
  foreground: "#E2E2E6",
  cursor: "#E2E2E6",
  cursorAccent: "#1C1C1E",
  selectionBackground: "rgba(133, 178, 255, 0.3)",
  selectionInactiveBackground: "rgba(182, 182, 190, 0.2)",
  black: "#36363B",
  red: "#FF9191",
  green: "#70D5AE",
  yellow: "#F3BE72",
  blue: "#85B2FF",
  magenta: "#BFA2FA",
  cyan: "#79D4DE",
  white: "#D2D2D8",
  brightBlack: "#A2A2AB",
  brightRed: "#FFB5B5",
  brightGreen: "#86E2BD",
  brightYellow: "#F5CC92",
  brightBlue: "#A8CAFF",
  brightMagenta: "#CEB5FF",
  brightCyan: "#98E2EB",
  brightWhite: "#ECECEF",
} as const;

const ansiNames = [
  "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
  "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite",
] as const;

export function ansiColor(index: number, dark: boolean) {
  if (index < 16) return (dark ? DARK_TERMINAL_THEME : LIGHT_TERMINAL_THEME)[ansiNames[index]];
  if (index >= 232) {
    const gray = 8 + (index - 232) * 10;
    return `rgb(${gray}, ${gray}, ${gray})`;
  }
  const cube = [0, 95, 135, 175, 215, 255];
  const n = index - 16;
  return `rgb(${cube[Math.floor(n / 36)]}, ${cube[Math.floor(n / 6) % 6]}, ${cube[n % 6]})`;
}

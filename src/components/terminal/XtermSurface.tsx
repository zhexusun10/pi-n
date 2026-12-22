import React, { useEffect, useLayoutEffect, useRef } from "react";
import { Terminal as XtermTerminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { isMacosPlatform, isWindowsTauriDesktop } from "../../services/desktopPlatform";
import { tokens } from "../../tokens";
import { isDarkMode, useDarkMode } from "../../services/displayPreferences";
import { copyTextToClipboard, openExternalUrl, resolveExternalHttpUrl } from "../../services/externalLink";

interface XtermSurfaceProps {
  instanceId: number;
  ptyBackend?: "conpty" | "unix";
  visible: boolean;
  active: boolean;
  animating: boolean;
  focusNonce: number;
  fitHandleRef?: React.MutableRefObject<(() => void) | null>;
  onData: (data: string) => void;
  onResize: (cols: number, rows: number) => void;
  attachOutputListener: (instanceId: number, listener: (chunk: Uint8Array) => void) => () => void;
}

const LIGHT_TERMINAL_THEME = {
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
const DARK_TERMINAL_THEME = {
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

const BASE_TERMINAL_FONT_FAMILY =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace';
// On macOS, prepend our 2 KB block-elements-only font (unicode-range
// U+2580-2590, U+2594-259F) whose metrics match SF Mono (`ui-monospace`)
// while spanning the full cell height so half-block logos align flush.
const MACOS_TERMINAL_FONT_FAMILY = `"PiTermBlocks", ${BASE_TERMINAL_FONT_FAMILY}`;

export const XtermSurface: React.FC<XtermSurfaceProps> = ({
  instanceId,
  ptyBackend,
  visible,
  active,
  animating,
  focusNonce,
  fitHandleRef,
  onData,
  onResize,
  attachOutputListener,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<XtermTerminal | null>(null);
  const dark = useDarkMode();
  // Update the renderer in place so toggling never detaches the PTY or loses scrollback.
  useLayoutEffect(() => {
    if (terminalRef.current) terminalRef.current.options.theme = dark ? DARK_TERMINAL_THEME : LIGHT_TERMINAL_THEME;
  }, [dark]);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const fitEnabledRef = useRef(visible && !animating);
  // Keep the screen/PTY grid stable while its enclosing card is clipped or
  // expanded. Fitting each animation frame clears/reflows xterm repeatedly and
  // makes interactive programs redraw on every intermediate SIGWINCH.
  fitEnabledRef.current = visible && !animating;
  const onDataRef = useRef(onData);
  onDataRef.current = onData;
  const onResizeRef = useRef(onResize);
  onResizeRef.current = onResize;
  const lastSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  // Use the server's PTY, not the browser's OS. The native fallback also
  // configures startup output before terminal_create returns (older hosts
  // may omit ptyBackend).
  const conpty = ptyBackend === "conpty" || (ptyBackend === undefined && isWindowsTauriDesktop());
  const conptyRef = useRef(conpty);
  conptyRef.current = conpty;

  const fitAndNotify = useRef((force = false) => {
    const host = hostRef.current;
    const term = terminalRef.current;
    const fitAddon = fitAddonRef.current;
    if (!host || !term || !fitAddon) return;
    if (force ? !visibleRef.current : !fitEnabledRef.current) return;
    const rect = host.getBoundingClientRect();
    if (rect.width < 24 || rect.height < 24) return;
    try {
      fitAddon.fit();
      const cols = term.cols;
      const rows = term.rows;
      const prev = lastSizeRef.current;
      if (cols > 0 && rows > 0 && (!prev || prev.cols !== cols || prev.rows !== rows)) {
        lastSizeRef.current = { cols, rows };
        onResizeRef.current(cols, rows);
      }
    } catch {
      // Ignore transient fit errors while container is hidden or mid-transition.
    }
  });

  useLayoutEffect(() => {
    if (!fitHandleRef) return;
    fitHandleRef.current = () => fitAndNotify.current(true);
    return () => {
      fitHandleRef.current = null;
    };
  }, [fitHandleRef]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const isMacos = isMacosPlatform();
    const activateLink = (event: MouseEvent, url: string) => {
      const openModifier = isMacos ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (event.button !== 0 || !openModifier || event.altKey || event.shiftKey) return;
      event.preventDefault();
      void openExternalUrl(url);
    };
    const term = new XtermTerminal({
      cursorBlink: true,
      cursorStyle: "bar",
      // Integer fontSize with lineHeight: 1.0 keeps half-block logos (such as Pi's)
      // aligned across rows in the lightweight native DOM renderer without WebGL
      // flicker or variable-font layout overhead.
      fontFamily: isMacos ? MACOS_TERMINAL_FONT_FAMILY : BASE_TERMINAL_FONT_FAMILY,
      fontSize: 13,
      lineHeight: 1.0,
      letterSpacing: 0,
      scrollback: 5000,
      allowProposedApi: false,
      macOptionIsMeta: false,
      windowsPty: conptyRef.current ? { backend: "conpty" } : {},
      theme: isDarkMode() ? DARK_TERMINAL_THEME : LIGHT_TERMINAL_THEME,
    });
    const fitAddon = new FitAddon();
    try {
      term.loadAddon(fitAddon);
      term.loadAddon(new WebLinksAddon(activateLink));
      term.open(host);
    } catch (error) {
      // React cannot call the effect cleanup if mounting throws.
      term.dispose();
      throw error;
    }

    terminalRef.current = term;
    fitAddonRef.current = fitAddon;
    lastSizeRef.current = null;

    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;
      const key = event.key.toLowerCase();
      // Keep the shell's Ctrl+K binding unless exactly one URL is selected.
      if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && key === "k") {
        const selection = term.getSelection().trim();
        const url = /^https?:\/\/[^\s]+$/i.test(selection) ? resolveExternalHttpUrl(selection) : null;
        if (url) {
          event.preventDefault();
          if (!event.repeat) void openExternalUrl(url);
          return false;
        }
      }
      // Cmd+K (macOS) clears scrollback cleanly.
      if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && key === "k") {
        term.clear();
        return false;
      }
      // Copy selection with Cmd+C (macOS) or Ctrl+Shift+C (Windows/Linux),
      // or Ctrl+C when text is actively selected (otherwise send SIGINT).
      const isCopy =
        (event.metaKey && !event.ctrlKey && !event.altKey && key === "c") ||
        (event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey && key === "c") ||
        (event.ctrlKey && !event.shiftKey && !event.metaKey && !event.altKey && key === "c" && term.hasSelection());
      if (isCopy && term.hasSelection()) {
        const selected = term.getSelection();
        if (selected) {
          void copyTextToClipboard(selected);
        }
        return false;
      }
      return true;
    });

    const dataDisposable = term.onData((data) => {
      onDataRef.current(data);
    });

    const detachOutput = attachOutputListener(instanceId, (chunk) => {
      term.write(chunk);
    });

    let rafId: number | null = null;
    const scheduleFit = () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = null;
        fitAndNotify.current();
      });
    };

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (!fitEnabledRef.current) return;
            scheduleFit();
          })
        : null;
    resizeObserver?.observe(host);
    scheduleFit();

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      detachOutput();
      dataDisposable.dispose();
      term.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
      lastSizeRef.current = null;
    };
  }, [instanceId, attachOutputListener]);

  useLayoutEffect(() => {
    if (terminalRef.current) {
      // ConPTY repaints its own viewport on resize; pulling old scrollback
      // into that viewport first produces blank/duplicated rows and lost text.
      terminalRef.current.options.windowsPty = conpty ? { backend: "conpty" } : {};
    }
  }, [conpty]);

  useEffect(() => {
    if (!visible || animating) return;
    fitAndNotify.current();
  }, [visible, animating]);

  useEffect(() => {
    if (visible && active && !animating) terminalRef.current?.focus();
  }, [visible, active, animating, focusNonce]);

  return (
    <div
      ref={hostRef}
      className="workspace-terminal-xterm"
      onMouseDown={() => {
        terminalRef.current?.focus();
      }}
    />
  );
};

export default XtermSurface;

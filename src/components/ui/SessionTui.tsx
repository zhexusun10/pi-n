import { useLayoutEffect, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import xtermCss from "@xterm/xterm/css/xterm.css?inline";
import { t } from "../../i18n";
import { useDarkMode } from "../../services/displayPreferences";
import { conversationApi } from "../../services/backend/conversation";
import { watchScreen, type Paint } from "../../services/sessionTui";
import { loadXterm } from "../terminal/loadXterm";
import { terminalKey } from "./prompt-input/usePiEditor";

function palette(dark: boolean) {
  const foreground = dark ? "#e2e2e6" : "#28282b";
  return { background: dark ? "#1c1c1e" : "#ffffff", foreground, cursor: foreground,
    cursorAccent: dark ? "#1c1c1e" : "#ffffff", selectionBackground: "#558de766" };
}

// Only the focused component can receive input. A focus change revokes even
// keys buffered behind a slow request. Pi owns the contents of each frame.
export function SessionTui({ screen, focus, inline = false }: {
  screen: string; focus?: string | null; inline?: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const active = useRef<string | null>(null);
  const dark = useDarkMode();
  const colors = useRef(palette(dark));
  const [error, setError] = useState<"load" | "input">();
  const [attempt, retry] = useState(0);
  useLayoutEffect(() => {
    colors.current = palette(dark);
    if (terminal.current) terminal.current.options.theme = colors.current;
  }, [dark]);

  useLayoutEffect(() => {
    const node = host.current!;
    let disposed = false, writing = false;
    let next: Paint | undefined;
    let tail = Promise.resolve();
    let cleanup: (() => void) | undefined;
    const send = (data: string) => {
      const token = active.current;
      if (!token || !data) return;
      tail = tail.then(async () => {
        if (disposed || token !== active.current || document.hidden) return;
        try {
          await conversationApi.sessionTui(screen, { focus: token, data });
          if (!disposed) setError(undefined);
        } catch { if (!disposed && token === active.current) setError("input"); }
      });
    };

    void loadXterm().then(({ Terminal }) => {
      if (disposed) return;
      const term = terminal.current = new Terminal({
        cols: 80, rows: 1, scrollback: 0, minimumContrastRatio: 4.5,
        disableStdin: !active.current, cursorInactiveStyle: "none", cursorBlink: false,
        fontFamily: 'ui-monospace, "SFMono-Regular", Consolas, "Liberation Mono", monospace',
        fontSize: 13, lineHeight: 1.2, theme: colors.current,
      });
      term.open(node);
      term.textarea?.setAttribute("aria-label", t("扩展"));
      if (term.textarea) term.textarea.tabIndex = active.current ? 0 : -1;
      if (active.current) term.focus();
      term.onData(send);
      // xterm supplies normal keys, composition and bracketed paste. Preserve
      // modified keys that would otherwise collapse into the same byte.
      term.attachCustomKeyEventHandler(event => {
        if (!active.current || event.type !== "keydown" || event.metaKey) return true;
        if (!(event.altKey || (event.shiftKey && event.key === "Enter") || (event.ctrlKey && event.key === " "))) return true;
        const key = terminalKey(event);
        if (!key) return true;
        event.preventDefault();
        send(key.data);
        return false;
      });
      // A responsive footer can switch between one and several rows. Use
      // the same composer width in both placements to avoid a resize loop.
      const slot = node.closest<HTMLElement>(".prompt-box-container")!;
      const grid = node.querySelector<HTMLElement>(".xterm-screen")!;
      let lastSize = "", sizing = false;
      const fit = () => {
        if (disposed || sizing || !slot.clientWidth || !grid.offsetWidth || !grid.offsetHeight) return;
        const style = getComputedStyle(slot);
        const width = slot.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        const cols = Math.max(8, Math.min(240, Math.floor((width - 4) * term.cols / grid.offsetWidth)));
        const rows = Math.max(1, Math.min(64, Math.floor(Math.min(380, window.innerHeight * 0.37) * term.rows / grid.offsetHeight)));
        const size = cols + "x" + rows;
        if (lastSize === size) return;
        sizing = true;
        void conversationApi.sessionTui(screen, { cols, rows }).then(() => {
          sizing = false;
          lastSize = size;
          fit();
        }, () => { sizing = false; });
      };
      const observer = new ResizeObserver(fit);
      observer.observe(slot);
      window.addEventListener("resize", fit);
      fit();

      function paint(frame: Paint) {
        if (disposed) return;
        if (writing) { next = frame; return; }
        writing = true;
        if (term.cols !== frame.cols || term.rows !== frame.rows) term.resize(frame.cols, frame.rows);
        term.write("\x1b[?2004h\x1b[0m" + frame.data, () => {
          if (disposed) return;
          if (inline) {
            const line = term.buffer.active.getLine(0);
            let cells = term.cols;
            while (cells > 0) {
              const cell = line?.getCell(cells - 1);
              if (!cell || cell.getWidth() === 0 || cell.getChars().trim() || cell.getBgColorMode()) break;
              cells--;
            }
            node.style.width = Math.ceil(grid.offsetWidth * cells / term.cols) + "px";
          }
          writing = false;
          if (next) {
            const latest = next;
            next = undefined;
            paint(latest);
          }
        });
      }
      const unwatch = watchScreen(screen, paint);
      cleanup = () => {
        observer.disconnect();
        window.removeEventListener("resize", fit);
        unwatch();
      };
    }).catch(() => { if (!disposed) setError("load"); });

    return () => {
      disposed = true;
      cleanup?.();
      terminal.current?.dispose();
      terminal.current = null;
      node.replaceChildren();
    };
  }, [screen, inline, attempt]);

  useLayoutEffect(() => {
    active.current = focus ?? null;
    const term = terminal.current;
    if (term) {
      term.options.disableStdin = !focus;
      if (term.textarea) term.textarea.tabIndex = focus ? 0 : -1;
      if (focus) term.focus();
      else term.blur();
    }
    return () => { active.current = null; };
  }, [focus, screen]);

  return <>
    <style href="pi-session-xterm" precedence="default">{xtermCss}</style>
    <div ref={host} className="prompt-session-tui" data-focused={focus ? true : undefined}
      onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}
      onPaste={event => event.stopPropagation()} />
    {error === "input" && <span role="alert" className="prompt-session-stale">{t("无法确认扩展是否收到按键。")}</span>}
    {error === "load" && <button type="button" className="prompt-session-stale"
      onClick={() => { setError(undefined); retry(n => n + 1); }}>{t("重新加载扩展界面")}</button>}
  </>;
}

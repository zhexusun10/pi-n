import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Plus, RotateCw, TerminalSquare } from "lucide-react";
import { reserveRightToolbar } from "../layout/DesktopTitlebar";
import { isMacosTauriDesktop } from "../../services/desktopPlatform";
import { Terminal } from "../ui/terminal";
import { TerminalSessionSidebar } from "./TerminalSessionSidebar";
import { t } from "../../i18n";
import { selectedTerminal, type WorkspaceTerminalDock, type WorkspaceTerminalEntry } from "../../hooks/useWorkspaceTerminals";
import { TerminalSurfaceBoundary } from "./TerminalSurfaceBoundary";
import dockCss from "./workspace-terminal.css?inline";

const TERMINAL_EASE = "cubic-bezier(0.2, 0.8, 0.2, 1)";
const OPEN_DURATION_MS = 240;
const CLOSE_DOCKED_DURATION_MS = 240;
const CLOSE_MAXIMIZED_DURATION_MS = 200;
const RESIZE_MODE_DURATION_MS = 240;

// Tauri listens on document for both halves of a macOS double-click.
// Keep that gesture local to the terminal instead of also zooming the window.
function keepTerminalDoubleClick(event: React.MouseEvent) {
  if (event.detail === 2) event.stopPropagation();
}

const windowDragProps = {
  "data-tauri-drag-region": "deep", // Tauri excludes buttons and other interactive descendants.
  onMouseDown: keepTerminalDoubleClick,
  onMouseUp: keepTerminalDoubleClick,
};

interface WorkspaceTerminalHostProps {
  dock: WorkspaceTerminalDock;
  onCreate: (splitFrom?: WorkspaceTerminalEntry) => void;
  onSelect: (entry: WorkspaceTerminalEntry) => void;
  activeWorkspaceKey: string;
  onMinimize: (key: string) => void;
  onToggleMaximize: (key: string) => void;
  onClose: (entry: WorkspaceTerminalEntry) => void;
  onFinishClose: (entry: WorkspaceTerminalEntry) => void;
  onRestart: (entry: WorkspaceTerminalEntry) => void;
  onSurfaceFailure: (entry: WorkspaceTerminalEntry) => void;
  onSetHeight: (key: string, height: number) => void;
  onWriteInput: (entry: WorkspaceTerminalEntry, data: string) => void;
  onResize: (entry: WorkspaceTerminalEntry, cols: number, rows: number) => void;
  attachOutputListener: (instanceId: number, listener: (chunk: Uint8Array) => void) => () => void;
}

interface WorkspaceTerminalItemProps extends Omit<WorkspaceTerminalHostProps, "activeWorkspaceKey" | "onSetHeight"> {
  isActiveWorkspace: boolean;
  isResizing: boolean;
  onStartVerticalResize: (key: string, initialHeight: number, event: React.PointerEvent<HTMLDivElement>) => void;
}

function workspaceDisplayName(workspacePath: string): string {
  const normalized = workspacePath.replace(/[\\/]+$/, "");
  if (!normalized) return t("终端");
  const segments = normalized.split(/[\\/]/);
  return segments[segments.length - 1] || normalized;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

const WorkspaceTerminalItem: React.FC<WorkspaceTerminalItemProps> = React.memo(
  ({
    dock,
    onSelect,
    onCreate,
    isActiveWorkspace,
    isResizing,
    onStartVerticalResize,
    onMinimize,
    onToggleMaximize,
    onClose,
    onFinishClose,
    onRestart,
    onSurfaceFailure,
    onWriteInput,
    onResize,
    attachOutputListener,
  }) => {
    const entry = selectedTerminal(dock);
    const dockRef = useRef<HTMLElement | null>(null);
    const selectedPanelRef = useRef<HTMLDivElement>(null);
    const cardRef = useRef<HTMLDivElement | null>(null);
    const fitHandleRef = useRef<(() => void) | null>(null);
    const dockAnimRef = useRef<Animation | null>(null);
    const cardAnimRef = useRef<Animation | null>(null);
    const lastCardHeightRef = useRef<number | null>(null);
    const lastDockHeightRef = useRef<number>(dock.height);
    const prevStateRef = useRef<{
      isActiveWorkspace: boolean;
      mode: WorkspaceTerminalDock["mode"];
      closing: boolean;
    } | null>(null);

    const lastVisibleModeRef = useRef<"open" | "maximized">("open");
    const [minimizeComplete, setMinimizeComplete] = useState(dock.mode === "minimized");
    const [animating, setAnimating] = useState(false);
    const [focusNonce, setFocusNonce] = useState(0);

    const cancelActiveAnimations = useCallback(() => {
      const animations = [dockAnimRef.current, cardAnimRef.current];
      dockAnimRef.current = null;
      cardAnimRef.current = null;
      for (const animation of animations) {
        if (!animation) continue;
        // A queued cancellation event must not clean up a newer transition.
        animation.onfinish = null;
        animation.oncancel = null;
        animation.cancel();
      }
      dockRef.current?.classList.remove("is-restoring-from-max", "is-clipping-height");
      if (cardRef.current) cardRef.current.style.flex = "";
    }, []);

    const captureCurrentDimensions = useCallback(() => {
      const cardRect = cardRef.current?.getBoundingClientRect();
      if (cardRect && cardRect.height > 20) lastCardHeightRef.current = cardRect.height;
      const dockRect = dockRef.current?.getBoundingClientRect();
      if (dockRect && dockRect.height > 20) lastDockHeightRef.current = dockRect.height;
    }, []);

    useEffect(() => {
      const cardEl = cardRef.current;
      if (!cardEl || typeof ResizeObserver === "undefined") return;
      const observer = new ResizeObserver(() => {
        if (!dockAnimRef.current && !cardAnimRef.current) captureCurrentDimensions();
      });
      observer.observe(cardEl);
      return () => observer.disconnect();
    }, [captureCurrentDimensions]);

    useLayoutEffect(() => {
      if (!isResizing) return;
      cancelActiveAnimations();
      setAnimating(false);
    }, [isResizing, cancelActiveAnimations]);

    useEffect(() => cancelActiveAnimations, [cancelActiveAnimations]);

    useLayoutEffect(() => {
      const prev = prevStateRef.current;
      prevStateRef.current = { isActiveWorkspace, mode: dock.mode, closing: entry.closing };
      if (dock.mode !== "minimized") lastVisibleModeRef.current = dock.mode;
      const dockEl = dockRef.current;
      const cardEl = cardRef.current;
      // Read the in-flight presentation before cancelling it. Reversing a
      // transition must start where the window is now, not at its old endpoint.
      const fromCardHeight = cardEl && (cardAnimRef.current || lastCardHeightRef.current === null)
        ? cardEl.getBoundingClientRect().height : (lastCardHeightRef.current ?? 0);
      const fromDockHeight = dockAnimRef.current && dockEl
        ? dockEl.getBoundingClientRect().height : lastDockHeightRef.current;
      const dockStyle = dockAnimRef.current && dockEl ? getComputedStyle(dockEl) : null;
      const fromOpacity = Number(dockStyle?.opacity ?? 1);
      const fromCardOpacity = cardEl ? Number(getComputedStyle(cardEl).opacity) : 1;
      const fromCardTransform = cardEl ? getComputedStyle(cardEl).transform : "none";
      const wasFadingCard = prev?.mode === "minimized" && Boolean(cardAnimRef.current);
      const wasCollapsing = prev?.mode === "minimized" && Boolean(dockAnimRef.current);
      cancelActiveAnimations();
      setAnimating(false);

      if (!isActiveWorkspace || (prev && !prev.isActiveWorkspace) || prefersReducedMotion() ||
          !dockEl || !cardEl || typeof dockEl.animate !== "function") {
        setMinimizeComplete(dock.mode === "minimized");
        if (entry.closing) onFinishClose(entry);
        else if (isActiveWorkspace && dock.mode !== "minimized") setFocusNonce(n => n + 1);
        return;
      }

      if (entry.closing || dock.mode === "minimized") {
        if (prev?.mode === "minimized" && !wasCollapsing) {
          setMinimizeComplete(true);
          if (entry.closing) onFinishClose(entry);
          return;
        }
        setAnimating(true);
        const maximized = dock.mode === "maximized" ||
          (dock.mode === "minimized" && lastVisibleModeRef.current === "maximized");
        let animation: Animation;
        if (maximized) {
          cardEl.style.flex = "0 0 auto";
          animation = cardEl.animate(
            [{ height: `${fromCardHeight}px`, opacity: fromCardOpacity, transform: fromCardTransform },
             { height: `${fromCardHeight}px`, opacity: 0, transform: "translateY(12px)" }],
            { duration: CLOSE_MAXIMIZED_DURATION_MS, easing: TERMINAL_EASE, fill: "both" },
          );
          cardAnimRef.current = animation;
        } else {
          // A restore can still protrude above the dock when minimized. Keep
          // that visible frame instead of clipping it to the settled dock size.
          if (fromCardHeight > cardEl.getBoundingClientRect().height + 1) {
            dockEl.classList.add("is-restoring-from-max");
            cardEl.style.flex = "0 0 auto";
            cardAnimRef.current = cardEl.animate(
              [{ height: `${fromCardHeight}px` }, { height: `${fromCardHeight}px` }],
              { duration: CLOSE_DOCKED_DURATION_MS, fill: "both" },
            );
          }
          dockEl.classList.add("is-clipping-height");
          animation = dockEl.animate(
            [{ height: `${fromDockHeight}px`, opacity: fromOpacity },
             { height: "0px", opacity: 0 }],
            { duration: CLOSE_DOCKED_DURATION_MS, easing: TERMINAL_EASE, fill: "both" },
          );
          dockAnimRef.current = animation;
        }
        animation.onfinish = () => {
          // Retain the final (hidden) frame until React commits display:none or
          // unmounts the card. Cancelling first briefly restores its full size.
          if (entry.closing) onFinishClose(entry);
          else setMinimizeComplete(true);
        };
        return;
      }

      setMinimizeComplete(false);
      const finish = () => {
        cancelActiveAnimations();
        setAnimating(false);
        captureCurrentDimensions();
        setFocusNonce(n => n + 1);
      };

      if (dock.mode === "open" && (!prev || prev.mode === "minimized")) {
        if (wasFadingCard) {
          const targetHeight = cardEl.getBoundingClientRect().height;
          dockEl.classList.add("is-restoring-from-max");
          cardEl.style.flex = "0 0 auto";
          setAnimating(true);
          dockAnimRef.current = dockEl.animate(
            [{ height: `${wasCollapsing ? fromDockHeight : 0}px`, opacity: fromOpacity },
             { height: `${dock.height}px`, opacity: 1 }],
            { duration: OPEN_DURATION_MS, easing: TERMINAL_EASE, fill: "both" },
          );
          const animation = cardEl.animate(
            [{ height: `${fromCardHeight}px`, opacity: fromCardOpacity, transform: fromCardTransform },
             { height: `${targetHeight}px`, opacity: 1, transform: "none" }],
            { duration: OPEN_DURATION_MS, easing: TERMINAL_EASE, fill: "both" },
          );
          cardAnimRef.current = animation;
          animation.onfinish = finish;
          return;
        }
        const startHeight = wasCollapsing ? fromDockHeight : 0;
        dockEl.classList.add("is-clipping-height");
        setAnimating(true);
        const animation = dockEl.animate(
          [{ height: `${startHeight}px`, opacity: wasCollapsing ? fromOpacity : 0 },
           { height: `${dock.height}px`, opacity: 1 }],
          { duration: OPEN_DURATION_MS, easing: TERMINAL_EASE, fill: "both" },
        );
        dockAnimRef.current = animation;
        animation.onfinish = finish;
        return;
      }

      if (prev && dock.mode !== prev.mode) {
        const toHeight = cardEl.getBoundingClientRect().height;
        if (Math.abs(toHeight - fromCardHeight) > 1) {
          if (dock.mode === "maximized") {
            // Pre-fit once to the settled maximized grid before starting the
            // expand animation so the PTY/ConPTY repaints in parallel with the
            // card expanding instead of showing blank space then snapping after.
            fitHandleRef.current?.();
          } else if (dock.mode === "open") {
            dockEl.classList.add("is-restoring-from-max");
          }
          cardEl.style.flex = "0 0 auto";
          setAnimating(true);
          const animation = cardEl.animate(
            [{ height: `${fromCardHeight}px` }, { height: `${toHeight}px` }],
            { duration: RESIZE_MODE_DURATION_MS, easing: TERMINAL_EASE, fill: "both" },
          );
          cardAnimRef.current = animation;
          animation.onfinish = finish;
          return;
        }
      }
      setFocusNonce(n => n + 1);
      // These transitions are driven by mode changes, not output/status updates.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isActiveWorkspace, dock.mode, entry.closing]);

    // Only release a collapse animation after the hidden presentation commits.
    useLayoutEffect(() => {
      if (dock.mode === "minimized" && minimizeComplete) {
        cancelActiveAnimations();
        setAnimating(false);
      }
    }, [dock.mode, minimizeComplete, cancelActiveAnimations]);

    const isVisible = isActiveWorkspace && (dock.mode !== "minimized" || !minimizeComplete);
    const isMaximized = isActiveWorkspace && (dock.mode === "maximized" ||
      (dock.mode === "minimized" && lastVisibleModeRef.current === "maximized"));
    const isDocked = isActiveWorkspace && !isMaximized;
    const isInteractive = isActiveWorkspace && dock.mode !== "minimized" && !entry.closing;
    const isSplit = dock.tabs.some(tab => tab !== entry && tab.group === entry.group);
    useLayoutEffect(() => {
      if (isMaximized && isVisible) return reserveRightToolbar(dockRef.current, "terminal");
    }, [isMaximized, isVisible]);
    useLayoutEffect(() => {
      const pane = selectedPanelRef.current;
      const viewport = pane?.parentElement;
      if (isInteractive && viewport && viewport.scrollWidth > viewport.clientWidth) {
        pane.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    }, [isInteractive, entry.instanceId]);
    useLayoutEffect(() => {
      // Don't leave focus on + or Close while waiting for the next shell to mount.
      if (isInteractive && (entry.status === "starting" || entry.status === "error")) {
        selectedPanelRef.current?.focus({ preventScroll: true });
      }
    }, [isInteractive, entry.instanceId, entry.status]);
    const folderName = workspaceDisplayName(entry.workspacePath);

    const handleCloseClick = useCallback(() => {
      captureCurrentDimensions();
      onClose(entry);
    }, [captureCurrentDimensions, onClose, entry]);

    const handleMinimizeClick = useCallback(() => {
      captureCurrentDimensions();
      onMinimize(dock.key);
    }, [captureCurrentDimensions, onMinimize, dock.key]);

    const handleMaximizeClick = useCallback(() => {
      captureCurrentDimensions();
      onToggleMaximize(dock.key);
    }, [captureCurrentDimensions, onToggleMaximize, dock.key]);

    return (
      <section
        ref={dockRef}
        aria-label={t("工作区终端")}
        aria-hidden={!isInteractive || undefined}
        hidden={!isVisible}
        inert={!isInteractive ? true : undefined}
        data-testid={isActiveWorkspace ? "workspace-terminal-dock" : undefined}
        data-workspace-key={dock.key}
        data-terminal-mode={dock.mode}
        data-terminal-status={entry.status}
        data-terminal-closing={entry.closing ? "true" : undefined}
        className={`workspace-terminal-dock${isMaximized ? " is-maximized" : ""}${isDocked ? " is-docked" : ""}${!isVisible ? " is-hidden" : ""}${isResizing ? " is-resizing" : ""}${entry.closing || dock.mode === "minimized" ? " is-exiting" : ""}`}
        style={isDocked ? { height: `${dock.height}px` } : undefined}
      >
        {isDocked && (
          <div
            className="workspace-terminal-resizer"
            role="separator"
            aria-orientation="horizontal"
            aria-label={t("调整终端高度")}
            onPointerDown={(event) => onStartVerticalResize(dock.key, dock.height, event)}
          >
            <span className="workspace-terminal-resizer-pill" aria-hidden="true" />
          </div>
        )}

        <Terminal
          cardRef={cardRef}
          rawBody
          data-testid={isActiveWorkspace ? "workspace-terminal-card" : undefined}
          className="workspace-terminal-card"
          headerProps={{
            className: "workspace-terminal-header",
            ...(isMaximized && isMacosTauriDesktop() && windowDragProps),
            onDoubleClick: event => {
              if (!(event.target as Element).closest("button")) handleMaximizeClick();
            },
          }}
          bodyClassName="workspace-terminal-body"
          onClose={handleCloseClick}
          onMinimize={handleMinimizeClick}
          onMaximize={handleMaximizeClick}
          isMaximized={dock.mode === "maximized"}
          closeLabel={t("关闭终端")}
          minimizeLabel={t("最小化终端")}
          maximizeLabel={dock.mode === "maximized" ? t("还原终端大小") : t("放大终端")}
          headerContent={
            <div className="workspace-terminal-header-meta">
              <div className="workspace-terminal-title-group" title={entry.workspacePath}>
                <TerminalSquare size={13} className="workspace-terminal-title-icon" aria-hidden="true" />
                <span className="workspace-terminal-title-name">{folderName}</span>
                {entry.shell && (
                  <>
                    <span className="workspace-terminal-title-sep" aria-hidden="true">·</span>
                    <span className="workspace-terminal-title-shell">{entry.shell}</span>
                  </>
                )}
              </div>
              <div className="workspace-terminal-header-right">
                {entry.status === "exited" && (
                  <span className="workspace-terminal-status-pill is-exited">
                    {entry.exitCode !== null
                      ? t("已退出 ({0})", entry.exitCode)
                      : t("已退出")}
                  </span>
                )}
                {(entry.status === "exited" || entry.status === "error") && (
                  <button
                    type="button"
                    className="workspace-terminal-restart-btn"
                    onClick={(event) => {
                      event.stopPropagation();
                      onRestart(entry);
                    }}
                    aria-label={t("重启终端")}
                  >
                    <RotateCw size={12} />
                    <span>{t("重启")}</span>
                  </button>
                )}
                <button type="button" className="workspace-terminal-add" onClick={() => onCreate()}
                  title={t("新建终端")} aria-label={t("新建终端")}><Plus size={16} /></button>
              </div>
            </div>
          }
        >
          <div className={`workspace-terminal-panes${isSplit ? " is-split" : ""}`}>
            {dock.tabs.map(tab => (
              <div key={tab.instanceId} className={`workspace-terminal-panel${entry === tab ? " is-selected" : ""}`} role="group"
                tabIndex={-1} ref={tab === entry ? selectedPanelRef : undefined} id={`terminal-panel-${tab.instanceId}`}
                aria-label={tab.shell || t("终端")} aria-busy={tab.status === "starting"} hidden={tab.group !== entry.group}
                onPointerDownCapture={() => onSelect(tab)} onFocusCapture={() => onSelect(tab)}>
                {tab.status !== "error" && tab.error && (
                  <div className="workspace-terminal-input-error" role="alert">{tab.error}</div>
                )}
                {tab.status === "error" ? (
                  <span role="alert" className="sr-only">{t("无法启动终端")} {tab.error}</span>
                ) : tab.status === "starting" ? null : (
                  <TerminalSurfaceBoundary
                    instanceId={tab.instanceId}
                    ptyBackend={tab.ptyBackend}
                    visible={tab.group === entry.group && isInteractive}
                    active={tab === entry}
                    animating={animating}
                    focusNonce={focusNonce}
                    fitHandleRef={tab === entry ? fitHandleRef : undefined}
                    onFailure={() => onSurfaceFailure(tab)}
                    onData={(data) => onWriteInput(tab, data)}
                    onResize={(cols, rows) => onResize(tab, cols, rows)}
                    attachOutputListener={attachOutputListener}
                  />
                )}
              </div>
            ))}
          </div>
          <TerminalSessionSidebar dock={dock} visible={isInteractive} onSplit={onCreate}
            onSelect={tab => { onSelect(tab); setFocusNonce(n => n + 1); }}
            onClose={tab => { onClose(tab); setFocusNonce(n => n + 1); }} />
        </Terminal>
      </section>
    );
  },
);

WorkspaceTerminalItem.displayName = "WorkspaceTerminalItem";

export const WorkspaceTerminalHost: React.FC<WorkspaceTerminalHostProps> = React.memo(
  ({
    dock,
    activeWorkspaceKey,
    onCreate,
    onSelect,
    onMinimize,
    onToggleMaximize,
    onClose,
    onFinishClose,
    onRestart,
    onSurfaceFailure,
    onSetHeight,
    onWriteInput,
    onResize,
    attachOutputListener,
  }) => {
    const [resizingKey, setResizingKey] = useState<string | null>(null);
    const dragCleanupRef = useRef<(() => void) | null>(null);

    useEffect(() => () => {
      dragCleanupRef.current?.();
    }, []);

    const startVerticalResize = useCallback(
      (key: string, initialHeight: number, event: React.PointerEvent<HTMLDivElement>) => {
        if (event.button !== 0 || !event.isPrimary) return;
        event.preventDefault();
        dragCleanupRef.current?.();

        const pointerId = event.pointerId;
        const startY = event.clientY;
        const mainEl = event.currentTarget.closest(".main");
        const maxAllowed = mainEl
          ? Math.max(220, Math.floor(mainEl.getBoundingClientRect().height * 0.68))
          : 560;

        setResizingKey(key);

        const handlePointerMove = (moveEvent: PointerEvent) => {
          if (moveEvent.pointerId !== pointerId) return;
          const delta = startY - moveEvent.clientY;
          const nextHeight = Math.max(160, Math.min(maxAllowed, initialHeight + delta));
          onSetHeight(key, nextHeight);
        };

        const handlePointerEnd = (endEvent: PointerEvent) => {
          if (endEvent.pointerId !== pointerId) return;
          cleanup();
        };

        const cleanup = () => {
          window.removeEventListener("pointermove", handlePointerMove);
          window.removeEventListener("pointerup", handlePointerEnd);
          window.removeEventListener("pointercancel", handlePointerEnd);
          window.removeEventListener("blur", cleanup);
          dragCleanupRef.current = null;
          setResizingKey(null);
        };

        dragCleanupRef.current = cleanup;
        window.addEventListener("pointermove", handlePointerMove);
        window.addEventListener("pointerup", handlePointerEnd);
        window.addEventListener("pointercancel", handlePointerEnd);
        window.addEventListener("blur", cleanup);
      },
      [onSetHeight],
    );

    return (
      <>
        <style href="pi-n-terminal" precedence="terminal">{dockCss}</style>
        <WorkspaceTerminalItem
          dock={dock}
          onCreate={onCreate}
          onSelect={onSelect}
          isActiveWorkspace={dock.key === activeWorkspaceKey}
          isResizing={resizingKey === dock.key}
          onStartVerticalResize={startVerticalResize}
          onMinimize={onMinimize}
          onToggleMaximize={onToggleMaximize}
          onClose={onClose}
          onFinishClose={onFinishClose}
          onRestart={onRestart}
          onSurfaceFailure={onSurfaceFailure}
          onWriteInput={onWriteInput}
          onResize={onResize}
          attachOutputListener={attachOutputListener}
        />
      </>
    );
  },
);

WorkspaceTerminalHost.displayName = "WorkspaceTerminalHost";

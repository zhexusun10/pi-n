import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { t } from "../../i18n";
import { isDesktopStartHidden, isMacosTauriDesktop, isWindowsTauriDesktop } from "../../services/desktopPlatform";
import { themeCanvasColor, useDarkMode, useThemePreference } from "../../services/displayPreferences";

export type DesktopTitlebarPlatform = "macos" | "windows" | null;

// The 26pt drag region covers the native 14pt lights and their 10pt top inset.
const DESKTOP_TITLEBAR_HEIGHT_PX = { macos: 26, windows: 32 } as const;

export interface DesktopTitlebarState {
  platform: DesktopTitlebarPlatform;
  visible: boolean;
  isFullscreen: boolean;
  isMaximized: boolean;
  onMinimize: () => void;
  onToggleMaximize: () => void;
  onClose: () => void;
}

export function useDesktopTitlebar(): DesktopTitlebarState {
  const platform: DesktopTitlebarPlatform = isMacosTauriDesktop()
    ? "macos"
    : isWindowsTauriDesktop()
      ? "windows"
      : null;

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);
  const refreshWindow = useRef<() => void>(() => {});
  const theme = useThemePreference();
  const dark = useDarkMode();
  const nativeThemeReady = useRef<Promise<void> | null>(null);
  const nativeBackgroundReady = useRef<Promise<void> | null>(null);

  const visible = platform !== null && !isFullscreen;

  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    root.style.setProperty(
      "--desktop-titlebar-inset",
      visible ? `${DESKTOP_TITLEBAR_HEIGHT_PX[platform]}px` : "0px",
    );
    return () => {
      root.style.setProperty("--desktop-titlebar-inset", "0px");
    };
  }, [platform, visible]);

  // Live resize can expose both native layers before the page paints the new area.
  useLayoutEffect(() => {
    if (!platform) return;
    let active = true;
    nativeBackgroundReady.current = (async () => {
      try {
        const { getCurrentWebview } = await import("@tauri-apps/api/webview");
        if (!active) return;
        const webview = getCurrentWebview();
        const canvas = themeCanvasColor(dark);
        await webview.window.setBackgroundColor(canvas);
        // Mica needs a transparent WebView2 surface behind the titlebar.
        if (active && !document.documentElement.hasAttribute("data-windows-titlebar-mica")) {
          await webview.setBackgroundColor(canvas);
        }
      } catch {
      }
    })();
    return () => { active = false; };
  }, [platform, dark]);

  // Mica stays transparent across tint changes. Clearing readiness between
  // requests would capture a solid titlebar in the theme crossfade.
  useLayoutEffect(() => {
    if (platform !== "windows") return;
    const root = document.documentElement;
    return () => root.removeAttribute("data-windows-theme-ready");
  }, [platform]);

  useLayoutEffect(() => {
    if (platform !== "windows") return;
    const root = document.documentElement;
    let active = true;
    nativeThemeReady.current = (async () => {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        if (!active) return;
        // Pass the preference, not the resolved color. null lets Windows keep
        // updating both Mica and WebView2's prefers-color-scheme on OS changes.
        await getCurrentWindow().setTheme(theme === "system" ? null : theme);
        if (active) root.setAttribute("data-windows-theme-ready", "");
      } catch {
        // Fall back to an opaque titlebar only if the latest tint request failed.
        if (active) root.removeAttribute("data-windows-theme-ready");
      }
    })();
    return () => { active = false; };
  }, [platform, theme]);

  useEffect(() => {
    if (platform !== "windows") return;
    if (isDesktopStartHidden()) return;
    let active = true;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    // Windows starts hidden and borderless. Reveal only after React has
    // committed the shell and titlebar inset, independently of backend readiness.
    // Do not wait for animation frames: hidden WebView2 windows can throttle them.
    const reveal = async (attempt = 0) => {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        await Promise.all([nativeThemeReady.current, nativeBackgroundReady.current]);
        if (active) await getCurrentWindow().show();
      } catch (error) {
        if (!active) return;
        if (attempt < 2) {
          retryTimer = setTimeout(() => { void reveal(attempt + 1); }, attempt === 0 ? 150 : 500);
        } else {
          // The native startup watchdog can still reveal a failed renderer.
          console.error("Failed to show the Pi^n window", error);
        }
      }
    };
    void reveal();
    return () => {
      active = false;
      clearTimeout(retryTimer);
    };
  }, [platform]);

  useEffect(() => {
    if (!platform) return;
    let active = true;
    let unlistenResize: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let busy = false, dirty = false;
    const followUps: ReturnType<typeof setTimeout>[] = [];
    const clearFollowUps = () => {
      for (const check of followUps) clearTimeout(check);
      followUps.length = 0;
    };

    // DOM and native resize often describe the same change. Allow one
    // outstanding read and one trailing refresh, even with slow native IPC.
    const scheduleRead = () => {
      if (!active || document.hidden) return;
      dirty = true;
      if (!busy && timer === undefined) timer = setTimeout(read, 50);
    };
    async function read() {
      timer = undefined;
      if (!active || document.hidden) return;
      busy = true;
      dirty = false;
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        if (!active) return;
        const current = getCurrentWindow();
        const [fullscreen, maximized] = await Promise.all([
          current.isFullscreen().catch(() => undefined),
          platform === "windows" ? current.isMaximized().catch(() => undefined) : undefined,
        ]);
        if (active && !dirty) {
          if (fullscreen !== undefined) setIsFullscreen(fullscreen);
          if (maximized !== undefined) setIsMaximized(maximized);
        }
      } catch {
        // Native window controls may not be available.
      } finally {
        busy = false;
        if (dirty) scheduleRead();
      }
    }

    const scheduleSync = () => {
      scheduleRead();
      if (platform !== "macos" || !active) return;
      // AppKit sometimes clears the fullscreen flag after the last resize.
      clearFollowUps();
      if (!document.hidden) {
        for (const delay of [150, 450, 950]) followUps.push(setTimeout(scheduleRead, delay));
      }
    };

    refreshWindow.current = scheduleRead;
    void read();
    window.addEventListener("resize", scheduleSync);
    window.addEventListener("focus", scheduleSync);
    document.addEventListener("fullscreenchange", scheduleSync);
    document.addEventListener("visibilitychange", scheduleSync);

    void (async () => {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const unlisten = await getCurrentWindow().onResized(scheduleSync);
        if (!active) unlisten();
        else unlistenResize = unlisten;
      } catch {
        // Native resize listener is optional; DOM resize/focus remain active.
      }
    })();

    return () => {
      active = false;
      refreshWindow.current = () => {};
      clearTimeout(timer);
      clearFollowUps();
      unlistenResize?.();
      window.removeEventListener("resize", scheduleSync);
      window.removeEventListener("focus", scheduleSync);
      document.removeEventListener("fullscreenchange", scheduleSync);
      document.removeEventListener("visibilitychange", scheduleSync);
    };
  }, [platform]);

  const onMinimize = useCallback(() => {
    if (platform !== "windows") return;
    void (async () => {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        await getCurrentWindow().minimize();
      } catch {
        // Ignore if window IPC is unavailable.
      }
    })();
  }, [platform]);

  const onToggleMaximize = useCallback(() => {
    if (platform !== "windows") return;
    void (async () => {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const current = getCurrentWindow();
        await current.toggleMaximize();
        refreshWindow.current();
      } catch {
        // Ignore if window IPC is unavailable.
      }
    })();
  }, [platform]);

  const onClose = useCallback(() => {
    if (platform !== "windows") return;
    void (async () => {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        await getCurrentWindow().close();
      } catch {
        // Ignore if window IPC is unavailable.
      }
    })();
  }, [platform]);

  return {
    platform,
    visible,
    isFullscreen,
    isMaximized,
    onMinimize,
    onToggleMaximize,
    onClose,
  };
}

/** Let a right-aligned pane use the bottom of the transparent drag strip.
 * Track the visible aperture, not the fixed-width canvas sliding inside it. */
export function reserveRightToolbar(pane: HTMLDivElement | null) {
  if (!pane || !isMacosTauriDesktop()) return;
  const root = pane.closest(".app-background-root");
  if (!root) return;

  const dragRegion = () => root.querySelector<HTMLElement>(".macos-titlebar-drag-region");
  const observer = new ResizeObserver(() => {
    const drag = dragRegion();
    if (!drag) return; // Fullscreen unmounts the titlebar.
    const { top, width } = pane.getBoundingClientRect();
    // At minimum pane width a window resize moves the divider without resizing the pane.
    const split = `calc(100% - ${width}px)`;
    drag.style.clipPath = width > 0 && top < drag.getBoundingClientRect().bottom
      ? `polygon(0 0, 100% 0, 100% ${top}px, ${split} ${top}px, ${split} 100%, 0 100%)`
      : "";
  });
  observer.observe(pane);
  return () => {
    observer.disconnect();
    dragRegion()?.style.removeProperty("clip-path");
  };
}

interface DesktopTitlebarProps {
  platform: Exclude<DesktopTitlebarPlatform, null>;
  isMaximized: boolean;
  onMinimize: () => void;
  onToggleMaximize: () => void;
  onClose: () => void;
}

export function DesktopTitlebar({
  platform,
  isMaximized,
  onMinimize,
  onToggleMaximize,
  onClose,
}: DesktopTitlebarProps) {
  return (
    <div
      className={`desktop-titlebar is-${platform}`}
      data-platform={platform}
    >
      <div
        className={`desktop-titlebar-drag-region${platform === "macos" ? " macos-titlebar-drag-region" : ""}`}
        data-tauri-drag-region
        aria-hidden="true"
      />
      {platform === "windows" && (
        <div className="desktop-window-controls" role="group">
          <button
            type="button"
            className="desktop-window-control"
            data-window-action="minimize"
            aria-label={t("最小化")}
            title={t("最小化")}
            onClick={onMinimize}
          >
            <svg viewBox="0 0 10 10" fill="none" aria-hidden="true">
              <path d="M1 5h8" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
            </svg>
          </button>
          <button
            type="button"
            className="desktop-window-control"
            data-window-action="toggle-maximize"
            aria-label={isMaximized ? t("还原") : t("最大化")}
            title={isMaximized ? t("还原") : t("最大化")}
            onClick={onToggleMaximize}
          >
            {isMaximized ? (
              <svg viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <path d="M3 1.5h5.5V7" stroke="currentColor" strokeWidth="1" />
                <rect x="1.5" y="3" width="5.5" height="5.5" stroke="currentColor" strokeWidth="1" />
              </svg>
            ) : (
              <svg viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <rect x="1.5" y="1.5" width="7" height="7" stroke="currentColor" strokeWidth="1" />
              </svg>
            )}
          </button>
          <button
            type="button"
            className="desktop-window-control is-close"
            data-window-action="close"
            aria-label={t("关闭窗口")}
            title={t("关闭窗口")}
            onClick={onClose}
          >
            <svg viewBox="0 0 10 10" fill="none" aria-hidden="true">
              <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      )}
    </div>
  );
}

export type TauriInvoke = <T = unknown>(cmd: string, args?: Record<string, unknown> | ArrayBuffer) => Promise<T>;

interface TauriRuntimeGlobal {
  isTauri?: boolean;
  __PI_N_WINDOWS_AUTOSTART__?: boolean;
  __PI_N_START_HIDDEN__?: boolean;
  __TAURI_INTERNALS__?: {
    invoke?: TauriInvoke;
  };
  __TAURI__?: {
    core?: {
      invoke?: TauriInvoke;
    };
  };
}

// The shell can attach after a module loads. Read flags and IPC receivers at use time.
function getTauriGlobal(
  target: unknown = typeof globalThis === "undefined" ? undefined : globalThis,
): TauriRuntimeGlobal | undefined {
  return target && typeof target === "object" ? target as TauriRuntimeGlobal : undefined;
}

function invokeReceiver(host?: TauriRuntimeGlobal) {
  const internals = host?.__TAURI_INTERNALS__;
  if (typeof internals?.invoke === "function") return internals;
  const core = host?.__TAURI__?.core;
  return typeof core?.invoke === "function" ? core : null;
}

/** Service-only access to Tauri v2 IPC; preserve the native method receiver. */
export function getTauriInvoke(): TauriInvoke | null {
  const receiver = invokeReceiver(getTauriGlobal());
  return receiver?.invoke?.bind(receiver) ?? null;
}

// The same Tauri raw IPC response can arrive via the custom protocol
// (ArrayBuffer) or postMessage (JSON bytes), including a Channel fetch.
// Validate before converting; Uint8Array silently truncates invalid values.
export function desktopBytes(payload: unknown, limit: number): ArrayBuffer | null {
  if (payload instanceof ArrayBuffer) return payload.byteLength <= limit ? payload : null;
  if (!Array.isArray(payload) || payload.length > limit) return null;
  const bytes = new Uint8Array(payload.length);
  for (let i = 0; i < bytes.length; i++) {
    const value = payload[i];
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    bytes[i] = value;
  }
  return bytes.buffer;
}

export function isTauriDesktop(target?: unknown): boolean {
  const host = getTauriGlobal(target);
  return host?.isTauri === true || invokeReceiver(host) !== null;
}

// Presentation only. Actual remote authorization is enforced by the relay
// and Rust, independently of which hostname the browser displays.
export function isRemoteWorkbench() {
  return typeof window !== "undefined" && !isTauriDesktop() &&
    window.location.protocol === "https:" && !["localhost", "127.0.0.1"].includes(window.location.hostname);
}

export function isWindowsAutostart(): boolean {
  return getTauriGlobal()?.__PI_N_WINDOWS_AUTOSTART__ === true;
}

export function isDesktopStartHidden(): boolean {
  return Boolean(getTauriGlobal()?.__PI_N_START_HIDDEN__);
}

export type DesktopPlatform = "macos" | "windows" | "linux" | "unknown";

interface PlatformHints {
  userAgentData?: { platform?: unknown };
  platform?: unknown;
  userAgent?: unknown;
}

function platformHint(target: unknown = typeof navigator === "undefined" ? undefined : navigator): string {
  if (!target || typeof target !== "object") return "";
  const candidate = target as PlatformHints & { navigator?: PlatformHints };
  const nav = candidate.navigator ?? candidate;
  const hint = nav.userAgentData?.platform;
  return (typeof hint === "string" && hint) ||
    (typeof nav.platform === "string" && nav.platform) ||
    (typeof nav.userAgent === "string" && nav.userAgent) || "";
}

export function detectDesktopPlatform(target?: unknown): DesktopPlatform {
  const platform = platformHint(target);
  if (/\bwin(?:32|64|dows)\b/i.test(platform)) return "windows";
  if (/mac/i.test(platform) && !/iphone|ipad|ipod/i.test(platform)) return "macos";
  if (/linux/i.test(platform) && !/android/i.test(platform)) return "linux";
  return "unknown";
}

/** Apple mobile keyboards use Command too, but must not enable macOS desktop features. */
export function usesAppleShortcuts(): boolean {
  return /mac|iphone|ipad|ipod/i.test(platformHint());
}

export function isMacosPlatform(): boolean {
  return detectDesktopPlatform() === "macos";
}

export function isMacosTauriDesktop(): boolean {
  return isTauriDesktop() && isMacosPlatform();
}

export function isWindowsPlatform(): boolean {
  return detectDesktopPlatform() === "windows";
}

export function isWindowsTauriDesktop(): boolean {
  return isTauriDesktop() && isWindowsPlatform();
}

export function getDesktopTitlebarInset(): number {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return 0;
  const raw = getComputedStyle(document.documentElement)
    .getPropertyValue("--desktop-titlebar-inset")
    .trim();
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

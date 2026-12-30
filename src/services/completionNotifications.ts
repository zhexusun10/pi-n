import type { Snapshot } from "../types";
import { getTauriInvoke, isTauriDesktop } from "./desktopPlatform";

const SEND_DESKTOP_NOTIFICATION_COMMAND = "send_desktop_notification";
const DESKTOP_NOTIFICATION_PERMISSION_STATUS_COMMAND = "desktop_notification_permission_status";
const REQUEST_DESKTOP_NOTIFICATION_PERMISSION_COMMAND = "request_desktop_notification_permission";
const OPEN_DESKTOP_NOTIFICATION_SETTINGS_COMMAND = "open_desktop_notification_settings";
const TAKE_PENDING_NOTIFICATION_CLICK_COMMAND = "take_pending_notification_click";
export const DESKTOP_NOTIFICATION_CLICKED_EVENT = "pi-n://notification-clicked";
const MAX_TITLE_CHARS = 80;
const MAX_PREVIEW_CHARS = 220;

export type NotificationPermissionState = NotificationPermission | "unsupported";

function normalizeNotificationPermission(raw: unknown): NotificationPermissionState {
  if (raw === "granted") return "granted";
  if (raw === "denied") return "denied";
  if (raw === "default" || raw === "prompt") return "default";
  return "unsupported";
}

/**
 * Converts Markdown-formatted assistant output into a clean, single-line
 * preview suitable for OS notification banners.
 */
export function formatNotificationBody(rawText: string, maxChars = MAX_PREVIEW_CHARS): string {
  if (!rawText || maxChars <= 0) return "";
  const stripped = rawText
    .replace(/\r\n?/g, "\n")
    // Remove fenced code block delimiters while keeping inner code text.
    .replace(/```[^\n]*\n?/g, " ")
    // Replace Markdown images/links with their readable labels.
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    // Strip heading markers, blockquote prefixes, and horizontal rules.
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*_]{3,}\s*$)/gm, "")
    // Strip inline code and emphasis markers.
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__|~~)(.*?)\1/g, "$2")
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, "$1$2")
    // Strip remaining ASCII control characters and collapse whitespace.
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!stripped) return "";
  const chars = Array.from(stripped);
  if (chars.length <= maxChars) return stripped;
  const truncated = chars.slice(0, Math.max(0, maxChars - 1)).join("").trimEnd();
  return `${truncated}…`;
}

/** Keep the reply in reading order across the banner's two lines. */
export function formatCompletionNotification(reply: string, status: string) {
  const preview = formatNotificationBody(reply);
  if (!preview) return { title: "Pi^n", body: status };

  const first = typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(preview).containing(0)?.segment.trimEnd()
    : undefined;
  const chars = Array.from(first || preview);
  let title = chars.slice(0, MAX_TITLE_CHARS).join("");
  if (chars.length > MAX_TITLE_CHARS && chars[MAX_TITLE_CHARS] !== " ") {
    const space = title.lastIndexOf(" ");
    if (space > 0) title = title.slice(0, space);
  }
  return { title: title.trimEnd(), body: preview.slice(title.length).trimStart() || status };
}

export type FinalOutputChunk = string | { content: string; leadingFragment?: boolean };

export interface FinalOutputFetcher {
  getExecutionOutput: (runId: string, executionId: string, signal?: AbortSignal) => Promise<FinalOutputChunk>;
  getPlanningOutput: (planningId: string, signal?: AbortSignal) => Promise<FinalOutputChunk>;
}

function normalizeOutputChunk(chunk: FinalOutputChunk): { content: string; leadingFragment: boolean } {
  if (typeof chunk === "string") return { content: chunk, leadingFragment: false };
  return { content: chunk.content ?? "", leadingFragment: Boolean(chunk.leadingFragment) };
}

export async function resolveFinalAgentOutput(
  runId: string,
  snapshot: Snapshot | null,
  fetcher: FinalOutputFetcher,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted || snapshot?.runId !== runId || !snapshot.turnOutcome?.notification?.source) return "";
  // Permission checks and click listeners don't need a transcript parser. If the
  // chunk is unavailable, the caller can still send the default completion text.
  const parser = await import("./notificationTranscript").catch(() => null);
  if (!parser || signal?.aborted) return "";
  const [source] = parser.selectFinalOutputSources(snapshot);
  if (!source) return "";
  let chunk: FinalOutputChunk;
  try {
    chunk = source.kind === "execution"
      ? await fetcher.getExecutionOutput(runId, source.execution.id, signal)
      : await fetcher.getPlanningOutput(source.planningId, signal);
  } catch {
    chunk = "";
  }
  if (signal?.aborted) return "";
  // Inline output belongs to this exact execution, never a different attempt.
  const tail = normalizeOutputChunk(chunk);
  const inline = source.kind === "execution" ? source.execution.output : "";
  return parser.extractLastAssistantTextFromTranscript(
    tail.content || inline, !!tail.content && tail.leadingFragment, source,
  );
}

export function isWindowUnfocused(
  doc: Pick<Document, "hidden" | "visibilityState" | "hasFocus"> | null =
    typeof document !== "undefined" ? document : null,
): boolean {
  if (!doc) return false;
  if (doc.hidden || doc.visibilityState !== "visible") return true;
  if (typeof doc.hasFocus === "function") return !doc.hasFocus();
  return false;
}

type ForegroundReason = "otherConversation" | "otherWorkspace";

export function canSendBrowserNotification(reason?: ForegroundReason): boolean {
  return (reason === "otherConversation" || isWindowUnfocused()) &&
    typeof Notification !== "undefined" && Notification.permission === "granted";
}

export async function getNotificationPermissionStatus(): Promise<NotificationPermissionState> {
  if (isTauriDesktop()) {
    const invoke = getTauriInvoke();
    if (!invoke) return "unsupported";
    try {
      const status = await invoke<string>(DESKTOP_NOTIFICATION_PERMISSION_STATUS_COMMAND);
      return normalizeNotificationPermission(status);
    } catch {
      return "unsupported";
    }
  }
  if (typeof Notification === "undefined") return "unsupported";
  return Notification.permission;
}

// Browsers require a user gesture. Native delivery handles authorization itself.
export function prepareBrowserNotifications(): void {
  if (!isTauriDesktop()) void requestBrowserNotificationPermission();
}

export async function requestBrowserNotificationPermission(): Promise<NotificationPermissionState> {
  if (isTauriDesktop()) {
    const invoke = getTauriInvoke();
    if (!invoke) return "unsupported";
    try {
      const status = await invoke<string>(REQUEST_DESKTOP_NOTIFICATION_PERMISSION_COMMAND);
      return normalizeNotificationPermission(status);
    } catch {
      return "unsupported";
    }
  }
  if (typeof Notification === "undefined") return "unsupported";
  if (Notification.permission !== "default") return Notification.permission;
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

export async function openDesktopNotificationSettings(): Promise<boolean> {
  if (!isTauriDesktop()) return false;
  const invoke = getTauriInvoke();
  if (!invoke) return false;
  try {
    await invoke(OPEN_DESKTOP_NOTIFICATION_SETTINGS_COMMAND);
    return true;
  } catch (error) {
    console.warn("Failed to open desktop notification settings:", error);
    return false;
  }
}

export interface CompletionNotificationPayload {
  reply: string;
  status: string;
  runId?: string;
  sound?: boolean;
  foregroundReason?: ForegroundReason;
  onClick?: (runId?: string) => void;
}

export interface DesktopNotificationClickPayload {
  runId: string;
  seq: number;
}

/**
 * Subscribes to native desktop notification click events so clicking a banner
 * brings the user straight to the conversation that posted it. Also drains any
 * buffered click recorded before the listener mounted, deduplicated by `seq`.
 */
export function subscribeDesktopNotificationClicks(
  onOpenRun: (runId: string) => void,
  options?: {
    listenFn?: (
      event: string,
      handler: (event: { payload: DesktopNotificationClickPayload }) => void,
    ) => Promise<() => void>;
  },
): () => void {
  if (!isTauriDesktop()) return () => {};
  let active = true;
  let lastHandledSeq = 0;
  let unlisten: (() => void) | null = null;

  const deliver = (payload?: Partial<DesktopNotificationClickPayload> | null) => {
    if (!active || !payload) return;
    const runId = typeof payload.runId === "string" ? payload.runId.trim() : "";
    if (!runId) return;
    const seq = typeof payload.seq === "number" && Number.isFinite(payload.seq) ? payload.seq : 0;
    if (seq > 0) {
      if (seq <= lastHandledSeq) return;
      lastHandledSeq = seq;
    }
    onOpenRun(runId);
  };

  void (async () => {
    try {
      const listen =
        options?.listenFn
        ?? (await import("@tauri-apps/api/event")).listen<DesktopNotificationClickPayload>;
      const stop = await listen(DESKTOP_NOTIFICATION_CLICKED_EVENT, (event) => {
        deliver(event?.payload);
      });
      if (!active) {
        stop();
        return;
      }
      unlisten = stop;
    } catch (error) {
      console.warn("Failed to subscribe to desktop notification clicks:", error);
    }

    if (!active) return;
    const invoke = getTauriInvoke();
    if (!invoke) return;
    try {
      const pending = await invoke<DesktopNotificationClickPayload | null>(
        TAKE_PENDING_NOTIFICATION_CLICK_COMMAND,
      );
      deliver(pending);
    } catch {
      // Ignore if the host shell does not expose pending click recovery.
    }
  })();

  return () => {
    active = false;
    unlisten?.();
    unlisten = null;
  };
}

/**
 * Notify when the app is unfocused or the completed conversation isn't open,
 * including while the user is on the landing page.
 *
 * - Tauri desktop: Rust checks native window focus/visibility and posts the
 *   notification (carrying `runId` for click navigation and honoring `sound`).
 * - Browser mode: checks `document.hidden` / `document.hasFocus()` and uses
 *   the Web Notifications API when permission is granted.
 */
export async function sendCompletionNotification(
  payload: CompletionNotificationPayload,
): Promise<boolean> {
  const { title, body } = formatCompletionNotification(payload.reply, payload.status);
  if (!body) return false;
  const runId = typeof payload.runId === "string" && payload.runId.trim() ? payload.runId.trim() : undefined;
  const sound = payload.sound !== false;

  if (isTauriDesktop()) {
    const invoke = getTauriInvoke();
    if (!invoke) return false;
    try {
      const args: Record<string, unknown> = { title, body, sound, foregroundReason: payload.foregroundReason };
      if (runId) args.runId = runId;
      const sent = await invoke<boolean>(SEND_DESKTOP_NOTIFICATION_COMMAND, args);
      return Boolean(sent);
    } catch (error) {
      console.warn("Failed to send desktop completion notification:", error);
      return false;
    }
  }

  if (!canSendBrowserNotification(payload.foregroundReason)) return false;
  try {
    const notification = new Notification(title, { body, silent: !sound });
    notification.onclick = () => {
      try {
        window.focus();
      } catch {
        // Ignore browser focus restrictions.
      }
      try {
        payload.onClick?.(runId);
      } catch {
        // Ignore navigation errors from stale notification clicks.
      }
      notification.close();
    };
    return true;
  } catch {
    return false;
  }
}

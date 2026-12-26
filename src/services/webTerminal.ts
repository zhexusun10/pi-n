import { jsonRequest } from "./apiClient";
import { BROWSER_API_MEDIA_TYPE } from "./apiContract.generated";
import { fetchApi, getCachedApiUrl } from "./apiBase";
import type { TerminalExitEvent, TerminalOutputEvent, TerminalSessionInfo } from "./desktopTerminal";

type Handlers = {
  onOutput: (event: TerminalOutputEvent) => void;
  onExit: (event: TerminalExitEvent) => void;
};
interface OutputPage {
  sessionId: string;
  chunks: string[];
  cursor: number;
  truncated: boolean;
  exited: boolean;
  exitCode: number | null;
  missing?: boolean;
}

// One private POST SSE stream per page, not one connection per terminal.
const cursors = new Map<string, number>();
const subscribers = new Set<Handlers>();
let stream: AbortController | undefined;
let reconnect: ReturnType<typeof setTimeout> | undefined;

function restartStream(delay = 0) {
  clearTimeout(reconnect);
  stream?.abort();
  stream = undefined;
  if (!subscribers.size || !cursors.size) return;
  // Batch membership changes and let create's caller register its view first.
  reconnect = setTimeout(() => {
    stream = new AbortController();
    void readStream(stream);
  }, delay);
}

function output(sessionId: string, data: string) {
  for (const handler of subscribers) handler.onOutput({ sessionId, data });
}

function receive(page: OutputPage) {
  const { sessionId, cursor, chunks } = page;
  const previous = cursors.get(sessionId);
  if (previous === undefined) return;
  if (page.missing) {
    output(sessionId, btoa("\r\n[Terminal session is no longer available]\r\n"));
  } else {
    if (!Array.isArray(chunks) || !chunks.every(chunk => typeof chunk === "string") ||
        !Number.isSafeInteger(cursor) || cursor < previous + chunks.length ||
        (!page.truncated && cursor !== previous + chunks.length)) {
      throw new Error("Invalid terminal output page");
    }
    if (page.truncated) output(sessionId, btoa("\r\n[Earlier terminal output was truncated]\r\n"));
    for (const chunk of chunks) output(sessionId, chunk);
    cursors.set(sessionId, cursor);
    if (!page.exited) return;
  }
  cursors.delete(sessionId);
  for (const handler of subscribers) handler.onExit({ sessionId, exitCode: page.exitCode ?? null });
  if (!page.missing) void jsonRequest("terminal_kill", { sessionId }).catch(() => {});
}

async function readStream(controller: AbortController) {
  const { signal } = controller;
  // The server sends a comment every 10s when idle. Recover half-open sockets
  // as well as clean EOF; only fully delivered frames advance the cursors.
  let lastActivity = performance.now();
  const watchdog = setInterval(() => {
    if (performance.now() - lastActivity >= 30_000) controller.abort();
  }, 10_000);
  try {
    const sessions = Array.from(cursors, ([sessionId, cursor]) => ({ sessionId, cursor }));
    const response = await fetchApi("/api/terminal_stream", {
      method: "POST", headers: { "Content-Type": BROWSER_API_MEDIA_TYPE },
      body: JSON.stringify({ sessions }), signal,
    });
    if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return;
    const reader = response.body.getReader();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener("abort", cancel, { once: true });
    const decoder = new TextDecoder();
    let pending = "";
    try {
      while (!signal.aborted && cursors.size) {
        const { done, value } = await reader.read();
        if (done || signal.aborted) break;
        lastActivity = performance.now();
        // The terminal endpoint emits one JSON data line per SSE frame.
        const frames = (pending + decoder.decode(value, { stream: true })).split(/\r?\n\r?\n/);
        pending = frames.pop()!;
        for (const frame of frames) {
          if (signal.aborted) break;
          if (frame.startsWith("data:")) receive(JSON.parse(frame.slice(5)));
        }
      }
    } finally {
      signal.removeEventListener("abort", cancel);
      cancel();
      reader.releaseLock();
    }
  } catch {
    // Transport errors and incomplete responses resume from the last cursor.
  } finally {
    clearInterval(watchdog);
    if (stream === controller) restartStream(1000);
  }
}

function closeOnPageHide() {
  // A navigation cannot wait for promises. Use the existing JSON POST boundary
  // and an idempotent close; the backend also expires abandoned sessions.
  const url = getCachedApiUrl("/api/terminal_kill");
  for (const sessionId of cursors.keys()) {
    if (url && typeof navigator.sendBeacon === "function") {
      navigator.sendBeacon(url, new Blob([JSON.stringify({ sessionId })], { type: BROWSER_API_MEDIA_TYPE }));
    }
  }
}

export function subscribeWebTerminalEvents(handlers: Handlers): () => void {
  if (subscribers.size === 0 && typeof window !== "undefined") window.addEventListener("pagehide", closeOnPageHide);
  subscribers.add(handlers);
  if (subscribers.size === 1) restartStream();
  return () => {
    subscribers.delete(handlers);
    if (!subscribers.size) {
      if (typeof window !== "undefined") window.removeEventListener("pagehide", closeOnPageHide);
      restartStream();
    }
  };
}

export async function createWebTerminal(workspacePath: string, cols?: number, rows?: number): Promise<TerminalSessionInfo> {
  const info = await jsonRequest<TerminalSessionInfo>("terminal_create", { workspacePath, cols, rows });
  if (!info?.sessionId || typeof info.sessionId !== "string") throw new Error("Invalid terminal session");
  cursors.set(info.sessionId, 0);
  restartStream();
  return info;
}

export async function killWebTerminal(sessionId: string): Promise<void> {
  if (cursors.delete(sessionId)) restartStream();
  await jsonRequest("terminal_kill", { sessionId });
}

export async function writeWebTerminal(sessionId: string, data: string): Promise<void> {
  await jsonRequest("terminal_write", { sessionId, data });
}

export async function resizeWebTerminal(sessionId: string, cols: number, rows: number): Promise<void> {
  await jsonRequest("terminal_resize", { sessionId, cols, rows });
}

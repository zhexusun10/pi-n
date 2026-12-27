import { readPrivateStream } from "./privateStream";
import { apiOperation, jsonRequest } from "./apiClient";
import type { ApiResult } from "./apiTypes";
import { acceptTerminalSession, type TerminalExitEvent, type TerminalOutputEvent, type TerminalSessionInfo } from "./terminalSession";

type Handlers = {
  onOutput: (event: TerminalOutputEvent) => void;
  onExit: (event: TerminalExitEvent) => void;
};
type OutputPage = ApiResult<"terminal_stream">;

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
  if (!cursors.size) restartStream();
  for (const handler of subscribers) handler.onExit({ sessionId, exitCode: page.exitCode ?? null });
  if (!page.missing) void jsonRequest("terminal_kill", { sessionId }).catch(() => {});
}

async function readStream(controller: AbortController) {
  const sessions = Array.from(cursors, ([sessionId, cursor]) => ({ sessionId, cursor }));
  await readPrivateStream(controller, signal => apiOperation("terminal_stream", { sessions }).send(signal), receive);
  if (stream === controller) restartStream(1000);
}

function closeOnPageHide() {
  // sendBeacon cannot carry the operation headers. Keep the token-bound
  // POST alive through navigation; the server expires abandoned sessions.
  for (const sessionId of cursors.keys()) {
    void jsonRequest("terminal_kill", { sessionId }, { keepalive: true }).catch(() => {});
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
  const info = await jsonRequest("terminal_create", { workspacePath, cols, rows });
  await acceptTerminalSession(info, killWebTerminal);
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

import { desktopBytes, getTauriInvoke, isMacosTauriDesktop, isTauriDesktop, isWindowsTauriDesktop } from "./desktopPlatform";
import { createWebTerminal, killWebTerminal, resizeWebTerminal, subscribeWebTerminalEvents, writeWebTerminal } from "./webTerminal";
import { acceptTerminalSession, type TerminalExitEvent, type TerminalSessionInfo } from "./terminalSession";

interface Handlers {
  onOutput: (event: { sessionId: string; data: Uint8Array }) => void | Promise<void>;
  onExit: (event: TerminalExitEvent) => void;
}
type Frame = ArrayBuffer | number[] | TerminalExitEvent;
const handlers = new Set<Handlers>();
const active = new Map<string, object>();

/** Built-in PTY terminal is supported in the Windows and macOS Tauri desktop clients. */
export function isDesktopTerminalSupported(): boolean {
  return isMacosTauriDesktop() || isWindowsTauriDesktop();
}

export function isWorkspaceTerminalSupported(): boolean {
  return typeof window !== "undefined" && (!isTauriDesktop() || isDesktopTerminalSupported());
}

export function decodeBase64ToBytes(encoded: string): Uint8Array {
  if (!encoded) return new Uint8Array(0);
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function createDesktopTerminal(
  workspacePath: string,
  cols?: number,
  rows?: number,
): Promise<TerminalSessionInfo> {
  if (!isTauriDesktop()) return createWebTerminal(workspacePath, cols, rows);
  const invoke = getTauriInvoke();
  if (!invoke) {
    throw new Error("Desktop terminal IPC is unavailable");
  }
  const { Channel } = await import("@tauri-apps/api/core");
  const owner = {};
  let sessionId: string | undefined;
  let consumed = 0;
  let tail = Promise.resolve();
  const early: Frame[] = [];
  // Tauri delivers channel messages in order. Serialize consumption as
  // well: ACK after xterm parses a batch, and only then deliver exit.
  function enqueue(frame: Frame) {
    const id = sessionId;
    if (!id) { early.push(frame); return; }
    tail = tail.then(async () => {
      if (active.get(id) !== owner) return;
      if (frame instanceof ArrayBuffer || Array.isArray(frame)) {
        const bytes = desktopBytes(frame, 64 * 1024);
        if (!bytes) throw new Error("Invalid terminal bytes");
        const data = new Uint8Array(bytes);
        await Promise.all([...handlers].map(h => h.onOutput({ sessionId: id, data })));
        // Half of the native eight-batch window, cumulative and idempotent.
        if (++consumed % 4 === 0 && active.get(id) === owner) {
          await invoke!("terminal_ack", { sessionId: id, through: consumed });
        }
      } else {
        if (frame.sessionId !== id) throw new Error("Foreign terminal exit");
        active.delete(id);
        for (const h of handlers) h.onExit(frame);
      }
    }).catch(error => {
      if (active.get(id) !== owner) return;
      console.error("Terminal channel failed", error);
      void killDesktopTerminal(id).catch(() => {});
      for (const h of handlers) h.onExit({ sessionId: id, exitCode: null });
    });
  }
  const output = new Channel<Frame>(enqueue);
  const raw = await invoke<TerminalSessionInfo>("terminal_create", { workspacePath, cols, rows, output });
  const session = await acceptTerminalSession(raw, id => invoke<void>("terminal_kill", { sessionId: id }));
  sessionId = session.sessionId;
  active.set(sessionId, owner);
  for (const frame of early) enqueue(frame);
  early.length = 0;
  return session;
}

const inputQueues = new Map<string, Promise<void>>();
export async function writeDesktopTerminal(sessionId: string, data: string): Promise<void> {
  if (!sessionId || !data) return;
  // Preserve key/paste order across async IPC and HTTP calls, and split on
  // Unicode code points so a large paste cannot break UTF-8 surrogate pairs.
  const task = (inputQueues.get(sessionId) ?? Promise.resolve()).catch(() => {}).then(async () => {
    // Slice the original string: expanding the entire paste into a character
    // array retains many times its size until the last asynchronous write.
    for (let offset = 0; offset < data.length;) {
      let end = Math.min(offset + 8192, data.length);
      if (end < data.length && data.charCodeAt(end - 1) >= 0xd800 && data.charCodeAt(end - 1) <= 0xdbff &&
          data.charCodeAt(end) >= 0xdc00 && data.charCodeAt(end) <= 0xdfff) end--;
      const chunk = data.slice(offset, end);
      offset = end;
      if (!isTauriDesktop()) await writeWebTerminal(sessionId, chunk);
      else {
        const invoke = getTauriInvoke();
        if (!invoke) throw new Error("Desktop terminal IPC is unavailable");
        await invoke("terminal_write", { sessionId, data: chunk });
      }
    }
  });
  inputQueues.set(sessionId, task);
  try { await task; }
  finally { if (inputQueues.get(sessionId) === task) inputQueues.delete(sessionId); }
}

type Resize = { cols: number; rows: number; task: Promise<void>; started: boolean };
const resizeQueues = new Map<string, Resize>();
export function resizeDesktopTerminal(sessionId: string, cols: number, rows: number): Promise<void> {
  if (!sessionId) return Promise.resolve();
  const previous = resizeQueues.get(sessionId);
  // Never replace an in-flight call. All waiting callers share the final
  // grid instead of replaying a drag's obsolete intermediate sizes.
  if (previous && !previous.started) {
    previous.cols = cols;
    previous.rows = rows;
    return previous.task;
  }
  const next: Resize = { cols, rows, task: Promise.resolve(), started: !previous };
  const apply = async () => {
    next.started = true;
    const { cols, rows } = next;
    if (!isTauriDesktop()) return resizeWebTerminal(sessionId, cols, rows);
    await getTauriInvoke()?.("terminal_resize", { sessionId, cols, rows });
  };
  resizeQueues.set(sessionId, next);
  next.task = (previous ? previous.task.then(apply, apply) : Promise.resolve().then(apply)).finally(() => {
    if (resizeQueues.get(sessionId) === next) resizeQueues.delete(sessionId);
  });
  return next.task;
}

export async function killDesktopTerminal(sessionId: string): Promise<void> {
  if (!isTauriDesktop()) return killWebTerminal(sessionId);
  active.delete(sessionId);
  const invoke = getTauriInvoke();
  if (!invoke || !sessionId) return;
  await invoke("terminal_kill", { sessionId });
}

export async function subscribeDesktopTerminalEvents(listener: Handlers): Promise<() => void> {
  if (!isTauriDesktop()) return subscribeWebTerminalEvents({
    onOutput: ({ sessionId, data }) => {
      // HTTP cursors acknowledge frame receipt, independently of rendering.
      // Do not let a late renderer rejection become unhandled.
      const rendered = listener.onOutput({ sessionId, data: decodeBase64ToBytes(data) });
      if (rendered) void rendered.catch(error => console.error("Terminal output failed", error));
    },
    onExit: listener.onExit,
  });
  handlers.add(listener);
  return () => { handlers.delete(listener); };
}

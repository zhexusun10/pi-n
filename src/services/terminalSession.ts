/** Shared terminal_create contract for HTTP and desktop IPC. */
export interface TerminalSessionInfo {
  sessionId: string;
  shell: string;
  cwd: string;
  ptyBackend: "conpty" | "unix";
}

export interface TerminalOutputEvent {
  sessionId: string;
  data: string;
}

export interface TerminalExitEvent {
  sessionId: string;
  exitCode: number | null;
}

export async function acceptTerminalSession(
  session: TerminalSessionInfo,
  release: (id: string) => Promise<void>,
): Promise<TerminalSessionInfo> {
  if (!session || typeof session.sessionId !== "string" || !session.sessionId) {
    throw new Error("Invalid terminal session");
  }
  if (typeof session.shell !== "string" || !session.shell ||
      typeof session.cwd !== "string" || !session.cwd ||
      (session.ptyBackend !== "conpty" && session.ptyBackend !== "unix")) {
    // Creation started a process. Do not strand it when admission fails.
    await release(session.sessionId).catch(() => {});
    throw new Error("Unsupported terminal session format");
  }
  return session;
}

import type { Execution } from "../../src/types.ts";

// Complete wire rows for tests that only vary a few fields. Keep log size
// independent when the fixture represents a paged (metadata-only) execution.
export function executionFixture(overrides: Partial<Execution> = {}): Execution {
  const { output = "", outputBytes = output ? new TextEncoder().encode(output).length : 0, ...fields } = overrides;
  return {
    id: "exec-1", node: "task", revision: 1, attempt: 1, sessionId: "session-1",
    worktree: "", before: "", after: null, workspaceLineage: [], input: null, result: null,
    status: "completed", startedAt: 1, completedAt: 2, pid: null, metrics: null,
    ...(fields.status === "running" && fields.completedAt == null && { composer: "steer" as const }),
    output, outputBytes, ...fields,
  };
}

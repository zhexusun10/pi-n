// The only policy boundary for executed tools. Capture immutable native
// facts *before* extensions can mutate details or replace structuredContent.
import { toolTruncation, withToolTruncation } from './contracts/tool-truncation.ts';
import type { EXECUTION } from './contracts/execution.generated.ts';
import type { AgentToolResult } from './pi-compat.ts';

// Pi permits extensions to replace built-ins by name. Keep ownership on the
// executor itself so registration order and copied declarations don't grant
// another extension the workspace adapter's job or process semantics.
const workspaceExecutors = new WeakSet<object>();

export function markWorkspaceTool<T extends { execute: object }>(tool: T): T {
  workspaceExecutors.add(tool.execute);
  return tool;
}

export function isWorkspaceTool(tool: { execute: object } | undefined) {
  return !!tool && workspaceExecutors.has(tool.execute);
}

type Result = AgentToolResult<unknown>;
export interface ExecutionFacts {
  readonly status: typeof EXECUTION.tool.execution[number];
  readonly exitCode: number | null;
  readonly truncated?: boolean;
  readonly cancelled?: true;
  readonly recoverable?: true;
  readonly replacement?: true;
}
export interface ToolDecision {
  readonly execution: ExecutionFacts;
  readonly processing: typeof EXECUTION.tool.processing[number];
  readonly verdict: typeof EXECUTION.tool.verdict[number];
}

// Pi throws a single trailing deadline status, not a structured error.
// Only examine a native rejection, never stdout or a delivery notice.
export function bashTimeoutStatus(message: string) {
  return /(?:^|\n)((?:Default timeout: )?Command timed out after [^\n]+)$/.exec(message)?.[1];
}

export function bashFailure(message: string) {
  return bashTimeoutStatus(message) ? 'timed_out' : 'failed';
}

export function executionFacts(name: string, result: Result, isError: boolean,
  source?: { forwarded: boolean; aborted: boolean; replacement?: boolean }): ExecutionFacts {
  const limit = toolTruncation(result.details);
  if (source?.replacement || name !== 'bash') {
    // A returned business error belongs to the tool and its result handlers.
    // Pi's synthetic rejection has isError on the outcome, not on the result.
    // A relay returning a settled child is not reporting a fresh error.
    const reported = isError && result.isError === true && !source?.forwarded && !source?.aborted;
    // A script failure or rejected mutation is an execution fact, including
    // Planner graph edits rejected before compilation.
    const recoverable = reported && (source?.replacement || !['codemode', 'write', 'edit', 'edit_graph'].includes(name));
    return { status: isError ? 'failed' : 'completed', exitCode: null,
      ...(typeof limit === 'boolean' ? { truncated: limit } : {}),
      ...(source?.replacement ? { replacement: true as const } : {}), ...(recoverable ? { recoverable } : {}) };
  }
  const details = result.details as { exitCode?: unknown; bashStatus?: unknown } | undefined;
  const native = result.structuredContent as { exit_code?: unknown; truncated?: unknown } | undefined;
  const code = native?.exit_code ?? details?.exitCode;
  const exitCode = typeof code === 'number' && Number.isSafeInteger(code) ? code : null;
  // Pi wraps a thrown executor error in a text block with isError on the
  // outcome only. A returned Bash result (including exit 7) isn't a throw.
  const rejection = isError && result.isError === undefined && !native && result.content?.length === 1
    ? result.content[0] : undefined;
  const timeout = details?.bashStatus === 'timed_out' ||
    (rejection?.type === 'text' && bashFailure(rejection.text) === 'timed_out');
  const failed = isError || details?.bashStatus === 'failed' || (exitCode !== null && exitCode !== 0);
  // Pi wraps a foreground abort like any other thrown error. Require both
  // the caller's cancellation and the native rejection, never command output.
  const cancelled = source?.aborted && exitCode === null && !timeout && rejection?.type === 'text' &&
    /(?:^|\n\n)(?:Command|Operation) aborted$/.test(rejection.text);
  const truncated = limit ?? native?.truncated;
  return { status: timeout ? 'timed_out' : failed ? 'failed' : 'completed', exitCode,
    ...(cancelled && { cancelled: true }), ...(typeof truncated === 'boolean' ? { truncated } : {}) };
}

// Honor Pi's explicit recovery of a reported error, never a failed execution
// or review. Only this verdict goes to tool_execution_end and toolResult.
export function decide(execution: ExecutionFacts, filtered: { result: Result; failed: boolean }) {
  const { result, failed } = filtered;
  const nativeFailed = execution.status !== 'completed';
  const rejected = result.isError ?? nativeFailed;
  const decision: ToolDecision = {
    execution,
    processing: failed ? 'failed' : rejected === nativeFailed ? 'unchanged' : rejected ? 'rejected' : 'cleared',
    verdict: failed || rejected || (nativeFailed && !execution.recoverable) ? 'failed' : 'completed',
  };
  return decision;
}

// These fields control transcript verdicts. Only the host may set them,
// including when an extension replaces the built-in executor by name.
export function isHostToolStatus(name: string, key: string) {
  return (name === 'bash' && key === 'bashStatus') ||
    ((name === 'bash' || name === 'codemode') && key === 'backgroundStatus');
}

export function resolveResult(name: string, execution: ExecutionFacts, filtered: { result: Result; failed: boolean }) {
  const decision = decide(execution, filtered);
  const result = { ...filtered.result, isError: decision.verdict === 'failed' };
  result.details = withToolTruncation(result.details, filtered.failed ? undefined : execution.truncated);
  if (name === 'bash' || name === 'codemode') {
    // Only a real receipt (which bypasses review) may claim a Pi-n job.
    // A replacement may have its own job ID and arbitrary JSON details.
    const details = result.details as Record<string, unknown> | undefined;
    if (execution.replacement) {
      if (details && typeof details === 'object' && !Array.isArray(details)) {
        result.details = Object.fromEntries(Object.entries(details).filter(([key]) => !isHostToolStatus(name, key)));
      }
      return { result, decision };
    }
    if (name === 'bash' || details?.backgroundStatus !== undefined || details?.jobId !== undefined) {
      const safe = { ...details };
      delete safe.backgroundStatus;
      delete safe.jobId;
      if (name === 'bash') {
        // Keep the failed verdict for the agent: cancellation is not success.
        safe.bashStatus = execution.cancelled && !filtered.failed ? 'cancelled' : execution.status;
        safe.exitCode = execution.exitCode;
        // Pi discards structuredContent when an extension replaces only
        // text. Never restore it, but keep a retained Bash payload truthful.
        const structured = result.structuredContent;
        if (structured && typeof structured === 'object' && 'exit_code' in structured) {
          result.structuredContent = { ...structured, exit_code: execution.exitCode };
        }
      }
      result.details = safe;
    }
  }
  return { result, decision };
}

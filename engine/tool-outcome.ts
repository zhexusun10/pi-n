// The only policy boundary for executed tools. Capture immutable native
// facts *before* extensions can mutate details or replace structuredContent.
import type { AgentToolResult } from './pi-compat.ts';

type Result = AgentToolResult<unknown>;
export interface ExecutionFacts {
  readonly status: 'completed' | 'failed' | 'timed_out';
  readonly exitCode: number | null;
  readonly truncated?: boolean;
  readonly recoverable?: true;
}
export interface ToolDecision {
  readonly execution: ExecutionFacts;
  readonly processing: 'unchanged' | 'cleared' | 'rejected' | 'failed';
  readonly verdict: 'completed' | 'failed';
}

export function bashFailure(message: string) {
  // Pinned Pi throws on timeout rather than returning a structured error.
  // Only examine the native rejection, never stdout or a delivery notice.
  return /(?:^|\n)(?:Default timeout: )?Command timed out after [^\n]+$/.test(message) ? 'timed_out' : 'failed';
}

export function executionFacts(name: string, result: Result, isError: boolean,
  source?: { forwarded: boolean; aborted: boolean }): ExecutionFacts {
  if (name !== 'bash') {
    // A returned business error belongs to the tool and its result handlers.
    // Pi's synthetic rejection has isError on the outcome, not on the result.
    // A relay returning a settled child is not reporting a fresh error.
    const reported = isError && result.isError === true && !source?.forwarded && !source?.aborted;
    // A script failure or rejected mutation is an execution fact, including
    // Planner graph edits rejected before compilation.
    const recoverable = reported && !['codemode', 'write', 'edit', 'edit_graph'].includes(name);
    return { status: isError ? 'failed' : 'completed', exitCode: null, ...(recoverable ? { recoverable } : {}) };
  }
  const details = result.details as { exitCode?: unknown; bashStatus?: unknown; truncation?: { truncated?: unknown } } | undefined;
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
  const truncated = details?.truncation?.truncated ?? native?.truncated;
  return { status: timeout ? 'timed_out' : failed ? 'failed' : 'completed', exitCode,
    ...(typeof truncated === 'boolean' ? { truncated } : {}) };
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

export function resolveResult(name: string, execution: ExecutionFacts, filtered: { result: Result; failed: boolean }) {
  const decision = decide(execution, filtered);
  const result = { ...filtered.result, isError: decision.verdict === 'failed' };
  if (name === 'bash' || name === 'codemode') {
    // These fields belong to execution and handoff, not to extensions.
    // Only a real receipt (which bypasses review) may claim a job.
    const details = result.details as Record<string, unknown> | undefined;
    if (name === 'bash' || details?.backgroundStatus !== undefined || details?.jobId !== undefined) {
      const safe = { ...details };
      delete safe.backgroundStatus;
      delete safe.jobId;
      if (name === 'bash') {
        safe.bashStatus = execution.status;
        safe.exitCode = execution.exitCode;
        if (execution.truncated !== undefined) {
          safe.truncation = { ...(safe.truncation as object), truncated: execution.truncated };
        }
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

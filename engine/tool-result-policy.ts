import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import type { AgentSession, AgentToolResult } from './pi-compat.ts';
import type { CallBinding } from './tool-call-identity.ts';
import type { JobNotice } from './job-events.ts';
import { executionFacts, resolveResult, type ExecutionFacts } from './tool-outcome.ts';

type Agent = AgentSession['agent'];
type Runner = AgentSession['extensionRunner'];
type Prepared = Parameters<NonNullable<Agent['beforeToolCall']>>[0];
type Result = AgentToolResult<unknown>;
type After = NonNullable<Agent['afterToolCall']>;
type ResultContext = Parameters<After>[0];
export type Finalize = (result: Result, signal: AbortSignal, execution: ExecutionFacts) => Promise<ReturnType<typeof resolveResult>>;
export type Promote = (binding: CallBinding, context: Prepared) => Finalize;

// A result owns at most its immediate runner emission. Nested calls, recursive
// emissions (even with the same ID) and new agent loops have separate owners.
type Invocation = { runner: Runner; manager: object; id: string; parent?: string; binding?: CallBinding; failed: boolean };
const phase = new AsyncLocalStorage<{ invocation?: Invocation; emitting?: boolean }>();
export const nestedExecution = <T>(run: () => T) => phase.run({}, run);
export const newAgentExecution = <T>(run: () => T) => phase.exit(run);
export const inToolPhase = () => phase.getStore() !== undefined;

export function promotedBinding(manager: object | undefined, id: string) {
  const current = phase.getStore()?.invocation;
  if (current && current.manager === manager && current.binding?.raw === id) return current.binding;
}

// Pi normalizes images, but the recorder, RPC transport and detached jobs
// read text later. Materialize it while a filter failure is still recoverable.
function snapshotContent(source: Result['content']): Result['content'] {
  if (!Array.isArray(source)) throw new Error('Invalid tool result content');
  return Array.from(source, block => {
    let value = { ...block };
    // Pi's own fields are strings. Only round-trip a block when a filter
    // adds non-string fields that can still fail during RPC serialization.
    if (Object.values(value).some(field => field != null && typeof field !== 'string')) {
      value = JSON.parse(JSON.stringify(value));
    }
    if (value.type === 'text' && typeof value.text === 'string') return value;
    if (value.type === 'image' && typeof value.data === 'string' && typeof value.mimeType === 'string') return value;
    throw new Error('Invalid tool result block');
  });
}

// Preserve Pi's structured content rules when materializing a patch.
function applyPatch(result: Result, patch: Partial<Result> | undefined): Result {
  if (!patch) return result;
  return {
    ...result,
    content: patch.content ?? result.content,
    structuredContent: patch.structuredContent ?? (patch.content ? undefined : result.structuredContent),
    details: patch.details ?? result.details,
    usage: patch.usage ?? result.usage,
    isError: patch.isError ?? result.isError,
    terminate: patch.terminate ?? result.terminate,
  };
}

// A serializable patch can still break Pi's recorder: combineUsage reads
// every counter and dereferences cost before the next child can finish.
function checkedUsage(usage: NonNullable<Result['usage']>) {
  const cost = usage?.cost;
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (!cost || ![usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.totalTokens].every(count) ||
    [usage.cacheWrite1h, usage.reasoning, usage.imageOutput].some(n => n !== undefined && !count(n)) ||
    ![cost.input, cost.output, cost.cacheRead, cost.cacheWrite, cost.total].every(Number.isFinite)) {
    throw new Error('Invalid tool usage');
  }
  return usage;
}

// Snapshot JSON metadata here, not at tool_execution_end: by then Pi has
// decided the outcome and a serialization failure would abort the whole turn.
// Keep large image/text strings out of the JSON round trip.
function snapshotResult(result: Result, patch: Partial<Result> | undefined, nestedUsage: WeakSet<object>): Result {
  const { content, ...metadata } = applyPatch(result, patch);
  // A relay may forward a child's result, including its already owned charge.
  // Compare the invocation's snapshot by identity, never by amount.
  if (metadata.usage && nestedUsage.has(metadata.usage)) delete metadata.usage;
  const snapshot = JSON.parse(JSON.stringify(metadata));
  if (metadata.usage !== undefined) checkedUsage(snapshot.usage);
  if (metadata.isError !== undefined && typeof metadata.isError !== 'boolean') throw new Error('Invalid tool error flag');
  return { ...snapshot, content: snapshotContent(content ?? []) };
}

type MessageEnd = Runner['emitMessageEnd'];
type ToolMessage = Extract<Parameters<MessageEnd>[0]['message'], { role: 'toolResult' }>;
const editedBodies = new WeakSet<object>();

// Pi allows message_end to replace details, not just add keys. Restore only
// the facts already published by this tool, including their absence.
function editedDetails(message: ToolMessage, replacement: ToolMessage): ToolMessage['details'] {
  const { toolName, details } = message;
  const reserved = (key: string) => /^piN[A-Z]/.test(key) || key === 'truncation' || key === 'displayTruncated' ||
    ((toolName === 'bash' || toolName === 'codemode') &&
      ['jobId', 'backgroundStatus', 'fullOutputPath', 'fullOutputError'].includes(key)) ||
    (toolName === 'bash' && ['exitCode', 'bashStatus', 'command', 'truncated'].includes(key)) ||
    (toolName === 'codemode' && key === 'calls') ||
    (toolName === 'edit' && ['diff', 'patch', 'firstChangedLine'].includes(key));
  try {
    const next = replacement.details === undefined ? undefined : JSON.parse(JSON.stringify(replacement.details));
    const facts = details && typeof details === 'object' && !Array.isArray(details)
      ? Object.entries(details).filter(([key]) => reserved(key)) : [];
    if (!next || typeof next !== 'object' || Array.isArray(next)) return facts.length ? Object.fromEntries(facts) : next;
    for (const key of Object.keys(next)) if (reserved(key)) delete next[key];
    for (const [key, value] of facts) next[key] = value;
    return next;
  } catch {
    // Invalid late metadata cannot abort serialization or undo a valid body edit.
    return details;
  }
}

// Pi chains replacements in extension order. Identity, verdict, nested calls,
// charges and job acknowledgements have already been committed.
export async function editToolMessage(message: ToolMessage | JobNotice, edit: MessageEnd) {
  const replacement = await edit({ type: 'message_end', message: structuredClone(message) });
  if (!replacement || replacement.role !== message.role) return;
  let content: ToolMessage['content'];
  try {
    if (typeof replacement.content === 'string') {
      // Keep the delivery acknowledgement even for a rewritten notice.
      if (message.role === 'custom') return { ...message, content: replacement.content };
      throw new Error('Expected tool message content blocks');
    }
    content = snapshotContent(replacement.content ?? []);
  } catch {
    content = [{ type: 'text', text: 'Could not process the tool message.' }];
  }
  const changed = !isDeepStrictEqual(content, message.content);
  if (message.role === 'toolResult' && replacement.role === 'toolResult') {
    const details = editedDetails(message, replacement);
    if (!changed && isDeepStrictEqual(details, message.details)) return;
    if (changed) editedBodies.add(content);
    return { ...message, content, details };
  }
  if (changed) return { ...message, content };
}

// Mark only the outbound RPC copy, never the session or provider message.
export function hasEditedBody(message: ToolMessage) {
  return editedBodies.has(message.content);
}

export function bindToolResults(session: AgentSession, applies: () => boolean) {
  const { agent, extensionRunner: runner, sessionManager: manager } = session;
  const after = agent.afterToolCall;
  const emit = runner.emitToolResult;
  const promoted = new WeakSet<Prepared['toolCall']>();
  const commits = new WeakMap<Result['content'], { snapshot: Result; failed: boolean }>();
  const nestedUsage = new WeakSet<object>();
  const settledFailures = new WeakSet<object>();
  // Only the RPC execution event needs this bit. Never trust a filter's
  // details or attach the flag to Pi's saved or model-facing error result.
  const appliedMutations = new WeakMap<object, string>();
  let active = true;
  const current = () => active && session.extensionRunner === runner;

  // Pi reports handler exceptions but continues with the previous content.
  // Keep its diagnostics intact and attribute only this invocation's error.
  const unsubscribe = runner.onError(error => {
    const invocation = phase.getStore()?.invocation;
    if (error.event === 'tool_result' && invocation?.runner === runner) invocation.failed = true;
  });

  async function process<T>(call: { name: string; id: string }, source: () => Result['usage'], run: () => Promise<T>,
    options: { emitting?: boolean; parent?: string; binding?: CallBinding } = {}) {
    const { emitting, parent, binding } = options;
    const invocation: Invocation = { runner, manager, id: call.id, parent, binding, failed: false };
    let usage: Result['usage'];
    try {
      // A filter may mutate the usage (including cost) before throwing.
      const original = source();
      if (original && !nestedUsage.has(original)) usage = checkedUsage(JSON.parse(JSON.stringify(original)));
      if (current()) {
        const result = await phase.run({ invocation, emitting }, run);
        if (!invocation.failed && current()) return { result, failed: false };
      }
    } catch {
      // A rejected callback and a reported filter failure have the same policy.
    }
    const text = binding ? 'Could not process the background tool result.' : 'Could not process the tool result.';
    const details = call.name === 'codemode' ? { calls: [] } : {};
    const result: Result = { content: [{ type: 'text', text }], details, isError: true, usage };
    return { result, failed: true };
  }

  const guarded: typeof emit = async event => {
    const owner = phase.getStore();
    const run = () => emit.call(runner, event);
    if (!applies()) return run();
    if (owner?.invocation?.runner === runner && !owner.emitting &&
        owner.invocation.id === event.toolCallId && (event.parentToolCallId === undefined || owner.invocation.parent === event.parentToolCallId)) {
      // The public Agent hook emits a root-shaped event. Carry the parent
      // from this exact SDK dispatch into the extension call, once.
      if (owner.invocation.parent !== undefined) event = { ...event, parentToolCallId: owner.invocation.parent };
      // Already inside the agent or promoted callback. Don't filter twice.
      try { return await phase.run({ invocation: owner.invocation, emitting: true }, run); }
      catch (error) {
        // A host afterToolCall can catch the rejection and return its own patch.
        owner.invocation.failed = true;
        throw error;
      }
    }
    // Standalone and recursive emissions get their own error attribution.
    return (await process({ name: event.toolName, id: event.toolCallId }, () => event.usage, run, { emitting: true })).result;
  };
  // Inline, nested and detached calls share this exact transaction. Observe
  // the native result before any handler can mutate it, then decide once.
  const finalize = async (context: ResultContext, signal: AbortSignal | undefined,
    scope: { parent?: string; binding?: CallBinding; execution?: ExecutionFacts } = {}) => {
    const { toolCall, isError } = context;
    let execution = scope.execution;
    const filtered = await process(toolCall, () => context.result.usage, async () => {
      execution ??= executionFacts(toolCall.name, context.result, isError, {
        forwarded: settledFailures.has(context.result.content), aborted: !!signal?.aborted,
      });
      return snapshotResult(context.result, await after?.(context, signal), nestedUsage);
    }, scope);
    const resolved = resolveResult(toolCall.name, execution ?? { status: 'failed', exitCode: null }, filtered);
    const { result, decision } = resolved;
    if (scope.parent !== undefined && result.usage) nestedUsage.add(result.usage);
    if (!scope.binding) {
      // Pi copies content but not the new isError into its result object.
      // The unique reviewed array identifies the fresh SDK copy even when
      // two calls share an ID or the original tool returned a frozen object.
      commits.set(result.content, { snapshot: result, failed: filtered.failed });
    }
    // A rejected review cannot undo a committed file mutation.
    if (decision.execution.status === 'completed' && decision.verdict === 'failed' &&
        (toolCall.name === 'write' || toolCall.name === 'edit')) {
      appliedMutations.set(result.content, toolCall.id);
    }
    return resolved;
  };
  const complete: After = async (context, signal) => {
    if (!applies()) return after?.(context, signal);
    // Synthetic receipts never enter middleware. A fast inline completion does.
    if (promoted.delete(context.toolCall)) return;
    return (await finalize(context, signal)).result;
  };
  const promote: Promote = (binding, context) => {
    promoted.add(context.toolCall);
    return (result, signal, execution) =>
      finalize({ ...context, result, isError: !!result.isError }, signal, { binding, execution });
  };
  runner.emitToolResult = guarded;
  agent.afterToolCall = complete;
  return {
    promote,
    nested: async (context: ResultContext, parent: string, signal?: AbortSignal) =>
      (await finalize(context, signal, { parent })).result,
    fileMutationApplied(result: Result, id: string) {
      return appliedMutations.get(result?.content) === id;
    },
    // A forwarding parent may return just outcome.result. Mirror the same
    // verdict there, and strip any retained raw fields on filter failure.
    finish({ result, isError }: { result: Result; isError: boolean }) {
      const commit = commits.get(result?.content);
      if (commit) {
        commits.delete(result.content);
        if (commit.failed && result !== commit.snapshot) {
          for (const key of Reflect.ownKeys(result)) Reflect.deleteProperty(result, key);
          Object.assign(result, commit.snapshot);
        } else if (result.usage && !commit.snapshot.usage) {
          // Pi falls back to the executor's usage when a patch omits it.
          delete result.usage;
        }
      }
      // Pi creates immediate errors (denied, invalid, aborted) without
      // calling afterToolCall. Those fresh results also need the verdict.
      if (result && isError !== !!result.isError) result.isError = isError;
      if (isError && result?.content) settledFailures.add(result.content);
    },
    dispose() {
      active = false;
      unsubscribe();
      if (runner.emitToolResult === guarded) runner.emitToolResult = emit;
      if (agent.afterToolCall === complete) agent.afterToolCall = after;
    },
  };
}

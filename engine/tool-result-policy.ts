import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentSession, AgentToolResult } from './pi-compat.ts';
import type { CallBinding } from './tool-call-identity.ts';

type Agent = AgentSession['agent'];
type Runner = AgentSession['extensionRunner'];
type Prepared = Parameters<NonNullable<Agent['beforeToolCall']>>[0];
type Result = AgentToolResult<unknown>;
type After = NonNullable<Agent['afterToolCall']>;
type ResultContext = Parameters<After>[0];
export type Finalize = (result: Result, signal: AbortSignal) => Promise<{ result: Result; failed: boolean }>;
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

// Snapshot JSON metadata here, not at tool_execution_end: by then Pi has
// decided the outcome and a serialization failure would abort the whole turn.
// Keep large image/text strings out of the JSON round trip.
function snapshotResult(result: Result, patch: Partial<Result> | undefined): Result {
  const { content, ...metadata } = applyPatch(result, patch);
  return { ...JSON.parse(JSON.stringify(metadata)), content: snapshotContent(content ?? []) };
}

export function bindToolResults(session: AgentSession, applies: () => boolean) {
  const { agent, extensionRunner: runner, sessionManager: manager } = session;
  const after = agent.afterToolCall;
  const emit = runner.emitToolResult;
  const promoted = new WeakSet<Prepared['toolCall']>();
  const replacements = new WeakMap<object, { safe: Result; appliedId?: string }>();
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

  async function process<T>(call: { name: string; id: string }, source: Result['usage'], run: () => Promise<T>,
    options: { emitting?: boolean; parent?: string; binding?: CallBinding; succeeded?: boolean } = {}) {
    const { emitting, parent, binding } = options;
    const invocation: Invocation = { runner, manager, id: call.id, parent, binding, failed: false };
    let usage: Result['usage'];
    try {
      // A filter may mutate the usage (including cost) before throwing.
      if (source) usage = structuredClone(source);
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
    const appliedId = options.succeeded && (call.name === 'write' || call.name === 'edit') ? call.id : undefined;
    replacements.set(details, { safe: result, appliedId });
    return { result, failed: true };
  }

  const guarded: typeof emit = async event => {
    const owner = phase.getStore();
    const run = () => emit.call(runner, event);
    if (!applies()) return run();
    if (owner?.invocation?.runner === runner && !owner.emitting &&
        owner.invocation.id === event.toolCallId && owner.invocation.parent === event.parentToolCallId) {
      // Already inside the agent or promoted callback. Don't filter twice.
      try { return await phase.run({ invocation: owner.invocation, emitting: true }, run); }
      catch (error) {
        // A host afterToolCall can catch the rejection and return its own patch.
        owner.invocation.failed = true;
        throw error;
      }
    }
    // Standalone and recursive emissions get their own error attribution.
    return (await process({ name: event.toolName, id: event.toolCallId }, event.usage, run, { emitting: true })).result;
  };
  const nested = async (context: ResultContext, parent: string, run: () => ReturnType<After>) =>
    (await process(context.toolCall, context.result.usage, async () => snapshotResult(context.result, await run()),
      { parent, succeeded: !context.isError })).result;
  const complete: After = async (context, signal) => {
    if (!applies()) return after?.(context, signal);
    // The actual result was transferred, including an explicit inline launch.
    if (promoted.delete(context.toolCall)) return;
    return (await process(context.toolCall, context.result.usage,
      async () => snapshotResult(context.result, await after?.(context, signal)),
      { succeeded: !context.isError })).result;
  };
  const promote: Promote = (binding, context) => {
    promoted.add(context.toolCall);
    return (result, signal) => process(context.toolCall, result.usage, async () => {
      const patch = await after?.({ ...context, result, isError: !!result.isError }, signal);
      return snapshotResult(result, patch);
    }, { binding });
  };
  runner.emitToolResult = guarded;
  agent.afterToolCall = complete;
  return {
    promote, nested,
    fileMutationApplied(result: object, id: string) {
      return appliedMutations.get(result) === id;
    },
    // Pi spreads the original tool object when applying a patch. Strip any
    // extra fields from that fresh copy before end listeners and nested callers
    // see it. Never mutate the tool's own (possibly shared or frozen) result.
    finish(result: Result) {
      if (!result?.details || typeof result.details !== 'object') return;
      const replacement = replacements.get(result.details);
      if (!replacement) return;
      // A parent tool may legitimately reuse its child's details.
      replacements.delete(result.details);
      const { safe, appliedId } = replacement;
      if (appliedId) appliedMutations.set(result, appliedId);
      if (result === safe) return;
      for (const key of Reflect.ownKeys(result)) Reflect.deleteProperty(result, key);
      Object.assign(result, safe);
    },
    dispose() {
      active = false;
      unsubscribe();
      if (runner.emitToolResult === guarded) runner.emitToolResult = emit;
      if (agent.afterToolCall === complete) agent.afterToolCall = after;
    },
  };
}

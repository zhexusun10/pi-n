import { isDeepStrictEqual } from 'node:util';
import { toolTruncation, withToolTruncation } from './contracts/tool-truncation.ts';
import type { AgentSession, AgentToolResult } from './pi-compat.ts';
import type { CallBinding } from './tool-call-identity.ts';
import { resultPhase, runToolResult } from './tool-scope.ts';
import type { JobNotice } from './job-events.ts';
import { scriptLogFooter } from './job-log.ts';
import { executionFacts, isWorkspaceTool, resolveResult, type ExecutionFacts } from './tool-outcome.ts';

type Agent = AgentSession['agent'];
type Runner = AgentSession['extensionRunner'];
type Prepared = Parameters<NonNullable<Agent['beforeToolCall']>>[0];
type Result = AgentToolResult<unknown>;
type After = NonNullable<Agent['afterToolCall']>;
type ResultContext = Parameters<After>[0];
export type Finalize = (result: Result, signal: AbortSignal, execution: ExecutionFacts) => Promise<ReturnType<typeof resolveResult>>;
export type Promote = (binding: CallBinding, context: Prepared, parent?: string) => Finalize;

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

// Pi returns one report block followed by the script's actual output blocks.
// Record the boundary in the reviewed text, without copying the body into
// details. A filter that replaces the report owns the entire new body.
function setScriptOutputRange(details: Record<string, unknown>, content: Result['content'], report: string, path: unknown) {
  const first = content[0];
  const start = first?.type === 'text' && first.text === report
    ? report.length + Number(content.some((part, i) => i > 0 && part.type === 'text')) : 0;
  details.piNOutputStart = start;
  delete details.piNOutputEnd;
  // Pi joins truncated script text into one block. Leave its log link on
  // the card, and never infer a path from something the script printed.
  const output = content[1];
  if (!start || typeof path !== 'string' || output?.type !== 'text') return;
  const footer = scriptLogFooter(path);
  // With mixed output Pi appends the first image label to this same block.
  const end = output.text.lastIndexOf(footer);
  if (end >= 0 && (end + footer.length === output.text.length || content[2]?.type === 'image')) {
    details.piNOutputEnd = start + end;
  }
}

// Pi allows message_end to replace details, not just add keys. Restore only
// the facts already published by this tool, including their absence.
function editedDetails(message: ToolMessage, replacement: ToolMessage, custom: boolean): ToolMessage['details'] {
  const { details } = message;
  const toolName = custom ? undefined : message.toolName;
  const reserved = (key: string) => /^piN[A-Z]/.test(key) || key === 'displayTruncated' ||
    ((message.toolName === 'bash' || message.toolName === 'codemode') && key === 'backgroundStatus') ||
    ((toolName === 'bash' || toolName === 'codemode') &&
      ['jobId', 'fullOutputPath', 'fullOutputError'].includes(key)) ||
    (toolName === 'bash' && ['exitCode', 'bashStatus', 'command', 'truncated'].includes(key)) ||
    (toolName === 'codemode' && key === 'calls') ||
    (toolName === 'edit' && ['diff', 'patch', 'firstChangedLine'].includes(key));
  try {
    let next = replacement.details === undefined ? undefined : JSON.parse(JSON.stringify(replacement.details));
    const facts = details && typeof details === 'object' && !Array.isArray(details)
      ? Object.entries(details).filter(([key]) => reserved(key)) : [];
    if (next && typeof next === 'object' && !Array.isArray(next)) {
      for (const key of Object.keys(next)) if (reserved(key)) delete next[key];
      for (const [key, value] of facts) next[key] = value;
    } else if (facts.length) {
      next = Object.fromEntries(facts);
    }
    // Both inputs are JSON snapshots; the only field inserted is a boolean.
    return withToolTruncation(next, toolTruncation(details)) as ToolMessage['details'];
  } catch {
    // Invalid late metadata cannot abort serialization or undo a valid body edit.
    return details;
  }
}

// Pi chains replacements in extension order. Identity, verdict, nested calls,
// charges and job acknowledgements have already been committed.
export async function editToolMessage(message: ToolMessage | JobNotice, edit: MessageEnd, custom = false) {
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
    let details = editedDetails(message, replacement, custom);
    if (!changed && isDeepStrictEqual(details, message.details)) return;
    const first = message.content[0];
    if (changed && message.toolName === 'codemode' && first?.type === 'text' && details &&
        typeof details === 'object' && 'piNOutputStart' in details && details.piNOutputStart) {
      const next = { ...details };
      setScriptOutputRange(next, content, first.text, 'fullOutputPath' in details ? details.fullOutputPath : undefined);
      details = next;
    }
    if (changed) editedBodies.add(content);
    return { ...message, content, details };
  }
  if (changed) return { ...message, content };
}

// Mark only the outbound RPC copy, never the session or provider message.
export function hasEditedBody(message: ToolMessage) {
  return editedBodies.has(message.content);
}

export function bindToolResults(session: AgentSession, applies: () => boolean, owner: (id: string) => CallBinding) {
  // On a deadline Pi throws away the result details, but the last Bash
  // update still carries the native tail flag. Keep only the bit, scoped
  // to this reply's binding and exact descendant, never the output itself.
  const limited = new WeakMap<CallBinding, Set<string>>();
  const { agent, extensionRunner: runner } = session;
  const registry = runner.getModelRegistry();
  const after = agent.afterToolCall;
  const emit = runner.emitToolResult;
  const promoted = new WeakSet<Prepared['toolCall']>();
  const commits = new WeakMap<Result['content'], { snapshot: Result; failed: boolean }>();
  const nestedUsage = new WeakSet<object>();
  const settledFailures = new WeakSet<object>();
  // Pi snapshots the executable tools in prepareRequest. An extension
  // registering a replacement during streaming affects the next request.
  // Nested calls resolve against the live registry at their own dispatch.
  const special = ['bash', 'codemode', 'write', 'edit'];
  const builtin = new Set(session.getAllTools().filter(t => special.includes(t.name) && t.sourceInfo.source === 'builtin')
    .map(t => session.getToolDefinition(t.name)?.execute));
  function isReplacement(name: string) {
    if (!special.includes(name)) return false;
    const tool = session.getToolDefinition(name);
    return !!tool && !isWorkspaceTool(tool) && !builtin.has(tool.execute);
  }
  const prepare = agent.prepareRequest;
  const replacements = new Set<string>();
  const capture: NonNullable<Agent['prepareRequest']> = (request, signal) => {
    if (applies()) {
      replacements.clear();
      for (const name of special) if (isReplacement(name)) replacements.add(name);
    }
    return prepare?.(request, signal);
  };
  // Only the RPC execution event needs this bit. Never trust a filter's
  // details or attach the flag to Pi's saved or model-facing error result.
  const appliedMutations = new WeakMap<object, string>();
  let active = true;
  const current = () => active && session.extensionRunner === runner;

  // Pi reports handler exceptions but continues with the previous content.
  // Keep its diagnostics intact and attribute only this invocation's error.
  const unsubscribe = runner.onError(error => {
    const invocation = resultPhase(registry)?.invocation;
    if (error.event === 'tool_result' && invocation) invocation.failed = true;
  });

  async function process<T>(call: { name: string; id: string }, source: () => Result['usage'], run: () => Promise<T>,
    options: { emitting?: boolean; parent?: string; binding?: CallBinding } = {}) {
    const { emitting, parent, binding } = options;
    const invocation = { id: call.id, parent, binding, failed: false };
    let usage: Result['usage'];
    try {
      // A filter may mutate the usage (including cost) before throwing.
      const original = source();
      if (original && !nestedUsage.has(original)) usage = checkedUsage(JSON.parse(JSON.stringify(original)));
      if (current()) {
        const result = await runToolResult(registry, { invocation, emitting }, run);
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
    const run = () => emit.call(runner, event);
    if (!applies()) return run();
    const owner = resultPhase(registry);
    if (owner && !owner.emitting &&
        owner.invocation.id === event.toolCallId && (event.parentToolCallId === undefined || owner.invocation.parent === event.parentToolCallId)) {
      // The public Agent hook emits a root-shaped event. Carry the parent
      // from this exact SDK dispatch into the extension call, once.
      if (owner.invocation.parent !== undefined) event = { ...event, parentToolCallId: owner.invocation.parent };
      // Already inside the agent or promoted callback. Don't filter twice.
      try { return await runToolResult(registry, { ...owner, emitting: true }, run); }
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
    scope: { parent?: string; binding?: CallBinding; execution?: ExecutionFacts; replacement?: boolean } = {}) => {
    const { toolCall, isError } = context;
    let execution = scope.execution;
    let report: string | undefined;
    let scriptPath: unknown;
    const filtered = await process(toolCall, () => context.result.usage, async () => {
      execution ??= executionFacts(toolCall.name, context.result, isError, {
        forwarded: settledFailures.has(context.result.content), aborted: !!signal?.aborted,
        replacement: scope.replacement ?? replacements.has(toolCall.name),
      });
      if (toolCall.name === 'bash' && !scope.binding) {
        const clipped = limited.get(owner(toolCall.id))?.delete(toolCall.id);
        if (clipped && isError && context.result.isError === undefined &&
            !execution.replacement && execution.truncated === undefined) {
          execution = { ...execution, truncated: true };
        }
      }
      if (toolCall.name === 'codemode' && !execution.replacement) {
        const { content, details } = context.result;
        if (content[0]?.type === 'text' && Array.isArray((details as { calls?: unknown })?.calls)) {
          report = content[0].text;
          scriptPath = (details as { fullOutputPath?: unknown }).fullOutputPath;
        }
      }
      return snapshotResult(context.result, await after?.(context, signal), nestedUsage);
    }, scope);
    const resolved = resolveResult(toolCall.name, execution ?? { status: 'failed', exitCode: null }, filtered);
    const { result, decision } = resolved;
    if (report !== undefined && !filtered.failed) {
      const details = { ...result.details as Record<string, unknown> };
      setScriptOutputRange(details, result.content, report, scriptPath);
      result.details = details;
    }
    if (scope.parent !== undefined && result.usage) nestedUsage.add(result.usage);
    if (!scope.binding) {
      // Pi copies content but not the new isError into its result object.
      // The unique reviewed array identifies the fresh SDK copy even when
      // two calls share an ID or the original tool returned a frozen object.
      commits.set(result.content, { snapshot: result, failed: filtered.failed });
    }
    // Keep the backend's before/after samples when review fails after a
    // successful write or edit, including one executed by an extension.
    if (decision.execution.status === 'completed' && decision.verdict === 'failed' &&
        (toolCall.name === 'write' || toolCall.name === 'edit')) {
      appliedMutations.set(result.content, toolCall.id);
    }
    return resolved;
  };
  const complete = async (context: ResultContext, signal?: AbortSignal, nested?: { parent: string; replacement: boolean }) => {
    if (!nested && !applies()) return after?.(context, signal);
    // Synthetic receipts never enter middleware. A fast inline completion does.
    if (promoted.delete(context.toolCall)) return;
    return (await finalize(context, signal, nested)).result;
  };
  const promote: Promote = (binding, context, parent) => {
    promoted.add(context.toolCall);
    return (result, signal, execution) =>
      finalize({ ...context, result, isError: !!result.isError }, signal, { binding, execution, parent });
  };
  runner.emitToolResult = guarded;
  agent.prepareRequest = capture;
  agent.afterToolCall = complete;
  return {
    promote,
    bashLimited(id: string) {
      const key = owner(id);
      let ids = limited.get(key);
      if (!ids) limited.set(key, ids = new Set());
      ids.add(id);
    },
    replaced: (name: string) => replacements.has(name),
    nested(name: string, parent: string): After {
      const scope = { parent, replacement: isReplacement(name) };
      return (context, signal) => complete(context, signal, scope);
    },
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
      if (agent.prepareRequest === capture) agent.prepareRequest = prepare;
      if (agent.afterToolCall === complete) agent.afterToolCall = after;
    },
  };
}

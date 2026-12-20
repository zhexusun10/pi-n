import { isBackgroundScriptCall, isPromotedResult, executionToolCallId, toolCallState, type ExtensionAPI } from './pi-compat.ts';
type EvidenceUI = { confirm(title: string, message: string, options: { signal: AbortSignal }): Promise<boolean> };

// The pinned Pi RPC transport exposes an awaitable request/response through
// extension UI. The backend handles this private title before forwarding UI
// requests. File contents stay on the backend side of the pipe.
const TITLE = 'pi-n:tool-file-evidence:v1';
const MAX_REQUEST_CHARS = 64 * 1024;

async function observe(ui: EvidenceUI, request: string): Promise<boolean | undefined> {
  // Pi resolves both a negative acknowledgement and a timeout to false.
  // Keep the timeout distinguishable so only failed requests need a discard.
  const signal = AbortSignal.timeout(1_000);
  try {
    const confirmed = await ui.confirm(TITLE, request, { signal });
    return signal.aborted ? undefined : confirmed;
  } catch {
    return undefined;
  }
}

function discard(ui: EvidenceUI, id: string) {
  void observe(ui, JSON.stringify({ phase: 'discard', id }));
}

export function registerToolFileEvidence(pi: ExtensionAPI) {
  if (process.env.PI_N_MODE !== 'node' || process.env.PI_N_EXECUTION_KIND !== 'source') return;

  const pending = toolCallState<true>(pi);
  pi.on('tool_call', async (event, ctx) => {
    if (ctx.mode !== 'rpc') return;
    if (event.toolName !== 'bash' && event.toolName !== 'write' && event.toolName !== 'edit') return;
    // A script's children share its sampling priority but still finish their
    // own observations. The registry owns only the outer script.
    const script = isBackgroundScriptCall(ctx.sessionManager, event.toolCallId);
    const args = event.toolName === 'bash'
      ? { command: event.input.command, background: script || ('background' in event.input && event.input.background === true) }
      : { path: 'path' in event.input ? event.input.path : undefined, background: script || undefined };
    const id = executionToolCallId(ctx?.sessionManager, event.toolCallId);
    const request = JSON.stringify({ phase: 'begin', id, tool: event.toolName, args, skipReadOnly: true });
    if (request.length <= MAX_REQUEST_CHARS) {
      const needsFinish = await observe(ctx.ui, request);
      if (needsFinish) pending.set(id, true);
      else if (needsFinish === undefined) discard(ctx.ui, id);
    }
  });
  pi.on('tool_result', async (event, ctx) => {
    if (ctx.mode !== 'rpc' || isPromotedResult(ctx.sessionManager, event.toolCallId)) return;
    const id = executionToolCallId(ctx.sessionManager, event.toolCallId);
    if (!pending.delete(id)) return;
    // Only a launch receipt defers the second sample to the RPC owner.
    // Fast background commands return inline and still finish here.
    const details = event.details as { bashStatus?: string; jobId?: string } | undefined;
    if (event.toolName === 'bash' && !isBackgroundScriptCall(ctx.sessionManager, event.toolCallId) && details?.bashStatus === 'background'
      && typeof details.jobId === 'string' && details.jobId) return;
    const request = JSON.stringify({ phase: 'finish', id });
    if (!await observe(ctx.ui, request)) discard(ctx.ui, id);
  });
}

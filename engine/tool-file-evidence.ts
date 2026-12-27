import { EXECUTION, type FileObservation } from './contracts/execution.generated.ts';
import type { ExtensionAPI } from './pi-compat.ts';
import { toolObservation, toolRpcUI } from './tool-scope.ts';

type EvidenceUI = { confirm(title: string, message: string, options: { signal: AbortSignal }): Promise<boolean> };

// The pinned Pi RPC transport exposes an awaitable request/response through
// extension UI. The backend handles this private title before forwarding UI
// requests. File contents stay on the backend side of the pipe.
const TITLE = EXECUTION.fileEvidence;
const MAX_REQUEST_CHARS = 64 * 1024;

function encode(request: FileObservation) {
  return JSON.stringify(request);
}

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
  void observe(ui, encode({ phase: 'discard', id }));
}

export function registerToolFileEvidence(pi: ExtensionAPI) {
  if (process.env.PI_N_MODE !== 'node' || process.env.PI_N_EXECUTION_KIND !== 'source') return;

  // Different middleware stages can receive different input objects. Match
  // the display ID within this loop (or runner for a direct SDK call).
  const pending = new WeakMap<object, Map<string, EvidenceUI>>();
  pi.on('tool_execution_end', (event, ctx) => {
    const { key, id } = toolObservation(ctx, event.toolCallId);
    pending.get(key)?.delete(id);
  });
  pi.on('tool_call', async (event, ctx) => {
    if (event.toolName !== 'bash' && event.toolName !== 'write' && event.toolName !== 'edit') return;
    const ui = toolRpcUI(ctx);
    if (!ui) return;
    // A script's children share its sampling priority but still finish their
    // own observations. The registry owns only the outer script.
    const { key, id, background: script } = toolObservation(ctx, event.toolCallId);
    const args = event.toolName === 'bash'
      ? { command: event.input.command, background: script || ('background' in event.input && event.input.background === true) }
      : { path: 'path' in event.input ? event.input.path : undefined, background: script || undefined };
    const request = encode({ phase: 'begin', id, tool: event.toolName, args });
    if (request.length <= MAX_REQUEST_CHARS) {
      const needsFinish = await observe(ui, request);
      if (needsFinish) {
        let calls = pending.get(key);
        if (!calls) pending.set(key, calls = new Map());
        calls.set(id, ui);
      } else if (needsFinish === undefined) discard(ui, id);
    }
  });
  pi.on('tool_result', async (event, ctx) => {
    // Real launch receipts bypass tool_result. Only the scheduler's detached
    // result has a separate owner, regardless of an extension's job metadata.
    const { key, id, promoted } = toolObservation(ctx, event.toolCallId);
    if (promoted) return;
    const calls = pending.get(key);
    if (!calls) return;
    const ui = calls.get(id);
    if (!ui) return;
    calls.delete(id);
    const request = encode({ phase: 'finish', id });
    if (!await observe(ui, request)) discard(ui, id);
  });
}

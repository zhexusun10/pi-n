// Translate between Pi's per-call IDs and the display IDs of this loop.
// The enclosing script and result scopes never leak into a fresh Agent loop.
import { sessionFor } from './session-owner.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { combineUsage, type ExtensionAPI, type ExtensionContext, type ExtensionToolContext } from './pi-compat.ts';
import type { ScriptJob } from './codemode-background.ts';
import { bindDescendant } from './tool-call-identity.ts';
import { toolExecution, toolLoopScope } from './tool-execution.ts';
import { nestedBinding, newAgentExecution, promotedBinding } from './tool-result-policy.ts';
import { meteredScriptContext } from './codemode-usage.ts';
import type { UsageAPI } from './tool-usage.ts';

// The RPC owner closes the original file observation. Never consume another
// call's observation while filtering a detached result.
export function isPromotedResult(manager: object | undefined, id: string) {
  return !!promotedBinding(manager, id);
}

type ScriptScope = {
  manager: ExtensionToolContext['sessionManager'];
  job: ScriptJob;
};
const scriptCalls = new AsyncLocalStorage<ScriptScope>();

// An extension may start another Pi session inside a tool. It inherits the
// async context but not the script's execution IDs, Bash policy or evidence.
export function sessionScript(manager: object | undefined) {
  const script = scriptCalls.getStore();
  return script?.manager === manager ? script : undefined;
}

export function isBackgroundScriptCall(manager: ExtensionContext['sessionManager'], nativeId: string): boolean {
  const script = sessionScript(manager);
  return !!script?.job.background && nativeId.startsWith(script.job.toolCallId + '/');
}

export function executionToolCallId(manager: ExtensionContext['sessionManager'], nativeId: string): string {
  const promoted = promotedBinding(manager, nativeId);
  if (promoted) return promoted.id;
  const root = nestedBinding(manager);
  if (root && nativeId.startsWith(root.raw + '/')) return bindDescendant(root, nativeId);
  const session = sessionFor(manager);
  return session && toolExecution(session)?.ids.binding(nativeId).id || nativeId;
}

// A tool's preflight, executor and result middleware can see different
// input objects. Scope both consumption and terminal cleanup to the same
// loop. Direct SDK calls outside a loop share the extension's own scope.
export function toolCallState<T>(pi: ExtensionAPI) {
  const scopes = new WeakMap<object, Map<string, T>>();
  const scope = () => toolLoopScope() ?? pi;
  pi.on('tool_execution_end', (event, ctx) => {
    const active = scopes.get(scope());
    if (active?.size) active.delete(executionToolCallId(ctx.sessionManager, event.toolCallId));
  });
  return {
    set(id: string, value: T) {
      const key = scope();
      let active = scopes.get(key);
      if (!active) scopes.set(key, active = new Map());
      active.set(id, value);
    },
    take(id: string) {
      const active = scopes.get(scope());
      const value = active?.get(id);
      active?.delete(id);
      return value;
    },
  };
}

export function scriptContext(ctx: ExtensionToolContext, script: ScriptJob, api?: UsageAPI): ExtensionToolContext & { drain(): Promise<void> } {
  const owner = toolExecution(sessionFor(ctx.sessionManager));
  const scope: ScriptScope = { manager: ctx.sessionManager, job: script };
  if (owner && script.binding) script.snapshot = owner.snapshot(script.binding);
  return meteredScriptContext(ctx, script, api, combineUsage,
    (...args) => scriptCalls.run(scope, () => ctx.executeTool(...args)));
}

export function outsideToolCall(run: () => Promise<void>) {
  return scriptCalls.exit(() => newAgentExecution(run));
}

// Pi gives each runner its own public model registry. A SessionManager is
// shared history, not authority to observe the caller's tools or RPC channel.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ExtensionContext } from './pi-compat.ts';
import { bindDescendant, type CallBinding } from './tool-call-identity.ts';

type Registry = ExtensionContext['modelRegistry'];
type UI = ExtensionContext['ui'];
// A timer created by a handler can outlive even the runner. Keep the UI
// and alias lookup behind one revocable channel, not on the async resource.
export type ToolChannel = {
  active?: { binding(raw: string): CallBinding; uis: WeakMap<object, UI> };
};
type Loop = { key: object; channel?: ToolChannel };
type Script = { toolCallId: string; background: boolean };
type ResultPhase = {
  invocation: { id: string; parent?: string; binding?: CallBinding; failed: boolean };
  emitting?: boolean;
};
type Scope = { registry: Registry; loop?: Loop; script?: Script; root?: CallBinding; result?: ResultPhase };
const calls = new AsyncLocalStorage<Scope>();

function current(registry: Registry): Scope | undefined {
  const scope = calls.getStore();
  if (!registry || scope?.registry !== registry) return;
  // Keep an admission marker: a retired loop must not fall back to the
  // live mode/UI of a subsequent bind on the very same runner.
  if (scope.loop?.channel && !scope.loop.channel.active) return { registry, loop: { key: {} } };
  return scope;
}

// Admission replaces all enclosing call phases, even on re-entry into this
// same runner. A native loop has an identity too, but no RPC capabilities.
export function runToolLoop<T>(registry: Registry, channel: ToolChannel | undefined, ui: UI | undefined, run: () => T) {
  const key = {};
  if (ui) channel?.active?.uis.set(key, ui);
  return calls.run({ registry, loop: { key, channel } }, run);
}

export function loopApplies(registry: Registry, channel: ToolChannel) {
  const loop = current(registry)?.loop;
  return loop && loop.channel === channel;
}

// A direct call can have both the owning registry and a pending model ID.
// It still cannot consume the model's prepared handoff from outside its loop.
export function modelDispatch(registry: Registry, channel: ToolChannel) {
  const scope = current(registry);
  if (scope?.loop?.channel === channel && !scope.root && !scope.result && !scope.script) return scope.loop.key;
}

// The UI and mode on ExtensionContext are live getters. Only direct SDK
// calls outside an admitted loop should consult the runner's current mode.
export function toolRpcUI(ctx: ExtensionContext) {
  const loop = current(ctx.modelRegistry)?.loop;
  return loop ? loop.channel?.active?.uis.get(loop.key) : ctx.mode === 'rpc' ? ctx.ui : undefined;
}

export function bindScriptTool(registry: Registry, script: Script) {
  const { loop, root } = current(registry) ?? {};
  return <T>(run: () => T) => calls.run({ registry, loop, root, script }, run);
}

export function inScript(registry: Registry) {
  return !!current(registry)?.script;
}

// A retained executeTool may be invoked by a later turn. Restore its
// original admission, not the caller's channel or result emission. Code
// Mode wraps its own context after Pi creates it, before the first child.
export function bindNestedCall(ctx: ExtensionContext, root: CallBinding, parent: string) {
  const { loop, script } = current(ctx.modelRegistry) ?? {};
  return <T>(run: () => T) => {
    const registry = ctx.modelRegistry; // Pi invalidates the live getter on reload.
    if (loop?.channel && !loop.channel.active) throw new Error('Cannot use a stale RPC tool context.');
    const caller = current(registry);
    const ownScript = caller?.script?.toolCallId === parent && caller.loop === loop ? caller.script : script;
    return calls.run({ registry, loop, root, script: ownScript }, run);
  };
}

export function nestedBinding(registry: Registry) {
  return current(registry)?.root;
}

export function runToolResult<T>(registry: Registry, result: ResultPhase, run: () => T) {
  return calls.run({ ...current(registry), registry, result }, run);
}

export function resultPhase(registry: Registry) {
  return current(registry)?.result;
}

export function inToolPhase(registry: Registry) {
  const scope = current(registry);
  return !!(scope?.root || scope?.result);
}

// A promoted result and a late descendant must use their captured aliases,
// not a binding from a newer reply that happened to reuse the raw ID.
export function toolObservation(ctx: ExtensionContext, raw: string) {
  const registry = ctx.modelRegistry;
  const scope = current(registry);
  const { loop, root, script } = scope ?? {};
  const binding = scope?.result?.invocation.binding;
  const promoted = !!binding && binding.raw === raw;
  let id: string;
  if (promoted) id = binding.id;
  else if (root && raw.startsWith(root.raw + '/')) id = bindDescendant(root, raw);
  else id = loop?.channel?.active?.binding(raw).id ?? raw;
  return {
    id, promoted,
    key: loop?.key ?? registry ?? ctx,
    background: !!script?.background && raw.startsWith(script.toolCallId + '/'),
  };
}

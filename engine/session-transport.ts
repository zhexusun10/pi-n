// Pi's extension mode describes its UI. A workbench TUI can still have an
// RPC owner. The public registry identifies one runner, including on reload.
import type { ExtensionContext } from './pi-compat.ts';

type Context = Pick<ExtensionContext, 'modelRegistry' | 'mode'>;
const transports = new WeakMap<Context['modelRegistry'], boolean>();

export function bindTransport(registry: Context['modelRegistry'], mode: Context['mode']) {
  transports.set(registry, mode === 'rpc');
}

export function usesRpc(ctx: Context | undefined) {
  return !!ctx && (transports.get(ctx.modelRegistry) ?? ctx.mode === 'rpc');
}

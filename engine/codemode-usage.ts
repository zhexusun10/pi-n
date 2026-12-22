// Calls to models.* bypass the nested tool ledger and need their own subtotal.
import type { ScriptJob } from './codemode-background.ts';
import type { ExtensionToolContext } from './pi-compat.ts';
import { appendToolUsage, type Usage, type UsageAPI } from './tool-usage.ts';

type Registry = ExtensionToolContext['modelRegistry'];
export interface UsageRecorder {
  addUsage(usage: Usage): void;
  readonly totalUsage: Usage | undefined;
}

export function meteredScriptContext(ctx: ExtensionToolContext, script: ScriptJob, api: UsageAPI | undefined,
  subtotal: UsageRecorder, execute: ExtensionToolContext['executeTool']) {
  const pending = new Set<Promise<unknown>>();
  let drained = false;
  let cancelled = false;

  function track<T>(call: Promise<T>) {
    pending.add(call);
    return call.finally(() => pending.delete(call));
  }

  // The VM aborts outstanding globals without awaiting their providers. A
  // cancelled response may land on either side of Pi's result snapshot.
  // Reconcile the whole model subtotal, never add it to that snapshot.
  function model<T extends { usage?: Usage }>(call: Promise<T>, signal?: AbortSignal) {
    return track(call.then(result => {
      if (result.usage) {
        // Both Pi's recorder and appendUsage retain the charge by reference.
        // A script can still mutate its own copy after this promise settles.
        const usage = structuredClone(result.usage);
        if (drained) {
          if (api) appendToolUsage(api, usage);
        } else {
          cancelled ||= !!signal?.aborted;
          subtotal.addUsage(usage);
        }
      }
      return result;
    }));
  }

  function models() {
    const registry = ctx.modelRegistry;
    if (!registry) return registry;
    const classify: Registry['classify'] = (...args) => model(registry.classify(...args), args[2]?.signal);
    const generateImages: Registry['generateImages'] = (...args) => model(registry.generateImages(...args), args[2]?.signal);
    return Object.create(registry, { classify: { value: classify }, generateImages: { value: generateImages } });
  }

  // Stop waiting after the same grace period for models and child tools.
  // The original invocation still owns charges reported after this deadline.
  async function drain() {
    if (pending.size) {
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, 2500); });
      try { await Promise.race([Promise.allSettled(pending), limit]); }
      finally { clearTimeout(timer); }
    }
    drained = true;
    const modelUsage = subtotal.totalUsage;
    if (!modelUsage) return;
    if (!script.result) {
      if (api) appendToolUsage(api, modelUsage);
    } else if (cancelled) {
      // Before result filters and message_start: nested usage is not included yet.
      script.result.usage = modelUsage;
    }
  }

  // Inherit the non-enumerable live tool list; never patch a shared registry.
  const executeTool: ExtensionToolContext['executeTool'] = (...args) => track(execute(...args));
  return Object.create(ctx, {
    executeTool: { value: executeTool }, modelRegistry: { get: models }, drain: { value: drain },
  }) as ExtensionToolContext & { drain(): Promise<void> };
}

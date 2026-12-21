import type { combineUsage, ExtensionToolContext } from './pi-compat.ts';
import type { ScriptJob } from './codemode-background.ts';
import { bindScriptTool } from './tool-scope.ts';
import { meteredScriptContext } from './codemode-usage.ts';
import type { UsageAPI } from './tool-usage.ts';

// The Code Mode adapter supplies Pi's combiner. Observing a script must
// not itself initialize a CLI, SDK or job registry.
export function scriptContext(ctx: ExtensionToolContext, script: ScriptJob, api: UsageAPI, combine: typeof combineUsage) {
  // Capture the original runner before metering wraps the model registry.
  const run = bindScriptTool(ctx.modelRegistry, script);
  return meteredScriptContext(ctx, script, api, combine, (...args) => run(() => ctx.executeTool(...args)));
}

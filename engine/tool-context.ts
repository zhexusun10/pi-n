import type { ExtensionToolContext } from './pi-compat.ts';
import type { ScriptJob } from './codemode-background.ts';
import { bindScriptTool } from './tool-scope.ts';
import { meteredScriptContext, type UsageRecorder } from './codemode-usage.ts';
import type { UsageAPI } from './tool-usage.ts';

// The adapter supplies a fresh Pi usage recorder. Observing a script must
// not itself initialize a CLI, SDK or job registry.
export function scriptContext(ctx: ExtensionToolContext, script: ScriptJob, api: UsageAPI,
  models: UsageRecorder) {
  // Capture the original runner before metering wraps the model registry.
  const run = bindScriptTool(ctx.modelRegistry, script);
  return meteredScriptContext(ctx, script, api, models, (...args) => run(() => ctx.executeTool(...args)));
}

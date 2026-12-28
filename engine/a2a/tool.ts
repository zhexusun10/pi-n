import { extensionLoaderModules, type ExtensionAPI } from '../pi-compat.ts';
import { markWorkspaceTool } from '../tool-outcome.ts';

export function a2aExtension(directory: string, bindDelegation: (pi: ExtensionAPI) => void) {
  return {
    name: 'pi-n-a2a',
    async factory(pi: ExtensionAPI) {
      bindDelegation(pi);
      const [, { VIRTUAL_MODULES }] = await extensionLoaderModules();
      const { Type } = VIRTUAL_MODULES.typebox as typeof import('typebox');
      const optionalText = Type.Optional(Type.String({ minLength: 1 }));
      pi.registerTool(markWorkspaceTool({
        name: 'a2a', label: 'A2A', exposure: 'deferred',
        description: 'List agents, inspect cards, and send or manage text tasks. ' +
          'Use subscribe for progress on a running task. On send, contextId continues a conversation; taskId resumes a paused task.',
        parameters: Type.Object({
          action: Type.Union(['list', 'card', 'send', 'tasks', 'get', 'cancel', 'subscribe'].map(name => Type.Literal(name))),
          agent: Type.Optional(Type.String({ description: 'Configured agent name, required except for list.' })),
          text: optionalText, taskId: optionalText, contextId: optionalText, pageToken: optionalText,
          messageId: Type.Optional(Type.String({ minLength: 1, description: 'Stable send ID for retries with peers that deduplicate messages.' })),
          returnImmediately: Type.Optional(Type.Boolean({ description: 'Return the task ID without waiting for completion.' })),
        }, { additionalProperties: false }),
        async execute(_id, params, signal, onUpdate) {
          const { callAgent } = await import('./client.mjs');
          const render = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: {} });
          const subscribe = (params as { action: string }).action === 'subscribe';
          return render(await callAgent(directory, params, { signal, snapshot: subscribe,
            onEvent: subscribe ? (event: unknown) => onUpdate?.(render(event)) : undefined }));
        },
      }));
    },
  };
}

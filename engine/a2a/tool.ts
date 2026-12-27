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
          'On send, contextId continues a conversation; taskId resumes a paused task.',
        parameters: Type.Object({
          action: Type.Union(['list', 'card', 'send', 'tasks', 'get', 'cancel'].map(name => Type.Literal(name))),
          agent: Type.Optional(Type.String({ description: 'Configured agent name, required except for list.' })),
          text: optionalText, taskId: optionalText, contextId: optionalText, pageToken: optionalText,
          returnImmediately: Type.Optional(Type.Boolean({ description: 'Return the task ID without waiting for completion.' })),
        }, { additionalProperties: false }),
        async execute(_id, params, signal) {
          const { callAgent } = await import('./client.mjs');
          const result = await callAgent(directory, params, { signal });
          return { content: [{ type: 'text', text: JSON.stringify(result) }], details: {} };
        },
      }));
    },
  };
}

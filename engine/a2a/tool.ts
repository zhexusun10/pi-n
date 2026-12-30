import { extensionLoaderModules, formatSize, type ExtensionAPI } from '../pi-compat.ts';
import { bashOutputFormat } from '../bash-timeout.ts';
import { saveJobLog } from '../job-log.ts';
import { projectProgress, projectReply } from './output.mjs';
import { markWorkspaceTool } from '../tool-outcome.ts';
import { actionNames, validateRequest } from './request.mjs';

type Reply = { output: string; taskId?: string; contextId?: string; state?: string; nextPageToken?: string };

export async function renderReply({ output, ...fields }: Reply, progress = false) {
  const { bashTail, clippedPreview, BASH_MAX_BYTES } = await bashOutputFormat();
  // Reserve inline metadata for ordinary handles. When large opaque IDs
  // overflow the preview, spill only those IDs, never the task's state.
  const oversized = Object.fromEntries(Object.entries(fields).filter(([key, value]) =>
    key !== 'state' && value !== undefined && Buffer.byteLength(JSON.stringify(value)) > 1024));
  const handles = JSON.stringify(oversized);
  if (handles !== '{}' && Buffer.byteLength(handles) + 1 + Buffer.byteLength(output) > BASH_MAX_BYTES) {
    for (const key of Object.keys(oversized)) delete fields[key as keyof typeof fields];
    output = handles + '\n' + (output || '(no output)');
  }
  const header = JSON.stringify(fields);
  const tail = bashTail(output);
  const file = tail.truncated && !progress ? await saveJobLog('a2a', output) : undefined;
  let visible = tail.content;
  if (file) {
    const size = tail.lastLinePartial
      ? formatSize(Buffer.byteLength(output.split('\n')[tail.totalLines - tail.outputLines])) : undefined;
    visible = clippedPreview(tail, file.fullOutputPath, size, file.fullOutputError).text;
  }
  const text = header === '{}' ? visible : visible ? header + '\n' + visible : header;
  return {
    content: [{ type: 'text' as const, text }],
    details: tail.truncated ? { truncation: tail, ...file } : {},
    structuredContent: { ...fields, output: tail.content, truncated: tail.truncated,
      ...(file?.fullOutputPath ? { full_output_path: file.fullOutputPath } : {}),
      ...(file?.fullOutputError ? { full_output_error: file.fullOutputError } : {}) },
  };
}

export function a2aExtension(directory: string, bindDelegation: (pi: ExtensionAPI) => void) {
  return {
    name: 'pi-n-a2a',
    async factory(pi: ExtensionAPI) {
      bindDelegation(pi);
      const [, { VIRTUAL_MODULES }] = await extensionLoaderModules();
      const { Type } = VIRTUAL_MODULES.typebox as typeof import('typebox');
      const text = (description: string) => Type.Optional(Type.String({ minLength: 1, description }));
      pi.registerTool(markWorkspaceTool({
        name: 'a2a', label: 'A2A', exposure: 'deferred',
        description: 'Discover remote agents, delegate text tasks, and track or cancel them. Use contextId to continue a conversation.',
        parameters: Type.Object({
          action: Type.String({ enum: actionNames }),
          agent: text('Configured name. Required except for list.'),
          text: text('Required for send: message to delegate.'),
          taskId: text('Required for get, cancel, subscribe. On send, resumes a paused task.'),
          contextId: text('Continue a conversation on send, filter tasks, or verify task context.'),
          pageToken: text('For tasks: nextPageToken from the previous page.'),
          messageId: text('For send: reuse only when retrying the same message.'),
          returnImmediately: Type.Optional(Type.Boolean({ description: 'For send: request a task ID without waiting.' })),
        }, { additionalProperties: false }),
        outputSchema: Type.Object({
          output: Type.String(), truncated: Type.Boolean(),
          full_output_path: Type.Optional(Type.String()), full_output_error: Type.Optional(Type.String()),
          taskId: Type.Optional(Type.String()), contextId: Type.Optional(Type.String()),
          state: Type.Optional(Type.String()), nextPageToken: Type.Optional(Type.String()),
        }),
        prepareArguments: validateRequest,
        async execute(_id, params, signal, onUpdate) {
          const { callAgent } = await import('./client.mjs');
          const { action } = params as { action: string };
          const subscribe = action === 'subscribe';
          const result = await callAgent(directory, params, { signal, snapshot: subscribe, historyLength: 0,
            onEvent: subscribe ? async (event: unknown) => {
              const progress = projectProgress(event);
              if (progress && onUpdate) onUpdate(await renderReply(progress, true));
            } : undefined });
          return renderReply(projectReply(action, result));
        },
      }));
    },
  };
}

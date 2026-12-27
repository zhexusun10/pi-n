// The boundary between Pi's conversational tool state and a single physical
// model request. No provider failures or endpoint preferences live here.
import { getCurrentTools, normalizeContext, type Tool } from './pi-compat.ts';
import type { ModelStream } from './pi-provider-compat.ts';

type Model = Parameters<ModelStream>[0];
type Context = Parameters<ModelStream>[1];
type Messages = Parameters<typeof getCurrentTools>[0];
export type ScriptFormat = 'text' | 'grammar' | 'function';

// context_with_system receives a detached transcript per request. Mark its
// active declaration, not a session, callback, or tool name. Pi reuses that
// declaration for cache warming; a replacement or a fresh projection is new.
const only = new WeakSet<Tool>();
export function markScriptOnly(messages: Messages) {
  const script = getCurrentTools(messages).find(tool => tool.name === 'codemode');
  if (script) only.add(script);
}

export function scriptRequest(model: Model, context: Context) {
  if (!['openai-responses', 'openai-codex-responses', 'azure-openai-responses'].includes(model.api)) return;
  const transcript = normalizeContext(context);
  const script = getCurrentTools(transcript.messages).find(tool => tool.name === 'codemode');
  if (!script || !only.has(script)) return;

  const nativeGrammar = model.compat && 'supportsOpenAIGrammarTools' in model.compat && model.compat.supportsOpenAIGrammarTools;
  // Pi uses one input mapping per name for the entire replay. A previous
  // JSON call without a script cannot be converted to a custom call.
  const raw = !!script.constrainedSampling && script.constrainedSampling.type === 'grammar' &&
    !transcript.messages.some(message => message.role === 'assistant' &&
      message.stopReason !== 'error' && message.stopReason !== 'aborted' &&
      message.content?.some(block => block.type === 'toolCall' && block.name === 'codemode' &&
        typeof block.arguments?.code !== 'string'));

  return {
    raw,
    nativeGrammar: !!nativeGrammar,
    project(format: ScriptFormat): { model: Model; context: Context } {
      // Pi builds its custom input -> { code } mapping before onPayload.
      // Change the model-wide switch only on this copy, keeping every other
      // tool in its original format, even in historical declarations.
      if (format !== 'function' && !nativeGrammar) {
        return {
          model: { ...model, compat: { ...model.compat, supportsOpenAIGrammarTools: true } },
          context: disableGrammar(transcript, 'otherTools'),
        };
      }
      if (format === 'function' && nativeGrammar) return { model, context: disableGrammar(transcript, 'codemode') };
      return { model, context };
    },
  };
}

function disableGrammar(context: Context, target: 'codemode' | 'otherTools'): Context {
  function disable(tool: Tool) {
    if (!tool.constrainedSampling || tool.constrainedSampling.type !== 'grammar') return false;
    return target === 'codemode' ? tool.name === 'codemode' : tool.name !== 'codemode';
  }
  return { messages: context.messages.map(message => {
    if (message.role !== 'system' || !message.toolsAdded?.some(disable)) return message;
    return { ...message, toolsAdded: message.toolsAdded.map(tool =>
      disable(tool) ? { ...tool, constrainedSampling: false as const } : tool) };
  }) };
}

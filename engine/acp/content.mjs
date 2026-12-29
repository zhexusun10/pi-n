import { randomUUID } from 'node:crypto';
import { jobTerminal } from '../execution-host.ts';
import { launchId, recordedJobs } from '../job-events.ts';
import { ExecutionTurn } from '../headless/turn.mjs';
import { RequestError } from '@agentclientprotocol/sdk/unstable';
import { resolveToCwd } from '../pi-storage-compat.ts';
import { bindDescendant } from '../tool-call-identity.ts';

const text = value => ({ type: 'text', text: value });
const image = ({ data, mimeType }) => ({ type: 'image', data, mimeType });

export function promptContent(blocks) {
  const parts = [], images = [];
  for (const block of blocks) {
    const resource = block.resource;
    if (block.type === 'text') parts.push(block.text);
    else if (block.type === 'image') images.push(image(block));
    else if (block.type === 'resource_link') parts.push(block.uri);
    else if (block.type === 'resource' && 'text' in resource) parts.push(`${resource.uri}\n${resource.text}`);
    else if (block.type === 'resource' && resource.mimeType?.startsWith('image/')) {
      images.push(image({ data: resource.blob, mimeType: resource.mimeType }));
    } else throw RequestError.invalidParams(undefined, 'Unsupported ACP attachment');
  }
  const message = parts.join('\n');
  if (!message.trim() && !images.length) throw RequestError.invalidParams(undefined, 'Empty prompt');
  return { message, images };
}

// Shell searches stay execute calls: permissions must cover the entire command.
const kinds = new Map([['read', 'read'], ['edit', 'edit'], ['write', 'edit'], ['bash', 'execute'],
  ['powershell', 'execute'], ['grep', 'search'], ['find', 'search'],
  ['web_search', 'search'], ['tool_search', 'search'], ['web_fetch', 'fetch']]);

export function toolCall(cwd, toolCallId, name, args) {
  const kind = kinds.get(name) ?? 'other';
  // Use Pi's own @file, ~, file:// and Windows path rules for both live and
  // replayed locations. Invalid arguments still need a failed tool card.
  let file;
  if (typeof args?.path === 'string') {
    try { file = resolveToCwd(args.path, cwd); } catch { /* Pi reports the path error. */ }
  }
  const detail = args?.command ?? args?.pattern ?? args?.path ?? args?.query;
  const title = typeof detail === 'string' ? `${name}: ${detail.slice(0, 256)}` : name;
  return { toolCallId, name, title, kind, rawInput: args,
    ...(file ? { locations: [{ path: file }] } : {}) };
}

function toolResult(toolCallId, result, status, call) {
  const content = [];
  for (const block of result?.content ?? []) {
    if (block.type === 'text') content.push({ type: 'content', content: text(block.text) });
    if (block.type === 'image') {
      // Native Compile previews omit the bytes. A snapshot ID is neither
      // displayable image data nor a client-accessible resource.
      content.push({ type: 'content', content: block.omitted ? text('[Image omitted]') : image(block) });
    }
  }
  const details = result?.details;
  // Only the tracked write tool's exclusive create proves the file had no
  // previous contents. Never manufacture a full-file diff for an overwrite.
  if (status === 'completed' && details?.piNCreatedFile && call?.name === 'write' &&
      !call.argsTruncated && call.locations?.length && typeof call.rawInput?.content === 'string') {
    content.push({ type: 'diff', path: call.locations[0].path, oldText: null, newText: call.rawInput.content });
  } else if (typeof details?.diff === 'string') content.push({ type: 'content', content: text(details.diff) });
  // Extension details may include internal state. Only publish displayable tool output.
  return { sessionUpdate: 'tool_call_update', toolCallId, status, content,
    ...(Number.isInteger(details?.exitCode) ? { rawOutput: { exitCode: details.exitCode } } : {}) };
}

function backgroundResult(id, terminal, v2) {
  if (!terminal) return toolResult(id, undefined, 'failed');
  const status = v2 && terminal.status === 'stopped' ? 'cancelled' : terminal.isError ? 'failed' : 'completed';
  return toolResult(id, { content: [text(terminal.text)], details: { exitCode: terminal.exitCode } }, status);
}

// An extension can replace the displayed body after the execution verdict.
// Do not report another terminal transition, live or on replay.
function replacementBody(message) {
  const { content } = toolResult(message.toolCallId, message);
  return { sessionUpdate: 'tool_call_update', toolCallId: message.toolCallId, content };
}

function messageChunk(type, messageId, content) {
  return { sessionUpdate: `${type}_chunk`, messageId, content };
}

// Pi persists nested executions on the parent, not as separate tool results.
// Replay their recorded inputs and status, never invent output or a file diff.
function* replayNested(cwd, message, parentId) {
  const children = message.nestedCalls?.calls;
  if (!Array.isArray(children) || typeof message.toolCallId !== 'string' || !message.toolCallId) return;
  const binding = { raw: message.toolCallId, id: parentId };
  const seen = new Set();
  for (const child of children.slice(0, 256)) {
    if (typeof child?.id !== 'string' || !child.id.startsWith(binding.raw + '/') ||
        !/^\d+(?:\/\d+)*$/.test(child.id.slice(binding.raw.length + 1)) ||
        typeof child.name !== 'string' || !['ok', 'error', 'unfinished'].includes(child.status) || seen.has(child.id)) continue;
    seen.add(child.id);
    const id = bindDescendant(binding, child.id);
    const call = toolCall(cwd, id, child.name, child.arguments);
    yield { sessionUpdate: 'tool_call', status: 'in_progress', ...call };
    const error = child.status === 'error' && typeof child.error === 'string' ? { content: [text(child.error)] } : undefined;
    yield toolResult(id, error, child.status === 'ok' ? 'completed' : 'failed', call);
  }
}

// Replay only the active branch, including entries before the last compaction.
// Do not re-run commands, approvals or tools while importing a thread.
export function* replay(cwd, messages, v2 = false) {
  const calls = new Map();
  const jobs = recordedJobs(messages);
  const pending = new Map();
  for (const [index, entry] of messages.entries()) {
    const { id: entryId, message } = entry;
    if (entry.type === 'custom') {
      if (pending.has(index)) yield pending.get(index);
      continue;
    }
    const id = message.piNAcpMessageId ?? entryId;
    if (message.role === 'toolResult') {
      if (message.piNResultBody) {
        yield replacementBody(message);
        continue;
      }
      let call = calls.get(message.toolCallId);
      if (!call && message.parentToolCallId) {
        // Compile records child executions with their own result bodies.
        call = toolCall(cwd, message.toolCallId, message.toolName, message.piNAcpArguments);
        yield { sessionUpdate: 'tool_call', status: 'in_progress', ...call };
        if (message.argsTruncated) call.argsTruncated = true;
      }
      const parentId = call?.toolCallId ?? message.toolCallId;
      yield* replayNested(cwd, message, parentId);
      calls.delete(message.toolCallId);
      const jobId = launchId(message);
      if (jobId) {
        const job = jobs.get(jobId);
        if (job?.receipt !== message) continue;
        // Keep the launch's display alias even if another reply reuses its
        // raw ID before this job finishes.
        const result = backgroundResult(parentId, job.terminal, v2);
        if (job.endIndex > index) pending.set(job.endIndex, result);
        else yield result;
        continue;
      }
      const status = v2 && message.piNAcpCancelled ? 'cancelled' : message.isError ? 'failed' : 'completed';
      yield toolResult(parentId, message, status, call);
      continue;
    }
    if (!['user', 'assistant'].includes(message.role)) continue;
    const role = message.role === 'user' ? 'user_message' : 'agent_message';
    const aliases = new Map(message.piNToolIds);
    const blocks = typeof message.content === 'string' ? [text(message.content)] : message.content;
    for (const block of blocks) {
      if (block.type === 'text') yield messageChunk(role, id, text(block.text));
      if (block.type === 'image') yield messageChunk(role, id, image(block));
      if (block.type === 'thinking' && block.thinking) yield messageChunk('agent_thought', id, text(block.thinking));
      if (block.type === 'toolCall' && !['error', 'aborted'].includes(message.stopReason)) {
        const call = toolCall(cwd, aliases.get(block.id) ?? block.id, block.name, block.arguments);
        calls.set(block.id, block.argsTruncated ? { ...call, argsTruncated: true } : call);
        yield { sessionUpdate: 'tool_call', status: 'in_progress', ...call };
      }
    }
  }
  // No tool can still be running when the idle transcript is replayed.
  // A lost worker may never have persisted a terminal message.
  for (const call of calls.values()) yield toolResult(call.toolCallId, undefined, 'failed');
}

export class Turn extends ExecutionTurn {
  streamed = new Set();
  calls = new Map();

  // The worker registers a job before either the launch receipt or the
  // terminal arrives. Keep its identity even if the receipt arrives last.
  jobs = new Map();

  *finishCalls(intermediate = false) {
    for (const [id, call] of this.calls) {
      if (intermediate && this.backgroundActive && call.started) continue;
      this.calls.delete(id);
      yield toolResult(id, undefined, 'failed');
    }
  }

  *updates(cwd, event) {
    const { type, message, assistantMessageEvent: delta, toolCallId } = event;
    this.observe(event);
    if (type === 'message_start' && message.role === 'assistant') {
      this.messageId = randomUUID();
      this.streamed.clear();
    } else if (type === 'message_update' && delta.type === 'toolcall_start') {
      // Pi names a call before streaming its arguments. Announce it once,
      // but never display partial JSON or use it for a permission decision.
      if (!delta.id || !delta.toolName || this.calls.has(delta.id)) return;
      const call = toolCall(cwd, delta.id, delta.toolName);
      this.calls.set(delta.id, call);
      yield { sessionUpdate: 'tool_call', status: 'pending', ...call };
    } else if (type === 'message_update' && ['text_delta', 'thinking_delta'].includes(delta.type)) {
      if (!delta.delta) return;
      this.streamed.add(delta.contentIndex);
      const role = delta.type === 'text_delta' ? 'agent_message' : 'agent_thought';
      yield messageChunk(role, this.messageId, text(delta.delta));
    } else if (type === 'message_end' && message.role === 'assistant') {
      for (const [index, block] of message.content.entries()) {
        if (!block || this.streamed.has(index)) continue;
        if (block.type === 'text') yield messageChunk('agent_message', this.messageId, text(block.text));
        if (block.type === 'thinking' && block.thinking) yield messageChunk('agent_thought', this.messageId, text(block.thinking));
        if (block.type === 'image') yield messageChunk('agent_message', this.messageId, image(block));
      }
    } else if (type === 'message_end' && message.role === 'toolResult' && message.piNResultBody) {
      yield replacementBody(message);
    } else if (type === 'tool_execution_start') {
      // Nested tools and providers without streamed IDs can start here.
      const sessionUpdate = this.calls.has(toolCallId) ? 'tool_call_update' : 'tool_call';
      const call = toolCall(cwd, toolCallId, event.toolName, event.args);
      this.calls.set(toolCallId, { ...call, started: true,
        parentToolCallId: event.parentToolCallId, argsTruncated: event.argsTruncated });
      yield { sessionUpdate, status: 'in_progress', ...call };
    } else if (type === 'tool_execution_update') {
      yield toolResult(toolCallId, event.partialResult, 'in_progress');
    } else if (type === 'pi_n_bash_jobs' && event.jobId && this.calls.get(toolCallId)?.name === event.toolName) {
      this.jobs.set(toolCallId, event.jobId);
    } else if (type === 'pi_n_bash_result') {
      const terminal = jobTerminal(event);
      if (!terminal || this.jobs.get(toolCallId) !== terminal.jobId || this.calls.get(toolCallId)?.name !== terminal.toolName) return;
      this.calls.delete(toolCallId);
      yield backgroundResult(toolCallId, terminal, false);
    } else if (type === 'tool_execution_end') {
      if (this.jobs.has(toolCallId)) return;
      yield toolResult(toolCallId, event.result, event.isError ? 'failed' : 'completed', this.calls.get(toolCallId));
      this.calls.delete(toolCallId);
    } else if (type === 'extension_ui_request' && event.method === 'notify') {
      yield messageChunk('agent_message', randomUUID(), text(event.message));
    } else if (type === 'turn_end' || type === 'agent_settled') {
      // Aborted or retried streams need not reach tool_execution_start/end.
      yield* this.finishCalls(true);
    }
  }
}

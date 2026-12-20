import { randomUUID } from 'node:crypto';
import type { AgentSessionEvent, SessionManager } from './pi-compat.ts';

type Assistant = Extract<Extract<AgentSessionEvent, { type: 'message_end' }>['message'], { role: 'assistant' }>;

// Each reply owns new binding objects, even if a provider restarts its
// counter. Valid protocol IDs stay intact; only display/evidence IDs span turns.
export type CallBinding = Readonly<{ raw: string; id: string }>;

export function bindDescendant(binding: CallBinding, id: string) {
  if (id === binding.raw) return binding.id;
  return id.startsWith(binding.raw + '/') ? binding.id + id.slice(binding.raw.length) : id;
}

export function projectCalls<T>(details: T, binding: CallBinding): T {
  if (!details || typeof details !== 'object' || !('calls' in details) || !Array.isArray(details.calls)) return details;
  return { ...details, calls: details.calls.map(call => typeof call?.id === 'string'
    ? { ...call, id: bindDescendant(binding, call.id) } : call) };
}

export class ToolCallIds {
  private readonly seen = new Set<string>();
  private readonly reply = new Map<string, CallBinding>();
  private slots?: Map<string, Map<number, string>>;
  // All session subscribers receive the same event. Allocate its IDs once.
  private readonly projected = new WeakMap<AgentSessionEvent, AgentSessionEvent>();

  constructor(manager: SessionManager) {
    for (const entry of manager.getBranch?.() ?? []) {
      if (entry.type !== 'message' || entry.message.role !== 'assistant') continue;
      for (const part of entry.message.content) if (part.type === 'toolCall') this.seen.add(part.id);
    }
  }

  // Pi's pending calls and nested recorders are both keyed by dispatch ID.
  // Repair only a collision *within* one reply, before Pi stores or executes
  // it. Stream deltas and the final block share the same replacement.
  beginReply() {
    this.reply.clear();
    this.slots = new Map();
  }

  private streamId(raw: string, index: number) {
    if (!this.slots || !raw) return this.allocate(raw);
    let positions = this.slots.get(raw);
    if (!positions) this.slots.set(raw, positions = new Map());
    let id = positions.get(index);
    if (!id) {
      id = positions.size ? randomUUID() : raw;
      positions.set(index, id);
    }
    return this.allocate(id);
  }

  prepareReply(message: Assistant) {
    const slots = this.slots;
    this.slots = undefined;
    // Earlier message_end extensions may have removed text or reasoning
    // blocks. Match the nth occurrence of a raw ID, not its old array index.
    const occurrences = new Map<string, Iterator<string>>();
    slots?.forEach((positions, raw) => occurrences.set(raw, positions.values()));
    const seen = new Set<string>();
    const content = message.content.map(part => {
      if (part.type !== 'toolCall') return part;
      const raw = part.id;
      const streamed = occurrences.get(raw)?.next().value;
      const id = raw && !seen.has(raw) ? raw : streamed && !seen.has(streamed) ? streamed : randomUUID();
      seen.add(id);
      this.allocate(id);
      return id === raw ? part : { ...part, id };
    });
    if (content.some((part, i) => part !== message.content[i])) return { ...message, content };
  }

  allocate(raw: string) {
    if (!raw) return raw;
    const binding = this.reply.get(raw);
    if (binding) return binding.id;
    // Reserve the /<ordinal> suffix for Pi's nested tool calls.
    const id = this.seen.has(raw) || /\/\d+$/.test(raw) ? randomUUID() : raw;
    this.seen.add(id);
    this.reply.set(raw, { raw, id });
    return id;
  }

  binding(id: string): CallBinding {
    const direct = this.reply.get(id);
    if (direct) return direct;
    let root = id;
    while (/\/\d+$/.test(root)) {
      root = root.slice(0, root.lastIndexOf('/'));
      const parent = this.reply.get(root);
      if (parent) return { raw: id, id: bindDescendant(parent, id) };
    }
    return { raw: id, id };
  }

  project(event: AgentSessionEvent, script?: CallBinding): AgentSessionEvent {
    const cached = this.projected.get(event);
    if (cached) return cached;
    const result = this.map(event, script);
    this.projected.set(event, result);
    return result;
  }

  private map(event: AgentSessionEvent, script?: CallBinding): AgentSessionEvent {
    if (event.type === 'message_update') {
      const delta = event.assistantMessageEvent;
      if (delta.type === 'toolcall_start') {
        const part = delta.partial.content[delta.contentIndex];
        if (part?.type !== 'toolCall') return event;
        const id = this.streamId(part.id, delta.contentIndex);
        if (id === part.id) return event;
        const content = delta.partial.content.slice();
        content[delta.contentIndex] = { ...part, id };
        return { ...event, assistantMessageEvent: { ...delta, partial: { ...delta.partial, content } } };
      }
      if (delta.type === 'toolcall_end') {
        const id = this.streamId(delta.toolCall.id, delta.contentIndex);
        if (id !== delta.toolCall.id) return { ...event, assistantMessageEvent: {
          ...delta, toolCall: { ...delta.toolCall, id },
        } };
      }
    }
    if (event.type === 'message_start' || event.type === 'message_end') {
      const message = event.message;
      if (message.role === 'assistant') {
        if (event.type === 'message_start') this.reply.clear();
        const content = message.content.map((part, index) => {
          if (part.type !== 'toolCall') return part;
          const id = this.streamId(part.id, index);
          return id === part.id ? part : { ...part, id };
        });
        if (content.some((part, i) => part !== message.content[i])) return { ...event, message: { ...message, content } };
      } else if (message.role === 'toolResult') {
        const binding = this.binding(message.toolCallId);
        if (binding.id !== message.toolCallId) return { ...event, message: {
          ...message, toolCallId: binding.id, nestedCalls: projectCalls(message.nestedCalls, binding),
          details: message.toolName === 'codemode' ? projectCalls(message.details, binding) : message.details,
        } };
      }
    }
    if (event.type === 'tool_execution_start' || event.type === 'tool_execution_update' || event.type === 'tool_execution_end') {
      const raw = event.toolCallId;
      const binding = script ?? this.binding(raw);
      const id = bindDescendant(binding, raw);
      if (id === raw) return event;
      const parent = event.parentToolCallId;
      const mapped = { ...event, toolCallId: id, ...(parent ? {
        parentToolCallId: script ? bindDescendant(script, parent) : this.binding(parent).id,
      } : {}) };
      if (mapped.type === 'tool_execution_end' && mapped.toolName === 'codemode') {
        mapped.result = { ...mapped.result, details: projectCalls(mapped.result?.details, binding) };
      }
      // The file-based Planner transport hashes the ID passed to execute().
      if (mapped.type === 'tool_execution_start' && (mapped.toolName === 'read_graph' || mapped.toolName === 'edit_graph')) {
        return Object.assign(mapped, { piNNativeToolCallId: raw });
      }
      return mapped;
    }
    return event;
  }
}

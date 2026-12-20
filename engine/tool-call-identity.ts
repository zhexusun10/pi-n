import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { AgentSessionEvent, SessionManager } from './pi-compat.ts';

type Message = Extract<AgentSessionEvent, { type: 'message_end' }>['message'];
type Assistant = Extract<Message, { role: 'assistant' }>;
type Stream = Extract<AgentSessionEvent, { type: 'message_start' | 'message_update' }>;
type Call = Extract<Assistant['content'][number], { type: 'toolCall' }>;

// raw is Pi's dispatch ID after any in-reply repair. Each reply owns new
// binding objects; only display/evidence IDs span turns.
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

function mapCallIds(message: Assistant, map: (raw: string, index: number) => string): Assistant | undefined {
  let content: Assistant['content'] | undefined;
  // Pi normalizes missing content from untyped extensions after message_end.
  if (!Array.isArray(message.content)) return;
  for (const [index, part] of message.content.entries()) {
    if (part?.type !== 'toolCall') continue;
    const id = map(part.id, index);
    if (id !== part.id) {
      content ??= message.content.slice();
      content[index] = { ...part, id };
    }
  }
  if (content) return { ...message, content };
}

export class ToolCallIds {
  private readonly seen = new Set<string>();
  private reply = new Map<string, CallBinding>();
  private slots?: Map<number, CallBinding>;
  private readonly originals = new Map<string, Call>();
  // All session subscribers receive the same event. Allocate its IDs once.
  private readonly projected = new WeakMap<AgentSessionEvent, AgentSessionEvent>();
  // agent_end can contain several replies using the same native ID.
  private readonly displayed = new WeakMap<Message, Message>();

  constructor(manager: SessionManager) {
    for (const entry of manager.getBranch?.() ?? []) {
      if (entry.type !== 'message' || entry.message.role !== 'assistant') continue;
      for (const part of entry.message.content) if (part.type === 'toolCall') this.seen.add(part.id);
      const aliases = (entry.message as Assistant & { piNToolIds?: unknown }).piNToolIds;
      if (Array.isArray(aliases)) for (const pair of aliases) {
        if (Array.isArray(pair) && typeof pair[1] === 'string') this.seen.add(pair[1]);
      }
    }
  }

  private reserve(candidate: string, slot?: CallBinding): CallBinding {
    const raw = candidate && !this.reply.has(candidate) ? candidate : randomUUID();
    // Reserve the /<ordinal> suffix for Pi's nested tool calls.
    const id = slot?.id ?? (this.seen.has(raw) || /\/\d+$/.test(raw) ? randomUUID() : raw);
    this.seen.add(id);
    const binding = slot?.raw === raw ? slot : { raw, id };
    this.reply.set(raw, binding);
    return binding;
  }

  // The runner sees each event before any session subscribers. Allocate at
  // that boundary even for a headless session. Only the display uses aliases
  // for IDs reused across turns; never send those aliases back to the provider.
  stream(event: Stream, display: boolean): Stream {
    if (event.message.role !== 'assistant') return event;
    if (!display && event.type === 'message_start') {
      this.reply.clear();
      this.slots = new Map();
    }
    const slots = this.slots ??= new Map();
    const project = (raw: string, index: number) => {
      let slot = slots.get(index);
      if (!slot) slots.set(index, slot = this.reserve(raw));
      return display ? slot.id : slot.raw;
    };
    const message = mapCallIds(event.message, project);
    if (event.type === 'message_start') return message ? { ...event, message } : event;

    // A delta carries up to three views of the same call. Keep earlier calls
    // in cumulative partials stable too, without editing the provider's arrays.
    const delta = event.assistantMessageEvent;
    let mapped = delta;
    if ('partial' in delta) {
      const partial = delta.partial.content === event.message.content
        ? message && { ...delta.partial, content: message.content }
        : mapCallIds(delta.partial, project);
      if (partial) mapped = { ...delta, partial };
      if (mapped.type === 'toolcall_end') {
        const id = project(mapped.toolCall.id, mapped.contentIndex);
        if (id !== mapped.toolCall.id) mapped = { ...mapped, toolCall: { ...mapped.toolCall, id } };
      }
    }
    if (!message && mapped === delta) return event;
    return { ...event, message: message ?? event.message, assistantMessageEvent: mapped };
  }

  // Pi keys pending calls and nested scopes by native dispatch ID. A model
  // call cannot also occupy a sibling's generated child slot (e.g. x and x/1).
  private repair(message: Assistant, match: (raw: string, index: number) => CallBinding | undefined | null) {
    this.reply = new Map();
    if (!Array.isArray(message.content)) return;
    const roots = new Set<string>();
    for (const block of message.content) if (block?.type === 'toolCall') roots.add(block.id);
    return mapCallIds(message, (raw, index) => {
      const slot = match(raw, index);
      // A conflicting extension copy must not reserve the original's raw
      // dispatch ID, even if the copy appears before the surviving block.
      if (slot === null) return this.reserve('').raw;
      let parent = raw;
      while (/\/[1-9]\d*$/.test(parent)) {
        parent = parent.slice(0, parent.lastIndexOf('/'));
        if (roots.has(parent)) return this.reserve('', slot).raw;
      }
      // Keep a late provider ID when possible, and the original stream alias
      // even if that provider started with a missing or duplicate ID.
      const candidate = raw && !this.reply.has(raw) ? raw : slot?.raw;
      return this.reserve(candidate ?? '', slot).raw;
    });
  }

  prepareReply(message: Assistant) {
    const slots = this.slots;
    this.slots = undefined;
    const repaired = this.repair(message, (_, index) => slots?.get(index));
    this.originals.clear();
    const content = (repaired ?? message).content;
    if (Array.isArray(content)) {
      for (const part of content) if (part?.type === 'toolCall') this.originals.set(part.id, part);
    }
    return repaired;
  }

  finalizeReply(message: Assistant) {
    const prepared = this.reply;
    // A unique dispatch ID survives arbitrary edits. For collisions, reserve
    // the original block first, or its unique unchanged clone. If multiple
    // changed copies are indistinguishable, don't attribute one by position.
    const candidates = new Map<string, number[]>();
    const content = Array.isArray(message.content) ? message.content : [];
    for (const [index, part] of content.entries()) {
      if (part?.type !== 'toolCall' || !prepared.has(part.id)) continue;
      const positions = candidates.get(part.id);
      if (positions) positions.push(index);
      else candidates.set(part.id, [index]);
    }
    const copies = new Set<number>();
    for (const [id, positions] of candidates) {
      if (positions.length < 2) continue;
      const original = this.originals.get(id);
      let keep = positions.find(i => content[i] === original);
      if (keep === undefined) {
        const matches = positions.filter(i => isDeepStrictEqual(content[i], original));
        if (matches.length === 1) keep = matches[0];
      }
      for (const i of positions) if (i !== keep) copies.add(i);
    }
    this.originals.clear();
    return this.repair(message, (raw, index) => copies.has(index) ? null : prepared.get(raw));
  }

  // Commit aliases after every extension has edited the reply. ACP, forks
  // and the live stream all use the same binding; provider pairs stay raw.
  aliases() {
    return [...this.reply.values()].flatMap(({ raw, id }) => raw === id ? [] : [[raw, id]]);
  }

  allocate(raw: string) {
    return raw && (this.reply.get(raw) ?? this.reserve(raw)).id;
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
    if (event.type === 'message_end' && result.type === 'message_end' && event.message !== result.message) {
      this.displayed.set(event.message, result.message);
    }
    this.projected.set(event, result);
    return result;
  }

  private map(event: AgentSessionEvent, script?: CallBinding): AgentSessionEvent {
    if (event.type === 'message_update' || (event.type === 'message_start' && event.message.role === 'assistant')) {
      return this.stream(event, true);
    }
    if (event.type === 'message_start' || event.type === 'message_end') {
      const message = event.message;
      if (message.role === 'assistant') {
        const mapped = mapCallIds(message, raw => this.allocate(raw));
        if (mapped) return { ...event, message: mapped };
      } else if (message.role === 'toolResult') {
        const binding = this.binding(message.toolCallId);
        if (binding.id !== message.toolCallId) return { ...event, message: {
          ...message, toolCallId: binding.id, nestedCalls: projectCalls(message.nestedCalls, binding),
          details: message.toolName === 'codemode' ? projectCalls(message.details, binding) : message.details,
        } };
      }
    }
    if (event.type === 'turn_end') {
      const message = this.displayed.get(event.message) ?? event.message;
      const toolResults = event.toolResults.map(m => {
        const display = this.displayed.get(m);
        return display?.role === 'toolResult' ? display : m;
      });
      return { ...event, message, toolResults };
    }
    if (event.type === 'agent_end') {
      return { ...event, messages: event.messages.map(m => this.displayed.get(m) ?? m) };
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
      if (mapped.toolName === 'codemode') {
        if (mapped.type === 'tool_execution_update' && mapped.partialResult) {
          mapped.partialResult = { ...mapped.partialResult, details: projectCalls(mapped.partialResult.details, binding) };
        } else if (mapped.type === 'tool_execution_end') {
          mapped.result = { ...mapped.result, details: projectCalls(mapped.result?.details, binding) };
        }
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

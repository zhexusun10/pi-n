import { randomUUID } from 'node:crypto';
import { Task, TaskArtifactUpdateEvent, TaskStatusUpdateEvent } from '@a2a-js/sdk';
import { AgentEvent } from '@a2a-js/sdk/server';
import { TaskNotCancelableError } from '@a2a-js/sdk/errors';
import { turnFailureData } from '../headless/result.mjs';

const timestamp = () => new Date().toISOString();

function failureMessage(error) {
  const data = turnFailureData(error);
  switch (data?.code) {
    case 'publication_failed':
      return 'Compile write-back failed. After fixing the cause locally, send /retry-publication as a single text part with the same contextId.';
    case 'tool_failed':
      return 'Piⁿ tool failed without a final reply.';
    default:
      return 'Piⁿ execution failed. Check the local model, worker and runtime configuration.';
  }
}

export class Executor {
  queue = new Map();

  constructor(run, store, capacity) {
    this.run = run;
    this.store = store;
    this.capacity = capacity;
  }

  async cancelTask(id) {
    if (this.active?.id === id) return this.active.controller.abort();
    const entry = this.queue.get(id);
    if (!entry) throw new TaskNotCancelableError('Task is not running');
    this.queue.delete(id);
    entry.ready.resolve(false);
  }

  async shutdown() {
    this.stopping = true;
    for (const entry of this.queue.values()) entry.ready.resolve(false);
    this.queue.clear();
    this.active?.controller.abort();
    await this.active?.done.promise;
  }

  async execute({ taskId, contextId, userMessage }, bus) {
    const ids = { taskId, contextId };
    const status = (state, text, metadata) => {
      const message = text && { ...ids, role: 'ROLE_AGENT', messageId: randomUUID(), parts: [{ text }] };
      bus.publish(AgentEvent.statusUpdate(TaskStatusUpdateEvent.fromJSON({
        ...ids, status: { state, timestamp: timestamp(), message }, metadata,
      })));
    };
    const rejectBusy = () => status('TASK_STATE_REJECTED', 'Piⁿ workspace is busy. Retry later with a new messageId.');
    const submitted = {
      ...Task.fromJSON({ id: taskId, contextId, status: { state: 'TASK_STATE_SUBMITTED', timestamp: timestamp() } }),
      history: [userMessage],
    };
    this.store.admit(submitted, userMessage.messageId);
    bus.publish(AgentEvent.task(submitted));
    // Admission and execution are distinct. A queued task has a durable
    // receipt but cannot claim a session, run hooks or change files yet.
    const entry = { id: taskId, controller: new AbortController(), done: Promise.withResolvers() };
    if (this.stopping || (this.active && this.queue.size >= this.capacity)) {
      return rejectBusy();
    }
    if (this.active) {
      entry.ready = Promise.withResolvers();
      this.queue.set(taskId, entry);
      if (!await entry.ready.promise) return status('TASK_STATE_CANCELED');
    } else this.active = entry;
    const { controller } = entry;
    const { signal } = controller;
    // The SDK retains each status message. Bound the history separately
    // from the final answer so long jobs remain retrievable.
    let notices = 0;
    const progress = (text, metadata) => {
      if (signal.aborted) return;
      const preview = text.length > 1000 ? text.slice(0, 1000) + '…' : text;
      status('TASK_STATE_WORKING', notices++ < 256 ? preview : undefined, metadata);
    };
    const artifactId = randomUUID();
    let buffer = '', append = false, timer, bytes = 0;
    const flush = lastChunk => {
      clearTimeout(timer);
      timer = undefined;
      if (signal.aborted) return;
      bus.publish(AgentEvent.artifactUpdate(TaskArtifactUpdateEvent.fromJSON({
        ...ids, append, lastChunk,
        artifact: { artifactId, name: 'answer', parts: [{ text: buffer, mediaType: 'text/plain' }] },
      })));
      append = true;
      buffer = '';
    };
    // Coalesce provider deltas: the SDK snapshots the accumulated artifact
    // on each event. Keep the first chunk live, even for a long-running turn.
    const emit = text => {
      if (signal.aborted || !text) return;
      bytes += Buffer.byteLength(text);
      if (bytes > 1024 * 1024) return controller.abort();
      buffer += text;
      if (!append) flush(false);
      else timer ??= setTimeout(() => flush(false), 150);
    };
    try {
      status('TASK_STATE_WORKING');
      const text = userMessage.parts.map(part => part.content.value).join('\n');
      signal.throwIfAborted();
      this.store.assertWritable();
      const result = await this.run({ contextId, text, singlePart: userMessage.parts.length === 1,
        signal, emit, progress, store: this.store });
      signal.throwIfAborted();
      if (result?.stopReason === 'busy') return rejectBusy();
      if (result?.stopReason === 'cancelled') return status('TASK_STATE_CANCELED');
      if (result?.stopReason === 'error') return status('TASK_STATE_FAILED', failureMessage(result.error));
      // Neither a resolved runner promise nor a streamed chunk alone
      // proves that the turn delivered an answer.
      if (result?.stopReason !== 'end_turn' || !bytes) throw new Error('Incomplete text result');
      flush(true);
      status('TASK_STATE_COMPLETED', undefined, result.usage && { usage: result.usage });
    } catch {
      // Provider exceptions can contain request bodies, keys and local paths.
      if (bytes > 1024 * 1024) status('TASK_STATE_FAILED', 'Piⁿ response exceeds 1 MiB.');
      else if (signal.aborted) status('TASK_STATE_CANCELED');
      else status('TASK_STATE_FAILED', failureMessage());
    } finally {
      clearTimeout(timer);
      this.active = this.queue.values().next().value;
      if (this.active) {
        this.queue.delete(this.active.id);
        this.active.ready.resolve(true);
      }
      entry.done.resolve();
    }
  }
}

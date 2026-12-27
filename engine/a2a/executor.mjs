import { randomUUID } from 'node:crypto';
import { Task, TaskArtifactUpdateEvent, TaskState, TaskStatusUpdateEvent } from '@a2a-js/sdk';
import { AgentEvent, InMemoryTaskStore } from '@a2a-js/sdk/server';
import { TaskNotCancelableError } from '@a2a-js/sdk/errors';
import { turnFailureData } from '../acp/result.mjs';

// One listener = one authenticated principal. Retain a bounded task window;
// let the SDK own its cursor, filters and history semantics.
export class TaskWindow {
  tasks = new Map();

  async load(id) {
    return structuredClone(this.tasks.get(id));
  }

  async save(task) {
    const stored = structuredClone(task);
    // Our single text artifact is sent in chunks. Preserve those boundaries
    // on SSE only, not as separate (sometimes empty) parts in task snapshots.
    const answer = stored.artifacts[0];
    if (answer?.parts.length > 1) {
      const [part] = answer.parts;
      part.content.value = answer.parts.map(p => p.content.value).join('');
      answer.parts = [part];
    }
    this.tasks.set(task.id, stored);
    if (this.tasks.size > 128) {
      for (const [id, item] of this.tasks) {
        if (item.status.state === TaskState.TASK_STATE_WORKING || item.status.state === TaskState.TASK_STATE_SUBMITTED) continue;
        this.tasks.delete(id);
        break;
      }
    }
  }

  /** @returns {Promise<import('@a2a-js/sdk').ListTasksResponse>} */
  async list(params, context) {
    const snapshot = new InMemoryTaskStore();
    for (const task of this.tasks.values()) await snapshot.save(task, context);
    return snapshot.list(params, context);
  }
}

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
  constructor(run) {
    this.run = run;
  }

  async cancelTask(id) {
    if (this.active?.id !== id) throw new TaskNotCancelableError('Task is not running');
    this.active.controller.abort();
  }

  async shutdown() {
    this.stopping = true;
    this.active?.controller.abort();
    await this.active?.done;
  }

  async execute({ taskId, contextId, userMessage }, bus) {
    const ids = { taskId, contextId };
    const status = (state, text) => {
      const message = text && { ...ids, role: 'ROLE_AGENT', messageId: randomUUID(), parts: [{ text }] };
      bus.publish(AgentEvent.statusUpdate(TaskStatusUpdateEvent.fromJSON({
        ...ids, status: { state, timestamp: timestamp(), message },
      })));
    };
    bus.publish(AgentEvent.task({
      ...Task.fromJSON({ id: taskId, contextId, status: { state: 'TASK_STATE_SUBMITTED', timestamp: timestamp() } }),
      history: [userMessage],
    }));
    // No overlapping writes to a shared working directory, even across contexts.
    if (this.active || this.stopping) {
      status('TASK_STATE_REJECTED', 'Piⁿ workspace is busy. Retry later.');
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const done = Promise.withResolvers();
    this.active = { id: taskId, controller, done: done.promise };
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
      const result = await this.run({ contextId, text, singlePart: userMessage.parts.length === 1, signal, emit });
      signal.throwIfAborted();
      if (result?.stopReason === 'cancelled') return status('TASK_STATE_CANCELED');
      if (result?.stopReason === 'error') return status('TASK_STATE_FAILED', failureMessage(result.error));
      // Neither a resolved runner promise nor a streamed chunk alone
      // proves that the turn delivered an answer.
      if (result?.stopReason !== 'end_turn' || !bytes) throw new Error('Incomplete text result');
      flush(true);
      status('TASK_STATE_COMPLETED');
    } catch {
      // Provider exceptions can contain request bodies, keys and local paths.
      if (bytes > 1024 * 1024) status('TASK_STATE_FAILED', 'Piⁿ response exceeds 1 MiB.');
      else if (signal.aborted) status('TASK_STATE_CANCELED');
      else status('TASK_STATE_FAILED', failureMessage());
    } finally {
      clearTimeout(timer);
      this.active = undefined;
      done.resolve();
    }
  }
}

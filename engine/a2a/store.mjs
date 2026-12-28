import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Message, Task, TaskState } from '@a2a-js/sdk';
import { InMemoryTaskStore } from '@a2a-js/sdk/server';
import { RequestMalformedError } from '@a2a-js/sdk/errors';
import { resolveAgentDir } from '../agent-dir.mjs';
import { claimWriter } from '../headless/lease.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// The task status is authoritative. The SQLite flag is only its recovery
// index and must agree on admission, checkpoint and load.
function activity(state) {
  switch (state) {
    case TaskState.TASK_STATE_WORKING:
    case TaskState.TASK_STATE_SUBMITTED: return 1;
    case TaskState.TASK_STATE_COMPLETED:
    case TaskState.TASK_STATE_CANCELED:
    case TaskState.TASK_STATE_FAILED:
    case TaskState.TASK_STATE_REJECTED: return 0;
    default: throw new Error('Invalid stored A2A task status');
  }
}

// Each CLI listener has one authenticated principal. A changed credential,
// workspace or role must not grant access to another listener's history.
export class TaskStore {
  static async open({ cwd, mode, token, directory }) {
    if (!cwd) return new TaskStore(':memory:');
    const dir = join(directory ?? resolveAgentDir(), 'a2a-state', digest([cwd, mode, token]));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lease = await claimWriter(dir, 'tasks.sqlite',
      () => new Error('Another A2A listener owns this task history'));
    try { return new TaskStore(join(dir, 'tasks.sqlite'), lease); }
    catch (error) { lease.release(); throw error; }
  }

  reservations = new Map();
  completions = new Map();

  constructor(path, lease) {
    this.lease = lease;
    const fresh = !existsSync(path);
    const db = this.db = new DatabaseSync(path);
    try {
      if (fresh) db.exec(`BEGIN;
        CREATE TABLE tasks (id TEXT PRIMARY KEY, message TEXT UNIQUE NOT NULL, signature TEXT NOT NULL,
          active INTEGER NOT NULL, body TEXT NOT NULL);
        CREATE TABLE contexts (id TEXT PRIMARY KEY, session TEXT NOT NULL, initialized INTEGER NOT NULL);
        PRAGMA user_version = 1;
        COMMIT;`);
      if (db.prepare('PRAGMA user_version').get().user_version !== 1) throw new Error('Unsupported A2A history format');
      // An interrupted task may already have changed files. Preserve its
      // receipt and partial output; never redispatch it during recovery.
      db.exec('BEGIN IMMEDIATE');
      const interrupted = db.prepare('SELECT id,active,body FROM tasks WHERE active=1').all();
      for (const row of interrupted) {
        const task = this.decode(row);
        task.status = Task.fromJSON({ status: { state: 'TASK_STATE_FAILED', timestamp: new Date().toISOString(),
          message: { role: 'ROLE_AGENT', messageId: randomUUID(), contextId: task.contextId, taskId: task.id,
            parts: [{ text: 'Listener interrupted. Check existing changes before starting a new task.' }] } } }).status;
        this.write(task);
      }
      db.exec('COMMIT');
    } catch (error) { db.close(); throw error; }
  }

  // The SDK may still be committing terminal events after returnImmediately
  // has sent its HTTP response. Drain by receipt, not by event-loop timing.
  async drain() {
    await Promise.all([...this.completions.values()].map(entry => entry.promise));
  }

  close() {
    if (this.completions.size) this.failWrites();
    try { this.db.close(); }
    finally { this.lease?.release(); }
  }

  assertWritable() {
    if (this.writeFailure) throw this.writeFailure;
  }

  commit(operation) {
    this.assertWritable();
    try { return operation(); }
    catch (cause) { throw this.failWrites(cause); }
  }

  failWrites(cause) {
    // The durable receipt remains active for interrupted-task recovery.
    // Reject new work and unblock retries without claiming a terminal state.
    this.writeFailure ??= new Error('A2A history write failed. Check storage and restart the listener.', { cause });
    for (const { ready } of this.reservations.values()) ready.resolve(null);
    this.reservations.clear();
    for (const completion of this.completions.values()) completion.resolve();
    this.completions.clear();
    return this.writeFailure;
  }

  session(contextId, control) {
    let row = this.db.prepare('SELECT session,initialized FROM contexts WHERE id=?').get(contextId);
    if (!row) {
      if (control) throw new Error('Unknown Compile context');
      row = { session: randomUUID(), initialized: 0 };
      this.commit(() => this.db.prepare('INSERT INTO contexts VALUES(?,?,0)').run(contextId, row.session));
    }
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(row.session) || ![0, 1].includes(row.initialized)) {
      throw new Error('Unsupported A2A session binding');
    }
    return { id: row.session, initialized: Boolean(row.initialized) };
  }

  initialized(contextId) {
    this.commit(() => {
      const { changes } = this.db.prepare('UPDATE contexts SET initialized=1 WHERE id=?').run(contextId);
      if (!changes) throw new Error('Missing A2A context binding');
    });
  }

  // Reserve before the SDK allocates a task ID. Concurrent retries wait only
  // for admission; after that the durable receipt is the single authority.
  reserve(raw) {
    this.assertWritable();
    const message = Message.fromJSON(raw);
    const key = message.messageId;
    const signature = digest([message.contextId, message.parts.map(p => p.content.value), message.referenceTaskIds]);
    const existing = this.reservations.get(key) ??
      this.db.prepare('SELECT id,signature FROM tasks WHERE message=?').get(key);
    if (existing) {
      if (existing.signature !== signature) throw new RequestMalformedError('messageId already belongs to a different request');
      return { duplicate: existing.id ?? existing.ready.promise };
    }
    const ready = Promise.withResolvers();
    this.reservations.set(key, { signature, ready });
    return { release: () => {
      if (this.reservations.get(key)?.ready !== ready) return;
      this.reservations.delete(key);
      ready.resolve(null);
    } };
  }

  admit(task, messageId) {
    const reservation = this.reservations.get(messageId);
    if (!reservation) throw new Error('Missing A2A admission');
    if (!activity(task.status?.state)) throw new Error('Expected an active A2A task');
    this.commit(() => this.db.prepare('INSERT INTO tasks VALUES(?,?,?,1,?)')
      .run(task.id, messageId, reservation.signature, JSON.stringify(Task.toJSON(task))));
    this.completions.set(task.id, Promise.withResolvers());
    this.reservations.delete(messageId);
    reservation.ready.resolve(task.id);
  }

  running(id) { return this.completions.has(id); }

  async wait(id) {
    await this.completions.get(id)?.promise;
    this.assertWritable();
  }

  /** @returns {import('@a2a-js/sdk').Task} */
  decode(row) {
    const body = JSON.parse(row.body);
    // The SDK accepts unknown enum values and coerces identifiers. A
    // recovery index is not evidence that a contradictory body may be
    // overwritten. Reject the entire recovery transaction on disagreement.
    const task = Task.fromJSON(body);
    if (!task.id || body.id !== row.id || !task.contextId || body.contextId !== task.contextId ||
        row.active !== activity(task.status?.state)) {
      throw new Error('Invalid stored A2A task');
    }
    return task;
  }

  /** @returns {Promise<import('@a2a-js/sdk').Task | undefined>} */
  async load(id) { return this.read(id); }

  /** @returns {import('@a2a-js/sdk').Task | undefined} */
  read(id) {
    const row = this.db.prepare('SELECT id,active,body FROM tasks WHERE id=?').get(id);
    if (row?.active) this.assertWritable(); // never report a stale running state after write loss
    return row && this.decode(row);
  }

  async save(task) { this.commit(() => this.write(task)); }

  write(task) {
    const stored = Task.toJSON(task);
    const answer = stored.artifacts?.[0];
    if (answer?.parts?.length > 1) {
      answer.parts = [{ ...answer.parts[0], text: answer.parts.map(p => p.text).join('') }];
    }
    const active = activity(task.status?.state);
    const { changes } = this.db.prepare('UPDATE tasks SET active=?,body=? WHERE id=? AND active=1')
      .run(active, JSON.stringify(stored), task.id);
    if (!changes && this.running(task.id)) throw new Error('Missing A2A admission receipt');
    if (!active) {
      this.completions.get(task.id)?.resolve();
      this.completions.delete(task.id);
    }
  }

  /** @returns {Promise<import('@a2a-js/sdk').ListTasksResponse>} */
  async list(params, context) {
    // Let the SDK own sorting, cursor and filter semantics, but hydrate only
    // the requested page of potentially large histories and artifacts.
    const index = new InMemoryTaskStore();
    const rows = this.db.prepare(`SELECT id, json_extract(body,'$.contextId') AS contextId,
      json_extract(body,'$.status.state') AS state, json_extract(body,'$.status.timestamp') AS timestamp
      FROM tasks`).all();
    for (const { id, contextId, state, timestamp } of rows) {
      await index.save(Task.fromJSON({ id, contextId, status: { state, timestamp } }), context);
    }
    const page = await index.list(params, context);
    page.tasks = page.tasks.map(({ id }) => {
      const task = this.read(id);
      if (!params.includeArtifacts) task.artifacts = [];
      return task;
    });
    return page;
  }
}

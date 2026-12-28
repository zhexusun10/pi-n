import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Message, Task, TaskState } from '@a2a-js/sdk';
import { InMemoryTaskStore } from '@a2a-js/sdk/server';
import { RequestMalformedError } from '@a2a-js/sdk/errors';
import { resolveAgentDir } from '../agent-dir.mjs';
import { claimWorker } from '../headless/lease.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const pending = state => state === TaskState.TASK_STATE_WORKING || state === TaskState.TASK_STATE_SUBMITTED;

// Each CLI listener has one authenticated principal. A changed credential,
// workspace or role must not grant access to another listener's history.
export class TaskStore {
  static async open({ cwd, mode, token, directory }) {
    if (!cwd) return new TaskStore(':memory:');
    const dir = join(directory ?? resolveAgentDir(), 'a2a-state', digest([cwd, mode, token]));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lease = await claimWorker(1, dir);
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
      const interrupted = db.prepare('SELECT id,body FROM tasks WHERE active=1').all();
      db.exec('BEGIN');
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

  close() {
    this.db.close();
    this.lease?.release();
  }

  session(contextId, control) {
    let row = this.db.prepare('SELECT session,initialized FROM contexts WHERE id=?').get(contextId);
    if (!row) {
      if (control) throw new Error('Unknown Compile context');
      row = { session: randomUUID(), initialized: 0 };
      this.db.prepare('INSERT INTO contexts VALUES(?,?,0)').run(contextId, row.session);
    }
    if (!/^[a-f0-9-]{36}$/.test(row.session)) throw new Error('Unsupported A2A session binding');
    return { id: row.session, initialized: Boolean(row.initialized) };
  }

  initialized(contextId) {
    this.db.prepare('UPDATE contexts SET initialized=1 WHERE id=?').run(contextId);
  }

  // Reserve before the SDK allocates a task ID. Concurrent retries wait only
  // for admission; after that the durable receipt is the single authority.
  reserve(raw) {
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
    this.db.prepare('INSERT INTO tasks VALUES(?,?,?,1,?)')
      .run(task.id, messageId, reservation.signature, JSON.stringify(Task.toJSON(task)));
    this.completions.set(task.id, Promise.withResolvers());
    this.reservations.delete(messageId);
    reservation.ready.resolve(task.id);
  }

  async wait(id) { await this.completions.get(id)?.promise; }

  /** @returns {import('@a2a-js/sdk').Task} */
  decode(row) {
    const task = Task.fromJSON(JSON.parse(row.body));
    if (!task.id || task.id !== row.id || !task.contextId || !task.status?.state) throw new Error('Invalid stored A2A task');
    return task;
  }

  /** @returns {Promise<import('@a2a-js/sdk').Task | undefined>} */
  async load(id) { return this.read(id); }

  /** @returns {import('@a2a-js/sdk').Task | undefined} */
  read(id) {
    const row = this.db.prepare('SELECT id,body FROM tasks WHERE id=?').get(id);
    return row && this.decode(row);
  }

  async save(task) { this.write(task); }

  write(task) {
    const stored = Task.toJSON(task);
    const answer = stored.artifacts?.[0];
    if (answer?.parts?.length > 1) {
      answer.parts = [{ ...answer.parts[0], text: answer.parts.map(p => p.text).join('') }];
    }
    const active = pending(task.status.state);
    this.db.prepare('UPDATE tasks SET active=?,body=? WHERE id=? AND active=1')
      .run(Number(active), JSON.stringify(stored), task.id);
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

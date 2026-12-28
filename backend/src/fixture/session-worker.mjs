// One RPC prompt per process, like a cold node launch. Persist its identity
// before the worker can fail or be stopped, not when it returns a result.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

const emit = event => console.log(JSON.stringify(event));
const arg = key => process.argv[process.argv.indexOf(key) + 1];

export async function openTurn() {
  const input = createInterface({ input: process.stdin });
  const { value: line } = await input[Symbol.asyncIterator]().next();
  input.close();
  const prompt = JSON.parse(line);
  if (prompt.type !== 'prompt') throw Error('Expected a Pi opening prompt');

  let history, append;
  let task = prompt.message;
  let continuation = false;
  if (process.env.PI_N_MODE !== 'merger') {
    const prefix = '\0pi-n-v1:';
    if (!task.startsWith(prefix)) throw Error('Missing managed turn identity');
    const frame = JSON.parse(task.slice(prefix.length));
    continuation = frame.kind === 'continue';
    if (!continuation && (!['nodeTurn', 'feedback'].includes(frame.kind) || !frame.turnId)) {
      throw Error('Unexpected Pi input: ' + frame.kind);
    }
    task = continuation ? '' : frame.text;
    const dir = arg('--session-dir'), id = arg('--session-id');
    fs.mkdirSync(dir, { recursive: true });
    const existing = fs.readdirSync(dir).find(file => file.endsWith('_' + id + '.jsonl'));
    if (!existing && continuation) throw Error('Missing writer for continuation');
    const file = path.join(dir, existing ?? 'fixture_' + id + '.jsonl');
    if (!existing) {
      const header = { type: 'session', version: 3, piNFormat: 1, piNRunId: process.env.PI_N_ACTIVE_RUN_ID,
        id, cwd: process.cwd(), timestamp: new Date().toISOString() };
      fs.writeFileSync(file, JSON.stringify(header) + '\n', { flag: 'wx' });
    }
    history = fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(row => JSON.parse(row));
    let parentId = history.length > 1 ? history.at(-1).id : null;
    append = message => {
      const row = { type: 'message', id: randomUUID(), parentId, timestamp: new Date().toISOString(), message };
      fs.appendFileSync(file, JSON.stringify(row) + '\n');
      parentId = row.id;
    };
    if (!continuation) {
      const key = frame.kind === 'feedback' ? 'piNFeedbackId' : 'piNTurnId';
      append({ role: 'user', [key]: frame.turnId, content: [{ type: 'text', text: task }], timestamp: Date.now() });
    }
  }

  emit({ type: 'response', command: 'prompt', id: prompt.id, success: true, data: { disposition: 'started' } });
  emit({ type: 'agent_start' });
  return { task, continuation, history, finish(text) {
    const message = { role: 'assistant', content: [{ type: 'text', text }], timestamp: Date.now() };
    append?.(message);
    emit({ type: 'message_end', message });
    emit({ type: 'agent_settled' });
  } };
}

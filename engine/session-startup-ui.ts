// Pi binds extensions before attaching its stdin reader. A session_start
// hook awaiting a question would otherwise wait for a reader that cannot
// start until that same hook returns. Own only these early RPC responses.
import { randomUUID } from 'node:crypto';
import { EXECUTION } from './contracts/execution.generated.ts';
import { decodeMailboxFrame } from './rpc-prompt.ts';
import { writeRawStdout, type AgentSession } from './pi-compat.ts';
import { overrideMethods } from './contracts/instance-methods.ts';

type Ui = NonNullable<Parameters<AgentSession['bindExtensions']>[0]['uiContext']>;
type Options = Parameters<Ui['confirm']>[2];
type Reply = { type: string; id: string; value?: string; confirmed?: boolean; cancelled?: boolean };

export async function bindStartupUi(ui: Ui, bind: () => Promise<void>,
  terminal?: (request?: Record<string, unknown>) => void) {
  const input = process.stdin;
  const pending = new Map<string, (answer?: Reply) => void>();
  const saved: Buffer[] = [];
  let tail: Buffer = Buffer.alloc(0);
  let listening = false;
  let finish: (() => void) | undefined;
  let bound = false;
  function read() {
    let chunk: Buffer | null;
    while ((chunk = input.read()) !== null) {
      const bytes = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      let offset = 0;
      for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, offset)) {
        const line = bytes.subarray(offset, end + 1);
        offset = end + 1;
        if (terminal && line.includes(EXECUTION.tui + ':')) {
          try {
            const command = JSON.parse(line.toString('utf8'));
            if (command?.type === 'prompt' && command.id?.startsWith(EXECUTION.tui + ':')) {
              const frame = decodeMailboxFrame(command.message);
              if (frame?.kind === 'tui') {
                terminal(frame.request);
                continue;
              }
            }
          } catch { /* preserve invalid requests for Pi */ }
        }
        if (line.includes('extension_ui_response')) {
          let reply: Reply | undefined;
          try { reply = JSON.parse(line.toString('utf8')); } catch { /* Pi reports parse errors. */ }
          if (reply?.type === 'extension_ui_response' && pending.has(reply.id)) {
            pending.get(reply.id)!(reply);
            continue;
          }
        }
        saved.push(line);
      }
      tail = bytes.subarray(offset);
    }
  }
  function cancel() {
    if (!bound) terminal?.();
    for (const answer of pending.values()) answer();
  }
  function listen() {
    if (!listening) {
      listening = true;
      input.on('readable', read);
      input.once('end', cancel);
      input.once('error', cancel);
    }
  }
  function ask(fields: Record<string, unknown>, options?: Options): Promise<Reply | undefined> {
    if (options?.signal?.aborted || input.readableEnded) return Promise.resolve(undefined);
    listen();
    const id = randomUUID();
    return new Promise(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const abort = () => answer();
      function answer(reply?: Reply) {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        options?.signal?.removeEventListener('abort', abort);
        // Only this temporary reader owns these IDs. A local cancellation
        // has no browser response to retire the corresponding GUI request.
        if (!reply) writeRawStdout(JSON.stringify({ type: EXECUTION.startupDismiss, id }) + '\n');
        resolve(reply?.cancelled ? undefined : reply);
        if (!pending.size) finish?.();
      }
      pending.set(id, answer);
      options?.signal?.addEventListener('abort', abort, { once: true });
      if (options?.timeout) timer = setTimeout(abort, options.timeout);
      writeRawStdout(JSON.stringify({ type: 'extension_ui_request', id, ...fields, timeout: options?.timeout }) + '\n');
    });
  }
  const original = { select: ui.select, input: ui.input, confirm: ui.confirm, editor: ui.editor, custom: ui.custom };
  const restore = overrideMethods(ui, {
    custom(factory, options) {
      if (!bound && terminal) {
        if (input.readableEnded) return Promise.resolve(undefined as never);
        listen();
      }
      return original.custom(factory, options);
    },
    async select(title, options, opts) {
      if (bound) return original.select.call(ui, title, options, opts);
      return (await ask({ method: 'select', title, options }, opts))?.value;
    },
    async confirm(title, message, opts) {
      if (bound) return original.confirm.call(ui, title, message, opts);
      return (await ask({ method: 'confirm', title, message }, opts))?.confirmed ?? false;
    },
    async input(title, placeholder, opts) {
      if (bound) return original.input.call(ui, title, placeholder, opts);
      return (await ask({ method: 'input', title, placeholder }, opts))?.value;
    },
    async editor(title, prefill) {
      if (bound) return original.editor.call(ui, title, prefill);
      return (await ask({ method: 'editor', title, prefill }))?.value;
    },
  });
  try {
    await bind();
    if (pending.size) await new Promise<void>(resolve => { finish = resolve; });
  } finally {
    bound = true;
    restore();
    cancel();
    if (listening) {
      input.off('readable', read);
      input.off('end', cancel);
      input.off('error', cancel);
      // The initial prompt and catalog RPC may already be buffered. Restore
      // them in order, including an incomplete UTF-8 or JSON fragment.
      if (!input.readableEnded && (saved.length || tail.length)) input.unshift(Buffer.concat([...saved, tail]));
    }
  }
}

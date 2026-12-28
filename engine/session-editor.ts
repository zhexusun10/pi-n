// Only managed workbench sessions opt in. Pi still owns extension discovery,
// keybinding conflicts, the extension context and provider composition.
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { EXECUTION } from './contracts/execution.generated.ts';
import type { Draft, EditorRequest, EditorResult } from './contracts/editor.ts';
import { createSessionTui } from './session-tui.ts';
import { PiKeybindings, setKeybindings, matchesKey, CombinedAutocompleteProvider, writeRawStdout,
  type AgentSession, type ExtensionUIContext as UI, type AutocompleteItem, type AutocompleteProvider,
  type AutocompleteSuggestions } from './pi-compat.ts';

type Factory = Parameters<UI['addAutocompleteProvider']>[0];
type Listener = Parameters<UI['onTerminalInput']>[0];
type Bound = ReturnType<typeof createEditor>;
const editors = new WeakMap<AgentSession, Bound>();

function emit(fields: Record<string, unknown>) {
  writeRawStdout(JSON.stringify({ type: EXECUTION.editor, ...fields }) + '\n');
}

function cursor(draft: Draft) {
  const lines = draft.text.split('\n');
  const head = draft.text.slice(0, draft.start);
  return { lines, line: head.split('\n').length - 1, col: head.length - head.lastIndexOf('\n') - 1 };
}

function edit(result: ReturnType<AutocompleteProvider['applyCompletion']>) {
  const { lines, cursorLine, cursorCol } = result;
  if (!Array.isArray(lines) || lines.some(line => typeof line !== 'string') ||
      !Number.isInteger(cursorLine) || !Number.isInteger(cursorCol) ||
      cursorLine < 0 || cursorLine >= lines.length || cursorCol < 0 || cursorCol > lines[cursorLine].length) {
    throw new Error('Invalid completion cursor');
  }
  const caret = lines.slice(0, cursorLine).reduce((sum, line) => sum + line.length + 1, cursorCol);
  return { text: lines.join('\n'), caret };
}

function createEditor(session: AgentSession, ui: UI, embedded: boolean) {
  const generation = randomUUID();
  const bindings = PiKeybindings.create();
  setKeybindings(bindings);
  let text = '', start = 0, end = 0, revision = '', client = '', sequence = -1;
  const lifetime = new AbortController();
  const { signal: retired } = lifetime;
  let ready = false;
  const inputRevision = new AsyncLocalStorage<string>();
  const listeners = new Set<Listener>();
  const wrappers: Factory[] = [];
  let shortcuts: ReturnType<typeof session.extensionRunner.getShortcuts>;
  let provider: AutocompleteProvider;
  let triggers: string[] = [], args: string[] = [];
  let completion: { token: string; draft: Draft; result: AutocompleteSuggestions } | undefined;
  let search: AbortController | undefined;
  let base: AutocompleteSuggestions | undefined;

  function announce() {
    if (!ready || retired.aborted) return;
    emit({ generation, shortcuts: [...shortcuts.keys()], terminal: !!listeners.size,
      providers: !!wrappers.length, triggers, arguments: args });
  }

  function compose() {
    search?.abort();
    completion = undefined;
    const commands = session.extensionRunner.getRegisteredCommands()
      .filter(c => c.getArgumentCompletions)
      .map(c => ({ name: c.invocationName, getArgumentCompletions: c.getArgumentCompletions }));
    args = commands.map(c => c.name);
    const pi = new CombinedAutocompleteProvider(commands, session.sessionManager.getCwd());
    // The existing workbench supplies file and command rows. An extension can
    // delegate to them, decorate them, replace them or suppress them entirely.
    provider = {
      shouldTriggerFileCompletion: (lines, line, col) => pi.shouldTriggerFileCompletion(lines, line, col),
      async getSuggestions(lines, line, col, options) {
        if (options.signal.aborted) return null;
        const before = lines[line].slice(0, col).trimStart();
        if (before.startsWith('/') && before.includes(' ') && args.includes(before.slice(1).split(' ', 1)[0])) {
          return pi.getSuggestions(lines, line, col, { ...options, force: false });
        }
        return base ?? null;
      },
      applyCompletion(lines, line, col, item, prefix) {
        if (base && prefix === base.prefix && base.items.some(entry => entry.value === item.value)) {
          const next = [...lines];
          next[line] = lines[line].slice(0, col - prefix.length) + item.value + lines[line].slice(col);
          return { lines: next, cursorLine: line, cursorCol: col - prefix.length + item.value.length };
        }
        return pi.applyCompletion(lines, line, col, item, prefix);
      },
    };
    const chars = new Set<string>();
    for (const wrap of wrappers) {
      provider = wrap(provider);
      for (const char of provider.triggerCharacters ?? []) {
        if (char.length === 1 && !/\s/.test(char)) chars.add(char);
      }
    }
    triggers = [...chars];
  }

  let queued: { text: string; caret: number; editorRevision: string } | undefined;
  function write(value: string, caret: number, paste = false) {
    if (retired.aborted) return;
    text = value;
    start = end = caret;
    // A shortcut may await a dialog. Never stamp a delayed replacement with
    // the revision of a newer user draft. A paste splices into the latest text.
    if (!queued) queueMicrotask(() => {
      if (!retired.aborted && queued) writeRawStdout(JSON.stringify({ type: 'extension_ui_request', method: 'set_editor_text',
        id: randomUUID(), ...queued }) + '\n');
      queued = undefined;
    });
    queued = { text, caret, editorRevision: paste ? revision : (inputRevision.getStore() ?? '') };
  }

  // Compose one context per runner. Pi retains it to dispatch prompts even
  // after bindExtensions returns; the RPC source can be reused on reload.
  const tui = embedded ? createSessionTui(session, ui, bindings, filter) : undefined;
  const context: UI = {
    ...ui,
    ...tui?.methods,
    getEditorText: () => text,
    setEditorText: value => write(value, value.length),
    pasteToEditor(value) {
      const paste = value.replace(/\r\n?/g, '\n');
      write(text.slice(0, start) + paste + text.slice(end), start + paste.length, true);
    },
    onTerminalInput(listener) {
      if (retired.aborted) return () => {};
      listeners.add(listener);
      announce();
      return () => { if (listeners.delete(listener)) announce(); };
    },
    addAutocompleteProvider(factory) {
      if (retired.aborted) return;
      wrappers.push(factory);
      if (ready) { compose(); announce(); }
    },
  };

  function filter(data: string) {
    for (const listener of listeners) {
      const result = listener(data);
      if (result?.consume) return { consume: true };
      if (result?.data !== undefined) data = result.data;
    }
    return { data };
  }

  function input(raw: string): EditorResult {
    const { data } = filter(raw);
    if (!data) return { consumed: true };
    for (const [key, shortcut] of shortcuts) {
      if (!matchesKey(data, key)) continue;
      // Do not await the handler. It may itself need a dialog or another key.
      Promise.resolve(shortcut.handler(session.extensionRunner.createContext())).catch(error => {
        if (!retired.aborted) ui.notify(error instanceof Error ? error.message : String(error), 'error');
      });
      return { consumed: true };
    }
    return { data };
  }

  async function request(id: string, req: EditorRequest & { generation: string }): Promise<EditorResult> {
    if (retired.aborted || !ready || req.generation !== generation || typeof req.client !== 'string' ||
        !Number.isSafeInteger(req.sequence) || !Number.isInteger(req.start) || !Number.isInteger(req.end) ||
        req.start < 0 || req.start > req.end || req.end > req.text.length) return { cancelled: true };
    if (client === req.client && sequence >= req.sequence) return { cancelled: true };
    if (req.revision !== revision || req.client !== client) {
      search?.abort();
      completion = undefined;
      base = undefined;
    }
    ({ client, sequence, revision, text, start, end } = req);
    if (req.kind === 'sync') return {};
    if (req.kind === 'key') {
      if (typeof req.data !== 'string' || req.data.length > 128) return { cancelled: true };
      return inputRevision.run(revision, () => input(req.data));
    }
    const { lines, line, col } = cursor(req);
    if (req.kind === 'apply') {
      const selected = completion;
      if (!selected || req.token !== selected.token || !Number.isInteger(req.index) ||
          selected.draft.text !== text || selected.draft.start !== start || selected.draft.end !== end) return { cancelled: true };
      const item = selected.result.items[req.index];
      if (!item) return { cancelled: true };
      completion = undefined;
      const prefix = selected.result.prefix;
      const result = provider.applyCompletion(lines, line, col, item, prefix);
      const pos = col - prefix.length;
      if (item.trigger && item.value.startsWith(item.trigger) && pos >= 0 && result.cursorLine === line &&
          result.lines[line]?.startsWith(lines[line].slice(0, pos) + item.trigger) && result.cursorCol >= pos + item.trigger.length) {
        result.lines[line] = result.lines[line].slice(0, pos) + result.lines[line].slice(pos + item.trigger.length);
        result.cursorCol -= item.trigger.length;
      }
      return { edit: edit(result) };
    }
    search?.abort();
    completion = undefined;
    if (req.force && provider.shouldTriggerFileCompletion?.(lines, line, col) === false) return {};
    const controller = search = new AbortController();
    const { signal } = controller;
    base = req.base;
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const result = await provider.getSuggestions(lines, line, col, { signal, force: req.force });
      if (signal.aborted || retired.aborted) return { cancelled: true };
      if (!result?.items?.length || typeof result.prefix !== 'string') return {};
      const items = result.items.filter((item: AutocompleteItem) =>
        typeof item?.value === 'string' && typeof item.label === 'string').slice(0, 100);
      completion = { token: id, draft: req, result: { prefix: result.prefix, items } };
      return { suggestions: { token: id, items: items.map(({ value, label, description }) =>
        ({ value, label, description: typeof description === 'string' ? description : undefined })) } };
    } catch (error) {
      if (!signal.aborted) throw error;
      return { cancelled: true };
    } finally { clearTimeout(timer); }
  }

  return {
    context, request, tui, retired,
    ready() {
      if (ready || retired.aborted) return;
      shortcuts = session.extensionRunner.getShortcuts(bindings.getEffectiveConfig());
      compose();
      ready = true;
      announce();
    },
    submitted() { text = ''; start = end = 0; revision = ''; },
    close() {
      lifetime.abort();
      tui?.dispose();
      search?.abort();
      inputRevision.disable();
      text = '';
      completion = base = undefined;
      wrappers.length = 0;
      listeners.clear();
    },
  };
}

export function bindEditor(session: AgentSession, ui: UI, embedded: boolean) {
  closeEditor(session);
  const editor = createEditor(session, ui, embedded);
  editors.set(session, editor);
  // A startup may settle after another bind. Only live mailbox requests
  // look up the current editor; startup and rollback own this instance.
  return {
    context: editor.context, ready: editor.ready, terminal: editor.tui?.request, retired: editor.retired,
    release() { if (editors.get(session) === editor) closeEditor(session); },
  };
}

export function tuiRequest(session: AgentSession, request?: Record<string, unknown>) {
  editors.get(session)?.tui?.request(request);
}

export function editorSubmitted(session: AgentSession) { editors.get(session)?.submitted(); }
export function closeEditor(session: AgentSession) {
  const editor = editors.get(session);
  editors.delete(session);
  editor?.close();
}

export function editorRequest(session: AgentSession, id: string, request: Record<string, unknown>) {
  const reply = (result: EditorResult) => emit({ id, result });
  const editor = editors.get(session);
  if (!editor || !validRequest(request)) { reply({ cancelled: true }); return; }
  void editor.request(id, request).then(result => {
    if (request.kind !== 'sync') reply(result);
  }, error => reply({ error: error instanceof Error ? error.message : String(error) }));
}

function validRequest(value: Record<string, unknown>): value is Record<string, unknown> & EditorRequest & { generation: string } {
  if (typeof value.generation !== 'string' || typeof value.revision !== 'string' || typeof value.text !== 'string') return false;
  switch (value.kind) {
    case 'sync': return true;
    case 'key': return typeof value.data === 'string';
    case 'apply': return typeof value.token === 'string' && Number.isInteger(value.index);
    case 'suggest': {
      const base = value.base as Partial<AutocompleteSuggestions> | undefined;
      return base === undefined || (typeof base?.prefix === 'string' && Array.isArray(base.items) &&
        base.items.length <= 100 && base.items.every(i => typeof i?.label === 'string' && typeof i.value === 'string'));
    }
    default: return false;
  }
}

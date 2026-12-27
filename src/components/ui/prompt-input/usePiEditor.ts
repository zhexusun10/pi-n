import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKey, type RefObject } from "react";
import { createUuid } from "../../../lib/uuid";
import { conversationApi } from "../../../services/backend/conversation";
import type { Draft, EditorRequest } from "../../../../engine/contracts/editor";
import type { EditorBinding } from "../SessionDisplay";

const aliases: Record<string, string> = {
  " ": "space", arrowleft: "left", arrowright: "right", arrowdown: "down", arrowup: "up",
  esc: "escape", return: "enter",
};
const controls: Record<string, string> = {
  escape: "\x1b", tab: "\t", enter: "\r", backspace: "\x7f", space: " ",
};
const cursorKeys: Record<string, string> = { up: "A", down: "B", right: "C", left: "D", home: "H", end: "F" };
const functionKeys: Record<string, number> = {
  insert: 2, delete: 3, pageup: 5, pagedown: 6, f5: 15, f6: 17, f7: 18,
  f8: 19, f9: 20, f10: 21, f11: 23, f12: 24,
};

function chord(name: string) {
  const modifiers: string[] = [];
  let key = name.toLowerCase();
  while (/^(?:ctrl|shift|alt|super)\+/.test(key)) {
    const end = key.indexOf("+");
    modifiers.push(key.slice(0, end));
    key = key.slice(end + 1);
  }
  return [...modifiers.sort(), aliases[key] ?? key].join("+");
}

// Translate only keyboard input from this textarea. Pi resolves conflicts and
// matches the terminal sequence against its actual extension shortcuts.
export function terminalKey(event: KeyboardEvent) {
  const { ctrlKey, altKey, metaKey, shiftKey } = event;
  if (event.isComposing || event.keyCode === 229 || !event.key || event.getModifierState?.("AltGraph")) return;
  const name = event.key.toLowerCase();
  const key = aliases[name] ?? name;
  const mod = 1 + Number(shiftKey) + 2 * Number(altKey) + 4 * Number(ctrlKey) + 8 * Number(metaKey);
  const id = [altKey && "alt", ctrlKey && "ctrl", shiftKey && "shift", metaKey && "super", key].filter(Boolean).join("+");
  let data: string;
  if (Object.hasOwn(cursorKeys, key)) data = "\x1b[" + (mod === 1 ? "" : "1;" + mod) + cursorKeys[key];
  else if (Object.hasOwn(functionKeys, key)) data = "\x1b[" + functionKeys[key] + (mod === 1 ? "" : ";" + mod) + "~";
  else if (/^f[1-4]$/.test(key)) data = "\x1b" + (mod === 1 ? "O" : "[1;" + mod) + "PQRS"[Number(key[1]) - 1];
  else {
    const raw = Object.hasOwn(controls, key) ? controls[key] : Array.from(event.key).length === 1 ? event.key : "";
    if (!raw) return;
    if (mod === 1 || (mod === 2 && Array.from(event.key).length === 1)) data = raw;
    else if (mod === 2 && key === "tab") data = "\x1b[Z";
    else data = "\x1b[" + raw.toLowerCase().codePointAt(0) + ";" + mod + "u";
  }
  return { data, id };
}

const replayed = new WeakSet<KeyboardEvent>();
// Dispatch an unconsumed control to the normal composer exactly once. Synthetic
// keydown has no browser default, so restore plain typing and caret movement.
function replay(el: HTMLTextAreaElement, event: KeyboardEvent, data: string, original: string) {
  const changed = data !== original;
  const key = changed ? ({ "\r": "Enter", "\x1b": "Escape", "\t": "Tab", "\x7f": "Backspace" } as Record<string, string>)[data] ?? data : event.key;
  const init = changed ? {} : { code: event.code, ctrlKey: event.ctrlKey, altKey: event.altKey,
    shiftKey: event.shiftKey, metaKey: event.metaKey, repeat: event.repeat };
  const copy = new KeyboardEvent("keydown", { ...init, key, cancelable: true, bubbles: true });
  replayed.add(copy);
  if (!el.dispatchEvent(copy) || el !== document.activeElement || el.disabled || el.readOnly) return;
  if (key === "Backspace" || key === "Delete") {
    document.execCommand(key === "Backspace" ? "delete" : "forwardDelete");
  } else if (/^(Arrow(Left|Right|Up|Down)|Home|End)$/.test(key)) {
    const forward = key === "ArrowDown" || key === "ArrowRight" || key === "End";
    const cursor = forward ? el.selectionEnd : el.selectionStart;
    const lineStart = el.value.lastIndexOf("\n", cursor - 1) + 1;
    const lineEnd = el.value.indexOf("\n", cursor);
    let next = cursor + (forward ? 1 : -1);
    if (key === "Home") next = lineStart;
    if (key === "End") next = lineEnd < 0 ? el.value.length : lineEnd;
    if (key === "ArrowUp") next = Math.min(lineStart - 1, el.value.lastIndexOf("\n", lineStart - 2) + 1 + cursor - lineStart);
    if (key === "ArrowDown") {
      const end = el.value.indexOf("\n", lineEnd + 1);
      next = lineEnd < 0 ? el.value.length : Math.min(end < 0 ? el.value.length : end, lineEnd + 1 + cursor - lineStart);
    }
    next = Math.max(0, next);
    el.setSelectionRange(copy.shiftKey ? Math.min(el.selectionStart, next) : next, copy.shiftKey ? Math.max(el.selectionEnd, next) : next);
  } else if (key === "Enter" && copy.shiftKey) document.execCommand("insertText", false, "\n");
  else if (!copy.ctrlKey && !copy.metaKey && !copy.altKey && !data.includes("\x1b") &&
    (changed || Array.from(key).length === 1)) document.execCommand("insertText", false, key);
}

export function usePiEditor(text: string, cursor: number, locked: boolean,
  textarea: RefObject<HTMLTextAreaElement | null>, report: (message: string) => void) {
  const [binding, update] = useState<EditorBinding>();
  const onBinding = useCallback((next?: EditorBinding) => {
    update(old => JSON.stringify(next) === JSON.stringify(old) ? old : next);
  }, []);
  const [selectionEnd, setSelectionEnd] = useState<number | null>(null);
  const owner = useMemo(() => ({ key: binding?.key, client: createUuid(), sequence: 0,
    active: true, tail: Promise.resolve() }), [binding?.key]);
  const keys = useMemo(() => new Set(binding?.shortcuts.map(chord)), [binding]);
  useLayoutEffect(() => {
    owner.active = true;
    return () => { owner.active = false; };
  }, [owner]);
  const revision = useMemo(() => createUuid(), [text, cursor, selectionEnd, owner.key]);
  const current = useRef(revision);
  current.current = revision;
  const read = useCallback((): Draft => {
    const el = textarea.current;
    return { text: el?.value ?? "", start: el?.selectionStart ?? 0, end: el?.selectionEnd ?? 0,
      client: owner.client, sequence: ++owner.sequence, revision: current.current };
  }, [owner, textarea]);
  const send = useCallback(async (request: EditorRequest, signal?: AbortSignal) => {
    if (!owner.active || !owner.key || document.hidden) return null;
    const response = await conversationApi.sessionEditor(owner.key, request, signal);
    return owner.active && !document.hidden ? response : null;
  }, [owner]);
  useEffect(() => {
    if (!owner.key || locked) return;
    const sync = () => {
      if (!document.hidden) void send({ ...read(), kind: "sync" }).catch(() => {});
    };
    const timer = setTimeout(sync, 35);
    document.addEventListener("visibilitychange", sync);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", sync); };
  }, [owner, revision, locked, send, read]);

  function handle(e: ReactKey<HTMLTextAreaElement>) {
    const event = e.nativeEvent;
    if (!binding || locked || document.hidden || replayed.has(event)) return false;
    const key = terminalKey(event);
    if (!key) return false;
    const shortcut = keys.has(key.id);
    // The browser must own system editing / clipboard chords and IME. Without
    // an input listener all unregistered keys take the normal local path.
    const system = event.metaKey || (event.ctrlKey && !event.altKey &&
      /^(?:[acvxyz]|Arrow\w+|Home|End|Delete|Backspace)$/i.test(event.key));
    if (!shortcut && (!binding.terminal || system || event.key === "Tab")) return false;
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget;
    owner.tail = owner.tail.then(async () => {
      if (!owner.active || el.disabled || el !== document.activeElement || document.hidden) return;
      const draft = read();
      const reply = await send({ ...draft, kind: "key", data: key.data }).catch(() => null);
      if (!owner.active || el !== document.activeElement || document.hidden || el.value !== draft.text ||
          el.selectionStart !== draft.start || el.selectionEnd !== draft.end) return;
      if (reply?.error) report(reply.error);
      if (reply?.consumed) return;
      if (typeof reply?.data === "string") replay(el, event, reply.data, key.data);
      // A dropped reply must not lose ordinary typing. Never repeat a
      // shortcut, submission or cancellation with an unknown outcome.
      else if (!shortcut && Array.from(event.key).length === 1) replay(el, event, key.data, key.data);
    }).catch(error => { if (owner.active) report(String(error)); });
    return true;
  }
  return { binding, onBinding, revision, read, send, handle, setSelectionEnd, report };
}

export type PiEditor = ReturnType<typeof usePiEditor>;

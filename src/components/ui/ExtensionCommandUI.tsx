import { useEffect, useId, useMemo, useRef, useState } from "react";
import "./composer-commands.css";
import { t, localizeError } from "../../i18n";
import type { ExtensionUIRequest } from "../../services/composerCommands";
import { pluginText } from "./prompt-input/pluginText";
import { PluginText } from "./prompt-input/PluginLabel";

export function ExtensionCommandUI({ request, respond, active = true }: {
  request: ExtensionUIRequest;
  respond: (id: string, response: Record<string, unknown>) => Promise<void>;
  active?: boolean;
}) {
  const [value, setValue] = useState(request.prefill ?? "");
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const busyRef = useRef(false);
  const panel = useRef<HTMLElement>(null);
  const titleId = useId();
  const title = useMemo(() => pluginText(request.title ?? ""), [request.title]);
  const placeholder = request.placeholder && pluginText(request.placeholder).text;
  const secretInput = request.method === 'input' && /\b(?:api\s*key|secret|password|token)\b/i.test(title.text);
  // Formatting belongs to the label. Even identical visible labels may
  // represent different values to the extension.
  const choices = useMemo(() => (request.options ?? []).map((value, index) => ({
    index, value, label: pluginText(value),
  })), [request.options]);
  const searchable = request.method === 'select' && choices.length > 8;
  const query = filter.toLocaleLowerCase();
  const options = query ? choices.filter(option => option.label.text.toLocaleLowerCase().includes(query)) : choices;
  const send = async (response: Record<string, unknown>) => {
    if (!active || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try { await respond(request.id, response); }
    catch (error) { setError(localizeError(String(error))); setBusy(false); busyRef.current = false; }
  };
  useEffect(() => {
    if (!active) return;
    const previous = document.activeElement as HTMLElement | null;
    const element = panel.current;
    element?.querySelector<HTMLElement>('input, textarea, button')?.focus();
    return () => {
      if (previous?.isConnected && (document.activeElement === document.body || element?.contains(document.activeElement))) previous.focus();
    };
  }, [request.id, active]);
  const deadline = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!active || !request.timeout) return;
    deadline.current ??= Date.now() + request.timeout;
    const timer = setTimeout(() => { void send({ cancelled: true }); }, Math.max(0, deadline.current - Date.now()));
    return () => clearTimeout(timer);
  }, [request.id, request.timeout, active]);
  // Keep the draft in this request's React state, never in a hidden input,
  // the main composer or persistent storage.
  if (!active) return null;
  return <section ref={panel} className="prompt-command-ui" role="group" aria-labelledby={titleId} aria-busy={busy}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation(); void send({ cancelled: true }); return;
      }
      if (busyRef.current) return;
      if (request.method === 'select' && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        // Home/End retain normal text editing in the filter field.
        if (event.target instanceof HTMLInputElement && !event.key.startsWith('Arrow')) return;
        const choices = [...(panel.current?.querySelectorAll<HTMLButtonElement>('button[data-extension-option]') ?? [])];
        if (!choices.length) return;
        const current = choices.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1
          : event.key === 'ArrowDown' ? (current + 1) % choices.length : (current <= 0 ? choices.length : current) - 1;
        event.preventDefault(); event.stopPropagation(); choices[next]?.focus();
      } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement && request.method === 'select' && options[0]) {
        event.preventDefault(); event.stopPropagation(); void send({ value: options[0].value });
      } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement && secretInput) {
        event.preventDefault(); event.stopPropagation(); void send({ value });
      } else if (event.key === 'Enter' && event.target instanceof HTMLTextAreaElement &&
          (request.method === 'editor' ? event.ctrlKey || event.metaKey : !event.shiftKey)) {
        event.preventDefault(); event.stopPropagation(); void send({ value });
      }
    }}>
    <strong id={titleId} dir="auto"><PluginText value={title} /></strong>
    {request.message && <p dir="auto"><PluginText value={request.message} /></p>}
    {searchable && <input type="search" aria-label={t('筛选选项')} placeholder={t('筛选选项')}
      value={filter} disabled={busy} onChange={event => setFilter(event.target.value)} />}
    {request.method === "select" && !options.length && <p role="status">{t('没有匹配的选项')}</p>}
    {(request.method === "input" || request.method === "editor") && (secretInput
      ? <input type="password" autoComplete="off" spellCheck={false}
          aria-label={title.text || "Pi extension input"} placeholder={placeholder}
          value={value} disabled={busy} onChange={event => setValue(event.target.value)} />
      : <textarea aria-label={title.text || "Pi extension input"} placeholder={placeholder}
          value={value} disabled={busy} onChange={event => setValue(event.target.value)} />)}
    <div className="prompt-command-options">
      {request.method === "select" ? options.map(option =>
        <button type="button" data-extension-option key={option.index} disabled={busy} aria-label={option.label.text}
          onClick={() => void send({ value: option.value })} dir="auto">
          <span><PluginText value={option.label} /></span>
        </button>)
        : request.method === "confirm" ? <>
          <button type="button" disabled={busy} onClick={() => void send({ confirmed: true })}>{t("确认")}</button>
          <button type="button" disabled={busy} onClick={() => void send({ confirmed: false })}>{t("否")}</button>
        </> : <button type="button" disabled={busy} onClick={() => void send({ value })}>{t("提交")}</button>}
      <button className="prompt-command-cancel" type="button" disabled={busy}
        onClick={() => void send({ cancelled: true })}>{t("取消")}</button>
    </div>
    {error && <p role="alert"><PluginText value={error} /></p>}
  </section>;
}

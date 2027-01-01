import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp, History, Loader2, Search, X } from "lucide-react";
import { t } from "../../../i18n";
import { useConversationShortcut } from "../../../hooks/useConversationShortcut";
import { ConversationFindContext, FindSources } from "../../../hooks/useConversationFindSource";
import type { ConversationReader } from "../../../services/conversationReader";
import { watchConversation, type FindStatus } from "./conversationMatches";
import "./conversation-find.css";

export function ConversationFind({ reader, children }: { reader: ConversationReader; children: ReactNode }) {
  const [session, setSession] = useState<{ reader: ConversationReader; sources: FindSources; opener: HTMLElement | null }>();
  const bar = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const open = session?.reader === reader;
  function close() {
    setSession(undefined);
    session?.opener?.focus({ preventScroll: true });
  }
  useConversationShortcut("f", () => {
    const scroller = reader.scrollRef.current;
    if (!scroller?.clientWidth || getComputedStyle(scroller).visibility === "hidden") return false;
    if (input.current) {
      input.current.focus({ preventScroll: true });
      input.current.select();
    } else {
      const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setSession({ reader, sources: new FindSources(), opener });
    }
  });

  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<FindStatus>({ index: 0, count: 0, history: null });
  const search = useRef<ReturnType<typeof watchConversation> | null>(null);
  useLayoutEffect(() => {
    if (!open) { setSession(undefined); setQuery(""); return; }
    input.current?.focus({ preventScroll: true });
  }, [open]);
  useLayoutEffect(() => {
    if (!open || !query || !bar.current) return;
    const current = watchConversation(reader, session.sources, query, bar.current, setStatus);
    search.current = current;
    return () => { search.current = null; current.dispose(); };
  }, [reader, session, open, query]);

  const label = t("在对话中查找");
  const disabled = !query || !status.count;
  return <ConversationFindContext.Provider value={open ? session.sources : null}>
    {children}
    {open && <div ref={bar} className="conversation-find" role="search" aria-label={label}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          close();
        } else if (event.key === "Enter" && event.target === input.current) {
          event.preventDefault();
          search.current?.step(event.shiftKey ? -1 : 1);
        }
      }}>
      <Search size={15} aria-hidden="true" />
      <input ref={input} aria-label={label} placeholder={label} value={query} spellCheck={false}
        onChange={event => setQuery(event.target.value)} />
      <output aria-live="polite">{query && `${status.index}/${status.count}`}</output>
      {query && status.history === "busy" && <Loader2 size={14} className="animate-spin" aria-label={t("正在加载…")} />}
      {query && status.history === "more" && <button type="button" title={t("继续查找更早的消息")}
        aria-label={t("继续查找更早的消息")} onClick={() => search.current?.more()}><History size={15} /></button>}
      <button type="button" disabled={disabled} title={t("上一个匹配项")} aria-label={t("上一个匹配项")}
        onClick={() => search.current?.step(-1)}><ChevronUp size={16} /></button>
      <button type="button" disabled={disabled} title={t("下一个匹配项")} aria-label={t("下一个匹配项")}
        onClick={() => search.current?.step(1)}><ChevronDown size={16} /></button>
      <button type="button" title={t("关闭 (Esc)")} aria-label={t("关闭 (Esc)")} onClick={close}><X size={15} /></button>
    </div>}
  </ConversationFindContext.Provider>;
}

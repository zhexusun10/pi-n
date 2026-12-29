import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Check, MessageSquare, Search, Workflow, X } from "lucide-react";
import type { HookConversationIndex } from "../../features/conversation/composerModels";
import { t } from "../../i18n";
import { ambientHookSummary } from "../../services/ambientHookMessage";
import { workspaceKey } from "../../services/workspaceConversations";
import { formatManagedAttachmentDisplayLabel } from "../../utils/attachmentPath";

interface Props {
  index: HookConversationIndex;
  repository: string;
  runId?: string;
  selected: string;
  onChange: (id: string) => void;
}

function idHint(id: string, peers: string[]) {
  if (peers.length === 1) return "";
  let length = 8;
  while (length <= 12 && length < id.length && peers.some(other => other !== id && other.startsWith(id.slice(0, length)))) length++;
  if (length <= 12) return `ID ${id.slice(0, length)}`;
  const suffix = id.slice(-8);
  const same = peers.filter(peer => peer.endsWith(suffix));
  return `ID …${suffix}${same.length > 1 ? ` · ${same.sort().indexOf(id) + 1}` : ""}`;
}

export function HookConversationPicker({ index, repository, runId, selected, onChange }: Props) {
  const { workspaceRuns, archivedRuns, runLabels, runModes } = useSyncExternalStore(index.subscribe, index.getSnapshot);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const conversations = useMemo(() => {
    const archived = new Set(archivedRuns);
    // Count before searching or truncating so the same short ID remains visible
    // when a title is narrowed to one match and after the user selects it.
    const byTitle = new Map<string, string[]>();
    return (workspaceRuns[workspaceKey(repository)] ?? [])
      .filter(id => id !== runId && !id.startsWith("pending-") && !archived.has(id))
      .map(id => {
        const title = formatManagedAttachmentDisplayLabel(ambientHookSummary(runLabels[id] || id, true));
        const key = title.trim().replace(/\s+/g, " ").toLowerCase();
        const peers = byTitle.get(key) ?? [];
        peers.push(id);
        byTitle.set(key, peers);
        return { id, title, peers };
      });
  }, [workspaceRuns, archivedRuns, runLabels, repository, runId]);
  const choice = conversations.find(item => item.id === selected);
  useEffect(() => { if (selected && !choice) onChange(""); }, [choice, selected, onChange]);
  const search = query.trim().toLowerCase();
  const matches = choice ? [choice] : conversations.filter(item => item.title.toLowerCase().includes(search) || item.id.toLowerCase().includes(search)).slice(0, 20);

  return <div className="ambient-hook-picker">
    {!choice && <div className="ambient-hook-search">
      <Search size={14} aria-hidden="true" />
      <input ref={searchRef} type="search" aria-label={t("搜索此项目的对话")} placeholder={t("搜索此项目的对话")}
        value={query} onChange={event => setQuery(event.target.value)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "ArrowDown") {
            event.preventDefault();
            results.current?.querySelector("button")?.focus();
          } else if (event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();
            const first = results.current?.querySelector("button");
            if (matches.length === 1) first?.click();
            else first?.focus();
          }
        }} />
    </div>}
    <div ref={results} className="ambient-hook-matches" onKeyDown={event => {
      if (choice || !(event.target instanceof HTMLButtonElement)) return;
      const next = event.key === "ArrowDown" ? event.target.nextElementSibling
        : event.key === "ArrowUp" ? event.target.previousElementSibling ?? searchRef.current : null;
      if (next instanceof HTMLElement) { event.preventDefault(); next.focus(); }
    }}>
      {matches.map(({ id, title, peers }) => {
        const Icon = runModes[id] === "graph" ? Workflow : MessageSquare;
        const hint = idHint(id, peers);
        const label = hint ? `${title} · ${hint}` : title;
        return <button type="button" key={id} aria-label={choice ? t("更换对话：{0}", label) : label}
          onClick={() => {
            onChange(choice ? "" : id);
            requestAnimationFrame(() => (choice ? searchRef.current : results.current?.querySelector("button"))?.focus());
          }}>
          {choice ? <Check size={15} /> : <Icon size={15} />}<span>{title}</span>
          {hint && <code dir="ltr">{hint}</code>}{choice && <X size={14} />}
        </button>;
      })}
      {!matches.length && <p>{t("没有找到其他对话。")}</p>}
    </div>
  </div>;
}

import { useContext, useEffect, useMemo, useState } from "react";
import { Check, Copy, FileCode2, FileJson2, Folder } from "lucide-react";
import { t } from "../../i18n";
import type { HookArtifacts } from "../../services/ambientHook";
import { authoredHookId } from "../../services/ambientHookMessage";
import { ComposerModels } from "../../features/conversation/composerModels";
import { copyTextToClipboard } from "../../services/externalLink";
import { useHookArtifacts } from "./useHookGroups";
import type { ChatMessage } from "../../types";
import { HookStatusCard } from "./HookStatusCard";
import "./ambient-hook.css";

interface Props {
  turns: readonly { userMessage: ChatMessage; steerMessages?: ChatMessage[] }[];
  repository: string;
  runId: string;
  locked: boolean;
  working: boolean;
  onExpandedChange: (expanded: boolean, card: HTMLElement) => void;
}

// The localized draft's definition line survives reloads, edits and the transition
// from a provisional Direct to its real Run. Only consider the active branch's user
// turns, not tool examples, the draft's "current" binding or a woken conversation.
function writerHookIds(turns: Props["turns"]) {
  const ids = new Set<string>();
  for (const turn of turns) {
    for (const message of [turn.userMessage, ...(turn.steerMessages ?? [])]) {
      const id = message.role === "user" && authoredHookId(message.text);
      if (id) ids.add(id);
    }
  }
  return [...ids].reverse().join(",");
}

export function AmbientHookArtifacts({ turns, ...props }: Props) {
  const supported = useContext(ComposerModels)?.supportsAmbientHooks;
  const ids = useMemo(() => supported && writerHookIds(turns), [supported, turns]);
  return ids && props.repository ? <HookCards key={props.repository} {...props} ids={ids} /> : null;
}

function HookCards({ repository, ids, runId, locked, working, onExpandedChange }: Omit<Props, "turns"> & { ids: string }) {
  const { groups, visible, failed, refreshing, confirmedPause, refresh, retry } = useHookArtifacts(repository, ids, working);
  return <>
    {visible && failed && <div className="ambient-artifacts ambient-hook-read-error" role="alert">
      {t("无法读取 Hook 产物。")}<button type="button" disabled={refreshing} onClick={retry}>{t("重试")}</button>
    </div>}
    {groups.map(group => <HookStatusCard key={group.directory} group={group} runId={runId}
      visible={visible} onExpandedChange={onExpandedChange}
      confirmedPause={confirmedPause(group.id)} repository={repository} locked={locked || failed}
      stale={failed} refresh={refresh}>
      <ArtifactFiles group={group} />
    </HookStatusCard>)}
  </>;
}

export function ArtifactFiles({ group: { directory, files, truncated } }: { group: HookArtifacts }) {
  const [copied, setCopied] = useState("");
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(""), 1800);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = (path: string, name: string) => <button type="button" className="icon-button"
    aria-label={t("复制路径：{0}", name)} aria-description={copied === path ? t("已复制") : undefined}
    onClick={async () => setCopied(await copyTextToClipboard(path) ? path : "failed")}>
    {copied === path ? <Check size={14} /> : <Copy size={14} />}
  </button>;
  return <div className="ambient-artifact-list">
    <div className="ambient-artifact-folder">
      <Folder size={15} />
      <code>
        {directory.split(/(?=[/\\])/).map((part, index) => <span key={index}>{part}<wbr /></span>)}
      </code>
      {copy(directory, directory)}
    </div>
    {files.map(path => {
      const relative = path.slice(directory.length + 1);
      return <div className="ambient-artifact-file" key={path}>
        {relative === "hook.json" ? <FileJson2 size={15} /> : <FileCode2 size={15} />}
        <code aria-description={path}>{relative}</code>{copy(path, relative)}
      </div>;
    })}
    {truncated ? <p>{t("文件较多，仅显示部分产物。")}</p> : !files.length && <p>{t("尚未生成文件。")}</p>}
    {copied === "failed" && <p role="alert">{t("复制失败，请检查剪贴板权限。")}</p>}
  </div>;
}

import { createContext, useContext, useEffect, useState } from "react";
import { Check, Copy, Forward, Split } from "lucide-react";
import { t } from "../i18n";
import { copyTextToClipboard } from "../services/externalLink";
import { visibleAssistantText } from "../services/streamingMarkdown";
import type { TranscriptItem } from "../types";
import { ConversationBranches } from "./ConversationBranches";
import { MessageTime } from "./MessageTime";

export const ExecutionEnd = createContext<number | null>(null);

export function BranchDivider({ compile = false }: { compile?: boolean }) {
  return <div className="conversation-branch-divider" role="separator">
    {compile ? t("从这里开始使用 Compile") : t("从这里开始被分支的新对话")}
  </div>;
}

export function ReplyActions({ reply }: { reply: NonNullable<TranscriptItem["reply"]> }) {
  const conversation = useContext(ConversationBranches);
  const executionEnd = useContext(ExecutionEnd);
  const [copied, setCopied] = useState<boolean | null>(null);
  useEffect(() => {
    if (copied === null) return;
    const timer = setTimeout(() => setCopied(null), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const label = copied ? t("已复制") : t("复制");
  const { checkpoint } = reply;
  const branch = conversation?.branch;
  const lineage = conversation?.inherited?.lineage;
  // The newest divider is outside the paged transcript, so it stays visible
  // even when the last inherited reply hasn't been hydrated yet.
  const previousFork = checkpoint?.entryId && lineage?.some((point, index) =>
    index < lineage.length - 1 && point.entry_id === checkpoint.entryId);
  return <>
    <div className="chat-bubble-tools reply-actions">
      <MessageTime timestamp={reply.completedAt ?? executionEnd} />
      <button type="button" className={`chat-message-copy-btn${copied ? " copied" : ""}`}
        aria-label={label} onClick={async () => setCopied(await copyTextToClipboard(visibleAssistantText(reply.text)))}>
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </button>
      {checkpoint && branch && conversation.runId && !conversation.runId.startsWith("pending-") && <>
        <button type="button" aria-label={t("分支")}
          onClick={() => branch(conversation.runId, checkpoint)}>
          <Split size={13} className="conversation-branch-icon" />
        </button>
        {conversation.allowCompile && (
          <button type="button" aria-label={t("转到 Compile")}
            onClick={() => branch(conversation.runId, checkpoint, "graph")}>
            <Forward size={13} />
          </button>
        )}
      </>}
      {copied === false && <span role="status">{t("复制失败，请检查剪贴板权限。")}</span>}
    </div>
    {previousFork && <BranchDivider />}
  </>;
}

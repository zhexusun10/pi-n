import { OpenEditorContext } from "./ui/prompt-input/shared";
import type { EditSession } from "../features/conversation/application/editSession";
import type { EditMessage } from "../features/conversation/application/submission";
import { createContext, memo, use, useCallback } from "react";
import type { ChatMessage, FileAttachment, ImageAttachment, TranscriptItem } from "../types";
import { ToolCallCard } from "./ToolCallCard";
import { ThinkingCard } from "./ThinkingCard";
import { CompactedCard } from "./CompactedCard";
import { TranscriptErrorCard } from "./TranscriptErrorCard";
import { ActivitySummaryRow, NoticeTransitionRow, type CardsTransitionPhase } from "./ActivitySummaryRow";
import { EditableUserBubble } from "./views/ChatBubbles";
import { AnimatedUserTurn } from "./AnimatedUserTurn";
import { AssistantReplyRow } from "./TranscriptStreamOrder";

function mergeImageMetadata(
  primary?: ImageAttachment[],
  fallback?: ImageAttachment[],
): ImageAttachment[] | undefined {
  if (!primary?.length) return fallback;
  if (!fallback?.length) return primary;
  let changed = false;
  const merged = primary.map((img, idx) => {
    if (img.originalPath && img.name) return img;
    const match = fallback.find(candidate => candidate.data === img.data) ?? fallback[idx];
    if (!match) return img;
    const name = img.name ?? match.name;
    const originalPath = img.originalPath ?? match.originalPath;
    if (name === img.name && originalPath === img.originalPath) return img;
    changed = true;
    return { ...img, ...(name ? { name } : {}), ...(originalPath ? { originalPath } : {}) };
  });
  return changed ? merged : primary;
}

// A transient request lock disables the action without removing it from editable turns.
export const TranscriptEditLocked = createContext(false);

type TranscriptSource = { message: ChatMessage; submit: EditMessage };
export type EditTranscriptUser = (item: TranscriptItem) => TranscriptSource | undefined;
export type TranscriptEditor = TranscriptSource & { id: string; session?: EditSession };

export const TranscriptRow = memo(function TranscriptRow({ item, streamingText = false, revealInitial = false, expanded, cardsTransition, animateNotices, showNotices = false, getChildExpanded, onExpandedChange, onChildResize, onChildExpandedChange, editor, draft,
  onDraftChange, onStartEdit, onCancelEdit, onEditUser, steerAttachments }: {
  item: TranscriptItem; streamingText?: boolean; revealInitial?: boolean; expanded?: boolean;
  cardsTransition?: CardsTransitionPhase;
  animateNotices?: boolean;
  showNotices?: boolean;
  getChildExpanded?: (id: string) => boolean | undefined;
  onExpandedChange: (id: string, expanded: boolean, card?: HTMLElement) => void;
  onChildResize?: (expanded: boolean, card?: HTMLElement) => void;
  onChildExpandedChange?: (child: TranscriptItem, expanded: boolean, card?: HTMLElement) => void;
  editor?: TranscriptEditor; draft: string; onDraftChange: (text: string) => void;
  onStartEdit: (editor: TranscriptEditor) => void; onCancelEdit: (owner: TranscriptEditor) => void;
  onEditUser?: EditTranscriptUser;
  steerAttachments?: { text?: string; images?: ImageAttachment[]; files?: FileAttachment[] };
}) {
  const expand = useCallback((value: boolean, card?: HTMLElement) => onExpandedChange(item.id, value, card), [item.id, onExpandedChange]);
  // Keep execution rows in the exact same layout as the Planner transcript:
  // rows sit directly in the shared list (which owns the 10px card rhythm),
  // and text uses the shared chat bubble classes.
  if (item.type === "divider") return <div className="transcript-divider" role="separator" aria-hidden="true" />;
  if (item.type === "activity_summary") return <ActivitySummaryRow item={item} expanded={expanded} transitionPhase={cardsTransition} showNotices={showNotices} getChildExpanded={getChildExpanded} onExpandedChange={expand} onChildResize={onChildResize} onChildExpandedChange={onChildExpandedChange} />;
  if (item.type === "tool_call") return <ToolCallCard item={item} expanded={expanded} onExpandedChange={expand}
    getChildExpanded={getChildExpanded} onChildResize={onChildResize} onChildExpandedChange={onChildExpandedChange} />;
  if (item.type === "compaction") return <CompactedCard item={item} showCost={showNotices} expanded={expanded} onExpandedChange={expand} />;
  if (item.type === "notice") return <NoticeTransitionRow item={item} expanded={expanded} onExpandedChange={expand}
    transitionPhase={animateNotices ? cardsTransition : "idle"} />;
  if (item.type === "thinking") return <ThinkingCard item={item} isStreaming={item.status === "running"}
    title="Chain of Thought"
    defaultExpanded={item.defaultExpanded ?? (item.status === "running")} autoExpandWhileStreaming={true} expanded={expanded} onExpandedChange={expand} />;
  if (item.errorItems || ((item.type === "text" || item.type === "system") && (item.isError || item.status === "error"))) {
    return <TranscriptErrorCard item={item} expanded={expanded} onExpandedChange={expand} />;
  }
  if (item.type === "system") return <div className={`transcript-row system-row ${item.isError ? "error" : ""}`}>
    <span className={`system-pill${item.isError && item.role === "assistant" ? " conversation-error-message" : ""}`}>{item.content}</span>
  </div>;
  if (item.role === "user") {
    const editLocked = use(TranscriptEditLocked);
    const openEditor = use(OpenEditorContext);
    const displayedText = item.steerRequestId && steerAttachments?.text !== undefined ? steerAttachments.text : (item.content || "");
    const resolvedImages = mergeImageMetadata(item.images, steerAttachments?.images);
    return <AnimatedUserTurn id={item.steerRequestId ? `msg-${item.steerRequestId}` : item.id} animateAppear={item.animateAppear}
    className="chat-message-row user planner-user-turn"><EditableUserBubble text={displayedText} timestamp={item.timestamp}
    images={resolvedImages} files={item.files ?? steerAttachments?.files}
    editing={!!editor} editSession={editor?.session} draft={draft} onDraftChange={onDraftChange} disabled={editLocked}
    onEdit={onEditUser ? () => {
      // Resolve the byte offset while the corresponding history window is
      // still mounted. Paging or hydration may replace that window on Save.
      const source = onEditUser({ ...item, images: resolvedImages, files: item.files ?? steerAttachments?.files });
      if (source) onStartEdit({ ...source, id: item.id, session: openEditor?.(source.message) });
    } : undefined}
    onCancel={() => { if (editor) onCancelEdit(editor); }} onSend={async (text, edit) => {
      if (!editor || !onEditUser) return false;
      if (await editor.submit(editor.message, text, edit) === false) return false;
      onCancelEdit(editor);
      return true;
    }} /></AnimatedUserTurn>;
  }
  // Keep virtualized Markdown rows out of Motion's transform layer: fenced code
  // contains its own horizontal scroller, and transformed scrollable descendants
  // can leave a stale compositor copy at the viewport edge during scrollback.
  if (item.isError || item.status === "error") {
    return <div className="chat-message-row assistant">
      <div className="node-error" style={{ margin: "4px 0" }}>{item.content || ""}</div>
    </div>;
  }
  return <AssistantReplyRow item={item} streaming={streamingText || item.status === "running"} revealInitial={revealInitial} />;
});

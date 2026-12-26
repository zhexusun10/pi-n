import type { EditSession } from "../../../features/conversation/application/editSession";
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import { Plus } from "lucide-react";
import { t } from "../../../i18n";
import type { ManualNodeRequest, Snapshot } from "../../../types";
import { type graphCardIds, selectedMergerNode } from "../../../lib/graphNodeIdentity";
import { useStableCallback } from "../../../hooks/useStableCallback";
import { getDesktopTitlebarInset } from "../../../services/desktopPlatform";

interface Options {
  state: Snapshot;
  selected: string;
  setSelected: (node: string) => void;
  setSelectedMergerId: (id: string) => void;
  onCancelEditMessage?: () => void;
  onAddManualNode: (runId: string, request: ManualNodeRequest) => Promise<boolean>;
  busy: boolean;
  showConversation: (focus: boolean) => void;
}

export function useNodeEditor({ state, selected, setSelected, setSelectedMergerId, onCancelEditMessage,
  onAddManualNode, busy, showConversation }: Options) {
  const [attemptId, setAttemptId] = useState("");
  const [taskEdit, setTaskEdit] = useState<EditSession | null>(null);
  const cancelTaskEdit = (owner?: EditSession) => setTaskEdit(current => owner && owner !== current ? current : null);
  const [taskDraft, setTaskDraft] = useState("");
  const [creatingNode, setCreatingNode] = useState(false);
  const [pending, setPending] = useState<{ runId: string; id: string } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  // A cancelled form can reopen in the same Run before its save resolves.
  const form = useRef<object | null>(null);
  const cancel = () => { form.current = null; setCreatingNode(false); };
  useEffect(() => {
    cancel();
    setMenu(null);
    return () => { form.current = null; };
  }, [state.runId]);
  useLayoutEffect(() => {
    setAttemptId("");
    setTaskEdit(null);
    setTaskDraft("");
    onCancelEditMessage?.();
  }, [selected, state.runId]);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    window.addEventListener("click", close);
    // Sidebar menu handlers stop bubbling; close this menu in capture first.
    window.addEventListener("contextmenu", close, true);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("contextmenu", close, true);
      window.removeEventListener("keydown", escape);
    };
  }, [menu]);
  const openGraphMenu = useStableCallback((event: ReactMouseEvent | MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setMenu({ x: event.clientX, y: event.clientY });
  });
  const select = (id: string, cards: ReturnType<typeof graphCardIds>) => {
    if (!id) { setSelected(""); setSelectedMergerId(""); return; }
    cancel();
    showConversation(true);
    const merger = selectedMergerNode(state.graph, state.mergers, id, "", cards);
    const attempts = merger ? (state.mergers ?? []).filter(item => item.node === merger) : [];
    const attempt = attempts.find(item => item.status === "running") ?? attempts.at(-1);
    setSelected(id);
    setSelectedMergerId(attempt?.id ?? "");
    setAttemptId(attempt?.id ?? "");
  };
  const save = async (request: ManualNodeRequest) => {
    const owner = form.current;
    const preview = { runId: state.runId, id: request.node.id };
    setPending(preview);
    try {
      const accepted = await onAddManualNode(preview.runId, request);
      if (accepted && owner && form.current === owner) {
        cancel();
        setSelectedMergerId("");
        setSelected(preview.id);
      }
      return accepted;
    } finally {
      setPending(current => current === preview ? null : current);
    }
  };
  const graphMenu = menu && createPortal(
    <div className="context-menu" role="menu" style={{
      left: Math.max(8, Math.min(menu.x, window.innerWidth - 180)),
      top: Math.max(getDesktopTitlebarInset() + 8, Math.min(menu.y, window.innerHeight - 50)),
    }} onClick={event => event.stopPropagation()}>
      <button type="button" role="menuitem" className="context-menu-item"
        disabled={!state.runId || state.runId.startsWith("pending-") || busy || state.phase === "followup" ||
          state.mergers?.some(merger => merger.status === "running") ||
          (!state.approved && !["awaiting_approval", "rejected"].includes(state.phase)
            && !(state.phase === "completed" && state.graph.nodes.length === 0))}
        onClick={() => {
          setMenu(null);
          form.current = {};
          setSelected("");
          setSelectedMergerId("");
          setCreatingNode(true);
          showConversation(false);
        }}>
        <Plus size={14} /><span>{t("新建节点")}</span>
      </button>
    </div>, document.body,
  );
  return { attemptId, creatingNode, graphMenu, openGraphMenu, select, save, cancel,
    savingNodeId: pending?.runId === state.runId ? pending.id : undefined,
    task: { taskEdit, setTaskEdit, cancelTaskEdit, taskDraft, setTaskDraft } };
}

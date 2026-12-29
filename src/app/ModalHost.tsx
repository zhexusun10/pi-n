import { memo, useEffect, useMemo, useSyncExternalStore, type ComponentProps, type Dispatch, type SetStateAction } from "react";
import { version as appVersion } from "../../package.json";
import { lazyDialog } from "../components/ui/lazySurface";
import { LazyConfirmModal } from "../components/modals/lazyDialogs";
import { AnimatePresence } from "motion/react";
import type { ConversationIndex } from "../features/conversation/conversationIndex";
import type { RunSnapshotStore } from "../services/runSnapshotStore";
import type { ConfirmModalState } from "../components/modals/ConfirmModal";
import type { Config, PlanMode } from "../types";
import { editableGraphDraft } from "../services/snapshotOrdering";
import { capabilityReason, runPermissions } from "../lib/runCapabilities";
import { workspaceKey } from "../services/workspaceConversations";

// This is an announcement for exactly one release, not a general startup screen.
const UpgradeNotice = appVersion === "3.0.0"
  ? lazyDialog("UpgradeNotice", () => import("../components/modals/UpgradeNotice")) : null;
const ApprovalModal = lazyDialog("ApprovalModal", () => import("../components/modals/ApprovalModal"));
const SettingsModal = lazyDialog("SettingsModal", () => import("../components/modals/SettingsModal"), { loadingCard: false });
const EditorModal = lazyDialog("EditorModal", () => import("../components/modals/EditorModal"));
const SearchModal = lazyDialog("SearchModal", () => import("../components/modals/SearchModal"));
const AmbientHookManager = lazyDialog("AmbientHookManager", () => import("../components/ambient-hook/AmbientHookManager"));

// Search needs live archive badges and labels, but only while it is open.
function ConversationSearch({ index, ...props }: ComponentProps<typeof SearchModal> & { index: ConversationIndex }) {
  const runLabels = useSyncExternalStore(index.subscribe, () => index.getSnapshot().runLabels);
  const archivedRuns = useSyncExternalStore(index.subscribe, () => index.getSnapshot().archivedRuns);
  const archivedRunIds = useMemo(() => new Set(archivedRuns), [archivedRuns]);
  return <SearchModal {...props} archivedRunIds={archivedRunIds} runLabels={runLabels} />;
}

export type WorkbenchModal = "settings" | "editor" | "approval" | "search" | "hooks" | null;

type Props = {
  modal: WorkbenchModal;
  setModal: Dispatch<SetStateAction<WorkbenchModal>>;
  confirmModal: ConfirmModalState | null;
  setConfirmModal: (confirmation: ConfirmModalState | null) => void;
  index: ConversationIndex;
  snapshots: RunSnapshotStore;
  config: Config;
  busy: boolean;
  repositoryBlocked: boolean;
  setError: (message: string) => void;
  currentRunId: string;
  currentRunMode?: PlanMode;
  dataPath: string;
  previousDataPath?: string;
  onDismissDataNotice: () => void;
  envOverrides: Record<string, string>;
  focusUpdate: boolean;
  onCloseSettings: () => void;
  onSaveConfig: ComponentProps<typeof SettingsModal>["onSaveConfig"];
  onSaveGraph: ComponentProps<typeof EditorModal>["onSave"];
  onApprove: () => void;
  onSelectMatch: ComponentProps<typeof SearchModal>["onSelectMatch"];
};

export const ModalHost = memo(function ModalHost({
  modal, setModal, confirmModal, setConfirmModal, index, config, busy, repositoryBlocked, setError,
  snapshots, currentRunId, currentRunMode, dataPath, previousDataPath, onDismissDataNotice, envOverrides, focusUpdate, onCloseSettings, onSaveConfig, onSaveGraph,
  onApprove, onSelectMatch,
}: Props) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.metaKey === event.ctrlKey || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "g") return;
      if (confirmModal || (modal && modal !== "search")) return;
      // Do not hijack Ctrl+G while typing in the composer, inline edits or
      // other editable controls outside a dialog. The search input itself
      // remains a dialog target so Ctrl+G can close/reopen search.
      const target = event.target instanceof Element ? event.target : null;
      if (target && !target.closest('[aria-modal="true"]') &&
          target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
      if (modal !== "search" && document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      setModal(prev => prev === "search" ? null : "search");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modal, confirmModal, setModal]);

  // Only graph dialogs need the full live snapshot. Settings and search
  // should not rerender as execution output arrives behind them.
  const state = useSyncExternalStore(snapshots.subscribeView, () =>
    modal === "editor" || modal === "approval" ? snapshots.getView() : null);
  const edit = state && state.runId !== "" ? runPermissions(state).editGraph : undefined;
  const currentRepoPath = workspaceKey(config.repository);
  const close = () => setModal(null);
  return (
      <AnimatePresence>
        {UpgradeNotice && previousDataPath && !modal && !confirmModal && (
          <UpgradeNotice key={previousDataPath} path={previousDataPath} onClose={onDismissDataNotice} />
        )}
        {modal === "settings" && (
          <SettingsModal key="settings-modal" isOpen onClose={onCloseSettings} config={config}
            dataPath={dataPath} envOverrides={envOverrides} conversationScoped={!!currentRunId}
            directConversation={!!currentRunId && currentRunMode === "serial"}
            focusUpdate={focusUpdate} onSaveConfig={onSaveConfig} />
        )}
        {modal === "editor" && state && (
          <EditorModal key={`editor-modal-${state.runId || currentRepoPath}`} isOpen onClose={close}
            initialGraph={state.graph} draft={editableGraphDraft(state)} busy={busy}
            active={!!edit && !edit.allowed} disabledReason={capabilityReason(edit)}
            onSave={onSaveGraph} onError={setError} />
        )}
        {modal === "approval" && state && (
          <ApprovalModal key="approval-modal" isOpen onClose={close} state={state} config={config}
            busy={busy || repositoryBlocked} onAdjustPlan={() => setModal("editor")} onApprove={onApprove} />
        )}
        {modal === "hooks" && (
          <AmbientHookManager key={`hooks-${currentRepoPath}`} repository={config.repository} onClose={close} />
        )}
        {modal === "search" && (
          <ConversationSearch key={`search-modal-${currentRepoPath}`} index={index} repository={config.repository}
            currentRunId={currentRunId} onClose={close} onSelectMatch={onSelectMatch} />
        )}
        {confirmModal && (
          <LazyConfirmModal key="confirm-modal" config={confirmModal} onClose={() => setConfirmModal(null)} />
        )}
      </AnimatePresence>
  );
});

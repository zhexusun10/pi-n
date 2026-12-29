import { useEffect, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useWorkspaceTerminals } from "../../hooks/useWorkspaceTerminals";
import { t } from "../../i18n";
import { repositoryApi } from "../../services/backend/repositories";
import { retentionApi } from "../../services/backend/retention";
import { normalizeWorkspacePath, selectWorkspaceProject, workspaceKey } from "../../services/workspaceConversations";
import { emptySnapshot, type ProjectItem, type WorkspaceDirectory } from "../../types";
import type { ConversationSession } from "../conversation/useConversationSession";
import type { RunForeground } from "../../hooks/useRunForeground";
import type { RunContext } from "../conversation/application/runPublication";
import type { ConfirmModalState } from "../../components/modals/ConfirmModal";
import type { RepositoryAccess } from "../../hooks/useRepositoryStatus";
import type { PlannerSession } from "../planner/usePlannerSession";
import type { Settings } from "../settings/useSettings";
import type { WorkspaceStore } from "./workspaceStore";

interface WorkspaceInputs extends Pick<RunContext, "index" | "snapshots"> {
  repositoryStatus: RepositoryAccess["repositoryStatus"];
  foreground: Pick<RunForeground, "run" | "foregroundGeneration">;
  setConfirmModal: (confirmation: ConfirmModalState) => void;
}

export function useWorkspaceActions(workspace: WorkspaceStore, settings: Settings, inputs: WorkspaceInputs,
  session: ConversationSession, planningRecovery: PlannerSession["planningRecovery"]) {
  const { config: { repository }, isBootstrapReady, selectRepository } = settings;
  const { repositoryStatus, setConfirmModal, index, snapshots } = inputs;
  const { run, foregroundGeneration } = inputs.foreground;
  const { detachForeground, showHome, forgetRuns, clearWorkspaceDraft } = session;
  const workspaceTerminals = useWorkspaceTerminals(repository);
  const [isOpeningProject, setIsOpeningProject] = useState(false);
  const [openedProjectSeq, setOpenedProjectSeq] = useState(0);

  // Inspect the clicked card without navigating away from the current draft
  // or conversation. A deliberate workspace switch dismisses the review.
  const [localProject, setLocalProject] = useState<WorkspaceDirectory | null>(null);
  const openLocalChanges = useStableCallback(({ path, name }: ProjectItem) => setLocalProject({ path, name }));
  const closeLocalChanges = useStableCallback(() => setLocalProject(null));
  useEffect(closeLocalChanges, [repository, closeLocalChanges]);

  const openProject = useStableCallback((directory?: WorkspaceDirectory) => {
    if (isOpeningProject) return;
    setIsOpeningProject(true);
    return run(async () => {
      try {
        const pending = planningRecovery.capture(repository);
        const info = directory ?? await repositoryApi.pickRepository();
        if (!planningRecovery.current(pending)) return;
        if (!info) {
          void planningRecovery.restore(pending, snapshots.getView());
          return;
        }
        const path = normalizeWorkspacePath(info.path);
        detachForeground(path);
        const scope = planningRecovery.capture(path);
        workspace.open(info);
        selectRepository(path, { ...info, path });
        setOpenedProjectSeq(seq => seq + 1);
        showHome(path);
        void planningRecovery.restore(scope, emptySnapshot);
      } finally {
        setIsOpeningProject(false);
      }
    });
  });

  // Notification navigation binds a project only after the target read succeeds,
  // without detaching again or passing through the landing view.
  const selectProjectIdentity = (project: ProjectItem) => {
    const path = normalizeWorkspacePath(project.path);
    selectRepository(path, { name: project.name, path });
    workspace.select(project);
  };

  const selectProject = useStableCallback((project: ProjectItem) => {
    if (workspaceKey(repository) === workspaceKey(project.path)) return;
    const path = normalizeWorkspacePath(project.path);
    detachForeground(path);
    selectProjectIdentity(project);
    showHome(path);
  });

  const leaveProject = (nextRepository = "") => {
    detachForeground("");
    selectRepository(nextRepository, null);
    showHome(nextRepository);
  };

  // A missing source directory only invalidates its binding. Keep its
  // conversations and drafts in case the same path becomes available again.
  const forgetMissingWorkspace = useStableCallback(() => {
    if (!workspaceKey(repository)) return;
    workspace.remove(repository);
    // Neither the picker nor bootstrap should be detached by a status check.
    if (isOpeningProject || !isBootstrapReady) return;
    leaveProject(selectWorkspaceProject(workspace.getSnapshot(), "")?.path);
  });
  useEffect(() => {
    if (repository && !repositoryStatus?.valid && repositoryStatus?.missing === true) forgetMissingWorkspace();
  }, [repository, forgetMissingWorkspace, isBootstrapReady, isOpeningProject, repositoryStatus]);

  const removeProject = useStableCallback((project: ProjectItem) => {
    setConfirmModal({
      title: t("移除项目"),
      message: t("确定从项目列表中移除「{0}」吗？", project.name),
      detail: t("路径: {0}\n将删除此项目的所有会话日志及缓存，不会删除源项目文件。", project.path),
      confirmText: t("移除项目"),
      danger: true,
      onConfirm: () => run(async () => {
        const key = workspaceKey(project.path);
        const generation = foregroundGeneration.current;
        if (index.getSnapshot().workspaceRuns[key]?.some(id => id.startsWith("pending-"))) {
          throw new Error(t("项目仍有正在进行的任务，请先停止并等待结束。"));
        }
        // Only the backend knows the complete set, including Runs never opened here.
        const deleted = await retentionApi.deleteWorkspace(project.path);
        forgetRuns(new Set(deleted), key);
        session.workbenchRefs.forget(project.path);
        clearWorkspaceDraft(project.path);
        workspaceTerminals.closeTerminalForPath(project.path);
        workspace.remove(project.path);
        setLocalProject(current => current && workspaceKey(current.path) === key ? null : current);
        if (generation === foregroundGeneration.current && workspaceKey(repository) === key) leaveProject();
      }),
    });
  });

  const archiveProject = useStableCallback((project: ProjectItem) => {
    workspace.archive(project, true);
    if (workspaceKey(repository) !== workspaceKey(project.path)) return;
    const next = selectWorkspaceProject(workspace.getSnapshot(), "");
    if (next) selectProject(next);
    else leaveProject();
  });
  const unarchiveProject = useStableCallback((project: ProjectItem) => {
    workspace.archive(project, false);
    const restored = workspace.findProject(project.path);
    if (!repository && restored) selectProject(restored);
  });

  return {
    workspaceTerminals, isOpeningProject, openedProjectSeq, openProject, selectProject, selectProjectIdentity,
    localProject, openLocalChanges, closeLocalChanges,
    removeProject, archiveProject, unarchiveProject, reorderProjects: workspace.reorder, findProject: workspace.findProject,
  };
}

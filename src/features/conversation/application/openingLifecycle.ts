import { t } from "../../../i18n";
import { emptySnapshot, type ChatMessage, type Config, type FileAttachment, type ImageAttachment, type PlanMode } from "../../../types";
import { directConfig } from "../../../services/configFields";
import { indexOriginalImagePath } from "../../../services/originalImagePreview";
import { stripManagedAttachmentMentions } from "../../../utils/attachmentPath";
import { resetPresentedCardIds } from "../../../services/cardAnimations";
import { completionNotificationsEnabled } from "../../../services/displayPreferences";
import { requestBrowserNotificationPermission } from "../../../services/completionNotifications";
import type { WorkbenchSessionRef } from "../../../services/apiContract.generated";
import type { OpeningDisposition } from "../../../lib/openingDisposition";
import type { ComposerDrafts, RunComposerDrafts } from "../../../services/composerDrafts";
import type { LandingGoal } from "../../../services/landingDraft";
import type { RunContext } from "./runPublication";
import type { WorkbenchOpening, WorkbenchRefs } from "./workbenchRefs";
import type { RunStarts } from "./runStarts";
import { claimOpeningDraft } from "./openingDraft";
import { openingAdmission } from "./openingAdmission";

export interface OpeningOptions {
  commandInstance?: string;
  sentAt?: number;
  fromHome?: boolean;
  onRunStarted?: () => void;
  requestId?: string;
  opening?: WorkbenchOpening;
  literalSlash?: boolean;
  displayText?: string;
  rawText?: string;
  files?: Array<File | FileAttachment>;
  images?: ImageAttachment[];
}

export function userMessage(goal: string, options: OpeningOptions, runId?: string, edited?: ChatMessage): ChatMessage {
  return {
    ...edited, id: edited?.id || `msg-${options.requestId ?? Date.now()}`,
    parentId: null, role: "user", text: options.displayText ?? goal, images: options.images,
    files: options.files?.length ? options.files.map(({ name, size, type }) => ({ name, size, type })) : edited?.files,
    timestamp: Date.now(), runId,
  };
}

export function openingView(runId: string, mode: PlanMode, config: Config, goal: string, message: ChatMessage) {
  const state = { ...emptySnapshot, runId, planType: mode, originalGoal: goal,
    config: mode === "serial" ? directConfig(config) : config,
    phase: mode === "serial" ? "" as const : "planning" as const };
  return { state, messages: [message] };
}

export type OpeningView = ReturnType<typeof openingView>;

export type StartResult = { accepted: boolean; completion: Promise<boolean> };

export type OpeningContext = RunContext & {
  session: {
    workbenchRefs: WorkbenchRefs;
    landingGoal: LandingGoal;
    landingComposerDraftsRef: { current: ComposerDrafts };
    runDrafts: RunComposerDrafts;
    setSessionEntries(messages: ChatMessage[]): void;
    handleCancelEditMessage(): void;
    replaceProvisionalRunId(from: string, to: string, label: string, repository: string): void;
    removeProvisionalRunId(id: string): void;
  };
  starts: RunStarts;
  setGoal(goal: string): void;
  setSelected(id: string): void;
  setRouteType(mode: PlanMode): void;
};

export function rejected(): StartResult {
  return { accepted: false, completion: Promise.resolve(false) };
}

/** Capture a single submission's resources before publishing the provisional
 * row. Only its verified receipt can promote the row, even after navigation. */
export function beginOpening(context: OpeningContext, mode: PlanMode, goal: string, options: OpeningOptions,
  failure: (error: unknown) => OpeningDisposition, ref?: WorkbenchSessionRef, prepared?: OpeningView,
  edited?: ChatMessage, revision?: string) {
  const { config, session, index, snapshots, starts } = context;
  const repo = config.repository;
  const admission = starts.beginRun(mode, revision, prepared?.state.runId);
  if (admission.blockedBy) return { error: admission.blockedBy === "graph"
    ? t("另一个对话仍在规划中；请等待规划完成后再提交新对话，旧会话不会被中断。")
    : t("会话暂时繁忙，请稍后重试。") };
  const binding = ref && session.workbenchRefs.claim(repo, ref);
  if (ref && !binding) {
    admission.finish();
    return { error: t("会话已切换，请重试。") };
  }
  if (!revision) resetPresentedCardIds();
  if (completionNotificationsEnabled()) void requestBrowserNotificationPermission();
  const { provisionalId } = admission;
  const draft = provisionalId && options.fromHome
    ? claimOpeningDraft(session.landingComposerDraftsRef.current, repo, session.landingGoal,
        options.opening ? session.runDrafts.forRun(provisionalId, repo) : undefined) : undefined;
  const submission = openingAdmission(binding, draft, () => options.rawText ?? stripManagedAttachmentMentions(goal), failure);
  const message = prepared?.messages[0] ?? userMessage(goal, options, provisionalId ?? revision, edited);
  const work = Symbol("opening");
  snapshots.indicators.beginLocalWork(work, provisionalId ?? revision!);
  if (provisionalId) {
    context.setGoal("");
    context.setRouteType(mode);
    context.setSelected("");
    index.recordRunToWorkspace(provisionalId, repo, goal, mode);
    const initial = prepared ?? openingView(provisionalId, mode, config, goal, message);
    session.setSessionEntries(initial.messages);
    snapshots.updateView(initial.state);
  }
  if (!edited) session.handleCancelEditMessage();
  return {
    admission, provisionalId, submission, message,
    promote(runId: string, repository?: string) {
      admission.confirm(runId);
      if (provisionalId) {
        options.images?.forEach(image => indexOriginalImagePath(image, runId));
        session.replaceProvisionalRunId(provisionalId, runId, goal, repository || repo);
        draft?.transferred();
      }
      options.onRunStarted?.();
    },
    finish() {
      submission.finish();
      admission.finish();
      snapshots.indicators.endLocalWork(work);
    },
  };
}

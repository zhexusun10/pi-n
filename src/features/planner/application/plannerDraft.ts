import type { PlanMode } from "../../../types";
import { ComposerDrafts, revokePreview } from "../../../services/composerDrafts";
import { landingDraftKey, type LandingGoal } from "../../../services/landingDraft";

/** Claim before dispatch, not at completion. Another home composer can accept
 * a fresh draft while this request is in flight. Only restore into empty slots. */
export function claimPlannerDraft(drafts: ComposerDrafts, repository: string, mode: PlanMode,
  landing: LandingGoal, extensionId?: string) {
  const key = landingDraftKey(repository);
  const extensionKey = ComposerDrafts.extensionKey(key, mode);
  const ids = drafts.extensionDraftIds;
  if (extensionId && ids.get(extensionKey) === extensionId) ids.delete(extensionKey);
  const claim = landing.claim(repository);
  const attachments = [...drafts.attachments(key)];
  drafts.clearAttachments(key, { revoke: false });
  return {
    uncertain: claim.uncertain,
    restore(extensionExpired: boolean, fallback = "") {
      // Text and attachments form a single draft. Never append old files
      // to a newly typed prompt (or an old prompt to new files).
      if (drafts.attachment(key) || !claim.restore(fallback)) return;
      if (extensionId && !extensionExpired && !ids.has(extensionKey)) ids.set(extensionKey, extensionId);
      if (attachments.length) {
        drafts.setAttachments(key, attachments.splice(0), { revokeReplaced: false });
      }
    },
    release() {
      claim.release();
      for (const item of attachments.splice(0)) revokePreview(item);
    },
  };
}

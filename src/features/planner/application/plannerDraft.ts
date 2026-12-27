import type { PlanMode } from "../../../types";
import { ComposerDrafts, revokePreview } from "../../../services/composerDrafts";
import { landingDraftKey, type LandingGoal } from "../../../services/landingDraft";

/** Claim before dispatch, not at completion. Another home composer can accept
 * a fresh draft while this request is in flight. Only restore into empty slots. */
export function claimPlannerDraft(drafts: ComposerDrafts, repository: string, mode: PlanMode,
  landing: LandingGoal, extensionId?: string, carry?: ComposerDrafts) {
  const key = landingDraftKey(repository);
  const sessions = drafts.homeSessions;
  const home = sessions.get(key);
  const claimed = extensionId && home && (home.opening ?? home.id) === extensionId && home.selected === mode ? home : undefined;
  if (claimed) sessions.delete(key);
  const claim = landing.claim(repository);
  const text = claim.text;
  const attachments = [...drafts.attachments(key)];
  drafts.clearAttachments(key, { revoke: false });
  const destination = ComposerDrafts.viewKey();
  if (carry) {
    carry.set(destination, text);
    carry.setAttachments(destination, attachments.splice(0));
    carry.setImages(destination, drafts.recall(key).images);
    drafts.setImages(key, []);
  }
  // A plugin opening never submits the person's text or files. Move that
  // draft with the provisional conversation, including on admission failure.
  function restore(extensionExpired: boolean, fallback = "") {
    if (drafts.attachment(key) || !claim.restore(carry ? "" : fallback)) return;
    if (claimed && !claimed.opening && !extensionExpired && !sessions.get(key)?.id) sessions.set(key, claimed);
    if (carry) {
      const latest = carry.get(destination);
      if (latest !== undefined && latest !== text) landing.edit(repository, latest, false);
      drafts.setImages(key, carry.recall(destination).images);
      attachments.push(...carry.attachments(destination));
      carry.clearAttachments(destination, { revoke: false });
    }
    if (attachments.length) drafts.setAttachments(key, attachments.splice(0), { revokeReplaced: false });
  }
  return {
    uncertain: carry ? () => restore(false) : claim.uncertain,
    restore,
    release() {
      claim.release();
      for (const item of attachments.splice(0)) revokePreview(item);
    },
  };
}

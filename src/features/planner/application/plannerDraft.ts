import type { PlanningDisposition } from "../../../lib/plannerAdmission";
import { ComposerDrafts, revokePreview } from "../../../services/composerDrafts";
import { landingDraftKey, type LandingGoal } from "../../../services/landingDraft";

/** Claim before dispatch, not at completion. Another home composer can accept
 * a fresh draft while this request is in flight. Only restore into empty slots. */
export function claimPlannerDraft(drafts: ComposerDrafts, repository: string, landing: LandingGoal, carry?: ComposerDrafts) {
  const key = landingDraftKey(repository);
  const claim = landing.claim(repository);
  const text = claim.text;
  const attachments = [...drafts.attachments(key)];
  drafts.clearAttachments(key, { revoke: false });
  const images = drafts.recall(key).images;
  if (images.length) drafts.setImages(key, []);
  const destination = ComposerDrafts.viewKey();
  if (carry) {
    carry.set(destination, text);
    carry.setAttachments(destination, attachments.splice(0));
    carry.setImages(destination, images);
  }
  // A plugin opening never submits the person's text or files. Move that
  // draft with the provisional conversation, including on admission failure.
  function restore(fallback = "") {
    // The provisional slot was initialized above. The Run composer deletes
    // its key on clear; absence must not resurrect the original Home text.
    const latest = carry ? carry.get(destination) ?? "" : text || fallback;
    if (drafts.attachment(key) || drafts.recall(key).images.length || !claim.restore(latest)) return;
    if (!carry && images.length) drafts.setImages(key, images);
    if (carry) {
      drafts.setImages(key, carry.recall(destination).images);
      attachments.push(...carry.attachments(destination));
      carry.clearAttachments(destination, { revoke: false });
    }
    if (attachments.length) drafts.setAttachments(key, attachments.splice(0), { revokeReplaced: false });
  }
  let transferred = false;
  return {
    // Only the composer transfer, not a transport receipt, owns these files.
    transferred() { transferred = true; },
    settle(outcome: PlanningDisposition, fallback?: string) {
      try {
        if (carry) {
          // Even an accepted plugin call can lose its Run projection. Never
          // discard the user's unsent input with the provisional conversation.
          if (!transferred) restore();
        } else if (outcome === "rejected") restore(fallback);
        else if (outcome === "unknown") claim.uncertain();
      } finally {
        claim.release();
        for (const item of attachments.splice(0)) revokePreview(item);
      }
    },
  };
}

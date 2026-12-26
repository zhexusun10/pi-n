import { t } from '../../../i18n';
import type { ComposerDraftAttachment, ComposerDrafts } from '../../../services/composerDrafts';
import { indexOriginalImagePath, rememberSessionOriginalImage } from '../../../services/originalImagePreview';
import type { attachmentApi } from '../../../services/backend/attachments';
import type { ImageAttachment } from '../../../types';
import { MAX_EXTERNAL_ATTACHMENT_BYTES, MAX_TOTAL_INLINE_IMAGE_BASE64_BYTES, visionImageMimeType } from './shared';

interface Submission {
  attachments: readonly ComposerDraftAttachment[];
  restoredImages: readonly ImageAttachment[];
  repository?: string;
  runId?: string;
  node?: string;
  drafts: Pick<ComposerDrafts, 'updateAttachment'>;
  key: string;
  isCurrent: () => boolean;
  upload: typeof attachmentApi.writeWorkspaceFile;
}

/** One budget per submission, including retained or recalled images. Only
 * new uploads may persist originals. Paste-only edits keep previews local. */
export function imagePreparation(retained: readonly ImageAttachment[], count: number, runId: string | undefined,
  isCurrent: () => boolean) {
  let remainingBytes = MAX_TOTAL_INLINE_IMAGE_BASE64_BYTES - retained.reduce((n, image) => n + image.data.length, 0);
  const tooLarge = () => new Error(t('图片总大小超过单次请求限制，请减少图片数量后重试。'));

  return async (file: File, mime: string, preview: string | null,
    persist?: () => string | Promise<string | undefined>): Promise<ImageAttachment | undefined> => {
    if (!isCurrent()) return;
    if (remainingBytes <= 0) throw tooLarge();
    const { computePerImageBase64Budget, prepareVisionImageAttachment } = await import('../../../utils/imageCompress');
    if (!isCurrent()) return;
    const prepared = await prepareVisionImageAttachment(file, mime, preview, {
      maxBase64Bytes: computePerImageBase64Budget(remainingBytes, count),
    });
    if (!isCurrent()) return;
    count--;
    remainingBytes -= prepared.data.length;
    if (remainingBytes < 0) throw tooLarge();
    let originalPath: string | undefined;
    if (persist && prepared.compressed && file.size <= MAX_EXTERNAL_ATTACHMENT_BYTES) {
      try { originalPath = await persist(); }
      catch (error) { console.warn('Failed to persist original image for HD preview:', error); }
      if (!isCurrent()) return;
    }
    const image: ImageAttachment = { type: 'image', mimeType: prepared.mimeType,
      data: prepared.data, name: file.name, ...(originalPath ? { originalPath } : {}) };
    if (originalPath) indexOriginalImagePath(image, runId);
    else if (prepared.compressed) rememberSessionOriginalImage(image, file, runId);
    return image;
  };
}

/** Preparation can outlive the selected conversation. Only the originating
 * draft may receive upload receipts; acceptance/removal stays with the caller. */
export async function prepareSubmission({ attachments, restoredImages, repository, runId, node,
  drafts, key, isCurrent, upload }: Submission) {
  const structuredImages: ImageAttachment[] = [];
  const externalFiles: File[] = [];
  const fileMentions: string[] = [];
  const prepareImage = imagePreparation(restoredImages, attachments.filter(item => visionImageMimeType(item.file)).length,
    runId, isCurrent);

  async function persist(item: ComposerDraftAttachment, target?: string) {
    const { path } = await upload(item.file, repository, { runId, node: target, attachmentId: item.attachmentId });
    if (!isCurrent()) return;
    drafts.updateAttachment(key, item.attachmentId, {
      uploadedPath: path, uploadedContext: { repository, runId, node: target },
    });
    return path;
  }

  for (const item of attachments) {
    if (!isCurrent()) return;
    const mime = visionImageMimeType(item.file);
    if (!mime) {
      if (item.file.size > MAX_EXTERNAL_ATTACHMENT_BYTES) throw new Error(t('文件「{0}」超过 22 MB 上限。', item.file.name));
      const path = await persist(item, node);
      if (path === undefined) return;
      externalFiles.push(item.file);
      fileMentions.push(`@${/[\s"\\]/.test(path) ? JSON.stringify(path) : path}`);
      continue;
    }
    const image = await prepareImage(item.file, mime, item.imagePreview, () => {
      if (item.uploadedPath && item.uploadedContext?.repository === repository && item.uploadedContext?.runId === runId) {
        return item.uploadedPath;
      }
      return persist(item);
    });
    if (!image) return;
    structuredImages.push(image);
  }
  return { structuredImages, externalFiles, fileMentions };
}

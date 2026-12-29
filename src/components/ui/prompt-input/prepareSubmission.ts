import { fileMention } from '../../../utils/fileDrop';
import { t } from '../../../i18n';
import type { AttachmentTarget, ComposerDraftAttachment, ComposerDrafts } from '../../../services/composerDrafts';
import { indexOriginalImagePath, rememberSessionOriginalImage } from '../../../services/originalImagePreview';
import type { attachmentApi } from '../../../services/backend/attachments';
import type { ImageAttachment } from '../../../types';
import { MAX_EXTERNAL_ATTACHMENT_BYTES, MAX_TOTAL_INLINE_IMAGE_BASE64_BYTES, visionImageMimeType } from './shared';

interface Submission {
  attachments: readonly ComposerDraftAttachment[];
  restoredImages: readonly ImageAttachment[];
  repository?: string;
  runId?: string;
  target: AttachmentTarget;
  drafts: Pick<ComposerDrafts, 'updateAttachment'>;
  key: string;
  isCurrent: () => boolean;
  upload: typeof attachmentApi.writeWorkspaceFile;
}

// The preview, gallery and outgoing turn must agree on image numbers.
// Recalled messages append to the visible draft, including its local files.
export function composerAttachments(attachments: readonly ComposerDraftAttachment[], restoredImages: readonly ImageAttachment[]) {
  const files: ComposerDraftAttachment[] = [];
  const images: ({ item: ComposerDraftAttachment; mimeType: string } | { image: ImageAttachment })[] = [];
  for (const item of attachments) {
    const mimeType = visionImageMimeType(item.file);
    if (mimeType) images.push({ item, mimeType });
    else files.push(item);
  }
  for (const image of restoredImages) images.push({ image });
  return { files, images };
}

type ImageInput = { image: ImageAttachment } | {
  file: File;
  mimeType: string;
  src: string | null;
  persist?: () => string | Promise<string | undefined>;
};

/** Budget only for transport. On overflow, encode the biggest file first:
 * the resulting savings may let every other image reach Pi unmodified.
 * Write results to their original slots, including retained and recalled images. */
export async function prepareImages(items: readonly ImageInput[], runId: string | undefined, isCurrent: () => boolean) {
  const images: ImageAttachment[] = [];
  let remainingBytes = MAX_TOTAL_INLINE_IMAGE_BASE64_BYTES;
  const pending = items.flatMap((item, index) => {
    if ('file' in item) return [{ ...item, index }];
    images[index] = item.image;
    remainingBytes -= item.image.data.length;
    return [];
  });
  const tooLarge = () => new Error(t('图片总大小超过单次请求限制，请减少图片数量后重试。'));
  if (remainingBytes < 0) throw tooLarge();
  if (!pending.length) return images;
  const { computePerImageBase64Budget, prepareVisionImageAttachment } = await import('../../../utils/imageCompress');
  const total = pending.reduce((sum, { file }) => sum + Math.ceil(file.size / 3) * 4, 0);
  const overflow = total > remainingBytes;
  if (overflow) pending.sort((a, b) => b.file.size - a.file.size);

  for (const [position, { file, mimeType, src, persist, index }] of pending.entries()) {
    if (!isCurrent()) return;
    const maxBase64Bytes = overflow
      ? computePerImageBase64Budget(remainingBytes, pending.slice(position).map(item => item.file))
      : remainingBytes;
    if (maxBase64Bytes <= 0) throw tooLarge();
    const prepared = await prepareVisionImageAttachment(file, mimeType, src, { maxBase64Bytes });
    if (!isCurrent()) return;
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
    images[index] = image;
  }
  return images;
}

/** Preparation can outlive the selected conversation. Only the originating
 * draft may receive upload receipts; acceptance/removal stays with the caller. */
export async function prepareSubmission({ attachments, restoredImages, repository, runId, target,
  drafts, key, isCurrent, upload }: Submission) {
  const { files, images } = composerAttachments(attachments, restoredImages);
  const externalFiles: File[] = [];
  const fileMentions: string[] = [];

  async function persist(item: ComposerDraftAttachment, owner: AttachmentTarget = {}) {
    const context = { runId, ...owner };
    const { path } = await upload(item.file, repository, { ...context, attachmentId: item.attachmentId });
    if (!isCurrent()) return;
    drafts.updateAttachment(key, item.attachmentId, {
      uploadedPath: path, uploadedContext: { repository, ...context },
    });
    return path;
  }

  for (const item of files) {
    if (!isCurrent()) return;
    if (item.file.size > MAX_EXTERNAL_ATTACHMENT_BYTES) throw new Error(t('文件「{0}」超过 22 MB 上限。', item.file.name));
    const path = await persist(item, target);
    if (path === undefined) return;
    externalFiles.push(item.file);
    fileMentions.push(fileMention(path));
  }
  const inputs = images.map((entry): ImageInput => {
    if ('image' in entry) return entry;
    const { item, mimeType } = entry;
    return {
      file: item.file, mimeType, src: item.imagePreview,
      persist: () => {
        if (item.uploadedPath && item.uploadedContext?.repository === repository && item.uploadedContext?.runId === runId) {
          return item.uploadedPath;
        }
        return persist(item);
      },
    };
  });
  const structuredImages = await prepareImages(inputs, runId, isCurrent);
  if (!structuredImages || !isCurrent()) return;
  return { structuredImages, externalFiles, fileMentions };
}

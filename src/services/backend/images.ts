import { t } from "../../i18n";
import type { LocalFileRequest } from "../../types";
import { fetchApi } from "../apiBase";
import { requestHeaders, retryLookupRead } from "../apiClient";
import { responseError } from "../apiErrors";
import { withRequestTimeout } from "../requestTimeout";

const WORKSPACE_IMAGE_MIME = /^image\/(?:png|jpeg|gif|webp|bmp|avif|x-icon|svg\+xml)$/i;

function readImage(command: 'get_workspace_image' | 'get_local_file_image' | 'get_attachment_image', body: Record<string, unknown>, allowed: RegExp, signal?: AbortSignal): Promise<Blob> {
  return withRequestTimeout(deadline => retryLookupRead(async () => {
    const { headers, requestId } = requestHeaders(command, body);
    const response = await fetchApi(`/api/${command}`, {
      method: 'POST', headers, body: JSON.stringify(body), signal: deadline,
    }, { retrySafe: true });
    const mime = (response.headers.get('Content-Type') || '').split(';', 1)[0].trim();
    if (!response.ok && (mime === 'application/json' || response.status === 415)) {
      throw responseError(await response.json().catch(() => null), response.status, requestId);
    }
    if (!response.ok || !allowed.test(mime)) throw new Error(t('无法加载图片'));
    return response.blob();
  }, deadline), 15_000, t('后端响应超时，请稍后重试。'), signal);
}

export const imageApi = {
  getWorkspaceImage: (runId: string, path: string, executionId?: string, signal?: AbortSignal): Promise<Blob> =>
    readImage('get_workspace_image', { runId, path, ...(executionId ? { executionId } : {}) }, WORKSPACE_IMAGE_MIME, signal),
  getLocalFileImage: (input: LocalFileRequest, signal?: AbortSignal): Promise<Blob> =>
    readImage('get_local_file_image', { ...input }, WORKSPACE_IMAGE_MIME, signal),
  getReadImage: (runId: string, readImageId: string, signal?: AbortSignal): Promise<Blob> =>
    readImage('get_attachment_image', { runId, readImageId }, /^image\/(?:png|jpeg|gif|webp)$/i, signal),
  getAttachmentImage: (path: string, runId?: string, signal?: AbortSignal): Promise<Blob> =>
    readImage('get_attachment_image', { path, ...(runId ? { runId } : {}) }, /^image\/(?:png|jpeg|gif|webp)$/i, signal),
};

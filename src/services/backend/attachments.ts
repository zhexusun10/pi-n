import { t } from "../../i18n";
import { isManagedAttachmentPath } from "../../utils/attachmentPath";
import { ApiRequestError } from "../apiErrors";
import type { AttachmentContext } from "../composerDrafts";
import { metadata } from "./metadata";

function attachmentOwner(context?: AttachmentContext) {
  return {
    runId: context?.runId || undefined,
    node: context?.node || undefined,
    mergerId: context?.mergerId,
  };
}

export const attachmentApi = {
  writeWorkspaceFile: async (
    file: File,
    repository?: string,
    context?: AttachmentContext & { attachmentId?: string }
  ): Promise<{ name: string; path: string }> => {
    const base64Data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    let res: { name: string; path: string };
    try {
      res = await metadata("write_workspace_attachment", {
        repository,
        filename: file.name,
        content: base64Data,
        ...attachmentOwner(context),
        attachmentId: context?.attachmentId,
      });
    } catch (error) {
      if (error instanceof ApiRequestError && error.code === "UNKNOWN_COMMAND") {
        throw new Error(t("后端不支持安全附件上传，请更新后端后重试。"));
      }
      throw error;
    }
    if (!isManagedAttachmentPath(res?.path)) {
      throw new Error(t("后端未返回安全的附件路径，请更新后端后重试。"));
    }
    return res;
  },
  deleteWorkspaceFile: async (
    filename: string,
    repository?: string,
    context?: AttachmentContext
  ): Promise<void> => {
    await metadata("delete_workspace_attachment", {
      repository,
      filename,
      ...attachmentOwner(context),
    });
  },
};

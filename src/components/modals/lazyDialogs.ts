import { createElement } from "react";
import { lazyDialog } from "../ui/lazySurface";
import type { ImagePreviewModalProps } from "./ImagePreviewModal";

export type { PreviewImageItem } from "./ImagePreviewModal";

// Keep shared dialogs behind their own boundaries so a failed child never
// prevents the parent surface from opening or retrying.
export const LazyConfirmModal = lazyDialog("ConfirmModal",
  async () => ({ default: (await import("./ConfirmModal")).ConfirmModal }),
  { cancel: ({ config, onClose }) => { config?.onCancel?.(); onClose(); } },
);

export const LazyWorkspacePicker = lazyDialog("WorkspacePicker", () => import("./WorkspacePicker"));
export const LazyNewSectionDialog = lazyDialog("NewSectionDialog", () => import("./NewSectionDialog"));

const ImagePreview = lazyDialog("ImagePreviewModal", () => import("./ImagePreviewModal"));

// Thumbnails can stay mounted with a closed or stale selection. Only a real
// selection should load the viewer, own dialog focus, or offer a retry.
export function LazyImagePreviewModal(props: Omit<ImagePreviewModalProps, "index"> & { index: number | null }) {
  const { index, images } = props;
  if (index === null || !images[index]) return null;
  return createElement(ImagePreview, { ...props, index });
}

export const LazyScopedModelsModal = lazyDialog("ScopedModelsModal",
  async () => ({ default: (await import("./ScopedModelsModal")).ScopedModelsModal }),
);

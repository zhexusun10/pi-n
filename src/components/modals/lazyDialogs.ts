import { lazyDialog } from "../ui/lazySurface";

// Keep shared dialogs behind their own boundaries so a failed child never
// prevents the parent surface from opening or retrying.
export const LazyAmbientHookDialog = lazyDialog("AmbientHookDialog",
  async () => ({ default: (await import("../ambient-hook/AmbientHookDialog")).AmbientHookDialog }),
);

export const LazyConfirmModal = lazyDialog("ConfirmModal",
  async () => ({ default: (await import("./ConfirmModal")).ConfirmModal }),
  ({ config, onClose }) => { config?.onCancel?.(); onClose(); },
);

export const LazyScopedModelsModal = lazyDialog("ScopedModelsModal",
  async () => ({ default: (await import("./ScopedModelsModal")).ScopedModelsModal }),
);

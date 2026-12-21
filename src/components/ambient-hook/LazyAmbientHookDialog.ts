import { lazyDialog } from "../ui/lazySurface";

export const LazyAmbientHookDialog = lazyDialog("AmbientHookDialog",
  async () => ({ default: (await import("./AmbientHookDialog")).AmbientHookDialog }),
);

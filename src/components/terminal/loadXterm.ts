import type { ComponentType } from "react";
import type { Terminal } from "@xterm/xterm";
import { retryableImport } from "../../services/moduleRetry";

const loadRenderer = retryableImport("xterm", () => import("./xterm"));

// Fetch the shared renderer and only the requesting adapter in parallel.
// Retrying either download must not recreate the other module or its cache.
export function loadXtermSurface<P extends object>(
  name: string,
  load: () => Promise<{ default: ComponentType<P & { Terminal: typeof Terminal }> }>,
) {
  const loadAdapter = retryableImport(name, load);
  return async () => {
    const [{ withXterm }, { default: Adapter }] = await Promise.all([loadRenderer(), loadAdapter()]);
    return { default: withXterm<P>(Adapter) };
  };
}

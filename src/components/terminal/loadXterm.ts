import { retryableImport } from "../../services/moduleRetry";

// Share the renderer and its retry state, without loading PTY adapters for Pi.
export const loadXterm = retryableImport("xterm", () => import("@xterm/xterm"));

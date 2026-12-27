import { getTauriInvoke, isTauriDesktop, isWindowsPlatform } from "./desktopPlatform";
import type { DragDropEvent } from "@tauri-apps/api/webview";

type Listener = (target: Element | null, paths?: string[]) => void;
const listeners = new Set<Listener>();

export function routeDesktopDrop(event: DragDropEvent) {
  // Wry supplies NSView points on macOS and physical pixels on Windows.
  const scale = isWindowsPlatform() ? window.devicePixelRatio || 1 : 1;
  const target = event.type === "leave" ? null
    : document.elementFromPoint(event.position.x / scale, event.position.y / scale);
  for (const listener of listeners) listener(target, event.type === "drop" ? event.paths : undefined);
}

export function subscribeDesktopDrop(listener: Listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export async function installDesktopDrop() {
  if (!isTauriDesktop()) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  return getCurrentWindow().onDragDropEvent(({ payload }) => routeDesktopDrop(payload));
}

export function desktopDropName(path: string): string {
  // A native POSIX drop can include literal backslashes in its basename.
  const separator = /^\/(?!\/)/.test(path) ? "/" : /[\\/]/;
  return path.split(separator).pop()!;
}

/** Reference requests return metadata only. The shell never enumerates folders. */
export async function readDesktopDrop(path: string, limit: number, referenceOnly = false, mimeType?: string | null) {
  const invoke = getTauriInvoke();
  if (!invoke) throw new Error("Desktop drop unavailable");
  const result = await invoke<ArrayBuffer | number[] | "file" | "directory">("read_desktop_drop", { path, referenceOnly, limit });
  if (result === "file" || result === "directory") return result;
  // Tauri falls back to postMessage if WebView2 blocks the IPC protocol.
  // Raw bytes then arrive as a JSON array. The single-use grant is already spent.
  let bytes: ArrayBuffer;
  if (result instanceof ArrayBuffer && result.byteLength <= limit) {
    bytes = result;
  } else if (Array.isArray(result) && result.length <= limit &&
      result.every(value => Number.isInteger(value) && value >= 0 && value <= 255)) {
    bytes = new Uint8Array(result).buffer;
  } else {
    throw new Error("Unexpected desktop drop response");
  }
  return new File([bytes], desktopDropName(path), { type: mimeType ?? "" });
}

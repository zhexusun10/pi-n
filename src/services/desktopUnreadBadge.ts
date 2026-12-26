import { getTauriInvoke, isWindowsPlatform } from "./desktopPlatform";

// Windows overlays are displayed at roughly 16 logical pixels. Send Tauri's
// raw RGBA JsImage directly so each update needs no native image resource.
function taskbarOverlay(count: number) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Cannot draw the taskbar badge");
  ctx.fillStyle = "#dc2626";
  ctx.beginPath();
  ctx.arc(16, 16, 16, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "white";
  ctx.font = `bold ${count < 10 ? 25 : 20}px "Segoe UI", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(count > 99 ? "99+" : String(count), 16, 16, 28);
  return { rgba: Array.from(ctx.getImageData(0, 0, 32, 32).data), width: 32, height: 32 };
}

// Serialize writes so a late update cannot restore an already cleared badge.
let pending = Promise.resolve();
export function setDesktopUnreadBadge(count: number) {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  pending = pending.then(async () => {
    if (isWindowsPlatform()) {
      await invoke("plugin:window|set_overlay_icon", { value: count ? taskbarOverlay(count) : null });
    } else {
      await invoke("plugin:window|set_badge_count", { value: count || null });
    }
  }).catch(error => console.warn("Failed to update unread badge:", error));
}

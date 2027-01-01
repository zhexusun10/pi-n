import { getTauriInvoke, isWindowsPlatform } from "./desktopPlatform";

// Render the Royal Blue taskbar light with the browser's own box-shadow
// painter, including its spread. Windows displays the 2x overlay at 16px.
async function taskbarOverlay() {
  const pin = document.createElement("span");
  pin.style.cssText = "position:fixed;visibility:hidden;width:7px;height:7px;border-radius:50%;background:var(--blue-accent-color)";
  // Keep the light-mode halo tight so it doesn't wash out the blue on pale taskbars.
  pin.style.boxShadow = document.documentElement.classList.contains("dark")
    ? "0 0 5px 1px rgb(var(--blue-accent-rgb) / 55%)"
    : "0 0 2px rgb(var(--blue-accent-rgb) / 28%)";
  document.body.append(pin);
  const { width, height, backgroundColor, borderRadius, boxShadow } = getComputedStyle(pin);
  pin.remove();

  // Center the pin across the rounded top-right edge of the app icon.
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 16 16">
    <foreignObject width="16" height="16">
      <div xmlns="http://www.w3.org/1999/xhtml" style="position:absolute;left:11px;top:5px;transform:translate(-50%,-50%);
        width:${width};height:${height};background:${backgroundColor};border-radius:${borderRadius};box-shadow:${boxShadow}"></div>
    </foreignObject>
  </svg>`;
  const image = new Image();
  image.src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Cannot draw the taskbar badge");
  ctx.drawImage(image, 0, 0);
  return { rgba: Array.from(ctx.getImageData(0, 0, 32, 32).data), width: 32, height: 32 };
}

// Serialize writes so a late update cannot restore an already cleared badge.
let pending = Promise.resolve();
export function setDesktopUnreadBadge(count: number) {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  pending = pending.then(async () => {
    if (isWindowsPlatform()) {
      await invoke("plugin:window|set_overlay_icon", { value: count ? await taskbarOverlay() : null });
    } else {
      await invoke("plugin:window|set_badge_count", { value: count || null });
    }
  }).catch(error => console.warn("Failed to update unread badge:", error));
}

import { apiOperation } from "./apiClient";
import type { ApiResult } from "./apiTypes";
import { readPrivateStream } from "./privateStream";

export type Paint = ApiResult<"session_tui_stream">;
type View = (frame: Paint) => void;

// One connection per page. Each session supplies a complete latest frame,
// including when a role or a newly mounted panel joins the stream.
const views = new Map<string, Set<View>>();
let current: AbortController | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

function receive(frame: Paint) {
  const { cols, rows, key, data } = frame;
  if (typeof data !== "string" || !Number.isInteger(cols) || cols < 8 || cols > 240 ||
      !Number.isInteger(rows) || rows < 1 || rows > 64) throw new Error("Invalid Pi display frame");
  for (const paint of views.get(key) ?? []) paint(frame);
}

function restart(delay = 0) {
  clearTimeout(timer);
  current?.abort();
  current = undefined;
  if (!views.size || document.hidden) return;
  timer = setTimeout(async () => {
    const controller = current = new AbortController();
    const keys = [...views.keys()];
    await readPrivateStream(controller, signal => apiOperation("session_tui_stream", { keys }).send(signal), receive);
    if (current === controller) restart(750);
  }, delay);
}

function visibility() { restart(); }

export function watchScreen(key: string, paint: View) {
  if (!views.size) document.addEventListener("visibilitychange", visibility);
  const group = views.get(key) ?? new Set<View>();
  group.add(paint);
  views.set(key, group);
  restart();
  return () => {
    group.delete(paint);
    if (group.size) return;
    views.delete(key);
    if (!views.size) document.removeEventListener("visibilitychange", visibility);
    restart();
  };
}

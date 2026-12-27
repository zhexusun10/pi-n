import { apiOperation } from "../apiClient";
import type { ApiRequest, ApiResult } from "../apiTypes";

// Both private POST streams use single-line JSON frames and comment
// heartbeats. Each owner decides what to request when reconnecting.
export async function readPrivateStream<C extends "terminal_stream" | "session_tui_stream">(
  controller: AbortController, command: C, body: ApiRequest<C>, receive: (value: ApiResult<C>) => void,
) {
  const { signal } = controller;
  // The server sends a comment at least every 10s when idle. Recover half-open sockets
  // as well as clean EOF; only fully delivered frames advance the cursors.
  let lastActivity = performance.now();
  const watchdog = setInterval(() => {
    if (performance.now() - lastActivity >= 30_000) controller.abort();
  }, 10_000);
  try {
    const response = await apiOperation(command, body).send(signal);
    if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return;
    const reader = response.body.getReader();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener("abort", cancel, { once: true });
    const decoder = new TextDecoder();
    let pending = "";
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done || signal.aborted) break;
        lastActivity = performance.now();
        // Each endpoint emits one JSON data line per SSE frame.
        const frames = (pending + decoder.decode(value, { stream: true })).split(/\r?\n\r?\n/);
        pending = frames.pop()!;
        for (const frame of frames) {
          if (signal.aborted) break;
          if (frame.startsWith("data:")) receive(JSON.parse(frame.slice(5)));
        }
      }
    } finally {
      signal.removeEventListener("abort", cancel);
      cancel();
      reader.releaseLock();
    }
  } catch {
    // Transport errors and incomplete responses are handled by the stream owner.
  } finally {
    clearInterval(watchdog);
  }
}

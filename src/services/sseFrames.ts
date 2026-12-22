import { withRequestTimeout } from "./requestTimeout";

/** One POST response, not an EventSource: the consumer decides when to stop.
 * Every packet (including a comment or part of a UTF-8 character) is activity. */
export async function* sseFrames(
  body: ReadableStream<Uint8Array>, idleMs: number, idleMessage: string, signal?: AbortSignal,
) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let partial = "", skipLF = false;
  let event = "message", data: string[] = [];
  const readPacket = async () => {
    let packet = await reader.read();
    while (!packet.done && !packet.value.byteLength) packet = await reader.read();
    return packet;
  };
  try {
    for (;;) {
      const chunk = await withRequestTimeout(readPacket, idleMs, idleMessage, signal);
      if (chunk.done) return;
      let text = decoder.decode(chunk.value, { stream: true });
      if (!text) continue;
      // CR already ended the line, even when its optional LF arrives later.
      if (skipLF && text.startsWith("\n")) text = text.slice(1);
      skipLF = text.endsWith("\r");
      const lines = (partial + text).split(/\r\n|\r|\n/);
      partial = lines.pop()!;
      for (const line of lines) {
        if (!line) {
          if (data.length) yield { event, data: data.join("\n") };
          event = "message";
          data = [];
          continue;
        }
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "event") event = value || "message";
        if (field === "data") data.push(value);
      }
    }
  } finally {
    // A peer can keep the connection open even after a terminal frame.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

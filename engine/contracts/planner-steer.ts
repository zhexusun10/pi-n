export function isQueueRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(value);
}

const piImageDimensionHint = /(?:\r?\n){1,2}\[Image: original \d+x\d+, displayed at \d+x\d+\.(?: Multiply coordinates by [\d.]+ to map to original image\.)?\]$/;

/** Pi appends a coordinate-scaling note when it resizes an attached image.
 * Match the text before these hints for both display and legacy receipts. */
export function stripPiImageDimensionHints(text: string): string {
  let value = text;
  while (piImageDimensionHint.test(value)) {
    value = value.replace(piImageDimensionHint, '');
  }
  return value;
}

// Old Planner sessions stored the transport suffix before Pi's image hints.
// The old adapter copied that suffix into the RPC event, even for ordinary
// prompts. Only the Run's durable submission and consumption bound a receipt.
export type LegacyPlannerSteers = Readonly<Record<string, readonly [number, number]>>;
const legacyMarker = /\n\n<pi-n-steer-id>([\da-f-]{36})<\/pi-n-steer-id>$/;

export function restoreLegacyPlannerMessage<T extends { role: string; content?: unknown }>(
  message: T, receipts?: LegacyPlannerSteers,
): T {
  if (!receipts || message.role !== 'user' || 'piNPlannerSteerId' in message) return message;
  const timestamp = 'timestamp' in message ? message.timestamp : undefined;
  if (typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp)) return message;
  let receipt: string | undefined;
  const project = (text: string) => {
    if (receipt || !text.includes('<pi-n-steer-id>')) return text;
    const body = stripPiImageDimensionHints(text);
    const match = legacyMarker.exec(body);
    if (!match || !isQueueRequestId(match[1])) return text;
    const bounds = receipts[match[1]];
    if (!bounds || !(bounds[0] <= timestamp && timestamp <= bounds[1])) return text;
    receipt = match[1];
    return text.slice(0, match.index) + text.slice(body.length);
  };
  const body = message.content;
  const content = typeof body === 'string' ? project(body) : Array.isArray(body) ? body.map(part => {
    if (part?.type !== 'text' || typeof part.text !== 'string') return part;
    const text = project(part.text);
    return text === part.text ? part : { ...part, text };
  }) : body;
  return receipt ? { ...message, content, piNPlannerSteerId: receipt } : message;
}

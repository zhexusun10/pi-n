export function isQueueRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(value);
}

const piImageDimensionHint = /(?:\r?\n){1,2}\[Image: original \d+x\d+, displayed at \d+x\d+\.(?: Multiply coordinates by [\d.]+ to map to original image\.)?\]$/;

/** Pi appends a coordinate-scaling note when it resizes an attached image.
 * Match the original text before these hints. */
export function stripPiImageDimensionHints(text: string): string {
  let value = text;
  while (piImageDimensionHint.test(value)) {
    value = value.replace(piImageDimensionHint, '');
  }
  return value;
}

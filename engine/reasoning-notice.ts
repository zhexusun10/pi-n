// Used by the live session and the browser. This module must remain usable
// without Pi, the terminal UI or Node.js.
interface ReasoningDropKind {
  provider: string;
  droppedType: string;
  noun: "thinking" | "reasoning";
}

const REASONING_DROP_DIAGNOSTICS: Readonly<Record<string, ReasoningDropKind>> = {
  anthropic_input_transformations: {
    provider: "Anthropic",
    droppedType: "thinking_dropped",
    noun: "thinking",
  },
  openai_input_transformations: {
    provider: "OpenAI",
    droppedType: "reasoning",
    noun: "reasoning",
  },
};

export function reasoningDrop(diagnostics: unknown) {
  if (!Array.isArray(diagnostics)) return null;
  for (const diagnostic of diagnostics) {
    if (!diagnostic || typeof diagnostic !== "object" || typeof diagnostic.type !== "string") continue;
    const kind = Object.hasOwn(REASONING_DROP_DIAGNOSTICS, diagnostic.type)
      ? REASONING_DROP_DIAGNOSTICS[diagnostic.type]
      : undefined;
    if (!kind) continue;
    const transformations = diagnostic.details?.transformations;
    if (!Array.isArray(transformations)) continue;
    const dropped = transformations.filter(
      (entry: unknown): entry is Record<string, unknown> =>
        typeof entry === "object" && entry !== null && (entry as Record<string, unknown>).type === kind.droppedType,
    );
    if (dropped.length === 0) continue;
    const reasons = new Set<string>();
    for (const entry of dropped) {
      if (typeof entry.reason === "string" && entry.reason.trim()) reasons.add(entry.reason.trim());
    }
    return {
      kind: "reasoning_drop" as const,
      provider: kind.provider,
      droppedCount: dropped.length,
      droppedNoun: kind.noun,
      ...(reasons.size > 0 ? { reasons: [...reasons] } : {}),
    };
  }
  return null;
}

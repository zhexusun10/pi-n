import type { Actor, MergerTarget } from "../types";

// Only the variant determines the role. A task ID is an opaque string,
// including IDs that look like role names or other tasks' helper cards.
function tagged(input: unknown): input is { kind: unknown; value?: unknown } {
  return !!input && typeof input === "object" && !Array.isArray(input) &&
    Object.hasOwn(input, "kind") && Object.keys(input).every(key => key === "kind" || key === "value");
}

function nodeId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function isMergerTarget(input: unknown): input is MergerTarget {
  return tagged(input) && (input.kind === "publication" ? !Object.hasOwn(input, "value") :
    input.kind === "node" && Object.hasOwn(input, "value") && nodeId(input.value));
}

export function isActor(input: unknown): input is Actor {
  if (!tagged(input)) return false;
  switch (input.kind) {
    case "planner": return !Object.hasOwn(input, "value");
    case "task": return Object.hasOwn(input, "value") && nodeId(input.value);
    case "merger": return Object.hasOwn(input, "value") && isMergerTarget(input.value);
    default: return false;
  }
}

export function sameMergerTarget(left: MergerTarget, right: MergerTarget): boolean {
  return left.kind === "publication" ? right.kind === "publication" :
    right.kind === "node" && left.value === right.value;
}

export function sameActor(left: Actor, right: Actor): boolean {
  switch (left.kind) {
    case "planner": return right.kind === "planner";
    case "task": return right.kind === "task" && left.value === right.value;
    case "merger": return right.kind === "merger" && sameMergerTarget(left.value, right.value);
  }
}

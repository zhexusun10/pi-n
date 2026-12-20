import type { TranscriptItem } from "../types";
import { codeModeOwners, isActiveCodeModeScript } from "./codeModeOwners";

export function isExecutingBackgroundBash(item: TranscriptItem): boolean {
  return item.toolName === "bash" && item.toolDelivery === "background";
}

/**
 * Background tools can deliver a result after agent_settled or a follow-up
 * prompt. Only an execution boundary closes every remaining spinner.
 */
export function settleInterruptedItems(items: TranscriptItem[], boundary: "turn" | "execution" = "execution"): TranscriptItem[] {
  const owners = boundary === "turn" && items.some(isActiveCodeModeScript) ? codeModeOwners(items) : undefined;
  const interrupted = (item: TranscriptItem, index: number) => {
    if (boundary === "execution") return item.status === "running" || item.status === "background";
    if (item.status !== "running" || isExecutingBackgroundBash(item)) return false;
    const owner = owners?.get(index);
    return owner === undefined || !isActiveCodeModeScript(items[owner]);
  };
  if (!items.some(interrupted)) return items;
  return items.map((item, index) => interrupted(item, index) ? { ...item, status: "interrupted" as const } : item);
}

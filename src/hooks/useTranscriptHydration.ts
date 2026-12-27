import { useRef, useState, type RefObject } from "react";
import type { TranscriptItem } from "../types";
import {
  collectHydrationRanges, extractHydratedCardPatches, hydrationKeyForItem, isItemHydrated,
  type HydratedCardPatch,
} from "../services/cardHydration";
import { useStableCallback } from "./useStableCallback";

type Read = (source: string | undefined, ranges: [number, number][], signal: AbortSignal) =>
  Promise<{ content: string }> | undefined;

/** One mounted reader owns its card bodies. A card failure is not a page
 * failure: retry the affected records, without moving the log cursor. */
export function useTranscriptHydration(lifetime: RefObject<AbortSignal | null>, read: Read) {
  const [hydratedCards, setHydratedCards] = useState(() => new Map<string, HydratedCardPatch>());
  const [hydratingKeys, setHydratingKeys] = useState(() => new Set<string>());
  const pending = useRef(new Set<string>());
  const failed = useRef(new Map<string, { item: TranscriptItem; message: string }>());
  const [message, setMessage] = useState("");

  const hydrateItems = useStableCallback((targets: readonly TranscriptItem[]) => {
    const signal = lifetime.current;
    if (!signal || signal.aborted) return;
    const groups = new Map<string | undefined, Map<string, TranscriptItem>>();
    for (const item of targets) {
      if (!item.bodyOmitted) continue;
      const key = hydrationKeyForItem(item);
      if (!key || pending.current.has(key) || isItemHydrated(item, hydratedCards.get(key))) continue;
      const group = groups.get(item.source) ?? new Map<string, TranscriptItem>();
      group.set(key, item);
      groups.set(item.source, group);
    }
    for (const [source, group] of groups) {
      const items = [...group.values()];
      const ranges = collectHydrationRanges(items);
      if (!ranges.length) continue;
      const task = read(source, ranges, signal);
      if (!task) continue;
      for (const key of group.keys()) {
        pending.current.add(key);
        failed.current.delete(key);
      }
      setMessage(failed.current.values().next().value?.message ?? "");
      setHydratingKeys(new Set(pending.current));
      void task.then(page => {
        if (signal.aborted) return;
        const patches = extractHydratedCardPatches(page.content, items, source);
        if (patches.size) setHydratedCards(previous => {
          const next = new Map(previous);
          for (const [key, patch] of patches) next.set(key, { ...next.get(key), ...patch });
          return next;
        });
      }).catch(error => {
        if (signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        for (const [key, item] of group) failed.current.set(key, { item, message });
        setMessage(message);
      }).finally(() => {
        for (const key of group.keys()) pending.current.delete(key);
        if (!signal.aborted) setHydratingKeys(new Set(pending.current));
      });
    }
  });

  const retryHydration = useStableCallback(() => {
    hydrateItems(Array.from(failed.current.values(), failure => failure.item));
  });
  return { hydratedCards, hydratingKeys, hydrateItems, hydrationError: message, retryHydration };
}

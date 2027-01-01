import { createContext, useContext, useLayoutEffect, type RefObject } from "react";

export interface FindRow {
  id: string;
  type?: string;
  role?: string;
  content?: string;
}

type FindSource =
  | { kind: "list"; items: readonly FindRow[]; mounted: Map<string, HTMLElement>; reveal: (index: number) => void }
  | { kind: "preview"; text: string; expand: () => void }
  | { kind: "history"; load?: () => void };

// A saved Planner transcript mounts before it replaces the live stream.
// Until the handoff it must neither contribute matches nor request pages.
export function isStagedTranscript(element: HTMLElement) {
  return !!element.closest('[data-transcript-staged="true"]');
}

export class FindSources {
  readonly entries = new Map<HTMLElement, FindSource>();
  readonly text = new WeakMap<FindRow, string>();
  changed?: () => void;

  get history() {
    let next: (() => void) | undefined;
    for (const [element, source] of this.entries) {
      if (source.kind !== "history" || isStagedTranscript(element)) continue;
      if (!source.load) return "busy";
      next ??= source.load;
    }
    return next;
  }
}

export const ConversationFindContext = createContext<FindSources | null>(null);

// Only subscribe while finding. Each reader owns its own paging and measurements;
// the search bar never needs to parse raw logs or mount the entire transcript.
export function useConversationFindSource(ref: RefObject<HTMLElement | null>, source: FindSource | null) {
  const sources = useContext(ConversationFindContext);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !sources || !source) return;
    sources.entries.set(element, source);
    sources.changed?.();
    return () => {
      sources.entries.delete(element);
      sources.changed?.();
    };
  }, [ref, sources, source]);
}

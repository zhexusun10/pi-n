import { getConversationViewport } from "../../AnimatedDisclosure";
import { isStagedTranscript, type FindRow, type FindSources } from "../../../hooks/useConversationFindSource";
import type { ConversationReader } from "../../../services/conversationReader";
import { ambientHookSummary } from "../../../services/ambientHookMessage";
import { parseMessageAttachmentsAndText } from "../../../utils/messageAttachments";
import { StreamingMarkdownCache, visibleAssistantText } from "../../../services/streamingMarkdown";

const message = ".chat-bubble-user:not(.editing) > div > span, .chat-message-assistant .markdown-content, .node-task-content:not([inert]) .markdown-content";
const list = "[data-transcript-list]";

type Match = {
  owner: HTMLElement;
  row?: string;
  offset: number;
  range?: Range;
  reveal?: () => void;
};

// Derive the same visible text for unmounted replies, without loading images
// or mounting a second React tree. Retain only plain text during this search.
function unmountedText(row: FindRow, cache: WeakMap<FindRow, string>) {
  if (!row.content) return "";
  let text = cache.get(row);
  if (text === undefined) {
    if (row.role === "user") {
      text = ambientHookSummary(parseMessageAttachmentsAndText(row.content).cleanText);
    } else {
      const template = document.createElement("template");
      template.innerHTML = new StreamingMarkdownCache(true, true).render(visibleAssistantText(row.content), false);
      text = template.content.textContent ?? "";
    }
    cache.set(row, text);
  }
  return text;
}

// A single phrase can cross emphasis, links, or syntax tokens. Map offsets
// into live text nodes without changing React's DOM or the user's selection.
function ranges(element: HTMLElement) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode(), start = 0;
  function point(offset: number, end: boolean): [Node, number] | undefined {
    while (node) {
      const next = start + (node as Text).length;
      if (offset < next || (end && offset === next)) return [node, offset - start];
      node = walker.nextNode();
      start = next;
    }
  }
  return (offset: number, length: number) => {
    const from = point(offset, false), to = point(offset + length, true);
    if (!from || !to) return;
    const range = document.createRange();
    range.setStart(...from);
    range.setEnd(...to);
    return range;
  };
}

function collect(scroller: HTMLElement, sources: FindSources, pattern: RegExp) {
  const matches: Match[] = [];
  function scan(owner: HTMLElement, element: HTMLElement | null, row?: FindRow, reveal?: () => void) {
    const card = element?.closest<HTMLElement>(".chat-user-message-card-wrapper");
    const source = card && sources.entries.get(card);
    const preview = source?.kind === "preview" ? source : null;
    const text = preview?.text ?? element?.textContent ?? (row ? unmountedText(row, sources.text) : "");
    let rangeAt: ReturnType<typeof ranges> | undefined;
    for (const hit of text.matchAll(pattern)) {
      const offset = hit.index!;
      if (element) rangeAt ??= ranges(element);
      const range = rangeAt?.(offset, hit[0].length);
      matches.push({ owner, row: row?.id, offset, range, reveal: preview?.expand ?? reveal });
    }
  }
  for (const root of scroller.querySelectorAll<HTMLElement>(`${list}, ${message}`)) {
    if (isStagedTranscript(root)) continue;
    const source = sources.entries.get(root);
    if (source?.kind === "list") {
      source.items.forEach((row, index) => {
        if (row.type !== "text") return;
        const mounted = source.mounted.get(row.id);
        const body = mounted?.querySelector<HTMLElement>(message);
        if (!mounted || body) scan(root, body ?? null, row, () => source.reveal(index));
      });
    } else if (!root.closest(list)) {
      scan(root, root);
    }
  }
  return matches;
}

function paint(matches: Match[], active?: Match) {
  if (!CSS.highlights || typeof Highlight === "undefined") return;
  const all = new Highlight();
  for (const match of matches) if (match.range) all.add(match.range);
  CSS.highlights.set("conversation-find", all);
  const current = new Highlight();
  current.priority = 10;
  if (active?.range) current.add(active.range);
  CSS.highlights.set("conversation-find-current", current);
}

export interface FindStatus { index: number; count: number; history: "busy" | "more" | null }

export function watchConversation(reader: ConversationReader, sources: FindSources, query: string,
  bar: HTMLElement, update: (status: FindStatus) => void) {
  const scroller = reader.scrollRef.current!;
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  let active: Match | undefined;
  let seeking = false;
  let frame = 0, timer = 0;
  // Bound work for very large histories. Reuse the mounted readers' sequential
  // pages, including deferred executions, rather than issuing full-log reads.
  const batch = 6;
  let remaining = batch;
  function schedule() {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; refresh(0); });
  }
  function refresh(step: number) {
    const matches = collect(scroller, sources, pattern);
    const count = matches.length;
    const previous = active && matches.findIndex(hit =>
      hit.owner === active?.owner && hit.row === active.row && hit.offset === active.offset);
    const index = previous === undefined || previous < 0 ? 0 : (previous + step + count) % count;
    // Continue a requested jump until the virtual row/preview mounts. A later
    // unmount due to manual scrolling must not pull the reader back.
    const navigate = seeking || step !== 0 || previous === undefined || previous < 0;
    active = matches[index];
    seeking = navigate && !!active && !active.range;
    paint(matches, active);
    if (navigate) bar.style.translate = "";
    if (navigate && active) {
      reader.lifecycle.readerIntent();
      if (!active.range) {
        reader.holdPosition();
        active.reveal?.();
      } else {
        const viewport = getConversationViewport(scroller);
        const rect = active.range.getBoundingClientRect();
        const delta = rect.top + rect.height / 2 - viewport.top - viewport.height / 2;
        if (delta < 0 && scroller.scrollTop > 0) reader.holdPosition();
        scroller.scrollTop += delta;
        const code = active.range.startContainer.parentElement?.closest("pre, .markdown-table-scroll");
        if (code && code.scrollWidth > code.clientWidth) {
          const bounds = code.getBoundingClientRect();
          if (rect.left < bounds.left || rect.right > bounds.right) code.scrollLeft += rect.left - bounds.left - 12;
        }
        // At the top there's no more scroll room. Only move the overlay if
        // it would obscure the match; never change transcript geometry.
        if (scroller.scrollTop === 0) {
          const hit = active.range.getClientRects()[0];
          const box = bar.getBoundingClientRect();
          if (hit && hit.right > box.left && hit.top < box.bottom && hit.bottom > box.top) {
            bar.style.translate = `0 ${Math.ceil(hit.bottom - box.top) + 6}px`;
          }
        }
      }
    }

    const history = sources.history;
    if (typeof history === "function" && remaining && !timer) {
      timer = window.setTimeout(() => {
        timer = 0;
        const load = sources.history;
        if (typeof load === "function") {
          remaining--;
          load();
        }
      }, 120);
    }
    update({ index: count ? index + 1 : 0, count, history: !history ? null : history === "busy" || remaining ? "busy" : "more" });
  }
  sources.changed = schedule;
  const observer = new MutationObserver(schedule);
  observer.observe(scroller, {
    childList: true, characterData: true, subtree: true, attributeFilter: ["data-transcript-staged"],
  });
  refresh(0);
  return {
    step: (direction: number) => refresh(direction),
    more: () => { remaining = batch; schedule(); },
    dispose() {
      bar.style.translate = "";
      sources.changed = undefined;
      observer.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      CSS.highlights?.delete("conversation-find-current");
      CSS.highlights?.delete("conversation-find");
    },
  };
}

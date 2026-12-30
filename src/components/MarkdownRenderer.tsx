import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { renderMarkdownDocument, StreamingMarkdownCache, whenMathReady } from "../services/streamingMarkdown";
import { observeElementResize } from "../services/sharedResizeObserver";
import { copyTextToClipboard } from "../services/externalLink";
import { segmentMarkdownImageStacks } from "../services/markdownImageStack";
import { t } from "../i18n";
import { useWorkspaceFileScope, useWorkspaceImages } from "./WorkspaceImages";
import { decorateFileLinks, FilePreviewContext } from "./markdownFileLinks";
import { MarkdownImageStack } from "./MarkdownImageStack";
import { decorateStatusIcons } from "./markdownStatusIcons";
import { LazyImagePreviewModal, type PreviewImageItem } from "./modals/lazyDialogs";
import { ImageContextMenu } from "./ui/ImageContextMenu";
import type { ContextMenuAnchor } from "./ui/context-menu";
import type { ImageActionTarget } from "../services/imageActions";

// Measure native table widths once, after the first row arrives. A late long
// cell then wraps locally instead of redistributing every previously read row.
// Keep these widths through completion; only a pane resize needs a new layout.
function releaseColumns(table: HTMLTableElement) {
  if (!table.hasAttribute("data-live-columns")) return;
  table.removeAttribute("data-live-columns");
  // Generated table tags have no inline styles before we measure them.
  table.removeAttribute("style");
  for (const cell of table.rows[0].cells) cell.removeAttribute("style");
}

function syncBlockOverflow(container: HTMLElement, streaming: boolean): void {
  const wrappers = container.querySelectorAll<HTMLElement>(".code-block-wrapper, .markdown-table-scroll");
  const updates: Array<[HTMLElement, boolean]> = [];
  for (const wrapper of wrappers) {
    const scroller = wrapper.classList.contains("markdown-table-scroll") ? wrapper : wrapper.querySelector("pre");
    if (!scroller) continue;
    const table = scroller.firstElementChild;
    if (table instanceof HTMLTableElement && table.tHead && table.rows.length > 1) {
      const width = scroller.clientWidth;
      if (table.dataset.liveColumns !== String(width)) {
        releaseColumns(table);
        // A lone `|` produces an empty body row. Its equal-width columns can
        // squeeze the actual first row into vertical strips in a narrow pane.
        const hasSample = table.rows.length > 2 || table.rows[1].lastElementChild?.textContent.trim();
        if (streaming && width && hasSample && table.tHead.rows.length === 1) {
          const cells = Array.from(table.rows[0].cells);
          const widths = cells.map(cell => cell.getBoundingClientRect().width);
          table.style.width = `${table.getBoundingClientRect().width}px`;
          table.style.tableLayout = "fixed";
          table.dataset.liveColumns = String(width);
          cells.forEach((cell, i) => { cell.style.width = `${widths[i]}px`; });
        }
      }
    }
    const overflows = scroller.clientWidth > 0 && scroller.scrollWidth > scroller.clientWidth + 1;
    const had = wrapper.getAttribute("data-overflow-x") === "true";
    if (overflows !== had) updates.push([wrapper, overflows]);
  }
  for (const [wrapper, overflows] of updates) {
    if (overflows) wrapper.setAttribute("data-overflow-x", "true");
    else wrapper.removeAttribute("data-overflow-x");
    if (!wrapper.classList.contains("markdown-table-scroll")) continue;
    // Only add a keyboard stop when there are off-screen columns to reach.
    if (overflows) {
      wrapper.tabIndex = 0;
      wrapper.setAttribute("role", "group");
      wrapper.setAttribute("aria-label", t("可横向滚动的表格"));
    } else {
      wrapper.removeAttribute("tabindex");
      wrapper.removeAttribute("role");
      wrapper.removeAttribute("aria-label");
    }
  }
}

// Keep short measurements together, including signs, grouped digits and units
// separated by spaces. Long IDs, paths and explanations must still wrap.
const TABLE_MEASURE = /^[~≈<>≤≥±+−$€¥£-]?\s*\d[\d.,]*(?:e[+-]?\d+)?(?:\s*[%％‰×°µμ\p{L}/²³]{1,8})?$/iu;

function prepareReadingLayout(fragment: DocumentFragment): void {
  decorateStatusIcons(fragment);
  for (const link of fragment.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    // Match the parsed host, never a label, username or path containing github.com.
    if ((link.protocol === "https:" || link.protocol === "http:") &&
        /(?:^|\.)github\.com\.?$/.test(link.hostname) && link.textContent.trim()) {
      link.toggleAttribute("data-github", true);
    }
  }
  // Inspect only new cells, including values wrapped in code or emphasis.
  for (const cell of fragment.querySelectorAll("td")) {
    const value = cell.textContent.trim();
    if (value.length <= 24 && TABLE_MEASURE.test(value)) cell.classList.add("markdown-table-measure");
    else if (value.length > 12) cell.classList.add("markdown-table-detail");
  }
  // Prefer wrapping long inline paths at directories. <wbr> adds no characters
  // to a selection, unlike zero-width spaces. Never split markup or block code.
  for (const code of fragment.querySelectorAll("code:not(pre code)")) {
    if (code.childElementCount) continue;
    const text = code.textContent;
    // Add each break as its slash arrives, never re-segment a visible prefix
    // when the path crosses a length threshold or a space arrives later.
    if (!/[\\/]/.test(text)) continue;
    const parts = document.createDocumentFragment();
    let start = 0;
    for (const separator of text.matchAll(/[\\/]+/g)) {
      const end = separator.index + separator[0].length;
      if (end === text.length) break;
      parts.append(text.slice(start, end), document.createElement("wbr"));
      start = end;
      if (parts.childElementCount === 256) break;
    }
    if (start) { parts.append(text.slice(start)); code.replaceChildren(parts); }
  }
}

// Paint the incoming characters without wrapping text in spans (which would
// change line breaks, selection offsets and the next DOM comparison).
const streamShades = ["pi-stream-new", "pi-stream-early", "pi-stream-mid", "pi-stream-late", "pi-stream-end", "pi-stream-soft"];
export const STREAM_FADE_MS = 180;
let reducedMotion: MediaQueryList | undefined;
function revealText(node: Node, start: number, end: number): void {
  if (end <= start || !CSS.highlights || typeof Highlight === "undefined" || typeof StaticRange === "undefined") return;
  reducedMotion ??= window.matchMedia("(prefers-reduced-motion: reduce)");
  if (reducedMotion.matches) return;
  const range = new StaticRange({ startContainer: node, startOffset: start, endContainer: node, endOffset: end });
  const started = performance.now();
  function paint(index: number) {
    if (index) CSS.highlights.get(streamShades[index - 1])?.delete(range);
    if (index === streamShades.length || !node.isConnected) return;
    const name = streamShades[index];
    if (!CSS.highlights.has(name)) {
      const shade = new Highlight();
      // A paragraph can receive another suffix before its own fade ends.
      // The newer range must win wherever the two overlap.
      shade.priority = streamShades.length - index;
      CSS.highlights.set(name, shade);
    }
    CSS.highlights.get(name)!.add(range);
    const next = started + (index + 1) * STREAM_FADE_MS / streamShades.length;
    setTimeout(() => paint(index + 1), Math.max(0, next - performance.now()));
  }
  paint(0);
}

// Reconcile generated Markdown, including the cells of a growing GFM table.
// Math, status icons and changes of structure use the parsed fragment.
const flowTags = /^(?:P|H[1-6]|BLOCKQUOTE|UL|OL|LI|STRONG|EM|DEL|PRE|CODE|TABLE|THEAD|TBODY|TR|TH|TD)$/;
function patchMarkdownNode(current: Node, next: Node, streaming: boolean): boolean {
  if (current.isEqualNode(next)) return true;
  if (current instanceof Text && next instanceof Text) {
    // A URL becoming a link moves the suffix into its own node. Truncate
    // in place so a selection earlier in the paragraph survives that split.
    if (next.length < current.length) {
      if (!current.data.startsWith(next.data)) return false;
      current.deleteData(next.length, current.length - next.length);
      return true;
    }
    // Marked adds a terminal newline to fenced code even mid-line.
    const newline = current.data.endsWith("\n") && next.data.endsWith("\n") ? 1 : 0;
    const start = current.length - newline;
    if (!next.data.startsWith(current.data.slice(0, start))) return false;
    current.insertData(start, next.data.slice(start, next.length - newline));
    if (streaming && !newline) revealText(current, start, current.length);
    return true;
  }
  if (!(current instanceof HTMLElement && next instanceof HTMLElement) || current.tagName !== next.tagName) return false;
  if (current instanceof HTMLImageElement && next instanceof HTMLImageElement) {
    // Ignore runtime-only loading state, dimensions and the resolved blob URL.
    const path = next.dataset.workspacePath;
    return current.dataset.workspacePath === path && (path !== undefined || current.getAttribute("src") === next.getAttribute("src")) &&
      ["alt", "title", "width", "height"].every(attr => current.getAttribute(attr) === next.getAttribute(attr));
  }
  // Copy feedback changes the generated button's class and accessible name,
  // not its identity. Replacing it on a code update would blur the button.
  if (current instanceof HTMLButtonElement && current.matches(".code-copy-btn.copied") && next.classList.contains("code-copy-btn")) return true;
  if (current.classList.contains("code-block-wrapper") && next.classList.contains("code-block-wrapper")) {
    // Keep the scroller (including its measured overflow state) while code grows.
    const before = current.querySelector("code")?.textContent ?? "";
    if (!next.querySelector("code")?.textContent.startsWith(before.replace(/\n$/, ""))) return false;
  } else if (current instanceof HTMLAnchorElement && next instanceof HTMLAnchorElement) {
    // An autolink grows with the stream. Keep its keyboard focus and text
    // node, using only the already sanitized destination from the new block.
    const href = current.getAttribute("href");
    const updated = next.getAttribute("href");
    if (!href || !updated?.startsWith(href) || !next.textContent.startsWith(current.textContent)) return false;
    // A growing hostname can gain or lose its GitHub icon without replacing the link.
    current.toggleAttribute("data-github", next.hasAttribute("data-github"));
    if (current.attributes.length !== next.attributes.length || Array.from(next.attributes).some(attr =>
          attr.name !== "href" && current.getAttribute(attr.name) !== attr.value)) return false;
    if (updated !== href) current.setAttribute("href", updated);
  } else if (flowTags.test(current.tagName)) {
    if (current.attributes.length !== next.attributes.length ||
        Array.from(next.attributes).some(attr => current.getAttribute(attr.name) !== attr.value)) return false;
  } else if (current.classList.contains("markdown-table-scroll") && next.classList.contains("markdown-table-scroll")) {
    if (current.firstElementChild instanceof HTMLTableElement) releaseColumns(current.firstElementChild);
  } else return false;
  let child = current.firstChild;
  for (const incoming of Array.from(next.childNodes)) {
    if (!child) { current.appendChild(incoming); continue; }
    const sibling = child.nextSibling;
    if (!patchMarkdownNode(child, incoming, streaming)) child.replaceWith(incoming);
    child = sibling;
  }
  while (child) {
    const sibling = child.nextSibling;
    child.remove();
    child = sibling;
  }
  return true;
}

function commitMarkdownTail(container: HTMLElement, keep: number, fragment: DocumentFragment, generated = false, reveal = false): void {
  prepareReadingLayout(fragment);
  const oldCount = container.childNodes.length;
  // Raw HTML can span blocks. Only reuse its viewport, not arbitrary subtrees.
  const current = container.childNodes[keep];
  const next = fragment.firstChild;
  if (!generated && current instanceof HTMLElement && current.classList.contains("markdown-table-scroll") &&
      next instanceof HTMLElement && next.classList.contains("markdown-table-scroll") &&
      current.querySelector("thead")?.isEqualNode(next.querySelector("thead"))) {
    current.replaceChildren(...next.childNodes);
    next.remove();
    keep++;
  } else if (generated && current && next && patchMarkdownNode(current, next, reveal)) {
    next.remove();
    keep++;
  }
  while (container.childNodes.length > keep) container.removeChild(container.lastChild!);
  container.appendChild(fragment);
  // One range for a whole batch of new blocks, even for a large backfill.
  // Never re-shade an existing paragraph when its Markdown structure changes.
  if (reveal) revealText(container, oldCount, container.childNodes.length);
}

function syncMarkdownDom(container: HTMLElement, html: string, prevKeys: string[]): string[] {
  const template = document.createElement("template");
  template.innerHTML = html;
  const incoming = Array.from(template.content.childNodes);
  const nextKeys = incoming.map(node =>
    node.nodeType === 1 ? (node as Element).outerHTML : `\0${node.nodeType}:${node.textContent ?? ""}`
  );
  // Keep unchanged leading top-level blocks mounted across streaming updates so
  // settled paragraphs, loaded images and text selection are never torn down.
  let prefix = 0;
  const limit = Math.min(prevKeys.length, nextKeys.length, container.childNodes.length);
  while (prefix < limit && prevKeys[prefix] === nextKeys[prefix]) prefix++;
  const fragment = document.createDocumentFragment();
  for (let i = prefix; i < incoming.length; i++) fragment.appendChild(incoming[i]);
  commitMarkdownTail(container, prefix, fragment);
  return nextKeys;
}

type DomSyncState =
  | { mode: "raw"; keys: string[] }
  | { mode: "blocks"; blocks: string[]; counts: number[] };

// Both strings are decorated, sanitized parser output. Avoid creating and
// decorating a detached copy of hundreds of rows or a whole code listing for
// each keystroke. Structural edits fall back to ordinary block reconciliation.
function patchLiveTail(current: ChildNode | undefined, before: string, after: string, streaming: boolean, fileLinks: boolean): boolean {
  if (!(current instanceof HTMLElement)) return false;
  if (current.classList.contains("markdown-table-scroll")) {
    const body = current.querySelector("tbody");
    const last = body?.lastElementChild;
    const start = before.lastIndexOf("<tr>");
    const end = after.lastIndexOf("</tbody>");
    if (!body || !last || start < 0 || end <= start || !after.startsWith(before.slice(0, start)) ||
        !after.startsWith("<tr>", start) || !after.endsWith("</tbody></table></div>\n")) return false;
    const template = document.createElement("template");
    template.innerHTML = after.slice(start, end);
    const fragment = template.content;
    if (fileLinks) decorateFileLinks(fragment);
    prepareReadingLayout(fragment);
    const first = fragment.firstElementChild;
    if (!first || !patchMarkdownNode(last, first, streaming)) return false;
    first.remove();
    // The mounted row already has its trailing newline.
    if (fragment.firstChild instanceof Text) fragment.firstChild.remove();
    body.appendChild(fragment);
    return true;
  }
  if (!current.classList.contains("code-block-wrapper")) return false;
  const code = current.querySelector("pre code");
  const text = code?.firstChild;
  const end = before.indexOf("\n</code>");
  const cursor = before.indexOf('<span class="thinking-streaming-cursor">');
  const start = cursor < 0 ? end : cursor;
  if (!(text instanceof Text) || start < 0 || after.length <= before.length ||
      !after.startsWith(before.slice(0, start)) || !after.endsWith(before.slice(start))) return false;
  const added = after.slice(start, start + after.length - before.length);
  if (added.includes("<")) return false;
  const template = document.createElement("template");
  template.innerHTML = added;
  text.insertData(text.length - (cursor < 0 ? 1 : 0), template.content.textContent ?? "");
  return true;
}

function syncMarkdownBlocks(
  container: HTMLElement,
  nextBlocks: string[],
  prev: DomSyncState,
  reveal: boolean,
  fileLinks: boolean,
): DomSyncState {
  const prevBlocks = prev.mode === "blocks" ? prev.blocks : [];
  const prevCounts = prev.mode === "blocks" ? prev.counts : [];
  let prefix = 0;
  let keepNodes = 0;
  const maxPrefix = Math.min(prevBlocks.length, nextBlocks.length);
  while (prefix < maxPrefix && prevBlocks[prefix] === nextBlocks[prefix]) {
    keepNodes += prevCounts[prefix];
    prefix++;
  }
  if (container.childNodes.length < keepNodes) {
    prefix = 0;
    keepNodes = 0;
  }
  if (prefix < maxPrefix && patchLiveTail(container.childNodes[keepNodes], prevBlocks[prefix], nextBlocks[prefix], reveal, fileLinks)) {
    keepNodes += prevCounts[prefix++];
    if (prefix === nextBlocks.length && prefix === prevBlocks.length) {
      return { mode: "blocks", blocks: nextBlocks, counts: prevCounts };
    }
  }
  const counts = prevCounts.slice(0, prefix);
  const fragment = document.createDocumentFragment();
  if (prefix < nextBlocks.length) {
    const template = document.createElement("template");
    for (let i = prefix; i < nextBlocks.length; i++) {
      template.innerHTML = nextBlocks[i];
      counts.push(template.content.childNodes.length);
      fragment.appendChild(template.content);
    }
  }
  if (fileLinks) decorateFileLinks(fragment);
  commitMarkdownTail(container, keepNodes, fragment, prev.mode === "blocks", reveal);
  return { mode: "blocks", blocks: nextBlocks, counts };
}

const STREAMING_CURSOR_TAG_RE = /<\/(?:p|li|code|h[1-6]|blockquote|td|th)>/i;

function injectCursorIntoBlocks(blocks: string[], cursorHtml: string): string[] {
  if (blocks.length === 0) return [cursorHtml];
  const next = blocks.slice();
  for (let i = next.length - 1; i >= 0; i--) {
    if (STREAMING_CURSOR_TAG_RE.test(next[i])) {
      next[i] = injectStreamingCursor(next[i], cursorHtml);
      return next;
    }
  }
  for (let i = next.length - 1; i >= 0; i--) {
    if (next[i].includes("</")) {
      next[i] = injectStreamingCursor(next[i], cursorHtml);
      return next;
    }
  }
  next[next.length - 1] += cursorHtml;
  return next;
}
interface MarkdownRendererProps {
  content: string;
  className?: string;
  isStreaming?: boolean;
  literalHtml?: boolean;
  documentPath?: string;
  streamingCursor?: boolean;
}

export function injectStreamingCursor(html: string, cursorHtml: string): string {
  if (!html) return cursorHtml;
  const regex = new RegExp(STREAMING_CURSOR_TAG_RE, "gi");
  let lastMatch: RegExpExecArray | null = null;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(html)) !== null) {
    lastMatch = m;
  }
  if (lastMatch) {
    // Marked terminates fenced code with a newline. Putting the caret after it
    // would add an empty row that disappears as soon as streaming stops.
    const end = lastMatch.index;
    const at = lastMatch[0] === "</code>" && html[end - 1] === "\n" ? end - 1 : end;
    return html.slice(0, at) + cursorHtml + html.slice(at);
  }
  const lastClose = html.lastIndexOf("</");
  if (lastClose !== -1) {
    return html.slice(0, lastClose) + cursorHtml + html.slice(lastClose);
  }
  return html + cursorHtml;
}

interface MarkdownHtmlBlocksProps {
  blocks: string[] | null;
  html: string;
  streaming: boolean;
  fileLinks: boolean;
}

const MarkdownHtmlBlocks: React.FC<MarkdownHtmlBlocksProps> = React.memo(({ blocks, html, streaming, fileLinks }) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const domSyncRef = useRef<DomSyncState>({ mode: "blocks", blocks: [], counts: [] });
  const lastContainerRef = useRef<HTMLDivElement | null>(null);
  const wasStreaming = useRef(false);
  const hasScrollableBlocks = html.includes("code-block-wrapper") || html.includes("markdown-table-scroll");

  useLayoutEffect(() => {
    const container = hostRef.current;
    if (!container) return;
    if (lastContainerRef.current !== container) {
      lastContainerRef.current = container;
      domSyncRef.current = { mode: "blocks", blocks: [], counts: [] };
    }
    // Include the final batch, but never animate an initial history mount.
    const reveal = wasStreaming.current;
    wasStreaming.current = streaming;
    if (blocks !== null) {
      domSyncRef.current = syncMarkdownBlocks(container, blocks, domSyncRef.current, reveal, fileLinks);
    } else {
      const prevKeys = domSyncRef.current.mode === "raw" ? domSyncRef.current.keys : [];
      domSyncRef.current = { mode: "raw", keys: syncMarkdownDom(container, html, prevKeys) };
    }
    if (hasScrollableBlocks) syncBlockOverflow(container, streaming);
  }, [blocks, html, hasScrollableBlocks, streaming, fileLinks]);

  useEffect(() => {
    if (!hasScrollableBlocks) return;
    const container = hostRef.current;
    if (!container) return;
    return observeElementResize(container, () => syncBlockOverflow(container, streaming));
  }, [hasScrollableBlocks, streaming]);

  const ssrHtml = typeof document === "undefined" ? { dangerouslySetInnerHTML: { __html: html } } : {};
  return <div ref={hostRef} className="markdown-blocks-host" {...ssrHtml} />;
});

MarkdownHtmlBlocks.displayName = "MarkdownHtmlBlocks";

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = React.memo(
  ({ content, className = "", isStreaming = false, literalHtml = false, documentPath, streamingCursor = false }) => {
    const root = useRef<HTMLDivElement>(null);
    const previewFile = React.useContext(FilePreviewContext);
    const scope = useWorkspaceFileScope();
    const fileLinks = (literalHtml || !!documentPath) && !!previewFile && !!scope?.runId && !scope.runId.startsWith("pending-");
    // Discard cached placeholder HTML once, without replacing settled DOM blocks.
    const [mathReady, setMathReady] = useState(false);
    const cache = useMemo(() => new StreamingMarkdownCache(literalHtml, fileLinks), [mathReady, literalHtml, fileLinks]);
    const copyTimers = useRef(new Map<HTMLButtonElement, ReturnType<typeof setTimeout>>());
    const copyLabel = t("复制到剪贴板");
    const decoratedBlocksRef = useRef<{ label: string; map: Map<string, string> }>({
      label: "",
      map: new Map(),
    });
    useEffect(() => () => {
      for (const timer of copyTimers.current.values()) clearTimeout(timer);
      copyTimers.current.clear();
    }, []);

    const renderedResult = useMemo(() => {
      const cursorHtml = '<span class="thinking-streaming-cursor"></span>';
      try {
        if (documentPath) {
          return { html: decorateMarkdownBlock(renderMarkdownDocument(content, documentPath), copyLabel), blocks: null };
        }
        const { html: rendered, blocks } = cache.renderBlocks(content, isStreaming);
        if (blocks !== null) {
          const withCursor = isStreaming && streamingCursor
            ? injectCursorIntoBlocks(blocks, cursorHtml)
            : blocks;
          const prevMap = decoratedBlocksRef.current.label === copyLabel
            ? decoratedBlocksRef.current.map
            : null;
          const nextMap = new Map<string, string>();
          const decoratedBlocks = withCursor.map(block => {
            if (!block.includes("<pre") && !block.includes("<table>")) return block;
            const cached = prevMap?.get(block);
            const decorated = cached ?? decorateMarkdownBlock(block, copyLabel);
            nextMap.set(block, decorated);
            return decorated;
          });
          decoratedBlocksRef.current = { label: copyLabel, map: nextMap };
          return { html: decoratedBlocks.join(""), blocks: decoratedBlocks };
        }
        decoratedBlocksRef.current = { label: copyLabel, map: new Map() };
        const html = isStreaming && streamingCursor
          ? injectStreamingCursor(rendered, cursorHtml)
          : rendered;
        return { html: decorateMarkdownBlock(html, copyLabel), blocks: null };
      } catch (err) {
        console.error("Markdown parse error:", err);
        const fallback = `<p>${escapeHtml(content)}</p>`;
        const html = isStreaming && streamingCursor
          ? injectStreamingCursor(fallback, cursorHtml)
          : fallback;
        return { html, blocks: [html] };
      }
    }, [cache, content, documentPath, isStreaming, streamingCursor, copyLabel]);
    const sanitizedHtml = renderedResult.html;
    const pendingMath = sanitizedHtml.includes('class="math-pending"');
    useEffect(() => {
      if (!pendingMath) return;
      return whenMathReady(() => setMathReady(true));
    }, [pendingMath]);

    const segments = useMemo(
      () => segmentMarkdownImageStacks(renderedResult.blocks, sanitizedHtml),
      [renderedResult, sanitizedHtml],
    );

    const imageScopeKey = useWorkspaceImages(root, sanitizedHtml, renderedResult.blocks !== null);
    // Two full-size charts can collapse to one deck when the third arrives.
    // Keep the previous footprint just for that handoff. A shrinking minimum
    // (not a fixed height) lets new text continue to grow below the deck.
    const liveImages = isStreaming && sanitizedHtml.includes("<img ");
    const deckCount = segments?.filter(segment => segment.type === "image-stack").length ?? 0;
    const lastLayout = useRef<{ element: HTMLElement; decks: number; height: number } | null>(null);
    useLayoutEffect(() => {
      const element = root.current;
      const previous = lastLayout.current;
      lastLayout.current = null;
      if (!element || (!liveImages && !previous)) return;
      reducedMotion ??= window.matchMedia("(prefers-reduced-motion: reduce)");
      if (reducedMotion.matches) return;
      if (previous?.element === element && previous.decks < deckCount && previous.height) {
        const height = element.offsetHeight;
        if (previous.height > height + 24) {
          element.animate([{ minHeight: `${previous.height}px` }, { minHeight: `${height}px` }],
            { duration: 200, easing: "ease-out" });
        }
      }
      if (!liveImages) return;
      const layout = { element, decks: deckCount, height: 0 };
      lastLayout.current = layout;
      return observeElementResize(element, entry => { layout.height = entry.contentRect.height; });
    }, [imageScopeKey, liveImages, deckCount]);
    const [previewState, setPreviewState] = useState<{ items: PreviewImageItem[]; index: number } | null>(null);
    const [imageMenu, setImageMenu] = useState<{
      anchor: ContextMenuAnchor;
      target: ImageActionTarget;
      openPreview: () => void;
    } | null>(null);

    const openImagePreview = useCallback((clickedImg: HTMLImageElement) => {
      const container = root.current;
      if (!container || !container.contains(clickedImg)) return;
      const items: PreviewImageItem[] = [];
      let clickedIndex = -1;
      for (const img of container.querySelectorAll<HTMLImageElement>("img")) {
        if (img.hasAttribute("data-image-pending") || img.getAttribute("aria-busy") === "true") continue;
        const src = img.currentSrc || img.getAttribute("src") || "";
        if (!src) continue;
        if (img === clickedImg) clickedIndex = items.length;
        const workspacePath = img.dataset.workspacePath || undefined;
        const name = img.getAttribute("title") || img.alt || workspacePath?.split(/[\\/]/).pop() || undefined;
        items.push({
          src,
          workspacePath,
          alt: img.alt || name,
          name,
        });
      }
      if (clickedIndex >= 0 && items.length > 0) {
        setPreviewState({ items, index: clickedIndex });
      }
    }, []);

    const activateFile = (event: React.MouseEvent | React.KeyboardEvent) => {
      if (!fileLinks || !scope || !previewFile || !(event.target instanceof Element)) return false;
      const link = event.target.closest<HTMLElement>(".markdown-file-link, a[data-file-path]");
      if (!link?.dataset.filePath || !event.currentTarget.contains(link)) return false;
      const selection = window.getSelection();
      if (event.detail && selection && !selection.isCollapsed && selection.containsNode(link, true)) return false;
      event.preventDefault();
      event.stopPropagation();
      previewFile({ ...scope, path: link.dataset.filePath, line: Number(link.dataset.fileLine) || undefined });
      return true;
    };

    const handleClick = async (event: React.MouseEvent) => {
      if (activateFile(event)) return;
      const target = event.target;
      const copyBtn = target instanceof Element ? target.closest<HTMLButtonElement>("button.code-copy-btn") : null;
      if (copyBtn && event.currentTarget.contains(copyBtn)) {
        const codeBlock = copyBtn.closest(".code-block-wrapper")?.querySelector("pre code");
        if (!codeBlock) return;
        event.preventDefault();
        event.stopPropagation();

        try {
          if (!await copyTextToClipboard(codeBlock.textContent || "")) return;
          if (!copyBtn.isConnected) return;
          clearTimeout(copyTimers.current.get(copyBtn));
          copyBtn.classList.add("copied");
          copyBtn.setAttribute("aria-label", t("已复制"));
          copyTimers.current.set(copyBtn, setTimeout(() => {
            copyBtn.classList.remove("copied");
            copyBtn.setAttribute("aria-label", copyLabel);
            copyTimers.current.delete(copyBtn);
          }, 1800));
        } catch (error) {
          console.warn("Copy code failed:", error);
        }
        return;
      }

      const img = target instanceof Element ? target.closest<HTMLImageElement>("img") : null;
      if (
        img &&
        event.currentTarget.contains(img) &&
        !img.closest(".markdown-image-stack") &&
        !img.closest("a[href]") &&
        !img.hasAttribute("data-image-pending") &&
        img.getAttribute("aria-busy") !== "true" &&
        (img.currentSrc || img.getAttribute("src"))
      ) {
        event.preventDefault();
        event.stopPropagation();
        openImagePreview(img);
      }
    };

    const handleContextMenu = useCallback((event: React.MouseEvent, openDeckPreview?: () => void) => {
      const target = event.target;
      const img = target instanceof Element
        ? (target.closest<HTMLImageElement>("img")
          ?? target.closest(".markdown-image-stack-card")?.querySelector<HTMLImageElement>("img")
          ?? null)
        : null;
      if (!img || !event.currentTarget.contains(img) || img.hasAttribute("data-image-pending") || img.getAttribute("aria-busy") === "true") {
        return;
      }
      const src = img.currentSrc || img.getAttribute("src") || "";
      if (!src) return;
      event.preventDefault();
      event.stopPropagation();
      const workspacePath = img.dataset.workspacePath || undefined;
      const name = img.getAttribute("title") || workspacePath?.split(/[\\/]/).pop() || img.alt || undefined;
      setImageMenu({
        anchor: {
          x: event.clientX,
          y: event.clientY,
          trigger: img,
        },
        target: {
          src,
          workspacePath,
          name,
          alt: img.alt || undefined,
        },
        openPreview: openDeckPreview ?? (() => openImagePreview(img)),
      });
    }, [openImagePreview]);

    return (
      <>
        <div key={`${imageScopeKey}:${fileLinks}`} ref={root}
          className={`markdown-content ${isStreaming ? "streaming" : ""} ${className}`}
          onClick={handleClick}
          onKeyDown={event => { if (event.key === "Enter" && !event.repeat) activateFile(event); }}
          onContextMenu={handleContextMenu}
        >
          {segments ? (
            segments.map(segment =>
              segment.type === "image-stack" ? (
                <MarkdownImageStack
                  key={segment.key}
                  images={segment.images}
                  imageScopeKey={imageScopeKey}
                  trailingCursor={segment.trailingCursor}
                  onImageContextMenu={handleContextMenu}
                />
              ) : (
                <MarkdownHtmlBlocks
                  key={segment.key}
                  blocks={segment.blocks}
                  html={segment.html}
                  fileLinks={fileLinks}
                  streaming={isStreaming}
                />
              )
            )
          ) : (
            <MarkdownHtmlBlocks
              key="html-0"
              blocks={renderedResult.blocks}
              html={sanitizedHtml}
              fileLinks={fileLinks}
              streaming={isStreaming}
            />
          )}
        </div>
        {imageMenu && (
          <ImageContextMenu
            anchor={imageMenu.anchor}
            target={imageMenu.target}
            onPreview={imageMenu.openPreview}
            onClose={() => setImageMenu(null)}
          />
        )}
        <LazyImagePreviewModal
          images={previewState?.items ?? []}
          index={previewState?.index ?? null}
          onChangeIndex={(next) => setPreviewState((prev) => (prev ? { ...prev, index: next } : null))}
          onClose={() => setPreviewState(null)}
        />
      </>
    );
  }
);

MarkdownRenderer.displayName = "MarkdownRenderer";

function decorateMarkdownBlock(html: string, label: string): string {
  // The allowlist normalizes all table tags and strips their attributes. Wrap
  // them afterwards so raw HTML and GFM retain native table layout/semantics.
  if (html.includes("<table>")) {
    html = html.replaceAll("<table>", '<div class="markdown-table-scroll"><table>')
      .replaceAll("</table>", "</table></div>");
  }
  if (!html.includes("<pre")) return html;
  const escapedLabel = escapeHtml(label);
  // Decorate parsed block code only; leave inline code and cached Markdown HTML unchanged.
  return html.replace(/<pre\b[^>]*>\s*<code\b[^>]*>[\s\S]*?<\/code>\s*<\/pre>/gi, block =>
    `<div class="code-block-wrapper">${block}<button type="button" class="code-copy-btn" aria-label="${escapedLabel}">` +
    '<svg class="code-copy-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/></svg>' +
    '<svg class="code-copy-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m5 12 4 4L19 6"/></svg></button></div>');
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export default MarkdownRenderer;

import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode, type RefObject } from "react";
import { throwIfAborted } from "../services/requestTimeout";
import { imageApi } from "../services/backend/images";
import { registerImageBlobUrl, unregisterImageBlobUrl } from "../services/originalImagePreview";
import { isTranscriptPinned, notifyTranscriptContentGrowth, transcriptScrollParent, TRANSCRIPT_SCROLL_ADJUSTED_EVENT } from "../services/transcriptScroll";
import { markdownImageSize } from "../services/markdownImageSize";
import { t } from "../i18n";

const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

export const WORKSPACE_IMAGE_SETTLED_EVENT = "pi-n:workspace-image-settled";
export const REQUEST_DECK_IMAGE = "pi-n:request-deck-image";

// Bound requests and decodes together, across all mounted replies. Queued
// images are still owned by the originating scope and can be retired unseen.
const imageConcurrency = 3;
const waiting = new Set<() => void>();
let loading = 0;
export async function loadImage(signal: AbortSignal, load: () => Promise<string>): Promise<string> {
  if (loading < imageConcurrency) loading++;
  else {
    await new Promise<void>((resolve, reject) => {
      const resume = () => {
        waiting.delete(resume);
        signal.removeEventListener("abort", cancel);
        resolve();
      };
      const cancel = () => { waiting.delete(resume); reject(signal.reason); };
      signal.addEventListener("abort", cancel, { once: true });
      waiting.add(resume);
    });
  }
  try {
    throwIfAborted(signal);
    return await load();
  } finally {
    // Transfer the slot directly; a new caller must not take it before the
    // resumed promise gets its turn in the microtask queue.
    const resume = waiting.values().next().value;
    if (resume) resume(); else loading--;
  }
}

function reserveSize(image: HTMLImageElement, width: number, height: number) {
  image.style.setProperty("--image-width", `${width}px`);
  image.style.setProperty("--image-ratio", String(width / height));
}

// Intrinsic dimensions are available before decode completes. Resolve the
// provisional box then, not on the frame that first shows the pixels.
function sizeBeforeDecode(image: HTMLImageElement, probe: HTMLImageElement) {
  if (!probe.naturalWidth || !image.isConnected || image.dataset.managedImage) return;
  const prior = image.getBoundingClientRect();
  reserveSize(image, probe.naturalWidth, probe.naturalHeight);
  const height = image.offsetHeight;
  const delta = height - prior.height;
  if (!prior.height || Math.abs(delta) < 2) return;
  const scroller = transcriptScrollParent(image);
  if (scroller && !isTranscriptPinned(scroller) && prior.bottom <= scroller.getBoundingClientRect().top) {
    scroller.scrollTop += delta;
    scroller.dispatchEvent(new Event(TRANSCRIPT_SCROLL_ADJUSTED_EVENT));
  } else if (Math.abs(delta) >= 48 && image.closest(".markdown-content.streaming") &&
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    image.animate([{ height: `${prior.height}px` }, { height: `${height}px` }], { duration: 180, easing: "ease-out" });
  }
}

type ImageScope = { runId: string; executionId?: string };
const WorkspaceImageScope = createContext<ImageScope | null>(null);

/** Text and image references must resolve against the same transcript attempt. */
export function useWorkspaceFileScope() {
  return useContext(WorkspaceImageScope);
}

export function useWorkspaceImageRunId(): string | undefined {
  const runId = useContext(WorkspaceImageScope)?.runId;
  return runId && !runId.startsWith("pending-") ? runId : undefined;
}

interface ImageResource {
  abort: AbortController;
  pending: Promise<string>;
  url?: string;
  decoded?: boolean;
}

function releaseImage(resource: ImageResource) {
  resource.abort.abort();
  if (resource.url) {
    const url = resource.url;
    resource.url = undefined;
    unregisterImageBlobUrl(url);
    URL.revokeObjectURL(url);
  }
}

export function decodeImageUrl(url: string, signal: AbortSignal, onSize?: (probe: HTMLImageElement) => void): Promise<void> {
  if (signal.aborted || typeof Image === "undefined") return Promise.resolve();
  return new Promise((resolve) => {
    const probe = new Image();
    const finish = () => {
      signal.removeEventListener("abort", onAbort);
      probe.onload = null;
      probe.onerror = null;
      resolve();
    };
    const onAbort = () => {
      probe.src = "";
      finish();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    probe.onload = () => {
      onSize?.(probe);
      if (typeof probe.decode === "function") {
        probe.decode().then(finish, finish);
      } else {
        finish();
      }
    };
    probe.onerror = finish;
    probe.src = url;
  });
}

export function WorkspaceImageProvider({ runId, executionId, children }: ImageScope & { children: ReactNode }) {
  const scope = useMemo(() => ({ runId, executionId }), [runId, executionId]);
  return <WorkspaceImageScope.Provider value={scope}>{children}</WorkspaceImageScope.Provider>;
}

/** Hydrate only sanitized, inert local image placeholders. URLs belong to the
 * mounted Markdown, not the HTML/parse cache, and are revoked when no longer used. */
export function useWorkspaceImages(root: RefObject<HTMLDivElement | null>, html: string, blockMode: boolean): string {
  const scope = useContext(WorkspaceImageScope);
  const runId = scope?.runId;
  const executionId = scope?.executionId;
  const scopeKey = JSON.stringify([runId, executionId]);
  const resources = useRef<{ entries: Map<string, ImageResource>; bound: WeakSet<HTMLImageElement> } | null>(null);

  useIsomorphicLayoutEffect(() => {
    const store = { entries: new Map<string, ImageResource>(), bound: new WeakSet<HTMLImageElement>() };
    resources.current = store;
    return () => {
      for (const resource of store.entries.values()) releaseImage(resource);
      store.entries.clear();
      resources.current = null;
    };
  }, [runId, executionId]);

  // Switching between raw HTML and parsed blocks replaces image nodes even
  // when sanitization (for example, stripping a comment) leaves identical HTML.
  useIsomorphicLayoutEffect(() => {
    const store = resources.current;
    const container = root.current;
    if (!store || !container || (!store.entries.size && !html.includes("<img"))) return;
    const notifySettled = () => {
      container.dispatchEvent(new CustomEvent(WORKSPACE_IMAGE_SETTLED_EVENT, { bubbles: true }));
    };
    const paths = new Set(Array.from(container.querySelectorAll<HTMLElement>("[data-workspace-path]"),
      element => element.dataset.workspacePath));
    for (const [path, resource] of store.entries) {
      if (paths.has(path)) continue;
      store.entries.delete(path);
      releaseImage(resource);
    }
    const mounted = (image: HTMLImageElement) => resources.current === store && container.contains(image);
    const failed = (image: HTMLImageElement) => {
      if (!mounted(image)) return;
      const message = `${t("无法加载图片")} · ${image.alt || image.dataset.workspacePath || ""}`;
      if (image.dataset.managedImage === "true") {
        image.removeAttribute("aria-busy");
        image.dispatchEvent(new CustomEvent("pi-n:image-error", { detail: { message } }));
        notifyTranscriptContentGrowth(container);
        notifySettled();
        return;
      }
      const fallback = document.createElement("span");
      fallback.className = "markdown-image-error";
      // Keep failed paths referenced while their fallback remains mounted.
      if (image.dataset.workspacePath) fallback.dataset.workspacePath = image.dataset.workspacePath;
      fallback.setAttribute("role", "img");
      fallback.textContent = message;
      fallback.setAttribute("aria-label", message);
      image.replaceWith(fallback);
      notifyTranscriptContentGrowth(container);
      notifySettled();
    };
    const bind = (image: HTMLImageElement) => {
      if (!mounted(image)) return;
      image.removeAttribute("data-deferred");
      const path = image.dataset.workspacePath;
      const sizeKey = path && `${scopeKey}:${path}`;
      const managed = image.dataset.managedImage === "true";
      const ready = () => {
        if (!mounted(image)) return;
        if (!managed && sizeKey) markdownImageSize(image, sizeKey);
        image.removeAttribute("aria-busy");
        if (image.hasAttribute("data-image-pending")) {
          image.removeAttribute("data-image-pending");
          if (container.classList.contains("streaming")) image.setAttribute("data-image-reveal", "");
        }
        notifyTranscriptContentGrowth(container);
        notifySettled();
      };
      image.onload = ready;
      image.onerror = () => failed(image);
      if (managed && image.dataset.deckSrc && !image.hasAttribute("src")) image.src = image.dataset.deckSrc;
      // Reusing a decoded blob when two charts turn into a deck should not
      // replay the entrance or flash a new placeholder over the front card.
      if (path ? !store.entries.get(path)?.decoded : !image.complete) {
        image.setAttribute("data-image-pending", "");
        if (!managed) {
          const size = markdownImageSize(image, sizeKey);
          if (size) reserveSize(image, size.width, size.height);
        }
      }
      if (!path) return;
      if (!runId) { failed(image); return; }
      let resource = store.entries.get(path);
      if (!resource) {
        const abort = new AbortController();
        const entry: ImageResource = {
          abort,
          pending: loadImage(abort.signal, async () => {
            const blob = await imageApi.getWorkspaceImage(runId, path, executionId, abort.signal);
            if (abort.signal.aborted || store.entries.get(path) !== entry) throw new Error("Image retired");
            const url = registerImageBlobUrl(URL.createObjectURL(blob), blob);
            entry.url = url;
            await decodeImageUrl(url, abort.signal, probe => {
              if (mounted(image)) sizeBeforeDecode(image, probe);
            });
            if (abort.signal.aborted || store.entries.get(path) !== entry) {
              releaseImage(entry);
              throw new Error("Image retired");
            }
            entry.decoded = true;
            return url;
          }),
        };
        resource = entry;
        store.entries.set(path, entry);
      }
      const attachResolvedUrl = (url: string) => {
        if (resource!.abort.signal.aborted || !mounted(image)) return;
        image.decoding = "sync";
        if (managed) image.setAttribute("aria-busy", "true");
        image.src = url;
        // The deck's load capture handler sizes the card before notification.
        if (!managed && image.complete && image.naturalWidth > 0) {
          image.onload = null;
          ready();
        }
      };
      if (resource.decoded && resource.url) {
        attachResolvedUrl(resource.url);
        return;
      }
      if (!image.getAttribute("src")) image.setAttribute("aria-busy", "true");
      resource.pending.then(attachResolvedUrl).catch(() => failed(image));
    };
    for (const image of container.querySelectorAll<HTMLImageElement>("img")) {
      if (store.bound.has(image)) continue;
      store.bound.add(image);
      const uncached = image.dataset.workspacePath && !store.entries.has(image.dataset.workspacePath);
      if ((uncached || image.dataset.deckSrc) && image.hasAttribute("data-deck-wait")) {
        image.setAttribute("data-deferred", "");
        image.addEventListener(REQUEST_DECK_IMAGE, () => bind(image), { once: true });
      } else bind(image);
    }
  }, [root, html, blockMode, runId, executionId, scopeKey]);
  // Replace the DOM too when scope changes: an old blob/failure placeholder
  // must never remain visible while another conversation's image loads.
  return scopeKey;
}

import { createContext } from "react";
import { fileLinkIcon } from "./markdownFileIcons";
import { t } from "../i18n";
import { fileLocation, fileReference, proseFileReferences, type FileReference } from "../services/markdownFileReferences";

export interface FilePreviewRequest extends FileReference {
  runId: string;
  executionId?: string;
}
export const FilePreviewContext = createContext<((request: FilePreviewRequest) => void) | null>(null);

function makeLink(element: HTMLElement, { path, line }: FileReference) {
  element.classList.add("markdown-file-link");
  element.setAttribute("role", "link");
  element.tabIndex = 0;
  element.dataset.filePath = path;
  // Match the destination, not the label or line suffix.
  element.prepend(fileLinkIcon(path.slice(path.lastIndexOf("/") + 1).toLowerCase()));
  if (line) element.dataset.fileLine = String(line);
  element.setAttribute("aria-description", line ? `${path}:${line}` : path);
}

// Only visit new, sanitized assistant blocks. No file lookup until activation.
export function decorateFileLinks(fragment: DocumentFragment) {
  for (const element of fragment.querySelectorAll<HTMLElement>("[data-file-ref], code:not(pre code)")) {
    if (element.closest("a, pre") || element.parentElement?.closest("[data-file-ref]")) continue;
    const target = element.dataset.fileRef;
    const label = element.textContent;
    const ref = target ? fileReference(target, true) : fileReference(label);
    if (!ref) continue;
    // Models also put the location in the label or just after a code span.
    const labelLine = target ? fileLocation(label)?.line : ref.line;
    ref.line ??= labelLine;
    if (target && !label) element.textContent = ref.path.split("/").pop()!;
    const next = element.nextSibling;
    if (!labelLine && next instanceof Text) {
      const suffix = fileLocation(next.data, true);
      if (suffix && (!ref.line || ref.line === suffix.line)) {
        const wrapper = document.createElement("span");
        element.replaceWith(wrapper);
        wrapper.append(element, suffix.text);
        next.deleteData(0, suffix.text.length);
        makeLink(wrapper, { path: ref.path, line: suffix.line });
        continue;
      }
    }
    if (target && ref.line && !labelLine) element.append(t("（第 {0} 行）", ref.line));
    makeLink(element, ref);
  }
  const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode() as Text | null;
  while (node) {
    const text = node;
    node = walker.nextNode() as Text | null;
    if (!text.parentElement || text.parentElement.closest("a, button, pre, code, .markdown-file-link, .katex, .math-error, .math-pending")) continue;
    let start = 0;
    let replacement: DocumentFragment | undefined;
    for (const { reference, value, index } of proseFileReferences(text.data)) {
      replacement ??= document.createDocumentFragment();
      const link = document.createElement("span");
      link.textContent = value;
      makeLink(link, reference);
      replacement.append(text.data.slice(start, index), link);
      start = index + value.length;
    }
    if (replacement) {
      replacement.append(text.data.slice(start));
      text.replaceWith(replacement);
    }
  }
}

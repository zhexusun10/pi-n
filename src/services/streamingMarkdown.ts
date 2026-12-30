import type Katex from "katex";
import { marked, type Token, type Tokens, type TokenizerAndRendererExtension } from "marked";
import sanitize from "sanitize-html";
import { shareJson } from "./structuralSharing";
import { rememberLiveTail, renderLiveTail } from "./markdownLiveTail";
import { fileReference } from "./markdownFileReferences";
import { retryModuleUrl } from "./moduleRetry";
import { isSafeInlineImageDataUrl, workspaceImagePath } from "./workspaceImages";

// File links and images are relative to the document, not the Run root.
// Keep the target encoded for the normal file/image validators below.
function documentTarget(documentPath: string, href: string): string {
  if (!href || /^(?:[a-z][a-z\d+.-]*:|~?\/|\\|#|\?)/i.test(href)) return href;
  const base = documentPath.split("/");
  base.pop();
  while (href.startsWith("./") || href.startsWith("../")) {
    if (href.startsWith("../")) {
      const parent = base.pop();
      if (!parent || /^[a-z]:$/i.test(parent)) return "";
    }
    href = href.slice(href.indexOf("/") + 1);
  }
  if (href.startsWith("/")) return "";
  return base.length ? base.map(encodeURIComponent).join("/") + "/" + href : href;
}

// Use ordinary Markdown line breaks and links, not the transcript's
// automatic file annotations and image previews. Sanitize the entire document
// together because HTML elements can span Markdown blocks.
export function renderMarkdownDocument(content: string, path: string): string {
  const html = marked.parse(content.replace(/^\uFEFF/, ""), { async: false, gfm: true, breaks: false, renderer: new marked.Renderer() });
  return sanitizeHtml(html, { documentPath: path });
}

// Model output and replayed transcripts are untrusted HTML. Parse with an
// allowlist rather than trying to recognize executable markup with regexes.
export function sanitizeHtml(html: string, { fileLinks, documentPath }: { fileLinks?: boolean; documentPath?: string } = {}): string {
  const clean = sanitize(html, {
    allowedTags: [...sanitize.defaults.allowedTags, "del", "img", "details", "summary", "input"],
    allowedAttributes: {
      a: ["href", "title", "target", "rel", ...(documentPath ? ["data-file-path", "data-file-line", "role", "tabindex"] : [])],
      img: ["src", "alt", "title", "width", "height", "data-workspace-path", "loading", "decoding", "referrerpolicy"],
      code: ["class"],
      span: fileLinks ? ["class", "data-file-ref"] : ["class"],
      div: ["class"],
      th: ["align"],
      td: ["align"],
      ol: ["start"],
      input: ["type", "checked", "disabled"],
    },
    allowedClasses: { code: ["language-*"], span: ["pi-n-math"], div: ["pi-n-math-block"] },
    allowedSchemes: ["http", "https", "mailto", "tel"],
    allowedSchemesByTag: { img: ["http", "https", "data"] },
    allowProtocolRelative: false,
    transformTags: {
      img: (_tag, attributes) => {
        // Never retain a model-supplied data attribute or unsafe data/blob URL.
        // Only http(s) and allowlisted raster base64 data URLs render directly;
        // local paths stay inert until the mounted conversation resolves them
        // via a scoped JSON POST (which verifies file headers on the backend).
        const { src = "", alt, title, width, height } = attributes;
        const attribs = { ...(alt !== undefined ? { alt } : {}), ...(title ? { title } : {}),
          ...(width ? { width } : {}), ...(height ? { height } : {}) };
        if (/^https?:\/\//i.test(src)) return { tagName: "img", attribs: {
          ...attribs, src, loading: "lazy", decoding: "async", referrerpolicy: "no-referrer",
        } };
        if (isSafeInlineImageDataUrl(src)) return { tagName: "img", attribs: {
          ...attribs, src: src.replace(/\s+/g, ""), loading: "lazy", decoding: "async",
        } };
        const path = workspaceImagePath(documentPath ? documentTarget(documentPath, src) : src);
        return path ? { tagName: "img", attribs: { ...attribs, "data-workspace-path": path } }
          : { tagName: "span", attribs: {}, text: alt || "" };
      },
      // Never navigate the Run tab to a local path. In documents, rebuild
      // inert file links from validated destinations only, ignoring supplied
      // data attributes. Raw links in transcripts stay plain text.
      a: (_tag, attributes) => {
        const { href, title } = attributes;
        const attribs = { ...(href ? { href } : {}), ...(title ? { title } : {}) };
        if (documentPath && href && !isNavigableHref(href)) {
          const ref = fileReference(documentTarget(documentPath, href), true);
          if (ref) return { tagName: "a", attribs: {
            role: "link", tabindex: "0", "data-file-path": ref.path,
            ...(ref.line ? { "data-file-line": String(ref.line) } : {}),
          } };
        }
        if (/^https?:\/\//i.test(attribs.href || "")) {
          return { tagName: "a", attribs: { ...attribs, target: "_blank", rel: "noopener noreferrer" } };
        }
        return /^(?:mailto:|tel:|#)/i.test(attribs.href || "")
          ? { tagName: "a", attribs }
          : { tagName: "span", attribs: {} };
      },
      // Preserve GFM task lists without allowing interactive HTML inputs.
      input: (_tag, attributes) => ({ tagName: "input", attribs: {
        type: "checkbox", disabled: "",
        ...(Object.hasOwn(attributes, "checked") ? { checked: "" } : {}),
      } }),
    },
  });
  return renderMathPlaceholders(clean);
}

// Math is replaced with a plain placeholder during Markdown parsing, then
// rendered from the decoded TeX after the untrusted HTML allowlist has run.
// This keeps KaTeX's MathML/SVG output out of the general HTML allowlist.
const mathHtmlCache = new Map<string, string>();
// Server renderers and CLI callers have a synchronous HTML contract. In a
// browser, wait for a real, sanitized math token before requesting KaTeX.
let katex: typeof Katex | undefined = typeof document === "undefined" ? (await import("katex")).default : undefined;
const mathWaiters = new Set<() => void>();
let loadingMath = false;
let mathAttempt = 0;
let mathRetry: ReturnType<typeof setTimeout> | undefined;

// All visible formulas share a download and one bounded automatic retry. An
// online event or a newly mounted formula can also recover an earlier failure.
function requestMathRenderer() {
  if (katex || loadingMath || !mathWaiters.size) return;
  clearTimeout(mathRetry);
  mathRetry = undefined;
  loadingMath = true;
  const url = retryModuleUrl("katex", mathAttempt++);
  const request = url ? import(/* @vite-ignore */ url) : import("katex");
  void request.then(module => {
    loadingMath = false;
    katex = module.default;
    for (const ready of mathWaiters) ready();
  }, error => {
    loadingMath = false;
    console.warn("Could not typeset math; showing TeX instead", error);
    if (mathWaiters.size && mathAttempt === 1) mathRetry = setTimeout(requestMathRenderer, 1500);
  });
}

export function whenMathReady(ready: () => void) {
  if (katex) { ready(); return; }
  mathWaiters.add(ready);
  window.addEventListener("online", requestMathRenderer);
  if (mathRetry === undefined) requestMathRenderer();
  return () => {
    mathWaiters.delete(ready);
    if (!mathWaiters.size) {
      clearTimeout(mathRetry);
      mathRetry = undefined;
      window.removeEventListener("online", requestMathRenderer);
    }
  };
}

function encodeMathSource(source: string): string {
  try {
    return encodeURIComponent(source);
  } catch {
    // A lone surrogate cannot be URI-encoded. Replacing it keeps rendering
    // deterministic instead of failing the whole Markdown block.
    return encodeURIComponent(source.replace(/[\uD800-\uDFFF]/g, "\uFFFD"));
  }
}

function escapeMathSource(source: string): string {
  return source
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function mathPlaceholder(source: string, displayMode: boolean, tag: "span" | "div"): string {
  const className = tag === "span" ? "pi-n-math" : "pi-n-math-block";
  return `<${tag} class="${className}">${displayMode ? "1" : "0"}${encodeMathSource(source)}</${tag}>`;
}

function renderMath(source: string, displayMode: boolean): string {
  const tex = source.trim();
  if (!tex) return "";
  if (!katex) return `<span class="math-pending">${escapeMathSource(tex)}</span>`;
  const key = `${displayMode ? "1" : "0"}${tex}`;
  const cached = mathHtmlCache.get(key);
  if (cached !== undefined) return cached;
  let html: string;
  try {
    html = katex.renderToString(tex, {
      displayMode,
      throwOnError: false,
      strict: "ignore",
      trust: false,
      maxSize: 50,
      maxExpand: 1000,
    });
  } catch {
    html = `<span class="math-error">${escapeMathSource(tex)}</span>`;
  }
  // Formula-heavy transcripts are long-lived; keep the hot set bounded.
  if (mathHtmlCache.size >= 256) mathHtmlCache.clear();
  mathHtmlCache.set(key, html);
  return html;
}

function renderMathPlaceholders(html: string): string {
  if (!html.includes("pi-n-math")) return html;
  const replace = (payload: string): string => {
    if (!/^[01]/.test(payload)) return "";
    try {
      return renderMath(decodeURIComponent(payload.slice(1)), payload[0] === "1");
    } catch {
      return "";
    }
  };
  return html
    .replace(/<span class="pi-n-math">([^<]*)<\/span>/g, (_match, payload: string) => replace(payload))
    .replace(/<div class="pi-n-math-block">([^<]*)<\/div>/g, (_match, payload: string) => replace(payload));
}

function findUnescapedDelimiter(src: string, from: number, delimiter: string): number {
  for (let index = from; index < src.length; index++) {
    if (src[index] === "\\") { index++; continue; }
    if (src.startsWith(delimiter, index)) return index;
  }
  return -1;
}

function tokenizeMathBlock(src: string): Tokens.Generic | undefined {
  const opening = /^ {0,3}\$\$/.exec(src);
  if (!opening) return;
  const start = opening[0].length;
  const close = findUnescapedDelimiter(src, start, "$$");
  if (close === -1) return;
  const end = close + 2;
  const lineEnd = src.indexOf("\n", end);
  const trailing = src.slice(end, lineEnd === -1 ? undefined : lineEnd);
  // A block delimiter owns the rest of its line. Mid-line $$...$$ stays
  // inline so surrounding prose keeps its paragraph.
  if (!/^[ \t]*$/.test(trailing)) return;
  const text = src.slice(start, close);
  if (!text.trim()) return;
  return {
    type: "mathBlock",
    raw: lineEnd === -1 ? src : src.slice(0, lineEnd + 1),
    text,
    displayMode: true,
  };
}

function startMathBlock(src: string): number | undefined {
  const lineStart = /(?:^|\n) {0,3}\$\$/g;
  const match = lineStart.exec(src);
  if (!match) return;
  return match.index + match[0].lastIndexOf("$$");
}

function tokenizeMathInline(src: string): Tokens.Generic | undefined {
  if (src[0] !== "$") return;
  if (src.startsWith("$$")) {
    const close = findUnescapedDelimiter(src, 2, "$$");
    if (close === -1) return;
    const text = src.slice(2, close);
    if (!text.trim()) return;
    return {
      type: "mathInline",
      raw: src.slice(0, close + 2),
      text,
      displayMode: true,
    };
  }
  // Single-dollar math follows the common Markdown convention: no leading or
  // trailing whitespace and no closing delimiter before a digit (currencies).
  if (src.length < 3 || /\s/.test(src[1])) return;
  for (let index = 1; index < src.length; index++) {
    const char = src[index];
    if (char === "\\") { index++; continue; }
    if (char === "\n" || char === "$" && (/\s/.test(src[index - 1]) || /\d/.test(src[index + 1] ?? ""))) return;
    if (char !== "$") continue;
    return {
      type: "mathInline",
      raw: src.slice(0, index + 1),
      text: src.slice(1, index),
      displayMode: false,
    };
  }
}

function startMathInline(src: string): number | undefined {
  for (let index = 0; index < src.length; index++) {
    if (src[index] === "\\") { index++; continue; }
    if (src[index] === "$") return index;
  }
}

const mathExtensions: TokenizerAndRendererExtension[] = [
  {
    name: "mathBlock",
    level: "block",
    start: startMathBlock,
    tokenizer: tokenizeMathBlock,
    renderer(token) { return mathPlaceholder(String(token.text), true, "div"); },
  },
  {
    name: "mathInline",
    level: "inline",
    start: startMathInline,
    tokenizer: tokenizeMathInline,
    renderer(token) { return mathPlaceholder(String(token.text), Boolean(token.displayMode), "span"); },
  },
];

marked.use({ extensions: mathExtensions });

// A model-authored workspace path is not a URL. Pi^n is served from its own
// origin with no Run state in the address, so a relative link would navigate the
// tab to the app shell and drop the current Run. Render those links as
// `text(path)` and keep anchors only for real web/mail targets and in-page refs.
const webLink = /^(?:https?:\/\/|mailto:|tel:)/i;

function isNavigableHref(href: string): boolean {
  return webLink.test(href) || href.startsWith("#");
}

function escapeLinkText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Marked percent-encodes link targets; show the path the model actually named.
function displayHref(href: string): string {
  try { return decodeURI(href); } catch { return href; }
}

// CJK prose reads with the full-width pair, Latin text with the ASCII pair, so
// the suffix never looks like a typo in either script.
const cjkText = /[\u2e80-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;

// In CJK prose punctuation can touch both the emphasis and the next word:
// **结论：**建议… or 请**「确认」**后…. Only change Marked's delimiter mask,
// never the source. It already hides escapes, code spans, tags and link URLs.
// Keep the same UTF-16 offsets, including for supplementary symbols.
function maskCjkStrongEnd(mask: string): string {
  if (!mask.includes("**")) return mask;
  return mask.replace(/((?!\*)[\p{P}\p{S}])(\*{2,3})([\p{L}\p{N}])/gu, (match, punctuation, stars, next, index) => {
    if (!cjkText.test(match) && !cjkText.test(mask[index - 1] ?? "")) return match;
    // Model a space after the closing run. For a single character between
    // delimiters (：**好**), keep it intact and mask the punctuation instead.
    return mask[index + match.length] === "*"
      ? "a".repeat(punctuation.length) + stars + next
      : punctuation + stars + " ".repeat(next.length);
  });
}

function pathSuffix(text: string, path: string): string {
  const [open, close] = cjkText.test(text) || cjkText.test(path) ? ["（", "）"] : ["(", ")"];
  return `${open}${escapeLinkText(path)}${close}`;
}

// A local Markdown link is displayed as label（path）, which agents also write
// literally. Collect both forms before rendering so punctuation stays with the
// caption and code samples never turn into previews.
const parenthesizedPath = /（([^\s()（）<>"`]+)）|\(([^\s()（）<>"`]+)\)/g;
const imageExtension = /\.(?:png|jpe?g|gif|webp|bmp|avif|ico|svg)$/i;

function localImagePreviews(tokens: Token[]): string {
  const previews = new Map<string, string>();
  const explicit = new Set<string>();
  function add(source: string, alt: string) {
    const path = workspaceImagePath(source);
    if (!path || !imageExtension.test(path)) return;
    // Pass the original target to the sanitizer, just like an explicit image.
    previews.set(path, `<img src="${escapeLinkText(source)}" alt="${escapeLinkText(alt)}">`);
  }
  // Marked still tokenizes links inside inline HTML <code> blocks. Track
  // its raw-block flag across formatting boundaries, not only text.escaped.
  let inRawBlock = false;
  function collect(inline: Token[] = [], insideLink = false): boolean {
    let hasImage = false;
    for (const token of inline) {
      if (token.type === "html" && "inRawBlock" in token) {
        inRawBlock = token.inRawBlock;
      } else if (token.type === "text" && !inRawBlock && !insideLink && !token.escaped) {
        for (const match of token.text.matchAll(parenthesizedPath)) {
          const path = match[1] ?? match[2];
          add(path, path);
        }
      } else if (token.type === "link") {
        const preview = !inRawBlock && !insideLink && !isNavigableHref(token.href);
        const linkedImage = collect(token.tokens, true);
        if (preview && !linkedImage) add(token.href, token.text);
        hasImage ||= linkedImage;
      } else if (token.type === "image") {
        hasImage = true;
        const path = workspaceImagePath(token.href);
        if (path) explicit.add(path);
      } else if (token.type === "strong" || token.type === "em" || token.type === "del") {
        if (collect(token.tokens, insideLink)) hasImage = true;
      }
    }
    return hasImage;
  }
  collect(tokens);
  for (const path of explicit) previews.delete(path);
  return [...previews.values()].join("");
}

function tokenizeEmStrong(this: InstanceType<typeof marked.Tokenizer<string, string>>, src: string, maskedSrc: string, prevChar?: string) {
  // Treat the CJK boundary as a word break for an opening **. Delegate
  // nesting and matching to Marked; leave identifiers and single * alone.
  const cjkBoundary = prevChar && src.startsWith("**") && cjkText.test(prevChar + src.slice(2, 3));
  return marked.Tokenizer.prototype.emStrong.call(this, src, maskedSrc, cjkBoundary ? "" : prevChar);
}

marked.use({
  hooks: { emStrongMask: maskCjkStrongEnd },
  tokenizer: { emStrong: tokenizeEmStrong },
  renderer: {
    paragraph({ tokens }) {
      const previews = localImagePreviews(tokens);
      return previews ? `<p>${this.parser.parseInline(tokens)}${previews}</p>\n` : false;
    },
    text(token) {
      // Tight list items use a block text token instead of a paragraph.
      if (!("tokens" in token) || !token.tokens) return false;
      return this.parser.parseInline(token.tokens) + localImagePreviews(token.tokens);
    },
    link(token) {
      if (isNavigableHref(token.href)) return false;
      const text = token.autolink ? escapeLinkText(token.text) : this.parser.parseInline(token.tokens);
      if (!token.href) return text;
      // Compare the visible label (including `path` and **path**), not HTML.
      // Keep distinct targets, including parent directories and line anchors.
      const path = displayHref(token.href);
      const label = this.parser.parseInline(token.tokens, this.parser.textRenderer);
      return label === path || label === token.href ? text : text + pathSuffix(token.text, path);
    },
  },
});

// Marked's GFM autolink consumes every non-space character. In Chinese prose
// that turns the sentence punctuation and following words into the URL. Stop at
// Unicode punctuation/symbols, and at CJK text unless it continues a raw path
// or query segment (for example /wiki/中文 or ?q=中文).
const unicodeLinkBoundary = /[\p{P}\p{S}\p{Z}]/u;
const unicodeSegmentDelimiter = /[/=?&#.]/;

function trimBareAutolink(token: Tokens.Link): Tokens.Link {
  if (!token.autolink) return token;
  const raw = token.raw;
  let end = raw.length;
  let inUnicodeSegment = false;
  for (let index = 0; index < raw.length;) {
    const codePoint = raw.codePointAt(index)!;
    if (codePoint < 0x80) { index++; continue; }
    const char = String.fromCodePoint(codePoint);
    if (unicodeLinkBoundary.test(char)) { end = index; break; }
    if (!inUnicodeSegment && unicodeSegmentDelimiter.test(raw[index - 1] ?? "")) inUnicodeSegment = true;
    if (!inUnicodeSegment) { end = index; break; }
    index += char.length;
  }
  if (end === raw.length) return token;
  const text = raw.slice(0, end);
  if (!/^(?:https?:\/\/|ftp:\/\/|www\.)/i.test(text)) return token;
  const prefix = token.href.endsWith(raw) ? token.href.slice(0, -raw.length) : "";
  return { ...token, raw: text, text, href: prefix + text, tokens: [{ type: "text", raw: text, text }] };
}

// Keep GFM autolinks intact for Latin prose, but give Chinese sentences a real
// boundary. The cache and a full marked parse share this tokenizer so streaming
// output remains byte-for-byte identical to a one-shot render.
function tokenizeBareLink(this: InstanceType<typeof marked.Tokenizer<string, string>>, src: string): Tokens.Link | undefined {
  const match = this.rules.inline.url.exec(src);
  if (!match) return;
  let text = match[0];
  let href: string;
  if (match[2] === "@") {
    href = "mailto:" + text;
  } else {
    // Reproduce marked's trailing-ASCII-punctuation backpedal.
    let previous: string;
    do {
      previous = match[0];
      match[0] = this.rules.inline._backpedal.exec(match[0])?.[0] ?? "";
    } while (previous !== match[0]);
    text = match[0];
    const prefix = match[1] === "www." ? "http://" : "";
    const bounded = trimBareAutolink({ type: "link", raw: text, text, href: prefix + text, autolink: true,
      tokens: [{ type: "text", raw: text, text }] });
    text = bounded.text;
    href = bounded.href;
  }
  if (!text) return;
  return { type: "link", raw: text, text, href, autolink: true, tokens: [{ type: "text", raw: text, text }] };
}

marked.use({ tokenizer: { url: tokenizeBareLink } });

// Preview only the active inline tail. Never invent a link/image destination: until
// its closing parenthesis arrives the label is enough. The preview still goes
// through the same Markdown parser and HTML allowlist as the final source.
function previewInlineTail(line: string): string {
  if (!/[*_`\[$]/.test(line) || /^(?: {4}|\t)/.test(line)) return line;
  if (/^ {0,3}(?:\*|``)$/.test(line)) return "";
  const emphasis: { marker: string; start: number }[] = [];
  let code = -1;
  let label = -1;
  let destination = -1;
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (code >= 0) {
      if (char === "`") code = -1;
      continue;
    }
    if (char === "\\") { i++; continue; }
    if (depth) {
      if (char === "(") depth++;
      if (char === ")") {
        depth--;
        if (!depth) label = -1;
      }
      continue;
    }
    if (char === "$") {
      const pair = line[i + 1] === "$";
      const delimiter = pair ? "$$" : "$";
      const close = findUnescapedDelimiter(line, i + delimiter.length, delimiter);
      if (close >= 0) { i = close + delimiter.length - 1; continue; }
      // Reserve a math run and start loading KaTeX, without typesetting a new
      // error for every partial command. Do not swallow prices or shell vars.
      const body = line.slice(i + delimiter.length);
      if (pair || /^(?:\\[a-zA-Z]|[a-zA-Z]\s*(?:$|[+\-*=<>^_\\]))/.test(body)) {
        line = line.slice(0, i) + delimiter + "⋯" + delimiter;
        break;
      }
      continue;
    }
    // A comparison such as `x < 5` must not turn off the bold preview.
    if (char === "<" && /[a-z!?/]/i.test(line[i + 1] ?? "")) return line;
    if (char === "`") {
      if (line[i + 1] === "`") return line;
      code = i;
    } else if (char === "[") {
      label = i;
    } else if (char === "]" && label >= 0) {
      if (line[i + 1] === "(") {
        destination = i;
        depth = 1;
        i++;
      } else label = -1;
    } else if (char === "*" || char === "_") {
      const start = i;
      while (line[i + 1] === char) i++;
      const marker = line.slice(start, i + 1);
      if (marker.length > 3) return line;
      const open = emphasis.at(-1);
      const afterWord = /[\p{L}\p{N}]/u.test(line[start - 1] ?? "");
      // Don't invent nested emphasis inside a filename or a product like x*y.
      if (marker.length === 1 && afterWord && /[\p{L}\p{N}]/u.test(line[i + 1] ?? "")) continue;
      if (marker === open?.marker) {
        emphasis.pop();
      } else if (marker.length === 3 && emphasis.length === 2 && marker === emphasis[1].marker + emphasis[0].marker) {
        emphasis.length = 0;
      } else if (char === "_" && !open?.marker.startsWith("_") && afterWord) {
        continue; // An identifier, not a new emphasis run.
      } else if (i === line.length - 1) {
        // An ambiguous intraword star or a split triple run may actually
        // close valid emphasis. Keep it unless Marked left the outer opener
        // behind (e.g. **label* parses as a literal star and an italic run).
        if (line.indexOf(char) < start) {
          const tail = marked.Lexer.lexInline(line).at(-1);
          const outer = emphasis.find(run => run.marker.length >= 2);
          if (tail && (tail.type === "em" || tail.type === "strong") &&
              (!outer || line.length - tail.raw.length <= outer.start)) return line;
        }
        // A half opener must not flash as a literal star (or a list bullet),
        // even after an earlier bold run. A half closer is completed below.
        line = line.slice(0, start);
        break;
      } else if (!/\s/.test(line[i + 1])) {
        // Leave more complex nesting to Marked rather than guessing its tree.
        if (emphasis.length >= 2) return line;
        emphasis.push({ marker, start });
      }
    }
  }
  if (depth) {
    // An empty href renders just the label, without autolinking a URL in it.
    const start = line[label - 1] === "!" ? label - 1 : label;
    line = line.slice(0, start) + line.slice(label, destination + 1) + "()";
  }
  if (code >= 0) line = code === line.length - 1 ? line.slice(0, code) : line + "`";
  // Preserve the outer weight while a nested italic span is still arriving.
  // Single markers alone are too ambiguous to invent emphasis for.
  const bold = emphasis.findIndex(({ marker }) => marker.length >= 2);
  if (bold >= 0) {
    line = line.trimEnd();
    for (let i = emphasis.length - 1; i >= bold; i--) {
      const { marker, start } = emphasis[i];
      line = line.length === start + marker.length ? line.slice(0, start).trimEnd() : line + marker;
    }
  }
  return line;
}

// A partial GFM divider otherwise displays as a second line of pipes and
// dashes until the last column arrives. Only infer missing rules for a simple
// pipe-bounded header, never for a row inside an existing table.
function previewTableDivider(lines: string[]): string | undefined {
  const divider = lines.at(-1)!;
  if (!/^ {0,3}\|[-:| \t]*$/.test(divider)) return;
  const header = lines.at(-2)?.trimEnd();
  if (!header || !/^ {0,3}\|/.test(header) || !header.endsWith("|") || header.includes("\\|") ||
      /^ {0,3}\|/.test(lines.at(-3) ?? "")) return;
  const columns = header.split("|").length - 2;
  if (columns < 2 || columns > 128) return;
  const rules = divider.trim().slice(1).split("|").map(cell => cell.trim());
  if (!rules.at(-1)) rules.pop();
  if (rules.at(-1) === ":") rules[rules.length - 1] = ":---";
  else if (rules.length === columns) return; // Already complete; keep the source intact.
  if (rules.length > columns || !rules.every(rule => /^:?-+:?$/.test(rule))) return;
  return "|" + rules.map(rule => rule + "|").join("") + "---|".repeat(columns - rules.length);
}

export function repairStreamingMarkdown(text: string): string {
  const normalized = text.replace(/\r\n|\r/g, "\n");
  const lines = normalized.split("\n");
  let close: RegExp | undefined;
  let fenceChar = "";
  let fenceLen = 0;
  let fenceIndent = "";
  let paragraphStart = 0;
  let priorStrong = -1;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!close) {
      // One trailing newline may be a soft wrap. A blank line, new list item,
      // heading or table row must not inherit a previous block's emphasis.
      if ((!line.trim() && index < lines.length - 1) || /^ {0,3}(?:\||#{1,6}(?:\s|$))/.test(line)) paragraphStart = index + 1;
      else if (/^ {0,3}(?:[-+*]|\d{1,9}[.)])\s/.test(line)) paragraphStart = index;
      if (index < lines.length - 1 && (line.includes("**") || line.includes("__"))) priorStrong = index;
      const math = /^ {0,3}\$\$/.exec(line);
      if (math && findUnescapedDelimiter(line, math[0].length, "$$") === -1) {
        // A complete display can span blank lines. Only stop hiding an
        // unfinished formula at a paragraph break if no closer exists.
        let end = index + 1;
        let paragraphBreak = false;
        while (end < lines.length && findUnescapedDelimiter(lines[end], 0, "$$") === -1) {
          if (!lines[end].trim() && end < lines.length - 1) paragraphBreak = true;
          end++;
        }
        if (end < lines.length) {
          if (end === lines.length - 1) return normalized;
          index = end;
          paragraphStart = end + 1;
          continue;
        }
        if (!paragraphBreak) {
          lines[index] = math[0] + "⋯$$";
          return lines.slice(0, index + 1).join("\n");
        }
      }
      const open = /^([ \t]*)(`{3,}|~{3,})(.*)$/.exec(line);
      if (open) {
        const marker = open[2];
        // Backtick fence info strings may not contain backticks (CommonMark §4.5).
        if (marker[0] === "`" && open[3].includes("`")) continue;
        fenceChar = marker[0];
        fenceLen = marker.length;
        fenceIndent = open[1];
        // CommonMark §4.5: a 4-space nested fence cannot close a top-level one.
        const indent = !/\t/.test(fenceIndent) && fenceIndent.length <= 3 ? " {0,3}" : "[ \\t]*";
        close = new RegExp(`^${indent}\\${fenceChar}{${fenceLen},}[ \\t]*$`);
      }
    } else if (close.test(line)) {
      close = undefined;
      paragraphStart = index + 1;
    }
  }
  if (close) {
    const chars = fenceChar.repeat(fenceLen);
    // Strip a partial closing fence at EOF (`\n` or `\n  ``) so the streaming
    // preview does not add a transient line and collapse when the fence closes.
    const partialIndent = !/\t/.test(fenceIndent) && fenceIndent.length <= 3 ? " {0,3}" : "[ \\t]*";
    const partialClose = new RegExp(`\\n${partialIndent}\\${fenceChar}{1,${fenceLen - 1}}[ \\t]*$`);
    const trimmed = normalized.replace(partialClose, "\n");
    const closingLine = `${fenceIndent}${chars}\n`;
    return trimmed.endsWith("\n") ? `${trimmed}${closingLine}` : `${trimmed}\n${closingLine}`;
  }
  // A trailing `-`/`=` line without a terminating newline promotes the entire
  // preceding paragraph into a transient setext heading until the next token
  // arrives (e.g. `summary:\n- ` starting a list). Hold it back until confirmed.
  // An unanchored match over the preceding line retries at every character
  // of long single-line output. Both lines are already available above.
  if (lines.length > 1 && /^ {0,3}(?:-+|=+)[ \t]*$/.test(lines[lines.length - 1]) &&
      /\S/.test(lines[lines.length - 2])) {
    return normalized.slice(0, -lines[lines.length - 1].length - 1);
  }
  const last = lines[lines.length - 1];
  const preview = previewTableDivider(lines) ?? previewInlineTail(last);
  if (priorStrong >= paragraphStart || (preview !== last && paragraphStart < lines.length - 1 && /[*_`]/.test(last))) {
    // Keep the original bold run open across soft wraps. A real closing
    // delimiter on the next line must not be mistaken for another opener.
    const paragraph = lines.slice(paragraphStart).join("\n");
    const wrapped = previewInlineTail(paragraph);
    if (wrapped === paragraph) return normalized;
    // Only use a paragraph-wide preview if it leaves earlier text intact;
    // a pending link or math delimiter must not swallow intervening lines.
    const prefix = paragraph.slice(0, paragraph.length - last.length).trimEnd();
    if (priorStrong >= paragraphStart && wrapped.startsWith(prefix)) {
      return normalized.slice(0, normalized.length - paragraph.length) + wrapped;
    }
  }
  return preview === last ? normalized : normalized.slice(0, normalized.length - last.length) + preview;
}

// Suggested deletions can include the separator: "tasks~~, extra~~" or
// "with ~~extra and ~~feedback". Keep the source intact for display and copy.
function tokenizeAssistantDel(this: InstanceType<typeof marked.Tokenizer<string, string>>, src: string, maskedSrc: string, prevChar?: string) {
  const del = marked.Tokenizer.prototype.del;
  const token = del.call(this, src, maskedSrc, /^~~[,，]/.test(src) ? "" : prevChar);
  if (token || !src.startsWith("~~")) return token;

  // Only relax a trailing space for an otherwise unmatched pair. Use Marked's
  // mask so code and escapes stay opaque, and don't steal a later valid opener.
  const mask = maskedSrc.slice(-src.length);
  const pair = /^~~[^~\n]*[^\s~] ~~(?=[\p{L}\p{N}])/u.exec(mask);
  if (!pair || mask.includes("~~", pair[0].length)) return;
  const space = pair[0].length - 3;
  return del.call(this, src, mask.slice(0, space) + "a" + mask.slice(space + 1), prevChar);
}

function markdownOptions(literalHtml: boolean, fileLinks = false) {
  const options = { ...marked.defaults, gfm: true, breaks: true };
  if (!literalHtml) return options;
  // Keep assistant parsing local: marked.use binds methods to a shared
  // tokenizer whose lexer rules may not have been initialized yet.
  const tokenizer = new marked.Tokenizer(options);
  tokenizer.emStrong = tokenizeEmStrong;
  tokenizer.del = tokenizeAssistantDel;
  tokenizer.url = tokenizeBareLink;
  tokenizer.html = tokenizer.tag = () => undefined;
  options.tokenizer = tokenizer;
  // Consume tags as one escaped token. Otherwise a URL inside an attribute
  // can become a clickable GFM link extending past the closing quote.
  const extensions = options.extensions!;
  options.extensions = { ...extensions, inline: [src => {
    if (src[0] !== "<") return;
    // An unfinished attribute must not briefly turn into a link or request
    // a Markdown image before the closing quote and angle bracket arrive.
    const raw = tokenizer.rules.inline.tag.exec(src)?.[0] ??
      (/^<[a-z][\w-]*[ \t][^<>\n]*$/i.test(src) && src.includes("=") ? src : undefined);
    if (raw) return { type: "escape", raw, text: raw };
  }, ...(extensions.inline ?? [])] };
  // Only assistant Markdown with literal HTML can emit this marker. Never
  // give a workspace reference an href, even before the DOM is mounted.
  if (fileLinks) {
    options.extensions.renderers = {
      ...extensions.renderers,
      link(token) {
        if (token.type !== "link" || !token.tokens || isNavigableHref(token.href) || !fileReference(token.href, true)) return false;
        const label = this.parser.parseInline(token.tokens);
        if (label.includes("<img")) return false;
        return `<span data-file-ref="${escapeLinkText(token.href)}">${label}</span>`;
      },
    };
  }
  return options;
}

// Filter goal and feedback signals only for presentation/copy, never in
// the stored transcript or a literal example inside a code block.
const completionMarkers = ["<promise>task_complete</promise>", "<ACCEPT>", "<FEEDBACK>"];
const maxMarkerLineLength = Math.max(...completionMarkers.map(marker => marker.length)) + 3;

export function visibleAssistantText(text: string, streaming = false): string {
  const end = text.trimEnd();
  const suffix = end.slice(-maxMarkerLineLength - 1);
  const line = suffix.slice(Math.max(suffix.lastIndexOf("\n"), suffix.lastIndexOf("\r")) + 1);
  if (!line || line.length > maxMarkerLineLength) return text;
  const candidate = line.replace(/^ {0,3}/, "");
  const allowPartial = streaming && end === text;
  if (!completionMarkers.some(marker => allowPartial ? marker.startsWith(candidate) : marker === candidate)) return text;
  // Use the same block grammar as the assistant, including fences inside
  // list items and fences following literal HTML. No inline parsing needed.
  const lexer = new marked.Lexer(markdownOptions(true));
  lexer.blockTokens(end.replace(/\r\n?/g, "\n"), lexer.tokens);
  let tail: Token | undefined = lexer.tokens.at(-1);
  while (tail?.type === "list") tail = tail.items.at(-1)?.tokens.at(-1);
  if (tail?.type === "code") return text;
  return end.slice(0, -line.length).trimEnd();
}

type InlineEntry = { context: string; tokens: Token[]; state: InstanceType<typeof marked.Lexer>["state"] };
type BlockEntry = { token: Token; html: string; sanitized?: string };

function tokenContainsRawHtml(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(tokenContainsRawHtml);
  const record = value as Record<string, unknown>;
  if (record.type === "html") return true;
  if (typeof record.raw === "string" && !record.raw.includes("<")) return false;
  for (const key of ["tokens", "items", "header", "rows"]) {
    if (record[key] !== undefined && tokenContainsRawHtml(record[key])) return true;
  }
  return false;
}

/** Re-lex block structure so appended tables, setext headings and reference definitions
 * remain authoritative. Cache unchanged inline work and block HTML, not a guessed "stable"
 * source prefix. The result stays byte-for-byte equivalent to a full marked parse.
 */
export class StreamingMarkdownCache {
  constructor(private readonly literalHtml = false, private readonly fileLinks = false) {}
  private inline = new Map<string, InlineEntry[]>();
  private blocks = new Map<string, BlockEntry>();
  private links = "";
  private tail: ReturnType<typeof rememberLiveTail>;
  private previous = "";
  readonly stats = { inlineCharacters: 0, parsedBlocks: 0, tailUpdates: 0 };

  renderBlocks(content: string, streaming: boolean): { html: string; blocks: string[] | null } {
    const source = streaming ? repairStreamingMarkdown(content) : content.replace(/\r\n|\r/g, "\n");
    const tail = streaming && this.tail && content.startsWith(this.previous) ? this.tail : undefined;
    this.previous = streaming ? content : "";
    this.tail = undefined;
    const options = markdownOptions(this.literalHtml, this.fileLinks);
    const clean = this.fileLinks && this.literalHtml ? (html: string) => sanitizeHtml(html, { fileLinks: true }) : sanitizeHtml;
    if (tail) {
      const next = renderLiveTail(tail, source, clean, options);
      if (next) {
        this.tail = next.tail;
        this.stats.tailUpdates++;
        return { html: next.blocks.join(""), blocks: next.blocks };
      }
    }
    const lexer = new marked.Lexer(options);
    lexer.blockTokens(source, lexer.tokens);
    const links = JSON.stringify(lexer.tokens.links);
    if (links !== this.links) { this.inline.clear(); this.blocks.clear(); this.links = links; }
    const nextInline = new Map<string, InlineEntry[]>();
    for (const entry of lexer.inlineQueue) {
      // Loose task lists prefill a checkbox before inline lexing. Cache only
      // the appended tokens, or the next render would duplicate that prefix.
      const prefixLength = entry.tokens.length;
      const context = JSON.stringify([lexer.state, entry.tokens]);
      const cached = this.inline.get(entry.src)?.find(value => value.context === context);
      if (cached) {
        entry.tokens.push(...cached.tokens);
        Object.assign(lexer.state, cached.state);
      } else {
        lexer.inlineTokens(entry.src, entry.tokens);
        this.stats.inlineCharacters += entry.src.length;
      }
      const saved = { context, tokens: prefixLength ? entry.tokens.slice(prefixLength) : entry.tokens, state: { ...lexer.state } };
      const entries = nextInline.get(entry.src);
      if (entries) entries.push(saved); else nextInline.set(entry.src, [saved]);
    }
    this.inline = nextInline;
    const hasRawHtml = tokenContainsRawHtml(lexer.tokens);
    const parser = new marked.Parser(options);
    const nextBlocks = new Map<string, BlockEntry>();
    const rawHtmlParts: string[] = [];
    const sanitizedParts: string[] = [];
    for (let index = 0; index < lexer.tokens.length; index++) {
      const token = lexer.tokens[index];
      if (token.type === "space") continue;
      // Marked joins adjacent text tokens into one paragraph; keep that exact rule.
      if (token.type === "text") {
        const group = [token];
        while (lexer.tokens[index + 1]?.type === "text") group.push(lexer.tokens[++index]);
        const rendered = parser.parse(group);
        this.stats.parsedBlocks++;
        if (hasRawHtml) rawHtmlParts.push(rendered);
        else sanitizedParts.push(clean(rendered));
        continue;
      }
      const key = `${token.type}\0${token.raw}`;
      const cached = this.blocks.get(key);
      const same = cached && shareJson(cached.token, token) === cached.token;
      const rendered = same ? cached.html : parser.parse([token]);
      if (!same) this.stats.parsedBlocks++;
      let sanitized = same ? cached.sanitized : undefined;
      if (!hasRawHtml && sanitized === undefined) {
        sanitized = clean(rendered);
      }
      nextBlocks.set(key, { token: same ? cached.token : token, html: rendered, sanitized });
      if (hasRawHtml) rawHtmlParts.push(rendered);
      else sanitizedParts.push(sanitized!);
    }
    this.blocks = nextBlocks;
    // When raw HTML tokens exist, dangerous tags can span blocks so sanitize joined HTML.
    if (hasRawHtml) {
      return { html: sanitizeHtml(rawHtmlParts.join("")), blocks: null };
    }
    if (streaming && !Object.keys(lexer.tokens.links).length) {
      this.tail = rememberLiveTail(source, lexer.tokens.at(-1), sanitizedParts);
    }
    return { html: sanitizedParts.join(""), blocks: sanitizedParts };
  }

  render(content: string, streaming: boolean): string {
    return this.renderBlocks(content, streaming).html;
  }
}

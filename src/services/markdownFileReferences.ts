export interface FileReference {
  path: string;
  line?: number;
}

export const markdownExtension = /\.(?:md|markdown|mdx)$/i;

export function isMarkdownDocument(path: string): boolean {
  return markdownExtension.test(path) || /(?:^|[/\\])(?:readme|changelog)$/i.test(path);
}

// Be conservative in prose: a dotted identifier, domain or version is not a
// file. Explicit Markdown destinations can name less common file types.
const sourceExtension = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|rs|go|pyi?|rb|php|java|kts?|swift|[ch](?:pp|xx)?|cc|cs|mm?|dart|scala|lua|r|sql|sh|bash|zsh|fish|ps1|bat|css|scss|sass|less|html?|xml|txt|rst|json[c5l]?|ya?ml|toml|ini|cfg|conf|lock|csv|tsv|graphql|proto|gradle|diff|patch|log)$/i;
const specialName = /^(?:Dockerfile|Makefile|Gemfile|Rakefile|LICENSE|README|CHANGELOG|\.gitignore|\.gitattributes|\.editorconfig|\.env(?:\.[\w.-]+)?)$/;
const location = /(?:#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:(\d+)(?::\d+)?(?:-\d+)?|[(（](?:line\s+|第\s*)(\d+)(?:\s*行)?[)）])/;
const trailingLocation = new RegExp(`${location.source}$`, "i");
const followingLocation = new RegExp(`^[ \\t]*${location.source}(?!\\w)`, "i");

export function fileLocation(text: string, following = false) {
  const match = (following ? followingLocation : trailingLocation).exec(text);
  if (!match) return;
  const line = Number(match[1] || match[2] || match[3]);
  if (Number.isSafeInteger(line) && line > 0) return { line, index: match.index, text: match[0] };
}

export function fileReference(source: string, explicit = false): FileReference | undefined {
  if (!source || source.length > 4096) return;
  let value = source;
  if (explicit) {
    try { value = decodeURIComponent(value); } catch { return; }
    if (/^file:\/\/(?:localhost)?\//i.test(value)) {
      value = value.replace(/^file:\/\/(?:localhost)?/i, "").replace(/^\/([a-z]:\/)/i, "$1");
    }
  }
  const suffix = fileLocation(value);
  const target = value.slice(0, suffix?.index).trimEnd();
  if (target.startsWith("\\")) return;
  // Only drive spellings imply Windows. Other backslashes are literal on
  // POSIX; validate both interpretations but pass the input to the host.
  const path = (/^[a-z]:[/\\]/i.test(target) ? target.replaceAll("\\", "/") : target).replace(/^\.\//, "");
  const relative = path.replace(/^(?:[a-z]:|~)?\//i, "");
  const parts = relative.split(/[\\/]/);
  // Ignore a single Windows current-directory prefix for validation only.
  if (target.startsWith(".\\")) parts.shift();
  if (!relative || /[\x00-\x1f\x7f:?#<>"|*`]/.test(relative) ||
      parts.some(part => !part || /^(?:\.{1,2}|\.git|\.pi-n.*)$/i.test(part))) return;
  const name = parts.at(-1)!;
  if (explicit) {
    if (/\.(?:png|jpe?g|gif|webp|bmp|avif|ico|svg)$/i.test(name)) return;
    if (!/\.[\w-]+$/.test(name) && !specialName.test(name)) return;
  } else {
    if (!sourceExtension.test(name) && !markdownExtension.test(name) && !specialName.test(name)) return;
    if (path === "console.log" || /^(?:node|vue|next|nuxt|express|react|three|d3)\.js$/i.test(path)) return;
    // Permit spaces inside a path in a code span, but not a command followed
    // by a filename (e.g. `npm test src/app.ts` or `cat README.md`).
    if ((path === relative && parts[0].includes(" ")) || !/^[\p{L}\p{N}_.@/\\+ -]+$/u.test(relative)) return;
  }
  return suffix ? { path, line: suffix.line } : { path };
}

// Consume a whole candidate once. In particular, never restart halfway
// through a rejected URL or traversal and turn its last segment into a link.
// Allow Unicode after a separator. Stop before Han prose following an
// extension, otherwise consume the rest even for a path without an extension.
const prosePath = /[a-z0-9_.@+:#~-]*[\\/][\p{L}\p{N}_./@+\\:#-]*?(?:\.[a-z0-9:#-]+(?=\p{Script=Han})|(?=$|[^\p{L}\p{N}_./@+\\:#-]))/u;
const proseCandidate = new RegExp(
  String.raw`(?:^|[\s(（【「，。：；、\p{Script=Han}])((?:${prosePath.source}|[a-z0-9_./@+\\:#-]+)` +
  String.raw`(?:[ \t]*[(（](?:line\s+|第\s*)\d+(?:\s*行)?[)）])?)(?=$|[\s)）】」，。：；、,;!?\p{Script=Han}]|\.(?:\s|$))`,
  "giu",
);

export function* proseFileReferences(text: string) {
  if (!/\.|Dockerfile|Makefile|Gemfile|Rakefile|LICENSE|README|CHANGELOG/.test(text)) return;
  for (const match of text.matchAll(proseCandidate)) {
    if (!match[1].includes(".") && !specialName.test(match[1])) continue;
    const value = match[1].replace(/[.:]$/, "");
    const reference = fileReference(value);
    if (reference) yield { reference, value, index: match.index + match[0].length - match[1].length };
  }
}

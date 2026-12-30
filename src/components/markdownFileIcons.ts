// Material Icon Theme (MIT): see public/link-icons.LICENSE.txt.
// Only bundle the icons used by file references, not the entire theme.
function loadIcons() {
  return import.meta.glob<string>([
    "./{file,typescript,javascript,react_ts,react,vue,svelte,astro,html,css,sass,less}.svg",
    "./{rust,go,python,jupyter,ruby,php,java,kotlin,swift,c,h,cpp,hpp,csharp}.svg",
    "./{objective-c,objective-cpp,dart,scala,lua,r,console,powershell,json,yaml,toml_light}.svg",
    "./{xml,database,graphql,proto,table,markdown,mdx,document,pdf,log,diff,settings,gradle,lock,svg}.svg",
    "./{nodejs,npm,tsconfig,git,tune,docker,makefile,license}.svg",
  ], {
    base: "/node_modules/material-icon-theme/icons",
    eager: true, import: "default", query: "?raw", exhaustive: true,
  });
}

const byName = new Map(Object.entries({
  rakefile: "ruby", gemfile: "ruby", readme: "markdown", ".editorconfig": "settings",
  "package.json": "nodejs", "package-lock.json": "npm", "tsconfig.json": "tsconfig",
  ".gitignore": "git", ".gitattributes": "git", ".env": "tune", dockerfile: "docker",
  makefile: "makefile", license: "license", changelog: "markdown",
}));

const byExtension = new Map(Object.entries({
  ts: "typescript", mts: "typescript", cts: "typescript", js: "javascript", mjs: "javascript", cjs: "javascript",
  tsx: "react_ts", jsx: "react", vue: "vue", svelte: "svelte", astro: "astro", html: "html", htm: "html",
  css: "css", scss: "sass", sass: "sass", less: "less", rs: "rust", go: "go", py: "python", pyi: "python",
  ipynb: "jupyter", rb: "ruby", php: "php", java: "java", kt: "kotlin", kts: "kotlin", swift: "swift",
  c: "c", h: "h", cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "hpp", hxx: "hpp", cs: "csharp",
  m: "objective-c", mm: "objective-cpp", dart: "dart", scala: "scala", lua: "lua", r: "r",
  sh: "console", bash: "console", zsh: "console", fish: "console", bat: "console", ps1: "powershell",
  json: "json", jsonc: "json", json5: "json", jsonl: "json", yaml: "yaml", yml: "yaml", toml: "toml_light",
  xml: "xml", sql: "database", graphql: "graphql", proto: "proto", csv: "table", tsv: "table",
  md: "markdown", markdown: "markdown", mdx: "mdx", txt: "document", rst: "document", pdf: "pdf", log: "log", diff: "diff",
  patch: "diff", ini: "settings", cfg: "settings", conf: "settings", gradle: "gradle", lock: "lock",
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", ico: "image",
  bmp: "image", avif: "image", tif: "image", tiff: "image", heic: "image", heif: "image", svg: "svg",
}));

// A picture-frame glyph reads more clearly than the theme's document-style image icon.
const CUSTOM_ICONS: Record<string, string> = {
  image: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect x="1.5" y="2.5" width="13" height="11" rx="2" fill="#ab47bc"/><circle cx="5.1" cy="6.1" r="1.35" fill="#fff"/><path fill="#fff" d="M3.2 12 6.4 8.5l1.9 1.9 2.3-2.6 2.2 4.2z"/></svg>',
};

let sources: Record<string, string> | undefined;
const templates = new Map<string, HTMLElement>();
const markup = new Map<string, string>();

function iconKey(name: string): string {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  return lower.startsWith(".env.") ? "tune" :
    byName.get(lower) ?? (dot < 0 ? undefined : byExtension.get(lower.slice(dot + 1))) ?? "file";
}

export function isImageFileName(name: string): boolean {
  const key = iconKey(name);
  return key === "image" || key === "svg";
}

// Only formats the backend can sniff and the webview can decode get an inline
// thumbnail; other image formats (for example HEIC/TIFF on macOS) keep their
// picture icon and normal binary-file message instead of an error preview.
const PREVIEWABLE_IMAGE_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "ico", "svg",
]);
export function isPreviewableImageFileName(name: string): boolean {
  if (!isImageFileName(name)) return false;
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot >= 0 && PREVIEWABLE_IMAGE_EXTENSIONS.has(lower.slice(dot + 1));
}

// Only bundled SVG markup, never the Markdown or destination. Drop gradient
// definitions so copies don't introduce duplicate IDs into the document.
export function fileTypeIconHtml(name: string): string {
  const key = iconKey(name);
  let html = markup.get(key);
  if (html === undefined) {
    sources ??= loadIcons();
    const holder = document.createElement("span");
    holder.innerHTML = CUSTOM_ICONS[key] ?? sources[`./${key}.svg`] ?? sources["./file.svg"];
    holder.querySelector("defs")?.remove();
    html = holder.innerHTML;
    markup.set(key, html);
  }
  return html;
}

// Paint paths directly: WebKit can drop SVG image masks during unrelated repaints.
export function fileLinkIcon(name: string): Node {
  const key = iconKey(name);
  let icon = templates.get(key);
  if (!icon) {
    icon = document.createElement("span");
    icon.className = "markdown-file-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = fileTypeIconHtml(name);
    templates.set(key, icon);
  }
  return icon.cloneNode(true);
}

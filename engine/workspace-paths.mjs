import { realpathSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  actualPath,
  foldPath,
  hostPath,
  isCaseInsensitive,
  macosPathVariants,
  mapPhysicalPath,
  cygpathEnv,
  createMsysHostResolver,
  msysPath,
  pathStartsWith,
  pathWithin,
  projectRootSpellings,
  relativePreservingCase,
  resolveSourceCaseInsensitive,
  toHostInput,
} from './path-identity.mjs';

// Explicit tool adaptation, not an operating-system mount namespace.

// Backend-described deny set for private executions. Diagnostic only: it never
// grants access, and the platform profile/mount layout stays the boundary.
function parseDeniedPaths(raw, caseInsensitive) {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    const list = value => Array.isArray(value)
      ? value.filter(entry => typeof entry === 'string' && entry.length > 0)
          .flatMap(path => macosPathVariants(path, caseInsensitive)) : [];
    const read = list(parsed?.read);
    const write = list(parsed?.write);
    const allowed = list(parsed?.allowed);
    const readAllowed = list(parsed?.readAllowed);
    return read.length || write.length ? { read, write, allowed, readAllowed } : undefined;
  } catch {
    return undefined;
  }
}


const ansiQuotedPattern = /\$'((?:[^'\\]|\\[\s\S])*)'/y;
function ansiQuotedPart(text, start) {
  ansiQuotedPattern.lastIndex = start;
  return ansiQuotedPattern.exec(text);
}

// Legacy substitutions end at the first unescaped backtick. The inner
// command interprets its own quotes after the closing backtick is found.
function backtickEnd(text, start) {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '`') return i;
  }
  return -1;
}

const shellWordBreak = /[ \t\r\n;&|()<>]/;

function shellWords(text, opaqueRanges) {
  const words = [];
  let nextRange = 0;
  for (let i = 0; i < text.length;) {
    const range = opaqueRanges[nextRange];
    if (range?.start <= i) {
      i = Math.max(i, range.end);
      nextRange++;
      continue;
    }
    if (shellWordBreak.test(text[i])) { i++; continue; }
    const start = i;
    let value = '', quote = null, literal = true, windowsPath = false, unquotedWindowsSeparator = false;
    let quoteStart = 0, protectedRanges;
    const protect = (from, to) => {
      if (from < to) (protectedRanges ??= []).push([from, to]);
    };
    for (; i < text.length; i++) {
      // A nested command substitution can contain comments inside an outer
      // double-quoted word. Leave the whole word to the contextual scanner.
      if (opaqueRanges[nextRange]?.start === i) {
        literal = false;
        i = opaqueRanges[nextRange++].end - 1;
        continue;
      }
      const c = text[i];
      if (!quote && shellWordBreak.test(c)) break;
      if (!quote && text.startsWith("$'", i)) {
        const part = ansiQuotedPart(text, i);
        if (part) {
          const from = value.length;
          value += ansiDelimiterValue(part[1]);
          protect(from, value.length);
          i += part[0].length - 1;
          continue;
        }
      }
      if (c === '\\' && quote !== "'") {
        const next = text[i + 1];
        // Windows accepts native backslash paths in command spellings. Keep
        // them literal after a drive/UNC prefix instead of applying POSIX
        // escape removal, which would make the token look like a relative name.
        if (process.platform === 'win32'
            && (windowsPath || /[A-Za-z]:$/.test(value) || /^(?:[A-Za-z]:\\|\\\\)/.test(value)
              || (value === '' && next === '\\' && text[i + 2] !== undefined))) {
          windowsPath = true;
          unquotedWindowsSeparator ||= quote === null;
          value += c;
          continue;
        }
        // POSIX double quotes only treat backslash as an escape before these.
        if (quote === '"' && next !== undefined && !/[$`"\\\n]/.test(next)) { value += c; continue; }
        if (next !== undefined) {
          if (!quote) protect(value.length, value.length + 1);
          value += text[++i];
          continue;
        }
      }
      if (c === '`' && quote !== "'") {
        const end = backtickEnd(text, i);
        literal = false;
        if (end >= 0) { i = end; continue; }
      }
      if (c === "'" || c === '"') {
        if (!quote) { quoteStart = value.length; quote = c; continue; }
        if (quote === c) { protect(quoteStart, value.length); quote = null; continue; }
      }
      if (quote !== "'" && (c === '$' || c === '`')) literal = false;
      value += c;
    }
    words.push({ start, end: i, value, literal: literal && !quote, unquotedWindowsSeparator, protectedRanges });
  }
  return words;
}
const toShellPath = value => process.platform === 'win32' ? value.replaceAll('\\', '/') : value;
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
function shellFragment(value, quote) {
  if (quote === 'ansi') return value.replace(/['\\]/g, '\\$&');
  if (quote === "'") return value.replaceAll("'", "'\\''");
  if (quote === '"') return value.replace(/[\\$`"]/g, '\\$&');
  return shellQuote(value);
}
// Quoted or escaped brackets (common in project names) are not shell globs.
const shellGlob = /[*?\[\]{}]/;
function hasShellGlob(word, start, end = word.value.length) {
  for (const [from, to] of word.protectedRanges ?? []) {
    if (to <= start) continue;
    if (from >= end) break;
    if (from > start && shellGlob.test(word.value.slice(start, from))) return true;
    start = to;
  }
  return shellGlob.test(word.value.slice(start, end));
}

// Preserve the original quote boundaries in the suffix, so a quoted bracket
// or wildcard stays literal beside a glob. Callers may normalize separators.
function shellSuffix(word, start, value = word.value) {
  let result = '', cursor = start;
  for (const [from, to] of word.protectedRanges ?? []) {
    if (to <= start) continue;
    result += value.slice(cursor, from) + shellQuote(value.slice(Math.max(start, from), to));
    cursor = to;
  }
  return result + value.slice(cursor);
}

const regexEscape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const VISIBLE_ROOT = '\u0000PI_N_PATH_ROOT\u0000';

function unicodeVariants(value) {
  if (process.platform !== 'darwin') return [value];
  return [...new Set([value, value.normalize('NFD'), value.normalize('NFC')])];
}

export function visibleWindowsRoots(text) {
  if (!text.includes(VISIBLE_ROOT)) return text;
  let result = '', index = 0;
  while (index < text.length) {
    const marker = text.indexOf(VISIBLE_ROOT, index);
    if (marker < 0) { result += text.slice(index); break; }
    result += text.slice(index, marker) + '.';
    index = marker + VISIBLE_ROOT.length;
    // Keep internal spaces/brackets when the value is a path or the path is
    // quoted. In prose, don't normalize separators in a later argument.
    const quote = text[marker - 1];
    const quoted = quote === '"' || quote === "'";
    const pathValue = marker === 0 && !/[\0\r\n"'`<>?:;,&|]|\s[\\/]/.test(text.slice(index));
    while (index < text.length) {
      const character = text[index];
      // Windows treats duplicate/mixed separators as one separator; JSON
      // escapes a single separator as a pair. Collapse the whole run.
      if (character === '\\' || character === '/') {
        index++;
        while (text[index] === '\\' || text[index] === '/') index++;
        result += '/';
        continue;
      }
      if (/[\0\r\n"<>?:|]/.test(character) || (quoted && character === quote)) break;
      if (!quoted && !pathValue && /[\s'`;,&()\[\]{}]/.test(character)) break;
      result += character;
      index++;
    }
  }
  return result;
}

function remoteOrFileUrlBefore(text, at) {
  // Do not split a URL host/path because it happens to contain a local source
  // path spelling. Local file URLs are matched separately from plain paths.
  const before = text.slice(Math.max(0, at - 4096), at);
  return /[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>]*$/i.test(before)
    // ssh/scp/rsync style host:/path is remote even without a URL scheme.
    || /(?:^|[\s"'`(=])(?:[A-Za-z0-9_.-]+@)?[A-Za-z0-9_.-]+:$/.test(before);
}

function opaqueShellRanges(text) {
  const ranges = [];
  if (!text.includes('<<') && !text.includes('#')) return ranges;
  const pending = [];
  const parents = [];
  const assignmentHead = /[A-Za-z_]\w*(\[|\+?=)/y;
  const commandKeyword = /(?:if|then|elif|else|while|until|do|!|\{)(?=\s)/y;
  let quote = null, subscriptDepth = 0, parameterDepth = 0;
  let wordStart = true, assignmentPosition = true;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (!quote && !subscriptDepth && assignmentPosition && wordStart && !/[\s;&|()<>#]/.test(c)) {
      assignmentHead.lastIndex = commandKeyword.lastIndex = i;
      const head = assignmentHead.exec(text);
      if (head) {
        if (head[1] === '[') subscriptDepth = 1;
        i = assignmentHead.lastIndex - 1;
        wordStart = false;
        continue;
      }
      assignmentPosition = commandKeyword.test(text);
    }
    if (!quote && text.startsWith("$'", i)) {
      const part = ansiQuotedPart(text, i);
      if (part) {
        i += part[0].length - 1;
        wordStart = false;
        continue;
      }
    }
    if (c === '\\' && quote !== "'") {
      if (text[++i] !== '\n') wordStart = false;
      continue;
    }
    if (c === '`' && quote !== "'") {
      const end = backtickEnd(text, i);
      if (end >= 0) { i = end; wordStart = false; continue; }
    }
    if ((c === '"' || c === "'") && (!quote || quote === c)) {
      quote = quote ? null : c;
      wordStart = false;
      continue;
    }
    if ((quote !== "'" && text.startsWith('$((', i)) || (!quote && wordStart && text.startsWith('((', i))) {
      // A shift inside an arithmetic expression is not a redirection.
      let depth = 2;
      i += c === '$' ? 3 : 2;
      for (; i < text.length && depth; i++) {
        if (text[i] === '(') depth++;
        if (text[i] === ')') depth--;
      }
      i--;
      wordStart = false;
      continue;
    }
    if (c === '$' && text[i + 1] === '(' && quote !== "'") {
      parents.push({ quote, subscriptDepth, assignmentPosition, parameterDepth });
      quote = null;
      parameterDepth = 0;
      subscriptDepth = 0;
      assignmentPosition = wordStart = true;
      i++;
      continue;
    }
    if (quote) continue;
    // Whitespace and # in a parameter's replacement text belong to the word.
    // A nested $(...) above starts a fresh command context.
    if (text.startsWith('${', i)) {
      parameterDepth++;
      wordStart = false;
      i++;
      continue;
    }
    if (parameterDepth) {
      if (c === '}') parameterDepth--;
      continue;
    }
    // Bash parses brackets on an assignment name as an arithmetic subscript.
    // An ordinary argument such as `echo arr[1<<END` can open a real heredoc.
    if (subscriptDepth) {
      if (c === '[') subscriptDepth++;
      if (c === ']' && --subscriptDepth === 0) {
        assignmentPosition = text[i + 1] === '=' || text.startsWith('+=', i + 1);
      }
      continue;
    }
    if (c === '(') parents.push({ quote, subscriptDepth, assignmentPosition, parameterDepth });
    if (c === ')' && parents.length) {
      ({ quote, subscriptDepth, assignmentPosition, parameterDepth } = parents.pop());
      wordStart = false;
      continue;
    }
    if (/[\n;&|(]/.test(c)) assignmentPosition = true;
    if (c === '#' && wordStart) {
      const end = text.indexOf('\n', i);
      ranges.push({ start: i, end: end < 0 ? text.length : end });
      if (end < 0) break;
      i = end - 1;
      continue;
    }
    wordStart = /[\s;&|()<>]/.test(c);
    if (text.startsWith('<<<', i)) { i += 2; continue; }
    if (text.startsWith('<<', i)) {
      const stripTabs = text[i + 2] === '-';
      const delimiter = heredocDelimiter(text, i + (stripTabs ? 3 : 2));
      if (delimiter) {
        pending.push({ value: delimiter.value, quoted: delimiter.quoted, stripTabs });
        ranges.push({ start: delimiter.start, end: delimiter.end });
        i = delimiter.end - 1;
        wordStart = false;
      }
      continue;
    }
    if (c !== '\n' || !pending.length) continue;
    const start = i + 1;
    let end = start;
    for (const delimiter of pending) end = heredocBodyEnd(text, end, delimiter);
    ranges.push({ start, end });
    pending.length = 0;
    i = end - 1;
  }
  return ranges;
}

// With an unquoted delimiter Bash joins escaped newlines before comparing
// the logical line to the delimiter. Keep offsets in the original script.
function heredocBodyEnd(text, start, { value, quoted, stripTabs }) {
  let logicalLine = '', end = start;
  while (end < text.length) {
    const newline = text.indexOf('\n', end);
    const line = text.slice(end, newline < 0 ? text.length : newline).replace(/\r$/, '');
    end = newline < 0 ? text.length : newline + 1;
    if (!quoted && newline >= 0 && line.endsWith('\\')) {
      let last = line.length;
      while (line[last - 1] === '\\') last--;
      if ((line.length - last) % 2 === 1) {
        logicalLine += line.slice(0, -1);
        continue;
      }
    }
    logicalLine += line;
    if (logicalLine === value || (stripTabs && logicalLine.replace(/^\t+/, '') === value)) break;
    logicalLine = '';
  }
  return end;
}

// Bash evaluates ANSI-C quotes in the delimiter word before matching lines.
// Octal and hex escapes produce bytes, including individual bytes of UTF-8.
function ansiDelimiterValue(raw) {
  if (!raw.includes('\\')) return raw;
  const controls = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
  const bytes = Buffer.from(raw).toString('latin1').replace(
    /\\(x[\da-fA-F]{1,2}|[0-7]{1,3}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8}|c[\s\S]|[\s\S])/g,
    (escape, code) => {
      if (Object.hasOwn(controls, code)) return controls[code];
      if (['\\', "'", '"', '?'].includes(code)) return code;
      if (/^[0-7]/.test(code)) return String.fromCharCode(parseInt(code, 8) & 255);
      if (code.length === 1) return escape;
      if (code[0] === 'c') return String.fromCharCode(code[1] === '?' ? 127 : code.charCodeAt(1) & 31);
      const n = parseInt(code.slice(1), 16);
      if (code[0] === 'x') return String.fromCharCode(n);
      return n <= 0x10ffff ? Buffer.from(String.fromCodePoint(n)).toString('latin1') : '\xff';
    },
  );
  return Buffer.from(bytes.split('\0', 1)[0], 'latin1').toString('utf8');
}

function heredocDelimiter(text, start) {
  while (text[start] === ' ' || text[start] === '\t') start++;
  let value = '', quote = null, end = start, quoted = false;
  for (; end < text.length; end++) {
    const c = text[end];
    if (!quote && /[\s;&|()<>]/.test(c)) break;
    if (!quote && text.startsWith("$'", end)) {
      const part = ansiQuotedPart(text, end);
      if (!part) return undefined;
      quoted = true;
      value += ansiDelimiterValue(part[1]);
      end += part[0].length - 1;
      continue;
    }
    if ((c === '"' || c === "'") && (!quote || quote === c)) {
      quoted = true;
      quote = quote ? null : c;
    } else if (c === '\\' && (quote === null || (quote === '"' && /[$`"\\\n]/.test(text[end + 1] ?? '')))) {
      const escaped = text[++end];
      if (escaped === undefined) return undefined;
      if (escaped !== '\n') { quoted = true; value += escaped; }
    } else {
      value += c;
    }
  }
  if (end > start && !quote) return { value, quoted, start, end };
}

export function createWorkspacePaths(
  directory,
  originalRoot = directory,
  sourceAlias = originalRoot,
  extraWorkspaces = [],
  options = {},
) {
  // Rust canonicalize() emits extended Windows paths. Node and Git Bash also
  // expose normal drive paths and /c/... spellings of the same directory.
  const root = hostPath(realpathSync.native(hostPath(directory)));
  // The source can be inaccessible under macOS/Linux isolation; never stat it.
  const base = hostPath(resolve(originalRoot));
  const workspaceCaseInsensitive = options?.workspaceCaseInsensitive ?? isCaseInsensitive(root);
  const sourceCaseInsensitive = resolveSourceCaseInsensitive(
    workspaceCaseInsensitive,
    options?.sourceCaseInsensitive,
  );
  const anyCaseInsensitive = workspaceCaseInsensitive || sourceCaseInsensitive;
  const denied = parseDeniedPaths(process.env.PI_N_DENIED_PATHS, anyCaseInsensitive);
  const workspaceSpellings = path => macosPathVariants(resolve(path), workspaceCaseInsensitive);
  const activeRoots = [...new Set([directory, root].flatMap(workspaceSpellings))];
  const allWorkspaces = [...new Set([...activeRoots, ...extraWorkspaces.flatMap(workspaceSpellings)])];
  const projectRoots = projectRootSpellings(base, sourceAlias, sourceCaseInsensitive);
  const msysEnv = process.platform === 'win32' ? cygpathEnv() : undefined;
  const variants = value => {
    const source = unicodeVariants(hostPath(value));
    if (process.platform !== 'win32') return source;
    return source.flatMap(native => {
      const slash = native.replaceAll('\\', '/');
      const extended = native.startsWith('\\\\') ? `\\\\?\\UNC\\${native.slice(2)}` : `\\\\?\\${native}`;
      const drive = slash.replace(/^([A-Za-z]):\//, (_, letter) => `/${letter.toLowerCase()}/`);
      const cygdrive = slash.replace(/^([A-Za-z]):\//, (_, letter) => `/cygdrive/${letter.toLowerCase()}/`);
      // Shell quoting and JSON can double separators; Windows collapses them
      // to the same path, so recognize those spellings before adaptation.
      const doubled = native.replaceAll('\\', '\\\\');
      const doubledSlash = slash.replaceAll('/', '//');
      return [native, slash, extended, extended.replaceAll('\\', '/'), drive, cygdrive,
        doubled, doubledSlash, msysPath(slash, msysEnv)];
    });
  };
  // Map known Git Bash spellings back to their host roots before passing a path
  // to the shared mapper. The resolver is local to this workspace so multiple
  // workspaces/Runs cannot overwrite each other's mount table.
  const msysResolve = createMsysHostResolver([...allWorkspaces, ...projectRoots], msysEnv);
  // Stable canonical spellings for the Windows alias fallback. Ordinary
  // project operands use their lexical suffix without probing the source tree.
  const actualProjectRoots = process.platform === 'win32' && sourceCaseInsensitive
    ? projectRoots.map(root => actualPath(root))
    : null;
  // The visible namespace unifies the source project and every worktree a turn
  // may switch to: each renders as the workspace root, matching the physical
  // mapping that already redirects source paths into the current tree. Without
  // the source here, a denied source path would echo its physical location
  // instead of the model-visible `./...` spelling.
  const projects = [...new Set(projectRoots.flatMap(variants))].sort((a, b) => b.length - a.length);
  const boundary = c => c === undefined || /[\s\\/"'`<>:;,&|()\[\]{}]/.test(c);
  const encodedSeparator = /^%(?:2f|5c)/i;
  function replaceable(text, at, alias, { rootSeparator, targetSeparator }) {
    const after = at + alias.length;
    const before = text[at - 1];
    const next = text[after];
    if (!boundary(before) && before !== '=') return false;
    // A drive alias such as /c/ is not a new path inside D:/c/ or //c/share.
    if (rootSeparator && /^[\\/]/.test(alias) && /[:\\/]/.test(before ?? '')) return false;
    // In a quoted path or at the start of an output line, a space after the
    // alias can belong to another path component, not terminate the root.
    const quoted = before === '"' || before === "'" || before === '`';
    const lineStart = at === 0 || before === '\n' || before === '\r';
    const end = next === undefined || next === '/' || (next === '\\' && process.platform === 'win32')
      || (quoted ? next === before : lineStart ? next === '\r' || next === '\n'
        : (boundary(next) && next !== '\\') || (next === '.' && (text[after + 1] === undefined || /\s/.test(text[after + 1]))))
      || ((next === '?' || next === '#') && /^file:/i.test(alias));
    return (rootSeparator || end || text.slice(after, after + 3).toLowerCase() === '%2f'
        || (targetSeparator && encodedSeparator.test(text.slice(after, after + 3))) || text.startsWith('\\/', after))
      && !remoteOrFileUrlBefore(text, at);
  }
  const fileUrlPath = value => process.platform !== 'win32'
    || /^[A-Za-z]:[\\/]|^(?:\\\\|\/\/)[^?]/.test(value);
  const spellings = [
    { plain: true, encode: value => value },
    { plain: true, encode: value => JSON.stringify(value).slice(1, -1) },
    { plain: true, encode: value => JSON.stringify(value).slice(1, -1).replace(/[\u007f-\uffff]/g, character =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`) },
    { plain: true, encode: value => value.replaceAll('/', '\\/') },
    { plain: true, encode: toShellPath },
    { plain: true, encode: value => value.replaceAll('\\', '\\\\') },
    { plain: true, encode: value => value.replace(/[^a-zA-Z0-9_./\\-]/g, character => `\\${character}`) },
    { plain: true, encode: value => value.replaceAll("'", "'\\''") },
    // On Windows, pathToFileURL resolves POSIX/MSYS aliases like /c/ against
    // the current process's drive (producing e.g. file:///D:/c/).
    { plain: false, encode: value => (fileUrlPath(value) ? pathToFileURL(value).href : undefined) },
    { plain: false, encode: value => encodeURI(value) },
    { plain: false, encode: value => encodeURIComponent(value) },
  ];
  // Plain filesystem paths are presented relative to the project root. Keep
  // structured URI encodings valid; do not turn file URLs into file://./... .
  const winRoot = value => process.platform === 'win32' && /[\\/]$/.test(value);
  const lastSeparator = value => value.match(/(?:[\\/]|%2f|%5c)$/i)?.[0];
  const encodeAliases = list => [...new Map(list.flatMap(alias => spellings.flatMap(({ encode, plain }) => {
    const from = encode(alias);
    if (!from) return [];
    const target = plain ? (process.platform === 'win32' ? VISIBLE_ROOT : '.') : encode(base);
    if (!target) return [];
    return [[from, { target, rootSeparator: winRoot(alias) && lastSeparator(from),
      targetSeparator: !plain && winRoot(base) && lastSeparator(target) }]];
  })).reverse()).entries()].sort(([a], [b]) => b.length - a.length);
  const activePrefixes = [...new Set(activeRoots.flatMap(variants))].sort((a, b) => b.length - a.length);
  const workspaceReplacements = encodeAliases(
    [...new Set([...activePrefixes, ...allWorkspaces.slice(activeRoots.length).flatMap(variants)])]
      .sort((a, b) => b.length - a.length),
  );
  const sourceReplacements = encodeAliases(projects);
  const replacements = [...new Map([...workspaceReplacements, ...sourceReplacements].reverse()).entries()]
    .sort(([a], [b]) => b.length - a.length);
  const pathPrefix = (value, prefix) => pathStartsWith(value, prefix, sourceCaseInsensitive);
  const commandRoot = toShellPath(root);
  const commandIndex = new Map();
  // Active workspaces win over source roots. Within each set, try the longest
  // spelling first, even when it matches only after case folding.
  for (const [prefixes, insensitive, active] of [
    [activePrefixes, workspaceCaseInsensitive, true], [projects, sourceCaseInsensitive, false],
  ]) {
    for (const prefix of prefixes) {
      const folded = foldPath(prefix, insensitive);
      const first = foldPath(prefix[0], anyCaseInsensitive);
      const matches = commandIndex.get(first) ?? [];
      matches.push({ prefix, folded, insensitive, active, trailingSep: folded.endsWith(sep) });
      commandIndex.set(first, matches);
    }
  }
  // Replace original input only, longest spelling first. Reprocessing a newly
  // normalized URI can corrupt it (especially when source cwd == workspace),
  // making the visible namespace differ between source and private turns.
  const visibleExact = new Map(replacements);
  const workspaceLookup = new Map(workspaceReplacements.map(([alias, replacement]) =>
    [foldPath(alias, workspaceCaseInsensitive), replacement]));
  const sourceLookup = new Map(sourceReplacements.map(([alias, replacement]) =>
    [foldPath(alias, sourceCaseInsensitive), replacement]));
  const visiblePattern = new RegExp(replacements.map(([alias]) => regexEscape(alias)).join('|'),
    anyCaseInsensitive ? 'gi' : 'g');
  const visible = text => {
    if (typeof text !== 'string') return text;
    const mapped = text.replace(visiblePattern, (alias, at) => {
      const match = visibleExact.get(alias) ?? workspaceLookup.get(foldPath(alias, workspaceCaseInsensitive))
        ?? sourceLookup.get(foldPath(alias, sourceCaseInsensitive));
      if (!match || !replaceable(text, at, alias, match)) return alias;
      const { target, rootSeparator, targetSeparator } = match;
      const after = at + alias.length;
      // Join exactly once: a volume root consumes the separator before its
      // child, whereas an ordinary workspace prefix leaves it in the suffix.
      if (rootSeparator || targetSeparator) {
        const next = text[after];
        if (next === '/' || next === '\\' || (target !== VISIBLE_ROOT && encodedSeparator.test(text.slice(after, after + 3)))) {
          return targetSeparator ? target.slice(0, -targetSeparator.length) : target;
        }
        const before = text[at - 1];
        const quoted = before === '"' || before === "'";
        if (rootSeparator && !targetSeparator && next && (quoted ? next !== before : !/[\s"'`<>|]/.test(next))) {
          return target + (target === VISIBLE_ROOT ? '/' : rootSeparator);
        }
      }
      return target;
    });
    return process.platform === 'win32' ? visibleWindowsRoots(mapped) : mapped;
  };
  const physical = value => {
    if (typeof value !== 'string') return value;
    // Git Bash mounts such as /tmp are not convertible by toHostInput() alone.
    // Convert only known roots, then use canonical roots so a real C:\tmp
    // path cannot be mistaken for the MSYS /tmp mount.
    const host = msysResolve(value);
    const mapped = mapPhysicalPath(
      host,
      root,
      projectRoots,
      workspaceCaseInsensitive,
      sourceCaseInsensitive,
    );
    if (mapped === host && host !== value
        && !pathWithin(host, root, workspaceCaseInsensitive)
        && !projectRoots.some(candidate => pathWithin(host, candidate, sourceCaseInsensitive))) {
      return value;
    }
    return mapped;
  };
  const atPathStart = (text, at) => {
    const before = text[at - 1];
    return before === '=' || (before !== '/' && before !== '\\' && boundary(before));
  };
  function shellBoundary(text, at, quote, allowPathSeparator = false) {
    // Quotes can join pieces of the same word. A space inside a quote or a
    // suffix immediately after a quote can still be part of a different name.
    for (let i = at; i < text.length; i++) {
      const c = text[i];
      if (quote && c === (quote === 'ansi' ? "'" : quote)) { quote = null; continue; }
      if (!quote && (c === '"' || c === "'")) { quote = c; continue; }
      if (allowPathSeparator && c === '/') return true;
      if (allowPathSeparator && c === '\\') {
        // In a bare word `\ ` is a space within the name, not a separator.
        return process.platform === 'win32' ? Boolean(quote) || !/[ \t\r\n]/.test(text[i + 1] ?? '')
          : !quote && text[i + 1] === '/';
      }
      return !quote && shellWordBreak.test(c);
    }
    return !quote;
  }
  function findPrefixAt(text, at, quote) {
    const matches = commandIndex.get(foldPath(text[at], anyCaseInsensitive));
    if (!matches) return undefined;
    for (const matcher of matches) {
      const end = at + matcher.prefix.length;
      if ((text.startsWith(matcher.prefix, at) || foldPath(text.slice(at, end), matcher.insensitive) === matcher.folded)
          && (matcher.trailingSep || shellBoundary(text, end, quote, true))) return matcher;
    }
    return undefined;
  }

  function matchCommandPath(resolved, sourceRoots) {
    if (activeRoots.some(active => pathStartsWith(resolved, active, workspaceCaseInsensitive))) {
      return { active: true, path: resolved };
    }
    for (const project of sourceRoots) {
      const suffix = relativePreservingCase(project, resolved, sourceCaseInsensitive);
      if (suffix !== undefined) return { active: false, path: join(root, suffix) };
    }
    return undefined;
  }

  const bareUrl = /^[A-Za-z0-9%/:._~-]+$/;
  const shellUrlPath = (value, quote = null) => bareUrl.test(value) ? value : shellFragment(value, quote);
  const startsExtglob = (text, end) => text[end] === '(' && /[?*+@!]$/.test(text[end - 1] ?? '');
  const urlPathEnd = value => {
    const tail = value.search(/[?#]/);
    return tail === -1 ? value.length : tail;
  };
  // A $(...) context may contain URL words the outer word pass couldn't see.
  // Use the current shell quoting to find the complete literal, rather than
  // truncating it at valid URL characters such as '+', '?' or a quoted '&'.
  function literalFileUrlAt(text, at, quote) {
    if (text.slice(at, at + 7).toLowerCase() !== 'file://') return undefined;
    const closing = quote === 'ansi' ? "'" : quote;
    const before = text[at - 1];
    if (at > 0 && before !== '=' && (quote ? before !== closing : !shellWordBreak.test(before))) return undefined;
    let end = at + 7;
    for (; end < text.length; end++) {
      const c = text[end];
      if (quote ? c === closing : shellWordBreak.test(c) || c === '"' || c === "'") break;
      // This fallback takes a contiguous URL, not prose or escaped pieces.
      // Use URI-encoded spaces here; the outer word pass can decode quotes.
      if (/[\0 \t\r\n]/.test(c) || (quote !== "'" && c === '\\')
          || ((!quote || quote === '"') && (c === '$' || c === '`'))) return undefined;
    }
    if (end === at + 7 || !shellBoundary(text, end, quote)) return undefined;
    const value = text.slice(at, end);
    const pathEnd = urlPathEnd(value);
    if (!quote && (shellGlob.test(value.slice(0, pathEnd)) || startsExtglob(text, end))) return undefined;
    return { value, pathEnd, end };
  }
  function mappedFileUrlPath(value) {
    try {
      const url = new URL(value);
      const host = fileURLToPath(url);
      if (host.includes('\0')) return undefined;
      const match = matchCommandPath(resolve(host), projectRoots);
      if (match && !match.active) {
        const trailing = url.pathname.endsWith('/') && !match.path.endsWith(sep) ? sep : '';
        return pathToFileURL(match.path + trailing).href;
      }
    } catch {
      // Invalid URLs (e.g. encoded separators) keep the caller's spelling.
    }
    return undefined;
  }
  const dotSegments = /(^|[\\/])\.{1,2}([\\/]|$)/;
  function reportDottedToken(token) {
    if (process.env.PI_N_PATH_DIAGNOSTICS !== '0') {
      console.error(`[pi-n-path] source-like token left unadapted because it contains . or ..: ${token}`);
    }
  }
  function scanCommand(text, edits) {
    // Preserve shell quoting when the actual checkout contains spaces, quotes or
    // expansion characters. Only translate literal workspace paths, not names
    // such as /workspace-other.
    let result = '', quote = null;
    const parentheses = [];
    let nextEdit = 0;
    for (let i = 0; i < text.length; i++) {
      while (edits[nextEdit]?.start < i) nextEdit++;
      const edit = edits[nextEdit];
      if (edit?.start === i) {
        result += edit.replacement ?? text.slice(i, edit.end);
        i = edit.end - 1;
        nextEdit++;
        continue;
      }
      const c = text[i];
      const pathStart = atPathStart(text, i);
      if (pathStart && (c === 'f' || c === 'F')) {
        const url = literalFileUrlAt(text, i, quote);
        if (url && !remoteOrFileUrlBefore(text, i)) {
          const mapped = mappedFileUrlPath(url.value);
          result += mapped ? shellUrlPath(mapped, quote) + url.value.slice(url.pathEnd) : url.value;
          i = url.end - 1;
          continue;
        }
      }
      const match = pathStart ? findPrefixAt(text, i, quote) : undefined;
      if (match && !remoteOrFileUrlBefore(text, i)) {
        const end = i + match.prefix.length;
        if (match.active) {
          result += text.slice(i, end);
          i = end - 1;
          continue;
        }
        // Do not rewrite a token that contains . or .. segments in the scanner.
        // Literal path words are handled by command(); globs with dot
        // segments are safer left untouched than rewritten relative to a
        // possibly different workspace-relative external directory.
        let tokenEnd = i;
        while (tokenEnd < text.length && !/[\s"'`<>|;&()]/.test(text[tokenEnd])) tokenEnd++;
        const token = text.slice(i, tokenEnd);
        if (dotSegments.test(token)) {
          // Do not guess a workspace-relative spelling for a dotted token that
          // the word mapper could not resolve. Surface the residual inference
          // instead of leaving a source path silently unadapted.
          reportDottedToken(token);
          result += token;
          i = tokenEnd - 1;
          continue;
        }
        const shellPath = match.trailingSep && !commandRoot.endsWith('/') ? commandRoot + '/' : commandRoot;
        result += shellFragment(shellPath, quote);
        i = end - 1;
        continue;
      }
      if (c === '\\' && quote !== "'") { result += text.slice(i, i + 2); i++; continue; }
      if (quote === 'ansi') {
        if (c === "'") quote = null;
        result += c;
        continue;
      }
      if (!quote && text.startsWith("$'", i)) {
        quote = 'ansi'; result += "$'"; i++; continue;
      }
      // Bash strips the legacy escape layer before parsing the inner script.
      if (c === '`' && quote !== "'") {
        const end = backtickEnd(text, i);
        if (end >= 0) {
          const escapes = quote === '"' ? /\\([\\$`"])/g : /\\([\\$`])/g;
          const inner = text.slice(i + 1, end).replace(escapes, '$1');
          const mapped = command(inner);
          result += mapped === inner ? text.slice(i, end + 1)
            : '`' + mapped.replace(/[\\$`]/g, '\\$&') + '`';
          i = end;
          continue;
        }
      }
      // $(...) has its own shell quoting context even inside double quotes.
      if (quote !== "'" && c === '$' && text[i + 1] === '(') {
        parentheses.push(quote); quote = null; result += '$('; i++; continue;
      }
      if (!quote && c === '(') { parentheses.push(null); result += c; continue; }
      if (!quote && c === ')' && parentheses.length) {
        quote = parentheses.pop(); result += c; continue;
      }
      if (c === "'" || c === '"') { if (quote === c) quote = null; else if (!quote) quote = c; }
      result += c;
    }
    return result;
  }
  function command(text) {
    // Comment text, heredoc data and completed word edits stay opaque to
    // both passes. All ranges refer to the original input.
    const ranges = opaqueShellRanges(text).filter(range => range.start < range.end);
    const edits = [...ranges];
    const words = shellWords(text, ranges);
    const childScripts = new Set();
    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      if (!word.literal || childScripts.has(i)) continue;
      if (/^(?:.*[\\/])?(?:sh|bash|zsh|dash)(?:\.exe)?$/.test(word.value)) {
        // A literal sh -c argument is parsed by the child shell. Map it there
        // and leave the original word opaque to the outer scanner even if
        // the child mapper found nothing to change.
        for (let j = i + 1; j < words.length && /^-[a-zA-Z]+$/.test(words[j].value); j++) {
          if (!words[j].value.includes('c')) continue;
          const script = words[j + 1];
          if (script?.literal) {
            const mapped = command(script.value);
            edits.push({ ...script, replacement: mapped === script.value ? undefined : shellQuote(mapped) });
            childScripts.add(j + 1);
          }
          break;
        }
      }
      // Preserve escaped spaces/quotes by re-quoting complete literal path
      // or assignment words. Leave expansions to the contextual scanner.
      if (text.slice(word.start, word.end).includes('\n')) continue;
      const assignment = word.value.match(/^([A-Za-z_][A-Za-z_0-9]*=|--[A-Za-z_][A-Za-z_0-9-]*=)(.*)$/s);
      const attached = assignment ? undefined : word.value.match(/^(-[A-Za-z])(.*)$/s);
      const prefix = (assignment?.[1] ?? attached?.[1]) ?? '';
      const value = (assignment?.[2] ?? attached?.[2]) ?? word.value;
      if (/^file:/i.test(value)) {
        const tail = prefix.length + urlPathEnd(value);
        const mapped = startsExtglob(text, word.end) || hasShellGlob(word, prefix.length, tail)
          ? undefined : mappedFileUrlPath(value);
        // Only the URL pathname selects a root. Preserve the suffix's shell
        // quoting too, including the glob meaning of a bare '?' in Bash.
        const replacement = mapped && prefix + (word.protectedRanges && !hasShellGlob(word, tail)
          ? shellQuote(mapped + word.value.slice(tail))
          : shellUrlPath(mapped) + shellSuffix(word, tail));
        edits.push({ ...word, replacement });
        continue;
      }
      // Every root spelling is absolute. Skip prefix folding for ordinary
      // command names and arguments.
      if (!isAbsolute(value)) continue;
      const project = projects.find(project => pathPrefix(value, project));
      const active = activePrefixes.find(prefix => pathStartsWith(value, prefix, workspaceCaseInsensitive));
      if (!project && !active && !actualProjectRoots) {
        edits.push(word);
        continue;
      }
      const extendedPrefix = process.platform === 'win32' && /^(?:\\\\\?\\|\/\/\?\/)/.test(value) ? 4 : 0;
      const hasGlob = hasShellGlob(word, prefix.length + extendedPrefix);
      // An active path needs no rebasing, but Git Bash doesn't mount
      // /cygdrive or reliably accept native extended names. Only convert
      // spellings recognized by the host contract, never opaque namespaces.
      // For a glob we replace only the matched root. Its shell pattern
      // isn't a literal filename and must not enter host path validation.
      const literal = hasGlob && active ? active : value;
      const needsShellPath = word.unquotedWindowsSeparator
        || ((value.startsWith('/cygdrive/') || value.startsWith('\\\\?\\')) && toHostInput(literal) !== literal);
      if (active && !needsShellPath && !dotSegments.test(value)) {
        edits.push(word);
        continue;
      }
      if (hasGlob) {
        const matched = active ?? project;
        if (!matched || dotSegments.test(value)) {
          if (project && !active) reportDottedToken(value);
          edits.push(word);
        } else {
          // Match the decoded root here: the raw scanner cannot recognize
          // escaped spaces. Preserve quoted literals beside the suffix glob.
          const rootPath = toShellPath(matched);
          const base = rootPath.endsWith('/') && !commandRoot.endsWith('/') ? commandRoot + '/' : commandRoot;
          // Unicode folding can change the length of the matched spelling.
          const rootLength = rootPath.endsWith('/') || value.startsWith(matched) ? matched.length
            : toShellPath(value).split('/', rootPath.split('/').length).join('/').length;
          const suffix = shellSuffix(word, prefix.length + rootLength, toShellPath(word.value));
          edits.push({ ...word, replacement: prefix + shellQuote(base) + suffix });
        }
        continue;
      }
      let match;
      const host = toHostInput(msysResolve(value));
      if (isAbsolute(host)) {
        const resolved = resolve(host);
        // Rebase the named project component (including junctions) before
        // looking up 8.3 or other physical aliases on Windows.
        match = matchCommandPath(resolved, projectRoots);
        if (!match && actualProjectRoots) match = matchCommandPath(actualPath(resolved), actualProjectRoots);
      }
      if (!match || (match.active && !needsShellPath)) {
        // Preserve external and already-active operands as whole words so
        // the contextual pass cannot reinterpret a source-looking prefix.
        edits.push(word);
        continue;
      }
      const target = toShellPath(match.path);
      const trailing = toShellPath(value).endsWith('/') && !target.endsWith('/') ? '/' : '';
      edits.push({ ...word, replacement: prefix + shellQuote(target + trailing) });
    }
    edits.sort((a, b) => a.start - b.start);
    return scanCommand(text, edits);
  }
  // A private execution reports denied paths as a permission error instead of
  // the platform's raw errno: macOS returns EPERM, while Linux masked reads
  // return ENOENT (like a missing file) and read-only writes return EROFS.
  const hasRootMention = (haystack, root) =>
    haystack.includes(root + '/') || haystack.includes(root + '\\')
    || haystack.includes(root + "'") || haystack.includes(root + '"');
  const mentions = (text, root) => {
    if (hasRootMention(text, root)) return true;
    if (anyCaseInsensitive || process.platform === 'darwin') {
      return hasRootMention(foldPath(text, anyCaseInsensitive), foldPath(root, anyCaseInsensitive));
    }
    return false;
  };
  function classify(text) {
    if (!denied || typeof text !== 'string' || text.length === 0) return text;
    // Cheap precondition first: most model-visible strings are not errors.
    const permission = /EPERM|EACCES|EROFS|Operation not permitted|Read-only file system|Permission denied/.test(text);
    const missing = /ENOENT|No such file or directory/.test(text);
    if (!permission && !missing) return text;
    // An error about an allowed path is genuine, never a sandbox denial.
    if (denied.allowed.some(exception => mentions(text, exception))) return text;
    if (!permission && denied.readAllowed?.some(exception => mentions(text, exception))) return text;
    const roots = permission ? denied.write : denied.read;
    if (!roots.some(deniedRoot => mentions(text, deniedRoot))) return text;
    return text
      .replace(/\b(?:EPERM|EACCES|EROFS|ENOENT): [^,\n]*, /g, 'EACCES: permission denied, ')
      // The file tools report `Could not edit file: <path>. Error code: <errno>.`
      .replace(/Error code: (?:EPERM|EACCES|EROFS|ENOENT)\b/g, 'Error code: EACCES')
      .replace(/Operation not permitted/g, 'Permission denied')
      .replace(/Read-only file system/g, 'Permission denied')
      .replace(/No such file or directory/g, 'Permission denied');
  }
  const opaqueKeys = new Set(['signature', 'textSignature', 'thinkingSignature', 'id', 'toolCallId']);
  function viewValue(value, active) {
    if (typeof value === 'string') return visible(classify(value));
    if (Array.isArray(value)) {
      if (active.has(value)) return value;
      active.add(value);
      try {
        let changed = false;
        const mapped = value.map(item => {
          const next = viewValue(item, active);
          if (next !== item) changed = true;
          return next;
        });
        return changed ? mapped : value;
      } finally {
        active.delete(value);
      }
    }
    if (value && typeof value === 'object') {
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) return value;
      // Pi can still execute these tool calls after the assistant message
      // is normalized. Commands, arguments and file contents are not display text.
      if (value.type === 'toolCall' || value.type === 'image' || value.type === 'thinking' || value.type === 'redactedThinking') return value;
      if (active.has(value)) return value;
      active.add(value);
      try {
        let changed = false;
        const entries = Object.entries(value).map(([key, item]) => {
          const nextKey = visible(key);
          const nextItem = opaqueKeys.has(key) ? item : viewValue(item, active);
          if (nextKey !== key || nextItem !== item) changed = true;
          return [nextKey, nextItem];
        });
        return changed ? Object.fromEntries(entries) : value;
      } finally {
        active.delete(value);
      }
    }
    return value;
  }
  const view = value => viewValue(value, new WeakSet());
  return { root, visible, physical, command, view };
}

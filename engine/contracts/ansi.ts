// Both the native screen and GUI labels receive Pi terminal text. Keep control
// strings (including clipboard, hyperlink targets and images) out of both.
// The consumer chooses which complete CSI sequences it can display.
export function scanAnsi(input: string, text: (part: string) => void, csi: (sequence: string) => void) {
  for (let i = 0; i < input.length;) {
    const start = i;
    while (i < input.length) {
      const code = input.charCodeAt(i);
      if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || (code >= 127 && code <= 159)) break;
      i++;
    }
    if (i > start) text(input.slice(start, i));
    if (i >= input.length) break;
    const code = input.charCodeAt(i++);
    const esc = code === 27;
    if (!esc && code < 128) continue;
    // ESC may have intermediate bytes (e.g. character set selection).
    // Don't swallow a second ESC or a non-ASCII character on malformed input.
    if (esc && input.charCodeAt(i) >= 32 && input.charCodeAt(i) < 48) {
      while (input.charCodeAt(i) >= 32 && input.charCodeAt(i) < 48) i++;
      if (input.charCodeAt(i) >= 48 && input.charCodeAt(i) <= 126) i++;
      continue;
    }
    if (esc && !(input.charCodeAt(i) >= 48 && input.charCodeAt(i) <= 126)) continue;
    const command = esc ? input[i++] : String.fromCharCode(code - 64);
    if (command === '[') {
      const first = i;
      while (i < input.length && input.charCodeAt(i) >= 32 && input.charCodeAt(i) <= 63) i++;
      if (i === input.length || input.charCodeAt(i) < 64 || input.charCodeAt(i) > 126) continue;
      i++;
      if (i - first < 256) csi(input.slice(first, i));
    } else if (command && ']PX^_'.includes(command)) {
      while (i < input.length) {
        const ch = input[i++];
        if (ch === '\x9c' || (ch === '\x07' && command === ']')) break;
        if (ch === '\x1b' && input[i] === '\\') { i++; break; }
      }
    }
  }
}

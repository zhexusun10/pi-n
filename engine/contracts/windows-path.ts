// Pure counterpart of pi_n_host::paths::ordinary_windows_path. For lexical
// adaptation only; neither a filesystem identity nor a read capability.
function ordinaryComponent(name: string): boolean {
  if (!name || /[ .]$|[\x00-\x1f\x7f-\x9f<>:"|?*]/.test(name)) return false;
  const stem = name.split(".", 1)[0].replace(/ +$/, "");
  return !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])$/i.test(stem);
}

export function ordinaryWindowsPath(input: string): string | undefined {
  let path = input;
  const extended = /^(?:\\\\\?\\|\/\/\?\/)(.*)$/s.exec(input);
  if (extended) {
    if (input.startsWith("\\") && input.includes("/")) return;
    const rest = extended[1].replaceAll("/", "\\");
    if (/^[a-z]:\\/i.test(rest)) path = rest;
    else if (/^unc\\/i.test(rest)) path = rest.replace(/^unc\\/i, "\\\\");
    else return;
  }
  const drive = /^[a-z]:[/\\]/i.test(path);
  if (!drive && !/^(?:\\\\|\/\/)/.test(path)) return;
  const parts = path.slice(drive ? 3 : 2).split(/[\\/]/);
  if (parts.at(-1) === "") parts.pop();
  if (!drive && (parts.length < 2 || /\s/.test(parts[0]))) return;
  if (parts.every(ordinaryComponent)) return path;
}

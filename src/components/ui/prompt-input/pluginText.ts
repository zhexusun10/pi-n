// Pi sends terminal-formatted labels and replies. Preserve their text and
// spacing without interpreting escape sequences as browser instructions.
export function pluginText(text: string) {
  return text.replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

const requestId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const piImageDimensionHint = /(?:\r?\n){1,2}\[Image: original \d+x\d+, displayed at \d+x\d+\.(?: Multiply coordinates by [\d.]+ to map to original image\.)?\]$/;
const piSkillExpansion = /^<skill name="([^"]+)" location="[^"]+">[\s\S]*?\r?\n<\/skill>(?:\r?\n\r?\n([\s\S]*))?$/;

/** Pi appends a coordinate-scaling note when it resizes an attached image.
 * Strip that synthetic suffix for display and inline-turn matching. */
export function stripPiImageDimensionHints(text: string): string {
  let value = text;
  while (piImageDimensionHint.test(value)) {
    value = value.replace(piImageDimensionHint, "");
  }
  return value;
}

/** Match a normalized transcript user turn against requested inline steer texts,
 * collapsing Pi's `<skill ...>` expansion back to `/skill:<name>` when needed. */
export function matchRequestedUserTurn(display: string, requested?: readonly string[]): string | null {
  if (!requested) return display;
  if (requested.includes(display)) return display;
  const skill = display.match(piSkillExpansion);
  if (!skill) return null;
  const args = skill[2]?.trim();
  const command = args ? `/skill:${skill[1]} ${args}` : `/skill:${skill[1]}`;
  return requested.includes(command) ? command : null;
}

/** Only a delivered Planner user message owns an ID. Its text may be
 * transformed by an extension or quote any number of transport markers. */
export function plannerMessageSteerId(message: unknown): string | undefined {
  if (!message || typeof message !== "object" || !("piNPlannerSteerId" in message)) return;
  const id = message.piNPlannerSteerId;
  return typeof id === "string" && requestId.test(id) ? id : undefined;
}

function plannerTextParts(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.filter((part: any) => part?.type === "text" && typeof part.text === "string").map((part: any) => part.text);
}

export function plannerContentText(content: unknown): string {
  return plannerTextParts(content).map(stripPiImageDimensionHints).join("\n");
}

export function stripPlannerContext(text: string): string {
  const value = text.replace(/^User query:\s*\r?\n\r?\n?/, "");
  const lines = value.split(/\r?\n/);
  const isReworkNote = (line?: string) => line?.startsWith("Modifying the task of a node marked completed or awaiting_integration re-runs that node in a fresh session") ||
    line?.startsWith("Modifying a completed node's task re-runs that node in a fresh session");
  const hasWorkspace = lines[0]?.startsWith("You are now at ");
  if (hasWorkspace && lines[0].includes("'s workspace.") && lines[1] === "") {
    let index = 2;
    if (isReworkNote(lines[index])) {
      index++;
      if (lines[index] === "") index++;
    }
    return lines.slice(index).join("\n");
  }
  if (isReworkNote(lines[0]) && lines[1] === "") {
    return lines.slice(2).join("\n");
  }

  // Earlier follow-ups prefixed the user text with a node status list.
  const statusStart = value.startsWith("Current graph node status:")
    ? 0
    : hasWorkspace && lines[1] === "Current graph node status:"
      ? 1
      : -1;
  if (statusStart < 0) return value;

  let index = statusStart + 1;
  // Historical prompts put the rework/published notice before the status list.
  while (isReworkNote(lines[index]) || lines[index]?.startsWith("Already published in this run:")) index++;
  while (index < lines.length && /^- .+:\s*\S/.test(lines[index])) index++;
  // The blank line ends the list. Only the optional one-shot rework note
  // follows it; a `- label: text` line from here on is the user's instruction.
  if (lines[index] === "") {
    index++;
    if (isReworkNote(lines[index])) {
      index++;
      if (lines[index] === "") index++;
    }
  }
  return lines.slice(index).join("\n");
}

// OpenAI Responses wire boundary. Project declarations before provider hooks;
// attribute a rejection using only what those hooks actually left on the wire.
import type { ScriptFormat } from './codemode-request.ts';

export type Capability = 'customTools' | 'freeform' | 'parallelOption';
export type ScriptPolicy = { format: ScriptFormat; parallel: 'single' | 'omit' };

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Only these two input item kinds can declare additional tools. Never
// search inside user data, tool arguments or returned content.
function* scriptSlots(body: Record<string, unknown>) {
  function* find(item: Record<string, unknown>, inputIndex?: number) {
    if (!Array.isArray(item.tools)) return;
    const tools: unknown[] = item.tools;
    for (const [index, tool] of tools.entries()) {
      if (record(tool) && tool.type === 'custom' && tool.name === 'codemode' && record(tool.format)) {
        yield { item, inputIndex, tools, index, tool, format: tool.format.type };
      }
    }
  }
  yield* find(body);
  if (!Array.isArray(body.input)) return;
  for (const [i, item] of body.input.entries()) {
    if (record(item) && (item.type === 'additional_tools' || item.type === 'tool_search_output')) yield* find(item, i);
  }
}

export function scriptPayload(payload: unknown, policy: ScriptPolicy): unknown {
  if (!record(payload)) return payload;
  const body = { ...payload };
  // Independent operations inside the script remain parallel.
  if (policy.parallel === 'omit') delete body.parallel_tool_calls;
  else body.parallel_tool_calls = false;
  if (policy.format !== 'text') return body;
  let input: unknown[] | undefined;
  for (const slot of scriptSlots(payload)) {
    if (slot.format !== 'grammar') continue;
    const tools = slot.tools.slice();
    tools[slot.index] = { ...slot.tool, format: { type: 'text' } };
    if (slot.inputIndex === undefined) body.tools = tools;
    else if (Array.isArray(payload.input)) {
      input ??= payload.input.slice();
      input[slot.inputIndex] = { ...slot.item, tools };
    }
  }
  if (input) body.input = input;
  return body;
}

// Pi presents OpenAI/Azure errors as a display string with an optional
// JSON body. Codex can provide just the message. Prefer a structured param
// over any incidental mentions of other tools in the explanation.
function errorDetail(raw: string): { message: string; param?: string } {
  const start = raw.indexOf('{');
  if (start >= 0) {
    try {
      const body: unknown = JSON.parse(raw.slice(start));
      const error = record(body) && record(body.error) ? body.error : body;
      if (record(error) && typeof error.message === 'string') {
        return { message: error.message, param: typeof error.param === 'string' ? error.param : undefined };
      }
    } catch { /* Plain text from a compatible gateway. */ }
  }
  return { message: raw };
}

export function rejectedCapability(sent: unknown, raw: string): Capability | undefined {
  if (!record(sent)) return;
  const { message, param } = errorDetail(raw);
  // A supported-values list is not the value the server rejected.
  const problem = message.split(/(?:supported|allowed|valid) (?:values|types|options)\b/i, 1)[0];
  if (!/unsupported|not supported|does not support|only supports?|invalid (?:value|(?:tool )?type)|not allowed|unknown parameter|unrecognized request argument/i.test(problem)) return;

  if (param === 'parallel_tool_calls' || (!param && /\bparallel_tool_calls\b/.test(problem))) {
    return sent.parallel_tool_calls === false ? 'parallelOption' : undefined;
  }
  const field = /\b((?:input\[\d+\]\.)?tools\[\d+\])(?:\.(\w+))?/.exec(param ?? message);
  if (param && !field && param !== 'tools') return;
  if (field?.[2] && field[2] !== 'format' && field[2] !== 'type') return;
  for (const { inputIndex, index, format } of scriptSlots(sent)) {
    const prefix = inputIndex === undefined ? '' : `input[${inputIndex}].`;
    if (field && field[1] !== `${prefix}tools[${index}]`) continue;
    if (field?.[2] === 'format' || /\b(?:free-?form|text) (?:tool )?format\b|\btool format[: ]+['"]?text\b/i.test(problem) ||
        (/['"]text['"]/i.test(problem) && /['"]grammar['"]/i.test(message))) {
      if (format === 'text') return 'freeform';
    } else if (/\bcustom[ _-]tools?\b|['"`]custom['"`]|\btools?(?: of)?(?: type)?[: ]+custom\b/i.test(problem)) {
      return 'customTools';
    }
  }
}

import assert from "node:assert/strict";
import test from "node:test";
import { TOOL_OUTPUT_PREVIEW_BYTES, toolOutputPreview, truncateToolArgs, truncateToolText } from "../src/services/toolOutput.ts";
import { toolBody } from "../src/services/toolOutcome.ts";
import { applyHydratedCardPatches, extractHydratedCardPatches } from "../src/services/cardHydration.ts";

const bytes = (text: string) => new TextEncoder().encode(text).byteLength;

test("tool output preserves small and exactly-at-limit strings", () => {
  for (const text of ["", "ok 中文🚀", "a".repeat(TOOL_OUTPUT_PREVIEW_BYTES)]) {
    assert.deepEqual(truncateToolText(text), { text, truncated: false });
  }
});

test("tool output caps giant ASCII, CJK and emoji at about 100 KiB with an ellipsis", () => {
  for (const unit of ["a", "中", "🚀", "a中🚀"]) {
    const input = unit.repeat(TOOL_OUTPUT_PREVIEW_BYTES + 1);
    const result = truncateToolText(input);
    assert.equal(result.truncated, true);
    assert.ok(bytes(result.text) <= TOOL_OUTPUT_PREVIEW_BYTES);
    assert.ok(result.text.endsWith("\n..."));
    assert.ok(input.startsWith(result.text.slice(0, -4)));
    assert.equal(new TextDecoder("utf-8", { fatal: true }).decode(new TextEncoder().encode(result.text)), result.text,
      "do not split Unicode surrogate pairs in the retained preview");
  }
});

test("tool output bounds a joined content array rather than allowing one budget per block", () => {
  const parts = [
    { type: "text", text: "a".repeat(TOOL_OUTPUT_PREVIEW_BYTES / 2) },
    { type: "image", data: "ignored" },
    { type: "text", text: "b".repeat(TOOL_OUTPUT_PREVIEW_BYTES) },
    { type: "text", text: "NEVER_RETAIN_THIS_TAIL" },
  ];
  const result = toolOutputPreview(parts);
  assert.equal(result.truncated, true);
  assert.ok(bytes(result.text) <= TOOL_OUTPUT_PREVIEW_BYTES);
  assert.ok(result.text.includes("a\nb"));
  assert.ok(result.text.endsWith("\n..."));
  assert.ok(!result.text.includes("NEVER_RETAIN_THIS_TAIL"));
  assert.deepEqual(toolOutputPreview([{ type: "text", text: "" }, { type: "text", text: "ok" }]), { text: "\nok", truncated: false });
  assert.deepEqual(toolOutputPreview(null), { text: "", truncated: false });
});

test("Code Mode copy uses the returned blocks and preserves literal report text", () => {
  const header = "Script completed\nWall time 0.1 seconds\nOutput:\n";
  const output = "\n  " + header + "🚀\nFull output: user text\n";
  const read = (parts: string[], start?: number, toolName = "codemode") => {
    const content = parts.map(text => ({ type: "text", text }));
    const { text, codeModeOutput } = toolBody({ toolName, result: { content, details: { piNCalls: { total: 0, failed: 0 }, piNOutputStart: start } } });
    return codeModeOutput ? text.slice(...codeModeOutput) : text;
  };
  assert.equal(read(["report", output], 7), output);
  assert.equal(read([header, output]), header + "\n" + output, "only an explicit output range can omit body text");
  assert.equal(read([header], header.length), "");
  assert.equal(read([header], 0), header, "filter replaced the body with literal report text");
  assert.equal(read(["literal\nOutput:\n"]), "literal\nOutput:\n");
  assert.equal(read(["Invalid options"]), "Invalid options");
  assert.equal(read([header, output], header.length + 1, "bash"), header + "\n" + output);
});

test("background Code Mode hydration retains only the script body for copying", () => {
  const prefix = "Script completed\nWall time 0.6 seconds\nOutput:\n\n";
  const output = "  你好🚀\n";
  const text = prefix + output + "\n\nFull output: path";
  const details = { backgroundStatus: "completed", piNOutputStart: prefix.length, piNOutputEnd: prefix.length + output.length };
  const row = { id: "script", type: "tool_call", toolCallId: "s", toolName: "codemode", resultOmitted: true } as const;
  const event = { type: "tool_execution_end", toolCallId: "s", result: { content: [{ type: "text", text }], details } };
  const patches = extractHydratedCardPatches(JSON.stringify(event), [row]);
  const [hydrated] = applyHydratedCardPatches([row], patches);
  assert.equal(hydrated.result, text);
  assert.equal(hydrated.result.slice(...hydrated.codeModeOutput!), output);
});

test("tool arguments bound each large value while preserving keys, shape and identity", () => {
  const small = { command: "npm test", nested: { flag: true, list: [1, "ok"] } };
  assert.equal(truncateToolArgs(small).args, small, "small arguments keep their object identity");
  assert.equal(truncateToolArgs(small).truncated, false);
  assert.deepEqual(truncateToolArgs(undefined), { args: undefined, truncated: false });

  const giant = "x".repeat(TOOL_OUTPUT_PREVIEW_BYTES + 1);
  const result = truncateToolArgs({ path: "src/big.ts", content: giant, list: [giant, "keep"] });
  assert.equal(result.truncated, true);
  assert.equal(result.args.path, "src/big.ts");
  assert.equal(result.args.list[1], "keep");
  for (const value of [result.args.content, result.args.list[0]]) {
    assert.ok(bytes(value) <= TOOL_OUTPUT_PREVIEW_BYTES);
    assert.ok(value.endsWith("\n..."));
  }
  assert.ok(!JSON.stringify(result.args).includes("x".repeat(TOOL_OUTPUT_PREVIEW_BYTES + 1)));
});

test("argument truncation preserves literal prototype keys and untouched siblings", () => {
  const args = JSON.parse('{"__proto__":{"literal":true},"nested":{"__proto__":"short"},"list":[{"keep":true}]}');
  args.content = "x".repeat(TOOL_OUTPUT_PREVIEW_BYTES + 1);
  args.nested.__proto__ = args.content;
  Object.freeze(args.list[0]); Object.freeze(args.list);
  Object.freeze(args.nested); Object.freeze(args);
  const { args: bounded, truncated } = truncateToolArgs(args);
  assert.equal(truncated, true);
  assert.equal(Object.getPrototypeOf(bounded), Object.prototype);
  assert.equal(Object.hasOwn(bounded, "__proto__"), true);
  assert.equal(bounded.__proto__, args.__proto__);
  assert.equal(Object.getPrototypeOf(bounded.nested), Object.prototype);
  assert.equal(Object.hasOwn(bounded.nested, "__proto__"), true);
  assert.equal(bounded.nested.__proto__, bounded.content);
  assert.equal(args.nested.__proto__, args.content);
  assert.equal(bounded.list, args.list);
  assert.equal(args.content.length, TOOL_OUTPUT_PREVIEW_BYTES + 1);
  assert.ok(bounded.content.length < args.content.length);
});

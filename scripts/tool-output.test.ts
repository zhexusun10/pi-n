import assert from "node:assert/strict";
import test from "node:test";
import { TOOL_OUTPUT_PREVIEW_BYTES, toolOutputForCopy, toolOutputPreview, truncateToolArgs, truncateToolText } from "../src/services/toolOutput.ts";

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

test("copy strips only Code Mode's execution header and preserves script output verbatim", () => {
  const header = "Script completed\nWall time 0.1 seconds\nOutput:\n";
  const output = "\n  Script completed\n";
  const preview = toolOutputPreview([{ type: "text", text: header }, { type: "text", text: output }]);
  assert.equal(toolOutputForCopy("codemode", preview.text), output);
  assert.equal(toolOutputForCopy("codemode", header), "");
  assert.equal(toolOutputForCopy("codemode", "Script failed\nWall time 1.2 seconds\nOutput:\nScript error:\noops"), "Script error:\noops");
  assert.equal(toolOutputForCopy("codemode", "Script completed\nhello"), "Script completed\nhello");
  assert.equal(toolOutputForCopy("bash", preview.text), preview.text);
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

import assert from "node:assert/strict";
import test from "node:test";
import { parseMessageAttachmentsAndText } from "../src/utils/messageAttachments.ts";
import { formatFileSize } from "../src/utils/attachmentUtils.tsx";
import {
  editedMessageText,
  extractLeadingAttachmentPrefix,
  formatManagedAttachmentDisplayLabel,
  prependAttachmentPrefix,
  truncateRunLabel,
} from "../src/utils/attachmentPath.ts";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EditableUserBubble } from "../src/components/views/ChatBubbles.tsx";
import { prepareImages, prepareSubmission } from "../src/components/ui/prompt-input/prepareSubmission.ts";
import { MAX_TOTAL_INLINE_IMAGE_BASE64_BYTES } from "../src/components/ui/prompt-input/shared.tsx";
import { attachmentTarget } from "../src/features/conversation/domain/composerTarget.ts";

test("attachment upload and deletion keep same-named task and Merger destinations distinct", async () => {
  const target = { runId: "run", node: "merge:worker", executionId: "merger-attempt" };
  const merger = attachmentTarget({ kind: "steer", role: "merger", target });
  assert.deepEqual(merger, { mergerId: target.executionId });
  assert.deepEqual(attachmentTarget({ kind: "continue", target }), merger);
  assert.deepEqual(attachmentTarget({ kind: "steer", role: "task", target }), { node: target.node });
  assert.deepEqual(attachmentTarget({ kind: "intervene", target }), { node: target.node });
  const file = new File(["example"], "note.txt");
  let receipt: unknown;
  await prepareSubmission({
    attachments: [{ attachmentId: "item", file, imagePreview: null }], restoredImages: [],
    target: merger, repository: "/project", runId: target.runId, key: "draft", isCurrent: () => true,
    drafts: { updateAttachment: (_key, _id, patch) => { receipt = patch.uploadedContext; } },
    upload: async (_file, _repo, context) => {
      assert.deepEqual(context, { runId: target.runId, ...merger, attachmentId: "item" });
      return { name: file.name, path: "/external/note.txt" };
    },
  });
  assert.deepEqual(receipt, { repository: "/project", runId: target.runId, ...merger });
});

test("attachment preparation fences late receipts and quotes external mentions", async () => {
  const file = new File(["example"], "a b.txt", { type: "text/plain" });
  const receipts: string[] = [];
  let current = true;
  const options = { attachments: [{ attachmentId: "item", file, imagePreview: null }],
    repository: "/project", runId: "run", target: { node: "task" }, key: "draft", restoredImages: [],
    isCurrent: () => current, drafts: { updateAttachment: (key: string) => { receipts.push(key); } },
    upload: async () => ({ name: file.name, path: "/external/a b.txt" }) };
  const result = await prepareSubmission(options);
  assert.deepEqual(result?.fileMentions, ['@"/external/a b.txt"']);
  assert.deepEqual(result?.externalFiles, [file]);
  const late = prepareSubmission(options);
  current = false;
  assert.equal(await late, undefined);
  assert.deepEqual(receipts, ["draft"]);
});

test("recalled images share the turn budget even when there are no new files to encode", async () => {
  const image = { type: "image" as const, mimeType: "image/png", data: "A".repeat(MAX_TOTAL_INLINE_IMAGE_BASE64_BYTES / 2) };
  const batch = [{ image }, { image }];
  assert.equal((await prepareImages(batch, "run", () => true))?.length, 2);
  await assert.rejects(prepareImages([...batch, { image: { ...image, data: "AAAA" } }], "run", () => true));
});

test("formatFileSize formats attachment and storage sizes", () => {
  assert.equal(formatFileSize(0), "0 B");
  assert.equal(formatFileSize(512), "512 B");
  assert.equal(formatFileSize(1024), "1.0 KB");
  assert.equal(formatFileSize(1536), "1.5 KB");
  assert.equal(formatFileSize(1024 * 1024), "1.0 MB");
  assert.equal(formatFileSize(2.5 * 1024 * 1024), "2.5 MB");
  assert.equal(formatFileSize(1.5 * 2 ** 30), "1.5 GB");
  assert.equal(formatFileSize(2 ** 40), "1.0 TB");
});

test("attachment-like prompt text stays literal, including when metadata is supplied", () => {
  const raw = "完成任务 [附件: AI_Proposal.docx.md]";
  const existingFiles = [{ name: "AI_Proposal.docx.md", size: 2048, type: "file" }];

  const parsed = parseMessageAttachmentsAndText(raw, existingFiles);
  assert.equal(parsed.cleanText, raw);
  assert.equal(parsed.attachments.length, 1);
  assert.equal(parsed.attachments[0].name, "AI_Proposal.docx.md");
  assert.equal(parsed.attachments[0].size, 2048);
});

test("literal filenames, Markdown and file tag examples are not an attachment envelope", () => {
  for (const raw of ["[README.md]", "See [README.md](./README.md)", "[Attachment: example.txt]",
    'Explain <file name="example.txt">sample</file> syntax']) {
    assert.deepEqual(parseMessageAttachmentsAndText(raw), { cleanText: raw, attachments: [], images: [] });
  }
  const raw = '<file name="notes.txt">data</file> Read [notes.txt](./notes.txt)';
  assert.equal(extractLeadingAttachmentPrefix(raw), "");
  assert.deepEqual(parseMessageAttachmentsAndText(raw), { cleanText: raw, attachments: [], images: [] });
});

test("retired markdown attachment syntax stays ordinary message text", () => {
  const raw = `请检查附件
---
### 附件文件: test.py
\`\`\`python
print("hello world")
\`\`\``;

  const parsed = parseMessageAttachmentsAndText(raw);
  assert.equal(parsed.cleanText, raw);
  assert.deepEqual(parsed.attachments, []);
});

test("parseMessageAttachmentsAndText omits image attachment cards when images are present", () => {
  const image = { type: "image" as const, mimeType: "image/png", data: "abc", name: "shot.png" };
  const parsed = parseMessageAttachmentsAndText(
    "inspect this [图片: shot.png]",
    [
      { name: "shot.png", size: 1024, type: "image/png" },
      { name: "diagram.svg", size: 512, type: "image/svg+xml" },
      { name: "notes.txt", size: 128, type: "text/plain" },
    ],
    [image],
  );
  assert.equal(parsed.cleanText, "inspect this [图片: shot.png]");
  assert.deepEqual(parsed.images, [image]);
  assert.deepEqual(parsed.attachments.map(att => att.name), ["diagram.svg", "notes.txt"]);
});

test("parseMessageAttachmentsAndText extracts and strips external managed attachment mentions", () => {
  const path = "/Users/dev/.pi-n/attachment-inputs/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/report.pdf";
  const parsed = parseMessageAttachmentsAndText(`@${path} summarize this report`);
  assert.equal(parsed.cleanText, "summarize this report");
  assert.deepEqual(parsed.attachments, [{ name: "report.pdf", type: "file" }]);

  const quotedPath = "/Users/My User/.pi-n/attachment-inputs/22222222-2222-4222-8222-222222222222/quarterly data.csv";
  const parsedQuoted = parseMessageAttachmentsAndText(`@${JSON.stringify(quotedPath)} check totals`);
  assert.equal(parsedQuoted.cleanText, "check totals");
  assert.deepEqual(parsedQuoted.attachments, [{ name: "quarterly data.csv", type: "file" }]);
});

test("distinct managed files with the same name keep their cards after reload", () => {
  const a = "@/data/attachment-inputs/11111111-1111-4111-8111-111111111111/report.pdf";
  const b = "@/data/attachment-inputs/22222222-2222-4222-8222-222222222222/report.pdf";
  const raw = `${a} Compare with ${b} and recheck ${a}`;
  const file = { name: "report.pdf", type: "file" };
  const local = { ...file, size: 123 };
  assert.deepEqual(parseMessageAttachmentsAndText(raw).attachments, [file, file]);
  assert.deepEqual(parseMessageAttachmentsAndText(raw, [local]).attachments, [local, file]);
  assert.deepEqual(parseMessageAttachmentsAndText(raw, [local, file]).attachments, [local, file]);
});

test("a managed file stays visible alongside a separate inline image", () => {
  const raw = "@/data/attachment-inputs/11111111-1111-4111-8111-111111111111/raw.png";
  const image = { type: "image" as const, mimeType: "image/png", data: "abc", name: "shot.png" };
  const file = { name: "raw.png", type: "application/octet-stream", size: 123 };
  assert.deepEqual(parseMessageAttachmentsAndText(raw, [file], [image]).attachments, [file]);
  assert.deepEqual(parseMessageAttachmentsAndText(raw, [], [image]).attachments, [{ name: "raw.png", type: "image" }]);
});

test("managed mentions inside the body and queued messages render as cards, not storage paths", () => {
  const path = "/data/attachment-inputs/22222222-2222-4222-8222-222222222222/quarterly data.csv";
  const mention = "@" + JSON.stringify(path);
  const raw = `[User message 1]\nSee ${mention} before editing\n\n[User message 2]\nRead [notes.txt](./notes.txt)`;
  const parsed = parseMessageAttachmentsAndText(raw);
  assert.deepEqual(parsed.attachments.map(item => item.name), ["quarterly data.csv"]);
  assert.equal(parsed.cleanText, raw.replace(mention + " ", ""));
  assert.ok(!parsed.cleanText.includes("attachment-inputs"));
});

test("a mixed attachment edit preserves quoted paths once and never rewrites an unchanged payload", () => {
  const dir = "/data/attachment-inputs/22222222-2222-4222-8222-222222222222/";
  const prefix = "@" + dir + "start.pdf";
  const inline = "@" + JSON.stringify(dir + 'a "quoted" file.csv');
  const raw = `${prefix} Read ${inline} before reviewing`;
  const { cleanText } = parseMessageAttachmentsAndText(raw);
  assert.equal(cleanText, "Read before reviewing");
  assert.equal(editedMessageText(raw, cleanText, cleanText), raw);
  assert.equal(editedMessageText(raw, cleanText, raw), raw);
  assert.equal(editedMessageText(raw, cleanText, "Recheck"), `${prefix} ${inline} Recheck`);
});

test("extractLeadingAttachmentPrefix returns empty string for plain indented text without attachments", () => {
  assert.equal(extractLeadingAttachmentPrefix("   indented prompt"), "");
  assert.equal(extractLeadingAttachmentPrefix("\n\tplain text"), "");
  const path = "/Users/dev/.pi-n/attachment-inputs/22222222-2222-4222-8222-222222222222/report.pdf";
  assert.equal(extractLeadingAttachmentPrefix(`@${path} follow up`), `@${path} `);
  assert.equal(extractLeadingAttachmentPrefix(`  @${path}\n\nfollow up`), `  @${path}\n\n`);
});

test("prependAttachmentPrefix inserts a separator when editing file-only messages", () => {
  const barePath = "/Users/dev/.pi-n/attachment-inputs/22222222-2222-4222-8222-222222222222/report.pdf";
  const barePrefix = extractLeadingAttachmentPrefix(`@${barePath}`);
  assert.equal(barePrefix, `@${barePath}`);
  assert.equal(prependAttachmentPrefix(barePrefix, ""), `@${barePath}`);
  assert.equal(prependAttachmentPrefix(barePrefix, "summarize this"), `@${barePath} summarize this`);

  const quotedPath = "/Users/My User/.pi-n/attachment-inputs/22222222-2222-4222-8222-222222222222/my report.pdf";
  const quotedPrefix = extractLeadingAttachmentPrefix(`@${JSON.stringify(quotedPath)}`);
  assert.equal(prependAttachmentPrefix(quotedPrefix, "check totals"), `@${JSON.stringify(quotedPath)} check totals`);

  // Already-delimited prefixes preserve their existing whitespace.
  assert.equal(prependAttachmentPrefix(`@${barePath} `, "edited"), `@${barePath} edited`);
  assert.equal(prependAttachmentPrefix(`@${barePath}\n\n`, "edited"), `@${barePath}\n\nedited`);
});

test("formatManagedAttachmentDisplayLabel hides internal paths and falls back to filenames", () => {
  const pathA = "/Users/dev/.pi-n/attachment-inputs/22222222-2222-4222-8222-222222222222/report.pdf";
  const pathB = "/Users/dev/.pi-n/attachment-inputs/33333333-3333-4333-8333-333333333333/data.csv";
  assert.equal(formatManagedAttachmentDisplayLabel(`@${pathA} Summarize Q4`), "Summarize Q4");
  assert.equal(formatManagedAttachmentDisplayLabel(`@${pathA}`), "report.pdf");
  assert.equal(formatManagedAttachmentDisplayLabel(`@${pathA} @${pathB}`), "report.pdf, data.csv");
  assert.equal(formatManagedAttachmentDisplayLabel("Plain goal title"), "Plain goal title");

  const huge = "error line\n".repeat(50_000);
  const display = formatManagedAttachmentDisplayLabel(huge);
  assert.ok(display.length <= 241);
  assert.ok(display.endsWith("…"));
  const stored = truncateRunLabel(huge);
  assert.ok(stored.length <= 513);
  assert.ok(stored.endsWith("…"));
  assert.equal(truncateRunLabel("中😀文🚀标题", 4), "中😀文🚀…");
  assert.equal(truncateRunLabel("😀🚀", 2), "😀🚀", "exactly fitting characters need no ellipsis");
  assert.equal(formatManagedAttachmentDisplayLabel("a".repeat(239) + "😀尾"), "a".repeat(239) + "😀…");
});

test("EditableUserBubble collapses oversized pasted user messages into a bounded preview", () => {
  const huge = `Header prompt\n${"error: No space left on device\n".repeat(5_000)}`;
  const html = renderToStaticMarkup(React.createElement(EditableUserBubble, {
    text: huge,
    editing: false,
    draft: "",
    onDraftChange: () => {},
    onCancel: () => {},
    onSend: () => {},
  }));
  assert.ok(html.includes("Header prompt"));
  assert.ok(html.includes("chat-bubble-user-expand-btn"));
  assert.ok(html.length < 20_000, `expected bounded rendered HTML, got ${html.length}`);
});

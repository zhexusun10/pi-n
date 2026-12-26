import assert from "node:assert/strict";
import test from "node:test";
import { registerFrontendAudit, deferred, waitFor } from "./fixtures/frontend-audit-ui.mjs";

const { fixture } = registerFrontendAudit(import.meta.url);

test("attachments stay local until Send and retries reuse only their own managed upload", { timeout: 30_000 }, async () => {
  const writes = [], deletes = [];
  const path = "/data/attachment-inputs/00000000-0000-4000-8000-000000000002/original.txt";
  const { context, page, errors } = await fixture("prompt", async (route, command, body) => {
    if (command === "delete_workspace_attachment") deletes.push(body);
    if (command !== "write_workspace_attachment") return false;
    writes.push(body);
    await route.fulfill({ json: { result: { name: "original.txt", path } } });
    return true;
  });
  try {
    const file = { name: "original.txt", mimeType: "text/plain", buffer: Buffer.from("attachment bytes") };
    const input = page.locator("textarea");
    await input.fill("Keep the original");
    await page.locator('input[type="file"]').setInputFiles(file);
    await page.locator(".prompt-box-file-badge").waitFor();
    await page.getByRole("button", { name: "Remove file", exact: true }).click();
    assert.deepEqual(writes, []); assert.deepEqual(deletes, []);
    await page.locator('input[type="file"]').setInputFiles(file);
    await page.evaluate(() => { window.audit.deferSubmit = true; });
    await input.press("Enter");
    await page.waitForFunction(() => window.audit.submissions === 1);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].repository, "/a");
    assert.equal(writes[0].filename, "original.txt");
    assert.equal(await page.evaluate(() => window.audit.lastMessage), `@${path} Keep the original`);
    await page.evaluate(() => window.audit.resolve(false));
    await page.waitForFunction(() => !document.querySelector("textarea").disabled);
    assert.equal(await input.inputValue(), "Keep the original");
    assert.equal(await page.locator(".prompt-box-file-badge").count(), 1);
    await input.press("Enter");
    await page.waitForFunction(() => window.audit.submissions === 2);
    assert.equal(writes.length, 2, "each retry revalidates the backend's current target");
    assert.equal(writes[1].attachmentId, writes[0].attachmentId, "the same pending file keeps its idempotency key");
    assert.match(writes[0].attachmentId, /^[0-9a-f-]{36}$/);
    await page.evaluate(() => window.audit.resolve(true));
    await page.waitForFunction(() => window.audit.value === "");
    await page.locator(".prompt-box-file-badge").waitFor({ state: "detached" });
    assert.equal(await page.locator(".prompt-box-file-badge").count(), 0);
    assert.deepEqual(deletes, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("raster images travel inline without disk upload while SVG files use external attachment storage", { timeout: 30_000 }, async () => {
  const writes = [];
  const svgPath = "/data/attachment-inputs/00000000-0000-4000-8000-000000000004/diagram.svg";
  const { context, page, errors } = await fixture("prompt", async (route, command, body) => {
    if (command !== "write_workspace_attachment") return false;
    writes.push(body);
    await route.fulfill({ json: { result: { name: body.filename, path: svgPath } } });
    return true;
  });
  try {
    const input = page.locator("textarea");
    await input.fill("Inspect raster");
    await page.locator('input[type="file"]').setInputFiles({
      name: "shot.png",
      mimeType: "image/png",
      buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"),
    });
    await input.press("Enter");
    await page.waitForFunction(() => window.audit.submissions === 1);
    assert.equal(writes.length, 0, "PNG images must not upload to disk");
    assert.equal(await page.evaluate(() => window.audit.lastMessage), "Inspect raster");

    await input.fill("Edit vector");
    await page.locator('input[type="file"]').setInputFiles({
      name: "diagram.svg",
      mimeType: "image/svg+xml",
      buffer: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"),
    });
    await input.press("Enter");
    await page.waitForFunction(() => window.audit.submissions === 2);
    assert.equal(writes.length, 1, "SVG files must use external attachment storage instead of vision image RPC");
    assert.equal(writes[0].filename, "diagram.svg");
    assert.equal(await page.evaluate(() => window.audit.lastMessage), `@${svgPath} Edit vector`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("attachment upload failure retains the draft and file and never submits a missing path", { timeout: 30_000 }, async () => {
  let writes = 0;
  const { context, page, errors } = await fixture("prompt", async (route, command) => {
    if (command !== "write_workspace_attachment") return false;
    writes++;
    await route.fulfill({ status: 400, json: { error: "Attachment workspace directory is unavailable" } });
    return true;
  });
  try {
    const input = page.locator("textarea");
    await input.fill("Keep this draft");
    await page.locator('input[type="file"]').setInputFiles({ name: "fixture.txt", mimeType: "text/plain", buffer: Buffer.from("fixture") });
    assert.equal(writes, 0);
    await input.press("Enter");
    await page.getByRole("alert").filter({ hasText: "Attachment workspace directory is unavailable" }).waitFor();
    assert.equal(await page.locator('.prompt-box-container [role="alert"]').count(), 0);
    assert.equal(writes, 1);
    assert.equal(await page.evaluate(() => window.audit.submissions ?? 0), 0);
    assert.equal(await input.inputValue(), "Keep this draft");
    assert.equal(await page.locator(".prompt-box-file-badge").count(), 1);
    assert.equal(await input.isDisabled(), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("an older backend is rejected before a legacy upload can overwrite a project basename", { timeout: 30_000 }, async () => {
  const calls = [];
  let original = "uncommitted project content";
  const { context, page, errors } = await fixture("prompt", async (route, command) => {
    calls.push(command);
    if (command === "write_workspace_file") {
      original = "destructive legacy upload";
      await route.fulfill({ json: { result: { name: "original.txt", path: "original.txt" } } });
      return true;
    }
    if (command === "write_workspace_attachment") {
      await route.fulfill({ status: 400, json: { error: "Unknown command" } });
      return true;
    }
    return false;
  });
  try {
    const input = page.locator("textarea");
    await input.fill("Keep my draft");
    await page.locator('input[type="file"]').setInputFiles({ name: "original.txt", mimeType: "text/plain", buffer: Buffer.from("attachment") });
    await input.press("Enter");
    await page.getByRole("alert").filter({ hasText: "Update the backend" }).waitFor();
    assert.deepEqual(calls, ["write_workspace_attachment"]);
    assert.equal(original, "uncommitted project content");
    assert.equal(await input.inputValue(), "Keep my draft");
    assert.equal(await page.locator(".prompt-box-file-badge").count(), 1);
    assert.equal(await page.evaluate(() => window.audit.submissions ?? 0), 0);
    assert.equal(await input.isDisabled(), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("late attachment uploads cannot submit into a newly selected workspace", { timeout: 30_000 }, async () => {
  const gate = deferred();
  let requested = false;
  const { context, page, errors } = await fixture("prompt", async (route, command) => {
    if (command !== "write_workspace_attachment") return false;
    requested = true;
    await gate.promise;
    await route.fulfill({ json: { result: { name: "fixture.txt", path: "/data/attachment-inputs/00000000-0000-4000-8000-000000000003/fixture.txt" } } });
    return true;
  });
  try {
    const input = page.locator("textarea");
    await input.fill("Old workspace draft");
    await page.locator('input[type="file"]').setInputFiles({ name: "fixture.txt", mimeType: "text/plain", buffer: Buffer.from("fixture") });
    await input.press("Enter"); await waitFor(() => requested);
    await page.evaluate(() => window.audit.switchRepository());
    await input.fill("New workspace draft");
    gate.resolve(); await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => window.audit.submissions ?? 0), 0);
    assert.equal(await input.inputValue(), "New workspace draft");
    await page.locator(".prompt-box-file-badge").waitFor({ state: "detached" });
    assert.equal(await page.locator(".prompt-box-file-badge").count(), 0);
    assert.equal(await input.isDisabled(), false);
    assert.deepEqual(errors, []);
  } finally { gate.resolve(); await context.close(); }
});

test("unreadable attachments retain the draft and file instead of sending an incomplete message", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("prompt");
  try {
    const input = page.locator("textarea");
    await input.fill("Keep this draft");
    await page.evaluate(() => {
      File.prototype.text = () => Promise.reject(new Error("Unreadable fixture"));
      FileReader.prototype.readAsText = () => { throw new Error("Unreadable fixture"); };
      FileReader.prototype.readAsDataURL = () => { throw new Error("Unreadable fixture"); };
      document.querySelector("textarea").dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData: new DataTransfer() }));
    });
    assert.equal(await page.evaluate(() => window.audit.pastes), 1);
    await page.locator('input[type="file"]').setInputFiles({ name: "fixture.txt", mimeType: "text/plain", buffer: Buffer.from("test") });
    await input.press("Enter");
    await page.getByRole("alert", { name: "" }).filter({ hasText: "attachment could not be read" }).waitFor();
    assert.equal(await input.inputValue(), "Keep this draft");
    assert.equal(await page.locator(".prompt-box-file-badge").count(), 1);
    assert.equal(await input.isDisabled(), false);
    assert.equal(await page.evaluate(() => window.audit.submissions ?? 0), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

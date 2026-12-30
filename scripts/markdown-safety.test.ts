import assert from "node:assert/strict";
import { workspaceImagePath } from "../src/services/workspaceImages.ts";
import test from "node:test";
import { renderMarkdownDocument, sanitizeHtml, StreamingMarkdownCache, visibleAssistantText } from "../src/services/streamingMarkdown.ts";
import { fileReference, proseFileReferences } from "../src/services/markdownFileReferences.ts";

// Run before any other view can initialize Marked's shared lexer.
test("the first assistant delta renders bold without warming up another Markdown view", () => {
  const cache = new StreamingMarkdownCache(true);
  const label = "<p>这是<strong>结论：</strong>";
  for (const suffix of ["", "*", "**"]) {
    assert.equal(cache.render("这是**结论：" + suffix, true), label + "</p>\n");
  }
  const source = "这是**结论：**建议查看 https://example.org/a。";
  const live = cache.render(source, true);
  assert.ok(live.startsWith(label + "建议查看 "));
  assert.match(live, /href="https:\/\/example.org\/a"/);
  assert.equal(live, cache.render(source, false));
});

test("Markdown documents resolve local targets beside the file and sanitize untrusted HTML", () => {
  const html = renderMarkdownDocument([
    "\uFEFF# Guide", "soft", "wrap", "",
    "![logo](../images/logo.png) [Source](./code.ts#L7)", "",
    '<a href="https://example.org" data-file-path="forged.md" onclick="evil()">web</a>',
    '<a href="javascript:evil()">unsafe</a><script>evil()</script>',
  ].join("\n"), "docs/阅读 100%/Guide.md");
  assert.match(html, /<h1>Guide<\/h1>/);
  assert.match(html, /soft\nwrap/);
  assert.match(html, /data-workspace-path="docs\/images\/logo.png"/);
  assert.match(html, /data-file-path="docs\/阅读 100%\/code.ts" data-file-line="7"/);
  assert.match(html, /href="https:\/\/example.org" target="_blank" rel="noopener noreferrer"/);
  assert.doesNotMatch(html, /evil|forged|<script|href="\.\//);
  assert.doesNotMatch(renderMarkdownDocument("[Escape](../../escape.md)", "docs/Guide.md"), /data-file-path|href=/);
});

test("Assistant completion markers stay hidden during streaming and replay, except in examples", () => {
  const marker = "<promise>task_complete</promise>";
  for (const signal of [marker, "<ACCEPT>", "<FEEDBACK>"]) {
    for (let n = 1; n <= signal.length; n++) {
      assert.equal(visibleAssistantText(`Done\n\n${signal.slice(0, n)}`, true), "Done");
    }
    assert.equal(visibleAssistantText(`Example: ${signal}`), `Example: ${signal}`);
  }
  assert.equal(visibleAssistantText(`Done\r\n  ${marker}\n`), "Done");
  assert.equal(visibleAssistantText(`Done\r${marker}`), "Done");
  for (const prefix of ["- ```html\n  ", "1. Example\n   ~~~\n   ", "<div>\n```html\n"]) {
    assert.equal(visibleAssistantText(prefix + marker.slice(0, 8), true), prefix + marker.slice(0, 8));
    assert.equal(visibleAssistantText(prefix + marker), prefix + marker);
  }
  assert.equal(visibleAssistantText(`- \`\`\`\n  example\n  \`\`\`\n${marker}`), "- ```\n  example\n  ```");
  assert.equal(visibleAssistantText(marker), "");
  assert.equal(visibleAssistantText("<promise>"), "<promise>");
  for (const text of [`Example: ${marker}`, `${marker}\nMore`, `~~~html\n${marker}`, "```\n" + marker, `    ${marker}`, "<promise>other</promise>"]) {
    assert.equal(visibleAssistantText(text, true), text);
    assert.equal(visibleAssistantText(text), text);
  }
});

test("Assistant HTML is literal without disabling Markdown or changing other views", () => {
  const cache = new StreamingMarkdownCache(true);
  const attributes = '<a href="https://example.org/">x</a> <span title="![x](chart.png)">';
  for (let n = 1; n <= attributes.length; n++) {
    assert.doesNotMatch(cache.render(attributes.slice(0, n), true), /<(?:a|img)\b/);
  }
  const source = '<div>Hello</div>\n\n**示例** <button>提交</button>\n\n<script>alert(1)</script>';
  for (let n = 1; n <= source.length; n++) {
    assert.doesNotMatch(cache.render(source.slice(0, n), true), /<(?:script|div|button)\b/);
  }
  for (const streaming of [true, false]) {
    const html = cache.render(source, streaming);
    assert.match(html, /&lt;div&gt;Hello&lt;\/div&gt;/);
    assert.match(html, /<strong>示例<\/strong> &lt;button&gt;提交&lt;\/button&gt;/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    const tags = cache.render('<a href="https://example.org/">x</a> <span title="**label**">y</span>', streaming);
    assert.equal(tags, '<p>&lt;a href="https://example.org/"&gt;x&lt;/a&gt; &lt;span title="**label**"&gt;y&lt;/span&gt;</p>\n');
    assert.match(cache.render("<https://example.org/>", streaming), /<a href="https:\/\/example.org\/"/);
  }
  assert.match(new StreamingMarkdownCache().render('<div>Hello</div>', false), /<div>Hello<\/div>/);
});

test("Assistant Markdown keeps strikethrough in quoted edits during streaming and replay", () => {
  const cache = new StreamingMarkdownCache(true);
  const source = [
    "> Changing tasks~~, isolatedWorkspace~~ or inputs.",
    ">",
    "> Resume with ~~the completed workspace and ~~feedback.",
    ">",
    "> Returns status ~~and **isolatedWorkspace**~~ by default.",
  ].join("\n");
  for (const streaming of [true, false]) {
    const html = cache.render(source, streaming);
    assert.ok(html.includes("tasks<del>, isolatedWorkspace</del> or inputs."));
    assert.ok(html.includes("with <del>the completed workspace and </del>feedback."));
    assert.ok(html.includes("status <del>and <strong>isolatedWorkspace</strong></del> by default."));
    assert.equal(cache.render("`~~code~~` <del>literal</del>", streaming),
      "<p><code>~~code~~</code> &lt;del&gt;literal&lt;/del&gt;</p>\n");
    assert.equal(cache.render("~~unfinished ~~valid~~", streaming), "<p>~~unfinished <del>valid</del></p>\n");
  }
  assert.equal(sanitizeHtml('<del onclick="evil()">old</del>'), "<del>old</del>");
});

const attacks = [
  '<img src="x" onerror="window.pwned=1">',
  '<svg onload="window.pwned=1"><a xlink:href="javascript:alert(1)">x</a></svg>',
  '<math><mtext><img src=x onerror="window.pwned=1"></mtext></math>',
  '<iframe srcdoc="<script>window.pwned=1</script>"></iframe>',
  '<object data="data:text/html,evil"></object><embed src="evil">',
  '<a href="javascript:alert(1)">link</a>',
  '<a href="&#x6a;avascript:alert(1)">link</a>',
  '<a href="java&#x09;script:alert(1)">link</a>',
  '<a href="data:text/html,evil">link</a>',
  '<img src="data:image/svg+xml,evil"><div style="background:url(javascript:evil)" onclick="evil()">x</div>',
  '<form action="/api/control"><button formaction="javascript:evil()">x</button></form>',
];

test("Markdown allowlist rejects executable markup, encoded URLs and event handlers", () => {
  for (const input of attacks) {
    const output = sanitizeHtml(input);
    assert.doesNotMatch(output, /<\/?(?:script|iframe|object|embed|svg|math|form|button)\b/i, input);
    assert.doesNotMatch(output, /\s(?:on\w+|style|srcdoc|action|formaction)\s*=/i, input);
    assert.doesNotMatch(output, /(?:href|src)\s*=\s*["'](?:javascript:|data:)/i, input);
  }
});

test("Markdown streaming prefixes and replay remain sanitized", () => {
  for (const input of attacks) {
    const cache = new StreamingMarkdownCache();
    for (let end = 0; end <= input.length; end++) {
      assert.doesNotMatch(cache.render(input.slice(0, end), true), /<[^>]*\s(?:onerror|onload|onclick|onfocus)\s*=/i);
    }
    assert.doesNotMatch(cache.render(input, false), /<[^>]*\s(?:onerror|onload|onclick|onfocus)\s*=/i);
  }
});

test("Markdown allowlist preserves useful formatting, code, links, images and inert task lists", () => {
  const cache = new StreamingMarkdownCache();
  const output = cache.render('# 标题\n\n[Docs](https://example.test/docs)\n\n![图](https://example.test/a.png)\n\n```ts\nconst html = "<script>";\n```\n\n- [x] done\n- [ ] todo\n\n| a | b |\n|:-|--:|\n| 1 | 2 |\n', false);
  assert.match(output, /<h1>标题<\/h1>/);
  assert.match(output, /href="https:\/\/example.test\/docs"/);
  assert.match(output, /src="https:\/\/example.test\/a.png"/);
  assert.match(output, /class="language-ts"/);
  assert.match(output, /&lt;script&gt;/);
  assert.match(output, /<table>/);
  assert.match(output, /type="checkbox" disabled checked/);
  assert.match(output, /type="checkbox" disabled/);
  assert.equal(sanitizeHtml('<input type="text" autofocus onfocus="evil()">'), '<input type="checkbox" disabled />');
});

test("local references preserve POSIX backslashes and don't manufacture drive mounts", () => {
  for (const path of ["/Repo/资料 [1]/A\\B.md", "src/Name\\file.md", "/c/a\\file.md"]) {
    assert.deepEqual(fileReference(path, true), { path });
    const image = path.replace(".md", ".png");
    assert.equal(workspaceImagePath(image), image);
  }
  for (const path of ["src\\..\\secret.md", "src\\.git\\secret.md", "\\outside.md"]) {
    assert.equal(fileReference(path, true), undefined);
    assert.equal(workspaceImagePath(path.replace(".md", ".png")), undefined);
  }
});

test("Workspace and local Markdown images stay inert until resolved by their conversation", () => {
  const cache = new StreamingMarkdownCache();
  const markdown = '![截图](artifacts/user-preview-current/screenshots/01-main-menu.png)\n\n'
    + '![中文](<./artifacts/中文 space/截图.png>)\n\n'
    + '![工作区临时](.tmp/card-preview.png)\n\n'
    + '![工作区外相对](../outside/card-preview.png)\n\n'
    + '![主目录](~/Desktop/card-preview.png)\n\n'
    + '![绝对路径](/Users/demo/Desktop/card-preview.png)\n\n'
    + '![Windows](<C:\\Users\\demo\\card-preview.png>)\n\n'
    + '![系统临时](/tmp/compacted-card-preview.png)\n\n'
    + '![macOS 临时](/private/tmp/sub/card-preview.png)\n\n'
    + '![文件协议临时](file:///tmp/中文%20space/截图.png)\n\n'
    + '![文件协议外路径](file:///Users/demo/shot.png)\n\n'
    + '![文件协议Windows](file:///C:/Users/demo/shot.png)';
  for (const streaming of [true, false]) {
    const output = cache.render(markdown, streaming);
    assert.match(output, /data-workspace-path="artifacts\/user-preview-current\/screenshots\/01-main-menu\.png"/);
    assert.match(output, /data-workspace-path="artifacts\/中文 space\/截图\.png"/);
    assert.match(output, /data-workspace-path="\.tmp\/card-preview\.png"/);
    assert.match(output, /data-workspace-path="\.\.\/outside\/card-preview\.png"/);
    assert.match(output, /data-workspace-path="~\/Desktop\/card-preview\.png"/);
    assert.match(output, /data-workspace-path="\/Users\/demo\/Desktop\/card-preview\.png"/);
    assert.match(output, /data-workspace-path="C:\/Users\/demo\/card-preview\.png"/);
    assert.match(output, /data-workspace-path="\/tmp\/compacted-card-preview\.png"/);
    assert.match(output, /data-workspace-path="\/tmp\/sub\/card-preview\.png"/);
    assert.match(output, /data-workspace-path="\/tmp\/中文 space\/截图\.png"/);
    assert.match(output, /data-workspace-path="\/Users\/demo\/shot\.png"/);
    assert.match(output, /data-workspace-path="C:\/Users\/demo\/shot\.png"/);
    assert.doesNotMatch(output, /\ssrc=/, "local paths must not generate browser GETs");
  }
  const pngDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
  const inlineImg = sanitizeHtml(`<img src="${pngDataUrl}" alt="inline">`);
  assert.match(inlineImg, /src="data:image\/png;base64,iVBORw0/);
  assert.doesNotMatch(inlineImg, /data-workspace-path/);

  for (const src of ['/api/control', '/api/get_workspace_image', '/', '~', '~/', 'C:/', '..',
    '/tmp/', '/tmp/../etc/passwd', '/tmp/%2e%2e/etc/passwd', '/tmp//preview.png',
    '/tmp/.git/a.png', '/tmp/.pi-n/a.png', 'file://evil.test/tmp/a.png', '//tmp/a.png',
    '\\tmp\\a.png', 'image.png:stream', '//evil.test/image.png', 'data:image/svg+xml,evil',
    'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', 'data:text/html;base64,PGI+eDwvYj4=',
    'blob:https://example.test/forged', '.git/image.png', '.pi-n/image.png']) {
    const output = sanitizeHtml(`<img src="${src}" data-workspace-path="forged.png" onerror="evil()" alt="preview">`);
    assert.doesNotMatch(output, /<img|data-workspace-path|\ssrc=|onerror/, src);
  }
  assert.equal(sanitizeHtml('<img data-workspace-path="forged.png" alt="preview">'), '<span>preview</span>');
});

test("Local image links and parenthesized paths preview below the original prose", () => {
  const path = ".tmp/user-bubble-hover-final.png";
  const caption = `查看实际效果截图（${path}）`;
  for (const source of [caption, `[查看实际效果截图](${path})`]) {
    const cache = new StreamingMarkdownCache();
    assert.doesNotMatch(cache.render(source.slice(0, -1), true), /<img/);
    for (const streaming of [true, false]) {
      const html = cache.render(`${source}。`, streaming);
      assert.ok(html.includes(`${caption}。<img`));
      assert.ok(html.includes(`data-workspace-path="${path}"`));
      assert.doesNotMatch(html, /\s(?:src|href)=/);
    }
  }
  const cache = new StreamingMarkdownCache();
  const list = cache.render('- Screenshot (./shots/one.PNG)\n- [Second](<shots/中文 two.webp>)', false);
  assert.match(list, /data-workspace-path="shots\/one.PNG"/);
  assert.match(list, /data-workspace-path="shots\/中文 two.webp"/);
  for (const source of [
    `[![截图](${path})](${path})`,
    `[截图](${path}) [![截图](${path})](https://example.org/)`,
    `[**![截图](${path})**](${path})`,
  ]) assert.equal(cache.render(source, false).match(/<img/g)?.length, 1, source);
});

test("Image mentions leave code, ordinary paths, web links and rejected targets alone", () => {
  const cache = new StreamingMarkdownCache();
  const html = cache.render([
    '`截图（.tmp/a.png）`', '```md\n[截图](.tmp/a.png)\n```', '<code>截图（.tmp/a.png）</code>',
    '<code>[截图](.tmp/a.png)</code>', '<code>**[截图](.tmp/a.png)**</code>',
    '说明（docs/file.md）', '[remote](https://example.org/a.png)', '截图（//host/a.png）',
    '[hidden](.git/a.png)', '截图（/api/a.png）', '截图（javascript:a.png）',
  ].join('\n\n'), false);
  assert.doesNotMatch(html, /<img|data-workspace-path/);
  assert.ok(html.includes('href="https://example.org/a.png"'));
  const mixed = cache.render('<code>[sample](ignored.png)</code> [preview](visible.png)', false);
  assert.doesNotMatch(mixed, /data-workspace-path="ignored.png"/);
  assert.match(mixed, /data-workspace-path="visible.png"/);
});

test("Markdown links open outside the app and cannot be retargeted by model HTML", () => {
  const cache = new StreamingMarkdownCache();
  const output = cache.render('[文档](https://example.com/docs "标题") and [local](/workspace/file.md)', false);
  assert.match(output, /<a href="https:\/\/example.com\/docs" title="标题" target="_blank" rel="noopener noreferrer">文档<\/a>/);
  // A workspace path is not a URL: rendering it as an anchor would navigate the
  // Pi^n tab (and drop the Run), so it degrades to plain text with the path.
  assert.doesNotMatch(output, /<a href="\/workspace\/file.md"/);
  // Latin link text keeps ASCII parentheses; CJK prose gets the full-width pair.
  assert.match(output, /local\(\/workspace\/file\.md\)/);
  assert.equal(sanitizeHtml('<a href="https://example.com" target="_self" rel="opener">x</a>'),
    '<a href="https://example.com" target="_blank" rel="noopener noreferrer">x</a>');
});

test("assistant file previews retain inert targets, including streamed table rows, but not arbitrary hrefs", () => {
  const cache = new StreamingMarkdownCache(true, true);
  const table = "| File |\n|---|\n| [main](src/main.rs#L7) |\n";
  cache.render(table, true);
  const source = table + "| [`guide.md`](docs/%E4%B8%AD%E6%96%87%20guide.md:42) |";
  const live = cache.render(source, true);
  assert.equal(cache.stats.tailUpdates, 1);
  assert.equal(live, cache.render(source, false));
  assert.match(live, /data-file-ref="src\/main.rs#L7"/);
  assert.match(live, /data-file-ref="docs\/%E4%B8%AD%E6%96%87%20guide.md:42"/);
  assert.doesNotMatch(live, /href=/);
  assert.equal(sanitizeHtml('<span data-file-ref="secret.ts">forged</span>'), '<span>forged</span>');
  for (const target of ["//server/x.ts", "file://server/x.ts", "javascript:foo.ts", "..%2Fx.ts", "src/.git/config.ts",
    "src/.pi-n/state.json", "~/../secret.md", "~//tmp/report.md", "src/app.ts#L0", "a%00b.ts", "https://example.org/a.ts", "shot.png"]) {
    assert.doesNotMatch(cache.render(`[link](${target})`, false), /<span data-file-ref=/, target);
  }
  assert.deepEqual(fileReference("file:///C:/work/src/app.ts#L538C1-L541", true), { path: "C:/work/src/app.ts", line: 538 });
  assert.deepEqual(fileReference("docs/%E4%B8%AD%E6%96%87%20guide.md:42:3", true), { path: "docs/中文 guide.md", line: 42 });
  assert.match(cache.render("[报告](file:///tmp/report.md#L2)", false), /data-file-ref="file:\/\/\/tmp\/report.md#L2"/);
  assert.deepEqual(fileReference("~/Desktop/report.md:42"), { path: "~/Desktop/report.md", line: 42 });
  assert.deepEqual([...proseFileReferences("输出：/tmp/result.log、~/Desktop/report.md")].map(match => match.reference),
    [{ path: "/tmp/result.log" }, { path: "~/Desktop/report.md" }]);
  const text = "参考：src/foo.rs:7、App.tsx (line 538)，见 README.md。Node.js v1.2.3 https://a.test/b.ts ../foo.ts";
  assert.deepEqual([...proseFileReferences(text)].map(match => match.reference), [
    { path: "src/foo.rs", line: 7 }, { path: "App.tsx", line: 538 }, { path: "README.md" },
  ]);
});

test("Windows relative references retain their spelling and location for the host", () => {
  const path = ".\\src\\中文 guide.ts";
  const cache = new StreamingMarkdownCache(true, true);
  const html = cache.render("[源码](<" + path + "#L42>)", false);
  assert.ok(html.includes('data-file-ref="' + path + '#L42"'));
  assert.doesNotMatch(html, /href=/);
  assert.deepEqual(fileReference(path + "#L42", true), { path, line: 42 });
  assert.deepEqual([...proseFileReferences("见 .\\src\\应用.ts:7。")].map(link => link.reference),
    [{ path: ".\\src\\应用.ts", line: 7 }]);
  assert.deepEqual(fileReference(".\\src\\Dockerfile"), { path: ".\\src\\Dockerfile" });
  for (const unsafe of [".\\..\\outside.ts", ".\\.git\\config.ts", ".\\.pi-n\\state.json", ".\\C:\\outside.ts",
    ".\\src\\..\\file.ts", ".\\.\\file.ts", "./.\\file.ts", ".%5C..%5Coutside.ts",
    ".\\\\server\\share\\file.ts", ".\\/outside.ts", "\\\\server\\share\\file.ts", "\\\\?\\C:\\file.ts"]) {
    assert.equal(fileReference(unsafe, true), undefined, unsafe);
    assert.equal(fileReference(unsafe), undefined, unsafe);
  }
});

test("Windows code spans allow spaces inside relative paths but not command prefixes", () => {
  for (const path of ["src\\中文 guide.ts", ".\\src\\中文 guide.ts", "src\\my docs/说明.md"]) {
    assert.deepEqual(fileReference(path + ":7:3"), { path, line: 7 });
  }
  assert.equal(fileReference("cat src\\guide.ts"), undefined);
  assert.equal(fileReference(".\\build.ps1 src\\guide.ts"), undefined);
});

test("prose previews preserve Unicode paths and never link a rejected path's suffix", () => {
  const text = "参见~/Desktop/报告.md和/tmp/结果/report.md:42，另见 C:\\输出\\log.txt。";
  const links = [...proseFileReferences(text)];
  assert.deepEqual(links.map(link => link.reference), [
    { path: "~/Desktop/报告.md" }, { path: "/tmp/结果/report.md", line: 42 }, { path: "C:/输出/log.txt" },
  ]);
  for (const { value, index } of links) assert.equal(text.slice(index, index + value.length), value);
  for (const target of ["https://example.org/报告/file.md", "~/报告/../README.md", "/tmp/中文/.git/info.txt"]) {
    assert.deepEqual([...proseFileReferences(target)], [], target);
  }
});

test("Workspace paths degrade to readable text and raw-HTML paths stay inert", () => {
  const cache = new StreamingMarkdownCache();
  const output = cache.render('[下一步探索文档](docs/strategy_exploration_next_steps.md)\n\n'
    + '[`reports/a.md`](../reports/a.md)\n\n[跳转](#section-1)\n\n[mail](mailto:a@b.test)', false);
  assert.match(output, /下一步探索文档（docs\/strategy_exploration_next_steps\.md）/);
  assert.match(output, /<code>reports\/a\.md<\/code>\(\.\.\/reports\/a\.md\)/);
  assert.match(output, /<a href="#section-1">跳转<\/a>/);
  assert.match(output, /<a href="mailto:a@b\.test">mail<\/a>/);
  assert.doesNotMatch(output, /href="docs\/|href="\.\.\/reports/);
  // Raw model HTML cannot reintroduce the same navigation, and it keeps no
  // link styling either: only the text survives.
  assert.equal(sanitizeHtml('<a href="docs/x.md">x</a>'), '<span>x</span>');
});

test("Chinese bold punctuation survives streaming, nested formatting and adjacent labels", () => {
  const cache = new StreamingMarkdownCache();
  const source = [
    "**结论：**建议保留，**风险（高）**需要确认。",
    "问题是**「权限不足」**导致的。请检查**`src/app.ts`**和**[说明](docs/a.md)**后重试。",
    "- **状态：**API 正常\n- **包含 *斜体*：**测试成功\n- 结果：**好**，**完成🎉**继续。",
  ].join("\n\n");
  for (let i = 1; i < source.length; i++) cache.render(source.slice(0, i), true);
  for (const streaming of [true, false]) {
    const html = cache.render(source, streaming);
    assert.ok(html.includes("<strong>结论：</strong>建议保留，<strong>风险（高）</strong>需要确认。"));
    assert.ok(html.includes("问题是<strong>「权限不足」</strong>导致的。"));
    assert.ok(html.includes("<strong><code>src/app.ts</code></strong>和<strong>说明（docs/a.md）</strong>后重试。"));
    assert.ok(html.includes("<strong>状态：</strong>API 正常"));
    assert.ok(html.includes("<strong>包含 <em>斜体</em>：</strong>测试成功"));
    assert.ok(html.includes("结果：<strong>好</strong>，<strong>完成🎉</strong>继续。"));
    assert.doesNotMatch(html, /\*\*/);
  }
});

test("Chinese emphasis does not rewrite escapes, code, link targets or Latin punctuation", () => {
  const cache = new StreamingMarkdownCache();
  const source = [String.raw`\*\*结论：\*\*建议`, "`**结论：**建议`", "```md\n**结论：**建议\n```",
    "中文 **Note:**word", "x**(test)**y", "a__b__c, 匹配*.ts和*.js。", "[文档](https://example.org/**a**)", "**未结束：\n\n"].join("\n\n");
  for (const streaming of [true, false]) {
    const html = cache.render(source, streaming);
    assert.doesNotMatch(html, /<(?:strong|em)>/);
    assert.ok(html.includes("<p>**结论：**建议</p>"));
    assert.ok(html.includes("<code>**结论：**建议</code>"));
    assert.ok(html.includes("<code class=\"language-md\">**结论：**建议\n</code>"));
    assert.ok(html.includes('href="https://example.org/**a**"'));
  }
});

test("bold runs never expose a partial marker or lose their weight between streaming deltas", () => {
  const cache = new StreamingMarkdownCache();
  for (const source of [
    "**结论：**建议保留，**风险（高）**需要确认。",
    "**第一行\n第二行**和**后续**", "**加粗**\n**另一段**",
    "- **处理**\n  - **第一项**，**第二项**。", "* **重点**\n* **结论**",
    "**包含 *斜体* 的文字**", "**价格 < 3 元**，**请确认**。",
    "***重要***：请看 __说明__ 和 __结论__。",
  ]) {
    let prefix = "", previous = "";
    for (const char of source) {
      prefix += char;
      const html = cache.render(prefix, true);
      assert.doesNotMatch(html, /[*_]/, prefix);
      const bold = Array.from(html.matchAll(/<strong>([\s\S]*?)<\/strong>/g), m => m[1]).join("").replace(/<[^>]+>|\s/g, "");
      assert.ok(bold.startsWith(previous), `${prefix}: ${previous} became ${bold}`);
      previous = bold;
    }
    assert.equal(cache.render(source, true), cache.render(source, false), source);
  }
  for (const literal of ["__foo_bar__ next", "**a*b**", "x__y__z", "`**example**`", String.raw`\*\*text\*\*`,
    "这是*斜体*", "**重点**还有*斜体*", "abc*def*", "***bold** italic*", "**a*b***"]) {
    assert.equal(cache.render(literal, true), cache.render(literal, false), literal);
  }
  // A single newline can still continue a span. A paragraph break or the
  // end of the stream must restore the literal unfinished source.
  assert.equal(cache.render("**未结束：\n", true), "<p><strong>未结束：</strong></p>\n");
  assert.equal(cache.render("**未结束：\n\n", true), "<p>**未结束：</p>\n");
  assert.equal(cache.render("**未结束：\n", false), "<p>**未结束：</p>\n");
});

test("only live Markdown tails preview unfinished bold and code or hide a pending URL", () => {
  const cache = new StreamingMarkdownCache();
  for (const prefix of ["*", "**", "`", "``"]) assert.equal(cache.render(prefix, true), "");
  for (const suffix of ["", "*", "**"]) {
    assert.equal(cache.render("**未结束：" + suffix, true), "<p><strong>未结束：</strong></p>\n");
  }
  assert.equal(cache.render("**未结束：", false), "<p>**未结束：</p>\n");
  for (const wrapped of ["**末尾\n强调**", "*first\nsecond*", "`例子\n多行代码`", "正文\n\n**三\n行\n内容**后续"]) {
    assert.equal(cache.render(wrapped, true), cache.render(wrapped, false), wrapped);
  }
  assert.equal(cache.render("看 **`src/file", true), "<p>看 <strong><code>src/file</code></strong></p>\n");
  assert.equal(cache.render("`<img src=x> **", true), "<p><code>&lt;img src=x&gt; **</code></p>\n");
  assert.equal(cache.render("```md\n**literal", true), "<pre><code class=\"language-md\">**literal\n</code></pre>\n");
  for (const target of ["https://example.org/a(b)", "image.png", "javascript:alert(1)"]) {
    for (const prefix of ["[文档](", "![文档]("]) {
      assert.equal(cache.render(prefix + target, true), "<p>文档</p>\n");
    }
  }
  assert.equal(cache.render("[https://example.org](https://ex", true), "<p>https://example.org</p>\n");
  assert.match(cache.render("[文档](https://example.org/a(b))", true), /href="https:\/\/example.org\/a\(b\)"/);
});

test("local link labels show matching paths once without losing formatting or distinct destinations", () => {
  const cache = new StreamingMarkdownCache();
  const source = ["[src/App.tsx](src/App.tsx)", "[`docs/版本 1.md`](docs/%E7%89%88%E6%9C%AC%201.md)",
    "[**README.md**](README.md)", "[src/a.ts](src/a.ts#L24)", "[说明](../docs/guide.md)",
    "[https://example.org](https://example.org)"].join("\n\n");
  for (const streaming of [true, false]) {
    const html = cache.render(source, streaming);
    assert.ok(html.includes("<p>src/App.tsx</p>"));
    assert.ok(html.includes("<p><code>docs/版本 1.md</code></p>"));
    assert.ok(html.includes("<p><strong>README.md</strong></p>"));
    assert.ok(html.includes("src/a.ts(src/a.ts#L24)"));
    assert.ok(html.includes("说明（../docs/guide.md）"));
    assert.equal(html.match(/<a /g)?.length, 1);
    assert.ok(html.includes('<a href="https://example.org" target="_blank" rel="noopener noreferrer">https://example.org</a>'));
  }
});

test("GFM autolinks stop before Chinese punctuation and prose while keeping raw URL paths", () => {
  const cache = new StreamingMarkdownCache();
  const output = cache.render("参考 https://example.com/path。下一句，详见https://example.com/a即可使用\n\n"
    + "https://zh.wikipedia.org/wiki/中文。\n\nwww.example.com，更多", false);
  assert.match(output, /<a href="https:\/\/example.com\/path"[^>]*>https:\/\/example.com\/path<\/a>。下一句/);
  assert.match(output, /<a href="https:\/\/example.com\/a"[^>]*>https:\/\/example.com\/a<\/a>即可使用/);
  assert.match(output, /href="https:\/\/zh.wikipedia.org\/wiki\/%E4%B8%AD%E6%96%87"/);
  assert.match(output, /<a href="http:\/\/www.example.com"[^>]*>www.example.com<\/a>，更多/);
  assert.doesNotMatch(output, /%E3%80%82|%EF%BC%8C|%E5%8D%B3%E5%8F%AF/);
});

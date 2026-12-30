import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

test('every local relative markdown link across tracked documentation resolves to an existing path', () => {
  const trackedMd = execFileSync('git', ['ls-files', '*.md'], { cwd: root, encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(f => f && f !== 'CHANGELOG.md' && !f.startsWith('pi/'));

  const broken = [];
  const linkPattern = /(?:\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)|href="([^"]+)")/g;

  for (const file of trackedMd) {
    const fullPath = join(root, file);
    if (!existsSync(fullPath)) continue;
    const raw = readFileSync(fullPath, 'utf8');
    // Strip fenced code blocks so code examples aren't treated as doc links.
    const text = raw.replace(/^```[\s\S]*?^```/gm, '');
    for (const match of text.matchAll(linkPattern)) {
      const target = match[1] || match[2];
      if (!target) continue;
      if (/^(?:https?:|mailto:|data:|#)/i.test(target)) continue;
      const [filePart] = target.split('#');
      if (!filePart) continue;
      const resolved = resolve(dirname(fullPath), decodeURIComponent(filePart));
      if (!existsSync(resolved) || (!statSync(resolved).isFile() && !statSync(resolved).isDirectory())) {
        broken.push(`${file} -> ${target}`);
      }
    }
  }

  assert.deepEqual(broken, [], `Broken relative markdown links:\n${broken.join('\n')}`);
});

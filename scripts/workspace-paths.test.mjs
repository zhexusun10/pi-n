import assert from 'node:assert/strict';
import { test } from 'node:test';
import cases from './fixtures/path-semantics.json' with { type: 'json' };
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, symlinkSync, linkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createWorkspacePaths, VISIBLE_ROOT, visibleWindowsRoots } from '../engine/workspace-paths.mjs';
import {
  actualPath,
  hostPath,
  isCaseInsensitive,
  mapPhysicalPath,
  pathKey,
  pathStartsWith,
  pathWithin,
  relativePreservingCase,
  samePath,
  toHostInput,
} from '../engine/path-identity.mjs';

test('shared host spellings keep opaque namespaces and distinguish Git Bash from WSL', () => {
  for (const { input, ordinary, git } of cases.paths) {
    const native = process.platform === 'win32' ? ordinary ?? input : input;
    assert.equal(hostPath(input), native, input);
    assert.equal(toHostInput(input), process.platform === 'win32' ? git ?? native : input, input);
  }
});

test('Windows visible paths use forward slashes for Bash and JSON spellings', () => {
  assert.equal(visibleWindowsRoots(`${VISIBLE_ROOT}\\a\\b`), './a/b');
  assert.equal(visibleWindowsRoots(`${VISIBLE_ROOT}\\\\a\\\\b`), './a/b');
  assert.equal(visibleWindowsRoots(`${VISIBLE_ROOT}/a/b`), './a/b');
  assert.equal(visibleWindowsRoots(`${VISIBLE_ROOT}//a//b`), './a/b');
  assert.equal(visibleWindowsRoots(VISIBLE_ROOT), '.');
});

test('literal shell mapping preserves quoting, external paths and opaque content', { skip: process.platform === 'win32' }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-n-path-regression-')));
  try {
    const source = join(root, 'source');
    const workspace = join(root, "node ' space $literal");
    mkdirSync(source); mkdirSync(workspace);
    writeFileSync(join(workspace, 'marker'), 'NODE');
    const paths = createWorkspacePaths(workspace, source);
    assert.equal(actualPath(`${workspace}/marker`), `${workspace}/marker`);
    assert.equal(pathWithin(`${workspace}/marker`, workspace), true);
    const sourceLink = join(root, 'source-link');
    symlinkSync(source, sourceLink, 'dir');
    assert.equal(samePath(sourceLink, source), true);
    assert.equal(pathKey(sourceLink), pathKey(source));
    const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
    const comment = `# don't rewrite ${source}/marker or <<EOF`;
    assert.equal(paths.command(`: ${comment}\ncat ${source}/marker`), `: ${comment}\ncat ${quote(workspace + '/marker')}`);
    for (const command of [
      `${comment}\ncat ${source}/mark*`,
      `: 'quoted # hash' word#hash;${comment}\ncat ${source}/marker`,
      `: \${value:-some #tag}; cat ${source}/marker`,
      `: \${value:-$( : # nested comment\nprintf ok) #tag}; cat ${source}/marker`,
      `cat ${source}/marker`,
      `cat < ${source}/marker`,
      `cat ${source}/mark*`,
      `cat "$(printf %s ${source})/marker"`,
      `cat "\`printf %s ${source}\`/marker"`,
      `cat "\`printf %s "${source}"\`/marker"`,
      `cat "\`printf %s \"\\\`printf %s ${source}\\\`\"\`/marker"`,
      `cat "\`printf %s ${source} # 'keep comment syntax'\n\`/marker"`,
      `env PROJECT=${source} sh -c 'cat "$PROJECT/marker"'`,
      `bash -lc ${quote(`cat '${source}/marker'`)}`,
      `cat "${source}/marker"`,
      `cat '${source}/marker'`,
      `p='${source}'; cat "$p/marker"`,
      `sh -c ${quote(`cat '${source}/marker'`)}`,
    ]) assert.equal(execFileSync('bash', ['-c', paths.command(command)], { cwd: workspace, encoding: 'utf8' }), 'NODE');
    assert.equal(paths.command(`cat ${source}-other/marker`), `cat ${source}-other/marker`);
    assert.equal(paths.command(`cat ${source}/../source-other/marker`), `cat ${source}/../source-other/marker`);
    assert.equal(paths.command(`cat ${source}/../source/marker`), `cat ${quote(workspace + '/marker')}`);
    assert.equal(paths.command(`cc -I${source}/include`), `cc -I${quote(workspace + '/include')}`);
    assert.equal(paths.command('cat /etc/hosts'), 'cat /etc/hosts');
    assert.equal(paths.visible(`${workspace}/marker`), './marker');
    assert.equal(paths.visible(`${workspace}-other/marker`), `${workspace}-other/marker`);
    if (isCaseInsensitive(workspace)) {
      assert.equal(paths.visible(`${workspace.toLowerCase()}/marker`), './marker');
      assert.equal(samePath(workspace, workspace.toLowerCase()), true);
      assert.equal(paths.physical(`${source.toLowerCase()}/marker`), join(workspace, 'marker'));
    }
    const unicodeName = 'caf\u00e9';
    const unicodePath = join(root, unicodeName);
    mkdirSync(unicodePath);
    if (process.platform === 'darwin') {
      // APFS is normalization-insensitive even on case-sensitive volumes.
      assert.equal(pathKey(unicodePath), pathKey(unicodePath.normalize('NFD')));
    } else {
      // Linux and Windows treat NFC and NFD names as distinct paths.
      assert.notEqual(pathKey(unicodePath), pathKey(unicodePath.normalize('NFD')));
    }
    const fileUrl = pathToFileURL(join(workspace, 'marker')).href;
    assert.equal(paths.visible(fileUrl).endsWith('/marker'), true);
    assert.equal(paths.visible(fileUrl).startsWith('file:'), true);
    const sourceUrl = pathToFileURL(join(source, 'marker')).href;
    for (const word of [sourceUrl, `'${sourceUrl}'`, `"${sourceUrl}"`, `$'${sourceUrl}'`]) {
      const mapped = paths.command(`printf %s ${word}`);
      assert.equal(execFileSync('bash', ['-c', mapped], { encoding: 'utf8' }), fileUrl);
    }
    const mappedUrl = paths.command(`cat ${sourceUrl}`);
    assert.equal(mappedUrl.startsWith('cat '), true);
    assert.equal(mappedUrl.includes("file://'"), false);
    assert.equal(mappedUrl.includes("file:/'"), false);
    const otherUrl = pathToFileURL(source + '-other/marker').href;
    assert.equal(paths.command(`cat ${otherUrl}`), `cat ${otherUrl}`);
    assert.equal(paths.command(`cat https://example.invalid${source}/marker`),
      `cat https://example.invalid${source}/marker`);
    assert.equal(paths.command(`scp ${source}/marker host:${source}/marker`),
      `scp ${quote(workspace + '/marker')} host:${source}/marker`);
    assert.equal(paths.command(`cat <<EOF\n${source}/marker\nEOF`),
      `cat <<EOF\n${source}/marker\nEOF`);
    const extra = join(root, 'extra workspace');
    mkdirSync(extra);
    const withExtra = createWorkspacePaths(workspace, source, source, [extra]);
    assert.equal(withExtra.visible(`${extra}/marker`), './marker');
    for (const encode of [
      value => value,
      value => JSON.stringify(value).slice(1, -1),
      value => value.replaceAll('/', '\\/'),
      value => value.replace(/[^a-zA-Z0-9_./-]/g, c => `\\${c}`),
      value => value.replaceAll("'", "'\\''"),
      value => pathToFileURL(value).href,
      value => encodeURI(value),
      value => encodeURIComponent(value),
    ]) {
      assert.equal(paths.visible(`${encode(workspace)}/marker`), `${encode(workspace).startsWith('file:') || encode(workspace).includes('%') ? encode(source) : '.'}/marker`);
    }
    assert.deepEqual(paths.view({ [workspace + '/marker']: workspace }), { ['./marker']: '.' });
    const fancySource = join(root, 'source with spaces');
    mkdirSync(fancySource);
    const alias = join(root, 'alias');
    const fancy = createWorkspacePaths(workspace, fancySource, alias);
    const escaped = fancySource.replaceAll(' ', '\\ ');
    writeFileSync(join(fancySource, 'marker'), 'SOURCE');
    writeFileSync(join(workspace, '[x] file.txt'), 'NODE');
    writeFileSync(join(workspace, 'x file.txt'), 'OTHER');
    for (const command of [
      `cat ${escaped}/marker`,
      `cat ${escaped}/mark*`,
      `cat ${escaped}/'[x]'\\ *.txt`,
      `cat ${quote(fancySource + '/marker')}`,
      `ROOT=${escaped}; cat "$ROOT/marker"`,
      `cat ${alias}/marker`,
      `printf %s --input=${escaped}/marker`,
    ]) {
      const output = execFileSync('bash', ['-c', fancy.command(command)], { cwd: workspace, encoding: 'utf8' });
      assert.equal(output, command.startsWith('printf') ? `--input=${workspace}/marker` : 'NODE');
    }
    const opaque = [{type:'image', data:workspace}, {type:'thinking', thinking:workspace, signature:workspace}];
    assert.deepEqual(paths.view(opaque), opaque);
    assert.deepEqual(paths.view({id:workspace, textSignature:workspace, text:`Read ${workspace}/marker`}), {id:workspace, textSignature:workspace, text:'Read ./marker'});
  } finally { rmSync(root, {recursive:true, force:true}); }
});

test('POSIX command mapping preserves literal backslashes in filenames', { skip: process.platform === 'win32' }, t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-n-backslash-path-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  const workspace = join(root, 'workspace');
  const sibling = `${source}\\sibling`;
  for (const dir of [source, workspace, sibling]) mkdirSync(dir);
  const filename = String.raw`a\b.txt`;
  writeFileSync(join(workspace, filename), 'workspace');
  writeFileSync(join(sibling, filename), 'sibling');
  const paths = createWorkspacePaths(workspace, source);
  const script = `cat '${source}/${filename}' '${sibling}'/*.txt`;
  assert.equal(execFileSync('bash', ['-c', paths.command(script)], { encoding: 'utf8' }), 'workspacesibling');
  assert.equal(pathWithin(sibling, source), false);
  assert.equal(paths.visible(`${sibling}/${filename}`), `${sibling}/${filename}`);
});

test('Bash preserves external operands that only share a project path prefix', t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-n-project-prefix-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'project');
  const workspace = join(root, 'workspace');
  mkdirSync(source); mkdirSync(workspace);
  const paths = createWorkspacePaths(workspace, source);
  const shell = value => process.platform === 'win32' ? value.replaceAll('\\', '/') : value;
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const backup = `${shell(source)} backup`;
  for (const command of [
    `cat ${quote(backup + '/marker')}`,
    `tool --input=${quote(backup + '/marker')}`,
    `cat ${quote(backup)}/*.txt`,
    `cat ${quote(shell(source))}backup/*.txt`,
    `cat ${quote(shell(source))}\\ backup/$file`,
    `cat ${quote(shell(source))}\u00a0backup/marker`,
    `cat "${backup}/$file"`,
    `cat "$(printf %s "${backup}/marker")"`,
  ]) assert.equal(paths.command(command), command);
  assert.equal(paths.command(`cat ${quote(shell(source))}/*.txt`), `cat ${quote(shell(workspace))}/*.txt`);
  assert.equal(paths.command(`rsync -a ${quote(shell(source) + '/')} out/`),
    `rsync -a ${quote(shell(workspace) + '/')} out/`);
  for (const external of [`${backup}/marker`, `path="${backup}/marker"`,
    `https://example.invalid/download?path=${shell(source)}/marker`]) {
    assert.equal(paths.visible(external), external);
  }
});

test('a quoted dotted Bash operand is mapped as one word, including beside a glob', t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-n-dotted-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'project');
  const workspace = join(root, 'private', 'workspace');
  mkdirSync(source);
  mkdirSync(workspace, { recursive: true });
  const paths = createWorkspacePaths(workspace, source);
  const shell = path => process.platform === 'win32' ? path.replaceAll('\\', '/') : path;
  for (const prefix of new Set([source, shell(source)])) {
    const external = `${prefix}/folder with spaces/../../sibling`;
    for (const operand of [`'${external}/file'`, `--input="${external}/file"`, `'${external}/'*.txt`]) {
      assert.equal(paths.command(`ls ${operand}`), `ls ${operand}`);
    }
    assert.equal(paths.command(`ls '${prefix}/folder [1]/../file'`), `ls '${shell(workspace)}/file'`);
  }
});

test('Windows workspace mapping preserves native and slash paths without requiring a POSIX shell', { skip: process.platform !== 'win32' }, () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-n-path-regression-')));
  try {
    const source = join(root, 'source');
    const workspace = join(root, 'node with spaces');
    mkdirSync(source); mkdirSync(workspace);
    const paths = createWorkspacePaths(workspace, source);
    const slashSource = source.replaceAll('\\', '/');
    const slashWorkspace = workspace.replaceAll('\\', '/');
    assert.equal(actualPath(join(workspace, 'marker')), join(workspace, 'marker'));
    assert.equal(pathWithin(join(workspace, 'marker'), workspace), true);
    assert.equal(pathWithin(join(root, 'outside', 'marker'), workspace), false);
    assert.equal(pathWithin(`${source[0]}:\\Windows`, `${source[0]}:\\`), true);
    assert.equal(samePath(pathToFileURL(source).href, source), true);
    assert.equal(toHostInput('/d'), 'D:/');
    assert.equal(toHostInput('/cygdrive/d'), 'D:/');
    assert.equal(toHostInput('/data'), '/data');
    const msysSource = `/${source[0].toLowerCase()}${source.slice(2).replaceAll('\\', '/')}`;
    assert.equal(samePath(msysSource, source), true);
    if (process.platform === 'win32') {
      const junction = join(root, 'source-link');
      symlinkSync(source, junction, 'junction');
      assert.equal(samePath(junction, source), true);
      assert.equal(pathKey(junction), pathKey(source));
      assert.equal(actualPath(join(junction, 'missing', 'leaf')),
        join(actualPath(source), 'missing', 'leaf'));
    }
    assert.equal(paths.physical(join(source, 'marker')), join(workspace, 'marker'));
    assert.equal(paths.physical(pathToFileURL(join(source, 'marker')).href), join(workspace, 'marker'));
    assert.equal(paths.visible(join(workspace, 'marker')), './marker');
    assert.equal(paths.visible(`${workspace.replaceAll('\\', '\\\\')}/marker`), './marker');
    const sourceUri = pathToFileURL(source).href;
    assert.equal(paths.visible(`${pathToFileURL(workspace).href}/marker`), `${sourceUri}/marker`);
    assert.equal(createWorkspacePaths(source, source).visible(sourceUri), sourceUri,
      'source-native and private turns must retain the same valid file URI');
    assert.equal(paths.visible(`${slashWorkspace}/marker`), './marker');
    assert.equal(paths.command(`cat ${slashSource}/marker`), `cat '${slashWorkspace}/marker'`);
    // Native unquoted spellings and attached options exercise Windows path
    // tokenization without a POSIX shell escape pass.
    assert.equal(paths.command(`cat ${source}/marker`), `cat '${slashWorkspace}/marker'`);
    assert.equal(paths.command(`cc -I${source}/include`), `cc -I'${slashWorkspace}/include'`);
    assert.equal(paths.command(`cat ${source}/./marker`), `cat '${slashWorkspace}/marker'`);
    assert.equal(paths.command(`cat ${source}/../source/marker`), `cat '${slashWorkspace}/marker'`);
    assert.equal(paths.command(`cat ${slashSource}/../source/marker`), `cat '${slashWorkspace}/marker'`);
    assert.equal(paths.command(`cat ${source}/../source-other/marker`), `cat ${source}/../source-other/marker`);
    assert.equal(paths.command(`cat ${source}/../source/mark*`), `cat ${source}/../source/mark*`);
    const nestedAlias = join(source, 'nested');
    mkdirSync(nestedAlias);
    const nested = createWorkspacePaths(workspace, source, nestedAlias);
    assert.equal(nested.command(`cat ${nestedAlias}/marker`), `cat '${slashWorkspace}/marker'`);
    assert.equal(nested.physical(`${nestedAlias}/marker`), join(workspace, 'marker'));
    assert.equal(paths.command(`cat ${slashSource}-other/marker`), `cat ${slashSource}-other/marker`);
    assert.deepEqual(paths.view({ [join(workspace, 'marker')]: workspace }), { './marker': '.' });
    const extendedSource = `\\\\?\\${source}`;
    const extendedWorkspace = `\\\\?\\${workspace}`;
    const canonical = createWorkspacePaths(extendedWorkspace, extendedSource, source);
    const driveSource = slashSource.replace(/^([A-Za-z]):\//, (_, drive) => `/${drive.toLowerCase()}/`);
    const cygdriveSource = slashSource.replace(/^([A-Za-z]):\//, (_, drive) => `/cygdrive/${drive.toLowerCase()}/`);
    for (const prefix of [source, slashSource, extendedSource, extendedSource.replaceAll('\\', '/'), driveSource, cygdriveSource]) {
      assert.equal(canonical.physical(`${prefix}/marker`), join(workspace, 'marker'));
      assert.equal(canonical.physical(`${prefix}-other/marker`), `${prefix}-other/marker`);
    }
    assert.equal(canonical.command(`cat '${extendedSource}/marker'`), `cat '${slashWorkspace}/marker'`);
    assert.equal(canonical.command(`cat '${cygdriveSource}/marker'`), `cat '${slashWorkspace}/marker'`);
    const doubledSource = source.replaceAll('\\', '\\\\');
    assert.equal(canonical.physical(`${doubledSource}/marker`), join(workspace, 'marker'));
    assert.equal(canonical.command(`cat '${doubledSource}/marker'`), `cat '${slashWorkspace}/marker'`);
    assert.equal(canonical.command(`cat ${pathToFileURL(join(source, 'marker')).href}`),
      `cat ${pathToFileURL(join(workspace, 'marker')).href}`);
    if (isCaseInsensitive(workspace)) {
      assert.equal(paths.visible(`${workspace.toLowerCase()}/marker`), './marker');
      assert.equal(canonical.physical(`${source.toLowerCase()}/marker`), join(workspace, 'marker'));
      assert.equal(canonical.command(`cat ${source.toLowerCase()}/marker`), `cat '${slashWorkspace}/marker'`);
    }
    // A batch `cygpath -u -p` can mis-split a path containing ';'. The per-value
    // fallback must still map the workspace instead of caching a partial batch.
    const semicolon = join(root, 'work;space with spaces');
    mkdirSync(semicolon);
    const semicolonPaths = createWorkspacePaths(semicolon, source);
    assert.equal(semicolonPaths.physical(`${source}/marker`), join(semicolon, 'marker'));
    assert.equal(semicolonPaths.visible(`${semicolon}/marker`), './marker');
    assert.equal(semicolonPaths.command(`cat ${source}/marker`),
      `cat '${semicolon.replaceAll('\\', '/')}/marker'`);
    const gitRoot = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
    const cygpath = join(gitRoot, '../../../usr/bin/cygpath.exe');
    const bashWorkspace = execFileSync(cygpath, ['-u', workspace], { encoding: 'utf8' }).trim();
    const bashSource = execFileSync(cygpath, ['-u', source], { encoding: 'utf8' }).trim();
    const semicolonSource = execFileSync(cygpath, ['-u', source], { encoding: 'utf8' }).trim();
    const semicolonWorkspace = execFileSync(cygpath, ['-u', semicolon], { encoding: 'utf8' }).trim();
    assert.equal(semicolonPaths.physical(`${semicolonSource}/marker`), join(semicolon, 'marker'));
    assert.equal(semicolonPaths.command(`cat ${semicolonSource}/marker`),
      `cat '${semicolon.replaceAll('\\', '/')}/marker'`);
    assert.equal(semicolonPaths.visible(`${semicolonWorkspace}/marker`), './marker');
    assert.equal(canonical.visible(`${bashWorkspace}/marker`), './marker');
    assert.equal(canonical.physical(`${bashSource}/marker`), join(workspace, 'marker'));
    assert.equal(canonical.command(`cat '${bashSource}/marker'`), `cat '${slashWorkspace}/marker'`);
    const aliasPrefix = bashSource.startsWith('/tmp/') ? ['/tmp/', 'C:\\tmp\\']
      : bashSource.startsWith('/cygdrive/') ? ['/cygdrive/', 'C:\\cygdrive\\']
        : bashSource.startsWith('/c/') ? ['/c/', 'C:\\c\\'] : null;
    if (aliasPrefix) {
      const fakeNative = `${aliasPrefix[1]}${bashSource.slice(aliasPrefix[0].length).replaceAll('/', '\\')}\\marker`;
      assert.equal(canonical.physical(fakeNative), fakeNative);
      assert.equal(canonical.command(`cat ${fakeNative}`), `cat ${fakeNative}`);
      assert.equal(canonical.physical(`${bashSource}-other/marker`), `${bashSource}-other/marker`);
      assert.equal(canonical.command(`cat ${bashSource}-other/marker`), `cat ${bashSource}-other/marker`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Windows Bash rebases source junction names before resolving physical aliases', { skip: process.platform !== 'win32' }, t => {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-n-path-junction-')));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const source = join(parent, 'source');
  const workspace = join(parent, 'workspace');
  const external = join(parent, 'external');
  for (const dir of [source, workspace, external]) mkdirSync(dir);
  symlinkSync(external, join(source, 'dependencies'), 'junction');
  mkdirSync(join(workspace, 'dependencies'));
  const paths = createWorkspacePaths(workspace, source);
  const sourceFile = join(source, 'dependencies', 'marker');
  const target = paths.physical(sourceFile);
  assert.equal(target, join(workspace, 'dependencies', 'marker'));
  assert.equal(paths.command(`cat '${sourceFile}'`), `cat '${target.replaceAll('\\', '/')}'`);
});

test('private-execution denials report permission, not a platform errno', { skip: process.platform === 'win32' }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-n-denied-')));
  const previous = process.env.PI_N_DENIED_PATHS;
  try {
    const source = join(root, 'source');
    const worktrees = join(root, '.pi-n-worktrees');
    const workspace = join(worktrees, 'run', 'node');
    const data = join(root, 'data');
    const session = join(data, 'sessions', 'node');
    const engine = join(root, 'engine');
    for (const dir of [source, workspace, session, engine]) mkdirSync(dir, { recursive: true });
    process.env.PI_N_DENIED_PATHS = JSON.stringify({
      read: [source, worktrees, data],
      write: [source, worktrees, data, engine],
      allowed: [workspace, session],
    });
    const paths = createWorkspacePaths(workspace, source);
    // Linux masks a denied read as ENOENT; report the sandbox's denial instead.
    assert.equal(paths.view(`ENOENT: no such file or directory, access '${join(source, 'secret')}'`),
      "EACCES: permission denied, access './secret'");
    // macOS denies a read with EPERM.
    assert.equal(paths.view(`EPERM: operation not permitted, open '${join(source, 'secret')}'`),
      "EACCES: permission denied, open './secret'");
    if (process.platform === 'darwin') {
      const short = path => path.replace(/^\/private(?=\/(?:var|tmp)\/)/, '');
      assert.equal(paths.view(`EPERM: operation not permitted, open '${short(source)}/secret'`),
        "EACCES: permission denied, open './secret'");
      assert.equal(paths.view(`ENOENT: no such file or directory, access '${short(workspace)}/missing'`),
        "ENOENT: no such file or directory, access './missing'");
    }
    // A sibling workspace is denied the same way and keeps its external path.
    assert.equal(paths.view(`EROFS: read-only file system, open '${join(worktrees, 'run', 'other', 'x')}'`),
      `EACCES: permission denied, open '${join(worktrees, 'run', 'other', 'x')}'`);
    // A genuine missing file inside the workspace stays a missing file.
    assert.equal(paths.view(`ENOENT: no such file or directory, access '${join(workspace, 'missing')}'`),
      "ENOENT: no such file or directory, access './missing'");
    // Shell stderr gets the same reason.
    assert.equal(paths.view(`cat: ${join(source, 'secret')}: No such file or directory`),
      'cat: ./secret: Permission denied');
    // The file tools wrap the errno as `Error code: <errno>`.
    assert.equal(paths.view(`Could not edit file: ${join(source, 'secret')}. Error code: ENOENT.`),
      'Could not edit file: ./secret. Error code: EACCES.');
    if (isCaseInsensitive(workspace)) {
      assert.equal(paths.view(`EPERM: operation not permitted, open '${join(source.toUpperCase(), 'secret')}'`),
        "EACCES: permission denied, open './secret'");
    }
  } finally {
    if (previous === undefined) delete process.env.PI_N_DENIED_PATHS;
    else process.env.PI_N_DENIED_PATHS = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test('macOS system aliases select the private workspace without probing the source', { skip: process.platform !== 'darwin' }, () => {
  const temp = mkdtempSync('/tmp/pi-n-mapping-');
  try {
    const workspace = join(realpathSync.native(temp), 'private node');
    mkdirSync(workspace);
    const source = join(temp, 'Café'); // intentionally absent, as under Seatbelt
    const canonical = `/private${source}`;
    const suffix = 'SubDir/File.txt';
    const expected = join(workspace, suffix);
    for (const [configured, operand] of [[canonical, source], [source, canonical]]) {
      const paths = createWorkspacePaths(workspace, configured);
      const input = join(operand.normalize('NFD'), suffix);
      const url = pathToFileURL(input).href;
      assert.equal(paths.physical(input), expected);
      assert.equal(paths.physical(url), expected);
      assert.equal(paths.command(`cat '${input}'`), `cat '${expected}'`);
      assert.equal(paths.command(`cat ${operand}/*.txt`), `cat '${workspace}'/*.txt`);
      assert.equal(paths.command(`cat ${operand.normalize('NFD')}/*.txt`), `cat '${workspace}'/*.txt`);
      assert.equal(paths.command(`echo ${url}`), `echo ${pathToFileURL(expected).href}`);
      assert.equal(paths.visible(input), `./${suffix}`);
      assert.equal(paths.visible(join(temp, 'private node', suffix)), `./${suffix}`);
      assert.equal(paths.command(`cat ${operand}-other/x`), `cat ${operand}-other/x`);
      assert.equal(paths.physical(`${operand}-other/x`), `${operand}-other/x`);

      // Root aliases must respect the source volume, not the worker's volume.
      const upper = configured.replace(/^(?:\/private)?\/tmp/, prefix => prefix.toUpperCase());
      for (const insensitive of [true, false]) {
        const mixed = createWorkspacePaths(workspace, upper, upper, [], {
          sourceCaseInsensitive: insensitive, workspaceCaseInsensitive: !insensitive,
        });
        assert.equal(mixed.physical(input), insensitive ? expected : input);
        assert.equal(mixed.command(`cat '${input}'`), `cat '${insensitive ? expected : input}'`);
        assert.equal(mixed.visible(input), insensitive ? `./${suffix}` : input);
      }
    }
    // An already-active nested workspace must not be rebased into itself.
    const nested = createWorkspacePaths(workspace, realpathSync.native(temp));
    const active = join(temp, 'private node', suffix);
    assert.equal(nested.physical(active), active);
    assert.equal(nested.command(`cat '${active}'`), `cat '${active}'`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('case/Unicode command mapping preserves suffix case and separates source vs workspace sensitivity', () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-n-case-split-')));
  try {
    const source = join(root, 'ProjSource');
    const workspace = join(root, 'WorkSpace');
    mkdirSync(source);
    mkdirSync(workspace);

    if (isCaseInsensitive(workspace)) {
      const upperSource = source.toUpperCase();
      const paths = createWorkspacePaths(workspace, source);
      const cmd = paths.command(`pytest ${upperSource}/Tests/MyClass.py`);
      assert.ok(cmd.includes('/Tests/MyClass.py'), `expected preserved suffix case, got: ${cmd}`);
      assert.equal(paths.physical(`${upperSource}/Src/Index.ts`), join(workspace, 'Src', 'Index.ts'));
      assert.equal(isCaseInsensitive(join(workspace, 'missing-a', 'missing-b', 'missing-c')), true);
    }

    if (process.platform === 'darwin') {
      const nfcSource = join(root, 'Caf\u00e9Proj');
      mkdirSync(nfcSource);
      const nfdAlias = join(root, 'Cafe\u0301Proj');
      const unicodePaths = createWorkspacePaths(workspace, nfcSource);
      const mapped = unicodePaths.command(`cat ${nfdAlias}/SubDir/ReadMe.md`);
      assert.ok(mapped.includes('/SubDir/ReadMe.md'), `expected preserved suffix after NFD prefix, got: ${mapped}`);
      assert.equal(
        unicodePaths.physical(`${nfdAlias}/SubDir/ReadMe.md`),
        join(workspace, 'SubDir', 'ReadMe.md'),
      );
    }

    // Separate volume case rules: case-sensitive source + case-insensitive workspace.
    const split = createWorkspacePaths(workspace, source, source, [], {
      workspaceCaseInsensitive: true,
      sourceCaseInsensitive: false,
    });
    const wrongCaseSource = join(root, 'projsource', 'Src', 'App.ts');
    assert.equal(split.command(`cat ${wrongCaseSource}`), `cat ${wrongCaseSource}`);
    assert.equal(split.physical(wrongCaseSource), wrongCaseSource);
    assert.equal(split.visible(`${join(root, 'projsource')}/marker`), `${join(root, 'projsource')}/marker`);
    assert.equal(split.visible(`${join(root, 'workspace')}/marker`), './marker');

    if (process.platform === 'darwin') {
      // Symlinked workspace root alias + case mismatch on missing leaf keeps case-insensitive mapping.
      if (isCaseInsensitive(workspace)) {
        const wsLink = join(root, 'ws-symlink');
        symlinkSync(workspace, wsLink, 'dir');
        const upperViaReal = join(workspace.toUpperCase(), 'NewDir', 'File.ts');
        assert.equal(mapPhysicalPath(upperViaReal, wsLink, [source]), join(workspace, 'NewDir', 'File.ts'));
      } else {
        // Case-sensitive APFS: hardlinked ASCII-case siblings in a non-ASCII directory must not fool probe.
        const nonAscii = join(root, '2026-\u65e5\u672c');
        mkdirSync(nonAscii);
        writeFileSync(join(nonAscii, 'foo'), 'lower');
        linkSync(join(nonAscii, 'foo'), join(nonAscii, 'FOO'));
        assert.equal(isCaseInsensitive(nonAscii), false);
      }
      // Backslash inside a POSIX filename must stay literal, not act as a directory separator.
      assert.equal(relativePreservingCase(workspace, `${workspace}/dir\\file.txt`, false), 'dir\\file.txt');
    }

    if (process.platform !== 'win32') {
      const csWsLink = join(root, 'cs-ws-symlink');
      symlinkSync(workspace, csWsLink, 'dir');
      assert.equal(
        mapPhysicalPath(join(csWsLink, 'NewDir', 'File.ts'), workspace, [source], false, false),
        join(workspace, 'NewDir', 'File.ts'),
      );
      if (!isCaseInsensitive(workspace)) {
        assert.equal(
          mapPhysicalPath(join(workspace.toUpperCase(), 'NewDir', 'File.ts'), workspace, [source], false, false),
          join(workspace.toUpperCase(), 'NewDir', 'File.ts'),
        );
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('commands map nested source paths once and preserve active workspace paths', () => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-n-nested-path-')));
  try {
    const workspace = join(project, 'worktrees', 'Active');
    mkdirSync(workspace, { recursive: true });
    const paths = createWorkspacePaths(workspace, project);
    const slash = value => value.split('\\').join('/');
    const source = slash(project);
    const active = slash(workspace);
    assert.equal(paths.command(`cat "${active}/sample.txt"`), `cat "${active}/sample.txt"`);
    assert.equal(paths.command(`cat "${source}/sample.txt"`), `cat '${active}/sample.txt'`);
    assert.equal(paths.command(`cat "${active}/a file.txt" ${active}/sam*`),
      `cat "${active}/a file.txt" ${active}/sam*`);
    assert.equal(paths.command(`cat "${source}/a file.txt" ${source}/sam*`),
      `cat '${active}/a file.txt' '${active}'/sam*`);
    assert.equal(paths.command(`cat ${active}-other/sam*`),
      `cat '${active}'/worktrees/Active-other/sam*`);
    assert.equal(paths.command(`scp '${source}/sample.txt' 'host:${source}/sample.txt'`),
      `scp '${active}/sample.txt' 'host:${source}/sample.txt'`);
    const url = pathToFileURL(join(project, 'sample.txt')).href;
    const sibling = pathToFileURL(`${workspace}-other`).href;
    const mappedSibling = pathToFileURL(join(workspace, 'worktrees', 'Active-other')).href;
    assert.equal(paths.command(`cat '${sibling}/sam*'`), `cat '${mappedSibling}/sam*'`);
    for (const remote of [`https://example.invalid/${source}/sam*`,
      `https://example.invalid/?next=${url}`, `host:${url}`]) {
      assert.equal(paths.command(`cat '${remote}'`), `cat '${remote}'`);
    }
    if (process.platform === 'win32') {
      const gitExecPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
      const bash = join(gitExecPath, '../../../bin/bash.exe');
      const marker = join(workspace, 'sample.txt');
      writeFileSync(marker, 'active workspace');
      const direct = createWorkspacePaths(workspace, workspace);
      const operand = /\s/.test(marker) ? `"${workspace}"\\sample.txt` : marker;
      for (const adapter of [paths, direct]) {
        const mappedCommand = adapter.command(`cat ${operand}`);
        assert.equal(execFileSync(bash, ['-c', mappedCommand], { encoding: 'utf8', cwd: workspace }), 'active workspace');
      }
      const mixedWorkspace = join(project, 'worktrees', 'ACTIVE');
      assert.equal(paths.command(`cat '${mixedWorkspace}\\sample.txt' "${slash(mixedWorkspace)}/sam*"`),
        `cat '${mixedWorkspace}\\sample.txt' "${slash(mixedWorkspace)}/sam*"`);
      assert.equal(paths.physical(join(mixedWorkspace, 'sample.txt')), join(workspace, 'sample.txt'));
      const split = createWorkspacePaths(workspace, project, project, [], { sourceCaseInsensitive: false });
      assert.equal(split.command(`cat ${slash(mixedWorkspace)}/sam*`),
        `cat ${slash(mixedWorkspace)}/sam*`);
      const mixedUrl = pathToFileURL(join(mixedWorkspace, 'sample.txt')).href;
      assert.equal(split.command(`cat ${mixedUrl}`), `cat ${mixedUrl}`);
      const alias = createWorkspacePaths(workspace, project, join(project, 'Alias'));
      assert.equal(alias.command(`cat ${source}/ALIAS/sam*`), `cat '${active}'/sam*`);
    }
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test('Git Bash can open active workspace files via cygdrive and extended Windows paths', { skip: process.platform !== 'win32' }, t => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-n-bash-')));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const workspace = join(project, '工作 目录');
  mkdirSync(workspace);
  const marker = join(workspace, '标 记.txt');
  writeFileSync(marker, 'active\n');
  const drive = `/${workspace[0].toLowerCase()}${workspace.slice(2).replaceAll('\\', '/')}`;
  const cygdrive = `/cygdrive${drive}`;
  const extendedRoot = `\\\\?\\${workspace}`;
  const extended = `\\\\?\\${marker}`;
  const gitExec = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
  const bash = join(gitExec, '../../../bin/bash.exe');
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  for (const source of [project, workspace]) {
    const paths = createWorkspacePaths(workspace, source);
    const command = paths.command(`cat ${quote(cygdrive + '/标 记.txt')} ${quote(cygdrive)}/*.txt ${quote(extended)} ${quote(extendedRoot)}/*.txt`);
    assert.equal(execFileSync(bash, ['--noprofile', '--norc', '-c', command], {
      cwd: workspace, encoding: 'utf8', env: { ...process.env, BASH_ENV: '' },
    }), 'active\nactive\nactive\nactive\n');
    for (const unchanged of [drive, extended + '.', extended + ':stream']) {
      const original = `cat ${quote(unchanged)}`;
      assert.equal(paths.command(original), original);
    }
  }
});

test('Git Bash expands native Windows globs in the active workspace', { skip: process.platform !== 'win32' }, t => {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-n-glob-')));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const source = join(parent, 'source');
  const workspace = join(parent, 'workspace');
  mkdirSync(source);
  mkdirSync(workspace);
  for (const name of ['first.ts', 'second.ts', '[x].js', 'x.js']) writeFileSync(join(workspace, name), name + '\n');
  const paths = createWorkspacePaths(workspace, source);
  const gitExec = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
  const bash = join(gitExec, '../../../bin/bash.exe');
  const run = command => execFileSync(bash, ['-c', paths.command(command)], { encoding: 'utf8', cwd: workspace });
  for (const base of [source, workspace]) {
    const operand = /[^\p{L}\p{N}:\\._-]/u.test(base) ? `"${base}"` : base;
    assert.equal(run(`cat ${operand}\\*.ts`), 'first.ts\nsecond.ts\n');
    assert.equal(run(`cat ${operand}\\'[x]'*.js`), '[x].js\n');
  }
});

test('drive-root mappings preserve child separators in commands, displayed paths and URIs', { skip: process.platform !== 'win32' }, () => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-n-drive-root-')));
  try {
    const workspace = join(project, 'workspace');
    mkdirSync(workspace);
    const driveRoot = parse(project).root;
    const paths = createWorkspacePaths(workspace, driveRoot);
    const active = workspace.replaceAll('\\', '/');
    const suffix = project.slice(driveRoot.length);
    const glob = `${suffix.replaceAll('\\', '/')}/sam*`;
    const msysDrive = `/${driveRoot[0].toLowerCase()}`;
    assert.equal(paths.command(`cat ${msysDrive}`), `cat '${active}'`);
    assert.equal(paths.command(`cat ${msysDrive}/${glob}`), `cat '${active}/'${glob}`);
    const relative = 'Program Files/[工具]/notes.txt';
    const child = join(driveRoot, relative);
    const nested = join(workspace, relative);
    for (const spelling of [child, `${driveRoot[0].toLowerCase()}:/${relative}`,
      JSON.stringify(child).slice(1, -1), `\\\\?\\${child}`, `${msysDrive}/${relative}`, `/cygdrive${msysDrive}/${relative}`]) {
      assert.equal(paths.visible(`path="${spelling}"`), `path="./${relative}"`);
    }
    assert.equal(paths.visible(child), `./${relative}`);
    assert.equal(paths.visible(`${driveRoot}%5Cfolder`), './%5Cfolder'); // literal name, not an encoded separator
    assert.equal(paths.visible(`"${driveRoot}&folder"`), '"./&folder"');
    assert.equal(paths.visible(driveRoot), '.');
    const other = driveRoot[0].toUpperCase() === 'D' ? 'E' : 'D';
    for (const unchanged of [
      `${other}:${msysDrive}/file`,
      `file:///${other}:${msysDrive}/file`,
      `file:///${driveRoot[0]}:${msysDrive}/file`,
      `/${msysDrive}/share/file`,
      `${driveRoot[0]}:relative`,
    ]) {
      assert.equal(paths.visible(unchanged), unchanged);
    }
    const reversed = createWorkspacePaths(driveRoot, workspace);
    for (const encode of [value => pathToFileURL(value).href, encodeURIComponent]) {
      assert.equal(paths.visible(encode(nested)), encode(child));
      assert.equal(paths.visible(encode(child)), encode(child));
      assert.equal(reversed.visible(encode(child)), encode(nested));
    }
    const target = join(workspace, suffix, 'sample.txt');
    assert.equal(paths.command(`cat ${pathToFileURL(join(project, 'sample.txt')).href}`),
      `cat ${pathToFileURL(target).href}`);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test('Bash resolves complete file URLs before choosing a workspace root', t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-n-url-operand-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  const workspace = join(root, 'private', 'workspace');
  mkdirSync(source); mkdirSync(workspace, { recursive: true });
  const paths = createWorkspacePaths(workspace, source);
  const url = pathToFileURL(source).href;
  const target = pathToFileURL(join(workspace, 'marker')).href;
  for (const external of [`${url}/../sibling/marker`, `${url}/%2e%2e/sibling/marker`, `${url}/bad%2Fmarker`]) {
    const command = `tool '${external}'`;
    assert.equal(paths.command(command), command);
    const substitution = `printf %s "$(tool ${external})"`;
    assert.equal(paths.command(substitution), substitution);
    const externalQuery = `printf %s "$(tool '${external}?mode=exact&name=test#section')"`;
    assert.equal(paths.command(externalQuery), externalQuery);
    assert.equal(paths.command(`tool ${external}?mode=exact`), `tool ${external}?mode=exact`);
  }
  for (const untouched of [
    `printf %s "$(tool "${url}/$name?mode=exact")"`,
    `printf %s "$(tool ${url}/mark*.txt?mode=exact)"`,
    `tool ${url}/@(left|right)`,
    `printf %s "Literal URL=${url}/marker remains text"`,
  ]) assert.equal(paths.command(untouched), untouched);
  const localhost = url.replace('file://', 'file://localhost');
  const query = '?mode=exact&name=test#section';
  assert.equal(paths.command(`tool --input='${localhost}/folder/../marker${query}'`), `tool --input='${target}${query}'`);
  assert.equal(paths.command(`tool '${url}/%2e/marker'`), `tool '${target}'`);
  assert.equal(paths.command(`tool '${url}/'`), `tool '${pathToFileURL(workspace).href}/'`);
  assert.equal(paths.command(`printf %s "$(tool ${url}/marker)"`), `printf %s "$(tool ${target})"`);
});

test('Bash maps bare URL queries and literal URLs inside substitutions', t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-n-file-url-query-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  const workspace = join(root, "work 'space $literal");
  mkdirSync(source); mkdirSync(workspace);
  const paths = createWorkspacePaths(workspace, source);
  const url = pathToFileURL(join(source, 'marker+notes.txt')).href;
  const target = pathToFileURL(join(workspace, 'marker+notes.txt')).href;
  const bareQuery = '?mode=exact#section';
  const quotedQuery = '?mode=exact&name=test#section';
  const print = "printf '%s\\n'";
  const input = [
    `${print} ${url}${bareQuery}`,
    `${print} --input=${url}${bareQuery}`,
    `${print} "$(${print} ${url})"`,
    `${print} "$(${print} '${url}${quotedQuery}')"`,
    `${print} "$(${print} "${url}${quotedQuery}")"`,
    // An unquoted '?' still has Bash glob semantics when no local file matches.
    `shopt -s nullglob; set -- ${url}${bareQuery}; ${print} "$#"`,
  ].join('\n');
  const bash = process.platform === 'win32'
    ? join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../../bin/bash.exe') : 'bash';
  const output = execFileSync(bash, ['-s'], {
    input: paths.command(input) + '\n', cwd: workspace, encoding: 'utf8', env: { ...process.env, BASH_ENV: '' },
  });
  assert.deepEqual(output.trimEnd().split(/\r?\n/), [target + bareQuery, `--input=${target}${bareQuery}`,
    target, target + quotedQuery, target + quotedQuery, '0']);
});

test('command mapping leaves heredoc data untouched, including file URLs', () => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-n-heredoc-path-')));
  try {
    const workspace = join(project, 'active workspace');
    mkdirSync(workspace);
    const paths = createWorkspacePaths(workspace, project);
    const url = pathToFileURL(join(project, 'sample.txt')).href;
    const mapped = pathToFileURL(join(workspace, 'sample.txt')).href;
    assert.equal(paths.command(`cat <<'EOF'\n${url}\nEOF`), `cat <<'EOF'\n${url}\nEOF`);
    for (const [delimiter, terminator] of [["$'EOF'", 'EOF'], [String.raw`E$'\x4f'F`, 'EOF'],
      [String.raw`$'\303\251'`, 'é'], [String.raw`$'E\'F'`, "E'F"]]) {
      const block = `cat <<${delimiter}\n${url}\n${terminator}`;
      assert.equal(paths.command(`${block}\ncat ${url}`), `${block}\ncat ${mapped}`);
    }
    for (const shift of ['arr[1<<2]=ok', 'arr[other[1] << 2]+=ok']) {
      assert.equal(paths.command(`${shift}\ncat ${url}`), `${shift}\ncat ${mapped}`);
    }
    for (const command of ['echo', 'ec[h]o']) {
      const redirect = `${command} arr[1<<2]=ok\n${url}\n2]=ok`;
      assert.equal(paths.command(`${redirect}\ncat ${url}`), `${redirect}\ncat ${mapped}`);
    }
    // Exercise the mapped script in the same shell that interprets the quotes.
    const bash = process.platform === 'win32'
      ? join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../../bin/bash.exe') : 'bash';
    const script = [String.raw`echo $'it\'s ready'`, `cat <<'EOF'`, url, 'EOF', `echo '${url}'`,
      'cat <<EOF', url, 'E\\', 'OF', `echo '${url}'`,
      // Quoting any part of the word disables backslash-newline joining.
      'cat <<E"O"F', 'E\\', 'OF', url, 'EOF', `echo '${url}'`,
      // Two trailing backslashes leave the following EOF on its own line.
      'cat <<EOF', 'two\\\\', 'EOF', `echo '${url}'`,
    ].join('\n');
    const output = execFileSync(bash, ['-s'], { input: paths.command(script) + '\n', encoding: 'utf8' });
    assert.equal(output, ["it's ready", url, mapped, url, mapped, 'E\\', 'OF', url, mapped, 'two\\', mapped, ''].join('\n'));
    const multiple = `cat<<'FIRST-END' <<-SEC"OND"\n${url}\nFIRST-END\n\t${url}\n\tSECOND`;
    assert.equal(paths.command(`${multiple}\ncat ${url}`), `${multiple}\ncat ${mapped}`);
    assert.equal(paths.command(`echo "$((1<<2))"; cat <<'${url}'\nbody ${url}\n${url}\ncat ${url}`),
      `echo "$((1<<2))"; cat <<'${url}'\nbody ${url}\n${url}\ncat ${mapped}`);
    const body = `${url}\n'\nbash -c "cat ${url}"\n${project}/sample.txt`;
    const command = `cat '${url}'; cat <<'EOF'\n${body}\nEOF\ncat '${url}' '${project}/sample.txt'`;
    const activePath = join(workspace, 'sample.txt').replaceAll('\\', '/');
    assert.equal(paths.command(command), `cat '${mapped}'; cat <<'EOF'\n${body}\nEOF\ncat '${mapped}' '${activePath}'`);
    const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
    const child = `cat ${url}; cat <<'EOF'\n${url}\nEOF`;
    assert.equal(paths.command(`sh -c ${quote(child)}`),
      `sh -c ${quote(`cat ${mapped}; cat <<'EOF'\n${url}\nEOF`)}`);
    assert.equal(paths.command(`cat <<-"EOF"\r\n\t${url}\r\n\tEOF\r\ncat ${url}`),
      `cat <<-"EOF"\r\n\t${url}\r\n\tEOF\r\ncat ${mapped}`);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test('pathStartsWith handles root/trailing-separator prefixes and view preserves non-plain/cyclic values', () => {
  assert.equal(pathStartsWith('/etc/hosts', '/', false), true);
  assert.equal(pathStartsWith('/', '/', false), true);
  assert.equal(pathStartsWith('', '/', false), false);
  assert.equal(pathStartsWith('/proj/sub', '/proj/', false), true);
  assert.equal(pathStartsWith('/proj-other/sub', '/proj', false), false);

  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-n-view-safety-')));
  try {
    const source = join(root, 'source');
    const nestedWorkspace = join(source, '.worktrees', 'node');
    mkdirSync(nestedWorkspace, { recursive: true });
    const paths = createWorkspacePaths(nestedWorkspace, source);

    // Nested workspace under source must not double-map file:// URLs.
    const sourceUrl = pathToFileURL(join(source, 'marker')).href;
    const expectedUrl = pathToFileURL(join(nestedWorkspace, 'marker')).href;
    assert.equal(paths.command(`cat ${sourceUrl}`), `cat ${expectedUrl}`);
    assert.equal(paths.command(`cat ${expectedUrl}`), `cat ${expectedUrl}`);
    const nestedAlias = join(source, 'alias with spaces');
    const aliases = createWorkspacePaths(nestedWorkspace, source, nestedAlias);
    const aliasUrl = pathToFileURL(join(nestedAlias, 'marker')).href;
    assert.equal(aliases.command(`cat ${aliasUrl} ${sourceUrl} ${expectedUrl}`),
      `cat ${expectedUrl} ${expectedUrl} ${expectedUrl}`);

    // view() preserves non-plain objects, handles cycles, avoids redundant clones, and works with Array.map.
    const date = new Date('2026-01-01T00:00:00Z');
    const bytes = Uint8Array.from([1, 2, 3]);
    const unchanged = { plain: 'no-path', date, bytes };
    assert.strictEqual(paths.view(unchanged), unchanged);
    const withPath = { msg: `at ${nestedWorkspace}/a`, date, bytes };
    const mapped = paths.view(withPath);
    assert.equal(mapped.msg, 'at ./a');
    assert.strictEqual(mapped.date, date);
    assert.strictEqual(mapped.bytes, bytes);
    const cyclic = { label: `${nestedWorkspace}/loop` };
    cyclic.self = cyclic;
    const mappedCyclic = paths.view(cyclic);
    assert.equal(mappedCyclic.label, './loop');
    assert.deepEqual([`${nestedWorkspace}/x`, 'plain'].map(paths.view), ['./x', 'plain']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

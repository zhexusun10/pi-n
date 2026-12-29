import assert from 'node:assert/strict';
import { test } from 'node:test';
import cases from './fixtures/path-semantics.json' with { type: 'json' };
import {
  droppedProjectPath,
  fileMention,
  extractDroppedFiles,
  getFirstDroppedFile,
  hasDraggedFiles,
  installWindowFileDropGuard,
} from '../src/utils/fileDrop.ts';
import { readDesktopDrop } from '../src/services/desktopDrop.ts';
import { ComposerDrafts } from '../src/services/composerDrafts.ts';
import {
  computePerImageBase64Budget,
  computeScaledDimensions,
  extractBase64FromDataUrl,
  prepareVisionImageAttachment,
} from '../src/utils/imageCompress.ts';
import {
  copyImageToClipboard,
  downloadImage,
  openImageInNewWindow,
  saveImageAs,
  suggestImageFilename,
} from '../src/services/imageActions.ts';
import {
  getRegisteredImageBlob,
  imageAttachmentFingerprint,
  indexOriginalImagePathsFromEvents,
  invalidateOriginalImages,
  readOriginalImage,
  registerImageBlobUrl,
  rememberSessionOriginalImage,
  resolveOriginalImagePath,
  unregisterImageBlobUrl,
} from '../src/services/originalImagePreview.ts';

test('hasDraggedFiles detects Files type, file items, and FileList entries while ignoring text drags', () => {
  assert.equal(hasDraggedFiles(null), false);
  assert.equal(hasDraggedFiles(undefined), false);
  assert.equal(hasDraggedFiles({ types: ['text/plain', 'text/html'] }), false);
  assert.equal(hasDraggedFiles({ types: ['Files'] }), true);
  // Array-like DOMStringList compatibility (WebKit)
  assert.equal(hasDraggedFiles({ types: { 0: 'public.file-url', 1: 'Files', length: 2 } }), true);
  assert.equal(hasDraggedFiles({ types: [], items: [{ kind: 'string' }] }), false);
  assert.equal(hasDraggedFiles({ types: [], items: [{ kind: 'file' }] }), true);
  const fakeFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });
  assert.equal(hasDraggedFiles({ types: [], files: [fakeFile] }), true);
});

test('getFirstDroppedFile prefers dataTransfer.files and falls back to file DataTransferItems', () => {
  const fileA = new File(['a'], 'a.png', { type: 'image/png' });
  const fileB = new File(['b'], 'b.txt', { type: 'text/plain' });
  assert.equal(getFirstDroppedFile(null), null);
  assert.equal(getFirstDroppedFile({ files: [fileA, fileB] }), fileA);
  assert.equal(
    getFirstDroppedFile({
      files: [],
      items: [
        { kind: 'string', getAsFile: () => null },
        { kind: 'file', getAsFile: () => fileB },
      ],
    }),
    fileB,
  );
  assert.equal(
    getFirstDroppedFile({
      files: [],
      items: [{ kind: 'string', getAsFile: () => fileA }],
    }),
    null,
  );

  // Directory entries are skipped and reported separately while multiple files are preserved.
  const folderStub = new File([], 'folder');
  const extracted = extractDroppedFiles({
    files: [folderStub, fileA, fileB],
    items: [
      { kind: 'file', getAsFile: () => folderStub, webkitGetAsEntry: () => ({ isDirectory: true }) },
      { kind: 'file', getAsFile: () => fileA, webkitGetAsEntry: () => ({ isDirectory: false, isFile: true }) },
      { kind: 'file', getAsFile: () => fileB, webkitGetAsEntry: () => ({ isDirectory: false, isFile: true }) },
    ],
  });
  assert.equal(extracted.skippedDirectories, 1);
  assert.deepEqual(extracted.files, [fileA, fileB]);
});

test('installWindowFileDropGuard prevents default file navigation outside drop zones without blocking handled or text drags', () => {
  const listeners = new Map<string, (event: unknown) => void>();
  const fakeWindow = {
    addEventListener(type: string, fn: (event: unknown) => void) {
      listeners.set(type, fn);
    },
    removeEventListener(type: string) {
      listeners.delete(type);
    },
  };

  const cleanup = installWindowFileDropGuard(fakeWindow as unknown as Window);
  assert.ok(listeners.has('dragover'));
  assert.ok(listeners.has('drop'));

  // Unhandled file dragover outside composer: prevented and dropEffect set to none.
  const fileDragOver = {
    defaultPrevented: false,
    dataTransfer: { types: ['Files'], dropEffect: 'copy' as DataTransfer['dropEffect'] },
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
  listeners.get('dragover')!(fileDragOver);
  assert.equal(fileDragOver.defaultPrevented, true);
  assert.equal(fileDragOver.dataTransfer.dropEffect, 'none');

  // Unhandled file drop outside composer: prevented so WebView does not navigate.
  const fileDrop = {
    defaultPrevented: false,
    dataTransfer: { types: ['Files'] },
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
  listeners.get('drop')!(fileDrop);
  assert.equal(fileDrop.defaultPrevented, true);

  // Already-handled composer dragover: left untouched (keeps dropEffect = copy).
  const handledDragOver = {
    defaultPrevented: true,
    dataTransfer: { types: ['Files'], dropEffect: 'copy' as DataTransfer['dropEffect'] },
    preventDefault() {
      throw new Error('should not call preventDefault again');
    },
  };
  listeners.get('dragover')!(handledDragOver);
  assert.equal(handledDragOver.dataTransfer.dropEffect, 'copy');

  // Plain text drag: ignored so text selection dragging still works.
  const textDragOver = {
    defaultPrevented: false,
    dataTransfer: { types: ['text/plain'], dropEffect: 'move' as DataTransfer['dropEffect'] },
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
  listeners.get('dragover')!(textDragOver);
  assert.equal(textDragOver.defaultPrevented, false);
  assert.equal(textDragOver.dataTransfer.dropEffect, 'move');

  cleanup();
  assert.equal(listeners.size, 0);
});

test('ComposerDrafts persists attachments per draft key across composer unmounts and notifies subscribers', () => {
  const drafts = new ComposerDrafts();
  let notifications = 0;
  const unsubscribe = drafts.subscribe(() => {
    notifications += 1;
  });

  const fileA = new File(['png-bytes'], 'diagram.png', { type: 'image/png' });
  const fileB = new File(['pdf-bytes'], 'spec.pdf', { type: 'application/pdf' });
  const attachmentA = { file: fileA, imagePreview: 'data:image/png;base64,cG5n', attachmentId: 'att-a' };
  const attachmentB = { file: fileB, imagePreview: null, attachmentId: 'att-b' };

  assert.equal(drafts.attachment('repo-a'), null);

  // Clearing an absent attachment does not fire spurious notifications.
  drafts.clearAttachment('repo-a');
  assert.equal(notifications, 0);

  drafts.setAttachment('repo-a', attachmentA);
  drafts.setAttachment('repo-b', attachmentB);
  assert.equal(notifications, 2);
  assert.equal(drafts.attachment('repo-a'), attachmentA);
  assert.equal(drafts.attachment('repo-b'), attachmentB);

  drafts.clearAttachment('repo-a');
  assert.equal(notifications, 3);
  assert.equal(drafts.attachment('repo-a'), null);
  assert.equal(drafts.attachment('repo-b'), attachmentB);

  unsubscribe();
  drafts.clearAttachment('repo-b');
  assert.equal(notifications, 3);
  assert.equal(drafts.attachment('repo-b'), null);

  // Multi-attachment add/update/move/remove lifecycle.
  drafts.addAttachments('unbound', [attachmentA, attachmentB]);
  assert.equal(drafts.attachments('unbound').length, 2);
  drafts.updateAttachment('unbound', 'att-b', { uploadedPath: '/data/attachment-inputs/id/spec.pdf' });
  assert.equal(drafts.attachments('unbound')[1].uploadedPath, '/data/attachment-inputs/id/spec.pdf');
  drafts.moveAttachments('unbound', 'bound');
  assert.equal(drafts.attachments('unbound').length, 0);
  assert.equal(drafts.attachments('bound').length, 2);
  const removed = drafts.removeAttachment('bound', 'att-b');
  assert.equal(removed?.uploadedPath, '/data/attachment-inputs/id/spec.pdf');
  assert.deepEqual(drafts.attachments('bound'), [attachmentA]);
});

test('attachment ownership survives edits but ends on transfer or acceptance, not a late reply', () => {
  const drafts = new ComposerDrafts();
  const file = new File(['first'], 'first.txt');
  const first = { file, imagePreview: null, attachmentId: 'first' };
  drafts.addAttachments('home', [first]);
  const generation = drafts.attachmentSlot('home').generation;
  drafts.removeAttachment('home', 'first');
  assert.equal(drafts.attachmentSlot('home').generation, generation);
  drafts.addAttachments('home', [first]);
  const sent = drafts.attachmentSlot('home');
  const files = drafts.takeAttachments('home');
  assert.notEqual(drafts.attachmentSlot('home').generation, generation);
  drafts.addAttachments('home', [...files, { ...first, attachmentId: 'new' }]);
  const next = drafts.attachmentSlot('home');
  drafts.acceptAttachments('home', sent);
  assert.equal(drafts.attachmentSlot('home'), next);
  drafts.acceptAttachments('home', next);
  assert.notEqual(drafts.attachmentSlot('home').generation, next.generation);
  assert.equal(drafts.attachments('home').length, 0);
});

test('computeScaledDimensions scales oversized images proportionally and never upscales small ones', () => {
  assert.deepEqual(computeScaledDimensions(800, 600, 2000, 2000), { width: 800, height: 600, scaled: false });
  assert.deepEqual(computeScaledDimensions(5120, 2880, 2000, 2000), { width: 2000, height: 1125, scaled: true });
  assert.deepEqual(computeScaledDimensions(1500, 3000, 2000, 2000), { width: 1000, height: 2000, scaled: true });
  assert.equal(extractBase64FromDataUrl('data:image/png;base64,QUJD'), 'QUJD');
  assert.equal(extractBase64FromDataUrl('QUJD'), 'QUJD');
});

test('desktop drop IPC retains original spellings even when a label would change', async t => {
  const host = globalThis as Record<string, unknown>;
  const before = host.__TAURI_INTERNALS__;
  t.after(() => {
    if (before === undefined) delete host.__TAURI_INTERNALS__;
    else host.__TAURI_INTERNALS__ = before;
  });
  for (const [path, name] of [
    ['/Repo/资料 [1]/a\\b.txt', 'a\\b.txt'],
    ['\\\\?\\C:\\Repo\\a b.txt', 'a b.txt'],
  ]) {
    host.__TAURI_INTERNALS__ = { invoke(command: string, params: unknown) {
      assert.equal(command, 'read_desktop_drop');
      assert.deepEqual(params, { path, limit: 2, referenceOnly: false });
      return [1, 2];
    } };
    const file = await readDesktopDrop(path, 2);
    assert.ok(file instanceof File);
    assert.equal(file.name, name);
  }
});

test('shared drop suggestions compare path components without granting access', () => {
  for (const row of cases.paths) {
    if ('root' in row) assert.equal(droppedProjectPath(row.input, row.root), row.relative, row.input);
  }
  assert.equal(droppedProjectPath('/tmp/a', '/'), 'tmp/a');
  assert.equal(droppedProjectPath('C:/Users/name', 'C:/'), 'Users/name');
  assert.equal(droppedProjectPath('C:/Users/name', 'C:'), null);
  assert.equal(droppedProjectPath('/Repo/a', '/Repo/../Repo'), null);
  assert.equal(droppedProjectPath('/Repo/a\0b', '/Repo'), null);
});

test('native references use the project boundary, preserve spelling and quote like @ completion', () => {
  assert.equal(droppedProjectPath('/home/repo/file.ts', '/home/repo/'), 'file.ts');
  assert.equal(droppedProjectPath('/home/repo', '/home/repo/'), '.');
  assert.equal(droppedProjectPath('/home/repo-copy/file.ts', '/home/repo'), null);
  assert.equal(droppedProjectPath('/home/repo/../file.ts', '/home/repo'), null);
  assert.equal(droppedProjectPath('file.ts', '/home/repo'), null);
  assert.equal(droppedProjectPath('C:\\Repo\\src\\App.tsx', 'c:/repo'), 'src/App.tsx');
  assert.equal(droppedProjectPath('\\\\server\\share\\dir', '\\\\server\\share'), 'dir');
  assert.equal(fileMention('src/a b.ts'), '@"src/a b.ts"');
  assert.equal(fileMention('src/test.ts'), '@src/test.ts');
});

test('Windows drops match persisted UNC and extended workspace paths without crossing shares', () => {
  for (const root of ['//server/share/Project/', '//?/UNC/server/share/Project', '\\\\?\\UNC\\server\\share\\Project']) {
    assert.equal(droppedProjectPath('\\\\Server\\Share\\project\\目录\\File.ts', root), '目录/File.ts');
    assert.equal(droppedProjectPath('\\\\?\\UNC\\Server\\Share\\Project', root), '.');
    assert.equal(droppedProjectPath('\\\\Server\\Share2\\Project\\file.ts', root), null);
    assert.equal(droppedProjectPath('\\\\Server\\Share\\Project\\..\\file.ts', root), null);
  }
  assert.equal(droppedProjectPath('C:\\Repo\\Readme', '//?/c:/repo'), 'Readme');
  assert.equal(droppedProjectPath('C:', 'C:\\'), null);
  assert.equal(droppedProjectPath('/Repo/dir\\File.ts', '/Repo'), 'dir\\File.ts');
  assert.equal(droppedProjectPath('/repo/File.ts', '/Repo'), null);
});

test('image budget preserves uneven originals and only shares the overflow among large images', () => {
  const budget = (bytes: number, sizes: number[]) =>
    computePerImageBase64Budget(bytes, sizes.map(size => ({ size }) as File));
  assert.equal(budget(24_000_000, [18_000_000]), 24_000_000);
  assert.equal(budget(24_000_000, [15_000_000, 3_000_000]), 24_000_000);
  assert.equal(budget(24_000_000, [20_000_000, 3_000_000]), 20_000_000);
  assert.equal(budget(24_000_000, [10_000_000, 3_000_000, 12_000_000]), 10_000_000);
  assert.equal(budget(12, [4, 1]), 12);
  assert.equal(budget(0, [3]), 0);
});

test('prepareVisionImageAttachment preserves small images and compresses oversized ones with binary quality search', async () => {
  const host = globalThis as Record<string, unknown>;
  const prevImage = host.Image;
  const prevDocument = host.document;

  const tinyFile = new File(['abc'], 'small.png', { type: 'image/png' });
  const tinyResult = await prepareVisionImageAttachment(
    tinyFile,
    'image/png',
    'data:image/png;base64,YWJj',
    { maxBase64Bytes: 100 },
  );
  assert.equal(tinyResult.mimeType, 'image/png');
  assert.equal(tinyResult.data, 'YWJj');
  assert.equal(tinyResult.compressed, false);

  // Simulate an oversized 5K PNG whose WebP encoder is unavailable (like older
  // WKWebView returning PNG), verifying progressive downscaling, single draw on
  // the final target canvas across quality probes, binary search picking higher
  // quality than coarse stepping, and prompt canvas release.
  const canvasCalls: Array<{ width: number; height: number; mimeType: string; quality?: number }> = [];
  const finalCanvasDraws: number[] = [];
  let createdCanvases: Array<{ width: number; height: number; draws: number }> = [];
  class FakeImage {
    naturalWidth = 5120;
    naturalHeight = 2880;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_value: string) {
      queueMicrotask(() => this.onload?.());
    }
  }
  const fakeDocument = {
    createElement(tag: string) {
      assert.equal(tag, 'canvas');
      const canvas = {
        width: 0,
        height: 0,
        draws: 0,
        getContext() {
          return {
            fillStyle: '',
            globalCompositeOperation: 'source-over',
            imageSmoothingEnabled: false,
            imageSmoothingQuality: 'low',
            fillRect() {},
            drawImage() {
              canvas.draws += 1;
            },
          };
        },
        toDataURL(mimeType: string, quality?: number) {
          canvasCalls.push({ width: this.width, height: this.height, mimeType, quality });
          if (this.width === 2000 && this.height === 1125) {
            finalCanvasDraws.push(this.draws);
          }
          // Simulate WebKit falling back to PNG when asked for WebP.
          if (mimeType === 'image/png' || mimeType === 'image/webp') {
            return `data:image/png;base64,${'P'.repeat(2000)}`;
          }
          // Monotonic size with quality: q <= 0.82 fits within 800 bytes.
          const q = quality ?? 0.92;
          const len = q <= 0.82 ? Math.round(q * 900) : 1200;
          return `data:image/jpeg;base64,${'J'.repeat(len)}`;
        },
      };
      createdCanvases.push(canvas);
      return canvas;
    },
  };

  try {
    host.Image = FakeImage;
    host.document = fakeDocument;
    const hugeBase64 = 'X'.repeat(5000);
    const hugeFile = new File(['huge'], 'retina.png', { type: 'image/png' });
    const compressed = await prepareVisionImageAttachment(
      hugeFile,
      'image/png',
      `data:image/png;base64,${hugeBase64}`,
      { maxWidth: 2000, maxHeight: 2000, maxBase64Bytes: 800 },
    );
    assert.equal(compressed.mimeType, 'image/jpeg');
    assert.equal(compressed.compressed, true);
    assert.equal(compressed.width, 2000);
    assert.equal(compressed.height, 1125);
    assert.ok(compressed.data.length <= 800);
    // Binary search should find a quality > 0.75 (around 0.78-0.82) rather than settling for 0.75.
    assert.ok(compressed.data.length > 680, `expected binary search to find higher quality, got ${compressed.data.length}`);
    assert.equal(canvasCalls[0].width, 2000);
    assert.equal(canvasCalls[0].height, 1125);
    assert.ok(finalCanvasDraws.every(draws => draws === 1), 'must draw once on target canvas across all quality probes');
    assert.ok(createdCanvases.every(c => c.width === 0 && c.height === 0), 'all canvases must be released after encoding');

    // When even the smallest encoded output still exceeds the byte budget, fail explicitly.
    await assert.rejects(
      () => prepareVisionImageAttachment(
        hugeFile,
        'image/png',
        `data:image/png;base64,${hugeBase64}`,
        { maxWidth: 2000, maxHeight: 2000, maxBase64Bytes: 100 },
      ),
      /maximum supported size/i,
    );
  } finally {
    if (prevImage === undefined) delete host.Image;
    else host.Image = prevImage;
    if (prevDocument === undefined) delete host.document;
    else host.document = prevDocument;
  }
});

test('prepareVisionImageAttachment uses WebP only on overflow, preserves PNGs that fit, and picks dark matte for light transparent foregrounds', async () => {
  const host = globalThis as Record<string, unknown>;
  const prevImage = host.Image;
  const prevDocument = host.document;

  try {
    // 1. WebP preferred over JPEG when supported by canvas encoder.
    class Fake4KImage {
      naturalWidth = 3840;
      naturalHeight = 2160;
      onload: (() => void) | null = null;
      set src(_v: string) { queueMicrotask(() => this.onload?.()); }
    }
    host.Image = Fake4KImage;
    host.document = {
      createElement() {
        return {
          width: 0,
          height: 0,
          getContext() {
            return {
              fillStyle: '',
              globalCompositeOperation: 'source-over',
              imageSmoothingEnabled: true,
              imageSmoothingQuality: 'high',
              fillRect() {},
              drawImage() {},
            };
          },
          toDataURL(mimeType: string) {
            if (mimeType === 'image/png') return `data:image/png;base64,${'P'.repeat(2500)}`;
            if (mimeType === 'image/webp') return `data:image/webp;base64,${'W'.repeat(500)}`;
            return `data:image/jpeg;base64,${'J'.repeat(700)}`;
          },
        };
      },
    };
    const webpChoice = await prepareVisionImageAttachment(
      new File(['4k'], 'ui.png', { type: 'image/png' }),
      'image/png',
      `data:image/png;base64,${'X'.repeat(4000)}`,
      { maxWidth: 2000, maxHeight: 2000, maxBase64Bytes: 1000 },
    );
    assert.equal(webpChoice.mimeType, 'image/webp');
    assert.equal(webpChoice.compressed, true);

    // 2. An in-budget downscaled PNG stays lossless even if WebP would be smaller.
    host.document = {
      createElement() {
        return {
          width: 0,
          height: 0,
          getContext() {
            return {
              fillStyle: '',
              globalCompositeOperation: 'source-over',
              imageSmoothingEnabled: true,
              imageSmoothingQuality: 'high',
              fillRect() {},
              drawImage() {},
            };
          },
          toDataURL(mimeType: string) {
            if (mimeType === 'image/png') return `data:image/png;base64,${'P'.repeat(400)}`;
            return `data:image/webp;base64,${'W'.repeat(80)}`;
          },
        };
      },
    };
    const losslessChoice = await prepareVisionImageAttachment(
      new File(['diagram'], 'diagram.png', { type: 'image/png' }),
      'image/png',
      `data:image/png;base64,${'X'.repeat(4000)}`,
      { maxWidth: 2000, maxHeight: 2000, maxBase64Bytes: 1000 },
    );
    assert.equal(losslessChoice.mimeType, 'image/png');
    assert.equal(losslessChoice.compressed, true);

    // No decode, dimension check or canvas for any original that fits the turn.
    let decodes = 0;
    host.Image = class { constructor() { decodes++; throw new Error('unexpected decode'); } };
    for (const mime of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
      const data = 'X'.repeat(5_000_000);
      const image = await prepareVisionImageAttachment(
        new File(['original'], 'shot', { type: mime }), mime, `data:${mime};base64,${data}`,
        { maxBase64Bytes: data.length },
      );
      assert.deepEqual(image, { mimeType: mime, data, compressed: false });
    }
    assert.equal(decodes, 0);

    // 4. White foreground on transparent PNG selects dark #1e1e1e JPEG matte.
    const mattesUsed: string[] = [];
    host.Image = Fake4KImage;
    host.document = {
      createElement() {
        return {
          width: 0,
          height: 0,
          getContext() {
            const ctx = {
              fillStyle: '',
              globalCompositeOperation: 'source-over',
              imageSmoothingEnabled: true,
              imageSmoothingQuality: 'high',
              fillRect() {
                if (ctx.globalCompositeOperation === 'destination-over') {
                  mattesUsed.push(ctx.fillStyle);
                }
              },
              drawImage() {},
              getImageData() {
                // Half transparent, half pure white (255, 255, 255, 255).
                return { data: new Uint8ClampedArray([0, 0, 0, 0, 255, 255, 255, 255]) };
              },
            };
            return ctx;
          },
          toDataURL(mimeType: string) {
            if (mimeType === 'image/png' || mimeType === 'image/webp') {
              return `data:image/png;base64,${'P'.repeat(2500)}`;
            }
            return `data:image/jpeg;base64,${'J'.repeat(400)}`;
          },
        };
      },
    };
    host.Image = Fake4KImage;
    const darkMatteResult = await prepareVisionImageAttachment(
      new File(['white-icon'], 'icon.png', { type: 'image/png' }),
      'image/png',
      `data:image/png;base64,${'X'.repeat(4000)}`,
      { maxWidth: 2000, maxHeight: 2000, maxBase64Bytes: 1000 },
    );
    assert.equal(darkMatteResult.mimeType, 'image/jpeg');
    assert.equal(mattesUsed[0], '#1e1e1e');
  } finally {
    if (prevImage === undefined) delete host.Image;
    else host.Image = prevImage;
    if (prevDocument === undefined) delete host.document;
    else host.document = prevDocument;
  }
});

// Model source sizes without allocating hundreds of MiB in the test process.
const sizedImage = (mib: number): Blob => Object.defineProperty(new Blob(['png']), 'size', { value: mib * 1024 * 1024 });

test('original image caches evict by bytes and recency without retiring a mounted preview', async t => {
  t.after(() => invalidateOriginalImages());
  const read = async () => sizedImage(32);
  const get = (path: string) => readOriginalImage({ originalPath: path }, read);
  const a = await get('a'), b = await get('b');
  const url = registerImageBlobUrl('blob:test/pinned', b!);
  t.after(() => unregisterImageBlobUrl(url));
  await get('c');
  assert.equal(await get('a'), a);
  await get('d');
  assert.equal(await get('a'), a);
  assert.notEqual(await get('b'), b);
  assert.equal(getRegisteredImageBlob(url), b);
  const large = () => readOriginalImage({ originalPath: 'huge' }, async () => sizedImage(97));
  assert.notEqual(await large(), await large(), 'oversized originals are usable but not cached');

  const image = { type: 'image' as const, mimeType: 'image/png', data: 'first' };
  const key = rememberSessionOriginalImage(image, sizedImage(60));
  const other = { ...image, data: 'other' };
  const second = rememberSessionOriginalImage(other, sizedImage(60));
  const session = (sessionOriginalKey: string) => readOriginalImage({ sessionOriginalKey }, read);
  assert.equal(await session(key), null);
  assert.equal((await session(second))?.size, 60 * 1024 * 1024);
  indexOriginalImagePathsFromEvents([{ type: 'node_messaged', queued: true, node: 'task', instruction: '', sequence: 1, timestamp: 1, images: [other] }], 'run');
  invalidateOriginalImages('run');
  assert.equal(await session(second), null);
});

test('a managed original path takes precedence over a matching compressed preview from another Run', async t => {
  t.after(() => invalidateOriginalImages());
  const preview = { type: 'image' as const, mimeType: 'image/png', data: 'same-preview' };
  const sessionOriginalKey = rememberSessionOriginalImage(preview, new Blob(['first original']));
  indexOriginalImagePathsFromEvents([{ type: 'node_messaged', queued: true, node: 'task', instruction: '', sequence: 1, timestamp: 1, images: [preview] }], 'first');
  const managed = new Blob(['second original']);
  const target = { sessionOriginalKey, originalPath: '/root/attachment-inputs/second/id/file.png' };
  assert.equal(await readOriginalImage(target, async () => managed), managed);
  assert.equal(await readOriginalImage(target, async () => { throw new Error('expected cache hit'); }), managed);
  const attached = { ...preview, originalPath: target.originalPath };
  indexOriginalImagePathsFromEvents([{ type: 'node_messaged', queued: true, node: 'task', instruction: '', sequence: 2, timestamp: 2, images: [attached] }], 'second');
  assert.equal(resolveOriginalImagePath(preview, 'first'), undefined);
  assert.equal(resolveOriginalImagePath(preview, 'second'), target.originalPath);
  assert.equal(await readOriginalImage({ sessionOriginalKey, runId: 'second' }, async () => managed), null);
  assert.equal(await readOriginalImage({ sessionOriginalKey }, async () => managed), null);
  const session = async (runId: string) => (await readOriginalImage({ sessionOriginalKey, runId }, async () => managed))?.text();
  assert.equal(await session('first'), 'first original');
  rememberSessionOriginalImage(preview, new Blob(['another source']), 'third');
  assert.equal(await session('first'), 'first original');
  assert.equal(await session('third'), 'another source');
  invalidateOriginalImages('third');
  assert.equal(await session('third'), undefined);
  assert.equal(await session('first'), 'first original');
});

test('matching previews in different Runs retain independent managed paths, including before a draft is sent', t => {
  t.after(() => invalidateOriginalImages());
  const preview = { type: 'image' as const, mimeType: 'image/png', data: 'same-preview' };
  const index = (path: string, run?: string) => indexOriginalImagePathsFromEvents([
    { type: 'node_messaged', queued: true, node: 'task', instruction: '', sequence: 1, timestamp: 1, images: [{ ...preview, originalPath: path }] },
  ], run);
  index('/first.png', 'first');
  index('/second.png', 'second');
  index('/draft.png');
  assert.equal(resolveOriginalImagePath(preview, 'unrelated'), undefined);
  assert.equal(resolveOriginalImagePath(preview, 'first'), '/first.png');
  assert.equal(resolveOriginalImagePath(preview, 'second'), '/second.png');
  assert.equal(resolveOriginalImagePath(preview), '/draft.png');
  index('/draft.png', 'confirmed');
  assert.equal(resolveOriginalImagePath(preview), undefined);
  invalidateOriginalImages('second');
  assert.equal(resolveOriginalImagePath(preview, 'second'), undefined);
  assert.equal(resolveOriginalImagePath(preview, 'first'), '/first.png');
  assert.equal(resolveOriginalImagePath(preview, 'confirmed'), '/draft.png');
});

test('replaying another conversation cannot claim an unsent original by thumbnail', async t => {
  t.after(() => invalidateOriginalImages());
  const image = { type: 'image' as const, mimeType: 'image/png', data: 'same-preview' };
  const original = new Blob(['private draft']);
  const sessionOriginalKey = rememberSessionOriginalImage(image, original);
  indexOriginalImagePathsFromEvents([{ type: 'node_messaged', queued: true, node: 'task', instruction: '', sequence: 1, timestamp: 1, images: [{ ...image }] }], 'unrelated');
  const read = (runId?: string) => readOriginalImage({ sessionOriginalKey, runId }, async () => original);
  assert.equal(await read('unrelated'), null);
  assert.equal(await read(), original);
});

test('original image deletion fences in-flight loads and leaves other Runs cached', async t => {
  t.after(() => invalidateOriginalImages());
  const image = { type: 'image' as const, mimeType: 'image/png', data: 'small', originalPath: '/pre-run/image' };
  indexOriginalImagePathsFromEvents([{ type: 'node_messaged', queued: true, node: 'task', instruction: '', sequence: 1, timestamp: 1, images: [image] }], 'run');
  const target = { originalPath: image.originalPath, sessionOriginalKey: imageAttachmentFingerprint(image) };
  const other = { originalPath: '/other', runId: 'other' };
  const read = async () => new Blob(['image']);
  const retained = await readOriginalImage(other, read);
  let calls = 0;
  const pending = () => readOriginalImage(target, async () => { calls++; return read(); });
  const first = pending(), second = pending();
  assert.equal(calls, 1);
  invalidateOriginalImages('run');
  const fresh = pending();
  assert.equal(await first, null);
  assert.equal(await second, null);
  assert.ok(await fresh);
  assert.equal(await pending(), await fresh);
  assert.equal(calls, 2);
  assert.equal(resolveOriginalImagePath({ ...image, originalPath: undefined }, 'run'), undefined);
  assert.equal(await readOriginalImage(other, read), retained);
});

test('imageActions suggests clean filenames and delegates download/save-as/open to Tauri desktop commands', async () => {
  assert.equal(
    suggestImageFilename({ workspacePath: 'artifacts/screenshots/01-main-menu.png', mimeType: 'image/png' }),
    '01-main-menu.png',
  );
  assert.equal(
    suggestImageFilename({ name: 'chart.png', mimeType: 'image/webp' }),
    'chart.webp',
  );
  assert.equal(
    suggestImageFilename({ alt: 'Diagram: Overview', mimeType: 'image/jpeg' }),
    'Diagram Overview.jpg',
  );
  assert.equal(
    suggestImageFilename({ mimeType: 'image/png' }),
    'image.png',
  );

  const host = globalThis as Record<string, unknown>;
  const prevTauri = host.__TAURI_INTERNALS__;
  const prevFetch = host.fetch;
  const prevNavigator = Object.getOwnPropertyDescriptor(host, 'navigator');
  const calls: Array<{ cmd: string; args: ArrayBuffer | Record<string, unknown> }> = [];
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  try {
    host.__TAURI_INTERNALS__ = {
      invoke: async (cmd: string, args: ArrayBuffer | Record<string, unknown>) => {
        calls.push({ cmd, args });
        if (!(args instanceof ArrayBuffer)) {
          if (args.filename === 'reuse.png') return { path: 'saved', reference: 'renewed' };
          if (args.filename === 'lost.png') throw new Error('reply lost');
          return { missing: true };
        }
        return { path: '/Users/test/Downloads/shot.png', reference: 'opaque' };
      },
    };
    host.fetch = async () => new Response(pngBytes, { headers: { 'Content-Type': 'image/png' } });
    Object.defineProperty(host, 'navigator', {
      configurable: true,
      value: { platform: 'MacIntel', userAgent: 'Macintosh' },
    });

    await downloadImage({ src: 'blob:http://127.0.0.1/shot', workspacePath: 'artifacts/shot.png' });
    await saveImageAs({ src: 'blob:http://127.0.0.1/shot', workspacePath: 'artifacts/shot.png' });
    await openImageInNewWindow({ src: 'blob:http://127.0.0.1/shot', workspacePath: 'artifacts/shot.png' });

    assert.equal(calls.length, 3);
    const checkPacket = (index: number, cmd: string, name: string, prompt: boolean) => {
      const call = calls[index];
      assert.equal(call.cmd, cmd);
      assert.ok(call.args instanceof ArrayBuffer);
      const size = new DataView(call.args).getUint16(1, true);
      assert.equal(new Uint8Array(call.args)[0], Number(prompt));
      assert.equal(new TextDecoder().decode(call.args.slice(3, 3 + size)), name);
      assert.deepEqual(new Uint8Array(call.args.slice(3 + size)), pngBytes);
    };
    checkPacket(0, 'save_desktop_image', 'shot.png', false);
    checkPacket(1, 'save_desktop_image', 'shot.png', true);
    checkPacket(2, 'open_desktop_image', 'shot.png', false);

    // Data URLs and registered blob URLs must succeed even when fetch() is blocked by CSP or WebKit quirks.
    host.fetch = async () => {
      throw new TypeError('Load failed');
    };
    const registeredUrl = 'blob:tauri://localhost/registered-shot';
    registerImageBlobUrl(registeredUrl, new Blob([pngBytes], { type: 'image/png' }));
    try {
      await downloadImage({ src: 'data:image/png;base64,iVBORw0KGgo=', name: 'inline.png' });
      await openImageInNewWindow({ src: registeredUrl, workspacePath: 'plots/chart.png' });
      await downloadImage({ src: registeredUrl, name: '图.png' });
      assert.equal(await downloadImage({ src: registeredUrl, name: 'reuse.png' }), 'saved');
      await assert.rejects(downloadImage({ src: registeredUrl, name: 'lost.png' }), /reply lost/);
    } finally {
      unregisterImageBlobUrl(registeredUrl);
    }

    assert.equal(calls.length, 9, 'do not re-upload after a lost save reply');
    assert.deepEqual(calls[7].args, { reference: 'opaque', filename: 'reuse.png', prompt: false });
    assert.deepEqual(calls[8].args, { reference: 'renewed', filename: 'lost.png', prompt: false });
    checkPacket(3, 'save_desktop_image', 'inline.png', false);
    checkPacket(4, 'open_desktop_image', 'chart.png', false);
    assert.deepEqual(calls[5].args, { reference: 'opaque', filename: '图.png', prompt: false });
    checkPacket(6, 'save_desktop_image', '图.png', false);
  } finally {
    if (prevTauri === undefined) delete host.__TAURI_INTERNALS__;
    else host.__TAURI_INTERNALS__ = prevTauri;
    if (prevFetch === undefined) delete host.fetch;
    else host.fetch = prevFetch;
    if (prevNavigator) Object.defineProperty(host, 'navigator', prevNavigator);
  }
});

test('copyImageToClipboard invokes navigator.clipboard.write synchronously for WebKit gesture preservation and falls back cleanly', async () => {
  const host = globalThis as Record<string, unknown>;
  const prevNavigator = Object.getOwnPropertyDescriptor(host, 'navigator');
  const prevClipboardItem = host.ClipboardItem;
  const prevFetch = host.fetch;
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  let resolveFetch!: (response: Response) => void;
  let clipboardWriteCalledSync = false;
  let writtenItems: unknown[] = [];

  class FakeClipboardItem {
    items: Record<string, Blob | Promise<Blob>>;
    constructor(items: Record<string, Blob | Promise<Blob>>) {
      this.items = items;
    }
  }

  try {
    host.ClipboardItem = FakeClipboardItem;
    const fetchStarted = new Promise<void>((resolve) => {
      host.fetch = () => {
        resolve();
        return new Promise<Response>((res) => { resolveFetch = res; });
      };
    });
    Object.defineProperty(host, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          write: async (items: unknown[]) => {
            clipboardWriteCalledSync = true;
            writtenItems = items;
            const entry = (items[0] as FakeClipboardItem).items['image/png'];
            const blob = await entry;
            assert.equal(blob.type, 'image/png');
          },
        },
      },
    });

    const copyPromise = copyImageToClipboard({ src: 'https://example.test/shot.png' });
    // Must call navigator.clipboard.write before fetch resolves so Safari/WKWebView retains user activation.
    assert.equal(clipboardWriteCalledSync, true);
    assert.equal(writtenItems.length, 1);
    assert.ok((writtenItems[0] as FakeClipboardItem).items['image/png'] instanceof Promise);

    await fetchStarted;
    resolveFetch(new Response(pngBytes, { headers: { 'Content-Type': 'image/png' } }));
    assert.equal(await copyPromise, true);

    // Fallback path when ClipboardItem rejects a Promise value.
    let attempts = 0;
    class SyncOnlyClipboardItem {
      items: Record<string, Blob>;
      constructor(items: Record<string, Blob | Promise<Blob>>) {
        attempts += 1;
        if (items['image/png'] instanceof Promise) {
          throw new TypeError('Promise not supported');
        }
        this.items = items as Record<string, Blob>;
      }
    }
    host.ClipboardItem = SyncOnlyClipboardItem;
    host.fetch = async () => new Response(pngBytes, { headers: { 'Content-Type': 'image/png' } });
    assert.equal(await copyImageToClipboard({ src: 'https://example.test/shot.png' }), true);
    assert.equal(attempts, 2);
  } finally {
    if (prevNavigator) Object.defineProperty(host, 'navigator', prevNavigator);
    else delete host.navigator;
    if (prevClipboardItem === undefined) delete host.ClipboardItem;
    else host.ClipboardItem = prevClipboardItem;
    if (prevFetch === undefined) delete host.fetch;
    else host.fetch = prevFetch;
  }
});

test('ComposerDrafts.clearAllAttachments revokes object URLs and unregisters blobs across all keys', () => {
  const prevRevoke = URL.revokeObjectURL;
  const revoked: string[] = [];
  URL.revokeObjectURL = (url: string) => { revoked.push(url); };
  try {
    const drafts = new ComposerDrafts();
    const fileA = new File(['a'], 'a.png', { type: 'image/png' });
    const fileB = new File(['b'], 'b.png', { type: 'image/png' });
    const urlA = registerImageBlobUrl('blob:test/clear-all-a', fileA);
    const urlB = registerImageBlobUrl('blob:test/clear-all-b', fileB);
    drafts.addAttachments('k1', [{ file: fileA, imagePreview: urlA, previewIsObjectUrl: true, attachmentId: 'a1' }]);
    drafts.addAttachments('k2', [{ file: fileB, imagePreview: urlB, previewIsObjectUrl: true, attachmentId: 'b1' }]);

    assert.equal(getRegisteredImageBlob(urlA), fileA);
    assert.equal(getRegisteredImageBlob(urlB), fileB);

    drafts.clearAllAttachments();

    assert.deepEqual(revoked.sort(), [urlA, urlB]);
    assert.equal(getRegisteredImageBlob(urlA), null);
    assert.equal(getRegisteredImageBlob(urlB), null);
    assert.equal(drafts.attachments('k1').length, 0);
    assert.equal(drafts.attachments('k2').length, 0);
  } finally {
    URL.revokeObjectURL = prevRevoke;
  }
});

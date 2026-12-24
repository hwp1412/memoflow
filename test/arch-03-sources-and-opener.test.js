'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const {
  locator,
  createPdfAdapter,
  createEpubAdapter,
  createMediaAdapter,
  createHtmlAdapter,
  createMarkdownAdapter,
  createDefaultSourceRegistry,
  createSourceOpener,
} = require('../src/sources/index.js');

const PDF_UUID = '11111111-1111-4111-8111-111111111111';
const EPUB_UUID = '22222222-2222-4222-8222-222222222222';
const EXTRACT_UUID = '33333333-3333-4333-8333-333333333333';
const MEDIA_UUID = '44444444-4444-4444-8444-444444444444';
const HTML_UUID = '55555555-5555-4555-8555-555555555555';

function makeMockEnv() {
  const files = new Map();
  const frontmatters = new Map();
  const rows = [];
  const calls = {
    openLinkText: [],
    openFile: [],
    ephemeral: [],
    openPdfForSource: [],
    openEpubForSource: [],
    setActiveLeaf: [],
    cursors: [],
  };

  function addFile(path, extension, fm = null) {
    const basename = path.split('/').pop().replace(/\.[^.]+$/, '');
    const file = { path, extension, basename };
    files.set(path, file);
    if (fm) {
      frontmatters.set(path, fm);
      rows.push({ tfile: file, fm });
    }
    return file;
  }

  const app = {
    vault: {
      getAbstractFileByPath: p => files.get(p) || null,
    },
    metadataCache: {
      getFileCache: f => (f && frontmatters.has(f.path) ? { frontmatter: frontmatters.get(f.path) } : null),
      getFirstLinkpathDest: link => {
        for (const f of files.values()) {
          if (f.path === link || f.basename === link || f.path === `${link}.md`) return f;
        }
        return null;
      },
    },
    workspace: {
      getLeavesOfType: () => [],
      setActiveLeaf: (leaf, opts) => calls.setActiveLeaf.push({ leaf, opts }),
      revealLeaf: () => {},
      openLinkText: async (linkText, sourcePath, newLeaf) => {
        calls.openLinkText.push({ linkText, sourcePath, newLeaf });
      },
      getLeaf: mode => ({
        mode,
        view: {
          editor: {
            setCursor: pos => calls.cursors.push(pos),
            scrollIntoView: () => {},
          },
        },
        openFile: async f => { calls.openFile.push({ path: f.path, mode }); },
        setEphemeralState: st => { calls.ephemeral.push(st); },
      }),
    },
  };

  const plugin = {
    app,
    getIRRows: () => rows,
    openPdfForSource: async (file, opts) => {
      calls.openPdfForSource.push({ path: file.path, opts });
    },
    openEpubForSource: async (file, opts) => {
      calls.openEpubForSource.push({ path: file.path, opts });
    },
  };

  return { app, plugin, files, frontmatters, rows, calls, addFile };
}

test('normalizeVaultPath delegates to obsidian.normalizePath when injected and normalizes messy paths', () => {
  const seen = [];
  const customNorm = raw => {
    seen.push(raw);
    return String(raw).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
  };

  assert.equal(locator.normalizeVaultPath('  [[/Books\\\\Deep//Book.pdf#page=4|Book]]  ', { normalizePath: customNorm }), 'Books/Deep/Book.pdf');
  assert.deepEqual(seen, ['/Books\\\\Deep//Book.pdf']);
  assert.equal(locator.normalizeVaultPath(''), '');
  assert.equal(locator.normalizeVaultPath('/'), '');
  assert.equal(locator.normalizeVaultPath('./Sources/Note.md'), 'Sources/Note.md');
});

test('all 5 adapters register with priority ordering and return standard OpenSourceResult', async () => {
  const registry = createDefaultSourceRegistry();
  assert.deepEqual(registry.list().map(a => a.kind), ['pdf', 'epub', 'media', 'html', 'md']);

  const env = makeMockEnv();
  const pdfBin = env.addFile('Attachments/book.pdf', 'pdf');
  const epubBin = env.addFile('Attachments/book.epub', 'epub');
  const mediaBin = env.addFile('Attachments/talk.mp4', 'mp4');
  const htmlBin = env.addFile('Attachments/article.html', 'html');
  const mdNote = env.addFile('Sources/Note.md', 'md', { type: 'source', read_point_line: 18 });

  const ctx = {
    app: env.app,
    plugin: env.plugin,
    getVaultFile: p => env.files.get(p) || null,
  };

  // PDF adapter
  const pdfAdapter = createPdfAdapter();
  const pdfNote = env.addFile('Sources/Book.md', 'md', {
    type: 'source', mf_id: PDF_UUID, pdf_vault_path: '/Attachments\\book.pdf', read_point: 14,
  });
  assert.equal(pdfAdapter.resolveTargetFile(env.frontmatters.get(pdfNote.path), ctx), pdfBin);
  const pdfRes = await pdfAdapter.openSource(pdfNote, env.frontmatters.get(pdfNote.path), ctx);
  assert.equal(pdfRes.ok, true);
  assert.equal(pdfRes.kind, 'pdf');
  assert.equal(pdfRes.mode, 'native-source');
  assert.equal(pdfRes.targetPath, 'Attachments/book.pdf');
  assert.equal(pdfRes.locator.page, 14);

  // EPUB adapter
  const epubAdapter = createEpubAdapter();
  const epubNote = env.addFile('Sources/Ebook.md', 'md', {
    type: 'source', mf_id: EPUB_UUID, epub_vault_path: 'Attachments/book.epub', epub_cfi: 'ch:2:b:4',
  });
  assert.equal(epubAdapter.resolveTargetFile(env.frontmatters.get(epubNote.path), ctx), epubBin);
  const epubRes = await epubAdapter.openSource(epubNote, env.frontmatters.get(epubNote.path), ctx);
  assert.equal(epubRes.ok, true);
  assert.equal(epubRes.kind, 'epub');
  assert.equal(epubRes.mode, 'native-source');
  assert.equal(epubRes.locator.cfi, 'ch:2:b:4');

  // Media adapter
  const mediaAdapter = createMediaAdapter();
  const mediaNote = env.addFile('Sources/Talk.md', 'md', {
    type: 'source', source_type: 'video', mf_id: MEDIA_UUID, video_path: '/Attachments/talk.mp4', read_point_seconds: 95,
  });
  assert.equal(mediaAdapter.matchesFile(mediaBin), true);
  assert.equal(mediaAdapter.resolveTargetFile(env.frontmatters.get(mediaNote.path), ctx), mediaBin);
  const mediaRes = await mediaAdapter.openSource(mediaNote, env.frontmatters.get(mediaNote.path), ctx);
  assert.equal(mediaRes.ok, true);
  assert.equal(mediaRes.kind, 'media');
  assert.equal(mediaRes.mode, 'native-source');
  assert.equal(mediaRes.targetPath, 'Attachments/talk.mp4');
  assert.equal(mediaRes.locator.startSec, 95);
  assert.deepEqual(env.calls.ephemeral[0], { time: 95 });

  // HTML adapter (default opens clean Markdown source note; preferRawHtml opens .html file)
  const htmlAdapter = createHtmlAdapter();
  const htmlNote = env.addFile('Sources/Web.md', 'md', {
    type: 'source', source_type: 'html', mf_id: HTML_UUID, html_vault_path: 'Attachments/article.html', source_url: 'https://example.com/a',
  });
  assert.equal(htmlAdapter.matchesFile(htmlBin), true);
  const htmlRes = await htmlAdapter.openSource(htmlNote, env.frontmatters.get(htmlNote.path), ctx);
  assert.equal(htmlRes.ok, true);
  assert.equal(htmlRes.kind, 'html');
  assert.equal(htmlRes.mode, 'note-shell');
  assert.equal(htmlRes.notePath, 'Sources/Web.md');
  const htmlRawRes = await htmlAdapter.openSource(htmlNote, env.frontmatters.get(htmlNote.path), { ...ctx, preferRawHtml: true });
  assert.equal(htmlRawRes.ok, true);
  assert.equal(htmlRawRes.mode, 'native-source');
  assert.equal(htmlRawRes.targetPath, 'Attachments/article.html');

  // Markdown adapter
  const mdAdapter = createMarkdownAdapter();
  const mdRes = await mdAdapter.openSource(mdNote, env.frontmatters.get(mdNote.path), ctx);
  assert.equal(mdRes.ok, true);
  assert.equal(mdRes.kind, 'md');
  assert.equal(mdRes.locator.line, 18);
  assert.deepEqual(env.calls.cursors[0], { line: 17, ch: 0 });
});

test('SourceOpener cleanly separates PDF/EPUB native reader vs Markdown note shell', async () => {
  const env = makeMockEnv();
  env.addFile('Attachments/book.pdf', 'pdf');
  env.addFile('Sources/Book.md', 'md', {
    type: 'source',
    mf_id: PDF_UUID,
    pdf_vault_path: 'Attachments/book.pdf',
    read_point: 42,
    read_point_line: 9,
  });
  const opener = createSourceOpener({ app: env.app, plugin: env.plugin, registry: createDefaultSourceRegistry() });

  // Default preferNoteShell: false -> opens native PDF at read_point 42
  const nativeRes = await opener.open({ sourceId: PDF_UUID });
  assert.equal(nativeRes.ok, true);
  assert.equal(nativeRes.kind, 'pdf');
  assert.equal(nativeRes.mode, 'native-source');
  assert.equal(nativeRes.targetPath, 'Attachments/book.pdf');
  assert.equal(nativeRes.locator.page, 42);
  assert.equal(env.calls.openPdfForSource.length, 1);
  assert.equal(env.calls.openFile.length, 0);

  // Explicit preferNoteShell: true -> opens Markdown shell note, NOT PDF viewer
  const shellRes = await opener.open({ sourceId: PDF_UUID, preferNoteShell: true, openMode: 'tab' });
  assert.equal(shellRes.ok, true);
  assert.equal(shellRes.kind, 'md');
  assert.equal(shellRes.mode, 'note-shell');
  assert.equal(shellRes.notePath, 'Sources/Book.md');
  assert.equal(env.calls.openPdfForSource.length, 1); // unchanged
  assert.deepEqual(env.calls.openFile[0], { path: 'Sources/Book.md', mode: 'tab' });

  // Passing the .pdf path directly with preferNoteShell: true resolves its linked Markdown note shell
  const shellFromPdf = await opener.open({ notePath: '/Attachments//book.pdf', preferNoteShell: true });
  assert.equal(shellFromPdf.ok, true);
  assert.equal(shellFromPdf.mode, 'note-shell');
  assert.equal(shellFromPdf.notePath, 'Sources/Book.md');
});

test('SourceOpener prioritizes mf_id over stale notePath, handles missing targets with safe fallback and diagnostics', async () => {
  const env = makeMockEnv();
  env.addFile('Attachments/moved.pdf', 'pdf');
  env.addFile('Sources/Moved-Book.md', 'md', {
    type: 'source',
    mf_id: PDF_UUID,
    pdf_vault_path: 'Attachments/moved.pdf',
    read_point: 7,
  });
  env.addFile('Sources/Broken-PDF.md', 'md', {
    type: 'source',
    mf_id: EPUB_UUID,
    pdf_vault_path: 'Attachments/deleted.pdf',
    read_point: 15,
  });

  const opener = createSourceOpener({ app: env.app, plugin: env.plugin, registry: createDefaultSourceRegistry() });

  // Lookup by mf_id succeeds even when notePath is outdated
  const byId = await opener.open({ sourceId: PDF_UUID, notePath: 'Sources/Old-Path.md', preferNoteShell: true });
  assert.equal(byId.ok, true);
  assert.equal(byId.notePath, 'Sources/Moved-Book.md');

  // Missing binary PDF returns structured diagnostic AND safely falls back to Markdown note shell
  const fallbackRes = await opener.open({ sourceId: EPUB_UUID });
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.usedFallback, true);
  assert.equal(fallbackRes.mode, 'fallback-note-shell');
  assert.equal(fallbackRes.code, 'FALLBACK_TO_NOTE_SHELL');
  assert.equal(fallbackRes.notePath, 'Sources/Broken-PDF.md');
  assert.ok(fallbackRes.diagnostics.some(d => d.code === 'TARGET_FILE_MISSING'));

  // Missing source altogether returns structured failure
  const missingRes = await opener.open({ sourceId: '99999999-9999-4999-8999-999999999999', notePath: 'Sources/Ghost.md' });
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.mode, 'failed');
  assert.ok(missingRes.diagnostics.some(d => d.code === 'SOURCE_ID_NOT_FOUND'));
  assert.ok(missingRes.diagnostics.some(d => d.code === 'NOTE_PATH_NOT_FOUND'));
});

test('SourceOpener.openParentOf resolves by mf_parent_id, jumps to extract PDF page, and respects preferNoteShell', async () => {
  const env = makeMockEnv();
  env.addFile('Attachments/book.pdf', 'pdf');
  env.addFile('Sources/Book.md', 'md', {
    type: 'source',
    mf_id: PDF_UUID,
    pdf_vault_path: 'Attachments/book.pdf',
    read_point: 3,
  });
  const extract = env.addFile('Extracts/E1.md', 'md', {
    type: 'extract',
    mf_id: EXTRACT_UUID,
    mf_parent_id: PDF_UUID,
    mf_root_id: PDF_UUID,
    parent: '[[StaleOldName]]',
    page: 28,
  });

  const opener = createSourceOpener({ app: env.app, plugin: env.plugin, registry: createDefaultSourceRegistry() });

  // Default openParentOf jumps to native PDF at extract's page 28 (using mf_parent_id even though parent link is stale)
  const parentNative = await opener.openParentOf(extract);
  assert.equal(parentNative.ok, true);
  assert.equal(parentNative.kind, 'pdf');
  assert.equal(parentNative.mode, 'native-source');
  assert.equal(parentNative.locator.page, 28);
  assert.equal(env.calls.openLinkText[0].linkText, 'Attachments/book.pdf#page=28');

  // openParentOf with preferNoteShell: true opens parent Markdown shell note instead
  const parentShell = await opener.openParentOf(EXTRACT_UUID, { preferNoteShell: true });
  assert.equal(parentShell.ok, true);
  assert.equal(parentShell.mode, 'note-shell');
  assert.equal(parentShell.notePath, 'Sources/Book.md');

  // Self-referencing note is refused safely
  const selfNote = env.addFile('Extracts/Self.md', 'md', {
    type: 'extract',
    mf_id: '77777777-7777-4777-8777-777777777777',
    mf_parent_id: '77777777-7777-4777-8777-777777777777',
  });
  const selfRes = await opener.openParentOf(selfNote);
  assert.equal(selfRes.ok, false);
  assert.equal(selfRes.code, 'SELF_REFERENCE');
});

test('DashboardView routes openPath, openNote, and openPdf through plugin.openSourceEntry with distinct preferNoteShell', async () => {
  const obsidianMock = {
    ItemView: class { constructor(leaf) { this.leaf = leaf; this.containerEl = {}; this.contentEl = {}; } },
    Notice: class { constructor() {} },
    Platform: { isMobile: false },
    normalizePath: p => String(p).replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''),
  };
  const original = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') return obsidianMock;
    return original.apply(this, arguments);
  };

  try {
    const target = require.resolve('../src/views/dashboard-view.js');
    delete require.cache[target];
    const { MemoFlowDashboardView } = require(target);

    const calls = [];
    const plugin = {
      getIRRows: () => [{ tfile: { path: 'Sources/Book.md' }, fm: { mf_id: PDF_UUID } }],
      openSourceEntry: async opts => {
        calls.push(opts);
        return { ok: true };
      },
    };
    const view = new MemoFlowDashboardView({}, plugin);
    view.app = { vault: { getAbstractFileByPath: () => null } };

    await view.openPath('/Sources\\Book.md');
    await view.openNote('Sources/Book.md');
    await view.openPdf('Sources/Book.md');

    assert.deepEqual(calls, [
      { sourceId: PDF_UUID, notePath: 'Sources/Book.md', preferNoteShell: false },
      { sourceId: PDF_UUID, notePath: 'Sources/Book.md', preferNoteShell: true },
      { sourceId: PDF_UUID, notePath: 'Sources/Book.md', preferNoteShell: false },
    ]);
  } finally {
    Module._load = original;
  }
});

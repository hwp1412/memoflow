'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const {
  locator,
  SourceAdapterRegistry,
  createPdfAdapter,
  createMarkdownAdapter,
  createDefaultSourceRegistry,
} = require('../src/sources/index.js');

const ROOT = path.join(__dirname, '..');
const SRC_MAIN = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');

test('locator normalizes all 5 formats, preserves frontmatter compatibility, and formats badges/citations', () => {
  assert.deepEqual(locator.LOCATOR_KINDS, ['md', 'pdf', 'epub', 'media', 'html']);
  assert.equal(locator.normalizeLocator({ kind: 'unknown' }), null);
  assert.equal(locator.cleanVaultPath('"[[Books/A.pdf#page=3|A]]"'), 'Books/A.pdf');

  const pdfLoc = locator.locatorFromFrontmatter({
    type: 'source',
    pdf_vault_path: 'Books/A.pdf',
    read_point: 12,
    total_pages: 200,
    pdf_selection: '1,0,2,5',
  });
  assert.deepEqual(pdfLoc, { kind: 'pdf', path: 'Books/A.pdf', page: 12, selection: '1,0,2,5', rects: null });
  assert.equal(locator.formatLocatorBadge(pdfLoc, { total_pages: 200 }), 'p.12 / 200');
  assert.equal(
    locator.buildExtractCitationForLocator({ sourceTitle: 'A', locator: pdfLoc }),
    '[[Books/A.pdf#page=12&selection=1,0,2,5|A · p.12]]',
  );

  const epubLoc = locator.locatorFromFrontmatter({ source_type: 'epub', epub_vault_path: 'Books/B.epub', epub_cfi: 'epubcfi(/6/4!/4/2)' });
  assert.equal(epubLoc.kind, 'epub');
  assert.equal(epubLoc.cfi, 'epubcfi(/6/4!/4/2)');
  assert.equal(locator.formatLocatorBadge(epubLoc), 'EPUB');

  const mediaLoc = locator.locatorFromFrontmatter({ source_type: 'video', video_path: 'V/talk.mp4', read_point_seconds: 195, clip_end_seconds: 240 });
  assert.equal(mediaLoc.kind, 'media');
  assert.equal(mediaLoc.startSec, 195);
  assert.equal(mediaLoc.endSec, 240);
  assert.equal(locator.formatLocatorBadge(mediaLoc), '03:15');
  assert.equal(
    locator.buildExtractCitationForLocator({ sourceTitle: 'Talk', locator: mediaLoc }),
    '[[V/talk.mp4|Talk · 03:15–04:00]]',
  );

  const htmlLoc = locator.locatorFromFrontmatter({ source_type: 'html', html_vault_path: 'Web/post.html', source_url: 'https://example.com/p' });
  assert.equal(htmlLoc.kind, 'html');
  assert.equal(htmlLoc.url, 'https://example.com/p');
  assert.equal(locator.formatLocatorBadge(htmlLoc), 'HTML');

  const mdLoc = locator.locatorFromFrontmatter({ type: 'source', read_point_line: 42 });
  assert.equal(mdLoc.kind, 'md');
  assert.equal(mdLoc.line, 42);
  assert.equal(locator.formatLocatorBadge(mdLoc), 'L.42');
});

test('SourceAdapterRegistry orders adapters by priority and supports pluggable custom formats', () => {
  const registry = createDefaultSourceRegistry();
  assert.deepEqual(registry.list().map(a => a.kind), ['pdf', 'md']);

  const pdfFile = { path: 'Books/A.pdf', extension: 'pdf' };
  const mdFile = { path: 'Sources/Note.md', extension: 'md' };
  const ctx = { getVaultFile: p => (p === pdfFile.path ? pdfFile : null) };

  assert.equal(registry.resolveForFrontmatter({ type: 'source', pdf_vault_path: 'Books/A.pdf' }, ctx).kind, 'pdf');
  assert.equal(registry.resolveForFrontmatter({ type: 'source' }, ctx).kind, 'md');
  assert.equal(registry.resolveForFile(pdfFile, ctx).kind, 'pdf');
  assert.equal(registry.resolveForFile(mdFile, ctx).kind, 'md');

  const rows = [
    { tfile: { path: 'Sources/A.md' }, fm: { type: 'source', pdf_vault_path: 'Books/A.pdf' } },
    { tfile: { path: 'Sources/B.md' }, fm: { type: 'source' } },
  ];
  assert.equal(registry.findSourceRowForFile(pdfFile, rows, ctx), rows[0]);

  // Pluggable custom audio adapter registers cleanly with zero changes to registry code
  const audioFile = { path: 'Audio/E.mp3', extension: 'mp3' };
  registry.register({
    kind: 'audio',
    priority: 80,
    matchesFrontmatter: fm => Boolean(fm?.audio_path),
    matchesFile: f => f?.extension === 'mp3',
    resolveTargetFile: fm => (fm?.audio_path === audioFile.path ? audioFile : null),
  });
  assert.deepEqual(registry.list().map(a => a.kind), ['pdf', 'audio', 'md']);
  assert.equal(registry.resolveForFrontmatter({ audio_path: 'Audio/E.mp3' }, ctx).kind, 'audio');
  assert.equal(registry.resolveForFile(audioFile, ctx).kind, 'audio');
  assert.equal(registry.unregister('audio'), true);

  assert.throws(() => new SourceAdapterRegistry().register({ kind: '' }), TypeError);
  assert.equal(createPdfAdapter().kind, 'pdf');
  assert.equal(createMarkdownAdapter().kind, 'md');
});

test('src/main.js wires SourceAdapterRegistry routing for non-markdown sources', async () => {
  assert.match(SRC_MAIN, /createDefaultSourceRegistry/);

  const customOpens = [];

  class StubTFile {
    constructor(p, ext, basename) {
      this.path = p;
      this.extension = ext;
      this.basename = basename;
    }
  }
  const stubObsidian = {
    Plugin: class {},
    ItemView: class { constructor(leaf) { this.leaf = leaf; this.contentEl = {}; } },
    Modal: class {},
    FuzzySuggestModal: class { setPlaceholder() {} },
    PluginSettingTab: class {},
    Setting: class {},
    TFile: StubTFile,
    FileSystemAdapter: class {},
    Menu: class {},
    MarkdownView: class {},
    Notice: class {},
    parseYaml: () => ({}),
    Platform: { isMobile: false, isDesktop: true, isMobileApp: false },
  };

  const mainPath = path.join(ROOT, 'src', 'main.js');
  const origLoad = Module._load;
  delete require.cache[mainPath];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') return stubObsidian;
    return origLoad.apply(this, arguments);
  };

  try {
    const MemoFlowPlugin = require(mainPath);
    const plugin = Object.create(MemoFlowPlugin.prototype);
    const customSource = new StubTFile('Sources/Custom.md', 'md', 'Custom');

    plugin.app = {
      metadataCache: {
        getFileCache: f => ({
          frontmatter: f === customSource
            ? { type: 'source', source_type: 'custom-format' }
            : { type: 'source' },
        }),
      },
    };

    plugin._getSourceRegistry().register({
      kind: 'custom-format',
      priority: 90,
      matchesFrontmatter: fm => fm?.source_type === 'custom-format',
      openSource: async f => customOpens.push(f.path),
    });
    await plugin._openLearningFile(customSource, 'source', 0);
    assert.deepEqual(customOpens, [customSource.path]);
  } finally {
    Module._load = origLoad;
    delete require.cache[mainPath];
  }
});

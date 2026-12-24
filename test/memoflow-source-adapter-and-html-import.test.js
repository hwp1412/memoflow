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
const htmlImport = require('../src/data/html-import.js');

const ROOT = path.join(__dirname, '..');
const SRC_MAIN = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
const HTML_IMPORT_SRC = fs.readFileSync(path.join(ROOT, 'src', 'data', 'html-import.js'), 'utf8');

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
  assert.deepEqual(registry.list().map(a => a.kind), ['pdf', 'epub', 'media', 'html', 'md']);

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
  assert.deepEqual(registry.list().map(a => a.kind), ['pdf', 'epub', 'audio', 'media', 'html', 'md']);
  assert.equal(registry.resolveForFrontmatter({ audio_path: 'Audio/E.mp3' }, ctx).kind, 'audio');
  assert.equal(registry.resolveForFile(audioFile, ctx).kind, 'audio');
  assert.equal(registry.unregister('audio'), true);

  assert.throws(() => new SourceAdapterRegistry().register({ kind: '' }), TypeError);
  assert.equal(createPdfAdapter().kind, 'pdf');
  assert.equal(createMarkdownAdapter().kind, 'md');
});

test('html-import stays 100% offline, extracts metadata, cleans noisy tags, and builds valid source note', () => {
  assert.equal(/\bfetch\s*\(|requestUrl|node:https?|require\(['"]https?['"]\)/.test(HTML_IMPORT_SRC), false);

  assert.equal(htmlImport.decodeHtmlEntities('A &amp; B &mdash; &#65; &#x42; &nbsp; C'), 'A & B — A B   C');
  assert.equal(htmlImport.resolveRelativeUrl('/guide', 'https://example.com/blog/post'), 'https://example.com/guide');
  assert.equal(htmlImport.resolveRelativeUrl('javascript:alert(1)', 'https://example.com'), null);
  assert.equal(htmlImport.resolveRelativeUrl('data:image/png;base64,abc', 'https://example.com'), null);

  const sampleHtml = `
    <!doctype html>
    <html>
      <head>
        <title>Fallback Title</title>
        <meta property="og:title" content="Incremental Reading &amp; Notes">
        <meta name="author" content="Ada Lovelace">
        <link rel="canonical" href="https://example.com/articles/ir">
      </head>
      <body>
        <nav><a href="/home">Home</a> Menu noise</nav>
        <article>
          <h1>Incremental Reading &amp; Notes</h1>
          <p>This is a detailed offline article explaining how <strong>spaced repetition</strong> and <em>incremental reading</em> work together to improve long-term comprehension and durable knowledge synthesis over many months.</p>
          <p>Read more in <a href="/docs/guide">the guide</a> and <a href="javascript:void(0)">ignored</a>.</p>
          <blockquote>Good notes grow incrementally.</blockquote>
          <ul><li>First point</li><li>Second point</li></ul>
          <pre><code>const x = 1 &lt; 2;</code></pre>
          <img src="/img/diagram.png" alt="Flow">
          <img src="data:image/png;base64,AAAA" alt="Drop">
          <script>alert("noise")</script>
          <style>.x { color: red; }</style>
        </article>
        <footer>Copyright noise</footer>
      </body>
    </html>
  `;

  const meta = htmlImport.extractHtmlMetadata(sampleHtml, 'file');
  assert.equal(meta.title, 'Incremental Reading & Notes');
  assert.equal(meta.author, 'Ada Lovelace');
  assert.equal(meta.sourceUrl, 'https://example.com/articles/ir');

  const conv = htmlImport.htmlToCleanMarkdown(sampleHtml, { baseUrl: meta.baseUrl });
  assert.ok(!conv.markdown.includes('Menu noise'));
  assert.ok(!conv.markdown.includes('Copyright noise'));
  assert.ok(!conv.markdown.includes('alert('));
  assert.ok(!conv.markdown.includes('color: red'));
  assert.ok(!conv.markdown.includes('data:image'));
  assert.ok(conv.markdown.includes('# Incremental Reading & Notes'));
  assert.ok(conv.markdown.includes('**spaced repetition**'));
  assert.ok(conv.markdown.includes('*incremental reading*'));
  assert.ok(conv.markdown.includes('[the guide](https://example.com/docs/guide)'));
  assert.ok(conv.markdown.includes('> Good notes grow incrementally.'));
  assert.ok(conv.markdown.includes('- First point'));
  assert.ok(conv.markdown.includes('```\nconst x = 1 < 2;\n```'));
  assert.ok(conv.markdown.includes('![Flow](https://example.com/img/diagram.png)'));
  assert.deepEqual(conv.links, [{ text: 'the guide', href: 'https://example.com/docs/guide' }]);

  const note = htmlImport.buildHtmlSourceNote({
    title: meta.title,
    markdown: conv.markdown,
    htmlVaultPath: 'Attachments/ir.html',
    sourceUrl: meta.sourceUrl,
    author: meta.author,
    priority: 50,
    interval: 3,
    nextReview: '2026-12-27',
    dateAdded: '2026-12-24',
    links: conv.links,
  });
  assert.ok(note.includes('source_type: html'));
  assert.ok(note.includes('html_vault_path: "Attachments/ir.html"'));
  assert.ok(note.includes('source_url: "https://example.com/articles/ir"'));
  assert.ok(note.includes('author: "Ada Lovelace"'));
  assert.ok(note.includes('## 参考链接'));
});

test('src/main.js wires SourceAdapterRegistry routing, folder-scoped file discovery, and offline HTML import', async () => {
  assert.match(SRC_MAIN, /id: 'memoflow-import-local-html'/);
  assert.match(SRC_MAIN, /createDefaultSourceRegistry/);

  const notices = [];
  const createdTopics = [];
  const openedFiles = [];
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
    Notice: class { constructor(msg) { notices.push(String(msg)); } },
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
    const htmlFile = new StubTFile('Attachments/sample.html', 'html', 'sample');
    const otherFile = new StubTFile('Attachments/note.md', 'md', 'note');
    const attachFolder = { path: 'Attachments', children: [htmlFile, otherFile] };
    const customSource = new StubTFile('Sources/Custom.md', 'md', 'Custom');
    const vaultMap = new Map([
      ['Attachments', attachFolder],
      ['Sources', { path: 'Sources', children: [] }],
      [htmlFile.path, htmlFile],
    ]);

    plugin.settings = { misc: { date_format: 'YYYY-MM-DD' }, paths: { attachments: 'Attachments', sources: 'Sources' } };
    plugin.attachmentsFolder = () => 'Attachments';
    plugin.sourcesFolder = () => 'Sources';
    plugin._fileByPath = p => vaultMap.get(p) || null;
    plugin._hierarchyRows = () => [];
    plugin._ensureVaultFolder = async () => {};
    plugin._todayKey = () => '2026-12-24';
    plugin._invalidateIRCollection = () => {};
    plugin._mfUs1CreateTopicFromHost = async args => {
      createdTopics.push(args);
      vaultMap.set(args.path, new StubTFile(args.path, 'md', path.basename(args.path, '.md')));
      return { handled: true, outcome: { status: 'applied' } };
    };
    plugin.app = {
      workspace: {
        getActiveFile: () => null,
        getLeaf: () => ({ openFile: async f => openedFiles.push(f.path) }),
      },
      metadataCache: {
        getFileCache: f => ({
          frontmatter: f === customSource
            ? { type: 'source', source_type: 'epub', epub_vault_path: 'Attachments/book.epub' }
            : { type: 'source' },
        }),
      },
      vault: {
        getAbstractFileByPath: p => vaultMap.get(p) || null,
        read: async f => (f === htmlFile
          ? '<html><head><title>Offline Page</title></head><body><p>Clean offline body content for testing.</p></body></html>'
          : '<html><body><script>x()</script></body></html>'),
      },
    };

    // Folder-scoped discovery only reads configured roots (no vault.getFiles)
    assert.deepEqual(plugin._collectVaultFilesByExtensions(['html', 'htm']), [htmlFile]);

    // Custom adapter routing via _openLearningFile
    plugin._getSourceRegistry().register({
      kind: 'epub',
      priority: 90,
      matchesFrontmatter: fm => fm?.source_type === 'epub',
      openSource: async f => customOpens.push(f.path),
    });
    await plugin._openLearningFile(customSource, 'source', 0);
    assert.deepEqual(customOpens, [customSource.path]);

    // Local HTML import creates Unified topic and opens tab
    const imported = await plugin._importHtmlFile(htmlFile);
    assert.ok(imported);
    assert.equal(createdTopics.length, 1);
    assert.equal(createdTopics[0].kind, 'source');
    assert.ok(createdTopics[0].content.includes('source_type: html'));
    assert.deepEqual(openedFiles, ['Sources/Offline Page.md']);

    // Empty HTML body rejected cleanly
    const emptyFile = new StubTFile('Attachments/empty.html', 'html', 'empty');
    assert.equal(await plugin._importHtmlFile(emptyFile), null);
    assert.ok(notices.some(m => m.includes('未提取到有效正文')));
  } finally {
    Module._load = origLoad;
    delete require.cache[mainPath];
  }
});

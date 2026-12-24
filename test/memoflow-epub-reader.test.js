'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const Module = require('node:module');

const epubReader = require('../src/data/epub-reader.js');
const { buildExtractContent } = require('../src/data/extract.js');
const { createDefaultSourceRegistry } = require('../src/sources/index.js');

const ROOT = path.join(__dirname, '..');
const SRC_MAIN = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
const EPUB_READER_SRC = fs.readFileSync(path.join(ROOT, 'src', 'data', 'epub-reader.js'), 'utf8');

function buildTestZip(fileMap) {
  const localChunks = [];
  const cdChunks = [];
  let offset = 0;

  for (const [name, entry] of Object.entries(fileMap)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.from(typeof entry === 'string' ? entry : entry.data, 'utf8');
    const method = typeof entry === 'object' && entry.deflate ? 8 : 0;
    const payload = method === 8 ? zlib.deflateRawSync(rawBuf) : rawBuf;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);

    localChunks.push(lfh, nameBuf, payload);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);
    cdChunks.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(cdChunks);
  const total = Object.keys(fileMap).length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(total, 8);
  eocd.writeUInt16LE(total, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

function makeSampleEpub3Buffer() {
  return buildTestZip({
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': `<?xml version="1.0"?>
      <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
        <rootfiles>
          <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
        </rootfiles>
      </container>`,
    'OEBPS/content.opf': `<?xml version="1.0" encoding="utf-8"?>
      <package version="3.0">
        <metadata>
          <dc:title>Incremental Reading Book</dc:title>
          <dc:creator>Piotr Example</dc:creator>
          <dc:language>zh-CN</dc:language>
        </metadata>
        <manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
          <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
        </manifest>
        <spine>
          <itemref idref="ch1"/>
          <itemref idref="ch2"/>
        </spine>
      </package>`,
    'OEBPS/nav.xhtml': `<html><body><nav epub:type="toc"><ol>
      <li><a href="text/ch1.xhtml">第一章 起步</a></li>
      <li><a href="text/ch2.xhtml#sec1">第二章 深入</a></li>
    </ol></nav></body></html>`,
    'OEBPS/text/ch1.xhtml': {
      deflate: true,
      data: '<html><body><h1>起步</h1><p>增量阅读把大书拆成小块。</p><blockquote>知识需要逐步提纯。</blockquote></body></html>',
    },
    'OEBPS/text/ch2.xhtml': {
      deflate: true,
      data: '<html><body><h2>深入</h2><p>第二章讨论优先级队列。</p></body></html>',
    },
  });
}

function makeSampleEpub2Buffer() {
  return buildTestZip({
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
    'book.opf': `<package><metadata><dc:title>Legacy EPUB2</dc:title></metadata>
      <manifest>
        <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
        <item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>
      </manifest>
      <spine toc="ncx"><itemref idref="c1"/></spine></package>`,
    'toc.ncx': `<ncx><navMap><navPoint id="n1"><navLabel><text>Intro</text></navLabel><content src="c1.xhtml"/></navPoint></navMap></ncx>`,
    'c1.xhtml': '<html><body><p>EPUB2 stored content.</p></body></html>',
  });
}

test('epub-reader uses zero Node built-ins and parses real STORE + DEFLATE EPUB 2/3 archives', async () => {
  assert.equal(/require\(['"](?:zlib|fs|node:zlib|node:fs)['"]\)/.test(EPUB_READER_SRC), false);

  const epub3 = await epubReader.parseEpubArchive(makeSampleEpub3Buffer());
  assert.equal(epub3.title, 'Incremental Reading Book');
  assert.equal(epub3.author, 'Piotr Example');
  assert.equal(epub3.language, 'zh-CN');
  assert.equal(epub3.chapters.length, 2);
  assert.equal(epub3.chapters[0].title, '第一章 起步');
  assert.equal(epub3.chapters[1].title, '第二章 深入');

  const ch1Blocks = await epub3.readChapterBlocks(0);
  assert.deepEqual(ch1Blocks, [
    { blockIndex: 0, tag: 'h1', text: '起步' },
    { blockIndex: 1, tag: 'p', text: '增量阅读把大书拆成小块。' },
    { blockIndex: 2, tag: 'blockquote', text: '知识需要逐步提纯。' },
  ]);

  const epub2 = await epubReader.parseEpubArchive(makeSampleEpub2Buffer());
  assert.equal(epub2.title, 'Legacy EPUB2');
  assert.equal(epub2.chapters[0].title, 'Intro');
  assert.equal((await epub2.readChapterBlocks(0))[0].text, 'EPUB2 stored content.');
});

test('CFI, highlight matching, EPUB source note, and extract frontmatter fields work cleanly', () => {
  assert.equal(epubReader.formatEpubCfi(2, 5), 'ch:2:b:5');
  assert.deepEqual(epubReader.parseEpubCfi('ch:2:b:5'), { chapterIndex: 2, blockIndex: 5 });
  assert.equal(epubReader.parseEpubCfi('invalid'), null);

  const rows = [
    { tfile: { path: 'Extracts/E1.md', basename: 'E1' }, fm: { type: 'extract', status: 'active', source: '[[Book]]', epub_chapter: 1, epub_cfi: 'ch:0:b:1', epub_quote: '小块' } },
    { tfile: { path: 'Extracts/E2.md', basename: 'E2' }, fm: { type: 'extract', status: 'dismissed', source: '[[Book]]', epub_chapter: 1, epub_quote: '忽略' } },
  ];
  const collected = epubReader.collectEpubHighlightsForBook({ rows, epubPath: 'Books/Book.epub', sourceBasename: 'Book' });
  assert.equal(collected.total, 1);
  const segs = epubReader.splitTextWithHighlights('增量阅读把大书拆成小块。', collected.byChapter.get(0));
  assert.equal(segs.length, 3);
  assert.equal(segs[1].text, '小块');
  assert.equal(segs[1].highlight.path, 'Extracts/E1.md');

  const sourceNote = epubReader.buildEpubSourceNote({
    title: 'My EPUB',
    author: 'Author',
    epubVaultPath: 'Books/My.epub',
    chapterCount: 10,
    priority: 40,
    interval: 3,
    nextReview: '2026-12-27',
    dateAdded: '2026-12-24',
  });
  assert.ok(sourceNote.includes('source_type: epub'));
  assert.ok(sourceNote.includes('epub_vault_path: "Books/My.epub"'));
  assert.ok(sourceNote.includes('epub_cfi: "ch:0:b:0"'));

  const ext = buildExtractContent({
    sourceTitle: 'My EPUB',
    body: 'quote',
    priority: 40,
    interval: 2,
    nextReview: '2026-12-26',
    dateAdded: '2026-12-24',
    epubPath: 'Books/My.epub',
    epubChapter: 2,
    epubCfi: 'ch:1:b:3',
    epubQuote: 'quote',
    citation: '[[Books/My.epub|My EPUB · Ch2]]',
  });
  assert.ok(ext.includes('epub_vault_path: "Books/My.epub"'));
  assert.ok(ext.includes('epub_chapter: 2'));
  assert.ok(ext.includes('epub_cfi: "ch:1:b:3"'));
  assert.ok(ext.includes('epub_quote: "quote"'));

  const registry = createDefaultSourceRegistry();
  assert.equal(registry.resolveForFile({ extension: 'epub', path: 'a.epub' }).kind, 'epub');
});

test('src/main.js wires EPUB import, reader routing, progress auto-save, extract, and chapter split', async () => {
  assert.match(SRC_MAIN, /id: 'memoflow-import-epub'/);
  assert.match(SRC_MAIN, /id: 'memoflow-open-epub'/);

  const createdTopics = [];
  const splitCalls = [];
  const openedSources = [];
  const extracts = [];
  const vaultProcessUpdates = [];
  class StubTFile {
    constructor(p, ext, basename) { this.path = p; this.extension = ext; this.basename = basename; }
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
    const epubBuf = makeSampleEpub3Buffer();
    const epubFile = new StubTFile('Attachments/book.epub', 'epub', 'book');
    const sourceFm = {
      type: 'source',
      source_type: 'epub',
      epub_vault_path: epubFile.path,
      epub_chapter: 1,
      epub_cfi: 'ch:0:b:0',
      priority: 40,
      mf_id: '00000000-0000-4000-8000-000000000099',
      mf_ideal_due: '2026-12-30',
      mf_interval_days: 5,
    };
    const sourceFile = new StubTFile('Sources/Incremental Reading Book.md', 'md', 'Incremental Reading Book');
    const files = new Map([[epubFile.path, epubFile]]);
    let fmUpdates = 0;

    plugin.settings = { misc: { date_format: 'YYYY-MM-DD', silent_extract: true }, paths: { attachments: 'Attachments', sources: 'Sources' } };
    plugin.attachmentsFolder = () => 'Attachments';
    plugin.sourcesFolder = () => 'Sources';
    plugin._fileByPath = p => files.get(p) || null;
    plugin._hierarchyRows = () => [];
    plugin._ensureVaultFolder = async () => {};
    plugin._todayKey = () => '2026-12-24';
    plugin._invalidateIRCollection = () => {};
    plugin._promptOpenExtract = () => {};
    plugin._mfUs1EffectiveMode = () => 'unified';
    plugin._mfUs1CreateTopicFromHost = async args => {
      createdTopics.push(args);
      files.set(args.path, sourceFile);
      return { handled: true, outcome: { status: 'applied' } };
    };
    plugin._mfUs1CreateSplitNote = async args => {
      splitCalls.push(args);
      return { status: 'applied', path: args.path };
    };
    plugin.createTimestampExtract = async opts => {
      extracts.push(opts);
      return { path: 'Extracts/E1.md' };
    };
    plugin.app = {
      workspace: { getActiveFile: () => null },
      metadataCache: { getFileCache: () => ({ frontmatter: sourceFm }) },
      fileManager: { processFrontMatter: async (_f, fn) => { fmUpdates += 1; fn(sourceFm); } },
      vault: {
        getAbstractFileByPath: p => files.get(p) || null,
        readBinary: async () => epubBuf.buffer.slice(epubBuf.byteOffset, epubBuf.byteOffset + epubBuf.byteLength),
        process: async (_f, fn) => { const next = fn('# Book\n'); vaultProcessUpdates.push(next); return next; },
      },
    };

    // Import EPUB creates source note and calls openEpubForSource
    const origOpen = plugin.openEpubForSource;
    plugin.openEpubForSource = async f => { openedSources.push(f.path); };
    const imported = await plugin._importEpubFile(epubFile);
    assert.equal(imported, sourceFile);
    assert.equal(createdTopics.length, 1);
    assert.ok(createdTopics[0].content.includes('source_type: epub'));
    assert.deepEqual(openedSources, [sourceFile.path]);

    // _openLearningFile routes EPUB sources to EPUB adapter
    await plugin._openLearningFile(sourceFile, 'source', 0);
    assert.equal(openedSources.length, 2);
    plugin.openEpubForSource = origOpen;

    // _persistEpubReadPoint writes only epub_chapter & epub_cfi (never scheduling fields)
    assert.equal(await plugin._persistEpubReadPoint(sourceFile, { chapterIndex: 1, cfi: 'ch:1:b:2' }), true);
    assert.equal(sourceFm.epub_chapter, 2);
    assert.equal(sourceFm.epub_cfi, 'ch:1:b:2');
    assert.equal(sourceFm.mf_ideal_due, '2026-12-30');
    assert.equal(sourceFm.mf_interval_days, 5);
    assert.equal(fmUpdates, 1);

    // _extractFromEpubView passes EPUB locator metadata
    await plugin._extractFromEpubView({
      sourceFile,
      epubFile,
      text: '小块',
      chapterIndex: 0,
      chapterTitle: '第一章 起步',
      cfi: 'ch:0:b:1',
    });
    assert.equal(extracts.length, 1);
    assert.equal(extracts[0].epubPath, epubFile.path);
    assert.equal(extracts[0].epubChapter, 1);
    assert.equal(extracts[0].epubCfi, 'ch:0:b:1');
    assert.equal(extracts[0].epubQuote, '小块');

    // splitEpubChapters creates independent chapter sources via _mfUs1CreateSplitNote
    const book = await epubReader.parseEpubArchive(epubBuf);
    const splitRes = await plugin.splitEpubChapters(sourceFile, book);
    assert.equal(splitRes.created, 2);
    assert.equal(splitCalls.length, 2);
    assert.ok(vaultProcessUpdates[0].includes('## Chapters'));
  } finally {
    Module._load = origLoad;
    delete require.cache[mainPath];
  }
});

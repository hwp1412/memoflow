'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const pdfPage = require('../src/data/pdf-page.js');
const pdfRegion = require('../src/data/pdf-region.js');
const pdfToc = require('../src/data/pdf-toc.js');

const ROOT = path.join(__dirname, '..');
const SRC_MAIN = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
const READING_CSS = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'reading-bar.css'), 'utf8');

test('pdf-page helpers resolve viewer, document, eventBus, and guard read_point persistence', () => {
  const eventBus = { on() {}, off() {} };
  const pdfDoc = { numPages: 120, getOutline: async () => [] };
  const viewer = { currentPageNumber: 14, pdfDocument: pdfDoc, eventBus };
  const view = { viewer: { child: { pdfViewer: viewer } } };

  assert.equal(pdfPage.getPdfViewer(view), viewer);
  assert.equal(pdfPage.getPdfDocument(view), pdfDoc);
  assert.equal(pdfPage.getPdfEventBus(view), eventBus);
  assert.equal(pdfPage.currentPageNumber(view), 14);

  assert.equal(pdfPage.shouldPersistReadPoint({ currentPage: 14, storedReadPoint: 14 }), false);
  assert.equal(pdfPage.shouldPersistReadPoint({ currentPage: 0, storedReadPoint: 1 }), false);
  assert.equal(pdfPage.shouldPersistReadPoint({ currentPage: 15, storedReadPoint: 14, totalPages: 20 }), true);
  assert.equal(pdfPage.shouldPersistReadPoint({ currentPage: 25, storedReadPoint: 14, totalPages: 20 }), false);
  assert.equal(pdfPage.shouldPersistReadPoint({ currentPage: 5, storedReadPoint: 12, pageStart: 10, pageEnd: 30 }), false);
  assert.equal(pdfPage.shouldPersistReadPoint({ currentPage: 35, storedReadPoint: 12, pageStart: 10, pageEnd: 30 }), false);
  assert.equal(pdfPage.shouldPersistReadPoint({ currentPage: 20, storedReadPoint: 12, pageStart: 10, pageEnd: 30 }), true);
});

test('pdf-region normalizes drag boxes, computes HiDPI crop rects, and generates safe names', () => {
  const pageBox = { left: 100, top: 200, width: 400, height: 800 };

  assert.deepEqual(
    pdfRegion.normalizeDragBox({ x: 140, y: 280 }, { x: 340, y: 480 }, pageBox),
    { x: 0.1, y: 0.1, w: 0.5, h: 0.25 },
  );

  // Reverse drag + clamped outside page bounds
  assert.deepEqual(
    pdfRegion.normalizeDragBox({ x: 600, y: 1100 }, { x: 300, y: 600 }, pageBox),
    { x: 0.5, y: 0.5, w: 0.5, h: 0.5 },
  );

  // Too small drag rejected
  assert.equal(pdfRegion.normalizeDragBox({ x: 120, y: 220 }, { x: 124, y: 224 }, pageBox), null);
  assert.equal(pdfRegion.normalizeDragBox({ x: 120, y: 220 }, { x: 200, y: 222 }, pageBox), null);

  // HiDPI canvas scaling & clamping
  assert.deepEqual(
    pdfRegion.computeCanvasCropRect({ x: 0.1, y: 0.25, w: 0.5, h: 0.2 }, 800, 1600),
    { sx: 80, sy: 400, sw: 400, sh: 320 },
  );
  assert.deepEqual(
    pdfRegion.computeCanvasCropRect({ x: 0.9, y: 0.9, w: 0.5, h: 0.5 }, 100, 100),
    { sx: 90, sy: 90, sw: 10, sh: 10 },
  );

  assert.equal(pdfRegion.sanitizeFolderSegment('A/B:C*?"<>|  Book.'), 'A_B_C______ Book');
  assert.equal(pdfRegion.sanitizeFolderSegment('...'), 'PDF');
  assert.equal(
    pdfRegion.buildRegionAttachmentName(7, new Date(2026, 11, 24, 9, 5, 3)),
    'pdf-p7-20261224-090503.png',
  );
});

test('pdf-region crops canvas via toBlob and falls back to toDataURL', async () => {
  const sampleBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const sampleB64 = Buffer.from(sampleBytes).toString('base64');
  const drawCalls = [];
  const srcCanvas = { width: 400, height: 800 };
  const pageEl = {
    querySelector: sel => (sel.includes('canvas') ? srcCanvas : null),
  };

  const docBlob = {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: (...args) => drawCalls.push(args) }),
      toBlob: cb => cb({ arrayBuffer: async () => sampleBytes.buffer.slice(0) }),
    }),
  };
  const blobBytes = await pdfRegion.cropPageCanvasToPngBytes(
    pageEl,
    { x: 0.25, y: 0.5, w: 0.5, h: 0.25 },
    { doc: docBlob },
  );
  assert.deepEqual(Array.from(blobBytes), Array.from(sampleBytes));
  assert.deepEqual(drawCalls[0], [srcCanvas, 100, 400, 200, 200, 0, 0, 200, 200]);

  const docDataUrl = {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({ drawImage() {} }),
      toDataURL: () => `data:image/png;base64,${sampleB64}`,
    }),
  };
  const urlBytes = await pdfRegion.cropPageCanvasToPngBytes(
    pageEl,
    { x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
    { doc: docDataUrl },
  );
  assert.deepEqual(Array.from(urlBytes), Array.from(sampleBytes));
});

test('pdf-toc parses ranges, validates bounds, extracts outline, and builds chapter notes', async () => {
  const parsed = pdfToc.parseTocText('1: Intro\n15-30: Core\n31: Wrap', { totalPages: 50 });
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.chapters, [
    { start: 1, end: 14, title: 'Intro' },
    { start: 15, end: 30, title: 'Core' },
    { start: 31, end: 50, title: 'Wrap' },
  ]);

  assert.equal(pdfToc.parseTocText('   ').ok, false);
  assert.equal(pdfToc.parseTocText('1-20: A\n15-25: B').ok, false);
  assert.equal(pdfToc.parseTocText('10-5: Backwards').ok, false);
  assert.equal(pdfToc.parseTocText('1-60: Too long', { totalPages: 50 }).ok, false);

  // Single-root unwrap, out-of-order sort, duplicate start collapsing, unresolvable skip
  const fakePdfDoc = {
    numPages: 100,
    getOutline: async () => [{
      title: 'Whole Book',
      dest: 'book-root',
      items: [
        { title: 'Chapter 2', dest: [{ ref: 'p20' }] },
        { title: 'Chapter 1', dest: 'named-p1' },
        { title: 'Duplicate at 1', dest: [{ ref: 'p1' }] },
        { title: 'Broken Link', dest: 'missing' },
      ],
    }],
    getDestination: async name => {
      if (name === 'named-p1') return [{ ref: 'p1' }];
      return null;
    },
    getPageIndex: async ref => {
      if (ref.ref === 'p1') return 0;
      if (ref.ref === 'p20') return 19;
      throw new Error('missing ref');
    },
  };
  const extracted = await pdfToc.extractPdfOutline(fakePdfDoc);
  assert.deepEqual(extracted.chapters, [
    { start: 1, end: 19, title: 'Chapter 1' },
    { start: 20, end: 100, title: 'Chapter 2' },
  ]);
  assert.equal(extracted.tocText, '1-19: Chapter 1\n20-100: Chapter 2');

  const note = pdfToc.buildChapterNoteContent({
    parentTitle: 'My Book',
    chapter: extracted.chapters[0],
    index: 0,
    totalPages: 100,
    priority: 30,
    interval: 5,
    nextReview: '2026-12-29',
    dateAdded: '2026-12-24',
    sourceType: 'pdf',
    pdfPath: 'Books/My Book.pdf',
    pdfVaultPath: 'Books/My Book.pdf',
    aFactor: 1.5,
  });
  assert.ok(note.includes('parent: "[[My Book]]"'));
  assert.ok(note.includes('read_point: 1'));
  assert.ok(note.includes('page_start: 1'));
  assert.ok(note.includes('page_end: 19'));
  assert.ok(note.includes('pdf_vault_path: "Books/My Book.pdf"'));
  assert.ok(note.includes('pdf_path: "Books/My Book.pdf"'));
  assert.ok(note.includes('# Chapter 1'));
});

test('MemoFlowSettingTab renders auto_save_pdf_page toggle defaulting to true', () => {
  const createdSettings = [];
  class FakeEl {
    empty() {}
    createDiv() { return new FakeEl(); }
    toggleClass() {}
  }
  class FakeSetting {
    constructor() {
      this.name = '';
      this.toggles = [];
      createdSettings.push(this);
    }
    setName(name) { this.name = name; return this; }
    setDesc() { return this; }
    setHeading() { return this; }
    addButton() { return this; }
    addExtraButton() { return this; }
    addText(fn) {
      fn({
        inputEl: { type: '', step: '', min: '', max: '', toggleClass() {} },
        setPlaceholder() { return this; },
        setValue() { return this; },
        onChange() { return this; },
      });
      return this;
    }
    addDropdown(fn) {
      fn({ addOption() { return this; }, setValue() { return this; }, onChange() { return this; } });
      return this;
    }
    addColorPicker(fn) {
      fn({ setValue() { return this; }, onChange() { return this; } });
      return this;
    }
    addToggle(fn) {
      const toggle = { value: null, handler: null };
      this.toggles.push(toggle);
      fn({
        setValue(v) { toggle.value = v; return this; },
        onChange(h) { toggle.handler = h; return this; },
      });
      return this;
    }
  }
  class FakePluginSettingTab {
    constructor(app, plugin) { this.app = app; this.plugin = plugin; this.containerEl = new FakeEl(); }
  }

  const target = path.join(ROOT, 'src', 'views', 'settings-tab.js');
  const origLoad = Module._load;
  delete require.cache[target];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') return { PluginSettingTab: FakePluginSettingTab, Setting: FakeSetting, Notice: class {} };
    return origLoad.apply(this, arguments);
  };
  try {
    const { MemoFlowSettingTab } = require(target);
    let saves = 0;
    const plugin = {
      manifest: { version: '1.0.3' },
      settings: {
        scheduling: {},
        queue: { sidebar_enabled: true, default_tag_filter: '', sort_key: 'urgency', mix_cards: true },
        inline_cards: { enabled: false, qa_regex: '', cloze_regex: '' },
        spaced_repetition: { flashcardTag: 'flashcards/incremental-reading', multilineCardSeparator: '?', multilineReversedCardSeparator: '??' },
        tree: { show_completed: false, child_warn_threshold: 100 },
        paths: { sources: 'S', extracts: 'E', cards: 'C', attachments: 'A', categories: 'Cat', dashboard: 'D.md', review_log: 'L.md' },
        misc: { date_format: 'YYYY-MM-DD', extract_highlight_color: '#ffd166', debug: false, auto_overload: false, overload_threshold: 10 },
      },
      isSpacedRepetitionReady: () => true,
      _mfUs1EffectiveMode: () => 'unified',
      mfUs1ActivationDiagnostics: () => ({ authorized: true, activationBlockers: [] }),
      saveSettings: async () => { saves += 1; },
    };
    const tab = new MemoFlowSettingTab({}, plugin);
    tab.display();
    const setting = createdSettings.find(s => s.name === '自动保存 PDF 阅读页码');
    assert.ok(setting);
    assert.equal(setting.toggles[0].value, true);
    setting.toggles[0].handler(false);
    assert.equal(plugin.settings.misc.auto_save_pdf_page, false);
    assert.equal(saves, 1);
  } finally {
    Module._load = origLoad;
    delete require.cache[target];
  }
});

test('src/main.js wires PDF region crop, read_point auto-save, and TOC split behaviors', async () => {
  assert.match(SRC_MAIN, /id: 'memoflow-pdf-region-extract'/);
  assert.equal(SRC_MAIN.includes("id: 'memoflow-split-pdf-toc'"), false);
  assert.match(SRC_MAIN, /splitPdfByToc\(/);
  assert.match(SRC_MAIN, /addButton\('框选截图', 'pdf-region-extract'/);
  assert.match(READING_CSS, /\.mf-pdf-crop-marquee/);
  assert.match(READING_CSS, /\.mf-pdf-toc-textarea/);

  const notices = [];
  const binaryWrites = [];
  const createdExtracts = [];
  const promptedOpens = [];
  const splitCalls = [];
  const openedModals = [];
  const vaultProcessUpdates = [];

  class StubPdfTocSplitModal {
    constructor(_app, opts) { this.opts = opts; }
    open() { openedModals.push(this.opts); }
  }
  const stubObsidian = {
    Plugin: class {},
    ItemView: class { constructor(leaf) { this.leaf = leaf; this.contentEl = {}; } },
    Modal: class {},
    FuzzySuggestModal: class {},
    PluginSettingTab: class {},
    Setting: class {},
    TFile: class {},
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
    if (request === './views/pdf-toc-modal.js') return { PdfTocSplitModal: StubPdfTocSplitModal };
    return origLoad.apply(this, arguments);
  };

  try {
    const MemoFlowPlugin = require(mainPath);
    const plugin = Object.create(MemoFlowPlugin.prototype);
    const sourceFile = { path: 'Sources/Book.md', basename: 'Book', extension: 'md' };
    const fm = {
      type: 'source',
      source_type: 'pdf',
      status: 'active',
      priority: 40,
      mf_id: '00000000-0000-4000-8000-000000000001',
      read_point: 3,
      page_start: 1,
      page_end: 50,
      total_pages: 50,
      pdf_vault_path: 'Books/Book.pdf',
      mf_ideal_due: '2026-12-30',
      mf_interval_days: 5,
    };

    const files = new Map([[sourceFile.path, sourceFile]]);
    let fmUpdates = 0;

    plugin.settings = { misc: { date_format: 'YYYY-MM-DD', silent_extract: true }, paths: { attachments: 'Attachments', sources: 'Sources' } };
    plugin.attachmentsFolder = () => 'Attachments';
    plugin.sourcesFolder = () => 'Sources';
    plugin._fileByPath = p => files.get(p) || null;
    plugin._ensureVaultFolder = async () => {};
    plugin._syncPdfHeaderActions = () => {};
    plugin._promptOpenExtract = f => promptedOpens.push(f);
    plugin._invalidateIRCollection = () => {};
    plugin._mfUs1EffectiveMode = () => 'unified';
    plugin._mfUs1CreateSplitNote = async args => { splitCalls.push(args); return { status: 'applied', path: args.path }; };
    plugin.createTimestampExtract = async opts => {
      createdExtracts.push(opts);
      return { path: 'Extracts/R1.md', basename: 'R1' };
    };
    plugin.app = {
      workspace: { getActiveFile: () => sourceFile },
      metadataCache: { getFileCache: () => ({ frontmatter: fm }) },
      fileManager: {
        processFrontMatter: async (_f, fn) => {
          fmUpdates += 1;
          fn(fm);
        },
      },
      vault: {
        createBinary: async (p, buf) => { binaryWrites.push({ path: p, byteLength: buf.byteLength }); },
        process: async (_f, fn) => {
          const next = fn('# Book\n');
          vaultProcessUpdates.push(next);
          return next;
        },
      },
    };

    // 1. _persistPdfReadPoint updates ONLY read_point and honors toggle & chapter bounds
    assert.equal(await plugin._persistPdfReadPoint(sourceFile, 12), true);
    assert.equal(fm.read_point, 12);
    assert.equal(fm.mf_ideal_due, '2026-12-30');
    assert.equal(fm.mf_interval_days, 5);
    assert.equal(fmUpdates, 1);

    assert.equal(await plugin._persistPdfReadPoint(sourceFile, 99), false);
    assert.equal(fmUpdates, 1);

    plugin.settings.misc.auto_save_pdf_page = false;
    assert.equal(await plugin._persistPdfReadPoint(sourceFile, 20), false);
    assert.equal(fmUpdates, 1);

    // 2. _completePdfRegionExtract saves PNG binary and creates extract with pdfRects
    const pngBytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]);
    const pageEl = {
      querySelector: sel => (sel.includes('canvas') ? { width: 200, height: 400 } : null),
      ownerDocument: {
        createElement: () => ({
          width: 0,
          height: 0,
          getContext: () => ({ drawImage() {} }),
          toBlob: cb => cb({ arrayBuffer: async () => pngBytes.buffer.slice(0) }),
        }),
      },
    };
    const regionExtract = await plugin._completePdfRegionExtract({
      view: {},
      sourceFile,
      pageEl,
      pageNum: 12,
      normRect: { x: 0.1, y: 0.2, w: 0.4, h: 0.3 },
    });
    assert.ok(regionExtract);
    assert.equal(binaryWrites.length, 1);
    assert.ok(binaryWrites[0].path.startsWith('Attachments/Book/pdf-p12-'));
    assert.equal(binaryWrites[0].byteLength, 8);
    assert.equal(createdExtracts.length, 1);
    assert.equal(createdExtracts[0].text, `![[${binaryWrites[0].path}]]`);
    assert.equal(createdExtracts[0].page, 12);
    assert.equal(createdExtracts[0].pdfRects, '0.1,0.2,0.4,0.3');
    assert.equal(promptedOpens.length, 1);

    // 3. splitPdfByToc opens modal when outline exists, and handles missing PDF/outline gracefully
    plugin._findPdfViewForSource = () => null;
    assert.equal(await plugin.splitPdfByToc(sourceFile), null);
    assert.ok(notices.some(m => m.includes('请先在 Obsidian 中打开对应的 PDF')));

    plugin._findPdfViewForSource = () => ({ viewer: { child: { pdfViewer: { pdfDocument: { numPages: 50, getOutline: async () => [] } } } } });
    assert.equal(await plugin.splitPdfByToc(sourceFile), null);
    assert.ok(notices.some(m => m.includes('内置目录')));

    plugin._findPdfViewForSource = () => ({
      viewer: {
        child: {
          pdfViewer: {
            pdfDocument: {
              numPages: 50,
              getOutline: async () => [
                { title: 'One', dest: [{ id: 1 }] },
                { title: 'Two', dest: [{ id: 2 }] },
              ],
              getPageIndex: async ref => (ref.id === 1 ? 0 : 19),
            },
          },
        },
      },
    });
    const opened = await plugin.splitPdfByToc(sourceFile);
    assert.ok(opened);
    assert.equal(openedModals.length, 1);
    assert.equal(openedModals[0].initialTocText, '1-19: One\n20-50: Two');

    const execResult = await plugin._executePdfTocSplit(sourceFile, fm, opened.chapters, 50);
    assert.equal(execResult.created, 2);
    assert.equal(execResult.failed, 0);
    assert.equal(splitCalls.length, 2);
    assert.ok(splitCalls[0].content.includes('<!-- mf-split:split-book:Sources/Book.md:1:One -->'));
    assert.equal(vaultProcessUpdates.length, 1);
    assert.ok(vaultProcessUpdates[0].includes('## Chapters'));
  } finally {
    Module._load = origLoad;
    delete require.cache[mainPath];
  }
});

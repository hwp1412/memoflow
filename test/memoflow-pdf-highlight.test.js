'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const SRC_MAIN = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
const READING_CSS = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'reading-bar.css'), 'utf8');

test('PDF page highlight overlay module, DOM layer, and 高亮 N badge are completely removed', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'src', 'data', 'pdf-highlight.js')), false);
  assert.doesNotMatch(SRC_MAIN, /pdf-highlight\.js/);
  assert.doesNotMatch(SRC_MAIN, /_syncPdfHighlights/);
  assert.doesNotMatch(SRC_MAIN, /mf-pdf-hl-layer/);
  assert.doesNotMatch(SRC_MAIN, /mf-pdf-hl-count/);
  assert.doesNotMatch(SRC_MAIN, /选区摘录并高亮/);
  assert.doesNotMatch(READING_CSS, /\.mf-pdf-hl-layer/);
  assert.doesNotMatch(READING_CSS, /\.mf-pdf-hl-rect/);
  assert.doesNotMatch(READING_CSS, /\.mf-pdf-hl-count/);
});

test('src/main.js wires PDF selection extract command, mousedown preservation, and clipboard fallback', async () => {
  assert.match(SRC_MAIN, /id: 'memoflow-pdf-selection-extract'/);
  assert.match(SRC_MAIN, /preserveSelection: true/);
  assert.match(SRC_MAIN, /addEventListener\('mousedown', event => event\.preventDefault\(\)\)/);

  class StubPlugin {}
  class StubItemView { constructor(leaf) { this.leaf = leaf; this.contentEl = {}; } }
  const stub = {
    Plugin: StubPlugin,
    ItemView: StubItemView,
    Modal: class {},
    FuzzySuggestModal: class {},
    PluginSettingTab: class {},
    Setting: class {},
    TFile: class {},
    FileSystemAdapter: class {},
    Menu: class {},
    MarkdownView: class {},
    Notice: class {},
    parseYaml: () => ({}),
    Platform: { isMobile: false, isDesktop: true, isMobileApp: false },
  };
  const target = path.join(ROOT, 'src', 'main.js');
  const origLoad = Module._load;
  delete require.cache[target];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') return stub;
    return origLoad.apply(this, arguments);
  };
  try {
    const MemoFlowPlugin = require(target);
    const plugin = Object.create(MemoFlowPlugin.prototype);
    const fallbackCalls = [];
    const srcFile = { path: 'Sources/Book.md', basename: 'Book' };
    plugin._findPdfViewForSource = () => null;
    plugin.clipboardExtract = async file => { fallbackCalls.push(file); return 'fallback-ok'; };

    const result = await plugin.extractPdfSelection(srcFile);
    assert.equal(result, 'fallback-ok');
    assert.deepEqual(fallbackCalls, [srcFile]);
  } finally {
    Module._load = origLoad;
    delete require.cache[target];
  }
});

test('PDF textLayer selection cache persists across blur, appends [[<pdfPath>#page=N]], omits pdfSelection/pdfRects, and clears on success', async () => {
  class StubPlugin {}
  class StubItemView { constructor(leaf) { this.leaf = leaf; this.contentEl = {}; } }
  const stub = {
    Plugin: StubPlugin,
    ItemView: StubItemView,
    Modal: class {},
    FuzzySuggestModal: class {},
    PluginSettingTab: class {},
    Setting: class {},
    TFile: class {},
    FileSystemAdapter: class {},
    Menu: class {},
    MarkdownView: class {},
    Notice: class {},
    parseYaml: () => ({}),
    Platform: { isMobile: false, isDesktop: true, isMobileApp: false },
  };
  const target = path.join(ROOT, 'src', 'main.js');
  const origLoad = Module._load;
  delete require.cache[target];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') return stub;
    return origLoad.apply(this, arguments);
  };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  try {
    const docListeners = new Map();
    const makeListenerTarget = () => {
      const listeners = new Map();
      return {
        listeners,
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
          const list = listeners.get(type) || [];
          listeners.set(type, list.filter(item => item !== fn));
        },
        emit(type, evt = {}) {
          for (const fn of (listeners.get(type) || []).slice()) fn(evt);
        },
      };
    };

    const spanNode = { nodeType: 3, textContent: 'algo-\nrithm design' };
    const textLayer = {
      className: 'textLayer',
      childNodes: [spanNode],
      parentNode: null,
      closest(sel) {
        if (sel === '.textLayer') return textLayer;
        if (sel === '.page[data-page-number]') return pageEl;
        return null;
      },
    };
    const pageEl = {
      className: 'page',
      dataset: { pageNumber: '12' },
      childNodes: [textLayer],
      getAttribute: k => (k === 'data-page-number' ? '12' : null),
      querySelector: sel => (sel === '.textLayer' ? textLayer : null),
      closest: sel => (sel === '.page[data-page-number]' ? pageEl : null),
    };
    textLayer.parentNode = pageEl;
    spanNode.parentElement = textLayer;
    spanNode.parentNode = textLayer;

    let currentSelection = {
      isCollapsed: false,
      rangeCount: 1,
      toString: () => 'algo-\nrithm design',
      getRangeAt: () => ({
        startContainer: spanNode,
        startOffset: 0,
        endContainer: spanNode,
        endOffset: 10,
        commonAncestorContainer: textLayer,
      }),
      removeAllRanges() {},
    };
    const mockWin = { getSelection: () => currentSelection };
    const mockDoc = {
      defaultView: mockWin,
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = docListeners.get(type) || [];
        docListeners.set(type, list.filter(item => item !== fn));
      },
      createElement(tag) {
        const node = makeListenerTarget();
        node.tagName = String(tag).toUpperCase();
        node.dataset = {};
        node.className = '';
        node.classList = { add() {}, remove() {} };
        node.appendChild = () => {};
        node.append = () => {};
        return node;
      },
    };

    const contentTarget = makeListenerTarget();
    const contentEl = {
      ...contentTarget,
      ownerDocument: mockDoc,
      contains: node => node === textLayer || node === spanNode || node === pageEl,
    };
    const pdfFile = { path: 'PDFs/Algorithms.pdf', extension: 'pdf', basename: 'Algorithms' };
    const pdfView = { file: pdfFile, contentEl };
    const srcFile = { path: 'Sources/Algorithms.md', basename: 'Algorithms' };

    globalThis.document = mockDoc;
    globalThis.window = mockWin;

    const MemoFlowPlugin = require(target);
    const plugin = Object.create(MemoFlowPlugin.prototype);
    plugin._pdfSelectionCleanups = new Map();
    plugin._lastPdfSelection = null;
    plugin._priorityDiagnostics = new Map();
    plugin._priorityDiagnosticLog = new Map();
    plugin._recordPriorityDiagnostic = () => {};
    plugin._clearPriorityDiagnostic = () => {};
    plugin._syncPdfHeaderActions = () => {};
    plugin._promptOpenExtract = () => {};
    plugin._findSourceForPdf = () => ({ tfile: srcFile, fm: { type: 'source', priority: 50 } });
    plugin.extracts = [];
    plugin.createTimestampExtract = async opts => {
      plugin.extracts.push(opts);
      return { path: 'Extracts/New.md', basename: 'New' };
    };
    plugin.clipboardExtract = async () => 'clipboard-fallback';

    // Top PDF bar renders without any 高亮 N badge.
    const bar = plugin._buildPdfActionBar(pdfView, srcFile, { type: 'source', priority: 50 });
    assert.ok(bar);

    plugin._attachPdfSelectionCache(pdfView, pdfFile);
    contentEl.emit('mouseup', { target: textLayer });
    assert.equal(plugin._lastPdfSelection?.pdfPath, 'PDFs/Algorithms.pdf');
    assert.equal(plugin._lastPdfSelection?.page, 12);
    assert.equal(plugin._lastPdfSelection?.text, 'algo-\nrithm design');

    // Selection collapsing on toolbar button focus shift does not wipe cache.
    currentSelection = { isCollapsed: true, rangeCount: 0, toString: () => '', removeAllRanges() {} };
    for (const fn of docListeners.get('selectionchange') || []) fn();
    assert.equal(plugin._lastPdfSelection?.text, 'algo-\nrithm design');

    const created = await plugin.extractPdfSelection(srcFile, pdfView);
    assert.ok(created);
    assert.equal(plugin.extracts.length, 1);
    assert.equal(plugin.extracts[0].page, 12);
    assert.equal(plugin.extracts[0].text, 'algorithm design\n\n[[PDFs/Algorithms.pdf#page=12]]');
    assert.equal(plugin.extracts[0].pdfSelection, undefined);
    assert.equal(plugin.extracts[0].pdfRects, undefined);
    assert.equal(plugin._lastPdfSelection, null);

    const next = await plugin.extractPdfSelection(srcFile, pdfView);
    assert.equal(next, 'clipboard-fallback');
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    Module._load = origLoad;
    delete require.cache[target];
  }
});

test('PDF reading bar overflow menu has zero duplicate outer actions or highlight entries', () => {
  class StubPlugin {}
  class StubItemView { constructor(leaf) { this.leaf = leaf; this.contentEl = {}; } }
  const stub = {
    Plugin: StubPlugin,
    ItemView: StubItemView,
    Modal: class {},
    FuzzySuggestModal: class {},
    PluginSettingTab: class {},
    Setting: class {},
    TFile: class {},
    FileSystemAdapter: class {},
    Menu: class {},
    MarkdownView: class {},
    Notice: class {},
    parseYaml: () => ({}),
    Platform: { isMobile: false, isDesktop: true, isMobileApp: false },
  };
  const target = path.join(ROOT, 'src', 'main.js');
  const origLoad = Module._load;
  delete require.cache[target];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') return stub;
    return origLoad.apply(this, arguments);
  };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  try {
    const appended = [];
    const makeEl = tag => {
      const node = {
        tagName: String(tag).toUpperCase(),
        className: '',
        textContent: '',
        style: {},
        children: [],
        dataset: {},
        setAttribute() {},
        addEventListener() {},
        appendChild(child) { node.children.push(child); return child; },
      };
      return node;
    };
    globalThis.document = {
      createElement: makeEl,
      body: { appendChild(child) { appended.push(child); return child; } },
      addEventListener() {},
      removeEventListener() {},
    };
    globalThis.window = { innerWidth: 1200, innerHeight: 800, setTimeout: () => 0, clearTimeout: () => {} };

    const MemoFlowPlugin = require(target);
    const plugin = Object.create(MemoFlowPlugin.prototype);
    const srcFile = { path: 'Sources/Book.md', basename: 'Book', extension: 'md' };
    const pdfFile = { path: 'PDFs/Book.pdf', basename: 'Book', extension: 'pdf' };
    plugin.app = {
      workspace: { getActiveFile: () => pdfFile },
      metadataCache: { getFileCache: () => ({ frontmatter: { type: 'source', priority: 40 } }) },
    };
    plugin._closeReadingPopover = () => {};
    plugin._sessionInfo = () => ({ index: 1, total: 3, type: 'source' });

    plugin._openReadingPopover({ currentTarget: null }, srcFile);
    assert.equal(appended.length, 1);
    const labels = appended[0].children
      .filter(child => child.tagName === 'BUTTON')
      .map(child => child.textContent);

    for (const forbidden of ['选区摘录', '框选', '高亮', '评阅并下一项', '跳过', '设置优先级']) {
      assert.equal(labels.some(label => label.includes(forbidden)), false, `PDF popover should not duplicate or contain ${forbidden}: ${labels.join(', ')}`);
    }
    assert.ok(labels.includes('剪贴摘录（平板兜底）'));
    assert.ok(labels.includes('从 PDF 目录自动拆章'));
    assert.ok(labels.includes('延后 1 天'));
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    Module._load = origLoad;
    delete require.cache[target];
  }
});

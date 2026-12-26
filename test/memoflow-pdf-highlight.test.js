'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const {
  parseSelectionTuple,
  formatSelectionTuple,
  serializeRects,
  parseRects,
  collectPdfHighlightsForFile,
  capturePdfSelection,
  renderPageHighlights,
} = require('../src/data/pdf-highlight.js');
const { buildExtractContent } = require('../src/data/extract.js');

const ROOT = path.join(__dirname, '..');
const SRC_MAIN = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');

function makeElement(tag, { className = '', dataset = {}, rect = null, textContent = '' } = {}) {
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    className,
    dataset: { ...dataset },
    style: {
      vars: {},
      setProperty(k, v) { this.vars[k] = v; },
    },
    title: '',
    textContent,
    childNodes: [],
    parentNode: null,
    parentElement: null,
    listeners: new Map(),
    appendChild(child) {
      child.parentNode = this;
      child.parentElement = this;
      this.childNodes.push(child);
      return child;
    },
    remove() {
      if (this.parentNode && Array.isArray(this.parentNode.childNodes)) {
        const idx = this.parentNode.childNodes.indexOf(this);
        if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      }
      this.parentNode = null;
      this.parentElement = null;
    },
    getAttribute(name) {
      if (name === 'data-page-number') return this.dataset.pageNumber ?? null;
      return null;
    },
    getBoundingClientRect() {
      return rect || { left: 0, top: 0, width: 0, height: 0 };
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (selector === '.page[data-page-number]' && String(cur.className).includes('page') && cur.dataset.pageNumber != null) {
          return cur;
        }
        cur = cur.parentElement || cur.parentNode || null;
      }
      return null;
    },
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode || cur.parentElement || null;
      }
      return false;
    },
    querySelector(selector) {
      if (selector === '.textLayer') {
        return this.childNodes.find(c => String(c.className).includes('textLayer')) || null;
      }
      if (selector === ':scope > .mf-pdf-hl-layer') {
        return this.childNodes.find(c => String(c.className).includes('mf-pdf-hl-layer')) || null;
      }
      return null;
    },
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    },
    click() {
      for (const fn of this.listeners.get('click') || []) fn({ stopPropagation() {} });
    },
  };
  return el;
}

function makeTextNode(text, parent) {
  const node = { nodeType: 3, textContent: text, parentNode: parent, parentElement: parent };
  parent.appendChild(node);
  return node;
}

test('parseSelectionTuple and formatSelectionTuple handle bare tuples, PDF++ links, and invalid inputs', () => {
  assert.deepEqual(parseSelectionTuple('4,0,5,20'), { beginIndex: 4, beginOffset: 0, endIndex: 5, endOffset: 20 });
  assert.deepEqual(
    parseSelectionTuple('&selection=2,3,7,11&color=yellow'),
    { beginIndex: 2, beginOffset: 3, endIndex: 7, endOffset: 11 },
  );
  assert.equal(formatSelectionTuple({ beginIndex: 1, beginOffset: 0, endIndex: 2, endOffset: 9 }), '1,0,2,9');
  assert.equal(parseSelectionTuple('bad'), null);
  assert.equal(parseSelectionTuple('1,-2,3,4'), null);
  assert.equal(formatSelectionTuple(null), null);
});

test('serializeRects and parseRects round-trip, clamp to 0..1, and drop degenerate boxes', () => {
  const raw = serializeRects([
    { x: -0.1, y: 0.25, w: 0.5, h: 0.04 },
    { x: 0.9, y: 0.9, w: 0.5, h: 0.5 },
    { x: 0.1, y: 0.1, w: 0, h: 0.05 },
    { x: 0.2, y: 0.2, w: 0.0001, h: 0.05 },
  ]);
  assert.equal(raw, '0,0.25,0.5,0.04;0.9,0.9,0.1,0.1');
  assert.deepEqual(parseRects(raw), [
    { x: 0, y: 0.25, w: 0.5, h: 0.04 },
    { x: 0.9, y: 0.9, w: 0.1, h: 0.1 },
  ]);
  assert.deepEqual(parseRects('bad;1,2,3;a,b,c,d'), []);
});

test('collectPdfHighlightsForFile groups matching extracts by page and excludes dismissed or unrelated rows', () => {
  const rows = [
    {
      tfile: { path: 'Extracts/E1.md', basename: 'E1' },
      fm: { type: 'extract', status: 'active', source: '[[Book A]]', page: 5, pdf_selection: '1,0,2,8', pdf_rects: '0.1,0.2,0.4,0.03' },
    },
    {
      tfile: { path: 'Extracts/E2.md', basename: 'E2' },
      fm: { type: 'extract', status: 'done', source: '[[Book A|alias]]', page: 5, pdf_selection: '3,0,3,10' },
    },
    {
      tfile: { path: 'Extracts/E3.md', basename: 'E3' },
      fm: { type: 'extract', status: 'dismissed', source: '[[Book A]]', page: 5, pdf_rects: '0.1,0.2,0.4,0.03' },
    },
    {
      tfile: { path: 'Extracts/E4.md', basename: 'E4' },
      fm: { type: 'extract', status: 'active', source: '[[Other Book]]', page: 5, pdf_rects: '0.1,0.2,0.4,0.03' },
    },
    {
      tfile: { path: 'Extracts/E5.md', basename: 'E5' },
      fm: { type: 'extract', status: 'active', source: '[[Book A]]', page: 12, pdf_rects: '0.2,0.3,0.5,0.04' },
    },
    {
      tfile: { path: 'Extracts/E6.md', basename: 'E6' },
      fm: { type: 'extract', status: 'active', source: '[[Book A]]', page: 7 },
    },
  ];
  const collected = collectPdfHighlightsForFile({ rows, pdfPath: 'test/Book A.pdf', sourceBasename: 'Book A' });
  assert.equal(collected.total, 3);
  assert.equal(collected.byPage.get(5).length, 2);
  assert.equal(collected.byPage.get(12).length, 1);
  assert.equal(collected.byPage.has(7), false);
});

test('buildExtractContent writes pdf_selection and pdf_rects only when provided', () => {
  const plain = buildExtractContent({
    sourceTitle: 'Book',
    body: 'quote',
    priority: 50,
    interval: 3,
    nextReview: '2026-11-27',
    dateAdded: '2026-11-24',
    page: 9,
    citation: '[[Book.pdf#page=9|Book · p.9]]',
  });
  assert.equal(plain.includes('pdf_selection:'), false);
  assert.equal(plain.includes('pdf_rects:'), false);

  const withHl = buildExtractContent({
    sourceTitle: 'Book',
    body: 'quote',
    priority: 50,
    interval: 3,
    nextReview: '2026-11-27',
    dateAdded: '2026-11-24',
    page: 9,
    pdfSelection: '2,1,3,5',
    pdfRects: '0.1,0.2,0.4,0.03',
    citation: '[[Book.pdf#page=9&selection=2,1,3,5|Book · p.9]]',
  });
  assert.ok(withHl.includes('pdf_selection: "2,1,3,5"'));
  assert.ok(withHl.includes('pdf_rects: "0.1,0.2,0.4,0.03"'));
});

test('capturePdfSelection extracts text, page, selection tuple, and normalized rects from PDF.js DOM', () => {
  const contentEl = makeElement('div', { className: 'view-content' });
  const pageEl = makeElement('div', {
    className: 'page',
    dataset: { pageNumber: '5' },
    rect: { left: 100, top: 200, width: 500, height: 1000 },
  });
  const textLayer = makeElement('div', { className: 'textLayer' });
  const s0 = makeElement('span', { textContent: 'Hello ' });
  const t0 = makeTextNode('Hello ', s0);
  const s1 = makeElement('span', { textContent: 'world!' });
  const t1 = makeTextNode('world!', s1);
  textLayer.appendChild(s0);
  textLayer.appendChild(s1);
  pageEl.appendChild(textLayer);
  contentEl.appendChild(pageEl);

  const fakeRange = {
    commonAncestorContainer: textLayer,
    startContainer: t0,
    startOffset: 2,
    endContainer: t1,
    endOffset: 5,
    getClientRects: () => [
      { left: 150, top: 300, width: 200, height: 20 },
    ],
  };
  const fakeWin = {
    getSelection: () => ({
      rangeCount: 1,
      isCollapsed: false,
      toString: () => 'llo world',
      getRangeAt: () => fakeRange,
    }),
  };

  const captured = capturePdfSelection({ contentEl }, fakeWin);
  assert.deepEqual(captured, {
    text: 'llo world',
    page: 5,
    selection: '0,2,1,5',
    rects: [{ x: 0.1, y: 0.1, w: 0.4, h: 0.02 }],
  });
});

test('renderPageHighlights mounts overlay rects idempotently, handles click, and cleans up when empty', () => {
  const doc = { createElement: tag => makeElement(tag) };
  const pageEl = makeElement('div', { className: 'page', dataset: { pageNumber: '5' } });
  pageEl.ownerDocument = doc;

  const opened = [];
  const highlights = [
    { path: 'Extracts/E1.md', title: 'E1', page: 5, rects: [{ x: 0.1, y: 0.2, w: 0.4, h: 0.03 }], selection: null },
  ];

  const count = renderPageHighlights({
    pageEl,
    highlights,
    color: '#ffd166',
    onOpenExtract: p => opened.push(p),
  });
  assert.equal(count, 1);

  const layer = pageEl.querySelector(':scope > .mf-pdf-hl-layer');
  assert.ok(layer);
  assert.equal(layer.style.vars['--mf-pdf-hl-color'], '#ffd166');
  const rectEl = layer.childNodes[0];
  assert.equal(rectEl.style.left, '10%');
  assert.equal(rectEl.style.top, '20%');
  assert.equal(rectEl.style.width, '40%');
  assert.equal(rectEl.style.height, '3%');
  assert.equal(rectEl.dataset.extractPath, 'Extracts/E1.md');
  assert.equal(rectEl.title, '摘录：E1');
  rectEl.click();
  assert.deepEqual(opened, ['Extracts/E1.md']);

  // Calling again with identical data preserves the same layer instance (prevents observer loops).
  renderPageHighlights({ pageEl, highlights, color: '#ffd166' });
  assert.equal(pageEl.querySelector(':scope > .mf-pdf-hl-layer'), layer);

  // Calling with empty list removes the layer.
  const afterClear = renderPageHighlights({ pageEl, highlights: [], color: '#ffd166' });
  assert.equal(afterClear, 0);
  assert.equal(pageEl.querySelector(':scope > .mf-pdf-hl-layer'), null);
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

test('PDF textLayer selection cache persists across blur, appends [[<pdfPath>#page=N]], clears on success, and removes popover highlight item', async () => {
  // Popover on PDF files no longer shows the redundant highlight entry.
  assert.doesNotMatch(SRC_MAIN, /选区摘录并高亮/);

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
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 600, height: 800 }),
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
        getClientRects: () => [{ left: 60, top: 160, width: 120, height: 20 }],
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

    // Top PDF bar button calls preventDefault on mousedown and caches selection.
    const bar = plugin._buildPdfActionBar(pdfView, srcFile, { type: 'source', priority: 50 }, 0);
    assert.ok(bar);

    // Attach silent selection cache listeners on textLayer / document.
    plugin._attachPdfSelectionCache(pdfView, pdfFile);
    contentEl.emit('mouseup', { target: textLayer });
    assert.equal(plugin._lastPdfSelection?.pdfPath, 'PDFs/Algorithms.pdf');
    assert.equal(plugin._lastPdfSelection?.page, 12);
    assert.equal(plugin._lastPdfSelection?.text, 'algo-\nrithm design');

    // Simulate selection collapsing on toolbar button focus shift.
    currentSelection = { isCollapsed: true, rangeCount: 0, toString: () => '', removeAllRanges() {} };
    for (const fn of docListeners.get('selectionchange') || []) fn();
    assert.equal(plugin._lastPdfSelection?.text, 'algo-\nrithm design', 'collapsed selectionchange must not wipe cache');

    // Clicking extract still uses cached selection and appends [[<pdfPath>#page=N]].
    const created = await plugin.extractPdfSelection(srcFile, pdfView);
    assert.ok(created);
    assert.equal(plugin.extracts.length, 1);
    assert.equal(plugin.extracts[0].page, 12);
    assert.equal(plugin.extracts[0].text, 'algorithm design\n\n[[PDFs/Algorithms.pdf#page=12]]');
    assert.equal(plugin._lastPdfSelection, null, 'cache cleared after successful extract');

    // Next click with no selection falls back to clipboardExtract.
    const next = await plugin.extractPdfSelection(srcFile, pdfView);
    assert.equal(next, 'clipboard-fallback');
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    Module._load = origLoad;
    delete require.cache[target];
  }
});

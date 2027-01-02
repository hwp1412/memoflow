'use strict';

// FIX-07: Cross-page PDF selections must automatically filter running headers
// and footers / page numbers at the page-break seam, while leaving single-page
// selections and top/bottom-flush body text untouched.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  cleanPdfSelectionText,
  extractCrossPagePdfSelectionText,
  isStandalonePageNumberLine,
} = require('../src/data/pdf-text-cleanup.js');
const { createPlugin, makeSettings } = require('./helpers/obsidian-mock.js');

function makeSpan({ text, top, left = 50, height = 14, fontSize = 14, pageEl }) {
  const textNode = { nodeType: 3, textContent: text, parentElement: null, parentNode: null };
  const span = {
    nodeType: 1,
    textContent: text,
    style: { fontSize: `${fontSize}px` },
    parentElement: pageEl,
    parentNode: pageEl,
    firstChild: textNode,
    contains: node => node === span || node === textNode,
    getBoundingClientRect: () => ({ top, left, width: 200, height, bottom: top + height, right: left + 200 }),
    closest: sel => {
      if (sel === '.page[data-page-number]' || sel === '.page') return pageEl;
      return null;
    },
  };
  textNode.parentElement = span;
  textNode.parentNode = span;
  return { span, textNode };
}

function makePage({ pageNumber, top = 0, height = 1000, spanSpecs = [] }) {
  const pageEl = {
    nodeType: 1,
    dataset: { pageNumber: String(pageNumber) },
    classList: { contains: c => c === 'page' },
    getAttribute: name => (name === 'data-page-number' ? String(pageNumber) : null),
    getBoundingClientRect: () => ({ top, left: 0, width: 700, height, bottom: top + height, right: 700 }),
    closest: sel => (sel === '.page[data-page-number]' || sel === '.page' ? pageEl : null),
    _spans: [],
    querySelectorAll: sel => (sel === '.textLayer span' ? pageEl._spans.map(s => s.span) : []),
  };
  pageEl._spans = spanSpecs.map(spec => makeSpan({
    text: spec.text,
    top: top + spec.relY * height,
    left: spec.left ?? 50,
    height: spec.height ?? spec.fontSize ?? 14,
    fontSize: spec.fontSize ?? 14,
    pageEl,
  }));
  return pageEl;
}

function makeContentEl(pages) {
  const allSpans = new Set();
  for (const p of pages) for (const s of p._spans) allSpans.add(s.span);
  return {
    contains: node => {
      if (!node) return false;
      for (const p of pages) {
        if (node === p) return true;
        for (const s of p._spans) if (node === s.span || node === s.textNode) return true;
      }
      return false;
    },
    querySelectorAll: sel => (sel === '.page' ? pages : []),
  };
}

function makeRange({ startNode, startOffset = 0, endNode, endOffset = 0, includedSpans = [], commonAncestor = null }) {
  const set = new Set(includedSpans);
  return {
    startContainer: startNode,
    startOffset,
    endContainer: endNode,
    endOffset,
    commonAncestorContainer: commonAncestor || startNode,
    intersectsNode: node => set.has(node),
  };
}

const MOCK_WIN = {
  getComputedStyle: el => ({ fontSize: el?.style?.fontSize || '14px' }),
};

test('FIX-07: cross-page selection strips repeated top header and bottom page numbers and joins body cleanly', () => {
  const p1 = makePage({
    pageNumber: 12,
    top: 0,
    height: 1000,
    spanSpecs: [
      { text: 'Journal of Incremental Reading', relY: 0.04, fontSize: 12 },
      { text: 'This is the middle sentence on page twelve.', relY: 0.50, fontSize: 14 },
      { text: 'This paragraph continues smoothly onto', relY: 0.85, fontSize: 14 },
      { text: '- 12 -', relY: 0.95, fontSize: 12 },
    ],
  });
  const p2 = makePage({
    pageNumber: 13,
    top: 1020,
    height: 1000,
    spanSpecs: [
      { text: 'Journal of Incremental Reading', relY: 0.04, fontSize: 12 },
      { text: 'the very beginning of page thirteen.', relY: 0.15, fontSize: 14 },
      { text: 'Page 13', relY: 0.95, fontSize: 12 },
    ],
  });
  const contentEl = makeContentEl([p1, p2]);
  const included = [p1._spans[2].span, p1._spans[3].span, p2._spans[0].span, p2._spans[1].span];
  const range = makeRange({
    startNode: p1._spans[2].textNode,
    startOffset: 0,
    endNode: p2._spans[1].textNode,
    endOffset: p2._spans[1].textNode.textContent.length,
    includedSpans: included,
  });

  const extracted = extractCrossPagePdfSelectionText({
    range,
    contentEl,
    win: MOCK_WIN,
    fallbackText: 'raw fallback',
  });
  assert.equal(extracted.crossPage, true);
  assert.equal(extracted.page, 12);
  assert.equal(extracted.filteredCount, 2);
  const cleaned = cleanPdfSelectionText(extracted.text, { crossPage: true });
  assert.equal(cleaned, 'This paragraph continues smoothly onto the very beginning of page thirteen.');
  assert.doesNotMatch(cleaned, /Journal of Incremental Reading/);
  assert.doesNotMatch(cleaned, /- 12 -/);
});

test('FIX-07: cross-page selection drops noticeably smaller-font edge footnote/header', () => {
  const p1 = makePage({
    pageNumber: 1,
    top: 0,
    height: 1000,
    spanSpecs: [
      { text: 'Main body line on page one.', relY: 0.50, fontSize: 14 },
      { text: 'Unique bottom edge note', relY: 0.95, fontSize: 9 },
    ],
  });
  const p2 = makePage({
    pageNumber: 2,
    top: 1020,
    height: 1000,
    spanSpecs: [
      { text: 'Unique small top edge note', relY: 0.04, fontSize: 9 },
      { text: 'Main body line on page two.', relY: 0.50, fontSize: 14 },
    ],
  });
  const contentEl = makeContentEl([p1, p2]);
  const included = [...p1._spans, ...p2._spans].map(s => s.span);
  const range = makeRange({
    startNode: p1._spans[0].textNode,
    endNode: p2._spans[1].textNode,
    endOffset: p2._spans[1].textNode.textContent.length,
    includedSpans: included,
  });
  const extracted = extractCrossPagePdfSelectionText({ range, contentEl, win: MOCK_WIN, fallbackText: 'fallback' });
  assert.equal(extracted.crossPage, true);
  assert.equal(extracted.filteredCount, 2);
  assert.equal(cleanPdfSelectionText(extracted.text, { crossPage: true }), 'Main body line on page one. Main body line on page two.');
});

test('FIX-07: single-page selection preserves relY < 0.08 text verbatim without filtering', () => {
  const p1 = makePage({
    pageNumber: 5,
    top: 0,
    height: 1000,
    spanSpecs: [
      { text: 'Chapter Title at Very Top', relY: 0.03, fontSize: 14 },
      { text: '12', relY: 0.06, fontSize: 10 },
      { text: 'Opening paragraph sentence.', relY: 0.15, fontSize: 14 },
    ],
  });
  const contentEl = makeContentEl([p1]);
  const range = makeRange({
    startNode: p1._spans[0].textNode,
    endNode: p1._spans[2].textNode,
    endOffset: p1._spans[2].textNode.textContent.length,
    includedSpans: p1._spans.map(s => s.span),
  });
  const extracted = extractCrossPagePdfSelectionText({
    range,
    contentEl,
    win: MOCK_WIN,
    fallbackText: 'Chapter Title at Very Top\n12\nOpening paragraph sentence.',
  });
  assert.equal(extracted.crossPage, false);
  assert.equal(extracted.filteredCount, 0);
  assert.equal(extracted.text, 'Chapter Title at Very Top\n12\nOpening paragraph sentence.');
});

test('FIX-07: cross-page selection with flush body text and no headers/footers does NOT drop body lines', () => {
  const p1 = makePage({
    pageNumber: 1,
    top: 0,
    height: 1000,
    spanSpecs: [
      { text: 'Top flush body line one.', relY: 0.04, fontSize: 14 },
      { text: 'Middle paragraph text.', relY: 0.50, fontSize: 14 },
      { text: 'Bottom flush body sentence ends', relY: 0.95, fontSize: 14 },
    ],
  });
  const p2 = makePage({
    pageNumber: 2,
    top: 1020,
    height: 1000,
    spanSpecs: [
      { text: 'right at the top of page two.', relY: 0.04, fontSize: 14 },
      { text: 'Second paragraph continues.', relY: 0.50, fontSize: 14 },
    ],
  });
  const contentEl = makeContentEl([p1, p2]);
  const included = [p1._spans[2].span, p2._spans[0].span];
  const range = makeRange({
    startNode: p1._spans[2].textNode,
    endNode: p2._spans[0].textNode,
    endOffset: p2._spans[0].textNode.textContent.length,
    includedSpans: included,
  });
  const extracted = extractCrossPagePdfSelectionText({ range, contentEl, win: MOCK_WIN, fallbackText: 'fallback' });
  assert.equal(extracted.crossPage, true);
  assert.equal(extracted.filteredCount, 0);
  assert.equal(
    cleanPdfSelectionText(extracted.text, { crossPage: true }),
    'Bottom flush body sentence ends right at the top of page two.',
  );
});

test('FIX-07: cleanPdfSelectionText string fallback strips isolated page numbers only in crossPage mode', () => {
  assert.equal(isStandalonePageNumberLine('12'), true);
  assert.equal(isStandalonePageNumberLine('- 12 -'), true);
  assert.equal(isStandalonePageNumberLine('Page 12'), true);
  assert.equal(isStandalonePageNumberLine('12/30'), true);
  assert.equal(isStandalonePageNumberLine('第 12 页'), true);
  assert.equal(isStandalonePageNumberLine('12 apples remained on the table'), false);

  const sample = 'First line ends here\n12\n- 12 -\nPage 13\n13/30\nand continues here.';
  assert.equal(cleanPdfSelectionText(sample, { crossPage: true }), 'First line ends here and continues here.');
  // Default single-page behavior stays unchanged.
  assert.match(cleanPdfSelectionText(sample), /12/);
});

test('FIX-07: host _readLivePdfSelection returns filtered cross-page text and crossPage flag', () => {
  const { plugin } = createPlugin({ settings: makeSettings() });
  const p1 = makePage({
    pageNumber: 3,
    top: 0,
    height: 1000,
    spanSpecs: [
      { text: 'Book Running Header', relY: 0.04, fontSize: 12 },
      { text: 'End of page three', relY: 0.85, fontSize: 14 },
      { text: '3', relY: 0.96, fontSize: 11 },
    ],
  });
  const p2 = makePage({
    pageNumber: 4,
    top: 1020,
    height: 1000,
    spanSpecs: [
      { text: 'Book Running Header', relY: 0.04, fontSize: 12 },
      { text: 'start of page four.', relY: 0.14, fontSize: 14 },
    ],
  });
  const contentEl = makeContentEl([p1, p2]);
  const included = [p1._spans[1].span, p1._spans[2].span, p2._spans[0].span, p2._spans[1].span];
  const range = makeRange({
    startNode: p1._spans[1].textNode,
    endNode: p2._spans[1].textNode,
    endOffset: p2._spans[1].textNode.textContent.length,
    includedSpans: included,
  });
  const win = {
    getComputedStyle: el => ({ fontSize: el?.style?.fontSize || '14px' }),
    getSelection: () => ({
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: p1._spans[1].textNode,
      getRangeAt: () => range,
      toString: () => 'End of page three\n3\nBook Running Header\nstart of page four.',
    }),
  };
  const live = plugin._readLivePdfSelection({ contentEl }, win);
  assert.equal(live.crossPage, true);
  assert.equal(live.page, 3);
  assert.equal(cleanPdfSelectionText(live.text, { crossPage: live.crossPage }), 'End of page three start of page four.');
});

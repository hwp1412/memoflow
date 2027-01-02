'use strict';

// Step 3.1: PDF selection text cleanup.
// PDF copy tends to hard-wrap every visual line. This module joins lines that
// belong to the same paragraph, repairs English hyphenation, and appends an
// exact [[pdf#page=N]] backlink. It is pure and has no I/O.

const CJK_CHAR_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;
const STRUCTURAL_START_RE = /^(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s?|\|.*\|)/;
const LEADING_OPEN_RE = /[(\[{“‘「『（《【]$/;
const TRAILING_CLOSE_RE = /^[.,!?;:，。！？；：、）】》」』”’]/;

// Standalone page-number patterns commonly emitted in PDF headers/footers.
const PAGE_NUMBER_PATTERNS = [
  /^\d{1,5}$/,
  /^[-–—·•|]\s*\d{1,5}\s*[-–—·•|]$/,
  /^(?:page|p\.?)\s*\d{1,5}(?:\s*(?:of|\/)\s*\d{1,5})?$/i,
  /^\d{1,5}\s*\/\s*\d{1,5}$/,
  /^第\s*\d{1,5}\s*页(?:\s*\/\s*共?\s*\d{1,5}\s*页?)?$/,
  /^[ivxlcdm]{2,6}$/i,
];

function isStandalonePageNumberLine(text) {
  const clean = String(text == null ? '' : text).trim();
  if (!clean || clean.length > 32) return false;
  return PAGE_NUMBER_PATTERNS.some(re => re.test(clean));
}

function normalizeHeaderFooterText(text) {
  return String(text == null ? '' : text)
    .toLowerCase()
    .replace(/\d+/g, '#')
    .replace(/[\s\u00A0\-–—·•.,:;!?()[\]{}"'“”‘’/\\|]+/g, '')
    .trim();
}

function isSimilarHeaderFooterText(left, right) {
  const a = normalizeHeaderFooterText(left);
  const b = normalizeHeaderFooterText(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  if (shorter.length >= 4 && longer.includes(shorter) && shorter.length / longer.length >= 0.7) {
    return true;
  }
  // Character bigram Dice similarity for minor running-header drift.
  if (a.length < 3 || b.length < 3) return false;
  const bigrams = str => {
    const set = new Map();
    for (let i = 0; i < str.length - 1; i += 1) {
      const bg = str.slice(i, i + 2);
      set.set(bg, (set.get(bg) || 0) + 1);
    }
    return set;
  };
  const ba = bigrams(a);
  const bb = bigrams(b);
  let overlap = 0;
  for (const [bg, count] of ba.entries()) {
    const other = bb.get(bg) || 0;
    if (other > 0) overlap += Math.min(count, other);
  }
  const total = (a.length - 1) + (b.length - 1);
  return total > 0 && (2 * overlap) / total >= 0.75;
}

function closestPageElement(node) {
  let cur = node;
  if (cur && cur.nodeType === 3) cur = cur.parentElement || cur.parentNode;
  if (!cur) return null;
  if (typeof cur.closest === 'function') {
    return cur.closest('.page[data-page-number]') || cur.closest('.page') || null;
  }
  while (cur) {
    if (cur.classList?.contains?.('page') || cur.getAttribute?.('data-page-number') != null) return cur;
    cur = cur.parentElement || cur.parentNode || null;
  }
  return null;
}

function pageNumberOfElement(pageEl) {
  if (!pageEl) return null;
  const n = Number(pageEl.dataset?.pageNumber || pageEl.getAttribute?.('data-page-number'));
  return Number.isInteger(n) && n > 0 ? n : null;
}

function readSpanFontSize(span, rect, win) {
  try {
    if (win && typeof win.getComputedStyle === 'function') {
      const fs = parseFloat(win.getComputedStyle(span)?.fontSize);
      if (Number.isFinite(fs) && fs > 0) return fs;
    }
  } catch { /* fall through */ }
  const inlineFs = parseFloat(span?.style?.fontSize);
  if (Number.isFinite(inlineFs) && inlineFs > 0) return inlineFs;
  if (rect && Number.isFinite(rect.height) && rect.height > 0) return rect.height;
  return 0;
}

function medianOf(values) {
  const nums = values.filter(v => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!nums.length) return 0;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

function collectPageSpans(pageEl, win) {
  if (!pageEl || typeof pageEl.getBoundingClientRect !== 'function') return { pageRect: null, spans: [], medianFontSize: 0 };
  const pageRect = pageEl.getBoundingClientRect();
  if (!pageRect || !(pageRect.height > 0)) return { pageRect: null, spans: [], medianFontSize: 0 };
  const rawSpans = typeof pageEl.querySelectorAll === 'function'
    ? Array.from(pageEl.querySelectorAll('.textLayer span'))
    : [];
  const spans = [];
  for (const span of rawSpans) {
    const text = String(span?.textContent || '');
    if (!text.trim()) continue;
    const rect = typeof span.getBoundingClientRect === 'function' ? span.getBoundingClientRect() : null;
    if (!rect) continue;
    const relY = (rect.top - pageRect.top) / pageRect.height;
    const fontSize = readSpanFontSize(span, rect, win);
    spans.push({ span, text, rect, relY, fontSize });
  }
  const middleSizes = spans.filter(s => s.relY >= 0.12 && s.relY <= 0.88).map(s => s.fontSize);
  const medianFontSize = medianOf(middleSizes.length ? middleSizes : spans.map(s => s.fontSize));
  return { pageRect, spans, medianFontSize };
}

function rangeIntersectsNode(range, node) {
  if (!range || !node) return false;
  if (typeof range.intersectsNode === 'function') {
    try { return Boolean(range.intersectsNode(node)); } catch { /* fallback below */ }
  }
  return false;
}

function sliceSpanTextForRange(span, fullText, range) {
  const startNode = range?.startContainer;
  const endNode = range?.endContainer;
  const contains = (parent, target) => {
    if (!parent || !target) return false;
    if (parent === target) return true;
    return typeof parent.contains === 'function' ? parent.contains(target) : false;
  };
  let start = 0;
  let end = fullText.length;
  if (contains(span, startNode) && typeof range.startOffset === 'number' && startNode.nodeType === 3) {
    start = Math.max(0, Math.min(fullText.length, range.startOffset));
  }
  if (contains(span, endNode) && typeof range.endOffset === 'number' && endNode.nodeType === 3) {
    end = Math.max(0, Math.min(fullText.length, range.endOffset));
  }
  if (end < start) return '';
  return fullText.slice(start, end);
}

function assembleSpanLines(spans) {
  if (!spans.length) return '';
  const ordered = spans.slice().sort((a, b) => {
    const tol = Math.max(4, (Math.min(a.fontSize || 12, b.fontSize || 12)) * 0.5);
    if (Math.abs(a.rect.top - b.rect.top) <= tol) {
      return (a.rect.left || 0) - (b.rect.left || 0);
    }
    return a.rect.top - b.rect.top;
  });
  const lines = [];
  let currentLine = [];
  let currentTop = null;
  let currentTol = 6;
  for (const item of ordered) {
    const piece = String(item.selectedText != null ? item.selectedText : item.text).trim();
    if (!piece) continue;
    const tol = Math.max(4, (item.fontSize || 12) * 0.5);
    if (currentTop === null || Math.abs(item.rect.top - currentTop) <= Math.max(currentTol, tol)) {
      currentLine.push(piece);
      if (currentTop === null) {
        currentTop = item.rect.top;
        currentTol = tol;
      }
    } else {
      lines.push(currentLine.join(' '));
      currentLine = [piece];
      currentTop = item.rect.top;
      currentTol = tol;
    }
  }
  if (currentLine.length) lines.push(currentLine.join(' '));
  return lines.join('\n');
}

function isRepeatedOnAdjacentPage(entry, adjacentPageSpans) {
  if (!entry || !Array.isArray(adjacentPageSpans) || !adjacentPageSpans.length) return false;
  for (const adj of adjacentPageSpans) {
    if (!Array.isArray(adj) || !adj.length) continue;
    for (const other of adj) {
      if (Math.abs(other.relY - entry.relY) <= 0.04 && isSimilarHeaderFooterText(entry.text, other.text)) {
        return true;
      }
    }
  }
  return false;
}

// Cross-page DOM filtering for PDF.js selections. Single-page selections are
// returned untouched so manually selecting a header/title on one page always
// preserves verbatim text.
function extractCrossPagePdfSelectionText({ range, contentEl, win = null, fallbackText = '' } = {}) {
  const startPageEl = closestPageElement(range?.startContainer);
  const endPageEl = closestPageElement(range?.endContainer);
  const page = pageNumberOfElement(startPageEl);

  if (!range || !startPageEl || !endPageEl || startPageEl === endPageEl) {
    return {
      text: String(fallbackText == null ? '' : fallbackText),
      crossPage: false,
      filteredCount: 0,
      page,
    };
  }

  const allPages = contentEl && typeof contentEl.querySelectorAll === 'function'
    ? Array.from(contentEl.querySelectorAll('.page'))
    : [];
  const startIdx = allPages.indexOf(startPageEl);
  const endIdx = allPages.indexOf(endPageEl);
  if (startIdx < 0 || endIdx < 0 || startIdx === endIdx) {
    return {
      text: String(fallbackText == null ? '' : fallbackText),
      crossPage: false,
      filteredCount: 0,
      page,
    };
  }
  const lo = Math.min(startIdx, endIdx);
  const hi = Math.max(startIdx, endIdx);
  const selectedPages = allPages.slice(lo, hi + 1);
  const pageInfos = allPages.map(el => collectPageSpans(el, win));

  let filteredCount = 0;
  const pageTexts = [];

  for (let i = 0; i < selectedPages.length; i += 1) {
    const globalIdx = lo + i;
    const info = pageInfos[globalIdx];
    const adjacentSpans = [];
    if (globalIdx > 0) adjacentSpans.push(pageInfos[globalIdx - 1].spans);
    if (globalIdx < pageInfos.length - 1) adjacentSpans.push(pageInfos[globalIdx + 1].spans);

    const kept = [];
    const isFirstSelectedPage = i === 0;
    const isLastSelectedPage = i === selectedPages.length - 1;

    for (const entry of info.spans) {
      if (!rangeIntersectsNode(range, entry.span)) continue;
      const selectedText = sliceSpanTextForRange(entry.span, entry.text, range).trim();
      if (!selectedText) continue;

      const atSeamBottom = !isLastSelectedPage && entry.relY > 0.92;
      const atSeamTop = !isFirstSelectedPage && entry.relY < 0.08;
      if (atSeamBottom || atSeamTop) {
        const isPageNum = isStandalonePageNumberLine(selectedText) || isStandalonePageNumberLine(entry.text);
        const isRepeated = isRepeatedOnAdjacentPage(entry, adjacentSpans);
        const isSmallerFont = entry.fontSize > 0 && info.medianFontSize > 0
          && entry.fontSize <= info.medianFontSize * 0.82;
        if (isPageNum || isRepeated || isSmallerFont) {
          filteredCount += 1;
          continue;
        }
      }
      kept.push({ ...entry, selectedText });
    }
    const pageText = assembleSpanLines(kept);
    if (pageText) pageTexts.push(pageText);
  }

  const assembled = pageTexts.join('\n').trim();
  return {
    text: assembled || String(fallbackText == null ? '' : fallbackText),
    crossPage: true,
    filteredCount,
    page: pageNumberOfElement(allPages[lo]),
  };
}

function isCjk(char) {
  return Boolean(char) && CJK_CHAR_RE.test(char);
}

function joinParagraphLines(lines) {
  let out = '';
  for (const raw of lines) {
    const line = String(raw || '').trim();
    if (!line) continue;
    if (!out) { out = line; continue; }
    if (/[A-Za-z]-$/.test(out) && /^[A-Za-z]/.test(line)) {
      // algo-\nrithm → algorithm (drop the hard-hyphen at the line break)
      out = out.slice(0, -1) + line;
      continue;
    }
    const prevChar = out.slice(-1);
    const nextChar = line.slice(0, 1);
    const noSpace = isCjk(prevChar) || isCjk(nextChar)
      || LEADING_OPEN_RE.test(prevChar) || TRAILING_CLOSE_RE.test(nextChar);
    out += (noSpace ? '' : ' ') + line;
  }
  return out;
}

function cleanPdfSelectionText(text, options = {}) {
  const raw = String(text == null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .replace(/\u00A0/g, ' ')
    .replace(/\u00AD/g, '')
    .trim();
  if (!raw) return '';

  const stripPageNumbers = Boolean(options && (options.crossPage || options.stripPageNumbers));
  const lines = raw.split('\n').map(line => line.replace(/\s+$/, ''));
  const blocks = [];
  let buffer = [];
  const flush = () => {
    if (buffer.length) {
      blocks.push(joinParagraphLines(buffer));
      buffer = [];
    }
  };
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) { flush(); blocks.push(''); continue; }
    if (stripPageNumbers && isStandalonePageNumberLine(line)) continue;
    if (STRUCTURAL_START_RE.test(line) && buffer.length) flush();
    buffer.push(line);
  }
  flush();
  return blocks.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function buildPdfPageBacklink(pdfPath, page) {
  const clean = String(pdfPath == null ? '' : pdfPath).replace(/\\/g, '/').replace(/^\/+/, '').trim();
  const pageNumber = Number(page);
  if (!clean || !Number.isInteger(pageNumber) || pageNumber <= 0) return '';
  return `[[${clean}#page=${pageNumber}]]`;
}

function appendPdfPageBacklink(text, { pdfPath, page } = {}) {
  const body = String(text == null ? '' : text).trimEnd();
  const backlink = buildPdfPageBacklink(pdfPath, page);
  if (!backlink) return body;
  if (body.includes(backlink)) return body;
  return body ? `${body}\n\n${backlink}` : backlink;
}

module.exports = {
  cleanPdfSelectionText,
  extractCrossPagePdfSelectionText,
  isStandalonePageNumberLine,
  isSimilarHeaderFooterText,
  joinParagraphLines,
  buildPdfPageBacklink,
  appendPdfPageBacklink,
};

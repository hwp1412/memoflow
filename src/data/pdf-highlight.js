'use strict';

// Non-destructive PDF selection capture & highlight overlay helpers for
// Obsidian's native PDF.js viewer. Zero modification of PDF binary files;
// compatible with Obsidian's `#page=N&selection=a,b,c,d` link format and PDF++.

const MIN_RECT_SIZE = 0.0005;
const TUPLE_PARAM_RE = /(?:^|[&#?])selection=(\d+),(\d+),(\d+),(\d+)(?:$|[&#|])/;
const TUPLE_BARE_RE = /^(\d+),(\d+),(\d+),(\d+)$/;

function toNonNegInt(value) {
  const num = Number(value);
  return Number.isInteger(num) && num >= 0 ? num : null;
}

function clamp01(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.min(1, Math.max(0, num));
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

function parseSelectionTuple(raw) {
  if (raw == null) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const beginIndex = toNonNegInt(raw.beginIndex);
    const beginOffset = toNonNegInt(raw.beginOffset);
    const endIndex = toNonNegInt(raw.endIndex);
    const endOffset = toNonNegInt(raw.endOffset);
    if (beginIndex == null || beginOffset == null || endIndex == null || endOffset == null) return null;
    return { beginIndex, beginOffset, endIndex, endOffset };
  }
  const text = String(raw).trim();
  if (!text) return null;
  const match = TUPLE_BARE_RE.exec(text) || TUPLE_PARAM_RE.exec(text);
  if (!match) return null;
  return {
    beginIndex: Number(match[1]),
    beginOffset: Number(match[2]),
    endIndex: Number(match[3]),
    endOffset: Number(match[4]),
  };
}

function formatSelectionTuple(tuple) {
  const parsed = parseSelectionTuple(tuple);
  if (!parsed) return null;
  return `${parsed.beginIndex},${parsed.beginOffset},${parsed.endIndex},${parsed.endOffset}`;
}

function normalizeRect(rect, pageBox) {
  if (!rect || !pageBox || !(pageBox.width > 0) || !(pageBox.height > 0)) return null;
  const left = Number(rect.left);
  const top = Number(rect.top);
  const width = Number(rect.width);
  const height = Number(rect.height);
  if (![left, top, width, height].every(Number.isFinite)) return null;
  if (width <= 0 || height <= 0) return null;
  const x = clamp01((left - pageBox.left) / pageBox.width);
  const y = clamp01((top - pageBox.top) / pageBox.height);
  const w = clamp01(Math.min(width / pageBox.width, 1 - x));
  const h = clamp01(Math.min(height / pageBox.height, 1 - y));
  if (w <= MIN_RECT_SIZE || h <= MIN_RECT_SIZE) return null;
  return { x: round4(x), y: round4(y), w: round4(w), h: round4(h) };
}

function serializeRects(rects) {
  if (!Array.isArray(rects) || !rects.length) return '';
  const parts = [];
  for (const rect of rects) {
    if (!rect || typeof rect !== 'object') continue;
    const x = clamp01(rect.x);
    const y = clamp01(rect.y);
    const w = clamp01(Math.min(Number(rect.w), 1 - x));
    const h = clamp01(Math.min(Number(rect.h), 1 - y));
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= MIN_RECT_SIZE || h <= MIN_RECT_SIZE) continue;
    parts.push(`${round4(x)},${round4(y)},${round4(w)},${round4(h)}`);
  }
  return parts.join(';');
}

function parseRects(raw) {
  if (raw == null) return [];
  const text = String(raw).trim();
  if (!text) return [];
  const result = [];
  for (const segment of text.split(';')) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const cols = trimmed.split(',');
    if (cols.length !== 4) continue;
    const nums = cols.map(Number);
    if (!nums.every(Number.isFinite)) continue;
    const x = clamp01(nums[0]);
    const y = clamp01(nums[1]);
    const w = clamp01(Math.min(nums[2], 1 - x));
    const h = clamp01(Math.min(nums[3], 1 - y));
    if (w <= MIN_RECT_SIZE || h <= MIN_RECT_SIZE) continue;
    result.push({ x: round4(x), y: round4(y), w: round4(w), h: round4(h) });
  }
  return result;
}

function stripWikilinkTarget(value) {
  if (value == null) return '';
  const clean = String(value).replace(/^['"]|['"]$/g, '').trim();
  const unwrapped = clean.replace(/^\[\[|\]\]$/g, '');
  return unwrapped.split('|')[0].split('#')[0].replace(/^\/+/, '').trim();
}

function collectPdfHighlightsForFile({ rows = [], pdfPath = null, sourceBasename = null } = {}) {
  const byPage = new Map();
  let total = 0;
  const normPdf = pdfPath ? stripWikilinkTarget(pdfPath).toLowerCase() : '';
  const normSource = sourceBasename ? String(sourceBasename).trim().toLowerCase() : '';

  for (const row of Array.isArray(rows) ? rows : []) {
    const fm = row?.fm;
    const tfile = row?.tfile;
    if (!fm || !tfile || fm.type !== 'extract' || fm.status === 'dismissed') continue;

    const extractSource = stripWikilinkTarget(fm.source).toLowerCase();
    const extractPdf = stripWikilinkTarget(fm.pdf_vault_path || fm.pdf_path).toLowerCase();
    const matchesSource = Boolean(normSource && extractSource && extractSource === normSource);
    const matchesPdf = Boolean(normPdf && extractPdf && extractPdf === normPdf);
    if (!matchesSource && !matchesPdf) continue;

    const page = Number(fm.page);
    if (!Number.isInteger(page) || page <= 0) continue;

    const selection = parseSelectionTuple(fm.pdf_selection);
    const rects = parseRects(fm.pdf_rects);
    if (!rects.length && !selection) continue;

    const entry = {
      path: tfile.path,
      title: tfile.basename || tfile.path,
      page,
      selection,
      rects,
    };
    if (!byPage.has(page)) byPage.set(page, []);
    byPage.get(page).push(entry);
    total += 1;
  }

  return { total, byPage };
}

function nodeContains(container, node) {
  if (!container || !node) return false;
  if (typeof container.contains === 'function') {
    try {
      return container.contains(node);
    } catch {
      // Fall through to manual walk for text nodes / partial DOM mocks.
    }
  }
  let current = node;
  while (current) {
    if (current === container) return true;
    current = current.parentNode || current.parentElement || null;
  }
  return false;
}

function findClosestPageEl(node) {
  let current = node;
  while (current) {
    if (typeof current.closest === 'function') {
      const found = current.closest('.page[data-page-number]');
      if (found) return found;
    }
    const pageAttr = current.dataset?.pageNumber ?? current.getAttribute?.('data-page-number');
    if (pageAttr != null && Number(pageAttr) > 0) return current;
    current = current.parentElement || current.parentNode || null;
  }
  return null;
}

function textLayerChildren(textLayer) {
  if (!textLayer || !textLayer.childNodes) return [];
  const items = [];
  for (const child of Array.from(textLayer.childNodes)) {
    const cls = String(child.className || '');
    if (cls.includes('mf-pdf-hl-layer')) continue;
    if (child.nodeType === 1 || child.nodeType === 3 || child.tagName || typeof child.textContent === 'string') {
      items.push(child);
    }
  }
  return items;
}

function resolveChildPosition(items, container, offset) {
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item === container) {
      return { index: i, offset: Math.max(0, Number(offset) || 0) };
    }
    if (nodeContains(item, container)) {
      let charOffset = Math.max(0, Number(offset) || 0);
      if (item.childNodes) {
        for (const sub of Array.from(item.childNodes)) {
          if (sub === container || nodeContains(sub, container)) break;
          charOffset += String(sub.textContent || '').length;
        }
      }
      return { index: i, offset: charOffset };
    }
  }
  return null;
}

function computeSelectionTupleFromRange(pageEl, range) {
  const textLayer = pageEl?.querySelector?.('.textLayer');
  if (!textLayer || !range) return null;
  const items = textLayerChildren(textLayer);
  if (!items.length) return null;
  const start = resolveChildPosition(items, range.startContainer, range.startOffset);
  const end = resolveChildPosition(items, range.endContainer, range.endOffset);
  if (!start || !end) return null;
  return formatSelectionTuple({
    beginIndex: start.index,
    beginOffset: start.offset,
    endIndex: end.index,
    endOffset: end.offset,
  });
}

function capturePdfSelection(view, win = globalThis.window) {
  const sel = win?.getSelection?.();
  if (!sel || !sel.rangeCount || sel.isCollapsed) return null;
  const text = String(sel.toString() || '').trim();
  if (!text) return null;

  let range = null;
  try {
    range = sel.getRangeAt(0);
  } catch {
    return null;
  }
  if (!range) return null;

  const contentEl = view?.contentEl;
  const ancestor = range.commonAncestorContainer || range.startContainer;
  if (contentEl && !nodeContains(contentEl, ancestor)) return null;

  const pageEl = findClosestPageEl(range.startContainer);
  if (!pageEl) return null;
  const page = Number(pageEl.dataset?.pageNumber || pageEl.getAttribute?.('data-page-number'));
  if (!Number.isInteger(page) || page <= 0) return null;

  const pageBox = typeof pageEl.getBoundingClientRect === 'function' ? pageEl.getBoundingClientRect() : null;
  const clientRects = typeof range.getClientRects === 'function' ? Array.from(range.getClientRects() || []) : [];
  const rects = [];
  for (const rect of clientRects) {
    const normalized = normalizeRect(rect, pageBox);
    if (normalized) rects.push(normalized);
  }

  const selection = computeSelectionTupleFromRange(pageEl, range);
  return { text, page, selection, rects };
}

function firstTextNodeAndOffset(item, offset) {
  const safeOffset = Math.max(0, Number(offset) || 0);
  if (item.nodeType === 3 || !item.childNodes || !item.childNodes.length) {
    const len = String(item.textContent || '').length;
    return { node: item, offset: Math.min(safeOffset, len) };
  }
  let remaining = safeOffset;
  let lastText = null;
  for (const child of Array.from(item.childNodes)) {
    const target = child.nodeType === 3 ? child : (child.firstChild && child.firstChild.nodeType === 3 ? child.firstChild : child);
    const len = String(target.textContent || '').length;
    lastText = { node: target, len };
    if (remaining <= len) return { node: target, offset: remaining };
    remaining -= len;
  }
  if (lastText) return { node: lastText.node, offset: lastText.len };
  return { node: item, offset: 0 };
}

function computeRectsFromSelectionTuple(pageEl, tuple, doc = pageEl?.ownerDocument) {
  try {
    const parsed = parseSelectionTuple(tuple);
    if (!parsed || !pageEl || !doc || typeof doc.createRange !== 'function') return [];
    const textLayer = pageEl.querySelector?.('.textLayer');
    if (!textLayer) return [];
    const items = textLayerChildren(textLayer);
    const startItem = items[parsed.beginIndex];
    const endItem = items[parsed.endIndex];
    if (!startItem || !endItem) return [];
    const start = firstTextNodeAndOffset(startItem, parsed.beginOffset);
    const end = firstTextNodeAndOffset(endItem, parsed.endOffset);
    const range = doc.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    const pageBox = pageEl.getBoundingClientRect?.();
    if (!pageBox) return [];
    const rects = [];
    for (const rect of Array.from(range.getClientRects?.() || [])) {
      const normalized = normalizeRect(rect, pageBox);
      if (normalized) rects.push(normalized);
    }
    return rects;
  } catch {
    return [];
  }
}

function buildHighlightSignature(highlights, color) {
  return JSON.stringify({
    color,
    items: (highlights || []).map(h => [
      h.path,
      h.title,
      serializeRects(h.rects),
      formatSelectionTuple(h.selection) || '',
    ]),
  });
}

function renderPageHighlights({ pageEl, highlights = [], color = '#ffd166', onOpenExtract = null } = {}) {
  if (!pageEl) return 0;
  const doc = pageEl.ownerDocument || globalThis.document;
  if (!doc || typeof doc.createElement !== 'function') return 0;

  const existing = pageEl.querySelector?.(':scope > .mf-pdf-hl-layer')
    || Array.from(pageEl.childNodes || []).find(child => String(child.className || '').includes('mf-pdf-hl-layer'))
    || null;

  if (!Array.isArray(highlights) || !highlights.length) {
    existing?.remove?.();
    return 0;
  }

  const sig = buildHighlightSignature(highlights, color);
  if (existing && existing.dataset?.mfSig === sig) {
    return existing.childNodes ? existing.childNodes.length : 0;
  }

  const layer = doc.createElement('div');
  layer.className = 'mf-pdf-hl-layer';
  if (!layer.dataset) layer.dataset = {};
  layer.dataset.mfSig = sig;
  layer.style?.setProperty?.('--mf-pdf-hl-color', color);

  let rendered = 0;
  for (const item of highlights) {
    const rects = Array.isArray(item.rects) && item.rects.length
      ? item.rects
      : (item.selection ? computeRectsFromSelectionTuple(pageEl, item.selection, doc) : []);
    for (const rect of rects) {
      const el = doc.createElement('div');
      el.className = 'mf-pdf-hl-rect';
      if (!el.dataset) el.dataset = {};
      el.dataset.extractPath = item.path;
      el.title = `摘录：${item.title}`;
      if (el.style) {
        el.style.left = `${round4(rect.x * 100)}%`;
        el.style.top = `${round4(rect.y * 100)}%`;
        el.style.width = `${round4(rect.w * 100)}%`;
        el.style.height = `${round4(rect.h * 100)}%`;
      }
      if (typeof onOpenExtract === 'function' && typeof el.addEventListener === 'function') {
        el.addEventListener('click', event => {
          event?.stopPropagation?.();
          onOpenExtract(item.path);
        });
      }
      layer.appendChild(el);
      rendered += 1;
    }
  }

  existing?.remove?.();
  if (rendered > 0) {
    pageEl.appendChild(layer);
  }
  return rendered;
}

module.exports = {
  parseSelectionTuple,
  formatSelectionTuple,
  serializeRects,
  parseRects,
  collectPdfHighlightsForFile,
  capturePdfSelection,
  computeRectsFromSelectionTuple,
  renderPageHighlights,
};

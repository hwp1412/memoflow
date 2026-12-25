'use strict';

// Step 3.1: PDF selection text cleanup.
// PDF copy tends to hard-wrap every visual line. This module joins lines that
// belong to the same paragraph, repairs English hyphenation, and appends an
// exact [[pdf#page=N]] backlink. It is pure and has no I/O.

const CJK_CHAR_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;
const STRUCTURAL_START_RE = /^(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s?|\|.*\|)/;
const LEADING_OPEN_RE = /[(\[{“‘「『（《【]$/;
const TRAILING_CLOSE_RE = /^[.,!?;:，。！？；：、）】》」』”’]/;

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

function cleanPdfSelectionText(text) {
  const raw = String(text == null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .replace(/\u00A0/g, ' ')
    .replace(/\u00AD/g, '')
    .trim();
  if (!raw) return '';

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
  joinParagraphLines,
  buildPdfPageBacklink,
  appendPdfPageBacklink,
};

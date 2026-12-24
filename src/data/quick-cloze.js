'use strict';

const FRONTMATTER_RE = /^---\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/;
const MARK_OPEN = '<mark class="ir-excerpt-text">';
const MARK_OPEN_RE = /<mark class="ir-excerpt-text">/g;
const MARK_CLOSE_RE = /<\/mark>/g;
const MARK_PAIR_RE = /<mark class="ir-excerpt-text">([\s\S]*?)<\/mark>/g;
const SR_COMMENT_RE = /<!--\s*SR[^>]*-->/gi;
const READPOINT_COMMENT_RE = /<!--\s*ir-readpoint\s*-->/gi;
const FENCE_RE = /^\s*(```+|~~~+)/;
const BLANK_LINE_RE = /\r?\n[ \t]*\r?\n/g;
const HR_FOOTER_RE = /\r?\n---[ \t]*\r?\n/;
const UNSAFE_CLOZE_RE = /==|;;|<!--|-->|\{\{c/;

function splitFrontmatter(content) {
  const source = String(content == null ? '' : content);
  const match = FRONTMATTER_RE.exec(source);
  if (!match) return { frontmatter: '', body: source, bodyStart: 0 };
  return {
    frontmatter: match[0],
    body: source.slice(match[0].length),
    bodyStart: match[0].length,
  };
}

function sanitizeContextSegment(text) {
  return String(text == null ? '' : text)
    .replace(MARK_PAIR_RE, '$1')
    .replace(SR_COMMENT_RE, '')
    .replace(READPOINT_COMMENT_RE, '');
}

function isInsideFencedCodeBlock(body, offset) {
  let openChar = null;
  let openLen = 0;
  let pos = 0;
  const lines = body.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const lineEnd = pos + rawLine.length;
    const cleanLine = rawLine.replace(/\r$/, '');
    const fence = FENCE_RE.exec(cleanLine);
    const containsOffset = offset >= pos && offset <= lineEnd;
    if (fence) {
      const marker = fence[1];
      if (!openChar) {
        if (containsOffset) return true;
        openChar = marker[0];
        openLen = marker.length;
      } else if (marker[0] === openChar && marker.length >= openLen) {
        if (containsOffset) return true;
        openChar = null;
        openLen = 0;
      }
    } else if (containsOffset) {
      return Boolean(openChar);
    }
    pos = lineEnd + 1;
    if (pos > offset && offset < pos) break;
  }
  return Boolean(openChar);
}

function stripBlockquotePrefixes(text, { stripLeadingLine = false } = {}) {
  let out = String(text || '');
  if (stripLeadingLine) {
    out = out.replace(/^>[ \t]?/, '');
  }
  return out.replace(/(\r?\n)>[ \t]?/g, '$1');
}

function stripSplitExcerptMark(before, after) {
  const openCount = (before.match(MARK_OPEN_RE) || []).length;
  const closeCountBefore = (before.match(MARK_CLOSE_RE) || []).length;
  if (openCount <= closeCountBefore) return { before, after };
  const lastOpen = before.lastIndexOf(MARK_OPEN);
  const firstClose = after.indexOf('</mark>');
  if (lastOpen < 0 || firstClose < 0) return { before, after };
  return {
    before: before.slice(0, lastOpen) + before.slice(lastOpen + MARK_OPEN.length),
    after: after.slice(0, firstClose) + after.slice(firstClose + '</mark>'.length),
  };
}

function trimLeftContext(before, budget) {
  if (before.length <= budget) return before;
  const slice = before.slice(before.length - budget);
  const sentenceBoundaryRe = /[。！？.!?\n]/g;
  let sentenceCut = -1;
  let match;
  while ((match = sentenceBoundaryRe.exec(slice))) {
    const nextIdx = match.index + 1;
    if (nextIdx <= Math.floor(slice.length * 0.6)) {
      sentenceCut = nextIdx;
    } else if (sentenceCut < 0 && nextIdx < slice.length) {
      sentenceCut = nextIdx;
    }
  }
  if (sentenceCut > 0 && sentenceCut < slice.length) {
    return slice.slice(sentenceCut).trimStart();
  }
  const spaceIdx = slice.search(/[ \t]/);
  if (spaceIdx > 0 && spaceIdx <= Math.floor(slice.length * 0.5)) {
    return `…${slice.slice(spaceIdx + 1).trimStart()}`;
  }
  return `…${slice.trimStart()}`;
}

function trimRightContext(after, budget) {
  if (after.length <= budget) return after;
  const slice = after.slice(0, budget);
  const sentenceBoundaryRe = /[。！？.!?\n]/g;
  let sentenceCut = -1;
  let match;
  while ((match = sentenceBoundaryRe.exec(slice))) {
    sentenceCut = match.index + 1;
  }
  if (sentenceCut > 0 && sentenceCut >= Math.floor(slice.length * 0.3)) {
    return slice.slice(0, sentenceCut).trimEnd();
  }
  const lastSpace = Math.max(slice.lastIndexOf(' '), slice.lastIndexOf('\t'));
  if (lastSpace > 0 && lastSpace >= Math.floor(slice.length * 0.5)) {
    return `${slice.slice(0, lastSpace).trimEnd()}…`;
  }
  return `${slice.trimEnd()}…`;
}

function buildQuickClozeFromDocument({ content, fromOffset, toOffset, maxContextChars = 480 } = {}) {
  if (typeof content !== 'string'
    || !Number.isInteger(fromOffset)
    || !Number.isInteger(toOffset)
    || fromOffset < 0
    || toOffset > content.length
    || toOffset <= fromOffset) {
    return { ok: false, code: 'EMPTY_SELECTION', message: '请先选中要挖空的词句。' };
  }

  const { body, bodyStart } = splitFrontmatter(content);
  if (fromOffset < bodyStart) {
    return {
      ok: false,
      code: 'SELECTION_IN_FRONTMATTER',
      message: '请只选中正文中的词句（不能包含 Frontmatter）。',
    };
  }

  const rawSlice = content.slice(fromOffset, toOffset);
  const leadMatch = /^[ \t]+/.exec(rawSlice);
  const trailMatch = /[ \t]+$/.exec(rawSlice);
  const selStart = fromOffset + (leadMatch ? leadMatch[0].length : 0);
  const selEnd = toOffset - (trailMatch ? trailMatch[0].length : 0);
  if (selEnd <= selStart) {
    return { ok: false, code: 'EMPTY_SELECTION', message: '请先选中要挖空的词句。' };
  }

  const trimmedSelection = content.slice(selStart, selEnd);
  if (!trimmedSelection.trim()) {
    return { ok: false, code: 'EMPTY_SELECTION', message: '请先选中要挖空的词句。' };
  }
  if (/[\r\n]/.test(trimmedSelection)) {
    return {
      ok: false,
      code: 'MULTILINE_SELECTION',
      message: '原地一键挖空仅支持单行选区；多行内容请使用「制卡」弹窗。',
    };
  }

  const selected = trimmedSelection
    .replace(MARK_OPEN_RE, '')
    .replace(MARK_CLOSE_RE, '')
    .trim();
  if (!selected) {
    return { ok: false, code: 'EMPTY_SELECTION', message: '请先选中要挖空的词句。' };
  }
  if (UNSAFE_CLOZE_RE.test(selected)) {
    return {
      ok: false,
      code: 'UNSAFE_CLOZE_TEXT',
      message: '选区包含 ==、;;、{{c 或 HTML 注释，请改用「制卡」弹窗手动编辑。',
    };
  }

  const bodySelStart = selStart - bodyStart;
  const bodySelEnd = selEnd - bodyStart;
  if (isInsideFencedCodeBlock(body, bodySelStart)) {
    return {
      ok: false,
      code: 'UNSAFE_CONTEXT',
      message: '暂不支持在代码块内一键挖空，请改用「制卡」弹窗。',
    };
  }

  let paraStart = 0;
  let paraEnd = body.length;
  BLANK_LINE_RE.lastIndex = 0;
  let blankMatch;
  while ((blankMatch = BLANK_LINE_RE.exec(body))) {
    const gapEnd = blankMatch.index + blankMatch[0].length;
    if (gapEnd <= bodySelStart) {
      paraStart = gapEnd;
    } else if (blankMatch.index >= bodySelEnd) {
      paraEnd = blankMatch.index;
      break;
    }
  }

  const tailAfterSelection = body.slice(bodySelEnd, paraEnd);
  const footerMatch = HR_FOOTER_RE.exec(tailAfterSelection);
  if (footerMatch) {
    paraEnd = bodySelEnd + footerMatch.index;
  }

  let rawBefore = body.slice(paraStart, bodySelStart);
  let rawAfter = body.slice(bodySelEnd, paraEnd);
  rawBefore = stripBlockquotePrefixes(rawBefore, { stripLeadingLine: true });
  rawAfter = stripBlockquotePrefixes(rawAfter, { stripLeadingLine: false });

  let before = sanitizeContextSegment(rawBefore);
  let after = sanitizeContextSegment(rawAfter);
  ({ before, after } = stripSplitExcerptMark(before, after));
  before = before.trimStart();
  after = after.trimEnd();

  if (before.length + selected.length + after.length > maxContextChars) {
    const budget = Math.max(40, maxContextChars - selected.length);
    let leftBudget = Math.floor(budget / 2);
    let rightBudget = budget - leftBudget;
    if (before.length < leftBudget) {
      rightBudget += leftBudget - before.length;
      leftBudget = before.length;
    } else if (after.length < rightBudget) {
      leftBudget += rightBudget - after.length;
      rightBudget = after.length;
    }
    before = trimLeftContext(before, leftBudget);
    after = trimRightContext(after, rightBudget);
  }

  const question = `${before}==1;;${selected}==${after}`.trim();
  return { ok: true, question, selected, cardCount: 1 };
}

function findUniqueSelectionOffsets(content, selectedText) {
  const { body, bodyStart } = splitFrontmatter(content);
  const needle = String(selectedText == null ? '' : selectedText).trim();
  if (!needle) {
    return { ok: false, code: 'EMPTY_SELECTION', message: '请先选中要挖空的词句。' };
  }
  if (/[\r\n]/.test(needle)) {
    return {
      ok: false,
      code: 'MULTILINE_SELECTION',
      message: '原地一键挖空仅支持单行选区；多行内容请使用「制卡」弹窗。',
    };
  }
  const firstIdx = body.indexOf(needle);
  if (firstIdx < 0) {
    return {
      ok: false,
      code: 'SELECTION_NOT_FOUND',
      message: '无法在当前正文定位所选文字；请切换到编辑视图后重试。',
    };
  }
  if (body.indexOf(needle, firstIdx + 1) >= 0) {
    return {
      ok: false,
      code: 'AMBIGUOUS_SELECTION',
      message: '所选词句在正文中出现多次；请在编辑视图中选中后再一键挖空。',
    };
  }
  return {
    ok: true,
    fromOffset: bodyStart + firstIdx,
    toOffset: bodyStart + firstIdx + needle.length,
  };
}

module.exports = {
  splitFrontmatter,
  sanitizeContextSegment,
  buildQuickClozeFromDocument,
  findUniqueSelectionOffsets,
};

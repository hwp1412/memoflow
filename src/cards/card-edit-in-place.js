'use strict';

// Pure helpers for Stage B card review enhancements:
//   - Context breadcrumb resolution (Source › Extract › Card)
//   - Edit-in-place extraction & non-destructive patch back to Markdown note
//
// Invariants:
//   - Never mutates frontmatter or sibling card blocks.
//   - Preserves `<!--mf-cid:...-->` anchors and `<!--SR:...-->` comments verbatim.
//   - Fails closed if the edited block no longer parses as valid card(s).

const hierarchy = require('../data/hierarchy.js');
const cardCore = require('../data/card.js');
const fsrsParser = require('../fsrs/card-parser.js');

const MF_CID_RE = /<!--\s*mf-cid:[^>]*-->/gi;
const SR_COMMENT_RE = /<!--\s*SR:[\s\S]*?-->/gi;
const LEGACY_ANSWER_CALLOUT_RE = /^[ \t]*>[ \t]*\[!answer\][+-]?[^\n]*$/im;

function normalizeText(value) {
  return String(value == null ? '' : value).replace(/\r\n/g, '\n');
}

function cleanDisplayTitle(raw) {
  const clean = String(raw == null ? '' : raw).trim();
  if (!clean) return '';
  return clean
    .replace(/^\[\[/, '')
    .replace(/\]\]$/, '')
    .split('|')[0]
    .split('#')[0]
    .trim();
}

function extractNoteTitle(file, fallbackLink = '') {
  if (file?.basename) return String(file.basename);
  if (file?.path) {
    const base = String(file.path).split('/').pop() || '';
    return base.replace(/\.md$/i, '');
  }
  return cleanDisplayTitle(fallbackLink);
}

/**
 * Walk upward from a card/extract note to build root -> direct parent breadcrumb.
 * Guards against cycles and missing nodes.
 */
function buildContextBreadcrumb({
  file = null,
  fm = null,
  resolveById = null,
  resolveByLink = null,
  maxDepth = 12,
} = {}) {
  const chain = [];
  const visitedPaths = new Set();
  const visitedTitles = new Set();

  const currentPath = file?.path ? String(file.path) : '';
  const currentTitle = extractNoteTitle(file);
  if (currentPath) visitedPaths.add(currentPath);
  if (currentTitle) visitedTitles.add(currentTitle.toLowerCase());

  let curFile = file;
  let curFm = fm;
  let depth = 0;

  while (curFm && depth < maxDepth) {
    depth += 1;
    let next = null;
    let linkName = '';

    const parentId = typeof curFm.mf_parent_id === 'string' && curFm.mf_parent_id.trim()
      ? curFm.mf_parent_id.trim().toLowerCase()
      : null;
    if (parentId && typeof resolveById === 'function') {
      const resolved = resolveById(parentId, curFile);
      if (resolved && (resolved.file || resolved.fm)) {
        next = resolved;
        linkName = extractNoteTitle(resolved.file);
      }
    }

    if (!next) {
      const parentLink = hierarchy.linkTargetName(curFm.parent);
      if (parentLink) {
        linkName = parentLink;
        if (typeof resolveByLink === 'function') {
          const resolved = resolveByLink(parentLink, curFile);
          if (resolved && (resolved.file || resolved.fm)) next = resolved;
        }
      }
    }

    if (!next && !linkName) {
      const sourceLink = hierarchy.linkTargetName(curFm.source);
      if (sourceLink) {
        linkName = sourceLink;
        if (typeof resolveByLink === 'function') {
          const resolved = resolveByLink(sourceLink, curFile);
          if (resolved && (resolved.file || resolved.fm)) next = resolved;
        }
      }
    }

    if (!next && !linkName) break;

    const nextPath = next?.file?.path ? String(next.file.path) : '';
    const nextTitle = extractNoteTitle(next?.file, linkName);
    const titleKey = nextTitle.toLowerCase();

    if ((nextPath && visitedPaths.has(nextPath)) || (!nextPath && titleKey && visitedTitles.has(titleKey))) {
      break;
    }
    if (nextPath && visitedPaths.has(nextPath)) break;
    if (nextPath) visitedPaths.add(nextPath);
    if (titleKey) visitedTitles.add(titleKey);

    chain.push({
      title: nextTitle || linkName,
      path: nextPath || null,
      file: next?.file || null,
      linkText: nextPath || nextTitle || linkName,
    });

    if (!next) break;
    curFile = next.file || null;
    curFm = next.fm || null;
  }

  // If the top reached node still references a distinct root source not yet included, prepend it.
  if (curFm) {
    let rootNode = null;
    let rootLink = '';
    const rootId = typeof curFm.mf_root_id === 'string' && curFm.mf_root_id.trim()
      ? curFm.mf_root_id.trim().toLowerCase()
      : null;
    if (rootId && typeof resolveById === 'function') {
      const resolved = resolveById(rootId, curFile);
      if (resolved && (resolved.file || resolved.fm)) {
        rootNode = resolved;
        rootLink = extractNoteTitle(resolved.file);
      }
    }
    if (!rootNode) {
      const sourceLink = hierarchy.linkTargetName(curFm.source);
      if (sourceLink) {
        rootLink = sourceLink;
        if (typeof resolveByLink === 'function') {
          const resolved = resolveByLink(sourceLink, curFile);
          if (resolved && (resolved.file || resolved.fm)) rootNode = resolved;
        }
      }
    }
    if (rootNode || rootLink) {
      const rootPath = rootNode?.file?.path ? String(rootNode.file.path) : '';
      const rootTitle = extractNoteTitle(rootNode?.file, rootLink);
      const rootKey = rootTitle.toLowerCase();
      const alreadySeen = (rootPath && visitedPaths.has(rootPath)) || (rootKey && visitedTitles.has(rootKey));
      if (!alreadySeen && rootTitle) {
        chain.push({
          title: rootTitle,
          path: rootPath || null,
          file: rootNode?.file || null,
          linkText: rootPath || rootTitle,
        });
      }
    }
  }

  return chain.reverse();
}

function findMatchingSubCard(parsedCards, card) {
  if (!Array.isArray(parsedCards) || !parsedCards.length) return null;
  const targetSubId = String(card?.subCardId || '').trim();
  const targetKey = String(card?.key || '').trim();
  if (targetSubId) {
    const bySubId = parsedCards.find(c => String(c.subCardId || '').trim() === targetSubId);
    if (bySubId) return bySubId;
  }
  if (targetKey) {
    const byKey = parsedCards.find(c => String(c.key || '').trim() === targetKey);
    if (byKey) return byKey;
  }
  if (Number.isInteger(card?.lineStart) && Number.isInteger(card?.lineEnd)) {
    const byLines = parsedCards.find(c => c.lineStart === card.lineStart && c.lineEnd === card.lineEnd);
    if (byLines) return byLines;
  }
  return null;
}

function collectPreservedComments(rawBlock) {
  const comments = [];
  const src = String(rawBlock || '');
  const cidMatches = src.match(MF_CID_RE) || [];
  const srMatches = src.match(SR_COMMENT_RE) || [];
  for (const m of cidMatches) comments.push(m.trim());
  for (const m of srMatches) comments.push(m.trim());
  return comments;
}

function stripMetadataComments(rawBlock) {
  return String(rawBlock || '')
    .replace(MF_CID_RE, '')
    .replace(SR_COMMENT_RE, '')
    .replace(/[ \t]+$/gm, '')
    .trim();
}

/**
 * Extract editable text for the currently reviewed sub-card.
 */
function extractEditableCard(content, card, separatorOptions = {}) {
  const normalized = normalizeText(content);
  const parsed = fsrsParser.parseCardNoteWithDiagnostics(normalized, separatorOptions);
  const subCard = findMatchingSubCard(parsed.cards, card);
  if (!subCard) {
    return {
      editable: false,
      code: 'E_SUBCARD_NOT_FOUND',
      reason: '未能定位到当前子卡片，请打开原笔记编辑。',
    };
  }
  if (subCard.syntax === 'legacy-ir-occlusion') {
    return {
      editable: false,
      code: 'E_OCCLUSION_UNSUPPORTED',
      reason: '图片遮挡卡片暂不支持原地改题，请打开原笔记编辑。',
    };
  }

  const lines = normalized.split('\n');
  const startIdx = Math.max(0, (subCard.lineStart || 1) - 1);
  const endIdx = Math.min(lines.length - 1, (subCard.lineEnd || 1) - 1);

  if (subCard.format === 'cloze' || subCard.syntax === 'legacy-ir-cloze') {
    const rawBlock = lines.slice(startIdx, endIdx + 1).join('\n');
    return {
      editable: true,
      mode: 'cloze',
      clozeText: stripMetadataComments(rawBlock),
      syntax: subCard.syntax || 'cloze',
      lineStart: subCard.lineStart,
      lineEnd: subCard.lineEnd,
      subCardId: subCard.subCardId,
    };
  }

  const isReversedBwd = subCard.format === 'reverse' && String(subCard.key || '').endsWith('bwd');
  return {
    editable: true,
    mode: 'qa',
    front: String(subCard.front || '').trim(),
    back: String(subCard.back || '').trim(),
    isReversedBwd,
    syntax: subCard.syntax || 'multiline',
    lineStart: subCard.lineStart,
    lineEnd: subCard.lineEnd,
    subCardId: subCard.subCardId,
  };
}

/**
 * Patch a single sub-card block in place inside the Markdown note.
 * Preserves frontmatter, sibling cards, `<!--mf-cid:...-->`, `<!--SR:...-->`,
 * and original line ending style (LF vs CRLF). Fails closed on invalid edits.
 */
function applyCardEditInPlace(content, card, edits = {}, separatorOptions = {}) {
  const rawInput = String(content == null ? '' : content);
  const usesCrlf = /\r\n/.test(rawInput);
  const normalized = rawInput.replace(/\r\n/g, '\n');

  const parsed = fsrsParser.parseCardNoteWithDiagnostics(normalized, separatorOptions);
  const subCard = findMatchingSubCard(parsed.cards, card);
  if (!subCard) {
    return { ok: false, code: 'E_SUBCARD_NOT_FOUND', message: '未能定位到当前子卡片，未写入任何修改。' };
  }
  if (subCard.syntax === 'legacy-ir-occlusion') {
    return { ok: false, code: 'E_OCCLUSION_UNSUPPORTED', message: '图片遮挡卡片暂不支持原地改题，请打开原笔记编辑。' };
  }

  const lines = normalized.split('\n');
  const startIdx = Math.max(0, (subCard.lineStart || 1) - 1);
  const endIdx = Math.min(lines.length - 1, (subCard.lineEnd || 1) - 1);
  const originalBlock = lines.slice(startIdx, endIdx + 1).join('\n');
  const preservedComments = collectPreservedComments(originalBlock);
  const commentSuffix = preservedComments.length ? ` ${preservedComments.join(' ')}` : '';
  const commentTrailingLine = preservedComments.length ? `\n${preservedComments.join(' ')}` : '';

  const slSep = String(separatorOptions.singleLineCardSeparator || '::').trim() || '::';
  const slRevSep = String(separatorOptions.singleLineReversedCardSeparator || ':::').trim() || ':::';
  const mlSep = String(separatorOptions.multilineCardSeparator || '?').trim() || '?';
  const mlRevSep = String(separatorOptions.multilineReversedCardSeparator || '??').trim() || '??';

  let replacement = '';
  const syntax = subCard.syntax || 'multiline';

  if (subCard.format === 'cloze' || syntax === 'legacy-ir-cloze') {
    const clozeText = normalizeText(edits.clozeText).trim();
    if (!clozeText || !cardCore.hasClozeMarker(clozeText)) {
      return {
        ok: false,
        code: 'E_CLOZE_INVALID',
        message: '挖空内容不能为空，且需至少包含一处 {{c1::答案}} 或 ==关键词== 标记。',
      };
    }
    replacement = `${clozeText}${commentTrailingLine}`;
  } else {
    const front = normalizeText(edits.front).trim();
    const back = normalizeText(edits.back).trim();
    if (!front || !back) {
      return {
        ok: false,
        code: 'E_QA_EMPTY',
        message: '题面和答案均不能为空。',
      };
    }
    const isReversedBwd = subCard.format === 'reverse' && String(subCard.key || '').endsWith('bwd');
    const lhs = isReversedBwd ? back : front;
    const rhs = isReversedBwd ? front : back;

    if (syntax === 'single-line' || syntax === 'single-line-reverse') {
      const isRev = syntax === 'single-line-reverse';
      if (!lhs.includes('\n') && !rhs.includes('\n')) {
        replacement = `${lhs} ${isRev ? slRevSep : slSep} ${rhs}${commentSuffix}`;
      } else {
        replacement = `${lhs}\n${isRev ? mlRevSep : mlSep}\n${rhs}${commentTrailingLine}`;
      }
    } else if (syntax === 'legacy-ir-basic') {
      const headerMatch = LEGACY_ANSWER_CALLOUT_RE.exec(originalBlock);
      const calloutHeader = headerMatch ? headerMatch[0].trim() : '> [!answer]- Answer';
      const quotedBack = back.split('\n').map(line => (line ? `> ${line}` : '>')).join('\n');
      replacement = `${front}\n\n${calloutHeader}\n${quotedBack}${commentTrailingLine}`;
    } else {
      const isRev = syntax === 'multiline-reverse';
      replacement = `${lhs}\n${isRev ? mlRevSep : mlSep}\n${rhs}${commentTrailingLine}`;
    }
  }

  const nextLines = [
    ...lines.slice(0, startIdx),
    ...replacement.split('\n'),
    ...lines.slice(endIdx + 1),
  ];
  const nextNormalized = nextLines.join('\n');

  // Fail-closed re-parse verification: never write back broken syntax.
  const verified = fsrsParser.parseCardNoteWithDiagnostics(nextNormalized, separatorOptions);
  if (!verified.cards.length) {
    return {
      ok: false,
      code: 'E_PARSE_VERIFY_FAILED',
      message: '修改后的卡片格式无法解析，已放弃写入以保护原笔记。',
    };
  }

  const finalContent = usesCrlf ? nextNormalized.replace(/\n/g, '\r\n') : nextNormalized;
  return {
    ok: true,
    content: finalContent,
    matchedSubCardId: subCard.subCardId,
  };
}

module.exports = {
  buildContextBreadcrumb,
  extractEditableCard,
  applyCardEditInPlace,
};

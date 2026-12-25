'use strict';

// MemoFlow Card Note Parser (ARCH-01)
//
// Supported syntaxes:
//   1. Single-line basic Q&A:       `front :: back`
//   2. Single-line reversed Q&A:    `front ::: back`
//   3. Multiline basic Q&A:         `front\n?\nback`
//   4. Multiline reversed Q&A:      `front\n??\nback`
//   5. Multiple Q&A cards per note (single-line, multiline, or mixed)
//   6. Cloze deletions:             `==text==`, `==1;;text;;hint==`, `{{c1::text::hint}}`
//   7. Legacy IR cards:             `> [!answer]- Answer`, `<!--ir-card-body-->`, occlusion, legacy cloze
//   8. External Spaced Repetition:  inline/multiline `<!--SR:!YYYY-MM-DD,I,E-->`, `#flashcards/...` tags
//
// Stable sub-card IDs:
//   Lightweight HTML comment anchor `<!--mf-cid:<8+hex>-->` (or explicit map
//   `<!--mf-cid:fwd=<id>,bwd=<id>-->` / `<!--mf-cid:c1=<id>,c2=<id>-->`).
//   Reordering card blocks with their anchors preserves every sub-card's `subCardId`
//   so `cardUid = `${noteMfId}::${subCardId}`` never swaps review states.
//
// Safety invariant:
//   Unrecognized prose is NEVER silently turned into a front-only card. Instead,
//   `parseCardNoteWithDiagnostics()` returns `cards: []` and structured `diagnostics`.
//   `parseCardNote()` returns `parseCardNoteWithDiagnostics().cards` for compatibility.

const { isValidUuid, generateSubCardId } = require('../data/identity-index.js');

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?\r?\n)?---(?:\r?\n|$)/;
const SR_COMMENT_RE = /<!--\s*SR:[\s\S]*?-->/gi;
const SR_ENTRY_RE = /!(\d{4}-\d{2}-\d{2}),(\d+),(\d+)/g;
const MF_CID_RE = /<!--\s*mf-cid:([a-z0-9][a-z0-9_=-]{7,63}(?:,[a-z0-9_=-]+)*)\s*-->/gi;
const MF_CID_SINGLE_RE = /<!--\s*mf-cid:([a-z0-9][a-z0-9_=-]{7,63}(?:,[a-z0-9_=-]+)*)\s*-->/i;
const ANKI_CLOZE_RE = /\{\{c(\d+)::([\s\S]*?)(?:::(.*?))?\}\}/g;
const SR_NUMBERED_CLOZE_RE = /==(\d+);;([^=\n]+?)(?:;;([^=\n]+?))?==/g;
const PLAIN_CLOZE_RE = /==((?:[^=\n]|=(?!=))+)==/g;
const LEGACY_ANSWER_CALLOUT_RE = /^[ \t]*>[ \t]*\[!answer\][+-]?[^\n]*$/im;
const LEGACY_SPACER_RE = /<div\s+style=["']height:\s*90vh;?["']\s*><\/div>/gi;
const LEGACY_BODY_MARKER_RE = /<!--\s*ir-card-body\s*-->/gi;
const FENCE_RE = /^[ \t]*(```|~~~)/;
const TAG_ONLY_LINE_RE = /^[ \t]*(?:#[^\s#]+(?:[ \t]+#[^\s#]+)*)[ \t]*$/;
const HR_LINE_RE = /^[ \t]*(?:---+|\*\*\*+|___+)[ \t]*$/;
const HEADING_LINE_RE = /^[ \t]*#{1,6}[ \t]+\S/;
const COMMENT_ONLY_LINE_RE = /^[ \t]*(?:<!--[\s\S]*?-->[ \t]*)+$/;
const MALFORMED_ANKI_CLOZE_RE = /\{\{c\d+::[^}]*$/m;
const EMPTY_CLOZE_RE = /====|\{\{c\d+::\s*\}\}/;

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseMinimalFrontmatter(content) {
  const normalized = String(content == null ? '' : content).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = FRONTMATTER_RE.exec(normalized);
  if (!match) {
    return { frontmatter: {}, bodyStartLine: 1, bodyOffset: 0, bodyRaw: normalized };
  }
  const block = match[1] || '';
  const frontmatter = {};
  for (const line of block.split('\n')) {
    if (!line || /^\s/.test(line) || line.trim().startsWith('#')) continue;
    const kv = line.match(/^(['"]?)([A-Za-z0-9_-]+)\1\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[2];
    let val = kv[3].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (val === 'true') frontmatter[key] = true;
    else if (val === 'false') frontmatter[key] = false;
    else if (val === 'null' || val === '') frontmatter[key] = null;
    else frontmatter[key] = val;
  }
  const fmLineCount = match[0].split('\n').length - 1;
  return {
    frontmatter,
    bodyStartLine: fmLineCount + 1,
    bodyOffset: match[0].length,
    bodyRaw: normalized.slice(match[0].length),
  };
}

function extractNoteMfId(content, explicitFrontmatter = null) {
  if (explicitFrontmatter && isValidUuid(explicitFrontmatter.mf_id)) {
    return explicitFrontmatter.mf_id.trim().toLowerCase();
  }
  const { frontmatter } = parseMinimalFrontmatter(content);
  return isValidUuid(frontmatter.mf_id) ? frontmatter.mf_id.trim().toLowerCase() : null;
}

function formatCardAnchor(anchorId) {
  return `<!--mf-cid:${String(anchorId || '').trim().toLowerCase()}-->`;
}

function parseAnchorSpec(rawSpec) {
  const spec = String(rawSpec || '').trim().toLowerCase();
  if (!spec) return null;
  if (spec.includes('=')) {
    const map = {};
    for (const pair of spec.split(',')) {
      const idx = pair.indexOf('=');
      if (idx <= 0) continue;
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      if (k && v) map[k] = v;
    }
    const keys = Object.keys(map);
    if (!keys.length) return null;
    return { kind: 'map', raw: spec, map, baseId: map.fwd || map.c1 || map[keys[0]] };
  }
  return { kind: 'single', raw: spec, baseId: spec, map: null };
}

function extractCardAnchor(text) {
  const source = String(text || '');
  MF_CID_RE.lastIndex = 0;
  const specs = [];
  let match;
  while ((match = MF_CID_RE.exec(source))) {
    const parsed = parseAnchorSpec(match[1]);
    if (parsed) specs.push(parsed);
  }
  if (!specs.length) return null;
  if (specs.length === 1) return specs[0];
  // Multiple single <!--mf-cid:...--> anchors on one block (e.g., Schedule cloze):
  // map them sequentially to c1, c2, ... so each cloze sub-card consumes its exact subCardId.
  const allSingle = specs.every(s => s.kind === 'single');
  if (allSingle) {
    const map = {};
    specs.forEach((s, idx) => {
      map[`c${idx + 1}`] = s.baseId;
    });
    return {
      kind: 'map',
      raw: specs.map(s => s.raw).join(' '),
      map,
      baseId: specs[0].baseId,
    };
  }
  return specs[0];
}

function stripCardAnchors(text) {
  return String(text || '').replace(MF_CID_RE, '');
}

function extractInlineSrEntries(text) {
  const entries = [];
  const source = String(text || '');
  SR_COMMENT_RE.lastIndex = 0;
  let blockMatch;
  while ((blockMatch = SR_COMMENT_RE.exec(source))) {
    SR_ENTRY_RE.lastIndex = 0;
    let entryMatch;
    while ((entryMatch = SR_ENTRY_RE.exec(blockMatch[0]))) {
      const due = entryMatch[1];
      const interval = Number(entryMatch[2]);
      const ease = Number(entryMatch[3]);
      if (!Number.isFinite(interval) || interval < 0 || !Number.isFinite(ease) || ease <= 0) continue;
      entries.push({ due, interval: Math.max(1, Math.round(interval)), ease: Math.round(ease) });
    }
  }
  return entries;
}

function stripFrontmatterAndComments(content) {
  let text = String(content == null ? '' : content).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  text = text.replace(FRONTMATTER_RE, '');
  text = text.replace(SR_COMMENT_RE, '');
  text = text.replace(MF_CID_RE, '');
  return text.trim();
}

function normalizeClozeSyntax(text) {
  return String(text || '').replace(
    ANKI_CLOZE_RE,
    (_m, seq, answer, hint) => `==${seq};;${String(answer).trim()}${hint ? `;;${String(hint).trim()}` : ''}==`,
  );
}

function cleanCardText(text) {
  return String(text || '')
    .replace(SR_COMMENT_RE, '')
    .replace(MF_CID_RE, '')
    .trim();
}

function snippetOf(text) {
  const compact = String(text || '').replace(/\s+/g, ' ').trim();
  return compact.length > 80 ? `${compact.slice(0, 77)}...` : compact;
}

// Masks inline code spans, Anki cloze tags, wikilinks, and HTML comments with
// same-length spaces so single-line `::` / `:::` scanning never splits inside them.
function maskProtectedSpans(line) {
  return String(line || '')
    .replace(/<!--[\s\S]*?-->/g, m => ' '.repeat(m.length))
    .replace(/`[^`]*`/g, m => ' '.repeat(m.length))
    .replace(/\{\{c\d+::[\s\S]*?\}\}/g, m => ' '.repeat(m.length))
    .replace(/\[\[[^\]]+\]\]/g, m => ' '.repeat(m.length));
}

function findSingleLineSeparator(line, { singleLineCardSeparator = '::', singleLineReversedCardSeparator = ':::' } = {}) {
  const masked = maskProtectedSpans(line);
  const revSep = String(singleLineReversedCardSeparator || ':::').trim();
  const basicSep = String(singleLineCardSeparator || '::').trim();

  // Check the longer separator first so `:::` is never split as `::` + `:`.
  const candidates = [];
  if (revSep) candidates.push({ sep: revSep, format: 'reverse' });
  if (basicSep) candidates.push({ sep: basicSep, format: 'basic' });
  candidates.sort((a, b) => b.sep.length - a.sep.length);

  for (const { sep, format } of candidates) {
    const idx = masked.indexOf(sep);
    if (idx === -1) continue;
    // Avoid matching `::` as a substring of `:::` when basicSep is checked after revSep.
    if (format === 'basic' && revSep && masked.slice(idx, idx + revSep.length) === revSep) {
      continue;
    }
    return { index: idx, length: sep.length, format, sep };
  }
  return null;
}

function resolveAnchorSubId(anchor, slot, fallbackKey) {
  if (!anchor) return fallbackKey;
  if (anchor.kind === 'map') {
    if (anchor.map[slot]) return anchor.map[slot];
    return `${anchor.baseId}-${slot}`;
  }
  if (slot === 'basic') return anchor.baseId;
  return `${anchor.baseId}-${slot}`;
}

function parseClozeFromText(rawText, {
  anchor = null,
  lineStart = 1,
  lineEnd = 1,
  blockIndex = 0,
  srEntries = [],
  clozeBlockCount = 0,
  syntax = 'cloze',
} = {}) {
  const cleaned = cleanCardText(rawText);
  if (!cleaned) return null;
  const normalized = normalizeClozeSyntax(cleaned);

  const seqSet = new Set();
  SR_NUMBERED_CLOZE_RE.lastIndex = 0;
  let match;
  while ((match = SR_NUMBERED_CLOZE_RE.exec(normalized))) {
    seqSet.add(Number(match[1]));
  }

  if (seqSet.size > 0) {
    const seqs = Array.from(seqSet).sort((a, b) => a - b);
    return seqs.map((targetSeq, idx) => {
      const front = normalized.replace(SR_NUMBERED_CLOZE_RE, (_m, seq, answer, hint) => {
        if (Number(seq) === targetSeq) {
          return hint ? `[${String(hint).trim()}]` : '[...]';
        }
        return String(answer).trim();
      });
      const back = normalized.replace(SR_NUMBERED_CLOZE_RE, (_m, seq, answer) => {
        const clean = String(answer).trim();
        return Number(seq) === targetSeq ? `**${clean}**` : clean;
      });
      const key = clozeBlockCount === 0 ? `cloze-${targetSeq}` : `cloze-b${clozeBlockCount}-${targetSeq}`;
      const subCardId = resolveAnchorSubId(anchor, `c${targetSeq}`, key);
      return {
        key,
        subCardId,
        anchorId: anchor ? anchor.baseId : null,
        hasStableAnchor: Boolean(anchor),
        format: 'cloze',
        syntax,
        front: front.trim(),
        back: back.trim(),
        lineStart,
        lineEnd,
        blockIndex,
        srEntries: srEntries[idx] ? [srEntries[idx]] : [],
      };
    });
  }

  PLAIN_CLOZE_RE.lastIndex = 0;
  if (PLAIN_CLOZE_RE.test(normalized)) {
    PLAIN_CLOZE_RE.lastIndex = 0;
    const front = normalized.replace(PLAIN_CLOZE_RE, '[...]');
    const back = normalized.replace(PLAIN_CLOZE_RE, (_m, answer) => `**${String(answer).trim()}**`);
    const key = clozeBlockCount === 0 ? 'cloze-1' : `cloze-b${clozeBlockCount}-1`;
    const subCardId = resolveAnchorSubId(anchor, 'c1', key);
    return [{
      key,
      subCardId,
      anchorId: anchor ? anchor.baseId : null,
      hasStableAnchor: Boolean(anchor),
      format: 'cloze',
      syntax,
      front: front.trim(),
      back: back.trim(),
      lineStart,
      lineEnd,
      blockIndex,
      srEntries: srEntries[0] ? [srEntries[0]] : [],
    }];
  }

  return null;
}

function parseLegacyIrCard(bodyRaw, fm, bodyStartLine, diagnostics) {
  const isLegacyCallout = LEGACY_ANSWER_CALLOUT_RE.test(bodyRaw);
  const isLegacyMarker = LEGACY_BODY_MARKER_RE.test(bodyRaw) || LEGACY_SPACER_RE.test(bodyRaw);
  const isLegacyOcclusion = fm.card_format === 'occlusion' && fm.ir_spaced_repetition !== true;
  const isLegacyIndexedCloze = fm.card_format === 'cloze' && fm.cloze_index != null && fm.ir_spaced_repetition !== true;

  if (!isLegacyCallout && !isLegacyOcclusion && !isLegacyIndexedCloze && !(isLegacyMarker && fm.ir_spaced_repetition !== true)) {
    return null;
  }

  const anchor = extractCardAnchor(bodyRaw);
  const srEntries = extractInlineSrEntries(bodyRaw);
  const stripped = bodyRaw
    .replace(LEGACY_SPACER_RE, '')
    .replace(LEGACY_BODY_MARKER_RE, '')
    .trim();
  const totalLines = bodyRaw.split('\n').length;
  const lineStart = bodyStartLine;
  const lineEnd = bodyStartLine + Math.max(0, totalLines - 1);

  if (isLegacyOcclusion) {
    const front = cleanCardText(stripped) || (fm.occlusion_image ? `图片遮挡：${fm.occlusion_image}` : '');
    const back = fm.occlusion_image ? `![[${fm.occlusion_image}]]` : '';
    if (!front || !back) {
      diagnostics.push({
        severity: 'error',
        code: !front ? 'MISSING_CARD_FRONT' : 'MISSING_CARD_BACK',
        message: '旧 IR 图片遮挡卡片缺少正面内容或 occlusion_image 字段。',
        line: lineStart,
      });
      return { cards: [], isLegacyIrCard: true };
    }
    diagnostics.push({
      severity: 'info',
      code: 'LEGACY_IR_CARD_DETECTED',
      message: '已以旧 IR 图片遮挡卡片兼容模式解析。',
      line: lineStart,
    });
    const key = 'basic-0';
    return {
      isLegacyIrCard: true,
      cards: [{
        key,
        subCardId: resolveAnchorSubId(anchor, 'basic', key),
        anchorId: anchor ? anchor.baseId : null,
        hasStableAnchor: Boolean(anchor),
        format: 'basic',
        syntax: 'legacy-ir-occlusion',
        front,
        back,
        lineStart,
        lineEnd,
        blockIndex: 0,
        srEntries,
      }],
    };
  }

  if (isLegacyIndexedCloze) {
    const selected = Math.max(1, Number(fm.cloze_index) || 1);
    let idx = 0;
    const focused = cleanCardText(stripped).replace(new RegExp(PLAIN_CLOZE_RE.source, 'g'), (match, inner) => {
      idx += 1;
      return idx === selected ? `==${inner}==` : inner;
    });
    const clozeCards = parseClozeFromText(focused, {
      anchor,
      lineStart,
      lineEnd,
      blockIndex: 0,
      srEntries,
      clozeBlockCount: 0,
      syntax: 'legacy-ir-cloze',
    });
    if (clozeCards && clozeCards.length) {
      diagnostics.push({
        severity: 'info',
        code: 'LEGACY_IR_CARD_DETECTED',
        message: '已以旧 IR Cloze 卡片兼容模式解析。',
        line: lineStart,
      });
      return { isLegacyIrCard: true, cards: clozeCards };
    }
    return null;
  }

  if (isLegacyCallout) {
    const match = LEGACY_ANSWER_CALLOUT_RE.exec(stripped);
    const front = cleanCardText(stripped.slice(0, match.index));
    const afterCallout = stripped.slice(match.index + match[0].length).replace(/^\n/, '');
    const back = cleanCardText(
      afterCallout
        .split('\n')
        .map(line => line.replace(/^[ \t]*>[ \t]?/, ''))
        .join('\n')
    );
    if (!front || !back) {
      diagnostics.push({
        severity: 'error',
        code: !front ? 'MISSING_CARD_FRONT' : 'MISSING_CARD_BACK',
        message: '旧 IR 卡片的 [!answer] 区块缺少问题或答案。',
        line: lineStart,
      });
      return { isLegacyIrCard: true, cards: [] };
    }
    diagnostics.push({
      severity: 'info',
      code: 'LEGACY_IR_CARD_DETECTED',
      message: '已以旧 IR [!answer] 卡片兼容模式解析。',
      line: lineStart,
    });
    const key = 'basic-0';
    return {
      isLegacyIrCard: true,
      cards: [{
        key,
        subCardId: resolveAnchorSubId(anchor, 'basic', key),
        anchorId: anchor ? anchor.baseId : null,
        hasStableAnchor: Boolean(anchor),
        format: 'basic',
        syntax: 'legacy-ir-basic',
        front,
        back,
        lineStart,
        lineEnd,
        blockIndex: 0,
        srEntries,
      }],
    };
  }

  return null;
}

function isStandaloneSeparator(line, sep) {
  const s = String(sep || '').trim();
  if (!s) return false;
  return line.trim() === s;
}

function isPureMetadataLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (TAG_ONLY_LINE_RE.test(trimmed)) return true;
  if (HR_LINE_RE.test(trimmed)) return true;
  if (HEADING_LINE_RE.test(trimmed)) return true;
  if (COMMENT_ONLY_LINE_RE.test(trimmed)) return true;
  return false;
}

function stripLeadingSectionHeadings(lines) {
  let idx = 0;
  while (idx < lines.length && HEADING_LINE_RE.test(lines[idx])) {
    idx += 1;
  }
  // Only strip leading headings when real front content follows them;
  // a heading-only front like `## What is FSRS?` is kept intact.
  const remaining = lines.slice(idx).filter(l => l.trim() !== '');
  return remaining.length > 0 ? lines.slice(idx) : lines;
}

function stripNonCardMetadataLines(lines) {
  let start = 0;
  let end = lines.length;
  while (start < end && (lines[start].trim() === '' || TAG_ONLY_LINE_RE.test(lines[start].trim()))) {
    start += 1;
  }
  while (end > start && (lines[end - 1].trim() === '' || TAG_ONLY_LINE_RE.test(lines[end - 1].trim()))) {
    end -= 1;
  }
  return { lines: lines.slice(start, end), startOffset: start };
}

function parseCardNoteWithDiagnostics(content, {
  singleLineCardSeparator = '::',
  singleLineReversedCardSeparator = ':::',
  multilineCardSeparator = '?',
  multilineReversedCardSeparator = '??',
  frontmatter: explicitFrontmatter = null,
} = {}) {
  const parsedFm = parseMinimalFrontmatter(content);
  const fm = explicitFrontmatter && typeof explicitFrontmatter === 'object'
    ? { ...parsedFm.frontmatter, ...explicitFrontmatter }
    : parsedFm.frontmatter;
  const noteMfId = isValidUuid(fm.mf_id) ? fm.mf_id.trim().toLowerCase() : null;
  const bodyRaw = parsedFm.bodyRaw;
  const bodyStartLine = parsedFm.bodyStartLine;
  const hasExternalSrComments = /<!--\s*SR:[\s\S]*?-->/i.test(bodyRaw);
  const diagnostics = [];

  // Check if body has any meaningful content after removing comments and tag-only lines.
  const bodyLines = bodyRaw.split('\n');
  const meaningfulCheck = bodyLines
    .filter(l => !TAG_ONLY_LINE_RE.test(l.trim()) && !HR_LINE_RE.test(l.trim()))
    .join('\n')
    .replace(SR_COMMENT_RE, '')
    .replace(MF_CID_RE, '')
    .trim();

  if (!meaningfulCheck) {
    diagnostics.push({
      severity: 'warning',
      code: 'EMPTY_CARD_BODY',
      message: '卡片正文为空，未解析到任何子卡片。',
      line: bodyStartLine,
      snippet: '',
    });
    return {
      cards: [],
      diagnostics,
      noteMfId,
      isLegacyIrCard: false,
      hasExternalSrComments,
      ok: false,
    };
  }

  // 1. Legacy IR cards (`> [!answer]- Answer`, occlusion, indexed cloze).
  const legacyResult = parseLegacyIrCard(bodyRaw, fm, bodyStartLine, diagnostics);
  if (legacyResult) {
    return {
      cards: legacyResult.cards,
      diagnostics,
      noteMfId,
      isLegacyIrCard: true,
      hasExternalSrComments,
      ok: legacyResult.cards.length > 0 && !diagnostics.some(d => d.severity === 'error'),
    };
  }

  // Pre-scan lines outside fenced code blocks to detect multiline vs multi-card structure.
  const lineMeta = [];
  let inFence = false;
  let fenceChar = null;
  let inMultilineSrComment = false;
  let multilineSepCount = 0;
  let singleLineCardCount = 0;

  for (let i = 0; i < bodyLines.length; i += 1) {
    const line = bodyLines[i];
    const lineNo = bodyStartLine + i;
    const fenceMatch = !inMultilineSrComment ? FENCE_RE.exec(line) : null;
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceChar = fenceMatch[1][0];
      } else if (fenceMatch[1][0] === fenceChar) {
        inFence = false;
        fenceChar = null;
      }
      lineMeta.push({ line, lineNo, inFence: true, kind: 'content' });
      continue;
    }

    if (inFence) {
      lineMeta.push({ line, lineNo, inFence: true, kind: 'content' });
      continue;
    }

    // Track multiline <!--SR:\n...\n--> comment blocks
    if (inMultilineSrComment) {
      if (line.includes('-->')) inMultilineSrComment = false;
      lineMeta.push({ line, lineNo, inFence: false, kind: 'sr-comment' });
      continue;
    }
    if (/^[ \t]*<!--\s*SR:/i.test(line) && !line.includes('-->')) {
      inMultilineSrComment = true;
      lineMeta.push({ line, lineNo, inFence: false, kind: 'sr-comment' });
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      lineMeta.push({ line, lineNo, inFence: false, kind: 'blank' });
    } else if (HR_LINE_RE.test(trimmed)) {
      lineMeta.push({ line, lineNo, inFence: false, kind: 'hr' });
    } else if (TAG_ONLY_LINE_RE.test(trimmed)) {
      lineMeta.push({ line, lineNo, inFence: false, kind: 'tag' });
    } else if (COMMENT_ONLY_LINE_RE.test(trimmed)) {
      const hasCid = MF_CID_SINGLE_RE.test(trimmed);
      const hasSr = /<!--\s*SR:/i.test(trimmed);
      lineMeta.push({ line, lineNo, inFence: false, kind: hasCid && !hasSr ? 'anchor' : (hasSr ? 'sr-comment' : 'comment') });
    } else if (isStandaloneSeparator(line, multilineReversedCardSeparator)) {
      multilineSepCount += 1;
      lineMeta.push({ line, lineNo, inFence: false, kind: 'ml-rev-sep' });
    } else if (isStandaloneSeparator(line, multilineCardSeparator)) {
      multilineSepCount += 1;
      lineMeta.push({ line, lineNo, inFence: false, kind: 'ml-basic-sep' });
    } else {
      const sl = findSingleLineSeparator(line, { singleLineCardSeparator, singleLineReversedCardSeparator });
      if (sl) singleLineCardCount += 1;
      lineMeta.push({ line, lineNo, inFence: false, kind: sl ? 'single-line' : 'content', singleLine: sl });
    }
  }

  const cards = [];
  let basicCount = 0;
  let reverseCount = 0;
  let clozeBlockCount = 0;
  let blockIndex = 0;
  const unrecognizedBlocks = [];

  function pushBasicCard({ front, back, syntax, anchor, lineStart, lineEnd, srEntries, bIdx }) {
    const key = `basic-${basicCount}`;
    basicCount += 1;
    cards.push({
      key,
      subCardId: resolveAnchorSubId(anchor, 'basic', key),
      anchorId: anchor ? anchor.baseId : null,
      hasStableAnchor: Boolean(anchor),
      format: 'basic',
      syntax,
      front,
      back,
      lineStart,
      lineEnd,
      blockIndex: bIdx,
      srEntries: srEntries || [],
    });
  }

  function pushReverseCards({ front, back, syntax, anchor, lineStart, lineEnd, srEntries, bIdx }) {
    const fwdKey = reverseCount === 0 ? 'rev-fwd' : `rev-${reverseCount}-fwd`;
    const bwdKey = reverseCount === 0 ? 'rev-bwd' : `rev-${reverseCount}-bwd`;
    reverseCount += 1;
    cards.push(
      {
        key: fwdKey,
        subCardId: resolveAnchorSubId(anchor, 'fwd', fwdKey),
        anchorId: anchor ? anchor.baseId : null,
        hasStableAnchor: Boolean(anchor),
        format: 'reverse',
        syntax,
        front,
        back,
        lineStart,
        lineEnd,
        blockIndex: bIdx,
        srEntries: srEntries && srEntries[0] ? [srEntries[0]] : [],
      },
      {
        key: bwdKey,
        subCardId: resolveAnchorSubId(anchor, 'bwd', bwdKey),
        anchorId: anchor ? anchor.baseId : null,
        hasStableAnchor: Boolean(anchor),
        format: 'reverse',
        syntax,
        front: back,
        back: front,
        lineStart,
        lineEnd,
        blockIndex: bIdx,
        srEntries: srEntries && srEntries[1] ? [srEntries[1]] : [],
      },
    );
  }

  // Fast path: single multiline Q&A card in the whole note (preserves multi-paragraph answers).
  if (multilineSepCount === 1 && singleLineCardCount === 0) {
    const sepIdx = lineMeta.findIndex(m => m.kind === 'ml-basic-sep' || m.kind === 'ml-rev-sep');
    const sepMeta = lineMeta[sepIdx];
    const beforeSlice = stripNonCardMetadataLines(bodyLines.slice(0, sepIdx));
    const afterSlice = stripNonCardMetadataLines(bodyLines.slice(sepIdx + 1));
    const fullText = bodyRaw;
    const anchor = extractCardAnchor(fullText);
    const srEntries = extractInlineSrEntries(fullText);
    const front = cleanCardText(stripLeadingSectionHeadings(beforeSlice.lines).join('\n'));
    const back = cleanCardText(afterSlice.lines.join('\n'));

    // Find content bounds for anchor insertion (excluding trailing comment-only lines).
    let contentStartIdx = 0;
    while (contentStartIdx < bodyLines.length && isPureMetadataLine(bodyLines[contentStartIdx])) contentStartIdx += 1;
    let contentEndIdx = bodyLines.length - 1;
    while (contentEndIdx > contentStartIdx && isPureMetadataLine(bodyLines[contentEndIdx])) contentEndIdx -= 1;
    const lineStart = bodyStartLine + contentStartIdx;
    const lineEnd = bodyStartLine + Math.max(contentStartIdx, contentEndIdx);

    if (!front) {
      diagnostics.push({
        severity: 'error',
        code: 'MISSING_CARD_FRONT',
        message: '多行卡片缺少正面（问题）内容。',
        line: sepMeta.lineNo,
        snippet: snippetOf(back),
      });
    } else if (!back) {
      diagnostics.push({
        severity: 'error',
        code: 'MISSING_CARD_BACK',
        message: '多行卡片缺少背面（答案）内容。',
        line: sepMeta.lineNo,
        snippet: snippetOf(front),
      });
    } else if (sepMeta.kind === 'ml-rev-sep') {
      pushReverseCards({ front, back, syntax: 'multiline-reverse', anchor, lineStart, lineEnd, srEntries, bIdx: 0 });
    } else {
      pushBasicCard({ front, back, syntax: 'multiline', anchor, lineStart, lineEnd, srEntries, bIdx: 0 });
    }
  } else {
    // General multi-card / single-line / cloze block segmentation.
    // Partition into contiguous non-blank, non-hr chunks.
    const chunks = [];
    let current = [];
    for (const meta of lineMeta) {
      if (meta.kind === 'blank' || meta.kind === 'hr') {
        if (current.length) {
          chunks.push(current);
          current = [];
        }
        continue;
      }
      current.push(meta);
    }
    if (current.length) chunks.push(current);

    let pendingAnchor = null;

    for (const chunk of chunks) {
      // A chunk consisting solely of an anchor comment attaches to the next chunk.
      if (chunk.every(m => m.kind === 'anchor' || m.kind === 'comment' || m.kind === 'tag')) {
        const chunkText = chunk.map(m => m.line).join('\n');
        const foundAnchor = extractCardAnchor(chunkText);
        if (foundAnchor) pendingAnchor = foundAnchor;
        continue;
      }
      if (chunk.every(m => m.kind === 'sr-comment' || m.kind === 'comment' || m.kind === 'tag')) {
        // Trailing SR comment chunk after a card block: attach if last card had none.
        const chunkSr = extractInlineSrEntries(chunk.map(m => m.line).join('\n'));
        const foundAnchor = extractCardAnchor(chunk.map(m => m.line).join('\n'));
        if (foundAnchor) pendingAnchor = foundAnchor;
        if (chunkSr.length && cards.length) {
          const lastBlockIdx = cards[cards.length - 1].blockIndex;
          const lastBlockCards = cards.filter(c => c.blockIndex === lastBlockIdx);
          for (let k = 0; k < lastBlockCards.length && k < chunkSr.length; k += 1) {
            if (!lastBlockCards[k].srEntries.length) lastBlockCards[k].srEntries = [chunkSr[k]];
          }
        }
        continue;
      }

      // Check if chunk contains a standalone multiline separator (? / ??).
      const mlSepIdx = chunk.findIndex(m => m.kind === 'ml-basic-sep' || m.kind === 'ml-rev-sep');
      if (mlSepIdx !== -1) {
        const bIdx = blockIndex;
        blockIndex += 1;
        const sepMeta = chunk[mlSepIdx];
        const chunkText = chunk.map(m => m.line).join('\n');
        const anchor = extractCardAnchor(chunkText) || pendingAnchor;
        pendingAnchor = null;
        const srEntries = extractInlineSrEntries(chunkText);
        const frontLines = stripLeadingSectionHeadings(
          chunk.slice(0, mlSepIdx)
            .filter(m => m.kind !== 'tag' && m.kind !== 'anchor' && m.kind !== 'sr-comment')
            .map(m => m.line)
        );
        const backLines = chunk.slice(mlSepIdx + 1).filter(m => m.kind !== 'tag' && m.kind !== 'anchor' && m.kind !== 'sr-comment');
        const front = cleanCardText(frontLines.join('\n'));
        const back = cleanCardText(backLines.map(m => m.line).join('\n'));
        const contentLines = chunk.filter(m => m.kind !== 'tag' && m.kind !== 'anchor' && m.kind !== 'sr-comment' && m.kind !== 'comment');
        const lineStart = contentLines.length ? contentLines[0].lineNo : chunk[0].lineNo;
        const lineEnd = contentLines.length ? contentLines[contentLines.length - 1].lineNo : chunk[chunk.length - 1].lineNo;

        if (!front) {
          diagnostics.push({
            severity: 'error',
            code: 'MISSING_CARD_FRONT',
            message: '多行卡片缺少正面（问题）内容。',
            line: sepMeta.lineNo,
            snippet: snippetOf(back),
          });
        } else if (!back) {
          diagnostics.push({
            severity: 'error',
            code: 'MISSING_CARD_BACK',
            message: '多行卡片缺少背面（答案）内容。',
            line: sepMeta.lineNo,
            snippet: snippetOf(front),
          });
        } else if (sepMeta.kind === 'ml-rev-sep') {
          pushReverseCards({ front, back, syntax: 'multiline-reverse', anchor, lineStart, lineEnd, srEntries, bIdx });
        } else {
          pushBasicCard({ front, back, syntax: 'multiline', anchor, lineStart, lineEnd, srEntries, bIdx });
        }
        continue;
      }

      // Check if chunk contains single-line cards (:: or :::).
      const hasSingleLine = chunk.some(m => m.kind === 'single-line');
      if (hasSingleLine) {
        let localAnchor = pendingAnchor;
        pendingAnchor = null;
        for (let i = 0; i < chunk.length; i += 1) {
          const item = chunk[i];
          if (item.kind === 'tag' || item.kind === 'comment') continue;
          if (item.kind === 'anchor') {
            localAnchor = extractCardAnchor(item.line) || localAnchor;
            continue;
          }
          if (item.kind === 'sr-comment') {
            const sr = extractInlineSrEntries(item.line);
            const anc = extractCardAnchor(item.line);
            if (anc && cards.length) {
              // Anchor on the line directly after a single-line card binds to it if unanchored.
              const lastBlockIdx = cards[cards.length - 1].blockIndex;
              for (const c of cards.filter(x => x.blockIndex === lastBlockIdx && !x.hasStableAnchor)) {
                c.anchorId = anc.baseId;
                c.hasStableAnchor = true;
                c.subCardId = resolveAnchorSubId(
                  anc,
                  c.format === 'reverse' ? (c.key.endsWith('bwd') ? 'bwd' : 'fwd') : 'basic',
                  c.key,
                );
              }
            }
            if (sr.length && cards.length) {
              const lastBlockIdx = cards[cards.length - 1].blockIndex;
              const lastBlockCards = cards.filter(c => c.blockIndex === lastBlockIdx);
              for (let k = 0; k < lastBlockCards.length && k < sr.length; k += 1) {
                if (!lastBlockCards[k].srEntries.length) lastBlockCards[k].srEntries = [sr[k]];
              }
            }
            continue;
          }
          if (item.kind === 'single-line') {
            const bIdx = blockIndex;
            blockIndex += 1;
            const sl = item.singleLine;
            const rawFront = item.line.slice(0, sl.index);
            const rawBack = item.line.slice(sl.index + sl.length);
            // Peek ahead for trailing anchor / SR comment line immediately following this line.
            let trailingAnchor = null;
            let trailingSr = [];
            while (i + 1 < chunk.length && (chunk[i + 1].kind === 'anchor' || chunk[i + 1].kind === 'sr-comment')) {
              const nextLine = chunk[i + 1].line;
              if (!trailingAnchor) trailingAnchor = extractCardAnchor(nextLine);
              trailingSr = trailingSr.concat(extractInlineSrEntries(nextLine));
              i += 1;
            }
            const anchor = extractCardAnchor(item.line) || trailingAnchor || localAnchor;
            localAnchor = null;
            const srEntries = extractInlineSrEntries(item.line).concat(trailingSr);
            const front = cleanCardText(rawFront);
            const back = cleanCardText(rawBack);
            if (!front) {
              diagnostics.push({
                severity: 'error',
                code: 'MISSING_CARD_FRONT',
                message: `单行卡片（${sl.sep}）缺少正面内容。`,
                line: item.lineNo,
                snippet: snippetOf(item.line),
              });
            } else if (!back) {
              diagnostics.push({
                severity: 'error',
                code: 'MISSING_CARD_BACK',
                message: `单行卡片（${sl.sep}）缺少背面内容。`,
                line: item.lineNo,
                snippet: snippetOf(item.line),
              });
            } else if (sl.format === 'reverse') {
              pushReverseCards({
                front,
                back,
                syntax: 'single-line-reverse',
                anchor,
                lineStart: item.lineNo,
                lineEnd: item.lineNo,
                srEntries,
                bIdx,
              });
            } else {
              pushBasicCard({
                front,
                back,
                syntax: 'single-line',
                anchor,
                lineStart: item.lineNo,
                lineEnd: item.lineNo,
                srEntries,
                bIdx,
              });
            }
          } else {
            // Check if a non-single-line line in this chunk is a cloze or heading.
            const text = cleanCardText(item.line);
            if (!text || HEADING_LINE_RE.test(item.line)) continue;
            const cloze = parseClozeFromText(item.line, {
              anchor: extractCardAnchor(item.line) || localAnchor,
              lineStart: item.lineNo,
              lineEnd: item.lineNo,
              blockIndex,
              srEntries: extractInlineSrEntries(item.line),
              clozeBlockCount,
            });
            if (cloze) {
              localAnchor = null;
              blockIndex += 1;
              clozeBlockCount += 1;
              cards.push(...cloze);
            } else {
              unrecognizedBlocks.push({ line: item.lineNo, text });
            }
          }
        }
        continue;
      }

      // Otherwise check for Cloze in this chunk (ignoring tag/comment/heading-only lines).
      const contentItems = chunk.filter(m => m.kind !== 'tag' && m.kind !== 'anchor' && m.kind !== 'sr-comment' && m.kind !== 'comment');
      if (!contentItems.length) {
        pendingAnchor = null;
        continue;
      }
      const nonHeadingItems = contentItems.filter(m => !HEADING_LINE_RE.test(m.line));
      if (!nonHeadingItems.length) {
        // Pure heading block — structural, not an unrecognized card error.
        continue;
      }
      const chunkText = chunk.map(m => m.line).join('\n');
      const nonCommentText = nonHeadingItems.map(m => m.line).join('\n');
      if (MALFORMED_ANKI_CLOZE_RE.test(nonCommentText) || EMPTY_CLOZE_RE.test(nonCommentText)) {
        diagnostics.push({
          severity: 'warning',
          code: 'MALFORMED_CLOZE',
          message: '检测到不完整或空的 Cloze 填空语法（如未闭合的 {{c1::...}} 或空 ====）。',
          line: nonHeadingItems[0].lineNo,
          snippet: snippetOf(nonCommentText),
        });
      }

      const anchor = extractCardAnchor(chunkText) || pendingAnchor;
      const srEntries = extractInlineSrEntries(chunkText);
      const clozeCards = parseClozeFromText(nonCommentText, {
        anchor,
        lineStart: nonHeadingItems[0].lineNo,
        lineEnd: nonHeadingItems[nonHeadingItems.length - 1].lineNo,
        blockIndex,
        srEntries,
        clozeBlockCount,
      });
      if (clozeCards && clozeCards.length) {
        pendingAnchor = null;
        blockIndex += 1;
        clozeBlockCount += 1;
        cards.push(...clozeCards);
      } else {
        pendingAnchor = null;
        unrecognizedBlocks.push({ line: nonHeadingItems[0].lineNo, text: cleanCardText(nonCommentText) });
      }
    }
  }

  // Deduplicate subCardIds inside the same note so copy-pasted anchors never collide silently.
  const seenSubIds = new Map();
  for (const card of cards) {
    const count = seenSubIds.get(card.subCardId) || 0;
    seenSubIds.set(card.subCardId, count + 1);
    if (count > 0) {
      const original = card.subCardId;
      card.subCardId = `${original}-dup${count + 1}`;
      diagnostics.push({
        severity: 'warning',
        code: 'DUPLICATE_SUBCARD_ID',
        message: `检测到重复的子卡锚点 ${original}，已临时去重为 ${card.subCardId}，建议修正重复锚点。`,
        line: card.lineStart,
        subCardId: original,
      });
    }
  }

  // Structured diagnostics for unrecognized content — NEVER silently fabricate a front-only card.
  if (cards.length === 0) {
    const hasSpecificError = diagnostics.some(d => d.severity === 'error');
    if (!hasSpecificError) {
      const first = unrecognizedBlocks[0] || { line: bodyStartLine, text: meaningfulCheck };
      diagnostics.push({
        severity: 'error',
        code: 'UNRECOGNIZED_CARD_SYNTAX',
        message: '未能识别有效卡片语法（支持 ::、:::、?、??、Cloze、旧 IR 与 SR 格式），已拒绝将整篇正文当作正面。',
        line: first.line,
        snippet: snippetOf(first.text),
      });
    }
  } else if (unrecognizedBlocks.length > 0) {
    for (const block of unrecognizedBlocks) {
      diagnostics.push({
        severity: 'warning',
        code: 'UNRECOGNIZED_BLOCK',
        message: '笔记中存在未识别为卡片的普通正文段落，已跳过（未当作卡片正面）。',
        line: block.line,
        snippet: snippetOf(block.text),
      });
    }
  }

  return {
    cards,
    diagnostics,
    noteMfId,
    isLegacyIrCard: false,
    hasExternalSrComments,
    ok: cards.length > 0 && !diagnostics.some(d => d.severity === 'error'),
  };
}

function parseCardNote(content, options = {}) {
  return parseCardNoteWithDiagnostics(content, options).cards;
}

function injectMissingCardAnchors(content, {
  allocateAnchorId = null,
  ...parseOptions
} = {}) {
  const raw = String(content == null ? '' : content);
  const bom = raw.charCodeAt(0) === 0xfeff ? '\uFEFF' : '';
  const withoutBom = bom ? raw.slice(1) : raw;
  const newline = withoutBom.includes('\r\n') ? '\r\n' : '\n';

  const parsed = parseCardNoteWithDiagnostics(raw, parseOptions);
  if (!parsed.cards.length) {
    return {
      content: raw,
      changed: false,
      addedAnchors: [],
      cards: parsed.cards,
      diagnostics: parsed.diagnostics,
    };
  }

  const existingAnchors = new Set();
  for (const card of parsed.cards) {
    if (card.anchorId) existingAnchors.add(card.anchorId.toLowerCase());
  }

  // Group cards by blockIndex so multi-card blocks (reverse / cloze) get one shared block anchor.
  const blocks = new Map();
  for (const card of parsed.cards) {
    if (!blocks.has(card.blockIndex)) {
      blocks.set(card.blockIndex, {
        blockIndex: card.blockIndex,
        syntax: card.syntax,
        format: card.format,
        key: card.key,
        lineStart: card.lineStart,
        lineEnd: card.lineEnd,
        hasStableAnchor: card.hasStableAnchor,
      });
    }
  }

  const unanchored = Array.from(blocks.values())
    .filter(b => !b.hasStableAnchor)
    .sort((a, b) => b.lineEnd - a.lineEnd || b.blockIndex - a.blockIndex);

  if (!unanchored.length) {
    return {
      content: raw,
      changed: false,
      addedAnchors: [],
      cards: parsed.cards,
      diagnostics: parsed.diagnostics,
    };
  }

  const lines = withoutBom.split(newline);
  const addedAnchors = [];

  for (const block of unanchored) {
    let anchorId = null;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = typeof allocateAnchorId === 'function'
        ? String(allocateAnchorId({ ...block, attempt }) || '').trim().toLowerCase()
        : generateSubCardId(null, 8);
      if (candidate && /^[0-9a-f]{8,32}$/i.test(candidate) && !existingAnchors.has(candidate)) {
        anchorId = candidate;
        break;
      }
    }
    if (!anchorId) {
      anchorId = generateSubCardId(`${block.blockIndex}:${block.lineStart}:${Date.now()}`, 8);
    }
    existingAnchors.add(anchorId);
    const marker = formatCardAnchor(anchorId);
    const idx = Math.min(lines.length - 1, Math.max(0, block.lineEnd - 1));

    if (block.syntax === 'single-line' || block.syntax === 'single-line-reverse') {
      const targetLine = lines[idx];
      const srMatch = /[ \t]*<!--\s*SR:[\s\S]*?-->/.exec(targetLine);
      if (srMatch) {
        lines[idx] = `${targetLine.slice(0, srMatch.index)} ${marker}${targetLine.slice(srMatch.index)}`;
      } else {
        lines[idx] = `${targetLine.replace(/[ \t]+$/, '')} ${marker}`;
      }
    } else {
      lines.splice(idx + 1, 0, marker);
    }

    addedAnchors.push({
      anchorId,
      blockIndex: block.blockIndex,
      key: block.key,
      format: block.format,
      line: block.lineEnd,
    });
  }

  const nextContent = bom + lines.join(newline);
  const verified = parseCardNoteWithDiagnostics(nextContent, parseOptions);
  return {
    content: nextContent,
    changed: addedAnchors.length > 0,
    addedAnchors: addedAnchors.reverse(),
    cards: verified.cards,
    diagnostics: verified.diagnostics,
  };
}

module.exports = {
  MF_CID_RE,
  stripFrontmatterAndComments,
  normalizeClozeSyntax,
  extractNoteMfId,
  extractCardAnchor,
  stripCardAnchors,
  formatCardAnchor,
  parseCardNote,
  parseCardNoteWithDiagnostics,
  injectMissingCardAnchors,
};

'use strict';

// Stage B pure planner: Schedule extract (explicit custom first due date & priority).
//
// MF-US-1 SPEC A3.4 & A5.3 guarantees:
//   * Custom first due date is an explicit override of `mf_ideal_due` / `next_review`.
//   * It NEVER rewrites `a_factor` or `priority`.
//   * It NEVER counts as a review (`review_count = 0`, `last_reviewed = null`).
//   * Creating a child extract NEVER mutates the parent topic's review count or status.
//   * Refuses cyclic parent/child UUID relationships (`mfId === mfParentId`).
//
// Host writing & stable UUID minting await Agent 1 (`data-migrator`) integration
// via `src/supermemo/host-wiring.js` in Wave 4.

const { ALGORITHM_VERSION } = require('../scheduling/constants.js');
const { isValidDateString, addCalendarDays, calendarDayDifference } = require('../scheduling/dates.js');
const { initialIntervalDays, initialAFactor } = require('../scheduling/initial.js');
const { UUID_RE } = require('../scheduling/schema.js');
const { cleanExtractBody } = require('../data/extract.js');
const { resolveHighlightPreset } = require('./highlight-styles.js');

function validatePriority(value, fallback = 50) {
  if (value === undefined || value === null) return { ok: true, value: fallback };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100) {
    return { ok: false, code: 'E_PRIORITY_INVALID', message: '优先级必须为 1–100 的整数。' };
  }
  return { ok: true, value };
}

function normalizeTags(raw = []) {
  const arr = Array.isArray(raw) ? raw : String(raw || '').split(/[\s,]+/);
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const clean = String(item || '').replace(/^#/, '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function renderExtractMarkdown({ frontmatter, body, citation = null }) {
  const lines = ['---'];
  for (const [key, value] of Object.entries(frontmatter)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      lines.push(`${key}:`);
      for (const item of value) lines.push(`  - ${item}`);
    } else if (value === null) {
      lines.push(`${key}:`);
    } else if (typeof value === 'string') {
      const needsQuote = /[:#\[\]{}&*!|>'"%@`\n]/.test(value) || value !== value.trim() || value === '';
      lines.push(`${key}: ${needsQuote ? JSON.stringify(value) : value}`);
    } else {
      lines.push(`${key}: ${value}`);
    }
  }
  lines.push('---', '');
  const footer = citation ? `\n\n---\n\n**来源**：${citation}` : '';
  return `${lines.join('\n')}${body}${footer}\n`;
}

function planScheduledExtract(
  {
    body,
    sourceTitle,
    parentTitle = null,
    parentPriority = 50,
    priority = undefined,
    firstDueDate = null,
    today,
    allowPastDate = false,
    mode = 'unified',
    highlightStyle = null,
    estimatedMinutes = null,
    tags = [],
    citation = null,
    page = null,
    pdfSelection = null,
    pdfRects = null,
    epubPath = null,
    epubChapter = null,
    epubCfi = null,
    epubQuote = null,
    mfId = null,
    mfParentId = null,
    mfRootId = null,
  } = {},
) {
  const cleanBody = cleanExtractBody(body);
  if (!cleanBody) {
    return { ok: false, code: 'E_EMPTY_BODY', message: '摘录正文不能为空。' };
  }
  const cleanSource = String(sourceTitle || '').trim();
  if (!cleanSource) {
    return { ok: false, code: 'E_SOURCE_REQUIRED', message: '必须指定摘录来源 sourceTitle。' };
  }
  if (!isValidDateString(today)) {
    return { ok: false, code: 'E_TODAY_INVALID', message: 'today 必须为合法的 YYYY-MM-DD 本地日历日期。' };
  }

  const inheritedPrio = validatePriority(parentPriority, 50);
  if (!inheritedPrio.ok) return inheritedPrio;
  const effectivePrio = priority === undefined
    ? inheritedPrio
    : validatePriority(priority, inheritedPrio.value);
  if (!effectivePrio.ok) return effectivePrio;

  if (estimatedMinutes != null) {
    if (typeof estimatedMinutes !== 'number' || !Number.isInteger(estimatedMinutes) || estimatedMinutes < 1 || estimatedMinutes > 120) {
      return { ok: false, code: 'E_ESTIMATED_MINUTES_INVALID', message: '预计耗时必须为 1–120 之间的整数分钟。' };
    }
  }

  for (const [field, idVal] of [['mf_id', mfId], ['mf_parent_id', mfParentId], ['mf_root_id', mfRootId]]) {
    if (idVal != null && (typeof idVal !== 'string' || !UUID_RE.test(idVal))) {
      return { ok: false, code: 'E_ID_FORMAT', message: `${field} 必须为合法 UUIDv4 字符串。` };
    }
  }
  if (mfId && mfParentId && mfId.toLowerCase() === mfParentId.toLowerCase()) {
    return { ok: false, code: 'E_CYCLE_DETECTED', message: '拒绝循环父子关系：mf_id 不能等于 mf_parent_id（SPEC A3.4）。' };
  }

  let highlightPreset = null;
  if (highlightStyle != null && highlightStyle !== '') {
    highlightPreset = resolveHighlightPreset(highlightStyle);
    if (!highlightPreset) {
      return { ok: false, code: 'E_HIGHLIGHT_STYLE_INVALID', message: `未知高亮样式：${highlightStyle}` };
    }
  }

  // Baseline MF-US-1 initial interval and A-Factor (SPEC A3.1 / A3.3).
  const baselineIntervalDays = initialIntervalDays({ type: 'extract', priority: effectivePrio.value });
  const aFactor = initialAFactor('extract');
  const baselineDue = addCalendarDays(today, baselineIntervalDays);

  let idealDue = baselineDue;
  let manualFirstDueOverride = false;
  if (firstDueDate != null && firstDueDate !== '') {
    if (!isValidDateString(firstDueDate)) {
      return { ok: false, code: 'E_FIRST_DUE_INVALID', message: '自定义首次日期 firstDueDate 必须为合法的 YYYY-MM-DD 日期。' };
    }
    const dayDiff = calendarDayDifference(firstDueDate, today);
    if (!allowPastDate && dayDiff < 0) {
      return {
        ok: false,
        code: 'E_FIRST_DUE_IN_PAST',
        message: `自定义首次日期 ${firstDueDate} 早于今天 ${today}；如需允许过去日期请显式传入 allowPastDate: true。`,
      };
    }
    idealDue = firstDueDate;
    manualFirstDueOverride = true;
  }

  const normalizedMode = mode === 'legacy' ? 'legacy' : 'unified';
  const daysUntilFirstDue = calendarDayDifference(idealDue, today);

  const frontmatter = {
    type: 'extract',
    source: `[[${cleanSource}]]`,
    status: normalizedMode === 'unified' ? 'active' : 'pending',
    priority: effectivePrio.value,
    mf_ideal_due: idealDue,
    mf_not_before: null,
    mf_interval_days: baselineIntervalDays,
    mf_last_event_id: null,
    mf_revision: 0,
    mf_scheduler_version: ALGORITHM_VERSION,
    next_review: idealDue,
    interval: baselineIntervalDays,
    a_factor: aFactor,
    review_count: 0,
    last_reviewed: null,
    date_added: today,
  };
  if (parentTitle) frontmatter.parent = `[[${String(parentTitle).trim()}]]`;
  if (mfId) frontmatter.mf_id = mfId.toLowerCase();
  if (mfParentId) frontmatter.mf_parent_id = mfParentId.toLowerCase();
  if (mfRootId) frontmatter.mf_root_id = mfRootId.toLowerCase();
  if (manualFirstDueOverride) frontmatter.mf_manual_initial_due = true;
  if (highlightPreset) frontmatter.mf_highlight_style = highlightPreset.id;
  if (estimatedMinutes != null) frontmatter.estimated_minutes = estimatedMinutes;
  if (page != null) frontmatter.page = page;
  if (pdfSelection) frontmatter.pdf_selection = String(pdfSelection);
  if (pdfRects) frontmatter.pdf_rects = String(pdfRects);
  if (epubPath) frontmatter.epub_vault_path = String(epubPath);
  if (epubChapter != null) frontmatter.epub_chapter = epubChapter;
  if (epubCfi) frontmatter.epub_cfi = String(epubCfi);
  if (epubQuote) frontmatter.epub_quote = String(epubQuote);
  frontmatter.cssclasses = ['memoflow-extract'];
  frontmatter.tags = normalizeTags(['incremental-reading', 'ir/extract', ...normalizeTags(tags)]);

  const content = renderExtractMarkdown({ frontmatter, body: cleanBody, citation });

  const pendingDependencies = [];
  if (!mfId) pendingDependencies.push('agent-1:mint-stable-mf_id');
  if (parentTitle && !mfParentId) pendingDependencies.push('agent-1:resolve-mf_parent_id');

  return {
    ok: true,
    frontmatter,
    content,
    scheduleMeta: {
      baselineIntervalDays,
      baselineDue,
      idealDue,
      daysUntilFirstDue,
      aFactor,
      priority: effectivePrio.value,
      reviewCount: 0,
      manualFirstDueOverride,
      aFactorModifiedByOverride: false,
      countsAsReview: false,
    },
    parentMutation: null,
    incrementsParentReview: false,
    pendingDependencies,
    explain: manualFirstDueOverride
      ? `Schedule extract（P${effectivePrio.value}）：显式指定首次到期 ${idealDue}（距今 ${daysUntilFirstDue} 天），保留基线间隔 ${baselineIntervalDays} 天与 A-Factor ${aFactor}，review_count=0，不改动父节点。`
      : `Schedule extract（P${effectivePrio.value}）：使用 MF-US-1 默认首次间隔 ${baselineIntervalDays} 天（${idealDue}），A-Factor ${aFactor}，review_count=0，不改动父节点。`,
  };
}

module.exports = {
  planScheduledExtract,
};

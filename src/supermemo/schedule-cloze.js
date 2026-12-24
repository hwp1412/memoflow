'use strict';

// Stage B pure planner: Schedule cloze (cloze card creation with explicit
// initial due date, priority, tags, and Agent 1/2 stable ID contracts).
//
// Contracts aligned with peer agents:
//   * Agent 1 (`data-migrator`):
//       - Card note carries `mf_id`, `mf_parent_id`, `mf_root_id`.
//       - Sub-card stable ID format: `cardUid = "${noteMfId}::${subCardId}"`.
//       - Lightweight HTML anchor: `<!--mf-cid:<8+hex>-->`.
//   * Agent 2 (`card-scheduler`):
//       - Emits a structured `schedulerSeedPlan` targeting `'builtin-fsrs'` or
//         `'spaced-repetition'` via `CardScheduler`, never writing raw FSRS
//         internals or leaking SR comments in built-in FSRS mode.

const { isValidDateString, calendarDayDifference } = require('../scheduling/dates.js');
const { UUID_RE } = require('../scheduling/schema.js');
const { convertAnkiCloze, hasClozeMarker, countClozeCards } = require('../data/card.js');

const SUB_CARD_ID_RE = /^[a-f0-9]{8,32}$/i;
const VALID_SCHEDULERS = Object.freeze(['builtin-fsrs', 'spaced-repetition']);

function formatSubCardAnchor(subCardId) {
  return `<!--mf-cid:${String(subCardId).toLowerCase()}-->`;
}

function buildCardUid(noteMfId, subCardId) {
  return `${String(noteMfId).toLowerCase()}::${String(subCardId).toLowerCase()}`;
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

function renderCardMarkdown({ frontmatter, body }) {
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
  return `${lines.join('\n')}${body}\n`;
}

function planScheduledCloze(
  {
    question,
    sourceTitle = null,
    parentTitle = null,
    priority = 50,
    initialDueDate = null,
    today,
    allowPastDate = false,
    tags = [],
    deckTag = 'flashcards/incremental-reading',
    schedulerId = 'builtin-fsrs',
    noteMfId = null,
    subCardIds = null,
    mfParentId = null,
    mfRootId = null,
  } = {},
) {
  const rawQuestion = String(question == null ? '' : question).replace(/\r\n/g, '\n').trim();
  if (!rawQuestion) {
    return { ok: false, code: 'E_EMPTY_QUESTION', message: '挖空卡正文不能为空。' };
  }
  const normalizedQuestion = convertAnkiCloze(rawQuestion);
  if (!hasClozeMarker(normalizedQuestion)) {
    return {
      ok: false,
      code: 'E_NO_CLOZE_MARKER',
      message: 'Schedule cloze 需要至少一处 {{c1::答案}} 或 ==关键词== 挖空标记。',
    };
  }
  if (!isValidDateString(today)) {
    return { ok: false, code: 'E_TODAY_INVALID', message: 'today 必须为合法的 YYYY-MM-DD 本地日历日期。' };
  }
  if (typeof priority !== 'number' || !Number.isInteger(priority) || priority < 1 || priority > 100) {
    return { ok: false, code: 'E_PRIORITY_INVALID', message: '卡片优先级必须为 1–100 之间的整数。' };
  }
  if (!VALID_SCHEDULERS.includes(schedulerId)) {
    return {
      ok: false,
      code: 'E_SCHEDULER_INVALID',
      message: `schedulerId 必须为 ${VALID_SCHEDULERS.join(' / ')} 之一。`,
    };
  }

  let validatedInitialDue = null;
  let daysUntilDue = 0;
  if (initialDueDate != null && initialDueDate !== '') {
    if (!isValidDateString(initialDueDate)) {
      return { ok: false, code: 'E_INITIAL_DUE_INVALID', message: 'initialDueDate 必须为合法的 YYYY-MM-DD 日期。' };
    }
    daysUntilDue = calendarDayDifference(initialDueDate, today);
    if (!allowPastDate && daysUntilDue < 0) {
      return {
        ok: false,
        code: 'E_INITIAL_DUE_IN_PAST',
        message: `自定义初始到期日 ${initialDueDate} 早于今天 ${today}；如需允许请显式设置 allowPastDate: true。`,
      };
    }
    validatedInitialDue = initialDueDate;
  }

  for (const [field, idVal] of [['mf_id', noteMfId], ['mf_parent_id', mfParentId], ['mf_root_id', mfRootId]]) {
    if (idVal != null && (typeof idVal !== 'string' || !UUID_RE.test(idVal))) {
      return { ok: false, code: 'E_ID_FORMAT', message: `${field} 必须为合法 UUIDv4 字符串。` };
    }
  }
  if (noteMfId && mfParentId && noteMfId.toLowerCase() === mfParentId.toLowerCase()) {
    return { ok: false, code: 'E_CYCLE_DETECTED', message: '拒绝循环父子关系：mf_id 不能等于 mf_parent_id。' };
  }

  const cardCount = countClozeCards(normalizedQuestion);
  let normalizedSubIds = [];
  if (subCardIds != null) {
    if (!Array.isArray(subCardIds) || subCardIds.length !== cardCount) {
      return {
        ok: false,
        code: 'E_SUB_CARD_IDS_MISMATCH',
        message: `subCardIds 数量（${Array.isArray(subCardIds) ? subCardIds.length : 0}）必须与挖空子卡数量（${cardCount}）一致。`,
      };
    }
    const seenSub = new Set();
    for (const rawId of subCardIds) {
      if (typeof rawId !== 'string' || !SUB_CARD_ID_RE.test(rawId)) {
        return {
          ok: false,
          code: 'E_SUB_CARD_ID_FORMAT',
          message: `子卡 ID 必须为 8–32 位十六进制字符串：${rawId}`,
        };
      }
      const lower = rawId.toLowerCase();
      if (seenSub.has(lower)) {
        return { ok: false, code: 'E_SUB_CARD_ID_DUPLICATE', message: `存在重复子卡 ID：${lower}` };
      }
      seenSub.add(lower);
      normalizedSubIds.push(lower);
    }
  }

  const anchors = normalizedSubIds.map(formatSubCardAnchor);
  const cardUids = (noteMfId && normalizedSubIds.length === cardCount)
    ? normalizedSubIds.map(subId => buildCardUid(noteMfId, subId))
    : [];

  const mergedTags = normalizeTags([
    'incremental-reading',
    'ir/card',
    ...(deckTag ? [deckTag] : []),
    ...normalizeTags(tags),
  ]);

  const frontmatter = {
    type: 'card',
    status: 'active',
    priority,
    date_added: today,
  };
  if (sourceTitle) frontmatter.source = `[[${String(sourceTitle).trim()}]]`;
  if (parentTitle) frontmatter.parent = `[[${String(parentTitle).trim()}]]`;
  if (noteMfId) frontmatter.mf_id = noteMfId.toLowerCase();
  if (mfParentId) frontmatter.mf_parent_id = mfParentId.toLowerCase();
  if (mfRootId) frontmatter.mf_root_id = mfRootId.toLowerCase();
  if (validatedInitialDue) frontmatter.mf_card_initial_due = validatedInitialDue;
  if (schedulerId === 'spaced-repetition') {
    frontmatter.ir_spaced_repetition = true;
  }
  frontmatter.tags = mergedTags;

  // Never emit SR HTML scheduling comments when using built-in FSRS.
  const anchorLine = anchors.length ? `\n${anchors.join(' ')}` : '';
  const body = `${normalizedQuestion}${anchorLine}`;
  const content = renderCardMarkdown({ frontmatter, body });

  const schedulerSeedPlan = Array.from({ length: cardCount }, (_, idx) => ({
    clozeIndex: idx + 1,
    subCardId: normalizedSubIds[idx] || null,
    cardUid: cardUids[idx] || null,
    schedulerId,
    initialDueDate: validatedInitialDue || today,
    isManualInitialSchedule: Boolean(validatedInitialDue),
    priority,
    reviewCount: 0,
    lapses: 0,
  }));

  const pendingDependencies = [];
  if (!noteMfId) pendingDependencies.push('agent-1:mint-card-mf_id');
  if (normalizedSubIds.length !== cardCount) pendingDependencies.push('agent-1:mint-sub-card-anchors');
  pendingDependencies.push(`agent-2:card-scheduler-seed(${schedulerId})`);

  return {
    ok: true,
    frontmatter,
    body,
    content,
    cardCount,
    anchors,
    cardUids,
    schedulerId,
    initialDueDate: validatedInitialDue || today,
    manualInitialDue: Boolean(validatedInitialDue),
    daysUntilDue,
    schedulerSeedPlan,
    parentMutation: null,
    pendingDependencies,
    explain: validatedInitialDue
      ? `Schedule cloze（${cardCount} 张子卡，P${priority}，引擎 ${schedulerId}）：已规划自定义初始到期日 ${validatedInitialDue}（距今 ${daysUntilDue} 天），待宿主通过 CardScheduler 落盘。`
      : `Schedule cloze（${cardCount} 张子卡，P${priority}，引擎 ${schedulerId}）：按今日 ${today} 初始就绪，待宿主通过 CardScheduler 落盘。`,
  };
}

module.exports = {
  SUB_CARD_ID_RE,
  VALID_SCHEDULERS,
  formatSubCardAnchor,
  buildCardUid,
  planScheduledCloze,
};

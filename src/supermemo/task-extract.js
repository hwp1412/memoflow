'use strict';

// Task extract (SuperMemo Tasklist analogue) — pure planner & checklist engine.
//
// Task extracts live as ordinary Markdown extracts marked with
// `mf_extract_role: 'task'`, keeping them cleanly isolated from the standard
// incremental reading stream while retaining source provenance, priority and
// optional deadlines (`mf_task_deadline`).

const { isValidDateString, calendarDayDifference } = require('../scheduling/dates.js');
const { UUID_RE } = require('../scheduling/schema.js');
const { cleanExtractBody } = require('../data/extract.js');
const { applyFrontmatterPatch } = require('./ignore-action.js');

const TASK_ROLE = 'task';
const TASK_STATUSES = Object.freeze(['open', 'done', 'cancelled']);
const DEFAULT_DUE_SOON_DAYS = 3;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isTaskExtract(fm) {
  if (!isPlainObject(fm)) return false;
  return String(fm.mf_extract_role || '').trim().toLowerCase() === TASK_ROLE;
}

function normalizeTaskStatus(raw) {
  const clean = String(raw || 'open').trim().toLowerCase();
  return TASK_STATUSES.includes(clean) ? clean : 'open';
}

function normalizePriority(value, fallback = 50) {
  if (value === undefined || value === null) return { ok: true, value: fallback };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100) {
    return { ok: false, code: 'E_PRIORITY_INVALID', message: '任务优先级必须为 1–100 的整数。' };
  }
  return { ok: true, value };
}

function normalizeTags(rawTags = []) {
  const arr = Array.isArray(rawTags) ? rawTags : String(rawTags || '').split(/[\s,]+/);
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

function buildTaskMarkdown({ frontmatter, body, citation = null }) {
  const lines = ['---'];
  for (const [key, value] of Object.entries(frontmatter)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      lines.push(`${key}:`);
      for (const item of value) {
        lines.push(`  - ${item}`);
      }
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
  const cleanBody = cleanExtractBody(body);
  const footer = citation ? `\n\n---\n\n**来源**：${citation}` : '';
  return `${lines.join('\n')}${cleanBody}${footer}\n`;
}

function planTaskExtract({
  body,
  sourceTitle = null,
  parentTitle = null,
  priority = 50,
  deadline = null,
  today,
  tags = [],
  estimatedMinutes = null,
  citation = null,
  mfId = null,
  mfParentId = null,
  mfRootId = null,
} = {}) {
  const cleanBody = cleanExtractBody(body);
  if (!cleanBody) {
    return { ok: false, code: 'E_EMPTY_TASK_BODY', message: '任务摘录正文不能为空。' };
  }
  if (!isValidDateString(today)) {
    return { ok: false, code: 'E_TODAY_INVALID', message: 'today 必须为合法的 YYYY-MM-DD 日期。' };
  }
  const prioCheck = normalizePriority(priority, 50);
  if (!prioCheck.ok) return prioCheck;

  if (deadline != null && deadline !== '') {
    if (!isValidDateString(deadline)) {
      return { ok: false, code: 'E_DEADLINE_INVALID', message: 'mf_task_deadline 必须为合法的 YYYY-MM-DD 日期。' };
    }
  }
  const normalizedDeadline = deadline ? String(deadline) : null;

  if (estimatedMinutes != null) {
    if (typeof estimatedMinutes !== 'number' || !Number.isInteger(estimatedMinutes) || estimatedMinutes < 1 || estimatedMinutes > 120) {
      return { ok: false, code: 'E_ESTIMATED_MINUTES_INVALID', message: '预计耗时必须为 1–120 之间的整数分钟。' };
    }
  }

  for (const [field, idValue] of [['mf_id', mfId], ['mf_parent_id', mfParentId], ['mf_root_id', mfRootId]]) {
    if (idValue != null && (typeof idValue !== 'string' || !UUID_RE.test(idValue))) {
      return { ok: false, code: 'E_ID_FORMAT', message: `${field} 必须为合法 UUID 字符串。` };
    }
  }

  const mergedTags = normalizeTags(['incremental-reading', 'ir/extract', 'ir/task', ...normalizeTags(tags)]);

  const frontmatter = {
    type: 'extract',
    mf_extract_role: TASK_ROLE,
    status: 'active',
    priority: prioCheck.value,
    mf_task_status: 'open',
    mf_task_deadline: normalizedDeadline,
    mf_task_completed_at: null,
    date_added: today,
    review_count: 0,
  };
  if (sourceTitle) frontmatter.source = `[[${sourceTitle}]]`;
  if (parentTitle) frontmatter.parent = `[[${parentTitle}]]`;
  if (mfId) frontmatter.mf_id = mfId.toLowerCase();
  if (mfParentId) frontmatter.mf_parent_id = mfParentId.toLowerCase();
  if (mfRootId) frontmatter.mf_root_id = mfRootId.toLowerCase();
  if (estimatedMinutes != null) frontmatter.estimated_minutes = estimatedMinutes;
  frontmatter.cssclasses = ['memoflow-extract', 'memoflow-task-extract'];
  frontmatter.tags = mergedTags;

  const content = buildTaskMarkdown({ frontmatter, body: cleanBody, citation });
  const urgency = classifyTaskUrgency(frontmatter, today);

  return {
    ok: true,
    frontmatter,
    content,
    urgency,
    excludedFromReadingQueue: true,
    explain: normalizedDeadline
      ? `已规划 P${prioCheck.value} 任务型摘录（截止日 ${normalizedDeadline}），独立于常规增量阅读流。`
      : `已规划 P${prioCheck.value} 任务型摘录（无截止日），独立于常规增量阅读流。`,
  };
}

function planPromoteToTask(fm, { deadline = null, priority = undefined, today } = {}) {
  if (!isPlainObject(fm)) {
    return { ok: false, code: 'E_FM_REQUIRED', message: '必须提供有效的 Frontmatter 对象。' };
  }
  if (fm.type !== 'extract' && fm.type !== 'source') {
    return { ok: false, code: 'E_UNSUPPORTED_TYPE', message: '仅支持将 source / extract 转为任务型摘录。' };
  }
  if (!isValidDateString(today)) {
    return { ok: false, code: 'E_TODAY_INVALID', message: 'today 必须为合法的 YYYY-MM-DD 日期。' };
  }
  if (deadline != null && deadline !== '' && !isValidDateString(deadline)) {
    return { ok: false, code: 'E_DEADLINE_INVALID', message: 'mf_task_deadline 必须为合法的 YYYY-MM-DD 日期。' };
  }
  const patch = {
    mf_extract_role: TASK_ROLE,
    mf_task_status: 'open',
    mf_task_deadline: deadline ? String(deadline) : (fm.mf_task_deadline || null),
    mf_task_completed_at: null,
  };
  if (priority !== undefined) {
    const prioCheck = normalizePriority(priority);
    if (!prioCheck.ok) return prioCheck;
    patch.priority = prioCheck.value;
  }
  const nextFm = applyFrontmatterPatch(fm, { patch });
  return {
    ok: true,
    patch,
    removeKeys: [],
    nextFm,
    explain: `已将条目转为任务型摘录（mf_extract_role=task），保留既有阅读调度字段不污染。`,
  };
}

function planCompleteTask(fm, { today, syncTopicStatus = true } = {}) {
  if (!isPlainObject(fm) || !isTaskExtract(fm)) {
    return { ok: false, code: 'E_NOT_TASK_EXTRACT', message: '目标条目不是任务型摘录。' };
  }
  if (!isValidDateString(today)) {
    return { ok: false, code: 'E_TODAY_INVALID', message: 'today 必须为合法的 YYYY-MM-DD 日期。' };
  }
  const patch = {
    mf_task_status: 'done',
    mf_task_completed_at: today,
  };
  if (syncTopicStatus) {
    patch.status = 'done';
  }
  const nextFm = applyFrontmatterPatch(fm, { patch });
  return {
    ok: true,
    patch,
    removeKeys: [],
    nextFm,
    explain: `任务摘录已标记完成（${today}），不计为增量阅读评阅次数。`,
  };
}

function planReopenTask(fm, { deadline = undefined, syncTopicStatus = true } = {}) {
  if (!isPlainObject(fm) || !isTaskExtract(fm)) {
    return { ok: false, code: 'E_NOT_TASK_EXTRACT', message: '目标条目不是任务型摘录。' };
  }
  if (deadline !== undefined && deadline !== null && deadline !== '' && !isValidDateString(deadline)) {
    return { ok: false, code: 'E_DEADLINE_INVALID', message: 'mf_task_deadline 必须为合法的 YYYY-MM-DD 日期。' };
  }
  const patch = {
    mf_task_status: 'open',
    mf_task_completed_at: null,
  };
  if (deadline !== undefined) {
    patch.mf_task_deadline = deadline ? String(deadline) : null;
  }
  if (syncTopicStatus) {
    patch.status = 'active';
  }
  const nextFm = applyFrontmatterPatch(fm, { patch });
  return {
    ok: true,
    patch,
    removeKeys: [],
    nextFm,
    explain: '任务摘录已重新打开（mf_task_status=open）。',
  };
}

function classifyTaskUrgency(fm, today, { dueSoonDays = DEFAULT_DUE_SOON_DAYS } = {}) {
  const taskStatus = normalizeTaskStatus(fm?.mf_task_status);
  if (taskStatus === 'done') {
    return { state: 'completed', daysUntilDeadline: null, isOverdue: false };
  }
  if (taskStatus === 'cancelled') {
    return { state: 'cancelled', daysUntilDeadline: null, isOverdue: false };
  }
  const deadline = fm?.mf_task_deadline;
  if (!deadline || !isValidDateString(deadline) || !isValidDateString(today)) {
    return { state: 'no_deadline', daysUntilDeadline: null, isOverdue: false };
  }
  const days = calendarDayDifference(deadline, today);
  if (days < 0) return { state: 'overdue', daysUntilDeadline: days, isOverdue: true };
  if (days === 0) return { state: 'due_today', daysUntilDeadline: 0, isOverdue: false };
  if (days <= dueSoonDays) return { state: 'due_soon', daysUntilDeadline: days, isOverdue: false };
  return { state: 'upcoming', daysUntilDeadline: days, isOverdue: false };
}

function excludeTaskExtracts(items = []) {
  return (Array.isArray(items) ? items : []).filter(item => {
    const fm = item && item.fm ? item.fm : item;
    return !isTaskExtract(fm);
  });
}

function itemMeta(item) {
  const fm = item && item.fm ? item.fm : item;
  const path = item?.tfile?.path || item?.path || '';
  const basename = item?.tfile?.basename || item?.basename || path;
  const stableId = fm?.mf_id || item?.stableId || path || basename;
  const rawPrio = Number(fm?.priority);
  const priority = Number.isInteger(rawPrio) && rawPrio >= 1 && rawPrio <= 100 ? rawPrio : 50;
  return { item, fm, path, basename, stableId, priority };
}

const URGENCY_RANK = Object.freeze({
  overdue: 0,
  due_today: 1,
  due_soon: 2,
  upcoming: 3,
  no_deadline: 4,
  completed: 5,
  cancelled: 6,
});

function filterTaskExtracts(
  items = [],
  {
    status = 'open',
    overdueOnly = false,
    dueWithinDays = null,
    minPriority = null,
    maxPriority = null,
    tag = '',
    text = '',
    today = null,
    dueSoonDays = DEFAULT_DUE_SOON_DAYS,
  } = {},
) {
  const statusFilter = status ? String(status).trim().toLowerCase() : 'all';
  const tagNeedle = String(tag || '').replace(/^#/, '').trim().toLowerCase();
  const textNeedle = String(text || '').trim().toLowerCase();
  const minP = minPriority != null && Number.isFinite(Number(minPriority)) ? Number(minPriority) : null;
  const maxP = maxPriority != null && Number.isFinite(Number(maxPriority)) ? Number(maxPriority) : null;
  const within = dueWithinDays != null && Number.isFinite(Number(dueWithinDays)) ? Number(dueWithinDays) : null;

  const matched = [];
  for (const raw of Array.isArray(items) ? items : []) {
    const meta = itemMeta(raw);
    if (!isTaskExtract(meta.fm)) continue;

    const taskStatus = normalizeTaskStatus(meta.fm.mf_task_status);
    if (statusFilter !== 'all' && taskStatus !== statusFilter) continue;
    if (minP != null && meta.priority < minP) continue;
    if (maxP != null && meta.priority > maxP) continue;

    const urgency = classifyTaskUrgency(meta.fm, today, { dueSoonDays });
    if (overdueOnly && !urgency.isOverdue) continue;
    if (within != null) {
      if (urgency.daysUntilDeadline == null || urgency.daysUntilDeadline > within) continue;
    }

    if (tagNeedle) {
      const tags = normalizeTags(meta.fm.tags).map(t => t.toLowerCase());
      if (!tags.some(t => t === tagNeedle || t.startsWith(`${tagNeedle}/`))) continue;
    }

    if (textNeedle) {
      const haystack = `${meta.basename} ${meta.path} ${meta.fm.source || ''}`.toLowerCase();
      if (!haystack.includes(textNeedle)) continue;
    }

    matched.push({
      path: meta.path,
      basename: meta.basename,
      stableId: meta.stableId,
      priority: meta.priority,
      taskStatus,
      deadline: isValidDateString(meta.fm.mf_task_deadline) ? meta.fm.mf_task_deadline : null,
      completedAt: meta.fm.mf_task_completed_at || null,
      urgency,
      fm: meta.fm,
      item: raw,
    });
  }

  matched.sort((a, b) => {
    const rankDiff = (URGENCY_RANK[a.urgency.state] ?? 9) - (URGENCY_RANK[b.urgency.state] ?? 9);
    if (rankDiff !== 0) return rankDiff;
    if (a.deadline !== b.deadline) {
      if (!a.deadline) return 1;
      if (!b.deadline) return -1;
      if (a.deadline !== b.deadline) return a.deadline < b.deadline ? -1 : 1;
    }
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.stableId < b.stableId ? -1 : (a.stableId > b.stableId ? 1 : 0);
  });

  return matched;
}

function summarizeTaskChecklist(items = [], today = null, { dueSoonDays = DEFAULT_DUE_SOON_DAYS } = {}) {
  const all = filterTaskExtracts(items, { status: 'all', today, dueSoonDays });
  const open = all.filter(entry => entry.taskStatus === 'open');
  const completed = all.filter(entry => entry.taskStatus === 'done');
  const cancelled = all.filter(entry => entry.taskStatus === 'cancelled');
  const overdue = open.filter(entry => entry.urgency.state === 'overdue');
  const dueToday = open.filter(entry => entry.urgency.state === 'due_today');
  const dueSoon = open.filter(entry => entry.urgency.state === 'due_soon');
  const noDeadline = open.filter(entry => entry.urgency.state === 'no_deadline');

  return {
    today,
    counts: {
      total: all.length,
      open: open.length,
      completed: completed.length,
      cancelled: cancelled.length,
      overdue: overdue.length,
      dueToday: dueToday.length,
      dueSoon: dueSoon.length,
      noDeadline: noDeadline.length,
    },
    open,
    overdue,
    dueToday,
    dueSoon,
    completed,
  };
}

module.exports = {
  TASK_ROLE,
  TASK_STATUSES,
  DEFAULT_DUE_SOON_DAYS,
  isTaskExtract,
  normalizeTaskStatus,
  planTaskExtract,
  planPromoteToTask,
  planCompleteTask,
  planReopenTask,
  classifyTaskUrgency,
  excludeTaskExtracts,
  filterTaskExtracts,
  summarizeTaskChecklist,
};

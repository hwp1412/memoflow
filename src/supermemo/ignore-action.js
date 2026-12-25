'use strict';

// Explicit Ignore action pure logic.
//
// Design guarantees:
//   * Preserves original Markdown note content untouched (never deletes body).
//   * Writes `mf_extract_role: 'ignored'` and optional controlled queue removal
//     (`status: 'dismissed'` by default, which is a valid MF-US-1 non-review exit).
//   * NEVER pollutes scheduling fields: `mf_interval_days`, `interval`, `a_factor`,
//     `review_count`, `last_reviewed`, `mf_ideal_due`, `mf_not_before`, `priority`.
//   * Supports complete reversible restore back to the pre-ignore status & role.

const { isValidDateString } = require('../scheduling/dates.js');

const IGNORED_ROLE = 'ignored';
const IGNORE_REASON_MAX = 200;

const PROTECTED_SCHEDULING_FIELDS = Object.freeze([
  'mf_interval_days',
  'interval',
  'a_factor',
  'review_count',
  'last_reviewed',
  'mf_ideal_due',
  'mf_not_before',
  'priority',
  'mf_id',
  'mf_parent_id',
  'mf_root_id',
]);

const ALLOWED_RESTORE_STATUSES = Object.freeze(['active', 'pending', 'inbox', 'done', 'dismissed']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isIgnoredExtract(fm) {
  if (!isPlainObject(fm)) return false;
  return String(fm.mf_extract_role || '').trim().toLowerCase() === IGNORED_ROLE;
}

function snapshotProtectedFields(fm) {
  const out = {};
  for (const key of PROTECTED_SCHEDULING_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(fm, key)) {
      out[key] = fm[key];
    }
  }
  return out;
}

function applyFrontmatterPatch(fm, { patch = {}, removeKeys = [] } = {}) {
  const next = isPlainObject(fm) ? { ...fm } : {};
  for (const key of removeKeys) {
    delete next[key];
  }
  for (const [key, value] of Object.entries(patch)) {
    next[key] = value;
  }
  return next;
}

function planIgnoreExtract(
  fm,
  {
    today,
    reason = null,
    removeFromQueue = true,
  } = {},
) {
  if (!isPlainObject(fm)) {
    return { ok: false, code: 'E_FM_REQUIRED', message: '必须提供有效的 Frontmatter 对象。' };
  }
  if (fm.type !== 'extract' && fm.type !== 'source') {
    return {
      ok: false,
      code: 'E_UNSUPPORTED_TYPE',
      message: `仅支持对 source / extract 执行 Ignore 操作，当前类型为：${fm.type || '未知'}`,
    };
  }
  if (!isValidDateString(today)) {
    return { ok: false, code: 'E_TODAY_INVALID', message: 'today 必须为合法的 YYYY-MM-DD 本地日历日期。' };
  }
  if (isIgnoredExtract(fm)) {
    return {
      ok: true,
      noop: true,
      code: 'ALREADY_IGNORED',
      patch: {},
      removeKeys: [],
      nextFm: { ...fm },
      preservesBody: true,
      preservedSchedulingFields: snapshotProtectedFields(fm),
      explain: '该条目已处于忽略状态，无需重复写入。',
    };
  }

  let cleanReason = null;
  if (reason != null) {
    cleanReason = String(reason).trim();
    if (cleanReason.length > IGNORE_REASON_MAX) {
      return {
        ok: false,
        code: 'E_REASON_TOO_LONG',
        message: `忽略说明不能超过 ${IGNORE_REASON_MAX} 个字符。`,
      };
    }
    if (!cleanReason) cleanReason = null;
  }

  const prevStatus = typeof fm.status === 'string' && fm.status.trim() ? fm.status.trim() : 'active';
  const prevRole = typeof fm.mf_extract_role === 'string' && fm.mf_extract_role.trim()
    ? fm.mf_extract_role.trim()
    : null;

  const patch = {
    mf_extract_role: IGNORED_ROLE,
    mf_ignored_at: today,
    mf_ignored_prev_status: prevStatus,
  };
  const removeKeys = [];

  if (prevRole) {
    patch.mf_ignored_prev_role = prevRole;
  } else {
    removeKeys.push('mf_ignored_prev_role');
  }

  if (cleanReason) {
    patch.mf_ignored_reason = cleanReason;
  } else {
    removeKeys.push('mf_ignored_reason');
  }

  if (removeFromQueue) {
    patch.status = 'dismissed';
  }

  const nextFm = applyFrontmatterPatch(fm, { patch, removeKeys });

  return {
    ok: true,
    noop: false,
    patch,
    removeKeys,
    nextFm,
    preservesBody: true,
    removedFromQueue: Boolean(removeFromQueue),
    snapshot: {
      previousStatus: prevStatus,
      previousRole: prevRole,
      ignoredAt: today,
      reason: cleanReason,
    },
    preservedSchedulingFields: snapshotProtectedFields(nextFm),
    explain: removeFromQueue
      ? `已将条目设为忽略（mf_extract_role=ignored）并移出活跃队列（status=dismissed）；原文内容与间隔/评阅历史完整保留，可随时恢复。`
      : `已将条目设为忽略（mf_extract_role=ignored，保留原状态 ${prevStatus}）；原文内容与间隔/评阅历史完整保留，可随时恢复。`,
  };
}

function planRestoreIgnored(
  fm,
  {
    restoreStatus = null,
    restoreIdealDue = null,
  } = {},
) {
  if (!isPlainObject(fm)) {
    return { ok: false, code: 'E_FM_REQUIRED', message: '必须提供有效的 Frontmatter 对象。' };
  }
  if (!isIgnoredExtract(fm)) {
    return { ok: false, code: 'E_NOT_IGNORED', message: '当前条目并非忽略状态，无法执行恢复。' };
  }

  const fallbackStatus = typeof fm.mf_ignored_prev_status === 'string' && ALLOWED_RESTORE_STATUSES.includes(fm.mf_ignored_prev_status)
    ? fm.mf_ignored_prev_status
    : 'active';
  const targetStatus = restoreStatus == null ? fallbackStatus : String(restoreStatus).trim();
  if (!ALLOWED_RESTORE_STATUSES.includes(targetStatus)) {
    return {
      ok: false,
      code: 'E_RESTORE_STATUS_INVALID',
      message: `恢复目标状态不合法：${targetStatus}`,
    };
  }

  if (restoreIdealDue != null && !isValidDateString(restoreIdealDue)) {
    return {
      ok: false,
      code: 'E_RESTORE_DUE_INVALID',
      message: 'restoreIdealDue 必须为合法的 YYYY-MM-DD 日期。',
    };
  }

  const patch = { status: targetStatus };
  const removeKeys = [
    'mf_ignored_at',
    'mf_ignored_reason',
    'mf_ignored_prev_status',
    'mf_ignored_prev_role',
  ];

  const prevRole = typeof fm.mf_ignored_prev_role === 'string' && fm.mf_ignored_prev_role.trim()
    ? fm.mf_ignored_prev_role.trim()
    : null;
  if (prevRole && prevRole !== IGNORED_ROLE) {
    patch.mf_extract_role = prevRole;
  } else {
    removeKeys.push('mf_extract_role');
  }

  if (restoreIdealDue != null) {
    patch.mf_ideal_due = restoreIdealDue;
    patch.next_review = restoreIdealDue;
    if (Object.prototype.hasOwnProperty.call(fm, 'mf_not_before')) {
      patch.mf_not_before = null;
    }
  }

  const nextFm = applyFrontmatterPatch(fm, { patch, removeKeys });

  return {
    ok: true,
    noop: false,
    patch,
    removeKeys,
    nextFm,
    preservesBody: true,
    restoredStatus: targetStatus,
    restoredRole: prevRole && prevRole !== IGNORED_ROLE ? prevRole : null,
    preservedSchedulingFields: snapshotProtectedFields(nextFm),
    explain: `已从忽略状态完整恢复为 status=${targetStatus}${prevRole ? `、mf_extract_role=${prevRole}` : ''}；原有间隔、A-Factor 与评阅次数未受污染。`,
  };
}

function filterOutIgnored(items = []) {
  return (Array.isArray(items) ? items : []).filter(item => {
    const fm = item && item.fm ? item.fm : item;
    return !isIgnoredExtract(fm);
  });
}

function listIgnoredExtracts(items = []) {
  return (Array.isArray(items) ? items : []).filter(item => {
    const fm = item && item.fm ? item.fm : item;
    return isIgnoredExtract(fm);
  });
}

module.exports = {
  IGNORED_ROLE,
  IGNORE_REASON_MAX,
  PROTECTED_SCHEDULING_FIELDS,
  isIgnoredExtract,
  applyFrontmatterPatch,
  planIgnoreExtract,
  planRestoreIgnored,
  filterOutIgnored,
  listIgnoredExtracts,
};

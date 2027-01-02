'use strict';

// Shared MF-US-1 SPEC A6.2 ordering comparator and session candidate eligibility
// verifier used across queue construction, session restore, nextElement,
// _nextSessionTarget, queue-view, and review-view.
//
// Pure against caller-provided `app`/`plugin` metadata caches: never rebuilds
// the whole vault, never mutates frontmatter, and never scans with getFiles().

const { isValidDateString, calendarDayDifference, maxDate } = require('../scheduling/dates.js');
const { projectTopic } = require('./topic-projection.js');

const AGE_BONUS_PERIOD_DAYS = 7;
const AGE_BONUS_MAX = 20;

const TERMINAL_STATUSES = new Set(['done', 'dismissed', 'container', 'ignored']);

function toDateIsoOrNull(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().slice(0, 10);
  return isValidDateString(trimmed) ? trimmed : null;
}

function stableIdOf(item) {
  if (!item) return '';
  if (typeof item.stableId === 'string' && item.stableId) return item.stableId;
  if (typeof item.stable_id === 'string' && item.stable_id) return item.stable_id;
  const fm = item.fm || item;
  if (fm && typeof fm.mf_id === 'string' && fm.mf_id) return fm.mf_id;
  if (item.tfile?.path) return item.tfile.path;
  if (item.file?.path) return item.file.path;
  if (typeof item.path === 'string') return item.path;
  return '';
}

function effectiveDueOfItem(item) {
  if (typeof item?.effectiveDue === 'string' && isValidDateString(item.effectiveDue.slice(0, 10))) {
    return item.effectiveDue.slice(0, 10);
  }
  const fm = item?.fm || item || {};
  const ideal = toDateIsoOrNull(fm.mf_ideal_due) || toDateIsoOrNull(fm.next_review);
  const notBefore = fm.mf_not_before === 'null' ? null : toDateIsoOrNull(fm.mf_not_before);
  if (ideal && notBefore) return maxDate(ideal, notBefore);
  return notBefore || ideal || null;
}

function normalizePriority(item) {
  const raw = item?.priority ?? item?.fm?.priority;
  const num = Number(raw);
  if (!Number.isFinite(num)) return 50;
  return Math.max(1, Math.min(100, Math.round(num)));
}

function rankingKeysA62(item, todayIso) {
  const priority = normalizePriority(item);
  const effectiveDue = effectiveDueOfItem(item);
  const createdDate = toDateIsoOrNull(item?.createdDate ?? item?.fm?.date_added);
  const stableId = stableIdOf(item);
  let effectivePriority = Number.isInteger(item?.effectivePriority) ? item.effectivePriority : null;
  if (effectivePriority == null) {
    let overdueDays = 0;
    if (effectiveDue && isValidDateString(todayIso)) {
      overdueDays = Math.max(0, calendarDayDifference(todayIso, effectiveDue));
    }
    const ageBonus = Math.min(AGE_BONUS_MAX, Math.floor(overdueDays / AGE_BONUS_PERIOD_DAYS));
    effectivePriority = Math.max(1, priority - ageBonus);
  }
  return { effectivePriority, priority, effectiveDue, createdDate, stableId };
}

// SPEC A6.2 five-key total order:
//   1. effectivePriority asc
//   2. raw priority asc
//   3. effectiveDue asc (missing last)
//   4. createdDate asc (missing last)
//   5. stableId code-unit asc (locale free)
function compareTopicsA62(left, right, todayIso) {
  const a = rankingKeysA62(left, todayIso);
  const b = rankingKeysA62(right, todayIso);
  if (a.effectivePriority !== b.effectivePriority) return a.effectivePriority - b.effectivePriority;
  if (a.priority !== b.priority) return a.priority - b.priority;
  if (a.effectiveDue !== b.effectiveDue) {
    if (a.effectiveDue == null) return 1;
    if (b.effectiveDue == null) return -1;
    if (a.effectiveDue < b.effectiveDue) return -1;
    if (a.effectiveDue > b.effectiveDue) return 1;
  }
  if (a.createdDate !== b.createdDate) {
    if (a.createdDate == null) return 1;
    if (b.createdDate == null) return -1;
    if (a.createdDate < b.createdDate) return -1;
    if (a.createdDate > b.createdDate) return 1;
  }
  if (a.stableId === b.stableId) return 0;
  return a.stableId < b.stableId ? -1 : 1;
}

function resolveFileByIdOrPath({ path, stableId, plugin, app }) {
  const vault = app?.vault;
  if (!vault) return null;
  const wantedId = typeof stableId === 'string' && stableId.trim() ? stableId.trim().toLowerCase() : null;

  if (wantedId) {
    if (plugin?.identityIndex && typeof plugin.identityIndex.getPath === 'function') {
      const indexedPath = plugin.identityIndex.getPath(stableId);
      if (indexedPath) {
        const indexedFile = vault.getAbstractFileByPath?.(indexedPath);
        if (indexedFile) return indexedFile;
      }
    }
    if (typeof plugin?.getIRRows === 'function') {
      const rows = plugin.getIRRows() || [];
      const matches = rows.filter(row => row?.tfile && typeof row?.fm?.mf_id === 'string' && row.fm.mf_id.toLowerCase() === wantedId);
      if (matches.length === 1) return matches[0].tfile;
      if (matches.length > 1) return { __duplicate: true, paths: matches.map(m => m.tfile.path) };
    }
  }

  return path ? (vault.getAbstractFileByPath?.(path) || null) : null;
}

function countMatchingIdsInCache(plugin, mfId) {
  if (!mfId || typeof plugin?.getIRRows !== 'function') return 0;
  const wanted = String(mfId).toLowerCase();
  const rows = plugin.getIRRows() || [];
  let count = 0;
  for (const row of rows) {
    if (row?.fm && typeof row.fm.mf_id === 'string' && row.fm.mf_id.toLowerCase() === wanted) {
      count += 1;
      if (count > 1) return count;
    }
  }
  return count;
}

function isLegacyDue(fm, todayIso, todayDisplay, parseDateFn) {
  if (!fm || !fm.next_review) return true;
  if (typeof parseDateFn === 'function') {
    const parsed = parseDateFn(fm.next_review);
    if (parsed && isValidDateString(parsed)) return parsed <= todayIso;
    if (parsed instanceof Date && !Number.isNaN(parsed.getTime())) {
      const y = parsed.getFullYear();
      const m = String(parsed.getMonth() + 1).padStart(2, '0');
      const d = String(parsed.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}` <= todayIso;
    }
  }
  const iso = toDateIsoOrNull(fm.next_review);
  if (iso) return iso <= todayIso;
  if (todayDisplay && fm.next_review === todayDisplay) return true;
  return true;
}

function resolveSessionCandidate({
  path,
  meta = null,
  plugin = null,
  app = null,
  todayIso = null,
  todayDisplay = null,
  intent = 'daily',
  cardsReady = true,
  mode = 'unified',
  parseDateFn = null,
} = {}) {
  const effectiveApp = app || plugin?.app || null;
  const effectiveIntent = intent === 'explicit' ? 'explicit' : 'daily';
  const effectiveMode = mode || (typeof plugin?._mfUs1EffectiveMode === 'function' ? plugin._mfUs1EffectiveMode() : 'unified');
  const resolved = resolveFileByIdOrPath({
    path,
    stableId: meta?.stableId || null,
    plugin,
    app: effectiveApp,
  });

  if (resolved && resolved.__duplicate) {
    return {
      eligible: false,
      reason: 'E_DUPLICATE_TOPIC_ID',
      path,
      message: `跳过重复 ID 笔记（mf_id 冲突：${resolved.paths.slice(0, 2).join('、')}）`,
    };
  }
  const file = resolved;
  if (!file || (typeof file.path !== 'string')) {
    return {
      eligible: false,
      reason: 'E_FILE_MISSING',
      path,
      message: `跳过不存在的笔记：${path}`,
    };
  }

  const fm = effectiveApp?.metadataCache?.getFileCache?.(file)?.frontmatter || null;
  if (!fm || (fm.type !== 'source' && fm.type !== 'extract' && fm.type !== 'card')) {
    return {
      eligible: false,
      reason: 'E_NOT_IR_ITEM',
      path: file.path,
      file,
      message: `跳过非学习项：${file.basename || file.path}`,
    };
  }

  const mfId = typeof fm.mf_id === 'string' && fm.mf_id.trim() ? fm.mf_id.trim() : (meta?.stableId || null);
  if (mfId && countMatchingIdsInCache(plugin, mfId) > 1) {
    return {
      eligible: false,
      reason: 'E_DUPLICATE_TOPIC_ID',
      path: file.path,
      file,
      stableId: mfId,
      message: `跳过重复 ID 笔记：${file.basename || file.path}（E_DUPLICATE_TOPIC_ID）`,
    };
  }

  const status = String(fm.status || '').trim().toLowerCase();
  if (TERMINAL_STATUSES.has(status)) {
    return {
      eligible: false,
      reason: 'E_TOPIC_NOT_ACTIVE',
      path: file.path,
      file,
      stableId: mfId,
      message: `跳过不可读状态（${status}）：${file.basename || file.path}`,
    };
  }

  if (fm.type === 'card') {
    if (effectiveIntent === 'daily' && !cardsReady) {
      return {
        eligible: false,
        reason: 'E_CARDS_DISABLED',
        path: file.path,
        file,
        stableId: mfId,
        message: `跳过卡片（当前未启用混排）：${file.basename || file.path}`,
      };
    }
    if (effectiveIntent === 'daily' && (fm.last_reviewed === todayIso || (todayDisplay && fm.last_reviewed === todayDisplay))) {
      return {
        eligible: false,
        reason: 'E_REVIEWED_TODAY',
        path: file.path,
        file,
        stableId: mfId,
        message: `跳过今日已复习卡片：${file.basename || file.path}`,
      };
    }
    return {
      eligible: true,
      file,
      fm,
      path: file.path,
      type: 'card',
      stableId: mfId,
      effectiveDue: null,
      revision: Number.isInteger(fm.mf_revision) ? fm.mf_revision : null,
      readPoint: Number(meta?.readPoint) || Number(fm.read_point_line) || 0,
      intent: effectiveIntent,
    };
  }

  // Topics (source / extract)
  let projected = null;
  if (effectiveMode === 'unified') {
    projected = projectTopic({ tfile: file, fm }, { mode: 'unified' });
    if (!projected.writable) {
      return {
        eligible: false,
        reason: 'E_TOPIC_NOT_WRITABLE',
        path: file.path,
        file,
        stableId: mfId,
        blockers: projected.blockers,
        message: `跳过不可写主题（${(projected.blockers || []).join('/') || 'NOT_WRITABLE'}）：${file.basename || file.path}`,
      };
    }
  }

  const effectiveDue = projected?.effectiveDue || effectiveDueOfItem({ fm });
  const revision = Number.isInteger(projected?.revision)
    ? projected.revision
    : (Number.isInteger(fm.mf_revision) ? fm.mf_revision : null);

  if (effectiveIntent === 'daily') {
    if (fm.last_reviewed === todayIso || (todayDisplay && fm.last_reviewed === todayDisplay)) {
      return {
        eligible: false,
        reason: 'E_REVIEWED_TODAY',
        path: file.path,
        file,
        stableId: mfId,
        effectiveDue,
        revision,
        message: `跳过今日已评阅：${file.basename || file.path}`,
      };
    }
    if (effectiveMode === 'unified') {
      if (effectiveDue && todayIso && effectiveDue > todayIso) {
        return {
          eligible: false,
          reason: 'E_POSTPONED_OR_NOT_DUE',
          path: file.path,
          file,
          stableId: mfId,
          effectiveDue,
          revision,
          message: `跳过已延期/未到期主题：${file.basename || file.path}（最早可见日 ${effectiveDue}）`,
        };
      }
    } else if (todayIso && !isLegacyDue(fm, todayIso, todayDisplay, parseDateFn)) {
      return {
        eligible: false,
        reason: 'E_POSTPONED_OR_NOT_DUE',
        path: file.path,
        file,
        stableId: mfId,
        effectiveDue,
        revision,
        message: `跳过已延期/未到期主题：${file.basename || file.path}（${fm.next_review}）`,
      };
    }
  }

  return {
    eligible: true,
    file,
    fm,
    path: file.path,
    type: meta?.type || fm.type,
    stableId: mfId,
    rank: meta?.rank ?? null,
    effectiveDue,
    revision,
    readPoint: Number(meta?.readPoint) || Number(fm.read_point_line) || 0,
    intent: effectiveIntent,
  };
}

module.exports = {
  AGE_BONUS_PERIOD_DAYS,
  AGE_BONUS_MAX,
  TERMINAL_STATUSES,
  rankingKeysA62,
  compareTopicsA62,
  effectiveDueOfItem,
  resolveSessionCandidate,
};

'use strict';

// Host adapter for the three daily reading actions (HOST-ACTIONS-01):
// POSTPONE, MANUAL_SCHEDULE and SET_PRIORITY.
//
// Responsibilities, deliberately narrow:
//   * validate the user's parameters;
//   * build the MF-US-1 payload through the existing reading-action mapping
//     (`mapReadingAction`), so there is no second translation table;
//   * normalise the runtime/legacy outcome into something the UI can show
//     honestly (never a success message for conflict/uncertain/failed).
//
// It never writes Frontmatter and never computes scheduling itself: the actual
// write always happens behind the host scheduler service / Unified runtime.

const { mapReadingAction } = require('../scheduling/reading-integration.js');
const { isValidDateString } = require('../scheduling/dates.js');
const { applyEvent } = require('../scheduling/events.js');
const { SPEC_CONFIG } = require('../scheduling/constants.js');

// Host-facing names -> accepted reading-action map keys (reading-integration).
const MAP_ACTION = Object.freeze({
  postpone: 'postpone',
  schedule: 'manual-schedule',
  priority: 'set-priority',
});

const ACTION_KIND = Object.freeze({
  postpone: 'POSTPONE',
  schedule: 'MANUAL_SCHEDULE',
  priority: 'SET_PRIORITY',
});

const MAX_POSTPONE_DAYS = 3650;

function clampMessage(value) {
  return typeof value === 'string' ? value : null;
}

function validateParams(kind, params = {}) {
  if (kind === 'postpone') {
    const days = Number(params.days);
    if (!Number.isInteger(days) || days < 1 || days > MAX_POSTPONE_DAYS) {
      return { ok: false, code: 'E_POSTPONE_DAYS_INVALID', message: `延期天数必须是 1–${MAX_POSTPONE_DAYS} 的整数。` };
    }
    return { ok: true, value: { days } };
  }
  if (kind === 'schedule') {
    const idealDue = typeof params.idealDue === 'string' ? params.idealDue.trim() : '';
    if (!isValidDateString(idealDue)) {
      return { ok: false, code: 'E_MANUAL_DATE_INVALID', message: '手动排期需要一个合法的本地日历日期（YYYY-MM-DD）。' };
    }
    const reason = typeof params.reason === 'string' && params.reason.trim() ? params.reason.trim() : 'manual-schedule';
    return { ok: true, value: { idealDue, reason } };
  }
  if (kind === 'priority') {
    const priority = Number(params.priority);
    if (!Number.isInteger(priority) || priority < 1 || priority > 100) {
      return { ok: false, code: 'E_PRIORITY_INVALID', message: '优先级必须是 1–100 的整数。' };
    }
    return { ok: true, value: { priority } };
  }
  return { ok: false, code: 'E_ACTION_UNKNOWN', message: `未知的阅读操作：${kind}` };
}

// Reuses the accepted reading-action map so payloads cannot drift from the
// event contract enforced by reading-integration.js.
function buildEventPayload(kind, params = {}) {
  const validated = validateParams(kind, params);
  if (!validated.ok) return validated;
  let mapped;
  try {
    mapped = mapReadingAction({ action: MAP_ACTION[kind], ...validated.value });
  } catch (error) {
    return { ok: false, code: (error && error.code) || 'E_ACTION_MAPPING_FAILED', message: error && error.message };
  }
  return { ok: true, type: mapped.type, payload: mapped.payload ?? null, value: validated.value };
}

function afterOf(outcome) {
  const record = outcome && outcome.record;
  const audit = record && record.audit;
  return (audit && audit.after) || null;
}

function successMessage(kind, outcome) {
  const after = afterOf(outcome);
  if (kind === 'postpone') {
    if (after && after.notBefore) return `已延期 · 最早可展示 ${after.notBefore}（理想到期 ${after.idealDue} 不变）`;
    return '已延期。';
  }
  if (kind === 'schedule') {
    return after && after.idealDue ? `已排期至 ${after.idealDue}` : '已重新排期。';
  }
  if (kind === 'priority') {
    return after && Number.isFinite(Number(after.priority)) ? `优先级 → P${after.priority}` : '优先级已更新。';
  }
  return '已完成。';
}

const NO_OP_MESSAGES = Object.freeze({
  NO_LATER_THAN_EXISTING: '未进一步推迟：已有更晚的延期日期。',
  NO_LATER_THAN_IDEAL: '未进一步推迟：理想到期日晚于目标日期，行政延期不会产生可见变化。',
  NO_STATE_CHANGE: '没有需要修改的字段。',
  SESSION_ONLY: '该操作只影响会话，不改变调度。',
});

// Normalises the host outcome for the UI. `legacy` means the legacy writer ran
// (it already showed its own legacy notification), so the adapter must not add
// a second, differently-worded one.
function describeOutcome(kind, outcome) {
  if (!outcome || typeof outcome.status !== 'string') {
    return { status: 'legacy', message: null, reason: null, writesPerformed: null, confirmed: false, outcome: outcome ?? null };
  }
  const status = outcome.status;
  if (status === 'applied') {
    return { status, message: successMessage(kind, outcome), reason: null, writesPerformed: outcome.writesPerformed === true, confirmed: true, outcome };
  }
  if (status === 'duplicate') {
    return {
      status,
      message: '该操作此前已完成（重复提交，未再次写入）。',
      reason: outcome.reason || null,
      writesPerformed: false,
      confirmed: true,
      outcome,
    };
  }
  if (status === 'no-op') {
    return {
      status,
      message: NO_OP_MESSAGES[outcome.reason] || clampMessage(outcome.text) || '没有可见变化。',
      reason: outcome.reason || null,
      writesPerformed: false,
      confirmed: false,
      outcome,
    };
  }
  if (status === 'conflict') {
    if (outcome.reason === 'E_TOPIC_NOT_ACTIVE') {
      // MF-QA-08: a non-active topic is a state rejection, not an external edit.
      return {
        status,
        message: '写入被拒绝（E_TOPIC_NOT_ACTIVE）：笔记当前不是 active 状态（如 inbox / pending），此调度写入未执行。仅修改优先级不受影响。',
        reason: outcome.reason || null,
        writesPerformed: false,
        confirmed: false,
        outcome,
      };
    }
    return {
      status,
      message: `写入被拒绝（${outcome.reason || 'E_CONFLICT'}）：笔记可能已被外部修改，请刷新后重试。`,
      reason: outcome.reason || null,
      writesPerformed: false,
      confirmed: false,
      outcome,
    };
  }
  if (status === 'uncertain') {
    return {
      status,
      message: '写入结果尚未确认，请核对笔记内容后重试；不要重复点击。',
      reason: outcome.reason || null,
      writesPerformed: outcome.writesPerformed === true ? true : null,
      confirmed: false,
      outcome,
    };
  }
  if (status === 'requires-manual-recovery') {
    return {
      status,
      message: `需要人工核对（${outcome.reason || 'MANUAL_RECOVERY'}）：请检查该笔记的调度字段。`,
      reason: outcome.reason || null,
      writesPerformed: outcome.writesPerformed === true ? true : null,
      confirmed: false,
      outcome,
    };
  }
  return {
    status: status || 'failed',
    message: `操作失败（${outcome.reason || 'E_ACTION_FAILED'}）。`,
    reason: outcome.reason || null,
    writesPerformed: outcome.writesPerformed === true ? true : null,
    confirmed: false,
    outcome,
  };
}

function shouldRefreshUI(result) {
  return result.status === 'applied' || result.status === 'duplicate' || result.status === 'legacy';
}

function firstInteger(...values) {
  for (const value of values) {
    if (Number.isInteger(value)) return value;
  }
  return null;
}

function gradeDecision(overrides = {}) {
  const details = overrides.details || {};
  return {
    status: overrides.status || 'unknown',
    advance: overrides.advance === true,
    confirmed: overrides.confirmed === true,
    lockGrade: overrides.lockGrade === true,
    refreshBeforeRetry: overrides.refreshBeforeRetry === true,
    actionHint: overrides.actionHint || 'none',
    reason: overrides.reason ?? null,
    message: overrides.message ?? null,
    noticeTimeout: overrides.noticeTimeout ?? 9000,
    details: {
      action: details.action ?? 'ADVANCED',
      eventId: details.eventId ?? null,
      expectedRevision: Number.isInteger(details.expectedRevision) ? details.expectedRevision : null,
      currentRevision: Number.isInteger(details.currentRevision) ? details.currentRevision : null,
    },
    outcome: overrides.outcome ?? null,
  };
}

// Single authoritative resolver for reading-topic grade outcomes across the
// reading bar, PDF action bar, unified review view, and gradeCurrent().
// Only confirmed `applied` (or legacy boolean `true`) and verified same-event
// `duplicate` may advance / remove the topic from the active session.
function resolveGradeOutcome(rawOutcome, context = {}) {
  const action = context.action || 'ADVANCED';
  const expectedEventId = context.expectedEventId ?? null;
  const expectedRevision = firstInteger(context.expectedRevision);
  const currentRevision = firstInteger(context.currentRevision);
  const baseDetails = { action, eventId: expectedEventId, expectedRevision, currentRevision };

  if (rawOutcome === true) {
    return gradeDecision({
      status: 'applied',
      advance: true,
      confirmed: true,
      actionHint: 'none',
      details: baseDetails,
      outcome: rawOutcome,
    });
  }

  if (rawOutcome === undefined || rawOutcome === false) {
    return gradeDecision({
      status: 'cancelled',
      advance: false,
      confirmed: false,
      actionHint: 'none',
      details: baseDetails,
      outcome: rawOutcome ?? null,
    });
  }

  if (!rawOutcome || typeof rawOutcome !== 'object' || typeof rawOutcome.status !== 'string') {
    const isEmpty = rawOutcome == null;
    return gradeDecision({
      status: isEmpty ? 'empty' : 'unknown',
      advance: false,
      confirmed: false,
      actionHint: 'retry',
      reason: isEmpty ? 'E_EMPTY_GRADE_RESULT' : 'E_UNKNOWN_GRADE_RESULT',
      message: '评阅结果为空或未返回有效状态，未从学习队列移除，请核对后重试。',
      details: baseDetails,
      outcome: rawOutcome ?? null,
    });
  }

  const record = rawOutcome.record && typeof rawOutcome.record === 'object' ? rawOutcome.record : null;
  const resolvedAction = rawOutcome.action || rawOutcome.type || record?.type || action;
  const resolvedEventId = record?.eventId ?? rawOutcome.eventId ?? expectedEventId ?? rawOutcome.requestedEventId ?? null;
  const resolvedExpectedRev = firstInteger(rawOutcome.expectedRevision, record?.expectedRevision, expectedRevision);
  const resolvedCurrentRev = firstInteger(rawOutcome.currentRevision, rawOutcome.actualRevision, record?.actualRevision, currentRevision);
  const details = {
    action: resolvedAction,
    eventId: resolvedEventId,
    expectedRevision: resolvedExpectedRev,
    currentRevision: resolvedCurrentRev,
  };

  const status = rawOutcome.status;

  if (status === 'applied') {
    if (rawOutcome.persisted === false || rawOutcome.verified === false || rawOutcome.requiresManualRecovery === true) {
      return gradeDecision({
        status: 'uncertain',
        advance: false,
        confirmed: false,
        lockGrade: true,
        actionHint: 'verify-event',
        reason: rawOutcome.reason || 'E_WRITE_UNVERIFIED',
        message: `评阅写入结果尚未核实（${rawOutcome.reason || 'E_WRITE_UNVERIFIED'}）：已保留当前材料并暂时禁用再次评分，请先核对原事件与笔记状态，不要重复提交。`,
        noticeTimeout: 12000,
        details,
        outcome: rawOutcome,
      });
    }
    if (rawOutcome.writesPerformed === false && rawOutcome.verified !== true && rawOutcome.recovered !== true) {
      return gradeDecision({
        status: 'unknown',
        advance: false,
        confirmed: false,
        actionHint: 'retry',
        reason: rawOutcome.reason || 'E_WRITE_NOT_CONFIRMED',
        message: '评阅写入未获确认，未从学习队列移除，请重试。',
        details,
        outcome: rawOutcome,
      });
    }
    return gradeDecision({
      status: 'applied',
      advance: true,
      confirmed: true,
      actionHint: 'none',
      details,
      outcome: rawOutcome,
    });
  }

  if (status === 'duplicate') {
    const reqEventId = expectedEventId ?? rawOutcome.requestedEventId ?? null;
    const recordEventId = record?.eventId ?? rawOutcome.eventId ?? null;
    let verifiedSameEvent = true;

    if (rawOutcome.verified === false || rawOutcome.persisted === false) verifiedSameEvent = false;
    if (rawOutcome.eventId && record?.eventId && rawOutcome.eventId !== record.eventId) verifiedSameEvent = false;
    if (reqEventId && recordEventId && recordEventId !== reqEventId) verifiedSameEvent = false;
    if (reqEventId && !recordEventId) verifiedSameEvent = false;
    if (context.topicId && record?.topicId && String(record.topicId).toLowerCase() !== String(context.topicId).toLowerCase()) {
      verifiedSameEvent = false;
    }
    if (record?.type && resolvedAction && record.type !== resolvedAction) verifiedSameEvent = false;

    const hasAppliedProof = Boolean(
      record
      && record.status === 'applied'
      && Boolean(record.eventId)
      && record.result !== 'no-op'
      && record.result !== 'NO_STATE_CHANGE',
    );
    const hasExplicitVerifiedProof = rawOutcome.verified === true && (!reqEventId || recordEventId === reqEventId);

    if (verifiedSameEvent && (hasAppliedProof || hasExplicitVerifiedProof)) {
      return gradeDecision({
        status: 'duplicate',
        advance: true,
        confirmed: true,
        actionHint: 'none',
        message: '该评阅事件此前已确认生效，已继续下一项。',
        noticeTimeout: 5000,
        details,
        outcome: rawOutcome,
      });
    }

    return gradeDecision({
      status: 'uncertain',
      advance: false,
      confirmed: false,
      lockGrade: true,
      actionHint: 'verify-event',
      reason: rawOutcome.reason || 'E_DUPLICATE_UNVERIFIED',
      message: '收到重复评阅回执但无法核实原事件已成功写入，已保留当前材料并暂时禁用再次评分，请先核对状态。',
      noticeTimeout: 12000,
      details,
      outcome: rawOutcome,
    });
  }

  if (status === 'conflict') {
    const reason = rawOutcome.reason || 'E_CONFLICT';
    const expectedText = resolvedExpectedRev != null ? `v${resolvedExpectedRev}` : '未知';
    const currentText = resolvedCurrentRev != null ? `v${resolvedCurrentRev}` : '未知';
    const message = reason === 'E_TOPIC_NOT_ACTIVE'
      ? `评阅写入冲突（${reason}）：本次动作 ${resolvedAction}，期望版本 ${expectedText}，当前版本 ${currentText}；笔记当前不是 active 状态，未从队列移除，请刷新核对。`
      : `评阅写入冲突（${reason}）：本次动作 ${resolvedAction}，期望版本 ${expectedText}，当前版本 ${currentText}；笔记可能已被修改，已刷新并留在当前材料，请核对差异后重试。`;
    return gradeDecision({
      status: 'conflict',
      advance: false,
      confirmed: false,
      refreshBeforeRetry: true,
      actionHint: 'refresh-retry',
      reason,
      message,
      noticeTimeout: 10000,
      details,
      outcome: rawOutcome,
    });
  }

  if (status === 'failed') {
    const reason = rawOutcome.reason || 'E_GRADE_FAILED';
    return gradeDecision({
      status: 'failed',
      advance: false,
      confirmed: false,
      actionHint: 'retry',
      reason,
      message: `评阅写入失败（${reason}）：未从学习队列移除，请重试。`,
      noticeTimeout: 9000,
      details,
      outcome: rawOutcome,
    });
  }

  if (status === 'uncertain') {
    const reason = rawOutcome.reason || 'E_WRITE_UNCERTAIN';
    return gradeDecision({
      status: 'uncertain',
      advance: false,
      confirmed: false,
      lockGrade: true,
      actionHint: 'verify-event',
      reason,
      message: `评阅写入结果不确定（${reason}）：已保留当前材料并暂时禁用再次评分，请先核对原事件与笔记状态，不要重复提交。`,
      noticeTimeout: 12000,
      details,
      outcome: rawOutcome,
    });
  }

  if (status === 'requires-manual-recovery') {
    const reason = rawOutcome.reason || 'E_MANUAL_RECOVERY';
    return gradeDecision({
      status: 'requires-manual-recovery',
      advance: false,
      confirmed: false,
      actionHint: 'diagnose-recover',
      reason,
      message: `评阅需要人工核对与恢复（${reason}）：已保留当前材料，请打开状态诊断核对事件并执行恢复。`,
      noticeTimeout: 12000,
      details,
      outcome: rawOutcome,
    });
  }

  if (status === 'no-op') {
    const reason = rawOutcome.reason || 'NO_STATE_CHANGE';
    return gradeDecision({
      status: 'no-op',
      advance: false,
      confirmed: false,
      actionHint: 'none',
      reason,
      message: NO_OP_MESSAGES[reason] || '本次评阅未产生状态变化，已留在当前材料。',
      noticeTimeout: 7000,
      details,
      outcome: rawOutcome,
    });
  }

  return gradeDecision({
    status: 'unknown',
    advance: false,
    confirmed: false,
    actionHint: 'retry',
    reason: rawOutcome.reason || `E_UNKNOWN_STATUS_${status}`,
    message: `评阅返回未知状态（${status}）：已留在当前材料，请核对后重试。`,
    noticeTimeout: 9000,
    details,
    outcome: rawOutcome,
  });
}

function normalizePreviewNullable(value) {
  if (value === undefined || value === null || value === '' || value === 'null') return null;
  return String(value).trim();
}

// Compute exact next-due previews for ADVANCED, HOLD, and SOON by delegating
// directly to the core pure event transition (`applyEvent`) — zero duplicated
// scheduling formulas. Returns `null` when the note lacks valid MF-US-1 fields.
function previewReadingGradeActions(fm, todayIso, { config = SPEC_CONFIG } = {}) {
  if (!fm || typeof fm !== 'object') return null;
  if (!isValidDateString(todayIso)) return null;
  if (fm.type !== 'source' && fm.type !== 'extract') return null;
  if (String(fm.status || '').trim() !== 'active') return null;
  const mfId = typeof fm.mf_id === 'string' ? fm.mf_id.trim() : '';
  const idealDue = normalizePreviewNullable(fm.mf_ideal_due);
  const revision = Number(fm.mf_revision);
  const version = Number(fm.mf_scheduler_version);
  const intervalDays = Number(fm.mf_interval_days);
  const aFactor = Number(fm.a_factor);
  const reviewCount = Number(fm.review_count);
  const priority = Number(fm.priority);
  if (!mfId || !idealDue || !isValidDateString(idealDue)) return null;
  if (!Number.isInteger(revision) || revision < 0) return null;
  if (version !== 1) return null;
  if (!Number.isInteger(intervalDays) || intervalDays < 1) return null;
  if (!Number.isFinite(aFactor) || aFactor <= 0) return null;
  if (!Number.isInteger(reviewCount) || reviewCount < 0) return null;

  const topic = {
    mf_id: mfId,
    mf_parent_id: normalizePreviewNullable(fm.mf_parent_id),
    mf_root_id: normalizePreviewNullable(fm.mf_root_id),
    type: fm.type,
    status: 'active',
    priority: Number.isInteger(priority) && priority >= 1 && priority <= 100 ? priority : 50,
    mf_ideal_due: idealDue,
    mf_not_before: normalizePreviewNullable(fm.mf_not_before),
    mf_interval_days: intervalDays,
    a_factor: aFactor,
    review_count: reviewCount,
    last_reviewed: normalizePreviewNullable(fm.last_reviewed),
    mf_revision: revision,
    mf_scheduler_version: 1,
    mf_last_event_id: normalizePreviewNullable(fm.mf_last_event_id),
  };

  const out = {};
  for (const action of ['ADVANCED', 'HOLD', 'SOON']) {
    try {
      const ev = {
        eventId: '00000000-0000-4000-8000-000000000001',
        topicId: mfId,
        type: action,
        expectedRevision: revision,
        algorithmVersion: 1,
        calendarDate: todayIso,
      };
      const result = applyEvent(topic, ev, config, todayIso);
      const nextDue = result.topic.mf_ideal_due;
      const nextInterval = result.topic.mf_interval_days;
      const shortensInterval = nextInterval < intervalDays;
      let summary;
      if (action === 'ADVANCED') {
        summary = `推进 · 下次 ${nextDue}（+${nextInterval}天）`;
      } else if (action === 'HOLD') {
        summary = `保持 · 沿用 ${nextInterval} 天 · 下次 ${nextDue}`;
      } else {
        summary = shortensInterval
          ? `近期再读 · 下次 ${nextDue}（间隔将从 ${intervalDays} 天缩短为 ${nextInterval} 天）`
          : `近期再读 · 下次 ${nextDue}（+${nextInterval}天）`;
      }
      out[action] = {
        action,
        nextDue,
        previousInterval: intervalDays,
        nextInterval,
        shortensInterval,
        explainText: result.explain?.text || summary,
        summary,
      };
    } catch {
      return null;
    }
  }
  return out;
}

module.exports = {
  ACTION_KIND,
  MAX_POSTPONE_DAYS,
  validateParams,
  buildEventPayload,
  describeOutcome,
  shouldRefreshUI,
  resolveGradeOutcome,
  previewReadingGradeActions,
};

'use strict';

// Unified scheduling explainability:
// - Card explanation: due reason, last rating, FSRS difficulty/stability/retrievability, leech status
// - Topic explanation: bridges MF-US-1 src/scheduling/explain.js without duplicating formulas

const { explainSchedule: explainMfUs1Topic } = require('../scheduling/explain.js');
const { isValidDateString, calendarDayDifference, compareDate } = require('../scheduling/dates.js');
const { forgettingCurve, DEFAULT_LEECH_THRESHOLD } = require('../fsrs/fsrs-engine.js');

const RATING_LABELS = Object.freeze({
  again: '重来 (Again)',
  hard: '困难 (Hard)',
  good: '良好 (Good)',
  easy: '简单 (Easy)',
  advanced: '推进 (Advanced)',
  hold: '保持 (Hold)',
  soon: '近期再读 (Soon)',
  forget: '重置 (Forget)',
  undo: '撤销 (Undo)',
});

const SCHEDULER_LABELS = Object.freeze({
  'builtin-fsrs': '内置 FSRS',
  'spaced-repetition': 'Spaced Repetition 兼容模式',
  'mf-us-1': 'MF-US-1 统一增量阅读调度',
});

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function formatPct(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  return `${(Number(value) * 100).toFixed(1)}%`;
}

function difficultyLevel(d) {
  if (d == null || !Number.isFinite(d)) return '未知';
  if (d <= 3.5) return '较易';
  if (d <= 6.5) return '适中';
  if (d <= 8.2) return '偏难';
  return '高难';
}

function explainCard(cardState, {
  todayIso = null,
  lastEvent = null,
  scheduler = 'builtin-fsrs',
  algorithmVersion = null,
  desiredRetention = 0.9,
  leechThreshold = DEFAULT_LEECH_THRESHOLD,
} = {}) {
  const state = cardState && typeof cardState === 'object' ? cardState : {};
  const today = isValidDateString(todayIso) ? todayIso : new Date().toISOString().slice(0, 10);
  const cardStatus = String(state.state || 'new').toLowerCase();
  const isNew = cardStatus === 'new' || !(Number(state.reps) > 0) || !state.due;
  const due = isValidDateString(state.due) ? state.due : null;
  const lastReview = isValidDateString(state.lastReview) ? state.lastReview : (isValidDateString(lastEvent?.reviewDay) ? lastEvent.reviewDay : null);

  const stability = Number(state.stability) > 0 ? round4(Number(state.stability)) : null;
  const difficulty = Number(state.difficulty) > 0 ? round4(Number(state.difficulty)) : null;
  const reps = Math.max(0, Math.floor(Number(state.reps) || 0));
  const lapses = Math.max(0, Math.floor(Number(state.lapses) || 0));
  const scheduledDays = Math.max(0, Math.floor(Number(state.scheduledDays) || 0));
  const elapsedDays = lastReview && isValidDateString(lastReview)
    ? Math.max(0, calendarDayDifference(today, lastReview))
    : Math.max(0, Math.floor(Number(state.elapsedDays) || 0));

  const retrievability = isNew
    ? 1
    : (stability != null ? round4(forgettingCurve(elapsedDays, stability)) : null);

  const threshold = Math.max(2, Math.floor(Number(leechThreshold) || DEFAULT_LEECH_THRESHOLD));
  const isLeech = lapses >= threshold;

  let dueReasonCode = 'new';
  let dueReasonText = '新卡片，尚未完成首次复习，等待加入学习队列。';
  let daysDelta = 0;

  if (!isNew && due) {
    daysDelta = calendarDayDifference(today, due); // >0 overdue, 0 today, <0 future
    if (cardStatus === 'learning' || cardStatus === 'relearning') {
      dueReasonCode = cardStatus;
      if (daysDelta > 0) {
        dueReasonText = `处于${cardStatus === 'learning' ? '学习' : '重学'}阶段且已逾期 ${daysDelta} 天（到期日 ${due}），需要尽快巩固。`;
      } else if (daysDelta === 0) {
        dueReasonText = `处于${cardStatus === 'learning' ? '学习' : '重学'}阶段，今日（${due}）到期。`;
      } else {
        dueReasonText = `处于${cardStatus === 'learning' ? '学习' : '重学'}阶段，计划于 ${due}（${Math.abs(daysDelta)} 天后）再次巩固。`;
      }
    } else if (daysDelta > 0) {
      dueReasonCode = 'overdue';
      dueReasonText = `已逾期 ${daysDelta} 天（原到期日 ${due}），当前估算回忆概率已下降。`;
    } else if (daysDelta === 0) {
      dueReasonCode = 'due-today';
      dueReasonText = `今日（${due}）正好达到目标留存率 ${Math.round(desiredRetention * 100)}% 对应的复习时间点。`;
    } else {
      dueReasonCode = 'scheduled';
      dueReasonText = `尚未到期，距离下次复习（${due}）还有 ${Math.abs(daysDelta)} 天。`;
    }
  } else if (!isNew && !due) {
    dueReasonCode = 'unscheduled';
    dueReasonText = '已有复习记录但缺少到期日，建议重新评分或执行迁移修复。';
  }

  const lastRatingCode = lastEvent && lastEvent.rating ? String(lastEvent.rating).toLowerCase() : null;
  const lastRatingLabel = lastRatingCode ? (RATING_LABELS[lastRatingCode] || lastRatingCode) : null;
  const resolvedScheduler = SCHEDULER_LABELS[scheduler] ? scheduler : 'builtin-fsrs';
  const resolvedVersion = algorithmVersion || state.algorithmVersion || (resolvedScheduler === 'builtin-fsrs' ? 'fsrs-5.1' : 'sr-compat');

  const lines = [
    `调度引擎：${SCHEDULER_LABELS[resolvedScheduler]}（${resolvedVersion}）。`,
    `到期原因：${dueReasonText}`,
  ];

  if (lastRatingLabel) {
    lines.push(`上次评分：${lastRatingLabel}${lastReview ? `（${lastReview}）` : ''}；累计复习 ${reps} 次，遗忘 ${lapses} 次。`);
  } else if (lastReview) {
    lines.push(`上次复习：${lastReview}；累计复习 ${reps} 次，遗忘 ${lapses} 次。`);
  } else {
    lines.push(`累计复习 ${reps} 次，遗忘 ${lapses} 次。`);
  }

  if (resolvedScheduler === 'builtin-fsrs') {
    const dPart = difficulty != null ? `难度 D=${difficulty.toFixed(2)}（${difficultyLevel(difficulty)}）` : '难度 D=未初始化';
    const sPart = stability != null ? `稳定度 S=${stability.toFixed(2)} 天` : '稳定度 S=未初始化';
    const rPart = retrievability != null ? `当前可提取度 R=${formatPct(retrievability)}` : '当前可提取度 R=—';
    lines.push(`记忆参数：${dPart}；${sPart}；${rPart}（已过 ${elapsedDays} 天，计划间隔 ${scheduledDays} 天）。`);
  } else {
    lines.push(`SR 兼容状态：计划间隔 ${scheduledDays} 天，已过 ${elapsedDays} 天。`);
  }

  if (isLeech) {
    lines.push(`顽固错题提示：遗忘次数已达 ${lapses} 次（阈值 ${threshold}），建议回溯来源摘录拆分或重写卡片。`);
  }

  return {
    entityKind: 'card',
    scheduler: resolvedScheduler,
    algorithmVersion: resolvedVersion,
    text: lines.join('\n'),
    data: {
      state: cardStatus,
      due,
      lastReview,
      dueReasonCode,
      dueReasonText,
      daysOverdue: Math.max(0, daysDelta),
      daysUntilDue: Math.max(0, -daysDelta),
      lastRating: lastRatingCode,
      lastRatingLabel,
      difficulty,
      difficultyLevel: difficultyLevel(difficulty),
      stability,
      retrievability,
      elapsedDays,
      scheduledDays,
      reps,
      lapses,
      isLeech,
      leechThreshold: threshold,
    },
  };
}

function canUseMfUs1Explainer(topic) {
  return Boolean(
    topic
    && typeof topic === 'object'
    && (topic.type === 'source' || topic.type === 'extract')
    && Number.isInteger(topic.priority) && topic.priority >= 1 && topic.priority <= 100
    && Number.isInteger(topic.mf_interval_days) && topic.mf_interval_days >= 1
    && Number.isFinite(Number(topic.a_factor)) && Number(topic.a_factor) >= 1.1 && Number(topic.a_factor) <= 3.0
    && isValidDateString(topic.mf_ideal_due)
    && (topic.mf_not_before == null || isValidDateString(topic.mf_not_before))
    && Number.isInteger(topic.review_count) && topic.review_count >= 0
    && typeof topic.mf_id === 'string' && topic.mf_id.length > 0
  );
}

function explainTopic(topic, { config = undefined, todayIso = null, lastEvent = null } = {}) {
  const raw = topic && topic.fm ? topic.fm : topic;
  const today = isValidDateString(todayIso) ? todayIso : new Date().toISOString().slice(0, 10);

  if (canUseMfUs1Explainer(raw)) {
    // Bridge directly to the canonical MF-US-1 pure explainer.
    const normalizedTopic = {
      status: 'active',
      mf_scheduler_version: 1,
      mf_revision: 1,
      ...raw,
      mf_not_before: raw.mf_not_before === 'null' ? null : (raw.mf_not_before ?? null),
    };
    const base = explainMfUs1Topic(normalizedTopic, config);
    const effective = base.data.effectiveDue;
    const ideal = base.data.idealDue;
    const effCmp = compareDate(effective, today);
    const idealCmp = compareDate(ideal, today);

    let dueReasonCode = 'scheduled';
    let dueReasonText = `尚未到期，最早可处理日期为 ${effective}。`;
    if (effCmp < 0) {
      const overdue = calendarDayDifference(today, effective);
      dueReasonCode = 'overdue';
      dueReasonText = `已逾期 ${overdue} 天（Effective Due ${effective}，理想到期 ${ideal}）。`;
    } else if (effCmp === 0) {
      dueReasonCode = 'due-today';
      dueReasonText = base.data.notBeforeApplies
        ? `行政延期至今日（${effective}）恢复可见（原理想到期 ${ideal}）。`
        : `今日（${effective}）理想到期。`;
    } else if (idealCmp <= 0 && base.data.notBeforeApplies) {
      dueReasonCode = 'postponed';
      dueReasonText = `理想到期日为 ${ideal}，但因行政延期（mf_not_before=${base.data.notBefore}）暂不展示，将于 ${effective} 恢复可见。`;
    }

    const lastRatingCode = lastEvent && lastEvent.rating ? String(lastEvent.rating).toLowerCase() : null;
    const lastRatingLabel = lastRatingCode ? (RATING_LABELS[lastRatingCode] || lastRatingCode) : null;
    const extraLines = [`当前到期状态：${dueReasonText}`];
    if (lastRatingLabel) {
      extraLines.push(`最近记录：${lastRatingLabel}${lastEvent.reviewDay ? `（${lastEvent.reviewDay}）` : ''}。`);
    }

    return {
      entityKind: 'topic',
      scheduler: 'mf-us-1',
      algorithmVersion: `mf-us-1-v${normalizedTopic.mf_scheduler_version || 1}`,
      text: `${base.text}\n${extraLines.join('\n')}`,
      data: {
        ...base.data,
        dueReasonCode,
        dueReasonText,
        lastRating: lastRatingCode,
        lastRatingLabel,
      },
    };
  }

  // Fallback for legacy or partially migrated topics without crashing.
  const priority = Number.isFinite(Number(raw?.priority)) ? Number(raw.priority) : null;
  const interval = Number.isFinite(Number(raw?.interval ?? raw?.mf_interval_days)) ? Number(raw?.interval ?? raw?.mf_interval_days) : null;
  const aFactor = Number.isFinite(Number(raw?.a_factor)) ? Number(raw.a_factor) : null;
  const nextReview = raw?.mf_ideal_due || raw?.next_review || null;
  const dueReasonCode = nextReview ? 'legacy-scheduled' : 'unscheduled';
  const dueReasonText = nextReview
    ? `旧版排期字段 next_review=${nextReview}（尚未迁移至 MF-US-1 双日期模型）。`
    : '尚未排期的新阅读素材。';

  return {
    entityKind: 'topic',
    scheduler: 'mf-us-1',
    algorithmVersion: 'legacy-fallback',
    text: [
      `阅读主题（${raw?.type || 'topic'}）：${dueReasonText}`,
      `优先级：${priority != null ? `P${priority}` : '未设置'}；间隔：${interval != null ? `${interval} 天` : '未设置'}；A-Factor：${aFactor != null ? aFactor : '未设置'}。`,
    ].join('\n'),
    data: {
      priority,
      type: raw?.type || 'topic',
      currentIntervalDays: interval,
      aFactor,
      idealDue: isValidDateString(raw?.mf_ideal_due) ? raw.mf_ideal_due : null,
      notBefore: isValidDateString(raw?.mf_not_before) ? raw.mf_not_before : null,
      effectiveDue: isValidDateString(nextReview) ? nextReview : null,
      notBeforeApplies: false,
      dueReasonCode,
      dueReasonText,
      lastRating: lastEvent?.rating || null,
      lastRatingLabel: lastEvent?.rating ? (RATING_LABELS[lastEvent.rating] || lastEvent.rating) : null,
    },
  };
}

function explainEntity(entity, options = {}) {
  const kind = options.entityKind
    || entity?.entityKind
    || (entity?.type === 'card' || entity?.fm?.type === 'card' ? 'card' : 'topic');
  if (kind === 'card') return explainCard(entity, options);
  return explainTopic(entity, options);
}

function explainReviewEvent(event) {
  if (!event || typeof event !== 'object') return '';
  if (event.explain && typeof event.explain === 'string' && event.explain.trim()) {
    return event.explain.trim();
  }
  const ratingLabel = RATING_LABELS[String(event.rating || '').toLowerCase()] || String(event.rating || '未知');
  const nextDue = event.nextState?.due || event.nextState?.mf_ideal_due || null;
  const nextInterval = event.nextState?.scheduledDays ?? event.nextState?.mf_interval_days ?? null;
  const parts = [
    event.entityKind === 'card' ? '卡片复习' : '主题评阅',
    `评分 ${ratingLabel}`,
  ];
  if (nextInterval != null) parts.push(`下次间隔 ${nextInterval} 天`);
  if (nextDue) parts.push(`到期 ${nextDue}`);
  return `${parts.join('，')}。`;
}

module.exports = {
  RATING_LABELS,
  SCHEDULER_LABELS,
  explainCard,
  explainTopic,
  explainEntity,
  explainReviewEvent,
};

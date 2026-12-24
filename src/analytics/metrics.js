'use strict';

// Pure analytics engine for MemoFlow:
// - True Retention (excluding new/learning cards) & Accuracy (Again vs Hard/Good/Easy)
// - 90/365-day study heatmap data model (DST-immune calendar arithmetic)
// - Unified Topic + Card 7-day workload forecast (separating ideal due vs administrative postponement)
// - Leech summary & trend statistics

const {
  isValidDateString,
  assertDateString,
  addCalendarDays,
  calendarDayDifference,
  compareDate,
  toDayNumber,
  maxDate,
} = require('../scheduling/dates.js');
const dateCore = require('../../date-core.js');

const CARD_GRADED_RATINGS = new Set(['again', 'hard', 'good', 'easy']);
const PASS_RATINGS = new Set(['hard', 'good', 'easy']);
const DONE_STATUSES = new Set(['done', 'container', 'dismissed']);
const DEFAULT_LEECH_THRESHOLD = 8;
const MATURE_INTERVAL_DAYS = 21;

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function weekdayFromDayIso(dayIso) {
  // 1970-01-01 (dayNumber 0) was Thursday (4). Returns 0=Sun..6=Sat.
  const dn = toDayNumber(dayIso);
  return (((dn + 4) % 7) + 7) % 7;
}

function filterActiveEvents(events, { fromDay = null, toDay = null, entityKind = null } = {}) {
  const list = Array.isArray(events) ? events : [];
  return list.filter(ev => {
    if (!ev || typeof ev !== 'object') return false;
    if (ev.undoneByEventId != null) return false;
    if (ev.eventType === 'undo' || ev.rating === 'undo') return false;
    if (fromDay && ev.reviewDay && ev.reviewDay < fromDay) return false;
    if (toDay && ev.reviewDay && ev.reviewDay > toDay) return false;
    if (entityKind && entityKind !== 'all' && ev.entityKind !== entityKind) return false;
    return true;
  });
}

function isGraduatedReviewEvent(event) {
  const prev = event && event.previousState;
  if (!prev || typeof prev !== 'object') return false;
  const state = typeof prev.state === 'string' ? prev.state.toLowerCase() : '';
  if (state === 'new' || state === 'learning' || state === 'relearning') return false;
  if (state === 'review') return true;
  // Legacy fallback if state string was omitted on an imported event:
  const reps = Number(prev.reps);
  const interval = Number(prev.scheduledDays ?? prev.interval ?? 0);
  return Number.isFinite(reps) && reps > 0 && Number.isFinite(interval) && interval >= 1;
}

function computeRetentionMetrics(events, { fromDay = null, toDay = null, matureThresholdDays = MATURE_INTERVAL_DAYS } = {}) {
  const activeCardEvents = filterActiveEvents(events, { fromDay, toDay, entityKind: 'card' })
    .filter(ev => CARD_GRADED_RATINGS.has(String(ev.rating || '').toLowerCase()));

  const counts = { again: 0, hard: 0, good: 0, easy: 0, passed: 0 };
  let trPassed = 0;
  let trFailed = 0;
  let excludedCount = 0;
  let maturePassed = 0;
  let matureFailed = 0;
  let youngPassed = 0;
  let youngFailed = 0;

  for (const ev of activeCardEvents) {
    const rating = String(ev.rating).toLowerCase();
    counts[rating] += 1;
    const isPass = PASS_RATINGS.has(rating);
    if (isPass) counts.passed += 1;

    if (!isGraduatedReviewEvent(ev)) {
      excludedCount += 1;
      continue;
    }

    if (isPass) trPassed += 1;
    else trFailed += 1;

    const prevInterval = Number(ev.previousState?.scheduledDays ?? ev.previousState?.interval ?? 0);
    if (Number.isFinite(prevInterval) && prevInterval >= matureThresholdDays) {
      if (isPass) maturePassed += 1;
      else matureFailed += 1;
    } else {
      if (isPass) youngPassed += 1;
      else youngFailed += 1;
    }
  }

  const totalReviews = activeCardEvents.length;
  const trTotal = trPassed + trFailed;
  const matureTotal = maturePassed + matureFailed;
  const youngTotal = youngPassed + youngFailed;

  const rate = (num, den) => (den > 0 ? round4(num / den) : null);

  return {
    totalReviews,
    counts,
    rates: {
      accuracy: rate(counts.passed, totalReviews),
      again: rate(counts.again, totalReviews),
      hard: rate(counts.hard, totalReviews),
      good: rate(counts.good, totalReviews),
      easy: rate(counts.easy, totalReviews),
    },
    trueRetention: {
      rate: rate(trPassed, trTotal),
      passed: trPassed,
      failed: trFailed,
      total: trTotal,
      excludedCount,
      mature: {
        rate: rate(maturePassed, matureTotal),
        passed: maturePassed,
        failed: matureFailed,
        total: matureTotal,
      },
      young: {
        rate: rate(youngPassed, youngTotal),
        passed: youngPassed,
        failed: youngFailed,
        total: youngTotal,
      },
    },
  };
}

function intensityLevel(count, maxCount) {
  if (!count || count <= 0) return 0;
  if (maxCount <= 4) return Math.min(4, count);
  const ratio = count / maxCount;
  if (ratio <= 0.25) return 1;
  if (ratio <= 0.5) return 2;
  if (ratio <= 0.75) return 3;
  return 4;
}

function buildHeatmap(events, { todayIso, days = 90, entityKind = 'all' } = {}) {
  assertDateString(todayIso, 'todayIso');
  const windowDays = Math.min(366, Math.max(1, Math.floor(Number(days) || 90)));
  const startDate = addCalendarDays(todayIso, -(windowDays - 1));
  const active = filterActiveEvents(events, { fromDay: startDate, toDay: todayIso, entityKind });

  const byDay = new Map();
  for (const ev of active) {
    if (!isValidDateString(ev.reviewDay)) continue;
    let bucket = byDay.get(ev.reviewDay);
    if (!bucket) {
      bucket = { count: 0, cardCount: 0, topicCount: 0, durationMs: 0 };
      byDay.set(ev.reviewDay, bucket);
    }
    bucket.count += 1;
    if (ev.entityKind === 'card') bucket.cardCount += 1;
    else if (ev.entityKind === 'topic') bucket.topicCount += 1;
    bucket.durationMs += Math.max(0, Number(ev.durationMs) || 0);
  }

  let maxDailyCount = 0;
  for (const bucket of byDay.values()) {
    if (bucket.count > maxDailyCount) maxDailyCount = bucket.count;
  }

  const cells = [];
  let totalReviews = 0;
  let activeDays = 0;
  let longestStreak = 0;
  let runningStreak = 0;

  for (let i = 0; i < windowDays; i += 1) {
    const date = addCalendarDays(startDate, i);
    const bucket = byDay.get(date) || { count: 0, cardCount: 0, topicCount: 0, durationMs: 0 };
    totalReviews += bucket.count;
    if (bucket.count > 0) {
      activeDays += 1;
      runningStreak += 1;
      if (runningStreak > longestStreak) longestStreak = runningStreak;
    } else {
      runningStreak = 0;
    }
    cells.push({
      date,
      weekday: weekdayFromDayIso(date),
      count: bucket.count,
      cardCount: bucket.cardCount,
      topicCount: bucket.topicCount,
      durationMs: bucket.durationMs,
      level: intensityLevel(bucket.count, maxDailyCount),
      isToday: date === todayIso,
    });
  }

  // Current streak ending today (or yesterday if today has 0 so far).
  let currentStreak = 0;
  let cursor = cells.length - 1;
  if (cursor >= 0 && cells[cursor].count === 0) cursor -= 1;
  while (cursor >= 0 && cells[cursor].count > 0) {
    currentStreak += 1;
    cursor -= 1;
  }

  // Group into calendar weeks (Sunday=0..Saturday=6) for grid UI.
  const weeks = [];
  if (cells.length) {
    let week = new Array(cells[0].weekday).fill(null);
    for (const cell of cells) {
      week.push(cell);
      if (week.length === 7) {
        weeks.push(week);
        week = [];
      }
    }
    if (week.length > 0) {
      while (week.length < 7) week.push(null);
      weeks.push(week);
    }
  }

  return {
    days: windowDays,
    startDate,
    endDate: todayIso,
    totalReviews,
    activeDays,
    maxDailyCount,
    currentStreak,
    longestStreak,
    cells,
    weeks,
  };
}

function normalizeIsoFromTopicField(value, dateFormat) {
  if (value == null || value === '' || value === 'null') return null;
  if (typeof value === 'string' && isValidDateString(value.trim())) return value.trim();
  const parsed = dateCore.parseDate(value, dateCore.normalizeDateFormat(dateFormat));
  if (!parsed) return null;
  return dateCore.formatDate(parsed, 'YYYY-MM-DD');
}

function extractTopicForecastEntry(rawTopic, { mode = 'unified', dateFormat = 'YYYY-MM-DD', sourceMinutes = 10, extractMinutes = 5 } = {}) {
  const fm = rawTopic && rawTopic.fm ? rawTopic.fm : rawTopic;
  if (!fm || typeof fm !== 'object') return null;
  if (fm.type !== 'source' && fm.type !== 'extract') return null;
  if (DONE_STATUSES.has(fm.status)) return null;

  const hasMfIdeal = typeof fm.mf_ideal_due === 'string' && isValidDateString(fm.mf_ideal_due.trim());
  const useUnified = mode === 'unified' || hasMfIdeal;
  let idealDue = null;
  let notBefore = null;

  if (useUnified && hasMfIdeal) {
    idealDue = fm.mf_ideal_due.trim();
    if (typeof fm.mf_not_before === 'string' && fm.mf_not_before !== 'null' && isValidDateString(fm.mf_not_before.trim())) {
      notBefore = fm.mf_not_before.trim();
    }
  } else if (mode !== 'unified') {
    idealDue = normalizeIsoFromTopicField(fm.next_review, dateFormat);
  } else {
    // Unified mode ignores unmigrated topics without mf_ideal_due unless next_review fallback is explicitly requested.
    return null;
  }

  if (!idealDue) return null;
  const effectiveDue = notBefore ? maxDate(idealDue, notBefore) : idealDue;
  const isPostponed = Boolean(notBefore && compareDate(notBefore, idealDue) > 0);
  const customMin = Number(fm.estimated_minutes);
  const estimatedMinutes = Number.isFinite(customMin) && customMin >= 1 && customMin <= 120
    ? Math.round(customMin)
    : (fm.type === 'source' ? sourceMinutes : extractMinutes);

  return {
    type: fm.type,
    idealDue,
    notBefore,
    effectiveDue,
    isPostponed,
    estimatedMinutes,
  };
}

function normalizeCardEntries(cards) {
  if (!cards) return [];
  if (Array.isArray(cards)) return cards.filter(Boolean);
  if (typeof cards === 'object') {
    return Object.entries(cards).map(([cardId, state]) => ({
      cardId,
      ...(state && typeof state === 'object' ? state : {}),
    }));
  }
  return [];
}

function buildUnifiedForecast({
  topics = [],
  cards = [],
  todayIso,
  days = 7,
  mode = 'unified',
  dateFormat = 'YYYY-MM-DD',
  includeNewCards = false,
  dailyBudgetMinutes = 30,
  cardEstimatedMinutes = 0.5,
  sourceMinutes = 10,
  extractMinutes = 5,
} = {}) {
  assertDateString(todayIso, 'todayIso');
  const windowDays = Math.min(366, Math.max(1, Math.floor(Number(days) || 7)));
  const dates = [];
  for (let i = 0; i < windowDays; i += 1) dates.push(addCalendarDays(todayIso, i));
  const indexByDate = new Map(dates.map((d, idx) => [d, idx]));
  const weekdayLabels = ['日', '一', '二', '三', '四', '五', '六'];

  const dayRows = dates.map((date, idx) => ({
    date,
    label: idx === 0 ? '今天' : `周${weekdayLabels[weekdayFromDayIso(date)]}`,
    shortLabel: idx === 0 ? '今天' : `周${weekdayLabels[weekdayFromDayIso(date)]}`,
    isToday: idx === 0,
    topicIdealDue: 0,
    topicIdealOverdue: 0,
    topicEffectiveDue: 0,
    topicEffectiveOverdue: 0,
    topicPostponedDue: 0,
    topicAvailableCount: 0,
    topicIdealTotalCount: 0,
    topicEstimatedMinutes: 0,
    cardDue: 0,
    cardOverdue: 0,
    cardNew: 0,
    cardTotalCount: 0,
    cardEstimatedMinutes: 0,
    count: 0, // effective combined workload (topics effective + cards)
    idealCount: 0, // ideal combined workload (topics ideal + cards)
    estimatedMinutes: 0,
    budgetMinutes: dailyBudgetMinutes,
    overloadMinutes: 0,
  }));

  const totals = {
    mode,
    topicIdealDue: 0,
    topicEffectiveDue: 0,
    topicIdealBacklog: 0,
    topicEffectiveBacklog: 0,
    topicPostponedDueInWindow: 0,
    topicPostponedHidden: 0,
    cardDueInWindow: 0,
    cardOverdue: 0,
    cardNew: 0,
    combinedEffectiveTotal: 0,
    combinedIdealTotal: 0,
    estimatedMinutes: 0,
    overloadedDays: 0,
  };

  for (const rawTopic of Array.isArray(topics) ? topics : []) {
    const entry = extractTopicForecastEntry(rawTopic, { mode, dateFormat, sourceMinutes, extractMinutes });
    if (!entry) continue;

    const idealCmp = compareDate(entry.idealDue, todayIso);
    const effCmp = compareDate(entry.effectiveDue, todayIso);

    if (idealCmp < 0) {
      totals.topicIdealBacklog += 1;
      dayRows[0].topicIdealOverdue += 1;
    } else {
      const idealIdx = indexByDate.get(entry.idealDue);
      if (idealIdx !== undefined) dayRows[idealIdx].topicIdealDue += 1;
    }

    if (idealCmp <= 0 && effCmp > 0) {
      totals.topicPostponedHidden += 1;
    }

    if (effCmp < 0) {
      totals.topicEffectiveBacklog += 1;
      dayRows[0].topicEffectiveOverdue += 1;
      dayRows[0].topicEstimatedMinutes += entry.estimatedMinutes;
    } else {
      const effIdx = indexByDate.get(entry.effectiveDue);
      if (effIdx !== undefined) {
        dayRows[effIdx].topicEffectiveDue += 1;
        dayRows[effIdx].topicEstimatedMinutes += entry.estimatedMinutes;
        if (entry.isPostponed) dayRows[effIdx].topicPostponedDue += 1;
      }
    }
  }

  for (const card of normalizeCardEntries(cards)) {
    if (DONE_STATUSES.has(card.status)) continue;
    const isNew = card.state === 'new' || !card.due;
    if (isNew) {
      if (includeNewCards) {
        dayRows[0].cardNew += 1;
        totals.cardNew += 1;
      }
      continue;
    }
    if (!isValidDateString(card.due)) continue;
    const cmp = compareDate(card.due, todayIso);
    if (cmp < 0) {
      dayRows[0].cardOverdue += 1;
      totals.cardOverdue += 1;
    } else {
      const idx = indexByDate.get(card.due);
      if (idx !== undefined) dayRows[idx].cardDue += 1;
    }
  }

  for (const row of dayRows) {
    row.topicAvailableCount = row.topicEffectiveDue + row.topicEffectiveOverdue;
    row.topicIdealTotalCount = row.topicIdealDue + row.topicIdealOverdue;
    row.cardTotalCount = row.cardDue + row.cardOverdue + row.cardNew;
    row.cardEstimatedMinutes = Math.round(row.cardTotalCount * cardEstimatedMinutes * 10) / 10;
    row.count = row.topicAvailableCount + row.cardTotalCount;
    row.idealCount = row.topicIdealTotalCount + row.cardTotalCount;
    row.estimatedMinutes = Math.round((row.topicEstimatedMinutes + row.cardEstimatedMinutes) * 10) / 10;
    row.overloadMinutes = Math.max(0, Math.round((row.estimatedMinutes - row.budgetMinutes) * 10) / 10);

    totals.topicIdealDue += row.topicIdealDue;
    totals.topicEffectiveDue += row.topicEffectiveDue;
    totals.topicPostponedDueInWindow += row.topicPostponedDue;
    totals.cardDueInWindow += row.cardDue;
    totals.combinedEffectiveTotal += row.count;
    totals.combinedIdealTotal += row.idealCount;
    totals.estimatedMinutes = Math.round((totals.estimatedMinutes + row.estimatedMinutes) * 10) / 10;
    if (row.overloadMinutes > 0) totals.overloadedDays += 1;
  }

  return {
    startDate: dates[0],
    endDate: dates[dates.length - 1],
    days: dayRows,
    totals,
  };
}

function computeLeechStats({
  cardStates = [],
  events = [],
  todayIso,
  threshold = DEFAULT_LEECH_THRESHOLD,
  trendDays = 30,
  topLimit = 10,
} = {}) {
  const limit = Math.max(2, Math.floor(Number(threshold) || DEFAULT_LEECH_THRESHOLD));
  const cards = normalizeCardEntries(cardStates);
  const leeches = [];

  for (const card of cards) {
    if (DONE_STATUSES.has(card.status)) continue;
    const lapses = Math.max(0, Math.floor(Number(card.lapses) || 0));
    if (lapses < limit) continue;
    leeches.push({
      cardId: String(card.cardId || card.entityId || ''),
      noteId: card.noteId || null,
      lapses,
      reps: Math.max(0, Math.floor(Number(card.reps) || 0)),
      difficulty: Number.isFinite(Number(card.difficulty)) ? round4(Number(card.difficulty)) : null,
      stability: Number.isFinite(Number(card.stability)) ? round4(Number(card.stability)) : null,
      lastReview: isValidDateString(card.lastReview) ? card.lastReview : null,
      due: isValidDateString(card.due) ? card.due : null,
    });
  }

  leeches.sort((a, b) => b.lapses - a.lapses || a.cardId.localeCompare(b.cardId));

  const windowDays = Math.min(366, Math.max(2, Math.floor(Number(trendDays) || 30)));
  const endDay = isValidDateString(todayIso) ? todayIso : new Date().toISOString().slice(0, 10);
  const startDay = addCalendarDays(endDay, -(windowDays - 1));
  const midDay = addCalendarDays(startDay, Math.floor(windowDays / 2));

  const activeEvents = filterActiveEvents(events, { fromDay: startDay, toDay: endDay, entityKind: 'card' });
  const dailyMap = new Map();
  let newlyFlaggedCount = 0;
  let lapsesInWindow = 0;
  let firstHalfLapses = 0;
  let secondHalfLapses = 0;

  for (const ev of activeEvents) {
    if (ev.rating !== 'again') continue;
    const prevLapses = Math.max(0, Math.floor(Number(ev.previousState?.lapses) || 0));
    const nextLapses = Math.max(0, Math.floor(Number(ev.nextState?.lapses) || (prevLapses + 1)));
    const crossedThreshold = prevLapses < limit && nextLapses >= limit;
    const isLeechLapse = nextLapses >= limit;

    if (crossedThreshold) newlyFlaggedCount += 1;
    if (isLeechLapse) {
      lapsesInWindow += 1;
      if (ev.reviewDay < midDay) firstHalfLapses += 1;
      else secondHalfLapses += 1;
    }

    if (isValidDateString(ev.reviewDay)) {
      let row = dailyMap.get(ev.reviewDay);
      if (!row) {
        row = { date: ev.reviewDay, newlyFlagged: 0, leechLapses: 0 };
        dailyMap.set(ev.reviewDay, row);
      }
      if (crossedThreshold) row.newlyFlagged += 1;
      if (isLeechLapse) row.leechLapses += 1;
    }
  }

  const dailySeries = [];
  for (let i = 0; i < windowDays; i += 1) {
    const date = addCalendarDays(startDay, i);
    dailySeries.push(dailyMap.get(date) || { date, newlyFlagged: 0, leechLapses: 0 });
  }

  let trendDirection = 'flat';
  if (secondHalfLapses > firstHalfLapses) trendDirection = 'up';
  else if (secondHalfLapses < firstHalfLapses) trendDirection = 'down';

  return {
    threshold: limit,
    count: leeches.length,
    totalCards: cards.length,
    leechRatio: cards.length > 0 ? round4(leeches.length / cards.length) : 0,
    topLeeches: leeches.slice(0, Math.max(0, Math.floor(Number(topLimit) || 10))),
    trend: {
      days: windowDays,
      startDate: startDay,
      endDate: endDay,
      newlyFlaggedCount,
      lapsesInWindow,
      firstHalfLapses,
      secondHalfLapses,
      direction: trendDirection,
      dailySeries,
    },
  };
}

module.exports = {
  CARD_GRADED_RATINGS,
  PASS_RATINGS,
  DEFAULT_LEECH_THRESHOLD,
  MATURE_INTERVAL_DAYS,
  weekdayFromDayIso,
  filterActiveEvents,
  isGraduatedReviewEvent,
  computeRetentionMetrics,
  buildHeatmap,
  buildUnifiedForecast,
  computeLeechStats,
};

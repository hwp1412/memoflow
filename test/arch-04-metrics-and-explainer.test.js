'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  computeRetentionMetrics,
  buildHeatmap,
  buildUnifiedForecast,
  computeLeechStats,
} = require('../src/analytics/metrics.js');
const {
  explainCard,
  explainTopic,
  explainEntity,
} = require('../src/analytics/explainer.js');
const selectors = require('../src/data/selectors.js');

const TODAY = '2026-12-24';

test('computeRetentionMetrics excludes new/learning/undone cards from True Retention while computing Accuracy', () => {
  const events = [
    // New card rated again -> counted in Accuracy, EXCLUDED from True Retention
    { entityKind: 'card', rating: 'again', reviewDay: '2026-12-20', previousState: { state: 'new', reps: 0 }, undoneByEventId: null },
    // Learning card rated good -> counted in Accuracy, EXCLUDED from True Retention
    { entityKind: 'card', rating: 'good', reviewDay: '2026-12-20', previousState: { state: 'learning', reps: 1 }, undoneByEventId: null },
    // Mature review cards: 2 pass (good, easy), 1 fail (again) -> True Retention 2/3, Mature 2/3
    { entityKind: 'card', rating: 'good', reviewDay: '2026-12-21', previousState: { state: 'review', reps: 5, scheduledDays: 30 }, undoneByEventId: null },
    { entityKind: 'card', rating: 'easy', reviewDay: '2026-12-22', previousState: { state: 'review', reps: 6, scheduledDays: 45 }, undoneByEventId: null },
    { entityKind: 'card', rating: 'again', reviewDay: '2026-12-23', previousState: { state: 'review', reps: 4, scheduledDays: 25 }, undoneByEventId: null },
    // Young review card rated hard -> pass -> True Retention 3/4 = 0.75
    { entityKind: 'card', rating: 'hard', reviewDay: '2026-12-24', previousState: { state: 'review', reps: 2, scheduledDays: 7 }, undoneByEventId: null },
    // Undone card event -> MUST be completely excluded
    { entityKind: 'card', rating: 'again', reviewDay: '2026-12-24', previousState: { state: 'review', reps: 3, scheduledDays: 21 }, undoneByEventId: 'undo-1' },
    // Undo compensation event -> MUST be completely excluded
    { entityKind: 'card', eventType: 'undo', rating: 'undo', reviewDay: '2026-12-24', previousState: { state: 'review' }, undoneByEventId: null },
    // Topic event -> MUST be excluded from card retention
    { entityKind: 'topic', rating: 'advanced', reviewDay: '2026-12-24', previousState: { mf_interval_days: 3 }, undoneByEventId: null },
  ];

  const m = computeRetentionMetrics(events);
  assert.equal(m.totalReviews, 6);
  assert.equal(m.counts.again, 2);
  assert.equal(m.counts.hard, 1);
  assert.equal(m.counts.good, 2);
  assert.equal(m.counts.easy, 1);
  assert.equal(m.counts.passed, 4);
  assert.equal(m.rates.accuracy, 0.6667);
  assert.equal(m.rates.again, 0.3333);

  assert.equal(m.trueRetention.total, 4);
  assert.equal(m.trueRetention.passed, 3);
  assert.equal(m.trueRetention.failed, 1);
  assert.equal(m.trueRetention.excludedCount, 2);
  assert.equal(m.trueRetention.rate, 0.75);
  assert.equal(m.trueRetention.mature.total, 3);
  assert.equal(m.trueRetention.mature.rate, 0.6667);
  assert.equal(m.trueRetention.young.total, 1);
  assert.equal(m.trueRetention.young.rate, 1);
});

test('buildHeatmap builds 90-day and 365-day DST-immune calendar grids including leap years', () => {
  const events = [
    { entityKind: 'card', rating: 'good', reviewDay: '2024-02-28', durationMs: 2000, undoneByEventId: null },
    { entityKind: 'topic', rating: 'advanced', reviewDay: '2024-02-29', durationMs: 60000, undoneByEventId: null },
    { entityKind: 'card', rating: 'easy', reviewDay: '2024-03-01', durationMs: 1500, undoneByEventId: null },
    { entityKind: 'card', rating: 'good', reviewDay: '2024-03-01', durationMs: 1500, undoneByEventId: null },
    { entityKind: 'card', rating: 'again', reviewDay: '2024-03-01', durationMs: 1500, undoneByEventId: 'undo-x' },
  ];

  const h90 = buildHeatmap(events, { todayIso: '2024-03-01', days: 90 });
  assert.equal(h90.cells.length, 90);
  assert.equal(h90.endDate, '2024-03-01');
  assert.equal(h90.totalReviews, 4);
  assert.equal(h90.activeDays, 3);
  assert.equal(h90.currentStreak, 3);
  assert.equal(h90.longestStreak, 3);
  const leapDay = h90.cells.find(c => c.date === '2024-02-29');
  assert.ok(leapDay, 'leap day 2024-02-29 must exist');
  assert.equal(leapDay.topicCount, 1);
  assert.equal(leapDay.cardCount, 0);

  const h365 = buildHeatmap(events, { todayIso: '2024-03-01', days: 365 });
  assert.equal(h365.cells.length, 365);
  assert.ok(h365.weeks.length >= 52);
});

test('buildUnifiedForecast separates ideal due vs administrative postponement and includes cards', () => {
  const topics = [
    // Overdue ideal AND overdue effective (backlog today)
    { fm: { type: 'source', status: 'active', mf_ideal_due: '2026-12-20', mf_not_before: null } },
    // Ideally overdue (2026-12-22), administratively postponed to 2026-12-26 (+2 days)
    { fm: { type: 'extract', status: 'active', mf_ideal_due: '2026-12-22', mf_not_before: '2026-12-26' } },
    // Ideally due today, postponed beyond 7-day window (2027-01-10) -> hidden backlog
    { fm: { type: 'extract', status: 'active', mf_ideal_due: '2026-12-24', mf_not_before: '2027-01-10' } },
    // Normal future topic due 2026-12-25
    { fm: { type: 'extract', status: 'active', mf_ideal_due: '2026-12-25', mf_not_before: null } },
  ];
  const cards = {
    'u1::c1': { state: 'review', due: '2026-12-23' }, // overdue card -> today
    'u1::c2': { state: 'review', due: '2026-12-24' }, // due today
    'u2::c1': { state: 'review', due: '2026-12-26' }, // due +2 days
  };

  const forecast = buildUnifiedForecast({ topics, cards, todayIso: TODAY, days: 7, mode: 'unified' });
  assert.equal(forecast.days.length, 7);

  // Day 0 (2026-12-24):
  // Effective topics: 1 overdue (12-20). Ideal topics: 2 overdue (12-20, 12-22) + 1 today (12-24) = 3!
  // Cards: 1 overdue + 1 today = 2.
  const d0 = forecast.days[0];
  assert.equal(d0.topicAvailableCount, 1);
  assert.equal(d0.topicIdealTotalCount, 3);
  assert.equal(d0.cardTotalCount, 2);
  assert.equal(d0.count, 3); // 1 effective topic + 2 cards
  assert.equal(d0.idealCount, 5); // 3 ideal topics + 2 cards

  // Day 2 (2026-12-26): 1 administratively postponed topic + 1 card
  const d2 = forecast.days[2];
  assert.equal(d2.topicEffectiveDue, 1);
  assert.equal(d2.topicPostponedDue, 1);
  assert.equal(d2.topicIdealDue, 0);
  assert.equal(d2.cardTotalCount, 1);
  assert.equal(d2.count, 2);

  assert.equal(forecast.totals.topicIdealBacklog, 2);
  assert.equal(forecast.totals.topicEffectiveBacklog, 1);
  assert.equal(forecast.totals.topicPostponedHidden, 2); // 12-22 postponed to 12-26 AND 12-24 postponed to 01-10
  assert.equal(forecast.totals.topicPostponedDueInWindow, 1);
});

test('computeLeechStats computes current leeches and trend direction', () => {
  const cardStates = {
    'u1::c1': { lapses: 10, reps: 18, difficulty: 9.2, stability: 1.5, lastReview: '2026-12-23', due: '2026-12-24' },
    'u1::c2': { lapses: 8, reps: 14, difficulty: 8.7, stability: 2.0, lastReview: '2026-12-22', due: '2026-12-24' },
    'u2::c1': { lapses: 2, reps: 10, difficulty: 4.5, stability: 20.0, lastReview: '2026-12-20', due: '2027-01-09' },
  };
  const events = [
    { entityKind: 'card', rating: 'again', reviewDay: '2026-12-02', previousState: { lapses: 7 }, nextState: { lapses: 8 } },
    { entityKind: 'card', rating: 'again', reviewDay: '2026-12-20', previousState: { lapses: 8 }, nextState: { lapses: 9 } },
    { entityKind: 'card', rating: 'again', reviewDay: '2026-12-23', previousState: { lapses: 9 }, nextState: { lapses: 10 } },
  ];

  const stats = computeLeechStats({ cardStates, events, todayIso: TODAY, threshold: 8, trendDays: 30 });
  assert.equal(stats.count, 2);
  assert.equal(stats.totalCards, 3);
  assert.equal(stats.topLeeches[0].cardId, 'u1::c1');
  assert.equal(stats.trend.newlyFlaggedCount, 1);
  assert.equal(stats.trend.lapsesInWindow, 3);
  assert.equal(stats.trend.direction, 'up');
});

test('explainer explains FSRS cards and bridges MF-US-1 Topic explainSchedule', () => {
  const cardExp = explainCard(
    {
      state: 'review',
      due: '2026-12-22',
      lastReview: '2026-12-12',
      stability: 10.0,
      difficulty: 7.4,
      scheduledDays: 10,
      reps: 6,
      lapses: 8,
      algorithmVersion: 'fsrs-5.1',
    },
    {
      todayIso: TODAY,
      lastEvent: { rating: 'good', reviewDay: '2026-12-12' },
      scheduler: 'builtin-fsrs',
      leechThreshold: 8,
    }
  );
  assert.equal(cardExp.data.dueReasonCode, 'overdue');
  assert.equal(cardExp.data.daysOverdue, 2);
  assert.equal(cardExp.data.isLeech, true);
  assert.ok(cardExp.data.retrievability > 0 && cardExp.data.retrievability < 0.9);
  assert.match(cardExp.text, /逾期 2 天/);
  assert.match(cardExp.text, /良好 \(Good\)/);
  assert.match(cardExp.text, /D=7\.40/);
  assert.match(cardExp.text, /S=10\.00/);
  assert.match(cardExp.text, /顽固错题/);

  const topicExp = explainTopic(
    {
      type: 'extract',
      status: 'active',
      priority: 30,
      mf_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      mf_ideal_due: '2026-12-20',
      mf_not_before: '2026-12-28',
      mf_interval_days: 4,
      a_factor: 1.8,
      review_count: 2,
      mf_scheduler_version: 1,
      mf_revision: 3,
    },
    { todayIso: TODAY }
  );
  assert.equal(topicExp.scheduler, 'mf-us-1');
  assert.equal(topicExp.data.notBeforeApplies, true);
  assert.equal(topicExp.data.effectiveDue, '2026-12-28');
  assert.equal(topicExp.data.dueReasonCode, 'postponed');
  assert.match(topicExp.text, /行政延期/);

  // Dispatcher detects entity kind automatically
  assert.equal(explainEntity({ entityKind: 'card', state: 'new' }, { todayIso: TODAY }).data.dueReasonCode, 'new');
});

test('selectors.js supports Unified dual dates in buildForecast and eliminates hardcoded SR-only dueMeta copy', () => {
  const todayDate = new Date(2026, 11, 24);
  todayDate.setHours(0, 0, 0, 0);

  // Default (built-in FSRS) card dueMeta must NOT claim SR-only management
  const cardDefault = selectors.dueMeta({ type: 'card', status: 'active' }, todayDate, { cards: { engine: 'fsrs' } });
  assert.equal(cardDefault.dueLabel, '卡片');
  assert.match(cardDefault.dueTitle, /内置 FSRS/);
  assert.equal(/Spaced Repetition/.test(cardDefault.dueTitle), false);

  // A legacy engine='sr' setting no longer switches the card scheduler: built-in FSRS copy applies.
  const cardSr = selectors.dueMeta({ type: 'card', status: 'active' }, todayDate, { cards: { engine: 'sr' } });
  assert.match(cardSr.dueTitle, /内置 FSRS/);
  assert.equal(/Spaced Repetition/.test(cardSr.dueTitle), false);

  // Unified dual-date forecast separates ideal vs effective vs postponed
  const rows = [
    {
      tfile: { path: 'Extracts/Postponed.md', basename: 'Postponed' },
      fm: { type: 'extract', status: 'active', mf_ideal_due: '2026-12-24', mf_not_before: '2026-12-26', next_review: '26-12-2026' },
    },
  ];
  const forecast = selectors.buildForecast(rows, todayDate, { misc: { date_format: 'DD-MM-YYYY' } }, 7, {
    cards: [{ due: '2026-12-24', state: 'review' }],
  });
  assert.equal(forecast[0].idealCount, 2); // 1 ideal topic + 1 card
  assert.equal(forecast[0].effectiveCount, 0); // topic postponed
  assert.equal(forecast[0].cardCount, 1);
  assert.equal(forecast[0].count, 1);
  assert.equal(forecast[2].effectiveCount, 1);
  assert.equal(forecast[2].postponedCount, 1);
  assert.equal(forecast[2].idealCount, 0);
});

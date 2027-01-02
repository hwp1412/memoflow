'use strict';

// MF-1.0 (formerly MF-US-1.1-C1) — early-review ADVANCED interval formula,
// exact decimal precision, PDF edge-case compliance, and algorithm tag suite.
// Covers ONLY main Option C1 (no Option B, no Option Q, no new frontmatter fields).

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SchedulingError,
  SPEC_CONFIG,
  initializeTopic,
  initialIntervalDays,
  computeNextIntervalDays,
  explainNextInterval,
  applyEvent,
  addCalendarDays,
} = require('../src/scheduling/index.js');
const { floorRational, exactEarlyIncrement } = require('../src/scheduling/decimal.js');
const { previewReadingGradeActions } = require('../src/integration/reading-actions-host.js');
const { createAnalyticsService } = require('../src/analytics/dashboard-adapter.js');
const { ReviewEventStore, createMemoryStorageAdapter } = require('../src/analytics/review-event-store.js');
const { SCHEDULER_LABELS, explainTopic } = require('../src/analytics/explainer.js');
const { sanitizeTopicStateForExport } = require('../src/analytics/exporter.js');

const UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const PARENT = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const ROOT = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
const BASE_DAY = '2026-11-01';

function eventId(n) {
  return `c1000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function makeTopic(overrides = {}) {
  const created = initializeTopic(
    { type: overrides.type || 'extract', priority: 50, mfId: UUID, mfParentId: PARENT, mfRootId: ROOT },
    SPEC_CONFIG,
    BASE_DAY
  ).topic;
  return { ...created, ...overrides };
}

function makeEvent(seq, type, revision, today, payload = null) {
  return {
    eventId: eventId(seq),
    topicId: UUID,
    type,
    expectedRevision: revision,
    algorithmVersion: 1,
    calendarDate: today,
    payload,
  };
}

function expectCode(fn, code) {
  assert.throws(fn, error => {
    assert.ok(error instanceof SchedulingError, `expected SchedulingError, got ${error && error.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('MF-1.0: exactEarlyIncrement and floorRational use exact BigInt arithmetic', () => {
  // 2.3 - 1 = 1.3 exactly (IEEE-754 gives 1.2999999999999998).
  assert.equal(exactEarlyIncrement(2.3, 10), 13n);
  assert.equal(floorRational({ n: 130n, d: 10n }), 13n);
  assert.equal(floorRational({ n: 19n, d: 10n }), 1n);
  assert.equal(exactEarlyIncrement(1.5, 4), 2n); // floor(0.5 * 4) = 2
  assert.equal(exactEarlyIncrement(1.5, 7), 3n); // floor(0.5 * 7) = 3
  assert.equal(exactEarlyIncrement(1.8, 1), 0n); // floor(0.8 * 1) = 0

  expectCode(() => floorRational({ n: -1n, d: 10n }), 'E_NEGATIVE_INPUT');
  expectCode(() => floorRational({ n: 1n, d: 0n }), 'E_DECIMAL_FORMAT');
  expectCode(() => floorRational({ n: 1, d: 2n }), 'E_DECIMAL_TYPE');
  expectCode(() => exactEarlyIncrement(1.5, 1.5), 'E_DECIMAL_FORMAT');
  expectCode(() => exactEarlyIncrement(0.9, 5), 'E_NEGATIVE_INPUT');
  expectCode(() => computeNextIntervalDays({ mf_interval_days: 8, a_factor: 1.5, elapsedDays: 1.5 }), 'E_ELAPSED_DAYS_TYPE');
});

test('MF-1.0: I=2, A=1.8 first due followed by 6 same-day ADVANCED yields 4, 4, 4, 4, 4, 4', () => {
  const today = '2026-11-03';
  let topic = makeTopic({
    mf_interval_days: 2,
    a_factor: 1.8,
    review_count: 0,
    mf_ideal_due: today,
  });
  delete topic.last_reviewed;

  const intervals = [];
  for (let i = 1; i <= 6; i++) {
    const result = applyEvent(topic, makeEvent(i, 'ADVANCED', topic.mf_revision, today), SPEC_CONFIG, today);
    assert.equal(result.applied, true);
    assert.equal(result.reviewApplied, true);
    assert.equal(result.topic.review_count, i);
    assert.equal(result.topic.last_reviewed, today);
    assert.equal(result.topic.mf_not_before, null);
    assert.equal(result.topic.mf_ideal_due, addCalendarDays(today, 4));
    assert.equal(result.algorithmVersion, 1);
    intervals.push(result.topic.mf_interval_days);
    topic = result.topic;
  }

  assert.deepEqual(intervals, [4, 4, 4, 4, 4, 4]);
});

test('MF-1.0: I=8, A=1.5 across t = 0, 1, 4, 7, 8, 19 yields 8, 8, 10, 11, 12, 12', () => {
  const elapsedList = [0, 1, 4, 7, 8, 19];
  const expectedList = [8, 8, 10, 11, 12, 12];
  const baseTopic = makeTopic({
    mf_interval_days: 8,
    a_factor: 1.5,
    review_count: 1,
    last_reviewed: BASE_DAY,
    mf_ideal_due: addCalendarDays(BASE_DAY, 8),
  });

  const direct = elapsedList.map(t => computeNextIntervalDays({
    mf_interval_days: 8,
    a_factor: 1.5,
    review_count: 1,
    last_reviewed: BASE_DAY,
    today: addCalendarDays(BASE_DAY, t),
  }));
  assert.deepEqual(direct, expectedList);

  const applied = elapsedList.map((t, idx) => {
    const today = addCalendarDays(BASE_DAY, t);
    const res = applyEvent(baseTopic, makeEvent(100 + idx, 'ADVANCED', baseTopic.mf_revision, today), SPEC_CONFIG, today);
    assert.equal(res.topic.mf_ideal_due, addCalendarDays(today, expectedList[idx]));
    assert.equal(res.topic.last_reviewed, today);
    assert.equal(res.topic.review_count, 2);
    assert.equal(res.topic.mf_not_before, null);
    return res.topic.mf_interval_days;
  });
  assert.deepEqual(applied, expectedList);
});

test('MF-1.0: exact decimal precision for I=25, A=2.3 (t=10 -> 38, t=25 -> 58)', () => {
  const baseTopic = makeTopic({
    mf_interval_days: 25,
    a_factor: 2.3,
    review_count: 3,
    last_reviewed: BASE_DAY,
    mf_ideal_due: addCalendarDays(BASE_DAY, 25),
  });

  const day10 = addCalendarDays(BASE_DAY, 10);
  const early = applyEvent(baseTopic, makeEvent(201, 'ADVANCED', baseTopic.mf_revision, day10), SPEC_CONFIG, day10);
  assert.equal(early.topic.mf_interval_days, 38); // NOT 37 from float 2.3 - 1
  assert.equal(early.topic.mf_ideal_due, addCalendarDays(day10, 38));
  assert.match(early.explain.text, /提前推进/);
  assert.match(early.explain.text, /MF-1\.0/);

  const day25 = addCalendarDays(BASE_DAY, 25);
  const onTime = applyEvent(baseTopic, makeEvent(202, 'ADVANCED', baseTopic.mf_revision, day25), SPEC_CONFIG, day25);
  assert.equal(onTime.topic.mf_interval_days, 58); // exact 57.5 -> 58
  assert.equal(onTime.topic.mf_ideal_due, addCalendarDays(day25, 58));
  assert.match(onTime.explain.text, /half-up/);
});

test('MF-1.0: anti-splitting property for I=3, A=1.8 (two daily advances <= one 2-day advance)', () => {
  const start = makeTopic({
    mf_interval_days: 3,
    a_factor: 1.8,
    review_count: 1,
    last_reviewed: BASE_DAY,
    mf_ideal_due: addCalendarDays(BASE_DAY, 3),
  });

  const day1 = addCalendarDays(BASE_DAY, 1);
  const step1 = applyEvent(start, makeEvent(301, 'ADVANCED', start.mf_revision, day1), SPEC_CONFIG, day1);
  const day2 = addCalendarDays(BASE_DAY, 2);
  const step2 = applyEvent(step1.topic, makeEvent(302, 'ADVANCED', step1.topic.mf_revision, day2), SPEC_CONFIG, day2);

  assert.deepEqual(
    [start.mf_interval_days, step1.topic.mf_interval_days, step2.topic.mf_interval_days],
    [3, 3, 3]
  );

  const single = applyEvent(start, makeEvent(303, 'ADVANCED', start.mf_revision, day2), SPEC_CONFIG, day2);
  assert.equal(single.topic.mf_interval_days, 4); // 3 + floor(0.8 * 2) = 4
  assert.ok(step2.topic.mf_interval_days <= single.topic.mf_interval_days);
});

test('MF-1.0: PDF Page 4 comparison table & Page 11 bound invariant (early <= v1 full)', () => {
  const tableCases = [
    [4, 1.8, 1, 4],
    [8, 1.5, 4, 10],
    [30, 1.8, 15, 42],
    [100, 3.0, 50, 200],
    [3000, 1.8, 1000, 3650],
  ];
  for (const [intervalDays, aFactor, elapsedDays, expected] of tableCases) {
    assert.equal(
      computeNextIntervalDays({ mf_interval_days: intervalDays, a_factor: aFactor, elapsedDays }),
      expected,
      `I=${intervalDays}, A=${aFactor}, t=${elapsedDays}`
    );
  }

  for (const intervalDays of [1, 2, 3, 4, 8, 25, 30, 100, 1000, 3000]) {
    for (const aFactor of [1.1, 1.5, 1.8, 2.3, 3.0]) {
      const fullV1 = computeNextIntervalDays({ mf_interval_days: intervalDays, a_factor: aFactor });
      for (let t = 0; t < intervalDays; t += Math.max(1, Math.floor(intervalDays / 5))) {
        const c1 = computeNextIntervalDays({ mf_interval_days: intervalDays, a_factor: aFactor, elapsedDays: t });
        assert.ok(c1 >= intervalDays && c1 <= fullV1, `bound failed at I=${intervalDays}, A=${aFactor}, t=${t}: ${c1} vs ${fullV1}`);
      }
    }
  }
});

test('MF-1.0: PDF Page 3 HOLD/SOON then same-day ADVANCED does not amplify interval', () => {
  const topic = makeTopic({
    mf_interval_days: 8,
    a_factor: 1.5,
    review_count: 1,
    last_reviewed: BASE_DAY,
    mf_ideal_due: addCalendarDays(BASE_DAY, 8),
  });
  const day4 = addCalendarDays(BASE_DAY, 4);

  const afterHold = applyEvent(topic, makeEvent(350, 'HOLD', topic.mf_revision, day4), SPEC_CONFIG, day4).topic;
  const advAfterHold = applyEvent(afterHold, makeEvent(351, 'ADVANCED', afterHold.mf_revision, day4), SPEC_CONFIG, day4).topic;
  assert.equal(advAfterHold.mf_interval_days, 8);
  assert.equal(advAfterHold.mf_ideal_due, addCalendarDays(day4, 8));

  const afterSoon = applyEvent(topic, makeEvent(352, 'SOON', topic.mf_revision, day4), SPEC_CONFIG, day4).topic;
  const advAfterSoon = applyEvent(afterSoon, makeEvent(353, 'ADVANCED', afterSoon.mf_revision, day4), SPEC_CONFIG, day4).topic;
  assert.equal(advAfterSoon.mf_interval_days, 2);
  assert.equal(advAfterSoon.mf_ideal_due, addCalendarDays(day4, 2));
});

test('MF-1.0: PDF Page 5 three independent date paths from 2026-04-01 (I=8, A=1.5)', () => {
  const apr1 = '2026-04-01';
  const base = makeTopic({
    type: 'source',
    mf_interval_days: 8,
    a_factor: 1.5,
    review_count: 1,
    last_reviewed: apr1,
    mf_ideal_due: '2026-04-09',
  });

  // Path 1: active early advance on Apr 5 (t=4 -> I=10, ideal=Apr 15)
  const p1 = applyEvent(base, makeEvent(360, 'ADVANCED', base.mf_revision, '2026-04-05'), SPEC_CONFIG, '2026-04-05');
  assert.equal(p1.topic.mf_interval_days, 10);
  assert.equal(p1.topic.mf_ideal_due, '2026-04-15');

  // Path 2: MANUAL_SCHEDULE to Apr 3 then ADVANCED on Apr 3 (t=2 -> I=9, ideal=Apr 12)
  const moved = applyEvent(
    base,
    makeEvent(361, 'MANUAL_SCHEDULE', base.mf_revision, apr1, { idealDue: '2026-04-03', reason: '提前读' }),
    SPEC_CONFIG,
    apr1
  ).topic;
  assert.equal(moved.last_reviewed, apr1);
  const p2 = applyEvent(moved, makeEvent(362, 'ADVANCED', moved.mf_revision, '2026-04-03'), SPEC_CONFIG, '2026-04-03');
  assert.equal(p2.topic.mf_interval_days, 9);
  assert.equal(p2.topic.mf_ideal_due, '2026-04-12');

  // Path 3: POSTPONE to Apr 20 then ADVANCED on Apr 20 (t=19 -> I=12, ideal=May 2)
  const postponed = applyEvent(
    base,
    makeEvent(363, 'POSTPONE', base.mf_revision, apr1, { days: 19 }),
    SPEC_CONFIG,
    apr1
  ).topic;
  assert.equal(postponed.mf_not_before, '2026-04-20');
  assert.equal(postponed.last_reviewed, apr1);
  const p3 = applyEvent(postponed, makeEvent(364, 'ADVANCED', postponed.mf_revision, '2026-04-20'), SPEC_CONFIG, '2026-04-20');
  assert.equal(p3.topic.mf_interval_days, 12);
  assert.equal(p3.topic.mf_ideal_due, '2026-05-02');
  assert.equal(p3.topic.mf_not_before, null);
});

test('MF-1.0: first review, missing last_reviewed diagnostic, future last_reviewed error, and clamp', () => {
  for (const type of ['source', 'extract']) {
    // review_count === 0 ignores non-future last_reviewed and uses full C(H(I * A)).
    const first = makeTopic({
      type,
      mf_interval_days: 8,
      a_factor: 1.5,
      review_count: 0,
      last_reviewed: BASE_DAY,
      mf_not_before: '2026-12-20',
      mf_ideal_due: BASE_DAY,
    });
    const firstRes = applyEvent(first, makeEvent(401, 'ADVANCED', first.mf_revision, BASE_DAY), SPEC_CONFIG, BASE_DAY);
    assert.equal(firstRes.topic.mf_interval_days, 12, `${type} first review`);
    assert.equal(firstRes.topic.mf_not_before, null);
    assert.equal(firstRes.explain.data.diagnostics, undefined);

    // Missing last_reviewed with review_count > 0 falls back to v1 and emits diagnostic.
    const noLast = makeTopic({
      type,
      mf_interval_days: 8,
      a_factor: 1.5,
      review_count: 2,
      mf_not_before: '2026-12-20',
      mf_ideal_due: '2026-11-05',
    });
    delete noLast.last_reviewed;
    const noLastRes = applyEvent(noLast, makeEvent(402, 'ADVANCED', noLast.mf_revision, BASE_DAY), SPEC_CONFIG, BASE_DAY);
    assert.equal(noLastRes.topic.mf_interval_days, 12, `${type} missing last_reviewed`);
    assert.equal(noLastRes.topic.mf_not_before, null);
    assert.ok(Array.isArray(noLastRes.explain.data.diagnostics));
    assert.equal(noLastRes.explain.data.diagnostics[0].code, 'W_MISSING_LAST_REVIEWED');
    assert.equal(noLastRes.explain.data.diagnostics[0].fallback, 'v1');
    assert.equal(noLastRes.explain.data.diagnostics[0].reviewCount, 2);

    // On-time (t = I) and overdue (t > I) match v1 C(H(I * A)).
    for (const elapsed of [8, 30]) {
      const today = addCalendarDays(BASE_DAY, elapsed);
      const topic = makeTopic({
        type,
        mf_interval_days: 8,
        a_factor: 1.5,
        review_count: 2,
        last_reviewed: BASE_DAY,
        mf_ideal_due: addCalendarDays(BASE_DAY, 8),
      });
      const res = applyEvent(topic, makeEvent(410 + elapsed, 'ADVANCED', topic.mf_revision, today), SPEC_CONFIG, today);
      assert.equal(res.topic.mf_interval_days, 12, `${type} elapsed=${elapsed}`);
      assert.equal(res.topic.mf_ideal_due, addCalendarDays(today, 12));
    }
  }

  // PDF Page 5: future last_reviewed (t < 0) throws E_FUTURE_LAST_REVIEWED.
  expectCode(() => computeNextIntervalDays({
    mf_interval_days: 8,
    a_factor: 1.5,
    review_count: 2,
    last_reviewed: '2026-11-10',
    today: '2026-11-05',
  }), 'E_FUTURE_LAST_REVIEWED');
  expectCode(() => computeNextIntervalDays({
    mf_interval_days: 8,
    a_factor: 1.5,
    review_count: 0,
    last_reviewed: '2026-11-10',
    today: '2026-11-05',
  }), 'E_FUTURE_LAST_REVIEWED');
  expectCode(() => computeNextIntervalDays({
    mf_interval_days: 8,
    a_factor: 1.5,
    elapsedDays: -1,
  }), 'E_FUTURE_LAST_REVIEWED');
  const futureTopic = makeTopic({
    mf_interval_days: 8,
    a_factor: 1.5,
    review_count: 2,
    last_reviewed: '2026-11-10',
    mf_ideal_due: '2026-11-18',
  });
  expectCode(
    () => applyEvent(futureTopic, makeEvent(499, 'ADVANCED', futureTopic.mf_revision, '2026-11-05'), SPEC_CONFIG, '2026-11-05'),
    'E_FUTURE_LAST_REVIEWED'
  );
  // Preview degrades safely to null instead of crashing the UI.
  assert.equal(previewReadingGradeActions({
    type: 'extract',
    status: 'active',
    priority: 50,
    mf_id: UUID,
    mf_revision: 0,
    mf_scheduler_version: 1,
    mf_ideal_due: '2026-11-18',
    mf_not_before: null,
    mf_interval_days: 8,
    mf_last_event_id: 'null',
    a_factor: 1.5,
    review_count: 2,
    last_reviewed: '2026-11-10',
  }, '2026-11-05'), null);

  // Upper clamp 3650 still applies on early increment.
  assert.equal(computeNextIntervalDays({
    mf_interval_days: 3645,
    a_factor: 3.0,
    review_count: 5,
    last_reviewed: BASE_DAY,
    today: addCalendarDays(BASE_DAY, 10),
  }), 3650);
});

test('MF-1.0: non-ADVANCED actions and initial scheduling B(P) remain unchanged', () => {
  assert.equal(initialIntervalDays({ type: 'source', priority: 50 }), 3);
  assert.equal(initialIntervalDays({ type: 'extract', priority: 50 }), 2);

  const topic = makeTopic({
    mf_interval_days: 8,
    a_factor: 1.5,
    review_count: 2,
    last_reviewed: BASE_DAY,
    mf_ideal_due: addCalendarDays(BASE_DAY, 8),
  });
  const day1 = addCalendarDays(BASE_DAY, 1);

  const hold = applyEvent(topic, makeEvent(501, 'HOLD', topic.mf_revision, day1), SPEC_CONFIG, day1);
  assert.equal(hold.topic.mf_interval_days, 8);
  assert.equal(hold.topic.mf_ideal_due, addCalendarDays(day1, 8));
  assert.equal(hold.topic.review_count, 3);

  const soon = applyEvent(topic, makeEvent(502, 'SOON', topic.mf_revision, day1), SPEC_CONFIG, day1);
  assert.equal(soon.topic.mf_interval_days, 2);
  assert.equal(soon.topic.mf_ideal_due, addCalendarDays(day1, 2));
  assert.equal(soon.topic.review_count, 3);

  const skip = applyEvent(topic, makeEvent(503, 'SKIP', topic.mf_revision, day1), SPEC_CONFIG, day1);
  assert.equal(skip.applied, false);
  assert.deepEqual(skip.topic, topic);

  const postpone = applyEvent(topic, makeEvent(504, 'POSTPONE', topic.mf_revision, day1, { days: 14 }), SPEC_CONFIG, day1);
  assert.equal(postpone.topic.mf_not_before, addCalendarDays(day1, 14));
  assert.equal(postpone.topic.mf_interval_days, 8);
  assert.equal(postpone.topic.review_count, 2);

  const manual = applyEvent(topic, makeEvent(505, 'MANUAL_SCHEDULE', topic.mf_revision, day1, { idealDue: '2026-12-20', reason: 'exam' }), SPEC_CONFIG, day1);
  assert.equal(manual.topic.mf_ideal_due, '2026-12-20');
  assert.equal(manual.topic.mf_interval_days, 8);
  assert.equal(manual.topic.review_count, 2);

  const setP = applyEvent(topic, makeEvent(506, 'SET_PRIORITY', topic.mf_revision, day1, { priority: 15 }), SPEC_CONFIG, day1);
  assert.equal(setP.topic.priority, 15);
  assert.equal(setP.topic.mf_interval_days, 8);
  assert.equal(setP.topic.review_count, 2);
});

test('MF-1.0: explainNextInterval and previewReadingGradeActions reflect same-day and early formulas', () => {
  const sameDayExplain = explainNextInterval({
    mf_interval_days: 8,
    a_factor: 1.5,
    review_count: 1,
    last_reviewed: BASE_DAY,
    today: BASE_DAY,
  });
  assert.equal(sameDayExplain.nextIntervalDays, 8);
  assert.equal(sameDayExplain.data.formula, 'clamp(I, 1, 3650)');
  assert.match(sameDayExplain.text, /同日再次推进/);

  const earlyExplain = explainNextInterval({
    mf_interval_days: 8,
    a_factor: 1.5,
    review_count: 1,
    last_reviewed: BASE_DAY,
    today: addCalendarDays(BASE_DAY, 4),
  });
  assert.equal(earlyExplain.nextIntervalDays, 10);
  assert.equal(earlyExplain.data.earlyIncrementDays, 2);
  assert.equal(earlyExplain.data.formula, 'clamp(I + floor((A - 1) x t), 1, 3650)');
  assert.match(earlyExplain.text, /提前推进/);

  const fm = {
    type: 'extract',
    status: 'active',
    priority: 50,
    mf_id: UUID,
    mf_revision: 1,
    mf_scheduler_version: 1,
    mf_ideal_due: addCalendarDays(BASE_DAY, 25),
    mf_not_before: null,
    mf_interval_days: 25,
    mf_last_event_id: 'null',
    a_factor: 2.3,
    review_count: 3,
    last_reviewed: BASE_DAY,
  };
  const sameDayPreview = previewReadingGradeActions(fm, BASE_DAY);
  assert.equal(sameDayPreview.ADVANCED.nextInterval, 25);
  assert.equal(sameDayPreview.ADVANCED.nextDue, addCalendarDays(BASE_DAY, 25));

  const earlyDay = addCalendarDays(BASE_DAY, 10);
  const earlyPreview = previewReadingGradeActions(fm, earlyDay);
  assert.equal(earlyPreview.ADVANCED.nextInterval, 38);
  assert.equal(earlyPreview.ADVANCED.nextDue, addCalendarDays(earlyDay, 38));
});

test('MF-1.0: logs, explainer, and exporter use mf-1.0 while preserving historical mf-us-1 events', async () => {
  const oldEvent = {
    schemaVersion: 1,
    eventId: eventId(901),
    entityKind: 'topic',
    entityId: UUID,
    noteId: UUID,
    reviewedAt: '2026-11-01T08:00:00Z',
    reviewDay: '2026-11-01',
    rating: 'advanced',
    durationMs: 1000,
    scheduler: 'mf-us-1',
    algorithmVersion: 'mf-us-1',
    previousState: { mf_interval_days: 2 },
    nextState: { mf_interval_days: 4 },
    explain: 'old v1 event',
    undoneByEventId: null,
  };
  const adapter = createMemoryStorageAdapter({
    '.obsidian/plugins/memoflow/review-events/2026-11.jsonl': `${JSON.stringify(oldEvent)}\n`,
  });
  const analytics = createAnalyticsService({ storageAdapter: adapter });

  const appended = await analytics.recordTopicReview({
    eventId: eventId(902),
    topicId: UUID,
    rating: 'advanced',
    reviewedAt: '2026-11-02T08:00:00Z',
    reviewDay: '2026-11-02',
    previousState: { mf_interval_days: 4 },
    nextState: { mf_interval_days: 4 },
  });
  assert.equal(appended.event.algorithmVersion, 'mf-1.0');

  const store = new ReviewEventStore({ adapter });
  const direct = await store.append({
    eventId: eventId(903),
    entityKind: 'topic',
    entityId: UUID,
    reviewedAt: '2026-11-03T08:00:00Z',
    reviewDay: '2026-11-03',
    rating: 'advanced',
    scheduler: 'mf-us-1',
  });
  assert.equal(direct.event.algorithmVersion, 'mf-1.0');

  const { events } = await store.query({ entityId: UUID });
  const byId = new Map(events.map(e => [e.eventId, e]));
  assert.equal(byId.get(eventId(901)).algorithmVersion, 'mf-us-1');
  assert.equal(byId.get(eventId(902)).algorithmVersion, 'mf-1.0');
  assert.equal(byId.get(eventId(903)).algorithmVersion, 'mf-1.0');

  // Explainer & exporter report mf-1.0 / MF-1.0 without changing scheduler id 'mf-us-1'.
  const topicFm = {
    type: 'extract',
    status: 'active',
    priority: 50,
    mf_id: UUID,
    mf_ideal_due: '2026-11-10',
    mf_not_before: null,
    mf_interval_days: 8,
    a_factor: 1.5,
    review_count: 1,
    last_reviewed: BASE_DAY,
    mf_scheduler_version: 1,
    mf_revision: 1,
  };
  const exp = explainTopic(topicFm, { todayIso: '2026-11-05' });
  assert.equal(exp.scheduler, 'mf-us-1');
  assert.equal(exp.algorithmVersion, 'mf-1.0');
  assert.equal(SCHEDULER_LABELS['mf-us-1'], 'MF-1.0 统一增量阅读调度');

  const row = sanitizeTopicStateForExport(topicFm);
  assert.equal(row.scheduler, 'mf-us-1');
  assert.equal(row.algorithmVersion, 'mf-1.0');
});

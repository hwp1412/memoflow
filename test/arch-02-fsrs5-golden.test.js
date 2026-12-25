'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const engine = require('../src/fsrs/fsrs-engine.js');
const {
  ALGORITHM_VERSION,
  DEFAULT_W,
  RATINGS,
  STATES,
  createNewCardState,
  forgetCard,
  isCardDue,
  scheduleCard,
  previewAllRatings,
  nextShortTermStability,
  nextRecallStability,
  nextForgetStability,
  nextDifficulty,
  initStability,
  initDifficulty,
  forgettingCurve,
  nextInterval,
  getFuzzRange,
  applyFuzz,
  formatIntervalLabel,
} = engine;

test('FSRS-5.1 persists algorithmVersion across createNewCardState, scheduleCard, and forgetCard', () => {
  assert.equal(ALGORITHM_VERSION, 'fsrs-5.1');
  const fresh = createNewCardState();
  assert.equal(fresh.algorithmVersion, 'fsrs-5.1');
  assert.equal(fresh.state, STATES.NEW);

  const reviewed = scheduleCard(fresh, RATINGS.GOOD, '2026-12-24');
  assert.equal(reviewed.algorithmVersion, 'fsrs-5.1');
  assert.equal(reviewed.card.algorithmVersion, 'fsrs-5.1');

  const forgotten = forgetCard(reviewed.card);
  assert.equal(forgotten.algorithmVersion, 'fsrs-5.1');
  assert.equal(forgotten.state, STATES.NEW);
});

test('NEW card rated AGAIN enters learning (not relearning) and does NOT increment lapses', () => {
  const fresh = createNewCardState();
  const afterAgain = scheduleCard(fresh, RATINGS.AGAIN, '2026-12-24');
  assert.equal(afterAgain.card.state, STATES.LEARNING);
  assert.equal(afterAgain.card.lapses, 0);
  assert.equal(afterAgain.card.reps, 1);
  assert.equal(afterAgain.card.stability, Math.round(initStability(RATINGS.AGAIN) * 10000) / 10000);
  assert.equal(afterAgain.card.difficulty, Math.round(initDifficulty(RATINGS.AGAIN) * 10000) / 10000);
  assert.equal(afterAgain.intervalDays, 1);
  assert.equal(afterAgain.card.due, '2026-12-25');

  // Another AGAIN while still in LEARNING also keeps lapses at 0
  const secondAgain = scheduleCard(afterAgain.card, RATINGS.AGAIN, '2026-12-24');
  assert.equal(secondAgain.card.state, STATES.LEARNING);
  assert.equal(secondAgain.card.lapses, 0);
  assert.equal(secondAgain.usedShortTermFormula, true);

  // Once graduated to REVIEW, rating AGAIN transitions to RELEARNING and increments lapses
  const graduated = scheduleCard(secondAgain.card, RATINGS.GOOD, '2026-12-25');
  assert.equal(graduated.card.state, STATES.REVIEW);
  assert.equal(graduated.card.lapses, 0);

  const lapsed = scheduleCard(graduated.card, RATINGS.AGAIN, graduated.card.due);
  assert.equal(lapsed.card.state, STATES.RELEARNING);
  assert.equal(lapsed.card.lapses, 1);
});

test('FSRS-5 same-day short-term stability uses w[17] and w[18]: S\' = S * exp(w[17] * (G - 3 + w[18]))', () => {
  const baseS = 3.173;
  for (const rating of [RATINGS.AGAIN, RATINGS.HARD, RATINGS.GOOD, RATINGS.EASY]) {
    const expected = Math.max(0.1, baseS * Math.exp(DEFAULT_W[17] * (rating - 3 + DEFAULT_W[18])));
    const actual = nextShortTermStability(baseS, rating, DEFAULT_W);
    assert.ok(Math.abs(actual - expected) < 1e-12, `rating ${rating}: expected ${expected}, got ${actual}`);
  }

  // Verify scheduleCard triggers the exact short-term formula on elapsedDays === 0
  const fresh = createNewCardState();
  const first = scheduleCard(fresh, RATINGS.GOOD, '2026-06-10');
  const s0 = first.card.stability;

  for (const rating of [RATINGS.AGAIN, RATINGS.HARD, RATINGS.GOOD, RATINGS.EASY]) {
    const sameDay = scheduleCard(first.card, rating, '2026-06-10');
    const expectedS = Math.round(nextShortTermStability(s0, rating, DEFAULT_W) * 10000) / 10000;
    const expectedD = Math.round(nextDifficulty(first.card.difficulty, rating, DEFAULT_W) * 10000) / 10000;
    assert.equal(sameDay.usedShortTermFormula, true);
    assert.equal(sameDay.card.elapsedDays, 0);
    assert.equal(sameDay.card.stability, expectedS, `same-day stability mismatch for rating ${rating}`);
    assert.equal(sameDay.card.difficulty, expectedD, `same-day difficulty mismatch for rating ${rating}`);
  }

  // Verify custom w[17]/w[18] weights visibly change same-day stability
  const customW = DEFAULT_W.slice();
  customW[17] = 0.8;
  customW[18] = 0.25;
  const customSameDay = scheduleCard(first.card, RATINGS.GOOD, '2026-06-10', { weights: customW });
  const expectedCustomS = Math.round(s0 * Math.exp(0.8 * (3 - 3 + 0.25)) * 10000) / 10000;
  assert.equal(customSameDay.card.stability, expectedCustomS);
});

test('FSRS-5 multi-day recall and forget formulas match golden values for Hard/Good/Easy/Again', () => {
  const fresh = createNewCardState();
  const r1 = scheduleCard(fresh, RATINGS.GOOD, '2026-01-01');
  assert.equal(r1.card.state, STATES.REVIEW);
  assert.equal(r1.card.stability, Math.round(DEFAULT_W[2] * 10000) / 10000);
  assert.equal(r1.intervalDays, nextInterval(DEFAULT_W[2], 0.9));
  assert.equal(r1.card.due, '2026-01-04');

  // Review on due date (elapsedDays = 3)
  const elapsed = 3;
  const retr = forgettingCurve(elapsed, r1.card.stability);
  for (const rating of [RATINGS.HARD, RATINGS.GOOD, RATINGS.EASY]) {
    const res = scheduleCard(r1.card, rating, '2026-01-04');
    const expectedS = Math.round(nextRecallStability(r1.card.difficulty, r1.card.stability, retr, rating, DEFAULT_W) * 10000) / 10000;
    assert.equal(res.usedShortTermFormula, false);
    assert.equal(res.card.elapsedDays, elapsed);
    assert.equal(res.card.stability, expectedS);
    assert.equal(res.card.state, STATES.REVIEW);
  }

  // Verify monotonic intervals Hard <= Good < Easy
  const previews = previewAllRatings(r1.card, '2026-01-04');
  assert.ok(previews[RATINGS.HARD].intervalDays <= previews[RATINGS.GOOD].intervalDays);
  assert.ok(previews[RATINGS.GOOD].intervalDays < previews[RATINGS.EASY].intervalDays);

  // Verify multi-day AGAIN uses nextForgetStability and never increases stability
  const forgot = scheduleCard(r1.card, RATINGS.AGAIN, '2026-01-04');
  const expectedForgetS = Math.round(nextForgetStability(r1.card.difficulty, r1.card.stability, retr, DEFAULT_W) * 10000) / 10000;
  assert.equal(forgot.card.stability, expectedForgetS);
  assert.ok(forgot.card.stability <= r1.card.stability);
  assert.equal(forgot.card.state, STATES.RELEARNING);
  assert.equal(forgot.card.lapses, 1);

  // String ratings are accepted identically to numeric 1..4
  const strGood = scheduleCard(r1.card, 'good', '2026-01-04');
  assert.deepEqual(strGood.card, previews[RATINGS.GOOD].card);
});

test('forgetCard resets scheduling state with resetCount true (default) and false', () => {
  let card = createNewCardState();
  card = scheduleCard(card, RATINGS.GOOD, '2026-03-01').card;
  card = scheduleCard(card, RATINGS.AGAIN, card.due).card;
  assert.equal(card.reps, 2);
  assert.equal(card.lapses, 1);
  assert.ok(card.stability > 0);

  const hardReset = forgetCard(card);
  assert.equal(hardReset.state, STATES.NEW);
  assert.equal(hardReset.due, null);
  assert.equal(hardReset.stability, 0);
  assert.equal(hardReset.difficulty, 0);
  assert.equal(hardReset.scheduledDays, 0);
  assert.equal(hardReset.lastReview, null);
  assert.equal(hardReset.reps, 0);
  assert.equal(hardReset.lapses, 0);
  assert.equal(isCardDue(hardReset, '2026-03-01'), true);

  const softReset = forgetCard(card, { resetCount: false });
  assert.equal(softReset.state, STATES.NEW);
  assert.equal(softReset.due, null);
  assert.equal(softReset.stability, 0);
  assert.equal(softReset.reps, 2);
  assert.equal(softReset.lapses, 1);
});

test('learningSteps and relearningSteps control intraday progression and graduation', () => {
  const cfg = {
    learningSteps: [1, 10],
    relearningSteps: [10],
    now: '2026-05-01T10:00:00.000Z',
  };

  // NEW + AGAIN -> step 0 (1 min), due today, lapses stays 0
  const s1 = scheduleCard(createNewCardState(), RATINGS.AGAIN, '2026-05-01', cfg);
  assert.equal(s1.card.state, STATES.LEARNING);
  assert.equal(s1.card.stepIndex, 0);
  assert.equal(s1.card.lapses, 0);
  assert.equal(s1.intervalDays, 0);
  assert.equal(s1.scheduledMinutes, 1);
  assert.equal(s1.card.due, '2026-05-01');
  assert.equal(s1.card.dueAt, '2026-05-01T10:01:00.000Z');
  assert.equal(formatIntervalLabel(s1.intervalDays, s1.scheduledMinutes), '1 分钟');
  assert.equal(isCardDue(s1.card, '2026-05-01', { now: '2026-05-01T10:00:30.000Z' }), false);
  assert.equal(isCardDue(s1.card, '2026-05-01', { now: '2026-05-01T10:01:00.000Z' }), true);

  // LEARNING step 0 + GOOD -> step 1 (10 min), short-term stability applied
  const s2 = scheduleCard(s1.card, RATINGS.GOOD, '2026-05-01', { ...cfg, now: '2026-05-01T10:02:00.000Z' });
  assert.equal(s2.card.state, STATES.LEARNING);
  assert.equal(s2.card.stepIndex, 1);
  assert.equal(s2.scheduledMinutes, 10);
  assert.equal(s2.usedShortTermFormula, true);
  assert.equal(formatIntervalLabel(s2.intervalDays, s2.scheduledMinutes), '10 分钟');

  // LEARNING step 1 + GOOD -> graduates to REVIEW with day interval >= 1
  const s3 = scheduleCard(s2.card, RATINGS.GOOD, '2026-05-01', { ...cfg, now: '2026-05-01T10:15:00.000Z' });
  assert.equal(s3.card.state, STATES.REVIEW);
  assert.ok(s3.intervalDays >= 1);
  assert.equal(s3.scheduledMinutes, 0);
  assert.equal(s3.card.dueAt, null);

  // NEW + EASY graduates immediately even with learningSteps configured
  const easyGrad = scheduleCard(createNewCardState(), RATINGS.EASY, '2026-05-01', cfg);
  assert.equal(easyGrad.card.state, STATES.REVIEW);
  assert.ok(easyGrad.intervalDays >= 1);

  // REVIEW + AGAIN enters RELEARNING at relearningSteps[0] = 10 min, lapses = 1
  const relearn = scheduleCard(s3.card, RATINGS.AGAIN, s3.card.due, cfg);
  assert.equal(relearn.card.state, STATES.RELEARNING);
  assert.equal(relearn.card.lapses, 1);
  assert.equal(relearn.scheduledMinutes, 10);
  assert.equal(relearn.intervalDays, 0);

  // RELEARNING + GOOD graduates back to REVIEW
  const recovered = scheduleCard(relearn.card, RATINGS.GOOD, relearn.card.due, cfg);
  assert.equal(recovered.card.state, STATES.REVIEW);
  assert.ok(recovered.intervalDays >= 1);
});

test('fuzz with deterministic RNG stays within fuzz range, respects maxInterval, and is off in previews', () => {
  const { minIvl, maxIvl } = getFuzzRange(30, 10, 36500);
  assert.ok(minIvl < 30 && maxIvl > 30);
  assert.equal(applyFuzz(30, { elapsedDays: 10, rng: () => 0 }), minIvl);
  assert.equal(applyFuzz(30, { elapsedDays: 10, rng: () => 0.999999 }), maxIvl);
  // Intervals < 3 days never fuzz
  assert.equal(applyFuzz(2, { elapsedDays: 0, rng: () => 0.999 }), 2);

  // Build a mature card with a ~30-day next interval
  let card = scheduleCard(createNewCardState(), RATINGS.EASY, '2026-01-01').card;
  const exact = scheduleCard(card, RATINGS.GOOD, card.due, { enableFuzz: false });
  const lowFuzz = scheduleCard(card, RATINGS.GOOD, card.due, { enableFuzz: true, rng: () => 0 });
  const highFuzz = scheduleCard(card, RATINGS.GOOD, card.due, { enableFuzz: true, rng: () => 0.9999 });
  assert.ok(lowFuzz.intervalDays <= exact.intervalDays);
  assert.ok(highFuzz.intervalDays >= exact.intervalDays);
  assert.ok(lowFuzz.intervalDays < highFuzz.intervalDays);

  // previewAllRatings stays deterministic even if enableFuzz: true is passed
  const p1 = previewAllRatings(card, card.due, { enableFuzz: true, rng: () => 0 });
  const p2 = previewAllRatings(card, card.due, { enableFuzz: true, rng: () => 0.9999 });
  assert.equal(p1[RATINGS.GOOD].intervalDays, p2[RATINGS.GOOD].intervalDays);
});

test('maxInterval strictly caps HARD, GOOD, EASY and fuzzed intervals', () => {
  const cap = 5;
  const fresh = createNewCardState();
  const easyNew = scheduleCard(fresh, RATINGS.EASY, '2026-04-01', { maxInterval: cap, enableFuzz: true, rng: () => 0.9999 });
  assert.ok(easyNew.intervalDays <= cap, `EASY interval ${easyNew.intervalDays} exceeded maxInterval ${cap}`);

  // Mature card with high stability must also stay <= cap
  let mature = scheduleCard(fresh, RATINGS.EASY, '2026-04-01').card;
  mature = scheduleCard(mature, RATINGS.EASY, mature.due).card;
  for (const rating of [RATINGS.HARD, RATINGS.GOOD, RATINGS.EASY]) {
    const res = scheduleCard(mature, rating, mature.due, { maxInterval: cap, enableFuzz: true, rng: () => 0.9999 });
    assert.ok(res.intervalDays <= cap, `rating ${rating} interval ${res.intervalDays} exceeded ${cap}`);
  }
});

test('calendar date boundaries handle leap years, year rollover, DST dates, and reject invalid dates', () => {
  const fresh = createNewCardState();

  // Leap year Feb 28 -> Feb 29 (+1 day on AGAIN)
  const leap = scheduleCard(fresh, RATINGS.AGAIN, '2024-02-28');
  assert.equal(leap.card.due, '2024-02-29');

  // Non-leap year Feb 28 -> Mar 01 (+1 day on AGAIN)
  const nonLeap = scheduleCard(fresh, RATINGS.AGAIN, '2026-02-28');
  assert.equal(nonLeap.card.due, '2026-03-01');

  // Year rollover Dec 31 -> Jan 01
  const yearEnd = scheduleCard(fresh, RATINGS.AGAIN, '2026-12-31');
  assert.equal(yearEnd.card.due, '2027-01-01');

  // US DST spring-forward and fall-back calendar boundaries
  const dstSpring = scheduleCard(fresh, RATINGS.AGAIN, '2026-03-08');
  assert.equal(dstSpring.card.due, '2026-03-09');
  const dstFall = scheduleCard(fresh, RATINGS.AGAIN, '2026-11-01');
  assert.equal(dstFall.card.due, '2026-11-02');

  // Invalid dates and ratings throw RangeError
  assert.throws(() => scheduleCard(fresh, RATINGS.GOOD, '2026-02-30'), RangeError);
  assert.throws(() => scheduleCard(fresh, 5, '2026-03-01'), RangeError);
  assert.equal(isCardDue(leap.card, 'not-a-date'), false);
});

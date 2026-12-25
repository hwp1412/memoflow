'use strict';

// V1 Step 4 — independent FSRS-5.1 math checks.
// The reference helpers below are written from the FSRS-5.1 formulas and the
// official 19-weight default vector; they do not call the engine's helper
// functions for the expected values.

const test = require('node:test');
const assert = require('node:assert/strict');
const fsrs = require('../src/fsrs/fsrs-engine.js');

const { createNewCardState, scheduleCard, RATINGS, STATES, ALGORITHM_VERSION } = fsrs;

const W = [
  0.40255, 1.18385, 3.173, 15.69105,
  7.1949, 0.5345, 1.4604, 0.0046,
  1.54575, 0.1192, 1.01925, 1.9395,
  0.11, 0.29605, 2.2698, 0.2315,
  2.9898, 0.51655, 0.6621,
];
const DECAY = -0.5;
const FACTOR = Math.pow(0.9, 1 / DECAY) - 1;
const RETENTION = 0.9;
const MAX_INTERVAL = 36500;

const round4 = value => Math.round(value * 10000) / 10000;
const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));

function refInitStability(g) { return W[g - 1]; }
function refInitDifficulty(g) { return clamp(W[4] - Math.exp(W[5] * (g - 1)) + 1, 1, 10); }
function refNextDifficulty(d, g) {
  const dPrime = d + (-W[6] * (g - 3) * (10 - d)) / 9;
  return clamp(W[7] * refInitDifficulty(4) + (1 - W[7]) * dPrime, 1, 10);
}
function refRetrievability(elapsedDays, stability) {
  return Math.pow(1 + (FACTOR * elapsedDays) / stability, DECAY);
}
function refNextRecallStability(d, s, r, g) {
  const factor = Math.exp(W[8]) * (11 - d) * Math.pow(s, -W[9])
    * (Math.exp((1 - r) * W[10]) - 1)
    * (g === 2 ? W[15] : 1) * (g === 4 ? W[16] : 1) + 1;
  return Math.max(0.1, s * factor);
}
function refNextForgetStability(d, s, r) {
  const next = W[11] * Math.pow(d, -W[12]) * (Math.pow(s + 1, W[13]) - 1) * Math.exp((1 - r) * W[14]);
  return Math.max(0.1, Math.min(s, next));
}
function refNextInterval(s) {
  return clamp(Math.round((s / FACTOR) * (Math.pow(RETENTION, 1 / DECAY) - 1)), 1, MAX_INTERVAL);
}
function refCalendarAdd(isoDate, days) {
  const [year, month, day] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function expectedNewInterval(g) {
  if (g === RATINGS.AGAIN) return 1; // no learning steps: initial Again is a one-day learning step
  let days = refNextInterval(refInitStability(g));
  if (g === RATINGS.GOOD || g === RATINGS.EASY) {
    days = Math.max(days, refNextInterval(refInitStability(RATINGS.HARD)));
  }
  if (g === RATINGS.EASY) days = Math.max(days, refNextInterval(refInitStability(RATINGS.GOOD)) + 1);
  return days;
}

function expectedReviewDays(d, s, r, g) {
  const nextS = g === RATINGS.AGAIN ? refNextForgetStability(d, s, r) : refNextRecallStability(d, s, r, g);
  const hardS = refNextRecallStability(d, s, r, RATINGS.HARD);
  const goodS = refNextRecallStability(d, s, r, RATINGS.GOOD);
  let days = refNextInterval(nextS);
  if (g === RATINGS.GOOD || g === RATINGS.EASY) days = Math.max(days, refNextInterval(hardS));
  if (g === RATINGS.EASY) days = Math.max(days, refNextInterval(goodS) + 1);
  return days;
}

test('FSRS-5.1 first reviews for Again/Hard/Good/Easy match the standard initial formulas and due dates', () => {
  const today = '2026-09-01';
  const fresh = createNewCardState();
  const expectedState = {
    [RATINGS.AGAIN]: STATES.LEARNING,
    [RATINGS.HARD]: STATES.REVIEW,
    [RATINGS.GOOD]: STATES.REVIEW,
    [RATINGS.EASY]: STATES.REVIEW,
  };

  for (const g of [RATINGS.AGAIN, RATINGS.HARD, RATINGS.GOOD, RATINGS.EASY]) {
    const out = scheduleCard(fresh, g, today);
    const expectedS = round4(refInitStability(g));
    const expectedD = round4(refInitDifficulty(g));
    const expectedDays = expectedNewInterval(g);

    assert.equal(ALGORITHM_VERSION, 'fsrs-5.1');
    assert.equal(out.algorithmVersion, 'fsrs-5.1');
    assert.equal(out.card.algorithmVersion, 'fsrs-5.1');
    assert.equal(out.card.state, expectedState[g], `state for rating ${g}`);
    assert.equal(out.card.stability, expectedS, `initial stability for rating ${g}`);
    assert.equal(out.card.difficulty, expectedD, `initial difficulty for rating ${g}`);
    assert.equal(out.card.scheduledDays, expectedDays, `scheduledDays for rating ${g}`);
    assert.equal(out.intervalDays, expectedDays, `intervalDays for rating ${g}`);
    assert.equal(out.card.due, refCalendarAdd(today, expectedDays), `due for rating ${g}`);
    assert.equal(out.card.reps, 1);
    assert.equal(out.card.lapses, 0);
  }

  // Concrete FSRS-5.1 first-review values (official weight vector).
  assert.deepEqual(
    [1, 2, 3, 4].map(g => [scheduleCard(fresh, g, today).card.stability, scheduleCard(fresh, g, today).card.difficulty, scheduleCard(fresh, g, today).card.scheduledDays]),
    [[0.4026, 7.1949, 1], [1.1839, 6.4883, 1], [3.173, 5.2824, 3], [15.6911, 3.2245, 16]],
  );
});

test('FSRS-5.1 multi-round recall/forget updates match the standard formulas and calendar due dates', () => {
  let card = scheduleCard(createNewCardState(), RATINGS.GOOD, '2026-09-01').card;
  assert.equal(card.stability, 3.173);
  assert.equal(card.difficulty, 5.2824);
  assert.equal(card.scheduledDays, 3);
  assert.equal(card.due, '2026-09-04');

  const sequence = [RATINGS.GOOD, RATINGS.GOOD, RATINGS.HARD, RATINGS.EASY];
  for (const rating of sequence) {
    const today = card.due;
    const elapsed = Math.round((Date.parse(today) - Date.parse(card.lastReview)) / 86400000);
    const retrievability = refRetrievability(elapsed, card.stability);
    const expectedS = rating === RATINGS.AGAIN
      ? refNextForgetStability(card.difficulty, card.stability, retrievability)
      : refNextRecallStability(card.difficulty, card.stability, retrievability, rating);
    const expectedD = refNextDifficulty(card.difficulty, rating);
    const expectedDays = expectedReviewDays(card.difficulty, card.stability, retrievability, rating);
    const out = scheduleCard(card, rating, today);

    assert.equal(out.card.elapsedDays, elapsed);
    assert.equal(out.retrievability, round4(retrievability));
    assert.equal(out.card.stability, round4(expectedS), `stability at ${today}, rating ${rating}`);
    assert.equal(out.card.difficulty, round4(expectedD), `difficulty at ${today}, rating ${rating}`);
    assert.equal(out.card.scheduledDays, expectedDays, `scheduledDays at ${today}, rating ${rating}`);
    assert.equal(out.card.due, refCalendarAdd(today, expectedDays), `due at ${today}, rating ${rating}`);
    assert.equal(out.usedShortTermFormula, false);
    card = out.card;
  }

  assert.deepEqual(
    { stability: card.stability, difficulty: card.difficulty, scheduledDays: card.scheduledDays, due: card.due, elapsedDays: card.elapsedDays },
    { stability: 285.0345, difficulty: 5.3634, scheduledDays: 285, due: '2027-09-20', elapsedDays: 50 },
  );
});

test('FSRS-5.1 four rating outcomes after a recalled review follow the forget/recall branches', () => {
  const first = scheduleCard(createNewCardState(), RATINGS.GOOD, '2026-09-01').card;
  const today = first.due; // 2026-09-04, elapsed 3 days
  const r = refRetrievability(3, first.stability);
  // Derive all four expected values from the independent formulas, then
  // assert the engine result including state transitions.
  for (const g of [RATINGS.AGAIN, RATINGS.HARD, RATINGS.GOOD, RATINGS.EASY]) {
    const out = scheduleCard(first, g, today);
    const expectedS = g === RATINGS.AGAIN
      ? refNextForgetStability(first.difficulty, first.stability, r)
      : refNextRecallStability(first.difficulty, first.stability, r, g);
    assert.equal(out.card.stability, round4(expectedS), `second-review stability rating ${g}`);
    assert.equal(out.card.difficulty, round4(refNextDifficulty(first.difficulty, g)), `second-review difficulty rating ${g}`);
    if (g === RATINGS.AGAIN) {
      assert.equal(out.card.state, STATES.RELEARNING);
      assert.equal(out.card.lapses, 1);
      assert.equal(out.card.scheduledDays, 1);
      assert.equal(out.card.due, refCalendarAdd(today, 1));
    } else {
      assert.equal(out.card.state, STATES.REVIEW);
      assert.equal(out.card.lapses, 0);
      assert.equal(out.card.scheduledDays, expectedReviewDays(first.difficulty, first.stability, r, g));
      assert.equal(out.card.due, refCalendarAdd(today, out.card.scheduledDays));
    }
  }
});

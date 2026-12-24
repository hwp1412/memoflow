'use strict';

const { addCalendarDays, calendarDayDifference, isValidDateString } = require('../scheduling/dates.js');

const DEFAULT_W = Object.freeze([
  0.40255, 1.18385, 3.173, 15.69105,
  7.1949, 0.5345, 1.4604, 0.0046,
  1.54575, 0.1192, 1.01925, 1.9395,
  0.11, 0.29605, 2.2698, 0.2315,
  2.9898, 0.51655, 0.6621,
]);

const DECAY = -0.5;
const FACTOR = Math.pow(0.9, 1 / DECAY) - 1; // 19 / 81

const RATINGS = Object.freeze({
  AGAIN: 1,
  HARD: 2,
  GOOD: 3,
  EASY: 4,
});

const STATES = Object.freeze({
  NEW: 'new',
  LEARNING: 'learning',
  REVIEW: 'review',
  RELEARNING: 'relearning',
});

const DEFAULT_DESIRED_RETENTION = 0.9;
const DEFAULT_MAX_INTERVAL = 36500;
const DEFAULT_LEECH_THRESHOLD = 8;

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

function forgettingCurve(elapsedDays, stability) {
  const s = Math.max(0.1, Number(stability) || 0.1);
  const t = Math.max(0, Number(elapsedDays) || 0);
  return Math.pow(1 + (FACTOR * t) / s, DECAY);
}

function nextInterval(stability, desiredRetention = DEFAULT_DESIRED_RETENTION, maxInterval = DEFAULT_MAX_INTERVAL) {
  const s = Math.max(0.1, Number(stability) || 0.1);
  const r = clamp(Number(desiredRetention) || DEFAULT_DESIRED_RETENTION, 0.7, 0.97);
  const raw = (s / FACTOR) * (Math.pow(r, 1 / DECAY) - 1);
  return clamp(Math.round(raw), 1, Math.max(1, Math.floor(Number(maxInterval) || DEFAULT_MAX_INTERVAL)));
}

function initDifficulty(rating, w = DEFAULT_W) {
  const r = clamp(Number(rating) || 3, 1, 4);
  return clamp(w[4] - Math.exp(w[5] * (r - 1)) + 1, 1, 10);
}

function initStability(rating, w = DEFAULT_W) {
  const idx = clamp(Math.round(Number(rating) || 3), 1, 4) - 1;
  return Math.max(0.1, w[idx]);
}

function nextDifficulty(difficulty, rating, w = DEFAULT_W) {
  const d = clamp(Number(difficulty) || initDifficulty(3, w), 1, 10);
  const r = clamp(Number(rating) || 3, 1, 4);
  const deltaD = -w[6] * (r - 3);
  const dPrime = d + (deltaD * (10 - d)) / 9;
  const meanReverted = w[7] * initDifficulty(RATINGS.EASY, w) + (1 - w[7]) * dPrime;
  return clamp(meanReverted, 1, 10);
}

function nextRecallStability(difficulty, stability, retrievability, rating, w = DEFAULT_W) {
  const d = clamp(Number(difficulty) || 5, 1, 10);
  const s = Math.max(0.1, Number(stability) || 0.1);
  const r = clamp(Number(retrievability) || 0.9, 0.01, 1);
  const hardPenalty = rating === RATINGS.HARD ? w[15] : 1;
  const easyBonus = rating === RATINGS.EASY ? w[16] : 1;
  const factor = Math.exp(w[8])
    * (11 - d)
    * Math.pow(s, -w[9])
    * (Math.exp((1 - r) * w[10]) - 1)
    * hardPenalty
    * easyBonus
    + 1;
  return Math.max(0.1, s * factor);
}

function nextForgetStability(difficulty, stability, retrievability, w = DEFAULT_W) {
  const d = clamp(Number(difficulty) || 5, 1, 10);
  const s = Math.max(0.1, Number(stability) || 0.1);
  const r = clamp(Number(retrievability) || 0.5, 0.01, 1);
  const sNew = w[11]
    * Math.pow(d, -w[12])
    * (Math.pow(s + 1, w[13]) - 1)
    * Math.exp((1 - r) * w[14]);
  return Math.max(0.1, Math.min(s, sNew));
}

function createNewCardState() {
  return {
    state: STATES.NEW,
    due: null,
    stability: 0,
    difficulty: 0,
    elapsedDays: 0,
    scheduledDays: 0,
    reps: 0,
    lapses: 0,
    lastReview: null,
  };
}

function isCardDue(cardState, todayIso) {
  if (!cardState || cardState.state === STATES.NEW || !cardState.due) return true;
  if (!isValidDateString(todayIso)) return false;
  return cardState.due <= todayIso;
}

function scheduleCard(cardState, rating, todayIso, config = {}) {
  const r = Number(rating);
  if (![1, 2, 3, 4].includes(r)) {
    throw new RangeError(`FSRS rating must be 1..4, received ${rating}`);
  }
  if (!isValidDateString(todayIso)) {
    throw new RangeError(`todayIso must be a valid YYYY-MM-DD date, received ${todayIso}`);
  }

  const w = Array.isArray(config.weights) && config.weights.length >= 19 ? config.weights : DEFAULT_W;
  const desiredRetention = config.desiredRetention ?? DEFAULT_DESIRED_RETENTION;
  const maxInterval = config.maxInterval ?? DEFAULT_MAX_INTERVAL;
  const leechThreshold = Math.max(2, Math.floor(Number(config.leechThreshold) || DEFAULT_LEECH_THRESHOLD));

  const prev = cardState && typeof cardState === 'object' ? cardState : createNewCardState();
  const isNew = !prev.state || prev.state === STATES.NEW || !(Number(prev.stability) > 0);
  const elapsedDays = (!isNew && prev.lastReview && isValidDateString(prev.lastReview))
    ? Math.max(0, calendarDayDifference(todayIso, prev.lastReview))
    : 0;
  const retrievability = isNew ? 1 : forgettingCurve(elapsedDays, prev.stability);

  let nextS;
  let nextD;
  let scheduledDays;
  let nextState;
  let lapses = Math.max(0, Math.floor(Number(prev.lapses) || 0));

  if (isNew) {
    nextS = initStability(r, w);
    nextD = initDifficulty(r, w);
    if (r === RATINGS.AGAIN) {
      lapses += 1;
      scheduledDays = 1;
      nextState = STATES.RELEARNING;
    } else {
      scheduledDays = nextInterval(nextS, desiredRetention, maxInterval);
      if (r === RATINGS.GOOD) {
        const hardI = nextInterval(initStability(RATINGS.HARD, w), desiredRetention, maxInterval);
        scheduledDays = Math.max(scheduledDays, hardI);
      } else if (r === RATINGS.EASY) {
        const goodI = nextInterval(initStability(RATINGS.GOOD, w), desiredRetention, maxInterval);
        scheduledDays = Math.max(scheduledDays, goodI + 1);
      }
      nextState = STATES.REVIEW;
    }
  } else {
    nextD = nextDifficulty(prev.difficulty, r, w);
    if (r === RATINGS.AGAIN) {
      nextS = nextForgetStability(prev.difficulty, prev.stability, retrievability, w);
      lapses += 1;
      scheduledDays = 1;
      nextState = STATES.RELEARNING;
    } else {
      nextS = nextRecallStability(prev.difficulty, prev.stability, retrievability, r, w);
      scheduledDays = nextInterval(nextS, desiredRetention, maxInterval);
      if (r === RATINGS.GOOD || r === RATINGS.EASY) {
        const hardS = nextRecallStability(prev.difficulty, prev.stability, retrievability, RATINGS.HARD, w);
        const hardI = nextInterval(hardS, desiredRetention, maxInterval);
        scheduledDays = Math.max(scheduledDays, hardI);
      }
      if (r === RATINGS.EASY) {
        const goodS = nextRecallStability(prev.difficulty, prev.stability, retrievability, RATINGS.GOOD, w);
        const goodI = nextInterval(goodS, desiredRetention, maxInterval);
        scheduledDays = Math.max(scheduledDays, goodI + 1);
      }
      nextState = STATES.REVIEW;
    }
  }

  const card = {
    state: nextState,
    due: addCalendarDays(todayIso, scheduledDays),
    stability: round4(nextS),
    difficulty: round4(nextD),
    elapsedDays,
    scheduledDays,
    reps: Math.max(0, Math.floor(Number(prev.reps) || 0)) + 1,
    lapses,
    lastReview: todayIso,
  };

  return {
    card,
    intervalDays: scheduledDays,
    retrievability: round4(retrievability),
    isLeech: lapses >= leechThreshold,
  };
}

function previewAllRatings(cardState, todayIso, config = {}) {
  return {
    [RATINGS.AGAIN]: scheduleCard(cardState, RATINGS.AGAIN, todayIso, config),
    [RATINGS.HARD]: scheduleCard(cardState, RATINGS.HARD, todayIso, config),
    [RATINGS.GOOD]: scheduleCard(cardState, RATINGS.GOOD, todayIso, config),
    [RATINGS.EASY]: scheduleCard(cardState, RATINGS.EASY, todayIso, config),
  };
}

function formatIntervalLabel(days) {
  const d = Math.max(1, Math.round(Number(days) || 1));
  if (d < 30) return `${d} 天`;
  if (d < 365) {
    const months = Math.round((d / 30) * 10) / 10;
    return `${months} 个月`;
  }
  const years = Math.round((d / 365) * 10) / 10;
  return `${years} 年`;
}

module.exports = {
  DEFAULT_W,
  RATINGS,
  STATES,
  DEFAULT_DESIRED_RETENTION,
  DEFAULT_MAX_INTERVAL,
  DEFAULT_LEECH_THRESHOLD,
  forgettingCurve,
  nextInterval,
  initDifficulty,
  initStability,
  nextDifficulty,
  nextRecallStability,
  nextForgetStability,
  createNewCardState,
  isCardDue,
  scheduleCard,
  previewAllRatings,
  formatIntervalLabel,
};

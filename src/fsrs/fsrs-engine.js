'use strict';

const { addCalendarDays, calendarDayDifference, isValidDateString } = require('../scheduling/dates.js');

const ALGORITHM_VERSION = 'fsrs-5.1';

// Official FSRS-5 default 19-parameter vector (w[0]..w[18]).
// w[17] and w[18] govern same-day short-term stability updates.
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

const RATING_NAMES = Object.freeze({
  1: 'again',
  2: 'hard',
  3: 'good',
  4: 'easy',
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
const DEFAULT_LEARNING_STEPS = Object.freeze([]);
const DEFAULT_RELEARNING_STEPS = Object.freeze([]);

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

function normalizeRating(rating) {
  if (typeof rating === 'string') {
    const key = rating.trim().toLowerCase();
    if (key === 'again') return RATINGS.AGAIN;
    if (key === 'hard') return RATINGS.HARD;
    if (key === 'good') return RATINGS.GOOD;
    if (key === 'easy') return RATINGS.EASY;
  }
  const n = Number(rating);
  if ([1, 2, 3, 4].includes(n)) return n;
  throw new RangeError(`FSRS rating must be 1..4 or again/hard/good/easy, received ${rating}`);
}

function normalizeSteps(steps) {
  if (!Array.isArray(steps) || !steps.length) return [];
  const out = [];
  for (const step of steps) {
    const minutes = Number(step);
    if (Number.isFinite(minutes) && minutes > 0) {
      out.push(minutes);
    }
  }
  return out;
}

function normalizeMaxInterval(maxInterval) {
  const n = Number(maxInterval);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_MAX_INTERVAL;
  return Math.max(1, Math.floor(n));
}

function forgettingCurve(elapsedDays, stability) {
  const s = Math.max(0.1, Number(stability) || 0.1);
  const t = Math.max(0, Number(elapsedDays) || 0);
  return Math.pow(1 + (FACTOR * t) / s, DECAY);
}

function nextInterval(stability, desiredRetention = DEFAULT_DESIRED_RETENTION, maxInterval = DEFAULT_MAX_INTERVAL) {
  const s = Math.max(0.1, Number(stability) || 0.1);
  const r = clamp(Number(desiredRetention) || DEFAULT_DESIRED_RETENTION, 0.7, 0.97);
  const maxI = normalizeMaxInterval(maxInterval);
  const raw = (s / FACTOR) * (Math.pow(r, 1 / DECAY) - 1);
  return clamp(Math.round(raw), 1, maxI);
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

// Official FSRS-5 same-day short-term stability update:
// S'(S, G) = S * exp(w[17] * (G - 3 + w[18]))
function nextShortTermStability(stability, rating, w = DEFAULT_W) {
  const s = Math.max(0.1, Number(stability) || 0.1);
  const g = clamp(Number(rating) || 3, 1, 4);
  return Math.max(0.1, s * Math.exp(w[17] * (g - 3 + w[18])));
}

function getFuzzRange(interval, elapsedDays = 0, maxInterval = DEFAULT_MAX_INTERVAL) {
  const maxI = normalizeMaxInterval(maxInterval);
  const ivl = clamp(Math.round(Number(interval) || 1), 1, maxI);
  if (ivl < 3) return { minIvl: ivl, maxIvl: ivl };

  let delta = 1.0;
  const ranges = [
    { start: 2.5, end: 7.0, factor: 0.15 },
    { start: 7.0, end: 20.0, factor: 0.10 },
    { start: 20.0, end: Infinity, factor: 0.05 },
  ];
  for (const range of ranges) {
    delta += range.factor * Math.max(Math.min(ivl, range.end) - range.start, 0.0);
  }
  let minIvl = Math.max(2, Math.round(ivl - delta));
  const maxIvl = Math.min(Math.round(ivl + delta), maxI);
  if (ivl > elapsedDays) {
    minIvl = Math.max(minIvl, Math.max(0, Math.floor(Number(elapsedDays) || 0)) + 1);
  }
  minIvl = Math.min(minIvl, maxIvl);
  return { minIvl, maxIvl };
}

function applyFuzz(interval, { elapsedDays = 0, maxInterval = DEFAULT_MAX_INTERVAL, rng = null } = {}) {
  const maxI = normalizeMaxInterval(maxInterval);
  const ivl = clamp(Math.round(Number(interval) || 1), 1, maxI);
  if (ivl < 3) return ivl;
  const { minIvl, maxIvl } = getFuzzRange(ivl, elapsedDays, maxI);
  if (minIvl >= maxIvl) return minIvl;
  const sample = typeof rng === 'function' ? Number(rng()) : Math.random();
  const safeSample = Number.isFinite(sample) ? clamp(sample, 0, 0.9999999999) : 0.5;
  return clamp(Math.floor(safeSample * (maxIvl - minIvl + 1) + minIvl), 1, maxI);
}

function createNewCardState() {
  return {
    state: STATES.NEW,
    due: null,
    dueAt: null,
    stability: 0,
    difficulty: 0,
    elapsedDays: 0,
    scheduledDays: 0,
    scheduledMinutes: 0,
    stepIndex: 0,
    reps: 0,
    lapses: 0,
    lastReview: null,
    algorithmVersion: ALGORITHM_VERSION,
  };
}

function forgetCard(cardState, { resetCount = true } = {}) {
  const prev = cardState && typeof cardState === 'object' ? cardState : createNewCardState();
  return {
    state: STATES.NEW,
    due: null,
    dueAt: null,
    stability: 0,
    difficulty: 0,
    elapsedDays: 0,
    scheduledDays: 0,
    scheduledMinutes: 0,
    stepIndex: 0,
    reps: resetCount ? 0 : Math.max(0, Math.floor(Number(prev.reps) || 0)),
    lapses: resetCount ? 0 : Math.max(0, Math.floor(Number(prev.lapses) || 0)),
    lastReview: null,
    algorithmVersion: ALGORITHM_VERSION,
  };
}

function isCardDue(cardState, todayIso, options = {}) {
  if (!cardState || !cardState.due) return true;
  if (!isValidDateString(todayIso)) return false;
  if (cardState.state === STATES.NEW) {
    // Unscheduled new cards have due: null (handled above). Manually seeded new cards
    // (e.g. Schedule cloze with a custom future initialDueDate) respect their due date.
    return cardState.due <= todayIso;
  }
  if (cardState.due < todayIso) return true;
  if (cardState.due > todayIso) return false;
  // Same calendar day: if an intraday timestamp (dueAt) and `now` are both provided,
  // respect the step timestamp unless `ignoreIntradayTime` is set.
  if (cardState.dueAt && options.now != null && !options.ignoreIntradayTime) {
    const nowMs = options.now instanceof Date ? options.now.getTime() : Date.parse(String(options.now));
    const dueMs = Date.parse(String(cardState.dueAt));
    if (Number.isFinite(nowMs) && Number.isFinite(dueMs)) {
      return dueMs <= nowMs;
    }
  }
  return true;
}

function computeDueAt(nowInput, minutes) {
  if (nowInput == null || !(minutes > 0)) return null;
  const baseMs = nowInput instanceof Date ? nowInput.getTime() : Date.parse(String(nowInput));
  if (!Number.isFinite(baseMs)) return null;
  return new Date(baseMs + Math.round(minutes * 60 * 1000)).toISOString();
}

function resolveDayInterval(nextS, rating, { desiredRetention, maxInterval, hardBaseS, goodBaseS }) {
  let days = nextInterval(nextS, desiredRetention, maxInterval);
  if ((rating === RATINGS.GOOD || rating === RATINGS.EASY) && hardBaseS != null) {
    const hardI = nextInterval(hardBaseS, desiredRetention, maxInterval);
    days = Math.max(days, hardI);
  }
  if (rating === RATINGS.EASY && goodBaseS != null) {
    const goodI = nextInterval(goodBaseS, desiredRetention, maxInterval);
    days = Math.max(days, goodI + 1);
  }
  return clamp(days, 1, maxInterval);
}

function scheduleCard(cardState, rating, todayIso, config = {}) {
  const r = normalizeRating(rating);
  if (!isValidDateString(todayIso)) {
    throw new RangeError(`todayIso must be a valid YYYY-MM-DD date, received ${todayIso}`);
  }

  const w = Array.isArray(config.weights) && config.weights.length >= 19 ? config.weights : DEFAULT_W;
  const desiredRetention = config.desiredRetention ?? DEFAULT_DESIRED_RETENTION;
  const maxInterval = normalizeMaxInterval(config.maxInterval ?? DEFAULT_MAX_INTERVAL);
  const leechThreshold = Math.max(2, Math.floor(Number(config.leechThreshold) || DEFAULT_LEECH_THRESHOLD));
  const learningSteps = normalizeSteps(config.learningSteps ?? DEFAULT_LEARNING_STEPS);
  const relearningSteps = normalizeSteps(config.relearningSteps ?? DEFAULT_RELEARNING_STEPS);
  const enableFuzz = Boolean(config.enableFuzz ?? config.fuzz ?? false);
  const rng = typeof config.rng === 'function' ? config.rng : null;

  const prev = cardState && typeof cardState === 'object' ? cardState : createNewCardState();
  const prevState = prev.state || STATES.NEW;
  const isNew = !prev.state || prevState === STATES.NEW || !(Number(prev.stability) > 0);
  const elapsedDays = (!isNew && prev.lastReview && isValidDateString(prev.lastReview))
    ? Math.max(0, calendarDayDifference(todayIso, prev.lastReview))
    : 0;
  const isSameDay = !isNew && elapsedDays === 0;
  const retrievability = isNew ? 1 : forgettingCurve(elapsedDays, prev.stability);
  const prevStepIndex = Math.max(0, Math.floor(Number(prev.stepIndex) || 0));

  let nextS;
  let nextD;
  let scheduledDays = 0;
  let scheduledMinutes = 0;
  let stepIndex = 0;
  let nextState;
  let lapses = Math.max(0, Math.floor(Number(prev.lapses) || 0));
  let usedShortTermFormula = false;

  if (isNew) {
    nextS = initStability(r, w);
    nextD = initDifficulty(r, w);

    if (learningSteps.length > 0 && r !== RATINGS.EASY) {
      nextState = STATES.LEARNING;
      if (r === RATINGS.AGAIN) {
        stepIndex = 0;
        scheduledMinutes = learningSteps[0];
      } else if (r === RATINGS.HARD) {
        stepIndex = 0;
        scheduledMinutes = learningSteps.length > 1
          ? Math.round(((learningSteps[0] + learningSteps[1]) / 2) * 10) / 10
          : Math.round(learningSteps[0] * 1.5 * 10) / 10;
      } else if (r === RATINGS.GOOD) {
        if (learningSteps.length > 1) {
          stepIndex = 1;
          scheduledMinutes = learningSteps[1];
        } else {
          nextState = STATES.REVIEW;
          scheduledDays = resolveDayInterval(nextS, r, {
            desiredRetention,
            maxInterval,
            hardBaseS: initStability(RATINGS.HARD, w),
            goodBaseS: initStability(RATINGS.GOOD, w),
          });
        }
      }
    } else if (r === RATINGS.AGAIN) {
      // New card rated AGAIN enters LEARNING and MUST NOT increment lapses.
      nextState = STATES.LEARNING;
      stepIndex = 0;
      scheduledDays = 1;
    } else {
      nextState = STATES.REVIEW;
      scheduledDays = resolveDayInterval(nextS, r, {
        desiredRetention,
        maxInterval,
        hardBaseS: initStability(RATINGS.HARD, w),
        goodBaseS: initStability(RATINGS.GOOD, w),
      });
    }
  } else {
    nextD = nextDifficulty(prev.difficulty, r, w);

    if (isSameDay) {
      // Official FSRS-5 same-day short-term stability update using w[17] and w[18].
      nextS = nextShortTermStability(prev.stability, r, w);
      usedShortTermFormula = true;
    } else if (r === RATINGS.AGAIN) {
      nextS = nextForgetStability(prev.difficulty, prev.stability, retrievability, w);
    } else {
      nextS = nextRecallStability(prev.difficulty, prev.stability, retrievability, r, w);
    }

    const hardBaseS = isSameDay
      ? nextShortTermStability(prev.stability, RATINGS.HARD, w)
      : nextRecallStability(prev.difficulty, prev.stability, retrievability, RATINGS.HARD, w);
    const goodBaseS = isSameDay
      ? nextShortTermStability(prev.stability, RATINGS.GOOD, w)
      : nextRecallStability(prev.difficulty, prev.stability, retrievability, RATINGS.GOOD, w);

    if (prevState === STATES.LEARNING) {
      if (r === RATINGS.AGAIN) {
        // Still in initial learning: never increment lapses.
        nextState = STATES.LEARNING;
        stepIndex = 0;
        if (learningSteps.length > 0) {
          scheduledMinutes = learningSteps[0];
        } else {
          scheduledDays = 1;
        }
      } else if (r === RATINGS.HARD && learningSteps.length > 0) {
        nextState = STATES.LEARNING;
        stepIndex = clamp(prevStepIndex, 0, learningSteps.length - 1);
        scheduledMinutes = learningSteps[stepIndex];
      } else if (r === RATINGS.GOOD && learningSteps.length > 0 && prevStepIndex + 1 < learningSteps.length) {
        nextState = STATES.LEARNING;
        stepIndex = prevStepIndex + 1;
        scheduledMinutes = learningSteps[stepIndex];
      } else {
        nextState = STATES.REVIEW;
        stepIndex = 0;
        scheduledDays = resolveDayInterval(nextS, r, {
          desiredRetention,
          maxInterval,
          hardBaseS,
          goodBaseS,
        });
      }
    } else if (r === RATINGS.AGAIN) {
      // Graduated REVIEW or RELEARNING card rated AGAIN increments lapses.
      lapses += 1;
      nextState = STATES.RELEARNING;
      stepIndex = 0;
      if (relearningSteps.length > 0) {
        scheduledMinutes = relearningSteps[0];
      } else {
        scheduledDays = 1;
      }
    } else if (prevState === STATES.RELEARNING && relearningSteps.length > 0 && r !== RATINGS.EASY) {
      if (r === RATINGS.HARD) {
        nextState = STATES.RELEARNING;
        stepIndex = clamp(prevStepIndex, 0, relearningSteps.length - 1);
        scheduledMinutes = relearningSteps[stepIndex];
      } else if (r === RATINGS.GOOD && prevStepIndex + 1 < relearningSteps.length) {
        nextState = STATES.RELEARNING;
        stepIndex = prevStepIndex + 1;
        scheduledMinutes = relearningSteps[stepIndex];
      } else {
        nextState = STATES.REVIEW;
        stepIndex = 0;
        scheduledDays = resolveDayInterval(nextS, r, {
          desiredRetention,
          maxInterval,
          hardBaseS,
          goodBaseS,
        });
      }
    } else {
      nextState = STATES.REVIEW;
      stepIndex = 0;
      scheduledDays = resolveDayInterval(nextS, r, {
        desiredRetention,
        maxInterval,
        hardBaseS,
        goodBaseS,
      });
    }
  }

  // Apply optional fuzz only to graduated day-based intervals (>= 3 days).
  if (enableFuzz && nextState === STATES.REVIEW && scheduledDays >= 3) {
    scheduledDays = applyFuzz(scheduledDays, { elapsedDays, maxInterval, rng });
  }
  if (scheduledDays > 0) {
    scheduledDays = clamp(scheduledDays, 1, maxInterval);
  }

  const due = scheduledDays > 0 ? addCalendarDays(todayIso, scheduledDays) : todayIso;
  const dueAt = scheduledDays === 0 && scheduledMinutes > 0
    ? computeDueAt(config.now, scheduledMinutes)
    : null;

  const card = {
    state: nextState,
    due,
    dueAt,
    stability: round4(nextS),
    difficulty: round4(nextD),
    elapsedDays,
    scheduledDays,
    scheduledMinutes,
    stepIndex,
    reps: Math.max(0, Math.floor(Number(prev.reps) || 0)) + 1,
    lapses,
    lastReview: todayIso,
    algorithmVersion: ALGORITHM_VERSION,
  };

  return {
    card,
    intervalDays: scheduledDays,
    scheduledMinutes,
    retrievability: round4(retrievability),
    isLeech: lapses >= leechThreshold,
    usedShortTermFormula,
    algorithmVersion: ALGORITHM_VERSION,
  };
}

function previewAllRatings(cardState, todayIso, config = {}) {
  // Previews disable fuzz by default so UI labels remain stable across renders.
  const previewConfig = { ...config, enableFuzz: false, fuzz: false };
  return {
    [RATINGS.AGAIN]: scheduleCard(cardState, RATINGS.AGAIN, todayIso, previewConfig),
    [RATINGS.HARD]: scheduleCard(cardState, RATINGS.HARD, todayIso, previewConfig),
    [RATINGS.GOOD]: scheduleCard(cardState, RATINGS.GOOD, todayIso, previewConfig),
    [RATINGS.EASY]: scheduleCard(cardState, RATINGS.EASY, todayIso, previewConfig),
  };
}

function formatIntervalLabel(days, scheduledMinutes = 0) {
  const numDays = Number(days);
  const mins = Number(scheduledMinutes);
  if ((!Number.isFinite(numDays) || numDays <= 0) && Number.isFinite(mins) && mins > 0) {
    if (mins < 1) return '< 1 分钟';
    if (mins < 60) return `${Math.round(mins)} 分钟`;
    const hours = Math.round((mins / 60) * 10) / 10;
    return `${hours} 小时`;
  }
  const d = Math.max(1, Math.round(numDays || 1));
  if (d < 30) return `${d} 天`;
  if (d < 365) {
    const months = Math.round((d / 30) * 10) / 10;
    return `${months} 个月`;
  }
  const years = Math.round((d / 365) * 10) / 10;
  return `${years} 年`;
}

module.exports = {
  ALGORITHM_VERSION,
  DEFAULT_W,
  RATINGS,
  RATING_NAMES,
  STATES,
  DEFAULT_DESIRED_RETENTION,
  DEFAULT_MAX_INTERVAL,
  DEFAULT_LEECH_THRESHOLD,
  DEFAULT_LEARNING_STEPS,
  DEFAULT_RELEARNING_STEPS,
  normalizeRating,
  forgettingCurve,
  nextInterval,
  initDifficulty,
  initStability,
  nextDifficulty,
  nextRecallStability,
  nextForgetStability,
  nextShortTermStability,
  getFuzzRange,
  applyFuzz,
  createNewCardState,
  forgetCard,
  forget: forgetCard,
  isCardDue,
  scheduleCard,
  previewAllRatings,
  formatIntervalLabel,
};

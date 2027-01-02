'use strict';

// Interval mathematics for MF-1.0 (formerly MF-US-1 / MF-US-1.1-C1, SPEC A3.3, A4.1).
//
// PR-01 scope: the formulas only. No event state machine, no review_count,
// no last_reviewed, no idempotency and no persistence — those belong to
// applyEvent() in PR-02 (owner decision, section 四.2/四.3).
//
// Two distinct rounding contracts live here:
//
//   roundHalfUp(x)              strict floor(x + 0.5) on the value supplied.
//                               Arbitrary floats are NOT snapped: a genuine
//                               0.4999999996 stays 0.
//   computeNextIntervalDays()   MF-1.0:
//                               - first review (review_count === 0), missing
//                                 last_reviewed, or t >= I: exact decimal I x A,
//                                 then floor(product + 1/2) clamped to 1..3650.
//                               - t === 0 (same-day repeat): keep I clamped.
//                               - 0 < t < I (early review): exact rational
//                                 I + floor(((a - b) * t) / b) clamped.
//                               - t < 0 (future last_reviewed): throws
//                                 E_FUTURE_LAST_REVIEWED.

const { fail } = require('./errors.js');
const { SPEC_CONFIG } = require('./constants.js');
const { calendarDayDifference } = require('./dates.js');
const { assertPlainObject, assertConfig, validateIntervalDays, validateAFactor } = require('./schema.js');
const {
  toRational,
  multiplyRationals,
  exactEarlyIncrement,
  roundHalfUpRational,
  rationalToDecimalString,
  toSafeNumber,
} = require('./decimal.js');

// SPEC A3.3: roundHalfUp(x) = floor(x + 0.5), for non-negative values.
//
// Implemented as floor(x) + (fraction >= 0.5) because evaluating `x + 0.5`
// directly can round the sum up: the double just below 0.5 (0.49999999999999994)
// yields exactly 1.0 when 0.5 is added to it. For x >= 0 the subtraction
// `x - Math.floor(x)` is exact (Sterbenz), so the comparison with the exact
// 0.5 is exact too. The function is strict: it never widens a value towards a
// half-integer.
function roundHalfUp(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail('E_ROUND_TYPE', 'roundHalfUp expects a finite number', { value });
  }
  if (value < 0) {
    fail('E_NEGATIVE_INPUT', 'roundHalfUp is defined for non-negative values only (SPEC A3.3)', { value });
  }
  const whole = Math.floor(value);
  const fraction = value - whole;
  return fraction >= 0.5 ? whole + 1 : whole;
}

function clamp(value, lower, upper) {
  return Math.min(upper, Math.max(lower, value));
}

// Exact decimal product of an integer and an A-Factor.
function exactProduct(intervalDays, aFactor) {
  return multiplyRationals(toRational(intervalDays, 'mf_interval_days'), toRational(aFactor, 'a_factor'));
}

// Resolve local natural-day distance `today - last_reviewed` for MF-1.0.
// Returns `null` when review_count === 0 or no valid prior review date exists
// (so callers fall back to full growth C(H(I * A))). Never substitutes
// postpone, modified, or created dates for last_reviewed. Throws
// E_FUTURE_LAST_REVIEWED when last_reviewed is later than today (t < 0).
function resolveElapsedDays(input) {
  if (input.elapsedDays !== undefined && input.elapsedDays !== null) {
    if (typeof input.elapsedDays !== 'number' || !Number.isInteger(input.elapsedDays) || !Number.isFinite(input.elapsedDays)) {
      fail('E_ELAPSED_DAYS_TYPE', 'elapsedDays must be an integer', { field: 'elapsedDays', value: input.elapsedDays });
    }
    if (input.elapsedDays < 0) {
      fail('E_FUTURE_LAST_REVIEWED', 'elapsedDays cannot be negative (last_reviewed is later than today)', {
        field: 'elapsedDays',
        value: input.elapsedDays,
      });
    }
    return input.review_count === 0 ? null : input.elapsedDays;
  }
  if (input.last_reviewed != null && input.today != null) {
    const diff = calendarDayDifference(input.today, input.last_reviewed, 'last_reviewed');
    if (diff < 0) {
      fail('E_FUTURE_LAST_REVIEWED', 'last_reviewed cannot be later than today', {
        field: 'last_reviewed',
        lastReviewed: input.last_reviewed,
        today: input.today,
        elapsedDays: diff,
      });
    }
    return input.review_count === 0 ? null : diff;
  }
  return null;
}

// SPEC A4.1 / MF-1.0:
//   - review_count === 0, missing last_reviewed, or t >= I:
//       I_next = clamp(roundHalfUp(I_current × A_current), 1, 3650)
//   - t === 0 (same-day repeat):
//       I_next = clamp(I_current, 1, 3650)
//   - 0 < t < I (early advance):
//       I_next = clamp(I_current + floor(((a - b) × t) / b), 1, 3650), A = a / b
//   - t < 0 (future last_reviewed):
//       throws E_FUTURE_LAST_REVIEWED
//
// This is deliberately NOT the initial-interval function: an existing topic is
// never re-initialised from its Priority (SPEC A4.1, T11).
function computeNextIntervalDays(input, config = SPEC_CONFIG) {
  const cfg = assertConfig(config);
  assertPlainObject(input, 'interval input');
  const intervalDays = validateIntervalDays(input.mf_interval_days);
  const aFactor = validateAFactor(input.a_factor);
  const { min, max } = cfg.intervalRange;
  const elapsedDays = resolveElapsedDays(input);

  if (elapsedDays === null || elapsedDays >= intervalDays) {
    const product = exactProduct(intervalDays, aFactor);
    const rounded = toSafeNumber(roundHalfUpRational(product), 'next interval');
    return clamp(rounded, min, max);
  }
  if (elapsedDays === 0) {
    return clamp(intervalDays, min, max);
  }
  const delta = toSafeNumber(exactEarlyIncrement(aFactor, elapsedDays), 'early interval increment');
  return clamp(intervalDays + delta, min, max);
}

function formatNumber(value) {
  return String(Number(value.toFixed(6)));
}

// SPEC A12: a human-readable trace of one interval step, separating the
// formula inputs from the clamped result. PR-02 attaches this to ADVANCED.
function explainNextInterval(input, config = SPEC_CONFIG) {
  const cfg = assertConfig(config);
  assertPlainObject(input, 'interval input');
  const intervalDays = validateIntervalDays(input.mf_interval_days);
  const aFactor = validateAFactor(input.a_factor);
  const elapsedDays = resolveElapsedDays(input);

  if (elapsedDays !== null && elapsedDays < intervalDays) {
    const next = computeNextIntervalDays(input, cfg);
    if (elapsedDays === 0) {
      return {
        intervalDays,
        nextIntervalDays: next,
        text: `后续间隔：同日再次推进（距上次有效评阅 ${elapsedDays} 天），间隔保持 ${next} 天不变。`,
        data: {
          formula: 'clamp(I, 1, 3650)',
          intervalDays,
          aFactor,
          elapsedDays,
          nextIntervalDays: next,
        },
      };
    }
    const delta = toSafeNumber(exactEarlyIncrement(aFactor, elapsedDays), 'early interval increment');
    return {
      intervalDays,
      nextIntervalDays: next,
      text: `后续间隔：提前推进（距上次有效评阅 ${elapsedDays} 天 < 当前间隔 ${intervalDays} 天），A-Factor ${formatNumber(aFactor)}，增量 ${delta} 天，下一次间隔 ${next} 天。`,
      data: {
        formula: 'clamp(I + floor((A - 1) x t), 1, 3650)',
        intervalDays,
        aFactor,
        elapsedDays,
        earlyIncrementDays: delta,
        nextIntervalDays: next,
      },
    };
  }

  const product = exactProduct(intervalDays, aFactor);
  const exactProductDecimal = rationalToDecimalString(product);
  const next = clamp(toSafeNumber(roundHalfUpRational(product), 'next interval'), cfg.intervalRange.min, cfg.intervalRange.max);
  return {
    intervalDays,
    nextIntervalDays: next,
    text: `后续间隔：历史间隔 ${intervalDays} 天，A-Factor ${formatNumber(aFactor)}，下一次间隔 ${next} 天。`,
    data: {
      formula: 'clamp(roundHalfUp(I x A), 1, 3650)',
      intervalDays,
      aFactor,
      exactProduct: exactProductDecimal,
      nextIntervalDays: next,
    },
  };
}

module.exports = {
  roundHalfUp,
  clamp,
  formatNumber,
  exactProduct,
  computeNextIntervalDays,
  explainNextInterval,
};

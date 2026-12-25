'use strict';

const DEFAULT_PRIORITY = 50;

function isValidPriority(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 && number <= 100;
}

function normalizePriority(value, fallback = DEFAULT_PRIORITY) {
  return isValidPriority(value) ? Number(value) : fallback;
}

function boostPriority(current, delta) {
  const amount = Math.abs(Math.trunc(Number(delta) || 0));
  return Math.max(1, normalizePriority(current) - amount);
}

// MF-QA-07: a structured, non-mutating diagnostic for an invalid priority value.
function diagnosePriority(value) {
  if (value === undefined || value === null || value === '') {
    return { valid: true, severity: null, code: null, field: 'priority', value: null, normalized: DEFAULT_PRIORITY, message: null };
  }
  if (isValidPriority(value)) {
    return { valid: true, severity: null, code: null, field: 'priority', value, normalized: Number(value), message: null };
  }
  const number = Number(value);
  const numeric = String(value).trim() !== '' && Number.isFinite(number);
  return {
    valid: false,
    severity: 'warning',
    code: numeric ? 'E_PRIORITY_OUT_OF_RANGE' : 'E_PRIORITY_NOT_A_NUMBER',
    field: 'priority',
    value,
    normalized: DEFAULT_PRIORITY,
    message: numeric
      ? `priority 值 ${JSON.stringify(value)} 不在 1–100 的整数范围内；已保留原值，仅显示时按 P${DEFAULT_PRIORITY} 处理。`
      : `priority 值 ${JSON.stringify(value)} 不是有效数字；已保留原值，仅显示时按 P${DEFAULT_PRIORITY} 处理。`,
  };
}

module.exports = { DEFAULT_PRIORITY, isValidPriority, normalizePriority, boostPriority, diagnosePriority };

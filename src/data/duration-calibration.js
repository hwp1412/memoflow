'use strict';

const MIN_SAMPLE_SECONDS = 5;
const MAX_SAMPLE_SECONDS = 3600;
const DEFAULT_MAX_SAMPLES = 60;

function normalizeSamples(arr, maxSamples = DEFAULT_MAX_SAMPLES) {
  if (!Array.isArray(arr)) return [];
  return arr
    .map(Number)
    .filter(v => Number.isFinite(v) && v >= MIN_SAMPLE_SECONDS && v <= MAX_SAMPLE_SECONDS)
    .slice(-maxSamples);
}

function recordTopicDuration(stats = {}, { kind, seconds, maxSamples = DEFAULT_MAX_SAMPLES } = {}) {
  const next = {
    source: normalizeSamples(stats?.source, maxSamples),
    extract: normalizeSamples(stats?.extract, maxSamples),
  };
  if (kind !== 'source' && kind !== 'extract') return next;
  const sec = Number(seconds);
  if (!Number.isFinite(sec) || sec < MIN_SAMPLE_SECONDS || sec > MAX_SAMPLE_SECONDS) {
    return next;
  }
  next[kind] = [...next[kind], Math.round(sec)].slice(-maxSamples);
  return next;
}

function median(values) {
  if (!Array.isArray(values) || !values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function mean(values) {
  if (!Array.isArray(values) || !values.length) return null;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function round1(val) {
  return Math.round(val * 10) / 10;
}

function summarizeKind(samples, fallbackMinutes) {
  const count = samples.length;
  if (!count) {
    return {
      sampleCount: 0,
      medianMinutes: null,
      meanMinutes: null,
      recommendedMinutes: fallbackMinutes,
    };
  }
  const medMin = Math.max(0.5, round1(median(samples) / 60));
  const avgMin = Math.max(0.5, round1(mean(samples) / 60));
  const recommended = count >= 3
    ? Math.min(60, Math.max(1, Math.round(medMin)))
    : fallbackMinutes;
  return {
    sampleCount: count,
    medianMinutes: medMin,
    meanMinutes: avgMin,
    recommendedMinutes: recommended,
  };
}

function computeCalibrationSummary(
  stats = {},
  { currentDailyBudget = 30, defaultSourceMinutes = 10, defaultExtractMinutes = 5 } = {},
) {
  const sourceSamples = normalizeSamples(stats?.source);
  const extractSamples = normalizeSamples(stats?.extract);
  const source = summarizeKind(sourceSamples, defaultSourceMinutes);
  const extract = summarizeKind(extractSamples, defaultExtractMinutes);
  const totalSamples = source.sampleCount + extract.sampleCount;

  const lines = [`真实耗时校准（当前每日预算 ${currentDailyBudget} 分钟）`];
  lines.push(
    source.sampleCount
      ? `来源：${source.sampleCount} 条样本 · 中位 ${source.medianMinutes} 分钟 / 均值 ${source.meanMinutes} 分钟 · 建议 ${source.recommendedMinutes} 分钟`
      : `来源：暂无有效样本（默认估算 ${defaultSourceMinutes} 分钟）`,
  );
  lines.push(
    extract.sampleCount
      ? `摘录：${extract.sampleCount} 条样本 · 中位 ${extract.medianMinutes} 分钟 / 均值 ${extract.meanMinutes} 分钟 · 建议 ${extract.recommendedMinutes} 分钟`
      : `摘录：暂无有效样本（默认估算 ${defaultExtractMinutes} 分钟）`,
  );
  if (totalSamples < 3) {
    lines.push('提示：完成至少 3 次来源或摘录评阅后，将基于中位耗时给出校准建议。');
  }

  return {
    totalSamples,
    source,
    extract,
    recommendedSourceMinutes: source.recommendedMinutes,
    recommendedExtractMinutes: extract.recommendedMinutes,
    summaryText: lines.join('\n'),
  };
}

module.exports = {
  MIN_SAMPLE_SECONDS,
  MAX_SAMPLE_SECONDS,
  DEFAULT_MAX_SAMPLES,
  recordTopicDuration,
  median,
  computeCalibrationSummary,
};

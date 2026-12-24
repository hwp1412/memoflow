'use strict';

// Clean integration bridge between src/analytics/*, CardScheduler (Agent 2),
// MF-US-1 topics, and Dashboard UI (src/ui/dashboard.js).
// Designed to minimize edits to src/data/model.js and src/main.js.

const {
  ReviewEventStore,
  DEFAULT_BASE_DIR,
  createMemoryStorageAdapter,
  createObsidianStorageAdapter,
  generateUuidV4,
} = require('./review-event-store.js');
const { UndoService, createMapCardStateStore } = require('./undo-service.js');
const {
  computeRetentionMetrics,
  buildHeatmap,
  buildUnifiedForecast,
  computeLeechStats,
} = require('./metrics.js');
const { explainCard, explainTopic, explainEntity, explainReviewEvent } = require('./explainer.js');
const {
  exportAnalyticsJson,
  exportEventsCsv,
  exportScheduleStatesCsv,
  verifyExportSafety,
} = require('./exporter.js');
const dateCore = require('../../date-core.js');
const { isValidDateString } = require('../scheduling/dates.js');

const NUMERIC_RATING_TO_NAME = Object.freeze({
  1: 'again',
  2: 'hard',
  3: 'good',
  4: 'easy',
});

function normalizeRatingName(rating) {
  if (typeof rating === 'number' || /^[1-4]$/.test(String(rating))) {
    return NUMERIC_RATING_TO_NAME[Number(rating)] || 'good';
  }
  return String(rating || '').trim().toLowerCase();
}

function resolveTodayIso(todayInput) {
  if (typeof todayInput === 'string' && isValidDateString(todayInput)) return todayInput;
  const date = todayInput instanceof Date ? todayInput : new Date();
  return dateCore.formatDate(date, 'YYYY-MM-DD');
}

function activeCardSchedulerLabel(settings) {
  const engine = settings?.cards?.engine;
  if (engine === 'sr' || engine === 'spaced-repetition') {
    return 'Spaced Repetition';
  }
  return '内置 FSRS';
}

function createAnalyticsService({
  storageAdapter = null,
  vaultAdapter = null,
  baseDir = DEFAULT_BASE_DIR,
  cardStateStore = null,
  fsrsStoreObject = null,
  leechThreshold = 8,
  desiredRetention = 0.9,
  now = () => new Date().toISOString(),
} = {}) {
  const resolvedAdapter = storageAdapter
    || (vaultAdapter ? createObsidianStorageAdapter(vaultAdapter) : createMemoryStorageAdapter());
  const eventStore = new ReviewEventStore({ adapter: resolvedAdapter, baseDir });
  const resolvedStateStore = cardStateStore || (fsrsStoreObject ? createMapCardStateStore(fsrsStoreObject) : null);
  const undoService = resolvedStateStore
    ? new UndoService({ eventStore, stateStore: resolvedStateStore, now })
    : null;

  async function recordCardReview({
    eventId = null,
    cardId,
    entityId = null,
    noteId = null,
    rating,
    durationMs = 0,
    scheduler = 'builtin-fsrs',
    algorithmVersion = null,
    previousState = null,
    nextState = null,
    reviewedAt = null,
    reviewDay = null,
    explain = null,
  } = {}) {
    const timestamp = reviewedAt || now();
    const resolvedRating = normalizeRatingName(rating);
    const resolvedId = entityId || cardId;
    const resolvedVersion = algorithmVersion
      || nextState?.algorithmVersion
      || (scheduler === 'builtin-fsrs' ? 'fsrs-5.1' : 'sr-compat');

    const draft = {
      schemaVersion: 1,
      eventId: eventId || generateUuidV4(),
      entityKind: 'card',
      entityId: resolvedId,
      noteId: noteId ?? null,
      reviewedAt: timestamp,
      reviewDay: reviewDay || timestamp.slice(0, 10),
      rating: resolvedRating,
      durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
      scheduler,
      algorithmVersion: resolvedVersion,
      previousState,
      nextState,
      explain: explain || '',
      undoneByEventId: null,
    };
    if (!draft.explain) draft.explain = explainReviewEvent(draft);
    return eventStore.append(draft);
  }

  async function recordTopicReview({
    eventId = null,
    topicId,
    entityId = null,
    noteId = null,
    rating,
    durationMs = 0,
    algorithmVersion = 'mf-us-1',
    previousState = null,
    nextState = null,
    reviewedAt = null,
    reviewDay = null,
    explain = null,
  } = {}) {
    const timestamp = reviewedAt || now();
    const resolvedId = entityId || topicId;
    const draft = {
      schemaVersion: 1,
      eventId: eventId || generateUuidV4(),
      entityKind: 'topic',
      entityId: resolvedId,
      noteId: noteId ?? resolvedId ?? null,
      reviewedAt: timestamp,
      reviewDay: reviewDay || timestamp.slice(0, 10),
      rating: normalizeRatingName(rating),
      durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
      scheduler: 'mf-us-1',
      algorithmVersion,
      previousState,
      nextState,
      explain: explain || '',
      undoneByEventId: null,
    };
    if (!draft.explain) draft.explain = explainReviewEvent(draft);
    return eventStore.append(draft);
  }

  // Compatible with CardScheduler.onReviewEvent hook (Agent 2).
  function createCardReviewHook() {
    return async payload => recordCardReview(payload);
  }

  async function undoLastCardReview(cardId, options = {}) {
    if (!undoService) {
      return { ok: false, code: 'E_STATE_STORE_UNCONFIGURED', message: '未配置卡片状态存储，无法执行撤销。' };
    }
    return undoService.undoLastCardReview(cardId, options);
  }

  async function undoReviewById(eventId, options = {}) {
    if (!undoService) {
      return { ok: false, code: 'E_STATE_STORE_UNCONFIGURED', message: '未配置卡片状态存储，无法执行撤销。' };
    }
    return undoService.undoByEventId(eventId, options);
  }

  async function buildAnalyticsSnapshot({
    rows = [],
    cards = null,
    fsrsStore = null,
    todayIso = null,
    mode = 'unified',
    settings = {},
    heatmapDays = 90,
    forecastDays = 7,
    fromDay = null,
    toDay = null,
  } = {}) {
    const today = resolveTodayIso(todayIso);
    const { events, diagnostics } = await eventStore.query({
      fromDay,
      toDay,
      includeUndone: true,
      includeUndoEvents: true,
    });
    const cardSource = cards != null ? cards : (fsrsStore || settings?.fsrs_store || {});
    const analytics = buildDashboardAnalytics({
      events,
      rows,
      cards: cardSource,
      todayIso: today,
      mode,
      settings,
      heatmapDays,
      forecastDays,
      leechThreshold: settings?.cards?.leech_threshold ?? leechThreshold,
      desiredRetention: settings?.cards?.desired_retention ?? desiredRetention,
    });
    analytics.diagnostics = diagnostics;
    return analytics;
  }

  async function exportData({
    format = 'json',
    scope = 'events',
    rows = [],
    cards = null,
    fsrsStore = null,
    fromDay = null,
    toDay = null,
    summary = null,
    exportedAt = null,
  } = {}) {
    const { events } = await eventStore.query({
      fromDay,
      toDay,
      includeUndone: true,
      includeUndoEvents: true,
    });
    const cardSource = cards != null ? cards : (fsrsStore || {});
    let content = '';
    if (format === 'csv') {
      content = scope === 'states'
        ? exportScheduleStatesCsv({ topics: rows, cards: cardSource, leechThreshold })
        : exportEventsCsv(events);
    } else {
      content = exportAnalyticsJson({
        events,
        topics: rows,
        cards: cardSource,
        summary,
        exportedAt: exportedAt || now(),
        leechThreshold,
      });
    }
    const safety = verifyExportSafety(content);
    return {
      format,
      scope,
      content,
      safe: safety.safe,
      violations: safety.violations,
      eventCount: events.length,
    };
  }

  return {
    eventStore,
    undoService,
    recordCardReview,
    recordTopicReview,
    createCardReviewHook,
    undoLastCardReview,
    undoReviewById,
    explainCard: (state, opts = {}) => explainCard(state, { desiredRetention, leechThreshold, ...opts }),
    explainTopic,
    explainEntity: (entity, opts = {}) => explainEntity(entity, { desiredRetention, leechThreshold, ...opts }),
    buildAnalyticsSnapshot,
    exportData,
  };
}

function buildDashboardAnalytics({
  events = [],
  rows = [],
  cards = null,
  fsrsStore = null,
  todayIso = null,
  mode = 'unified',
  settings = {},
  heatmapDays = 90,
  forecastDays = 7,
  leechThreshold = 8,
} = {}) {
  const today = resolveTodayIso(todayIso);
  const dateFormat = settings?.misc?.date_format || 'YYYY-MM-DD';
  const cardSource = cards != null ? cards : (fsrsStore || settings?.fsrs_store || {});
  const threshold = Math.max(2, Math.floor(Number(leechThreshold) || 8));

  const retention = computeRetentionMetrics(events);
  const heatmap90 = buildHeatmap(events, { todayIso: today, days: 90 });
  const heatmap365 = buildHeatmap(events, { todayIso: today, days: 365 });
  const unifiedForecast = buildUnifiedForecast({
    topics: rows,
    cards: cardSource,
    todayIso: today,
    days: forecastDays,
    mode,
    dateFormat,
    dailyBudgetMinutes: settings?.queueConfig?.dailyBudgetMinutes || 30,
  });
  const leeches = computeLeechStats({
    cardStates: cardSource,
    events,
    todayIso: today,
    threshold,
  });

  return {
    generatedAtDay: today,
    schedulerLabel: activeCardSchedulerLabel(settings),
    retention,
    heatmap: heatmapDays === 365 ? heatmap365 : heatmap90,
    heatmap90,
    heatmap365,
    unifiedForecast,
    leeches,
    diagnostics: [],
  };
}

function enrichDashboardModel(baseModel, analytics) {
  if (!baseModel || typeof baseModel !== 'object') return baseModel;
  const enriched = {
    ...baseModel,
    analytics: analytics || null,
  };
  if (analytics && analytics.unifiedForecast && Array.isArray(analytics.unifiedForecast.days)) {
    enriched.forecast = analytics.unifiedForecast.days.map(day => ({
      date: day.date,
      label: day.label,
      shortLabel: day.shortLabel,
      count: day.count,
      idealCount: day.idealCount,
      effectiveCount: day.topicAvailableCount,
      postponedCount: day.topicPostponedDue,
      cardCount: day.cardTotalCount,
      topicCount: day.topicAvailableCount,
      isToday: day.isToday,
    }));
  }
  return enriched;
}

async function handleDashboardAnalyticsAction(action, data = {}, {
  analyticsService = null,
  model = null,
  rows = [],
  cards = null,
  onExported = null,
  onOpenLeeches = null,
  onUndoComplete = null,
} = {}) {
  if (action === 'analytics-export-json' || action === 'analytics-export-csv') {
    const format = action === 'analytics-export-csv' ? 'csv' : 'json';
    const scope = data.scope === 'states' ? 'states' : 'events';
    let result;
    if (analyticsService && typeof analyticsService.exportData === 'function') {
      result = await analyticsService.exportData({
        format,
        scope,
        rows,
        cards,
        summary: model?.analytics
          ? {
            retention: model.analytics.retention,
            leeches: model.analytics.leeches,
            forecastTotals: model.analytics.unifiedForecast?.totals,
          }
          : null,
      });
    } else {
      const content = format === 'csv'
        ? exportScheduleStatesCsv({ topics: rows, cards: cards || {} })
        : exportAnalyticsJson({
          events: [],
          topics: rows,
          cards: cards || {},
          summary: model?.analytics
            ? {
              retention: model.analytics.retention,
              leeches: model.analytics.leeches,
              forecastTotals: model.analytics.unifiedForecast?.totals,
            }
            : null,
        });
      const safety = verifyExportSafety(content);
      result = { format, scope, content, safe: safety.safe, violations: safety.violations, eventCount: 0 };
    }
    if (typeof onExported === 'function') await onExported(result);
    return { handled: true, result };
  }

  if (action === 'analytics-open-leeches') {
    if (typeof onOpenLeeches === 'function') {
      await onOpenLeeches(model?.analytics?.leeches || null);
    }
    return { handled: true };
  }

  if (action === 'analytics-undo-last') {
    if (!analyticsService || typeof analyticsService.undoLastCardReview !== 'function') {
      return { handled: true, result: { ok: false, code: 'E_SERVICE_UNAVAILABLE' } };
    }
    const result = data.eventId
      ? await analyticsService.undoReviewById(data.eventId)
      : await analyticsService.undoLastCardReview(data.cardId || data.entityId);
    if (typeof onUndoComplete === 'function') await onUndoComplete(result);
    return { handled: true, result };
  }

  return { handled: false };
}

module.exports = {
  normalizeRatingName,
  activeCardSchedulerLabel,
  createAnalyticsService,
  buildDashboardAnalytics,
  enrichDashboardModel,
  handleDashboardAnalyticsAction,
};

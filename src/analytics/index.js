'use strict';

const store = require('./review-event-store.js');
const undo = require('./undo-service.js');
const metrics = require('./metrics.js');
const explainer = require('./explainer.js');
const exporter = require('./exporter.js');
const adapter = require('./dashboard-adapter.js');

module.exports = {
  // Namespaced modules
  store,
  undo,
  metrics,
  explainer,
  exporter,
  adapter,

  // Key direct exports
  SCHEMA_VERSION: store.SCHEMA_VERSION,
  DEFAULT_BASE_DIR: store.DEFAULT_BASE_DIR,
  ReviewEventStore: store.ReviewEventStore,
  createMemoryStorageAdapter: store.createMemoryStorageAdapter,
  createFsStorageAdapter: store.createFsStorageAdapter,
  createObsidianStorageAdapter: store.createObsidianStorageAdapter,
  validateAndNormalizeEvent: store.validateAndNormalizeEvent,

  UndoService: undo.UndoService,
  createUndoService: undo.createUndoService,
  createMapCardStateStore: undo.createMapCardStateStore,
  statesMatch: undo.statesMatch,

  computeRetentionMetrics: metrics.computeRetentionMetrics,
  buildHeatmap: metrics.buildHeatmap,
  buildUnifiedForecast: metrics.buildUnifiedForecast,
  computeLeechStats: metrics.computeLeechStats,

  explainCard: explainer.explainCard,
  explainTopic: explainer.explainTopic,
  explainEntity: explainer.explainEntity,
  explainReviewEvent: explainer.explainReviewEvent,

  exportAnalyticsJson: exporter.exportAnalyticsJson,
  exportEventsCsv: exporter.exportEventsCsv,
  exportScheduleStatesCsv: exporter.exportScheduleStatesCsv,
  verifyExportSafety: exporter.verifyExportSafety,

  createAnalyticsService: adapter.createAnalyticsService,
  buildDashboardAnalytics: adapter.buildDashboardAnalytics,
  enrichDashboardModel: adapter.enrichDashboardModel,
  handleDashboardAnalyticsAction: adapter.handleDashboardAnalyticsAction,
};

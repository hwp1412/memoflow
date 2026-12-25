'use strict';

const { CardDueScanner } = require('./due-scanner.js');
const { BuiltInFsrsScheduler } = require('./builtin-fsrs-scheduler.js');
const { SpacedRepetitionScheduler } = require('./sr-scheduler.js');

const SCHEDULER_IDS = Object.freeze({
  BUILTIN_FSRS: 'builtin-fsrs',
  SPACED_REPETITION: 'spaced-repetition',
});

const REQUIRED_SCHEDULER_METHODS = Object.freeze([
  'isReady',
  'getCapabilities',
  'listDueCards',
  'isNoteDue',
  'getCardState',
  'previewRatings',
  'review',
  'undoReview',
  'forget',
  'listLeeches',
  'migrateFromLegacy',
]);

function normalizeSchedulerId(raw) {
  const value = String(raw == null ? '' : raw).trim().toLowerCase();
  if (value === 'sr' || value === 'spaced-repetition' || value === 'spaced_repetition') {
    return SCHEDULER_IDS.SPACED_REPETITION;
  }
  return SCHEDULER_IDS.BUILTIN_FSRS;
}

function assertCardSchedulerContract(scheduler) {
  if (!scheduler || typeof scheduler !== 'object') {
    throw new TypeError('CardScheduler must be an object');
  }
  if (typeof scheduler.id !== 'string' || !scheduler.id.trim()) {
    throw new TypeError('CardScheduler must define a non-empty string id');
  }
  if (typeof scheduler.algorithmVersion !== 'string' || !scheduler.algorithmVersion.trim()) {
    throw new TypeError(`CardScheduler(${scheduler.id}) must define a non-empty string algorithmVersion`);
  }
  for (const method of REQUIRED_SCHEDULER_METHODS) {
    if (typeof scheduler[method] !== 'function') {
      throw new TypeError(`CardScheduler(${scheduler.id}) is missing required method: ${method}`);
    }
  }
  return true;
}

class SchedulerRegistry {
  constructor({ getSettings = null, defaultId = SCHEDULER_IDS.BUILTIN_FSRS } = {}) {
    this._schedulers = new Map();
    this._getSettings = typeof getSettings === 'function' ? getSettings : (() => ({}));
    this._defaultId = normalizeSchedulerId(defaultId);
    this._reviewEventListeners = new Set();
  }

  register(scheduler) {
    assertCardSchedulerContract(scheduler);
    this._schedulers.set(scheduler.id, scheduler);
    if (typeof scheduler.onReviewEvent === 'function') {
      for (const listener of this._reviewEventListeners) {
        scheduler.onReviewEvent(listener);
      }
    }
    return scheduler;
  }

  get(id) {
    const raw = String(id || '').trim();
    if (this._schedulers.has(raw)) return this._schedulers.get(raw);
    const normalized = normalizeSchedulerId(raw);
    return this._schedulers.get(normalized) || null;
  }

  getActiveId() {
    const settings = this._getSettings() || {};
    const engine = settings?.cards?.engine;
    if (engine == null || engine === '') return this._defaultId;
    return normalizeSchedulerId(engine);
  }

  getActive() {
    const activeId = this.getActiveId();
    return this.get(activeId) || this.get(this._defaultId) || null;
  }

  list() {
    return Array.from(this._schedulers.values());
  }

  onReviewEvent(listener) {
    if (typeof listener !== 'function') return () => {};
    this._reviewEventListeners.add(listener);
    const unsubs = [];
    for (const scheduler of this._schedulers.values()) {
      if (typeof scheduler.onReviewEvent === 'function') {
        unsubs.push(scheduler.onReviewEvent(listener));
      }
    }
    return () => {
      this._reviewEventListeners.delete(listener);
      for (const unsub of unsubs) {
        try { unsub(); } catch { /* ignore */ }
      }
    };
  }

  invalidateCache(filePath = null) {
    for (const scheduler of this._schedulers.values()) {
      if (typeof scheduler.invalidateCache === 'function') {
        scheduler.invalidateCache(filePath);
      }
    }
  }
}

function createCardSchedulerRegistry({ plugin, scanner = null, onReviewEvent = null, concurrency = 8 } = {}) {
  const sharedScanner = scanner || new CardDueScanner({ concurrency });
  const registry = new SchedulerRegistry({
    getSettings: () => plugin?.settings || {},
    defaultId: SCHEDULER_IDS.BUILTIN_FSRS,
  });
  registry.register(new BuiltInFsrsScheduler({ plugin, scanner: sharedScanner, concurrency }));
  registry.register(new SpacedRepetitionScheduler({ plugin, scanner: sharedScanner, concurrency }));
  if (typeof onReviewEvent === 'function') {
    registry.onReviewEvent(onReviewEvent);
  }
  return registry;
}

module.exports = {
  SCHEDULER_IDS,
  REQUIRED_SCHEDULER_METHODS,
  normalizeSchedulerId,
  assertCardSchedulerContract,
  SchedulerRegistry,
  createCardSchedulerRegistry,
};

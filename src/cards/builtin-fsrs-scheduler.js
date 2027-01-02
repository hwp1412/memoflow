'use strict';

const dateCore = require('../../date-core.js');
const fsrs = require('../fsrs/index.js');
const { isValidDateString } = require('../scheduling/dates.js');
const { sha256Hex, stableStringify } = require('../scheduling/migration-hash.js');
const { CardDueScanner, normalizeVaultPath, mapBoundedConcurrent } = require('./due-scanner.js');

const EXCLUDED_CARD_STATUSES = new Set(['done', 'dismissed', 'container', 'inbox']);
const MAX_UNDO_HISTORY = 200;
const MAX_PERSISTED_RECEIPTS = 300;
const JOURNAL_SCHEMA_VERSION = 1;

function generateUuidV4() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID().toLowerCase();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, ch => {
    const r = Math.floor(Math.random() * 16);
    const v = ch === 'x' ? r : ((r & 0x3) | 0x8);
    return v.toString(16);
  });
}

function normalizeDateIso(input) {
  if (typeof input === 'string' && isValidDateString(input)) return input;
  if (input instanceof Date && !Number.isNaN(input.getTime())) {
    return dateCore.formatDate(input, 'YYYY-MM-DD');
  }
  if (input != null) {
    const parsed = new Date(input);
    if (!Number.isNaN(parsed.getTime())) {
      return dateCore.formatDate(parsed, 'YYYY-MM-DD');
    }
  }
  return dateCore.formatDate(new Date(), 'YYYY-MM-DD');
}

function isActiveCardFrontmatter(fm) {
  if (!fm || fm.type !== 'card') return false;
  return !EXCLUDED_CARD_STATUSES.has(fm.status);
}

function extractNoteMfId(fm) {
  if (!fm || typeof fm.mf_id !== 'string') return null;
  const trimmed = fm.mf_id.trim().toLowerCase();
  return trimmed || null;
}

function extractSubCardId(subCard) {
  if (!subCard || typeof subCard !== 'object') return 'basic-0';
  const raw = subCard.subCardId || subCard.anchorId || subCard.cid || subCard.id || subCard.key || 'basic-0';
  return String(raw).trim() || 'basic-0';
}

function resolveCardIdentifiers({ filePath, fm = null, subCard = null, subCardKey = null } = {}) {
  const normalizedPath = normalizeVaultPath(filePath);
  const key = String(subCardKey || subCard?.key || 'basic-0');
  const subCardId = subCard ? extractSubCardId(subCard) : key;
  const noteId = extractNoteMfId(fm);
  const legacyCardId = normalizedPath ? `${normalizedPath}#${key}` : key;
  const cardId = noteId ? `${noteId}::${subCardId}` : legacyCardId;
  return {
    cardId,
    legacyCardId,
    noteId,
    subCardId,
    key,
    filePath: normalizedPath,
  };
}

function parseStableCardUid(cardId) {
  const raw = String(cardId || '').trim();
  const sep = raw.indexOf('::');
  if (sep > 0) {
    return {
      isStable: true,
      noteId: raw.slice(0, sep).trim().toLowerCase(),
      subCardId: raw.slice(sep + 2).trim(),
      filePath: null,
      key: null,
    };
  }
  const hash = raw.lastIndexOf('#');
  if (hash > 0) {
    return {
      isStable: false,
      noteId: null,
      subCardId: raw.slice(hash + 1).trim(),
      filePath: normalizeVaultPath(raw.slice(0, hash)),
      key: raw.slice(hash + 1).trim(),
    };
  }
  return {
    isStable: false,
    noteId: null,
    subCardId: null,
    filePath: normalizeVaultPath(raw),
    key: null,
  };
}

function cloneState(state) {
  return state && typeof state === 'object' ? { ...state } : null;
}

function readStateVersion(state) {
  return Number.isInteger(state?.stateVersion) && state.stateVersion >= 0 ? state.stateVersion : 0;
}

function statesMatch(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const baseMatch = a.state === b.state
    && a.due === b.due
    && Number(a.stability || 0) === Number(b.stability || 0)
    && Number(a.difficulty || 0) === Number(b.difficulty || 0)
    && Number(a.reps || 0) === Number(b.reps || 0)
    && Number(a.lapses || 0) === Number(b.lapses || 0)
    && a.lastReview === b.lastReview;
  if (!baseMatch) return false;
  if (Number.isInteger(a.stateVersion) && Number.isInteger(b.stateVersion)) {
    return a.stateVersion === b.stateVersion;
  }
  return true;
}

function statesMatchForReconcile(actual, target) {
  if (!actual && !target) return true;
  if (!actual || !target) return false;
  if (!statesMatch(actual, target)) return false;
  if ((actual.dueAt ?? null) !== (target.dueAt ?? null)) return false;
  if (target.stateVersion !== undefined && readStateVersion(actual) !== readStateVersion(target)) {
    return false;
  }
  if (target.lastEventId !== undefined && (actual.lastEventId ?? null) !== (target.lastEventId ?? null)) {
    return false;
  }
  return true;
}

function explainFsrsTransition({ ratingName, prev, result }) {
  if (ratingName === 'forget') {
    return '已重置卡片状态为新卡（FSRS-5.1）';
  }
  const intervalText = fsrs.engine.formatIntervalLabel(result.intervalDays, result.scheduledMinutes);
  const formulaNote = result.usedShortTermFormula ? '（同日短间隔公式）' : '';
  return `评分 ${ratingName}${formulaNote}：状态 ${prev.state || 'new'} → ${result.card.state}，下次间隔 ${intervalText}，S=${result.card.stability}，D=${result.card.difficulty}`;
}

class BuiltInFsrsScheduler {
  constructor({ plugin, scanner = null, onReviewEvent = null, concurrency = 8 } = {}) {
    this.id = 'builtin-fsrs';
    this.algorithmVersion = fsrs.engine.ALGORITHM_VERSION;
    this.plugin = plugin;
    this.scanner = scanner || new CardDueScanner({ concurrency });
    this._listeners = new Set();
    if (typeof onReviewEvent === 'function') this._listeners.add(onReviewEvent);
    this._undoJournal = new Map();
    this._parseDiagnostics = new Map();
    this._uncertainCards = new Map();
    this._cardChains = new Map();
    this._outboxChain = Promise.resolve();
    this._pendingEventSink = null;
    this._storeRevision = 0;
  }

  isReady() {
    return true;
  }

  getCapabilities() {
    return {
      id: this.id,
      algorithmVersion: this.algorithmVersion,
      ready: true,
      requiresExternalPlugin: false,
      supportsPreview: true,
      supportsDirectReview: true,
      supportsUndo: true,
      supportsForget: true,
      supportsLeech: true,
      supportsLegacyMigration: true,
      supportsStableIds: true,
      readsSrCommentsDuringReview: false,
    };
  }

  onReviewEvent(listener) {
    if (typeof listener !== 'function') return () => {};
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  setOnReviewEvent(listener) {
    this._listeners.clear();
    if (typeof listener === 'function') this._listeners.add(listener);
  }

  _emitReviewEvent(event, extraHook = null) {
    const callbacks = Array.from(this._listeners);
    if (typeof extraHook === 'function' && !this._listeners.has(extraHook)) {
      callbacks.push(extraHook);
    }
    for (const fn of callbacks) {
      try {
        fn(event);
      } catch (error) {
        console.error('[MemoFlow] onReviewEvent hook failed', error);
      }
    }
  }

  _ensureStore() {
    if (!this.plugin.settings) this.plugin.settings = {};
    if (!this.plugin.settings.fsrs_store || typeof this.plugin.settings.fsrs_store !== 'object') {
      this.plugin.settings.fsrs_store = {};
    }
    return this.plugin.settings.fsrs_store;
  }

  _ensureJournal() {
    if (!this.plugin.settings) this.plugin.settings = {};
    const existing = this.plugin.settings.fsrs_journal;
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      this.plugin.settings.fsrs_journal = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        receipts: {},
        pendingEvents: {},
      };
    } else {
      if (!Number.isInteger(existing.schemaVersion)) existing.schemaVersion = JOURNAL_SCHEMA_VERSION;
      if (!existing.receipts || typeof existing.receipts !== 'object' || Array.isArray(existing.receipts)) {
        existing.receipts = {};
      }
      if (!existing.pendingEvents || typeof existing.pendingEvents !== 'object' || Array.isArray(existing.pendingEvents)) {
        existing.pendingEvents = {};
      }
    }
    return this.plugin.settings.fsrs_journal;
  }

  _computeConfigId(cfg) {
    const digest = sha256Hex(stableStringify({
      desiredRetention: cfg.desiredRetention,
      maxInterval: cfg.maxInterval,
      learningSteps: cfg.learningSteps || [],
      relearningSteps: cfg.relearningSteps || [],
      enableFuzz: Boolean(cfg.enableFuzz),
      weights: Array.isArray(cfg.weights) ? cfg.weights : null,
    }));
    return `${this.algorithmVersion}:${digest.slice(0, 12)}`;
  }

  _withCardLock(cardKey, fn) {
    const key = String(cardKey || '');
    const previous = this._cardChains.get(key) || Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(() => undefined, () => undefined);
    this._cardChains.set(key, tail);
    tail.then(() => {
      if (this._cardChains.get(key) === tail) this._cardChains.delete(key);
    });
    return run;
  }

  _pruneReceipts(journal, maxEntries = MAX_PERSISTED_RECEIPTS) {
    if (!journal || !journal.receipts) return;
    const keys = Object.keys(journal.receipts);
    if (keys.length <= maxEntries) return;
    const pending = journal.pendingEvents || {};
    const deletable = keys
      .filter(k => !Object.prototype.hasOwnProperty.call(pending, k))
      .sort((a, b) => String(journal.receipts[a]?.reviewedAt || '').localeCompare(String(journal.receipts[b]?.reviewedAt || '')));
    const excess = keys.length - maxEntries;
    for (let i = 0; i < Math.min(excess, deletable.length); i += 1) {
      delete journal.receipts[deletable[i]];
    }
  }

  _findReceipt(eventId) {
    if (!eventId) return null;
    const journal = this._ensureJournal();
    if (Object.prototype.hasOwnProperty.call(journal.receipts, eventId)) {
      return journal.receipts[eventId];
    }
    const mem = this._undoJournal.get(eventId);
    if (mem && mem.event) {
      return {
        kind: mem.event.rating === 'forget' ? 'forget' : 'review',
        eventId: mem.eventId,
        cardId: mem.cardId,
        storageKey: mem.storageKey,
        legacyCardId: mem.legacyCardId,
        filePath: mem.filePath,
        noteId: mem.event.noteId ?? null,
        hadStoredState: mem.hadStoredState,
        rating: mem.event.rating,
        reviewDay: mem.event.reviewDay,
        reviewedAt: mem.event.reviewedAt,
        durationMs: mem.event.durationMs ?? null,
        prevVersion: readStateVersion(mem.previousState),
        nextVersion: readStateVersion(mem.nextState),
        configId: mem.configId ?? null,
        algorithmVersion: mem.event.algorithmVersion || this.algorithmVersion,
        previousState: cloneState(mem.previousState),
        nextState: cloneState(mem.nextState),
        explain: mem.event.explain || '',
        undoneByEventId: mem.undoneByEventId || null,
      };
    }
    return null;
  }

  _eventFromReceipt(receipt) {
    return {
      schemaVersion: 1,
      eventId: receipt.eventId,
      ...(receipt.eventType === 'undo' ? { eventType: 'undo', targetEventId: receipt.targetEventId || null } : {}),
      entityKind: 'card',
      entityId: receipt.cardId,
      noteId: receipt.noteId ?? null,
      filePath: receipt.filePath ?? null,
      reviewedAt: receipt.reviewedAt,
      reviewDay: receipt.reviewDay,
      rating: receipt.rating,
      durationMs: receipt.durationMs ?? null,
      scheduler: this.id,
      algorithmVersion: receipt.algorithmVersion || this.algorithmVersion,
      previousState: cloneState(receipt.previousState),
      nextState: cloneState(receipt.nextState),
      explain: receipt.explain || '',
      undoneByEventId: receipt.undoneByEventId || null,
    };
  }

  _buildMinimalPendingEvent({
    eventId,
    eventType = null,
    targetEventId = null,
    cardId,
    noteId = null,
    filePath = null,
    rating,
    reviewDay,
    reviewedAt,
    prevVersion = 0,
    nextVersion = 0,
    configId = null,
    algorithmVersion = this.algorithmVersion,
    durationMs = null,
    previousState = null,
    nextState = null,
    explain = '',
  }) {
    return {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      eventId,
      ...(eventType ? { eventType } : {}),
      ...(targetEventId ? { targetEventId } : {}),
      cardId,
      entityKind: 'card',
      entityId: cardId,
      noteId: noteId ?? null,
      filePath: filePath ?? null,
      rating,
      reviewDay,
      reviewedAt,
      prevVersion,
      nextVersion,
      configId: configId ?? null,
      scheduler: this.id,
      algorithmVersion,
      durationMs: durationMs ?? null,
      previousState: cloneState(previousState),
      nextState: cloneState(nextState),
      explain: explain || '',
      undoneByEventId: null,
    };
  }

  setPendingEventSink(sink) {
    this._pendingEventSink = typeof sink === 'function' ? sink : null;
  }

  getPendingEventIds() {
    const journal = this._ensureJournal();
    return Object.keys(journal.pendingEvents);
  }

  async flushPendingEvents({ sink = null } = {}) {
    const activeSink = typeof sink === 'function' ? sink : this._pendingEventSink;
    const run = this._outboxChain.then(async () => {
      const journal = this._ensureJournal();
      const ids = Object.keys(journal.pendingEvents);
      if (!activeSink || !ids.length) {
        return { replayed: 0, cleared: 0, failed: 0, remaining: ids.length };
      }
      let replayed = 0;
      let cleared = 0;
      let failed = 0;
      for (const id of ids) {
        const entry = journal.pendingEvents[id];
        if (!entry) {
          delete journal.pendingEvents[id];
          cleared += 1;
          continue;
        }
        try {
          const res = await activeSink(JSON.parse(JSON.stringify(entry)));
          if (res && res.ok === false) {
            failed += 1;
            continue;
          }
          replayed += 1;
          delete journal.pendingEvents[id];
          cleared += 1;
        } catch (error) {
          failed += 1;
        }
      }
      if (cleared > 0 && typeof this.plugin?.saveSettings === 'function') {
        try {
          const saveRes = await this.plugin.saveSettings();
          if (saveRes && saveRes.ok === false) {
            // Cleanup did not persist; next startup will replay and ReviewEventStore will deduplicate by eventId.
            return { replayed, cleared: 0, failed: failed + 1, remaining: Object.keys(journal.pendingEvents).length };
          }
        } catch {
          return { replayed, cleared: 0, failed: failed + 1, remaining: Object.keys(journal.pendingEvents).length };
        }
      }
      return { replayed, cleared, failed, remaining: Object.keys(journal.pendingEvents).length };
    });
    this._outboxChain = run.then(() => undefined, () => undefined);
    return run;
  }

  async replayPendingEvents(options = {}) {
    return this.flushPendingEvents(options);
  }

  _getFsrsConfig(overrides = {}) {
    const cardsCfg = this.plugin?.settings?.cards || {};
    const retention = Number(overrides.desiredRetention ?? cardsCfg.desired_retention);
    const threshold = Number(overrides.leechThreshold ?? cardsCfg.leech_threshold);
    const maxInterval = Number(overrides.maxInterval ?? cardsCfg.max_interval);
    const learningSteps = overrides.learningSteps ?? cardsCfg.learning_steps;
    const relearningSteps = overrides.relearningSteps ?? cardsCfg.relearning_steps;
    const enableFuzz = overrides.enableFuzz ?? overrides.fuzz ?? cardsCfg.enable_fuzz ?? false;
    return {
      desiredRetention: Number.isFinite(retention) && retention >= 0.7 && retention <= 0.97 ? retention : fsrs.engine.DEFAULT_DESIRED_RETENTION,
      leechThreshold: Number.isInteger(threshold) && threshold >= 2 && threshold <= 50 ? threshold : fsrs.engine.DEFAULT_LEECH_THRESHOLD,
      maxInterval: Number.isFinite(maxInterval) && maxInterval >= 1 ? Math.floor(maxInterval) : fsrs.engine.DEFAULT_MAX_INTERVAL,
      learningSteps: Array.isArray(learningSteps) ? learningSteps : fsrs.engine.DEFAULT_LEARNING_STEPS,
      relearningSteps: Array.isArray(relearningSteps) ? relearningSteps : fsrs.engine.DEFAULT_RELEARNING_STEPS,
      enableFuzz: Boolean(enableFuzz),
      weights: Array.isArray(overrides.weights) ? overrides.weights : cardsCfg.weights,
      rng: typeof overrides.rng === 'function' ? overrides.rng : undefined,
      now: overrides.now,
    };
  }

  _separatorOptions(frontmatter = null) {
    const sep = this.plugin?.settings?.spaced_repetition || {};
    const opts = {
      singleLineCardSeparator: sep.singleLineCardSeparator || '::',
      singleLineReversedCardSeparator: sep.singleLineReversedCardSeparator || ':::',
      multilineCardSeparator: sep.multilineCardSeparator || '?',
      multilineReversedCardSeparator: sep.multilineReversedCardSeparator || '??',
    };
    if (frontmatter) opts.frontmatter = frontmatter;
    return opts;
  }

  _configSignature(cfg, sep, now = null) {
    let intradayBucket = null;
    const hasIntradaySteps = (Array.isArray(cfg.learningSteps) && cfg.learningSteps.length > 0)
      || (Array.isArray(cfg.relearningSteps) && cfg.relearningSteps.length > 0);
    if (hasIntradaySteps && now != null) {
      const ms = now instanceof Date ? now.getTime() : Date.parse(String(now));
      if (Number.isFinite(ms)) intradayBucket = Math.floor(ms / 60000);
    }
    return JSON.stringify([
      this._storeRevision,
      cfg.desiredRetention,
      cfg.leechThreshold,
      cfg.maxInterval,
      cfg.learningSteps,
      cfg.relearningSteps,
      sep.multilineCardSeparator,
      sep.multilineReversedCardSeparator,
      intradayBucket,
    ]);
  }

  _getCardRows(rowsOverride = null) {
    const raw = Array.isArray(rowsOverride)
      ? rowsOverride
      : (typeof this.plugin?.getIRRows === 'function' ? this.plugin.getIRRows() : []);
    return raw.filter(row => row?.tfile && isActiveCardFrontmatter(row.fm));
  }

  _findRowByPathOrNoteId({ filePath = null, noteId = null } = {}) {
    const rows = this._getCardRows();
    const normId = noteId ? String(noteId).trim().toLowerCase() : null;
    const indexedPath = normId && typeof this.plugin?.identityIndex?.getPath === 'function'
      ? this.plugin.identityIndex.getPath(normId)
      : null;
    const normPath = filePath ? normalizeVaultPath(filePath) : (indexedPath ? normalizeVaultPath(indexedPath) : null);
    for (const row of rows) {
      if (normId && extractNoteMfId(row.fm) === normId) return row;
      if (normPath && normalizeVaultPath(row.tfile.path) === normPath) return row;
    }
    if (normPath && this.plugin?.app?.vault?.getAbstractFileByPath) {
      const file = this.plugin.app.vault.getAbstractFileByPath(normPath);
      if (file) {
        const fm = this.plugin.app.metadataCache?.getFileCache?.(file)?.frontmatter || null;
        if (!fm || isActiveCardFrontmatter(fm)) {
          return { tfile: file, fm: fm || { type: 'card', ...(normId ? { mf_id: normId } : {}) } };
        }
      }
    }
    return null;
  }

  _resolveStoreLookup(cardId, { file = null, fm = null, subCard = null } = {}) {
    const store = this._ensureStore();
    const rawId = String(cardId || '').trim();
    const parsed = parseStableCardUid(rawId);

    let resolvedFm = fm;
    let resolvedPath = file?.path ? normalizeVaultPath(file.path) : parsed.filePath;
    if (!resolvedFm && file && this.plugin?.app?.metadataCache?.getFileCache) {
      resolvedFm = this.plugin.app.metadataCache.getFileCache(file)?.frontmatter || null;
    }

    let matchedRow = null;
    if (!resolvedFm || !resolvedPath) {
      matchedRow = this._findRowByPathOrNoteId({ filePath: resolvedPath, noteId: parsed.noteId });
      if (matchedRow) {
        if (!resolvedFm) resolvedFm = matchedRow.fm;
        if (!resolvedPath) resolvedPath = normalizeVaultPath(matchedRow.tfile.path);
      }
    }

    const noteId = extractNoteMfId(resolvedFm) || parsed.noteId || null;
    const subCardId = subCard ? extractSubCardId(subCard) : (parsed.subCardId || 'basic-0');
    const legacyKey = subCard?.key || parsed.key || subCardId;
    const legacyCardId = resolvedPath ? `${resolvedPath}#${legacyKey}` : null;
    const canonicalCardId = noteId ? `${noteId}::${subCardId}` : (legacyCardId || rawId);

    let storageKey = canonicalCardId;
    let stored = null;
    if (canonicalCardId && Object.prototype.hasOwnProperty.call(store, canonicalCardId)) {
      stored = store[canonicalCardId];
      storageKey = canonicalCardId;
    } else if (rawId && Object.prototype.hasOwnProperty.call(store, rawId)) {
      stored = store[rawId];
      storageKey = rawId;
    } else if (legacyCardId && Object.prototype.hasOwnProperty.call(store, legacyCardId)) {
      stored = store[legacyCardId];
      storageKey = legacyCardId;
    }

    return {
      store,
      canonicalCardId,
      legacyCardId,
      storageKey,
      noteId,
      filePath: resolvedPath,
      hadStoredState: Boolean(stored),
      state: stored ? { ...stored } : null,
    };
  }

  _parseCardContentWithDiagnostics(content, frontmatter = null, filePath = null) {
    const sep = this._separatorOptions(frontmatter);
    // Parse sub-cards only; NEVER read or import <!--SR:...--> scheduling metadata here.
    const parsed = typeof fsrs.parser.parseCardNoteWithDiagnostics === 'function'
      ? fsrs.parser.parseCardNoteWithDiagnostics(content, sep)
      : { cards: fsrs.parser.parseCardNote(content, sep), diagnostics: [], ok: true };
    if (filePath) {
      const normPath = normalizeVaultPath(filePath);
      if (Array.isArray(parsed.diagnostics) && parsed.diagnostics.length > 0) {
        this._parseDiagnostics.set(normPath, parsed.diagnostics.map(d => ({ ...d, filePath: normPath })));
      } else {
        this._parseDiagnostics.delete(normPath);
      }
    }
    return parsed;
  }

  _parseCardContent(content, frontmatter = null, filePath = null) {
    return this._parseCardContentWithDiagnostics(content, frontmatter, filePath).cards;
  }

  getParseDiagnostics(filePath = null) {
    if (filePath != null) {
      const norm = normalizeVaultPath(filePath);
      return (this._parseDiagnostics.get(norm) || []).map(d => ({ ...d }));
    }
    const all = [];
    for (const list of this._parseDiagnostics.values()) {
      for (const item of list) all.push({ ...item });
    }
    return all;
  }

  async _evaluateRow(row, dateIso, { cfg, includePreviews = false, now } = {}) {
    const file = row.tfile;
    if (!file || !this.plugin?.app?.vault?.cachedRead) return [];
    const content = await this.plugin.app.vault.cachedRead(file).catch(() => '');
    const parsed = this._parseCardContentWithDiagnostics(content, row.fm, file.path);
    const subCards = parsed.cards;
    if (!subCards.length) return [];

    const store = this._ensureStore();
    const dueItems = [];
    for (const subCard of subCards) {
      const ids = resolveCardIdentifiers({ filePath: file.path, fm: row.fm, subCard });
      const stored = store[ids.cardId] || store[ids.legacyCardId] || null;
      const state = stored ? { ...stored } : fsrs.engine.createNewCardState();
      if (!fsrs.engine.isCardDue(state, dateIso, { now })) continue;
      const item = {
        cardId: ids.cardId,
        legacyCardId: ids.legacyCardId,
        noteId: ids.noteId,
        subCardId: ids.subCardId,
        key: ids.key,
        filePath: file.path,
        tfile: file,
        fm: row.fm,
        format: subCard.format,
        syntax: subCard.syntax || null,
        lineStart: subCard.lineStart ?? null,
        lineEnd: subCard.lineEnd ?? null,
        blockIndex: subCard.blockIndex ?? 0,
        anchorId: subCard.anchorId || null,
        hasStableAnchor: Boolean(subCard.hasStableAnchor),
        front: subCard.front,
        back: subCard.back,
        state,
        due: state.due || null,
        isNew: !stored || state.state === fsrs.engine.STATES.NEW,
        isLeech: fsrs.leech.isLeechCard(state, cfg.leechThreshold),
        scheduler: this.id,
        algorithmVersion: this.algorithmVersion,
      };
      if (includePreviews) {
        item.previews = fsrs.engine.previewAllRatings(state, dateIso, cfg);
      }
      dueItems.push(item);
    }
    return dueItems;
  }

  async listDueCards(dateIsoInput, options = {}) {
    const dateIso = normalizeDateIso(dateIsoInput);
    const cfg = this._getFsrsConfig(options);
    const sep = this._separatorOptions();
    const rows = this._getCardRows(options.rows || null);
    if (!rows.length) return [];

    const includePreviews = Boolean(options.includePreviews);
    const configSignature = `${this._configSignature(cfg, sep, options.now)}|prev:${includePreviews ? 1 : 0}`;
    const perRow = await this.scanner.scan(rows, {
      schedulerId: this.id,
      dateIso,
      configSignature,
      concurrency: options.concurrency,
      evaluate: row => this._evaluateRow(row, dateIso, { cfg, includePreviews, now: options.now }),
    });

    const flat = [];
    for (const items of perRow) {
      if (Array.isArray(items) && items.length) {
        for (const item of items) flat.push(item);
      }
    }
    return flat;
  }

  async getDueSubCardsForFile(file, dateIsoInput, options = {}) {
    if (!file) return [];
    const dateIso = normalizeDateIso(dateIsoInput);
    const fm = options.fm || this.plugin?.app?.metadataCache?.getFileCache?.(file)?.frontmatter || { type: 'card' };
    if (!isActiveCardFrontmatter(fm)) return [];
    const cfg = this._getFsrsConfig(options);
    return this._evaluateRow({ tfile: file, fm }, dateIso, {
      cfg,
      includePreviews: options.includePreviews !== false,
      now: options.now,
    });
  }

  async isNoteDue(fileOrPath, dateIsoInput, options = {}) {
    const dateIso = normalizeDateIso(dateIsoInput);
    let file = fileOrPath;
    if (typeof fileOrPath === 'string') {
      const norm = normalizeVaultPath(fileOrPath);
      file = this.plugin?.app?.vault?.getAbstractFileByPath?.(norm)
        || this._findRowByPathOrNoteId({ filePath: norm })?.tfile
        || null;
    }
    if (!file) return false;
    const fm = options.fm || this.plugin?.app?.metadataCache?.getFileCache?.(file)?.frontmatter || null;
    if (fm && !isActiveCardFrontmatter(fm)) return false;

    const cfg = this._getFsrsConfig(options);
    const sep = this._separatorOptions();
    const configSignature = `${this._configSignature(cfg, sep, options.now)}|prev:0`;
    const items = await this.scanner.evaluateFile(file, {
      schedulerId: this.id,
      dateIso,
      configSignature,
      evaluate: target => this._evaluateRow({ tfile: target, fm: fm || { type: 'card' } }, dateIso, {
        cfg,
        includePreviews: false,
        now: options.now,
      }),
    });
    return Array.isArray(items) && items.length > 0;
  }

  getCardState(cardId, options = {}) {
    const lookup = this._resolveStoreLookup(cardId, options);
    return lookup.state || fsrs.engine.createNewCardState();
  }

  previewRatings(cardId, dateIsoInput, options = {}) {
    const dateIso = normalizeDateIso(dateIsoInput);
    const state = this.getCardState(cardId, options);
    const cfg = this._getFsrsConfig(options);
    return fsrs.engine.previewAllRatings(state, dateIso, cfg);
  }

  _recordUndoEntry(eventId, entry) {
    this._undoJournal.set(eventId, entry);
    if (this._undoJournal.size > MAX_UNDO_HISTORY) {
      const oldest = this._undoJournal.keys().next().value;
      if (oldest !== undefined) this._undoJournal.delete(oldest);
    }
  }

  getDuplicateConflict({ noteId = null, filePath = null, file = null, fm = null, cardId = null } = {}) {
    const idx = this.plugin?.identityIndex || null;
    if (!idx) return null;

    const parsedCard = cardId ? parseStableCardUid(cardId) : null;
    const rawPath = file?.path || filePath || parsedCard?.filePath || '';
    const resolvedPath = rawPath ? normalizeVaultPath(rawPath) : null;
    const resolvedFm = fm
      || (file ? this.plugin?.app?.metadataCache?.getFileCache?.(file)?.frontmatter : null)
      || null;
    const resolvedNoteId = extractNoteMfId(resolvedFm)
      || (noteId ? String(noteId).trim().toLowerCase() : null)
      || parsedCard?.noteId
      || null;

    if (resolvedNoteId && resolvedPath && typeof idx.getPath === 'function') {
      const existingPath = idx.getPath(resolvedNoteId);
      const isAlreadyDup = typeof idx.isDuplicateId === 'function'
        ? idx.isDuplicateId(resolvedNoteId)
        : Boolean(idx.duplicates?.has?.(resolvedNoteId));
      if (existingPath && normalizeVaultPath(existingPath) !== resolvedPath && !isAlreadyDup && typeof idx.register === 'function') {
        idx.register({
          id: resolvedNoteId,
          path: resolvedPath,
          type: resolvedFm?.type || 'card',
        });
      }
    }

    const dupSet = resolvedNoteId && idx.duplicates && typeof idx.duplicates.get === 'function'
      ? idx.duplicates.get(resolvedNoteId)
      : null;
    if (dupSet && dupSet.size > 1) {
      const paths = Array.from(dupSet).sort();
      return {
        blocked: true,
        code: 'E_DUPLICATE_MF_ID',
        noteId: resolvedNoteId,
        paths,
        currentPath: resolvedPath || null,
        reason: `检测到重复 mf_id（${resolvedNoteId}），冲突文件：${paths.join(' / ')}`,
        message: `检测到重复 mf_id（${resolvedNoteId}），已阻断 FSRS 写入以防止互相覆盖进度。冲突文件：${paths.join('、')}`,
      };
    }

    if (!resolvedNoteId && resolvedPath && typeof idx.getDuplicateForPath === 'function') {
      const hit = idx.getDuplicateForPath(resolvedPath);
      if (hit) {
        return {
          blocked: true,
          code: 'E_DUPLICATE_MF_ID',
          noteId: hit.id,
          paths: hit.paths,
          currentPath: resolvedPath,
          reason: `检测到重复 mf_id（${hit.id}），冲突文件：${hit.paths.join(' / ')}`,
          message: `检测到重复 mf_id（${hit.id}），已阻断 FSRS 写入以防止互相覆盖进度。冲突文件：${hit.paths.join('、')}`,
        };
      }
    }

    return null;
  }

  async _readPersistedSettings() {
    try {
      if (this.plugin?.pluginData && typeof this.plugin.pluginData.read === 'function') {
        const data = await this.plugin.pluginData.read('settings');
        if (data == null) return { ok: true, settings: {} };
        if (typeof data !== 'object' || Array.isArray(data)) {
          return { ok: false, error: new Error('persisted settings is not an object') };
        }
        return { ok: true, settings: data };
      }
      if (typeof this.plugin?.loadData === 'function') {
        const data = await this.plugin.loadData();
        if (data == null) return { ok: true, settings: {} };
        if (typeof data !== 'object' || Array.isArray(data)) {
          return { ok: false, error: new Error('persisted data is not an object') };
        }
        return { ok: true, settings: data };
      }
      return { ok: false, error: new Error('no settings reader available') };
    } catch (error) {
      return { ok: false, error };
    }
  }

  _captureStoreKeys(store, keys) {
    const entries = {};
    for (const key of keys) {
      if (!key) continue;
      const existed = Object.prototype.hasOwnProperty.call(store, key);
      entries[key] = { existed, value: existed ? cloneState(store[key]) : null };
    }
    return entries;
  }

  _applyStoreKeys(store, updates) {
    for (const [key, spec] of Object.entries(updates)) {
      if (!key) continue;
      if (!spec || spec.absent) delete store[key];
      else store[key] = cloneState(spec.state);
    }
  }

  _restoreStoreKeys(store, snapshot) {
    for (const [key, entry] of Object.entries(snapshot)) {
      if (entry.existed) store[key] = cloneState(entry.value);
      else delete store[key];
    }
  }

  _matchesExpectedSlots(persistedStore, expectedSlots) {
    const targetStore = persistedStore && typeof persistedStore === 'object' ? persistedStore : {};
    for (const [key, spec] of Object.entries(expectedSlots)) {
      const hasKey = Object.prototype.hasOwnProperty.call(targetStore, key);
      const actual = hasKey ? targetStore[key] : null;
      if (!spec || spec.absent) {
        if (actual != null) return false;
      } else if (!statesMatchForReconcile(actual, spec.state)) {
        return false;
      }
    }
    return true;
  }

  async _commitStoreMutation({
    store,
    canonicalCardId,
    keys = [],
    nextSlots = {},
    prevExpectedSlots = {},
    nextExpectedSlots = {},
    mutateExtra = null,
    rollbackExtra = null,
    verifyExtra = null,
    filePath = null,
  }) {
    const trackedKeys = Array.from(new Set([canonicalCardId, ...keys].filter(Boolean)));
    const prevSnapshot = this._captureStoreKeys(store, trackedKeys);

    this._applyStoreKeys(store, nextSlots);
    if (typeof mutateExtra === 'function') mutateExtra();

    const finishSuccess = ({ verified = false, reconciled = false } = {}) => {
      this._uncertainCards.delete(canonicalCardId);
      this._storeRevision += 1;
      if (filePath) this.scanner.invalidate(filePath);
      if (typeof this.plugin?._invalidateIRCollection === 'function') {
        this.plugin._invalidateIRCollection(false);
      }
      return {
        ok: true,
        status: 'applied',
        persisted: true,
        verified,
        ...(reconciled ? { reconciled: true } : {}),
      };
    };

    const rollbackMemory = () => {
      this._restoreStoreKeys(store, prevSnapshot);
      if (typeof rollbackExtra === 'function') rollbackExtra();
    };

    if (typeof this.plugin?.saveSettings !== 'function') {
      return finishSuccess({ verified: false });
    }

    let saveRes;
    let saveError = null;
    try {
      saveRes = await this.plugin.saveSettings();
    } catch (error) {
      saveError = error;
    }

    if (!saveError && (saveRes === undefined || (saveRes && saveRes.ok === true))) {
      return finishSuccess({ verified: saveRes?.verified === true });
    }

    const definiteNotWritten = (
      (!saveError && saveRes && saveRes.ok === false && saveRes.writesAttempted === false && saveRes.uncertain !== true)
      || (saveError && saveError.writesAttempted === false)
    );
    if (definiteNotWritten) {
      rollbackMemory();
      return {
        ok: false,
        status: 'failed',
        persisted: false,
        uncertain: false,
        code: saveRes?.code || saveError?.code || 'E_PERSIST_PREWRITE',
        message: saveRes?.message || saveError?.message || '卡片状态保存失败（未写入磁盘），已保留原状态，请重试。',
      };
    }

    // Unknown persistence outcome: do NOT blindly call saveSettings() to roll back.
    // Read back persisted storage and reconcile against both the new and old values.
    const readBack = await this._readPersistedSettings();
    const failCode = saveRes?.code || saveError?.code || 'E_PERSIST_WRITE_UNKNOWN';
    if (readBack.ok) {
      const persistedStore = readBack.settings?.fsrs_store || {};
      const extraMatchesNew = typeof verifyExtra === 'function' ? verifyExtra(readBack.settings, 'new') : true;
      const matchesNew = this._matchesExpectedSlots(persistedStore, nextExpectedSlots) && extraMatchesNew;
      if (matchesNew) {
        return finishSuccess({ verified: true, reconciled: true });
      }
      const matchesOld = this._matchesExpectedSlots(persistedStore, prevExpectedSlots);
      if (matchesOld) {
        rollbackMemory();
        this._uncertainCards.delete(canonicalCardId);
        return {
          ok: false,
          status: 'failed',
          persisted: false,
          uncertain: false,
          reconciled: true,
          code: failCode,
          message: '核对存储确认本次操作未写入磁盘，已保持原状态，请重试。',
        };
      }
      this._uncertainCards.set(canonicalCardId, {
        prevExpectedSlots,
        nextExpectedSlots,
        code: 'E_PERSIST_STATE_DIVERGED',
        at: new Date().toISOString(),
      });
      return {
        ok: false,
        status: 'conflict',
        persisted: null,
        uncertain: true,
        code: 'E_PERSIST_STATE_DIVERGED',
        message: '核对存储发现卡片状态与预期新旧值均不一致，请刷新后核对。',
      };
    }

    this._uncertainCards.set(canonicalCardId, {
      prevExpectedSlots,
      nextExpectedSlots,
      code: failCode,
      at: new Date().toISOString(),
    });
    return {
      ok: false,
      status: 'uncertain',
      persisted: null,
      uncertain: true,
      code: failCode,
      message: '卡片状态保存结果未知且无法读回核对，核实前不会计入成功或进入下一题。',
    };
  }

  async reconcileUncertainCard(cardId) {
    const entry = this._uncertainCards.get(cardId);
    if (!entry) return { ok: true, status: 'clear', uncertain: false };
    const readBack = await this._readPersistedSettings();
    if (!readBack.ok) {
      return { ok: false, status: 'uncertain', uncertain: true, code: entry.code };
    }
    const persistedStore = readBack.settings?.fsrs_store || {};
    if (this._matchesExpectedSlots(persistedStore, entry.nextExpectedSlots)) {
      this._uncertainCards.delete(cardId);
      return { ok: true, status: 'applied', uncertain: false, reconciled: true };
    }
    if (this._matchesExpectedSlots(persistedStore, entry.prevExpectedSlots)) {
      this._uncertainCards.delete(cardId);
      return { ok: true, status: 'reverted', uncertain: false, reconciled: true };
    }
    return { ok: false, status: 'conflict', uncertain: true, code: 'E_PERSIST_STATE_DIVERGED' };
  }

  async review(cardId, rating, options = {}) {
    if (!cardId) throw new TypeError('cardId is required');
    const normalizedRating = fsrs.engine.normalizeRating(rating);
    const ratingName = fsrs.engine.RATING_NAMES[normalizedRating];
    const lookup = this._resolveStoreLookup(cardId, options);

    return this._withCardLock(lookup.canonicalCardId, async () => {
      const eventId = options.eventId ? String(options.eventId).trim().toLowerCase() : generateUuidV4();
      const existing = this._findReceipt(eventId);
      if (existing) {
        if (existing.kind === 'review' && existing.cardId === lookup.canonicalCardId && existing.rating === ratingName) {
          if (this._pendingEventSink && this._ensureJournal().pendingEvents[eventId]) {
            void this.flushPendingEvents();
          }
          return {
            ok: true,
            deduplicated: true,
            cardId: existing.cardId,
            card: cloneState(existing.nextState),
            intervalDays: existing.intervalDays,
            scheduledMinutes: existing.scheduledMinutes,
            retrievability: existing.retrievability,
            isLeech: existing.isLeech,
            usedShortTermFormula: existing.usedShortTermFormula,
            algorithmVersion: existing.algorithmVersion || this.algorithmVersion,
            previousState: cloneState(existing.previousState),
            nextState: cloneState(existing.nextState),
            event: this._eventFromReceipt(existing),
          };
        }
        return {
          ok: false,
          status: 'conflict',
          code: 'E_EVENT_ID_CONFLICT',
          eventId,
          existingRating: existing.rating,
          requestedRating: ratingName,
          existingCardId: existing.cardId,
          requestedCardId: lookup.canonicalCardId,
          message: '相同 eventId 提交了不同评分或不同卡片，已拒绝以避免覆盖记忆状态。',
        };
      }

      if (this._uncertainCards.has(lookup.canonicalCardId)) {
        const rec = await this.reconcileUncertainCard(lookup.canonicalCardId);
        if (!rec.ok) {
          return {
            ok: false,
            status: 'uncertain',
            uncertain: true,
            code: 'E_CARD_STATE_UNCERTAIN',
            cardId: lookup.canonicalCardId,
            message: '当前卡片上次保存结果尚未核实，暂不能再次评分。',
          };
        }
      }

      const freshLookup = this._resolveStoreLookup(cardId, options);
      const conflict = this.getDuplicateConflict({
        noteId: freshLookup.noteId,
        filePath: freshLookup.filePath,
        file: options.file,
        fm: options.fm,
        cardId,
      });
      if (conflict) {
        return { ok: false, ...conflict };
      }

      const prevState = freshLookup.state || fsrs.engine.createNewCardState();
      const prevVersion = readStateVersion(prevState);
      if (Number.isInteger(options.expectedVersion) && options.expectedVersion !== prevVersion) {
        return {
          ok: false,
          status: 'conflict',
          code: 'E_STATE_VERSION_CONFLICT',
          cardId: freshLookup.canonicalCardId,
          expectedVersion: options.expectedVersion,
          currentVersion: prevVersion,
          message: `卡片状态版本已变化（期望 v${options.expectedVersion}，当前 v${prevVersion}），请刷新后再评分。`,
        };
      }

      const reviewedAt = options.reviewedAt || new Date().toISOString();
      const dateIso = normalizeDateIso(options.reviewDay || options.dateIso || options.todayIso || options.today || reviewedAt.slice(0, 10));
      const cfg = this._getFsrsConfig(options);
      const configId = this._computeConfigId(cfg);

      const result = fsrs.engine.scheduleCard(prevState, normalizedRating, dateIso, cfg);
      const nextCard = {
        ...result.card,
        stateVersion: prevVersion + 1,
        lastEventId: eventId,
      };
      const nextVersion = nextCard.stateVersion;
      const explain = explainFsrsTransition({ ratingName, prev: prevState, result: { ...result, card: nextCard } });
      const durationMs = Number.isFinite(Number(options.durationMs)) ? Math.max(0, Math.round(Number(options.durationMs))) : null;

      const receipt = {
        kind: 'review',
        eventId,
        cardId: freshLookup.canonicalCardId,
        storageKey: freshLookup.storageKey,
        legacyCardId: freshLookup.legacyCardId,
        filePath: freshLookup.filePath,
        noteId: freshLookup.noteId,
        hadStoredState: freshLookup.hadStoredState,
        rating: ratingName,
        reviewDay: dateIso,
        reviewedAt,
        durationMs,
        prevVersion,
        nextVersion,
        configId,
        algorithmVersion: this.algorithmVersion,
        intervalDays: result.intervalDays,
        scheduledMinutes: result.scheduledMinutes,
        retrievability: result.retrievability,
        isLeech: result.isLeech,
        usedShortTermFormula: result.usedShortTermFormula,
        previousState: cloneState(prevState),
        nextState: cloneState(nextCard),
        explain,
        undoneByEventId: null,
      };
      const pendingEvent = this._buildMinimalPendingEvent({
        eventId,
        cardId: freshLookup.canonicalCardId,
        noteId: freshLookup.noteId,
        filePath: freshLookup.filePath,
        rating: ratingName,
        reviewDay: dateIso,
        reviewedAt,
        prevVersion,
        nextVersion,
        configId,
        algorithmVersion: this.algorithmVersion,
        durationMs,
        previousState: prevState,
        nextState: nextCard,
        explain,
      });

      const journal = this._ensureJournal();
      const prevReceiptSnapshot = Object.prototype.hasOwnProperty.call(journal.receipts, eventId)
        ? { existed: true, value: JSON.parse(JSON.stringify(journal.receipts[eventId])) }
        : { existed: false, value: null };
      const prevPendingSnapshot = Object.prototype.hasOwnProperty.call(journal.pendingEvents, eventId)
        ? { existed: true, value: JSON.parse(JSON.stringify(journal.pendingEvents[eventId])) }
        : { existed: false, value: null };

      const nextSlots = {
        [freshLookup.canonicalCardId]: { state: nextCard },
      };
      const keys = [freshLookup.canonicalCardId];
      const prevExpectedSlots = freshLookup.hadStoredState
        ? { [freshLookup.storageKey]: { state: prevState } }
        : { [freshLookup.canonicalCardId]: { absent: true } };
      const nextExpectedSlots = {
        [freshLookup.canonicalCardId]: { state: nextCard },
      };
      if (freshLookup.legacyCardId && freshLookup.legacyCardId !== freshLookup.canonicalCardId) {
        keys.push(freshLookup.legacyCardId);
        if (Object.prototype.hasOwnProperty.call(freshLookup.store, freshLookup.legacyCardId)) {
          nextSlots[freshLookup.legacyCardId] = { absent: true };
          nextExpectedSlots[freshLookup.legacyCardId] = { absent: true };
        }
      }

      const commit = await this._commitStoreMutation({
        store: freshLookup.store,
        canonicalCardId: freshLookup.canonicalCardId,
        keys,
        nextSlots,
        prevExpectedSlots,
        nextExpectedSlots,
        mutateExtra: () => {
          journal.receipts[eventId] = receipt;
          journal.pendingEvents[eventId] = pendingEvent;
          this._pruneReceipts(journal);
        },
        rollbackExtra: () => {
          if (prevReceiptSnapshot.existed) journal.receipts[eventId] = prevReceiptSnapshot.value;
          else delete journal.receipts[eventId];
          if (prevPendingSnapshot.existed) journal.pendingEvents[eventId] = prevPendingSnapshot.value;
          else delete journal.pendingEvents[eventId];
        },
        verifyExtra: persistedSettings => {
          const pReceipts = persistedSettings?.fsrs_journal?.receipts;
          if (!pReceipts) return true;
          return Boolean(pReceipts[eventId] && pReceipts[eventId].rating === ratingName);
        },
        filePath: freshLookup.filePath,
      });
      if (!commit.ok) {
        return {
          ok: false,
          ...commit,
          cardId: freshLookup.canonicalCardId,
          previousState: cloneState(prevState),
        };
      }

      const event = this._eventFromReceipt(receipt);
      this._recordUndoEntry(eventId, {
        eventId,
        cardId: freshLookup.canonicalCardId,
        storageKey: freshLookup.storageKey,
        legacyCardId: freshLookup.legacyCardId,
        filePath: freshLookup.filePath,
        hadStoredState: freshLookup.hadStoredState,
        previousState: cloneState(prevState),
        nextState: cloneState(nextCard),
        configId,
        undoneByEventId: null,
        event,
      });

      this._emitReviewEvent(event, options.onReviewEvent);
      if (this._pendingEventSink) {
        void this.flushPendingEvents();
      }

      return {
        ok: true,
        ...(commit.reconciled ? { reconciled: true } : {}),
        cardId: freshLookup.canonicalCardId,
        card: nextCard,
        intervalDays: result.intervalDays,
        scheduledMinutes: result.scheduledMinutes,
        retrievability: result.retrievability,
        isLeech: result.isLeech,
        usedShortTermFormula: result.usedShortTermFormula,
        algorithmVersion: this.algorithmVersion,
        previousState: cloneState(prevState),
        nextState: cloneState(nextCard),
        event,
      };
    });
  }

  async undoReview(eventId, options = {}) {
    const id = String(eventId || '').trim().toLowerCase();
    if (!id) return { ok: false, code: 'E_EVENT_ID_REQUIRED', reason: '缺少需要撤销的 eventId。' };

    const journal = this._ensureJournal();
    let record = this._undoJournal.get(id) || null;
    if (!record && Object.prototype.hasOwnProperty.call(journal.receipts, id)) {
      const r = journal.receipts[id];
      record = {
        eventId: id,
        cardId: r.cardId,
        storageKey: r.storageKey || r.cardId,
        legacyCardId: r.legacyCardId || null,
        filePath: r.filePath || parseStableCardUid(r.cardId).filePath,
        hadStoredState: Boolean(r.hadStoredState),
        previousState: cloneState(r.previousState),
        nextState: cloneState(r.nextState),
        undoneByEventId: r.undoneByEventId || null,
        event: this._eventFromReceipt(r),
      };
    }
    if (!record && options.event) {
      const ext = options.event;
      record = {
        eventId: id,
        cardId: ext.entityId || ext.cardId,
        storageKey: ext.entityId || ext.cardId,
        legacyCardId: null,
        filePath: ext.filePath || parseStableCardUid(ext.entityId || ext.cardId).filePath,
        hadStoredState: Boolean(ext.previousState && (ext.previousState.reps > 0 || ext.previousState.lastReview)),
        previousState: cloneState(ext.previousState),
        nextState: cloneState(ext.nextState),
        undoneByEventId: ext.undoneByEventId || null,
        event: ext,
      };
    }

    if (!record) {
      return { ok: false, code: 'E_EVENT_NOT_FOUND', reason: `找不到可撤销的卡片复习事件：${id}` };
    }

    return this._withCardLock(record.cardId, async () => {
      const requestedUndoId = options.undoEventId ? String(options.undoEventId).trim().toLowerCase() : null;
      const persistedReceipt = journal.receipts[id] || null;
      const alreadyUndoneBy = record.undoneByEventId || persistedReceipt?.undoneByEventId || null;
      if (alreadyUndoneBy) {
        if (requestedUndoId && requestedUndoId === alreadyUndoneBy) {
          return {
            ok: true,
            deduplicated: true,
            eventId: id,
            undoEventId: alreadyUndoneBy,
            cardId: record.cardId,
            restoredState: record.hadStoredState ? cloneState(record.previousState) : fsrs.engine.createNewCardState(),
          };
        }
        return { ok: false, code: 'E_ALREADY_UNDONE', reason: `事件 ${id} 已被撤销。`, undoneByEventId: alreadyUndoneBy };
      }

      const conflict = this.getDuplicateConflict({
        cardId: record.cardId,
        filePath: record.filePath,
      });
      if (conflict) {
        return { ok: false, ...conflict };
      }

      const store = this._ensureStore();
      const current = store[record.cardId] || null;
      if (!options.force && !statesMatch(current, record.nextState)) {
        return {
          ok: false,
          code: 'E_STATE_CONFLICT',
          reason: '当前卡片状态已发生变化（可能存在后续复习），为防止数据覆盖已拒绝撤销。',
          currentState: cloneState(current),
          expectedState: cloneState(record.nextState),
        };
      }

      const restoredKey = record.storageKey || record.cardId;
      const keys = [record.cardId];
      const nextSlots = {};
      const prevExpectedSlots = { [record.cardId]: current ? { state: current } : { absent: true } };
      const nextExpectedSlots = {};
      let restoredState = null;

      if (!record.hadStoredState) {
        nextSlots[record.cardId] = { absent: true };
        nextExpectedSlots[record.cardId] = { absent: true };
        restoredState = fsrs.engine.createNewCardState();
      } else {
        keys.push(restoredKey);
        nextSlots[restoredKey] = { state: cloneState(record.previousState) };
        nextExpectedSlots[restoredKey] = { state: cloneState(record.previousState) };
        if (restoredKey !== record.cardId) {
          nextSlots[record.cardId] = { absent: true };
          nextExpectedSlots[record.cardId] = { absent: true };
        }
        restoredState = cloneState(record.previousState);
      }

      const undoEventId = requestedUndoId || generateUuidV4();
      const nowIso = options.nowIso || new Date().toISOString();
      const undoDay = normalizeDateIso(options.reviewDay || nowIso.slice(0, 10));
      const undoPendingEvent = this._buildMinimalPendingEvent({
        eventId: undoEventId,
        eventType: 'undo',
        targetEventId: id,
        cardId: record.cardId,
        noteId: record.event?.noteId ?? null,
        filePath: record.filePath ?? null,
        rating: 'undo',
        reviewDay: undoDay,
        reviewedAt: nowIso,
        prevVersion: readStateVersion(current),
        nextVersion: readStateVersion(restoredState),
        configId: persistedReceipt?.configId ?? null,
        algorithmVersion: record.event?.algorithmVersion || this.algorithmVersion,
        durationMs: 0,
        previousState: current,
        nextState: restoredState,
        explain: options.reason || `撤销卡片评分（原评分：${record.event?.rating || 'review'}，事件 ${id}），已恢复至评分前状态。`,
      });
      const prevReceiptUndone = persistedReceipt ? persistedReceipt.undoneByEventId : undefined;
      const hadPendingUndo = Object.prototype.hasOwnProperty.call(journal.pendingEvents, undoEventId);

      const commit = await this._commitStoreMutation({
        store,
        canonicalCardId: record.cardId,
        keys,
        nextSlots,
        prevExpectedSlots,
        nextExpectedSlots,
        mutateExtra: () => {
          if (journal.receipts[id]) journal.receipts[id].undoneByEventId = undoEventId;
          if (!options.skipPendingUndo) journal.pendingEvents[undoEventId] = undoPendingEvent;
        },
        rollbackExtra: () => {
          if (journal.receipts[id]) journal.receipts[id].undoneByEventId = prevReceiptUndone ?? null;
          if (!hadPendingUndo) delete journal.pendingEvents[undoEventId];
        },
        filePath: record.filePath,
      });
      if (!commit.ok) {
        return {
          ok: false,
          ...commit,
          eventId: id,
          cardId: record.cardId,
        };
      }

      record.undoneByEventId = undoEventId;
      if (record.event) record.event.undoneByEventId = undoEventId;
      if (this._pendingEventSink && !options.skipPendingUndo) {
        void this.flushPendingEvents();
      }

      return {
        ok: true,
        ...(commit.reconciled ? { reconciled: true } : {}),
        eventId: id,
        undoEventId,
        cardId: record.cardId,
        restoredState,
      };
    });
  }

  async forget(cardId, options = {}) {
    if (!cardId) throw new TypeError('cardId is required');
    const lookup = this._resolveStoreLookup(cardId, options);

    return this._withCardLock(lookup.canonicalCardId, async () => {
      const eventId = options.eventId ? String(options.eventId).trim().toLowerCase() : generateUuidV4();
      const existing = this._findReceipt(eventId);
      if (existing) {
        if (existing.kind === 'forget' && existing.cardId === lookup.canonicalCardId) {
          if (this._pendingEventSink && this._ensureJournal().pendingEvents[eventId]) {
            void this.flushPendingEvents();
          }
          return {
            ok: true,
            deduplicated: true,
            cardId: existing.cardId,
            card: cloneState(existing.nextState),
            previousState: cloneState(existing.previousState),
            nextState: cloneState(existing.nextState),
            event: this._eventFromReceipt(existing),
          };
        }
        return {
          ok: false,
          status: 'conflict',
          code: 'E_EVENT_ID_CONFLICT',
          eventId,
          existingRating: existing.rating,
          requestedRating: 'forget',
          existingCardId: existing.cardId,
          requestedCardId: lookup.canonicalCardId,
          message: '相同 eventId 提交了不同操作或不同卡片，已拒绝。',
        };
      }

      const freshLookup = this._resolveStoreLookup(cardId, options);
      const conflict = this.getDuplicateConflict({
        noteId: freshLookup.noteId,
        filePath: freshLookup.filePath,
        file: options.file,
        fm: options.fm,
        cardId,
      });
      if (conflict) {
        return { ok: false, ...conflict };
      }

      const prevState = freshLookup.state || fsrs.engine.createNewCardState();
      const prevVersion = readStateVersion(prevState);
      if (Number.isInteger(options.expectedVersion) && options.expectedVersion !== prevVersion) {
        return {
          ok: false,
          status: 'conflict',
          code: 'E_STATE_VERSION_CONFLICT',
          cardId: freshLookup.canonicalCardId,
          expectedVersion: options.expectedVersion,
          currentVersion: prevVersion,
          message: `卡片状态版本已变化（期望 v${options.expectedVersion}，当前 v${prevVersion}），请刷新后再操作。`,
        };
      }

      const reviewedAt = options.reviewedAt || new Date().toISOString();
      const dateIso = normalizeDateIso(options.reviewDay || options.dateIso || options.todayIso || options.today || reviewedAt.slice(0, 10));
      const baseNext = fsrs.engine.forgetCard(prevState, {
        resetCount: options.resetCount !== false,
      });
      const nextState = options.removeFromStore === true
        ? baseNext
        : { ...baseNext, stateVersion: prevVersion + 1, lastEventId: eventId };
      const explain = explainFsrsTransition({ ratingName: 'forget', prev: prevState, result: { card: nextState } });

      const receipt = {
        kind: 'forget',
        eventId,
        cardId: freshLookup.canonicalCardId,
        storageKey: freshLookup.storageKey,
        legacyCardId: freshLookup.legacyCardId,
        filePath: freshLookup.filePath,
        noteId: freshLookup.noteId,
        hadStoredState: freshLookup.hadStoredState,
        rating: 'forget',
        reviewDay: dateIso,
        reviewedAt,
        durationMs: null,
        prevVersion,
        nextVersion: readStateVersion(nextState),
        configId: null,
        algorithmVersion: this.algorithmVersion,
        previousState: cloneState(prevState),
        nextState: cloneState(nextState),
        explain,
        undoneByEventId: null,
      };
      const pendingEvent = this._buildMinimalPendingEvent({
        eventId,
        cardId: freshLookup.canonicalCardId,
        noteId: freshLookup.noteId,
        filePath: freshLookup.filePath,
        rating: 'forget',
        reviewDay: dateIso,
        reviewedAt,
        prevVersion,
        nextVersion: readStateVersion(nextState),
        algorithmVersion: this.algorithmVersion,
        previousState: prevState,
        nextState,
        explain,
      });

      const journal = this._ensureJournal();
      const prevReceiptSnapshot = Object.prototype.hasOwnProperty.call(journal.receipts, eventId)
        ? { existed: true, value: JSON.parse(JSON.stringify(journal.receipts[eventId])) }
        : { existed: false, value: null };
      const prevPendingSnapshot = Object.prototype.hasOwnProperty.call(journal.pendingEvents, eventId)
        ? { existed: true, value: JSON.parse(JSON.stringify(journal.pendingEvents[eventId])) }
        : { existed: false, value: null };

      const keys = [freshLookup.canonicalCardId];
      const nextSlots = {};
      const prevExpectedSlots = freshLookup.hadStoredState
        ? { [freshLookup.storageKey]: { state: prevState } }
        : { [freshLookup.canonicalCardId]: { absent: true } };
      const nextExpectedSlots = {};

      if (options.removeFromStore === true) {
        nextSlots[freshLookup.canonicalCardId] = { absent: true };
        nextExpectedSlots[freshLookup.canonicalCardId] = { absent: true };
      } else {
        nextSlots[freshLookup.canonicalCardId] = { state: nextState };
        nextExpectedSlots[freshLookup.canonicalCardId] = { state: nextState };
      }
      if (freshLookup.legacyCardId && freshLookup.legacyCardId !== freshLookup.canonicalCardId) {
        keys.push(freshLookup.legacyCardId);
        if (Object.prototype.hasOwnProperty.call(freshLookup.store, freshLookup.legacyCardId)) {
          nextSlots[freshLookup.legacyCardId] = { absent: true };
          nextExpectedSlots[freshLookup.legacyCardId] = { absent: true };
        }
      }

      const commit = await this._commitStoreMutation({
        store: freshLookup.store,
        canonicalCardId: freshLookup.canonicalCardId,
        keys,
        nextSlots,
        prevExpectedSlots,
        nextExpectedSlots,
        mutateExtra: () => {
          journal.receipts[eventId] = receipt;
          journal.pendingEvents[eventId] = pendingEvent;
          this._pruneReceipts(journal);
        },
        rollbackExtra: () => {
          if (prevReceiptSnapshot.existed) journal.receipts[eventId] = prevReceiptSnapshot.value;
          else delete journal.receipts[eventId];
          if (prevPendingSnapshot.existed) journal.pendingEvents[eventId] = prevPendingSnapshot.value;
          else delete journal.pendingEvents[eventId];
        },
        filePath: freshLookup.filePath,
      });
      if (!commit.ok) {
        return {
          ok: false,
          ...commit,
          cardId: freshLookup.canonicalCardId,
          previousState: cloneState(prevState),
        };
      }

      const event = this._eventFromReceipt(receipt);
      this._recordUndoEntry(eventId, {
        eventId,
        cardId: freshLookup.canonicalCardId,
        storageKey: freshLookup.storageKey,
        legacyCardId: freshLookup.legacyCardId,
        filePath: freshLookup.filePath,
        hadStoredState: freshLookup.hadStoredState,
        previousState: cloneState(prevState),
        nextState: cloneState(nextState),
        undoneByEventId: null,
        event,
      });

      this._emitReviewEvent(event, options.onReviewEvent);
      if (this._pendingEventSink) {
        void this.flushPendingEvents();
      }

      return {
        ok: true,
        ...(commit.reconciled ? { reconciled: true } : {}),
        cardId: freshLookup.canonicalCardId,
        card: nextState,
        previousState: cloneState(prevState),
        nextState: cloneState(nextState),
        event,
      };
    });
  }

  async listLeeches(options = {}) {
    const cfg = this._getFsrsConfig(options);
    const rows = Array.isArray(options.rows)
      ? options.rows
      : (typeof this.plugin?.getIRRows === 'function' ? this.plugin.getIRRows() : []);
    return fsrs.leech.collectLeechCards({
      rows,
      fsrsStore: this._ensureStore(),
      threshold: cfg.leechThreshold,
    });
  }

  markEventUndone(eventId, undoEventId = null) {
    const id = String(eventId || '').trim();
    if (!id) return false;
    const record = this._undoJournal.get(id);
    if (!record) return false;
    const marker = undoEventId || generateUuidV4();
    record.undoneByEventId = marker;
    if (record.event) record.event.undoneByEventId = marker;
    return true;
  }

  async seedInitialSchedule(seedPlan = [], options = {}) {
    const entries = Array.isArray(seedPlan) ? seedPlan : [];
    const normPath = options.filePath ? normalizeVaultPath(options.filePath) : null;
    const baseConflict = this.getDuplicateConflict({
      noteId: options.noteId || null,
      filePath: normPath,
      file: options.file || null,
      fm: options.fm || null,
    });
    if (baseConflict) {
      return { ok: false, ...baseConflict, seededCount: 0, entries: [] };
    }
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const cardId = entry.cardUid
        || (normPath && entry.subCardId ? `${normPath}#${entry.subCardId}` : null);
      if (!cardId) continue;
      const entryConflict = this.getDuplicateConflict({
        cardId,
        filePath: normPath,
      });
      if (entryConflict) {
        return { ok: false, ...entryConflict, seededCount: 0, entries: [] };
      }
    }

    const store = this._ensureStore();
    const todayIso = normalizeDateIso(options.today || options.dateIso);
    const seeded = [];

    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const cardId = entry.cardUid
        || (normPath && entry.subCardId ? `${normPath}#${entry.subCardId}` : null);
      if (!cardId) continue;
      if (!options.overwrite && Object.prototype.hasOwnProperty.call(store, cardId)) {
        seeded.push({ cardId, skipped: true, state: { ...store[cardId] } });
        continue;
      }
      const state = fsrs.engine.createNewCardState();
      state.due = isValidDateString(entry.initialDueDate) ? entry.initialDueDate : todayIso;
      state.algorithmVersion = this.algorithmVersion;
      store[cardId] = state;
      seeded.push({ cardId, skipped: false, state: { ...state } });
    }

    if (seeded.some(item => !item.skipped)) {
      this._storeRevision += 1;
      if (normPath) this.scanner.invalidate(normPath);
      if (typeof this.plugin?.saveSettings === 'function') {
        await this.plugin.saveSettings();
      }
      if (typeof this.plugin?._invalidateIRCollection === 'function') {
        this.plugin._invalidateIRCollection(false);
      }
    }

    return {
      ok: true,
      scheduler: this.id,
      algorithmVersion: this.algorithmVersion,
      seededCount: seeded.filter(item => !item.skipped).length,
      entries: seeded,
    };
  }

  invalidateCache(filePath = null) {
    this._storeRevision += 1;
    if (filePath == null) {
      this._parseDiagnostics.clear();
    } else {
      this._parseDiagnostics.delete(normalizeVaultPath(filePath));
    }
    this.scanner.invalidate(filePath);
  }
}

module.exports = {
  EXCLUDED_CARD_STATUSES,
  generateUuidV4,
  normalizeDateIso,
  readStateVersion,
  isActiveCardFrontmatter,
  extractNoteMfId,
  extractSubCardId,
  resolveCardIdentifiers,
  parseStableCardUid,
  BuiltInFsrsScheduler,
};

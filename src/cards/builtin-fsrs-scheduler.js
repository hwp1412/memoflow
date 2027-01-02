'use strict';

const dateCore = require('../../date-core.js');
const fsrs = require('../fsrs/index.js');
const { isValidDateString } = require('../scheduling/dates.js');
const { CardDueScanner, normalizeVaultPath, mapBoundedConcurrent } = require('./due-scanner.js');

const EXCLUDED_CARD_STATUSES = new Set(['done', 'dismissed', 'container', 'inbox']);
const MAX_UNDO_HISTORY = 200;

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
    const dateIso = normalizeDateIso(options.dateIso || options.todayIso || options.today);
    const cfg = this._getFsrsConfig(options);
    const lookup = this._resolveStoreLookup(cardId, options);
    const conflict = this.getDuplicateConflict({
      noteId: lookup.noteId,
      filePath: lookup.filePath,
      file: options.file,
      fm: options.fm,
      cardId,
    });
    if (conflict) {
      return { ok: false, ...conflict };
    }
    const prevState = lookup.state || fsrs.engine.createNewCardState();
    const prevVersion = readStateVersion(prevState);
    const eventId = options.eventId || generateUuidV4();
    const reviewedAt = options.reviewedAt || new Date().toISOString();

    const result = fsrs.engine.scheduleCard(prevState, normalizedRating, dateIso, cfg);
    const nextCard = {
      ...result.card,
      stateVersion: prevVersion + 1,
      lastEventId: eventId,
    };

    const nextSlots = {
      [lookup.canonicalCardId]: { state: nextCard },
    };
    const keys = [lookup.canonicalCardId];
    const prevExpectedSlots = lookup.hadStoredState
      ? { [lookup.storageKey]: { state: prevState } }
      : { [lookup.canonicalCardId]: { absent: true } };
    const nextExpectedSlots = {
      [lookup.canonicalCardId]: { state: nextCard },
    };
    if (lookup.legacyCardId && lookup.legacyCardId !== lookup.canonicalCardId) {
      keys.push(lookup.legacyCardId);
      if (Object.prototype.hasOwnProperty.call(lookup.store, lookup.legacyCardId)) {
        nextSlots[lookup.legacyCardId] = { absent: true };
        nextExpectedSlots[lookup.legacyCardId] = { absent: true };
      }
    }

    const commit = await this._commitStoreMutation({
      store: lookup.store,
      canonicalCardId: lookup.canonicalCardId,
      keys,
      nextSlots,
      prevExpectedSlots,
      nextExpectedSlots,
      filePath: lookup.filePath,
    });
    if (!commit.ok) {
      return {
        ok: false,
        ...commit,
        cardId: lookup.canonicalCardId,
        previousState: cloneState(prevState),
      };
    }

    const event = {
      schemaVersion: 1,
      eventId,
      entityKind: 'card',
      entityId: lookup.canonicalCardId,
      noteId: lookup.noteId,
      filePath: lookup.filePath,
      reviewedAt,
      reviewDay: dateIso,
      rating: ratingName,
      durationMs: Number.isFinite(Number(options.durationMs)) ? Math.max(0, Math.round(Number(options.durationMs))) : null,
      scheduler: this.id,
      algorithmVersion: this.algorithmVersion,
      previousState: cloneState(prevState),
      nextState: cloneState(nextCard),
      explain: explainFsrsTransition({ ratingName, prev: prevState, result: { ...result, card: nextCard } }),
      undoneByEventId: null,
    };

    this._recordUndoEntry(eventId, {
      eventId,
      cardId: lookup.canonicalCardId,
      storageKey: lookup.storageKey,
      legacyCardId: lookup.legacyCardId,
      filePath: lookup.filePath,
      hadStoredState: lookup.hadStoredState,
      previousState: cloneState(prevState),
      nextState: cloneState(nextCard),
      undoneByEventId: null,
      event,
    });

    this._emitReviewEvent(event, options.onReviewEvent);

    return {
      ok: true,
      ...(commit.reconciled ? { reconciled: true } : {}),
      cardId: lookup.canonicalCardId,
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
  }

  async undoReview(eventId, options = {}) {
    const id = String(eventId || '').trim();
    if (!id) return { ok: false, code: 'E_EVENT_ID_REQUIRED', reason: '缺少需要撤销的 eventId。' };

    let record = this._undoJournal.get(id) || null;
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
    if (record.undoneByEventId) {
      return { ok: false, code: 'E_ALREADY_UNDONE', reason: `事件 ${id} 已被撤销。`, undoneByEventId: record.undoneByEventId };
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

    const commit = await this._commitStoreMutation({
      store,
      canonicalCardId: record.cardId,
      keys,
      nextSlots,
      prevExpectedSlots,
      nextExpectedSlots,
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

    const undoEventId = options.undoEventId || generateUuidV4();
    record.undoneByEventId = undoEventId;
    if (record.event) record.event.undoneByEventId = undoEventId;

    return {
      ok: true,
      ...(commit.reconciled ? { reconciled: true } : {}),
      eventId: id,
      undoEventId,
      cardId: record.cardId,
      restoredState,
    };
  }

  async forget(cardId, options = {}) {
    if (!cardId) throw new TypeError('cardId is required');
    const dateIso = normalizeDateIso(options.dateIso || options.todayIso || options.today);
    const lookup = this._resolveStoreLookup(cardId, options);
    const conflict = this.getDuplicateConflict({
      noteId: lookup.noteId,
      filePath: lookup.filePath,
      file: options.file,
      fm: options.fm,
      cardId,
    });
    if (conflict) {
      return { ok: false, ...conflict };
    }
    const prevState = lookup.state || fsrs.engine.createNewCardState();
    const prevVersion = readStateVersion(prevState);
    const eventId = options.eventId || generateUuidV4();
    const reviewedAt = options.reviewedAt || new Date().toISOString();
    const baseNext = fsrs.engine.forgetCard(prevState, {
      resetCount: options.resetCount !== false,
    });
    const nextState = options.removeFromStore === true
      ? baseNext
      : { ...baseNext, stateVersion: prevVersion + 1, lastEventId: eventId };

    const keys = [lookup.canonicalCardId];
    const nextSlots = {};
    const prevExpectedSlots = lookup.hadStoredState
      ? { [lookup.storageKey]: { state: prevState } }
      : { [lookup.canonicalCardId]: { absent: true } };
    const nextExpectedSlots = {};

    if (options.removeFromStore === true) {
      nextSlots[lookup.canonicalCardId] = { absent: true };
      nextExpectedSlots[lookup.canonicalCardId] = { absent: true };
    } else {
      nextSlots[lookup.canonicalCardId] = { state: nextState };
      nextExpectedSlots[lookup.canonicalCardId] = { state: nextState };
    }
    if (lookup.legacyCardId && lookup.legacyCardId !== lookup.canonicalCardId) {
      keys.push(lookup.legacyCardId);
      if (Object.prototype.hasOwnProperty.call(lookup.store, lookup.legacyCardId)) {
        nextSlots[lookup.legacyCardId] = { absent: true };
        nextExpectedSlots[lookup.legacyCardId] = { absent: true };
      }
    }

    const commit = await this._commitStoreMutation({
      store: lookup.store,
      canonicalCardId: lookup.canonicalCardId,
      keys,
      nextSlots,
      prevExpectedSlots,
      nextExpectedSlots,
      filePath: lookup.filePath,
    });
    if (!commit.ok) {
      return {
        ok: false,
        ...commit,
        cardId: lookup.canonicalCardId,
        previousState: cloneState(prevState),
      };
    }

    const event = {
      schemaVersion: 1,
      eventId,
      entityKind: 'card',
      entityId: lookup.canonicalCardId,
      noteId: lookup.noteId,
      filePath: lookup.filePath,
      reviewedAt,
      reviewDay: dateIso,
      rating: 'forget',
      durationMs: null,
      scheduler: this.id,
      algorithmVersion: this.algorithmVersion,
      previousState: cloneState(prevState),
      nextState: cloneState(nextState),
      explain: explainFsrsTransition({ ratingName: 'forget', prev: prevState, result: { card: nextState } }),
      undoneByEventId: null,
    };

    this._recordUndoEntry(eventId, {
      eventId,
      cardId: lookup.canonicalCardId,
      storageKey: lookup.storageKey,
      legacyCardId: lookup.legacyCardId,
      filePath: lookup.filePath,
      hadStoredState: lookup.hadStoredState,
      previousState: cloneState(prevState),
      nextState: cloneState(nextState),
      undoneByEventId: null,
      event,
    });

    this._emitReviewEvent(event, options.onReviewEvent);

    return {
      ok: true,
      ...(commit.reconciled ? { reconciled: true } : {}),
      cardId: lookup.canonicalCardId,
      card: nextState,
      previousState: cloneState(prevState),
      nextState: cloneState(nextState),
      event,
    };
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
  isActiveCardFrontmatter,
  extractNoteMfId,
  extractSubCardId,
  resolveCardIdentifiers,
  parseStableCardUid,
  BuiltInFsrsScheduler,
};

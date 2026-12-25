'use strict';

const fsrs = require('../fsrs/index.js');
const { CardDueScanner, normalizeVaultPath } = require('./due-scanner.js');
const {
  generateUuidV4,
  normalizeDateIso,
  isActiveCardFrontmatter,
  resolveCardIdentifiers,
} = require('./builtin-fsrs-scheduler.js');

const SR_REVIEW_COMMAND = 'obsidian-spaced-repetition:srs-review-flashcards';
const SR_NOTE_COMMAND = 'obsidian-spaced-repetition:srs-review-flashcards-in-note';
const SR_DUE_RE = /<!--SR:!?(\d{4}-\d{2}-\d{2})(?:,[^>]*)?-->/g;
const SR_SIG_RE = /<!--SR:!?[^>]*-->/g;

function srScheduleSignature(content) {
  return [...String(content || '').matchAll(SR_SIG_RE)]
    .map(match => match[0])
    .join('\n');
}

function srContentDueInfo(content, dateIso) {
  const entries = fsrs.srCompat.parseSrComments(content);
  if (entries.length > 0) {
    const dueEntries = entries.filter(entry => entry.due <= dateIso);
    return {
      isDue: dueEntries.length > 0,
      isNew: false,
      entries,
      dueEntries,
      earliestDue: entries.reduce((min, e) => (!min || e.due < min ? e.due : min), null),
    };
  }
  // Fallback regex for any non-standard SR date comment (e.g. <!--SR:2026-12-24,...-->)
  const rawDates = [...String(content || '').matchAll(SR_DUE_RE)].map(match => match[1]);
  if (!rawDates.length) {
    return {
      isDue: true,
      isNew: true,
      entries: [],
      dueEntries: [],
      earliestDue: null,
    };
  }
  const dueDates = rawDates.filter(due => due <= dateIso);
  return {
    isDue: dueDates.length > 0,
    isNew: false,
    entries: rawDates.map(due => ({ due, interval: 1, ease: 250 })),
    dueEntries: dueDates.map(due => ({ due, interval: 1, ease: 250 })),
    earliestDue: rawDates.reduce((min, d) => (!min || d < min ? d : min), null),
  };
}

class SpacedRepetitionScheduler {
  constructor({ plugin, scanner = null, onReviewEvent = null, concurrency = 8 } = {}) {
    this.id = 'spaced-repetition';
    this.algorithmVersion = 'sr-compat-1';
    this.plugin = plugin;
    this.scanner = scanner || new CardDueScanner({ concurrency });
    this._listeners = new Set();
    if (typeof onReviewEvent === 'function') this._listeners.add(onReviewEvent);
    this._stateCache = new Map();
  }

  isReady() {
    const plugin = this.plugin;
    if (!plugin) return false;
    // Respect instance-level overrides in tests or custom hosts without recursing into prototype methods.
    if (Object.prototype.hasOwnProperty.call(plugin, 'isSpacedRepetitionReady') && typeof plugin.isSpacedRepetitionReady === 'function') {
      return Boolean(plugin.isSpacedRepetitionReady());
    }
    const commandsObj = plugin.app?.commands?.commands;
    if (commandsObj && typeof commandsObj === 'object') {
      return Boolean(commandsObj[SR_REVIEW_COMMAND] && commandsObj[SR_NOTE_COMMAND]);
    }
    if (typeof plugin.app?.commands?.listCommands === 'function') {
      const ids = new Set((plugin.app.commands.listCommands() || []).map(cmd => cmd && cmd.id));
      return ids.has(SR_REVIEW_COMMAND) && ids.has(SR_NOTE_COMMAND);
    }
    return false;
  }

  getCapabilities() {
    return {
      id: this.id,
      algorithmVersion: this.algorithmVersion,
      ready: this.isReady(),
      requiresExternalPlugin: true,
      supportsPreview: false,
      supportsDirectReview: false,
      supportsUndo: false,
      supportsForget: false,
      supportsLeech: false,
      supportsLegacyMigration: false,
      supportsStableIds: true,
      readsSrCommentsDuringReview: true,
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
        console.error('[MemoFlow] SR onReviewEvent hook failed', error);
      }
    }
  }

  _getCardRows(rowsOverride = null) {
    const raw = Array.isArray(rowsOverride)
      ? rowsOverride
      : (typeof this.plugin?.getIRRows === 'function' ? this.plugin.getIRRows() : []);
    return raw.filter(row => row?.tfile && isActiveCardFrontmatter(row.fm));
  }

  async _evaluateRow(row, dateIso) {
    const file = row.tfile;
    if (!file || !this.plugin?.app?.vault?.cachedRead) return [];
    const content = await this.plugin.app.vault.cachedRead(file).catch(() => '');
    if (this.plugin.cardScheduleSignatures instanceof Map) {
      this.plugin.cardScheduleSignatures.set(file.path, srScheduleSignature(content));
    }
    const info = srContentDueInfo(content, dateIso);
    const ids = resolveCardIdentifiers({ filePath: file.path, fm: row.fm, subCardKey: 'sr-note' });
    const state = {
      state: info.isNew ? 'new' : 'review',
      due: info.earliestDue,
      entries: info.entries,
      algorithmVersion: this.algorithmVersion,
    };
    this._stateCache.set(ids.cardId, state);
    if (ids.legacyCardId !== ids.cardId) this._stateCache.set(ids.legacyCardId, state);

    if (!info.isDue) return [];
    return [{
      cardId: ids.cardId,
      legacyCardId: ids.legacyCardId,
      noteId: ids.noteId,
      subCardId: ids.subCardId,
      key: ids.key,
      filePath: file.path,
      tfile: file,
      fm: row.fm,
      due: info.earliestDue,
      isNew: info.isNew,
      isLeech: false,
      state,
      scheduler: this.id,
      algorithmVersion: this.algorithmVersion,
    }];
  }

  async listDueCards(dateIsoInput, options = {}) {
    if (!this.isReady()) return [];
    const dateIso = normalizeDateIso(dateIsoInput);
    const rows = this._getCardRows(options.rows || null);
    if (!rows.length) return [];

    const perRow = await this.scanner.scan(rows, {
      schedulerId: this.id,
      dateIso,
      configSignature: 'sr-v1',
      concurrency: options.concurrency,
      evaluate: row => this._evaluateRow(row, dateIso),
    });

    const flat = [];
    for (const items of perRow) {
      if (Array.isArray(items) && items.length) {
        for (const item of items) flat.push(item);
      }
    }
    return flat;
  }

  async isNoteDue(fileOrPath, dateIsoInput, options = {}) {
    if (!this.isReady()) return false;
    const dateIso = normalizeDateIso(dateIsoInput);
    let file = fileOrPath;
    if (typeof fileOrPath === 'string') {
      const norm = normalizeVaultPath(fileOrPath);
      file = this.plugin?.app?.vault?.getAbstractFileByPath?.(norm) || null;
    }
    if (!file) return false;
    const fm = options.fm || this.plugin?.app?.metadataCache?.getFileCache?.(file)?.frontmatter || null;
    if (fm && !isActiveCardFrontmatter(fm)) return false;

    const items = await this.scanner.evaluateFile(file, {
      schedulerId: this.id,
      dateIso,
      configSignature: 'sr-v1',
      evaluate: target => this._evaluateRow({ tfile: target, fm: fm || { type: 'card' } }, dateIso),
    });
    return Array.isArray(items) && items.length > 0;
  }

  getCardState(cardId) {
    const key = String(cardId || '').trim();
    const cached = this._stateCache.get(key);
    return cached ? { ...cached } : null;
  }

  previewRatings(_cardId, _dateIso) {
    return null;
  }

  async review(cardId, rating, options = {}) {
    if (!this.isReady()) {
      return { ok: false, code: 'E_NOT_READY', reason: '需要先安装并启用 Spaced Repetition 才能复习卡片。' };
    }
    const dateIso = normalizeDateIso(options.dateIso || options.todayIso || options.today);
    const ratingMap = {
      0: 'easy',
      1: 'good',
      2: 'hard',
      3: 'again',
      again: 'again',
      hard: 'hard',
      good: 'good',
      easy: 'easy',
    };
    const ratingName = ratingMap[String(rating).toLowerCase()] || 'good';

    if (options.contentManager && typeof options.contentManager._processReview === 'function') {
      options.contentManager.lastPressedOnProcessReview = 0;
      await options.contentManager._processReview(rating);
      if (options.file?.path) this.scanner.invalidate(options.file.path);
      const event = {
        schemaVersion: 1,
        eventId: options.eventId || generateUuidV4(),
        entityKind: 'card',
        entityId: String(cardId || options.file?.path || ''),
        noteId: options.fm?.mf_id ? String(options.fm.mf_id).trim().toLowerCase() : null,
        filePath: options.file?.path || null,
        reviewedAt: options.reviewedAt || new Date().toISOString(),
        reviewDay: dateIso,
        rating: ratingName,
        durationMs: Number.isFinite(Number(options.durationMs)) ? Math.max(0, Math.round(Number(options.durationMs))) : null,
        scheduler: this.id,
        algorithmVersion: this.algorithmVersion,
        previousState: null,
        nextState: null,
        explain: `Spaced Repetition 兼容模式评分：${ratingName}`,
        undoneByEventId: null,
      };
      this._emitReviewEvent(event, options.onReviewEvent);
      return { ok: true, delegated: true, cardId: event.entityId, event };
    }

    return {
      ok: false,
      delegated: true,
      code: 'E_DELEGATED_UI',
      reason: 'Spaced Repetition 兼容模式通过 SR 插件界面执行评分。',
    };
  }

  async undoReview(_eventId) {
    return {
      ok: false,
      code: 'E_UNSUPPORTED',
      reason: 'Spaced Repetition 兼容模式不支持程序化撤销，请直接在卡片笔记中撤销。',
    };
  }

  async forget(_cardId, _options = {}) {
    return {
      ok: false,
      code: 'E_UNSUPPORTED',
      reason: 'Spaced Repetition 兼容模式不支持程序化重置，请直接编辑卡片中的 SR 注释。',
    };
  }

  async listLeeches(_options = {}) {
    return [];
  }

  async migrateFromLegacy(_options = {}) {
    return {
      scannedNotes: 0,
      totalImported: 0,
      upgradedKeys: 0,
      skipped: true,
      scheduler: this.id,
      algorithmVersion: this.algorithmVersion,
      reason: '当前处于 Spaced Repetition 兼容模式，无需导入 SR 注释。',
    };
  }

  invalidateCache(filePath = null) {
    this.scanner.invalidate(filePath);
    if (!filePath) this._stateCache.clear();
  }
}

module.exports = {
  SR_REVIEW_COMMAND,
  SR_NOTE_COMMAND,
  srScheduleSignature,
  srContentDueInfo,
  SpacedRepetitionScheduler,
};

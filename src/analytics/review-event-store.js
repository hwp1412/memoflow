'use strict';

// Sharded append-only review event log (.obsidian/plugins/memoflow/review-events/YYYY-MM.jsonl).
// Never persists events into data.json so large vaults keep fast Obsidian startup.

const { isValidDateString } = require('../scheduling/dates.js');

const SCHEMA_VERSION = 1;
const DEFAULT_BASE_DIR = '.obsidian/plugins/memoflow/review-events';
const ENTITY_KINDS = new Set(['card', 'topic']);
const RATINGS = new Set(['again', 'hard', 'good', 'easy', 'advanced', 'hold', 'soon', 'forget', 'undo']);
const SCHEDULERS = new Set(['builtin-fsrs', 'spaced-repetition', 'mf-us-1']);
const SHARD_FILE_RE = /^(\d{4}-\d{2})\.jsonl$/;
const UUID_EXACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CARD_UID_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})::(.+)$/i;

function normalizeUuidLike(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (UUID_EXACT_RE.test(trimmed)) return trimmed.toLowerCase();
  const cardMatch = CARD_UID_RE.exec(trimmed);
  if (cardMatch) return `${cardMatch[1].toLowerCase()}::${cardMatch[2]}`;
  return trimmed;
}

const FORBIDDEN_STATE_KEYS = new Set([
  'content', 'body', 'text', 'markdown', 'rawContent', 'raw', 'front', 'back',
  'excerpt', 'noteBody', 'vaultPath', 'absolutePath', 'absPath', 'fsPath', 'localPath',
]);

const ABSOLUTE_PATH_PATTERNS = [
  /file:\/\/[^\s"'`<>]+/gi,
  /(?:^|[\s([{"'])(?:\/(?:Users|home|var|tmp|private|Volumes|opt|etc|root)\/[^\s"'`<>),;\]]+)/g,
  /(?:^|[\s([{"'])[A-Za-z]:\\[^\s"'`<>),;\]]+/g,
  /(?:^|[\s([{"'])\\\\[^\s"'`<>),;\]]+/g,
];

function generateUuidV4() {
  if (typeof globalThis !== 'undefined' && globalThis.crypto) {
    if (typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID().toLowerCase();
    }
    if (typeof globalThis.crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      globalThis.crypto.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function normalizePosixPath(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '');
}

function joinPosix(...parts) {
  return parts
    .map(part => String(part || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .join('/');
}

function redactPathsInString(value) {
  let out = String(value == null ? '' : value);
  for (const pattern of ABSOLUTE_PATH_PATTERNS) {
    out = out.replace(pattern, match => {
      const lead = /^[\s([{"']/.test(match) ? match[0] : '';
      return `${lead}[redacted-path]`;
    });
  }
  return out;
}

function sanitizeStateObject(state) {
  if (state == null) return null;
  if (typeof state !== 'object' || Array.isArray(state)) return null;
  const clean = {};
  for (const [key, value] of Object.entries(state)) {
    if (FORBIDDEN_STATE_KEYS.has(key)) continue;
    if (value == null || typeof value === 'boolean') {
      clean[key] = value ?? null;
    } else if (typeof value === 'number') {
      if (Number.isFinite(value)) clean[key] = value;
    } else if (typeof value === 'string') {
      clean[key] = redactPathsInString(value).slice(0, 200);
    } else if (Array.isArray(value)) {
      clean[key] = value
        .filter(item => item == null || typeof item === 'number' || typeof item === 'boolean' || typeof item === 'string')
        .slice(0, 32)
        .map(item => (typeof item === 'string' ? redactPathsInString(item).slice(0, 120) : item));
    } else if (typeof value === 'object') {
      const nested = sanitizeStateObject(value);
      if (nested && Object.keys(nested).length > 0) clean[key] = nested;
    }
  }
  return clean;
}

function extractReviewDay(reviewedAt, reviewDay) {
  if (typeof reviewDay === 'string' && isValidDateString(reviewDay)) {
    return reviewDay;
  }
  if (typeof reviewedAt === 'string' && reviewedAt.length >= 10) {
    const candidate = reviewedAt.slice(0, 10);
    if (isValidDateString(candidate)) return candidate;
  }
  return null;
}

function validateAndNormalizeEvent(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('ReviewEvent must be a plain object');
  }
  const schemaVersion = input.schemaVersion == null ? SCHEMA_VERSION : Number(input.schemaVersion);
  if (schemaVersion !== SCHEMA_VERSION) {
    throw new RangeError(`Unsupported ReviewEvent schemaVersion: ${input.schemaVersion}`);
  }
  const entityKind = String(input.entityKind || '').trim();
  if (!ENTITY_KINDS.has(entityKind)) {
    throw new RangeError(`Invalid entityKind: ${input.entityKind}`);
  }
  const entityId = String(input.entityId || '').trim();
  if (!entityId) {
    throw new RangeError('entityId is required');
  }
  const rating = String(input.rating || '').trim().toLowerCase();
  if (!RATINGS.has(rating)) {
    throw new RangeError(`Invalid rating: ${input.rating}`);
  }
  const scheduler = String(input.scheduler || '').trim();
  if (!SCHEDULERS.has(scheduler)) {
    throw new RangeError(`Invalid scheduler: ${input.scheduler}`);
  }
  const reviewedAt = typeof input.reviewedAt === 'string' && input.reviewedAt.trim()
    ? input.reviewedAt.trim()
    : new Date().toISOString();
  const reviewDay = extractReviewDay(reviewedAt, input.reviewDay);
  if (!reviewDay) {
    throw new RangeError(`Invalid reviewDay/reviewedAt: ${input.reviewDay || reviewedAt}`);
  }
  const durationRaw = input.durationMs == null ? 0 : Number(input.durationMs);
  const durationMs = Number.isFinite(durationRaw) && durationRaw >= 0 ? Math.round(durationRaw) : 0;
  const eventId = typeof input.eventId === 'string' && input.eventId.trim()
    ? normalizeUuidLike(input.eventId.trim())
    : generateUuidV4();
  const noteId = input.noteId == null || input.noteId === '' ? null : normalizeUuidLike(String(input.noteId).trim());
  const algorithmVersion = typeof input.algorithmVersion === 'string' && input.algorithmVersion.trim()
    ? input.algorithmVersion.trim()
    : (scheduler === 'mf-us-1' ? 'mf-us-1.1' : 'fsrs-5.1');
  const explain = redactPathsInString(input.explain || '').replace(/\r?\n/g, ' ').trim().slice(0, 320);
  const undoneByEventId = input.undoneByEventId == null || input.undoneByEventId === ''
    ? null
    : normalizeUuidLike(String(input.undoneByEventId).trim());

  const normalized = {
    schemaVersion: SCHEMA_VERSION,
    eventId,
    entityKind,
    entityId: normalizeUuidLike(redactPathsInString(entityId)),
    noteId,
    reviewedAt,
    reviewDay,
    rating,
    durationMs,
    scheduler,
    algorithmVersion,
    previousState: sanitizeStateObject(input.previousState),
    nextState: sanitizeStateObject(input.nextState),
    explain,
    undoneByEventId,
  };

  if (input.eventType === 'undo' || rating === 'undo') {
    normalized.eventType = 'undo';
    if (input.targetEventId) normalized.targetEventId = normalizeUuidLike(String(input.targetEventId).trim());
  }
  return normalized;
}

function isUndoMarker(record) {
  return Boolean(
    record
    && typeof record === 'object'
    && record.recordKind === 'undo-marker'
    && typeof record.targetEventId === 'string'
    && typeof record.undoneByEventId === 'string'
  );
}

function shardKeyFromDay(dayIso) {
  if (!isValidDateString(dayIso)) {
    throw new RangeError(`Invalid calendar date for shard: ${dayIso}`);
  }
  return dayIso.slice(0, 7);
}

function createMemoryStorageAdapter(initialFiles = {}) {
  const files = new Map();
  for (const [key, value] of Object.entries(initialFiles || {})) {
    files.set(normalizePosixPath(key), String(value));
  }
  const dirs = new Set();

  return {
    async exists(relPath) {
      const p = normalizePosixPath(relPath);
      return files.has(p) || dirs.has(p);
    },
    async mkdir(relPath) {
      dirs.add(normalizePosixPath(relPath));
    },
    async read(relPath) {
      const p = normalizePosixPath(relPath);
      if (!files.has(p)) throw new Error(`File not found: ${p}`);
      return files.get(p);
    },
    async write(relPath, content) {
      const p = normalizePosixPath(relPath);
      files.set(p, String(content));
    },
    async append(relPath, content) {
      const p = normalizePosixPath(relPath);
      const prev = files.get(p) || '';
      files.set(p, prev + String(content));
    },
    async list(relDir) {
      const dir = normalizePosixPath(relDir);
      const prefix = dir ? `${dir}/` : '';
      const matchedFiles = [];
      for (const filePath of files.keys()) {
        if (prefix && !filePath.startsWith(prefix)) continue;
        const rest = prefix ? filePath.slice(prefix.length) : filePath;
        if (rest && !rest.includes('/')) matchedFiles.push(filePath);
      }
      matchedFiles.sort();
      return { files: matchedFiles, folders: [] };
    },
    _dump() {
      return Object.fromEntries(files.entries());
    },
  };
}

function createFsStorageAdapter(rootDir) {
  // Dynamically resolve Node built-ins so browser/mobile bundles (esbuild platform: 'browser')
  // stay completely free of static Node imports while desktop/Node tests work natively.
  const fsModName = 'node:' + 'fs/promises';
  const pathModName = 'node:' + 'path';
  const fs = require(fsModName);
  const path = require(pathModName);
  const resolvedRoot = path.resolve(rootDir);

  function resolveSafe(relPath) {
    const clean = normalizePosixPath(relPath);
    const full = path.resolve(resolvedRoot, clean);
    const rel = path.relative(resolvedRoot, full);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('Path escapes review event store root');
    }
    return full;
  }

  return {
    async exists(relPath) {
      try {
        await fs.access(resolveSafe(relPath));
        return true;
      } catch {
        return false;
      }
    },
    async mkdir(relPath) {
      await fs.mkdir(resolveSafe(relPath), { recursive: true });
    },
    async read(relPath) {
      return fs.readFile(resolveSafe(relPath), 'utf8');
    },
    async write(relPath, content) {
      const full = resolveSafe(relPath);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, String(content), 'utf8');
    },
    async append(relPath, content) {
      const full = resolveSafe(relPath);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.appendFile(full, String(content), 'utf8');
    },
    async list(relDir) {
      const full = resolveSafe(relDir);
      try {
        const entries = await fs.readdir(full, { withFileTypes: true });
        const dirPrefix = normalizePosixPath(relDir);
        const files = entries
          .filter(entry => entry.isFile())
          .map(entry => joinPosix(dirPrefix, entry.name))
          .sort();
        const folders = entries
          .filter(entry => entry.isDirectory())
          .map(entry => joinPosix(dirPrefix, entry.name))
          .sort();
        return { files, folders };
      } catch (error) {
        if (error && error.code === 'ENOENT') return { files: [], folders: [] };
        throw error;
      }
    },
  };
}

function createObsidianStorageAdapter(vaultAdapter) {
  if (!vaultAdapter || typeof vaultAdapter.read !== 'function' || typeof vaultAdapter.write !== 'function') {
    throw new TypeError('Obsidian vault adapter with read/write is required');
  }
  return {
    async exists(relPath) {
      return Boolean(await vaultAdapter.exists(normalizePosixPath(relPath)));
    },
    async mkdir(relPath) {
      const clean = normalizePosixPath(relPath);
      if (typeof vaultAdapter.mkdir === 'function' && !(await vaultAdapter.exists(clean))) {
        await vaultAdapter.mkdir(clean);
      }
    },
    async read(relPath) {
      return String(await vaultAdapter.read(normalizePosixPath(relPath)));
    },
    async write(relPath, content) {
      await vaultAdapter.write(normalizePosixPath(relPath), String(content));
    },
    async append(relPath, content) {
      const clean = normalizePosixPath(relPath);
      if (typeof vaultAdapter.append === 'function') {
        await vaultAdapter.append(clean, String(content));
        return;
      }
      const prev = (await vaultAdapter.exists(clean)) ? String(await vaultAdapter.read(clean)) : '';
      await vaultAdapter.write(clean, prev + String(content));
    },
    async list(relDir) {
      const clean = normalizePosixPath(relDir);
      if (typeof vaultAdapter.list !== 'function') {
        return { files: [], folders: [] };
      }
      try {
        const res = await vaultAdapter.list(clean);
        return res && Array.isArray(res.files) ? res : { files: [], folders: [] };
      } catch {
        return { files: [], folders: [] };
      }
    },
  };
}

class ReviewEventStore {
  constructor({ adapter = null, baseDir = DEFAULT_BASE_DIR } = {}) {
    this.adapter = adapter || createMemoryStorageAdapter();
    this.baseDir = normalizePosixPath(baseDir || DEFAULT_BASE_DIR);
    this._writeQueue = Promise.resolve();
    this._shardIndexCache = new Map(); // shardKey -> Map<eventId, event>
  }

  shardFileName(shardKey) {
    return `${shardKey}.jsonl`;
  }

  shardPath(shardKey) {
    return joinPosix(this.baseDir, this.shardFileName(shardKey));
  }

  _enqueue(task) {
    const run = this._writeQueue.then(task, task);
    this._writeQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  async flush() {
    await this._writeQueue;
  }

  async _ensureBaseDir() {
    if (this.baseDir && typeof this.adapter.mkdir === 'function') {
      const exists = typeof this.adapter.exists === 'function' ? await this.adapter.exists(this.baseDir) : false;
      if (!exists) await this.adapter.mkdir(this.baseDir);
    }
  }

  async _appendRawLine(shardKey, line) {
    await this._ensureBaseDir();
    const targetPath = this.shardPath(shardKey);
    const payload = `${line}\n`;
    if (typeof this.adapter.append === 'function') {
      await this.adapter.append(targetPath, payload);
      return;
    }
    const exists = typeof this.adapter.exists === 'function' ? await this.adapter.exists(targetPath) : false;
    const prev = exists ? await this.adapter.read(targetPath) : '';
    const sep = prev && !prev.endsWith('\n') ? '\n' : '';
    await this.adapter.write(targetPath, `${prev}${sep}${payload}`);
  }

  async listShards() {
    if (typeof this.adapter.list !== 'function') return [];
    const listed = await this.adapter.list(this.baseDir);
    const files = Array.isArray(listed?.files) ? listed.files : [];
    const keys = [];
    for (const filePath of files) {
      const base = normalizePosixPath(filePath).split('/').pop() || '';
      const match = SHARD_FILE_RE.exec(base);
      if (match) keys.push(match[1]);
    }
    keys.sort();
    return keys;
  }

  async readShard(shardKey) {
    const targetPath = this.shardPath(shardKey);
    const exists = typeof this.adapter.exists === 'function' ? await this.adapter.exists(targetPath) : false;
    if (!exists) {
      this._shardIndexCache.set(shardKey, new Map());
      return { shard: shardKey, events: [], undoLinks: new Map(), diagnostics: [] };
    }
    const raw = String(await this.adapter.read(targetPath) || '');
    const lines = raw.split(/\r?\n/);
    const seenIds = new Map();
    const events = [];
    const undoLinks = new Map();
    const diagnostics = [];

    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (error) {
        diagnostics.push({
          code: 'E_CORRUPT_JSONL_LINE',
          shard: this.shardFileName(shardKey),
          lineNumber: i + 1,
          message: `Skipped malformed JSON line: ${error && error.message ? error.message : 'parse error'}`,
        });
        continue;
      }

      if (isUndoMarker(parsed)) {
        undoLinks.set(parsed.targetEventId, parsed.undoneByEventId);
        continue;
      }

      let normalized;
      try {
        normalized = validateAndNormalizeEvent(parsed);
      } catch (error) {
        diagnostics.push({
          code: 'E_INVALID_EVENT_SCHEMA',
          shard: this.shardFileName(shardKey),
          lineNumber: i + 1,
          message: error && error.message ? error.message : 'invalid event schema',
        });
        continue;
      }

      if (normalized.eventType === 'undo' && normalized.targetEventId) {
        undoLinks.set(normalized.targetEventId, normalized.eventId);
      }

      if (seenIds.has(normalized.eventId)) {
        diagnostics.push({
          code: 'W_DUPLICATE_EVENT_ID',
          shard: this.shardFileName(shardKey),
          lineNumber: i + 1,
          eventId: normalized.eventId,
          message: 'Skipped duplicate eventId during shard read',
        });
        continue;
      }
      seenIds.set(normalized.eventId, normalized);
      events.push(normalized);
    }

    for (const ev of events) {
      if (!ev.undoneByEventId && undoLinks.has(ev.eventId)) {
        ev.undoneByEventId = undoLinks.get(ev.eventId);
      }
    }

    this._shardIndexCache.set(shardKey, seenIds);
    return { shard: shardKey, events, undoLinks, diagnostics };
  }

  async _getShardIndex(shardKey) {
    if (this._shardIndexCache.has(shardKey)) {
      return this._shardIndexCache.get(shardKey);
    }
    await this.readShard(shardKey);
    return this._shardIndexCache.get(shardKey) || new Map();
  }

  async append(eventInput) {
    const normalized = validateAndNormalizeEvent(eventInput);
    const shardKey = shardKeyFromDay(normalized.reviewDay);
    return this._enqueue(async () => {
      const index = await this._getShardIndex(shardKey);
      if (index.has(normalized.eventId)) {
        return {
          ok: true,
          deduplicated: true,
          shard: this.shardFileName(shardKey),
          event: JSON.parse(JSON.stringify(index.get(normalized.eventId))),
        };
      }
      // Cross-month idempotency: if a retry arrives carrying a later month's
      // date, never write a second copy into the new shard.
      const shards = await this.listShards();
      for (const otherShard of shards) {
        if (otherShard === shardKey) continue;
        const otherIndex = await this._getShardIndex(otherShard);
        if (otherIndex.has(normalized.eventId)) {
          return {
            ok: true,
            deduplicated: true,
            shard: this.shardFileName(otherShard),
            event: JSON.parse(JSON.stringify(otherIndex.get(normalized.eventId))),
          };
        }
      }
      await this._appendRawLine(shardKey, JSON.stringify(normalized));
      index.set(normalized.eventId, normalized);
      return {
        ok: true,
        deduplicated: false,
        shard: this.shardFileName(shardKey),
        event: JSON.parse(JSON.stringify(normalized)),
      };
    });
  }

  async appendUndo(undoEventInput, targetEventId) {
    const rawTargetId = String(targetEventId || undoEventInput?.targetEventId || '').trim();
    const targetId = normalizeUuidLike(rawTargetId);
    if (!targetId) {
      throw new RangeError('targetEventId is required for appendUndo');
    }
    const normalized = validateAndNormalizeEvent({
      ...undoEventInput,
      eventType: 'undo',
      rating: 'undo',
      targetEventId: targetId,
      undoneByEventId: null,
    });
    const undoShardKey = shardKeyFromDay(normalized.reviewDay);

    return this._enqueue(async () => {
      const undoIndex = await this._getShardIndex(undoShardKey);
      let deduplicated = false;
      if (undoIndex.has(normalized.eventId)) {
        deduplicated = true;
      } else {
        await this._appendRawLine(undoShardKey, JSON.stringify(normalized));
        undoIndex.set(normalized.eventId, normalized);
      }

      // Locate target event shard so cross-month queries still observe undoneByEventId.
      const shards = await this.listShards();
      let targetShardKey = null;
      for (const shardKey of shards) {
        const idx = await this._getShardIndex(shardKey);
        if (idx.has(targetId)) {
          targetShardKey = shardKey;
          const targetEv = idx.get(targetId);
          targetEv.undoneByEventId = normalized.eventId;
          break;
        }
      }

      if (targetShardKey && targetShardKey !== undoShardKey && !deduplicated) {
        const marker = {
          schemaVersion: SCHEMA_VERSION,
          recordKind: 'undo-marker',
          targetEventId: targetId,
          undoneByEventId: normalized.eventId,
          markedAt: normalized.reviewedAt,
        };
        await this._appendRawLine(targetShardKey, JSON.stringify(marker));
      }

      return {
        ok: true,
        deduplicated,
        shard: this.shardFileName(undoShardKey),
        targetShard: targetShardKey ? this.shardFileName(targetShardKey) : null,
        event: JSON.parse(JSON.stringify(normalized)),
      };
    });
  }

  async query({
    fromDay = null,
    toDay = null,
    entityId = null,
    entityKind = null,
    noteId = null,
    scheduler = null,
    includeUndone = true,
    includeUndoEvents = true,
    limit = null,
    offset = 0,
  } = {}) {
    if (fromDay != null && !isValidDateString(fromDay)) {
      throw new RangeError(`Invalid fromDay: ${fromDay}`);
    }
    if (toDay != null && !isValidDateString(toDay)) {
      throw new RangeError(`Invalid toDay: ${toDay}`);
    }
    const fromShard = fromDay ? shardKeyFromDay(fromDay) : null;
    const toShard = toDay ? shardKeyFromDay(toDay) : null;

    const allShards = await this.listShards();
    const targetShards = allShards.filter(key => {
      if (fromShard && key < fromShard) return false;
      if (toShard && key > toShard) return false;
      return true;
    });

    const mergedEvents = [];
    const seenEventIds = new Set();
    const globalUndoLinks = new Map();
    const diagnostics = [];

    for (const shardKey of targetShards) {
      const shardResult = await this.readShard(shardKey);
      for (const diag of shardResult.diagnostics) diagnostics.push(diag);
      for (const [targetId, undoId] of shardResult.undoLinks.entries()) {
        globalUndoLinks.set(targetId, undoId);
      }
      for (const ev of shardResult.events) {
        if (seenEventIds.has(ev.eventId)) continue;
        seenEventIds.add(ev.eventId);
        mergedEvents.push(JSON.parse(JSON.stringify(ev)));
      }
    }

    for (const ev of mergedEvents) {
      if (!ev.undoneByEventId && globalUndoLinks.has(ev.eventId)) {
        ev.undoneByEventId = globalUndoLinks.get(ev.eventId);
      }
    }

    const normEntityId = entityId != null ? normalizeUuidLike(String(entityId)) : null;
    const normNoteId = noteId != null ? normalizeUuidLike(String(noteId)) : null;
    let filtered = mergedEvents.filter(ev => {
      if (fromDay && ev.reviewDay < fromDay) return false;
      if (toDay && ev.reviewDay > toDay) return false;
      if (normEntityId != null && ev.entityId !== normEntityId) return false;
      if (entityKind != null && ev.entityKind !== entityKind) return false;
      if (normNoteId != null && ev.noteId !== normNoteId) return false;
      if (scheduler != null && ev.scheduler !== scheduler) return false;
      if (!includeUndone && ev.undoneByEventId != null) return false;
      if (!includeUndoEvents && (ev.eventType === 'undo' || ev.rating === 'undo')) return false;
      return true;
    });

    filtered.sort((a, b) => {
      if (a.reviewedAt !== b.reviewedAt) return a.reviewedAt < b.reviewedAt ? -1 : 1;
      if (a.reviewDay !== b.reviewDay) return a.reviewDay < b.reviewDay ? -1 : 1;
      return a.eventId.localeCompare(b.eventId);
    });

    const total = filtered.length;
    const start = Math.max(0, Math.floor(Number(offset) || 0));
    if (limit != null && Number(limit) >= 0) {
      filtered = filtered.slice(start, start + Math.floor(Number(limit)));
    } else if (start > 0) {
      filtered = filtered.slice(start);
    }

    return {
      events: filtered,
      total,
      diagnostics,
      shardsRead: targetShards.map(k => this.shardFileName(k)),
    };
  }

  async getById(eventId) {
    if (!eventId) return null;
    const targetId = normalizeUuidLike(String(eventId));
    const { events } = await this.query({ includeUndone: true, includeUndoEvents: true });
    return events.find(ev => ev.eventId === targetId) || null;
  }

  async getEntityHistory(entityId, options = {}) {
    return this.query({ ...options, entityId });
  }

  async getLatestEvent(entityId, { onlyUndoable = false } = {}) {
    const { events } = await this.query({
      entityId,
      includeUndone: !onlyUndoable,
      includeUndoEvents: !onlyUndoable,
    });
    if (!events.length) return null;
    return events[events.length - 1];
  }

  clearCache() {
    this._shardIndexCache.clear();
  }
}

module.exports = {
  SCHEMA_VERSION,
  DEFAULT_BASE_DIR,
  ENTITY_KINDS,
  RATINGS,
  SCHEDULERS,
  generateUuidV4,
  normalizeUuidLike,
  redactPathsInString,
  sanitizeStateObject,
  validateAndNormalizeEvent,
  shardKeyFromDay,
  createMemoryStorageAdapter,
  createFsStorageAdapter,
  createObsidianStorageAdapter,
  ReviewEventStore,
};

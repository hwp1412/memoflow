'use strict';

// Bidirectional stable identity index for MemoFlow entities (Source / Extract / Card).
//
// File paths are volatile (users rename and move notes). Every entity carries a
// persistent lowercase UUIDv4 `mf_id`, and card sub-cards carry stable UIDs:
//   cardUid = `${noteMfId}::${subCardId}`
//
// Guarantees:
//   * Uses `obsidian.normalizePath` when available (with an equivalent pure fallback).
//   * Rename updates only path mappings (and optional legacy path-keyed fsrs_store keys)
//     without ever resetting review progress.
//   * Delete marks entities and store entries with `orphanedAt` instead of silently
//     destroying state, and exposes an explicit, dry-run-capable orphan cleanup API.

const { sha256Hex } = require('../scheduling/migration-hash.js');

let obsidianNormalizePath = null;
try {
  const obsidian = require('obsidian');
  if (obsidian && typeof obsidian.normalizePath === 'function') {
    obsidianNormalizePath = obsidian.normalizePath;
  }
} catch {
  // Running in pure Node unit-test environment without Obsidian runtime.
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SUB_CARD_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const HEX_ANCHOR_RE = /^[0-9a-f]{8,32}$/i;
const STABLE_CARD_UID_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})::([a-z0-9][a-z0-9_-]{0,63})$/i;

function fallbackNormalizePath(rawPath) {
  if (rawPath == null) return '';
  let value = String(rawPath).trim().replace(/\\/g, '/');
  value = value.replace(/\/+/g, '/');
  value = value.replace(/^\/+/, '').replace(/\/+$/, '');
  if (value === '.' || value === '') return '';
  return value;
}

function normalizeVaultPath(rawPath, customNormalizer = null) {
  if (rawPath == null) return '';
  const input = String(rawPath);
  if (!input.trim()) return '';
  const fn = typeof customNormalizer === 'function' ? customNormalizer : obsidianNormalizePath;
  if (typeof fn === 'function') {
    const normalized = String(fn(input) || '');
    return fallbackNormalizePath(normalized);
  }
  return fallbackNormalizePath(input);
}

function isValidUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

function isUuidV4(value) {
  return typeof value === 'string' && UUID_V4_RE.test(value);
}

function normalizeUuid(value) {
  if (!isValidUuid(value)) return null;
  return value.trim().toLowerCase();
}

function generateUuidV4(rng = null) {
  if (typeof rng !== 'function' && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID().toLowerCase();
  }
  const bytes = new Uint8Array(16);
  if (typeof rng === 'function') {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.max(0, Math.min(0.999999999, Number(rng()))) * 256) & 0xff;
    }
  } else if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256) & 0xff;
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function generateSubCardId(seed = null, length = 8) {
  const safeLen = Math.max(8, Math.min(32, Math.floor(Number(length) || 8)));
  if (seed != null && String(seed).length > 0) {
    return sha256Hex(`mf-cid:${String(seed)}`).slice(0, safeLen).toLowerCase();
  }
  return generateUuidV4().replace(/-/g, '').slice(0, safeLen).toLowerCase();
}

function formatCardUid(noteMfId, subCardId) {
  const id = normalizeUuid(noteMfId);
  if (!id) {
    throw new TypeError(`formatCardUid requires a valid note mf_id UUID (received: ${String(noteMfId)})`);
  }
  const sub = String(subCardId == null ? '' : subCardId).trim();
  if (!SUB_CARD_ID_RE.test(sub)) {
    throw new TypeError(`formatCardUid requires a valid subCardId (received: ${String(subCardId)})`);
  }
  return `${id}::${sub}`;
}

function parseCardUid(cardId) {
  if (typeof cardId !== 'string' || !cardId) return null;
  const stableMatch = STABLE_CARD_UID_RE.exec(cardId);
  if (stableMatch) {
    return {
      kind: 'stable',
      noteMfId: stableMatch[1].toLowerCase(),
      subCardId: stableMatch[2],
      cardUid: `${stableMatch[1].toLowerCase()}::${stableMatch[2]}`,
    };
  }
  const hashIdx = cardId.lastIndexOf('#');
  if (hashIdx > 0 && hashIdx < cardId.length - 1) {
    const filePath = cardId.slice(0, hashIdx);
    const key = cardId.slice(hashIdx + 1);
    return {
      kind: 'legacy',
      filePath,
      normalizedPath: normalizeVaultPath(filePath),
      key,
    };
  }
  return null;
}

function isStableCardUid(cardId) {
  return typeof cardId === 'string' && STABLE_CARD_UID_RE.test(cardId);
}

class EntityIdentityIndex {
  constructor({ normalizePath = null } = {}) {
    this._normalizePathFn = typeof normalizePath === 'function' ? normalizePath : null;
    this.idToPath = new Map();
    this.pathToId = new Map();
    this.metaById = new Map();
    this.duplicates = new Map();
  }

  normalizePath(filePath) {
    return normalizeVaultPath(filePath, this._normalizePathFn);
  }

  get size() {
    return this.idToPath.size;
  }

  clear() {
    this.idToPath.clear();
    this.pathToId.clear();
    this.metaById.clear();
    this.duplicates.clear();
  }

  register({ id, path, type = null, parentId = null, rootId = null, now = new Date().toISOString() } = {}) {
    const normId = normalizeUuid(id);
    if (!normId) {
      return { ok: false, code: 'E_ID_FORMAT', id: id ?? null, path: path ?? null };
    }
    const normPath = this.normalizePath(path);
    if (!normPath) {
      return { ok: false, code: 'E_PATH_INVALID', id: normId, path: path ?? null };
    }

    const existingPathForId = this.idToPath.get(normId);
    if (existingPathForId && existingPathForId !== normPath) {
      let set = this.duplicates.get(normId);
      if (!set) {
        set = new Set([existingPathForId]);
        this.duplicates.set(normId, set);
      }
      set.add(normPath);
      return {
        ok: false,
        code: 'E_DUPLICATE_ID',
        id: normId,
        existingPath: existingPathForId,
        path: normPath,
      };
    }

    const existingIdForPath = this.pathToId.get(normPath);
    if (existingIdForPath && existingIdForPath !== normId) {
      if (this.idToPath.get(existingIdForPath) === normPath) {
        this.idToPath.delete(existingIdForPath);
      }
    }

    this.idToPath.set(normId, normPath);
    this.pathToId.set(normPath, normId);

    const prev = this.metaById.get(normId);
    const normParent = normalizeUuid(parentId);
    const normRoot = normalizeUuid(rootId);
    this.metaById.set(normId, {
      id: normId,
      path: normPath,
      lastKnownPath: normPath,
      type: type || (prev ? prev.type : null),
      parentId: normParent || (parentId === null ? null : (prev ? prev.parentId : null)),
      rootId: normRoot || (rootId === null ? null : (prev ? prev.rootId : null)),
      orphanedAt: null,
      updatedAt: now,
    });

    return { ok: true, id: normId, path: normPath };
  }

  upsertFromFrontmatter(filePath, frontmatter, { now = new Date().toISOString() } = {}) {
    const normPath = this.normalizePath(filePath);
    if (!normPath) return { ok: false, skipped: true, reason: 'empty-path' };
    const fm = frontmatter && typeof frontmatter === 'object' ? frontmatter : null;
    const rawId = fm && typeof fm.mf_id === 'string' ? fm.mf_id : null;
    const normId = normalizeUuid(rawId);
    if (!normId) {
      const oldId = this.pathToId.get(normPath);
      if (oldId) {
        this.pathToId.delete(normPath);
        if (this.idToPath.get(oldId) === normPath) {
          this.idToPath.delete(oldId);
        }
      }
      return { ok: false, skipped: true, reason: 'missing-or-invalid-mf-id' };
    }
    return this.register({
      id: normId,
      path: normPath,
      type: typeof fm.type === 'string' ? fm.type : null,
      parentId: fm.mf_parent_id ?? null,
      rootId: fm.mf_root_id ?? null,
      now,
    });
  }

  rebuild(entries = [], { now = new Date().toISOString() } = {}) {
    this.clear();
    const conflicts = [];
    for (const item of Array.isArray(entries) ? entries : []) {
      if (!item || typeof item !== 'object') continue;
      let res;
      if (item.frontmatter) {
        res = this.upsertFromFrontmatter(item.path, item.frontmatter, { now });
      } else {
        res = this.register({ ...item, now });
      }
      if (res && res.code === 'E_DUPLICATE_ID') conflicts.push(res);
    }
    return { indexed: this.idToPath.size, conflicts };
  }

  getPath(id) {
    const normId = normalizeUuid(id);
    if (!normId) return null;
    return this.idToPath.get(normId) || null;
  }

  getId(filePath) {
    const normPath = this.normalizePath(filePath);
    if (!normPath) return null;
    return this.pathToId.get(normPath) || null;
  }

  getEntry(id) {
    const normId = normalizeUuid(id);
    if (!normId) return null;
    const entry = this.metaById.get(normId);
    return entry ? { ...entry } : null;
  }

  hasId(id) {
    const normId = normalizeUuid(id);
    return Boolean(normId && this.idToPath.has(normId));
  }

  hasPath(filePath) {
    const normPath = this.normalizePath(filePath);
    return Boolean(normPath && this.pathToId.has(normPath));
  }

  handleRename(oldPath, newPath, { fsrsStore = null, now = new Date().toISOString() } = {}) {
    const normOld = this.normalizePath(oldPath);
    const normNew = this.normalizePath(newPath);
    if (!normOld || !normNew) {
      return { renamed: false, id: null, oldPath: normOld, newPath: normNew, remappedLegacyKeys: 0, resetProgress: false };
    }

    const id = this.pathToId.get(normOld) || null;
    if (id) {
      this.pathToId.delete(normOld);
      this.pathToId.set(normNew, id);
      this.idToPath.set(id, normNew);
      const dupSet = this.duplicates.get(id);
      if (dupSet) {
        dupSet.delete(normOld);
        dupSet.add(normNew);
        if (dupSet.size <= 1) this.duplicates.delete(id);
      }
      const prev = this.metaById.get(id) || { id, type: null, parentId: null, rootId: null };
      this.metaById.set(id, {
        ...prev,
        path: normNew,
        lastKnownPath: normNew,
        orphanedAt: null,
        updatedAt: now,
      });
    }

    // Preserve review progress on rename:
    // - Stable `${id}::${subCardId}` keys need ZERO changes (never reset!).
    // - Legacy `${oldPath}#${key}` keys are remapped in place to `${newPath}#${key}`
    //   (keeping identical review state) so unmigrated notes also survive renames.
    let remappedLegacyKeys = 0;
    if (fsrsStore && typeof fsrsStore === 'object' && normOld !== normNew) {
      const legacyMoves = [];
      for (const [cardId, state] of Object.entries(fsrsStore)) {
        const parsed = parseCardUid(cardId);
        if (!parsed) continue;
        if (parsed.kind === 'stable' && id && parsed.noteMfId === id) {
          // Clear any accidental orphanedAt marker if note was restored/moved.
          if (state && typeof state === 'object' && state.orphanedAt) {
            delete state.orphanedAt;
          }
          continue;
        }
        if (parsed.kind === 'legacy' && parsed.normalizedPath === normOld) {
          const targetKey = `${normNew}#${parsed.key}`;
          legacyMoves.push({ from: cardId, to: targetKey, state });
        }
      }
      for (const move of legacyMoves) {
        if (!Object.prototype.hasOwnProperty.call(fsrsStore, move.to)) {
          const nextState = move.state && typeof move.state === 'object' ? { ...move.state } : move.state;
          if (nextState && typeof nextState === 'object' && nextState.orphanedAt) {
            delete nextState.orphanedAt;
          }
          fsrsStore[move.to] = nextState;
          delete fsrsStore[move.from];
          remappedLegacyKeys += 1;
        }
      }
    }

    return {
      renamed: Boolean(id || remappedLegacyKeys > 0),
      id,
      oldPath: normOld,
      newPath: normNew,
      remappedLegacyKeys,
      resetProgress: false,
    };
  }

  handleDelete(filePath, { fsrsStore = null, now = new Date().toISOString() } = {}) {
    const normPath = this.normalizePath(filePath);
    if (!normPath) {
      return { deleted: false, id: null, path: normPath, orphanedAt: now, markedStoreKeys: [] };
    }

    const id = this.pathToId.get(normPath) || null;
    if (id) {
      this.pathToId.delete(normPath);
      if (this.idToPath.get(id) === normPath) {
        this.idToPath.delete(id);
      }
      const dupSet = this.duplicates.get(id);
      if (dupSet) {
        dupSet.delete(normPath);
        if (dupSet.size <= 1) this.duplicates.delete(id);
      }
      const prev = this.metaById.get(id) || { id, type: null, parentId: null, rootId: null };
      this.metaById.set(id, {
        ...prev,
        path: null,
        lastKnownPath: normPath,
        orphanedAt: now,
        updatedAt: now,
      });
    }

    const markedStoreKeys = [];
    if (fsrsStore && typeof fsrsStore === 'object') {
      for (const [cardId, state] of Object.entries(fsrsStore)) {
        if (!state || typeof state !== 'object') continue;
        const parsed = parseCardUid(cardId);
        if (!parsed) continue;
        const matchesStable = parsed.kind === 'stable' && id && parsed.noteMfId === id;
        const matchesLegacy = parsed.kind === 'legacy' && parsed.normalizedPath === normPath;
        if (matchesStable || matchesLegacy) {
          state.orphanedAt = now;
          markedStoreKeys.push(cardId);
        }
      }
    }

    return {
      deleted: Boolean(id || markedStoreKeys.length > 0),
      id,
      path: normPath,
      orphanedAt: now,
      markedStoreKeys,
    };
  }

  getOrphans() {
    const result = [];
    for (const entry of this.metaById.values()) {
      if (entry.orphanedAt != null) {
        result.push({
          id: entry.id,
          lastKnownPath: entry.lastKnownPath,
          type: entry.type,
          orphanedAt: entry.orphanedAt,
        });
      }
    }
    return result;
  }

  findOrphanedStoreKeys(fsrsStore, { activePaths = null, activeIds = null, minAgeMs = 0, nowMs = Date.now() } = {}) {
    const store = fsrsStore && typeof fsrsStore === 'object' ? fsrsStore : {};
    const normActivePaths = activePaths
      ? new Set(Array.from(activePaths, p => this.normalizePath(p)).filter(Boolean))
      : null;
    const normActiveIds = activeIds
      ? new Set(Array.from(activeIds, id => normalizeUuid(id)).filter(Boolean))
      : null;

    const orphanedKeys = [];
    const activeKeys = [];
    const entries = [];

    for (const [cardId, state] of Object.entries(store)) {
      const parsed = parseCardUid(cardId);
      let isOrphan = false;
      let orphanedAt = state && typeof state === 'object' && typeof state.orphanedAt === 'string'
        ? state.orphanedAt
        : null;

      if (parsed && parsed.kind === 'stable') {
        const meta = this.metaById.get(parsed.noteMfId);
        if (meta && meta.orphanedAt) {
          isOrphan = true;
          orphanedAt = orphanedAt || meta.orphanedAt;
        } else if (normActiveIds && !normActiveIds.has(parsed.noteMfId) && !this.idToPath.has(parsed.noteMfId)) {
          isOrphan = true;
        } else if (orphanedAt && !this.idToPath.has(parsed.noteMfId)) {
          isOrphan = true;
        }
      } else if (parsed && parsed.kind === 'legacy') {
        if (normActivePaths && !normActivePaths.has(parsed.normalizedPath)) {
          isOrphan = true;
        } else if (orphanedAt) {
          isOrphan = true;
        }
      } else if (orphanedAt) {
        isOrphan = true;
      }

      if (isOrphan && minAgeMs > 0) {
        const ts = orphanedAt ? Date.parse(orphanedAt) : NaN;
        if (!Number.isFinite(ts) || (nowMs - ts) < minAgeMs) {
          isOrphan = false;
        }
      }

      if (isOrphan) {
        orphanedKeys.push(cardId);
        entries.push({
          cardId,
          kind: parsed ? parsed.kind : 'unknown',
          noteMfId: parsed && parsed.kind === 'stable' ? parsed.noteMfId : null,
          filePath: parsed && parsed.kind === 'legacy' ? parsed.normalizedPath : null,
          orphanedAt,
        });
      } else {
        activeKeys.push(cardId);
      }
    }

    return { orphanedKeys, activeKeys, entries };
  }

  cleanupOrphanedStoreEntries(fsrsStore, {
    activePaths = null,
    activeIds = null,
    dryRun = false,
    minAgeMs = 0,
    nowMs = Date.now(),
    mutate = false,
  } = {}) {
    const store = fsrsStore && typeof fsrsStore === 'object' ? fsrsStore : {};
    const scan = this.findOrphanedStoreKeys(store, { activePaths, activeIds, minAgeMs, nowMs });
    const removedEntries = {};
    const nextStore = mutate ? store : { ...store };

    for (const key of scan.orphanedKeys) {
      removedEntries[key] = store[key] && typeof store[key] === 'object'
        ? JSON.parse(JSON.stringify(store[key]))
        : store[key];
      if (!dryRun) {
        delete nextStore[key];
      }
    }

    if (!dryRun) {
      for (const entry of scan.entries) {
        if (entry.noteMfId && this.metaById.has(entry.noteMfId) && !this.idToPath.has(entry.noteMfId)) {
          this.metaById.delete(entry.noteMfId);
        }
      }
      // Also purge orphaned metadata records that have no remaining store entries and satisfy minAgeMs.
      for (const [id, meta] of Array.from(this.metaById.entries())) {
        if (meta.orphanedAt == null || this.idToPath.has(id)) continue;
        if (minAgeMs > 0) {
          const ts = Date.parse(meta.orphanedAt);
          if (!Number.isFinite(ts) || (nowMs - ts) < minAgeMs) continue;
        }
        const stillReferenced = Object.keys(nextStore).some(k => {
          const p = parseCardUid(k);
          return p && p.kind === 'stable' && p.noteMfId === id;
        });
        if (!stillReferenced) {
          this.metaById.delete(id);
        }
      }
    }

    return {
      dryRun: Boolean(dryRun),
      removedCount: scan.orphanedKeys.length,
      remainingCount: Object.keys(nextStore).length,
      removedKeys: scan.orphanedKeys,
      removedEntries,
      entries: scan.entries,
      store: nextStore,
    };
  }

  serialize() {
    return {
      entries: Array.from(this.metaById.values()).map(item => ({ ...item })),
      duplicates: Array.from(this.duplicates.entries()).map(([id, set]) => [id, Array.from(set)]),
    };
  }
}

function createIdentityIndexBridge({ app, plugin, index = new EntityIdentityIndex() } = {}) {
  function syncFromRows(rowsInput = null) {
    const rows = Array.isArray(rowsInput)
      ? rowsInput
      : (plugin && typeof plugin.getIRRows === 'function' ? plugin.getIRRows() : []);
    const entries = [];
    for (const row of rows) {
      if (!row || !row.tfile || typeof row.tfile.path !== 'string') continue;
      entries.push({ path: row.tfile.path, frontmatter: row.fm || {} });
    }
    return index.rebuild(entries);
  }

  function onMetadataChanged(file) {
    if (!file || typeof file.path !== 'string') return null;
    const fm = app?.metadataCache?.getFileCache?.(file)?.frontmatter || null;
    return index.upsertFromFrontmatter(file.path, fm);
  }

  function onRename(file, oldPath) {
    if (!file || typeof file.path !== 'string' || typeof oldPath !== 'string') return null;
    const store = plugin?.settings?.fsrs_store || null;
    const res = index.handleRename(oldPath, file.path, { fsrsStore: store });
    if (res.remappedLegacyKeys > 0 && typeof plugin?.saveSettings === 'function') {
      Promise.resolve(plugin.saveSettings()).catch(() => {});
    }
    return res;
  }

  function onDelete(file) {
    if (!file || typeof file.path !== 'string') return null;
    const store = plugin?.settings?.fsrs_store || null;
    const res = index.handleDelete(file.path, { fsrsStore: store });
    if (res.markedStoreKeys.length > 0 && typeof plugin?.saveSettings === 'function') {
      Promise.resolve(plugin.saveSettings()).catch(() => {});
    }
    return res;
  }

  async function cleanupOrphanedCardStates({ dryRun = false, minAgeMs = 0 } = {}) {
    const rows = plugin && typeof plugin.getIRRows === 'function' ? plugin.getIRRows() : [];
    const activePaths = [];
    const activeIds = [];
    for (const row of rows) {
      if (!row || !row.tfile || typeof row.tfile.path !== 'string') continue;
      activePaths.push(row.tfile.path);
      if (row.fm && isValidUuid(row.fm.mf_id)) activeIds.push(row.fm.mf_id.toLowerCase());
    }
    const currentStore = plugin?.settings?.fsrs_store || {};
    const result = index.cleanupOrphanedStoreEntries(currentStore, {
      activePaths,
      activeIds,
      dryRun,
      minAgeMs,
    });
    if (!dryRun && result.removedCount > 0 && plugin && plugin.settings) {
      plugin.settings.fsrs_store = result.store;
      if (typeof plugin.saveSettings === 'function') {
        await plugin.saveSettings();
      }
    }
    return result;
  }

  return {
    index,
    syncFromRows,
    onMetadataChanged,
    onRename,
    onDelete,
    cleanupOrphanedCardStates,
  };
}

module.exports = {
  UUID_RE,
  UUID_V4_RE,
  SUB_CARD_ID_RE,
  HEX_ANCHOR_RE,
  STABLE_CARD_UID_RE,
  normalizeVaultPath,
  isValidUuid,
  isUuidV4,
  normalizeUuid,
  generateUuidV4,
  generateSubCardId,
  formatCardUid,
  parseCardUid,
  isStableCardUid,
  EntityIdentityIndex,
  createIdentityIndexBridge,
};

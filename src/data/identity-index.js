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

  _removePathFromDuplicates(normPath, exceptId = null) {
    if (!normPath) return;
    for (const [dupId, set] of Array.from(this.duplicates.entries())) {
      if (exceptId && dupId === exceptId) continue;
      if (!set.has(normPath)) continue;
      set.delete(normPath);
      if (set.size <= 1) {
        const survivor = set.size === 1 ? Array.from(set)[0] : null;
        this.duplicates.delete(dupId);
        if (survivor) {
          this.idToPath.set(dupId, survivor);
          this.pathToId.set(survivor, dupId);
          const prevMeta = this.metaById.get(dupId);
          if (prevMeta) {
            this.metaById.set(dupId, {
              ...prevMeta,
              path: survivor,
              lastKnownPath: survivor,
              orphanedAt: null,
            });
          }
        }
      } else if (this.idToPath.get(dupId) === normPath) {
        const nextPrimary = Array.from(set)[0];
        this.idToPath.set(dupId, nextPrimary);
        this.pathToId.set(nextPrimary, dupId);
      }
    }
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

    this._removePathFromDuplicates(normPath, normId);

    const existingPathForId = this.idToPath.get(normId);
    if (existingPathForId && existingPathForId !== normPath) {
      const existingIdForPath = this.pathToId.get(normPath);
      if (existingIdForPath && existingIdForPath !== normId) {
        this.pathToId.delete(normPath);
        if (this.idToPath.get(existingIdForPath) === normPath) {
          this.idToPath.delete(existingIdForPath);
        }
      }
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
        paths: Array.from(set).sort(),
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
      this._removePathFromDuplicates(normPath);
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

  isDuplicateId(id) {
    const normId = normalizeUuid(id);
    if (!normId) return false;
    const set = this.duplicates.get(normId);
    return Boolean(set && set.size > 1);
  }

  getDuplicatePaths(id) {
    const normId = normalizeUuid(id);
    if (!normId) return [];
    const set = this.duplicates.get(normId);
    return set && set.size > 1 ? Array.from(set).sort() : [];
  }

  getDuplicateForPath(filePath) {
    const normPath = this.normalizePath(filePath);
    if (!normPath) return null;
    for (const [dupId, set] of this.duplicates.entries()) {
      if (set.size > 1 && set.has(normPath)) {
        return { id: dupId, paths: Array.from(set).sort() };
      }
    }
    return null;
  }

  listDuplicates() {
    const result = [];
    for (const [dupId, set] of this.duplicates.entries()) {
      if (set.size > 1) {
        result.push({ id: dupId, paths: Array.from(set).sort() });
      }
    }
    result.sort((a, b) => a.id.localeCompare(b.id));
    return result;
  }

  handleRename(oldPath, newPath, { fsrsStore = null, now = new Date().toISOString() } = {}) {
    const normOld = this.normalizePath(oldPath);
    const normNew = this.normalizePath(newPath);
    if (!normOld || !normNew) {
      return { renamed: false, id: null, oldPath: normOld, newPath: normNew, remappedLegacyKeys: 0, resetProgress: false };
    }

    const id = this.pathToId.get(normOld) || null;
    let renamedSecondaryDup = false;
    if (normOld !== normNew) {
      for (const [dupId, dupSet] of this.duplicates.entries()) {
        if (dupSet.has(normOld)) {
          dupSet.delete(normOld);
          dupSet.add(normNew);
          if (dupId !== id) renamedSecondaryDup = true;
        }
      }
    }
    if (id) {
      this.pathToId.delete(normOld);
      this.pathToId.set(normNew, id);
      this.idToPath.set(id, normNew);
      const dupSet = this.duplicates.get(id);
      if (dupSet && dupSet.size <= 1) {
        this.duplicates.delete(id);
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
      renamed: Boolean(id || renamedSecondaryDup || remappedLegacyKeys > 0),
      id,
      oldPath: normOld,
      newPath: normNew,
      remappedLegacyKeys,
      resetProgress: false,
    };
  }

  handleDelete(filePath, { fsrsStore = null, now = new Date().toISOString(), promoteDuplicateSurvivor = false } = {}) {
    const normPath = this.normalizePath(filePath);
    if (!normPath) {
      return { deleted: false, id: null, path: normPath, orphanedAt: now, markedStoreKeys: [] };
    }

    const dupInfo = this.getDuplicateForPath(normPath);
    if (dupInfo) {
      const dupId = dupInfo.id;
      const isPrimary = this.idToPath.get(dupId) === normPath;
      if (!isPrimary || promoteDuplicateSurvivor === true) {
        if (this.pathToId.get(normPath) === dupId) {
          this.pathToId.delete(normPath);
        }
        this._removePathFromDuplicates(normPath);
        const markedStoreKeys = [];
        if (fsrsStore && typeof fsrsStore === 'object') {
          for (const [cardId, state] of Object.entries(fsrsStore)) {
            if (!state || typeof state !== 'object') continue;
            const parsed = parseCardUid(cardId);
            if (parsed && parsed.kind === 'legacy' && parsed.normalizedPath === normPath) {
              state.orphanedAt = now;
              markedStoreKeys.push(cardId);
            }
          }
        }
        return {
          deleted: true,
          id: dupId,
          path: normPath,
          orphanedAt: now,
          markedStoreKeys,
          resolvedDuplicate: !this.duplicates.has(dupId),
        };
      }
      // Primary path deleted without promoteDuplicateSurvivor: remove from dupSet
      // and fall through so the primary-delete orphan contract stays preserved.
      const dupSet = this.duplicates.get(dupId);
      if (dupSet) {
        dupSet.delete(normPath);
        if (dupSet.size <= 1) this.duplicates.delete(dupId);
      }
    }

    const id = this.pathToId.get(normPath) || null;
    if (id) {
      this.pathToId.delete(normPath);
      if (this.idToPath.get(id) === normPath) {
        this.idToPath.delete(id);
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

  findOrphanedStoreKeys(fsrsStore, {
    activePaths = null,
    activeIds = null,
    activeCardUids = null,
    protectedIds = null,
    protectedPaths = null,
    minAgeMs = 0,
    nowMs = Date.now(),
  } = {}) {
    const store = fsrsStore && typeof fsrsStore === 'object' ? fsrsStore : {};
    const normActivePaths = activePaths
      ? new Set(Array.from(activePaths, p => this.normalizePath(p)).filter(Boolean))
      : null;
    const normActiveIds = activeIds
      ? new Set(Array.from(activeIds, id => normalizeUuid(id)).filter(Boolean))
      : null;
    const normActiveCardUids = activeCardUids != null
      ? new Set(Array.from(activeCardUids, key => normalizeStoreCardKey(key, this._normalizePathFn)).filter(Boolean))
      : null;
    const normProtectedIds = protectedIds
      ? new Set(Array.from(protectedIds, id => normalizeUuid(id)).filter(Boolean))
      : new Set();
    const normProtectedPaths = protectedPaths
      ? new Set(Array.from(protectedPaths, p => this.normalizePath(p)).filter(Boolean))
      : new Set();

    const orphanedKeys = [];
    const activeKeys = [];
    const entries = [];

    for (const [cardId, state] of Object.entries(store)) {
      const parsed = parseCardUid(cardId);
      let isOrphan = false;
      let reason = null;
      let orphanedAt = state && typeof state === 'object' && typeof state.orphanedAt === 'string'
        ? state.orphanedAt
        : null;

      if (parsed && parsed.kind === 'stable') {
        if (normProtectedIds.has(parsed.noteMfId) || this.isDuplicateId(parsed.noteMfId)) {
          activeKeys.push(cardId);
          continue;
        }
        const meta = this.metaById.get(parsed.noteMfId);
        const noteLive = (normActiveIds ? normActiveIds.has(parsed.noteMfId) : false)
          || this.idToPath.has(parsed.noteMfId);
        if (meta && meta.orphanedAt && !noteLive) {
          isOrphan = true;
          reason = 'missing-note';
          orphanedAt = orphanedAt || meta.orphanedAt;
        } else if (normActiveIds && !noteLive) {
          isOrphan = true;
          reason = 'missing-note';
        } else if (orphanedAt && !noteLive) {
          isOrphan = true;
          reason = 'orphaned-marker';
        } else if (normActiveCardUids && !normActiveCardUids.has(`${parsed.noteMfId}::${parsed.subCardId}`)) {
          isOrphan = true;
          reason = 'deleted-subcard';
        }
      } else if (parsed && parsed.kind === 'legacy') {
        const normLegacyPath = this.normalizePath(parsed.filePath);
        if (normProtectedPaths.has(normLegacyPath)) {
          activeKeys.push(cardId);
          continue;
        }
        const pathLive = normActivePaths ? normActivePaths.has(normLegacyPath) : false;
        if (normActivePaths && !pathLive) {
          isOrphan = true;
          reason = 'missing-note';
        } else if (orphanedAt && (!normActivePaths || !pathLive)) {
          isOrphan = true;
          reason = 'orphaned-marker';
        } else if (normActiveCardUids && !normActiveCardUids.has(`${normLegacyPath}#${parsed.key}`)) {
          isOrphan = true;
          reason = 'deleted-subcard';
        }
      } else if (orphanedAt) {
        isOrphan = true;
        reason = 'orphaned-marker';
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
          subCardId: parsed ? (parsed.kind === 'stable' ? parsed.subCardId : parsed.key) : null,
          filePath: parsed && parsed.kind === 'legacy'
            ? this.normalizePath(parsed.filePath)
            : (parsed && parsed.kind === 'stable'
              ? (this.getPath(parsed.noteMfId) || this.metaById.get(parsed.noteMfId)?.lastKnownPath || null)
              : null),
          reason: reason || 'orphaned-marker',
          orphanedAt,
          stateSummary: state && typeof state === 'object'
            ? {
              state: state.state || 'new',
              reps: Number(state.reps) || 0,
              lapses: Number(state.lapses) || 0,
              due: state.due || null,
            }
            : null,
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
    activeCardUids = null,
    protectedIds = null,
    protectedPaths = null,
    dryRun = false,
    minAgeMs = 0,
    nowMs = Date.now(),
    mutate = false,
  } = {}) {
    const store = fsrsStore && typeof fsrsStore === 'object' ? fsrsStore : {};
    const scan = this.findOrphanedStoreKeys(store, {
      activePaths,
      activeIds,
      activeCardUids,
      protectedIds,
      protectedPaths,
      minAgeMs,
      nowMs,
    });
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

function normalizeStoreCardKey(cardId, customNormalizer = null) {
  const parsed = parseCardUid(cardId);
  if (!parsed) return String(cardId || '');
  if (parsed.kind === 'stable') return `${parsed.noteMfId}::${parsed.subCardId}`;
  return `${normalizeVaultPath(parsed.filePath, customNormalizer)}#${parsed.key}`;
}

async function backupPluginDataJson(plugin, { reason = 'orphan-cleanup', now = new Date() } = {}) {
  const configDir = plugin?.app?.vault?.configDir || '.obsidian';
  const pluginId = plugin?.manifest?.id || 'memoflow';
  const dataPath = `${configDir}/plugins/${pluginId}/data.json`;
  const backupDir = `${configDir}/plugins/${pluginId}/data-backups`;
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const backupPath = `${backupDir}/data-backup-${stamp}.json`;
  const adapter = plugin?.app?.vault?.adapter;
  if (!adapter || typeof adapter.write !== 'function') {
    return { ok: false, code: 'E_ADAPTER_UNAVAILABLE', backupPath: null };
  }

  let rawContent = null;
  if (typeof adapter.read === 'function') {
    try {
      const existing = await adapter.read(dataPath);
      if (typeof existing === 'string' && existing.trim().length > 0) {
        rawContent = existing;
      }
    } catch {
      // Fall back to loadData / plugin.settings when data.json is not readable via adapter.
    }
  }
  if (rawContent == null) {
    try {
      const loaded = typeof plugin?.loadData === 'function' ? await plugin.loadData() : null;
      rawContent = JSON.stringify(loaded ?? plugin?.settings ?? {}, null, 2);
    } catch (error) {
      return { ok: false, code: 'E_BACKUP_READ_FAILED', error: error?.message || String(error), backupPath: null };
    }
  }

  try {
    if (typeof adapter.mkdir === 'function') {
      try { await adapter.mkdir(backupDir); } catch { /* directory may already exist */ }
    }
    await adapter.write(backupPath, rawContent);
    return { ok: true, backupPath, reason, bytes: rawContent.length };
  } catch (error) {
    return { ok: false, code: 'E_BACKUP_WRITE_FAILED', error: error?.message || String(error), backupPath: null };
  }
}

function createIdentityIndexBridge({
  app,
  plugin,
  index = new EntityIdentityIndex(),
  parseCardNoteWithDiagnostics = null,
} = {}) {
  const getApp = () => app || plugin?.app || null;

  function resolveCardParser() {
    if (typeof parseCardNoteWithDiagnostics === 'function') return parseCardNoteWithDiagnostics;
    try {
      const parserMod = require('../fsrs/card-parser.js');
      return typeof parserMod?.parseCardNoteWithDiagnostics === 'function'
        ? parserMod.parseCardNoteWithDiagnostics
        : null;
    } catch {
      return null;
    }
  }

  function listVaultMarkdownEntries() {
    const activeApp = getApp();
    if (typeof activeApp?.vault?.getMarkdownFiles === 'function') {
      const files = activeApp.vault.getMarkdownFiles();
      const entries = [];
      for (const file of files) {
        if (!file || typeof file.path !== 'string') continue;
        const fm = activeApp.metadataCache?.getFileCache?.(file)?.frontmatter || {};
        entries.push({ file, path: file.path, frontmatter: fm });
      }
      return { source: 'vault', entries };
    }
    const rows = plugin && typeof plugin.getIRRows === 'function' ? plugin.getIRRows() : [];
    const entries = [];
    for (const row of rows) {
      if (!row || !row.tfile || typeof row.tfile.path !== 'string') continue;
      entries.push({ file: row.tfile, path: row.tfile.path, frontmatter: row.fm || {} });
    }
    return { source: 'rows-fallback', entries };
  }

  function syncFromVault() {
    const { source, entries } = listVaultMarkdownEntries();
    const res = index.rebuild(entries.map(item => ({ path: item.path, frontmatter: item.frontmatter })));
    return { ...res, source, totalMarkdownFiles: entries.length };
  }

  function syncFromRows(rowsInput = null) {
    if (Array.isArray(rowsInput)) {
      const entries = [];
      for (const row of rowsInput) {
        if (!row || !row.tfile || typeof row.tfile.path !== 'string') continue;
        entries.push({ path: row.tfile.path, frontmatter: row.fm || {} });
      }
      return index.rebuild(entries);
    }
    return syncFromVault();
  }

  function onMetadataChanged(file) {
    if (!file || typeof file.path !== 'string') return null;
    const fm = getApp()?.metadataCache?.getFileCache?.(file)?.frontmatter || null;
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
    const dupInfo = index.getDuplicateForPath(file.path);
    const normDeleted = index.normalizePath(file.path);
    const activeApp = getApp();
    const hasLiveSurvivor = Boolean(
      dupInfo
      && typeof activeApp?.vault?.getAbstractFileByPath === 'function'
      && dupInfo.paths.some(p => p !== normDeleted && Boolean(activeApp.vault.getAbstractFileByPath(p)))
    );
    const res = index.handleDelete(file.path, {
      fsrsStore: store,
      promoteDuplicateSurvivor: hasLiveSurvivor,
    });
    if (res.markedStoreKeys.length > 0 && typeof plugin?.saveSettings === 'function') {
      Promise.resolve(plugin.saveSettings()).catch(() => {});
    }
    return res;
  }

  function separatorOptions(frontmatter = null) {
    const sep = plugin?.settings?.spaced_repetition || {};
    const opts = {
      singleLineCardSeparator: sep.singleLineCardSeparator || '::',
      singleLineReversedCardSeparator: sep.singleLineReversedCardSeparator || ':::',
      multilineCardSeparator: sep.multilineCardSeparator || '?',
      multilineReversedCardSeparator: sep.multilineReversedCardSeparator || '??',
    };
    if (frontmatter) opts.frontmatter = frontmatter;
    return opts;
  }

  async function scanVaultStateForOrphans({ minAgeMs = 0, nowMs = Date.now() } = {}) {
    const { source: scanSource, entries } = listVaultMarkdownEntries();
    index.rebuild(entries.map(item => ({ path: item.path, frontmatter: item.frontmatter })));

    const activePaths = new Set();
    const activeIds = new Set();
    for (const entry of entries) {
      const normPath = index.normalizePath(entry.path);
      if (normPath) activePaths.add(normPath);
      const entryId = normalizeUuid(entry.frontmatter?.mf_id);
      if (entryId) activeIds.add(entryId);
    }

    const currentStore = plugin?.settings?.fsrs_store && typeof plugin.settings.fsrs_store === 'object'
      ? plugin.settings.fsrs_store
      : {};
    const storeKeys = Object.keys(currentStore);

    const referencedNoteIds = new Set();
    const referencedLegacyPaths = new Set();
    for (const key of storeKeys) {
      const parsed = parseCardUid(key);
      if (!parsed) continue;
      if (parsed.kind === 'stable') referencedNoteIds.add(parsed.noteMfId);
      else if (parsed.kind === 'legacy') referencedLegacyPaths.add(index.normalizePath(parsed.filePath));
    }

    const duplicates = index.listDuplicates();
    const protectedIds = new Set(duplicates.map(item => item.id));
    const protectedPaths = new Set();
    const skippedNotes = [];

    const activeApp = getApp();
    const readContent = typeof activeApp?.vault?.cachedRead === 'function'
      ? file => activeApp.vault.cachedRead(file)
      : (typeof activeApp?.vault?.read === 'function' ? file => activeApp.vault.read(file) : null);
    const parseNote = resolveCardParser();

    let activeCardUids = null;
    if (readContent && parseNote) {
      activeCardUids = new Set();
      for (const entry of entries) {
        const normPath = index.normalizePath(entry.path);
        const entryMfId = normalizeUuid(entry.frontmatter?.mf_id);
        const isReferenced = (entryMfId && referencedNoteIds.has(entryMfId))
          || (normPath && referencedLegacyPaths.has(normPath));
        if (!isReferenced) continue;
        if (entryMfId && protectedIds.has(entryMfId)) continue;

        let content;
        try {
          content = String((await readContent(entry.file)) ?? '');
        } catch (error) {
          if (entryMfId) protectedIds.add(entryMfId);
          if (normPath) protectedPaths.add(normPath);
          skippedNotes.push({
            path: normPath,
            noteMfId: entryMfId,
            code: 'E_READ_FAILED',
            message: error?.message || String(error),
          });
          continue;
        }

        let parsed;
        try {
          parsed = parseNote(content, separatorOptions(entry.frontmatter));
        } catch (error) {
          if (entryMfId) protectedIds.add(entryMfId);
          if (normPath) protectedPaths.add(normPath);
          skippedNotes.push({
            path: normPath,
            noteMfId: entryMfId,
            code: 'E_PARSE_ERROR',
            message: error?.message || String(error),
          });
          continue;
        }

        const hasErrorDiag = Array.isArray(parsed?.diagnostics) && parsed.diagnostics.some(d => d.severity === 'error');
        const cards = Array.isArray(parsed?.cards) ? parsed.cards : [];
        if (cards.length === 0 && hasErrorDiag) {
          if (entryMfId) protectedIds.add(entryMfId);
          if (normPath) protectedPaths.add(normPath);
          skippedNotes.push({
            path: normPath,
            noteMfId: entryMfId,
            code: 'E_PARSE_ERROR',
            message: parsed.diagnostics.find(d => d.severity === 'error')?.message || '卡片解析失败，已跳过清理以保护数据。',
          });
          continue;
        }

        for (const subCard of cards) {
          if (subCard?.key) activeCardUids.add(`${normPath}#${subCard.key}`);
          if (subCard?.subCardId) activeCardUids.add(`${normPath}#${subCard.subCardId}`);
          if (entryMfId) {
            if (subCard?.subCardId) activeCardUids.add(`${entryMfId}::${subCard.subCardId}`);
            if (subCard?.key) activeCardUids.add(`${entryMfId}::${subCard.key}`);
          }
        }
      }
    }

    const orphans = index.findOrphanedStoreKeys(currentStore, {
      activePaths,
      activeIds,
      activeCardUids,
      protectedIds,
      protectedPaths,
      minAgeMs,
      nowMs,
    });

    return {
      scanSource,
      totalMarkdownFiles: entries.length,
      indexedEntities: index.size,
      totalStoreKeys: storeKeys.length,
      duplicates,
      orphans,
      activePaths,
      activeIds,
      activeCardUids,
      protectedIds: Array.from(protectedIds),
      protectedPaths: Array.from(protectedPaths),
      skippedNotes,
    };
  }

  async function cleanupOrphanedCardStates({
    dryRun = false,
    minAgeMs = 0,
    nowMs = Date.now(),
    requireBackup = false,
    skipBackup = false,
  } = {}) {
    const scan = await scanVaultStateForOrphans({ minAgeMs, nowMs });
    const currentStore = plugin?.settings?.fsrs_store || {};
    const result = index.cleanupOrphanedStoreEntries(currentStore, {
      activePaths: scan.activePaths,
      activeIds: scan.activeIds,
      activeCardUids: scan.activeCardUids,
      protectedIds: scan.protectedIds,
      protectedPaths: scan.protectedPaths,
      dryRun,
      minAgeMs,
      nowMs,
    });

    if (!dryRun && result.removedCount > 0 && plugin && plugin.settings) {
      let backup = null;
      if (!skipBackup) {
        backup = await backupPluginDataJson(plugin, { reason: 'orphan-cleanup' });
        if (!backup.ok && (requireBackup || backup.code !== 'E_ADAPTER_UNAVAILABLE')) {
          return {
            ...result,
            ok: false,
            aborted: true,
            code: 'E_BACKUP_FAILED',
            error: backup.error || backup.code,
            removedCount: 0,
            store: currentStore,
            backupPath: null,
            scanSource: scan.scanSource,
            skippedNotes: scan.skippedNotes,
          };
        }
      }
      plugin.settings.fsrs_store = result.store;
      const activeScheduler = typeof plugin.getActiveCardScheduler === 'function'
        ? plugin.getActiveCardScheduler()
        : null;
      if (typeof activeScheduler?.invalidateCache === 'function') {
        activeScheduler.invalidateCache();
      }
      if (typeof plugin.saveSettings === 'function') {
        await plugin.saveSettings();
      }
      return {
        ...result,
        ok: true,
        backupPath: backup?.backupPath || null,
        scanSource: scan.scanSource,
        skippedNotes: scan.skippedNotes,
      };
    }

    return {
      ...result,
      ok: true,
      backupPath: null,
      scanSource: scan.scanSource,
      skippedNotes: scan.skippedNotes,
    };
  }

  return {
    index,
    syncFromVault,
    syncFromRows,
    onMetadataChanged,
    onRename,
    onDelete,
    diagnoseVaultState: scanVaultStateForOrphans,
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
  normalizeStoreCardKey,
  isValidUuid,
  isUuidV4,
  normalizeUuid,
  generateUuidV4,
  generateSubCardId,
  formatCardUid,
  parseCardUid,
  isStableCardUid,
  backupPluginDataJson,
  EntityIdentityIndex,
  createIdentityIndexBridge,
};

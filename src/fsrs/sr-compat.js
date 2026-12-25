'use strict';

const { addCalendarDays, isValidDateString } = require('../scheduling/dates.js');
const { STATES } = require('./fsrs-engine.js');
const { extractNoteMfId } = require('./card-parser.js');
const { resolveCardIdentifiers, readCardStateFromStore } = require('../data/card.js');
const { normalizeUuid, normalizeVaultPath } = require('../data/identity-index.js');

const SR_COMMENT_BLOCK_RE = /<!--\s*SR:([\s\S]*?)-->/gi;
const SR_ENTRY_RE = /!(\d{4}-\d{2}-\d{2}),(\d+),(\d+)/g;

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

function parseSrComments(content) {
  const source = String(content == null ? '' : content);
  const entries = [];
  SR_COMMENT_BLOCK_RE.lastIndex = 0;
  let blockMatch;
  while ((blockMatch = SR_COMMENT_BLOCK_RE.exec(source))) {
    const block = blockMatch[1];
    SR_ENTRY_RE.lastIndex = 0;
    let entryMatch;
    while ((entryMatch = SR_ENTRY_RE.exec(block))) {
      const due = entryMatch[1];
      const interval = Number(entryMatch[2]);
      const ease = Number(entryMatch[3]);
      if (!isValidDateString(due)) continue;
      if (!Number.isFinite(interval) || interval < 0) continue;
      if (!Number.isFinite(ease) || ease <= 0) continue;
      entries.push({ due, interval: Math.max(1, Math.round(interval)), ease: Math.round(ease) });
    }
  }
  return entries;
}

function srEntryToFsrsState(entry) {
  if (!entry || !isValidDateString(entry.due)) return null;
  const interval = Math.max(1, Math.round(Number(entry.interval) || 1));
  const ease = Math.max(100, Number(entry.ease) || 250);
  const difficulty = clamp(11 - (ease / 100) * 2.5, 1, 10);
  const stability = Math.max(0.5, interval);
  const reps = Math.max(1, Math.round(Math.log2(interval) + 1));
  return {
    state: STATES.REVIEW,
    due: entry.due,
    stability: round4(stability),
    difficulty: round4(difficulty),
    elapsedDays: 0,
    scheduledDays: interval,
    reps,
    lapses: 0,
    lastReview: addCalendarDays(entry.due, -interval),
  };
}

function resolveCompatStoreKey({ noteMfId = null, filePath = '', subCard = null, store = {}, preferStableUid = true } = {}) {
  const ids = resolveCardIdentifiers({ noteMfId, filePath, subCard });
  const existing = readCardStateFromStore(store, { noteMfId, filePath, subCard });
  const targetKey = (preferStableUid && ids.cardUid)
    ? ids.cardUid
    : (ids.legacyKey || ids.rawLegacyKey || ids.primaryId);
  return {
    targetKey,
    existingKey: existing.matchedKey,
    hasExisting: existing.found,
    isLegacyMatch: existing.isLegacyMatch,
    identifiers: ids,
  };
}

function seedFsrsStoreFromNote({
  filePath,
  noteMfId = null,
  content,
  subCards = [],
  store = {},
  preferStableUid = true,
} = {}) {
  const nextStore = { ...(store && typeof store === 'object' ? store : {}) };
  const resolvedNoteMfId = normalizeUuid(noteMfId) || extractNoteMfId(content);
  const entries = parseSrComments(content);
  let imported = 0;
  const importedKeys = [];

  for (let i = 0; i < subCards.length; i += 1) {
    const subCard = subCards[i];
    const entry = (Array.isArray(subCard.srEntries) && subCard.srEntries.length > 0)
      ? subCard.srEntries[0]
      : entries[i];
    if (!entry) continue;

    const resolved = resolveCompatStoreKey({
      noteMfId: resolvedNoteMfId,
      filePath,
      subCard,
      store: nextStore,
      preferStableUid,
    });
    if (resolved.hasExisting || !resolved.targetKey) continue;

    const state = srEntryToFsrsState(entry);
    if (!state) continue;
    nextStore[resolved.targetKey] = state;
    imported += 1;
    importedKeys.push(resolved.targetKey);
  }

  return { imported, importedKeys, entries, noteMfId: resolvedNoteMfId, store: nextStore };
}

function migrateLegacyStoreKeysForNote({
  filePath,
  noteMfId,
  subCards = [],
  store = {},
  removeLegacyKeys = true,
} = {}) {
  const normMfId = normalizeUuid(noteMfId);
  const normPath = normalizeVaultPath(filePath);
  const nextStore = { ...(store && typeof store === 'object' ? store : {}) };
  if (!normMfId || !normPath) {
    return { migrated: 0, skipped: 0, mappings: [], store: nextStore };
  }

  let migrated = 0;
  let skipped = 0;
  const mappings = [];

  for (const subCard of Array.isArray(subCards) ? subCards : []) {
    const ids = resolveCardIdentifiers({ noteMfId: normMfId, filePath: normPath, subCard });
    if (!ids.cardUid) continue;
    const legacyCandidates = [ids.legacyKey, ids.rawLegacyKey, `${filePath}#${ids.legacySubKey}`].filter(Boolean);
    const matchedLegacy = legacyCandidates.find(k => Object.prototype.hasOwnProperty.call(nextStore, k));
    if (!matchedLegacy) continue;

    if (Object.prototype.hasOwnProperty.call(nextStore, ids.cardUid)) {
      skipped += 1;
      continue;
    }
    const clonedState = nextStore[matchedLegacy] && typeof nextStore[matchedLegacy] === 'object'
      ? JSON.parse(JSON.stringify(nextStore[matchedLegacy]))
      : nextStore[matchedLegacy];
    nextStore[ids.cardUid] = clonedState;
    if (removeLegacyKeys) {
      delete nextStore[matchedLegacy];
    }
    migrated += 1;
    mappings.push({ fromKey: matchedLegacy, toKey: ids.cardUid, subCardId: ids.subCardId });
  }

  return { migrated, skipped, mappings, store: nextStore };
}

module.exports = {
  parseSrComments,
  srEntryToFsrsState,
  resolveCompatStoreKey,
  seedFsrsStoreFromNote,
  migrateLegacyStoreKeysForNote,
};

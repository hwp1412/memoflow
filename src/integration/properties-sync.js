'use strict';

// One-way Card aggregate projection into Obsidian Properties via
// FileManager.processFrontMatter().
//
// Invariants:
//   * Only CARD_PROJECTION_FIELDS are ever written here.
//   * MF-US-1 Topic scheduling fields remain exclusively owned by
//     src/integration/obsidian-process-storage.js and are never touched.
//   * Projection is strictly one-way (CardScheduler / FSRS store -> Properties);
//     frontmatter values are never written back into FSRS state.
//   * Never hand-assembles or overwrites raw YAML blocks.

const { normalizeVaultPath } = require('../sources/locator.js');

const CARD_PROJECTION_FIELDS = Object.freeze([
  'mf_card_count',
  'mf_card_due',
  'mf_card_lapses',
  'mf_is_leech',
  'mf_card_reps',
  'mf_scheduler',
]);

const ALLOWED_CARD_PROJECTION_SET = new Set(CARD_PROJECTION_FIELDS);

const TOPIC_SCHEDULING_FIELDS = Object.freeze([
  'mf_revision',
  'mf_last_event_id',
  'mf_scheduler_version',
  'mf_interval_days',
  'mf_ideal_due',
  'mf_not_before',
  'priority',
  'a_factor',
  'review_count',
  'last_reviewed',
  'status',
  'next_review',
]);

const IDENTITY_FIELDS = Object.freeze([
  'mf_id',
  'mf_parent_id',
  'mf_root_id',
  'type',
]);

const VALID_SCHEDULERS = new Set(['builtin-fsrs', 'spaced-repetition']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_LEECH_THRESHOLD = 8;

function isValidIsoDate(value) {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function nonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function normalizeSchedulerId(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'sr' || s === 'spaced-repetition') return 'spaced-repetition';
  if (s === 'fsrs' || s === 'builtin-fsrs') return 'builtin-fsrs';
  return VALID_SCHEDULERS.has(s) ? s : 'builtin-fsrs';
}

// Collect sub-card states belonging to a card note from fsrs_store.
// Supports both stable `${noteMfId}::${subCardId}` keys (Agent 1/2)
// and legacy `${normalizedPath}#${key}` keys without mutating the store.
function collectCardStatesForNote({
  fsrsStore = {},
  noteMfId = null,
  notePath = null,
  subCardIds = null,
  normalizePath = null,
} = {}) {
  const store = fsrsStore && typeof fsrsStore === 'object' ? fsrsStore : {};
  const idLower = typeof noteMfId === 'string' && noteMfId.trim() ? noteMfId.trim().toLowerCase() : null;
  const normPath = notePath ? normalizeVaultPath(notePath, { normalizePath }) : '';

  if (Array.isArray(subCardIds) && subCardIds.length > 0) {
    return subCardIds.map(subId => {
      const stableKey = idLower ? `${idLower}::${subId}` : null;
      const legacyKey = normPath ? `${normPath}#${subId}` : null;
      if (stableKey && Object.prototype.hasOwnProperty.call(store, stableKey)) {
        return { cardId: stableKey, state: store[stableKey] };
      }
      if (legacyKey && Object.prototype.hasOwnProperty.call(store, legacyKey)) {
        return { cardId: legacyKey, state: store[legacyKey] };
      }
      return { cardId: stableKey || legacyKey || String(subId), state: { state: 'new', due: null, reps: 0, lapses: 0 } };
    });
  }

  const matched = [];
  const seen = new Set();
  for (const [key, state] of Object.entries(store)) {
    if (!state || typeof state !== 'object') continue;
    const lowerKey = key.toLowerCase();
    if (idLower && lowerKey.startsWith(`${idLower}::`)) {
      seen.add(key);
      matched.push({ cardId: key, state });
      continue;
    }
    if (normPath) {
      const hashIdx = key.lastIndexOf('#');
      const keyPath = hashIdx >= 0 ? normalizeVaultPath(key.slice(0, hashIdx), { normalizePath }) : '';
      if (keyPath && keyPath === normPath && !seen.has(key)) {
        seen.add(key);
        matched.push({ cardId: key, state });
      }
    }
  }
  return matched;
}

function computeCardNoteProjection({
  cardStates = [],
  todayIso = null,
  schedulerId = 'builtin-fsrs',
  leechThreshold = DEFAULT_LEECH_THRESHOLD,
} = {}) {
  const items = Array.isArray(cardStates) ? cardStates : [];
  const limit = Math.max(2, Math.floor(Number(leechThreshold) || DEFAULT_LEECH_THRESHOLD));
  const scheduler = normalizeSchedulerId(schedulerId);
  const safeToday = isValidIsoDate(todayIso) ? todayIso : null;

  let totalLapses = 0;
  let totalReps = 0;
  let isLeech = false;
  let earliestDue = null;

  for (const raw of items) {
    const state = raw && typeof raw === 'object' && raw.state && typeof raw.state === 'object' && !Array.isArray(raw.state)
      ? raw.state
      : raw;
    if (!state || typeof state !== 'object') continue;

    const lapses = nonNegInt(state.lapses);
    const reps = nonNegInt(state.reps);
    totalLapses += lapses;
    totalReps += reps;
    if (lapses >= limit || state.isLeech === true) isLeech = true;

    const rawDue = typeof state.due === 'string' && isValidIsoDate(state.due) ? state.due : null;
    const isNew = !state.state || state.state === 'new' || !rawDue;
    const effectiveDue = isNew ? (safeToday || rawDue) : rawDue;
    if (effectiveDue && (!earliestDue || effectiveDue < earliestDue)) {
      earliestDue = effectiveDue;
    }
  }

  return {
    mf_card_count: items.length,
    mf_card_due: items.length > 0 ? earliestDue : null,
    mf_card_lapses: totalLapses,
    mf_is_leech: isLeech,
    mf_card_reps: totalReps,
    mf_scheduler: scheduler,
  };
}

function sanitizeProjectionPatch(projection) {
  if (!projection || typeof projection !== 'object') return {};
  const patch = {};
  for (const key of CARD_PROJECTION_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(projection, key)) continue;
    const value = projection[key];
    if (key === 'mf_card_count' || key === 'mf_card_lapses' || key === 'mf_card_reps') {
      patch[key] = nonNegInt(value);
    } else if (key === 'mf_is_leech') {
      patch[key] = Boolean(value);
    } else if (key === 'mf_card_due') {
      patch[key] = value == null ? null : (isValidIsoDate(String(value)) ? String(value) : null);
    } else if (key === 'mf_scheduler') {
      patch[key] = normalizeSchedulerId(value);
    }
  }
  return patch;
}

function projectionDiffers(currentFm, patch) {
  if (!currentFm || typeof currentFm !== 'object') return true;
  for (const [key, value] of Object.entries(patch)) {
    const existing = currentFm[key];
    const normalizedExisting = existing === undefined ? null : existing;
    const normalizedNext = value === undefined ? null : value;
    if (normalizedExisting !== normalizedNext) return true;
  }
  return false;
}

async function syncCardNoteProperties({
  app,
  file,
  projection,
  dryRun = false,
  force = false,
} = {}) {
  if (!app || !app.fileManager || typeof app.fileManager.processFrontMatter !== 'function') {
    return { ok: false, written: false, code: 'E_PROCESS_FRONTMATTER_UNAVAILABLE', path: file?.path || null };
  }
  if (!file || typeof file.path !== 'string') {
    return { ok: false, written: false, code: 'E_FILE_REQUIRED', path: null };
  }

  const cachedFm = app.metadataCache?.getFileCache?.(file)?.frontmatter || null;
  if (cachedFm && cachedFm.type && cachedFm.type !== 'card') {
    return {
      ok: false,
      written: false,
      code: 'E_NOT_CARD_NOTE',
      path: file.path,
      message: `Refusing to project Card properties onto type="${cachedFm.type}" note`,
    };
  }

  // Strictly reject any attempt to smuggle non-projection keys through this helper.
  const disallowedKeys = projection && typeof projection === 'object'
    ? Object.keys(projection).filter(k => !ALLOWED_CARD_PROJECTION_SET.has(k))
    : [];
  if (disallowedKeys.length > 0) {
    return {
      ok: false,
      written: false,
      code: 'E_FORBIDDEN_PROJECTION_FIELDS',
      path: file.path,
      disallowedKeys,
      message: `Disallowed non-projection keys: ${disallowedKeys.join(', ')}`,
    };
  }

  const patch = sanitizeProjectionPatch(projection);
  const changed = force || projectionDiffers(cachedFm, patch);
  if (!changed) {
    return { ok: true, written: false, skipped: true, code: 'UNCHANGED', path: file.path, projection: patch };
  }
  if (dryRun) {
    return { ok: true, written: false, dryRun: true, code: 'DRY_RUN', path: file.path, projection: patch };
  }

  let refusedNonCard = false;
  await app.fileManager.processFrontMatter(file, fm => {
    if (fm && fm.type && fm.type !== 'card') {
      refusedNonCard = true;
      return;
    }
    for (const [key, value] of Object.entries(patch)) {
      if (!ALLOWED_CARD_PROJECTION_SET.has(key)) continue;
      fm[key] = value;
    }
  });

  if (refusedNonCard) {
    return {
      ok: false,
      written: false,
      code: 'E_NOT_CARD_NOTE',
      path: file.path,
      message: 'Refused inside processFrontMatter because note is not type: card',
    };
  }

  return { ok: true, written: true, skipped: false, code: 'OK', path: file.path, projection: patch };
}

async function syncCardNotesBatch({
  app,
  entries = [],
  concurrency = 8,
  dryRun = false,
  force = false,
} = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const limit = Math.max(1, Math.min(32, Math.floor(Number(concurrency) || 8)));
  const results = new Array(list.length);
  let cursor = 0;

  async function worker() {
    while (cursor < list.length) {
      const idx = cursor;
      cursor += 1;
      const entry = list[idx];
      try {
        results[idx] = await syncCardNoteProperties({
          app,
          file: entry?.file,
          projection: entry?.projection,
          dryRun,
          force,
        });
      } catch (error) {
        results[idx] = {
          ok: false,
          written: false,
          code: 'E_SYNC_FAILED',
          path: entry?.file?.path || null,
          message: error?.message || String(error),
        };
      }
    }
  }

  const workers = [];
  for (let i = 0; i < Math.min(limit, list.length); i += 1) {
    workers.push(worker());
  }
  await Promise.all(workers);

  let written = 0;
  let skipped = 0;
  let failed = 0;
  for (const res of results) {
    if (!res || !res.ok) failed += 1;
    else if (res.written) written += 1;
    else skipped += 1;
  }
  return { total: list.length, written, skipped, failed, results };
}

module.exports = {
  CARD_PROJECTION_FIELDS,
  TOPIC_SCHEDULING_FIELDS,
  IDENTITY_FIELDS,
  VALID_SCHEDULERS,
  collectCardStatesForNote,
  computeCardNoteProjection,
  sanitizeProjectionPatch,
  projectionDiffers,
  syncCardNoteProperties,
  syncCardNotesBatch,
};

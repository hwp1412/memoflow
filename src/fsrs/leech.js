'use strict';

const { DEFAULT_LEECH_THRESHOLD } = require('./fsrs-engine.js');

const EXCLUDED_STATUSES = new Set(['done', 'dismissed', 'container', 'inbox']);

function stripWikilink(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/^['"]|['"]$/g, '')
    .trim()
    .replace(/^\[\[|\]\]$/g, '')
    .split('|')[0]
    .split('#')[0]
    .trim();
}

function isLeechCard(cardState, threshold = DEFAULT_LEECH_THRESHOLD) {
  const limit = Math.max(2, Math.floor(Number(threshold) || DEFAULT_LEECH_THRESHOLD));
  return Number(cardState?.lapses || 0) >= limit;
}

function resolveRowForCardId(cardId, rowByMfId, rowByPath) {
  const key = String(cardId || '');
  if (!key) return null;
  const uidSep = key.indexOf('::');
  if (uidSep > 0) {
    const noteId = key.slice(0, uidSep).trim().toLowerCase();
    const byId = rowByMfId.get(noteId);
    if (byId) return byId;
  }
  const hashIdx = key.lastIndexOf('#');
  const filePath = hashIdx >= 0 ? key.slice(0, hashIdx) : key;
  return rowByPath.get(filePath) || null;
}

function collectLeechCards({ rows = [], fsrsStore = {}, threshold = DEFAULT_LEECH_THRESHOLD } = {}) {
  const store = fsrsStore && typeof fsrsStore === 'object' ? fsrsStore : {};
  const rowByPath = new Map();
  const rowByMfId = new Map();

  for (const row of Array.isArray(rows) ? rows : []) {
    if (row?.fm?.type !== 'card' || !row?.tfile?.path) continue;
    if (EXCLUDED_STATUSES.has(row.fm.status)) continue;
    rowByPath.set(row.tfile.path, row);
    if (typeof row.fm.mf_id === 'string' && row.fm.mf_id.trim()) {
      rowByMfId.set(row.fm.mf_id.trim().toLowerCase(), row);
    }
  }

  const leeches = [];
  for (const [cardId, state] of Object.entries(store)) {
    if (!isLeechCard(state, threshold)) continue;
    const row = resolveRowForCardId(cardId, rowByMfId, rowByPath);
    if (!row) continue;
    leeches.push({
      path: row.tfile.path,
      basename: row.tfile.basename || row.tfile.path,
      cardId,
      noteId: typeof row.fm.mf_id === 'string' && row.fm.mf_id.trim() ? row.fm.mf_id.trim().toLowerCase() : null,
      lapses: Number(state.lapses) || 0,
      sourceName: stripWikilink(row.fm.source),
      lastReview: state.lastReview || null,
      state: state.state || null,
    });
  }

  leeches.sort((a, b) => b.lapses - a.lapses || a.path.localeCompare(b.path) || a.cardId.localeCompare(b.cardId));
  return leeches;
}

module.exports = {
  isLeechCard,
  collectLeechCards,
};

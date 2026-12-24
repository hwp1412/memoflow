'use strict';

const { DEFAULT_LEECH_THRESHOLD } = require('./fsrs-engine.js');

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

function collectLeechCards({ rows = [], fsrsStore = {}, threshold = DEFAULT_LEECH_THRESHOLD } = {}) {
  const store = fsrsStore && typeof fsrsStore === 'object' ? fsrsStore : {};
  const rowByPath = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row?.fm?.type === 'card' && row?.tfile?.path) {
      if (row.fm.status === 'done' || row.fm.status === 'dismissed') continue;
      rowByPath.set(row.tfile.path, row);
    }
  }

  const leeches = [];
  for (const [cardId, state] of Object.entries(store)) {
    if (!isLeechCard(state, threshold)) continue;
    const hashIdx = cardId.lastIndexOf('#');
    const filePath = hashIdx >= 0 ? cardId.slice(0, hashIdx) : cardId;
    const row = rowByPath.get(filePath);
    if (!row) continue;
    leeches.push({
      path: filePath,
      basename: row.tfile.basename || filePath,
      cardId,
      lapses: Number(state.lapses) || 0,
      sourceName: stripWikilink(row.fm.source),
      lastReview: state.lastReview || null,
    });
  }

  leeches.sort((a, b) => b.lapses - a.lapses || a.path.localeCompare(b.path));
  return leeches;
}

module.exports = {
  isLeechCard,
  collectLeechCards,
};

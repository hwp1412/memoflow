'use strict';

const { addCalendarDays, isValidDateString } = require('../scheduling/dates.js');
const { STATES } = require('./fsrs-engine.js');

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

function seedFsrsStoreFromNote({ filePath, content, subCards = [], store = {} } = {}) {
  const nextStore = { ...(store && typeof store === 'object' ? store : {}) };
  const entries = parseSrComments(content);
  let imported = 0;
  for (let i = 0; i < subCards.length && i < entries.length; i++) {
    const subCard = subCards[i];
    const cardId = `${filePath}#${subCard.key}`;
    if (nextStore[cardId]) continue;
    const state = srEntryToFsrsState(entries[i]);
    if (!state) continue;
    nextStore[cardId] = state;
    imported += 1;
  }
  return { imported, entries, store: nextStore };
}

module.exports = {
  parseSrComments,
  srEntryToFsrsState,
  seedFsrsStoreFromNote,
};

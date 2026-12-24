'use strict';

const text = require('./text.js');
const {
  normalizeVaultPath,
  normalizeUuid,
  generateUuidV4,
  generateSubCardId,
  formatCardUid,
  parseCardUid,
  isStableCardUid,
} = require('./identity-index.js');

function normalizeCardInput({ format = 'basic', question = '', answer = '' } = {}) {
  const normalizedFormat = format === 'cloze' || format === 'reverse' ? format : 'basic';
  return {
    format: normalizedFormat,
    question: String(question == null ? '' : question).replace(/\r\n/g, '\n').trim(),
    answer: String(answer == null ? '' : answer).replace(/\r\n/g, '\n').trim(),
  };
}

function convertAnkiCloze(question) {
  return String(question || '').replace(
    /\{\{c(\d+)::([\s\S]*?)(?:::(.*?))?\}\}/g,
    (_match, seq, answer, hint) => `==${seq};;${String(answer).trim()}${hint ? `;;${String(hint).trim()}` : ''}==`,
  );
}

function hasClozeMarker(question) {
  return /==[^=\n]+==/.test(convertAnkiCloze(question));
}

function countClozeCards(question) {
  const normalized = convertAnkiCloze(question);
  const sequences = new Set();
  for (const match of normalized.matchAll(/==(\d+);;/g)) sequences.add(Number(match[1]));
  if (!sequences.size && /==[^=\n]+==/.test(normalized)) return 1;
  return sequences.size;
}

function validateCardInput(input) {
  const value = normalizeCardInput(input);
  if (!value.question) {
    return { ok: false, message: '问题 / 正文不能为空。', value };
  }
  if (value.format === 'cloze') {
    value.question = convertAnkiCloze(value.question);
    if (!hasClozeMarker(value.question)) {
      return { ok: false, message: 'Cloze 卡片需要用 {{c1::答案}} 或 ==关键词== 标出至少一处填空。', value };
    }
    value.answer = '';
    return { ok: true, value };
  }
  if (!value.answer) {
    return { ok: false, message: '基础问答/双向卡片需要填写答案。', value };
  }
  return { ok: true, value };
}

function buildCardPrefill(body, selection = '', maxLength = 400) {
  const selected = String(selection == null ? '' : selection).trim();
  if (selected) return selected.slice(0, Math.max(20, Number(maxLength) || 400)).trim();
  const stripped = text.stripMarkdown(body);
  return stripped.slice(0, Math.max(20, Number(maxLength) || 400)).trim();
}

function resolveSubCardId(subCard) {
  if (!subCard || typeof subCard !== 'object') return '';
  return String(subCard.subCardId || subCard.key || '').trim();
}

function buildCardUid(noteMfId, subCardId) {
  return formatCardUid(noteMfId, subCardId);
}

function buildLegacyCardKey(filePath, subCardKey) {
  const norm = normalizeVaultPath(filePath);
  const key = String(subCardKey == null ? '' : subCardKey).trim();
  if (!norm || !key) return null;
  return `${norm}#${key}`;
}

function resolveCardIdentifiers({ noteMfId = null, filePath = '', subCard = null } = {}) {
  const normMfId = normalizeUuid(noteMfId);
  const normPath = normalizeVaultPath(filePath);
  const legacySubKey = String(subCard?.key || subCard?.subCardId || '').trim();
  const subCardId = resolveSubCardId(subCard);
  const cardUid = normMfId && subCardId ? formatCardUid(normMfId, subCardId) : null;
  const legacyKey = normPath && legacySubKey ? `${normPath}#${legacySubKey}` : null;
  const rawLegacyKey = filePath && legacySubKey && filePath !== normPath ? `${filePath}#${legacySubKey}` : null;

  return {
    primaryId: cardUid || legacyKey || rawLegacyKey || subCardId,
    cardUid,
    legacyKey,
    rawLegacyKey,
    noteMfId: normMfId,
    subCardId,
    legacySubKey,
    isStable: Boolean(cardUid),
  };
}

function readCardStateFromStore(store, { noteMfId = null, filePath = '', subCard = null } = {}) {
  const activeStore = store && typeof store === 'object' ? store : {};
  const ids = resolveCardIdentifiers({ noteMfId, filePath, subCard });
  const candidates = [];

  if (ids.cardUid) candidates.push({ key: ids.cardUid, isLegacy: false });
  if (ids.noteMfId && ids.legacySubKey && ids.legacySubKey !== ids.subCardId) {
    candidates.push({ key: formatCardUid(ids.noteMfId, ids.legacySubKey), isLegacy: false });
  }
  if (ids.legacyKey) candidates.push({ key: ids.legacyKey, isLegacy: true });
  if (ids.rawLegacyKey) candidates.push({ key: ids.rawLegacyKey, isLegacy: true });

  for (const candidate of candidates) {
    if (Object.prototype.hasOwnProperty.call(activeStore, candidate.key)) {
      return {
        found: true,
        state: activeStore[candidate.key],
        matchedKey: candidate.key,
        isLegacyMatch: candidate.isLegacy,
        preferredKey: ids.primaryId,
        identifiers: ids,
      };
    }
  }

  return {
    found: false,
    state: null,
    matchedKey: null,
    isLegacyMatch: false,
    preferredKey: ids.primaryId,
    identifiers: ids,
  };
}

function createCardIdentityFields({ parentFm = null, noteMfId = null, allocateUuid = null } = {}) {
  const mfId = normalizeUuid(noteMfId) || (typeof allocateUuid === 'function' ? normalizeUuid(allocateUuid()) : null) || generateUuidV4();
  const parentId = parentFm && normalizeUuid(parentFm.mf_id);
  const rootId = (parentFm && normalizeUuid(parentFm.mf_root_id)) || parentId || null;
  const anchorId = generateSubCardId(mfId, 8);
  return {
    mf_id: mfId,
    mf_parent_id: parentId || null,
    mf_root_id: rootId || null,
    anchorId,
  };
}

module.exports = {
  normalizeCardInput,
  validateCardInput,
  buildCardPrefill,
  hasClozeMarker,
  convertAnkiCloze,
  countClozeCards,
  resolveSubCardId,
  buildCardUid,
  buildLegacyCardKey,
  resolveCardIdentifiers,
  readCardStateFromStore,
  createCardIdentityFields,
  parseCardUid,
  isStableCardUid,
};

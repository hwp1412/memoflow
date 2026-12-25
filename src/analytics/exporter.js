'use strict';

// De-identified analytics & scheduling state exporter (JSON / CSV).
// Strict allowlist: exports ONLY IDs, dates, algorithm versions, numeric metrics,
// and sanitized reason strings. NEVER includes note body/content or local absolute paths.

const { isValidDateString } = require('../scheduling/dates.js');
const { sha256Hex } = require('../scheduling/migration-hash.js');
const { redactPathsInString, normalizeUuidLike } = require('./review-event-store.js');

const EXPORT_VERSION = 1;

const STABLE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:::[a-zA-Z0-9_-]+)?$/i;
const SAFE_OPAQUE_ID_RE = /^[a-zA-Z0-9_.:-]+$/;

const FORBIDDEN_EXPORT_KEYS = [
  'content', 'body', 'markdown', 'rawContent', 'front', 'back', 'excerpt',
  'noteBody', 'vaultPath', 'absolutePath', 'absPath', 'fsPath', 'localPath',
];

const EVENT_CSV_COLUMNS = [
  'schemaVersion',
  'eventId',
  'eventType',
  'entityKind',
  'entityId',
  'noteId',
  'reviewedAt',
  'reviewDay',
  'rating',
  'durationMs',
  'scheduler',
  'algorithmVersion',
  'prevState',
  'nextState',
  'prevIntervalDays',
  'nextIntervalDays',
  'prevDifficulty',
  'nextDifficulty',
  'prevStability',
  'nextStability',
  'prevLapses',
  'nextLapses',
  'undoneByEventId',
  'targetEventId',
  'explain',
];

const SCHEDULE_CSV_COLUMNS = [
  'entityKind',
  'entityId',
  'noteId',
  'type',
  'status',
  'scheduler',
  'algorithmVersion',
  'priority',
  'intervalDays',
  'aFactor',
  'idealDue',
  'notBefore',
  'effectiveDue',
  'due',
  'lastReview',
  'difficulty',
  'stability',
  'retrievability',
  'reps',
  'lapses',
  'isLeech',
  'reason',
];

function shortHash(value) {
  return sha256Hex(String(value)).slice(0, 12);
}

function sanitizeEntityId(rawId, { redactLegacyPaths = true, prefix = 'entity' } = {}) {
  const id = String(rawId || '').trim();
  if (!id) return `${prefix}:unknown`;
  if (STABLE_ID_RE.test(id)) return normalizeUuidLike(id);

  // Legacy card ID format: "Folder/Note Name.md#basic-0"
  const hashIdx = id.lastIndexOf('#');
  if (hashIdx > 0) {
    const pathPart = id.slice(0, hashIdx);
    const subPart = id.slice(hashIdx + 1).replace(/[^a-zA-Z0-9_-]/g, '');
    if (redactLegacyPaths || pathPart.includes('/') || pathPart.includes('\\') || /\.md$/i.test(pathPart)) {
      return `legacy-card:${shortHash(pathPart)}#${subPart || 'sub'}`;
    }
  }

  // Redact any file path or absolute path or non-opaque title-bearing identifier
  if (
    redactLegacyPaths
    && (id.includes('/') || id.includes('\\') || /\.md$/i.test(id) || /\s/.test(id) || !SAFE_OPAQUE_ID_RE.test(id))
  ) {
    return `${prefix}:${shortHash(id)}`;
  }
  return redactPathsInString(id).slice(0, 128);
}

function sanitizeReasonText(value) {
  if (!value) return '';
  let text = redactPathsInString(String(value));
  // Strip wikilinks that could leak private note titles.
  text = text.replace(/\[\[[^\]]+\]\]/g, '[redacted-link]');
  text = text.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  return text.slice(0, 240);
}

function finiteOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function isoDateOrNull(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return isValidDateString(trimmed) ? trimmed : null;
}

function extractAllowlistedStateMetrics(state) {
  if (!state || typeof state !== 'object') return null;
  const out = {};
  const stringFields = ['state', 'status', 'algorithmVersion'];
  const dateFields = ['due', 'lastReview', 'mf_ideal_due', 'mf_not_before', 'effectiveDue', 'last_reviewed'];
  const numFields = ['stability', 'difficulty', 'retrievability', 'elapsedDays', 'scheduledDays', 'reps', 'lapses', 'priority', 'mf_interval_days', 'interval', 'a_factor', 'review_count'];

  for (const key of stringFields) {
    if (typeof state[key] === 'string' && state[key].trim()) {
      out[key] = redactPathsInString(state[key].trim()).slice(0, 40);
    }
  }
  for (const key of dateFields) {
    const d = isoDateOrNull(state[key]);
    if (d) out[key] = d;
  }
  for (const key of numFields) {
    const n = finiteOrNull(state[key]);
    if (n != null) out[key] = n;
  }
  return Object.keys(out).length ? out : null;
}

function sanitizeEventForExport(event, options = {}) {
  if (!event || typeof event !== 'object') return null;
  const entityKind = event.entityKind === 'card' || event.entityKind === 'topic' ? event.entityKind : 'card';
  const prevMetrics = extractAllowlistedStateMetrics(event.previousState);
  const nextMetrics = extractAllowlistedStateMetrics(event.nextState);

  return {
    schemaVersion: Number(event.schemaVersion) || 1,
    eventId: String(event.eventId || ''),
    eventType: event.eventType === 'undo' || event.rating === 'undo' ? 'undo' : 'review',
    entityKind,
    entityId: sanitizeEntityId(event.entityId, { ...options, prefix: entityKind }),
    noteId: event.noteId ? sanitizeEntityId(event.noteId, { ...options, prefix: 'note' }) : null,
    reviewedAt: typeof event.reviewedAt === 'string' ? event.reviewedAt.slice(0, 40) : null,
    reviewDay: isoDateOrNull(event.reviewDay),
    rating: String(event.rating || ''),
    durationMs: Math.max(0, Math.round(Number(event.durationMs) || 0)),
    scheduler: String(event.scheduler || ''),
    algorithmVersion: String(event.algorithmVersion || ''),
    previousMetrics: prevMetrics,
    nextMetrics: nextMetrics,
    undoneByEventId: event.undoneByEventId ? String(event.undoneByEventId) : null,
    targetEventId: event.targetEventId ? String(event.targetEventId) : null,
    explain: sanitizeReasonText(event.explain),
  };
}

function sanitizeTopicStateForExport(rawTopic, options = {}) {
  const fm = rawTopic && rawTopic.fm ? rawTopic.fm : rawTopic;
  if (!fm || typeof fm !== 'object') return null;
  if (fm.type !== 'source' && fm.type !== 'extract') return null;

  const rawId = fm.mf_id || rawTopic?.entityId || rawTopic?.path || rawTopic?.tfile?.path || '';
  const idealDue = isoDateOrNull(fm.mf_ideal_due);
  const notBefore = fm.mf_not_before === 'null' ? null : isoDateOrNull(fm.mf_not_before);
  const effectiveDue = idealDue && notBefore && notBefore > idealDue ? notBefore : idealDue;
  const reason = sanitizeReasonText(
    rawTopic?.reason
    || (notBefore && idealDue && notBefore > idealDue
      ? `行政延期至 ${notBefore}（理想到期 ${idealDue}）`
      : (effectiveDue ? `理想到期 ${effectiveDue}` : '未排期'))
  );

  return {
    entityKind: 'topic',
    entityId: sanitizeEntityId(rawId, { ...options, prefix: 'topic' }),
    noteId: fm.mf_id ? sanitizeEntityId(fm.mf_id, { ...options, prefix: 'note' }) : null,
    type: fm.type,
    status: String(fm.status || 'active').slice(0, 32),
    scheduler: 'mf-us-1',
    algorithmVersion: fm.mf_scheduler_version ? `mf-us-1-v${fm.mf_scheduler_version}` : 'legacy',
    priority: finiteOrNull(fm.priority),
    intervalDays: finiteOrNull(fm.mf_interval_days ?? fm.interval),
    aFactor: finiteOrNull(fm.a_factor),
    idealDue,
    notBefore,
    effectiveDue,
    due: effectiveDue,
    lastReview: isoDateOrNull(fm.last_reviewed),
    difficulty: null,
    stability: null,
    retrievability: null,
    reps: finiteOrNull(fm.review_count),
    lapses: null,
    isLeech: false,
    reason,
  };
}

function sanitizeCardStateForExport(rawCard, { leechThreshold = 8, redactLegacyPaths = true } = {}) {
  if (!rawCard || typeof rawCard !== 'object') return null;
  const rawId = rawCard.cardId || rawCard.entityId || '';
  const lapses = Math.max(0, Math.floor(Number(rawCard.lapses) || 0));
  const threshold = Math.max(2, Math.floor(Number(leechThreshold) || 8));
  const isLeech = rawCard.isLeech != null ? Boolean(rawCard.isLeech) : lapses >= threshold;
  const scheduler = String(rawCard.scheduler || 'builtin-fsrs');
  const algorithmVersion = String(rawCard.algorithmVersion || (scheduler === 'builtin-fsrs' ? 'fsrs-5.1' : 'sr-compat'));
  const due = isoDateOrNull(rawCard.due);

  return {
    entityKind: 'card',
    entityId: sanitizeEntityId(rawId, { redactLegacyPaths, prefix: 'card' }),
    noteId: rawCard.noteId ? sanitizeEntityId(rawCard.noteId, { redactLegacyPaths, prefix: 'note' }) : null,
    type: 'card',
    status: String(rawCard.state || 'new').slice(0, 32),
    scheduler,
    algorithmVersion,
    priority: null,
    intervalDays: finiteOrNull(rawCard.scheduledDays ?? rawCard.interval),
    aFactor: null,
    idealDue: null,
    notBefore: null,
    effectiveDue: due,
    due,
    lastReview: isoDateOrNull(rawCard.lastReview),
    difficulty: finiteOrNull(rawCard.difficulty),
    stability: finiteOrNull(rawCard.stability),
    retrievability: finiteOrNull(rawCard.retrievability),
    reps: finiteOrNull(rawCard.reps),
    lapses,
    isLeech,
    reason: sanitizeReasonText(rawCard.reason || (due ? `下次复习 ${due}` : '新卡片')),
  };
}

function normalizeCardsInput(cards) {
  if (!cards) return [];
  if (Array.isArray(cards)) return cards;
  if (typeof cards === 'object') {
    return Object.entries(cards).map(([cardId, state]) => ({
      cardId,
      ...(state && typeof state === 'object' ? state : {}),
    }));
  }
  return [];
}

function sanitizeSummary(summary) {
  if (!summary || typeof summary !== 'object') return null;
  const out = {};
  if (summary.retention && typeof summary.retention === 'object') {
    out.retention = {
      totalReviews: finiteOrNull(summary.retention.totalReviews) || 0,
      accuracyRate: finiteOrNull(summary.retention.rates?.accuracy),
      againRate: finiteOrNull(summary.retention.rates?.again),
      trueRetentionRate: finiteOrNull(summary.retention.trueRetention?.rate),
      trueRetentionSampleSize: finiteOrNull(summary.retention.trueRetention?.total) || 0,
    };
  }
  if (summary.leeches && typeof summary.leeches === 'object') {
    out.leeches = {
      count: finiteOrNull(summary.leeches.count) || 0,
      threshold: finiteOrNull(summary.leeches.threshold) || 8,
      totalCards: finiteOrNull(summary.leeches.totalCards) || 0,
      leechRatio: finiteOrNull(summary.leeches.leechRatio) || 0,
    };
  }
  if (summary.forecastTotals && typeof summary.forecastTotals === 'object') {
    out.forecastTotals = {
      mode: String(summary.forecastTotals.mode || 'unified'),
      topicIdealBacklog: finiteOrNull(summary.forecastTotals.topicIdealBacklog) || 0,
      topicEffectiveBacklog: finiteOrNull(summary.forecastTotals.topicEffectiveBacklog) || 0,
      topicPostponedHidden: finiteOrNull(summary.forecastTotals.topicPostponedHidden) || 0,
      combinedEffectiveTotal: finiteOrNull(summary.forecastTotals.combinedEffectiveTotal) || 0,
    };
  }
  return Object.keys(out).length ? out : null;
}

function exportAnalyticsJson({
  events = [],
  topics = [],
  cards = [],
  summary = null,
  exportedAt = null,
  leechThreshold = 8,
  redactLegacyPaths = true,
  pretty = true,
} = {}) {
  const sanitizedEvents = (Array.isArray(events) ? events : [])
    .map(ev => sanitizeEventForExport(ev, { redactLegacyPaths }))
    .filter(Boolean);

  const sanitizedTopics = (Array.isArray(topics) ? topics : [])
    .map(t => sanitizeTopicStateForExport(t, { redactLegacyPaths }))
    .filter(Boolean);

  const sanitizedCards = normalizeCardsInput(cards)
    .map(c => sanitizeCardStateForExport(c, { leechThreshold, redactLegacyPaths }))
    .filter(Boolean);

  const payload = {
    exportVersion: EXPORT_VERSION,
    redacted: true,
    exportedAt: typeof exportedAt === 'string' && exportedAt ? exportedAt : new Date().toISOString(),
    summary: sanitizeSummary(summary),
    counts: {
      events: sanitizedEvents.length,
      topics: sanitizedTopics.length,
      cards: sanitizedCards.length,
    },
    events: sanitizedEvents,
    scheduleStates: [...sanitizedTopics, ...sanitizedCards],
  };

  return JSON.stringify(payload, null, pretty ? 2 : 0);
}

function escapeCsvCell(value) {
  if (value == null) return '';
  let str = String(value);
  // Neutralize formula injection in spreadsheet apps for non-numeric strings.
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function toCsvRow(columns, record) {
  return columns.map(col => escapeCsvCell(record[col])).join(',');
}

function exportEventsCsv(events = [], { redactLegacyPaths = true } = {}) {
  const lines = [EVENT_CSV_COLUMNS.join(',')];
  for (const raw of Array.isArray(events) ? events : []) {
    const ev = sanitizeEventForExport(raw, { redactLegacyPaths });
    if (!ev) continue;
    lines.push(toCsvRow(EVENT_CSV_COLUMNS, {
      schemaVersion: ev.schemaVersion,
      eventId: ev.eventId,
      eventType: ev.eventType,
      entityKind: ev.entityKind,
      entityId: ev.entityId,
      noteId: ev.noteId ?? '',
      reviewedAt: ev.reviewedAt ?? '',
      reviewDay: ev.reviewDay ?? '',
      rating: ev.rating,
      durationMs: ev.durationMs,
      scheduler: ev.scheduler,
      algorithmVersion: ev.algorithmVersion,
      prevState: ev.previousMetrics?.state ?? ev.previousMetrics?.status ?? '',
      nextState: ev.nextMetrics?.state ?? ev.nextMetrics?.status ?? '',
      prevIntervalDays: ev.previousMetrics?.scheduledDays ?? ev.previousMetrics?.mf_interval_days ?? ev.previousMetrics?.interval ?? '',
      nextIntervalDays: ev.nextMetrics?.scheduledDays ?? ev.nextMetrics?.mf_interval_days ?? ev.nextMetrics?.interval ?? '',
      prevDifficulty: ev.previousMetrics?.difficulty ?? '',
      nextDifficulty: ev.nextMetrics?.difficulty ?? '',
      prevStability: ev.previousMetrics?.stability ?? '',
      nextStability: ev.nextMetrics?.stability ?? '',
      prevLapses: ev.previousMetrics?.lapses ?? '',
      nextLapses: ev.nextMetrics?.lapses ?? '',
      undoneByEventId: ev.undoneByEventId ?? '',
      targetEventId: ev.targetEventId ?? '',
      explain: ev.explain,
    }));
  }
  return `${lines.join('\n')}\n`;
}

function exportScheduleStatesCsv({ topics = [], cards = [], leechThreshold = 8, redactLegacyPaths = true } = {}) {
  const lines = [SCHEDULE_CSV_COLUMNS.join(',')];
  for (const rawTopic of Array.isArray(topics) ? topics : []) {
    const row = sanitizeTopicStateForExport(rawTopic, { redactLegacyPaths });
    if (row) lines.push(toCsvRow(SCHEDULE_CSV_COLUMNS, row));
  }
  for (const rawCard of normalizeCardsInput(cards)) {
    const row = sanitizeCardStateForExport(rawCard, { leechThreshold, redactLegacyPaths });
    if (row) lines.push(toCsvRow(SCHEDULE_CSV_COLUMNS, row));
  }
  return `${lines.join('\n')}\n`;
}

function verifyExportSafety(outputString) {
  const text = String(outputString || '');
  const violations = [];

  if (/(?:\/(?:Users|home|var|tmp|private|Volumes|opt|etc|root)\/|file:\/\/|[A-Za-z]:\\|\\\\[A-Za-z0-9_.-]+\\)/.test(text)) {
    violations.push('Detected local absolute filesystem path or file:// URI in export output');
  }
  for (const forbiddenKey of FORBIDDEN_EXPORT_KEYS) {
    const jsonKeyPattern = new RegExp(`"${forbiddenKey}"\\s*:`);
    if (jsonKeyPattern.test(text)) {
      violations.push(`Detected forbidden content/path key "${forbiddenKey}" in export output`);
    }
  }
  return {
    safe: violations.length === 0,
    violations,
  };
}

module.exports = {
  EXPORT_VERSION,
  EVENT_CSV_COLUMNS,
  SCHEDULE_CSV_COLUMNS,
  sanitizeEntityId,
  sanitizeReasonText,
  sanitizeEventForExport,
  sanitizeTopicStateForExport,
  sanitizeCardStateForExport,
  exportAnalyticsJson,
  exportEventsCsv,
  exportScheduleStatesCsv,
  verifyExportSafety,
};

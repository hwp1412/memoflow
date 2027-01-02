'use strict';

// Protected admin-field writer for host batch operations that are not A8 events
// (Mercy updates only `mf_not_before`). It reuses the accepted async storage
// adapter, so every write is a real-byte CAS with id/revision/version/status
// verification plus read-back — no synthetic storage promises are reused.
//
// It deliberately allows a tiny whitelist (administrative fields only) and
// bumping mf_revision; it cannot touch interval, A-Factor, review_count or
// mf_ideal_due.

const { isPersistentUuid } = require('../scheduling/legacy-identity.js');
const { hasSyntheticHostAuthorization } = require('./host-runtime.js');

const ADMIN_FIELDS = Object.freeze(['mf_not_before']);

function normalizeNotBefore(value) {
  if (value == null || value === 'null' || value === '') return null;
  return String(value);
}

function normalizeDateScalar(value) {
  if (value == null || value === 'null' || value === '') return null;
  return String(value).trim() || null;
}

function effectiveEstimatedMinutes(fm) {
  const raw = fm ? fm.estimated_minutes : undefined;
  if (raw === undefined || raw === null || raw === '' || raw === 'null') {
    if (fm && fm.type === 'extract') return 5;
    if (fm && fm.type === 'source') return 10;
    return NaN;
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 120) return NaN;
  return n;
}

function verifyTopicSnapshot(fm, expected = {}) {
  if (!fm || typeof fm !== 'object') {
    return { ok: false, code: 'E_TOPIC_NOT_FOUND', expected: expected.topicId ?? null, actual: null };
  }
  if (expected.topicId != null) {
    const actualId = fm.mf_id;
    if (!isPersistentUuid(actualId) || String(actualId).toLowerCase() !== String(expected.topicId).toLowerCase()) {
      return { ok: false, code: 'E_TOPIC_ID_MISMATCH', expected: expected.topicId, actual: actualId ?? null };
    }
  }
  const expectedStatus = expected.expectedStatus !== undefined ? expected.expectedStatus : 'active';
  if (expectedStatus != null) {
    const actualStatus = fm.status == null ? null : String(fm.status);
    if (actualStatus !== String(expectedStatus)) {
      return {
        ok: false,
        code: expectedStatus === 'active' ? 'E_TOPIC_NOT_ACTIVE' : 'E_STATUS_CHANGED',
        expected: expectedStatus,
        actual: actualStatus,
      };
    }
  }
  if (expected.expectedRevision != null) {
    const rawRev = fm.mf_revision;
    const actualRev = Number.isInteger(rawRev)
      ? rawRev
      : (typeof rawRev === 'string' && /^\d+$/.test(rawRev.trim()) ? Number(rawRev.trim()) : null);
    if (!Number.isInteger(actualRev)) {
      return { ok: false, code: 'E_REVISION_NOT_PERSISTED', expected: expected.expectedRevision, actual: rawRev ?? null };
    }
    if (actualRev !== expected.expectedRevision) {
      return {
        ok: false,
        code: 'E_REVISION_MISMATCH',
        expected: expected.expectedRevision,
        actual: actualRev,
        currentRevision: actualRev,
      };
    }
  }
  if (expected.expectedNotBefore !== undefined) {
    const actualNb = normalizeNotBefore(fm.mf_not_before);
    const wantedNb = normalizeNotBefore(expected.expectedNotBefore);
    if (actualNb !== wantedNb) {
      return { ok: false, code: 'E_INPUT_CHANGED', expected: wantedNb, actual: actualNb };
    }
  }
  if (expected.expectedIdealDue != null) {
    const actualIdeal = normalizeDateScalar(fm.mf_ideal_due);
    const wantedIdeal = normalizeDateScalar(expected.expectedIdealDue);
    if (actualIdeal !== wantedIdeal) {
      return { ok: false, code: 'E_IDEAL_DUE_CHANGED', expected: wantedIdeal, actual: actualIdeal };
    }
  }
  if (expected.expectedPriority != null) {
    const actualPrio = Number(fm.priority);
    const wantedPrio = Number(expected.expectedPriority);
    if (!Number.isFinite(actualPrio) || actualPrio !== wantedPrio) {
      return { ok: false, code: 'E_PRIORITY_CHANGED', expected: wantedPrio, actual: Number.isFinite(actualPrio) ? actualPrio : (fm.priority ?? null) };
    }
  }
  if (expected.expectedEstimatedMinutes != null) {
    const actualMins = effectiveEstimatedMinutes(fm);
    const wantedMins = Number(expected.expectedEstimatedMinutes);
    if (!Number.isFinite(actualMins)) {
      return { ok: false, code: 'E_ESTIMATED_MINUTES_INVALID', expected: wantedMins, actual: fm.estimated_minutes ?? null };
    }
    if (actualMins !== wantedMins) {
      return { ok: false, code: 'E_ESTIMATED_MINUTES_CHANGED', expected: wantedMins, actual: actualMins };
    }
  }
  if (expected.forbidMoveEarlier && expected.nextNotBefore != null) {
    const actualNb = normalizeNotBefore(fm.mf_not_before);
    const nextNb = normalizeNotBefore(expected.nextNotBefore);
    if (actualNb != null && nextNb != null && actualNb > nextNb) {
      return { ok: false, code: 'E_NOT_BEFORE_EARLIER', expected: nextNb, actual: actualNb };
    }
  }
  return { ok: true };
}

function createProtectedAdminWriter({ storage, allowedFields = ADMIN_FIELDS, authorization = null } = {}) {
  if (!storage || typeof storage.readTopic !== 'function' || typeof storage.compareAndSwap !== 'function') {
    throw Object.assign(new Error('a trusted async topic storage is required'), { code: 'E_STORAGE_REQUIRED' });
  }
  const allowed = new Set([...allowedFields, 'mf_revision']);

  for (const field of allowedFields) {
    if (field === 'interval' || field === 'a_factor' || field === 'review_count' || field === 'mf_ideal_due') {
      throw Object.assign(new Error(`field ${field} is never writable through the admin writer`), { code: 'E_FIELD_FORBIDDEN' });
    }
  }

  async function write({
    topicId,
    updates,
    expectedNotBefore = undefined,
    expectedRevision = null,
    expectedStatus = 'active',
    expectedIdealDue = undefined,
    expectedPriority = undefined,
    expectedEstimatedMinutes = undefined,
    expectedHash = null,
    forbidMoveEarlier = false,
  } = {}) {
    // Production never holds this token: without it the admin writer refuses to
    // write, mirroring the runtime authorization gate.
    if (!hasSyntheticHostAuthorization(authorization)) {
      return { status: 'blocked', reason: 'E_UNIFIED_NOT_AUTHORIZED' };
    }
    if (!isPersistentUuid(topicId)) return { status: 'blocked', reason: 'E_TOPIC_ID_INVALID' };
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) return { status: 'failed', reason: 'E_UPDATES_REQUIRED' };
    for (const key of Object.keys(updates)) {
      if (!allowed.has(key)) return { status: 'failed', reason: `E_FIELD_NOT_WRITABLE:${key}` };
    }

    const located = await storage.readTopic(topicId);
    if (located.duplicates && located.duplicates.length) {
      return { status: 'conflict', reason: 'E_DUPLICATE_TOPIC_ID' };
    }
    const entry = located.entry;
    if (!entry) return { status: 'conflict', reason: located.code || 'E_TOPIC_NOT_FOUND' };
    if (expectedHash && entry.hash !== expectedHash) {
      return { status: 'conflict', reason: 'E_EXTERNAL_EDIT' };
    }
    if (!Number.isInteger(entry.revision)) {
      if (!isPersistentUuid(entry.mfId) || String(entry.mfId).toLowerCase() !== String(topicId).toLowerCase()) {
        return { status: 'conflict', reason: 'E_TOPIC_ID_MISMATCH' };
      }
      if (entry.frontmatter.status !== 'active') return { status: 'conflict', reason: 'E_TOPIC_NOT_ACTIVE' };
      return { status: 'conflict', reason: 'E_REVISION_NOT_PERSISTED' };
    }

    const verdict = verifyTopicSnapshot(entry.frontmatter, {
      topicId,
      expectedStatus,
      expectedRevision,
      expectedNotBefore,
      expectedIdealDue,
      expectedPriority,
      expectedEstimatedMinutes,
      nextNotBefore: Object.prototype.hasOwnProperty.call(updates, 'mf_not_before') ? updates.mf_not_before : null,
      forbidMoveEarlier,
    });
    if (!verdict.ok) {
      return { status: 'conflict', reason: verdict.code, details: verdict };
    }

    const cas = await storage.compareAndSwap(topicId, {
      expectedHash: entry.hash,
      expectedRevision: entry.revision,
      updates: { ...updates, mf_revision: entry.revision + 1 },
    });
    if (!cas || !cas.ok) {
      const code = (cas && cas.code) || 'E_WRITE_FAILED';
      if (code === 'E_WRITE_UNVERIFIED' || code === 'E_WRITE_UNCERTAIN') {
        return { status: 'uncertain', reason: code };
      }
      return { status: 'conflict', reason: code };
    }
    return {
      status: 'applied',
      reason: null,
      revision: entry.revision + 1,
      beforeHash: cas.beforeHash,
      afterHash: cas.afterHash,
    };
  }

  return { write, allowedFields: [...allowedFields] };
}

module.exports = {
  ADMIN_FIELDS,
  createProtectedAdminWriter,
  normalizeNotBefore,
  effectiveEstimatedMinutes,
  verifyTopicSnapshot,
};

'use strict';

// Guards against accidental / invalid external edits made through Obsidian
// Properties or Bases tables.
//
// Core rules:
//   * Valid edits (e.g. priority 1..100, status active/done/dismissed, tags)
//     are accepted cleanly.
//   * Invalid edits emit structured diagnostics and are NEVER silently
//     overwritten.
//   * Edits to read-only Card projection fields emit warnings and NEVER
//     reverse-sync into FSRS truth.
//   * Reads exclusively from metadataCache (no full-vault scans).

const { normalizeVaultPath } = require('../sources/locator.js');
const { CARD_PROJECTION_FIELDS, VALID_SCHEDULERS } = require('./properties-sync.js');

const VALID_TYPES = new Set(['source', 'extract', 'card']);
const VALID_UNIFIED_STATUSES = new Set(['active', 'done', 'dismissed']);
const LEGACY_STATUSES = new Set(['inbox', 'pending', 'container']);
const CARD_PROJECTION_SET = new Set(CARD_PROJECTION_FIELDS);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ABS_PATH_RE = /^(?:\/|[a-zA-Z]:[\\/]|\\\\)/;

const VAULT_PATH_FIELDS = Object.freeze([
  'pdf_vault_path',
  'epub_vault_path',
  'html_vault_path',
  'video_path',
  'audio_path',
]);

function isIsoDate(value) {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function isNullishYaml(value) {
  return value === null || value === undefined || value === '' || value === 'null';
}

function isMemoFlowFrontmatter(fm) {
  if (!fm || typeof fm !== 'object') return false;
  if (typeof fm.type === 'string' && VALID_TYPES.has(fm.type.trim().toLowerCase())) return true;
  if (fm.mf_id || fm.mf_ideal_due || fm.mf_scheduler_version != null || fm.mf_card_count != null) return true;
  return false;
}

function validateFrontmatterProperties(fm, {
  previousFm = null,
  mode = 'unified',
  path = null,
  normalizePath = null,
} = {}) {
  const diagnostics = [];
  if (!fm || typeof fm !== 'object' || !isMemoFlowFrontmatter(fm)) {
    return { ok: true, tracked: false, path: path || null, diagnostics };
  }

  const pushDiag = (field, code, severity, value, expected, message) => {
    diagnostics.push({ field, code, severity, value, expected, message });
  };

  // 1. Entity type
  if (fm.type !== undefined) {
    const t = typeof fm.type === 'string' ? fm.type.trim().toLowerCase() : '';
    if (!VALID_TYPES.has(t)) {
      pushDiag('type', 'INVALID_TYPE', 'error', fm.type, 'source | extract | card', `Unsupported MemoFlow type "${String(fm.type)}"`);
    }
  }

  // 2. Status
  if (fm.status !== undefined && fm.status !== null) {
    const s = typeof fm.status === 'string' ? fm.status.trim().toLowerCase() : '';
    if (VALID_UNIFIED_STATUSES.has(s)) {
      // valid
    } else if (LEGACY_STATUSES.has(s)) {
      if (mode === 'unified') {
        pushDiag('status', 'LEGACY_STATUS_IN_UNIFIED', 'warning', fm.status, 'active | done | dismissed', `Legacy status "${s}" requires migration in unified mode`);
      }
    } else {
      pushDiag('status', 'INVALID_STATUS', 'error', fm.status, 'active | done | dismissed', `Invalid status "${String(fm.status)}"`);
    }
  }

  // 3. Priority (1..100 integer)
  if (fm.priority !== undefined && fm.priority !== null && fm.priority !== '') {
    const num = typeof fm.priority === 'number' ? fm.priority : Number(fm.priority);
    if (typeof fm.priority === 'boolean' || !Number.isInteger(num) || num < 1 || num > 100) {
      pushDiag('priority', 'INVALID_PRIORITY', 'error', fm.priority, 'integer 1..100', `priority must be an integer between 1 and 100 (got ${JSON.stringify(fm.priority)})`);
    }
  }

  // 4. A-Factor (1.10..3.00 finite number)
  if (fm.a_factor !== undefined && fm.a_factor !== null && fm.a_factor !== '') {
    const num = Number(fm.a_factor);
    if (typeof fm.a_factor === 'boolean' || !Number.isFinite(num) || num < 1.1 || num > 3.0) {
      pushDiag('a_factor', 'INVALID_A_FACTOR', 'error', fm.a_factor, 'number 1.10..3.00', `a_factor must be between 1.10 and 3.00 (got ${JSON.stringify(fm.a_factor)})`);
    }
  }

  // 5. review_count (non-negative integer)
  if (fm.review_count !== undefined && fm.review_count !== null && fm.review_count !== '') {
    const num = Number(fm.review_count);
    if (typeof fm.review_count === 'boolean' || !Number.isInteger(num) || num < 0) {
      pushDiag('review_count', 'INVALID_REVIEW_COUNT', 'error', fm.review_count, 'integer >= 0', `review_count must be a non-negative integer`);
    }
  }

  // 6. MF-US-1 scheduling fields
  if (fm.mf_interval_days !== undefined && fm.mf_interval_days !== null && fm.mf_interval_days !== '') {
    const num = Number(fm.mf_interval_days);
    if (typeof fm.mf_interval_days === 'boolean' || !Number.isInteger(num) || num < 1 || num > 3650) {
      pushDiag('mf_interval_days', 'INVALID_INTERVAL_DAYS', 'error', fm.mf_interval_days, 'integer 1..3650', `mf_interval_days must be an integer in 1..3650`);
    }
  }

  if (fm.mf_ideal_due !== undefined && !isNullishYaml(fm.mf_ideal_due)) {
    if (!isIsoDate(String(fm.mf_ideal_due).trim())) {
      pushDiag('mf_ideal_due', 'INVALID_IDEAL_DUE', 'error', fm.mf_ideal_due, 'YYYY-MM-DD', `mf_ideal_due must be a valid YYYY-MM-DD date`);
    }
  }

  if (fm.mf_not_before !== undefined && !isNullishYaml(fm.mf_not_before)) {
    if (!isIsoDate(String(fm.mf_not_before).trim())) {
      pushDiag('mf_not_before', 'INVALID_NOT_BEFORE', 'error', fm.mf_not_before, 'YYYY-MM-DD | null', `mf_not_before must be null or a valid YYYY-MM-DD date`);
    }
  }

  if (fm.mf_revision !== undefined && fm.mf_revision !== null && fm.mf_revision !== '') {
    const num = Number(fm.mf_revision);
    if (typeof fm.mf_revision === 'boolean' || !Number.isInteger(num) || num < 0) {
      pushDiag('mf_revision', 'INVALID_REVISION', 'error', fm.mf_revision, 'integer >= 0', `mf_revision must be a non-negative integer`);
    }
  }

  if (fm.mf_scheduler_version !== undefined && fm.mf_scheduler_version !== null && fm.mf_scheduler_version !== '') {
    const num = Number(fm.mf_scheduler_version);
    if (num !== 1) {
      pushDiag('mf_scheduler_version', 'INVALID_SCHEDULER_VERSION', 'error', fm.mf_scheduler_version, '1', `Unsupported mf_scheduler_version "${String(fm.mf_scheduler_version)}"`);
    }
  }

  // 7. Identity UUID fields & immutable mf_id protection
  for (const idField of ['mf_id', 'mf_parent_id', 'mf_root_id']) {
    if (fm[idField] !== undefined && !isNullishYaml(fm[idField])) {
      if (typeof fm[idField] !== 'string' || !UUID_RE.test(fm[idField].trim())) {
        pushDiag(idField, 'INVALID_UUID', 'error', fm[idField], 'UUID v4 string', `${idField} must be a valid UUID string`);
      }
    }
  }

  if (previousFm && previousFm.mf_id && typeof previousFm.mf_id === 'string' && UUID_RE.test(previousFm.mf_id.trim())) {
    const prevId = previousFm.mf_id.trim().toLowerCase();
    const nextId = typeof fm.mf_id === 'string' ? fm.mf_id.trim().toLowerCase() : '';
    if (nextId !== prevId) {
      pushDiag('mf_id', 'IMMUTABLE_FIELD_CHANGED', 'error', fm.mf_id, previousFm.mf_id, 'mf_id is immutable and must not be edited externally');
    }
  }

  // 8. Read point & path fields
  for (const posField of ['read_point', 'total_pages', 'read_point_line']) {
    if (fm[posField] !== undefined && fm[posField] !== null && fm[posField] !== '') {
      const num = Number(fm[posField]);
      if (typeof fm[posField] === 'boolean' || !Number.isInteger(num) || num < 1) {
        pushDiag(posField, 'INVALID_READ_POINT', 'error', fm[posField], 'integer >= 1', `${posField} must be a positive integer`);
      }
    }
  }
  if (fm.read_point_seconds !== undefined && fm.read_point_seconds !== null && fm.read_point_seconds !== '') {
    const num = Number(fm.read_point_seconds);
    if (typeof fm.read_point_seconds === 'boolean' || !Number.isFinite(num) || num < 0) {
      pushDiag('read_point_seconds', 'INVALID_READ_POINT_SECONDS', 'error', fm.read_point_seconds, 'number >= 0', 'read_point_seconds must be a non-negative number');
    }
  }

  for (const pathField of VAULT_PATH_FIELDS) {
    const raw = fm[pathField];
    if (raw === undefined || isNullishYaml(raw)) continue;
    const str = String(raw).trim();
    if (ABS_PATH_RE.test(str)) {
      pushDiag(pathField, 'EXTERNAL_ABSOLUTE_PATH', 'warning', raw, 'vault-relative path', `${pathField} points outside the Vault; use a normalized Vault-relative path`);
    } else {
      const normalized = normalizeVaultPath(str, { normalizePath });
      if (normalized && normalized !== str && !str.startsWith('[[')) {
        pushDiag(pathField, 'UNNORMALIZED_PATH', 'warning', raw, normalized, `${pathField} is not normalized (expected "${normalized}")`);
      }
    }
  }

  // 9. Card aggregate projection fields (read-only projections)
  for (const intField of ['mf_card_count', 'mf_card_lapses', 'mf_card_reps']) {
    if (fm[intField] !== undefined && fm[intField] !== null && fm[intField] !== '') {
      const num = Number(fm[intField]);
      if (typeof fm[intField] === 'boolean' || !Number.isInteger(num) || num < 0) {
        pushDiag(intField, 'INVALID_CARD_PROJECTION', 'error', fm[intField], 'integer >= 0', `${intField} must be a non-negative integer`);
      }
    }
  }
  if (fm.mf_card_due !== undefined && !isNullishYaml(fm.mf_card_due)) {
    if (!isIsoDate(String(fm.mf_card_due).trim())) {
      pushDiag('mf_card_due', 'INVALID_CARD_PROJECTION', 'error', fm.mf_card_due, 'YYYY-MM-DD | null', 'mf_card_due must be null or a valid YYYY-MM-DD date');
    }
  }
  if (fm.mf_is_leech !== undefined && fm.mf_is_leech !== null) {
    if (typeof fm.mf_is_leech !== 'boolean') {
      pushDiag('mf_is_leech', 'INVALID_CARD_PROJECTION', 'error', fm.mf_is_leech, 'boolean', 'mf_is_leech must be a boolean');
    }
  }
  if (fm.mf_scheduler !== undefined && !isNullishYaml(fm.mf_scheduler)) {
    const s = String(fm.mf_scheduler).trim();
    if (!VALID_SCHEDULERS.has(s)) {
      pushDiag('mf_scheduler', 'INVALID_CARD_PROJECTION', 'error', fm.mf_scheduler, 'builtin-fsrs | spaced-repetition', `mf_scheduler must be builtin-fsrs or spaced-repetition`);
    }
  }

  if (previousFm && typeof previousFm === 'object') {
    for (const projField of CARD_PROJECTION_SET) {
      if (previousFm[projField] !== undefined && fm[projField] !== previousFm[projField]) {
        pushDiag(
          projField,
          'READONLY_PROJECTION_EDITED',
          'warning',
          fm[projField],
          previousFm[projField],
          `${projField} is a read-only MemoFlow projection and does not modify FSRS state`,
        );
      }
    }
  }

  const hasErrors = diagnostics.some(d => d.severity === 'error');
  return {
    ok: !hasErrors,
    tracked: true,
    path: path || null,
    diagnostics,
  };
}

function shallowCloneFm(fm) {
  if (!fm || typeof fm !== 'object') return null;
  const copy = {};
  for (const [k, v] of Object.entries(fm)) {
    if (k === 'position') continue;
    copy[k] = v;
  }
  return copy;
}

class ExternalEditGuard {
  constructor({
    app,
    modeProvider = () => 'unified',
    onDiagnostic = null,
    onValidEdit = null,
    normalizePath = null,
  } = {}) {
    this.app = app || null;
    this.modeProvider = typeof modeProvider === 'function' ? modeProvider : () => 'unified';
    this.onDiagnostic = typeof onDiagnostic === 'function' ? onDiagnostic : null;
    this.onValidEdit = typeof onValidEdit === 'function' ? onValidEdit : null;
    this._normalizePath = normalizePath || null;
    this._snapshots = new Map();
    this._diagnosticsByPath = new Map();
    this._suppressedPaths = new Set();
    this._attached = false;
  }

  _norm(raw) {
    return normalizeVaultPath(raw, { normalizePath: this._normalizePath });
  }

  // Allows MemoFlow's own projection writer to temporarily mark a path as
  // self-written so projection updates do not trigger false external-edit warnings.
  markInternalWrite(path, nextFm = null) {
    const key = this._norm(path);
    if (!key) return null;
    const prevSnapshot = this._snapshots.has(key) ? this._snapshots.get(key) : null;
    this._suppressedPaths.add(key);
    if (nextFm && typeof nextFm === 'object') {
      this._snapshots.set(key, shallowCloneFm(nextFm));
    }
    return prevSnapshot;
  }

  clearInternalWrite(path, restoreSnapshot = undefined) {
    const key = this._norm(path);
    if (!key) return;
    this._suppressedPaths.delete(key);
    if (restoreSnapshot !== undefined) {
      if (restoreSnapshot === null) this._snapshots.delete(key);
      else this._snapshots.set(key, shallowCloneFm(restoreSnapshot));
    }
  }

  seedSnapshot(path, fm) {
    const key = this._norm(path);
    if (!key || !fm || typeof fm !== 'object') return;
    this._snapshots.set(key, shallowCloneFm(fm));
  }

  inspectFile(file, cache = null) {
    if (!file || typeof file.path !== 'string') return null;
    if (file.extension && String(file.extension).toLowerCase() !== 'md') return null;
    const key = this._norm(file.path);
    if (!key) return null;

    const resolvedCache = cache || this.app?.metadataCache?.getFileCache?.(file) || null;
    const fm = resolvedCache?.frontmatter || null;

    if (this._suppressedPaths.has(key)) {
      this._suppressedPaths.delete(key);
      if (fm) this._snapshots.set(key, shallowCloneFm(fm));
      return { ok: true, tracked: isMemoFlowFrontmatter(fm), path: key, suppressed: true, diagnostics: [] };
    }

    const previousFm = this._snapshots.get(key) || null;
    const mode = this.modeProvider();
    const report = validateFrontmatterProperties(fm, {
      previousFm,
      mode,
      path: key,
      normalizePath: this._normalizePath,
    });

    if (!report.tracked) {
      this._diagnosticsByPath.delete(key);
      return report;
    }

    // Never silently overwrite the user's note!
    // Update snapshot only when valid (so immutable/corrupt edits keep surfacing against last good state).
    if (report.ok) {
      this._snapshots.set(key, shallowCloneFm(fm));
      if (report.diagnostics.length === 0) {
        this._diagnosticsByPath.delete(key);
      } else {
        this._diagnosticsByPath.set(key, report.diagnostics);
      }
      if (this.onValidEdit) this.onValidEdit({ file, path: key, frontmatter: fm, previousFm, report });
    } else {
      this._diagnosticsByPath.set(key, report.diagnostics);
    }

    if (report.diagnostics.length > 0 && this.onDiagnostic) {
      this.onDiagnostic({ file, path: key, frontmatter: fm, previousFm, report });
    }

    return report;
  }

  handleRename(file, oldPath) {
    const oldKey = this._norm(oldPath);
    const newKey = this._norm(file?.path);
    if (!oldKey || !newKey || oldKey === newKey) return;
    if (this._snapshots.has(oldKey)) {
      this._snapshots.set(newKey, this._snapshots.get(oldKey));
      this._snapshots.delete(oldKey);
    }
    if (this._diagnosticsByPath.has(oldKey)) {
      this._diagnosticsByPath.set(newKey, this._diagnosticsByPath.get(oldKey));
      this._diagnosticsByPath.delete(oldKey);
    }
  }

  handleDelete(file) {
    const key = this._norm(file?.path);
    if (!key) return;
    this._snapshots.delete(key);
    this._diagnosticsByPath.delete(key);
    this._suppressedPaths.delete(key);
  }

  getDiagnostics(path) {
    const key = this._norm(path);
    if (!key) return [];
    return (this._diagnosticsByPath.get(key) || []).slice();
  }

  listDiagnostics() {
    const out = [];
    for (const [path, diagnostics] of this._diagnosticsByPath.entries()) {
      if (diagnostics.length > 0) {
        out.push({ path, diagnostics: diagnostics.slice() });
      }
    }
    return out;
  }

  clearDiagnostics(path = null) {
    if (path == null) {
      this._diagnosticsByPath.clear();
      return;
    }
    const key = this._norm(path);
    if (key) this._diagnosticsByPath.delete(key);
  }

  attach(plugin) {
    if (this._attached || !this.app) return () => {};
    this._attached = true;
    const refs = [];
    const register = (emitter, event, handler) => {
      if (!emitter || typeof emitter.on !== 'function') return;
      const ref = emitter.on(event, handler);
      if (plugin && typeof plugin.registerEvent === 'function' && ref) {
        plugin.registerEvent(ref);
      } else if (ref && typeof emitter.offref === 'function') {
        refs.push({ emitter, ref });
      }
    };

    register(this.app.metadataCache, 'changed', (file, _data, cache) => {
      this.inspectFile(file, cache);
    });
    register(this.app.vault, 'rename', (file, oldPath) => {
      this.handleRename(file, oldPath);
    });
    register(this.app.vault, 'delete', file => {
      this.handleDelete(file);
    });

    return () => {
      this._attached = false;
      for (const { emitter, ref } of refs) {
        try { emitter.offref(ref); } catch { /* ignore */ }
      }
    };
  }
}

function createExternalEditGuard(options = {}) {
  return new ExternalEditGuard(options);
}

module.exports = {
  VALID_TYPES,
  VALID_UNIFIED_STATUSES,
  LEGACY_STATUSES,
  VAULT_PATH_FIELDS,
  isMemoFlowFrontmatter,
  validateFrontmatterProperties,
  ExternalEditGuard,
  createExternalEditGuard,
};

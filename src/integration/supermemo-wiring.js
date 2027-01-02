'use strict';

// Wave 4 Stage B host wiring for Agent 5 (SuperMemo advanced capabilities).
// Connects `createSuperMemoHostBridge` with Agent 1 (`EntityIdentityIndex`),
// Agent 2 (`CardScheduler` registry), and Obsidian's atomic vault / frontmatter APIs.
//
// Redlines enforced:
//   * MF-US-1 A7: Auto-postpone batch writes ONLY `mf_not_before` (administrative
//     postponement), never mutating `mf_ideal_due`, `mf_interval_days`, `mf_a_factor`,
//     or `mf_revision`.
//   * MF-US-1 R4: In `unified` / `shadow` mode, auto-policy is strictly preview-only
//     unless explicitly confirmed by the user with a matching `planHash`.
//   * Static gates: zero `.innerHTML`, zero `getFiles()`, zero `window.app`,
//     zero `this.app.plugins`, zero `getMarkdownFiles()`.

const { Notice } = require('obsidian');
const { createSuperMemoHostBridge } = require('../supermemo/host-wiring.js');
const { projectTopic, toQueueTopic } = require('./topic-projection.js');
const { AutoPolicyPreviewModal } = require('../views/auto-policy-modal.js');
const { sha256Hex } = require('../scheduling/migration-hash.js');
const { createBatchStore } = require('./batch-store.js');
const { frontmatterFromContent } = require('./host-async-storage.js');
const {
  buildMercyPreviewFromItems,
  confirmMercyPreview,
  applyMercyHost,
  undoMercyHost,
  describeMercyOutcome,
} = require('./mercy-host.js');
const {
  normalizeNotBefore,
  verifyTopicSnapshot,
} = require('./protected-topic-writer.js');
const {
  generateUuidV4,
  generateSubCardId,
  normalizeVaultPath,
} = require('../data/identity-index.js');

function createInMemoryBatchStore() {
  const records = new Map();
  const unfinished = new Set(['prepared', 'uncertain', 'partial', 'requires-manual-recovery']);
  return {
    key: 'memory-mercy-batches',
    async loadAll() {
      const out = {};
      for (const [id, rec] of records.entries()) out[id] = JSON.parse(JSON.stringify(rec));
      return out;
    },
    async saveBatch(record) {
      if (!record || typeof record.batchId !== 'string' || !record.batchId) {
        return { ok: false, code: 'E_BATCH_RECORD_INVALID' };
      }
      records.set(record.batchId, JSON.parse(JSON.stringify({ ...record, updatedAt: new Date().toISOString() })));
      return { ok: true, verified: true };
    },
    async getBatch(batchId) {
      const found = records.get(batchId);
      return found ? JSON.parse(JSON.stringify(found)) : null;
    },
    async listBatches({ kind = null, unfinishedOnly = false } = {}) {
      return [...records.values()]
        .filter(record => (kind ? record.kind === kind : true))
        .filter(record => (unfinishedOnly ? unfinished.has(record.status) : true))
        .map(record => JSON.parse(JSON.stringify(record)))
        .sort((left, right) => String(left.updatedAt || '').localeCompare(String(right.updatedAt || '')));
    },
    async latestBatch(kind) {
      const list = await this.listBatches({ kind });
      return list.length ? list[list.length - 1] : null;
    },
  };
}

function getSharedBatchStore(plugin) {
  if (plugin?.mfUs1BatchStore && typeof plugin.mfUs1BatchStore.saveBatch === 'function') {
    return plugin.mfUs1BatchStore;
  }
  if (plugin?.pluginData && typeof plugin.pluginData.reservedStore === 'function') {
    const store = createBatchStore({ coordinator: plugin.pluginData });
    plugin.mfUs1BatchStore = store;
    return store;
  }
  if (!plugin._fallbackMercyBatchStore) {
    plugin._fallbackMercyBatchStore = createInMemoryBatchStore();
  }
  return plugin._fallbackMercyBatchStore;
}

async function resolveTopicById(plugin, topicId, fallbackPath = null) {
  const vault = plugin?.app?.vault;
  if (!vault) return { ok: false, code: 'E_VAULT_UNAVAILABLE', file: null };
  if (typeof plugin?._mfUs1RefreshRows === 'function') plugin._mfUs1RefreshRows();

  const wanted = topicId ? String(topicId).toLowerCase() : null;
  if (wanted && typeof plugin?.getIRRows === 'function') {
    const matches = (plugin.getIRRows() || []).filter(row => (
      row && row.tfile && row.fm && typeof row.fm.mf_id === 'string' && row.fm.mf_id.toLowerCase() === wanted
    ));
    if (matches.length > 1) {
      return { ok: false, code: 'E_DUPLICATE_TOPIC_ID', file: null, paths: matches.map(m => m.tfile.path) };
    }
    if (matches.length === 1) {
      return { ok: true, file: matches[0].tfile };
    }
  }

  if (wanted && plugin?.identityIndex && typeof plugin.identityIndex.getPath === 'function') {
    const indexedPath = plugin.identityIndex.getPath(topicId);
    if (indexedPath) {
      const file = vault.getAbstractFileByPath?.(normalizeVaultPath(indexedPath));
      if (file) return { ok: true, file };
    }
  }

  if (wanted && plugin?.mfUs1HostStorage && typeof plugin.mfUs1HostStorage.readTopic === 'function') {
    try {
      const located = await plugin.mfUs1HostStorage.readTopic(topicId);
      if (located?.duplicates?.length) {
        return { ok: false, code: 'E_DUPLICATE_TOPIC_ID', file: null, paths: located.duplicates };
      }
      if (located?.entry?.file) {
        return { ok: true, file: located.entry.file };
      }
    } catch {
      // Fall through to fallback path (snapshot verification still checks mf_id).
    }
  }

  if (fallbackPath) {
    const file = vault.getAbstractFileByPath?.(normalizeVaultPath(fallbackPath));
    if (file) return { ok: true, file };
  }
  return { ok: false, code: 'E_TOPIC_NOT_FOUND', file: null };
}

async function readFrontmatterAndHash(plugin, file) {
  const vault = plugin?.app?.vault;
  let content = null;
  let hash = null;
  let fm = null;
  if (vault && typeof vault.read === 'function') {
    try {
      content = await vault.read(file);
      if (typeof content === 'string') {
        hash = sha256Hex(content);
        try {
          fm = frontmatterFromContent(content).frontmatter;
        } catch {
          fm = null;
        }
      }
    } catch {
      content = null;
      hash = null;
    }
  }
  if (!fm) {
    fm = plugin?.app?.metadataCache?.getFileCache?.(file)?.frontmatter || null;
  }
  return { content, hash, fm };
}

function hasPriorAppliedResult(batch, topicId) {
  const wanted = String(topicId || '').toLowerCase();
  return (Array.isArray(batch?.results) ? batch.results : []).some(result => (
    result && String(result.topicId || '').toLowerCase() === wanted && result.status === 'applied'
  ));
}

async function reconcileBatchBeforeRetry(plugin, batchStore, existingBatch) {
  const items = Array.isArray(existingBatch?.items) ? existingBatch.items : [];
  const reportItems = [];
  const blockedTopicIds = [];
  let appliedCount = 0;
  let conflictCount = 0;
  let unknownCount = 0;

  for (const item of items) {
    const resolved = await resolveTopicById(plugin, item.topicId, item.path);
    if (!resolved.ok || !resolved.file) {
      unknownCount += 1;
      if (item.topicId) blockedTopicIds.push(String(item.topicId).toLowerCase());
      reportItems.push({ topicId: item.topicId, path: item.path, basename: item.basename, state: 'unknown', reason: resolved.code || 'E_TOPIC_NOT_FOUND' });
      continue;
    }
    const { fm } = await readFrontmatterAndHash(plugin, resolved.file);
    if (!fm) {
      unknownCount += 1;
      if (item.topicId) blockedTopicIds.push(String(item.topicId).toLowerCase());
      reportItems.push({ topicId: item.topicId, path: resolved.file.path, basename: item.basename, state: 'unknown', reason: 'E_TOPIC_UNREADABLE' });
      continue;
    }
    const currentNb = normalizeNotBefore(fm.mf_not_before);
    const targetNb = normalizeNotBefore(item.notBefore);
    const priorApplied = hasPriorAppliedResult(existingBatch, item.topicId);
    if (currentNb === targetNb) {
      if (priorApplied) {
        appliedCount += 1;
        reportItems.push({ topicId: item.topicId, path: resolved.file.path, basename: item.basename, state: 'applied', reason: null });
      } else {
        unknownCount += 1;
        if (item.topicId) blockedTopicIds.push(String(item.topicId).toLowerCase());
        reportItems.push({ topicId: item.topicId, path: resolved.file.path, basename: item.basename, state: 'unknown', reason: 'E_NO_BATCH_EVIDENCE' });
      }
      continue;
    }
    const verdict = verifyTopicSnapshot(fm, {
      topicId: item.topicId,
      expectedStatus: item.status ?? 'active',
      expectedRevision: item.revisionBefore,
      expectedNotBefore: item.currentNotBefore,
      expectedIdealDue: item.idealDue,
      expectedPriority: item.priority,
      expectedEstimatedMinutes: item.estimatedMinutes,
    });
    if (verdict.ok) {
      reportItems.push({ topicId: item.topicId, path: resolved.file.path, basename: item.basename, state: 'pending', reason: null });
    } else {
      conflictCount += 1;
      if (item.topicId) blockedTopicIds.push(String(item.topicId).toLowerCase());
      reportItems.push({ topicId: item.topicId, path: resolved.file.path, basename: item.basename, state: 'conflict', reason: verdict.code });
    }
  }

  let status;
  if (conflictCount > 0 || unknownCount > 0) {
    status = appliedCount > 0 ? 'partial' : 'requires-manual-recovery';
  } else if (appliedCount === items.length && items.length > 0) {
    status = 'applied';
  } else if (appliedCount > 0) {
    status = 'partial';
  } else {
    status = existingBatch?.status === 'uncertain' ? 'uncertain' : 'prepared';
  }

  const recovery = {
    reason: (conflictCount > 0 || unknownCount > 0) ? 'E_BATCH_NEEDS_REVIEW' : null,
    items: reportItems,
    checkedAt: new Date().toISOString(),
  };
  await batchStore.saveBatch({
    ...existingBatch,
    status,
    recovery,
  });

  return {
    batchId: existingBatch.batchId,
    status,
    items: reportItems,
    blockedTopicIds,
    appliedCount,
    conflictCount,
    unknownCount,
  };
}

function makeConflictSentinel(verdict) {
  const err = new Error(verdict?.code || 'E_SNAPSHOT_CONFLICT');
  err.__mfConflict = true;
  err.code = verdict?.code || 'E_SNAPSHOT_CONFLICT';
  err.details = verdict || null;
  return err;
}

function isBatchUnfinishedForRetry(batch) {
  if (!batch) return false;
  if (batch.status === 'prepared' || batch.status === 'uncertain' || batch.status === 'requires-manual-recovery') {
    return true;
  }
  if (Array.isArray(batch.results) && batch.results.some(r => r && r.status === 'uncertain')) {
    return true;
  }
  return false;
}

function sanitizeNoteFilename(raw, fallback = 'MemoFlow Note') {
  const clean = String(raw || '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 96);
  return clean || fallback;
}

async function ensureFolder(vault, folderPath) {
  const clean = normalizeVaultPath(folderPath);
  if (!clean || !vault) return '';
  if (typeof vault.getAbstractFileByPath === 'function' && vault.getAbstractFileByPath(clean)) {
    return clean;
  }
  const parts = clean.split('/').filter(Boolean);
  let current = '';
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    const existing = typeof vault.getAbstractFileByPath === 'function'
      ? vault.getAbstractFileByPath(current)
      : null;
    if (!existing && typeof vault.createFolder === 'function') {
      try {
        await vault.createFolder(current);
      } catch {
        // Folder may already exist in concurrent calls.
      }
    }
  }
  return clean;
}

function allocateUniqueNotePath(vault, folder, baseTitle) {
  const dir = normalizeVaultPath(folder);
  const safeBase = sanitizeNoteFilename(baseTitle);
  const candidate = (suffix = '') => {
    const fileName = `${safeBase}${suffix}.md`;
    return dir ? `${dir}/${fileName}` : fileName;
  };
  if (typeof vault?.getAbstractFileByPath !== 'function') return candidate('');
  if (!vault.getAbstractFileByPath(candidate(''))) return candidate('');
  for (let i = 2; i <= 500; i += 1) {
    const next = candidate(` (${i})`);
    if (!vault.getAbstractFileByPath(next)) return next;
  }
  return candidate(`-${generateSubCardId(null, 6)}`);
}

function createSuperMemoIdentityAdapter(plugin) {
  return {
    mintUuid: () => generateUuidV4(),
    mintSubCardId: () => generateSubCardId(),
    resolveIdByPath: rawPath => {
      const idx = plugin?.identityIndex;
      if (idx && typeof idx.getId === 'function') {
        const hit = idx.getId(rawPath);
        if (hit) return hit;
      }
      const norm = normalizeVaultPath(rawPath);
      const file = norm ? plugin?.app?.vault?.getAbstractFileByPath?.(norm) : null;
      const fmId = file ? plugin?.app?.metadataCache?.getFileCache?.(file)?.frontmatter?.mf_id : null;
      return typeof fmId === 'string' && fmId.trim() ? fmId.trim().toLowerCase() : null;
    },
    register: (id, filePath, meta = {}) => {
      if (plugin?.identityIndex && typeof plugin.identityIndex.register === 'function') {
        return plugin.identityIndex.register({
          id,
          path: filePath,
          type: meta.type || null,
          parentId: meta.parentId || null,
          rootId: meta.rootId || null,
        });
      }
      return { ok: true, id, path: filePath };
    },
  };
}

function createSuperMemoVaultWriter(plugin) {
  return {
    async createNote({ title = null, folder = null, content = '', frontmatter = null } = {}) {
      const vault = plugin?.app?.vault;
      if (!vault || typeof vault.create !== 'function') {
        throw new Error('Obsidian vault.create is unavailable');
      }
      const type = frontmatter?.type || 'extract';
      const defaultFolder = type === 'card'
        ? (typeof plugin?.cardsFolder === 'function' ? plugin.cardsFolder() : (plugin?.settings?.paths?.cards || 'Sources/Incremental Reading/Cards'))
        : (type === 'source'
          ? (typeof plugin?.sourcesFolder === 'function' ? plugin.sourcesFolder() : (plugin?.settings?.paths?.sources || 'Sources/Incremental Reading/Sources'))
          : (typeof plugin?.extractsFolder === 'function' ? plugin.extractsFolder() : (plugin?.settings?.paths?.extracts || 'Sources/Incremental Reading/Extracts')));
      const targetFolder = await ensureFolder(vault, folder || defaultFolder);
      const targetPath = allocateUniqueNotePath(vault, targetFolder, title || `MemoFlow ${type}`);
      const file = await vault.create(targetPath, String(content || ''));
      if (frontmatter?.mf_id && plugin?.identityIndex?.register) {
        plugin.identityIndex.register({
          id: frontmatter.mf_id,
          path: file?.path || targetPath,
          type,
          parentId: frontmatter.mf_parent_id ?? null,
          rootId: frontmatter.mf_root_id ?? null,
        });
      }
      if (typeof plugin?._invalidateIRCollection === 'function') {
        plugin._invalidateIRCollection(true);
      }
      return { ok: true, path: file?.path || targetPath, file };
    },

    async patchFrontmatter({ file = null, filePath = null, patch = {}, removeKeys = [] } = {}) {
      const targetFile = file
        || (filePath ? plugin?.app?.vault?.getAbstractFileByPath?.(normalizeVaultPath(filePath)) : null);
      if (!targetFile) {
        return { ok: false, code: 'E_FILE_NOT_FOUND', path: filePath || null };
      }
      if (!plugin?.app?.fileManager?.processFrontMatter) {
        throw new Error('Obsidian fileManager.processFrontMatter is unavailable');
      }
      await plugin.app.fileManager.processFrontMatter(targetFile, fm => {
        for (const [key, value] of Object.entries(patch || {})) {
          if (value === undefined) {
            delete fm[key];
          } else {
            fm[key] = value;
          }
        }
        for (const key of Array.isArray(removeKeys) ? removeKeys : []) {
          delete fm[key];
        }
      });
      if (typeof plugin?._invalidateIRCollection === 'function') {
        plugin._invalidateIRCollection(false);
      }
      return { ok: true, path: targetFile.path };
    },

    // MF-US-1 A7 compliant: administrative postponement writes ONLY `mf_not_before`
    // and never mutates `mf_ideal_due`, `mf_interval_days`, `mf_a_factor`, or `mf_revision`.
    // Shares preview -> confirm -> batch store -> snapshot verify -> protected undo
    // with normal Mercy (`mercy-host.js`).
    async applyMercyBatch({ batchId, planHash, today = null, windowDays = 7, items = [], rollbackEntries = [] } = {}) {
      const vault = plugin?.app?.vault;
      const fmApi = plugin?.app?.fileManager;
      if (!vault || !fmApi || typeof fmApi.processFrontMatter !== 'function') {
        throw new Error('Obsidian fileManager.processFrontMatter is unavailable');
      }
      const effectiveToday = today
        || (typeof plugin?._fsrsTodayIso === 'function' ? plugin._fsrsTodayIso(new Date()) : new Date().toISOString().slice(0, 10));
      const effectiveBatchId = batchId || `auto-postpone-${effectiveToday}`;
      const batchStore = getSharedBatchStore(plugin);

      const preview = buildMercyPreviewFromItems({
        batchId: effectiveBatchId,
        today: effectiveToday,
        windowDays,
        items,
      });

      const existing = typeof batchStore.getBatch === 'function'
        ? await batchStore.getBatch(preview.batchId)
        : null;
      if (isBatchUnfinishedForRetry(existing)) {
        const reconciled = await reconcileBatchBeforeRetry(plugin, batchStore, existing);
        return {
          ok: false,
          code: 'E_BATCH_RECONCILE_REQUIRED',
          batchId: preview.batchId,
          planHash: planHash || null,
          status: 'uncertain',
          reconciled,
          appliedCount: 0,
          skippedCount: preview.items.length,
          conflictCount: reconciled.conflictCount,
          uncertainCount: reconciled.unknownCount,
          applied: [],
          skipped: [],
          conflicts: reconciled.items.filter(i => i.state === 'conflict' || i.state === 'unknown'),
          results: reconciled.items,
          rollbackEntries: Array.isArray(rollbackEntries) ? rollbackEntries : [],
          durable: true,
          message: '检测到上次批次存在未确认写入结果，已完成只读对账；未直接整批重试，请核对后重建预览。',
        };
      }

      const confirmation = confirmMercyPreview(preview);
      const applied = [];
      const skipped = [];
      const conflicts = [];
      const appliedEvidence = new Map();

      const outcome = await applyMercyHost({
        preview,
        confirmation,
        today: effectiveToday,
        store: {
          save: record => batchStore.saveBatch({
            kind: 'MERCY',
            sourceKind: 'auto-postpone',
            planHash: planHash || null,
            ...record,
          }),
        },
        applyItem: async item => {
          if (!item.notBefore) {
            skipped.push({ stableId: item.topicId || null, path: item.path, reason: 'FILE_OR_DATE_MISSING' });
            return { status: 'conflict', reason: 'FILE_OR_DATE_MISSING' };
          }
          const resolved = await resolveTopicById(plugin, item.topicId, item.path);
          if (!resolved.ok || !resolved.file) {
            const code = resolved.code || 'E_TOPIC_NOT_FOUND';
            conflicts.push({
              topicId: item.topicId,
              stableId: item.topicId,
              path: item.path,
              basename: item.basename,
              reason: code,
            });
            skipped.push({ stableId: item.topicId || null, path: item.path, reason: code });
            return { status: 'conflict', reason: code };
          }
          const file = resolved.file;
          let preRevision = item.revisionBefore;
          try {
            await fmApi.processFrontMatter(file, fm => {
              const verdict = verifyTopicSnapshot(fm, {
                topicId: item.topicId,
                expectedStatus: item.status ?? 'active',
                expectedRevision: item.revisionBefore,
                expectedNotBefore: item.currentNotBefore,
                expectedIdealDue: item.idealDue,
                expectedPriority: item.priority,
                expectedEstimatedMinutes: item.estimatedMinutes,
                nextNotBefore: item.notBefore,
                forbidMoveEarlier: true,
              });
              if (!verdict.ok) {
                throw makeConflictSentinel(verdict);
              }
              const rawRev = fm.mf_revision;
              const numRev = Number.isInteger(rawRev)
                ? rawRev
                : (typeof rawRev === 'string' && /^\d+$/.test(rawRev.trim()) ? Number(rawRev.trim()) : null);
              if (Number.isInteger(numRev)) preRevision = numRev;
              fm.mf_not_before = item.notBefore;
            });
          } catch (error) {
            if (error && error.__mfConflict) {
              conflicts.push({
                topicId: item.topicId,
                stableId: item.topicId,
                path: file.path,
                basename: item.basename,
                reason: error.code,
                details: error.details,
              });
              skipped.push({ stableId: item.topicId || null, path: file.path, reason: error.code });
              return { status: 'conflict', reason: error.code };
            }
            const reason = (error && error.code) || 'E_WRITE_UNCERTAIN';
            return { status: 'uncertain', reason };
          }

          // Read-back verification against real persisted bytes/frontmatter.
          const readBack = await readFrontmatterAndHash(plugin, file);
          const afterNb = readBack.fm ? normalizeNotBefore(readBack.fm.mf_not_before) : undefined;
          if (!readBack.fm || afterNb !== normalizeNotBefore(item.notBefore)) {
            return { status: 'uncertain', reason: 'E_WRITE_UNVERIFIED' };
          }
          const rawAfterRev = readBack.fm.mf_revision;
          const afterRev = Number.isInteger(rawAfterRev)
            ? rawAfterRev
            : (typeof rawAfterRev === 'string' && /^\d+$/.test(rawAfterRev.trim()) ? Number(rawAfterRev.trim()) : preRevision);

          applied.push({
            stableId: item.topicId || null,
            topicId: item.topicId || null,
            path: file.path,
            previousNotBefore: item.currentNotBefore ?? null,
            nextNotBefore: item.notBefore,
          });
          if (item.topicId) {
            appliedEvidence.set(String(item.topicId).toLowerCase(), {
              topicId: item.topicId,
              revision: Number.isInteger(afterRev) ? afterRev : 0,
              afterHash: readBack.hash || null,
              appliedNotBefore: item.notBefore,
              previousNotBefore: item.currentNotBefore ?? null,
              bumpRevision: false,
            });
          }
          return { status: 'applied', revision: afterRev, afterHash: readBack.hash || null };
        },
      });

      let revisionEvidencePersisted = true;
      if (appliedEvidence.size > 0 && typeof batchStore.getBatch === 'function') {
        const stored = await batchStore.getBatch(outcome.batchId);
        if (stored) {
          const saved = await batchStore.saveBatch({
            ...stored,
            revisions: [...appliedEvidence.values()],
          });
          revisionEvidencePersisted = Boolean(saved && saved.ok);
        } else {
          revisionEvidencePersisted = false;
        }
      }

      if (applied.length > 0 && typeof plugin?._invalidateIRCollection === 'function') {
        plugin._invalidateIRCollection(false);
      }

      const report = describeMercyOutcome(outcome);
      return {
        ok: outcome.status !== 'failed' || outcome.counts.conflict > 0,
        batchId: outcome.batchId,
        planHash: planHash || null,
        previewDigest: outcome.previewDigest,
        status: outcome.status,
        counts: outcome.counts,
        total: outcome.total,
        results: outcome.results,
        appliedCount: outcome.counts.applied,
        skippedCount: skipped.length,
        conflictCount: outcome.counts.conflict,
        uncertainCount: outcome.counts.uncertain,
        applied,
        skipped,
        conflicts,
        rollbackEntries: Array.isArray(rollbackEntries) ? rollbackEntries : [],
        durable: outcome.durable,
        revisionEvidencePersisted,
        message: report.message,
        nonAtomic: report.nonAtomic,
      };
    },

    async undoMercyBatch({ batchId = null } = {}) {
      const vault = plugin?.app?.vault;
      const fmApi = plugin?.app?.fileManager;
      if (!vault || !fmApi || typeof fmApi.processFrontMatter !== 'function') {
        throw new Error('Obsidian fileManager.processFrontMatter is unavailable');
      }
      const batchStore = getSharedBatchStore(plugin);
      const batch = batchId
        ? await batchStore.getBatch(batchId)
        : await batchStore.latestBatch('MERCY');
      if (!batch || !Array.isArray(batch.results) || !Array.isArray(batch.items)) {
        return { ok: false, status: 'blocked', reason: 'E_NO_MERCY_BATCH', message: '没有可撤销的延期批次记录。' };
      }
      const evidenceByTopic = new Map(
        (Array.isArray(batch.revisions) ? batch.revisions : [])
          .filter(entry => entry && entry.topicId && Number.isInteger(entry.revision))
          .map(entry => [String(entry.topicId).toLowerCase(), entry]),
      );
      if (!evidenceByTopic.size) {
        return { ok: false, status: 'blocked', reason: 'E_UNDO_EVIDENCE_MISSING', message: '该批次缺少写入 Revision 证据，无法安全撤销。' };
      }

      let confirmation;
      try {
        confirmation = confirmMercyPreview({
          batchId: batch.batchId,
          previewDigest: batch.previewDigest,
          today: batch.today,
          windowDays: batch.windowDays,
          items: batch.items,
        });
      } catch (error) {
        return { ok: false, status: 'blocked', reason: error?.code || 'E_PREVIEW_INTEGRITY', message: error?.message || '批次凭证无效。' };
      }

      const outcome = await undoMercyHost({
        batch,
        confirmation,
        undoItem: async item => {
          const ev = evidenceByTopic.get(String(item.topicId || '').toLowerCase());
          if (!ev) return { status: 'conflict', reason: 'E_UNDO_EVIDENCE_MISSING' };
          const resolved = await resolveTopicById(plugin, item.topicId, item.path);
          if (!resolved.ok || !resolved.file) {
            return { status: 'conflict', reason: resolved.code || 'E_TOPIC_NOT_FOUND' };
          }
          const file = resolved.file;
          if (ev.afterHash) {
            const current = await readFrontmatterAndHash(plugin, file);
            if (current.hash && current.hash !== ev.afterHash) {
              return { status: 'conflict', reason: 'E_EXTERNAL_EDIT' };
            }
          }
          try {
            await fmApi.processFrontMatter(file, fm => {
              const verdict = verifyTopicSnapshot(fm, {
                topicId: item.topicId,
                expectedStatus: item.status ?? 'active',
                expectedRevision: ev.revision,
                expectedNotBefore: item.notBefore,
                expectedIdealDue: item.idealDue,
                expectedPriority: item.priority,
                expectedEstimatedMinutes: item.estimatedMinutes,
              });
              if (!verdict.ok) {
                throw makeConflictSentinel(verdict);
              }
              fm.mf_not_before = item.currentNotBefore ?? null;
            });
          } catch (error) {
            if (error && error.__mfConflict) {
              return { status: 'conflict', reason: error.code };
            }
            return { status: 'uncertain', reason: (error && error.code) || 'E_WRITE_UNCERTAIN' };
          }

          const readBack = await readFrontmatterAndHash(plugin, file);
          const afterNb = readBack.fm ? normalizeNotBefore(readBack.fm.mf_not_before) : undefined;
          if (!readBack.fm || afterNb !== normalizeNotBefore(item.currentNotBefore)) {
            return { status: 'uncertain', reason: 'E_WRITE_UNVERIFIED' };
          }
          return { status: 'applied', restored: item.currentNotBefore ?? null };
        },
      });

      if (outcome.counts.applied > 0 && typeof plugin?._invalidateIRCollection === 'function') {
        plugin._invalidateIRCollection(false);
      }
      const report = describeMercyOutcome(outcome);
      return {
        ...outcome,
        ok: outcome.status !== 'failed',
        message: report.message,
        nonAtomic: report.nonAtomic,
      };
    },
  };
}

function attachSuperMemoWiring(plugin) {
  if (!plugin) return null;

  const identityAdapter = createSuperMemoIdentityAdapter(plugin);
  const vaultWriter = createSuperMemoVaultWriter(plugin);

  const bridge = createSuperMemoHostBridge({
    identityIndex: identityAdapter,
    schedulerRegistry: {
      getActive: () => plugin.getActiveCardScheduler?.() || null,
      getActiveId: () => plugin.getCardSchedulerRegistry?.().getActiveId?.() || 'builtin-fsrs',
    },
    vaultWriter,
    getMode: () => (typeof plugin._mfUs1EffectiveMode === 'function' ? plugin._mfUs1EffectiveMode() : 'unified'),
    getToday: () => (typeof plugin._fsrsTodayIso === 'function'
      ? plugin._fsrsTodayIso(new Date())
      : new Date().toISOString().slice(0, 10)),
    getSettings: () => plugin.settings || {},
  });

  plugin._superMemoBridge = bridge;
  plugin._superMemoVaultWriter = vaultWriter;
  plugin.getSuperMemoBridge = () => bridge;

  plugin.scheduleExtract = async (input = {}) => {
    const active = input.parentFile || plugin.app?.workspace?.getActiveFile?.() || null;
    const activeFm = active ? plugin.app?.metadataCache?.getFileCache?.(active)?.frontmatter : null;
    return bridge.executeScheduleExtract({
      parentPath: input.parentPath || active?.path || null,
      parentTitle: input.parentTitle || active?.basename || null,
      sourceTitle: input.sourceTitle || (activeFm?.source
        ? String(activeFm.source).replace(/^\[\[|\]\]$/g, '').split('|')[0]
        : active?.basename || null),
      ...input,
    });
  };

  plugin.scheduleCloze = async (input = {}) => {
    const active = input.parentFile || plugin.app?.workspace?.getActiveFile?.() || null;
    const activeFm = active ? plugin.app?.metadataCache?.getFileCache?.(active)?.frontmatter : null;
    const res = await bridge.executeScheduleCloze({
      parentPath: input.parentPath || active?.path || null,
      parentTitle: input.parentTitle || active?.basename || null,
      sourceTitle: input.sourceTitle || (activeFm?.source
        ? String(activeFm.source).replace(/^\[\[|\]\]$/g, '').split('|')[0]
        : active?.basename || null),
      deckTag: input.deckTag || plugin.settings?.spaced_repetition?.flashcardTag || 'flashcards/incremental-reading',
      ...input,
    });
    if (res?.ok && res.applied && res.writeResult?.file && typeof plugin.syncCardNoteProjection === 'function') {
      void Promise.resolve(plugin.syncCardNoteProjection(res.writeResult.file)).catch(() => {});
    }
    return res;
  };

  plugin.createTaskExtract = async (input = {}) => {
    const today = typeof plugin._fsrsTodayIso === 'function'
      ? plugin._fsrsTodayIso(new Date())
      : new Date().toISOString().slice(0, 10);
    const mfId = input.mfId || identityAdapter.mintUuid();
    const mfParentId = input.mfParentId || (input.parentPath ? identityAdapter.resolveIdByPath(input.parentPath) : null);
    const mfRootId = input.mfRootId || (input.sourcePath ? identityAdapter.resolveIdByPath(input.sourcePath) : mfParentId);
    const plan = bridge.taskExtract.planTaskExtract({
      ...input,
      today: input.today || today,
      mfId,
      mfParentId,
      mfRootId,
    });
    if (!plan.ok) return plan;
    const writeResult = await vaultWriter.createNote({
      title: input.title || 'Task Extract',
      folder: input.folder || null,
      content: plan.content,
      frontmatter: plan.frontmatter,
    });
    return { ok: true, applied: true, plan, writeResult };
  };

  plugin.ignoreTopicOrExtract = async ({ file = null, reason = '', today = null, removeFromQueue = true } = {}) => {
    const targetFile = file || plugin.app?.workspace?.getActiveFile?.() || null;
    if (!targetFile) return { ok: false, code: 'E_NO_ACTIVE_FILE', message: '没有当前活动笔记。' };
    const fm = plugin.app?.metadataCache?.getFileCache?.(targetFile)?.frontmatter || {};
    const effectiveToday = today || (typeof plugin._fsrsTodayIso === 'function' ? plugin._fsrsTodayIso(new Date()) : new Date().toISOString().slice(0, 10));
    const plan = bridge.ignoreAction.planIgnoreExtract(fm, {
      reason,
      today: effectiveToday,
      removeFromQueue,
    });
    if (!plan.ok) return plan;
    if (plan.noop) {
      return { ok: true, applied: false, noop: true, plan };
    }
    const writeResult = await vaultWriter.patchFrontmatter({
      file: targetFile,
      patch: plan.patch || {},
      removeKeys: plan.removeKeys || [],
    });
    return { ok: true, applied: true, plan, writeResult };
  };

  // Step 3.5: inverse of ignoreTopicOrExtract. Uses mf_ignored_prev_status to
  // restore the pre-ignore status and removes every ignore marker via the
  // existing pure planner (planRestoreIgnored).
  plugin.restoreIgnoredExtract = async ({ file = null, restoreStatus = null, restoreIdealDue = null } = {}) => {
    let targetFile = file || plugin.app?.workspace?.getActiveFile?.() || null;
    if (!targetFile) return { ok: false, code: 'E_NO_ACTIVE_FILE', message: '没有当前活动笔记。' };
    let fm = plugin.app?.metadataCache?.getFileCache?.(targetFile)?.frontmatter || {};
    if (!bridge.ignoreAction.isIgnoredExtract(fm)) {
      const rows = typeof plugin.getIRRows === 'function' ? plugin.getIRRows() : [];
      const ignored = rows.filter(row => bridge.ignoreAction.isIgnoredExtract(row?.fm));
      if (ignored.length === 1) {
        targetFile = ignored[0].tfile;
        fm = ignored[0].fm;
      } else if (ignored.length > 1) {
        return { ok: false, code: 'E_MULTIPLE_IGNORED', message: `有 ${ignored.length} 条已忽略摘录；请先打开要恢复的笔记，再运行本命令。` };
      } else {
        return { ok: false, code: 'E_NOT_IGNORED', message: '当前条目并非忽略状态，无法执行恢复。' };
      }
    }
    const plan = bridge.ignoreAction.planRestoreIgnored(fm, { restoreStatus, restoreIdealDue });
    if (!plan.ok) return plan;
    const writeResult = await vaultWriter.patchFrontmatter({
      file: targetFile,
      patch: plan.patch || {},
      removeKeys: plan.removeKeys || [],
    });
    if (typeof plugin._invalidateIRCollection === 'function') plugin._invalidateIRCollection(true);
    return { ok: true, applied: true, plan, writeResult };
  };

  plugin.formatHighlightWithStyle = (text, styleId = null) => {
    const resolvedStyleId = styleId || plugin.settings?.supermemo?.highlight_style || undefined;
    const customPresets = plugin.settings?.supermemo?.custom_highlight_presets || [];
    return bridge.highlightStyles.wrapHighlightMarkup(text, resolvedStyleId, { customPresets });
  };

  plugin.createIncrementalWritingDraft = async (input = {}) => {
    const today = typeof plugin._fsrsTodayIso === 'function'
      ? plugin._fsrsTodayIso(new Date())
      : new Date().toISOString().slice(0, 10);
    const mfId = input.mfId || identityAdapter.mintUuid();
    const mfParentId = input.mfParentId || (input.parentPath ? identityAdapter.resolveIdByPath(input.parentPath) : null);
    const mfRootId = input.mfRootId || (input.sourcePath ? identityAdapter.resolveIdByPath(input.sourcePath) : mfParentId);
    const isOutline = input.kind === 'outline';
    const plan = isOutline
      ? bridge.incrementalWriting.planWritingOutline({ ...input, today: input.today || today, mfId })
      : bridge.incrementalWriting.planDraftSection({ ...input, today: input.today || today, mfId, mfParentId, mfRootId });
    if (!plan.ok) return plan;
    const noteContent = isOutline ? plan.outline?.content : plan.content;
    const noteFrontmatter = isOutline ? plan.outline?.frontmatter : plan.frontmatter;
    const writeResult = await vaultWriter.createNote({
      title: input.title || input.projectTitle || 'Incremental Writing Draft',
      folder: input.folder || null,
      content: noteContent,
      frontmatter: noteFrontmatter,
    });
    return { ok: true, applied: true, plan, writeResult };
  };

  plugin.previewAutoOverloadPolicy = (options = {}) => {
    const mode = options.mode || (typeof plugin._mfUs1EffectiveMode === 'function' ? plugin._mfUs1EffectiveMode() : 'unified');
    const today = options.today || (typeof plugin._fsrsTodayIso === 'function' ? plugin._fsrsTodayIso(new Date()) : new Date().toISOString().slice(0, 10));
    const protectTopPriority = options.protectTopPriority ?? 20;
    const metaById = new Map();
    let topics;
    if (Array.isArray(options.topics)) {
      topics = options.topics;
    } else if (Array.isArray(options.items)) {
      topics = options.items;
    } else {
      const rows = typeof plugin.getIRRows === 'function' ? plugin.getIRRows() : [];
      topics = [];
      for (const row of rows) {
        const projected = projectTopic(row, { mode });
        if (!projected?.writable || projected.status !== 'active') continue;
        const topic = toQueueTopic(projected);
        if (!topic) continue;
        const est = Number(row?.fm?.estimated_minutes);
        if (Number.isFinite(est) && est > 0) topic.estimated_minutes = est;
        topics.push(topic);
        const stableId = topic.mf_id || topic.stableId || topic.stable_id;
        if (stableId) {
          metaById.set(String(stableId).toLowerCase(), {
            path: projected.path || row?.tfile?.path || null,
            title: projected.basename || row?.tfile?.basename || null,
          });
        }
      }
    }
    const plan = bridge.autoPolicy.planAutoPostpone(topics, {
      today,
      mode,
      windowDays: options.windowDays ?? 7,
      dailyBudgetMinutes: options.dailyBudgetMinutes ?? plugin.settings?.queueConfig?.dailyBudgetMinutes ?? 30,
      maxOverdueCount: options.maxOverdueCount ?? null,
      maxOverdueMinutes: options.maxOverdueMinutes ?? null,
      protectTopPriority,
      batchId: options.batchId ?? null,
      forcePreview: options.forcePreview !== false,
      executeSilently: Boolean(options.executeSilently),
    });
    if (plan && plan.ok) {
      plan.protectTopPriority = protectTopPriority;
      const enrichList = list => {
        if (!Array.isArray(list)) return;
        for (const entry of list) {
          if (!entry || !entry.stableId) continue;
          const idKey = String(entry.stableId).toLowerCase();
          const meta = metaById.get(idKey);
          const resolvedPath = entry.path || meta?.path || plugin.identityIndex?.getPath?.(entry.stableId) || null;
          if (resolvedPath && !entry.path) entry.path = resolvedPath;
          if (!entry.title) {
            if (meta?.title) {
              entry.title = meta.title;
            } else if (resolvedPath) {
              const base = String(resolvedPath).split('/').pop() || resolvedPath;
              entry.title = base.replace(/\.md$/i, '');
            }
          }
        }
      };
      enrichList(plan.postponedItems);
      enrichList(plan.protectedItems);
      enrichList(plan.keptTodayItems);
    }
    return plan;
  };

  plugin.openAutoPolicyPreviewModal = (options = {}) => {
    const windowDays = options.windowDays ?? 7;
    const buildPlan = days => plugin.previewAutoOverloadPolicy({
      ...options,
      windowDays: days,
      forcePreview: true,
    });
    const modal = new AutoPolicyPreviewModal(plugin.app, {
      plugin,
      windowDays,
      initialPlan: buildPlan(windowDays),
      buildPlan,
      onConfirm: async plan => {
        const res = await plugin.applyConfirmedAutoOverloadPolicy(plan, {
          confirmed: true,
          confirmedPlanHash: plan.planHash,
          confirmedBatchId: plan.batchId,
        });
        if (typeof plugin._invalidateIRCollection === 'function') plugin._invalidateIRCollection(true);
        plugin._scheduleStatusBarRefresh?.(0);
        if (!res?.ok) return res;
        const result = res.result || {};
        const count = result.appliedCount ?? 0;
        const conflictCount = result.conflictCount ?? result.counts?.conflict ?? 0;
        const uncertainCount = result.uncertainCount ?? result.counts?.uncertain ?? 0;
        if (conflictCount > 0 || uncertainCount > 0 || result.status === 'partial' || result.status === 'uncertain' || result.status === 'failed') {
          new Notice(
            `自动过载延期结果：已应用 ${count} 项，冲突 ${conflictCount} 项，未确认 ${uncertainCount} 项。已变动项已跳过，请查看冲突并重建预览。`,
            12000,
          );
          return res;
        }
        new Notice(`已应用自动过载延期方案：${count} 项已更新 mf_not_before（原间隔与 A-Factor 未改动）。`, 7000);
        return res;
      },
    });
    modal.open();
    return modal;
  };

  plugin.applyConfirmedAutoOverloadPolicy = async (plan, confirmation = {}) => (
    bridge.applyConfirmedAutoPostpone(plan, confirmation)
  );

  plugin.undoLastAutoOverloadPolicy = async (options = {}) => (
    vaultWriter.undoMercyBatch(options)
  );

  plugin.reconcileAutoOverloadBatch = async batchId => {
    const batchStore = getSharedBatchStore(plugin);
    const existing = batchId
      ? await batchStore.getBatch(batchId)
      : await batchStore.latestBatch('MERCY');
    if (!existing) return { ok: false, code: 'E_NO_MERCY_BATCH', message: '没有可对账的延期批次记录。' };
    return { ok: true, reconciled: await reconcileBatchBeforeRetry(plugin, batchStore, existing) };
  };

  // Register lightweight SuperMemo commands when running inside Obsidian host.
  if (typeof plugin.addCommand === 'function') {
    plugin.addCommand({
      id: 'memoflow-ignore-topic',
      name: '忽略当前摘录（保留笔记、移出队列）',
      callback: async () => {
        const res = await plugin.ignoreTopicOrExtract();
        if (res?.ok) new Notice('已忽略当前摘录（已移出复习队列，笔记保留）。');
        else if (res?.message) new Notice(res.message);
      },
    });
    plugin.addCommand({
      id: 'memoflow-restore-ignored-extract',
      name: '恢复已忽略摘录',
      callback: async () => {
        const res = await plugin.restoreIgnoredExtract();
        if (res?.ok && res.applied) {
          new Notice(`已恢复已忽略摘录（status=${res.plan?.restoredStatus || 'active'}）。`);
        } else if (res?.message) {
          new Notice(res.message);
        }
      },
    });
    plugin.addCommand({
      id: 'memoflow-auto-policy-preview',
      name: '预览自动过载延期方案（Auto-policy，仅预览不静默执行）',
      callback: () => {
        plugin.openAutoPolicyPreviewModal();
      },
    });
  }

  return { bridge, vaultWriter, identityAdapter };
}

module.exports = {
  attachSuperMemoWiring,
  createSuperMemoIdentityAdapter,
  createSuperMemoVaultWriter,
};

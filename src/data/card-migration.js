'use strict';

// Controlled Card Note & FSRS Store Migration (ARCH-01).
//
// Migrates legacy Card notes (`type: card`) to:
//   1. Persistent lowercase UUIDv4 `mf_id` (plus `mf_parent_id` / `mf_root_id` when
//      the parent Topic's `mf_id` can be resolved unambiguously) — strictly add-only.
//   2. Lightweight sub-card anchors `<!--mf-cid:<8+hex>-->` on every parsed card block
//      so reordering sub-cards or renaming/moving the file never loses or swaps state.
//   3. `settings.fsrs_store` keys migrated from legacy `${filePath}#${key}` to stable
//      `cardUid = `${noteMfId}::${subCardId}``, preserving every FSRS state field verbatim.
//
// Safety guarantees:
//   * Read-only preview never modifies files or settings.
//   * Unrecognized card syntax is flagged as `manual-review` with diagnostics, never silently rewritten.
//   * Full backup (note bytes + SHA-256 hashes + full fsrs_store snapshot) is saved BEFORE any write.
//   * Per-file writes use atomic `processFile` (`vault.process`) with SHA-256 pre-check INSIDE callback.
//   * Write or store-save failure triggers automatic rollback of already-applied files in the batch
//     so a failed migration leaves ZERO half-written state.
//   * Rollback skips any file or card state modified after migration (conflict protection).

const treeCore = require('../../tree-core.js');
const { mergeFrontmatter, parseFrontmatter, assertAddOnly } = require('../scheduling/migration-frontmatter.js');
const { sha256Hex, hashObject } = require('../scheduling/migration-hash.js');
const {
  normalizeVaultPath,
  normalizeUuid,
  isValidUuid,
  generateUuidV4,
  generateSubCardId,
  formatCardUid,
} = require('./identity-index.js');
const {
  parseCardNoteWithDiagnostics,
  injectMissingCardAnchors,
} = require('../fsrs/card-parser.js');
const { resolveCardIdentifiers } = require('./card.js');

const CARD_PLAN_KIND = 'mf-card-migration-plan';
const CARD_BACKUP_KIND = 'mf-card-migration-backup';

function cloneJson(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function stateHashOf(state) {
  return sha256Hex(JSON.stringify(state ?? null));
}

function buildParentLookup(topicSnapshots = [], topicPlan = null) {
  const byBasename = new Map();
  const planByPath = new Map();
  if (topicPlan && Array.isArray(topicPlan.entries)) {
    for (const entry of topicPlan.entries) {
      if (entry && entry.path) {
        planByPath.set(normalizeVaultPath(entry.path), entry);
      }
    }
  }

  for (const snap of Array.isArray(topicSnapshots) ? topicSnapshots : []) {
    if (!snap || typeof snap !== 'object') continue;
    const fm = snap.frontmatter && typeof snap.frontmatter === 'object' ? snap.frontmatter : snap;
    const normPath = normalizeVaultPath(snap.path || '');
    const basename = String(snap.basename || normPath.split('/').pop()?.replace(/\.md$/i, '') || '').trim();
    if (!basename) continue;
    const key = basename.toLowerCase();

    const planEntry = normPath ? planByPath.get(normPath) : null;
    const mfId = normalizeUuid(fm.mf_id)
      || normalizeUuid(planEntry?.assignedUuid)
      || normalizeUuid(planEntry?.fieldsToAdd?.mf_id);
    const rootId = normalizeUuid(fm.mf_root_id)
      || normalizeUuid(planEntry?.fieldsToAdd?.mf_root_id)
      || mfId;

    const list = byBasename.get(key) || [];
    list.push({ path: normPath, basename, mfId, rootId });
    byBasename.set(key, list);
  }

  return byBasename;
}

function resolveParentIds(frontmatter, parentLookup) {
  if (!frontmatter || typeof frontmatter !== 'object') return { parentId: null, rootId: null, ambiguous: false };
  const target = treeCore.linkTargetName(frontmatter.parent) || treeCore.linkTargetName(frontmatter.source);
  if (!target) return { parentId: null, rootId: null, ambiguous: false };
  const matches = parentLookup.get(target.toLowerCase()) || [];
  if (matches.length > 1) return { parentId: null, rootId: null, ambiguous: true };
  if (matches.length === 1 && matches[0].mfId) {
    return { parentId: matches[0].mfId, rootId: matches[0].rootId || matches[0].mfId, ambiguous: false };
  }
  return { parentId: null, rootId: null, ambiguous: false };
}

function planCardMigration({
  cardSnapshots = [],
  topicSnapshots = [],
  topicPlan = null,
  fsrsStore = {},
  parseOptions = {},
  uuidAllocator = null,
  anchorAllocator = null,
} = {}) {
  const store = fsrsStore && typeof fsrsStore === 'object' ? fsrsStore : {};
  const parentLookup = buildParentLookup(topicSnapshots, topicPlan);
  const usedIds = new Set();

  for (const snap of Array.isArray(topicSnapshots) ? topicSnapshots : []) {
    const fm = snap?.frontmatter || snap || {};
    const id = normalizeUuid(fm.mf_id);
    if (id) usedIds.add(id);
  }
  if (topicPlan && Array.isArray(topicPlan.entries)) {
    for (const entry of topicPlan.entries) {
      const id = normalizeUuid(entry?.assignedUuid || entry?.fieldsToAdd?.mf_id);
      if (id) usedIds.add(id);
    }
  }
  for (const snap of Array.isArray(cardSnapshots) ? cardSnapshots : []) {
    const fm = snap?.frontmatter || {};
    const id = normalizeUuid(fm.mf_id);
    if (id) usedIds.add(id);
  }

  const entries = [];
  const allStoreMigrations = [];
  const matchedLegacyKeys = new Set();

  for (let index = 0; index < (Array.isArray(cardSnapshots) ? cardSnapshots.length : 0); index += 1) {
    const snap = cardSnapshots[index] || {};
    const rawPath = typeof snap.path === 'string' ? snap.path : '';
    const normPath = normalizeVaultPath(rawPath);
    const basename = snap.basename || normPath.split('/').pop()?.replace(/\.md$/i, '') || normPath;
    const content = typeof snap.content === 'string' ? snap.content : null;
    const fm = snap.frontmatter && typeof snap.frontmatter === 'object' ? snap.frontmatter : {};

    const entry = {
      index,
      path: normPath || rawPath,
      rawPath,
      basename,
      status: 'blocked',
      reasons: [],
      diagnostics: [],
      existingMfId: normalizeUuid(fm.mf_id),
      assignedUuid: null,
      noteMfId: normalizeUuid(fm.mf_id),
      fieldsToAdd: {},
      anchorsToAdd: [],
      storeMigrations: [],
      beforeHash: content != null ? sha256Hex(content) : null,
      expectedAfterHash: null,
      needsFileWrite: false,
      cardCount: 0,
    };

    if (content == null) {
      entry.reasons.push({ code: 'SNAPSHOT_CONTENT_MISSING', message: '缺少卡片正文快照，无法校验哈希' });
      entries.push(entry);
      continue;
    }

    // 1. Validate frontmatter structure (tolerating indented/list YAML like `tags:\n  - ...`).
    let parsedFm;
    try {
      parsedFm = parseFrontmatter(content, { allowNestedBlocks: true });
    } catch (error) {
      entry.reasons.push({
        code: error.code || 'E_FRONTMATTER_INVALID',
        message: error.message || 'Frontmatter 结构不可安全迁移',
      });
      entries.push(entry);
      continue;
    }

    // 2. Parse card syntax and diagnostics — never silently turn prose into a card.
    const parsedCards = parseCardNoteWithDiagnostics(content, { ...parseOptions, frontmatter: fm });
    entry.diagnostics = parsedCards.diagnostics;
    entry.cardCount = parsedCards.cards.length;

    const effectiveExistingId = entry.existingMfId || parsedCards.noteMfId;
    if (effectiveExistingId) {
      entry.existingMfId = effectiveExistingId;
      entry.noteMfId = effectiveExistingId;
    }

    if (parsedCards.cards.length === 0) {
      entry.status = 'manual-review';
      entry.reasons.push({
        code: parsedCards.diagnostics[0]?.code || 'UNRECOGNIZED_CARD_SYNTAX',
        message: parsedCards.diagnostics[0]?.message || '未能识别有效卡片语法，需人工检查',
      });
      entries.push(entry);
      continue;
    }

    // 3. Allocate stable lowercase UUIDv4 mf_id if missing.
    const fieldsToAdd = {};
    if (!entry.noteMfId) {
      let allocated = null;
      try {
        allocated = typeof uuidAllocator === 'function'
          ? uuidAllocator({ index, path: entry.path, basename })
          : generateUuidV4();
      } catch (error) {
        entry.status = 'blocked';
        entry.reasons.push({ code: 'UUID_ALLOCATOR_FAILED', message: error.message || 'UUID 分配器异常' });
        entries.push(entry);
        continue;
      }
      if (!isValidUuid(allocated)) {
        entry.status = 'blocked';
        entry.reasons.push({ code: 'UUID_INVALID', message: '分配的 UUID 格式不合法' });
        entries.push(entry);
        continue;
      }
      const normAlloc = allocated.trim().toLowerCase();
      if (usedIds.has(normAlloc)) {
        entry.status = 'blocked';
        entry.reasons.push({ code: 'UUID_CONFLICT', message: `分配的 UUID 已存在冲突：${normAlloc}` });
        entries.push(entry);
        continue;
      }
      usedIds.add(normAlloc);
      entry.assignedUuid = normAlloc;
      entry.noteMfId = normAlloc;
      fieldsToAdd.mf_id = normAlloc;
    }

    // 4. Add-only mf_parent_id / mf_root_id resolution (never overwrite existing keys).
    const parentInfo = resolveParentIds(fm, parentLookup);
    if (!parsedFm.keys.has('mf_parent_id') && parentInfo.parentId) {
      fieldsToAdd.mf_parent_id = parentInfo.parentId;
    }
    if (!parsedFm.keys.has('mf_root_id') && parentInfo.rootId) {
      fieldsToAdd.mf_root_id = parentInfo.rootId;
    }

    // Verify add-only frontmatter merge.
    let afterFmContent = content;
    if (Object.keys(fieldsToAdd).length > 0) {
      try {
        assertAddOnly(content, fieldsToAdd, { allowNestedBlocks: true });
        afterFmContent = mergeFrontmatter(content, fieldsToAdd, { allowNestedBlocks: true });
      } catch (error) {
        entry.status = error.code === 'E_FIELD_ALREADY_PRESENT' ? 'conflict' : 'blocked';
        entry.reasons.push({
          code: error.code || 'E_FRONTMATTER_INVALID',
          message: error.message || 'Frontmatter 增量合并校验失败',
        });
        entries.push(entry);
        continue;
      }
    }
    entry.fieldsToAdd = fieldsToAdd;

    // 5. Inject missing <!--mf-cid:<8+hex>--> anchors on unanchored card blocks.
    const anchored = injectMissingCardAnchors(afterFmContent, {
      ...parseOptions,
      frontmatter: { ...fm, ...fieldsToAdd },
      allocateAnchorId: typeof anchorAllocator === 'function'
        ? info => anchorAllocator({ ...info, path: entry.path, noteMfId: entry.noteMfId })
        : info => generateSubCardId(`${entry.noteMfId}:${info.blockIndex}:${info.key}:${info.attempt || 0}`, 8),
    });

    entry.anchorsToAdd = anchored.addedAnchors;
    const finalContent = anchored.content;
    entry.needsFileWrite = finalContent !== content;
    entry.expectedAfterHash = sha256Hex(finalContent);

    // 6. Plan settings.fsrs_store legacy `${filePath}#${key}` -> `${noteMfId}::${subCardId}` migrations.
    const noteStoreMigrations = [];
    for (const subCard of anchored.cards) {
      const ids = resolveCardIdentifiers({ noteMfId: entry.noteMfId, filePath: entry.path, subCard });
      if (!ids.cardUid) continue;
      const legacyCandidates = [
        ids.legacyKey,
        rawPath && rawPath !== entry.path ? `${rawPath}#${ids.legacySubKey}` : null,
      ].filter(Boolean);

      for (const legacyKey of legacyCandidates) {
        if (!Object.prototype.hasOwnProperty.call(store, legacyKey)) continue;
        matchedLegacyKeys.add(legacyKey);
        if (Object.prototype.hasOwnProperty.call(store, ids.cardUid)) {
          // Stable UID already populated — never overwrite existing stable state.
          continue;
        }
        const mig = {
          path: entry.path,
          noteMfId: entry.noteMfId,
          subCardId: ids.subCardId,
          fromKey: legacyKey,
          toKey: ids.cardUid,
          beforeStateHash: stateHashOf(store[legacyKey]),
        };
        noteStoreMigrations.push(mig);
        allStoreMigrations.push(mig);
        break;
      }
    }
    entry.storeMigrations = noteStoreMigrations;

    if (entry.needsFileWrite || noteStoreMigrations.length > 0) {
      entry.status = 'migratable';
    } else {
      entry.status = 'already-migrated';
    }

    entries.push(entry);
  }

  // Record legacy fsrs_store keys whose note wasn't part of the scanned card snapshots.
  const unmatchedStoreKeys = [];
  for (const key of Object.keys(store)) {
    if (key.includes('#') && !matchedLegacyKeys.has(key)) {
      unmatchedStoreKeys.push(key);
    }
  }

  const executable = entries.filter(e => e.status === 'migratable');
  const blocked = entries.filter(e => e.status === 'blocked');
  const manualReview = entries.filter(e => e.status === 'manual-review');
  const conflicts = entries.filter(e => e.status === 'conflict');
  const alreadyMigrated = entries.filter(e => e.status === 'already-migrated');

  const summary = {
    total: entries.length,
    migratable: executable.length,
    alreadyMigrated: alreadyMigrated.length,
    manualReview: manualReview.length,
    blocked: blocked.length,
    conflict: conflicts.length,
    notesToUpdate: executable.filter(e => e.needsFileWrite).length,
    anchorsToAdd: executable.reduce((acc, e) => acc + e.anchorsToAdd.length, 0),
    storeKeysToMigrate: allStoreMigrations.length,
    unmatchedStoreKeys: unmatchedStoreKeys.length,
  };

  const plan = {
    kind: CARD_PLAN_KIND,
    entries,
    executable,
    blocked,
    manualReview,
    conflicts,
    storeMigrations: allStoreMigrations,
    unmatchedStoreKeys,
    summary,
    parseOptions: { ...parseOptions },
    writesPerformed: false,
  };
  plan.planId = hashObject({
    kind: CARD_PLAN_KIND,
    entries: entries.map(e => ({
      path: e.path,
      status: e.status,
      noteMfId: e.noteMfId,
      fieldsToAdd: e.fieldsToAdd,
      anchorsToAdd: e.anchorsToAdd,
      beforeHash: e.beforeHash,
      expectedAfterHash: e.expectedAfterHash,
      storeMigrations: e.storeMigrations,
    })),
  });
  return plan;
}

function applyPlannedCardTransform(currentBytes, entry, parseOptions = {}) {
  let next = currentBytes;
  if (entry.fieldsToAdd && Object.keys(entry.fieldsToAdd).length > 0) {
    assertAddOnly(next, entry.fieldsToAdd, { allowNestedBlocks: true });
    next = mergeFrontmatter(next, entry.fieldsToAdd, { allowNestedBlocks: true });
  }
  if (entry.anchorsToAdd && entry.anchorsToAdd.length > 0) {
    const anchorByBlock = new Map(entry.anchorsToAdd.map(a => [a.blockIndex, a.anchorId]));
    const anchored = injectMissingCardAnchors(next, {
      ...parseOptions,
      allocateAnchorId: info => anchorByBlock.get(info.blockIndex) || generateSubCardId(`${entry.noteMfId}:${info.blockIndex}`, 8),
    });
    next = anchored.content;
  }
  return next;
}

async function atomicWriteWithHashCheck({ path, expectedBeforeHash, transform, readFile, processFile, writeFile }) {
  if (typeof processFile === 'function') {
    let outcome = null;
    await processFile(path, currentBytes => {
      if (typeof currentBytes !== 'string') {
        throw Object.assign(new Error('文件读取返回非字符串'), { code: 'E_CONTENT_INVALID' });
      }
      const actualHash = sha256Hex(currentBytes);
      if (expectedBeforeHash && actualHash !== expectedBeforeHash) {
        throw Object.assign(new Error('文件在写入前已被外部修改（SHA-256 校验不匹配）'), {
          code: 'E_SNAPSHOT_MISMATCH',
        });
      }
      const nextBytes = transform(currentBytes);
      outcome = { beforeHash: actualHash, afterHash: sha256Hex(nextBytes), nextContent: nextBytes };
      return nextBytes;
    });
    return outcome;
  }

  const currentBytes = await readFile(path);
  const actualHash = sha256Hex(currentBytes);
  if (expectedBeforeHash && actualHash !== expectedBeforeHash) {
    throw Object.assign(new Error('文件在写入前已被外部修改（SHA-256 校验不匹配）'), {
      code: 'E_SNAPSHOT_MISMATCH',
    });
  }
  const nextBytes = transform(currentBytes);
  await writeFile(path, nextBytes);
  return { beforeHash: actualHash, afterHash: sha256Hex(nextBytes), nextContent: nextBytes };
}

async function rollbackAppliedFileEntries(appliedEntries, { readFile, processFile, writeFile }) {
  let restored = 0;
  let conflicts = 0;
  let failed = 0;
  const results = [];

  for (const entry of appliedEntries) {
    if (entry.status !== 'applied') continue;
    try {
      if (typeof processFile === 'function') {
        let skippedAlreadyRestored = false;
        await processFile(entry.path, currentBytes => {
          const currentHash = sha256Hex(currentBytes);
          if (currentHash === entry.beforeHash) {
            skippedAlreadyRestored = true;
            return currentBytes;
          }
          if (entry.afterHash && currentHash !== entry.afterHash) {
            throw Object.assign(new Error('文件在迁移后已被人工修改，已保护跳过'), {
              code: 'E_ROLLBACK_CONFLICT',
            });
          }
          return entry.beforeContent;
        });
        if (!skippedAlreadyRestored) restored += 1;
        results.push({ path: entry.path, status: skippedAlreadyRestored ? 'already-restored' : 'restored' });
      } else {
        const currentBytes = await readFile(entry.path);
        const currentHash = sha256Hex(currentBytes);
        if (currentHash === entry.beforeHash) {
          results.push({ path: entry.path, status: 'already-restored' });
          continue;
        }
        if (entry.afterHash && currentHash !== entry.afterHash) {
          conflicts += 1;
          results.push({
            path: entry.path,
            status: 'conflict',
            reason: '文件在迁移后已被人工修改，已保护未覆盖',
          });
          continue;
        }
        await writeFile(entry.path, entry.beforeContent);
        restored += 1;
        results.push({ path: entry.path, status: 'restored' });
      }
    } catch (error) {
      if (error && error.code === 'E_ROLLBACK_CONFLICT') {
        conflicts += 1;
        results.push({
          path: entry.path,
          status: 'conflict',
          reason: error.message || '文件在迁移后已被人工修改，已保护未覆盖',
        });
      } else {
        failed += 1;
        results.push({
          path: entry.path,
          status: 'failed',
          reason: error.message || '恢复写入失败',
        });
      }
    }
  }

  return { restored, conflicts, failed, results };
}

async function executeCardMigration({
  plan,
  readFile,
  processFile = null,
  writeFile = null,
  getFsrsStore = null,
  saveFsrsStore = null,
  saveBackup,
  batchId,
  createdAt = new Date().toISOString(),
  rollbackOnFailure = true,
} = {}) {
  if (!plan || plan.kind !== CARD_PLAN_KIND || !Array.isArray(plan.entries)) {
    throw new TypeError('executeCardMigration requires a valid card migration plan');
  }
  if (typeof readFile !== 'function' || (typeof processFile !== 'function' && typeof writeFile !== 'function') || typeof saveBackup !== 'function') {
    throw new TypeError('executeCardMigration requires readFile, processFile/writeFile, and saveBackup callbacks');
  }

  const effectiveBatchId = batchId || `card-mig-${Date.now()}`;
  const targets = plan.entries.filter(e => e.status === 'migratable');
  if (!targets.length) {
    return {
      ok: true,
      batchId: effectiveBatchId,
      applied: 0,
      conflicts: 0,
      failed: 0,
      storeKeysMigrated: 0,
      rolledBackOnFailure: false,
      backup: null,
      results: [],
    };
  }

  // Phase 1: pre-flight read, SHA-256 check, add-only check, and FULL backup before ANY write.
  const backupEntries = [];
  const preparedTargets = [];
  const results = [];
  let conflicts = 0;

  for (const entry of targets) {
    let beforeContent = '';
    try {
      beforeContent = await readFile(entry.path);
    } catch (error) {
      conflicts += 1;
      results.push({ path: entry.path, status: 'conflict', reason: error.message || '无法读取源文件' });
      continue;
    }
    const beforeHash = sha256Hex(beforeContent);
    if (entry.beforeHash && beforeHash !== entry.beforeHash) {
      conflicts += 1;
      results.push({ path: entry.path, status: 'conflict', reason: '文件在预览后已被外部修改（SHA-256 不匹配）' });
      continue;
    }
    if (entry.fieldsToAdd && Object.keys(entry.fieldsToAdd).length > 0) {
      try {
        assertAddOnly(beforeContent, entry.fieldsToAdd, { allowNestedBlocks: true });
      } catch (error) {
        conflicts += 1;
        results.push({ path: entry.path, status: 'conflict', reason: error.message || '目标字段已存在，拒绝覆盖' });
        continue;
      }
    }

    const backupEntry = {
      path: entry.path,
      kind: 'card',
      beforeHash,
      beforeContent,
      afterHash: null,
      fieldsAdded: Object.keys(entry.fieldsToAdd || {}),
      anchorsAdded: (entry.anchorsToAdd || []).map(a => a.anchorId),
      status: entry.needsFileWrite ? 'prepared' : 'store-only',
    };
    backupEntries.push(backupEntry);
    preparedTargets.push({ entry, backupEntry });
  }

  if (!preparedTargets.length) {
    return {
      ok: true,
      batchId: effectiveBatchId,
      applied: 0,
      conflicts,
      failed: 0,
      storeKeysMigrated: 0,
      rolledBackOnFailure: false,
      backup: null,
      results,
    };
  }

  const currentStore = typeof getFsrsStore === 'function' ? (await getFsrsStore()) || {} : {};
  const beforeFsrsSnapshot = cloneJson(currentStore);
  const backup = {
    version: 2,
    kind: CARD_BACKUP_KIND,
    batchId: effectiveBatchId,
    planId: plan.planId || null,
    createdAt,
    entries: backupEntries,
    fsrsStoreBackup: {
      beforeHash: stateHashOf(beforeFsrsSnapshot),
      beforeSnapshot: beforeFsrsSnapshot,
      afterHash: null,
      migratedKeys: [],
    },
  };

  // Must persist full backup BEFORE mutating a single file or fsrs_store entry.
  await saveBackup(backup);

  // Phase 2: atomic per-file writes via vault.process() with SHA-256 verification.
  let applied = 0;
  let failed = 0;
  const succeededTargets = [];
  let fatalError = null;

  for (const item of preparedTargets) {
    if (!item.entry.needsFileWrite) {
      succeededTargets.push(item);
      continue;
    }
    try {
      const outcome = await atomicWriteWithHashCheck({
        path: item.entry.path,
        expectedBeforeHash: item.backupEntry.beforeHash,
        transform: currentBytes => applyPlannedCardTransform(currentBytes, item.entry, plan.parseOptions),
        readFile,
        processFile,
        writeFile,
      });
      item.backupEntry.afterHash = outcome.afterHash;
      item.backupEntry.status = 'applied';
      applied += 1;
      succeededTargets.push(item);
      results.push({ path: item.entry.path, status: 'applied' });
    } catch (error) {
      if (error && error.code === 'E_SNAPSHOT_MISMATCH') {
        item.backupEntry.status = 'conflict';
        conflicts += 1;
        results.push({ path: item.entry.path, status: 'conflict', reason: error.message });
      } else {
        item.backupEntry.status = 'failed';
        failed += 1;
        fatalError = error;
        results.push({ path: item.entry.path, status: 'failed', reason: error.message || '写入失败' });
        if (rollbackOnFailure) break;
      }
    }
  }

  // Phase 3: migrate settings.fsrs_store keys for succeeded notes.
  let storeKeysMigrated = 0;
  if (!fatalError && typeof saveFsrsStore === 'function') {
    const nextStore = cloneJson(currentStore);
    const migratedKeys = [];
    for (const item of succeededTargets) {
      for (const mig of item.entry.storeMigrations || []) {
        if (!Object.prototype.hasOwnProperty.call(nextStore, mig.fromKey)) continue;
        if (Object.prototype.hasOwnProperty.call(nextStore, mig.toKey)) continue;
        const movedState = cloneJson(nextStore[mig.fromKey]);
        nextStore[mig.toKey] = movedState;
        delete nextStore[mig.fromKey];
        migratedKeys.push({
          path: mig.path,
          fromKey: mig.fromKey,
          toKey: mig.toKey,
          beforeState: cloneJson(movedState),
          afterStateHash: stateHashOf(movedState),
        });
      }
    }
    if (migratedKeys.length > 0) {
      try {
        await saveFsrsStore(nextStore);
        backup.fsrsStoreBackup.migratedKeys = migratedKeys;
        backup.fsrsStoreBackup.afterHash = stateHashOf(nextStore);
        storeKeysMigrated = migratedKeys.length;
      } catch (error) {
        failed += 1;
        fatalError = error;
        results.push({ path: 'settings.fsrs_store', status: 'failed', reason: error.message || 'FSRS 存储保存失败' });
      }
    }
  }

  // Phase 4: automatic compensation rollback on failure -> ZERO half-written state!
  let rolledBackOnFailure = false;
  let compensation = null;
  if (fatalError && rollbackOnFailure) {
    const toRevert = backupEntries.filter(e => e.status === 'applied').reverse();
    compensation = await rollbackAppliedFileEntries(toRevert, { readFile, processFile, writeFile });
    for (const entry of toRevert) {
      const compRes = compensation.results.find(r => r.path === entry.path);
      if (compRes && (compRes.status === 'restored' || compRes.status === 'already-restored')) {
        entry.status = 'rolled-back-on-failure';
      }
    }
    rolledBackOnFailure = true;
    applied = Math.max(0, applied - compensation.restored);
    storeKeysMigrated = 0;
    backup.fsrsStoreBackup.migratedKeys = [];
    backup.fsrsStoreBackup.afterHash = null;
  }

  try {
    await saveBackup(backup);
  } catch {
    // Original backup was already persisted before Phase 2; preserve failure report.
  }

  return {
    ok: failed === 0,
    batchId: effectiveBatchId,
    applied,
    conflicts,
    failed,
    storeKeysMigrated,
    rolledBackOnFailure,
    compensation,
    backup,
    results,
  };
}

async function rollbackCardMigration({
  backup,
  readFile,
  processFile = null,
  writeFile = null,
  getFsrsStore = null,
  saveFsrsStore = null,
} = {}) {
  if (!backup || !Array.isArray(backup.entries)) {
    throw new TypeError('rollbackCardMigration requires a valid backup manifest');
  }
  if (typeof readFile !== 'function' && typeof processFile !== 'function') {
    throw new TypeError('rollbackCardMigration requires readFile or processFile callback');
  }

  const fileRollback = await rollbackAppliedFileEntries(backup.entries, { readFile, processFile, writeFile });

  let storeKeysRestored = 0;
  let storeConflicts = 0;
  const migratedKeys = backup.fsrsStoreBackup && Array.isArray(backup.fsrsStoreBackup.migratedKeys)
    ? backup.fsrsStoreBackup.migratedKeys
    : [];

  if (migratedKeys.length > 0 && typeof getFsrsStore === 'function' && typeof saveFsrsStore === 'function') {
    const currentStore = cloneJson((await getFsrsStore()) || {});
    let mutated = false;
    for (const item of migratedKeys) {
      if (!Object.prototype.hasOwnProperty.call(currentStore, item.toKey)) {
        if (Object.prototype.hasOwnProperty.call(currentStore, item.fromKey)) {
          continue; // Already restored.
        }
        storeConflicts += 1;
        continue;
      }
      const currentStateHash = stateHashOf(currentStore[item.toKey]);
      if (item.afterStateHash && currentStateHash !== item.afterStateHash) {
        // Card was reviewed/edited after migration — protect post-migration progress!
        storeConflicts += 1;
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(currentStore, item.fromKey)) {
        storeConflicts += 1;
        continue;
      }
      currentStore[item.fromKey] = cloneJson(item.beforeState);
      delete currentStore[item.toKey];
      storeKeysRestored += 1;
      mutated = true;
    }
    if (mutated) {
      await saveFsrsStore(currentStore);
    }
  }

  return {
    ok: fileRollback.failed === 0,
    restored: fileRollback.restored,
    conflicts: fileRollback.conflicts,
    failed: fileRollback.failed,
    storeKeysRestored,
    storeConflicts,
    results: fileRollback.results,
  };
}

module.exports = {
  CARD_PLAN_KIND,
  CARD_BACKUP_KIND,
  planCardMigration,
  executeCardMigration,
  rollbackCardMigration,
  atomicWriteWithHashCheck,
  rollbackAppliedFileEntries,
};

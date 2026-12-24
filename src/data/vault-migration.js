'use strict';

const dateCore = require('../../date-core.js');
const { previewMigration, executableEntries } = require('../scheduling/migration-plan.js');
const { mergeFrontmatter, assertAddOnly } = require('../scheduling/migration-frontmatter.js');
const { sha256Hex } = require('../scheduling/migration-hash.js');
const {
  planCardMigration,
  atomicWriteWithHashCheck,
  rollbackAppliedFileEntries,
} = require('./card-migration.js');
const { generateSubCardId } = require('./identity-index.js');
const { injectMissingCardAnchors } = require('../fsrs/card-parser.js');

function cloneJson(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function stateHashOf(state) {
  return sha256Hex(JSON.stringify(state ?? null));
}

function applyCardPlanTransform(currentBytes, entry, parseOptions = {}) {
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

function planVaultMigration({
  snapshots = [],
  cardSnapshots = [],
  fsrsStore = {},
  dateFormat = 'YYYY-MM-DD',
  parseOptions = {},
  uuidAllocator = null,
  anchorAllocator = null,
} = {}) {
  const normalized = (Array.isArray(snapshots) ? snapshots : []).map(snap => {
    const fm = snap && typeof snap.frontmatter === 'object' && snap.frontmatter ? snap.frontmatter : {};
    return {
      ...fm,
      path: snap.path,
      basename: snap.basename || snap.path,
      content: snap.content,
      revision: Number.isInteger(snap.revision) ? snap.revision : null,
    };
  });
  const allocator = typeof uuidAllocator === 'function'
    ? uuidAllocator
    : (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
      ? () => globalThis.crypto.randomUUID().toLowerCase()
      : null);
  const plan = previewMigration(normalized, { dateFormat }, allocator ? { uuidAllocator: allocator } : {});
  const executable = executableEntries(plan);
  const blocked = plan.entries.filter(entry => entry.status === 'blocked');
  const manualReview = plan.entries.filter(entry => entry.status === 'manual-review');
  const conflicts = plan.entries.filter(entry => entry.status === 'conflict');

  const hasCards = Array.isArray(cardSnapshots) && cardSnapshots.length > 0;
  const cardPlan = hasCards
    ? planCardMigration({
      cardSnapshots,
      topicSnapshots: normalized,
      topicPlan: plan,
      fsrsStore,
      parseOptions,
      uuidAllocator: allocator,
      anchorAllocator,
    })
    : null;

  const cardExecutable = cardPlan ? cardPlan.executable : [];
  const cardSummary = cardPlan ? cardPlan.summary : null;

  return {
    plan,
    summary: plan.summary,
    executable,
    blocked,
    manualReview,
    conflicts,
    cardPlan,
    cardSummary,
    cardExecutable,
    combinedSummary: {
      totalTopics: plan.summary.total,
      executableTopics: executable.length,
      totalCards: cardSummary ? cardSummary.total : 0,
      executableCards: cardExecutable.length,
      storeKeysToMigrate: cardSummary ? cardSummary.storeKeysToMigrate : 0,
    },
  };
}

async function executeControlledMigration({
  plan,
  cardPlan = null,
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
  if (!plan || !Array.isArray(plan.entries)) {
    throw new TypeError('executeControlledMigration requires a valid migration plan');
  }
  if (typeof readFile !== 'function' || (typeof processFile !== 'function' && typeof writeFile !== 'function') || typeof saveBackup !== 'function') {
    throw new TypeError('executeControlledMigration requires readFile, processFile or writeFile, and saveBackup callbacks');
  }

  const effectiveBatchId = batchId || `mig-${Date.now()}`;
  const topicTargets = executableEntries(plan);
  const cardTargets = cardPlan && Array.isArray(cardPlan.entries)
    ? cardPlan.entries.filter(e => e.status === 'migratable')
    : [];

  if (!topicTargets.length && !cardTargets.length) {
    return {
      ok: true,
      batchId: effectiveBatchId,
      applied: 0,
      conflicts: 0,
      failed: 0,
      cardApplied: 0,
      cardConflicts: 0,
      cardFailed: 0,
      storeKeysMigrated: 0,
      rolledBackOnFailure: false,
      backup: null,
      results: [],
      cardResults: [],
    };
  }

  // Phase 1: pre-flight read, SHA-256 hash, add-only check, and FULL backup BEFORE any write.
  const backupEntries = [];
  const preparedTopics = [];
  const results = [];
  let conflicts = 0;

  for (const entry of topicTargets) {
    let beforeContent = '';
    try {
      beforeContent = await readFile(entry.path);
    } catch (error) {
      conflicts += 1;
      results.push({ path: entry.path, status: 'conflict', reason: error.message || '无法读取源文件' });
      continue;
    }
    const beforeHash = sha256Hex(beforeContent);
    if (entry.contentHash && beforeHash !== entry.contentHash) {
      conflicts += 1;
      results.push({ path: entry.path, status: 'conflict', reason: '文件在预览后已被外部修改（SHA-256 不匹配）' });
      continue;
    }
    try {
      assertAddOnly(beforeContent, entry.fieldsToAdd, { allowNestedBlocks: true });
    } catch (error) {
      conflicts += 1;
      results.push({ path: entry.path, status: 'conflict', reason: error.message || '目标字段已存在，拒绝覆盖' });
      continue;
    }
    const backupEntry = {
      path: entry.path,
      kind: 'topic',
      beforeHash,
      beforeContent,
      afterHash: null,
      fieldsAdded: Object.keys(entry.fieldsToAdd),
      status: 'prepared',
    };
    backupEntries.push(backupEntry);
    preparedTopics.push({ entry, backupEntry, beforeContent });
  }

  const cardBackupEntries = [];
  const preparedCards = [];
  const cardResults = [];
  let cardConflicts = 0;

  for (const entry of cardTargets) {
    let beforeContent = '';
    try {
      beforeContent = await readFile(entry.path);
    } catch (error) {
      cardConflicts += 1;
      cardResults.push({ path: entry.path, status: 'conflict', reason: error.message || '无法读取卡片源文件' });
      continue;
    }
    const beforeHash = sha256Hex(beforeContent);
    if (entry.beforeHash && beforeHash !== entry.beforeHash) {
      cardConflicts += 1;
      cardResults.push({ path: entry.path, status: 'conflict', reason: '卡片文件在预览后已被外部修改（SHA-256 不匹配）' });
      continue;
    }
    if (entry.fieldsToAdd && Object.keys(entry.fieldsToAdd).length > 0) {
      try {
        assertAddOnly(beforeContent, entry.fieldsToAdd, { allowNestedBlocks: true });
      } catch (error) {
        cardConflicts += 1;
        cardResults.push({ path: entry.path, status: 'conflict', reason: error.message || '卡片目标字段已存在，拒绝覆盖' });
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
    cardBackupEntries.push(backupEntry);
    preparedCards.push({ entry, backupEntry });
  }

  if (!preparedTopics.length && !preparedCards.length) {
    return {
      ok: true,
      batchId: effectiveBatchId,
      applied: 0,
      conflicts,
      failed: 0,
      cardApplied: 0,
      cardConflicts,
      cardFailed: 0,
      storeKeysMigrated: 0,
      rolledBackOnFailure: false,
      backup: null,
      results,
      cardResults,
    };
  }

  const currentStore = preparedCards.length > 0 && typeof getFsrsStore === 'function'
    ? (await getFsrsStore()) || {}
    : null;
  const beforeFsrsSnapshot = currentStore ? cloneJson(currentStore) : null;

  const backup = {
    version: cardBackupEntries.length > 0 ? 2 : 1,
    batchId: effectiveBatchId,
    planId: plan.planId || null,
    cardPlanId: cardPlan ? (cardPlan.planId || null) : null,
    createdAt,
    entries: backupEntries,
    cardEntries: cardBackupEntries,
    fsrsStoreBackup: beforeFsrsSnapshot
      ? {
        beforeHash: stateHashOf(beforeFsrsSnapshot),
        beforeSnapshot: beforeFsrsSnapshot,
        afterHash: null,
        migratedKeys: [],
      }
      : null,
  };

  // Must succeed BEFORE modifying a single Markdown file or settings entry.
  await saveBackup(backup);

  // Phase 2: atomic per-file migration writes (vault.process with SHA-256 pre-check).
  let applied = 0;
  let failed = 0;
  let cardApplied = 0;
  let cardFailed = 0;
  let fatalError = null;

  for (const item of preparedTopics) {
    try {
      const outcome = await atomicWriteWithHashCheck({
        path: item.entry.path,
        expectedBeforeHash: item.backupEntry.beforeHash,
        transform: currentBytes => {
          assertAddOnly(currentBytes, item.entry.fieldsToAdd, { allowNestedBlocks: true });
          return mergeFrontmatter(currentBytes, item.entry.fieldsToAdd, { allowNestedBlocks: true });
        },
        readFile,
        processFile,
        writeFile,
      });
      item.backupEntry.afterHash = outcome.afterHash;
      item.backupEntry.status = 'applied';
      applied += 1;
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

  const succeededCards = [];
  if (!fatalError) {
    for (const item of preparedCards) {
      if (!item.entry.needsFileWrite) {
        succeededCards.push(item);
        continue;
      }
      try {
        const outcome = await atomicWriteWithHashCheck({
          path: item.entry.path,
          expectedBeforeHash: item.backupEntry.beforeHash,
          transform: currentBytes => applyCardPlanTransform(currentBytes, item.entry, cardPlan?.parseOptions || {}),
          readFile,
          processFile,
          writeFile,
        });
        item.backupEntry.afterHash = outcome.afterHash;
        item.backupEntry.status = 'applied';
        cardApplied += 1;
        succeededCards.push(item);
        cardResults.push({ path: item.entry.path, status: 'applied' });
      } catch (error) {
        if (error && error.code === 'E_SNAPSHOT_MISMATCH') {
          item.backupEntry.status = 'conflict';
          cardConflicts += 1;
          cardResults.push({ path: item.entry.path, status: 'conflict', reason: error.message });
        } else {
          item.backupEntry.status = 'failed';
          cardFailed += 1;
          fatalError = error;
          cardResults.push({ path: item.entry.path, status: 'failed', reason: error.message || '卡片写入失败' });
          if (rollbackOnFailure) break;
        }
      }
    }
  }

  // Phase 3: migrate settings.fsrs_store legacy keys -> stable cardUid.
  let storeKeysMigrated = 0;
  if (!fatalError && succeededCards.length > 0 && currentStore && typeof saveFsrsStore === 'function') {
    const nextStore = cloneJson(currentStore);
    const migratedKeys = [];
    for (const item of succeededCards) {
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
        cardFailed += 1;
        fatalError = error;
        cardResults.push({ path: 'settings.fsrs_store', status: 'failed', reason: error.message || 'FSRS 存储保存失败' });
      }
    }
  }

  // Phase 4: automatic rollback on failure so NO half-written files remain.
  let rolledBackOnFailure = false;
  let compensation = null;
  if (fatalError && rollbackOnFailure) {
    const appliedTopics = backupEntries.filter(e => e.status === 'applied').reverse();
    const appliedCards = cardBackupEntries.filter(e => e.status === 'applied').reverse();
    const topicComp = await rollbackAppliedFileEntries(appliedTopics, { readFile, processFile, writeFile });
    const cardComp = await rollbackAppliedFileEntries(appliedCards, { readFile, processFile, writeFile });
    for (const entry of appliedTopics) {
      const r = topicComp.results.find(x => x.path === entry.path);
      if (r && (r.status === 'restored' || r.status === 'already-restored')) entry.status = 'rolled-back-on-failure';
    }
    for (const entry of appliedCards) {
      const r = cardComp.results.find(x => x.path === entry.path);
      if (r && (r.status === 'restored' || r.status === 'already-restored')) entry.status = 'rolled-back-on-failure';
    }
    rolledBackOnFailure = true;
    applied = Math.max(0, applied - topicComp.restored);
    cardApplied = Math.max(0, cardApplied - cardComp.restored);
    storeKeysMigrated = 0;
    if (backup.fsrsStoreBackup) {
      backup.fsrsStoreBackup.migratedKeys = [];
      backup.fsrsStoreBackup.afterHash = null;
    }
    compensation = { topic: topicComp, card: cardComp };
  }

  // Phase 5: update backup manifest with final hashes & outcomes.
  try {
    await saveBackup(backup);
  } catch {
    // Initial pre-write backup is already durable on disk.
  }

  return {
    ok: failed === 0 && cardFailed === 0,
    batchId: effectiveBatchId,
    applied,
    conflicts,
    failed,
    cardApplied,
    cardConflicts,
    cardFailed,
    storeKeysMigrated,
    rolledBackOnFailure,
    compensation,
    backup,
    results,
    cardResults,
  };
}

async function rollbackControlledMigration({
  backup,
  readFile,
  processFile = null,
  writeFile = null,
  getFsrsStore = null,
  saveFsrsStore = null,
} = {}) {
  if (!backup || !Array.isArray(backup.entries)) {
    throw new TypeError('rollbackControlledMigration requires a valid backup manifest');
  }
  if (typeof readFile !== 'function' && typeof processFile !== 'function') {
    throw new TypeError('rollbackControlledMigration requires readFile or processFile callback');
  }
  if (typeof processFile !== 'function' && typeof writeFile !== 'function') {
    throw new TypeError('rollbackControlledMigration requires processFile or writeFile callback');
  }

  const topicRollback = await rollbackAppliedFileEntries(backup.entries, { readFile, processFile, writeFile });
  const cardEntries = Array.isArray(backup.cardEntries) ? backup.cardEntries : [];
  const cardRollback = await rollbackAppliedFileEntries(cardEntries, { readFile, processFile, writeFile });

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
        if (Object.prototype.hasOwnProperty.call(currentStore, item.fromKey)) continue;
        storeConflicts += 1;
        continue;
      }
      const currentStateHash = stateHashOf(currentStore[item.toKey]);
      if (item.afterStateHash && currentStateHash !== item.afterStateHash) {
        // Post-migration review detected — protect user progress instead of overwriting!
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
    ok: topicRollback.failed === 0 && cardRollback.failed === 0,
    restored: topicRollback.restored,
    conflicts: topicRollback.conflicts,
    failed: topicRollback.failed,
    cardRestored: cardRollback.restored,
    cardConflicts: cardRollback.conflicts,
    cardFailed: cardRollback.failed,
    storeKeysRestored,
    storeConflicts,
    results: topicRollback.results,
    cardResults: cardRollback.results,
  };
}

// ---------------------------------------------------------------------------
// Thin Obsidian host bridge helpers (keeps src/main.js minimal & low-conflict)
// ---------------------------------------------------------------------------

function migrationBackupDirFor(plugin) {
  const id = plugin?.manifest?.id || 'memoflow';
  return `.obsidian/plugins/${id}/migration-backups`;
}

async function readPluginMigrationSnapshots(plugin) {
  const rows = typeof plugin?.getIRRows === 'function' ? plugin.getIRRows() : [];
  const topicSnapshots = [];
  const cardSnapshots = [];
  for (const row of rows) {
    if (!row?.tfile || !row.fm) continue;
    const type = row.fm.type;
    if (type !== 'source' && type !== 'extract' && type !== 'card') continue;
    const content = await plugin.app.vault.read(row.tfile);
    const snap = {
      path: row.tfile.path,
      basename: row.tfile.basename || row.tfile.path,
      content,
      frontmatter: row.fm,
    };
    if (type === 'card') cardSnapshots.push(snap);
    else topicSnapshots.push(snap);
  }
  return { topicSnapshots, cardSnapshots };
}

async function previewPluginVaultMigration(plugin) {
  const { topicSnapshots, cardSnapshots } = await readPluginMigrationSnapshots(plugin);
  const dateFormat = dateCore.normalizeDateFormat(plugin?.settings?.misc?.date_format);
  const sep = plugin?.settings?.spaced_repetition || {};
  return planVaultMigration({
    snapshots: topicSnapshots,
    cardSnapshots,
    fsrsStore: plugin?.settings?.fsrs_store || {},
    dateFormat,
    parseOptions: {
      singleLineCardSeparator: sep.singleLineCardSeparator || '::',
      singleLineReversedCardSeparator: sep.singleLineReversedCardSeparator || ':::',
      multilineCardSeparator: sep.multilineCardSeparator || '?',
      multilineReversedCardSeparator: sep.multilineReversedCardSeparator || '??',
    },
  });
}

async function readLastPluginMigrationBackup(plugin) {
  const backupPath = plugin?.settings?.last_migration_backup_path;
  if (!backupPath || typeof plugin?.app?.vault?.adapter?.read !== 'function') return null;
  try {
    return JSON.parse(await plugin.app.vault.adapter.read(backupPath));
  } catch {
    return null;
  }
}

function buildVaultFileCallbacks(plugin) {
  const readFile = async p => {
    const f = plugin._fileByPath(p);
    if (!f) throw new Error(`找不到文件：${p}`);
    return plugin.app.vault.read(f);
  };
  const processFile = typeof plugin?.app?.vault?.process === 'function'
    ? async (p, fn) => {
      const f = plugin._fileByPath(p);
      if (!f) throw new Error(`找不到文件：${p}`);
      return plugin.app.vault.process(f, fn);
    }
    : null;
  const writeFile = typeof plugin?.app?.vault?.modify === 'function'
    ? async (p, content) => {
      const f = plugin._fileByPath(p);
      if (!f) throw new Error(`找不到文件：${p}`);
      await plugin.app.vault.modify(f, content);
    }
    : null;
  return { readFile, processFile, writeFile };
}

async function executePluginVaultMigration(plugin, plan, cardPlan = null) {
  const batchId = `mig-${Date.now()}`;
  const backupDir = migrationBackupDirFor(plugin);
  const backupPath = `${backupDir}/${batchId}.json`;
  const adapter = plugin.app.vault.adapter;
  const saveBackup = async backup => {
    if (typeof adapter?.mkdir === 'function') {
      try { await adapter.mkdir(backupDir); } catch { /* may already exist */ }
    }
    await adapter.write(backupPath, JSON.stringify(backup, null, 2));
    if (!plugin.settings) plugin.settings = {};
    plugin.settings.last_migration_backup_path = backupPath;
    if (typeof plugin.saveSettings === 'function') await plugin.saveSettings();
  };

  const { readFile, processFile, writeFile } = buildVaultFileCallbacks(plugin);
  const result = await executeControlledMigration({
    plan,
    cardPlan,
    batchId,
    readFile,
    processFile,
    writeFile,
    getFsrsStore: () => (plugin.settings && typeof plugin.settings.fsrs_store === 'object' ? plugin.settings.fsrs_store : {}),
    saveFsrsStore: async nextStore => {
      if (!plugin.settings) plugin.settings = {};
      plugin.settings.fsrs_store = nextStore;
      if (typeof plugin.saveSettings === 'function') await plugin.saveSettings();
    },
    saveBackup,
  });

  if (typeof plugin._invalidateIRCollection === 'function') plugin._invalidateIRCollection(true);
  if (plugin._identityBridge && typeof plugin._identityBridge.syncFromRows === 'function') {
    plugin._identityBridge.syncFromRows();
  }
  return result;
}

async function rollbackPluginVaultMigration(plugin) {
  const backupPath = plugin?.settings?.last_migration_backup_path;
  if (!backupPath || typeof plugin?.app?.vault?.adapter?.read !== 'function') {
    return { missingBackup: true, result: null };
  }
  let backup = null;
  try {
    backup = JSON.parse(await plugin.app.vault.adapter.read(backupPath));
  } catch (error) {
    return { readError: error, result: null };
  }

  const { readFile, processFile, writeFile } = buildVaultFileCallbacks(plugin);
  const result = await rollbackControlledMigration({
    backup,
    readFile,
    processFile,
    writeFile,
    getFsrsStore: () => (plugin.settings && typeof plugin.settings.fsrs_store === 'object' ? plugin.settings.fsrs_store : {}),
    saveFsrsStore: async nextStore => {
      if (!plugin.settings) plugin.settings = {};
      plugin.settings.fsrs_store = nextStore;
      if (typeof plugin.saveSettings === 'function') await plugin.saveSettings();
    },
  });

  if (
    result.conflicts === 0
    && result.failed === 0
    && result.cardConflicts === 0
    && result.cardFailed === 0
    && result.storeConflicts === 0
    && plugin.settings
  ) {
    delete plugin.settings.last_migration_backup_path;
    if (typeof plugin.saveSettings === 'function') await plugin.saveSettings();
  }
  if (typeof plugin._invalidateIRCollection === 'function') plugin._invalidateIRCollection(true);
  if (plugin._identityBridge && typeof plugin._identityBridge.syncFromRows === 'function') {
    plugin._identityBridge.syncFromRows();
  }
  return { missingBackup: false, readError: null, result };
}

module.exports = {
  planVaultMigration,
  executeControlledMigration,
  rollbackControlledMigration,
  migrationBackupDirFor,
  readPluginMigrationSnapshots,
  previewPluginVaultMigration,
  readLastPluginMigrationBackup,
  executePluginVaultMigration,
  rollbackPluginVaultMigration,
};

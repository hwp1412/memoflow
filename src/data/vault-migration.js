'use strict';

const { previewMigration, executableEntries } = require('../scheduling/migration-plan.js');
const { mergeFrontmatter, assertAddOnly } = require('../scheduling/migration-frontmatter.js');
const { sha256Hex } = require('../scheduling/migration-hash.js');

function planVaultMigration({ snapshots = [], dateFormat = 'YYYY-MM-DD', uuidAllocator = null } = {}) {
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
      ? () => globalThis.crypto.randomUUID()
      : null);
  const plan = previewMigration(normalized, { dateFormat }, allocator ? { uuidAllocator: allocator } : {});
  const executable = executableEntries(plan);
  const blocked = plan.entries.filter(entry => entry.status === 'blocked');
  const manualReview = plan.entries.filter(entry => entry.status === 'manual-review');
  const conflicts = plan.entries.filter(entry => entry.status === 'conflict');
  return {
    plan,
    summary: plan.summary,
    executable,
    blocked,
    manualReview,
    conflicts,
  };
}

async function executeControlledMigration({
  plan,
  readFile,
  writeFile,
  saveBackup,
  batchId,
  createdAt = new Date().toISOString(),
} = {}) {
  if (!plan || !Array.isArray(plan.entries)) {
    throw new TypeError('executeControlledMigration requires a valid migration plan');
  }
  if (typeof readFile !== 'function' || typeof writeFile !== 'function' || typeof saveBackup !== 'function') {
    throw new TypeError('executeControlledMigration requires readFile, writeFile, and saveBackup callbacks');
  }
  const effectiveBatchId = batchId || `mig-${Date.now()}`;
  const targets = executableEntries(plan);
  if (!targets.length) {
    return {
      ok: true,
      batchId: effectiveBatchId,
      applied: 0,
      conflicts: 0,
      failed: 0,
      backup: null,
      results: [],
    };
  }

  // Phase 1: pre-flight read, hash, add-only check, and backup BEFORE any note write.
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
    try {
      assertAddOnly(beforeContent, entry.fieldsToAdd);
    } catch (error) {
      conflicts += 1;
      results.push({ path: entry.path, status: 'conflict', reason: error.message || '目标字段已存在，拒绝覆盖' });
      continue;
    }
    const beforeHash = sha256Hex(beforeContent);
    const backupEntry = {
      path: entry.path,
      beforeHash,
      beforeContent,
      afterHash: null,
      fieldsAdded: Object.keys(entry.fieldsToAdd),
      status: 'prepared',
    };
    backupEntries.push(backupEntry);
    preparedTargets.push({ entry, backupEntry, beforeContent });
  }

  const backup = {
    version: 1,
    batchId: effectiveBatchId,
    planId: plan.planId || null,
    createdAt,
    entries: backupEntries,
  };

  if (!preparedTargets.length) {
    return {
      ok: true,
      batchId: effectiveBatchId,
      applied: 0,
      conflicts,
      failed: 0,
      backup: null,
      results,
    };
  }

  // Must succeed BEFORE modifying a single Markdown file.
  await saveBackup(backup);

  // Phase 2: per-file add-only migration write.
  let applied = 0;
  let failed = 0;
  for (const item of preparedTargets) {
    try {
      const nextContent = mergeFrontmatter(item.beforeContent, item.entry.fieldsToAdd);
      await writeFile(item.entry.path, nextContent);
      item.backupEntry.afterHash = sha256Hex(nextContent);
      item.backupEntry.status = 'applied';
      applied += 1;
      results.push({ path: item.entry.path, status: 'applied' });
    } catch (error) {
      item.backupEntry.status = 'failed';
      failed += 1;
      results.push({ path: item.entry.path, status: 'failed', reason: error.message || '写入失败' });
    }
  }

  // Phase 3: update backup manifest with final hashes & outcomes.
  await saveBackup(backup);

  return {
    ok: failed === 0,
    batchId: effectiveBatchId,
    applied,
    conflicts,
    failed,
    backup,
    results,
  };
}

async function rollbackControlledMigration({ backup, readFile, writeFile } = {}) {
  if (!backup || !Array.isArray(backup.entries)) {
    throw new TypeError('rollbackControlledMigration requires a valid backup manifest');
  }
  if (typeof readFile !== 'function' || typeof writeFile !== 'function') {
    throw new TypeError('rollbackControlledMigration requires readFile and writeFile callbacks');
  }

  let restored = 0;
  let conflicts = 0;
  let failed = 0;
  const results = [];

  for (const entry of backup.entries) {
    if (entry.status !== 'applied') continue;
    let currentContent = '';
    try {
      currentContent = await readFile(entry.path);
    } catch (error) {
      failed += 1;
      results.push({ path: entry.path, status: 'failed', reason: error.message || '读取失败' });
      continue;
    }
    const currentHash = sha256Hex(currentContent);
    if (entry.afterHash && currentHash !== entry.afterHash) {
      conflicts += 1;
      results.push({
        path: entry.path,
        status: 'conflict',
        reason: '文件在迁移后已被修改，已保护未覆盖',
      });
      continue;
    }
    try {
      await writeFile(entry.path, entry.beforeContent);
      restored += 1;
      results.push({ path: entry.path, status: 'restored' });
    } catch (error) {
      failed += 1;
      results.push({ path: entry.path, status: 'failed', reason: error.message || '恢复写入失败' });
    }
  }

  return {
    ok: failed === 0,
    restored,
    conflicts,
    failed,
    results,
  };
}

module.exports = {
  planVaultMigration,
  executeControlledMigration,
  rollbackControlledMigration,
};

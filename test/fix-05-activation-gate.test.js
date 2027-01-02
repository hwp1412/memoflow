'use strict';

// FIX-05: Activation gate blockers must be deduplicated (BACKUP_NOT_VERIFIED
// appears at most once), and plain Markdown notes without YAML frontmatter
// inside Sources/Extracts/Cards must not be counted as unindexed or trigger
// MIGRATION_INDEX_UNKNOWN.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createActivationCoordinator } = require('../src/integration/activation-coordinator.js');
const { createPlugin, makeFile, makeSettings, getNotices } = require('./helpers/obsidian-mock.js');
const { uuid } = require('./helpers/unified-fixtures.js');

test('FIX-05: plain Markdown notes without frontmatter in Cards do not trigger MIGRATION_INDEX_UNKNOWN', () => {
  const { plugin, app } = createPlugin({ settings: makeSettings() });
  // One migrated topic with mf_id and one plain Markdown note with no YAML frontmatter.
  makeFile(app, 'Sources/Migrated.md', {
    type: 'source',
    status: 'active',
    mf_id: uuid(101),
    mf_revision: 0,
    mf_scheduler_version: 1,
  }, '# Migrated\n');
  const plainCard = makeFile(app, 'Cards/PlainNote.md', {}, 'Just a plain note without frontmatter.');
  const origGetFileCache = app.metadataCache.getFileCache.bind(app.metadataCache);
  app.metadataCache.getFileCache = file => {
    // Real Obsidian returns {} (no frontmatter key) for a parsed file without YAML.
    if (file === plainCard) return {};
    return origGetFileCache(file);
  };

  const evidence = plugin._mfUs1ActivationEvidence();
  assert.equal(evidence.indexComplete, true);
  assert.equal(evidence.unindexedFiles, 0);
  assert.deepEqual(evidence.unindexedFilePaths, []);
  assert.equal(evidence.plainNoteCount, 1);
  assert.equal(evidence.topicCount, 1);
  assert.equal(evidence.legacyTopicCount, 0);

  const status = plugin.mfUs1ActivationStatus();
  assert.equal(Boolean(status.evaluation.migration.indexUnknown), false);
  assert.equal(status.evaluation.blockers.includes('MIGRATION_INDEX_UNKNOWN'), false);
  assert.equal(status.diagnostics ? false : true, true);

  const diagnostics = plugin.mfUs1ActivationDiagnostics();
  assert.equal(diagnostics.plainNoteCount, 1);
  assert.deepEqual(diagnostics.unindexedFilePaths, []);
});

test('FIX-05: genuinely unindexed file (metadataCache returns null) still fails closed and reports path', async () => {
  const { plugin, app } = createPlugin({ settings: makeSettings() });
  const unindexed = makeFile(app, 'Extracts/NotReady.md', { type: 'extract', status: 'active' }, '# Pending\n');
  const origGetFileCache = app.metadataCache.getFileCache.bind(app.metadataCache);
  app.metadataCache.getFileCache = file => (file === unindexed ? null : origGetFileCache(file));

  const evidence = plugin._mfUs1ActivationEvidence();
  assert.equal(evidence.indexComplete, false);
  assert.equal(evidence.unindexedFiles, 1);
  assert.deepEqual(evidence.unindexedFilePaths, ['Extracts/NotReady.md']);

  const status = plugin.mfUs1ActivationStatus();
  assert.equal(status.evaluation.migration.indexUnknown, true);
  assert.ok(status.evaluation.blockers.includes('MIGRATION_INDEX_UNKNOWN'));

  const result = await plugin.mfUs1ActivateUnified();
  assert.equal(result.ok, false);
  assert.equal(result.blockers.filter(code => code === 'BACKUP_NOT_VERIFIED').length, 1);
  assert.deepEqual(plugin.mfUs1ActivationDiagnostics().unindexedFilePaths, ['Extracts/NotReady.md']);
  assert.match(getNotices(app).join('\n'), /MIGRATION_INDEX_UNKNOWN/);
});

test('FIX-05: blockers contain no duplicate error codes (BACKUP_NOT_VERIFIED appears at most once)', () => {
  const coordinator = createActivationCoordinator({ approvalProvider: () => true });
  const evaluation = coordinator.evaluate({
    legacyTopicCount: 2,
    topicCount: 2,
    indexComplete: true,
    migrationPlan: null,
    backupVerified: false,
    userConfirmed: false,
    pendingEvents: ['e1'],
    recoveryHealthy: false,
    blockedTopicIds: ['t1'],
    duplicateIds: ['d1'],
  });
  const backupOccurrences = evaluation.blockers.filter(code => code === 'BACKUP_NOT_VERIFIED').length;
  assert.equal(backupOccurrences, 1, `expected BACKUP_NOT_VERIFIED once, got ${evaluation.blockers.join(', ')}`);
  assert.equal(new Set(evaluation.blockers).size, evaluation.blockers.length, 'blockers must be unique');

  const auth = coordinator.authorize({
    legacyTopicCount: 2,
    indexComplete: true,
    migrationPlan: null,
    backupVerified: false,
    userConfirmed: false,
  });
  assert.equal(auth.ok, false);
  assert.equal(auth.blockers.filter(code => code === 'BACKUP_NOT_VERIFIED').length, 1);
  assert.equal(new Set(auth.blockers).size, auth.blockers.length);
});

test('FIX-05: legacy topics without mf_id expose exact paths and count in diagnostics', () => {
  const { plugin, app } = createPlugin({ settings: makeSettings() });
  makeFile(app, 'Sources/LegacyOne.md', { type: 'source', status: 'active' }, '# Legacy\n');
  const diagnostics = plugin.mfUs1ActivationDiagnostics();
  assert.equal(diagnostics.legacyTopicCount, 1);
  assert.deepEqual(diagnostics.legacyTopicPaths, ['Sources/LegacyOne.md']);
});

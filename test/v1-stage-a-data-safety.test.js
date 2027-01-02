'use strict';

// Stage A — data safety foundation tests for MF-QA-02 and MF-QA-04.

const test = require('node:test');
const assert = require('node:assert/strict');
const dateCore = require('../date-core.js');
const fsrs = require('../src/fsrs/index.js');
const {
  UUID_V4_RE,
  EntityIdentityIndex,
  createIdentityIndexBridge,
  backupPluginDataJson,
} = require('../src/data/identity-index.js');
const { attachObsidianInterop } = require('../src/integration/obsidian-interop-wiring.js');
const {
  createPlugin,
  makeFile,
  makeSettings,
  withFrozenDate,
  createElement,
} = require('./helpers/obsidian-mock.js');

function collectElements(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  out.push(node);
  for (const child of node.children || []) collectElements(child, out);
  return out;
}

function collectText(node) {
  if (!node || typeof node !== 'object') return '';
  return [node.textContent || '', ...(node.children || []).map(collectText)].join(' ');
}

function attachMemoryAdapter(app, initialFiles = {}, { writeError = null } = {}) {
  const files = new Map(Object.entries(initialFiles));
  const dirs = new Set();
  const writes = [];
  app.vault.configDir = '.obsidian';
  app.vault.adapter = {
    async mkdir(dir) { dirs.add(dir); },
    async read(p) {
      if (!files.has(p)) throw new Error(`missing adapter file: ${p}`);
      return files.get(p);
    },
    async write(p, data) {
      if (writeError) throw writeError;
      files.set(p, String(data));
      writes.push({ path: p, data: String(data) });
    },
  };
  return { files, dirs, writes };
}

test('MF-QA-02: duplicate mf_id blocks review, forget, undo, seedInitialSchedule, and card projection writes', async t => {
  const frozen = withFrozenDate(t);
  const today = dateCore.formatDate(frozen, 'YYYY-MM-DD');
  const settings = makeSettings({}, today);
  const { plugin, app } = createPlugin({ settings, today });
  attachObsidianInterop(plugin);

  const sharedId = '11111111-1111-4111-8111-111111111111';
  const origFile = makeFile(app, 'Cards/Orig.md', { type: 'card', status: 'active', mf_id: sharedId }, 'Q?\n?\nA.');
  const copyFile = makeFile(app, 'Cards/Orig copy.md', { type: 'card', status: 'active', mf_id: sharedId }, 'Q?\n?\nA.');
  plugin.getIRRows = () => [
    { tfile: origFile, file: origFile, fm: app.vault.readFm(origFile) },
    { tfile: copyFile, file: copyFile, fm: app.vault.readFm(copyFile) },
  ];

  let saveCalls = 0;
  const origSave = plugin.saveSettings.bind(plugin);
  plugin.saveSettings = async () => { saveCalls += 1; return origSave(); };

  const scheduler = plugin.getActiveCardScheduler();
  const cardUid = `${sharedId}::basic-0`;

  // Seed an initial review while there is only one note (to verify undo is also blocked once duplicated).
  plugin.identityIndex = new EntityIdentityIndex();
  plugin._identityBridge = createIdentityIndexBridge({
    app,
    plugin,
    index: plugin.identityIndex,
    parseCardNoteWithDiagnostics: fsrs.parser.parseCardNoteWithDiagnostics,
  });
  const firstReview = await scheduler.review(cardUid, 3, { file: origFile, dateIso: today });
  assert.equal(firstReview.ok, true);
  // Drain firstReview's async outbox flush before counting blocked calls.
  await plugin.flushAnalyticsEvents();
  saveCalls = 0;
  const snapshotBeforeConflict = JSON.stringify(plugin.settings.fsrs_store);

  // Sync full Vault — duplicate mf_id must be detected.
  const syncRes = plugin._identityBridge.syncFromVault();
  assert.equal(syncRes.conflicts.length, 1);
  assert.equal(plugin.identityIndex.isDuplicateId(sharedId), true);
  assert.deepEqual(plugin.identityIndex.getDuplicatePaths(sharedId), ['Cards/Orig copy.md', 'Cards/Orig.md']);

  const reviewBlocked = await scheduler.review(cardUid, 1, { file: copyFile, dateIso: today });
  assert.equal(reviewBlocked.ok, false);
  assert.equal(reviewBlocked.blocked, true);
  assert.equal(reviewBlocked.code, 'E_DUPLICATE_MF_ID');
  assert.deepEqual(reviewBlocked.paths, ['Cards/Orig copy.md', 'Cards/Orig.md']);

  const forgetBlocked = await scheduler.forget(cardUid, { file: copyFile, dateIso: today });
  assert.equal(forgetBlocked.ok, false);
  assert.equal(forgetBlocked.blocked, true);
  assert.equal(forgetBlocked.code, 'E_DUPLICATE_MF_ID');

  const undoBlocked = await scheduler.undoReview(firstReview.event.eventId);
  assert.equal(undoBlocked.ok, false);
  assert.equal(undoBlocked.blocked, true);
  assert.equal(undoBlocked.code, 'E_DUPLICATE_MF_ID');

  const seedBlocked = await scheduler.seedInitialSchedule(
    [{ cardUid, initialDueDate: today }],
    { file: copyFile, noteId: sharedId, today },
  );
  assert.equal(seedBlocked.ok, false);
  assert.equal(seedBlocked.blocked, true);
  assert.equal(seedBlocked.code, 'E_DUPLICATE_MF_ID');
  assert.equal(seedBlocked.seededCount, 0);

  const projBlocked = await plugin.syncCardNoteProjection(copyFile);
  assert.equal(projBlocked.ok, false);
  assert.equal(projBlocked.written, false);
  assert.equal(projBlocked.blocked, true);
  assert.equal(projBlocked.code, 'E_DUPLICATE_MF_ID');

  assert.equal(JSON.stringify(plugin.settings.fsrs_store), snapshotBeforeConflict, 'fsrs_store must remain untouched');
  assert.equal(saveCalls, 0, 'no saveSettings call may happen when blocked');
});

test('MF-QA-02: review view shows conflict paths and regenerateNoteMfId restores independent scheduling', async t => {
  const frozen = withFrozenDate(t);
  const today = dateCore.formatDate(frozen, 'YYYY-MM-DD');
  const settings = makeSettings({}, today);
  const { plugin, app } = createPlugin({ settings, today });
  attachObsidianInterop(plugin);

  const sharedId = '22222222-2222-4222-8222-222222222222';
  const origFile = makeFile(app, 'Cards/Alpha.md', { type: 'card', status: 'active', mf_id: sharedId }, 'Alpha Q\n?\nAlpha A');
  const copyFile = makeFile(app, 'Cards/Alpha copy.md', { type: 'card', status: 'active', mf_id: sharedId }, 'Alpha Q\n?\nAlpha A');
  plugin.getIRRows = () => [
    { tfile: origFile, file: origFile, fm: app.vault.readFm(origFile) },
    { tfile: copyFile, file: copyFile, fm: app.vault.readFm(copyFile) },
  ];
  plugin.settings.fsrs_store = plugin.settings.fsrs_store || {};
  plugin.settings.fsrs_store[`${sharedId}::basic-0`] = {
    state: 'review',
    due: '2026-12-30',
    stability: 14,
    difficulty: 4.5,
    reps: 5,
    lapses: 1,
    lastReview: today,
  };
  plugin.settings.fsrs_store['Cards/Alpha copy.md#basic-0'] = {
    state: 'review',
    due: today,
    stability: 3,
    difficulty: 5.5,
    reps: 2,
    lapses: 0,
    lastReview: today,
  };

  // Load MemoFlowReviewView using the repo's obsidian mock style
  const makeDomEl = tag => {
    const node = createElement(tag);
    node.append = (...items) => {
      for (const item of items) {
        if (item) node.appendChild(item);
      }
    };
    node.remove = () => {};
    const origAppendChild = node.appendChild.bind(node);
    node.appendChild = child => origAppendChild(child);
    return node;
  };
  const prevDocument = global.document;
  global.document = { createElement: tag => makeDomEl(tag) };
  try {
    const path = require('node:path');
    const Module = require('node:module');
    const reviewPath = path.join(__dirname, '..', 'src', 'views', 'review-view.js');
    const { TFile } = app.vault.getAbstractFileByPath('Cards/Alpha.md').constructor === Function
      ? { TFile: class {} }
      : { TFile: origFile.constructor };
    const origLoad = Module._load;
    delete require.cache[reviewPath];
    Module._load = function load(request, parent, isMain) {
      if (request === 'obsidian') {
        return {
          ItemView: class { constructor(leaf) { this.leaf = leaf; this.contentEl = createElement('div'); } },
          Notice: class {},
          MarkdownRenderer: { render: async (_app, md, target) => { target.textContent = String(md || ''); } },
          TFile,
        };
      }
      return origLoad.apply(this, arguments);
    };

    let MemoFlowReviewView;
    try {
      ({ MemoFlowReviewView } = require(reviewPath));
    } finally {
      Module._load = origLoad;
      delete require.cache[reviewPath];
    }

    const view = new MemoFlowReviewView({}, plugin);
    view.app = app;
    await view.configure({ mode: 'cards', paths: [copyFile.path] });

    const text = collectText(view.contentEl);
    assert.match(text, /检测到重复 mf_id/);
    assert.match(text, /Cards\/Alpha\.md/);
    assert.match(text, /Cards\/Alpha copy\.md/);
    assert.match(text, /为当前副本重新生成 mf_id（重置为新卡）/);
    assert.doesNotMatch(text, /显示答案/, 'reveal button must not render while conflicted');

    const regenBtn = collectElements(view.contentEl).find(el => el.className?.includes?.('mf-rv-regenerate-id'));
    assert.ok(regenBtn, 'regenerate button must be present');

    const regenRes = await plugin.regenerateNoteMfId(copyFile);
    assert.equal(regenRes.ok, true);
    assert.match(regenRes.newMfId, UUID_V4_RE);
    assert.notEqual(regenRes.newMfId, sharedId);
    assert.equal(regenRes.conflictCleared, true);
    assert.equal(app.vault.readFm(copyFile).mf_id, regenRes.newMfId);
    assert.equal(app.vault.readFm(origFile).mf_id, sharedId);
    assert.equal(plugin.identityIndex.isDuplicateId(sharedId), false);
    // Original progress preserved; only the copy's legacy path key was removed.
    assert.equal(plugin.settings.fsrs_store[`${sharedId}::basic-0`].reps, 5);
    assert.equal(plugin.settings.fsrs_store['Cards/Alpha copy.md#basic-0'], undefined);

    // Re-rendering the copy now unblocks review as a fresh card.
    await view.render();
    const textAfter = collectText(view.contentEl);
    assert.doesNotMatch(textAfter, /检测到重复 mf_id/);
    assert.match(textAfter, /显示答案/);

    // Both notes can now be graded independently.
    const scheduler = plugin.getActiveCardScheduler();
    const rCopy = await scheduler.review(`${regenRes.newMfId}::basic-0`, 3, { file: copyFile, dateIso: today });
    const rOrig = await scheduler.review(`${sharedId}::basic-0`, 3, { file: origFile, dateIso: today });
    assert.equal(rCopy.ok, true);
    assert.equal(rOrig.ok, true);
    assert.equal(plugin.settings.fsrs_store[`${sharedId}::basic-0`].reps, 6);
    assert.equal(plugin.settings.fsrs_store[`${regenRes.newMfId}::basic-0`].reps, 1);
  } finally {
    global.document = prevDocument;
  }
});

test('MF-QA-02: deleting either duplicate file clears the conflict without marking surviving note orphaned', () => {
  const sharedId = '33333333-3333-4333-8333-333333333333';
  const stableUid = `${sharedId}::basic-0`;

  // Case A: delete secondary copy
  const idxA = new EntityIdentityIndex();
  const storeA = {
    [stableUid]: { reps: 4, state: 'review' },
    'Cards/Copy.md#basic-0': { reps: 1, state: 'learning' },
  };
  idxA.register({ id: sharedId, path: 'Cards/Orig.md', type: 'card' });
  idxA.register({ id: sharedId, path: 'Cards/Copy.md', type: 'card' });
  const delCopy = idxA.handleDelete('Cards/Copy.md', { fsrsStore: storeA });
  assert.equal(delCopy.resolvedDuplicate, true);
  assert.equal(idxA.isDuplicateId(sharedId), false);
  assert.equal(idxA.getPath(sharedId), 'Cards/Orig.md');
  assert.equal(storeA[stableUid].orphanedAt, undefined, 'original stable entry must NOT be marked orphaned');
  assert.ok(storeA['Cards/Copy.md#basic-0'].orphanedAt, 'deleted copy legacy key should be marked orphaned');

  // Case B: delete original primary file with promoteDuplicateSurvivor — surviving copy is promoted
  const idxB = new EntityIdentityIndex();
  const storeB = { [stableUid]: { reps: 4, state: 'review' } };
  idxB.register({ id: sharedId, path: 'Cards/Orig.md', type: 'card' });
  idxB.register({ id: sharedId, path: 'Cards/Copy.md', type: 'card' });
  const delOrig = idxB.handleDelete('Cards/Orig.md', { fsrsStore: storeB, promoteDuplicateSurvivor: true });
  assert.equal(delOrig.resolvedDuplicate, true);
  assert.equal(idxB.isDuplicateId(sharedId), false);
  assert.equal(idxB.getPath(sharedId), 'Cards/Copy.md');
  assert.equal(idxB.getId('Cards/Copy.md'), sharedId);
  assert.equal(storeB[stableUid].orphanedAt, undefined, 'surviving copy must NOT be marked orphaned');

  // Case C: bridge onDelete detects live survivor in Vault and promotes automatically
  const idxC = new EntityIdentityIndex();
  const storeC = { [stableUid]: { reps: 6, state: 'review' } };
  const fakeApp = {
    vault: {
      getAbstractFileByPath: p => (p === 'Cards/Copy.md' ? { path: p } : null),
    },
  };
  const bridgeC = createIdentityIndexBridge({
    app: fakeApp,
    plugin: { settings: { fsrs_store: storeC } },
    index: idxC,
  });
  idxC.register({ id: sharedId, path: 'Cards/Orig.md', type: 'card' });
  idxC.register({ id: sharedId, path: 'Cards/Copy.md', type: 'card' });
  const bridgeDel = bridgeC.onDelete({ path: 'Cards/Orig.md' });
  assert.equal(bridgeDel.resolvedDuplicate, true);
  assert.equal(idxC.getPath(sharedId), 'Cards/Copy.md');
  assert.equal(storeC[stableUid].orphanedAt, undefined);
});

test('MF-QA-04: cross-folder moved live cards are never misclassified as orphans when getIRRows is folder-scoped', async t => {
  const frozen = withFrozenDate(t);
  const today = dateCore.formatDate(frozen, 'YYYY-MM-DD');
  const settings = makeSettings({}, today);
  const { plugin, app } = createPlugin({ settings, today });
  attachMemoryAdapter(app, { '.obsidian/plugins/memoflow/data.json': JSON.stringify({ settings: true }) });

  const inFolderId = '44444444-4444-4444-8444-444444444444';
  const movedStableId = '55555555-5555-4555-8555-555555555555';

  const inFolderFile = makeFile(app, 'Cards/Inside.md', { type: 'card', status: 'active', mf_id: inFolderId }, 'Q1\n?\nA1');
  makeFile(app, 'Archive/MovedStable.md', { type: 'card', status: 'active', mf_id: movedStableId }, 'Q2\n?\nA2');
  makeFile(app, 'Inbox/MovedLegacy.md', { type: 'card', status: 'active' }, 'Q3\n?\nA3');

  // Deliberately restrict getIRRows() to default Cards/ folder only!
  plugin.getIRRows = () => [{ tfile: inFolderFile, file: inFolderFile, fm: app.vault.readFm(inFolderFile) }];

  plugin.settings.fsrs_store = {
    [`${inFolderId}::basic-0`]: { state: 'review', reps: 2, lapses: 0, due: today },
    [`${movedStableId}::basic-0`]: { state: 'review', reps: 7, lapses: 1, due: today },
    'Inbox/MovedLegacy.md#basic-0': { state: 'review', reps: 3, lapses: 0, due: today },
  };

  const report = await plugin.diagnoseVaultState();
  assert.equal(report.scanSource, 'vault');
  assert.ok(report.totalMarkdownFiles >= 3);
  assert.equal(report.activePaths.has('Cards/Inside.md'), true);
  assert.equal(report.activePaths.has('Archive/MovedStable.md'), true);
  assert.equal(report.activePaths.has('Inbox/MovedLegacy.md'), true);
  assert.equal(report.orphans.orphanedKeys.length, 0);

  const cleanup = await plugin.cleanupOrphanedCardStates({ dryRun: false, requireBackup: true });
  assert.equal(cleanup.ok, true);
  assert.equal(cleanup.removedCount, 0);
  assert.equal(plugin.settings.fsrs_store[`${movedStableId}::basic-0`].reps, 7);
  assert.equal(plugin.settings.fsrs_store['Inbox/MovedLegacy.md#basic-0'].reps, 3);
});

test('MF-QA-04: sub-card-level orphan check detects deleted cloze c4 while preserving live c1..c3', async t => {
  const frozen = withFrozenDate(t);
  const today = dateCore.formatDate(frozen, 'YYYY-MM-DD');
  const settings = makeSettings({}, today);
  const { plugin, app } = createPlugin({ settings, today });
  const adapterState = attachMemoryAdapter(app, {
    '.obsidian/plugins/memoflow/data.json': JSON.stringify({ sentinel: 'before-cleanup' }),
  });

  const noteId = '66666666-6666-4666-8666-666666666666';
  const deletedNoteId = '77777777-7777-4777-8777-777777777777';

  makeFile(app, 'Cards/MultiCloze.md', { type: 'card', status: 'active', mf_id: noteId }, '{{c1::One}} {{c2::Two}} {{c3::Three}}');
  makeFile(app, 'Cards/LegacyCloze.md', { type: 'card', status: 'active' }, '{{c1::A}} {{c2::B}}');

  plugin.settings.fsrs_store = {
    [`${noteId}::cloze-1`]: { state: 'review', reps: 4, lapses: 0, due: today },
    [`${noteId}::cloze-2`]: { state: 'review', reps: 3, lapses: 1, due: today },
    [`${noteId}::cloze-3`]: { state: 'review', reps: 2, lapses: 0, due: today },
    [`${noteId}::cloze-4`]: { state: 'review', reps: 9, lapses: 2, due: '2026-12-20' },
    'Cards/LegacyCloze.md#cloze-1': { state: 'review', reps: 1, lapses: 0, due: today },
    'Cards/LegacyCloze.md#cloze-4': { state: 'review', reps: 5, lapses: 0, due: '2026-12-19' },
    [`${deletedNoteId}::basic-0`]: { state: 'review', reps: 6, lapses: 1, due: '2026-12-18' },
  };

  let saveCalls = 0;
  const origSave = plugin.saveSettings.bind(plugin);
  plugin.saveSettings = async () => { saveCalls += 1; return origSave(); };

  // Read-only diagnosis must make zero writes.
  const report = await plugin.diagnoseVaultState();
  assert.equal(saveCalls, 0);
  assert.equal(adapterState.writes.length, 0);
  assert.deepEqual(
    new Set(report.orphans.orphanedKeys),
    new Set([`${noteId}::cloze-4`, 'Cards/LegacyCloze.md#cloze-4', `${deletedNoteId}::basic-0`]),
  );

  const c4Entry = report.orphans.entries.find(e => e.cardId === `${noteId}::cloze-4`);
  assert.equal(c4Entry.reason, 'deleted-subcard');
  assert.equal(c4Entry.subCardId, 'cloze-4');
  assert.equal(c4Entry.filePath, 'Cards/MultiCloze.md');

  const legacyC4Entry = report.orphans.entries.find(e => e.cardId === 'Cards/LegacyCloze.md#cloze-4');
  assert.equal(legacyC4Entry.reason, 'deleted-subcard');

  const missingNoteEntry = report.orphans.entries.find(e => e.cardId === `${deletedNoteId}::basic-0`);
  assert.equal(missingNoteEntry.reason, 'missing-note');

  // Cleanup backs up data.json BEFORE removing only the 3 orphans.
  const cleaned = await plugin.cleanupOrphanedCardStates({ dryRun: false, requireBackup: true });
  assert.equal(cleaned.ok, true);
  assert.equal(cleaned.removedCount, 3);
  assert.ok(cleaned.backupPath?.startsWith('.obsidian/plugins/memoflow/data-backups/data-backup-'));
  assert.equal(adapterState.writes.length, 1);
  assert.equal(adapterState.files.get(cleaned.backupPath), JSON.stringify({ sentinel: 'before-cleanup' }));
  assert.equal(plugin.settings.fsrs_store[`${noteId}::cloze-1`].reps, 4);
  assert.equal(plugin.settings.fsrs_store[`${noteId}::cloze-2`].reps, 3);
  assert.equal(plugin.settings.fsrs_store[`${noteId}::cloze-3`].reps, 2);
  assert.equal(plugin.settings.fsrs_store[`${noteId}::cloze-4`], undefined);
  assert.equal(plugin.settings.fsrs_store['Cards/LegacyCloze.md#cloze-1'].reps, 1);
  assert.equal(plugin.settings.fsrs_store['Cards/LegacyCloze.md#cloze-4'], undefined);
  assert.equal(plugin.settings.fsrs_store[`${deletedNoteId}::basic-0`], undefined);
});

test('MF-QA-04: parse-error and duplicate-mf_id notes are protected from orphan cleanup, and backup failure aborts fail-closed', async t => {
  const frozen = withFrozenDate(t);
  const today = dateCore.formatDate(frozen, 'YYYY-MM-DD');
  const settings = makeSettings({}, today);
  const { plugin, app } = createPlugin({ settings, today });
  attachMemoryAdapter(app, {}, { writeError: new Error('disk full') });

  const badSyntaxId = '88888888-8888-4888-8888-888888888888';
  const dupId = '99999999-9999-4999-8999-999999999999';
  const orphanId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  makeFile(app, 'Cards/BadSyntax.md', { type: 'card', status: 'active', mf_id: badSyntaxId }, '这是一段忘记写分隔符的普通正文。');
  makeFile(app, 'Cards/Dup1.md', { type: 'card', status: 'active', mf_id: dupId }, 'Q\n?\nA');
  makeFile(app, 'Cards/Dup2.md', { type: 'card', status: 'active', mf_id: dupId }, 'Q\n?\nA');

  plugin.settings.fsrs_store = {
    [`${badSyntaxId}::basic-0`]: { state: 'review', reps: 5, lapses: 0, due: today },
    [`${dupId}::basic-0`]: { state: 'review', reps: 4, lapses: 0, due: today },
    [`${orphanId}::basic-0`]: { state: 'review', reps: 1, lapses: 0, due: today },
  };

  const report = await plugin.diagnoseVaultState();
  assert.deepEqual(report.orphans.orphanedKeys, [`${orphanId}::basic-0`], 'only true orphan may be reported');
  assert.equal(report.skippedNotes.length, 1);
  assert.equal(report.skippedNotes[0].path, 'Cards/BadSyntax.md');
  assert.equal(report.skippedNotes[0].code, 'E_PARSE_ERROR');
  assert.equal(report.duplicates.length, 1);

  // Backup failure MUST abort cleanup without deleting anything!
  const backupFail = await backupPluginDataJson(plugin, { reason: 'unit-test' });
  assert.equal(backupFail.ok, false);
  const aborted = await plugin.cleanupOrphanedCardStates({ dryRun: false, requireBackup: true });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.code, 'E_BACKUP_FAILED');
  assert.equal(aborted.removedCount, 0);
  assert.ok(plugin.settings.fsrs_store[`${orphanId}::basic-0`], 'store must remain untouched when backup fails');
  assert.ok(plugin.settings.fsrs_store[`${badSyntaxId}::basic-0`]);
  assert.ok(plugin.settings.fsrs_store[`${dupId}::basic-0`]);
});

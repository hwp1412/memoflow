'use strict';

// End-to-end cross-module integration test suite for MemoFlow 1.0 architecture
// (Agents 1 + 2 + 3 + 4 + 5 unified on feat/arch-integration-all).
//
// Exercises the real wired plugin lifecycle (MemoFlowPlugin + BasePlugin) over an
// in-memory Obsidian mock vault & virtual JSONL adapter — never touching any real vault.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createPlugin, makeFile, makeSettings } = require('./helpers/obsidian-mock.js');
const { buildModel } = require('../src/data/model.js');
const { handleDashboardAnalyticsAction } = require('../src/analytics/dashboard-adapter.js');
const {
  generateUuidV4,
  isStableCardUid,
  parseCardUid,
} = require('../src/data/identity-index.js');
const { RATINGS } = require('../src/fsrs/fsrs-engine.js');
const topicCore = require('../topic-core.js');

const auditPromise = import('../scripts/e2e-audit.mjs');

function attachVirtualVaultAdapter(app) {
  const files = new Map();
  const dirs = new Set();
  const norm = p => String(p || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
  app.vault.adapter = {
    async exists(relPath) {
      const k = norm(relPath);
      return files.has(k) || dirs.has(k);
    },
    async mkdir(relPath) {
      dirs.add(norm(relPath));
    },
    async read(relPath) {
      const k = norm(relPath);
      if (!files.has(k)) throw new Error(`ENOENT: ${k}`);
      return files.get(k);
    },
    async write(relPath, content) {
      const k = norm(relPath);
      const dir = k.includes('/') ? k.slice(0, k.lastIndexOf('/')) : '';
      if (dir) dirs.add(dir);
      files.set(k, String(content));
    },
    async append(relPath, content) {
      const k = norm(relPath);
      const prev = files.has(k) ? files.get(k) : '';
      await this.write(k, prev + String(content));
    },
    async list(relDir) {
      const prefix = norm(relDir);
      const matchedFiles = [];
      for (const key of files.keys()) {
        if (!prefix || key.startsWith(`${prefix}/`)) matchedFiles.push(key);
      }
      return { files: matchedFiles.sort(), folders: [] };
    },
    _dump() {
      return Object.fromEntries(files.entries());
    },
  };
  return app.vault.adapter;
}

async function createWiredMemoFlowPlugin({ settingsOverrides = {} } = {}) {
  const { plugin, app } = createPlugin({ settings: makeSettings(settingsOverrides) });
  const adapter = attachVirtualVaultAdapter(app);

  // Enhance mock workspace to record openFile & openLinkText targets for SourceOpener tests.
  const openedFiles = [];
  const makeLeaf = () => ({
    view: { file: null, editor: null },
    async openFile(file, state) {
      this.view.file = file;
      openedFiles.push({ file, path: file?.path || null, state: state || null });
    },
    detach() {},
  });
  app.workspace.getLeaf = () => makeLeaf();
  app.workspace.getLeavesOfType = () => [];
  app.workspace.setActiveLeaf = () => {};
  app.workspace.revealLeaf = () => {};
  app.workspace.openLinkText = async (linktext, sourcePath) => {
    const clean = String(linktext || '').split('#')[0];
    const file = app.vault.getAbstractFileByPath(clean) || { path: clean };
    openedFiles.push({ file, path: file.path, linktext, sourcePath });
  };
  app.workspace.onLayoutReady = cb => { if (typeof cb === 'function') cb(); };

  // Ensure vault.rename simulates real rename on app.vault.entries + triggers registered rename listeners.
  const renameListeners = [];
  const origVaultOn = app.vault.on.bind(app.vault);
  app.vault.on = (eventName, cb) => {
    if (eventName === 'rename') renameListeners.push(cb);
    return origVaultOn(eventName, cb);
  };
  app.vault.rename = async (file, newPath) => {
    const oldPath = file.path;
    const entry = app.vault.entries.get(oldPath);
    if (entry) {
      app.vault.entries.delete(oldPath);
      file.path = newPath;
      file.name = path.basename(newPath);
      file.basename = path.basename(newPath, path.extname(newPath));
      app.vault.entries.set(newPath, entry);
      if (newPath.includes('/')) {
        const dir = newPath.slice(0, newPath.lastIndexOf('/'));
        const folder = app.vault.addFolder(dir);
        if (folder && !folder.children.includes(file)) folder.children.push(file);
      }
    }
    for (const cb of renameListeners) cb(file, oldPath);
    return file;
  };

  // Stub Obsidian host lifecycle hooks not implemented on minimal MockPlugin.
  plugin.registerMarkdownCodeBlockProcessor = () => {};
  plugin.registerMarkdownPostProcessor = () => {};
  plugin.registerDomEvent = () => {};
  plugin.registerInterval = () => {};
  plugin.addStatusBarItem = () => ({ setText() {}, addClass() {}, remove() {} });

  plugin.__data = makeSettings(settingsOverrides);
  await plugin.onload();
  plugin.settings = Object.assign(plugin.settings || {}, makeSettings(settingsOverrides));
  // Ensure fresh analytics service bound to our virtual adapter.
  plugin._analyticsService = null;
  plugin._cardSchedulerRegistry = null;
  plugin.getAnalyticsService();
  plugin.getCardSchedulerRegistry();

  const { MemoFlowReviewView } = require('../src/views/review-view.js');
  const { MemoFlowDashboardView } = require('../src/views/dashboard-view.js');

  return { plugin, app, adapter, openedFiles, MemoFlowReviewView, MemoFlowDashboardView };
}

test('E2E-1: stable card ID -> rename/move -> FSRS-5.1 review -> JSONL event -> Properties projection -> Undo', async () => {
  const { plugin, app, adapter, MemoFlowReviewView, MemoFlowDashboardView } = await createWiredMemoFlowPlugin();

  const sourceId = generateUuidV4();
  const sourceFile = makeFile(
    app,
    'Sources/Deep Work.md',
    {
      type: 'source',
      status: 'active',
      priority: 30,
      mf_id: sourceId,
      mf_root_id: sourceId,
      mf_parent_id: null,
      mf_revision: 1,
      mf_scheduler_version: 1,
      mf_ideal_due: '2026-06-01',
      mf_not_before: null,
      mf_interval_days: 5,
    },
    '# Deep Work\nCore thesis.\n',
  );
  plugin._identityBridge.syncFromRows();

  // 1. Create card via Agent 1 upgraded card creator (assigns mf_id + <!--mf-cid:...-->).
  const created = await plugin._createSpacedRepetitionCard(sourceFile, {
    format: 'basic',
    question: 'What is deep work?',
    answer: 'Distraction-free cognitive focus.',
  });
  const cardFile = created.file;
  const cardContent = await app.vault.cachedRead(cardFile);
  const cardFm = app.metadataCache.getFileCache(cardFile).frontmatter;
  assert.ok(cardFm.mf_id, 'created card must have stable mf_id');
  assert.match(cardContent, /<!--mf-cid:[0-9a-f]{8,}-->/, 'created card must embed mf-cid anchor');
  plugin._identityBridge.onMetadataChanged(cardFile);

  // 2. BuiltInFsrsScheduler discovers stable cardUid (${noteMfId}::${subCardId}) and reports diagnostics for invalid card notes.
  const scheduler = plugin.getActiveCardScheduler();
  assert.equal(scheduler.id, 'builtin-fsrs');
  assert.equal(scheduler.algorithmVersion, 'fsrs-5.1');

  const invalidCard = makeFile(
    app,
    'Cards/Broken Card.md',
    { type: 'card', status: 'active', mf_id: generateUuidV4() },
    'Just plain text with no Q/A separator or cloze marker at all.\n',
  );
  plugin._invalidateIRCollection?.(true);
  const dueBefore = await scheduler.listDueCards('2026-06-01');
  assert.equal(dueBefore.length, 1, 'unrecognized card syntax must not silently become a due card');
  const parseDiags = plugin.getCardParseDiagnostics(invalidCard.path);
  assert.ok(parseDiags.length > 0, 'parse diagnostics must be reported for invalid card syntax');

  const cardItem = dueBefore[0];
  assert.equal(isStableCardUid(cardItem.cardId), true, `expected stable cardUid, got ${cardItem.cardId}`);
  const parsedUid = parseCardUid(cardItem.cardId);
  assert.equal(parsedUid.noteMfId, cardFm.mf_id.toLowerCase());

  // 3. Review card via CardScheduler -> triggers FSRS-5.1 + JSONL event log + async Properties projection.
  const review1 = await scheduler.review(cardItem.cardId, RATINGS.GOOD, {
    file: cardFile,
    fm: cardFm,
    dateIso: '2026-06-01',
    durationMs: 4200,
  });
  assert.equal(review1.ok, true);
  assert.equal(review1.algorithmVersion, 'fsrs-5.1');
  assert.equal(review1.card.reps, 1);

  // Flush JSONL writer and wait a microtask for async projection sync.
  await plugin.flushAnalyticsEvents();
  await new Promise(resolve => setTimeout(resolve, 15));

  // Verify JSONL shard written under .obsidian/plugins/memoflow/review-events/2026-06.jsonl (NOT data.json).
  const dumped = adapter._dump();
  const shardKey = '.obsidian/plugins/memoflow/review-events/2026-06.jsonl';
  assert.ok(dumped[shardKey], 'review event must be written to monthly JSONL shard');
  assert.equal(plugin.__data.review_events, undefined, 'events must not bloat data.json');
  const shardLines = dumped[shardKey].trim().split('\n').map(line => JSON.parse(line));
  assert.equal(shardLines.length, 1);
  assert.equal(shardLines[0].eventId, review1.event.eventId);
  assert.equal(shardLines[0].entityId, cardItem.cardId);
  assert.equal(shardLines[0].rating, 'good');

  // Verify Agent 3 Properties projection updated the 6 card summary fields (and never wrote FSRS internals).
  const projectedFm = app.metadataCache.getFileCache(cardFile).frontmatter;
  assert.equal(projectedFm.mf_card_count, 1);
  assert.equal(projectedFm.mf_card_reps, 1);
  assert.equal(projectedFm.mf_card_lapses, 0);
  assert.equal(projectedFm.mf_is_leech, false);
  assert.equal(projectedFm.mf_scheduler, 'builtin-fsrs');
  assert.equal(projectedFm.mf_card_due, review1.card.due);
  assert.equal(projectedFm.stability, undefined, 'FSRS internals must never be written to frontmatter');
  assert.equal(projectedFm.difficulty, undefined);

  // 4. Rename / move the card note -> EntityIdentityIndex tracks new path and FSRS state is 100% preserved.
  const movedPath = 'Cards/Archived/Deep Work Card Renamed.md';
  await app.vault.rename(cardFile, movedPath);
  assert.equal(plugin.identityIndex.getPath(cardFm.mf_id), movedPath);
  const stateAfterRename = scheduler.getCardState(cardItem.cardId);
  assert.equal(stateAfterRename.reps, 1);
  assert.equal(stateAfterRename.due, review1.card.due);

  // 5. Same-day second review triggers FSRS-5.1 short-term formula (w[17]/w[18]), then Undo via ReviewView/plugin rolls back state + event + Properties.
  const review2 = await scheduler.review(cardItem.cardId, RATINGS.AGAIN, {
    file: cardFile,
    fm: app.metadataCache.getFileCache(cardFile).frontmatter,
    dateIso: '2026-06-01',
    durationMs: 1800,
  });
  assert.equal(review2.ok, true);
  assert.equal(review2.usedShortTermFormula, true, 'same-day review should use FSRS-5.1 w[17]/w[18] short-term formula');
  await plugin.flushAnalyticsEvents();
  await new Promise(resolve => setTimeout(resolve, 15));

  const fmAfterLapse = app.metadataCache.getFileCache(cardFile).frontmatter;
  assert.equal(fmAfterLapse.mf_card_lapses, 1);
  assert.equal(fmAfterLapse.mf_card_reps, 2);

  // Undo review2 via MemoFlowReviewView.undoLastCardReview() (which calls plugin.undoCardReview -> UndoService + CardScheduler + syncCardNoteProjection).
  const reviewView = new MemoFlowReviewView(app.workspace.getLeaf('tab'), plugin);
  reviewView.app = app;
  reviewView.paths = [cardFile.path];
  reviewView.index = 1;
  reviewView._lastCardReview = {
    eventId: review2.event.eventId,
    cardId: cardItem.cardId,
    filePath: cardFile.path,
    index: 0,
  };
  reviewView.render = async () => {};
  const undoRes = await reviewView.undoLastCardReview();
  assert.equal(undoRes.ok, true, JSON.stringify(undoRes));
  assert.equal(reviewView.index, 0, 'review view index should step back to undone card');
  assert.equal(reviewView._lastCardReview, null);
  await plugin.flushAnalyticsEvents();
  await new Promise(resolve => setTimeout(resolve, 15));

  // FSRS state rolled back to review1.card.
  const restored = scheduler.getCardState(cardItem.cardId);
  assert.equal(restored.reps, 1);
  assert.equal(restored.lapses, 0);
  assert.equal(restored.due, review1.card.due);

  // Properties projection rolled back as well.
  const fmAfterUndo = app.metadataCache.getFileCache(cardFile).frontmatter;
  assert.equal(fmAfterUndo.mf_card_reps, 1);
  assert.equal(fmAfterUndo.mf_card_lapses, 0);

  // JSONL event store recorded compensating undo event and marked review2 as undoneByEventId.
  const { events } = await plugin.getAnalyticsService().eventStore.query({
    includeUndone: true,
    includeUndoEvents: true,
  });
  const ev2 = events.find(e => e.eventId === review2.event.eventId);
  const undoEv = events.find(e => e.eventType === 'undo' && e.targetEventId === review2.event.eventId);
  assert.ok(undoEv, 'compensating undo event must be logged in JSONL');
  assert.equal(ev2.undoneByEventId, undoEv.eventId);

  // Verify configure() clears stale _lastCardReview when starting a new session.
  reviewView._lastCardReview = { eventId: 'stale', cardId: 'stale', filePath: 'stale', index: 0 };
  await reviewView.configure({ mode: 'cards', paths: [] });
  assert.equal(reviewView._lastCardReview, null);

  // Duplicate undo must be rejected cleanly.
  const doubleUndo = await plugin.undoCardReview(review2.event.eventId);
  assert.equal(doubleUndo.ok, false);
  assert.equal(doubleUndo.code, 'E_ALREADY_UNDONE');

  // 6. Dashboard buildModel enriches analytics + DashboardView handles export action safely.
  const model = await buildModel({ plugin, today: new Date('2026-06-01T12:00:00Z') });
  assert.ok(model.analytics, 'buildModel must enrich dashboard with analytics snapshot');
  assert.equal(model.analytics.schedulerLabel, '内置 FSRS');
  assert.ok(Array.isArray(model.forecast) && model.forecast.length === 7);

  let exportedPayload = null;
  const exportRes = await handleDashboardAnalyticsAction('analytics-export-json', { scope: 'events' }, {
    analyticsService: plugin.getAnalyticsService(),
    model,
    rows: plugin.getIRRows(),
    cards: plugin.settings.fsrs_store,
    onExported: res => { exportedPayload = res; },
  });
  assert.equal(exportRes.handled, true);
  assert.equal(exportedPayload.safe, true);
  assert.ok(exportedPayload.eventCount >= 3);
  assert.doesNotMatch(exportedPayload.content, /What is deep work/);

  // DashboardView.handleAction delegates analytics-export-csv cleanly without throwing.
  const dashView = new MemoFlowDashboardView(app.workspace.getLeaf('tab'), plugin);
  dashView.model = model;
  await dashView.handleAction('analytics-export-csv', { scope: 'events' });
});

test('E2E-2: SourceOpener integrates EntityIdentityIndex (mf_id priority) and separates PDF native vs Markdown shell', async () => {
  const { plugin, app, openedFiles } = await createWiredMemoFlowPlugin();

  const pdfFile = makeFile(app, 'Books/SICP.pdf', null, '');
  const sourceId = generateUuidV4();
  const shellFile = makeFile(
    app,
    'Sources/SICP Shell.md',
    {
      type: 'source',
      status: 'active',
      priority: 25,
      mf_id: sourceId,
      mf_root_id: sourceId,
      pdf_vault_path: pdfFile.path,
      read_point: 42,
    },
    '# SICP\n',
  );
  plugin._identityBridge.syncFromRows();

  // Move the Markdown source shell note; EntityIdentityIndex tracks its new path.
  const movedShellPath = 'Sources/CS/SICP Shell Moved.md';
  await app.vault.rename(shellFile, movedShellPath);

  // Open by mf_id with preferNoteShell: false -> resolves moved note via EntityIdentityIndex and opens native PDF.
  openedFiles.length = 0;
  const pdfResult = await plugin.openSourceEntry({
    sourceId,
    preferNoteShell: false,
  });
  assert.equal(pdfResult.ok, true, JSON.stringify(pdfResult));
  assert.equal(pdfResult.kind, 'pdf');
  assert.equal(pdfResult.targetPath, pdfFile.path);
  assert.equal(openedFiles[openedFiles.length - 1].path, pdfFile.path);

  // Open by mf_id with preferNoteShell: true -> opens the Markdown source shell note (not the PDF).
  openedFiles.length = 0;
  const shellResult = await plugin.openSourceEntry({
    sourceId,
    preferNoteShell: true,
  });
  assert.equal(shellResult.ok, true, JSON.stringify(shellResult));
  assert.equal(shellResult.mode, 'note-shell');
  assert.equal(shellResult.targetPath, movedShellPath);
  assert.equal(openedFiles[openedFiles.length - 1].path, movedShellPath);
});

test('E2E-3: 1,050+ cards have zero truncation across BuiltInFsrsScheduler and Dashboard buildModel', async () => {
  const { plugin, app } = await createWiredMemoFlowPlugin();

  const TOTAL_CARDS = 1050;
  for (let i = 0; i < TOTAL_CARDS; i += 1) {
    const id = generateUuidV4();
    makeFile(
      app,
      `Cards/Bulk-${String(i).padStart(4, '0')}.md`,
      { type: 'card', status: 'active', priority: 50, mf_id: id },
      `Question ${i}\n?\nAnswer ${i} <!--mf-cid:aa000001-->\n`,
    );
  }
  plugin._invalidateIRCollection?.(true);

  const scheduler = plugin.getActiveCardScheduler();
  const dueCards = await scheduler.listDueCards('2026-06-01');
  assert.equal(dueCards.length, TOTAL_CARDS, 'listDueCards must not truncate at 500');

  const model = await buildModel({ plugin, today: new Date('2026-06-01T12:00:00Z') });
  assert.equal(model.counts.cardsDue, TOTAL_CARDS, 'dashboard cardsDue must match full 1,050 count');
  assert.equal(model.counts.cardsDueSubCards, TOTAL_CARDS, 'dashboard cardsDueSubCards must match full 1,050 count');
});

test('E2E-4: SuperMemo Stage B wiring (Schedule extract/cloze, Task, Ignore, Highlight, Writing, Auto-policy R4/A7, topic/item ratio)', async () => {
  const { plugin, app } = await createWiredMemoFlowPlugin();
  plugin.settings.mf_us1_mode = 'unified';

  const sourceId = generateUuidV4();
  const sourceFile = makeFile(
    app,
    'Sources/SuperMemo Theory.md',
    {
      type: 'source',
      status: 'active',
      priority: 20,
      mf_id: sourceId,
      mf_root_id: sourceId,
      mf_parent_id: null,
      mf_revision: 1,
      mf_scheduler_version: 1,
      mf_ideal_due: '2026-06-01',
      mf_not_before: null,
      mf_interval_days: 6,
    },
    '# SuperMemo Theory\nIncremental reading interleaves topics and items.\n',
  );
  plugin._identityBridge.syncFromRows();

  // Verify wiring status reports all Stage B capabilities ready!
  const status = plugin.getSuperMemoBridge().getWiringStatus();
  assert.equal(status.missingDependencies.length, 0, JSON.stringify(status.missingDependencies));
  assert.equal(status.capabilities.scheduleExtract, 'ready');
  assert.equal(status.capabilities.scheduleCloze, 'ready');
  assert.equal(status.capabilities.autoPolicy, 'ready');

  // 1. Schedule extract with custom future due date -> creates extract with Agent 1 stable mf_id & parent/root IDs.
  const extractRes = await plugin.scheduleExtract({
    title: 'Scheduled Extract 1',
    body: 'Spaced repetition optimizes memory stability.',
    parentPath: sourceFile.path,
    sourcePath: sourceFile.path,
    parentTitle: sourceFile.basename,
    sourceTitle: sourceFile.basename,
    priority: 15,
    firstDueDate: '2026-06-10',
    today: '2026-06-01',
  });
  assert.equal(extractRes.ok, true, JSON.stringify(extractRes));
  assert.equal(extractRes.applied, true);
  assert.equal(extractRes.plan.frontmatter.mf_parent_id, sourceId);
  assert.equal(extractRes.plan.frontmatter.mf_root_id, sourceId);
  assert.equal(extractRes.plan.frontmatter.mf_ideal_due, '2026-06-10');
  assert.equal(plugin.identityIndex.getId(extractRes.writeResult.path), extractRes.plan.frontmatter.mf_id);

  // 2. Schedule cloze -> mints Agent 1 stable noteMfId + subCardIds + seeds Agent 2 BuiltInFsrsScheduler!
  const clozeRes = await plugin.scheduleCloze({
    title: 'Scheduled Cloze 1',
    question: '{{c1::FSRS}} optimizes {{c2::retrievability}}.',
    parentPath: extractRes.writeResult.path,
    sourcePath: sourceFile.path,
    parentTitle: 'Scheduled Extract 1',
    sourceTitle: sourceFile.basename,
    priority: 25,
    initialDueDate: '2026-06-15',
    today: '2026-06-01',
  });
  assert.equal(clozeRes.ok, true, JSON.stringify(clozeRes));
  assert.equal(clozeRes.applied, true);
  assert.equal(clozeRes.schedulerSeeded, true);
  assert.equal(clozeRes.plan.cardUids.length, 2);
  assert.equal(clozeRes.seedResult.seededCount, 2);

  // Verify manually scheduled future cloze card is NOT due on 2026-06-01, and IS due on 2026-06-15!
  const scheduler = plugin.getActiveCardScheduler();
  for (const uid of clozeRes.plan.cardUids) {
    assert.equal(isStableCardUid(uid), true);
    const st = scheduler.getCardState(uid);
    assert.equal(st.due, '2026-06-15');
  }
  const dueToday = await scheduler.listDueCards('2026-06-01');
  assert.equal(dueToday.some(c => clozeRes.plan.cardUids.includes(c.cardId)), false);
  const dueOnTarget = await scheduler.listDueCards('2026-06-15');
  assert.equal(dueOnTarget.filter(c => clozeRes.plan.cardUids.includes(c.cardId)).length, 2);

  // 3. Task extract, Ignore, Highlight styles, Incremental writing.
  const taskRes = await plugin.createTaskExtract({
    title: 'Read Appendix A',
    body: 'Audit MF-US-1 scheduling invariants.',
    parentPath: sourceFile.path,
    sourcePath: sourceFile.path,
    deadline: '2026-06-05',
    today: '2026-06-01',
  });
  assert.equal(taskRes.ok, true, JSON.stringify(taskRes));
  assert.equal(taskRes.plan.frontmatter.mf_extract_role, 'task');

  const hl = plugin.formatHighlightWithStyle('key insight', 'definition');
  assert.ok(hl.markup.includes('key insight'));
  assert.equal(hl.preset.id, 'definition');

  const outlineRes = await plugin.createIncrementalWritingDraft({
    kind: 'outline',
    projectTitle: 'SuperMemo Essay',
    thesis: 'Incremental reading builds durable synthesis.',
    sections: ['Intro', 'Core Mechanism'],
    today: '2026-06-01',
  });
  assert.equal(outlineRes.ok, true, JSON.stringify(outlineRes));
  assert.equal(outlineRes.applied, true);
  assert.ok(outlineRes.writeResult.path.startsWith('Sources/'), `outline must land in Sources folder, got ${outlineRes.writeResult.path}`);
  const outlineContent = await app.vault.cachedRead(outlineRes.writeResult.file);
  assert.ok(outlineContent.length > 0 && outlineContent.includes('mf_extract_role: writing-outline'));
  assert.equal(plugin.identityIndex.getId(outlineRes.writeResult.path), outlineRes.plan.outline.frontmatter.mf_id);

  const draftRes = await plugin.createIncrementalWritingDraft({
    title: 'Essay Draft Section 1',
    projectTitle: 'SuperMemo Essay',
    sectionTitle: 'Section 1',
    body: 'First iteration notes.',
    parentPath: sourceFile.path,
    sourcePath: sourceFile.path,
    today: '2026-06-01',
  });
  assert.equal(draftRes.ok, true, JSON.stringify(draftRes));
  assert.equal(draftRes.plan.frontmatter.mf_extract_role, 'writing-draft');

  const ignoreRes = await plugin.ignoreTopicOrExtract({
    file: extractRes.writeResult.file,
    reason: 'Covered elsewhere',
    today: '2026-06-01',
  });
  assert.equal(ignoreRes.ok, true, JSON.stringify(ignoreRes));
  assert.equal(ignoreRes.applied, true);
  assert.equal(app.metadataCache.getFileCache(extractRes.writeResult.file).frontmatter.mf_extract_role, 'ignored');

  // Repeated ignore must short-circuit with noop: true and not re-write frontmatter.
  const ignoreAgain = await plugin.ignoreTopicOrExtract({
    file: extractRes.writeResult.file,
    reason: 'Covered elsewhere',
    today: '2026-06-01',
  });
  assert.equal(ignoreAgain.ok, true);
  assert.equal(ignoreAgain.applied, false);
  assert.equal(ignoreAgain.noop, true);

  // 4. Controlled Auto-policy: Unified mode blocks silent execution; confirmed execution writes ONLY mf_not_before (A7/R4).
  const overloadTopicId = generateUuidV4();
  const overloadFile = makeFile(
    app,
    'Extracts/Overload Candidate.md',
    {
      type: 'extract',
      status: 'active',
      priority: 80,
      mf_id: overloadTopicId,
      mf_root_id: sourceId,
      mf_parent_id: sourceId,
      mf_revision: 3,
      mf_scheduler_version: 1,
      mf_ideal_due: '2026-06-01',
      mf_not_before: null,
      mf_interval_days: 12,
      a_factor: 1.8,
      estimated_minutes: 15,
    },
    '# Overload Candidate\n',
  );
  plugin._identityBridge.onMetadataChanged(overloadFile);
  const policyPlan = plugin.previewAutoOverloadPolicy({
    today: '2026-06-01',
    mode: 'unified',
    dailyBudgetMinutes: 10,
    protectTopPriority: 20,
    topics: [
      { mf_id: sourceId, priority: 20, mf_ideal_due: '2026-06-01', mf_not_before: null, mf_interval_days: 6, a_factor: 2.0, estimated_minutes: 10, type: 'source', status: 'active' },
      { mf_id: overloadTopicId, priority: 80, mf_ideal_due: '2026-06-01', mf_not_before: null, mf_interval_days: 12, a_factor: 1.8, mf_revision: 3, estimated_minutes: 15, type: 'extract', status: 'active' },
    ],
  });
  assert.equal(policyPlan.ok, true, JSON.stringify(policyPlan));
  assert.equal(policyPlan.requiresConfirmation, true);
  assert.equal(policyPlan.allowSilentExecution, false);
  assert.ok(policyPlan.postponedItems.some(i => i.stableId === overloadTopicId));

  // Unconfirmed execution MUST be blocked in unified mode (R4).
  const blocked = await plugin.applyConfirmedAutoOverloadPolicy(policyPlan, {
    confirmed: false,
    mode: 'unified',
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'E_CONFIRMATION_REQUIRED');

  // Confirmed execution with matching planHash writes ONLY mf_not_before and leaves mf_ideal_due/mf_interval_days/mf_revision intact (A7).
  const applied = await plugin.applyConfirmedAutoOverloadPolicy(policyPlan, {
    confirmed: true,
    confirmedPlanHash: policyPlan.planHash,
    mode: 'unified',
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.applied, true);
  const afterPolicyFm = app.metadataCache.getFileCache(overloadFile).frontmatter;
  assert.ok(afterPolicyFm.mf_not_before && afterPolicyFm.mf_not_before > '2026-06-01');
  assert.equal(afterPolicyFm.mf_ideal_due, '2026-06-01', 'A7: mf_ideal_due must remain untouched');
  assert.equal(afterPolicyFm.mf_interval_days, 12, 'A7: mf_interval_days must remain untouched');
  assert.equal(afterPolicyFm.mf_revision, 3, 'A7: mf_revision must remain untouched');
  assert.equal(afterPolicyFm.a_factor, 1.8, 'A7: a_factor must remain untouched');

  // 5. Configurable topic/item ratio passes through settings.queue.topic_item_ratio -> buildInterleavedQueue.
  const pool = [
    { tfile: { path: 'T1.md' }, fm: { type: 'extract', priority: 10, next_review: '2026-06-01' } },
    { tfile: { path: 'T2.md' }, fm: { type: 'extract', priority: 20, next_review: '2026-06-01' } },
    { tfile: { path: 'T3.md' }, fm: { type: 'extract', priority: 30, next_review: '2026-06-01' } },
    { tfile: { path: 'C1.md' }, fm: { type: 'card', priority: 15 } },
    { tfile: { path: 'C2.md' }, fm: { type: 'card', priority: 25 } },
    { tfile: { path: 'C3.md' }, fm: { type: 'card', priority: 35 } },
    { tfile: { path: 'C4.md' }, fm: { type: 'card', priority: 45 } },
  ];
  const todayDate = new Date('2026-06-01T00:00:00Z');

  plugin.settings.queue.topic_item_ratio = '1:3';
  const ratio13 = plugin.buildInterleavedQueue(pool, todayDate).map(x => x.fm.type === 'card' ? 'C' : 'T');
  assert.deepEqual(ratio13, ['T', 'C', 'C', 'C', 'T', 'C', 'T']);

  plugin.settings.queue.topic_item_ratio = '2:1';
  const ratio21 = plugin.buildInterleavedQueue(pool, todayDate).map(x => x.fm.type === 'card' ? 'C' : 'T');
  assert.deepEqual(ratio21, ['T', 'T', 'C', 'T', 'C', 'C', 'C']);

  plugin.settings.queue.topic_item_ratio = 'cards-first';
  const cardsFirst = plugin.buildInterleavedQueue(pool, todayDate).map(x => x.fm.type === 'card' ? 'C' : 'T');
  assert.deepEqual(cardsFirst, ['C', 'C', 'C', 'C', 'T', 'T', 'T']);

  // topic-core.js default 1:1 remains backward compatible.
  const default11 = topicCore.interleaveLearningItems(pool, item => 100 - item.fm.priority).map(x => x.fm.type === 'card' ? 'C' : 'T');
  assert.deepEqual(default11, ['T', 'C', 'T', 'C', 'T', 'C', 'C']);
});

test('E2E-5: e2e-audit.mjs allows Card identity & projection fields while rejecting MF-US-1 topic scheduling fields', async () => {
  const { auditVault } = await auditPromise;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-e2e-card-audit-'));
  try {
    const pluginDir = path.join(dir, '.obsidian', 'plugins', 'memoflow');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'manifest.json'), JSON.stringify({ id: 'memoflow', name: 'MemoFlow', version: '1.0.3' }));
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '/* build */');
    fs.writeFileSync(path.join(pluginDir, 'data.json'), JSON.stringify({}));

    const sourceId = '00000000-0000-4000-8000-000000000011';
    const cardId = '00000000-0000-4000-8000-000000000022';
    fs.mkdirSync(path.join(dir, 'Sources'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'Cards'), { recursive: true });

    fs.writeFileSync(path.join(dir, 'Sources', 'Book.md'), [
      '---',
      'type: source',
      'status: active',
      'priority: 40',
      `mf_id: ${sourceId}`,
      `mf_root_id: ${sourceId}`,
      'mf_parent_id: null',
      'mf_revision: 1',
      'mf_scheduler_version: 1',
      'mf_ideal_due: 2026-06-10',
      'mf_not_before: null',
      '---',
      '',
      '# Book',
    ].join('\n'));

    // Card with all legitimate Agent 1 identity + Agent 3 projection fields -> MUST PASS.
    fs.writeFileSync(path.join(dir, 'Cards', 'GoodCard.md'), [
      '---',
      'type: card',
      'status: active',
      'priority: 50',
      `mf_id: ${cardId}`,
      `mf_parent_id: ${sourceId}`,
      `mf_root_id: ${sourceId}`,
      'mf_card_count: 2',
      'mf_card_due: 2026-06-12',
      'mf_card_lapses: 0',
      'mf_card_reps: 3',
      'mf_is_leech: false',
      'mf_scheduler: builtin-fsrs',
      '---',
      '',
      'Q?\n?\nA <!--mf-cid:a1b2c3d4-->',
    ].join('\n'));

    const passRes = await auditVault({ vaultDir: dir });
    assert.equal(passRes.ok, true, JSON.stringify(passRes.checks.filter(c => c.level === 'FAIL')));

    // Adding an MF-US-1 topic scheduling field to a card -> MUST FAIL with CARD_MF_FIELDS.
    fs.writeFileSync(path.join(dir, 'Cards', 'BadCard.md'), [
      '---',
      'type: card',
      'status: active',
      'mf_id: 00000000-0000-4000-8000-000000000033',
      'mf_ideal_due: 2026-06-15',
      '---',
      '',
      'Q?\n?\nA',
    ].join('\n'));

    const failRes = await auditVault({ vaultDir: dir });
    assert.equal(failRes.ok, false);
    assert.ok(failRes.checks.some(c => c.code === 'CARD_MF_FIELDS'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

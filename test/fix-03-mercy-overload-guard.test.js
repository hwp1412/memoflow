'use strict';

// FIX-03 acceptance tests: stale preview protection for Auto-postpone & Mercy,
// full snapshot verification, partial batch recording, conflict UI + rebuild
// preview, protected undo (never overwriting post-batch edits), and read-only
// reconciliation before retrying an uncertain batch.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const { PersistentEventLedger, MemoryLedgerStore, issueSyntheticUnifiedCapability } = require('../src/scheduling/index.js');
const { createAsyncHostRuntime } = require('../src/integration/host-async-runtime.js');
const { createObsidianAsyncTopicStorage, createVaultTopicResolver, frontmatterFromContent } = require('../src/integration/host-async-storage.js');
const { createPluginDataCoordinator } = require('../src/integration/plugin-data-coordinator.js');
const { openPluginDataLedger } = require('../src/integration/plugin-data-ledger-store.js');
const { createBatchStore, BATCH_KEY } = require('../src/integration/batch-store.js');
const { createProtectedAdminWriter } = require('../src/integration/protected-topic-writer.js');
const { issueSyntheticHostAuthorization } = require('../src/integration/host-runtime.js');
const { buildMercyPreview } = require('../src/integration/mercy-host.js');
const { planAutoPostpone } = require('../src/supermemo/auto-policy.js');
const { createPlugin, makeFile, makeSettings } = require('./helpers/obsidian-mock.js');

const REPO = path.resolve(__dirname, '..');
const DATE_FORMAT = 'YYYY-MM-DD';
const CONDITIONS = {
  migrationComplete: true, pendingRecovery: false, singleWriterReady: true,
  backupVerified: true, userConfirmed: true, storageSupportsCas: true,
};

function uuid(n) {
  return `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`;
}

function fmOf(app, file) {
  return frontmatterFromContent(app.vault.readContent(file)).frontmatter;
}

function makeRichElement(tag = 'div', opts = {}) {
  const listeners = new Map();
  const classes = new Set(String(opts.cls || '').split(/\s+/).filter(Boolean));
  const el = {
    tagName: String(tag).toUpperCase(),
    children: [],
    textContent: opts.text != null ? String(opts.text) : '',
    disabled: false,
    classList: {
      add: (...cs) => cs.forEach(c => c && classes.add(c)),
      remove: (...cs) => cs.forEach(c => classes.delete(c)),
      contains: c => classes.has(c),
    },
    empty() { this.children = []; this.textContent = ''; },
    setText(t) { this.textContent = String(t); },
    addClass(c) { String(c || '').split(/\s+/).filter(Boolean).forEach(x => classes.add(x)); },
    createEl(t, o = {}) { const c = makeRichElement(t, o); this.children.push(c); return c; },
    createDiv(o = {}) { return this.createEl('div', o); },
    createSpan(o = {}) { return this.createEl('span', o); },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(evt) {
      for (const fn of (listeners.get(evt.type) || [])) fn(evt);
    },
  };
  return el;
}

function collectElements(root, out = []) {
  if (!root) return out;
  out.push(root);
  for (const child of root.children || []) collectElements(child, out);
  return out;
}

function collectText(root) {
  return collectElements(root).map(el => el.textContent || '').filter(Boolean).join(' ');
}

function loadWithObsidianMock(modulePath) {
  const origLoad = Module._load;
  delete require.cache[modulePath];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') {
      return {
        Modal: class {
          constructor(app) {
            this.app = app;
            this.titleEl = makeRichElement('div');
            this.contentEl = makeRichElement('div');
            this.closed = false;
          }
          open() { this.closed = false; this.onOpen?.(); }
          close() { this.closed = true; this.onClose?.(); }
        },
        Notice: class { constructor(msg) { this.message = String(msg); } },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    return require(modulePath);
  } finally {
    Module._load = origLoad;
  }
}

function loadWiring() {
  const wiringPath = path.join(REPO, 'src', 'integration', 'supermemo-wiring.js');
  const modalPath = path.join(REPO, 'src', 'views', 'auto-policy-modal.js');
  delete require.cache[modalPath];
  return loadWithObsidianMock(wiringPath);
}

async function createUnifiedHarness({ dailyBudgetMinutes = 30 } = {}) {
  if (!global.window) {
    global.window = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id), innerWidth: 1200, innerHeight: 800 };
  }
  const { plugin, app } = createPlugin({
    settings: makeSettings({
      mf_us1_mode: 'unified',
      queueConfig: { dailyBudgetMinutes },
    }),
  });
  plugin.pluginData = createPluginDataCoordinator({ plugin, reservedKeys: ['mfUs1Ledger', BATCH_KEY], notice: () => {} });
  plugin.mfUs1BatchStore = createBatchStore({ coordinator: plugin.pluginData });
  const storage = createObsidianAsyncTopicStorage({ app, resolveFile: createVaultTopicResolver({ app }), dateFormat: DATE_FORMAT });
  plugin.mfUs1HostStorage = storage;
  plugin.mfUs1AdminWriter = createProtectedAdminWriter({ storage, authorization: issueSyntheticHostAuthorization() });
  const opened = await openPluginDataLedger({ dataStore: plugin.pluginData.ledgerStore(), key: 'mfUs1Ledger' });
  const ledger = new PersistentEventLedger(new MemoryLedgerStore(opened.store.dump()));
  const runtime = createAsyncHostRuntime({
    mode: 'unified', conditions: CONDITIONS,
    authorization: issueSyntheticHostAuthorization(),
    storage, ledger, capability: issueSyntheticUnifiedCapability(), dateFormat: DATE_FORMAT,
    persist: async records => { opened.store.replace(records); return opened.flush(); },
  });
  plugin.__mfUs1UnifiedTransport = request => runtime.execute(request);
  plugin._fsrsTodayIso = () => '2026-12-01';
  plugin._todayKey = () => '2026-12-01';
  plugin.addCommand = () => {};

  const { attachSuperMemoWiring } = loadWiring();
  attachSuperMemoWiring(plugin);
  return { plugin, app, storage };
}

function addExtract(app, n, overrides = {}) {
  return makeFile(app, `Extracts/E${n}.md`, {
    type: 'extract',
    status: 'active',
    priority: 50,
    mf_id: uuid(n),
    mf_revision: 1,
    mf_scheduler_version: 1,
    mf_ideal_due: '2026-11-25',
    mf_not_before: 'null',
    next_review: '2026-11-25',
    mf_interval_days: 5,
    a_factor: 1.8,
    review_count: 1,
    estimated_minutes: 5,
    ...overrides,
  }, `# Extract ${n}\n`);
}

// ---------------------------------------------------------------------------
// 1. Exact 3-step FIX-03 reproduction
// ---------------------------------------------------------------------------

test('FIX-03 repro: stale Dec 1 auto-postpone preview skips 7th P50 extract postponed to Dec 15 (rev 2)', async () => {
  const { plugin, app } = await createUnifiedHarness({ dailyBudgetMinutes: 30 });
  // 6 extracts fill today's 30m budget (6 * 5 = 30m); 7th & 8th P50 extracts get pushed to 2026-12-02.
  const files = [];
  for (let i = 1; i <= 8; i += 1) {
    files.push(addExtract(app, i, { priority: 50, estimated_minutes: 5, mf_revision: 1 }));
  }

  // Step 1: Dec 1 preview schedules 7th extract to 2026-12-02 (revisionBefore = 1).
  const plan = plugin.previewAutoOverloadPolicy({
    today: '2026-12-01',
    mode: 'unified',
    windowDays: 7,
    dailyBudgetMinutes: 30,
    batchId: 'auto-repro-2026-12-01',
  });
  assert.equal(plan.ok, true);
  const seventhPlanned = plan.postponedItems.find(item => item.stableId === uuid(7));
  assert.ok(seventhPlanned, '7th extract must be planned for postpone');
  assert.equal(seventhPlanned.notBeforeAfter, '2026-12-02');
  assert.equal(seventhPlanned.revisionBefore, 1);
  assert.equal(seventhPlanned.status, 'active');
  assert.equal(seventhPlanned.idealDue, '2026-11-25');
  assert.equal(seventhPlanned.priority, 50);
  assert.equal(seventhPlanned.estimatedMinutes, 5);
  assert.ok(seventhPlanned.snapshot, 'full snapshot must be preserved on auto-postpone item');

  // Step 2: Before confirm, user manually postpones 7th extract 14 days to 2026-12-15 (revision 1 -> 2).
  await app.fileManager.processFrontMatter(files[6], fm => {
    fm.mf_not_before = '2026-12-15';
    fm.next_review = '2026-12-15';
    fm.mf_revision = 2;
  });
  plugin._mfUs1RefreshRows();

  // Step 3: Confirm old preview -> 7th skipped with conflict, stays Dec 15 / rev 2; 8th still applied.
  const res = await plugin.applyConfirmedAutoOverloadPolicy(plan, {
    confirmed: true,
    confirmedPlanHash: plan.planHash,
    confirmedBatchId: plan.batchId,
    today: '2026-12-01',
  });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'partial');
  assert.equal(res.hasConflicts, true);
  assert.equal(res.result.appliedCount, 1);
  assert.equal(res.result.conflictCount, 1);

  const seventhAfter = fmOf(app, files[6]);
  assert.equal(seventhAfter.mf_not_before, '2026-12-15', 'user Dec 15 decision must NOT be overwritten');
  assert.equal(seventhAfter.next_review, '2026-12-15', 'next_review must stay Dec 15');
  assert.equal(seventhAfter.mf_revision, 2, 'revision must stay 2');

  const eighthAfter = fmOf(app, files[7]);
  assert.equal(eighthAfter.mf_not_before, '2026-12-02', 'unchanged 8th extract must still be applied');

  // Per-item results recorded in the shared batch store.
  const stored = await plugin.mfUs1BatchStore.getBatch('auto-repro-2026-12-01');
  assert.ok(stored, 'auto-postpone batch must be recorded in shared batch store');
  assert.equal(stored.status, 'partial');
  assert.equal(stored.sourceKind, 'auto-postpone');
  const r7 = stored.results.find(r => r.topicId === uuid(7));
  const r8 = stored.results.find(r => r.topicId === uuid(8));
  assert.equal(r7.status, 'conflict');
  assert.equal(r7.reason, 'E_REVISION_MISMATCH');
  assert.equal(r8.status, 'applied');
});

// ---------------------------------------------------------------------------
// 2. Snapshot drift without revision bump, moved path & duplicate mf_id
// ---------------------------------------------------------------------------

test('FIX-03: snapshot drift without revision bump skips item; renamed path re-resolves by mf_id', async () => {
  const { plugin, app } = await createUnifiedHarness({ dailyBudgetMinutes: 5 });
  const kept = addExtract(app, 10, { priority: 10, estimated_minutes: 5 });
  const prioChanged = addExtract(app, 11, { priority: 50, estimated_minutes: 5 });
  const dueChanged = addExtract(app, 12, { priority: 50, estimated_minutes: 5 });
  const minsChanged = addExtract(app, 13, { priority: 50, estimated_minutes: 5 });
  const statusChanged = addExtract(app, 14, { priority: 50, estimated_minutes: 5 });
  const moved = addExtract(app, 15, { priority: 50, estimated_minutes: 5 });

  assert.ok(kept);
  const plan = plugin.previewAutoOverloadPolicy({
    today: '2026-12-01',
    mode: 'unified',
    windowDays: 7,
    dailyBudgetMinutes: 5,
    batchId: 'auto-drift-1',
  });

  // Drift fields WITHOUT bumping mf_revision.
  await app.fileManager.processFrontMatter(prioChanged, fm => { fm.priority = 5; });
  await app.fileManager.processFrontMatter(dueChanged, fm => { fm.mf_ideal_due = '2026-12-10'; });
  await app.fileManager.processFrontMatter(minsChanged, fm => { fm.estimated_minutes = 45; });
  await app.fileManager.processFrontMatter(statusChanged, fm => { fm.status = 'done'; });

  // Simulate moving file #15 to a new path (keep same mf_id).
  const oldEntry = app.vault.entries.get(moved.path);
  app.vault.entries.delete(moved.path);
  moved.path = 'Extracts/Moved/E15-renamed.md';
  moved.name = 'E15-renamed.md';
  moved.basename = 'E15-renamed';
  app.vault.entries.set(moved.path, oldEntry);
  plugin._mfUs1RefreshRows();

  const res = await plugin.applyConfirmedAutoOverloadPolicy(plan, {
    confirmed: true,
    confirmedPlanHash: plan.planHash,
    confirmedBatchId: plan.batchId,
  });

  assert.equal(res.status, 'partial');
  assert.equal(res.result.appliedCount, 1);
  assert.equal(res.result.conflictCount, 4);
  assert.equal(fmOf(app, prioChanged).mf_not_before, null);
  assert.equal(fmOf(app, dueChanged).mf_not_before, null);
  assert.equal(fmOf(app, minsChanged).mf_not_before, null);
  assert.equal(fmOf(app, statusChanged).mf_not_before, null);
  assert.ok(fmOf(app, moved).mf_not_before >= '2026-12-02', 'moved file must be re-resolved by mf_id and updated');

  const reasons = new Map(res.result.results.map(r => [r.topicId, r.reason]));
  assert.equal(reasons.get(uuid(11)), 'E_PRIORITY_CHANGED');
  assert.equal(reasons.get(uuid(12)), 'E_IDEAL_DUE_CHANGED');
  assert.equal(reasons.get(uuid(13)), 'E_ESTIMATED_MINUTES_CHANGED');
  assert.equal(reasons.get(uuid(14)), 'E_TOPIC_NOT_ACTIVE');
});

test('FIX-03: duplicate mf_id blocks only the ambiguous item', async () => {
  const { plugin, app } = await createUnifiedHarness({ dailyBudgetMinutes: 5 });
  addExtract(app, 20, { priority: 10, estimated_minutes: 5 });
  const target = addExtract(app, 21, { priority: 50, estimated_minutes: 5 });
  const okItem = addExtract(app, 22, { priority: 50, estimated_minutes: 5 });

  const plan = plugin.previewAutoOverloadPolicy({
    today: '2026-12-01',
    mode: 'unified',
    windowDays: 7,
    dailyBudgetMinutes: 5,
    batchId: 'auto-dup-1',
  });

  // Introduce a duplicate note with the same mf_id as #21.
  const dup = addExtract(app, 210, { mf_id: uuid(21), priority: 50, estimated_minutes: 5 });
  plugin._mfUs1RefreshRows();

  const res = await plugin.applyConfirmedAutoOverloadPolicy(plan, {
    confirmed: true,
    confirmedPlanHash: plan.planHash,
    confirmedBatchId: plan.batchId,
  });
  assert.equal(res.status, 'partial');
  assert.equal(fmOf(app, target).mf_not_before, null);
  assert.equal(fmOf(app, dup).mf_not_before, null);
  assert.ok(fmOf(app, okItem).mf_not_before >= '2026-12-02');
  const r21 = res.result.results.find(r => r.topicId === uuid(21));
  assert.equal(r21.status, 'conflict');
  assert.equal(r21.reason, 'E_DUPLICATE_TOPIC_ID');
});

// ---------------------------------------------------------------------------
// 3. Normal Mercy passes expectedRevision & snapshot fields to admin writer
// ---------------------------------------------------------------------------

test('FIX-03: normal Mercy preview retains revisionBefore and passes expectedRevision on apply', async () => {
  const { plugin, app } = await createUnifiedHarness({ dailyBudgetMinutes: 5 });
  const f1 = addExtract(app, 30, { priority: 50, mf_revision: 1, estimated_minutes: 5 });
  const f2 = addExtract(app, 31, { priority: 50, mf_revision: 2, estimated_minutes: 5 });
  app.__promptState.confirm = true;

  const preview = buildMercyPreview({
    topics: [
      { ...app.metadataCache.getFileCache(f1).frontmatter, mf_not_before: null, path: f1.path, basename: f1.basename },
      { ...app.metadataCache.getFileCache(f2).frontmatter, mf_not_before: null, path: f2.path, basename: f2.basename },
    ],
    today: '2026-12-01',
    windowDays: 3,
    budgetPerDay: 5,
  });
  const p1 = preview.items.find(i => i.topicId === uuid(30));
  assert.equal(p1.revisionBefore, 1);
  assert.equal(p1.idealDue, '2026-11-25');
  assert.equal(p1.priority, 50);
  assert.equal(p1.estimatedMinutes, 5);
  assert.equal(p1.status, 'active');

  // External revision bump after preview (without changing mf_not_before).
  await app.vault.process(f1, data => data.replace(/mf_revision:\s*1/, 'mf_revision: 2'));
  plugin._mfUs1RefreshRows();

  const seenWrites = [];
  const origWrite = plugin.mfUs1AdminWriter.write.bind(plugin.mfUs1AdminWriter);
  plugin.mfUs1AdminWriter.write = async args => {
    seenWrites.push(args);
    return origWrite(args);
  };

  const outcome = await plugin.mercyUnified({ windowDays: 3, preview });
  assert.equal(outcome.status, 'partial');
  assert.equal(outcome.counts.conflict, 1);
  assert.equal(outcome.counts.applied, 1);
  const w1 = seenWrites.find(w => w.topicId === uuid(30));
  assert.equal(w1.expectedRevision, 1, 'normal Mercy MUST pass expectedRevision');
  assert.equal(fmOf(app, f1).mf_not_before, null, 'conflicted item must remain untouched');
  assert.equal(fmOf(app, f1).mf_revision, 2);
  assert.ok(fmOf(app, f2).mf_not_before >= '2026-12-02');
});

// ---------------------------------------------------------------------------
// 4. Protected Undo: never overwrites edits made after batch
// ---------------------------------------------------------------------------

test('FIX-03: auto-postpone undo restores only applied items and never overwrites post-batch edits', async () => {
  const { plugin, app } = await createUnifiedHarness({ dailyBudgetMinutes: 5 });
  addExtract(app, 40, { priority: 10, estimated_minutes: 5 });
  const a = addExtract(app, 41, { priority: 50, estimated_minutes: 5, mf_revision: 1 });
  const b = addExtract(app, 42, { priority: 50, estimated_minutes: 5, mf_revision: 1 });
  const c = addExtract(app, 43, { priority: 50, estimated_minutes: 5, mf_revision: 1 });

  const plan = plugin.previewAutoOverloadPolicy({
    today: '2026-12-01',
    mode: 'unified',
    windowDays: 7,
    dailyBudgetMinutes: 5,
    batchId: 'auto-undo-1',
  });
  const applyRes = await plugin.applyConfirmedAutoOverloadPolicy(plan, {
    confirmed: true,
    confirmedPlanHash: plan.planHash,
    confirmedBatchId: plan.batchId,
  });
  assert.equal(applyRes.result.appliedCount, 3);

  // User edits B (revision bumped) and C (body edited without revision bump) after the batch.
  await app.vault.process(b, data => data
    .replace(/mf_not_before:\s*\S+/, 'mf_not_before: 2026-12-20')
    .replace(/mf_revision:\s*1/, 'mf_revision: 2'));
  await app.vault.process(c, data => `${data}\nUser note after batch\n`);
  plugin._mfUs1RefreshRows();

  const undoRes = await plugin.undoLastAutoOverloadPolicy({ batchId: 'auto-undo-1' });
  assert.equal(undoRes.status, 'partial');
  assert.equal(undoRes.counts.applied, 1);
  assert.equal(undoRes.counts.conflict, 2);
  assert.equal(fmOf(app, a).mf_not_before ?? null, null, 'unedited applied item A must be restored');
  assert.equal(fmOf(app, b).mf_not_before, '2026-12-20', 'post-batch edited B must NOT be overwritten');
  assert.equal(fmOf(app, b).mf_revision, 2);
  assert.ok(app.vault.readContent(c).includes('User note after batch'));
  assert.ok(fmOf(app, c).mf_not_before >= '2026-12-02', 'body-edited C must NOT be overwritten');
});

// ---------------------------------------------------------------------------
// 5. Unknown write outcome -> reconcile first, never blindly retry whole batch
// ---------------------------------------------------------------------------

test('FIX-03: unknown write outcome persists uncertain and reconciles before any retry', async () => {
  const { plugin, app } = await createUnifiedHarness({ dailyBudgetMinutes: 5 });
  addExtract(app, 50, { priority: 10, estimated_minutes: 5 });
  const f1 = addExtract(app, 51, { priority: 50, estimated_minutes: 5 });
  const f2 = addExtract(app, 52, { priority: 50, estimated_minutes: 5 });

  const plan = plugin.previewAutoOverloadPolicy({
    today: '2026-12-01',
    mode: 'unified',
    windowDays: 7,
    dailyBudgetMinutes: 5,
    batchId: 'auto-uncertain-1',
  });

  // Simulate write exception (unknown outcome) on the second item.
  const origPfm = app.fileManager.processFrontMatter.bind(app.fileManager);
  let calls = 0;
  app.fileManager.processFrontMatter = async (file, mutator) => {
    calls += 1;
    if (file.path === f2.path) {
      throw Object.assign(new Error('disk error'), { code: 'E_WRITE_UNCERTAIN' });
    }
    return origPfm(file, mutator);
  };

  const first = await plugin.applyConfirmedAutoOverloadPolicy(plan, {
    confirmed: true,
    confirmedPlanHash: plan.planHash,
    confirmedBatchId: plan.batchId,
  });
  assert.equal(first.status, 'uncertain');
  assert.equal(first.result.appliedCount, 1);
  assert.equal(first.result.uncertainCount, 1);
  const callsAfterFirst = calls;

  // Retry confirming the exact same batch -> must reconcile read-only and refuse blind retry!
  app.fileManager.processFrontMatter = origPfm;
  const retry = await plugin.applyConfirmedAutoOverloadPolicy(plan, {
    confirmed: true,
    confirmedPlanHash: plan.planHash,
    confirmedBatchId: plan.batchId,
  });
  assert.equal(retry.ok, false);
  assert.equal(retry.code, 'E_BATCH_RECONCILE_REQUIRED');
  assert.equal(calls, callsAfterFirst, 'must NOT blindly retry writes on an uncertain batch');
  assert.ok(retry.result.reconciled);
  const r1 = retry.result.reconciled.items.find(i => i.topicId === uuid(51));
  const r2 = retry.result.reconciled.items.find(i => i.topicId === uuid(52));
  assert.equal(r1.state, 'applied');
  assert.equal(r2.state, 'pending');
  assert.ok(fmOf(app, f1).mf_not_before >= '2026-12-02');
  assert.equal(fmOf(app, f2).mf_not_before, null);
});

// ---------------------------------------------------------------------------
// 6. AutoPolicyPreviewModal conflict display & rebuild-preview entry
// ---------------------------------------------------------------------------

test('FIX-03: AutoPolicyPreviewModal stays open on conflict, lists skipped item, and rebuilds preview', async () => {
  const prevDoc = global.document;
  global.document = { createElement: tag => makeRichElement(tag) };
  try {
    const { plugin, app } = await createUnifiedHarness({ dailyBudgetMinutes: 30 });
    const files = [];
    for (let i = 1; i <= 7; i += 1) {
      files.push(addExtract(app, 60 + i, { priority: 50, estimated_minutes: 5, mf_revision: 1 }));
    }

    const modal = plugin.openAutoPolicyPreviewModal({ windowDays: 7, dailyBudgetMinutes: 30 });
    // User moves 7th item to Dec 15 before clicking confirm.
    await app.fileManager.processFrontMatter(files[6], fm => {
      fm.mf_not_before = '2026-12-15';
      fm.mf_revision = 2;
    });
    plugin._mfUs1RefreshRows();

    const confirmBtn = collectElements(modal.contentEl).find(el => el.classList?.contains?.('mf-auto-policy-confirm'));
    assert.ok(confirmBtn);
    confirmBtn.dispatchEvent({ type: 'click' });
    await new Promise(resolve => setTimeout(resolve, 30));

    assert.equal(modal.closed, false, 'modal must stay open when conflicts occur');
    const text = collectText(modal.contentEl);
    assert.match(text, /已跳过/);
    assert.match(text, /E_REVISION_MISMATCH/);

    const rebuildBtn = collectElements(modal.contentEl).find(el => el.classList?.contains?.('mf-auto-policy-rebuild'));
    assert.ok(rebuildBtn, 'rebuild-preview button must be shown on conflict');
    rebuildBtn.dispatchEvent({ type: 'click' });
    assert.equal(modal.lastOutcome, null);
    assert.equal(fmOf(app, files[6]).mf_not_before, '2026-12-15');
    // Rebuilt plan should no longer include the Dec 15 item.
    assert.equal(modal.plan.postponedItems.some(i => i.stableId === uuid(67)), false);
  } finally {
    global.document = prevDoc;
  }
});

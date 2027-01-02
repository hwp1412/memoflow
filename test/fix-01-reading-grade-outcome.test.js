'use strict';

// FIX-01 — Unified reading grade outcome resolution across reading bar, PDF
// action bar, unified review view, and the real async host runtime.
// Strictly uses in-memory mocks; never touches any real Vault.

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const { resolveGradeOutcome } = require('../src/integration/reading-actions-host.js');
const { PersistentEventLedger, MemoryLedgerStore, issueSyntheticUnifiedCapability } = require('../src/scheduling/index.js');
const { createAsyncHostRuntime } = require('../src/integration/host-async-runtime.js');
const { createObsidianAsyncTopicStorage, createVaultTopicResolver, frontmatterFromContent } = require('../src/integration/host-async-storage.js');
const { openPluginDataLedger, createKeyedDataStore } = require('../src/integration/plugin-data-ledger-store.js');
const { issueSyntheticHostAuthorization } = require('../src/integration/host-runtime.js');
const { createPlugin, makeFile, makeSettings, getNotices } = require('./helpers/obsidian-mock.js');
const { uuid } = require('./helpers/unified-fixtures.js');

const ROOT = path.join(__dirname, '..');
const TODAY = '2026-12-31';
const DATE_FORMAT = 'YYYY-MM-DD';
const CONDITIONS = {
  migrationComplete: true,
  pendingRecovery: false,
  singleWriterReady: true,
  backupVerified: true,
  userConfirmed: true,
  storageSupportsCas: true,
};

function makeClassList(initial = '') {
  const set = new Set(String(initial || '').split(/\s+/).filter(Boolean));
  return {
    add(...items) {
      for (const item of items) {
        for (const token of String(item || '').split(/\s+/).filter(Boolean)) set.add(token);
      }
    },
    remove(...items) { for (const item of items) set.delete(item); },
    contains(item) { return set.has(item); },
    toArray() { return [...set]; },
    toString() { return [...set].join(' '); },
  };
}

function makeFakeElement(tag = 'div') {
  const listeners = new Map();
  const attrs = new Map();
  const classList = makeClassList();
  const children = [];
  const dataset = {};
  const node = {
    tagName: String(tag).toUpperCase(),
    children,
    dataset,
    style: {},
    textContent: '',
    title: '',
    disabled: false,
    type: '',
    classList,
    get className() { return classList.toString(); },
    set className(value) {
      for (const token of classList.toArray()) classList.remove(token);
      classList.add(value);
    },
    setAttribute(key, value) {
      attrs.set(key, String(value));
      if (key === 'class') this.className = String(value);
      if (key.startsWith('data-')) {
        const camel = key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        dataset[camel] = String(value);
      }
    },
    getAttribute(key) { return attrs.get(key) ?? null; },
    appendChild(child) { if (child) children.push(child); return child; },
    append(...items) { for (const item of items) if (item) children.push(item); },
    addClass(cls) { classList.add(cls); },
    empty() { children.length = 0; node.textContent = ''; },
    remove() {},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(event = {}) {
      for (const fn of listeners.get(event.type) || []) {
        fn({ preventDefault() {}, stopPropagation() {}, ...event });
      }
    },
    click() { this.dispatchEvent({ type: 'click' }); },
    querySelector(selector) {
      const cls = selector.startsWith('.') ? selector.slice(1) : null;
      return collectNodes(node).find(n => n !== node && cls && n.classList?.contains?.(cls)) || null;
    },
  };
  return node;
}

function collectNodes(root, out = []) {
  if (!root || typeof root !== 'object') return out;
  out.push(root);
  for (const child of root.children || []) collectNodes(child, out);
  return out;
}

function collectText(root) {
  return collectNodes(root).map(n => n.textContent || '').join(' ');
}

function loadReviewViewWithMock(TFileCtor, notices) {
  const target = path.join(ROOT, 'src', 'views', 'review-view.js');
  const origLoad = Module._load;
  delete require.cache[target];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') {
      return {
        ItemView: class { constructor(leaf) { this.leaf = leaf; this.contentEl = makeFakeElement('div'); } },
        Notice: class { constructor(msg, timeout) { notices.push({ msg: String(msg), timeout }); } },
        MarkdownRenderer: { render: async (_app, md, el) => { el.textContent = String(md || ''); } },
        TFile: TFileCtor,
      };
    }
    return origLoad.apply(this, arguments);
  };
  try {
    return require(target).MemoFlowReviewView;
  } finally {
    Module._load = origLoad;
    delete require.cache[target];
  }
}

function topicFm(id, overrides = {}) {
  return {
    type: 'source',
    status: 'active',
    priority: 50,
    interval: 3,
    a_factor: 1.5,
    review_count: 0,
    last_reviewed: '',
    next_review: '2026-12-31',
    date_added: '2026-10-01',
    mf_id: id,
    mf_parent_id: 'null',
    mf_root_id: 'null',
    mf_ideal_due: '2026-12-31',
    mf_not_before: 'null',
    mf_interval_days: 3,
    mf_last_event_id: 'null',
    mf_revision: 0,
    mf_scheduler_version: 1,
    ...overrides,
  };
}

function createReadingHarness(filePath, fm, extra = {}) {
  const settings = makeSettings({}, TODAY);
  const { plugin, app } = createPlugin({ settings, today: TODAY });
  const file = makeFile(app, filePath, fm, '# Body\n');
  plugin.settings.session = {
    date: TODAY,
    paths: [file.path, 'Extracts/Next.md'],
    types: { [file.path]: fm.type, 'Extracts/Next.md': 'extract' },
    readPoints: {},
  };
  plugin._activateReadingFile = async () => {};
  plugin._syncReadingSurface = () => {};
  plugin._markCollectionViewsStale = () => {};
  plugin._flushDeferredCollectionRenders = () => {};
  const counts = { consumed: 0, next: 0, refreshed: 0 };
  plugin.consumeSessionItem = async () => { counts.consumed += 1; };
  plugin._nextSessionTarget = () => 'Extracts/Next.md';
  plugin._openNextSessionTarget = async () => { counts.next += 1; };
  plugin._mfUs1RefreshRows = () => { counts.refreshed += 1; };
  app.activeFile = file;
  Object.assign(plugin, extra);
  return { plugin, app, file, counts };
}

function createRuntimeHarness({ saveHook = null, pdfPath = null } = {}) {
  const settings = makeSettings({}, TODAY);
  const { plugin, app } = createPlugin({ settings, today: TODAY });
  plugin.settings.mf_us1_mode = 'unified';
  const dataStore = createKeyedDataStore({});
  const resolver = createVaultTopicResolver({ app });
  const storage = createObsidianAsyncTopicStorage({ app, resolveFile: resolver, dateFormat: DATE_FORMAT });
  let saves = 0;

  return openPluginDataLedger({ dataStore, key: 'mfUs1Ledger' }).then(opened => {
    const ledger = new PersistentEventLedger(new MemoryLedgerStore(opened.store.dump()));
    const persist = async records => {
      saves += 1;
      if (typeof saveHook === 'function') {
        const decision = await saveHook(saves, records);
        if (decision) return decision;
      }
      opened.store.replace(records);
      return opened.flush();
    };
    const runtime = createAsyncHostRuntime({
      mode: 'unified',
      conditions: CONDITIONS,
      authorization: issueSyntheticHostAuthorization(),
      storage,
      ledger,
      capability: issueSyntheticUnifiedCapability(),
      dateFormat: DATE_FORMAT,
      persist,
    });
    plugin.__mfUs1UnifiedTransport = request => runtime.execute(request);
    plugin.mfUs1AsyncLifecycle = { runtime };
    if (pdfPath) makeFile(app, pdfPath, {}, null);
    return { plugin, app, runtime, ledger, dataStore, saveCount: () => saves };
  });
}

const FIVE_STATUSES = [
  ['applied', { status: 'applied', writesPerformed: true }],
  ['failed', { status: 'failed', reason: 'E_LEDGER_SAVE_FAILED', writesPerformed: false }],
  ['conflict', { status: 'conflict', reason: 'E_REVISION_MISMATCH', action: 'ADVANCED', expectedRevision: 1, currentRevision: 3, writesPerformed: false }],
  ['uncertain', { status: 'uncertain', reason: 'E_APPLIED_PERSIST_FAILED', writesPerformed: true, requiresManualRecovery: true }],
  ['requires-manual-recovery', { status: 'requires-manual-recovery', reason: 'E_TOPIC_INTENT_STATE_UNKNOWN', writesPerformed: false }],
];

// ---- 1. resolveGradeOutcome unit tests -----------------------------------

test('resolveGradeOutcome: 5 core statuses yield [true, false, false, false, false]', () => {
  const results = FIVE_STATUSES.map(([, payload]) => resolveGradeOutcome(payload, { action: 'ADVANCED', expectedRevision: 1, currentRevision: 3 }));
  assert.deepEqual(results.map(r => r.advance), [true, false, false, false, false]);
  assert.deepEqual(results.map(r => r.status), FIVE_STATUSES.map(([name]) => name));
  assert.equal(results[2].refreshBeforeRetry, true);
  assert.match(results[2].message, /v3/);
  assert.match(results[2].message, /v1/);
  assert.match(results[2].message, /ADVANCED/);
  assert.equal(results[3].lockGrade, true);
  assert.equal(results[4].actionHint, 'diagnose-recover');
});

test('resolveGradeOutcome: duplicate requires verified same-event proof; empty/unknown/no-op stay put', () => {
  const eventId = uuid(101);
  const topicId = uuid(102);

  // Verified same-event duplicate
  const okDup = resolveGradeOutcome({
    status: 'duplicate',
    duplicate: true,
    writesPerformed: false,
    record: { eventId, topicId, type: 'ADVANCED', status: 'applied', result: 'applied' },
  }, { action: 'ADVANCED', topicId, expectedEventId: eventId });
  assert.equal(okDup.advance, true);
  assert.equal(okDup.status, 'duplicate');

  // Unverified bare duplicate
  const bareDup = resolveGradeOutcome({ status: 'duplicate' }, { action: 'ADVANCED', topicId, expectedEventId: eventId });
  assert.equal(bareDup.advance, false);
  assert.equal(bareDup.lockGrade, true);

  // Mismatched eventId duplicate
  const wrongEventDup = resolveGradeOutcome({
    status: 'duplicate',
    record: { eventId: uuid(103), topicId, type: 'ADVANCED', status: 'applied', result: 'applied' },
  }, { action: 'ADVANCED', topicId, expectedEventId: eventId });
  assert.equal(wrongEventDup.advance, false);
  assert.equal(wrongEventDup.lockGrade, true);

  // Non-applied record duplicate
  const pendingDup = resolveGradeOutcome({
    status: 'duplicate',
    record: { eventId, topicId, type: 'ADVANCED', status: 'uncertain', result: null },
  }, { action: 'ADVANCED', topicId, expectedEventId: eventId });
  assert.equal(pendingDup.advance, false);

  // no-op duplicate
  const noopDup = resolveGradeOutcome({
    status: 'duplicate',
    record: { eventId, topicId, type: 'ADVANCED', status: 'applied', result: 'no-op' },
  }, { action: 'ADVANCED', topicId, expectedEventId: eventId });
  assert.equal(noopDup.advance, false);

  // Other non-advancing values
  for (const val of [
    { status: 'no-op', reason: 'NO_STATE_CHANGE' },
    null,
    undefined,
    false,
    {},
    { ok: true },
    { status: 'weird-state' },
  ]) {
    assert.equal(resolveGradeOutcome(val).advance, false, `must not advance for ${JSON.stringify(val)}`);
  }

  // Legacy boolean true still advances
  assert.equal(resolveGradeOutcome(true).advance, true);
});

// ---- 2. Reading bar (_runReadingAction('grade') + _buildReadingBar) -------

test('reading bar: 5 statuses call consumeSessionItem exactly [1, 0, 0, 0, 0]', async () => {
  const results = [];
  for (const [label, payload] of FIVE_STATUSES) {
    const h = createReadingHarness('Extracts/E1.md', topicFm(uuid(1), { type: 'extract', mf_revision: 1 }));
    h.plugin._gradeTopic = async () => payload;
    await h.plugin._runReadingAction('grade', h.file);
    results.push({ label, consumed: h.counts.consumed, next: h.counts.next });
  }
  assert.deepEqual(results.map(r => r.consumed), [1, 0, 0, 0, 0]);
  assert.deepEqual(results.map(r => r.next), [1, 0, 0, 0, 0]);
});

test('reading bar: duplicate, empty, exception, late response, and conflict/uncertain/manual UI states', async () => {
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: tag => makeFakeElement(tag) };
  try {
    const eventId = uuid(11);
    const topicId = uuid(12);
    const fm = topicFm(topicId, { type: 'extract', mf_revision: 2 });

    // Verified duplicate advances once
    {
      const h = createReadingHarness('Extracts/DupOk.md', fm);
      h.plugin._gradeTopic = async () => ({
        status: 'duplicate',
        duplicate: true,
        requestedEventId: eventId,
        record: { eventId, topicId, type: 'ADVANCED', status: 'applied', result: 'applied' },
      });
      await h.plugin._runReadingAction('grade', h.file);
      assert.equal(h.counts.consumed, 1);
    }

    // Unverified duplicate, empty, no-op, exception all stay put
    for (const stub of [
      async () => ({ status: 'duplicate' }),
      async () => null,
      async () => ({}),
      async () => ({ status: 'no-op', reason: 'NO_STATE_CHANGE' }),
      async () => { throw new Error('boom'); },
    ]) {
      const h = createReadingHarness('Extracts/Stay.md', fm);
      h.plugin._gradeTopic = stub;
      await h.plugin._runReadingAction('grade', h.file);
      assert.equal(h.counts.consumed, 0);
      assert.equal(h.counts.next, 0);
    }

    // Late response after active file switched must not consume or navigate
    {
      const h = createReadingHarness('Extracts/Late.md', fm);
      const otherFile = makeFile(h.app, 'Extracts/Other.md', topicFm(uuid(13), { type: 'extract' }), '# Other');
      let resolveSlow;
      let markStarted;
      const started = new Promise(resolve => { markStarted = resolve; });
      h.plugin._gradeTopic = () => { markStarted(); return new Promise(resolve => { resolveSlow = resolve; }); };
      const pending = h.plugin._runReadingAction('grade', h.file);
      await started;
      h.app.activeFile = otherFile;
      resolveSlow({ status: 'applied', writesPerformed: true });
      await pending;
      assert.equal(h.counts.consumed, 0);
      assert.equal(h.counts.next, 0);
    }

    // Conflict refreshes rows and notice lists expectedRevision, currentRevision, and action
    {
      const h = createReadingHarness('Extracts/Conflict.md', fm);
      h.plugin._gradeTopic = async () => ({
        status: 'conflict',
        reason: 'E_REVISION_MISMATCH',
        action: 'ADVANCED',
        expectedRevision: 2,
        currentRevision: 5,
      });
      await h.plugin._runReadingAction('grade', h.file);
      assert.equal(h.counts.refreshed, 1);
      const noticeText = getNotices(h.app).join('\n');
      assert.match(noticeText, /v2/);
      assert.match(noticeText, /v5/);
      assert.match(noticeText, /ADVANCED/);
    }

    // Uncertain disables grade button and adds diagnostics button
    {
      const h = createReadingHarness('Extracts/Uncertain.md', fm);
      h.plugin._gradeTopic = async () => ({ status: 'uncertain', reason: 'E_APPLIED_PERSIST_FAILED' });
      await h.plugin._runReadingAction('grade', h.file);
      const bar = h.plugin._buildReadingBar(h.file, fm, { index: 1, total: 2, standalone: false });
      const buttons = collectNodes(bar).filter(n => n.classList?.contains?.('mf-rb-btn'));
      const gradeBtn = buttons.find(b => b.dataset.mfAction === 'grade');
      const diagBtn = buttons.find(b => b.dataset.mfAction === 'grade-diagnostics');
      assert.equal(gradeBtn.disabled, true);
      assert.ok(diagBtn, 'uncertain hold exposes diagnostics button');
    }

    // requires-manual-recovery keeps grade button retryable/available and adds diagnostics button
    {
      const h = createReadingHarness('Extracts/Manual.md', fm);
      h.plugin._gradeTopic = async () => ({ status: 'requires-manual-recovery', reason: 'E_EXTERNAL_EDIT' });
      await h.plugin._runReadingAction('grade', h.file);
      const bar = h.plugin._buildReadingBar(h.file, fm, { index: 1, total: 2, standalone: false });
      const buttons = collectNodes(bar).filter(n => n.classList?.contains?.('mf-rb-btn'));
      assert.equal(buttons.find(b => b.dataset.mfAction === 'grade').disabled, false);
      assert.ok(buttons.find(b => b.dataset.mfAction === 'grade-diagnostics'));
    }

    // skip and postpone semantics remain unchanged
    {
      const h = createReadingHarness('Extracts/SkipPostpone.md', fm);
      await h.plugin._runReadingAction('skip', h.file);
      assert.deepEqual(h.counts, { consumed: 1, next: 1, refreshed: 0 });
      h.plugin._postponeReadingFile = async () => ({ status: 'applied' });
      await h.plugin._runReadingAction('postpone', h.file, { days: 2 });
      assert.deepEqual(h.counts, { consumed: 2, next: 2, refreshed: 0 });
      h.plugin._postponeReadingFile = async () => ({ status: 'conflict' });
      await h.plugin._runReadingAction('postpone', h.file, { days: 2 });
      assert.deepEqual(h.counts, { consumed: 2, next: 2, refreshed: 0 });
    }
  } finally {
    globalThis.document = prevDoc;
  }
});

// ---- 3. PDF grading branch (_runReadingAction('complete') + bar) ----------

test('PDF branch: 5 statuses call consumeSessionItem [1, 0, 0, 0, 0]; read_point never fabricates a grade', async () => {
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: tag => makeFakeElement(tag) };
  try {
    const countsList = [];
    for (const [, payload] of FIVE_STATUSES) {
      const fm = topicFm(uuid(21), { source_type: 'pdf', pdf_path: 'Books/B.pdf', read_point: 3, total_pages: 50, mf_revision: 1 });
      const h = createReadingHarness('Sources/B.md', fm);
      const pdf = makeFile(h.app, 'Books/B.pdf', {}, null);
      h.app.workspace.getLeavesOfType = type => (type === 'pdf' ? [{ view: { file: pdf, viewer: { child: { pdfViewer: { currentPageNumber: 12 } } } } }] : []);
      h.plugin._gradeTopic = async () => payload;
      await h.plugin._runReadingAction('complete', h.file);
      // Reading point is saved independently regardless of grade outcome
      assert.equal(h.app.vault.readFm(h.file).read_point, 12);
      countsList.push(h.counts.consumed);
    }
    assert.deepEqual(countsList, [1, 0, 0, 0, 0]);

    // _gradeTopic itself must NOT write read_point when scheduling outcome is uncertain
    {
      const fm = topicFm(uuid(22), { source_type: 'pdf', pdf_path: 'Books/C.pdf', read_point: 4, total_pages: 50, mf_revision: 1 });
      const h = createReadingHarness('Sources/C.md', fm);
      h.plugin.__mfUs1UnifiedTransport = async () => ({ status: 'uncertain', reason: 'E_WRITE_UNCERTAIN', writesPerformed: null });
      h.plugin._activePdfPageNumber = () => 19;
      let fmWrites = 0;
      const origProcess = h.app.fileManager.processFrontMatter.bind(h.app.fileManager);
      h.app.fileManager.processFrontMatter = async (...args) => { fmWrites += 1; return origProcess(...args); };
      const res = await h.plugin._gradeTopic(h.file, fm, TODAY);
      assert.equal(res.status, 'uncertain');
      assert.equal(fmWrites, 0, '_gradeTopic must not mutate read_point after uncertain grade');
      assert.equal(h.app.vault.readFm(h.file).read_point, 4);
    }

    // Verified duplicate advances; empty / exception / late response do not
    {
      const eventId = uuid(23);
      const topicId = uuid(24);
      const fm = topicFm(topicId, { source_type: 'pdf', pdf_path: 'Books/D.pdf', read_point: 1, total_pages: 20 });
      const h = createReadingHarness('Sources/D.md', fm);
      h.plugin._gradeTopic = async () => ({
        status: 'duplicate',
        duplicate: true,
        requestedEventId: eventId,
        record: { eventId, topicId, type: 'ADVANCED', status: 'applied', result: 'applied' },
      });
      await h.plugin._runReadingAction('complete', h.file);
      assert.equal(h.counts.consumed, 1);

      for (const stub of [async () => null, async () => { throw new Error('pdf fail'); }]) {
        const h2 = createReadingHarness('Sources/E.md', fm);
        h2.plugin._gradeTopic = stub;
        await h2.plugin._runReadingAction('complete', h2.file);
        assert.equal(h2.counts.consumed, 0);
      }

      const h3 = createReadingHarness('Sources/F.md', fm);
      const other = makeFile(h3.app, 'Sources/Other.md', topicFm(uuid(25)), '# Other');
      let resolveSlow;
      let markStarted;
      const started = new Promise(resolve => { markStarted = resolve; });
      h3.plugin._gradeTopic = () => { markStarted(); return new Promise(resolve => { resolveSlow = resolve; }); };
      const pending = h3.plugin._runReadingAction('complete', h3.file);
      await started;
      h3.app.activeFile = other;
      resolveSlow({ status: 'applied', writesPerformed: true });
      await pending;
      assert.equal(h3.counts.consumed, 0);
    }

    // Uncertain disables complete button on PDF action bar
    {
      const fm = topicFm(uuid(26), { source_type: 'pdf', pdf_path: 'Books/G.pdf', read_point: 2, total_pages: 20 });
      const h = createReadingHarness('Sources/G.md', fm);
      h.plugin._gradeTopic = async () => ({ status: 'uncertain', reason: 'E_APPLIED_PERSIST_FAILED' });
      await h.plugin._runReadingAction('complete', h.file);
      const bar = h.plugin._buildPdfActionBar({ viewer: { child: { pdfViewer: { currentPageNumber: 2 } } } }, h.file, fm);
      const buttons = collectNodes(bar).filter(n => n.classList?.contains?.('mf-pdf-btn'));
      assert.equal(buttons.find(b => b.dataset.mfAction === 'complete').disabled, true);
      assert.ok(buttons.find(b => b.dataset.mfAction === 'grade-diagnostics'));
    }
  } finally {
    globalThis.document = prevDoc;
  }
});

// ---- 4. Unified Review View (MemoFlowReviewView) --------------------------

test('ReviewView: 5 statuses call consumeSessionItem [1, 0, 0, 0, 0], alerts, lock, and late response guards', async () => {
  const prevDoc = globalThis.document;
  global.document = {
    createElement: tag => makeFakeElement(tag),
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
  };
  try {
    const counts = [];
    for (const [label, payload] of FIVE_STATUSES) {
      const notices = [];
      const fm = topicFm(uuid(31), { type: 'extract', mf_revision: 1 });
      const h = createReadingHarness('Extracts/R1.md', fm);
      const second = makeFile(h.app, 'Extracts/R2.md', topicFm(uuid(32), { type: 'extract' }), '# R2');
      h.plugin._gradeTopic = async () => payload;
      const ReviewView = loadReviewViewWithMock(h.file.constructor, notices);
      const view = new ReviewView({}, h.plugin);
      view.app = h.app;
      await view.configure({ mode: 'learn', paths: [h.file.path, second.path] });

      const gradeBtn = collectNodes(view.contentEl).find(n => n.tagName === 'BUTTON' && n.textContent === '评阅并下一项');
      assert.ok(gradeBtn, `${label}: grade button exists`);
      gradeBtn.click();
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));

      counts.push({ label, consumed: h.counts.consumed, index: view.index });
      if (label === 'conflict') {
        const text = collectText(view.contentEl);
        assert.match(text, /v1/);
        assert.match(text, /v3/);
        assert.match(text, /ADVANCED/);
        assert.ok(notices.some(n => n.msg.includes('v1') && n.msg.includes('v3') && n.msg.includes('ADVANCED')));
      }
      if (label === 'uncertain') {
        const afterBtn = collectNodes(view.contentEl).find(n => n.tagName === 'BUTTON' && n.textContent === '评阅并下一项');
        assert.equal(afterBtn.disabled, true);
        assert.ok(collectNodes(view.contentEl).some(n => n.tagName === 'BUTTON' && n.textContent.includes('核对原事件')));
      }
      if (label === 'requires-manual-recovery') {
        assert.ok(collectNodes(view.contentEl).some(n => n.tagName === 'BUTTON' && n.textContent.includes('诊断与恢复')));
      }
    }
    assert.deepEqual(counts.map(c => c.consumed), [1, 0, 0, 0, 0]);
    assert.deepEqual(counts.map(c => c.index), [1, 0, 0, 0, 0]);

    // Late response (both resolve and reject) after view reconfigured must not disturb new item
    for (const shouldReject of [false, true]) {
      const notices = [];
      const h = createReadingHarness('Extracts/Old.md', topicFm(uuid(33), { type: 'extract' }));
      const nextFile = makeFile(h.app, 'Extracts/New.md', topicFm(uuid(34), { type: 'extract' }), '# New');
      let settle;
      let markStarted;
      const started = new Promise(resolve => { markStarted = resolve; });
      h.plugin._gradeTopic = () => {
        markStarted();
        return new Promise((resolve, reject) => {
          settle = shouldReject ? () => reject(new Error('late boom')) : () => resolve({ status: 'applied', writesPerformed: true });
        });
      };
      const ReviewView = loadReviewViewWithMock(h.file.constructor, notices);
      const view = new ReviewView({}, h.plugin);
      view.app = h.app;
      await view.configure({ mode: 'learn', paths: [h.file.path, nextFile.path] });
      const gradeBtn = collectNodes(view.contentEl).find(n => n.tagName === 'BUTTON' && n.textContent === '评阅并下一项');
      gradeBtn.click();
      await started;
      await view.configure({ mode: 'learn', paths: [nextFile.path] });
      settle();
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(h.counts.consumed, 0);
      assert.equal(view.index, 0);
      assert.equal(view.busy, false);
    }

    // Verified duplicate advances; unverified duplicate / empty / exception stay put
    {
      const eventId = uuid(35);
      const topicId = uuid(36);
      const notices = [];
      const h = createReadingHarness('Extracts/RDup.md', topicFm(topicId, { type: 'extract' }));
      h.plugin._gradeTopic = async () => ({
        status: 'duplicate',
        duplicate: true,
        requestedEventId: eventId,
        record: { eventId, topicId, type: 'ADVANCED', status: 'applied', result: 'applied' },
      });
      const ReviewView = loadReviewViewWithMock(h.file.constructor, notices);
      const view = new ReviewView({}, h.plugin);
      view.app = h.app;
      await view.configure({ mode: 'learn', paths: [h.file.path] });
      collectNodes(view.contentEl).find(n => n.tagName === 'BUTTON' && n.textContent === '评阅并下一项').click();
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(h.counts.consumed, 1);

      for (const stub of [async () => ({ status: 'duplicate' }), async () => null, async () => { throw new Error('err'); }]) {
        const h2 = createReadingHarness('Extracts/RStay.md', topicFm(uuid(37), { type: 'extract' }));
        h2.plugin._gradeTopic = stub;
        const view2 = new ReviewView({}, h2.plugin);
        view2.app = h2.app;
        await view2.configure({ mode: 'learn', paths: [h2.file.path] });
        collectNodes(view2.contentEl).find(n => n.tagName === 'BUTTON' && n.textContent === '评阅并下一项').click();
        await new Promise(resolve => setImmediate(resolve));
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(h2.counts.consumed, 0);
        assert.equal(view2.index, 0);
      }
    }
  } finally {
    global.document = prevDoc;
  }
});

// ---- 5. Real async host runtime end-to-end --------------------------------

test('e2e async runtime: applied/duplicate consume 1; conflict/failed/uncertain/manual-recovery consume 0', async () => {
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: tag => makeFakeElement(tag) };
  try {
    // applied + duplicate replay
    {
      const { plugin, app } = await createRuntimeHarness();
      const id = uuid(51);
      const file = makeFile(app, 'Sources/E2E-Applied.md', topicFm(id), '# body');
      plugin.settings.session = { date: TODAY, paths: [file.path], types: { [file.path]: 'source' }, readPoints: {} };
      let consumed = 0;
      plugin.consumeSessionItem = async () => { consumed += 1; };
      plugin._activateReadingFile = async () => {};
      plugin._syncReadingSurface = () => {};
      plugin._nextSessionTarget = () => null;
      plugin._openNextSessionTarget = async () => {};

      const staleFm = frontmatterFromContent(app.vault.readContent(file)).frontmatter;
      await plugin._runReadingAction('grade', file);
      assert.equal(consumed, 1);

      // Replay exact same event descriptor (stale fm -> same eventId) -> duplicate
      const origGetFileCache = app.metadataCache.getFileCache.bind(app.metadataCache);
      app.metadataCache.getFileCache = target => (target === file ? { frontmatter: staleFm } : origGetFileCache(target));
      await plugin._runReadingAction('grade', file);
      assert.equal(consumed, 2, 'verified same-event duplicate may advance cleanly');
    }

    // conflict (external revision bump 0 -> 2)
    {
      const { plugin, app } = await createRuntimeHarness();
      const id = uuid(52);
      const file = makeFile(app, 'Sources/E2E-Conflict.md', topicFm(id), '# body');
      const staleFm = frontmatterFromContent(app.vault.readContent(file)).frontmatter;
      await app.vault.process(file, text => text.replace('mf_revision: 0', 'mf_revision: 2'));
      const origGetFileCache = app.metadataCache.getFileCache.bind(app.metadataCache);
      app.metadataCache.getFileCache = target => (target === file ? { frontmatter: staleFm } : origGetFileCache(target));
      plugin.settings.session = { date: TODAY, paths: [file.path], types: { [file.path]: 'source' }, readPoints: {} };
      let consumed = 0;
      plugin.consumeSessionItem = async () => { consumed += 1; };
      plugin._activateReadingFile = async () => {};
      plugin._syncReadingSurface = () => {};
      plugin._nextSessionTarget = () => null;
      plugin._openNextSessionTarget = async () => {};

      await plugin._runReadingAction('grade', file);
      assert.equal(consumed, 0);
      const noticeText = getNotices(app).join('\n');
      assert.match(noticeText, /v0/);
      assert.match(noticeText, /v2/);
      assert.match(noticeText, /ADVANCED/);
    }

    // failed (intent save fails)
    {
      const { plugin, app } = await createRuntimeHarness({ saveHook: () => ({ ok: false, code: 'E_LEDGER_SAVE_FAILED' }) });
      const file = makeFile(app, 'Sources/E2E-Failed.md', topicFm(uuid(53)), '# body');
      plugin.settings.session = { date: TODAY, paths: [file.path], types: { [file.path]: 'source' }, readPoints: {} };
      let consumed = 0;
      plugin.consumeSessionItem = async () => { consumed += 1; };
      plugin._activateReadingFile = async () => {};
      plugin._syncReadingSurface = () => {};
      plugin._nextSessionTarget = () => null;
      plugin._openNextSessionTarget = async () => {};

      await plugin._runReadingAction('grade', file);
      assert.equal(consumed, 0);
    }

    // uncertain (post-write ledger save fails) -> then subsequent attempt returns requires-manual-recovery
    {
      const { plugin, app } = await createRuntimeHarness({ saveHook: count => (count === 2 ? { ok: false, code: 'E_LEDGER_SAVE_FAILED' } : null) });
      const file = makeFile(app, 'Sources/E2E-Uncertain.md', topicFm(uuid(54)), '# body');
      plugin.settings.session = { date: TODAY, paths: [file.path], types: { [file.path]: 'source' }, readPoints: {} };
      let consumed = 0;
      plugin.consumeSessionItem = async () => { consumed += 1; };
      plugin._activateReadingFile = async () => {};
      plugin._syncReadingSurface = () => {};
      plugin._nextSessionTarget = () => null;
      plugin._openNextSessionTarget = async () => {};

      await plugin._runReadingAction('grade', file);
      assert.equal(consumed, 0);
      const fmAfterWrite = frontmatterFromContent(app.vault.readContent(file)).frontmatter;
      assert.equal(fmAfterWrite.mf_revision, 1);

      const bar = plugin._buildReadingBar(file, fmAfterWrite, { index: 1, total: 1, standalone: false });
      const gradeBtn = collectNodes(bar).find(n => n.classList?.contains?.('mf-rb-btn') && n.dataset.mfAction === 'grade');
      assert.equal(gradeBtn.disabled, true);

      // Next attempt while locked yields requires-manual-recovery -> still 0 consumed
      await plugin._runReadingAction('grade', file);
      assert.equal(consumed, 0);
      assert.match(getNotices(app).join('\n'), /需要人工核对与恢复/);
    }
  } finally {
    globalThis.document = prevDoc;
  }
});

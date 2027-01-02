'use strict';

// P1 Task 2 acceptance tests:
// - Reading bar, PDF action bar, and Unified Review View expose ADVANCED, HOLD,
//   and SOON with exact next-due previews computed by core `applyEvent`.
// - SOON shows an interval-shortening warning when I > 2.
// - Previewed due date matches the persisted `mf_ideal_due` written by the real
//   Unified runtime across all 3 surfaces and all 3 actions.
// - Write failures / conflicts never remove the item from the session.
// - Terminal "标记完成 / 永久完成" is kept separate from reading-progress actions.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const { PersistentEventLedger, MemoryLedgerStore, issueSyntheticUnifiedCapability, applyEvent } = require('../src/scheduling/index.js');
const { createAsyncHostRuntime } = require('../src/integration/host-async-runtime.js');
const { createObsidianAsyncTopicStorage, createVaultTopicResolver, frontmatterFromContent } = require('../src/integration/host-async-storage.js');
const { createPluginDataCoordinator } = require('../src/integration/plugin-data-coordinator.js');
const { openPluginDataLedger } = require('../src/integration/plugin-data-ledger-store.js');
const { previewReadingGradeActions } = require('../src/integration/reading-actions-host.js');
const { createPlugin, makeFile, makeSettings } = require('./helpers/obsidian-mock.js');
const { issueSyntheticHostAuthorization } = require('../src/integration/host-runtime.js');

const ROOT = path.resolve(__dirname, '..');
const TODAY = '2026-12-01';
const CONDITIONS = {
  migrationComplete: true, pendingRecovery: false, singleWriterReady: true,
  backupVerified: true, userConfirmed: true, storageSupportsCas: true,
};

function uuid(n) {
  return `44444444-4444-4444-8444-${String(n).padStart(12, '0')}`;
}

function fmOf(app, file) {
  return frontmatterFromContent(app.vault.readContent(file)).frontmatter;
}

function makeRichEl(tag = 'div') {
  const attrs = new Map();
  const listeners = new Map();
  const classes = new Set();
  const dataset = {};
  const node = {
    tagName: String(tag).toUpperCase(),
    children: [],
    dataset,
    style: {},
    textContent: '',
    disabled: false,
    classList: {
      add: (...cs) => cs.forEach(c => c && String(c).split(/\s+/).filter(Boolean).forEach(x => classes.add(x))),
      remove: (...cs) => cs.forEach(c => classes.delete(c)),
      contains: c => classes.has(c),
    },
    get className() { return [...classes].join(' '); },
    set className(val) {
      classes.clear();
      String(val || '').split(/\s+/).filter(Boolean).forEach(x => classes.add(x));
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        dataset[camel] = String(v);
      }
    },
    getAttribute(k) { return attrs.get(k) ?? null; },
    appendChild(c) { this.children.push(c); return c; },
    append(...cs) { this.children.push(...cs); },
    empty() { this.children = []; this.textContent = ''; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    dispatchEvent(evt = {}) { for (const fn of listeners.get(evt.type) || []) fn({ preventDefault() {}, stopPropagation() {}, ...evt }); },
    click() { this.dispatchEvent({ type: 'click' }); },
  };
  return node;
}

function collectNodes(root, out = []) {
  if (!root || typeof root !== 'object') return out;
  out.push(root);
  for (const c of root.children || []) collectNodes(c, out);
  return out;
}

function loadReviewView(notices) {
  const target = path.join(ROOT, 'src', 'views', 'review-view.js');
  const origLoad = Module._load;
  delete require.cache[target];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') {
      return {
        ItemView: class {
          constructor(leaf) {
            this.leaf = leaf;
            this.contentEl = makeRichEl('div');
          }
        },
        Notice: class { constructor(msg) { notices.push(String(msg)); } },
        MarkdownRenderer: { render: async (_app, md, el) => { el.textContent = String(md || ''); } },
        TFile: class {},
      };
    }
    return origLoad.apply(this, arguments);
  };
  try {
    return require(target);
  } finally {
    Module._load = origLoad;
  }
}

async function createUnifiedHarness() {
  if (!global.window) {
    global.window = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id), innerWidth: 1200, innerHeight: 800 };
  }
  const { plugin, app } = createPlugin({ settings: makeSettings({ mf_us1_mode: 'unified' }, TODAY), today: TODAY });
  plugin.pluginData = createPluginDataCoordinator({ plugin, reservedKeys: ['mfUs1Ledger'], notice: () => {} });
  const storage = createObsidianAsyncTopicStorage({ app, resolveFile: createVaultTopicResolver({ app }), dateFormat: 'YYYY-MM-DD' });
  const opened = await openPluginDataLedger({ dataStore: plugin.pluginData.ledgerStore(), key: 'mfUs1Ledger' });
  const ledger = new PersistentEventLedger(new MemoryLedgerStore(opened.store.dump()));
  const runtime = createAsyncHostRuntime({
    mode: 'unified',
    conditions: CONDITIONS,
    authorization: issueSyntheticHostAuthorization(),
    storage,
    ledger,
    capability: issueSyntheticUnifiedCapability(),
    dateFormat: 'YYYY-MM-DD',
    persist: async records => { opened.store.replace(records); return opened.flush(); },
  });
  plugin.__mfUs1UnifiedTransport = req => runtime.execute(req);
  plugin._todayKey = () => TODAY;
  plugin._mfUs1IsoToday = () => TODAY;
  plugin._fsrsTodayIso = () => TODAY;
  plugin._activateReadingFile = async () => {};
  plugin._syncReadingSurface = async () => {};
  plugin._markCollectionViewsStale = () => {};
  plugin._flushDeferredCollectionRenders = () => {};
  plugin._openNextSessionTarget = async () => {};
  plugin._nextSessionTarget = () => null;
  return { plugin, app, runtime };
}

function addTopic(app, relPath, id, overrides = {}) {
  return makeFile(app, relPath, {
    type: 'extract',
    status: 'active',
    priority: 50,
    mf_id: id,
    mf_revision: 0,
    mf_scheduler_version: 1,
    mf_ideal_due: '2026-11-25',
    mf_not_before: 'null',
    mf_interval_days: 5,
    mf_last_event_id: 'null',
    a_factor: 1.8,
    review_count: 1,
    last_reviewed: '2026-11-20',
    next_review: '2026-11-25',
    ...overrides,
  }, `# ${relPath}\n`);
}

test('P1-T2: previewReadingGradeActions matches core applyEvent exactly and warns when SOON shortens interval', () => {
  const fm = {
    type: 'extract',
    status: 'active',
    priority: 50,
    mf_id: uuid(1),
    mf_revision: 0,
    mf_scheduler_version: 1,
    mf_ideal_due: '2026-11-25',
    mf_not_before: null,
    mf_interval_days: 5,
    mf_last_event_id: 'null',
    a_factor: 1.8,
    review_count: 1,
  };
  const previews = previewReadingGradeActions(fm, TODAY);
  assert.ok(previews);

  for (const action of ['ADVANCED', 'HOLD', 'SOON']) {
    const core = applyEvent({ ...fm, mf_parent_id: null, mf_root_id: null, last_reviewed: null, mf_last_event_id: null }, {
      eventId: uuid(99),
      topicId: fm.mf_id,
      type: action,
      expectedRevision: 0,
      algorithmVersion: 1,
      calendarDate: TODAY,
    }, undefined, TODAY);
    assert.equal(previews[action].nextDue, core.topic.mf_ideal_due, `${action} nextDue must match core`);
    assert.equal(previews[action].nextInterval, core.topic.mf_interval_days, `${action} nextInterval must match core`);
  }

  assert.equal(previews.ADVANCED.nextInterval, 9); // roundHalfUp(5 * 1.8) = 9
  assert.equal(previews.HOLD.nextInterval, 5);
  assert.equal(previews.SOON.nextInterval, 2);
  assert.equal(previews.SOON.shortensInterval, true);
  assert.match(previews.SOON.summary, /缩短/);

  // Interval <= 2: no shortening warning.
  const shortFm = { ...fm, mf_interval_days: 2 };
  const shortPreviews = previewReadingGradeActions(shortFm, TODAY);
  assert.equal(shortPreviews.SOON.nextInterval, 2);
  assert.equal(shortPreviews.SOON.shortensInterval, false);
  assert.doesNotMatch(shortPreviews.SOON.summary, /缩短/);

  // Missing MF-US-1 fields safely return null.
  assert.equal(previewReadingGradeActions({ type: 'extract', status: 'active' }, TODAY), null);
});

function withFrozenDate(t, iso = '2026-12-01T08:00:00Z') {
  const RealDate = Date;
  const fixed = new RealDate(iso);
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(fixed.getTime());
      else super(...args);
    }
    static now() { return fixed.getTime(); }
  }
  global.Date = FakeDate;
  t.after(() => { global.Date = RealDate; });
}

test('P1-T2: reading bar, PDF bar, and ReviewView write exact previewed due dates for ADVANCED/HOLD/SOON and keep terminal mark-done separate', async t => {
  withFrozenDate(t);
  const prevDoc = global.document;
  global.document = { createElement: tag => makeRichEl(tag) };
  try {
    // 1. Reading bar
    for (const [uiAction, coreAction, seq] of [['grade', 'ADVANCED', 10], ['grade-hold', 'HOLD', 11], ['grade-soon', 'SOON', 12]]) {
      const { plugin, app } = await createUnifiedHarness();
      const file = addTopic(app, `Extracts/RB_${coreAction}.md`, uuid(seq));
      const fm = app.metadataCache.getFileCache(file).frontmatter;
      const bar = plugin._buildReadingBar(file, fm, { index: 1, total: 1, standalone: false });
      const nodes = collectNodes(bar);
      const btn = nodes.find(n => n.dataset?.mfAction === uiAction);
      assert.ok(btn, `reading bar must expose ${uiAction}`);
      const previewDue = btn.getAttribute('data-mf-next-due');
      assert.ok(previewDue);
      if (coreAction === 'SOON') assert.equal(btn.getAttribute('data-mf-shortens'), 'true');
      const doneBtn = nodes.find(n => n.dataset?.mfAction === 'mark-done');
      assert.equal(doneBtn.getAttribute('data-mf-terminal-action'), 'mark-done');
      assert.ok(nodes.some(n => n.classList?.contains?.('mf-bar-sep-terminal')), 'terminal mark-done must be visually separated');

      plugin.settings.session = { date: TODAY, paths: [file.path], types: { [file.path]: 'extract' }, readPoints: {} };
      await plugin._runReadingAction(uiAction, file);
      assert.equal(fmOf(app, file).mf_ideal_due, previewDue, `reading bar ${coreAction} must write previewed due date`);
      assert.deepEqual(plugin.settings.session.paths, []);
    }

    // 2. PDF action bar
    for (const [uiAction, coreAction, seq] of [['complete', 'ADVANCED', 20], ['grade-hold', 'HOLD', 21], ['grade-soon', 'SOON', 22]]) {
      const { plugin, app } = await createUnifiedHarness();
      const file = addTopic(app, `Sources/PDF_${coreAction}.md`, uuid(seq), {
        type: 'source',
        source_type: 'pdf',
        pdf_path: 'Books/Demo.pdf',
        read_point: 3,
      });
      const fm = app.metadataCache.getFileCache(file).frontmatter;
      const bar = plugin._buildPdfActionBar({}, file, fm);
      const btn = collectNodes(bar).find(n => n.dataset?.mfAction === uiAction);
      assert.ok(btn, `PDF bar must expose ${uiAction}`);
      const previewDue = btn.getAttribute('data-mf-next-due');
      assert.ok(previewDue);
      plugin.settings.session = { date: TODAY, paths: [file.path], types: { [file.path]: 'source' }, readPoints: {} };
      await plugin._runReadingAction(uiAction, file);
      assert.equal(fmOf(app, file).mf_ideal_due, previewDue, `PDF bar ${coreAction} must write previewed due date`);
      assert.deepEqual(plugin.settings.session.paths, []);
    }

    // 3. Unified Review View
    for (const [coreAction, seq] of [['ADVANCED', 30], ['HOLD', 31], ['SOON', 32]]) {
      const { plugin, app } = await createUnifiedHarness();
      const file = addTopic(app, `Extracts/RV_${coreAction}.md`, uuid(seq));
      plugin.settings.session = { date: TODAY, paths: [file.path], types: { [file.path]: 'extract' }, readPoints: {} };
      const notices = [];
      const { MemoFlowReviewView } = loadReviewView(notices);
      const view = new MemoFlowReviewView({ app });
      view.app = { vault: app.vault, metadataCache: app.metadataCache, workspace: { detachLeavesOfType() {} } };
      view.plugin = plugin;
      view.paths = [file.path];
      view.index = 0;
      await view.render();

      const all = collectNodes(view.contentEl);
      const btn = all.find(n => n.tagName === 'BUTTON' && n.getAttribute('data-mf-grade-action') === coreAction);
      assert.ok(btn, `ReviewView must expose ${coreAction}`);
      const previewDue = btn.getAttribute('data-mf-next-due');
      assert.ok(previewDue);
      const gradeGroup = all.find(n => n.classList?.contains?.('mf-rv-grade-group'));
      const terminalGroup = all.find(n => n.classList?.contains?.('mf-rv-terminal-group'));
      assert.ok(gradeGroup && terminalGroup, 'grade actions and terminal mark-done must be in separate groups');
      assert.equal(collectNodes(gradeGroup).some(n => n.getAttribute?.('data-mf-terminal-action') === 'mark-done'), false);
      assert.equal(collectNodes(terminalGroup).some(n => n.getAttribute?.('data-mf-terminal-action') === 'mark-done'), true);

      btn.click();
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(fmOf(app, file).mf_ideal_due, previewDue, `ReviewView ${coreAction} must write previewed due date`);
      assert.deepEqual(plugin.settings.session.paths, []);
    }
  } finally {
    global.document = prevDoc;
  }
});

test('P1-T2: failed write on ADVANCED, HOLD, or SOON never removes item from session', async () => {
  const prevDoc = global.document;
  global.document = { createElement: tag => makeRichEl(tag) };
  try {
    for (const [uiAction, coreAction, seq] of [['grade', 'ADVANCED', 40], ['grade-hold', 'HOLD', 41], ['grade-soon', 'SOON', 42]]) {
      const { plugin, app } = await createUnifiedHarness();
      const file = addTopic(app, `Extracts/Fail_${coreAction}.md`, uuid(seq));
      plugin.settings.session = { date: TODAY, paths: [file.path], types: { [file.path]: 'extract' }, readPoints: {} };
      plugin.__mfUs1UnifiedTransport = async () => ({ status: 'failed', reason: 'E_DISK_ERROR' });
      let consumed = 0;
      plugin.consumeSessionItem = async () => { consumed += 1; };

      await plugin._runReadingAction(uiAction, file);
      assert.equal(consumed, 0, `${coreAction} failure must NOT consume session item`);
      assert.deepEqual(plugin.settings.session.paths, [file.path]);
    }
  } finally {
    global.document = prevDoc;
  }
});

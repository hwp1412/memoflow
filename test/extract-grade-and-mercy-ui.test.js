'use strict';

// Extract grade-vs-complete reading bar split and Mercy preview / undo UI.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { buildMercyPreview } = require('../src/integration/mercy-host.js');
const { uuid } = require('./helpers/unified-fixtures.js');

const ROOT = path.join(__dirname, '..');
const SRC_MAIN = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
const REVIEW_VIEW = fs.readFileSync(path.join(ROOT, 'src', 'views', 'review-view.js'), 'utf8');

function createDomNode(tag = 'div', opts = {}) {
  const node = {
    tag,
    cls: opts.cls || '',
    text: opts.text || '',
    children: [],
    listeners: new Map(),
    setText(t) { this.text = String(t); },
    addClass(c) { this.cls = this.cls ? `${this.cls} ${c}` : c; },
    empty() { this.children = []; },
    createDiv(o = {}) { const c = createDomNode('div', o); this.children.push(c); return c; },
    createSpan(o = {}) { const c = createDomNode('span', o); this.children.push(c); return c; },
    createEl(t, o = {}) { const c = createDomNode(t, o); this.children.push(c); return c; },
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    },
    click() {
      for (const fn of this.listeners.get('click') || []) fn();
    },
  };
  return node;
}

function collectNodes(root, out = []) {
  out.push(root);
  for (const child of root.children || []) collectNodes(child, out);
  return out;
}

function loadOverloadModalWithStub() {
  const notices = [];
  class FakeModal {
    constructor(app) {
      this.app = app;
      this.titleEl = createDomNode('div');
      this.contentEl = createDomNode('div');
      this.closed = false;
    }
    open() { this.onOpen(); }
    close() { this.closed = true; this.onClose(); }
  }
  class FakeNotice {
    constructor(msg) { notices.push(msg); }
  }
  const target = path.join(ROOT, 'src', 'views', 'overload-modal.js');
  const origLoad = Module._load;
  delete require.cache[target];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') return { Modal: FakeModal, Notice: FakeNotice };
    return origLoad.apply(this, arguments);
  };
  try {
    const { MemoFlowOverloadModal } = require(target);
    return { MemoFlowOverloadModal, notices };
  } finally {
    Module._load = origLoad;
    delete require.cache[target];
  }
}

function loadMemoFlowPluginClass() {
  class StubPlugin {}
  class StubItemView { constructor(leaf) { this.leaf = leaf; this.contentEl = createDomNode(); } }
  class StubModal {}
  class StubFuzzySuggestModal {}
  class StubPluginSettingTab {}
  class StubSetting {}
  class StubTFile {}
  class StubFileSystemAdapter {}
  class StubMenu {}
  class StubMarkdownView {}
  const stub = {
    Plugin: StubPlugin,
    ItemView: StubItemView,
    Modal: StubModal,
    FuzzySuggestModal: StubFuzzySuggestModal,
    PluginSettingTab: StubPluginSettingTab,
    Setting: StubSetting,
    TFile: StubTFile,
    FileSystemAdapter: StubFileSystemAdapter,
    Menu: StubMenu,
    MarkdownView: StubMarkdownView,
    Notice: class {},
    parseYaml: () => ({}),
    Platform: { isMobile: false, isDesktop: true, isMobileApp: false },
  };
  const target = path.join(ROOT, 'src', 'main.js');
  const origLoad = Module._load;
  delete require.cache[target];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') return stub;
    return origLoad.apply(this, arguments);
  };
  try {
    return require(target);
  } finally {
    Module._load = origLoad;
  }
}

test('extract reading action grades via _gradeTopic instead of marking done, while mark-done confirms and completes', async () => {
  const MemoFlowPlugin = loadMemoFlowPluginClass();
  const calls = [];
  const extractFile = { path: 'Extracts/E1.md', basename: 'E1' };
  const extractFm = { type: 'extract', status: 'active', priority: 40, mf_id: uuid(10) };

  const plugin = Object.create(MemoFlowPlugin.prototype);
  plugin.app = {
    metadataCache: { getFileCache: () => ({ frontmatter: extractFm }) },
    workspace: { getActiveFile: () => extractFile, getLeavesOfType: () => [], getLeaf: () => ({ openFile: async () => {} }) },
  };
  plugin._todayKey = () => '2026-11-20';
  plugin._activateReadingFile = async () => true;
  plugin._nextSessionTarget = () => 'Extracts/E2.md';
  plugin._openNextSessionTarget = async target => { calls.push(['next', target]); };
  plugin._gradeTopic = async (file, fm, today) => { calls.push(['grade', file.path, fm.type, today]); return true; };
  plugin.markPathsDone = async (paths, opts) => { calls.push(['done', paths, opts]); return 1; };
  plugin._confirmDestructive = async title => { calls.push(['confirm', title]); return true; };
  plugin._syncReadingSurface = () => {};

  await plugin._runReadingAction('grade', extractFile);
  assert.deepEqual(calls, [
    ['grade', 'Extracts/E1.md', 'extract', '2026-11-20'],
    ['next', 'Extracts/E2.md'],
  ]);

  // Legacy action key 'complete' also grades extracts rather than silently finishing them.
  calls.length = 0;
  await plugin._runReadingAction('complete', extractFile);
  assert.deepEqual(calls, [
    ['grade', 'Extracts/E1.md', 'extract', '2026-11-20'],
    ['next', 'Extracts/E2.md'],
  ]);

  // Explicit mark-done asks confirmation and marks done.
  calls.length = 0;
  await plugin._runReadingAction('mark-done', extractFile);
  assert.deepEqual(calls, [
    ['confirm', '仅标记完成？'],
    ['done', ['Extracts/E1.md'], { confirm: false }],
    ['next', 'Extracts/E2.md'],
  ]);
});

test('reading bar, review view, commands, and advanced menu expose grade/complete split and Mercy undo', () => {
  assert.match(SRC_MAIN, /addIconButton\('arrow-right', 'grade', '下一步', \{ primary: true \}\)/);
  assert.match(SRC_MAIN, /if \(fm\.type === 'extract'\) addIconButton\('check', 'mark-done', '标记完成'\)/);
  assert.match(SRC_MAIN, /id: 'memoflow-undo-mercy'/);
  assert.match(SRC_MAIN, /撤销上次过载处理（Mercy）/);
  assert.match(REVIEW_VIEW, /this\._actionButton\('评阅并下一项'/);
  assert.match(REVIEW_VIEW, /this\._actionButton\('标记完成'/);
  assert.equal(REVIEW_VIEW.includes('完成并下一项'), false);
});

test('overload modal renders SPEC A7.3 preview before applying and supports undo even with zero overdue topics', async () => {
  const { MemoFlowOverloadModal } = loadOverloadModalWithStub();
  const topics = [
    {
      type: 'source', status: 'active', priority: 10, title: '高优书', path: 'Sources/High.md',
      mf_id: uuid(701), mf_revision: 1, mf_scheduler_version: 1,
      mf_ideal_due: '2026-11-10', mf_not_before: null, mf_interval_days: 3, a_factor: 1.5, review_count: 1,
    },
    {
      type: 'source', status: 'active', priority: 50, title: '普通文', path: 'Sources/Mid.md',
      mf_id: uuid(702), mf_revision: 1, mf_scheduler_version: 1,
      mf_ideal_due: '2026-11-12', mf_not_before: null, mf_interval_days: 3, a_factor: 1.5, review_count: 1,
    },
  ];
  const preview = buildMercyPreview({ topics, today: '2026-11-20', windowDays: 3, budgetPerDay: 10, config: { dailyBudgetMinutes: 10 } });

  let chosenDays = null;
  let undoCalled = 0;
  const modal = new MemoFlowOverloadModal({}, {
    overdueCount: 2,
    latestMercyBatch: { batchId: 'b1', today: '2026-11-19', windowDays: 7, appliedCount: 3, restorableCount: 3 },
    buildPreview: () => preview,
    onChoose: days => { chosenDays = days; },
    onUndo: () => { undoCalled += 1; },
  });
  modal.open();

  // Stage 1 shows undo button and 4 window buttons.
  let all = collectNodes(modal.contentEl);
  const btn3 = all.find(n => n.tag === 'button' && collectNodes(n).some(c => c.text === '未来 3 天'));
  assert.ok(btn3, '3-day window button should exist');
  btn3.click();

  // Clicking a window renders preview first; onChoose must NOT fire yet.
  assert.equal(chosenDays, null);
  assert.match(modal.titleEl.text, /Mercy 预览 · 未来 3 天/);
  all = collectNodes(modal.contentEl);
  assert.ok(all.some(n => n.cls.includes('mf-overload-warning') && n.text.includes('P10')), 'high-priority warning shown');
  assert.ok(all.some(n => n.cls.includes('mf-overload-slot')), 'per-day load slots shown');
  assert.ok(all.some(n => n.cls.includes('mf-overload-item-dates') && n.text.includes('→')), 'item before->after dates shown');

  // Back returns to window selection without applying.
  const backBtn = all.find(n => n.tag === 'button' && n.text === '返回重选');
  assert.ok(backBtn);
  backBtn.click();
  assert.equal(chosenDays, null);

  // Re-enter preview and confirm.
  all = collectNodes(modal.contentEl);
  all.find(n => n.tag === 'button' && collectNodes(n).some(c => c.text === '未来 3 天')).click();
  all = collectNodes(modal.contentEl);
  const confirmBtn = all.find(n => n.tag === 'button' && n.text.startsWith('确认摊平'));
  assert.ok(confirmBtn);
  confirmBtn.click();
  assert.equal(chosenDays, 3);
  assert.equal(modal.closed, true);

  // Zero overdue topics still allows opening modal to undo last Mercy.
  const undoOnly = new MemoFlowOverloadModal({}, {
    overdueCount: 0,
    latestMercyBatch: { batchId: 'b1', today: '2026-11-19', windowDays: 7, appliedCount: 2, restorableCount: 2 },
    onChoose: () => { throw new Error('should not apply'); },
    onUndo: () => { undoCalled += 1; },
  });
  undoOnly.open();
  const undoBtn = collectNodes(undoOnly.contentEl).find(n => n.tag === 'button' && n.text === '撤销上次 Mercy');
  assert.ok(undoBtn, 'undo button should be shown when overdueCount is 0');
  undoBtn.click();
  assert.equal(undoCalled, 1);
});

test('latestUndoableMercyBatch hides already-undone batches', async () => {
  const MemoFlowPlugin = loadMemoFlowPluginClass();
  const topicId = uuid(750);
  let currentNotBefore = '2026-11-23';
  const plugin = Object.create(MemoFlowPlugin.prototype);
  plugin.mfUs1BatchStore = {
    latestBatch: async () => ({
      batchId: 'mercy-1',
      today: '2026-11-20',
      windowDays: 7,
      items: [{ topicId, notBefore: '2026-11-23', currentNotBefore: null }],
      results: [{ topicId, status: 'applied' }],
      revisions: [{ topicId, revision: 2 }],
    }),
  };
  plugin._mfUs1RowByTopicId = id => (id === topicId ? { id } : null);
  plugin._mfUs1NotBeforeOf = () => currentNotBefore;

  const beforeUndo = await plugin.latestUndoableMercyBatch();
  assert.equal(beforeUndo.restorableCount, 1);

  currentNotBefore = null;
  const afterUndo = await plugin.latestUndoableMercyBatch();
  assert.equal(afterUndo, null);
});

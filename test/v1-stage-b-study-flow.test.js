'use strict';

// Stage B — V1 core study flow polish + DeepSeek handoff cleanup tests.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const dateCore = require('../date-core.js');
const {
  buildContextBreadcrumb,
  extractEditableCard,
  applyCardEditInPlace,
} = require('../src/cards/card-edit-in-place.js');
const {
  createPlugin,
  makeFile,
  makeSettings,
  withFrozenDate,
  createElement,
} = require('./helpers/obsidian-mock.js');

const REPO = path.resolve(__dirname, '..');

function collectElements(node, out = []) {
  if (!node || typeof node !== 'object' || node.removed) return out;
  out.push(node);
  for (const child of node.children || []) collectElements(child, out);
  return out;
}

function collectText(node) {
  if (!node || typeof node !== 'object' || node.removed) return '';
  return [node.textContent || '', ...(node.children || []).map(collectText)].join(' ');
}

function makeRichElement(tag = 'div', options = {}) {
  const listeners = new Map();
  const classes = new Set(String(options.cls || '').split(/\s+/).filter(Boolean));
  const attrs = new Map();
  const node = {
    tagName: String(tag).toUpperCase(),
    children: [],
    style: {},
    dataset: {},
    get className() { return [...classes].join(' '); },
    set className(val) {
      classes.clear();
      for (const item of String(val || '').split(/\s+/).filter(Boolean)) classes.add(item);
    },
    textContent: options.text ? String(options.text) : '',
    value: options.value != null ? options.value : '',
    type: '',
    hidden: false,
    disabled: false,
    focused: false,
    isConnected: true,
    classList: {
      add(...items) { for (const i of items) classes.add(i); },
      remove(...items) { for (const i of items) classes.delete(i); },
      toggle(item, force) {
        const shouldAdd = force === undefined ? !classes.has(item) : Boolean(force);
        if (shouldAdd) classes.add(item); else classes.delete(item);
      },
      contains(item) { return classes.has(item); },
    },
    empty() { this.children = []; this.textContent = ''; },
    setText(value) { this.textContent = String(value); },
    createEl(childTag, childOptions = {}) {
      const child = makeRichElement(childTag, childOptions);
      if (childOptions.attr) {
        for (const [k, v] of Object.entries(childOptions.attr)) child.setAttribute(k, v);
      }
      this.children.push(child);
      return child;
    },
    createDiv(childOptions = {}) { return this.createEl('div', childOptions); },
    createSpan(childOptions = {}) { return this.createEl('span', childOptions); },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      listeners.set(type, list.filter(item => item !== fn));
    },
    dispatchEvent(event) {
      const evt = { preventDefault() { this.defaultPrevented = true; }, defaultPrevented: false, target: node, ...event };
      for (const fn of listeners.get(evt.type) || []) fn(evt);
      return evt;
    },
    appendChild(child) { this.children.push(child); return child; },
    append(...items) { for (const item of items) if (item) this.appendChild(item); },
    remove() { this.removed = true; },
    focus() { this.focused = true; },
    setAttribute(key, value) { attrs.set(key, String(value)); },
    getAttribute(key) { return attrs.has(key) ? attrs.get(key) : null; },
    addClass(...items) { this.classList.add(...items); },
    removeClass(...items) { this.classList.remove(...items); },
    toggleClass(item, force) { this.classList.toggle(item, force); },
    contains(target) {
      if (target === node) return true;
      return this.children.some(child => typeof child?.contains === 'function' && child.contains(target));
    },
    closest(selector) {
      if (selector === 'a.internal-link' && node.tagName === 'A' && classes.has('internal-link')) return node;
      return null;
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  return node;
}

function loadWithObsidianMock(modulePath, mockOverrides = {}) {
  const origLoad = Module._load;
  delete require.cache[modulePath];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') {
      return {
        ItemView: class {
          constructor(leaf) {
            this.leaf = leaf;
            this.containerEl = makeRichElement('div');
            this.contentEl = makeRichElement('div');
          }
        },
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
        Notice: class { constructor(msg) { (mockOverrides.notices || []).push(String(msg)); } },
        MarkdownRenderer: {
          render: mockOverrides.renderMarkdown || (async (_app, md, target) => { target.textContent = String(md || ''); }),
        },
        PluginSettingTab: class { constructor(app, plugin) { this.app = app; this.plugin = plugin; this.containerEl = makeRichElement('div'); } },
        Setting: mockOverrides.Setting || class {
          constructor() { return new Proxy(this, { get: (t, p) => (p in t ? t[p] : () => t) }); }
        },
        TFile: mockOverrides.TFile || class {},
        ...mockOverrides.extra,
      };
    }
    return origLoad.apply(this, arguments);
  };
  try {
    return require(modulePath);
  } finally {
    Module._load = origLoad;
  }
}

// ---------------------------------------------------------------------------
// 1. DeepSeek handoff cleanup
// ---------------------------------------------------------------------------

test('Stage B 1a: dashboard-view.js defines scrollToSection only once', () => {
  const src = fs.readFileSync(path.join(REPO, 'src', 'views', 'dashboard-view.js'), 'utf8');
  const matches = src.match(/^\s*scrollToSection\s*\(/gm) || [];
  assert.equal(matches.length, 1, `expected 1 scrollToSection definition, found ${matches.length}`);
  assert.match(src, /scrollToSection\(section\)/);
  assert.match(src, /section === 'analytics'/);
});

test('Stage B 1b: _getPdfPageCountForAdmission detaches temp tab and preserves already-open tab', async () => {
  const { plugin, app } = createPlugin();
  const pdfFile = { path: 'Books/Sample.pdf', basename: 'Sample', extension: 'pdf' };

  // Case 1: temp tab opens with { active: false }, returns page count, and is detached.
  let openArgs = null;
  let detachCount = 0;
  const tempLeaf = {
    view: { file: pdfFile, viewer: { pdfViewer: { pdfDocument: { numPages: 42 } } } },
    openFile: async (file, opts) => { openArgs = { file, opts }; },
    detach: () => { detachCount += 1; },
  };
  app.workspace.getLeavesOfType = () => [];
  app.workspace.getLeaf = () => tempLeaf;
  const pages = await plugin._getPdfPageCountForAdmission(pdfFile);
  assert.equal(pages, 42);
  assert.deepEqual(openArgs.opts, { active: false });
  assert.equal(detachCount, 1);

  // Case 2: error during openFile still detaches temp tab.
  detachCount = 0;
  const failingLeaf = {
    view: null,
    openFile: async () => { throw new Error('boom'); },
    detach: () => { detachCount += 1; },
  };
  app.workspace.getLeaf = () => failingLeaf;
  const errPages = await plugin._getPdfPageCountForAdmission(pdfFile);
  assert.equal(errPages, 0);
  assert.equal(detachCount, 1);

  // Case 3: already-open PDF tab is NEVER detached and no new tab is opened.
  let getLeafCalled = 0;
  let existingDetach = 0;
  app.workspace.getLeavesOfType = type => (type === 'pdf'
    ? [{ view: { file: pdfFile, viewer: { pdfViewer: { pdfDocument: { numPages: 17 } } } }, detach: () => { existingDetach += 1; } }]
    : []);
  app.workspace.getLeaf = () => { getLeafCalled += 1; return tempLeaf; };
  const existingPages = await plugin._getPdfPageCountForAdmission(pdfFile);
  assert.equal(existingPages, 17);
  assert.equal(getLeafCalled, 0);
  assert.equal(existingDetach, 0);
});

test('Stage B 1b: quickAdmitFile lazily authorizes healthy Unified vault but stays fail-closed when suspended', async t => {
  const frozen = withFrozenDate(t);
  const today = dateCore.formatDate(frozen, 'YYYY-MM-DD');
  const { createPluginDataCoordinator } = require('../src/integration/plugin-data-coordinator.js');
  const { BATCH_KEY } = require('../src/integration/batch-store.js');

  const setup = () => {
    const { plugin, app } = createPlugin({ settings: makeSettings({ mf_us1_mode: 'unified' }, today), today });
    plugin.pluginData = createPluginDataCoordinator({ plugin, reservedKeys: ['mfUs1Ledger', BATCH_KEY], notice: () => {} });
    plugin.mfUs1Recovery = { healthy: true, recovered: [], blockedTopicIds: [] };
    plugin.mfUs1BatchRecovery = { batches: [], blockedTopicIds: [], summary: { checked: 0, manual: 0, pending: 0 } };
    plugin.__mfUs1BackupVerified = true;
    app.vault.addFolder('Sources');
    const pdfFile = app.vault.addFile('Books/NewBook.pdf', {}, '');
    app.workspace.getLeavesOfType = type => (type === 'pdf'
      ? [{ view: { file: pdfFile, viewer: { pdfViewer: { pdfDocument: { numPages: 128 } } } } }]
      : []);
    return { plugin, app, pdfFile };
  };

  // Healthy Unified vault: lazy auto-start authorizes creation and writes the source note.
  const healthy = setup();
  let autoStartCalls = 0;
  const origAutoStart = healthy.plugin._mfUs1AutoStartRuntime.bind(healthy.plugin);
  healthy.plugin._mfUs1AutoStartRuntime = async () => { autoStartCalls += 1; return origAutoStart(); };
  const created = await healthy.plugin.quickAdmitFile(healthy.pdfFile);
  assert.equal(autoStartCalls, 1);
  assert.ok(created, 'PDF source shell must be created in a healthy Unified vault');
  assert.equal(healthy.app.vault.readFm(created).total_pages, 128);
  assert.equal(healthy.app.vault.readFm(created).type, 'source');

  // Suspended vault: must stay fail-closed with zero writes.
  const suspended = setup();
  suspended.plugin.mfUs1Suspended = true;
  const blocked = await suspended.plugin.quickAdmitFile(suspended.pdfFile);
  assert.equal(blocked, null);
  assert.equal(suspended.app.vault.createCalls.length, 0);
});

// ---------------------------------------------------------------------------
// 2. Zero-friction startup entry
// ---------------------------------------------------------------------------

test('Stage B 2: ribbon dashboard icon with right-click menu, status bar pill, and auto_start_on_open behavior', async t => {
  const frozen = withFrozenDate(t);
  const today = dateCore.formatDate(frozen, 'YYYY-MM-DD');
  const { plugin, app } = createPlugin({ settings: makeSettings({ mf_us1_mode: 'unified' }, today), today });

  const ribbons = [];
  const ribbonEl = makeRichElement('div');
  const statusEl = makeRichElement('div');
  let dashboardCalls = 0;
  let startCalls = 0;
  let cardReviewCalls = 0;
  let queueCalls = 0;
  plugin.addRibbonIcon = (icon, title, cb) => {
    ribbons.push({ icon, title, cb });
    return ribbonEl;
  };
  plugin.addStatusBarItem = () => statusEl;
  plugin.registerMarkdownCodeBlockProcessor = () => {};
  plugin.registerMarkdownPostProcessor = () => {};
  plugin.registerEditorExtension = () => {};
  plugin.openMemoFlow = async () => { dashboardCalls += 1; };
  plugin.startLearning = async () => { startCalls += 1; };
  plugin.openCardReview = async () => { cardReviewCalls += 1; };
  plugin._activateQueueView = async () => { queueCalls += 1; };
  plugin._syncReadingSurface = () => {};
  plugin._scheduleAllCardNoteProjection = () => {};

  await plugin.onload();
  assert.equal(ribbons[0].icon, 'layout-dashboard');
  ribbons[0].cb();
  assert.equal(dashboardCalls, 1);
  assert.equal(startCalls, 0);

  // Right-click on the ribbon icon opens the native 4-item quick menu
  const origOpenMenu = plugin._openRibbonMenu.bind(plugin);
  let openedMenu = null;
  plugin._openRibbonMenu = event => {
    openedMenu = origOpenMenu(event);
    return openedMenu;
  };
  let prevented = false;
  ribbonEl.dispatchEvent({ type: 'contextmenu', preventDefault() { prevented = true; }, clientX: 24, clientY: 88 });
  assert.equal(prevented, true);
  assert.ok(openedMenu);
  assert.deepEqual(openedMenu.items.map(i => i.title), [
    '打开 MemoFlow 面板',
    '开始今日学习',
    '卡片复习',
    '打开学习队列',
  ]);
  assert.equal(openedMenu.separators, 1);
  assert.equal(openedMenu.shownEvent?.clientX, 24);
  assert.equal(openedMenu.shownEvent?.clientY, 88);
  openedMenu.items[0].handler();
  openedMenu.items[1].handler();
  openedMenu.items[2].handler();
  openedMenu.items[3].handler();
  assert.equal(dashboardCalls, 2);
  assert.equal(startCalls, 1);
  assert.equal(cardReviewCalls, 1);
  assert.equal(queueCalls, 1);

  // Add 1 due unified topic -> pill shows "▶ 今日待学 1"
  const topicFile = makeFile(app, 'Sources/DueTopic.md', {
    type: 'source',
    status: 'active',
    priority: 50,
    mf_id: '11111111-1111-4111-8111-111111111111',
    mf_revision: 0,
    mf_scheduler_version: 1,
    mf_ideal_due: today,
    mf_not_before: null,
    mf_interval_days: 3,
    a_factor: 1.5,
    review_count: 0,
  }, '# Due');
  plugin.getIRRows = () => [{ tfile: topicFile, file: topicFile, fm: app.vault.readFm(topicFile) }];

  const res1 = await plugin.refreshStatusBar();
  assert.equal(res1.count, 1);
  assert.equal(statusEl.textContent, '▶ 今日待学 1');
  assert.equal(statusEl.classList.contains('is-empty'), false);

  // Click pill -> triggers startLearning()
  statusEl.dispatchEvent({ type: 'click' });
  assert.equal(startCalls, 2);

  // auto_start_on_open defaults to false -> does not auto start
  plugin._autoStartOnOpenRan = false;
  assert.deepEqual(await plugin._maybeAutoStartOnOpen(), { started: false, reason: 'disabled' });
  assert.equal(startCalls, 2);

  // Enable auto_start_on_open with due > 0 -> triggers startLearning()
  plugin.settings.misc.auto_start_on_open = true;
  plugin._autoStartOnOpenRan = false;
  assert.deepEqual(await plugin._maybeAutoStartOnOpen(), { started: true, count: 1 });
  assert.equal(startCalls, 3);

  // Clear due items -> pill shows "今日已清空", auto_start_on_open stays silent
  plugin.getIRRows = () => [];
  const res2 = await plugin.refreshStatusBar();
  assert.equal(res2.count, 0);
  assert.equal(statusEl.textContent, '今日已清空');
  assert.equal(statusEl.classList.contains('is-empty'), true);

  plugin._autoStartOnOpenRan = false;
  assert.deepEqual(await plugin._maybeAutoStartOnOpen(), { started: false, reason: 'empty' });
  assert.equal(startCalls, 3);

  await plugin.onunload();
});

test('Stage B 2c: settings tab exposes auto_start_on_open toggle', () => {
  const names = [];
  class MockSetting {
    setName(n) { names.push(n); return this; }
    setDesc() { return this; }
    setHeading() { return this; }
    addToggle(fn) { fn({ setValue: () => ({ onChange: () => {} }) }); return this; }
    addText(fn) { fn({ inputEl: makeRichElement('input'), setPlaceholder() { return this; }, setValue() { return this; }, onChange() { return this; } }); return this; }
    addDropdown(fn) { fn({ addOption() { return this; }, setValue() { return this; }, onChange() { return this; } }); return this; }
    addButton(fn) { fn({ setButtonText() { return this; }, setCta() { return this; }, setDisabled() { return this; }, onClick() { return this; } }); return this; }
    addExtraButton(fn) { fn({ setIcon() { return this; }, setTooltip() { return this; }, onClick() { return this; } }); return this; }
    addColorPicker(fn) { fn({ setValue() { return this; }, onChange() { return this; } }); return this; }
  }
  const { MemoFlowSettingTab } = loadWithObsidianMock(
    path.join(REPO, 'src', 'views', 'settings-tab.js'),
    { Setting: MockSetting },
  );
  const { plugin, app } = createPlugin();
  const tab = new MemoFlowSettingTab(app, plugin);
  tab.display();
  assert.ok(names.includes('打开 Obsidian 时自动进入今日第 1 项'));
});

// ---------------------------------------------------------------------------
// 3. Card Edit-in-Place + Breadcrumb + Wikilinks + Keyboard flow
// ---------------------------------------------------------------------------

test('Stage B 3: buildContextBreadcrumb resolves 3-level chain and prevents cycles', () => {
  const nodes = {
    'Sources/Book.md': { file: { path: 'Sources/Book.md', basename: 'Book' }, fm: { type: 'source', mf_id: 'id-book' } },
    'Extracts/E1.md': { file: { path: 'Extracts/E1.md', basename: 'E1' }, fm: { type: 'extract', mf_id: 'id-e1', mf_parent_id: 'id-book', mf_root_id: 'id-book' } },
    'Extracts/E2.md': { file: { path: 'Extracts/E2.md', basename: 'E2' }, fm: { type: 'extract', mf_id: 'id-e2', mf_parent_id: 'id-e1', mf_root_id: 'id-book' } },
    'Cards/C1.md': { file: { path: 'Cards/C1.md', basename: 'C1' }, fm: { type: 'card', mf_id: 'id-c1', mf_parent_id: 'id-e2', mf_root_id: 'id-book' } },
  };
  const resolveById = id => Object.values(nodes).find(n => n.fm.mf_id === id) || null;
  const chain = buildContextBreadcrumb({ file: nodes['Cards/C1.md'].file, fm: nodes['Cards/C1.md'].fm, resolveById });
  assert.deepEqual(chain.map(c => c.title), ['Book', 'E1', 'E2']);

  // Cycle protection
  const cyclic = {
    a: { file: { path: 'A.md', basename: 'A' }, fm: { type: 'extract', mf_id: 'a', mf_parent_id: 'b' } },
    b: { file: { path: 'B.md', basename: 'B' }, fm: { type: 'extract', mf_id: 'b', mf_parent_id: 'a' } },
  };
  const cyclicChain = buildContextBreadcrumb({
    file: cyclic.a.file,
    fm: cyclic.a.fm,
    resolveById: id => cyclic[id] || null,
  });
  assert.deepEqual(cyclicChain.map(c => c.title), ['B']);
});

test('Stage B 3: applyCardEditInPlace handles single-line, reversed, multiline, cloze, legacy IR, comments, and fail-closed', () => {
  // Single-line multi-card note: edit only card 1, preserve card 2 & comments & frontmatter.
  const multiNote = [
    '---',
    'type: card',
    'mf_id: 11111111-1111-4111-8111-111111111111',
    '---',
    'Q1 :: A1 <!--mf-cid:aaaa1111--> <!--SR:!2026-12-30,4,250-->',
    'Q2 :: A2 <!--mf-cid:bbbb2222-->',
  ].join('\n');
  const slEdit = applyCardEditInPlace(
    multiNote,
    { subCardId: 'aaaa1111', key: 'basic-0' },
    { front: 'Q1 edited', back: 'A1 edited' },
  );
  assert.equal(slEdit.ok, true);
  assert.match(slEdit.content, /Q1 edited :: A1 edited <!--mf-cid:aaaa1111--> <!--SR:!2026-12-30,4,250-->/);
  assert.match(slEdit.content, /Q2 :: A2 <!--mf-cid:bbbb2222-->/);

  // Reversed card edited from bwd side swaps back into original source order.
  const revNote = '---\ntype: card\n---\nTerm ::: Definition <!--mf-cid:fwd=ffff1111,bwd=bbbb1111-->';
  const bwdEdit = applyCardEditInPlace(
    revNote,
    { subCardId: 'bbbb1111', key: 'rev-bwd' },
    { front: 'Def updated', back: 'Term updated' },
  );
  assert.equal(bwdEdit.ok, true);
  assert.match(bwdEdit.content, /Term updated ::: Def updated <!--mf-cid:fwd=ffff1111,bwd=bbbb1111-->/);

  // Multiline Q&A
  const mlNote = '---\ntype: card\n---\nOld Front\n?\nOld Back\n<!--mf-cid:cccc3333-->';
  const mlEdit = applyCardEditInPlace(
    mlNote,
    { subCardId: 'cccc3333', key: 'basic-0' },
    { front: 'New Front', back: 'Line 1\nLine 2' },
  );
  assert.equal(mlEdit.ok, true);
  assert.match(mlEdit.content, /New Front\n\?\nLine 1\nLine 2\n<!--mf-cid:cccc3333-->/);

  // Cloze edit & fail-closed validation when marker removed
  const clozeNote = '---\ntype: card\n---\nThe ==1;;quick;;speed== fox <!--mf-cid:dddd4444-->';
  const extractedCloze = extractEditableCard(clozeNote, { subCardId: 'dddd4444', key: 'cloze-1' });
  assert.equal(extractedCloze.editable, true);
  assert.equal(extractedCloze.mode, 'cloze');
  assert.match(extractedCloze.clozeText, /==1;;quick;;speed==/);

  const badCloze = applyCardEditInPlace(
    clozeNote,
    { subCardId: 'dddd4444', key: 'cloze-1' },
    { clozeText: 'No cloze marker left' },
  );
  assert.equal(badCloze.ok, false);
  assert.equal(badCloze.code, 'E_CLOZE_INVALID');

  const okCloze = applyCardEditInPlace(
    clozeNote,
    { subCardId: 'dddd4444', key: 'cloze-1' },
    { clozeText: 'The {{c1::swift}} fox' },
  );
  assert.equal(okCloze.ok, true);
  assert.match(okCloze.content, /The \{\{c1::swift\}\} fox\n<!--mf-cid:dddd4444-->/);

  // Legacy IR [!answer] callout
  const legacyNote = '---\ntype: card\n---\nLegacy Q\n\n> [!answer]- Answer\n> Legacy A';
  const legacyEdit = applyCardEditInPlace(
    legacyNote,
    { key: 'basic-0' },
    { front: 'Legacy Q2', back: 'Legacy A2' },
  );
  assert.equal(legacyEdit.ok, true);
  assert.match(legacyEdit.content, /Legacy Q2\n\n> \[!answer\]- Answer\n> Legacy A2/);
});

test('Stage B 3: ReviewView breadcrumb, wikilink click/hover, edit-in-place, and keyboard flow', async t => {
  const frozen = withFrozenDate(t);
  const today = dateCore.formatDate(frozen, 'YYYY-MM-DD');
  const { plugin, app } = createPlugin({ settings: makeSettings({}, today), today });

  const sourceFile = makeFile(app, 'Sources/Book.md', { type: 'source', mf_id: 'aaaa0000-0000-4000-8000-000000000001' }, '# Book');
  const extractFile = makeFile(app, 'Extracts/Note.md', {
    type: 'extract',
    mf_id: 'aaaa0000-0000-4000-8000-000000000002',
    mf_parent_id: 'aaaa0000-0000-4000-8000-000000000001',
    mf_root_id: 'aaaa0000-0000-4000-8000-000000000001',
  }, '# Note');
  const cardFile = makeFile(app, 'Cards/Card1.md', {
    type: 'card',
    status: 'active',
    mf_id: 'aaaa0000-0000-4000-8000-000000000003',
    mf_parent_id: 'aaaa0000-0000-4000-8000-000000000002',
    mf_root_id: 'aaaa0000-0000-4000-8000-000000000001',
    source: '[[Book]]',
  }, 'What links to [[Book]]?\n?\nAn answer about [[Note]].');
  plugin.getIRRows = () => [
    { tfile: sourceFile, file: sourceFile, fm: app.vault.readFm(sourceFile) },
    { tfile: extractFile, file: extractFile, fm: app.vault.readFm(extractFile) },
    { tfile: cardFile, file: cardFile, fm: app.vault.readFm(cardFile) },
  ];

  const openedLinks = [];
  const hoveredLinks = [];
  app.workspace.openLinkText = (href, srcPath, newLeaf) => openedLinks.push({ href, srcPath, newLeaf });
  app.workspace.trigger = (name, payload) => { if (name === 'hover-link') hoveredLinks.push(payload); };

  const prevDoc = global.document;
  global.document = {
    createElement: tag => makeRichElement(tag),
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
  };
  try {
    const { MemoFlowReviewView } = loadWithObsidianMock(
      path.join(REPO, 'src', 'views', 'review-view.js'),
      {
        TFile: cardFile.constructor,
        renderMarkdown: async (_app, md, target) => {
          target.textContent = String(md || '');
          const link = target.createEl('a', { cls: 'internal-link', text: 'Book' });
          link.setAttribute('data-href', 'Book');
        },
      },
    );

    const view = new MemoFlowReviewView({}, plugin);
    view.app = app;
    await view.configure({ mode: 'cards', paths: [cardFile.path] });

    // Breadcrumb rendered with Book › Note
    const nav = collectElements(view.contentEl).find(el => el.classList?.contains?.('mf-rv-breadcrumb'));
    assert.ok(nav, 'breadcrumb nav must be rendered');
    assert.match(collectText(nav), /Book.*›.*Note/);

    // Wikilink click & hover inside front face
    const frontFace = collectElements(view.contentEl).find(el => el.classList?.contains?.('mf-rv-card-face'));
    const linkEl = collectElements(frontFace).find(el => el.tagName === 'A' && el.classList?.contains?.('internal-link'));
    assert.ok(linkEl, 'wikilink anchor must exist');
    frontFace.dispatchEvent({ type: 'click', target: linkEl });
    frontFace.dispatchEvent({ type: 'mouseover', target: linkEl });
    assert.equal(openedLinks.length, 1);
    assert.equal(openedLinks[0].href, 'Book');
    assert.equal(openedLinks[0].srcPath, cardFile.path);
    assert.equal(hoveredLinks.length, 1);
    assert.equal(hoveredLinks[0].linktext, 'Book');

    // Keyboard 'E' enters edit-in-place mode
    view._handleKeydown({ key: 'e', preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(view.editing, true);

    // Space while editing must NOT reveal answer
    view._handleKeydown({ key: ' ', code: 'Space', preventDefault() {} });
    assert.equal(view.answerShown, false);

    // Esc cancels editing
    view._handleKeydown({ key: 'Escape', preventDefault() {} });
    assert.equal(view.editing, false);

    // Space reveals answer
    view._handleKeydown({ key: ' ', code: 'Space', preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(view.answerShown, true);

    // Edit while answer is shown, save with Ctrl+Enter -> persists to file & stays on card with answer shown
    view._handleKeydown({ key: 'E', preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
    const frontTa = collectElements(view.contentEl).find(el => el.classList?.contains?.('mf-rv-edit-front'));
    const backTa = collectElements(view.contentEl).find(el => el.classList?.contains?.('mf-rv-edit-back'));
    frontTa.value = 'Edited Question?';
    backTa.value = 'Edited Answer.';
    view._handleKeydown({ key: 'Enter', ctrlKey: true, preventDefault() {} });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(view.editing, false);
    assert.equal(view.answerShown, true);
    assert.match(app.vault.readContent(cardFile), /Edited Question\?\n\?\nEdited Answer\./);

    // Key '3' (Good) grades card and enables 'Z' undo
    view._handleKeydown({ key: '3', preventDefault() {} });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.ok(view._lastCardReview?.eventId, 'review event recorded for undo');

    let undoCalls = 0;
    const origUndo = view.undoLastCardReview.bind(view);
    view.undoLastCardReview = async () => { undoCalls += 1; return origUndo(); };
    view._handleKeydown({ key: 'z', preventDefault() {} });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(undoCalls, 1);
  } finally {
    global.document = prevDoc;
  }
});

// ---------------------------------------------------------------------------
// 4. MF-QA-10: Auto-policy preview modal
// ---------------------------------------------------------------------------

test('Stage B 4 (MF-QA-10): command opens AutoPolicyPreviewModal, preview is read-only, cancel has zero writes, confirm writes only mf_not_before', async t => {
  const frozen = withFrozenDate(t);
  const today = dateCore.formatDate(frozen, 'YYYY-MM-DD');
  const { plugin, app } = createPlugin({ settings: makeSettings({ mf_us1_mode: 'unified', queueConfig: { dailyBudgetMinutes: 10 } }, today), today });

  const commands = [];
  plugin.addCommand = cmd => commands.push(cmd);
  let overloadDialogCalled = 0;
  plugin.openOverloadDialog = () => { overloadDialogCalled += 1; };

  const hiFile = makeFile(app, 'Sources/HighP.md', {
    type: 'source',
    status: 'active',
    priority: 10,
    mf_id: 'bbbb0000-0000-4000-8000-000000000001',
    mf_revision: 1,
    mf_scheduler_version: 1,
    mf_ideal_due: '2026-11-20',
    mf_not_before: null,
    mf_interval_days: 5,
    a_factor: 1.5,
    review_count: 2,
    estimated_minutes: 10,
  }, '# High Priority');
  const lowFile = makeFile(app, 'Extracts/LowP.md', {
    type: 'extract',
    status: 'active',
    priority: 80,
    mf_id: 'bbbb0000-0000-4000-8000-000000000002',
    mf_revision: 3,
    mf_scheduler_version: 1,
    mf_ideal_due: '2026-11-20',
    mf_not_before: null,
    mf_interval_days: 12,
    a_factor: 1.8,
    review_count: 4,
    estimated_minutes: 15,
  }, '# Low Priority');
  plugin.getIRRows = () => [
    { tfile: hiFile, file: hiFile, fm: app.vault.readFm(hiFile) },
    { tfile: lowFile, file: lowFile, fm: app.vault.readFm(lowFile) },
  ];

  // Reload wiring with mock Obsidian Modal so we can inspect rendered rows and trigger clicks.
  const prevDoc = global.document;
  global.document = { createElement: tag => makeRichElement(tag) };
  try {
    const wiringPath = path.join(REPO, 'src', 'integration', 'supermemo-wiring.js');
    const modalPath = path.join(REPO, 'src', 'views', 'auto-policy-modal.js');
    delete require.cache[modalPath];
    const { attachSuperMemoWiring } = loadWithObsidianMock(wiringPath);
    attachSuperMemoWiring(plugin);
    plugin.identityIndex = {
      getPath: id => {
        const row = plugin.getIRRows().find(r => r.fm?.mf_id === id);
        return row?.tfile?.path || null;
      },
      getId: p => {
        const row = plugin.getIRRows().find(r => r.tfile?.path === p);
        return row?.fm?.mf_id || null;
      },
      register: () => ({ ok: true }),
    };

    const previewCmd = commands.find(c => c.id === 'memoflow-auto-policy-preview');
    assert.ok(previewCmd, 'memoflow-auto-policy-preview command must be registered');

    // Mock modal open capture
    const modal = plugin.openAutoPolicyPreviewModal({ windowDays: 7, dailyBudgetMinutes: 10 });
    assert.equal(overloadDialogCalled, 0, 'must NOT call old Mercy openOverloadDialog');
    assert.equal(app.fileManager.writes.length, 0, 'opening preview must perform zero writes');

    const text = collectText(modal.contentEl);
    assert.match(text, /未来 7 天/);
    assert.match(text, /P10/);
    assert.match(text, /P80/);
    assert.match(text, /2026-11-20 →/);
    assert.match(text, /高优先级保护/);
    assert.match(text, /超出今日预算/);

    // Switch window to 14 days — still zero writes
    const win14Btn = collectElements(modal.contentEl).find(el => el.classList?.contains?.('mf-auto-policy-window-btn') && el.textContent === '未来 14 天');
    assert.ok(win14Btn);
    win14Btn.dispatchEvent({ type: 'click' });
    assert.equal(modal.windowDays, 14);
    assert.equal(app.fileManager.writes.length, 0, 'switching window must perform zero writes');

    // Cancel — zero writes
    const cancelBtn = collectElements(modal.contentEl).find(el => el.classList?.contains?.('mf-auto-policy-cancel'));
    assert.ok(cancelBtn);
    cancelBtn.dispatchEvent({ type: 'click' });
    assert.equal(modal.closed, true);
    assert.equal(app.fileManager.writes.length, 0, 'canceling modal must perform zero writes');

    // Reopen and confirm — writes ONLY mf_not_before on LowP
    const modal2 = plugin.openAutoPolicyPreviewModal({ windowDays: 7, dailyBudgetMinutes: 10 });
    const confirmBtn = collectElements(modal2.contentEl).find(el => el.classList?.contains?.('mf-auto-policy-confirm'));
    assert.ok(confirmBtn);
    confirmBtn.dispatchEvent({ type: 'click' });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(modal2.closed, true);
    assert.equal(app.fileManager.writes.length, 1);
    const lowFm = app.vault.readFm(lowFile);
    assert.ok(lowFm.mf_not_before && lowFm.mf_not_before > today);
    assert.equal(lowFm.mf_ideal_due, '2026-11-20');
    assert.equal(lowFm.mf_interval_days, 12);
    assert.equal(lowFm.mf_revision, 3);
    assert.equal(lowFm.a_factor, 1.8);
    assert.equal(lowFm.review_count, 4);
  } finally {
    global.document = prevDoc;
  }
});

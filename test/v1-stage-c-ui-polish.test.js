'use strict';

// V1 Stage C — RemNote-style UI unification, CSS slimming, and compact queue sidebar.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');

function makeClassList(initial = '') {
  const set = new Set(String(initial || '').split(/\s+/).filter(Boolean));
  return {
    add(...items) {
      for (const item of items) {
        for (const token of String(item || '').split(/\s+/).filter(Boolean)) set.add(token);
      }
    },
    remove(...items) {
      for (const item of items) set.delete(item);
    },
    contains(item) { return set.has(item); },
    toggle(item, force) {
      const next = force === undefined ? !set.has(item) : Boolean(force);
      if (next) set.add(item);
      else set.delete(item);
      return next;
    },
    toArray() { return [...set]; },
    toString() { return [...set].join(' '); },
  };
}

function makeFakeElement(tag = 'div', opts = {}) {
  const listeners = new Map();
  const attrs = new Map();
  const classList = makeClassList(opts.cls || '');
  const children = [];
  const dataset = {};

  const node = {
    tagName: String(tag).toUpperCase(),
    children,
    childNodes: children,
    parentNode: null,
    isConnected: true,
    offsetParent: {},
    dataset,
    style: {},
    value: opts.value || '',
    type: opts.type || '',
    placeholder: opts.placeholder || '',
    title: opts.title || '',
    disabled: false,
    textContent: opts.text != null ? String(opts.text) : '',
    classList,
    get className() { return classList.toString(); },
    set className(val) {
      for (const existing of classList.toArray()) classList.remove(existing);
      classList.add(val);
    },
    addClass(...items) { classList.add(...items); return this; },
    removeClass(...items) { classList.remove(...items); return this; },
    toggleClass(item, force) { classList.toggle(item, force); return this; },
    setText(val) { this.textContent = String(val); return this; },
    setAttribute(k, v) {
      attrs.set(k, String(v));
      if (k === 'class') this.className = String(v);
    },
    getAttribute(k) { return attrs.get(k) ?? null; },
    getClientRects() { return [{ width: 100, height: 34 }]; },
    empty() { children.length = 0; this.textContent = ''; },
    appendChild(child) {
      if (child && typeof child === 'object') child.parentNode = this;
      children.push(child);
      return child;
    },
    append(...items) { for (const item of items) this.appendChild(item); },
    createDiv(o = {}) { return this.appendChild(makeFakeElement('div', o)); },
    createSpan(o = {}) { return this.appendChild(makeFakeElement('span', o)); },
    createEl(t, o = {}) { return this.appendChild(makeFakeElement(t, o)); },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatchEvent(ev = {}) {
      const event = { target: this, preventDefault() {}, stopPropagation() {}, ...ev };
      for (const fn of listeners.get(event.type) || []) fn(event);
    },
    click() {
      this.dispatchEvent({ type: 'click' });
    },
  };
  if (opts.attr) {
    for (const [k, v] of Object.entries(opts.attr)) node.setAttribute(k, v);
  }
  return node;
}

function collectNodes(root, out = []) {
  if (!root || typeof root !== 'object') return out;
  out.push(root);
  for (const child of root.children || []) collectNodes(child, out);
  return out;
}

function loadWithObsidianMock(targetPath, stubOverrides = {}) {
  const stub = {
    Plugin: class {},
    ItemView: class {
      constructor(leaf) { this.leaf = leaf; this.contentEl = makeFakeElement('div'); this.containerEl = makeFakeElement('div'); }
      registerEvent() {}
    },
    Modal: class {},
    FuzzySuggestModal: class {},
    PluginSettingTab: class {},
    Setting: class {},
    TFile: class {},
    FileSystemAdapter: class {},
    Menu: class {},
    MarkdownView: class {},
    Notice: class {},
    parseYaml: () => ({}),
    Platform: { isMobile: false, isDesktop: true, isMobileApp: false },
    ...stubOverrides,
  };
  const origLoad = Module._load;
  delete require.cache[targetPath];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') return stub;
    return origLoad.apply(this, arguments);
  };
  try {
    return require(targetPath);
  } finally {
    Module._load = origLoad;
  }
}

test('Stage C visual iron rules: zero gradients, zero rings, slim dashboard.css, zero decorative emojis', () => {
  const dashboardCss = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'dashboard.css'), 'utf8');
  const rootStylesCss = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
  const componentsJs = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'components.js'), 'utf8');
  const reviewViewJs = fs.readFileSync(path.join(ROOT, 'src', 'views', 'review-view.js'), 'utf8');
  const queueViewJs = fs.readFileSync(path.join(ROOT, 'src', 'views', 'queue-view.js'), 'utf8');
  const settingsTabJs = fs.readFileSync(path.join(ROOT, 'src', 'views', 'settings-tab.js'), 'utf8');
  const baseZh = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'i18n', 'base-zh.json'), 'utf8'));

  const dashboardLines = dashboardCss.split('\n').length;
  assert.ok(dashboardLines <= 650, `dashboard.css should be slimmed dramatically (got ${dashboardLines} lines)`);
  assert.doesNotMatch(dashboardCss, /\.mf-ring\b/);
  assert.doesNotMatch(componentsJs, /function ring\(/);
  assert.doesNotMatch(rootStylesCss, /(?:linear|radial|conic)-gradient\s*\(/i);

  const forbiddenEmoji = /[✨⚠️✅📖✂️🃏🔥🎉🚀💡🌟]/u;
  assert.doesNotMatch(reviewViewJs, forbiddenEmoji);
  assert.doesNotMatch(queueViewJs, forbiddenEmoji);
  assert.doesNotMatch(settingsTabJs, forbiddenEmoji);
  assert.doesNotMatch(reviewViewJs, /✎/);
  for (const [k, v] of Object.entries(baseZh)) {
    assert.doesNotMatch(String(v), /[✨⚠️✅]/u, `base-zh.json value for ${k} should not include decorative emoji`);
  }

  const distCssPath = path.join(ROOT, 'dist', 'memoflow', 'styles.css');
  if (fs.existsSync(distCssPath)) {
    const distCss = fs.readFileSync(distCssPath, 'utf8');
    assert.doesNotMatch(distCss, /(?:linear|radial|conic)-gradient\s*\(/i);
    assert.doesNotMatch(distCss, /\.mf-ring\b/);
    assert.ok(distCss.length < 60000, `compiled styles.css should shrink well below 60 KB (got ${distCss.length})`);
  }
});

test('Stage C queue-view: groupQueueItems supports type and source grouping with accurate due counts', () => {
  const { groupQueueItems } = loadWithObsidianMock(path.join(ROOT, 'src', 'views', 'queue-view.js'));
  const items = [
    { file: { basename: 'Book A' }, fm: { type: 'source', status: 'active', priority: 30 }, isDue: true },
    { file: { basename: 'Extract A1' }, fm: { type: 'extract', status: 'active', priority: 10, source: '[[Book A]]' }, isDue: true },
    { file: { basename: 'Card A1' }, fm: { type: 'card', status: 'active', priority: 50, source: '[[Book A]]' }, isDue: true },
    { file: { basename: 'Inbox Note' }, fm: { type: 'source', status: 'pending', priority: 60 }, isDue: false },
    { file: { basename: 'Extract B1' }, fm: { type: 'extract', status: 'active', priority: 40, source: '[[Book B]]' }, isDue: true },
  ];

  const byType = groupQueueItems(items, { groupBy: 'type' });
  assert.deepEqual(
    byType.map(g => [g.key, g.title, g.items.length, g.dueCount]),
    [
      ['source', '阅读来源', 1, 1],
      ['extract', '摘录', 2, 2],
      ['card', '卡片', 1, 1],
      ['new', '新素材', 1, 0],
    ],
  );

  const bySource = groupQueueItems(items, { groupBy: 'source' });
  assert.equal(bySource[0].title, 'Book A');
  assert.equal(bySource[0].dueCount, 3);
  assert.equal(bySource[1].title, 'Book B');
  assert.equal(bySource[1].dueCount, 1);
  assert.equal(bySource[2].title, 'Inbox Note');
  assert.equal(bySource[2].dueCount, 0);
  assert.deepEqual(groupQueueItems([], { groupBy: 'type' }), []);
});

test('Stage C queue-view: MemoFlowQueueView renders monochrome SVG icons, count badges, editable priority, and group toggle', async () => {
  const prevDoc = global.document;
  const prevWindow = global.window;
  global.window = { setTimeout, clearTimeout };
  global.document = {
    createElementNS: (_ns, tag) => makeFakeElement(tag),
  };

  try {
    const { MemoFlowQueueView, QUEUE_VIEW_TYPE } = loadWithObsidianMock(path.join(ROOT, 'src', 'views', 'queue-view.js'));
    assert.equal(QUEUE_VIEW_TYPE, 'ir-queue-view');

    const prioCalls = [];
    const openCalls = [];
    const sourceFile = { path: 'Sources/BookA.md', basename: 'BookA' };
    const extractFile = { path: 'Extracts/E1.md', basename: 'E1' };
    const plugin = {
      settings: { queue: { default_tag_filter: '' }, misc: { date_format: 'YYYY-MM-DD' } },
      irCollectionRevision: 1,
      getIRRows: () => [
        { tfile: sourceFile, fm: { type: 'source', status: 'active', priority: 20, mf_ideal_due: '2020-01-01' } },
        { tfile: extractFile, fm: { type: 'extract', status: 'active', priority: 45, source: '[[BookA]]', mf_ideal_due: '2020-01-02' } },
      ],
      openPriorityDialog: file => prioCalls.push(file.path),
      openLearningItem: row => openCalls.push(row.file.path),
    };

    const view = new MemoFlowQueueView({}, plugin);
    const bodyRoot = makeFakeElement('div');
    view.containerEl = makeFakeElement('div');
    view.containerEl.appendChild(makeFakeElement('div'));
    view.containerEl.appendChild(bodyRoot);
    try {
      await view.onOpen();

      const all = collectNodes(bodyRoot);
      const rows = all.filter(el => el.classList?.contains?.('mf-q-row'));
      assert.equal(rows.length, 2);

      const icons = all.filter(el => el.classList?.contains?.('mf-q-row-icon'));
      assert.equal(icons.length, 2, 'each queue row should render a monochrome SVG icon');

      const badges = all.filter(el => el.classList?.contains?.('mf-q-badge'));
      assert.equal(badges.length, 2);

      const prioBtns = all.filter(el => el.classList?.contains?.('mf-prio'));
      assert.equal(prioBtns.length, 2);
      assert.ok(prioBtns.every(btn => btn.classList.contains('is-editable')));
      prioBtns[0].click();
      assert.equal(prioCalls.length, 1);

      rows[0].click();
      assert.equal(openCalls.length, 1);

      const bySourceBtn = all.find(el => el.textContent === '按来源');
      assert.ok(bySourceBtn);
      bySourceBtn.click();
      await new Promise(resolve => setImmediate(resolve));
      const sourceBadges = collectNodes(bodyRoot).filter(el => el.classList?.contains?.('mf-q-badge'));
      assert.equal(sourceBadges.length, 1, 'BookA source and its extract should collapse under one source group');
      assert.equal(sourceBadges[0].textContent, '2');
    } finally {
      await view.onClose();
    }
  } finally {
    global.document = prevDoc;
    global.window = prevWindow;
  }
});

test('Stage C reading bar and PDF bar render slim controls, mod-cta primary button, and micro invalid-priority badge', () => {
  const prevDoc = global.document;
  global.document = {
    createElement: tag => makeFakeElement(tag),
  };

  try {
    const MemoFlowPlugin = loadWithObsidianMock(path.join(ROOT, 'src', 'main.js'));
    const plugin = Object.create(MemoFlowPlugin.prototype);
    plugin._priorityDiagnostics = new Map();
    plugin._priorityDiagnosticLog = new Map();
    plugin.settings = {};

    const file = { path: 'Extracts/BadP.md', basename: 'BadP' };
    const fm = { type: 'extract', status: 'active', priority: 'abc' };
    const bar = plugin._buildReadingBar(file, fm, { index: 1, total: 5, standalone: false });
    const barNodes = collectNodes(bar);

    assert.ok(!barNodes.some(el => el.classList?.contains?.('mf-rb-dot')), 'decorative dot removed');
    assert.ok(!barNodes.some(el => el.classList?.contains?.('mf-rb-hint')), 'verbose hint removed');

    const warning = barNodes.find(el => el.classList?.contains?.('mf-rb-warning'));
    assert.ok(warning, 'invalid priority micro-badge rendered');
    assert.equal(warning.textContent, 'P 无效');
    assert.match(warning.title, /priority 无效：abc/);

    const primaryBtn = barNodes.find(el => el.classList?.contains?.('mf-rb-btn') && el.classList.contains('is-primary'));
    assert.ok(primaryBtn?.classList.contains('mod-cta'), 'primary reading bar button must carry mod-cta');

    const pdfBar = plugin._buildPdfActionBar({}, { path: 'Sources/Book.md', basename: 'Book' }, { type: 'source', priority: 'bad' }, 3);
    const pdfNodes = collectNodes(pdfBar);
    const pdfPrimary = pdfNodes.find(el => el.classList?.contains?.('mf-pdf-btn') && el.classList.contains('is-primary'));
    assert.ok(pdfPrimary?.classList.contains('mod-cta'), 'primary PDF bar button must carry mod-cta');
    const pdfWarning = pdfNodes.find(el => el.classList?.contains?.('mf-rb-warning'));
    assert.equal(pdfWarning?.textContent, 'P 无效');
    const pdfCount = pdfNodes.find(el => el.classList?.contains?.('mf-pdf-hl-count'));
    assert.equal(pdfCount?.textContent, '高亮 3');
  } finally {
    global.document = prevDoc;
  }
});

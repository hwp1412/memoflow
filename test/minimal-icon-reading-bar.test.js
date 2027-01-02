'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const SRC_MAIN = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
const READING_CSS = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'reading-bar.css'), 'utf8');

function makeClassList(initial = '') {
  const set = new Set(String(initial || '').split(/\s+/).filter(Boolean));
  return {
    add(...items) { for (const item of items) for (const token of String(item || '').split(/\s+/).filter(Boolean)) set.add(token); },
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
    children, dataset, style: {},
    textContent: '',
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
    appendChild(child) { children.push(child); return child; },
    append(...items) { for (const item of items) children.push(item); },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    dispatchEvent(event = {}) { for (const fn of listeners.get(event.type) || []) fn({ preventDefault() {}, stopPropagation() {}, ...event }); },
    click() { this.dispatchEvent({ type: 'click' }); },
  };
  return node;
}

function collectNodes(root, out = []) {
  if (!root || typeof root !== 'object') return out;
  out.push(root);
  for (const child of root.children || []) collectNodes(child, out);
  return out;
}

function loadPluginWithObsidian(stubOverrides = {}) {
  const target = path.join(ROOT, 'src', 'main.js');
  const stub = {
    Plugin: class {}, ItemView: class {}, Modal: class {}, FuzzySuggestModal: class {},
    PluginSettingTab: class {}, Setting: class {}, TFile: class {}, FileSystemAdapter: class {},
    Menu: class {}, MarkdownView: class {}, Notice: class {}, parseYaml: () => ({}),
    Platform: { isMobile: false, isDesktop: true, isMobileApp: false },
    ...stubOverrides,
  };
  const origLoad = Module._load;
  delete require.cache[target];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') return stub;
    return origLoad.apply(this, arguments);
  };
  try { return require(target); } finally { Module._load = origLoad; }
}

function makePlugin(IconPlugin) {
  const plugin = Object.create(IconPlugin.prototype);
  plugin._priorityDiagnostics = new Map();
  plugin._priorityDiagnosticLog = new Map();
  plugin.settings = {};
  return plugin;
}

function actionData(buttons) {
  return buttons.map(btn => ({ action: btn.dataset.mfAction, icon: btn.dataset.icon, label: btn.getAttribute('aria-label') }));
}

test('minimal reading bar: icon order, aria labels, tooltip attrs, no mod-cta, and no type text', () => {
  const prevDoc = globalThis.document;
  const iconCalls = [];
  try {
    const IconPlugin = loadPluginWithObsidian({ setIcon: (button, icon) => { iconCalls.push(icon); button.textContent = ''; } });
    globalThis.document = { createElement: tag => makeFakeElement(tag) };
    const plugin = makePlugin(IconPlugin);
    const file = { path: 'Sources/Book.md', basename: 'Book' };
    const fm = { type: 'source', priority: 20, read_point: 14, total_pages: 320, pdf_path: 'Books/Book.pdf' };
    const bar = plugin._buildReadingBar(file, fm, { index: 3, total: 18, standalone: false });
    const nodes = collectNodes(bar);
    const buttons = nodes.filter(n => n.classList?.contains?.('mf-rb-btn'));

    assert.deepEqual(buttons.map(b => b.dataset.mfAction), ['clipboard-extract', 'quick-cloze', 'create-card', 'skip', 'grade-soon', 'grade-hold', 'grade', 'more']);
    assert.deepEqual(buttons.map(b => b.dataset.icon), ['scissors', 'brackets', 'square-plus', 'skip-forward', 'clock', 'pause', 'arrow-right', 'more-horizontal']);
    assert.deepEqual(buttons.map(b => b.getAttribute('aria-label')), ['摘录', '一键挖空', '制卡', '跳过', '近期再读', '保持', '下一步', '更多操作']);
    assert.ok(buttons.every(b => b.getAttribute('data-tooltip-position') === 'bottom'));
    assert.ok(buttons.every(b => b.textContent === ''));
    assert.ok(buttons.every(b => !b.classList.contains('mod-cta')));
    assert.deepEqual(iconCalls, ['scissors', 'brackets', 'square-plus', 'skip-forward', 'clock', 'pause', 'arrow-right', 'more-horizontal']);
    assert.ok(buttons.find(b => b.dataset.mfAction === 'grade').classList.contains('is-primary'));
    assert.equal(buttons.filter(b => b.classList.contains('is-primary')).length, 1);

    const textNodes = nodes.map(n => n.textContent || '').filter(Boolean);
    assert.ok(textNodes.includes('3 / 18'));
    assert.ok(textNodes.includes('P20'));
    assert.ok(textNodes.includes('p.14 / 320'));
    assert.equal(textNodes.some(t => t === '阅读' || t === '摘录' || t === '独立阅读'), false);

    const standalone = plugin._buildReadingBar(file, fm, { index: 0, total: 0, standalone: true });
    assert.equal(collectNodes(standalone).some(n => n.classList?.contains?.('mf-rb-label')), false);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('minimal reading bar: extract keeps check, card keeps only layers and arrow-right, no disabled duplicates', () => {
  const prevDoc = globalThis.document;
  try {
    globalThis.document = { createElement: tag => makeFakeElement(tag) };
    const IconPlugin = loadPluginWithObsidian();
    const plugin = makePlugin(IconPlugin);
    const extract = plugin._buildReadingBar({ path: 'Extracts/E.md', basename: 'E' }, { type: 'extract', priority: 40 }, { index: 1, total: 2, standalone: false });
    const extractButtons = collectNodes(extract).filter(n => n.classList?.contains?.('mf-rb-btn'));
    assert.deepEqual(extractButtons.map(b => b.dataset.mfAction), ['clipboard-extract', 'quick-cloze', 'create-card', 'skip', 'grade-soon', 'grade-hold', 'grade', 'mark-done', 'more']);
    assert.equal(extractButtons.find(b => b.dataset.mfAction === 'mark-done').getAttribute('aria-label'), '标记完成');
    assert.equal(extractButtons.find(b => b.dataset.mfAction === 'mark-done').dataset.icon, 'check');
    assert.equal(extractButtons.find(b => b.dataset.mfAction === 'mark-done').getAttribute('data-mf-terminal-action'), 'mark-done');

    const card = plugin._buildReadingBar({ path: 'Cards/C.md', basename: 'C' }, { type: 'card' }, { index: 1, total: 2, standalone: false });
    const cardNodes = collectNodes(card);
    const cardButtons = cardNodes.filter(n => n.classList?.contains?.('mf-rb-btn'));
    assert.deepEqual(cardButtons.map(b => b.dataset.mfAction), ['review-card', 'skip']);
    assert.deepEqual(cardButtons.map(b => b.dataset.icon), ['layers', 'arrow-right']);
    assert.deepEqual(cardButtons.map(b => b.getAttribute('aria-label')), ['复习此卡', '下一步']);
    assert.equal(cardButtons.some(b => b.disabled), false, 'no leftover disabled card buttons');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('minimal PDF bar: page metadata and icon order/aria labels with neutral primary next', () => {
  const prevDoc = globalThis.document;
  try {
    globalThis.document = { createElement: tag => makeFakeElement(tag) };
    const IconPlugin = loadPluginWithObsidian();
    const plugin = makePlugin(IconPlugin);
    const view = { viewer: { child: { pdfViewer: { currentPageNumber: 14 } } } };
    const bar = plugin._buildPdfActionBar(view, { path: 'Sources/Book.md' }, { type: 'source', priority: 20, total_pages: 320, read_point: 2 });
    const nodes = collectNodes(bar);
    const buttons = nodes.filter(n => n.classList?.contains?.('mf-pdf-btn'));
    assert.deepEqual(buttons.map(b => b.dataset.mfAction), ['pdf-selection-extract', 'pdf-region-extract', 'skip', 'grade-soon', 'grade-hold', 'complete', 'more']);
    assert.deepEqual(buttons.map(b => b.dataset.icon), ['scissors', 'crop', 'skip-forward', 'clock', 'pause', 'arrow-right', 'more-horizontal']);
    assert.deepEqual(buttons.map(b => b.getAttribute('aria-label')), ['选区摘录', '框选截图', '跳过', '近期再读', '保持', '下一步', '更多操作']);
    assert.ok(buttons.every(b => b.getAttribute('data-tooltip-position') === 'bottom'));
    assert.equal(buttons.some(b => b.classList.contains('mod-cta')), false);
    assert.ok(buttons.find(b => b.dataset.mfAction === 'complete').classList.contains('is-primary'));
    assert.equal(nodes.some(n => n.classList?.contains?.('mf-pdf-stage')), false);
    const texts = nodes.map(n => n.textContent || '');
    assert.ok(texts.includes('p.14 / 320'));
    assert.equal(texts.some(t => t === '阅读'), false);
    assert.ok(nodes.some(n => n.classList?.contains?.('mf-bar-sep')));
  } finally {
    globalThis.document = prevDoc;
  }
});

test('minimal icon bar CSS uses 36px bars, 28px borderless icons, 15px svg, neutral primary, and mf-bar-sep; topbar has no accent color', () => {
  assert.match(READING_CSS, /\.mf-reading-bar \{[\s\S]*?height: 36px;[\s\S]*?background: var\(--background-primary\);/);
  assert.match(READING_CSS, /\.mf-pdf-bar \{[\s\S]*?height: 36px;[\s\S]*?background: var\(--background-primary\);/);
  assert.match(READING_CSS, /\.mf-reading-bar \.mf-rb-btn,\n\.mf-pdf-btn \{[\s\S]*?width: 28px;[\s\S]*?height: 28px;[\s\S]*?border: none;[\s\S]*?background: transparent;[\s\S]*?color: var\(--text-muted\);/);
  assert.match(READING_CSS, /\.mf-reading-bar \.mf-rb-btn:hover,\n\.mf-pdf-btn:hover \{[\s\S]*?background: var\(--background-modifier-hover\);[\s\S]*?color: var\(--text-normal\);/);
  assert.match(READING_CSS, /\.mf-reading-bar \.mf-rb-btn svg,\n\.mf-pdf-btn svg \{[\s\S]*?width: 15px;[\s\S]*?height: 15px;/);
  assert.match(READING_CSS, /\.mf-reading-bar \.mf-rb-btn\.is-primary,\n\.mf-pdf-btn\.is-primary \{[\s\S]*?background: var\(--text-normal\);[\s\S]*?color: var\(--background-primary\);/);
  assert.match(READING_CSS, /\.mf-pdf-btn\.is-primary:hover[\s\S]*?opacity: 0\.85;/);
  assert.match(READING_CSS, /\.mf-bar-sep \{[\s\S]*?width: 1px;[\s\S]*?height: 14px;[\s\S]*?margin: 0 4px;[\s\S]*?background: var\(--background-modifier-border\);/);
  const topbar = READING_CSS.slice(0, READING_CSS.indexOf('/* Reading action popover */'));
  assert.equal(topbar.includes('--interactive-accent'), false, 'topbar no longer uses a purple accent');
  assert.equal(SRC_MAIN.includes('mod-cta'), false, 'main bar builders no longer emit mod-cta');
});

test('overflow menu keeps only low-frequency actions and removes old repeated high-frequency labels', () => {
  const start = SRC_MAIN.indexOf('  _openReadingPopover(event, file');
  const end = SRC_MAIN.indexOf('\n  _applyBarIcon(', start);
  const popover = SRC_MAIN.slice(start, end);
  for (const forbidden of ['评阅并下一项', '原地一键挖空制卡', '从当前摘录制卡', '跳过（保留在队列）', '设置优先级…']) {
    assert.equal(popover.includes(forbidden), false, `overflow menu must not repeat ${forbidden}`);
  }
  for (const kept of ['手动排期…', '延后 1 天', '延后 3 天', '延后 7 天', '移出队列', '从 PDF 目录自动拆章', '打开 MemoFlow 总览']) {
    assert.ok(popover.includes(kept), `overflow menu should keep low-frequency action ${kept}`);
  }
});

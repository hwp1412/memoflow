'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createPlugin, getNotices } = require('./helpers/obsidian-mock.js');
const { findCrossBookResonances, collectLinkedStudyPaths } = require('../src/data/wikilink-resonance.js');

const ROOT = path.join(__dirname, '..');
const SRC_MAIN = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
const STYLES = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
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
    tagName: String(tag).toUpperCase(), children, dataset, dataset, style: {},
    textContent: '', disabled: false, type: '', classList,
    get className() { return classList.toString(); },
    set className(value) { for (const t of classList.toArray()) classList.remove(t); classList.add(value); },
    setAttribute(key, value) { attrs.set(key, String(value)); if (key.startsWith('data-')) { const camel = key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase()); dataset[camel] = String(value); } },
    getAttribute(key) { return attrs.get(key) ?? null; },
    appendChild(child) { children.push(child); return child; },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    dispatch(type, event = {}) { for (const fn of listeners.get(type) || []) fn({ type, preventDefault() {}, stopPropagation() {}, ...event }); },
  };
  return node;
}

function collectNodes(root, out = []) {
  if (!root || typeof root !== 'object') return out;
  out.push(root);
  for (const child of root.children || []) collectNodes(child, out);
  return out;
}

function resonanceFixture() {
  const rows = [
    { tfile: { path: 'Extracts/E1.md', basename: 'E1' }, fm: { type: 'extract', status: 'active', mf_id: 'e1', mf_root_id: 'book-a', source: '[[Book A]]', parent: '[[Parent]]' } },
    { tfile: { path: 'Extracts/SameBook.md', basename: 'SameBook' }, fm: { type: 'extract', status: 'active', mf_root_id: 'book-a', source: '[[Book A]]' } },
    { tfile: { path: 'Extracts/CrossBook.md', basename: 'CrossBook' }, fm: { type: 'extract', status: 'active', mf_root_id: 'book-b', source: '[[Book B]]' } },
    { tfile: { path: 'Cards/CrossCard.md', basename: 'CrossCard' }, fm: { type: 'card', status: 'active', mf_root_id: 'book-b', source: '[[Book B]]' } },
    { tfile: { path: 'Extracts/Dismissed.md', basename: 'Dismissed' }, fm: { type: 'extract', status: 'dismissed', mf_root_id: 'book-b', source: '[[Book B]]' } },
    { tfile: { path: 'Notes/Plain.md', basename: 'Plain' }, fm: { type: 'note', status: 'active' } },
    { tfile: { path: 'Extracts/SourceLinker.md', basename: 'SourceLinker' }, fm: { type: 'extract', status: 'active', mf_root_id: 'book-c', source: '[[Book C]]' } },
    { tfile: { path: 'Extracts/PDFLinker.md', basename: 'PDFLinker' }, fm: { type: 'extract', status: 'active', mf_root_id: 'book-c', source: '[[Book C]]' } },
  ];
  const resolvedLinks = {
    'Extracts/E1.md': {
      'Concepts/Working Memory.md': 1,
      'Concepts/Attention.md': 1,
      'Sources/Book A.md': 1,
      'Extracts/Parent.md': 1,
      'PDFs/Book A.pdf': 1,
      'Images/diagram.png': 1,
      'Extracts/E1.md': 1,
    },
    'Extracts/SameBook.md': { 'Concepts/Working Memory.md': 1 },
    'Extracts/CrossBook.md': { 'Concepts/Working Memory.md': 1, 'Concepts/Attention.md': 1 },
    'Cards/CrossCard.md': { 'Concepts/Attention.md': 1 },
    'Extracts/Dismissed.md': { 'Concepts/Working Memory.md': 1 },
    'Notes/Plain.md': { 'Concepts/Working Memory.md': 1 },
    'Extracts/SourceLinker.md': { 'Sources/Book A.md': 1 },
    'Extracts/PDFLinker.md': { 'PDFs/Book A.pdf': 1 },
  };
  return { rows, resolvedLinks, filePath: 'Extracts/E1.md' };
}

test('findCrossBookResonances sorts cross-book first, filters self/source/parent/non-md/dismissed, and caps at maxItems', () => {
  const fx = resonanceFixture();
  const results = findCrossBookResonances({ filePath: fx.filePath, resolvedLinks: fx.resolvedLinks, rows: fx.rows });
  assert.deepEqual(results.map(item => item.path), ['Extracts/CrossBook.md', 'Cards/CrossCard.md', 'Extracts/SameBook.md']);
  assert.deepEqual(results[0], { path: 'Extracts/CrossBook.md', title: 'CrossBook', sharedConcept: 'Working Memory', crossSource: true });
  assert.deepEqual(results[1], { path: 'Cards/CrossCard.md', title: 'CrossCard', sharedConcept: 'Attention', crossSource: true });
  assert.deepEqual(results[2], { path: 'Extracts/SameBook.md', title: 'SameBook', sharedConcept: 'Working Memory', crossSource: false });
  for (const bad of ['Extracts/E1.md', 'Extracts/Dismissed.md', 'Notes/Plain.md', 'Extracts/SourceLinker.md', 'Extracts/PDFLinker.md']) {
    assert.equal(results.some(item => item.path === bad), false, `must not include ${bad}`);
  }
  assert.deepEqual(findCrossBookResonances({ filePath: fx.filePath, resolvedLinks: fx.resolvedLinks, rows: fx.rows, maxItems: 1 }).map(item => item.path), ['Extracts/CrossBook.md']);
  assert.deepEqual(findCrossBookResonances({ filePath: fx.filePath, resolvedLinks: fx.resolvedLinks, rows: fx.rows, maxItems: 2 }).map(item => item.path), ['Extracts/CrossBook.md', 'Cards/CrossCard.md']);
});

test('collectLinkedStudyPaths merges backlinks and outlinks, filters active MemoFlow rows only, sorts by priority ASC, and de-duplicates', () => {
  const targetPath = 'Concepts/Working Memory.md';
  const resolvedLinks = {
    'Extracts/A.md': { [targetPath]: 1 },
    'Extracts/B.md': { [targetPath]: 1 },
    'Sources/Book.md': { [targetPath]: 1 },
    'Cards/C.md': { [targetPath]: 1 },
    'Notes/Plain.md': { [targetPath]: 1 },
    'Extracts/Dismissed.md': { [targetPath]: 1 },
    [targetPath]: { 'Cards/Out.md': 1, 'Extracts/A.md': 1, 'Sources/Zero.md': 1, 'Notes/Plain.md': 1, 'Extracts/Dismissed2.md': 1 },
  };
  const rows = [
    { tfile: { path: 'Extracts/A.md' }, fm: { type: 'extract', status: 'active', priority: 30 } },
    { tfile: { path: 'Extracts/B.md' }, fm: { type: 'extract', status: 'active', priority: 10 } },
    { tfile: { path: 'Sources/Book.md' }, fm: { type: 'source', status: 'active', priority: 20 } },
    { tfile: { path: 'Cards/C.md' }, fm: { type: 'card', status: 'active', priority: 5 } },
    { tfile: { path: 'Cards/Out.md' }, fm: { type: 'card', status: 'active', priority: 1 } },
    { tfile: { path: 'Sources/Zero.md' }, fm: { type: 'source', status: 'active', priority: 15 } },
    { tfile: { path: 'Notes/Plain.md' }, fm: { type: 'note', status: 'active', priority: 0 } },
    { tfile: { path: 'Extracts/Dismissed.md' }, fm: { type: 'extract', status: 'dismissed', priority: 0 } },
    { tfile: { path: 'Extracts/Dismissed2.md' }, fm: { type: 'extract', status: 'dismissed', priority: 0 } },
  ];
  const paths = collectLinkedStudyPaths({ targetPath, resolvedLinks, rows });
  assert.deepEqual(paths, ['Cards/Out.md', 'Cards/C.md', 'Extracts/B.md', 'Sources/Zero.md', 'Sources/Book.md', 'Extracts/A.md']);
  assert.equal(paths.filter(p => p === 'Extracts/A.md').length, 1, 'backlink + outlink duplicate is removed');
  assert.equal(paths.includes('Notes/Plain.md'), false);
  assert.equal(paths.includes('Extracts/Dismissed.md'), false);
  assert.equal(paths.includes('Extracts/Dismissed2.md'), false);
});

test('reading surface rendering has no yellow extract page background or left bar and PDF callout border is neutral', () => {
  assert.equal(STYLES.includes('.ir-extract-view .markdown-preview-sizer'), false);
  assert.equal(STYLES.includes('.ir-extract-view .cm-content'), false);
  assert.equal(STYLES.includes('inset 4px 0 0 var(--ir-extract-highlight-color'), false);
  assert.ok(STYLES.includes('.ir-excerpt-text'), 'inline excerpt highlight remains available');
  const pdfCallout = READING_CSS.slice(READING_CSS.indexOf('.callout[data-callout="pdf"]'), READING_CSS.indexOf('.mf-confirm-action-body'));
  assert.ok(pdfCallout.includes('border-left: 3px solid var(--background-modifier-border);'));
  assert.equal(pdfCallout.includes('interactive-accent'), false);
  assert.match(READING_CSS, /\.mf-resonance-strip \{[\s\S]*?height: 26px;/);
  assert.match(READING_CSS, /\.mf-resonance-strip \{[\s\S]*?background: var\(--background-secondary\);/);
  assert.match(READING_CSS, /\.mf-resonance-strip a\.mf-resonance-link:hover \{[\s\S]*?background: var\(--background-modifier-hover\);/);
});

test('resonance strip uses internal-link anchors with data-href, opens a new tab, and triggers native hover-link page preview', () => {
  const prevDoc = globalThis.document;
  try {
    globalThis.document = { createElement: tag => makeFakeElement(tag) };
    const { plugin, app } = createPlugin();
    const fx = resonanceFixture();
    app.metadataCache.resolvedLinks = fx.resolvedLinks;
    plugin.getIRRows = () => fx.rows;
    const file = { path: 'Extracts/E1.md', basename: 'E1' };
    const fm = fx.rows[0].fm;
    const opened = [];
    const hovered = [];
    app.workspace.openLinkText = (...args) => opened.push(args);
    app.workspace.trigger = (name, payload) => { if (name === 'hover-link') hovered.push(payload); };

    const strip = plugin._buildResonanceStrip(file, fm);
    assert.ok(strip);
    assert.equal(strip.className, 'mf-resonance-strip');
    const nodes = collectNodes(strip);
    assert.ok(nodes.some(n => n.textContent === '共振 ·'));
    const links = nodes.filter(n => n.tagName === 'A' && n.classList.contains('internal-link'));
    assert.equal(links.length, 3);
    assert.equal(links[0].getAttribute('data-href'), 'Extracts/CrossBook.md');
    assert.ok(nodes.some(n => n.className === 'mf-resonance-via' && n.textContent === 'via Working Memory'));
    links[0].dispatch('click');
    links[0].dispatch('mouseover');
    assert.deepEqual(opened[0], ['Extracts/CrossBook.md', file.path, true]);
    assert.equal(hovered.length, 1);
    assert.equal(hovered[0].source, 'preview');
    assert.equal(hovered[0].linktext, 'Extracts/CrossBook.md');
    assert.equal(hovered[0].sourcePath, file.path);
    assert.equal(hovered[0].targetEl, links[0]);

    app.metadataCache.resolvedLinks = {};
    assert.equal(plugin._buildResonanceStrip(file, fm), null, 'no resonance means no DOM');
    assert.equal(plugin._buildResonanceStrip(file, { type: 'source' }), null, 'only extract/card show resonances');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('studyLinkedNotes works from an arbitrary Markdown concept page and wires buildSubsetSession; empty links show a Notice', async () => {
  const { plugin, app } = createPlugin();
  const targetPath = 'Concepts/Working Memory.md';
  app.metadataCache.resolvedLinks = {
    'Extracts/A.md': { [targetPath]: 1 },
    [targetPath]: { 'Cards/Out.md': 1 },
  };
  plugin.getIRRows = () => [
    { tfile: { path: 'Extracts/A.md' }, fm: { type: 'extract', status: 'active', priority: 30 } },
    { tfile: { path: 'Cards/Out.md' }, fm: { type: 'card', status: 'active', priority: 1 } },
  ];
  app.workspace.getActiveFile = () => ({ path: targetPath, basename: 'Working Memory', extension: 'md' });
  const calls = [];
  plugin.buildSubsetSession = async (paths, opts) => { calls.push({ paths, opts }); };
  const paths = await plugin.studyLinkedNotes();
  assert.deepEqual(paths, ['Cards/Out.md', 'Extracts/A.md']);
  assert.deepEqual(calls[0], { paths, opts: { openFirst: true, label: '双链 · Working Memory' } });
  assert.match(SRC_MAIN, /id: 'memoflow-study-linked-notes'/);
  assert.match(SRC_MAIN, /name: '学习本页双链关联材料'/);

  app.metadataCache.resolvedLinks = {};
  const before = getNotices(app).length;
  const none = await plugin.studyLinkedNotes();
  assert.deepEqual(none, []);
  assert.equal(calls.length, 1);
  assert.ok(getNotices(app).slice(before).some(message => /没有可学习/.test(message)));
});

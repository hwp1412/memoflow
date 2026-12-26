'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createPlugin, makeFile, getNotices } = require('./helpers/obsidian-mock.js');
const { extractPathsFromBaseView } = require('../src/data/bases-study.js');
const basesPresets = require('../src/data/bases-presets.js');

const ROOT = path.join(__dirname, '..');
const SRC_MAIN = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');

function makeStudyApp(frontmatters, resolver = null) {
  return {
    metadataCache: {
      getFileCache(target) {
        const key = typeof target === 'string' ? target : target?.path;
        return frontmatters[key] ? { frontmatter: frontmatters[key] } : null;
      },
      getFirstLinkpathDest(href) {
        return resolver ? resolver(href) : null;
      },
    },
    vault: {
      getAbstractFileByPath(key) {
        return frontmatters[key] ? { path: key, extension: 'md' } : null;
      },
    },
  };
}

test('extractPathsFromBaseView reads API result shapes in priority order, de-dupes, preserves order, and filters non-learnable/dismissed files', () => {
  const fm = {
    'Views/Second.md': { type: 'extract' },
    'Views/First.md': { type: 'source', status: 'active' },
    'Views/Card.md': { type: 'card', status: 'active' },
    'Views/Dismissed.md': { type: 'source', status: 'dismissed' },
    'Views/Plain.md': { type: 'note', status: 'active' },
  };
  const entries = [
    { file: { path: 'Views/Second.md' } },
    { path: 'Views/First.md' },
    { file: { path: 'Views/Second.md' } },
    { path: 'Views/Dismissed.md' },
    { path: 'Views/Plain.md' },
    { file: { path: 'Views/Card.md' } },
  ];
  const expected = ['Views/Second.md', 'Views/First.md', 'Views/Card.md'];
  const views = [
    { controller: { results: entries } },
    { queryController: { results: new Map(entries.map((entry, index) => [index, entry])) } },
    { data: { data: entries } },
    { results: entries },
  ];
  for (const view of views) assert.deepEqual(extractPathsFromBaseView(view, makeStudyApp(fm)), expected);

  // API results take priority: the DOM fallback must not even be consulted.
  let domCalled = false;
  const apiView = {
    controller: { results: entries },
    contentEl: { querySelectorAll() { domCalled = true; return []; } },
  };
  assert.deepEqual(extractPathsFromBaseView(apiView, makeStudyApp(fm)), expected);
  assert.equal(domCalled, false);
});

test('extractPathsFromBaseView falls back to rendered DOM row links in order and resolves hrefs with getFirstLinkpathDest', () => {
  const fm = {
    'Views/First.md': { type: 'source', status: 'active' },
    'Views/Resolved Alias.md': { type: 'extract', status: 'active' },
    'Views/Dismissed.md': { type: 'source', status: 'dismissed' },
  };
  const calls = [];
  const app = makeStudyApp(fm, (href) => {
    calls.push(href);
    if (href === 'Alias link') return { path: 'Views/Resolved Alias.md' };
    if (href === 'Views/First.md') return { path: 'Views/First.md' };
    if (href === 'Views/Dismissed.md') return { path: 'Views/Dismissed.md' };
    return null;
  });
  const node = (dataPath, dataHref) => ({
    dataset: {},
    getAttribute(name) {
      if (name === 'data-path') return dataPath || null;
      if (name === 'data-href') return dataHref || null;
      return null;
    },
  });
  const nodes = [
    node('Views/First.md'),
    node(null, 'Alias link'),
    node('Views/First.md'),
    node(null, 'Views/Dismissed.md'),
    node(null, 'missing-note'),
  ];
  const view = {
    file: { path: 'MemoFlow 总控台.base' },
    contentEl: { querySelectorAll() { return nodes; } },
  };
  assert.deepEqual(extractPathsFromBaseView(view, app), ['Views/First.md', 'Views/Resolved Alias.md']);
  assert.deepEqual(calls, ['Views/First.md', 'Alias link', 'Views/First.md', 'Views/Dismissed.md', 'missing-note']);
});

test('startBasesViewStudy passes extracted paths to buildSubsetSession with view title and warns when no view/entries exist', async () => {
  const { plugin, app } = createPlugin();
  makeFile(app, 'Studies/A.md', { type: 'source', status: 'active' }, '# A');
  makeFile(app, 'Studies/B.md', { type: 'card', status: 'active' }, '# B');
  makeFile(app, 'Studies/Skip.md', { type: 'extract', status: 'dismissed' }, '# Skipped');
  makeFile(app, 'Studies/Note.md', { type: 'note', status: 'active' }, '# Note');
  const calls = [];
  plugin.buildSubsetSession = async (paths, opts) => { calls.push({ paths, opts }); };

  const view = {
    getViewType: () => 'bases',
    controller: {
      viewName: '我的 Bases 筛选',
      results: [
        { file: { path: 'Studies/A.md' } },
        { path: 'Studies/B.md' },
        { path: 'Studies/Skip.md' },
        { path: 'Studies/Note.md' },
      ],
    },
  };
  const paths = await plugin.startBasesViewStudy(view);
  assert.deepEqual(paths, ['Studies/A.md', 'Studies/B.md']);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    paths: ['Studies/A.md', 'Studies/B.md'],
    opts: { openFirst: true, label: '我的 Bases 筛选' },
  });

  app.workspace.activeLeaf = { view };
  assert.equal(plugin._findActiveBasesView(), view, 'activeLeaf points at the active Bases view');
  app.workspace.activeLeaf = null;

  await plugin.startBasesViewStudy({ getViewType: () => 'bases', results: [{ path: 'Studies/A.md' }] });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], {
    paths: ['Studies/A.md'],
    opts: { openFirst: true, label: 'Bases 视图' },
  });

  const before = getNotices(app).length;
  const noMatch = await plugin.startBasesViewStudy({ controller: { results: [{ path: 'Studies/Skip.md' }, { path: 'Studies/Note.md' }] } });
  assert.deepEqual(noMatch, []);
  assert.equal(calls.length, 2, 'no-match view must not start a subset session');
  assert.ok(getNotices(app).slice(before).some(message => /没有可学习/.test(message)), 'no-match Notice is clear');

  app.workspace.getLeavesOfType = () => [];
  app.workspace.getActiveViewOfType = () => null;
  app.workspace.activeLeaf = null;
  app.workspace.getActiveFile = () => null;
  const beforeNoView = getNotices(app).length;
  const none = await plugin.startBasesViewStudy();
  assert.deepEqual(none, []);
  assert.equal(calls.length, 2, 'no active Bases view must not start a subset session');
  assert.ok(getNotices(app).slice(beforeNoView).some(message => /Bases 视图/.test(message)), 'missing Bases view has a clear Notice');
});

test('openBasesConsole creates the root console preset when missing and opens it in a new tab; an existing console is opened without regeneration', async () => {
  const { plugin, app } = createPlugin();
  const created = [];
  const opened = [];
  let existing = null;
  app.vault.getAbstractFileByPath = name => (name === 'MemoFlow 总控台.base' ? existing : null);
  app.vault.create = async (name, content) => {
    created.push({ name, content });
    existing = { path: name, extension: 'base', basename: name.replace(/\.base$/i, '') };
    return existing;
  };
  app.workspace.getLeaf = kind => ({ openFile: async (file, options) => opened.push({ kind, file, options }) });

  const first = await plugin.openBasesConsole();
  assert.equal(created.length, 1);
  assert.equal(created[0].name, 'MemoFlow 总控台.base');
  assert.ok(created[0].content.includes('name: 学习队列'));
  assert.ok(created[0].content.includes('name: 在读书架'));
  assert.ok(created[0].content.includes('name: 5分钟轻刷'));
  assert.ok(created[0].content.includes('name: 错题与清理'));
  assert.equal(opened.length, 1);
  assert.equal(opened[0].kind, 'tab');
  assert.equal(opened[0].file, existing);
  assert.equal(first, existing);

  const again = await plugin.openBasesConsole();
  assert.equal(created.length, 1, 'existing root console must not be overwritten');
  assert.equal(opened.length, 2);
  assert.equal(again, existing);

  assert.match(SRC_MAIN, /id: 'memoflow-study-current-base'/);
  assert.match(SRC_MAIN, /name: '学习当前 Bases 视图'/);
  assert.match(SRC_MAIN, /id: 'memoflow-open-bases-console'/);
  assert.match(SRC_MAIN, /name: '打开 MemoFlow 总控台（Bases）'/);
  assert.match(SRC_MAIN, /add\('打开 MemoFlow 总控台（Bases）', 'open-bases-console'\)/);
  assert.match(SRC_MAIN, /this\._syncReadingHeaderActions\(\);\n\s+this\._syncBasesViewActions\(\);/);
});

test('MemoFlow 总控台.base preset has exactly four table views, formulas, required filters and sorts, and planBasesPresetWrites never overwrites existing files', () => {
  const preset = basesPresets.BASES_PRESET_FILES.find(file => file.name === 'MemoFlow 总控台.base');
  assert.ok(preset, 'core console preset exists');
  const content = preset.content;
  const viewHeaders = content.match(/^  - type: table$/gm) || [];
  assert.equal(viewHeaders.length, 4, 'exactly four table views');
  assert.deepEqual(content.match(/^    name: .+$/gm), [
    '    name: 学习队列',
    '    name: 在读书架',
    '    name: 5分钟轻刷',
    '    name: 错题与清理',
  ]);

  const blocks = content.split(/^  - type: table$/m).slice(1);
  assert.ok(blocks[0].includes('status == "active"'));
  assert.ok(blocks[0].includes('type == "source"'));
  assert.ok(blocks[0].includes('type == "extract"'));
  assert.ok(blocks[0].includes('type == "card"'));
  assert.match(blocks[0], /sort:\s+\n?\s+- property: priority\s+\n?\s+direction: ASC/s);
  assert.ok(blocks[0].includes('- property: mf_ideal_due\n        direction: ASC'));

  assert.ok(blocks[1].includes('type == "source"'));
  assert.ok(blocks[1].includes('status != "dismissed"'));
  assert.ok(blocks[1].includes('formula.read_progress'));
  assert.ok(blocks[1].includes('- property: priority\n        direction: ASC'));
  assert.match(content, /formulas:\n  read_progress:.*read_point.*total_pages.*—/s);

  assert.ok(blocks[2].includes('status == "active"'));
  assert.ok(blocks[2].includes('type == "card"'));
  assert.ok(blocks[2].includes('type == "extract"'));
  assert.ok(blocks[2].includes('file.size < 2000'));
  assert.ok(blocks[2].includes('- property: priority\n        direction: ASC'));

  assert.ok(blocks[3].includes('status != "dismissed"'));
  assert.ok(blocks[3].includes('mf_is_leech == true'));
  assert.ok(blocks[3].includes('mf_card_lapses >= 5'));
  assert.ok(blocks[3].includes('priority >= 70'));
  assert.ok(blocks[3].includes('- property: mf_card_lapses\n        direction: DESC'));
  assert.ok(blocks[3].includes('- property: priority\n        direction: DESC'));

  assert.equal(basesPresets.BASES_PRESET_FILES[0].name, 'MemoFlow 总控台.base');
  const plan = basesPresets.planBasesPresetWrites(name => name === 'MemoFlow 总控台.base');
  assert.ok(plan.skipped.includes('MemoFlow 总控台.base'));
  assert.equal(plan.create.some(file => file.name === 'MemoFlow 总控台.base'), false, 'existing console file is not overwritten');
  assert.ok(plan.create.some(file => file.name === '学习优先级矩阵.base'));
});

test('Bases view action mounts play once, invokes study, removes on unload, and accepts extension-based views', async () => {
  const { plugin, app } = createPlugin();
  const calls = [];
  let removed = 0;
  const view = {
    getViewType: () => 'bases',
    addAction(icon, title, callback) {
      calls.push({ icon, title, callback });
      return { remove() { removed += 1; } };
    },
  };
  const original = app.workspace.getLeavesOfType;
  app.workspace.getLeavesOfType = type => (type === 'bases' ? [{ view }] : original(type));
  plugin._syncBasesViewActions();
  plugin._syncBasesViewActions();
  assert.equal(calls.length, 1, 'action is mounted only once');
  assert.equal(calls[0].icon, 'play');
  assert.equal(calls[0].title, '学习当前 Bases 视图');
  assert.ok(view.__mfBasesStudyAction);
  assert.equal(plugin._isBasesView(view), true);
  assert.equal(plugin._isBasesView({ file: { extension: 'base' } }), true);
  const studied = [];
  plugin.startBasesViewStudy = async v => { studied.push(v); };
  calls[0].callback();
  await Promise.resolve();
  assert.deepEqual(studied, [view]);
  await plugin.onunload();
  assert.equal(removed, 1, 'Bases view action is removed on unload');
  assert.equal(view.__mfBasesStudyAction, null);
  assert.equal(plugin._mfBasesViewActions.size, 0);
});

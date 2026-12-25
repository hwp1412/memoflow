'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const conceptCore = require('../src/data/concept.js');

const ROOT = path.join(__dirname, '..');
const SRC_MAIN = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');

function makeRow(filePath, fm) {
  const basename = path.basename(filePath, '.md');
  return { tfile: { path: filePath, basename, extension: 'md' }, fm };
}

test('concept resolves multi-level inherited policies, guards cycles, and collects subtree items', () => {
  const rows = [
    makeRow('Categories/Science.md', { type: 'category', concept_priority: 30, concept_estimated_minutes: 12, concept_tags: ['science', '#stem'] }),
    makeRow('Categories/Physics.md', { type: 'category', parent: '[[Science]]', concept_priority: 15, concept_tags: ['physics'] }),
    makeRow('Sources/Book.md', { type: 'source', parent: '[[Physics]]', status: 'active', priority: 20 }),
    makeRow('Extracts/E1.md', { type: 'extract', parent: '[[Book]]', source: '[[Book]]', status: 'active', priority: 10 }),
    makeRow('Extracts/Done.md', { type: 'extract', parent: '[[Book]]', status: 'done', priority: 1 }),
  ];

  const inherited = conceptCore.resolveInheritedConcept({ file: rows[3].tfile, rows });
  assert.equal(inherited.conceptName, 'Physics');
  assert.equal(inherited.priority, 15);
  assert.equal(inherited.estimatedMinutes, 12);
  assert.deepEqual(inherited.tags, ['physics', 'science', 'stem']);

  assert.equal(conceptCore.applyConceptDefaults({ basePriority: 50, conceptPolicy: inherited }), 15);
  assert.equal(conceptCore.applyConceptDefaults({ basePriority: 42, explicitPriority: true, conceptPolicy: inherited }), 42);

  const subtree = conceptCore.collectConceptSubtreePaths({ conceptFile: rows[0].tfile, rows });
  assert.deepEqual(subtree, ['Extracts/E1.md', 'Sources/Book.md']);

  // Cycle guard
  const cyclic = [
    makeRow('Categories/A.md', { type: 'category', parent: '[[B]]' }),
    makeRow('Categories/B.md', { type: 'category', parent: '[[A]]' }),
  ];
  assert.equal(conceptCore.resolveInheritedConcept({ file: cyclic[0].tfile, rows: cyclic }).conceptName, 'B');
});

test('Concept study logic stays available while its command-palette entry is removed', async () => {
  assert.equal(SRC_MAIN.includes("id: 'memoflow-concept-study'"), false);
  assert.match(SRC_MAIN, /async startConceptStudy\(/);
  for (const removed of ['memoflow-neural-review', 'memoflow-spread-priority', 'memoflow-calibration-report']) {
    assert.equal(SRC_MAIN.includes(`id: '${removed}'`), false);
  }

  const sessions = [];
  const stubObsidian = {
    Plugin: class {},
    ItemView: class { constructor(leaf) { this.leaf = leaf; this.contentEl = {}; } },
    Modal: class {},
    FuzzySuggestModal: class { setPlaceholder() {} },
    PluginSettingTab: class {},
    Setting: class {},
    TFile: class {},
    FileSystemAdapter: class {},
    Menu: class {},
    MarkdownView: class {},
    Notice: class {},
    parseYaml: () => ({}),
    Platform: { isMobile: false, isDesktop: true, isMobileApp: false },
  };

  const mainPath = path.join(ROOT, 'src', 'main.js');
  const origLoad = Module._load;
  delete require.cache[mainPath];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') return stubObsidian;
    return origLoad.apply(this, arguments);
  };

  try {
    const MemoFlowPlugin = require(mainPath);
    const plugin = Object.create(MemoFlowPlugin.prototype);
    const rows = [
      makeRow('Categories/AI.md', { type: 'category', concept_priority: 20 }),
      makeRow('Sources/Paper.md', { type: 'source', parent: '[[AI]]', status: 'active', priority: 30, tags: ['llm'] }),
      makeRow('Extracts/Note.md', { type: 'extract', parent: '[[Paper]]', status: 'active', priority: 50, tags: ['llm'] }),
    ];
    const files = new Map(rows.map(r => [r.tfile.path, r.tfile]));

    plugin.settings = { misc: { date_format: 'YYYY-MM-DD' } };
    plugin.getIRRows = () => rows;
    plugin._fileByPath = p => files.get(p) || null;
    plugin.buildSubsetSession = async (paths, opts) => { sessions.push({ paths, opts }); };
    plugin.app = {
      workspace: { getActiveFile: () => rows[1].tfile },
      metadataCache: { getFileCache: f => ({ frontmatter: rows.find(r => r.tfile.path === f.path)?.fm }) },
    };

    const conceptPaths = await plugin.startConceptStudy(rows[2].tfile);
    assert.deepEqual(conceptPaths, ['Sources/Paper.md', 'Extracts/Note.md']);
    assert.equal(sessions[0].opts.label, 'Concept · AI');
  } finally {
    Module._load = origLoad;
    delete require.cache[mainPath];
  }
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const conceptCore = require('../src/data/concept.js');
const batchOps = require('../src/data/batch-ops.js');
const neuralReview = require('../src/data/neural-review.js');
const durationCalibration = require('../src/data/duration-calibration.js');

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

test('batch-ops collects active subtree topics, spreads priorities deterministically, and filters queries', () => {
  const rows = [
    makeRow('Sources/Root.md', { type: 'source', status: 'active', priority: 50, next_review: '2026-12-20', tags: ['math/linear'] }),
    makeRow('Extracts/A.md', { type: 'extract', parent: '[[Root]]', status: 'active', priority: 20, next_review: '2026-12-25', tags: ['math'] }),
    makeRow('Extracts/B.md', { type: 'extract', parent: '[[Root]]', status: 'active', priority: 80, next_review: '2026-12-10', tags: ['history'] }),
    makeRow('Cards/C1.md', { type: 'card', source: '[[Root]]', status: 'active', priority: 10 }),
    makeRow('Extracts/Done.md', { type: 'extract', parent: '[[Root]]', status: 'done', priority: 5 }),
  ];

  const topics = batchOps.collectSubtreeTopics({ rootFile: rows[0].tfile, rows });
  assert.deepEqual(topics.map(t => t.path), ['Sources/Root.md', 'Extracts/A.md', 'Extracts/B.md']);

  const spread = batchOps.planPrioritySpread({ items: topics, minPriority: 10, maxPriority: 70 });
  assert.equal(spread.ok, true);
  assert.deepEqual(
    spread.plan.map(p => [p.basename, p.fromPriority, p.toPriority]),
    [['A', 20, 10], ['Root', 50, 40], ['B', 80, 70]],
  );
  assert.equal(spread.changedCount, 3);

  assert.equal(batchOps.planPrioritySpread({ items: topics, minPriority: 80, maxPriority: 20 }).ok, false);
  assert.equal(batchOps.planPrioritySpread({ items: [] }).ok, false);
  assert.equal(batchOps.planPrioritySpread({ items: [topics[0]], minPriority: 25, maxPriority: 50 }).plan[0].toPriority, 25);

  const filtered = batchOps.filterTopicsByQuery(rows, {
    minPriority: 15,
    maxPriority: 60,
    overdueOnly: true,
    today: '2026-12-24',
    tag: 'math',
  });
  assert.deepEqual(filtered.map(r => r.tfile.path), ['Sources/Root.md']);
});

test('neural-review weights wikilinks above structural edges above non-generic tags', () => {
  const rows = [
    makeRow('Sources/Seed.md', { type: 'source', priority: 40, tags: ['incremental-reading', 'ir/source', 'memory'] }),
    makeRow('Extracts/Child.md', { type: 'extract', parent: '[[Seed]]', priority: 30, tags: ['incremental-reading'] }),
    makeRow('Sources/Linked.md', { type: 'source', priority: 20, next_review: '2026-12-10', tags: ['ir/source'] }),
    makeRow('Sources/SameTag.md', { type: 'source', priority: 50, tags: ['memory'] }),
    makeRow('Sources/Hop2.md', { type: 'source', priority: 10, tags: [] }),
    makeRow('Sources/Done.md', { type: 'source', status: 'done', priority: 1, tags: ['memory'] }),
  ];
  const resolvedLinks = {
    'Sources/Seed.md': { 'Sources/Linked.md': 1 },
    'Sources/Linked.md': { 'Sources/Hop2.md': 1 },
  };

  const plan = neuralReview.planNeuralReviewQueue({
    seedPath: 'Sources/Seed.md',
    rows,
    resolvedLinks,
    today: '2026-12-24',
    maxItems: 10,
  });
  assert.equal(plan.items[0].path, 'Sources/Linked.md');
  assert.equal(plan.items[0].reason, '双链关联');
  assert.equal(plan.items[0].depth, 1);
  assert.ok(plan.items.some(i => i.path === 'Extracts/Child.md' && i.reason === '父子来源'));
  assert.ok(plan.items.some(i => i.path === 'Sources/SameTag.md' && i.reason === '共同标签'));
  assert.ok(plan.items.some(i => i.path === 'Sources/Hop2.md' && i.depth === 2));
  assert.ok(!plan.items.some(i => i.path === 'Sources/Done.md'));
});

test('duration-calibration filters outliers and computes median recommendations after 3 samples', () => {
  let stats = {};
  stats = durationCalibration.recordTopicDuration(stats, { kind: 'source', seconds: 2 }); // too short
  stats = durationCalibration.recordTopicDuration(stats, { kind: 'source', seconds: 9000 }); // too long
  assert.equal(stats.source.length, 0);

  for (const sec of [240, 300, 600]) {
    stats = durationCalibration.recordTopicDuration(stats, { kind: 'source', seconds: sec });
  }
  stats = durationCalibration.recordTopicDuration(stats, { kind: 'extract', seconds: 120 });

  const summary = durationCalibration.computeCalibrationSummary(stats, { currentDailyBudget: 40 });
  assert.equal(summary.source.sampleCount, 3);
  assert.equal(summary.source.medianMinutes, 5);
  assert.equal(summary.recommendedSourceMinutes, 5);
  assert.equal(summary.extract.sampleCount, 1);
  assert.equal(summary.recommendedExtractMinutes, 5); // fallback (< 3 samples)
  assert.ok(summary.summaryText.includes('40 分钟'));
  assert.ok(summary.summaryText.includes('来源：3 条样本'));
});

test('src/main.js wires Neural Review, Concept study, priority spread, and calibration commands', async () => {
  for (const id of [
    'memoflow-neural-review',
    'memoflow-spread-priority',
    'memoflow-concept-study',
    'memoflow-calibration-report',
  ]) {
    assert.ok(SRC_MAIN.includes(`id: '${id}'`), `missing command ${id}`);
  }

  const notices = [];
  const sessions = [];
  const priorityUpdates = [];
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
    Notice: class { constructor(msg) { notices.push(String(msg)); } },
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

    plugin.settings = { misc: { date_format: 'YYYY-MM-DD' }, queueConfig: { dailyBudgetMinutes: 35 } };
    plugin.getIRRows = () => rows;
    plugin._fileByPath = p => files.get(p) || null;
    plugin._todayKey = () => '2026-12-24';
    plugin._invalidateIRCollection = () => {};
    plugin.saveSettings = async () => {};
    plugin.buildSubsetSession = async (paths, opts) => { sessions.push({ paths, opts }); };
    plugin.setPriorityFile = async (file, prio) => {
      priorityUpdates.push({ path: file.path, prio });
      return { status: 'applied' };
    };
    plugin.app = {
      workspace: { getActiveFile: () => rows[1].tfile },
      metadataCache: {
        getFileCache: f => ({ frontmatter: rows.find(r => r.tfile.path === f.path)?.fm }),
        resolvedLinks: { 'Sources/Paper.md': { 'Extracts/Note.md': 1 } },
      },
    };

    const neuralPlan = await plugin.startNeuralReview(rows[1].tfile);
    assert.equal(neuralPlan.items[0].path, 'Extracts/Note.md');
    assert.equal(sessions[0].opts.label, '联想复习 · Paper');

    const conceptPaths = await plugin.startConceptStudy(rows[2].tfile);
    assert.deepEqual(conceptPaths, ['Sources/Paper.md', 'Extracts/Note.md']);
    assert.equal(sessions[1].opts.label, 'Concept · AI');

    const spreadResult = await plugin._applyPrioritySpreadPlan([
      { path: 'Sources/Paper.md', fromPriority: 30, toPriority: 10, changed: true },
      { path: 'Extracts/Note.md', fromPriority: 50, toPriority: 50, changed: false },
    ]);
    assert.equal(spreadResult.applied, 1);
    assert.deepEqual(priorityUpdates, [{ path: 'Sources/Paper.md', prio: 10 }]);

    plugin._activeTopicSession = { path: 'Sources/Paper.md', kind: 'source', startedAt: 1000 };
    assert.equal(plugin._recordActiveTopicDuration(rows[1].tfile, rows[1].fm, 181000), true);
    const report = plugin.showCalibrationReport();
    assert.equal(report.source.sampleCount, 1);
    assert.ok(notices.some(m => m.includes('真实耗时校准')));
  } finally {
    Module._load = origLoad;
    delete require.cache[mainPath];
  }
});

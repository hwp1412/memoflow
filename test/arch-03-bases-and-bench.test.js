'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const {
  BASES_VIEW_ID,
  detectBasesSupport,
  buildBasesStudyRow,
  dispatchBasesAction,
  renderBasesStudyTable,
  registerMemoFlowBasesView,
} = require('../src/views/bases-view.js');
const { attachObsidianInterop } = require('../src/integration/obsidian-interop-wiring.js');

const ROOT = path.join(__dirname, '..');
const BASES_DIR = path.join(ROOT, 'docs', 'bases');
const DOC_PATH = path.join(ROOT, 'docs', 'PROPERTIES-AND-BASES.md');

const EXPECTED_BASE_FILES = [
  'today-study.base',
  'high-priority-sources.base',
  'due-extracts.base',
  'leech-cards.base',
  'pdf-progress.base',
];

const PUBLIC_PROPERTIES = new Set([
  'file.name',
  'formula.effective_due',
  'formula.progress_pct',
  'type',
  'status',
  'priority',
  'mf_id',
  'mf_parent_id',
  'mf_root_id',
  'source',
  'parent',
  'date_added',
  'tags',
  'mf_scheduler_version',
  'mf_ideal_due',
  'mf_not_before',
  'mf_interval_days',
  'mf_last_event_id',
  'mf_revision',
  'a_factor',
  'review_count',
  'last_reviewed',
  'next_review',
  'source_type',
  'pdf_vault_path',
  'pdf_path',
  'read_point',
  'total_pages',
  'page',
  'page_start',
  'page_end',
  'epub_vault_path',
  'epub_cfi',
  'epub_chapter',
  'video_path',
  'audio_path',
  'read_point_seconds',
  'html_vault_path',
  'source_url',
  'read_point_line',
  'mf_card_count',
  'mf_card_due',
  'mf_card_lapses',
  'mf_is_leech',
  'mf_card_reps',
  'mf_scheduler',
]);

function makeFakeElement(tag = 'div') {
  const el = {
    tagName: tag.toUpperCase(),
    className: '',
    textContent: '',
    children: [],
    listeners: new Map(),
    get firstChild() { return this.children[0] || null; },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
    },
    empty() { this.children.length = 0; },
    createEl(childTag, opts = {}) {
      const child = makeFakeElement(childTag);
      if (opts.cls) child.className = opts.cls;
      if (opts.text) child.textContent = String(opts.text);
      this.children.push(child);
      return child;
    },
    addEventListener(evt, fn) { this.listeners.set(evt, fn); },
    click() { const fn = this.listeners.get('click'); if (fn) fn(); },
  };
  return el;
}

function collectText(node) {
  let out = node.textContent || '';
  for (const child of node.children || []) out += ` ${collectText(child)}`;
  return out;
}

function findButtons(node, acc = []) {
  if (node.tagName === 'BUTTON') acc.push(node);
  for (const child of node.children || []) findButtons(child, acc);
  return acc;
}

test('Bases view degrades silently with zero errors when Obsidian Bases API is absent', () => {
  const pluginWithoutBases = { app: {} };
  const support = detectBasesSupport({ plugin: pluginWithoutBases, obsidianModule: {} });
  assert.equal(support.available, false);

  const reg = registerMemoFlowBasesView(pluginWithoutBases, { obsidianModule: {} });
  assert.equal(reg.registered, false);
  assert.equal(reg.degraded, true);
  assert.equal(reg.viewId, BASES_VIEW_ID);

  // Full attachObsidianInterop also succeeds with Bases absent
  const wired = attachObsidianInterop({
    app: {
      vault: { on: () => ({}), getAbstractFileByPath: () => null },
      metadataCache: { on: () => ({}), getFileCache: () => null },
      workspace: {},
    },
    registerEvent: () => {},
  }, { obsidianModule: {} });
  assert.equal(wired.basesRegistration.degraded, true);
  assert.ok(wired.sourceOpener);
  assert.ok(wired.externalEditGuard);
  wired.dispose();
});

test('Bases view registers when API is available, displays FSRS/Topic study metadata, and dispatches commands safely', async () => {
  let registeredDef = null;
  class FakeBasesView {
    constructor(controller) { this.controller = controller; }
  }

  const cardId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const topicId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const dispatched = [];

  const cardFile = { path: 'Cards/Card1.md', basename: 'Card1', extension: 'md' };
  const topicFile = { path: 'Extracts/Ext1.md', basename: 'Ext1', extension: 'md' };
  const fms = new Map([
    [cardFile.path, {
      type: 'card',
      status: 'active',
      mf_id: cardId,
      mf_parent_id: topicId,
      source: '[[Book]]',
      parent: '[[Ext1]]',
      mf_scheduler: 'builtin-fsrs',
    }],
    [topicFile.path, {
      type: 'extract',
      status: 'active',
      priority: 20,
      mf_id: topicId,
      source: '[[Book]]',
      mf_ideal_due: '2026-12-20',
      mf_not_before: '2026-12-28',
    }],
  ]);

  const plugin = {
    app: {
      vault: { getAbstractFileByPath: p => (p === cardFile.path ? cardFile : (p === topicFile.path ? topicFile : null)) },
      metadataCache: { getFileCache: f => ({ frontmatter: fms.get(f.path) }) },
    },
    settings: {
      cards: { engine: 'fsrs', leech_threshold: 4 },
      fsrs_store: {
        [`${cardId}::c1`]: {
          state: 'review',
          due: '2026-12-24',
          difficulty: 6.4,
          stability: 12.5,
          reps: 9,
          lapses: 4,
          lastReview: '2026-12-20',
          lastRating: 1,
        },
      },
    },
    _mfUs1EffectiveMode: () => 'unified',
    registerBasesView: (id, def) => { registeredDef = { id, def }; },
    openSourceEntry: async opts => { dispatched.push({ cmd: 'openSourceEntry', opts }); return { ok: true }; },
    openPriorityDialog: async f => { dispatched.push({ cmd: 'openPriorityDialog', path: f.path }); },
    postponeFile: async (f, days) => { dispatched.push({ cmd: 'postponeFile', path: f.path, days }); },
  };

  const reg = registerMemoFlowBasesView(plugin, {
    obsidianModule: { BasesView: FakeBasesView },
    todayProvider: () => '2026-12-24',
  });
  assert.equal(reg.registered, true);
  assert.equal(reg.degraded, false);
  assert.equal(registeredDef.id, BASES_VIEW_ID);

  // Simulate Bases view lifecycle
  const container = makeFakeElement('div');
  const instance = registeredDef.def.factory({}, container);
  instance.data = { data: [{ file: cardFile }, { file: topicFile }] };
  instance.onDataUpdated();

  assert.equal(instance._lastRows.length, 2);
  const cardRow = instance._lastRows[0];
  assert.equal(cardRow.studyStatus, 'leech');
  assert.equal(cardRow.isLeech, true);
  assert.equal(cardRow.queueSource, 'builtin-fsrs');
  assert.equal(cardRow.fsrs.difficulty, 6.4);
  assert.equal(cardRow.fsrs.stability, 12.5);
  assert.ok(cardRow.fsrs.retrievability > 0 && cardRow.fsrs.retrievability <= 1);
  assert.equal(cardRow.fsrs.lastRating, 'Again');
  assert.equal(cardRow.hierarchy.sourceLabel, 'Book');
  assert.equal(cardRow.hierarchy.parentLabel, 'Ext1');

  const topicRow = instance._lastRows[1];
  assert.equal(topicRow.studyStatus, 'postponed');
  assert.equal(topicRow.queueSource, 'mf-us-1-unified');
  assert.ok(topicRow.dueReason.includes('2026-12-28'));

  // Rendered DOM contains metrics & triggers MemoFlow commands (never mutates YAML directly)
  const text = collectText(container);
  assert.ok(text.includes('D:6.4'));
  assert.ok(text.includes('S:12.5'));
  assert.ok(text.includes('Again'));
  assert.ok(text.includes('Leech'));

  const buttons = findButtons(container);
  assert.ok(buttons.length >= 6);
  buttons[0].click(); // open-source
  buttons[1].click(); // open-note-shell
  buttons[2].click(); // set-priority
  await new Promise(r => setTimeout(r, 0));

  assert.equal(dispatched[0].cmd, 'openSourceEntry');
  assert.equal(dispatched[0].opts.preferNoteShell, false);
  assert.equal(dispatched[1].cmd, 'openSourceEntry');
  assert.equal(dispatched[1].opts.preferNoteShell, true);
  assert.equal(dispatched[2].cmd, 'openPriorityDialog');

  // Unsupported command rejected safely
  const badAction = await dispatchBasesAction(plugin, 'direct-yaml-hack', cardRow);
  assert.equal(badAction.ok, false);
  assert.equal(badAction.code, 'UNSUPPORTED_BASES_ACTION');

  // Empty table renders friendly empty state
  const emptyContainer = makeFakeElement('div');
  renderBasesStudyTable(emptyContainer, []);
  assert.ok(collectText(emptyContainer).includes('没有匹配的学习条目'));
});

test('all 5 .base templates and PROPERTIES-AND-BASES.md exist, use only public properties, and avoid duplicate mf_kind/mf_priority/mf_source_id', () => {
  const doc = fs.readFileSync(DOC_PATH, 'utf8');
  assert.ok(doc.includes('mf_card_count'));
  assert.ok(doc.includes('mf_card_due'));
  assert.ok(doc.includes('mf_card_lapses'));
  assert.ok(doc.includes('mf_is_leech'));
  assert.ok(doc.includes('mf_card_reps'));
  assert.ok(doc.includes('mf_scheduler'));
  assert.ok(doc.includes('Bases 零硬依赖'));

  const bannedDuplicateFields = /\b(?:mf_kind|mf_priority|mf_source_id)\b/;

  for (const name of EXPECTED_BASE_FILES) {
    const filePath = path.join(BASES_DIR, name);
    assert.equal(fs.existsSync(filePath), true, `Missing .base template: ${name}`);
    const content = fs.readFileSync(filePath, 'utf8');

    assert.ok(content.includes('filters:'), `${name} must define filters`);
    assert.ok(content.includes('views:'), `${name} must define views`);
    assert.ok(content.includes('type: table'), `${name} must define a table view`);
    assert.equal(bannedDuplicateFields.test(content), false, `${name} must not use banned duplicate property names`);

    // Validate every property listed in order: / sort: / groupBy: / properties:
    const propMatches = [];
    const lines = content.split(/\r?\n/);
    let inOrder = false;
    let inProps = false;
    for (const line of lines) {
      if (/^\s*order:\s*$/.test(line)) { inOrder = true; inProps = false; continue; }
      if (/^properties:\s*$/.test(line)) { inProps = true; inOrder = false; continue; }
      if (/^[a-zA-Z]+:/.test(line)) { inOrder = false; inProps = false; }
      if (/^\s{4}[a-zA-Z]+:/.test(line) && !/^\s{4}-/.test(line)) inOrder = false;

      if (inOrder) {
        const m = line.match(/^\s*-\s+([a-zA-Z0-9_.]+)\s*$/);
        if (m) propMatches.push(m[1]);
      }
      if (inProps) {
        const m = line.match(/^\s{2}([a-zA-Z0-9_]+):\s*$/);
        if (m) propMatches.push(m[1]);
      }
      const sortMatch = line.match(/^\s*(?:-\s+)?property:\s+([a-zA-Z0-9_.]+)\s*$/);
      if (sortMatch) propMatches.push(sortMatch[1]);
    }

    assert.ok(propMatches.length > 0, `${name} must reference properties in views`);
    for (const prop of propMatches) {
      assert.equal(PUBLIC_PROPERTIES.has(prop), true, `${name} references undocumented property "${prop}"`);
    }
  }
});

test('large vault in-memory benchmark (1,000 & 5,000 notes) completes cleanly with zero invalid diagnostics and fast throughput', async () => {
  const benchUrl = pathToFileURL(path.join(ROOT, 'scripts', 'bench-large-vault.mjs')).href;
  const { runLargeVaultBenchmark } = await import(benchUrl);

  const report = runLargeVaultBenchmark([1000, 5000], 3);
  assert.equal(report.results.length, 2);

  const r1k = report.results[0];
  const r5k = report.results[1];
  assert.equal(r1k.size, 1000);
  assert.equal(r5k.size, 5000);
  assert.equal(r1k.guardInvalidCount, 0);
  assert.equal(r5k.guardInvalidCount, 0);
  assert.ok(r1k.queueSelected > 0);
  assert.ok(r5k.queueSelected > 0);

  // Generous regression guardrails (actual runtime is typically < 50ms even on 5k notes)
  assert.ok(r5k.scanAndProjectMs < 1000, `5k projectTopics took ${r5k.scanAndProjectMs}ms`);
  assert.ok(r5k.unifiedQueueMs < 1000, `5k buildUnifiedQueue took ${r5k.unifiedQueueMs}ms`);
  assert.ok(r5k.cardProjectionMs < 1000, `5k card projection took ${r5k.cardProjectionMs}ms`);
  assert.ok(r5k.guardValidationMs < 1000, `5k guard validation took ${r5k.guardValidationMs}ms`);
  assert.ok(r5k.basesRowProjectionMs < 1500, `5k bases row projection took ${r5k.basesRowProjectionMs}ms`);
});

test('static safety check: new modules contain zero forbidden Obsidian/DOM patterns', () => {
  const filesToCheck = [
    'src/sources/locator.js',
    'src/sources/opener.js',
    'src/sources/adapter-registry.js',
    'src/sources/adapters/pdf-adapter.js',
    'src/sources/adapters/epub-adapter.js',
    'src/sources/adapters/media-adapter.js',
    'src/sources/adapters/html-adapter.js',
    'src/sources/adapters/markdown-adapter.js',
    'src/integration/properties-sync.js',
    'src/integration/external-edit-guard.js',
    'src/integration/obsidian-interop-wiring.js',
    'src/views/bases-view.js',
  ];
  const forbidden = ['.innerHTML', '.outerHTML', 'insertAdjacentHTML', 'window.app', 'this.app.plugins', 'getFiles()', 'getMarkdownFiles()'];
  for (const rel of filesToCheck) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const token of forbidden) {
      assert.equal(src.includes(token), false, `${rel} must not contain forbidden token ${token}`);
    }
  }
});

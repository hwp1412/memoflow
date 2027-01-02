'use strict';

// P1 Task 1 acceptance tests:
// 1. Remove secondary legacy next_review urgency re-sort; preserve core MF-US-1
//    queue order (stableId, rank, effectiveDue, revision) across every mix ratio.
// 2. Same effectivePriority tie-breaking: priority -> effectiveDue -> createdDate -> stableId.
// 3. Unified session eligibility verification across readSessionSnapshot,
//    nextElement, _nextSessionTarget, and MemoFlowReviewView.render (skipping
//    postponed/done/duplicate/non-writable items in daily mode, re-resolving
//    renamed paths by stableId, never rebuilding the whole vault).
// 4. intent=daily | explicit: explicit sessions (Bases/wikilinks/filter) allow
//    future-due early reading while still blocking done/duplicate/non-writable.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const { compareTopicsA62 } = require('../src/integration/session-eligibility.js');
const { createPlugin, makeFile, makeSettings, getNotices } = require('./helpers/obsidian-mock.js');

const ROOT = path.resolve(__dirname, '..');
const TODAY = '2026-12-01';

function uuid(n) {
  return `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
}

function makeRichEl(tag = 'div') {
  const attrs = new Map();
  const listeners = new Map();
  const classes = new Set();
  return {
    tagName: String(tag).toUpperCase(),
    children: [],
    textContent: '',
    disabled: false,
    classList: {
      add: (...cs) => cs.forEach(c => c && String(c).split(/\s+/).filter(Boolean).forEach(x => classes.add(x))),
      remove: (...cs) => cs.forEach(c => classes.delete(c)),
      contains: c => classes.has(c),
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    appendChild(c) { this.children.push(c); return c; },
    append(...cs) { this.children.push(...cs); },
    empty() { this.children = []; this.textContent = ''; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
  };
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

function addUnifiedTopic(app, relPath, id, overrides = {}) {
  return makeFile(app, relPath, {
    type: 'source',
    status: 'active',
    priority: 50,
    mf_id: id,
    mf_revision: 1,
    mf_scheduler_version: 1,
    mf_ideal_due: TODAY,
    mf_not_before: 'null',
    mf_interval_days: 5,
    a_factor: 1.8,
    review_count: 1,
    estimated_minutes: 5,
    date_added: '2026-10-01',
    next_review: TODAY,
    ...overrides,
  }, `# ${relPath}\n`);
}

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

test('P1-T1: P10 due today stays strictly before P30 overdue 120d across every mix ratio and preserves core metadata', async t => {
  withFrozenDate(t);
  const { plugin, app } = createPlugin({
    settings: makeSettings({ mf_us1_mode: 'unified', queueConfig: { dailyBudgetMinutes: 60 } }, TODAY),
    today: TODAY,
  });
  plugin._mfUs1IsoToday = () => TODAY;

  // Counterexample:
  // - P10 due today: effectivePriority = 10
  // - P30 overdue 120d: ageBonus = min(20, floor(120/7)) = 17 => effectivePriority = 13
  // Core MF-US-1 MUST rank P10 BEFORE P30 (old urgency() wrongly put P30 first!).
  addUnifiedTopic(app, 'Sources/P30_Overdue120.md', uuid(2), {
    priority: 30,
    mf_ideal_due: '2026-08-03',
    next_review: '2026-08-03',
    mf_revision: 4,
  });
  addUnifiedTopic(app, 'Sources/P10_DueToday.md', uuid(1), {
    priority: 10,
    mf_ideal_due: TODAY,
    next_review: TODAY,
    mf_revision: 7,
  });
  addUnifiedTopic(app, 'Sources/P50_Tie.md', uuid(3), {
    priority: 50,
    mf_ideal_due: TODAY,
    next_review: TODAY,
    mf_revision: 2,
  });

  const c1 = makeFile(app, 'Cards/C1.md', { type: 'card', status: 'active', priority: 1 }, 'Q:: A\n::A:: B\n');
  const c2 = makeFile(app, 'Cards/C2.md', { type: 'card', status: 'active', priority: 2 }, 'Q:: C\n::A:: D\n');
  const c3 = makeFile(app, 'Cards/C3.md', { type: 'card', status: 'active', priority: 3 }, 'Q:: E\n::A:: F\n');

  plugin.getActiveCardScheduler = () => ({
    id: 'mock-fsrs',
    isReady: () => true,
    listDueCards: async () => [
      { filePath: c1.path },
      { filePath: c2.path },
      { filePath: c3.path },
    ],
    isNoteDue: async () => true,
  });

  const expectedTopicIds = [uuid(1), uuid(2), uuid(3)];

  // 1. mix_cards = false
  plugin.settings.queue.mix_cards = false;
  const poolNoMix = await plugin.buildDuePool({ skipCurrent: false });
  const queueNoMix = plugin.buildInterleavedQueue(poolNoMix, new Date(`${TODAY}T00:00:00`));
  assert.deepEqual(queueNoMix.map(item => item.stableId), expectedTopicIds);
  assert.deepEqual(queueNoMix.map(item => item.rank), [1, 2, 3]);
  assert.deepEqual(queueNoMix.map(item => item.effectiveDue), [TODAY, '2026-08-03', TODAY]);
  assert.deepEqual(queueNoMix.map(item => item.revision), [7, 4, 2]);

  // 2. Every mix ratio preserves exact core topic ID order after filtering cards out.
  plugin.settings.queue.mix_cards = true;
  for (const ratio of ['1:1', '1:3', '2:1', 'topics-first', 'cards-first', '3:2']) {
    plugin.settings.queue.topic_item_ratio = ratio;
    const pool = await plugin.buildDuePool({ skipCurrent: false });
    const mixed = plugin.buildInterleavedQueue(pool, new Date(`${TODAY}T00:00:00`));
    const onlyTopics = mixed.filter(item => item.fm.type !== 'card');
    assert.deepEqual(
      onlyTopics.map(item => item.stableId),
      expectedTopicIds,
      `ratio ${ratio} must preserve core MF-US-1 reading order`,
    );
    assert.deepEqual(onlyTopics.map(item => item.rank), [1, 2, 3]);
    assert.deepEqual(onlyTopics.map(item => item.revision), [7, 4, 2]);
  }
});

test('P1-T1: compareTopicsA62 breaks ties by priority, effectiveDue, createdDate (missing last), then stableId', () => {
  const mk = (id, prio, effDue, created, effPrio = null) => ({
    stableId: id,
    priority: prio,
    effectiveDue: effDue,
    createdDate: created,
    ...(effPrio != null ? { effectivePriority: effPrio } : {}),
  });
  const items = [
    mk('b', 20, '2026-12-01', '2026-10-01', 15),
    mk('a', 20, '2026-12-01', '2026-10-01', 15),
    mk('missing-created', 20, '2026-12-01', null, 15),
    mk('older-created', 20, '2026-12-01', '2026-09-15', 15),
    mk('earlier-due', 20, '2026-11-28', '2026-10-20', 15),
    mk('lower-raw-prio', 15, '2026-12-01', '2026-11-01', 15),
  ];
  const sorted = items.slice().sort((x, y) => compareTopicsA62(x, y, TODAY));
  assert.deepEqual(sorted.map(x => x.stableId), [
    'lower-raw-prio',
    'earlier-due',
    'older-created',
    'a',
    'b',
    'missing-created',
  ]);
});

test('P1-T1: postponing a queued topic +7d skips it across restore, nextElement, _nextSessionTarget, and ReviewView', async t => {
  withFrozenDate(t);
  const { plugin, app } = createPlugin({
    settings: makeSettings({ mf_us1_mode: 'unified', queueConfig: { dailyBudgetMinutes: 60 } }, TODAY),
    today: TODAY,
  });
  plugin._mfUs1IsoToday = () => TODAY;
  plugin.settings.queue.mix_cards = false;

  const t1 = addUnifiedTopic(app, 'Sources/T1.md', uuid(11), { priority: 10 });
  const t2 = addUnifiedTopic(app, 'Sources/T2.md', uuid(12), { priority: 20 });
  const t3 = addUnifiedTopic(app, 'Sources/T3.md', uuid(13), { priority: 30 });

  await plugin.buildSessionQueue({ openFirst: false });
  assert.deepEqual(plugin.settings.session.paths, [t1.path, t2.path, t3.path]);

  // Postpone T2 by 7 days after the session snapshot was built.
  await app.fileManager.processFrontMatter(t2, fm => {
    fm.mf_not_before = '2026-12-08';
    fm.next_review = '2026-12-08';
    fm.mf_revision = 2;
  });

  // 1. readSessionSnapshot skips postponed T2.
  const restored = await plugin.readSessionSnapshot();
  assert.deepEqual(restored.map(r => r.tfile.path), [t1.path, t3.path]);

  // 2. _nextSessionTarget from T1 skips T2 and returns T3 with notice.
  const nextFromT1 = plugin._nextSessionTarget(t1.path);
  assert.equal(nextFromT1.file.path, t3.path);
  assert.match(getNotices(app).join('\n'), /已延期/);

  // 3. nextElement skips T2 and opens T3 instead of T2.
  const opened = [];
  plugin._openLearningFile = async file => { opened.push(file.path); };
  app.activeFile = t1;
  await plugin.nextElement({ fromStart: false });
  assert.deepEqual(opened, [t3.path]);

  // 4. ReviewView skips T2 when advancing past T1.
  const prevDoc = global.document;
  global.document = { createElement: tag => makeRichEl(tag) };
  try {
    const notices = [];
    const { MemoFlowReviewView } = loadReviewView(notices);
    const view = new MemoFlowReviewView({ app });
    view.app = {
      vault: app.vault,
      metadataCache: app.metadataCache,
      workspace: { detachLeavesOfType() {} },
    };
    view.plugin = plugin;
    view.paths = [t1.path, t2.path, t3.path];
    view.index = 1; // pointing at postponed T2
    await view.render();
    assert.equal(view.index, 2, 'ReviewView must skip postponed T2 and land on T3');
    assert.match(notices.join('\n'), /已延期/);
  } finally {
    global.document = prevDoc;
  }
});

test('P1-T1: renamed topic re-resolves by stableId and duplicate mf_id is blocked and skipped', async t => {
  withFrozenDate(t);
  const { plugin, app } = createPlugin({
    settings: makeSettings({ mf_us1_mode: 'unified', queueConfig: { dailyBudgetMinutes: 60 } }, TODAY),
    today: TODAY,
  });
  plugin._mfUs1IsoToday = () => TODAY;
  plugin.settings.queue.mix_cards = false;

  const t1 = addUnifiedTopic(app, 'Sources/Original.md', uuid(21), { priority: 10 });
  const t2 = addUnifiedTopic(app, 'Sources/DupA.md', uuid(22), { priority: 20 });
  const t3 = addUnifiedTopic(app, 'Sources/Clean.md', uuid(23), { priority: 30 });

  await plugin.buildSessionQueue({ openFirst: false });

  // Rename T1 (update identityIndex mapping).
  const oldPath = t1.path;
  const entry = app.vault.entries.get(oldPath);
  app.vault.entries.delete(oldPath);
  t1.path = 'Sources/Renamed.md';
  t1.name = 'Renamed.md';
  t1.basename = 'Renamed';
  app.vault.entries.set(t1.path, entry);
  plugin.identityIndex = {
    getPath: id => (id === uuid(21) ? t1.path : null),
  };

  // Introduce a duplicate note with T2's mf_id.
  addUnifiedTopic(app, 'Sources/DupB.md', uuid(22), { priority: 20 });
  plugin._mfUs1RefreshRows();

  const restored = await plugin.readSessionSnapshot();
  assert.deepEqual(restored.map(r => r.tfile.path), ['Sources/Renamed.md', t3.path]);
});

test('P1-T1: explicit intent (Bases/wikilinks/filter) allows future-due early reading while blocking done/duplicate/non-writable', async t => {
  withFrozenDate(t);
  const { plugin, app } = createPlugin({
    settings: makeSettings({ mf_us1_mode: 'unified', queueConfig: { dailyBudgetMinutes: 60 } }, TODAY),
    today: TODAY,
  });
  plugin._mfUs1IsoToday = () => TODAY;
  plugin._openLearningFile = async () => {};

  const future = addUnifiedTopic(app, 'Sources/Future.md', uuid(31), {
    mf_ideal_due: '2026-12-20',
    mf_not_before: '2026-12-20',
  });
  const done = addUnifiedTopic(app, 'Sources/Done.md', uuid(32), { status: 'done' });
  const legacy = makeFile(app, 'Sources/LegacyUnmigrated.md', { type: 'source', status: 'active' }, '# Legacy\n');
  const dup = addUnifiedTopic(app, 'Sources/Dup1.md', uuid(33));
  addUnifiedTopic(app, 'Sources/Dup2.md', uuid(33));

  // Explicit session includes future-due active topic, blocks done/non-writable/duplicate.
  await plugin.buildSubsetSession([future.path, done.path, legacy.path, dup.path], {
    openFirst: false,
    label: 'Bases 视图',
  });
  assert.deepEqual(plugin.settings.session.paths, [future.path]);
  assert.equal(plugin._sessionRuntime.intent, 'explicit');

  // Restoring explicit session keeps the future-due topic eligible for early reading.
  const restored = await plugin.readSessionSnapshot();
  assert.deepEqual(restored.map(r => r.tfile.path), [future.path]);

  // Daily intent rejects the future-due topic.
  const dailyVerdict = plugin._resolveEligibleSessionCandidate(future.path, { intent: 'daily' });
  assert.equal(dailyVerdict.eligible, false);
  assert.equal(dailyVerdict.reason, 'E_POSTPONED_OR_NOT_DUE');
});

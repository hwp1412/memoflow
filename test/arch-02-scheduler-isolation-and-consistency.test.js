'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const {
  SchedulerRegistry,
  createCardSchedulerRegistry,
  assertCardSchedulerContract,
  REQUIRED_SCHEDULER_METHODS,
  SCHEDULER_IDS,
} = require('../src/cards/index.js');
const { buildModel } = require('../src/data/model.js');
const dateCore = require('../date-core.js');

const ROOT = path.join(__dirname, '..');
const TODAY = new Date();
TODAY.setHours(0, 0, 0, 0);
const TODAY_ISO = dateCore.formatDate(TODAY, 'YYYY-MM-DD');

function createHarness({ engine = 'fsrs', srInstalled = false, mode = 'unified', cards = [], topics = [] } = {}) {
  const notices = [];
  const openedViews = [];
  const executedCommands = [];

  class StubTFile {}
  const stubObsidian = {
    Plugin: class {},
    ItemView: class { constructor(leaf) { this.leaf = leaf; this.contentEl = {}; } },
    Modal: class {},
    FuzzySuggestModal: class { setPlaceholder() {} },
    PluginSettingTab: class {},
    Setting: class {},
    TFile: StubTFile,
    TFolder: class {},
    FileSystemAdapter: class {},
    Menu: class {},
    MarkdownView: class {},
    Notice: class { constructor(msg) { notices.push(String(msg)); } },
    parseYaml: () => ({}),
    normalizePath: value => String(value || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''),
    Platform: { isMobile: false, isDesktop: true, isMobileApp: false },
  };

  const mainPath = path.join(ROOT, 'src', 'main.js');
  const origLoad = Module._load;
  delete require.cache[mainPath];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') return stubObsidian;
    return origLoad.apply(this, arguments);
  };

  let MemoFlowPlugin;
  try {
    MemoFlowPlugin = require(mainPath);
  } finally {
    Module._load = origLoad;
  }

  const plugin = Object.create(MemoFlowPlugin.prototype);
  const filesByPath = new Map();
  const contentByPath = new Map();
  const fmByPath = new Map();
  const rows = [];

  const registerNote = ({ filePath, fm, content, stat = { mtime: 1000, size: content.length } }) => {
    const file = new StubTFile();
    file.path = filePath;
    file.name = filePath.split('/').pop();
    file.basename = file.name.replace(/\.md$/, '');
    file.extension = 'md';
    file.stat = { ...stat };
    filesByPath.set(filePath, file);
    contentByPath.set(filePath, content);
    fmByPath.set(filePath, fm);
    rows.push({ tfile: file, file, fm });
    return file;
  };

  for (const t of topics) registerNote(t);
  for (const c of cards) registerNote(c);

  const commands = srInstalled
    ? {
      'obsidian-spaced-repetition:srs-review-flashcards': { id: 'obsidian-spaced-repetition:srs-review-flashcards' },
      'obsidian-spaced-repetition:srs-review-flashcards-in-note': { id: 'obsidian-spaced-repetition:srs-review-flashcards-in-note' },
    }
    : {};

  let readCount = 0;
  plugin.settings = {
    mf_us1_mode: mode,
    misc: { date_format: 'YYYY-MM-DD' },
    queue: { mix_cards: true },
    cards: { engine, desired_retention: 0.9, leech_threshold: 3 },
    spaced_repetition: { multilineCardSeparator: '?', multilineReversedCardSeparator: '??' },
    paths: {
      sources: 'Sources',
      extracts: 'Extracts',
      cards: 'Cards',
      categories: 'Categories',
      dashboard: 'Dashboard.md',
      review_log: 'Review Log.md',
    },
    fsrs_store: {},
    session: null,
  };
  plugin.cardDueCache = new Map();
  plugin.cardScheduleSignatures = new Map();
  plugin.duePoolCache = null;
  plugin.irCollectionRevision = 1;
  plugin.getIRRows = () => rows;
  plugin.buildTreeIndex = () => ({ pages: [], byName: new Map(), childrenOf: new Map(), roots: [], duplicates: new Set() });
  plugin.saveSettings = async () => {};
  plugin._openReviewView = async (reviewMode, paths) => { openedViews.push({ mode: reviewMode, paths }); };
  plugin.app = {
    vault: {
      getAbstractFileByPath: p => filesByPath.get(p) || null,
      cachedRead: async file => {
        readCount += 1;
        return contentByPath.get(file.path) || '';
      },
    },
    metadataCache: {
      getFileCache: file => (fmByPath.has(file.path) ? { frontmatter: fmByPath.get(file.path) } : null),
    },
    workspace: {
      getActiveFile: () => null,
      getLeavesOfType: () => [],
      getLeaf: () => ({ openFile: async () => {} }),
    },
    commands: {
      commands,
      listCommands: () => Object.values(commands),
      executeCommandById: id => {
        executedCommands.push(id);
        return Boolean(commands[id]);
      },
    },
  };

  return {
    plugin,
    notices,
    openedViews,
    executedCommands,
    filesByPath,
    contentByPath,
    fmByPath,
    getReadCount: () => readCount,
  };
}

test('SchedulerRegistry validates and exposes full CardScheduler contract for both engines', () => {
  const { plugin } = createHarness({ engine: 'fsrs', srInstalled: true });
  const registry = createCardSchedulerRegistry({ plugin });

  const fsrsSched = registry.get('builtin-fsrs');
  const srSched = registry.get('spaced-repetition');
  assert.ok(fsrsSched);
  assert.ok(srSched);
  assert.equal(assertCardSchedulerContract(fsrsSched), true);
  assert.equal(assertCardSchedulerContract(srSched), true);
  for (const method of REQUIRED_SCHEDULER_METHODS) {
    assert.equal(typeof fsrsSched[method], 'function', `builtin-fsrs missing ${method}`);
    assert.equal(typeof srSched[method], 'function', `spaced-repetition missing ${method}`);
  }

  // Legacy aliases map cleanly
  assert.equal(registry.get('fsrs'), fsrsSched);
  assert.equal(registry.get('sr'), srSched);
  assert.equal(registry.getActiveId(), SCHEDULER_IDS.BUILTIN_FSRS);
  assert.equal(registry.getActive(), fsrsSched);

  plugin.settings.cards.engine = 'sr';
  assert.equal(registry.getActiveId(), SCHEDULER_IDS.SPACED_REPETITION);
  assert.equal(registry.getActive(), srSched);

  // Rejects incomplete scheduler objects
  const emptyReg = new SchedulerRegistry();
  assert.throws(() => emptyReg.register({ id: 'broken' }), TypeError);
});

test('BuiltInFsrsScheduler supports stable mf_id::subCardId, legacy fallback, review events, undo, forget, and leeches', async () => {
  const noteMfId = '11111111-1111-4111-8111-111111111111';
  const { plugin, filesByPath } = createHarness({
    engine: 'fsrs',
    srInstalled: false,
    cards: [
      {
        filePath: 'Cards/Stable.md',
        fm: { type: 'card', status: 'active', mf_id: noteMfId, source: '[[Extract A]]' },
        content: '---\ntype: card\nmf_id: 11111111-1111-4111-8111-111111111111\n---\nQ1\n?\nA1\n',
      },
      {
        filePath: 'Cards/Legacy.md',
        fm: { type: 'card', status: 'active', source: '[[Extract B]]' },
        content: '---\ntype: card\n---\nQ2\n?\nA2\n',
      },
    ],
  });

  // Pre-seed legacy path key for Stable.md to test smooth fallback and upgrade
  plugin.settings.fsrs_store['Cards/Stable.md#basic-0'] = {
    state: 'review',
    due: '2026-12-20',
    stability: 4.0,
    difficulty: 5.0,
    elapsedDays: 2,
    scheduledDays: 4,
    reps: 2,
    lapses: 2,
    lastReview: '2026-12-16',
    algorithmVersion: 'fsrs-5.1',
  };

  const registry = plugin.getCardSchedulerRegistry();
  const scheduler = registry.getActive();
  const events = [];
  const unsubscribe = registry.onReviewEvent(evt => events.push(evt));

  const stableUid = `${noteMfId}::basic-0`;
  const stateBefore = scheduler.getCardState(stableUid);
  assert.equal(stateBefore.reps, 2);
  assert.equal(stateBefore.lapses, 2);

  // Preview ratings returns 1..4 deterministically
  const previews = scheduler.previewRatings(stableUid, '2026-12-24');
  assert.ok(previews[1] && previews[2] && previews[3] && previews[4]);

  // Review AGAIN triggers Leech (lapses 2 -> 3), upgrades key to stableUid, and emits ReviewEvent
  const reviewRes = await scheduler.review(stableUid, 'again', {
    file: filesByPath.get('Cards/Stable.md'),
    dateIso: '2026-12-24',
    durationMs: 4200,
  });
  assert.equal(reviewRes.ok, true);
  assert.equal(reviewRes.cardId, stableUid);
  assert.equal(reviewRes.isLeech, true);
  assert.equal(plugin.settings.fsrs_store[stableUid].lapses, 3);
  assert.equal(plugin.settings.fsrs_store['Cards/Stable.md#basic-0'], undefined);

  assert.equal(events.length, 1);
  assert.equal(events[0].schemaVersion, 1);
  assert.equal(events[0].entityKind, 'card');
  assert.equal(events[0].entityId, stableUid);
  assert.equal(events[0].noteId, noteMfId);
  assert.equal(events[0].rating, 'again');
  assert.equal(events[0].durationMs, 4200);
  assert.equal(events[0].scheduler, 'builtin-fsrs');
  assert.equal(events[0].algorithmVersion, 'fsrs-5.1');
  assert.equal(events[0].previousState.lapses, 2);
  assert.equal(events[0].nextState.lapses, 3);
  assert.equal(events[0].undoneByEventId, null);

  // listLeeches resolves stableUid back to Cards/Stable.md
  const leeches = await scheduler.listLeeches({ threshold: 3 });
  assert.equal(leeches.length, 1);
  assert.equal(leeches[0].cardId, stableUid);
  assert.equal(leeches[0].path, 'Cards/Stable.md');
  assert.equal(leeches[0].noteId, noteMfId);
  assert.equal(leeches[0].sourceName, 'Extract A');

  // Undo restores previous state and blocks double-undo
  const undoRes = await scheduler.undoReview(events[0].eventId);
  assert.equal(undoRes.ok, true);
  assert.equal(undoRes.restoredState.lapses, 2);
  assert.equal(scheduler.getCardState(stableUid).lapses, 2);
  const doubleUndo = await scheduler.undoReview(events[0].eventId);
  assert.equal(doubleUndo.ok, false);
  assert.equal(doubleUndo.code, 'E_ALREADY_UNDONE');

  // Undo rejects state conflict if a subsequent review happened
  const r1 = await scheduler.review(stableUid, 'good', { dateIso: '2026-12-24' });
  await scheduler.review(stableUid, 'good', { dateIso: '2026-12-25' });
  const conflict = await scheduler.undoReview(r1.event.eventId);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'E_STATE_CONFLICT');

  // Forget resets card and can be undone
  const forgetRes = await scheduler.forget(stableUid, { dateIso: '2026-12-26' });
  assert.equal(forgetRes.ok, true);
  assert.equal(forgetRes.card.state, 'new');
  assert.equal(forgetRes.card.lapses, 0);
  assert.equal(forgetRes.event.rating, 'forget');
  const undoForget = await scheduler.undoReview(forgetRes.event.eventId);
  assert.equal(undoForget.ok, true);
  assert.equal(scheduler.getCardState(stableUid).state, 'review');

  unsubscribe();
});

test('Dual-engine isolation: when SR is installed and FSRS is selected, SR comments are NEVER read during scheduling', async () => {
  const { plugin, openedViews } = createHarness({
    engine: 'fsrs',
    srInstalled: true, // SR plugin IS installed!
    mode: 'unified',
    cards: [
      {
        filePath: 'Cards/FutureSr.md',
        fm: { type: 'card', status: 'active' },
        // SR comment says due in 2099 (NOT due in SR), but FSRS store has NO entry yet (so NEW = due in FSRS!)
        content: '---\ntype: card\n---\nQuestion?\n?\nAnswer.\n<!--SR:!2099-01-01,365,250-->\n',
      },
      {
        filePath: 'Cards/FutureFsrs.md',
        fm: { type: 'card', status: 'active' },
        // SR comment says overdue in 2020 (due in SR), but FSRS says due in 2099 (NOT due in FSRS!)
        content: '---\ntype: card\n---\nQ2?\n?\nA2.\n<!--SR:!2020-01-01,5,250-->\n',
      },
    ],
  });

  plugin.settings.fsrs_store['Cards/FutureFsrs.md#basic-0'] = {
    state: 'review',
    due: '2099-12-31',
    stability: 100,
    difficulty: 4,
    elapsedDays: 10,
    scheduledDays: 100,
    reps: 5,
    lapses: 0,
    lastReview: TODAY_ISO,
    algorithmVersion: 'fsrs-5.1',
  };

  // 1. Dashboard (buildModel)
  const model = await buildModel({ plugin, today: TODAY });
  assert.equal(model.srReady, true);
  assert.equal(model.cardScheduler.id, 'builtin-fsrs');
  assert.equal(model.counts.cardsDue, 1);

  // 2. Mixed Queue (buildDuePool - Unified)
  const unifiedPool = await plugin.buildDuePool({ skipCurrent: false });
  const unifiedCards = unifiedPool.filter(item => item.fm.type === 'card').map(item => item.tfile.path);
  assert.deepEqual(unifiedCards, ['Cards/FutureSr.md']);

  // 3. Mixed Queue (buildDuePool - Legacy)
  plugin.settings.mf_us1_mode = 'legacy';
  const legacyPool = await plugin.buildDuePool({ skipCurrent: false });
  const legacyCards = legacyPool.filter(item => item.fm.type === 'card').map(item => item.tfile.path);
  assert.deepEqual(legacyCards, ['Cards/FutureSr.md']);

  // 4. Session Snapshot (readSessionSnapshot)
  plugin.settings.mf_us1_mode = 'unified';
  plugin.settings.session = {
    date: TODAY_ISO,
    paths: ['Cards/FutureSr.md', 'Cards/FutureFsrs.md'],
  };
  const snapshot = await plugin.readSessionSnapshot();
  assert.deepEqual(snapshot.map(item => item.tfile.path), ['Cards/FutureSr.md']);

  // 5. Card Review (openCardReview)
  await plugin.openCardReview();
  assert.deepEqual(openedViews, [{ mode: 'cards', paths: ['Cards/FutureSr.md'] }]);

  // 6. CRITICAL ISOLATION ASSERTION: fsrs_store was NOT auto-seeded from <!--SR:!2099-01-01,...-->!
  assert.equal(plugin.settings.fsrs_store['Cards/FutureSr.md#basic-0'], undefined);

  // 7. Only explicit migrateFromLegacy() imports SR comments
  const migrated = await plugin.getActiveCardScheduler().migrateFromLegacy();
  assert.equal(migrated.totalImported, 1);
  assert.equal(plugin.settings.fsrs_store['Cards/FutureSr.md#basic-0'].due, '2099-01-01');
});

test('Consistency across Dashboard, Mixed Queue (Unified & Legacy), Session, and Review when NO SR is installed (FSRS mode)', async () => {
  const { plugin, openedViews } = createHarness({
    engine: 'fsrs',
    srInstalled: false, // NO SR plugin installed!
    mode: 'unified',
    topics: [
      {
        filePath: 'Sources/T1.md',
        fm: {
          type: 'source', status: 'active', priority: 50, interval: 3, a_factor: 1.5, review_count: 1,
          next_review: TODAY_ISO, mf_id: '22222222-2222-4222-8222-222222222222', mf_revision: 1,
          mf_scheduler_version: 1, mf_ideal_due: TODAY_ISO, mf_not_before: null, mf_interval_days: 3, mf_last_event_id: null,
        },
        content: '# Topic 1\n',
      },
    ],
    cards: [
      { filePath: 'Cards/C1.md', fm: { type: 'card', status: 'active' }, content: 'Q1\n?\nA1' },
      { filePath: 'Cards/C2.md', fm: { type: 'card', status: 'active' }, content: '{{c1::Alpha}} and {{c2::Beta}}' },
      { filePath: 'Cards/Done.md', fm: { type: 'card', status: 'done' }, content: 'Done\n?\nCard' },
    ],
  });

  const model = await buildModel({ plugin, today: TODAY });
  const unifiedPool = await plugin.buildDuePool({ skipCurrent: false });
  plugin.settings.mf_us1_mode = 'legacy';
  const legacyPool = await plugin.buildDuePool({ skipCurrent: false });
  plugin.settings.mf_us1_mode = 'unified';
  plugin.settings.session = { date: TODAY_ISO, paths: ['Sources/T1.md', 'Cards/C1.md', 'Cards/C2.md', 'Cards/Done.md'] };
  const snapshot = await plugin.readSessionSnapshot();
  await plugin.openCardReview();

  const unifiedCardPaths = unifiedPool.filter(i => i.fm.type === 'card').map(i => i.tfile.path);
  const legacyCardPaths = legacyPool.filter(i => i.fm.type === 'card').map(i => i.tfile.path);
  const snapshotCardPaths = snapshot.filter(i => i.fm.type === 'card').map(i => i.tfile.path);
  const reviewPaths = openedViews[0].paths;

  assert.equal(model.counts.cardsDue, 2);
  assert.equal(model.counts.cardsDueSubCards, 3); // C1 (1) + C2 (2 cloze)
  assert.equal(unifiedCardPaths.length, 2);
  assert.equal(legacyCardPaths.length, 2);
  assert.equal(snapshotCardPaths.length, 2);
  assert.equal(reviewPaths.length, 2);
  assert.deepEqual(new Set(unifiedCardPaths), new Set(['Cards/C1.md', 'Cards/C2.md']));
  assert.deepEqual(new Set(legacyCardPaths), new Set(unifiedCardPaths));
  assert.deepEqual(new Set(snapshotCardPaths), new Set(unifiedCardPaths));
  assert.deepEqual(new Set(reviewPaths), new Set(unifiedCardPaths));
});

test('Consistency across all 4 surfaces in SR compatibility mode (installed vs missing)', async () => {
  const cards = [
    { filePath: 'Cards/SrDue.md', fm: { type: 'card', status: 'active' }, content: 'Q1\n?\nA1\n<!--SR:!2020-01-01,5,250-->' },
    { filePath: 'Cards/SrNew.md', fm: { type: 'card', status: 'active' }, content: 'Q2\n?\nA2' },
    { filePath: 'Cards/SrFuture.md', fm: { type: 'card', status: 'active' }, content: 'Q3\n?\nA3\n<!--SR:!2099-01-01,30,250-->' },
  ];

  // SR installed + SR mode
  const h1 = createHarness({ engine: 'sr', srInstalled: true, mode: 'unified', cards });
  const m1 = await buildModel({ plugin: h1.plugin, today: TODAY });
  const p1 = await h1.plugin.buildDuePool({ skipCurrent: false });
  h1.plugin.settings.session = { date: TODAY_ISO, paths: cards.map(c => c.filePath) };
  const s1 = await h1.plugin.readSessionSnapshot();
  await h1.plugin.openCardReview();

  assert.equal(m1.cardScheduler.id, 'spaced-repetition');
  assert.equal(m1.counts.cardsDue, 2);
  assert.deepEqual(new Set(p1.map(i => i.tfile.path)), new Set(['Cards/SrDue.md', 'Cards/SrNew.md']));
  assert.deepEqual(new Set(s1.map(i => i.tfile.path)), new Set(['Cards/SrDue.md', 'Cards/SrNew.md']));
  assert.deepEqual(new Set(h1.openedViews[0].paths), new Set(['Cards/SrDue.md', 'Cards/SrNew.md']));

  // SR NOT installed + SR mode
  const h2 = createHarness({ engine: 'sr', srInstalled: false, mode: 'unified', cards });
  const m2 = await buildModel({ plugin: h2.plugin, today: TODAY });
  const p2 = await h2.plugin.buildDuePool({ skipCurrent: false });
  h2.plugin.settings.session = { date: TODAY_ISO, paths: cards.map(c => c.filePath) };
  const s2 = await h2.plugin.readSessionSnapshot();
  await h2.plugin.openCardReview();

  assert.equal(m2.srReady, false);
  assert.equal(m2.counts.cardsDue, 0);
  assert.equal(p2.length, 0);
  assert.equal(s2.length, 0);
  assert.equal(h2.openedViews.length, 0);
  assert.ok(h2.notices.some(n => n.includes('Spaced Repetition')));
});

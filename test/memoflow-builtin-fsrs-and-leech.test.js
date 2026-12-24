'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const fsrs = require('../src/fsrs/index.js');
const { buildModel } = require('../src/data/model.js');

const ROOT = path.join(__dirname, '..');
const SRC_MAIN = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
const REVIEW_CSS = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'review.css'), 'utf8');

test('FSRS-5 engine produces monotonic intervals, grows stability, tracks lapses, and detects leeches', () => {
  const fresh = fsrs.engine.createNewCardState();
  assert.equal(fsrs.engine.isCardDue(fresh, '2026-12-24'), true);

  const previews = fsrs.engine.previewAllRatings(fresh, '2026-12-24');
  assert.equal(previews[1].card.state, 'relearning');
  assert.equal(previews[1].card.lapses, 1);
  assert.equal(previews[1].intervalDays, 1);
  assert.ok(previews[1].card.stability <= previews[2].card.stability);
  assert.ok(previews[2].card.stability <= previews[3].card.stability);
  assert.ok(previews[3].card.stability <= previews[4].card.stability);
  assert.ok(previews[2].intervalDays <= previews[3].intervalDays);
  assert.ok(previews[3].intervalDays < previews[4].intervalDays);

  // Subsequent GOOD reviews grow interval and remain due-aware
  let state = previews[3].card;
  assert.equal(fsrs.engine.isCardDue(state, '2026-12-24'), false);
  const firstInterval = state.scheduledDays;
  const second = fsrs.engine.scheduleCard(state, 3, state.due);
  assert.ok(second.intervalDays > firstInterval);
  assert.equal(second.card.reps, 2);

  // Repeated AGAIN reaches Leech threshold
  let lapsed = second.card;
  let lastResult = null;
  for (let i = 0; i < 8; i++) {
    lastResult = fsrs.engine.scheduleCard(lapsed, 1, '2026-12-24', { leechThreshold: 8 });
    lapsed = lastResult.card;
  }
  assert.equal(lapsed.lapses, 8);
  assert.equal(lastResult.isLeech, true);
  assert.equal(fsrs.engine.formatIntervalLabel(5), '5 天');
  assert.equal(fsrs.engine.formatIntervalLabel(60), '2 个月');
  assert.equal(fsrs.engine.formatIntervalLabel(730), '2 年');
});

test('card-parser parses basic, reverse, numbered C1/C2/C3 cloze, and plain cloze notes', () => {
  const basic = fsrs.parser.parseCardNote('---\ntype: card\n---\n什么是增量阅读？\n?\n分批迭代加工。\n<!--SR:!2026-12-30,6,250-->');
  assert.equal(basic.length, 1);
  assert.equal(basic[0].format, 'basic');
  assert.equal(basic[0].front, '什么是增量阅读？');
  assert.equal(basic[0].back, '分批迭代加工。');

  const rev = fsrs.parser.parseCardNote('Apple\n??\n苹果');
  assert.equal(rev.length, 2);
  assert.equal(rev[0].front, 'Apple');
  assert.equal(rev[1].front, '苹果');

  const cloze = fsrs.parser.parseCardNote('{{c1::主动}} 提问，{{c2::批判::提示}} 思考。');
  assert.equal(cloze.length, 2);
  assert.equal(cloze[0].front, '[...] 提问，批判 思考。');
  assert.equal(cloze[0].back, '**主动** 提问，批判 思考。');
  assert.equal(cloze[1].front, '主动 提问，[提示] 思考。');
  assert.equal(cloze[1].back, '主动 提问，**批判** 思考。');

  const plain = fsrs.parser.parseCardNote('海绵式思维是==被动==吸收。');
  assert.equal(plain.length, 1);
  assert.equal(plain[0].front, '海绵式思维是[...]吸收。');
  assert.equal(plain[0].back, '海绵式思维是**被动**吸收。');
});

test('sr-compat imports SR comments non-destructively and idempotently', () => {
  const content = '---\ntype: card\n---\n{{c1::A}} 和 {{c2::B}}\n<!--SR:!2026-12-30,14,250!2027-01-05,21,270-->';
  const subCards = fsrs.parser.parseCardNote(content);
  const first = fsrs.srCompat.seedFsrsStoreFromNote({ filePath: 'Cards/C1.md', content, subCards, store: {} });
  assert.equal(first.imported, 2);
  assert.equal(first.store['Cards/C1.md#cloze-1'].due, '2026-12-30');
  assert.equal(first.store['Cards/C1.md#cloze-1'].scheduledDays, 14);
  assert.equal(first.store['Cards/C1.md#cloze-2'].due, '2027-01-05');

  // Re-seeding never overwrites existing FSRS entries
  first.store['Cards/C1.md#cloze-1'].reps = 99;
  const second = fsrs.srCompat.seedFsrsStoreFromNote({ filePath: 'Cards/C1.md', content, subCards, store: first.store });
  assert.equal(second.imported, 0);
  assert.equal(second.store['Cards/C1.md#cloze-1'].reps, 99);
});

test('leech collector returns active cards meeting threshold sorted by lapses descending', () => {
  const rows = [
    { tfile: { path: 'Cards/A.md', basename: 'A' }, fm: { type: 'card', source: '[[Extract 1]]', status: 'active' } },
    { tfile: { path: 'Cards/B.md', basename: 'B' }, fm: { type: 'card', source: '[[Extract 2]]', status: 'active' } },
    { tfile: { path: 'Cards/Done.md', basename: 'Done' }, fm: { type: 'card', source: '[[Extract 3]]', status: 'done' } },
  ];
  const leeches = fsrs.leech.collectLeechCards({
    rows,
    threshold: 5,
    fsrsStore: {
      'Cards/A.md#basic-0': { lapses: 5 },
      'Cards/B.md#basic-0': { lapses: 9, lastReview: '2026-12-20' },
      'Cards/Done.md#basic-0': { lapses: 20 },
    },
  });
  assert.deepEqual(leeches.map(l => [l.basename, l.lapses, l.sourceName]), [
    ['B', 9, 'Extract 2'],
    ['A', 5, 'Extract 1'],
  ]);
});

test('src/main.js and buildModel run built-in FSRS without requiring third-party SR plugin', async () => {
  assert.match(SRC_MAIN, /id: 'memoflow-import-sr-fsrs'/);
  assert.match(SRC_MAIN, /id: 'memoflow-review-leeches'/);
  assert.match(REVIEW_CSS, /\.mf-rv-leech-banner/);

  const notices = [];
  const openedViews = [];
  const openedNotes = [];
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
    const parentExtract = { path: 'Extracts/E1.md', basename: 'E1', extension: 'md' };
    const cardFile = { path: 'Cards/C1.md', basename: 'C1', extension: 'md' };
    const cardContent = '---\ntype: card\nsource: "[[E1]]"\n---\n问题？\n?\n答案。\n<!--SR:!2026-12-20,5,250-->';
    const rows = [
      { tfile: parentExtract, fm: { type: 'extract', status: 'active' } },
      { tfile: cardFile, fm: { type: 'card', source: '[[E1]]', status: 'active' } },
    ];

    plugin.settings = {
      misc: { date_format: 'YYYY-MM-DD' },
      cards: { engine: 'fsrs', desired_retention: 0.9, leech_threshold: 2 },
      spaced_repetition: { multilineCardSeparator: '?', multilineReversedCardSeparator: '??' },
      fsrs_store: {},
    };
    plugin.isSpacedRepetitionReady = () => false; // NO SR plugin installed!
    plugin.getIRRows = () => rows;
    plugin.buildTreeIndex = () => ({ pages: [], byName: new Map(), childrenOf: new Map(), roots: [], duplicates: new Set() });
    plugin.saveSettings = async () => {};
    plugin._invalidateIRCollection = () => {};
    plugin._openReviewView = async (mode, paths) => { openedViews.push({ mode, paths }); };
    plugin.app = {
      vault: { cachedRead: async () => cardContent },
      workspace: { getLeaf: () => ({ openFile: async f => openedNotes.push(f.path) }) },
      metadataCache: {
        getFileCache: f => ({ frontmatter: rows.find(r => r.tfile.path === f.path)?.fm }),
        getFirstLinkpathDest: name => (name === 'E1' ? parentExtract : null),
      },
    };

    assert.equal(plugin.isBuiltInFsrsEnabled(), true);

    // Import SR progress non-destructively
    const imported = await plugin.importSrProgressToFsrs();
    assert.equal(imported.totalImported, 1);
    assert.equal(plugin.settings.fsrs_store['Cards/C1.md#basic-0'].due, '2026-12-20');

    // buildModel reports cardsDue = 1 even with no SR plugin installed
    const model = await buildModel({ plugin, today: new Date(2026, 11, 24) });
    assert.equal(model.srReady, true);
    assert.equal(model.counts.cardsDue, 1);

    // openCardReview launches MemoFlowReviewView with built-in FSRS
    await plugin.openCardReview();
    assert.deepEqual(openedViews, [{ mode: 'cards', paths: ['Cards/C1.md'] }]);

    // Grading AGAIN twice triggers Leech detection and openCardSourceNote opens parent extract
    await plugin.gradeFsrsSubCard(cardFile, 'Cards/C1.md#basic-0', 1, '2026-12-24');
    const second = await plugin.gradeFsrsSubCard(cardFile, 'Cards/C1.md#basic-0', 1, '2026-12-24');
    assert.equal(second.isLeech, true);
    const leeches = await plugin.openLeechReview();
    assert.equal(leeches.length, 1);
    await plugin.openCardSourceNote(cardFile);
    assert.deepEqual(openedNotes, ['Extracts/E1.md']);

    // Switching back to SR compatibility restores legacy SR guard
    plugin.settings.cards.engine = 'sr';
    assert.equal(plugin.isBuiltInFsrsEnabled(), false);
    assert.equal(await plugin.openCardReview(), undefined);
    assert.ok(notices.some(m => m.includes('需要先安装并启用 Spaced Repetition')));
  } finally {
    Module._load = origLoad;
    delete require.cache[mainPath];
  }
});

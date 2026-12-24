'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const { createCardSchedulerRegistry, CardDueScanner } = require('../src/cards/index.js');
const { buildModel } = require('../src/data/model.js');
const dateCore = require('../date-core.js');

const ROOT = path.join(__dirname, '..');
const TODAY = new Date();
TODAY.setHours(0, 0, 0, 0);
const TODAY_ISO = dateCore.formatDate(TODAY, 'YYYY-MM-DD');

function buildLargePlugin({ totalCards, dueCount, engine = 'fsrs', srInstalled = false, asyncDelay = false }) {
  const openedViews = [];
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
    Notice: class {},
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
  const rows = [];
  const filesByPath = new Map();
  const contentByPath = new Map();
  const fmByPath = new Map();
  const fsrsStore = {};

  for (let i = 0; i < totalCards; i++) {
    const filePath = `Cards/Card-${String(i).padStart(5, '0')}.md`;
    const isDue = i < dueCount;
    const content = isDue
      ? `---\ntype: card\n---\nQuestion ${i}\n?\nAnswer ${i}\n<!--SR:!2020-01-01,5,250-->\n`
      : `---\ntype: card\n---\nQuestion ${i}\n?\nAnswer ${i}\n<!--SR:!2099-01-01,50,250-->\n`;
    const fm = { type: 'card', status: 'active' };
    const file = new StubTFile();
    file.path = filePath;
    file.name = `Card-${String(i).padStart(5, '0')}.md`;
    file.basename = `Card-${String(i).padStart(5, '0')}`;
    file.extension = 'md';
    file.stat = { mtime: 1700000000 + i, size: content.length };

    filesByPath.set(filePath, file);
    contentByPath.set(filePath, content);
    fmByPath.set(filePath, fm);
    rows.push({ tfile: file, file, fm });

    if (!isDue) {
      fsrsStore[`${filePath}#basic-0`] = {
        state: 'review',
        due: '2099-01-01',
        stability: 50,
        difficulty: 5,
        elapsedDays: 10,
        scheduledDays: 50,
        reps: 3,
        lapses: 0,
        lastReview: TODAY_ISO,
        algorithmVersion: 'fsrs-5.1',
      };
    }
  }

  let activeReads = 0;
  let peakReads = 0;
  let totalReads = 0;

  const commands = srInstalled
    ? {
      'obsidian-spaced-repetition:srs-review-flashcards': { id: 'obsidian-spaced-repetition:srs-review-flashcards' },
      'obsidian-spaced-repetition:srs-review-flashcards-in-note': { id: 'obsidian-spaced-repetition:srs-review-flashcards-in-note' },
    }
    : {};

  plugin.settings = {
    mf_us1_mode: 'unified',
    misc: { date_format: 'YYYY-MM-DD' },
    queue: { mix_cards: true },
    cards: { engine, desired_retention: 0.9, leech_threshold: 8 },
    spaced_repetition: { multilineCardSeparator: '?', multilineReversedCardSeparator: '??' },
    paths: {
      sources: 'Sources',
      extracts: 'Extracts',
      cards: 'Cards',
      categories: 'Categories',
      dashboard: 'Dashboard.md',
      review_log: 'Review Log.md',
    },
    fsrs_store: fsrsStore,
  };
  plugin.cardDueCache = new Map();
  plugin.cardScheduleSignatures = new Map();
  plugin.duePoolCache = null;
  plugin.irCollectionRevision = 1;
  plugin.getIRRows = () => rows;
  plugin.buildTreeIndex = () => ({ pages: [], byName: new Map(), childrenOf: new Map(), roots: [], duplicates: new Set() });
  plugin.saveSettings = async () => {};
  plugin._openReviewView = async (mode, paths) => { openedViews.push({ mode, paths }); };
  plugin.app = {
    vault: {
      getAbstractFileByPath: p => filesByPath.get(p) || null,
      cachedRead: async file => {
        activeReads += 1;
        totalReads += 1;
        if (activeReads > peakReads) peakReads = activeReads;
        if (asyncDelay) await new Promise(resolve => setImmediate(resolve));
        const text = contentByPath.get(file.path) || '';
        activeReads -= 1;
        return text;
      },
    },
    metadataCache: {
      getFileCache: file => (fmByPath.has(file.path) ? { frontmatter: fmByPath.get(file.path) } : null),
    },
    workspace: { getActiveFile: () => null, getLeavesOfType: () => [] },
    commands: { commands, listCommands: () => Object.values(commands) },
  };

  return {
    plugin,
    rows,
    openedViews,
    getMetrics: () => ({ peakReads, totalReads }),
    resetReads: () => { totalReads = 0; peakReads = 0; },
  };
}

test('1,000 cards: zero .slice(0, 500) truncation across Dashboard, Mixed Queue, and Card Review + bounded concurrency & incremental cache', async () => {
  const harness = buildLargePlugin({ totalCards: 1000, dueCount: 1000, engine: 'fsrs', asyncDelay: true });
  const { plugin, rows, openedViews, getMetrics, resetReads } = harness;

  // Cold scan via buildModel
  const model = await buildModel({ plugin, today: TODAY });
  assert.equal(model.counts.cardsDue, 1000);
  const coldMetrics = getMetrics();
  assert.equal(coldMetrics.totalReads, 1000);
  assert.ok(coldMetrics.peakReads <= 8, `expected bounded concurrency <= 8, observed ${coldMetrics.peakReads}`);

  // Warm scans via buildDuePool and openCardReview hit mtime/size cache (0 extra vault reads!)
  resetReads();
  const pool = await plugin.buildDuePool({ skipCurrent: false });
  assert.equal(pool.length, 1000);
  await plugin.openCardReview();
  assert.equal(openedViews.length, 1);
  assert.equal(openedViews[0].paths.length, 1000);
  assert.equal(getMetrics().totalReads, 0, 'mtime/size cache should serve unchanged 1,000 cards with 0 vault reads');

  // Mutating mtime of exactly 1 file causes only 1 re-read
  rows[42].tfile.stat.mtime += 999;
  const dueAgain = await plugin.getActiveCardScheduler().listDueCards(TODAY_ISO);
  assert.equal(dueAgain.length, 1000);
  assert.equal(getMetrics().totalReads, 1, 'only the single modified file should be re-read');
});

test('5,000 cards: exact due count with zero truncation in Built-in FSRS and 1,000 cards in SR mode', async () => {
  const large = buildLargePlugin({ totalCards: 5000, dueCount: 3250, engine: 'fsrs', asyncDelay: false });
  const model = await buildModel({ plugin: large.plugin, today: TODAY });
  assert.equal(model.counts.cardsDue, 3250);

  const pool = await large.plugin.buildDuePool({ skipCurrent: false });
  assert.equal(pool.length, 3250);

  await large.plugin.openCardReview();
  assert.equal(large.openedViews[0].paths.length, 3250);

  // Also verify SR compatibility mode handles >500 cards without truncation
  const srLarge = buildLargePlugin({ totalCards: 1000, dueCount: 750, engine: 'sr', srInstalled: true, asyncDelay: false });
  const srModel = await buildModel({ plugin: srLarge.plugin, today: TODAY });
  assert.equal(srModel.counts.cardsDue, 750);
  await srLarge.plugin.openCardReview();
  assert.equal(srLarge.openedViews[0].paths.length, 750);
});

test('Static audit: no business-level .slice(0, 500) card truncation remains', () => {
  const filesToCheck = [
    'src/data/model.js',
    'src/cards/due-scanner.js',
    'src/cards/builtin-fsrs-scheduler.js',
    'src/cards/sr-scheduler.js',
    'src/cards/registry.js',
    'src/views/review-view.js',
    'src/views/settings-tab.js',
    'main.js',
  ];
  for (const rel of filesToCheck) {
    const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(/\.slice\(\s*0\s*,\s*500\s*\)/.test(source), false, `unexpected .slice(0, 500) found in ${rel}`);
  }
  const srcMain = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
  const openCardReviewStart = srcMain.indexOf('async openCardReview()');
  const openCardReviewEnd = srcMain.indexOf('async openPriorityDialog', openCardReviewStart);
  assert.ok(openCardReviewStart > 0 && openCardReviewEnd > openCardReviewStart);
  assert.equal(
    /\.slice\(\s*0\s*,\s*500\s*\)/.test(srcMain.slice(openCardReviewStart, openCardReviewEnd)),
    false,
    'openCardReview must not truncate at 500',
  );

  // CardDueScanner default concurrency is 8
  const scanner = new CardDueScanner();
  assert.equal(scanner.concurrency, 8);
});

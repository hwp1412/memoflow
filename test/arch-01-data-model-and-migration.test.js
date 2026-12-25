'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const {
  UUID_V4_RE,
  normalizeVaultPath,
  generateUuidV4,
  generateSubCardId,
  formatCardUid,
  parseCardUid,
  isStableCardUid,
  EntityIdentityIndex,
  createIdentityIndexBridge,
} = require('../src/data/identity-index.js');
const cardParser = require('../src/fsrs/card-parser.js');
const srCompat = require('../src/fsrs/sr-compat.js');
const cardData = require('../src/data/card.js');
const {
  parseFrontmatter,
  mergeFrontmatter,
  assertAddOnly,
} = require('../src/scheduling/migration-frontmatter.js');
const { previewMigration } = require('../src/scheduling/migration-plan.js');
const { planTopicCreation } = require('../src/integration/topic-creation-host.js');
const cardMigration = require('../src/data/card-migration.js');
const vaultMigration = require('../src/data/vault-migration.js');

const ROOT = path.join(__dirname, '..');

function makeUuid(n) {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function loadWithMockObsidian(modulePath, customObsidian = {}) {
  const notices = [];
  const stubObsidian = {
    Plugin: class {},
    ItemView: class { constructor(leaf) { this.leaf = leaf; this.contentEl = {}; } },
    Modal: class {},
    FuzzySuggestModal: class { setPlaceholder() {} },
    PluginSettingTab: class {},
    Setting: class {},
    TFile: class {},
    TFolder: class {},
    FileSystemAdapter: class {},
    Menu: class {},
    MarkdownView: class {},
    Notice: class { constructor(msg) { notices.push(String(msg)); } },
    parseYaml: () => ({}),
    normalizePath: p => String(p || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, ''),
    setIcon: () => {},
    MarkdownRenderer: { render: async () => {} },
    Platform: { isMobile: false, isDesktop: true, isMobileApp: false },
    ...customObsidian,
  };
  const origLoad = Module._load;
  delete require.cache[modulePath];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') return stubObsidian;
    return origLoad.apply(this, arguments);
  };
  try {
    const loaded = require(modulePath);
    return { loaded, notices, stubObsidian };
  } finally {
    Module._load = origLoad;
    delete require.cache[modulePath];
  }
}

// ===========================================================================
// 1. Stable IDs for Source / Extract / Card (Unified Data Contract)
// ===========================================================================

test('ARCH-01: new Source, Extract, and Card notes receive stable lowercase UUIDv4 IDs without duplicate mf_kind/mf_priority/mf_source_id fields', async () => {
  // Source & Extract via MF-US-1 creation planner
  const srcPlan = planTopicCreation({ requestId: 'arch01-src-1', kind: 'source', priority: 30, today: '2026-12-24' });
  assert.match(srcPlan.topic.mf_id, UUID_V4_RE);
  assert.equal(srcPlan.topic.mf_parent_id, null);
  assert.equal('mf_kind' in srcPlan.topic, false);
  assert.equal('mf_priority' in srcPlan.topic, false);
  assert.equal('mf_source_id' in srcPlan.topic, false);

  const extPlan = planTopicCreation({
    requestId: 'arch01-ext-1',
    kind: 'extract',
    priority: 30,
    parentId: srcPlan.topic.mf_id,
    rootId: srcPlan.topic.mf_id,
    today: '2026-12-24',
  });
  assert.match(extPlan.topic.mf_id, UUID_V4_RE);
  assert.equal(extPlan.topic.mf_parent_id, srcPlan.topic.mf_id);
  assert.equal(extPlan.topic.mf_root_id, srcPlan.topic.mf_id);

  // Card via main.js _createSpacedRepetitionCard
  const { loaded: BasePlugin, stubObsidian } = loadWithMockObsidian(path.join(ROOT, 'main.js'));
  const files = new Map();
  const rootFolder = Object.assign(new stubObsidian.TFolder(), { path: '', children: [] });
  const cardsFolder = Object.assign(new stubObsidian.TFolder(), { path: 'Cards', name: 'Cards', children: [] });
  rootFolder.children.push(cardsFolder);

  const parentExtract = Object.assign(new stubObsidian.TFile(), {
    path: 'Extracts/Ext1.md',
    basename: 'Ext1',
    extension: 'md',
  });
  const parentFm = {
    type: 'extract',
    mf_id: extPlan.topic.mf_id,
    mf_parent_id: srcPlan.topic.mf_id,
    mf_root_id: srcPlan.topic.mf_id,
  };

  const plugin = Object.create(BasePlugin.prototype);
  plugin.settings = {
    folders: { cards: 'Cards' },
    spaced_repetition: { flashcardTag: 'flashcards/incremental-reading' },
    misc: { date_format: 'YYYY-MM-DD' },
  };
  plugin.app = {
    vault: {
      getAbstractFileByPath: p => (p === 'Cards' ? cardsFolder : files.get(p) || null),
      createFolder: async () => {},
      create: async (p, content) => {
        const f = Object.assign(new stubObsidian.TFile(), {
          path: p,
          basename: p.split('/').pop().replace(/\.md$/, ''),
          extension: 'md',
          content,
        });
        files.set(p, f);
        cardsFolder.children.push(f);
        return f;
      },
    },
    metadataCache: {
      getFileCache: f => (f === parentExtract ? { frontmatter: parentFm } : null),
    },
  };

  const created = await plugin._createSpacedRepetitionCard(parentExtract, {
    format: 'basic',
    question: '什么是稳定 ID？',
    answer: '跨重命名和移动不变的 UUID。',
  });

  assert.match(created.mfId, UUID_V4_RE);
  assert.match(created.anchorId, /^[0-9a-f]{8}$/);
  assert.match(created.file.content, new RegExp(`^mf_id: ${created.mfId}$`, 'm'));
  assert.match(created.file.content, new RegExp(`^mf_parent_id: ${extPlan.topic.mf_id}$`, 'm'));
  assert.match(created.file.content, new RegExp(`^mf_root_id: ${srcPlan.topic.mf_id}$`, 'm'));
  assert.match(created.file.content, new RegExp(`<!--mf-cid:${created.anchorId}-->`));
  assert.doesNotMatch(created.file.content, /mf_kind:|mf_priority:|mf_source_id:/);
  assert.doesNotMatch(created.file.content, /mf_ideal_due:|mf_revision:|mf_interval_days:/);

  // Parsed back cleanly with stable cardUid
  const parsed = cardParser.parseCardNoteWithDiagnostics(created.file.content);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.noteMfId, created.mfId);
  assert.equal(parsed.cards.length, 1);
  assert.equal(parsed.cards[0].subCardId, created.anchorId);
  assert.equal(
    cardData.buildCardUid(parsed.noteMfId, parsed.cards[0].subCardId),
    `${created.mfId}::${created.anchorId}`,
  );
});

// ===========================================================================
// 2. EntityIdentityIndex: bidirectional lookup, rename/move, delete & orphan cleanup
// ===========================================================================

test('ARCH-01: EntityIdentityIndex normalizes paths, preserves progress on rename/move, marks orphans on delete, and safely cleans orphans', () => {
  const idx = new EntityIdentityIndex();
  const noteId = generateUuidV4();
  assert.match(noteId, UUID_V4_RE);
  assert.equal(normalizeVaultPath('\\Cards//Sub\\Card 1.md/'), 'Cards/Sub/Card 1.md');

  const reg = idx.register({ id: noteId.toUpperCase(), path: 'Cards\\Note A.md', type: 'card' });
  assert.equal(reg.ok, true);
  assert.equal(idx.getPath(noteId), 'Cards/Note A.md');
  assert.equal(idx.getId('Cards//Note A.md'), noteId);

  // Duplicate ID on a different path is refused without silently hijacking
  const dup = idx.register({ id: noteId, path: 'Cards/Copy.md', type: 'card' });
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'E_DUPLICATE_ID');
  assert.equal(idx.getPath(noteId), 'Cards/Note A.md');

  // FSRS store has BOTH a stable cardUid and a legacy path-keyed entry
  const stableUid = formatCardUid(noteId, 'a1b2c3d4');
  assert.equal(isStableCardUid(stableUid), true);
  assert.deepEqual(parseCardUid(stableUid), {
    kind: 'stable',
    noteMfId: noteId,
    subCardId: 'a1b2c3d4',
    cardUid: stableUid,
  });

  const store = {
    [stableUid]: { state: 'review', stability: 18.5, difficulty: 4.2, reps: 7, lapses: 1, due: '2027-01-10' },
    'Cards/Legacy.md#basic-0': { state: 'review', stability: 9.0, difficulty: 5.0, reps: 4, lapses: 0, due: '2027-01-03' },
  };

  // Rename/move of stable card note updates ONLY path mapping and NEVER resets progress
  const moveRes = idx.handleRename('Cards/Note A.md', 'Archive/2026/Renamed Note A.md', { fsrsStore: store });
  assert.equal(moveRes.renamed, true);
  assert.equal(moveRes.resetProgress, false);
  assert.equal(idx.getPath(noteId), 'Archive/2026/Renamed Note A.md');
  assert.equal(idx.getId('Archive/2026/Renamed Note A.md'), noteId);
  assert.equal(idx.getId('Cards/Note A.md'), null);
  assert.equal(store[stableUid].stability, 18.5);
  assert.equal(store[stableUid].reps, 7);

  // Rename/move of legacy unmigrated note remaps key without losing progress
  const legacyMove = idx.handleRename('Cards/Legacy.md', 'Cards/Moved/Legacy2.md', { fsrsStore: store });
  assert.equal(legacyMove.remappedLegacyKeys, 1);
  assert.equal(store['Cards/Legacy.md#basic-0'], undefined);
  assert.equal(store['Cards/Moved/Legacy2.md#basic-0'].stability, 9.0);
  assert.equal(store['Cards/Moved/Legacy2.md#basic-0'].reps, 4);

  // Delete marks orphanedAt on index AND store without destroying data immediately
  const delTime = '2026-12-20T10:00:00.000Z';
  const delRes = idx.handleDelete('Archive/2026/Renamed Note A.md', { fsrsStore: store, now: delTime });
  assert.equal(delRes.deleted, true);
  assert.equal(delRes.id, noteId);
  assert.equal(idx.getPath(noteId), null);
  assert.equal(idx.getOrphans().length, 1);
  assert.equal(idx.getOrphans()[0].orphanedAt, delTime);
  assert.equal(store[stableUid].orphanedAt, delTime);
  assert.equal(store[stableUid].reps, 7);

  // Safe orphan cleanup: minAgeMs protects recent deletions; dryRun previews without mutating
  const tooYoung = idx.cleanupOrphanedStoreEntries(store, {
    activePaths: ['Cards/Moved/Legacy2.md'],
    activeIds: [],
    minAgeMs: 7 * 86400_000,
    nowMs: Date.parse('2026-12-21T10:00:00.000Z'),
  });
  assert.equal(tooYoung.removedCount, 0);

  const dryRun = idx.cleanupOrphanedStoreEntries(store, {
    activePaths: ['Cards/Moved/Legacy2.md'],
    activeIds: [],
    dryRun: true,
    minAgeMs: 24 * 3600_000,
    nowMs: Date.parse('2026-12-25T10:00:00.000Z'),
  });
  assert.equal(dryRun.removedCount, 1);
  assert.deepEqual(dryRun.removedKeys, [stableUid]);
  assert.ok(dryRun.store[stableUid], 'dryRun must not remove entry');

  const cleaned = idx.cleanupOrphanedStoreEntries(store, {
    activePaths: ['Cards/Moved/Legacy2.md'],
    activeIds: [],
    dryRun: false,
    minAgeMs: 24 * 3600_000,
    nowMs: Date.parse('2026-12-25T10:00:00.000Z'),
  });
  assert.equal(cleaned.removedCount, 1);
  assert.equal(cleaned.store[stableUid], undefined);
  assert.ok(cleaned.store['Cards/Moved/Legacy2.md#basic-0']);
  assert.equal(cleaned.removedEntries[stableUid].reps, 7, 'snapshot keeps removed state for recovery');
  assert.equal(idx.getOrphans().length, 0);
});

// ===========================================================================
// 3. Reordering sub-cards NEVER swaps state (anchor stability)
// ===========================================================================

test('ARCH-01: reordering sub-cards in a multi-card note preserves cardUid binding without swapping FSRS state', () => {
  const noteMfId = makeUuid(101);
  const originalNote = [
    '---',
    'type: card',
    `mf_id: ${noteMfId}`,
    '---',
    '<!--mf-cid:aaaa1111-->',
    '问题 A',
    '?',
    '答案 A',
    '',
    '<!--mf-cid:bbbb2222-->',
    '问题 B',
    '?',
    '答案 B',
    '',
    '单项 C :: 回答 C <!--mf-cid:cccc3333-->',
    '双向 D ::: 回答 D <!--mf-cid:dddd4444-->',
    '挖空 {{c1::甲}} 与 {{c2::乙}} <!--mf-cid:eeee5555-->',
  ].join('\n');

  const parsed1 = cardParser.parseCardNoteWithDiagnostics(originalNote);
  assert.equal(parsed1.ok, true);
  assert.equal(parsed1.cards.length, 7);

  const fsrsStore = {};
  for (let i = 0; i < parsed1.cards.length; i += 1) {
    const c = parsed1.cards[i];
    const uid = cardData.buildCardUid(noteMfId, c.subCardId);
    fsrsStore[uid] = { reps: (i + 1) * 10, frontSnapshot: c.front };
  }

  // Reorder every block completely!
  const reorderedNote = [
    '---',
    'type: card',
    `mf_id: ${noteMfId}`,
    '---',
    '挖空 {{c1::甲}} 与 {{c2::乙}} <!--mf-cid:eeee5555-->',
    '',
    '双向 D ::: 回答 D <!--mf-cid:dddd4444-->',
    '单项 C :: 回答 C <!--mf-cid:cccc3333-->',
    '',
    '<!--mf-cid:bbbb2222-->',
    '问题 B',
    '?',
    '答案 B',
    '',
    '<!--mf-cid:aaaa1111-->',
    '问题 A',
    '?',
    '答案 A',
  ].join('\n');

  const parsed2 = cardParser.parseCardNoteWithDiagnostics(reorderedNote);
  assert.equal(parsed2.ok, true);
  assert.equal(parsed2.cards.length, 7);

  for (const card of parsed2.cards) {
    const lookup = cardData.readCardStateFromStore(fsrsStore, {
      noteMfId,
      filePath: 'Cards/Multi.md',
      subCard: card,
    });
    assert.equal(lookup.found, true, `state should be found for ${card.front}`);
    assert.equal(lookup.isLegacyMatch, false);
    assert.equal(lookup.state.frontSnapshot, card.front, 'state must stay bound to the exact same sub-card after reorder');
  }
});

// ===========================================================================
// 4. All 7+ card syntaxes + structured diagnostics (NO silent whole-body front)
// ===========================================================================

test('ARCH-01: card-parser supports all 7+ card syntaxes and emits structured diagnostics instead of silent whole-body fallback', () => {
  // (1) Single-line ::
  const sl = cardParser.parseCardNoteWithDiagnostics('---\ntype: card\n---\n法国首都 :: 巴黎');
  assert.equal(sl.ok, true);
  assert.equal(sl.cards.length, 1);
  assert.equal(sl.cards[0].syntax, 'single-line');
  assert.equal(sl.cards[0].front, '法国首都');
  assert.equal(sl.cards[0].back, '巴黎');

  // (2) Single-line reverse :::
  const slRev = cardParser.parseCardNoteWithDiagnostics('Apple ::: 苹果');
  assert.equal(slRev.ok, true);
  assert.equal(slRev.cards.length, 2);
  assert.equal(slRev.cards[0].syntax, 'single-line-reverse');
  assert.equal(slRev.cards[0].front, 'Apple');
  assert.equal(slRev.cards[0].back, '苹果');
  assert.equal(slRev.cards[1].front, '苹果');
  assert.equal(slRev.cards[1].back, 'Apple');

  // (3) Multiline ? (including code block with :: inside answer — must NOT split!)
  const ml = cardParser.parseCardNoteWithDiagnostics([
    'C++ 如何输出？',
    '?',
    '```cpp',
    'std::cout << "hi";',
    '```',
  ].join('\n'));
  assert.equal(ml.ok, true);
  assert.equal(ml.cards.length, 1);
  assert.equal(ml.cards[0].syntax, 'multiline');
  assert.ok(ml.cards[0].back.includes('std::cout'));

  // (4) Multiline reverse ??
  const mlRev = cardParser.parseCardNoteWithDiagnostics('HTTP 404\n??\nNot Found');
  assert.equal(mlRev.ok, true);
  assert.equal(mlRev.cards.length, 2);
  assert.equal(mlRev.cards[0].syntax, 'multiline-reverse');

  // (5) Multiple Q&A cards in one note
  const multi = cardParser.parseCardNoteWithDiagnostics([
    '# 章节复习',
    'Q1',
    '?',
    'A1',
    '',
    'Q2',
    '?',
    'A2',
    '',
    'Q3 :: A3',
  ].join('\n'));
  assert.equal(multi.ok, true);
  assert.equal(multi.cards.length, 3);
  assert.deepEqual(multi.cards.map(c => [c.front, c.back]), [
    ['Q1', 'A1'],
    ['Q2', 'A2'],
    ['Q3', 'A3'],
  ]);

  // (6) Cloze (==...== and {{c1::...}})
  const clozeAnki = cardParser.parseCardNoteWithDiagnostics('{{c1::增量阅读}}结合{{c2::间隔重复::SRS}}。');
  assert.equal(clozeAnki.ok, true);
  assert.equal(clozeAnki.cards.length, 2);
  assert.equal(clozeAnki.cards[0].front, '[...]结合间隔重复。');
  assert.equal(clozeAnki.cards[1].front, '增量阅读结合[SRS]。');

  const clozePlain = cardParser.parseCardNoteWithDiagnostics('记忆曲线由==艾宾浩斯==提出。');
  assert.equal(clozePlain.ok, true);
  assert.equal(clozePlain.cards.length, 1);
  assert.equal(clozePlain.cards[0].front, '记忆曲线由[...]提出。');

  // (7a) Legacy IR Basic card (> [!answer]- Answer)
  const legacyBasic = cardParser.parseCardNoteWithDiagnostics([
    '---',
    'type: card',
    'card_format: basic',
    '---',
    '<div style="height: 90vh;"></div>',
    '<!--ir-card-body-->',
    '什么是主动回忆？',
    '',
    '> [!answer]- Answer',
    '> 主动从记忆中提取答案。',
  ].join('\n'));
  assert.equal(legacyBasic.ok, true);
  assert.equal(legacyBasic.isLegacyIrCard, true);
  assert.equal(legacyBasic.cards.length, 1);
  assert.equal(legacyBasic.cards[0].syntax, 'legacy-ir-basic');
  assert.equal(legacyBasic.cards[0].front, '什么是主动回忆？');
  assert.equal(legacyBasic.cards[0].back, '主动从记忆中提取答案。');
  assert.ok(legacyBasic.diagnostics.some(d => d.code === 'LEGACY_IR_CARD_DETECTED'));

  // (7b) Legacy IR Occlusion card
  const legacyOcc = cardParser.parseCardNoteWithDiagnostics([
    '---',
    'type: card',
    'card_format: occlusion',
    'occlusion_image: brain.png',
    '---',
    '辨认海马体位置',
  ].join('\n'));
  assert.equal(legacyOcc.ok, true);
  assert.equal(legacyOcc.cards[0].syntax, 'legacy-ir-occlusion');
  assert.equal(legacyOcc.cards[0].back, '![[brain.png]]');

  // (8) External Spaced Repetition card (#flashcards + multiline/inline SR comments)
  const extSr = cardParser.parseCardNoteWithDiagnostics([
    '#flashcards/history',
    '',
    '工业革命始于哪里？ :: 英国 <!--SR:!2026-12-30,12,250-->',
    '',
    '文艺复兴发源于==意大利==。',
    '<!--SR:!2027-01-04,20,270-->',
  ].join('\n'));
  assert.equal(extSr.ok, true);
  assert.equal(extSr.hasExternalSrComments, true);
  assert.equal(extSr.cards.length, 2);
  assert.equal(extSr.cards[0].srEntries[0].due, '2026-12-30');
  assert.equal(extSr.cards[1].srEntries[0].due, '2027-01-04');

  // (9) FORBIDDEN silent fallback: unrecognized plain prose MUST return [] + diagnostic!
  const unrecognized = cardParser.parseCardNoteWithDiagnostics([
    '---',
    'type: card',
    '---',
    '这是一段普通摘录正文，忘记写任何卡片分隔符或挖空语法。',
  ].join('\n'));
  assert.equal(unrecognized.ok, false);
  assert.equal(unrecognized.cards.length, 0);
  assert.ok(unrecognized.diagnostics.some(d => d.severity === 'error' && d.code === 'UNRECOGNIZED_CARD_SYNTAX'));
  // Backward-compatible parseCardNote also refuses to fabricate a card
  assert.deepEqual(cardParser.parseCardNote('这是一段没有分隔符的普通文字。'), []);

  // (10) Empty body, missing front/back, duplicate anchors diagnostics
  const empty = cardParser.parseCardNoteWithDiagnostics('---\ntype: card\n---\n#flashcards/empty\n');
  assert.equal(empty.cards.length, 0);
  assert.ok(empty.diagnostics.some(d => d.code === 'EMPTY_CARD_BODY'));

  const missingBack = cardParser.parseCardNoteWithDiagnostics('只有问题\n?\n');
  assert.equal(missingBack.cards.length, 0);
  assert.ok(missingBack.diagnostics.some(d => d.code === 'MISSING_CARD_BACK'));

  const dupAnchor = cardParser.parseCardNoteWithDiagnostics('A :: 1 <!--mf-cid:deadbeef-->\nB :: 2 <!--mf-cid:deadbeef-->');
  assert.equal(dupAnchor.cards.length, 2);
  assert.notEqual(dupAnchor.cards[0].subCardId, dupAnchor.cards[1].subCardId);
  assert.ok(dupAnchor.diagnostics.some(d => d.code === 'DUPLICATE_SUBCARD_ID'));
});

// ===========================================================================
// 5. sr-compat & card.js: stable cardUid + legacy `${filePath}#${key}` compat
// ===========================================================================

test('ARCH-01: sr-compat prefers stable cardUid when mf_id exists and falls back safely to legacy path keys', () => {
  const noteMfId = makeUuid(202);
  const contentWithId = [
    '---',
    'type: card',
    `mf_id: ${noteMfId}`,
    '---',
    '{{c1::A}} 和 {{c2::B}}',
    '<!--mf-cid:11223344-->',
    '<!--SR:!2026-12-30,10,250!2027-01-05,20,270-->',
  ].join('\n');

  const subCards = cardParser.parseCardNote(contentWithId);
  const seeded = srCompat.seedFsrsStoreFromNote({
    filePath: 'Cards/Stable.md',
    content: contentWithId,
    subCards,
    store: {},
  });
  assert.equal(seeded.imported, 2);
  assert.equal(seeded.store[`${noteMfId}::11223344-c1`].due, '2026-12-30');
  assert.equal(seeded.store[`${noteMfId}::11223344-c2`].due, '2027-01-05');

  // If legacy path key already exists, seedFsrsStoreFromNote does NOT duplicate or overwrite
  const withLegacy = { 'Cards/Stable.md#cloze-1': { reps: 55, due: '2027-02-01' } };
  const seeded2 = srCompat.seedFsrsStoreFromNote({
    filePath: 'Cards/Stable.md',
    content: contentWithId,
    subCards,
    store: withLegacy,
  });
  assert.equal(seeded2.imported, 1, 'only c2 should be imported; c1 already exists under legacy key');
  assert.equal(seeded2.store['Cards/Stable.md#cloze-1'].reps, 55);
  assert.ok(seeded2.store[`${noteMfId}::11223344-c2`]);

  // Explicit legacy -> stable store migration preserves exact FSRS state
  const mig = srCompat.migrateLegacyStoreKeysForNote({
    filePath: 'Cards/Stable.md',
    noteMfId,
    subCards,
    store: seeded2.store,
  });
  assert.equal(mig.migrated, 1);
  assert.equal(mig.store[`${noteMfId}::11223344-c1`].reps, 55);
  assert.equal(mig.store['Cards/Stable.md#cloze-1'], undefined);
});

// ===========================================================================
// 6. migration-frontmatter.js: indented/list YAML preserved read-only + strict add-only
// ===========================================================================

test('ARCH-01: migration-frontmatter allows indented tags/nested YAML read-only while enforcing strict add-only', () => {
  const indentedNote = [
    '---',
    'type: source',
    'status: active',
    'priority: 40',
    'interval: 5',
    'a_factor: 1.5',
    'review_count: 1',
    'next_review: 2026-12-30',
    'tags:',
    '  - incremental-reading',
    '  - ir/source',
    'meta:',
    '  author: Wozniak',
    '---',
    '',
    '保留正文。',
  ].join('\n');

  const parsed = parseFrontmatter(indentedNote);
  assert.equal(parsed.keys.has('tags'), true);
  assert.equal(parsed.structuredKeys.has('tags'), true);
  assert.equal(parsed.structuredKeys.has('meta'), true);

  // previewMigration succeeds on standard Obsidian note with indented tags list!
  const plan = previewMigration([{
    type: 'source',
    status: 'active',
    priority: 40,
    interval: 5,
    a_factor: 1.5,
    review_count: 1,
    next_review: '2026-12-30',
    path: 'Sources/Tagged.md',
    basename: 'Tagged',
    content: indentedNote,
  }], { dateFormat: 'YYYY-MM-DD' }, { uuidAllocator: () => makeUuid(301) });
  assert.equal(plan.entries[0].status, 'migratable');

  // Strict add-only: refuses overwriting existing scalar OR structured keys
  assert.throws(() => assertAddOnly(indentedNote, { tags: 'overwrite' }), err => err.code === 'E_FIELD_ALREADY_PRESENT');
  assert.throws(() => assertAddOnly(indentedNote, { priority: 10 }), err => err.code === 'E_FIELD_ALREADY_PRESENT');
  assert.throws(() => mergeFrontmatter(indentedNote, { tags: 'overwrite' }), err => err.code === 'E_FRONTMATTER_UNSUPPORTED_STRUCTURE');

  // Merge preserves indented tags and nested meta byte-for-byte
  const merged = mergeFrontmatter(indentedNote, { mf_id: makeUuid(301), mf_scheduler_version: 1 });
  assert.ok(merged.includes('tags:\n  - incremental-reading\n  - ir/source\nmeta:\n  author: Wozniak'));
  assert.ok(merged.includes(`mf_id: ${makeUuid(301)}`));
  assert.ok(merged.endsWith('保留正文。'));

  // Orphan indented line without parent key is still refused
  assert.throws(
    () => parseFrontmatter('---\n  orphan: true\ntype: source\n---\nbody'),
    err => err.code === 'E_FRONTMATTER_UNSUPPORTED_STRUCTURE',
  );
  // Strict mode (`allowNestedBlocks: false`) still refuses indented lines
  assert.throws(
    () => parseFrontmatter(indentedNote, { allowNestedBlocks: false }),
    err => err.code === 'E_FRONTMATTER_UNSUPPORTED_STRUCTURE',
  );
});

// ===========================================================================
// 7. Full Vault + Card + fsrs_store Migration: atomic vault.process(),
//    zero half-writes on failure, and conflict-protected rollback
// ===========================================================================

test('ARCH-01: vault + card migration uses atomic vault.process with SHA-256, prevents half-writes on failure, and protects manual edits on rollback', async () => {
  const topicContent = [
    '---',
    'type: source',
    'status: active',
    'priority: 50',
    'interval: 6',
    'a_factor: 1.5',
    'review_count: 1',
    'next_review: 2026-12-30',
    'tags:',
    '  - incremental-reading',
    '  - ir/source',
    '---',
    '',
    '来源正文。',
  ].join('\n');

  const card1Content = [
    '---',
    'type: card',
    'source: "[[Book]]"',
    'card_format: basic',
    'tags:',
    '  - ir/card',
    '---',
    '',
    '什么是增量阅读？',
    '?',
    '分批迭代阅读。',
  ].join('\n');

  const card2Content = [
    '---',
    'type: card',
    'source: "[[Book]]"',
    'card_format: basic',
    'tags:',
    '  - ir/card',
    '---',
    '',
    '首都 :: 北京',
  ].join('\n');

  const unrecognizedCard = [
    '---',
    'type: card',
    '---',
    '这是一篇无法识别的卡片正文。',
  ].join('\n');

  const topicFm = {
    type: 'source', status: 'active', priority: 50, interval: 6, a_factor: 1.5, review_count: 1, next_review: '2026-12-30',
  };
  const card1Fm = { type: 'card', source: '[[Book]]', card_format: 'basic' };
  const card2Fm = { type: 'card', source: '[[Book]]', card_format: 'basic' };

  let seq = 500;
  const initialStore = {
    'Cards/Card1.md#basic-0': { state: 'review', stability: 12, difficulty: 4.5, reps: 5, lapses: 0, due: '2026-12-28' },
    'Cards/Card2.md#basic-0': { state: 'review', stability: 8, difficulty: 5.1, reps: 3, lapses: 1, due: '2026-12-27' },
  };

  const preview = vaultMigration.planVaultMigration({
    snapshots: [{ path: 'Sources/Book.md', basename: 'Book', content: topicContent, frontmatter: topicFm }],
    cardSnapshots: [
      { path: 'Cards/Card1.md', basename: 'Card1', content: card1Content, frontmatter: card1Fm },
      { path: 'Cards/Card2.md', basename: 'Card2', content: card2Content, frontmatter: card2Fm },
      { path: 'Cards/Bad.md', basename: 'Bad', content: unrecognizedCard, frontmatter: { type: 'card' } },
    ],
    fsrsStore: initialStore,
    dateFormat: 'YYYY-MM-DD',
    uuidAllocator: () => makeUuid(++seq),
  });

  assert.equal(preview.executable.length, 1);
  assert.equal(preview.cardExecutable.length, 2);
  assert.equal(preview.cardPlan.manualReview.length, 1);
  assert.equal(preview.cardPlan.manualReview[0].path, 'Cards/Bad.md');
  assert.equal(preview.cardSummary.storeKeysToMigrate, 2);

  // --- Scenario A: mid-batch write failure -> ZERO half-writes! ---
  const filesFail = new Map([
    ['Sources/Book.md', topicContent],
    ['Cards/Card1.md', card1Content],
    ['Cards/Card2.md', card2Content],
  ]);
  let storeFail = JSON.parse(JSON.stringify(initialStore));
  let savedFailBackup = null;

  const failExec = await vaultMigration.executeControlledMigration({
    plan: preview.plan,
    cardPlan: preview.cardPlan,
    batchId: 'fail-mid-batch',
    readFile: async p => filesFail.get(p),
    processFile: async (p, fn) => {
      if (p === 'Cards/Card2.md') throw new Error('disk I/O error');
      const next = fn(filesFail.get(p));
      filesFail.set(p, next);
      return next;
    },
    getFsrsStore: async () => storeFail,
    saveFsrsStore: async next => { storeFail = next; },
    saveBackup: async b => { savedFailBackup = JSON.parse(JSON.stringify(b)); },
  });

  assert.equal(failExec.ok, false);
  assert.equal(failExec.rolledBackOnFailure, true);
  assert.equal(failExec.applied, 0);
  assert.equal(failExec.cardApplied, 0);
  assert.equal(failExec.storeKeysMigrated, 0);
  assert.equal(filesFail.get('Sources/Book.md'), topicContent, 'Topic must be reverted on failure');
  assert.equal(filesFail.get('Cards/Card1.md'), card1Content, 'Card1 must be reverted on failure');
  assert.equal(filesFail.get('Cards/Card2.md'), card2Content, 'Card2 untouched');
  assert.deepEqual(storeFail, initialStore, 'fsrs_store must remain completely untouched on failure');
  assert.ok(savedFailBackup);

  // --- Scenario B: successful atomic vault.process() execution ---
  const filesOk = new Map([
    ['Sources/Book.md', topicContent],
    ['Cards/Card1.md', card1Content],
    ['Cards/Card2.md', card2Content],
  ]);
  let storeOk = JSON.parse(JSON.stringify(initialStore));
  let savedBackup = null;
  const processCalls = [];

  const execOk = await vaultMigration.executeControlledMigration({
    plan: preview.plan,
    cardPlan: preview.cardPlan,
    batchId: 'mig-ok-1',
    readFile: async p => filesOk.get(p),
    processFile: async (p, fn) => {
      processCalls.push(p);
      const next = fn(filesOk.get(p));
      filesOk.set(p, next);
      return next;
    },
    getFsrsStore: async () => storeOk,
    saveFsrsStore: async next => { storeOk = next; },
    saveBackup: async b => { savedBackup = JSON.parse(JSON.stringify(b)); },
  });

  assert.equal(execOk.ok, true);
  assert.equal(execOk.applied, 1);
  assert.equal(execOk.cardApplied, 2);
  assert.equal(execOk.storeKeysMigrated, 2);
  assert.deepEqual(processCalls, ['Sources/Book.md', 'Cards/Card1.md', 'Cards/Card2.md']);

  // Verify Book.md kept indented tags AND got mf_id
  const bookAfter = filesOk.get('Sources/Book.md');
  const bookMfId = bookAfter.match(/^mf_id:\s+(\S+)$/m)[1];
  assert.ok(bookAfter.includes('tags:\n  - incremental-reading\n  - ir/source'));

  // Verify Card1.md got mf_id, linked mf_parent_id/mf_root_id to Book, AND got <!--mf-cid:...-->
  const card1After = filesOk.get('Cards/Card1.md');
  const card1MfId = card1After.match(/^mf_id:\s+(\S+)$/m)[1];
  const card1Anchor = card1After.match(/<!--mf-cid:([0-9a-f]{8,})-->/)[1];
  assert.match(card1After, new RegExp(`^mf_parent_id: ${bookMfId}$`, 'm'));
  assert.match(card1After, new RegExp(`^mf_root_id: ${bookMfId}$`, 'm'));
  assert.ok(card1After.includes('tags:\n  - ir/card'));

  // Verify fsrs_store keys migrated from path -> stable cardUid without losing progress
  const card1Uid = `${card1MfId}::${card1Anchor}`;
  assert.equal(storeOk['Cards/Card1.md#basic-0'], undefined);
  assert.equal(storeOk[card1Uid].stability, 12);
  assert.equal(storeOk[card1Uid].reps, 5);

  // --- Scenario C: rollback protects manually edited file & reviewed card state ---
  // User manually edits Card2.md AND reviews Card1 after migration!
  filesOk.set('Cards/Card2.md', `${filesOk.get('Cards/Card2.md')}\n补充备注。`);
  storeOk[card1Uid] = { ...storeOk[card1Uid], reps: 6, due: '2027-01-15' };

  const rb = await vaultMigration.rollbackControlledMigration({
    backup: savedBackup,
    readFile: async p => filesOk.get(p),
    processFile: async (p, fn) => {
      const next = fn(filesOk.get(p));
      filesOk.set(p, next);
      return next;
    },
    getFsrsStore: async () => storeOk,
    saveFsrsStore: async next => { storeOk = next; },
  });

  assert.equal(rb.ok, true);
  assert.equal(rb.restored, 1, 'untouched Book.md restored');
  assert.equal(rb.cardRestored, 1, 'untouched Card1.md restored');
  assert.equal(rb.cardConflicts, 1, 'manually edited Card2.md protected');
  assert.equal(rb.storeKeysRestored, 1, 'untouched Card2 fsrs_store key restored');
  assert.equal(rb.storeConflicts, 1, 'post-migration reviewed Card1 fsrs_store protected');

  assert.equal(filesOk.get('Sources/Book.md'), topicContent);
  assert.equal(filesOk.get('Cards/Card1.md'), card1Content);
  assert.ok(filesOk.get('Cards/Card2.md').includes('补充备注。'), 'manual edit must NOT be overwritten');
  assert.equal(storeOk[card1Uid].reps, 6, 'new review must NOT be overwritten');
  assert.equal(storeOk['Cards/Card2.md#basic-0'].reps, 3, 'untouched store key restored');
});

// ===========================================================================
// 8. src/main.js glue: identity rename/delete listeners + atomic vault.process migration
// ===========================================================================

test('ARCH-01: src/main.js registers EntityIdentityIndex rename/delete bridge and runs atomic vault.process migration', async () => {
  const { loaded: MemoFlowPlugin } = loadWithMockObsidian(path.join(ROOT, 'src', 'main.js'));
  const plugin = Object.create(MemoFlowPlugin.prototype);
  const cardId = makeUuid(808);
  const cardUid = `${cardId}::a1b2c3d4`;

  const cardFile = { path: 'Cards/Demo.md', basename: 'Demo', extension: 'md' };
  const cardContent = [
    '---',
    'type: card',
    'tags:',
    '  - ir/card',
    '---',
    'A :: B',
  ].join('\n');
  const vaultFiles = new Map([[cardFile.path, cardContent]]);
  const adapterFiles = new Map();
  let processCalled = 0;

  plugin.manifest = { id: 'memoflow' };
  plugin.settings = {
    misc: { date_format: 'YYYY-MM-DD' },
    fsrs_store: {
      'Cards/Demo.md#basic-0': { state: 'review', stability: 7, difficulty: 5, reps: 2, lapses: 0, due: '2026-12-26' },
      [cardUid]: { state: 'review', stability: 15, difficulty: 4, reps: 4, lapses: 0, due: '2027-01-01' },
    },
  };
  plugin.getIRRows = () => [{ tfile: cardFile, fm: { type: 'card' } }];
  plugin._fileByPath = p => (p === cardFile.path ? cardFile : null);
  plugin._invalidateIRCollection = () => {};
  plugin.saveSettings = async () => {};
  plugin.identityIndex = new EntityIdentityIndex();
  plugin._identityBridge = createIdentityIndexBridge({ app: null, plugin, index: plugin.identityIndex });
  plugin.app = {
    vault: {
      read: async f => vaultFiles.get(f.path),
      process: async (f, fn) => {
        processCalled += 1;
        const next = fn(vaultFiles.get(f.path));
        vaultFiles.set(f.path, next);
        return next;
      },
      adapter: {
        mkdir: async () => {},
        write: async (p, data) => { adapterFiles.set(p, data); },
        read: async p => adapterFiles.get(p),
      },
    },
  };

  // Test migration wizard preview + execute + rollback via src/main.js bridge
  const preview = await plugin.previewVaultMigration();
  assert.equal(preview.cardExecutable.length, 1);
  const exec = await plugin.executeVaultMigration(preview.plan, preview.cardPlan);
  assert.equal(exec.ok, true);
  assert.equal(exec.cardApplied, 1);
  assert.equal(exec.storeKeysMigrated, 1);
  assert.equal(processCalled, 1, 'must use vault.process() when available');

  const rb = await plugin.rollbackLastVaultMigration();
  assert.equal(rb.cardRestored, 1);
  assert.equal(rb.storeKeysRestored, 1);
  assert.equal(vaultFiles.get(cardFile.path), cardContent);

  // Test identity bridge rename -> delete -> orphan cleanup
  plugin.identityIndex.register({ id: cardId, path: 'Cards/Other.md', type: 'card' });
  plugin._identityBridge.onRename({ path: 'Cards/MovedOther.md' }, 'Cards/Other.md');
  assert.equal(plugin.identityIndex.getPath(cardId), 'Cards/MovedOther.md');
  assert.equal(plugin.settings.fsrs_store[cardUid].reps, 4);

  plugin._identityBridge.onDelete({ path: 'Cards/MovedOther.md' });
  assert.ok(plugin.settings.fsrs_store[cardUid].orphanedAt);
  const cleanup = await plugin.cleanupOrphanedCardStates({ dryRun: false });
  assert.equal(cleanup.removedCount, 1);
  assert.equal(plugin.settings.fsrs_store[cardUid], undefined);
});

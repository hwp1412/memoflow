'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const supermemo = require('../src/supermemo/index.js');
const {
  planScheduledExtract,
  planScheduledCloze,
  formatSubCardAnchor,
  buildCardUid,
  createSuperMemoHostBridge,
  STAGE_B_DEPENDENCIES,
  WIRING_CONTRACT_VERSION,
} = supermemo;

const NOTE_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PARENT_UUID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ROOT_UUID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

// --- Schedule Extract ---

test('schedule-extract applies custom first due date without altering A-Factor, review_count, or parent', () => {
  const plan = planScheduledExtract({
    body: '显式自定义首次阅读日期的摘录正文。',
    sourceTitle: 'Root Book',
    parentTitle: 'Chapter 1',
    priority: 25,
    firstDueDate: '2027-01-10',
    today: '2026-12-25',
    highlightStyle: 'definition',
    mfId: NOTE_UUID,
    mfParentId: PARENT_UUID,
    mfRootId: ROOT_UUID,
  });

  assert.equal(plan.ok, true);
  assert.equal(plan.frontmatter.mf_ideal_due, '2027-01-10');
  assert.equal(plan.frontmatter.next_review, '2027-01-10');
  assert.equal(plan.frontmatter.mf_manual_initial_due, true);
  assert.equal(plan.frontmatter.priority, 25);
  assert.equal(plan.frontmatter.a_factor, 1.8); // SPEC A3.1 extract default, never modified
  assert.equal(plan.frontmatter.review_count, 0);
  assert.equal(plan.frontmatter.last_reviewed, null);
  assert.equal(plan.frontmatter.mf_highlight_style, 'definition');
  assert.equal(plan.scheduleMeta.daysUntilFirstDue, 16);
  assert.equal(plan.scheduleMeta.aFactorModifiedByOverride, false);
  assert.equal(plan.scheduleMeta.countsAsReview, false);
  assert.equal(plan.parentMutation, null);
  assert.equal(plan.incrementsParentReview, false);
  assert.deepEqual(plan.pendingDependencies, []);
});

test('schedule-extract falls back to MF-US-1 I0 when firstDueDate omitted and rejects cycles/past dates', () => {
  const defaultPlan = planScheduledExtract({
    body: '默认 MF-US-1 首次间隔。',
    sourceTitle: 'Book',
    parentPriority: 50,
    today: '2026-12-25',
  });
  assert.equal(defaultPlan.ok, true);
  assert.equal(defaultPlan.frontmatter.mf_interval_days, 2); // P50 extract I0=2
  assert.equal(defaultPlan.frontmatter.mf_ideal_due, '2026-12-27');
  assert.equal(defaultPlan.scheduleMeta.manualFirstDueOverride, false);
  assert.ok(defaultPlan.pendingDependencies.includes('agent-1:mint-stable-mf_id'));

  const pastRejected = planScheduledExtract({
    body: '过去日期默认拒绝',
    sourceTitle: 'Book',
    today: '2026-12-25',
    firstDueDate: '2026-12-20',
  });
  assert.equal(pastRejected.ok, false);
  assert.equal(pastRejected.code, 'E_FIRST_DUE_IN_PAST');

  const cycleRejected = planScheduledExtract({
    body: '循环父子关系',
    sourceTitle: 'Book',
    today: '2026-12-25',
    mfId: NOTE_UUID,
    mfParentId: NOTE_UUID,
  });
  assert.equal(cycleRejected.ok, false);
  assert.equal(cycleRejected.code, 'E_CYCLE_DETECTED');
});

// --- Schedule Cloze ---

test('schedule-cloze builds Agent 1 cardUids/anchors and Agent 2 schedulerSeedPlan with FSRS/SR isolation', () => {
  const plan = planScheduledCloze({
    question: '{{c1::SuperMemo}} pioneered {{c2::incremental reading}} in 1999.',
    sourceTitle: 'History of IR',
    parentTitle: 'IR Intro Extract',
    priority: 20,
    initialDueDate: '2027-01-03',
    today: '2026-12-25',
    tags: ['history', 'ir'],
    schedulerId: 'builtin-fsrs',
    noteMfId: NOTE_UUID,
    subCardIds: ['deadbeef', 'cafebabe'],
    mfParentId: PARENT_UUID,
    mfRootId: ROOT_UUID,
  });

  assert.equal(plan.ok, true);
  assert.equal(plan.cardCount, 2);
  assert.deepEqual(plan.anchors, [
    formatSubCardAnchor('deadbeef'),
    formatSubCardAnchor('cafebabe'),
  ]);
  assert.deepEqual(plan.cardUids, [
    buildCardUid(NOTE_UUID, 'deadbeef'),
    buildCardUid(NOTE_UUID, 'cafebabe'),
  ]);
  assert.equal(plan.frontmatter.mf_card_initial_due, '2027-01-03');
  assert.equal(plan.frontmatter.ir_spaced_repetition, undefined);
  assert.equal(plan.content.includes('<!--SR:'), false);
  assert.ok(plan.content.includes('<!--mf-cid:deadbeef-->'));
  assert.ok(plan.content.includes('<!--mf-cid:cafebabe-->'));
  assert.equal(plan.schedulerSeedPlan.length, 2);
  assert.equal(plan.schedulerSeedPlan[0].cardUid, `${NOTE_UUID}::deadbeef`);
  assert.equal(plan.schedulerSeedPlan[0].initialDueDate, '2027-01-03');
  assert.equal(plan.schedulerSeedPlan[0].schedulerId, 'builtin-fsrs');
  assert.equal(plan.parentMutation, null);

  // Rejects non-cloze text and mismatched subCardIds count.
  const noCloze = planScheduledCloze({ question: 'No cloze markers here', today: '2026-12-25' });
  assert.equal(noCloze.ok, false);
  assert.equal(noCloze.code, 'E_NO_CLOZE_MARKER');

  const wrongSubCount = planScheduledCloze({
    question: '==1;;A== and ==2;;B==',
    today: '2026-12-25',
    subCardIds: ['deadbeef'],
  });
  assert.equal(wrongSubCount.ok, false);
  assert.equal(wrongSubCount.code, 'E_SUB_CARD_IDS_MISMATCH');

  const cycleCloze = planScheduledCloze({
    question: 'Self ==1;;cycle== test.',
    today: '2026-12-25',
    noteMfId: NOTE_UUID.toUpperCase(),
    mfParentId: NOTE_UUID,
  });
  assert.equal(cycleCloze.ok, false);
  assert.equal(cycleCloze.code, 'E_CYCLE_DETECTED');
});

// --- Host Wiring Bridge ---

test('host-wiring reports AWAITING_DEPENDENCY gracefully before Wave 4 and executes cleanly when DI adapters bound', async () => {
  assert.equal(WIRING_CONTRACT_VERSION, '1.0.0');
  assert.ok(STAGE_B_DEPENDENCIES.length >= 3);

  // Unwired bridge: never throws, cleanly reports awaiting_dependency.
  const unwired = createSuperMemoHostBridge({ getToday: () => '2026-12-25' });
  const status = unwired.getWiringStatus();
  assert.equal(status.capabilities.highlightStyles, 'ready');
  assert.equal(status.capabilities.topicItemRatio, 'ready');
  assert.equal(status.capabilities.scheduleExtract, 'awaiting_dependency');
  assert.equal(status.capabilities.scheduleCloze, 'awaiting_dependency');

  const pendingExt = await unwired.executeScheduleExtract({
    body: '待接线摘录',
    sourceTitle: 'Book',
    firstDueDate: '2027-01-02',
  });
  assert.equal(pendingExt.ok, true);
  assert.equal(pendingExt.applied, false);
  assert.equal(pendingExt.code, 'AWAITING_DEPENDENCY');

  const pendingCloze = await unwired.executeScheduleCloze({
    question: 'Test ==1;;cloze== item.',
    initialDueDate: '2027-01-02',
  });
  assert.equal(pendingCloze.ok, true);
  assert.equal(pendingCloze.applied, false);
  assert.equal(pendingCloze.code, 'AWAITING_DEPENDENCY');

  // Wired bridge with mock Agent 1 + Agent 2 + Wave 4 writers.
  const createdNotes = [];
  const registeredIds = [];
  const seededBatches = [];
  let subSeq = 0;

  const wired = createSuperMemoHostBridge({
    getToday: () => '2026-12-25',
    getMode: () => 'unified',
    getSettings: () => ({ queue: { topic_item_ratio: '2:1' } }),
    identityIndex: {
      mintUuid: () => NOTE_UUID,
      mintSubCardId: () => `1000000${++subSeq}`,
      resolveIdByPath: p => (
        p === 'Sources/Book.md'
          ? ROOT_UUID
          : (p === 'Extracts/Ch1.md' ? PARENT_UUID : null)
      ),
      register: (id, p) => registeredIds.push({ id, path: p }),
    },
    schedulerRegistry: {
      getActiveId: () => 'builtin-fsrs',
      getActive: () => ({
        id: 'builtin-fsrs',
        seedInitialSchedule: async (seedPlan, ctx) => {
          seededBatches.push({ seedPlan, ctx });
          return { seeded: seedPlan.length };
        },
      }),
    },
    vaultWriter: {
      createNote: async payload => {
        const outPath = `Notes/created-${createdNotes.length + 1}.md`;
        createdNotes.push({ path: outPath, ...payload });
        return { path: outPath };
      },
      patchFrontmatter: async () => ({ ok: true }),
      applyMercyBatch: async batch => ({ applied: batch.items.length }),
    },
  });

  assert.equal(wired.getWiringStatus().capabilities.scheduleExtract, 'ready');
  assert.equal(wired.getWiringStatus().capabilities.scheduleCloze, 'ready');

  const extRes = await wired.executeScheduleExtract({
    body: '接线后的摘录',
    sourceTitle: 'Book',
    sourcePath: 'Sources/Book.md',
    firstDueDate: '2027-01-05',
  });
  assert.equal(extRes.ok, true);
  assert.equal(extRes.applied, true);
  assert.equal(extRes.plan.frontmatter.mf_id, NOTE_UUID);
  assert.equal(extRes.plan.frontmatter.mf_root_id, ROOT_UUID);

  const clozeRes = await wired.executeScheduleCloze({
    question: 'Wired ==1;;card== test.',
    parentPath: 'Extracts/Ch1.md',
    sourcePath: 'Sources/Book.md',
    initialDueDate: '2027-01-06',
  });
  assert.equal(clozeRes.ok, true);
  assert.equal(clozeRes.applied, true);
  assert.equal(clozeRes.schedulerSeeded, true);
  assert.equal(clozeRes.plan.frontmatter.mf_parent_id, PARENT_UUID);
  assert.equal(clozeRes.plan.frontmatter.mf_root_id, ROOT_UUID);
  assert.equal(seededBatches.length, 1);
  assert.equal(seededBatches[0].seedPlan[0].cardUid, `${NOTE_UUID}::10000001`);
  assert.equal(registeredIds.length, 2);

  // Confirm settings-driven ratio interleaving works through host bridge.
  const mixed = wired.interleaveWithSettingsRatio(
    [
      { name: 't1', fm: { type: 'source' }, score: 9 },
      { name: 't2', fm: { type: 'extract' }, score: 8 },
      { name: 'c1', fm: { type: 'card' }, score: 7 },
    ],
    x => x.score,
  );
  assert.deepEqual(mixed.map(x => x.name), ['t1', 't2', 'c1']);
});

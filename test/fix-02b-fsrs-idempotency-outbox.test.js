'use strict';

// FIX-02B — eventId idempotency, per-card serialization, expectedVersion check,
// durable minimal outbox replay across 4 crash points, and cross-month safety.
// In-memory mocks only; zero writes to any real Vault.

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const { createPluginDataCoordinator } = require('../src/integration/plugin-data-coordinator.js');
const { createCardSchedulerRegistry } = require('../src/cards/index.js');
const { createMemoryStorageAdapter, ReviewEventStore } = require('../src/analytics/review-event-store.js');
const { createPlugin, makeFile, makeSettings } = require('./helpers/obsidian-mock.js');

const ROOT = path.join(__dirname, '..');

function makeClassList(initial = '') {
  const set = new Set(String(initial || '').split(/\s+/).filter(Boolean));
  return {
    add(...items) { for (const item of items) for (const t of String(item || '').split(/\s+/).filter(Boolean)) set.add(t); },
    remove(...items) { for (const item of items) set.delete(item); },
    contains(item) { return set.has(item); },
    toArray() { return [...set]; },
    toString() { return [...set].join(' '); },
  };
}

function makeFakeElement(tag = 'div') {
  const listeners = new Map();
  const attrs = new Map();
  const classList = makeClassList();
  const children = [];
  const node = {
    tagName: String(tag).toUpperCase(),
    children,
    dataset: {},
    style: {},
    textContent: '',
    hidden: false,
    disabled: false,
    classList,
    get className() { return classList.toString(); },
    set className(val) { for (const e of classList.toArray()) classList.remove(e); classList.add(val); },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    appendChild(c) { if (c) children.push(c); return c; },
    append(...items) { for (const c of items) if (c) children.push(c); },
    addClass(cls) { classList.add(cls); },
    empty() { children.length = 0; node.textContent = ''; },
    remove() {},
    addEventListener(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); },
    dispatchEvent(ev = {}) { for (const fn of listeners.get(ev.type) || []) fn({ preventDefault() {}, stopPropagation() {}, ...ev }); },
    querySelector() { return null; },
  };
  return node;
}

function loadReviewView(TFileCtor, notices) {
  const target = path.join(ROOT, 'src', 'views', 'review-view.js');
  const origLoad = Module._load;
  delete require.cache[target];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') {
      return {
        ItemView: class { constructor(leaf) { this.leaf = leaf; this.contentEl = makeFakeElement('div'); } },
        Notice: class { constructor(msg, timeout) { notices.push({ msg: String(msg), timeout }); } },
        MarkdownRenderer: { render: async (_app, md, el) => { el.textContent = String(md || ''); } },
        TFile: TFileCtor,
      };
    }
    return origLoad.apply(this, arguments);
  };
  try {
    return require(target).MemoFlowReviewView;
  } finally {
    Module._load = origLoad;
    delete require.cache[target];
  }
}

function createPersistentEnv({ initialDisk = null, sharedAdapter = null } = {}) {
  let disk = initialDisk
    ? JSON.parse(JSON.stringify(initialDisk))
    : makeSettings({ fsrs_store: {} }, '2026-12-31');
  const storageAdapter = sharedAdapter || createMemoryStorageAdapter();
  const mfId = '22222222-2222-4222-8222-222222222222';
  const cardId = `${mfId}::bbbb2222`;

  function bootPlugin({ saveImpl = null, appendImpl = null } = {}) {
    const settings = JSON.parse(JSON.stringify(disk));
    const { plugin, app } = createPlugin({ settings, today: '2026-12-31' });
    app.vault.adapter = storageAdapter;

    let saveCalls = 0;
    plugin.loadData = async () => JSON.parse(JSON.stringify(disk));
    plugin.saveData = async data => {
      saveCalls += 1;
      if (typeof saveImpl === 'function') {
        const res = await saveImpl(data, saveCalls, next => { disk = JSON.parse(JSON.stringify(next)); });
        if (res === 'handled') return;
      }
      disk = JSON.parse(JSON.stringify(data));
    };
    plugin.pluginData = createPluginDataCoordinator({ plugin, notice: () => {} });

    const cardFile = makeFile(app, 'Cards/CardB.md', { type: 'card', status: 'active', mf_id: mfId }, 'Q?\n?\nA.\n<!--mf-cid:bbbb2222-->\n');
    plugin.getIRRows = () => [{ tfile: cardFile, file: cardFile, fm: app.vault.readFm(cardFile) }];

    const analytics = plugin.getAnalyticsService();
    if (typeof appendImpl === 'function') {
      const origAppend = analytics.eventStore.append.bind(analytics.eventStore);
      analytics.eventStore.append = entry => appendImpl(entry, origAppend);
    }
    const registry = plugin.getCardSchedulerRegistry();
    const scheduler = registry.getActive();
    const events = [];
    scheduler.onReviewEvent(evt => events.push(evt));

    return {
      plugin,
      app,
      scheduler,
      analytics,
      cardFile,
      cardId,
      events,
      getSaveCalls: () => saveCalls,
    };
  }

  return {
    cardId,
    mfId,
    storageAdapter,
    bootPlugin,
    getDisk: () => JSON.parse(JSON.stringify(disk)),
    setDisk: next => { disk = JSON.parse(JSON.stringify(next)); },
  };
}

test('FIX-02B repro 2: same eventId twice with Good yields reps=1, stability=3.173, and 1 callback', async () => {
  const env = createPersistentEnv();
  const h = env.bootPlugin();
  const eventId = 'aaaaaaaa-1111-4111-8111-000000000001';

  const r1 = await h.scheduler.review(h.cardId, 'good', {
    file: h.cardFile,
    dateIso: '2026-12-31',
    eventId,
  });
  const r2 = await h.scheduler.review(h.cardId, 'good', {
    file: h.cardFile,
    dateIso: '2026-12-31',
    eventId,
  });

  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r2.deduplicated, true);
  assert.equal(h.scheduler.getCardState(h.cardId).reps, 1);
  assert.equal(h.scheduler.getCardState(h.cardId).stability, 3.173);
  assert.equal(r2.card.stability, 3.173);
  assert.equal(h.events.length, 1, 'callback must fire exactly once');

  await h.plugin.flushAnalyticsEvents();
  const logged = await h.analytics.eventStore.query({ includeUndone: true, includeUndoEvents: true });
  assert.equal(logged.events.length, 1);
});

test('FIX-02B: same eventId with different rating reports E_EVENT_ID_CONFLICT without mutating memory', async () => {
  const env = createPersistentEnv();
  const h = env.bootPlugin();
  const eventId = 'aaaaaaaa-1111-4111-8111-000000000002';

  const r1 = await h.scheduler.review(h.cardId, 'good', { file: h.cardFile, dateIso: '2026-12-31', eventId });
  assert.equal(r1.ok, true);

  const conflict = await h.scheduler.review(h.cardId, 'again', { file: h.cardFile, dateIso: '2026-12-31', eventId });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.code, 'E_EVENT_ID_CONFLICT');
  assert.equal(h.scheduler.getCardState(h.cardId).reps, 1);
  assert.equal(h.scheduler.getCardState(h.cardId).stability, 3.173);
  assert.equal(h.events.length, 1);
});

test('FIX-02B: per-card serial execution and expectedVersion conflict guard', async () => {
  const env = createPersistentEnv();
  const h = env.bootPlugin();

  const [one, two] = await Promise.all([
    h.scheduler.review(h.cardId, 'good', {
      file: h.cardFile, dateIso: '2026-12-31', expectedVersion: 0, eventId: 'aaaaaaaa-1111-4111-8111-000000000011',
    }),
    h.scheduler.review(h.cardId, 'good', {
      file: h.cardFile, dateIso: '2026-12-31', expectedVersion: 0, eventId: 'aaaaaaaa-1111-4111-8111-000000000012',
    }),
  ]);
  const codes = [one.ok ? 'ok' : one.code, two.ok ? 'ok' : two.code].sort();
  assert.deepEqual(codes, ['E_STATE_VERSION_CONFLICT', 'ok']);
  assert.equal(h.scheduler.getCardState(h.cardId).reps, 1);
  assert.equal(h.scheduler.getCardState(h.cardId).stateVersion, 1);
});

test('FIX-02B crash point 1 (before commit): restart has 0 reviews, retry succeeds once, undo restores NEW', async () => {
  const env = createPersistentEnv();
  const h1 = env.bootPlugin({ saveImpl: async () => { throw new Error('crash before commit'); } });
  const eventId = 'bbbbbbbb-1111-4111-8111-000000000001';

  const fail = await h1.scheduler.review(h1.cardId, 'good', { file: h1.cardFile, dateIso: '2026-12-31', eventId });
  assert.equal(fail.ok, false);
  assert.equal(env.getDisk().fsrs_store[h1.cardId], undefined);

  // Restart
  const h2 = env.bootPlugin();
  await h2.plugin.replayPendingCardEvents();
  assert.equal(h2.scheduler.getCardState(h2.cardId).reps, 0);

  const retry = await h2.scheduler.review(h2.cardId, 'good', { file: h2.cardFile, dateIso: '2026-12-31', eventId });
  assert.equal(retry.ok, true);
  assert.equal(h2.scheduler.getCardState(h2.cardId).reps, 1);
  await h2.plugin.flushAnalyticsEvents();

  const undo = await h2.plugin.undoCardReview(eventId, { cardId: h2.cardId, file: h2.cardFile });
  assert.equal(undo.ok, true);
  assert.equal(h2.scheduler.getCardState(h2.cardId).reps, 0);
  assert.equal(env.getDisk().fsrs_store[h2.cardId], undefined);
});

test('FIX-02B crash point 2 (after commit, before returning): restart replays outbox without re-scoring, retry dedupes, undo restores', async () => {
  const env = createPersistentEnv();
  const h1 = env.bootPlugin({
    saveImpl: async (data, _call, writeDisk) => {
      writeDisk(data);
      throw new Error('crash right after commit');
    },
  });
  const eventId = 'bbbbbbbb-1111-4111-8111-000000000002';

  // Read-back reconciles applied; simulate caller never receiving reply by immediately restarting
  const res = await h1.scheduler.review(h1.cardId, 'good', { file: h1.cardFile, dateIso: '2026-12-31', eventId });
  assert.equal(res.ok, true);
  assert.equal(res.reconciled, true);
  assert.equal(env.getDisk().fsrs_store[h1.cardId].reps, 1);

  const h2 = env.bootPlugin();
  await h2.plugin.replayPendingCardEvents();
  await h2.plugin.flushAnalyticsEvents();
  assert.equal(h2.scheduler.getCardState(h2.cardId).reps, 1);
  assert.equal(h2.scheduler.getCardState(h2.cardId).stability, 3.173);

  const retry = await h2.scheduler.review(h2.cardId, 'good', { file: h2.cardFile, dateIso: '2026-12-31', eventId });
  assert.equal(retry.ok, true);
  assert.equal(retry.deduplicated, true);
  assert.equal(h2.scheduler.getCardState(h2.cardId).reps, 1);

  const undo = await h2.plugin.undoCardReview(eventId, { cardId: h2.cardId, file: h2.cardFile });
  assert.equal(undo.ok, true);
  assert.equal(h2.scheduler.getCardState(h2.cardId).reps, 0);
  assert.equal(env.getDisk().fsrs_store[h2.cardId], undefined);
});

test('FIX-02B crash point 3 (before JSONL log write): restart replays pendingEvents into JSONL without re-scoring and undo restores', async () => {
  const env = createPersistentEnv();
  const h1 = env.bootPlugin({
    appendImpl: async () => ({ ok: false, code: 'E_LOG_CRASH' }),
  });
  const eventId = 'bbbbbbbb-1111-4111-8111-000000000003';

  const r1 = await h1.scheduler.review(h1.cardId, 'good', {
    file: h1.cardFile, dateIso: '2026-12-31', reviewedAt: '2026-12-31T23:59:50.000Z', eventId,
  });
  assert.equal(r1.ok, true);
  await h1.plugin.flushAnalyticsEvents();
  assert.equal(Object.keys(env.getDisk().fsrs_journal.pendingEvents).includes(eventId), true);
  const beforeReplay = await h1.analytics.eventStore.query({ includeUndone: true, includeUndoEvents: true });
  assert.equal(beforeReplay.events.length, 0);

  // Restart with healthy JSONL log
  const h2 = env.bootPlugin();
  const replay = await h2.plugin.replayPendingCardEvents();
  assert.equal(replay.replayed, 1);
  assert.equal(Object.keys(env.getDisk().fsrs_journal.pendingEvents).length, 0);
  assert.equal(h2.scheduler.getCardState(h2.cardId).reps, 1);
  assert.equal(h2.scheduler.getCardState(h2.cardId).stability, 3.173);

  const afterReplay = await h2.analytics.eventStore.query({ includeUndone: true, includeUndoEvents: true });
  assert.equal(afterReplay.events.length, 1);
  assert.equal(afterReplay.events[0].eventId, eventId);
  assert.equal(afterReplay.events[0].reviewDay, '2026-12-31');

  const undo = await h2.plugin.undoCardReview(eventId, { cardId: h2.cardId, file: h2.cardFile });
  assert.equal(undo.ok, true);
  assert.equal(h2.scheduler.getCardState(h2.cardId).reps, 0);
});

test('FIX-02B crash point 4 (after JSONL log write, before outbox clear): restart deduplicates JSONL and clears pendingEvents cleanly', async () => {
  const env = createPersistentEnv();
  const h1 = env.bootPlugin({
    saveImpl: async (data, call, writeDisk) => {
      // Save #1 commits fsrs_store + fsrs_journal; Save #2 is the outbox cleanup save -> crash!
      if (call === 2) throw new Error('crash after JSONL append before clearing pendingEvents');
      writeDisk(data);
      return 'handled';
    },
  });
  const eventId = 'bbbbbbbb-1111-4111-8111-000000000004';

  await h1.scheduler.review(h1.cardId, 'good', { file: h1.cardFile, dateIso: '2026-12-31', eventId });
  await h1.plugin.flushAnalyticsEvents();
  // JSONL already has the event, yet disk still lists it in pendingEvents
  const logAfterCrash = await h1.analytics.eventStore.query({ includeUndone: true, includeUndoEvents: true });
  assert.equal(logAfterCrash.events.length, 1);
  assert.equal(Object.keys(env.getDisk().fsrs_journal.pendingEvents).includes(eventId), true);

  // Restart -> replayPendingCardEvents deduplicates JSONL (still 1 event!) and clears pendingEvents
  const h2 = env.bootPlugin();
  await h2.plugin.replayPendingCardEvents();
  assert.equal(Object.keys(env.getDisk().fsrs_journal.pendingEvents).length, 0);
  const logAfterRestart = await h2.analytics.eventStore.query({ includeUndone: true, includeUndoEvents: true });
  assert.equal(logAfterRestart.events.length, 1);
  assert.equal(h2.scheduler.getCardState(h2.cardId).reps, 1);

  const undo = await h2.plugin.undoCardReview(eventId, { cardId: h2.cardId, file: h2.cardFile });
  assert.equal(undo.ok, true);
  assert.equal(h2.scheduler.getCardState(h2.cardId).reps, 0);
});

test('FIX-02B cross-month retry & cross-shard dedupe preserve original 2026-12 shard', async () => {
  const env = createPersistentEnv();
  const h = env.bootPlugin({
    appendImpl: async () => ({ ok: false, code: 'E_TEMP_LOG_FAIL' }),
  });
  const eventId = 'cccccccc-1111-4111-8111-000000000001';

  // Review at 2026-12-31T23:59:50Z; JSONL write fails
  await h.scheduler.review(h.cardId, 'good', {
    file: h.cardFile,
    dateIso: '2026-12-31',
    reviewedAt: '2026-12-31T23:59:50.000Z',
    eventId,
  });
  await h.plugin.flushAnalyticsEvents();

  // Retry arrives next month (2027-01-01) -> must keep 2026-12-31 and write ONLY 2026-12.jsonl
  const hNext = env.bootPlugin();
  const retry = await hNext.scheduler.review(hNext.cardId, 'good', {
    file: hNext.cardFile,
    dateIso: '2027-01-01',
    reviewedAt: '2027-01-01T00:00:10.000Z',
    eventId,
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.deduplicated, true);
  assert.equal(retry.event.reviewDay, '2026-12-31');
  assert.equal(retry.event.reviewedAt, '2026-12-31T23:59:50.000Z');
  await hNext.plugin.flushAnalyticsEvents();

  const shards = await hNext.analytics.eventStore.listShards();
  assert.deepEqual(shards, ['2026-12']);

  // Direct cross-shard append attempt with same eventId in 2027-01 must deduplicate
  const dupCross = await hNext.analytics.eventStore.append({
    ...retry.event,
    reviewDay: '2027-01-01',
    reviewedAt: '2027-01-01T00:00:10.000Z',
  });
  assert.equal(dupCross.deduplicated, true);
  assert.equal(dupCross.shard, '2026-12.jsonl');
  assert.deepEqual(await hNext.analytics.eventStore.listShards(), ['2026-12']);

  // ReviewView reuses exact eventId/reviewDay across retry
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: tag => makeFakeElement(tag), addEventListener() {}, removeEventListener() {}, querySelector: () => null };
  try {
    const notices = [];
    let currentDay = '2026-12-31';
    const envView = createPersistentEnv();
    const hv = envView.bootPlugin({ saveImpl: async () => { throw new Error('temp save fail'); } });
    hv.plugin._fsrsTodayIso = () => currentDay;
    const ReviewView = loadReviewView(hv.cardFile.constructor, notices);
    const view = new ReviewView({}, hv.plugin);
    view.app = hv.app;
    await view.configure({ mode: 'cards', paths: [hv.cardFile.path] });
    await view._revealCurrentAnswer();
    await view._gradeCurrentCard(3); // fails on 2026-12-31
    const firstAttempt = view._activeCardAttempt;
    assert.ok(firstAttempt);
    assert.equal(firstAttempt.reviewDay, '2026-12-31');

    // Cross month & disk recovers -> retry reuses eventId and reviewDay='2026-12-31'
    currentDay = '2027-01-01';
    hv.plugin.saveData = async data => { envView.setDisk(data); };
    await view._gradeCurrentCard(3);
    assert.equal(view._activeCardAttempt, null);
    await hv.plugin.flushAnalyticsEvents();
    const viewShards = await hv.analytics.eventStore.listShards();
    assert.deepEqual(viewShards, ['2026-12']);
    const logged = await hv.analytics.eventStore.query({ includeUndone: true, includeUndoEvents: true });
    assert.equal(logged.events.length, 1);
    assert.equal(logged.events[0].eventId, firstAttempt.eventId);
    assert.equal(logged.events[0].reviewDay, '2026-12-31');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('FIX-02B: preserves legacy path#key entries untouched when unrelated stable card is reviewed', async () => {
  const env = createPersistentEnv({
    initialDisk: makeSettings({
      fsrs_store: {
        'Cards/Legacy.md#basic-0': {
          state: 'review', due: '2027-01-10', stability: 10, difficulty: 5,
          elapsedDays: 5, scheduledDays: 10, reps: 3, lapses: 0, lastReview: '2026-12-31',
        },
      },
    }, '2026-12-31'),
  });
  const h = env.bootPlugin();
  await h.scheduler.review(h.cardId, 'good', { file: h.cardFile, dateIso: '2026-12-31' });
  const diskStore = env.getDisk().fsrs_store;
  assert.deepEqual(diskStore['Cards/Legacy.md#basic-0'], {
    state: 'review', due: '2027-01-10', stability: 10, difficulty: 5,
    elapsedDays: 5, scheduledDays: 10, reps: 3, lapses: 0, lastReview: '2026-12-31',
  });
  assert.equal(diskStore[h.cardId].reps, 1);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { ReviewEventStore, createMemoryStorageAdapter } = require('../src/analytics/review-event-store.js');
const { UndoService, createMapCardStateStore } = require('../src/analytics/undo-service.js');

const CARD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa::c1';
const NOTE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function stateSnapshot(overrides = {}) {
  return {
    state: 'review',
    due: '2026-12-25',
    stability: 5.5,
    difficulty: 5.2,
    elapsedDays: 3,
    scheduledDays: 5,
    reps: 2,
    lapses: 0,
    lastReview: '2026-12-20',
    algorithmVersion: 'fsrs-5.1',
    ...overrides,
  };
}

test('UndoService restores previousState, appends compensation event, and marks undoneByEventId', async () => {
  const eventStore = new ReviewEventStore({ adapter: createMemoryStorageAdapter() });
  const prev = stateSnapshot({ due: '2026-12-20', stability: 3.1, reps: 1, scheduledDays: 3, lastReview: '2026-12-17' });
  const next = stateSnapshot({ due: '2026-12-30', stability: 9.4, reps: 2, scheduledDays: 10, lastReview: '2026-12-20' });
  const stateMap = { [CARD_ID]: { ...next } };
  const stateStore = createMapCardStateStore(stateMap);

  await eventStore.append({
    eventId: 'ev-review-1',
    entityKind: 'card',
    entityId: CARD_ID,
    noteId: NOTE_ID,
    reviewedAt: '2026-12-20T10:00:00.000Z',
    reviewDay: '2026-12-20',
    rating: 'good',
    durationMs: 3100,
    scheduler: 'builtin-fsrs',
    algorithmVersion: 'fsrs-5.1',
    previousState: prev,
    nextState: next,
    explain: 'Good',
  });

  const undo = new UndoService({ eventStore, stateStore, now: () => '2026-12-20T10:02:00.000Z' });
  const result = await undo.undoLastCardReview(CARD_ID);

  assert.equal(result.ok, true);
  assert.equal(result.undoneEventId, 'ev-review-1');
  assert.equal(result.undoEvent.eventType, 'undo');
  assert.equal(result.undoEvent.targetEventId, 'ev-review-1');
  assert.deepEqual(stateMap[CARD_ID], prev);

  // Target event is now marked undoneByEventId
  const targetAfter = await eventStore.getById('ev-review-1');
  assert.equal(targetAfter.undoneByEventId, result.undoEvent.eventId);

  // Double undo must be rejected
  const second = await undo.undoByEventId('ev-review-1');
  assert.equal(second.ok, false);
  assert.equal(second.code, 'E_ALREADY_UNDONE');
});

test('UndoService rejects state conflict without overwriting newer edits', async () => {
  const eventStore = new ReviewEventStore({ adapter: createMemoryStorageAdapter() });
  const prev = stateSnapshot({ reps: 1, due: '2026-12-20' });
  const next = stateSnapshot({ reps: 2, due: '2026-12-28' });
  // External edit or unlogged review mutated reps & due
  const mutated = stateSnapshot({ reps: 3, due: '2027-01-15', stability: 18.2 });
  const stateMap = { [CARD_ID]: { ...mutated } };
  const stateStore = createMapCardStateStore(stateMap);

  await eventStore.append({
    eventId: 'ev-conflict-1',
    entityKind: 'card',
    entityId: CARD_ID,
    noteId: NOTE_ID,
    reviewedAt: '2026-12-20T10:00:00.000Z',
    reviewDay: '2026-12-20',
    rating: 'good',
    scheduler: 'builtin-fsrs',
    algorithmVersion: 'fsrs-5.1',
    previousState: prev,
    nextState: next,
  });

  const undo = new UndoService({ eventStore, stateStore });
  const res = await undo.undoLastCardReview(CARD_ID);

  assert.equal(res.ok, false);
  assert.equal(res.code, 'E_STATE_CONFLICT');
  // State must remain untouched and no undo record appended
  assert.deepEqual(stateMap[CARD_ID], mutated);
  const history = await eventStore.getEntityHistory(CARD_ID);
  assert.equal(history.events.length, 1);
  assert.equal(history.events[0].undoneByEventId, null);
});

test('UndoService enforces chronological order and supports sequential multi-step undo', async () => {
  const eventStore = new ReviewEventStore({ adapter: createMemoryStorageAdapter() });
  const s0 = null;
  const s1 = stateSnapshot({ reps: 1, due: '2026-12-21', stability: 3.17, scheduledDays: 3, lastReview: '2026-12-18' });
  const s2 = stateSnapshot({ reps: 2, due: '2026-12-29', stability: 8.5, scheduledDays: 8, lastReview: '2026-12-21' });
  const stateMap = { [CARD_ID]: { ...s2 } };
  const stateStore = createMapCardStateStore(stateMap);

  await eventStore.append({
    eventId: 'ev-step-1',
    entityKind: 'card',
    entityId: CARD_ID,
    noteId: NOTE_ID,
    reviewedAt: '2026-12-18T10:00:00.000Z',
    reviewDay: '2026-12-18',
    rating: 'good',
    scheduler: 'builtin-fsrs',
    algorithmVersion: 'fsrs-5.1',
    previousState: s0,
    nextState: s1,
  });
  await eventStore.append({
    eventId: 'ev-step-2',
    entityKind: 'card',
    entityId: CARD_ID,
    noteId: NOTE_ID,
    reviewedAt: '2026-12-21T10:00:00.000Z',
    reviewDay: '2026-12-21',
    rating: 'good',
    scheduler: 'builtin-fsrs',
    algorithmVersion: 'fsrs-5.1',
    previousState: s1,
    nextState: s2,
  });

  const undo = new UndoService({ eventStore, stateStore, now: () => '2026-12-21T10:05:00.000Z' });

  // Attempting to undo step 1 before step 2 is rejected
  const outOfOrder = await undo.undoByEventId('ev-step-1');
  assert.equal(outOfOrder.ok, false);
  assert.equal(outOfOrder.code, 'E_SUBSEQUENT_REVIEW_EXISTS');

  // Undo step 2 -> restored to s1
  const u2 = await undo.undoLastCardReview(CARD_ID);
  assert.equal(u2.ok, true);
  assert.deepEqual(stateMap[CARD_ID], s1);

  // Undo step 1 -> restored to null (deleted from store)
  const u1 = await undo.undoLastCardReview(CARD_ID);
  assert.equal(u1.ok, true);
  assert.equal(stateMap[CARD_ID], undefined);
});

test('UndoService rejects topic events and rolls back card state on log append failure', async () => {
  const eventStore = new ReviewEventStore({ adapter: createMemoryStorageAdapter() });
  const stateMap = { [CARD_ID]: stateSnapshot({ reps: 2 }) };
  const stateStore = createMapCardStateStore(stateMap);

  await eventStore.append({
    eventId: 'ev-topic-1',
    entityKind: 'topic',
    entityId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    noteId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    reviewedAt: '2026-12-20T10:00:00.000Z',
    reviewDay: '2026-12-20',
    rating: 'advanced',
    scheduler: 'mf-us-1',
    algorithmVersion: 'mf-us-1',
    previousState: { mf_interval_days: 3 },
    nextState: { mf_interval_days: 5 },
  });

  const undo = new UndoService({ eventStore, stateStore });
  const topicRes = await undo.undoByEventId('ev-topic-1');
  assert.equal(topicRes.ok, false);
  assert.equal(topicRes.code, 'E_UNSUPPORTED_ENTITY_KIND');

  // Simulate appendUndo failure -> card state must roll back
  await eventStore.append({
    eventId: 'ev-card-fail',
    entityKind: 'card',
    entityId: CARD_ID,
    noteId: NOTE_ID,
    reviewedAt: '2026-12-20T11:00:00.000Z',
    reviewDay: '2026-12-20',
    rating: 'hard',
    scheduler: 'builtin-fsrs',
    algorithmVersion: 'fsrs-5.1',
    previousState: stateSnapshot({ reps: 1 }),
    nextState: stateSnapshot({ reps: 2 }),
  });

  const failingStore = Object.assign(Object.create(Object.getPrototypeOf(eventStore)), eventStore, {
    async appendUndo() {
      throw new Error('disk full');
    },
  });
  const failingUndo = new UndoService({ eventStore: failingStore, stateStore });
  const failRes = await failingUndo.undoByEventId('ev-card-fail');
  assert.equal(failRes.ok, false);
  assert.equal(failRes.code, 'E_UNDO_LOG_FAILED');
  assert.equal(stateMap[CARD_ID].reps, 2, 'state must roll back on undo log write error');
});

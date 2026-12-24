'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  SCHEMA_VERSION,
  DEFAULT_BASE_DIR,
  ReviewEventStore,
  createMemoryStorageAdapter,
  createFsStorageAdapter,
  createObsidianStorageAdapter,
} = require('../src/analytics/review-event-store.js');

function sampleCardEvent(overrides = {}) {
  return {
    schemaVersion: 1,
    eventId: '11111111-1111-4111-8111-111111111111',
    entityKind: 'card',
    entityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa::c1',
    noteId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    reviewedAt: '2026-12-20T09:15:00.000Z',
    reviewDay: '2026-12-20',
    rating: 'good',
    durationMs: 4200,
    scheduler: 'builtin-fsrs',
    algorithmVersion: 'fsrs-5.1',
    previousState: { state: 'review', due: '2026-12-20', stability: 4.5, difficulty: 5.1, reps: 2, lapses: 0, scheduledDays: 4 },
    nextState: { state: 'review', due: '2026-12-30', stability: 10.2, difficulty: 5.0, reps: 3, lapses: 0, scheduledDays: 10 },
    explain: '良好回忆，稳定度由 4.5 提升至 10.2 天',
    undoneByEventId: null,
    ...overrides,
  };
}

test('ReviewEventStore shards events by YYYY-MM.jsonl under .obsidian/plugins/memoflow/review-events', async () => {
  const adapter = createMemoryStorageAdapter();
  const store = new ReviewEventStore({ adapter });

  const nov = await store.append(sampleCardEvent({
    eventId: '11111111-1111-4111-8111-111111111101',
    reviewedAt: '2026-11-30T22:00:00.000Z',
    reviewDay: '2026-11-30',
  }));
  const dec = await store.append(sampleCardEvent({
    eventId: '11111111-1111-4111-8111-111111111102',
    reviewedAt: '2026-12-01T08:00:00.000Z',
    reviewDay: '2026-12-01',
  }));

  assert.equal(nov.shard, '2026-11.jsonl');
  assert.equal(dec.shard, '2026-12.jsonl');
  assert.deepEqual(await store.listShards(), ['2026-11', '2026-12']);

  const dump = adapter._dump();
  assert.ok(dump[`${DEFAULT_BASE_DIR}/2026-11.jsonl`]);
  assert.ok(dump[`${DEFAULT_BASE_DIR}/2026-12.jsonl`]);

  // Date-range query reads only overlapping shards
  const decOnly = await store.query({ fromDay: '2026-12-01', toDay: '2026-12-31' });
  assert.deepEqual(decOnly.shardsRead, ['2026-12.jsonl']);
  assert.equal(decOnly.events.length, 1);
  assert.equal(decOnly.events[0].eventId, '11111111-1111-4111-8111-111111111102');
});

test('ReviewEventStore deduplicates duplicate eventId idempotently on append and read', async () => {
  const adapter = createMemoryStorageAdapter();
  const store = new ReviewEventStore({ adapter });
  const ev = sampleCardEvent();

  const first = await store.append(ev);
  const second = await store.append({
    ...ev,
    eventId: ev.eventId.toUpperCase(),
    entityId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA::c1',
    noteId: ev.noteId.toUpperCase(),
  });
  assert.equal(first.deduplicated, false);
  assert.equal(second.deduplicated, true);
  assert.equal(second.event.eventId, ev.eventId.toLowerCase());
  assert.equal(second.event.entityId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa::c1');
  assert.equal(second.event.noteId, ev.noteId.toLowerCase());

  // Even if external sync duplicated a line in JSONL, readShard deduplicates & reports warning
  const shardKey = `${DEFAULT_BASE_DIR}/2026-12.jsonl`;
  const existingLine = adapter._dump()[shardKey];
  await adapter.append(shardKey, existingLine);
  store.clearCache();

  const queried = await store.query({ entityId: ev.entityId });
  assert.equal(queried.events.length, 1);
  assert.ok(queried.diagnostics.some(d => d.code === 'W_DUPLICATE_EVENT_ID'));
});

test('ReviewEventStore skips corrupted JSONL lines and invalid schema lines with diagnostics', async () => {
  const good1 = sampleCardEvent({ eventId: '22222222-2222-4222-8222-222222222201', reviewDay: '2026-12-10', reviewedAt: '2026-12-10T10:00:00.000Z' });
  const good2 = sampleCardEvent({ eventId: '22222222-2222-4222-8222-222222222202', reviewDay: '2026-12-11', reviewedAt: '2026-12-11T10:00:00.000Z' });
  const corruptContent = [
    JSON.stringify(good1),
    '{truncated-json-line-without-brace',
    JSON.stringify({ schemaVersion: 99, eventId: 'bad-ver' }),
    JSON.stringify({ schemaVersion: 1, entityKind: 'invalid-kind', entityId: 'x', rating: 'good', scheduler: 'builtin-fsrs', reviewDay: '2026-12-10' }),
    JSON.stringify(good2),
  ].join('\n') + '\n';

  const adapter = createMemoryStorageAdapter({
    [`${DEFAULT_BASE_DIR}/2026-12.jsonl`]: corruptContent,
  });
  const store = new ReviewEventStore({ adapter });
  const result = await store.query();

  assert.equal(result.events.length, 2);
  assert.deepEqual(result.events.map(e => e.eventId), [good1.eventId, good2.eventId]);
  assert.equal(result.diagnostics.length, 3);
  assert.equal(result.diagnostics[0].code, 'E_CORRUPT_JSONL_LINE');
  assert.equal(result.diagnostics[0].lineNumber, 2);
  assert.equal(result.diagnostics[1].code, 'E_INVALID_EVENT_SCHEMA');
  assert.equal(result.diagnostics[2].code, 'E_INVALID_EVENT_SCHEMA');
});

test('ReviewEventStore strips private content keys and redacts local absolute paths', async () => {
  const adapter = createMemoryStorageAdapter();
  const store = new ReviewEventStore({ adapter });

  const appended = await store.append(sampleCardEvent({
    previousState: {
      state: 'review',
      due: '2026-12-20',
      content: 'SECRET NOTE BODY',
      front: 'Private Question',
      back: 'Private Answer',
      absolutePath: '/Users/alice/Vault/Diary.md',
    },
    explain: '来自 /Users/alice/PrivateVault/secret.md 和 C:\\Users\\alice\\note.md',
  }));

  const rawText = adapter._dump()[`${DEFAULT_BASE_DIR}/2026-12.jsonl`];
  assert.equal(appended.event.schemaVersion, SCHEMA_VERSION);
  assert.equal(appended.event.previousState.content, undefined);
  assert.equal(appended.event.previousState.front, undefined);
  assert.equal(appended.event.previousState.back, undefined);
  assert.equal(appended.event.previousState.absolutePath, undefined);
  assert.ok(!rawText.includes('SECRET NOTE BODY'));
  assert.ok(!rawText.includes('/Users/alice'));
  assert.ok(!rawText.includes('C:\\\\Users\\\\alice'));
  assert.ok(appended.event.explain.includes('[redacted-path]'));
});

test('ReviewEventStore works with FS adapter and Obsidian adapter and supports cross-month undo marking', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mf-arch04-store-'));
  try {
    const fsStore = new ReviewEventStore({ adapter: createFsStorageAdapter(tmpDir) });
    const ev = sampleCardEvent({
      eventId: '33333333-3333-4333-8333-333333333301',
      reviewedAt: '2026-11-30T23:59:00.000Z',
      reviewDay: '2026-11-30',
    });
    await fsStore.append(ev);

    // Undo occurs in the next month (2026-12)
    await fsStore.appendUndo({
      eventId: '33333333-3333-4333-8333-333333333399',
      entityKind: 'card',
      entityId: ev.entityId,
      noteId: ev.noteId,
      reviewedAt: '2026-12-01T00:05:00.000Z',
      reviewDay: '2026-12-01',
      scheduler: 'builtin-fsrs',
      algorithmVersion: 'fsrs-5.1',
      previousState: ev.nextState,
      nextState: ev.previousState,
      explain: '跨月撤销',
    }, ev.eventId);

    // Querying ONLY November must still reflect undoneByEventId via cross-shard undo marker
    fsStore.clearCache();
    const novOnly = await fsStore.query({ fromDay: '2026-11-01', toDay: '2026-11-30' });
    assert.equal(novOnly.events.length, 1);
    assert.equal(novOnly.events[0].undoneByEventId, '33333333-3333-4333-8333-333333333399');

    // Obsidian adapter without native append() falls back cleanly to read+write
    const obsFiles = new Map();
    const obsAdapter = createObsidianStorageAdapter({
      exists: async p => obsFiles.has(p),
      mkdir: async () => {},
      read: async p => obsFiles.get(p) || '',
      write: async (p, c) => { obsFiles.set(p, c); },
      list: async dir => ({
        files: [...obsFiles.keys()].filter(k => k.startsWith(`${dir}/`)),
        folders: [],
      }),
    });
    const obsStore = new ReviewEventStore({ adapter: obsAdapter });
    await obsStore.append(sampleCardEvent({ eventId: '44444444-4444-4444-8444-444444444401' }));
    const res = await obsStore.getEntityHistory(ev.entityId);
    assert.equal(res.events.length, 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

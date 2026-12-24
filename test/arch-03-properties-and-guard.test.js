'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CARD_PROJECTION_FIELDS,
  TOPIC_SCHEDULING_FIELDS,
  collectCardStatesForNote,
  computeCardNoteProjection,
  syncCardNoteProperties,
  syncCardNotesBatch,
} = require('../src/integration/properties-sync.js');
const {
  validateFrontmatterProperties,
  createExternalEditGuard,
} = require('../src/integration/external-edit-guard.js');

const NOTE_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

test('computeCardNoteProjection aggregates multi-sub-card states for both stable cardUid and legacy path keys', () => {
  const fsrsStore = {
    [`${NOTE_UUID}::c1`]: { state: 'review', due: '2026-12-28', reps: 5, lapses: 1 },
    [`${NOTE_UUID}::c2`]: { state: 'relearning', due: '2026-12-25', reps: 10, lapses: 8 },
    'Cards/Legacy.md#q1': { state: 'new', due: null, reps: 0, lapses: 0 },
  };
  const snapshot = JSON.stringify(fsrsStore);

  const states = collectCardStatesForNote({ fsrsStore, noteMfId: NOTE_UUID, notePath: 'Cards/Note.md' });
  assert.equal(states.length, 2);

  const proj = computeCardNoteProjection({
    cardStates: states,
    todayIso: '2026-12-24',
    schedulerId: 'builtin-fsrs',
    leechThreshold: 8,
  });
  assert.deepEqual(proj, {
    mf_card_count: 2,
    mf_card_due: '2026-12-25',
    mf_card_lapses: 9,
    mf_is_leech: true,
    mf_card_reps: 15,
    mf_scheduler: 'builtin-fsrs',
  });

  // Legacy path#key fallback with NEW card defaults due to todayIso
  const legacyStates = collectCardStatesForNote({ fsrsStore, notePath: '/Cards\\Legacy.md' });
  assert.equal(legacyStates.length, 1);
  const legacyProj = computeCardNoteProjection({
    cardStates: legacyStates,
    todayIso: '2026-12-24',
    schedulerId: 'sr',
  });
  assert.deepEqual(legacyProj, {
    mf_card_count: 1,
    mf_card_due: '2026-12-24',
    mf_card_lapses: 0,
    mf_is_leech: false,
    mf_card_reps: 0,
    mf_scheduler: 'spaced-repetition',
  });

  // One-way invariant: FSRS store is never mutated
  assert.equal(JSON.stringify(fsrsStore), snapshot);
});

test('syncCardNoteProperties uses only FileManager.processFrontMatter, skips unchanged writes, and blocks non-projection fields', async () => {
  const cardFile = { path: 'Cards/C1.md', extension: 'md' };
  const topicFile = { path: 'Sources/S1.md', extension: 'md' };
  const fmStore = new Map([
    [cardFile.path, { type: 'card', status: 'active', mf_id: NOTE_UUID, tags: ['math'] }],
    [topicFile.path, { type: 'source', status: 'active', mf_ideal_due: '2026-12-26', mf_interval_days: 4 }],
  ]);
  let processCalls = 0;

  const app = {
    metadataCache: {
      getFileCache: f => ({ frontmatter: fmStore.get(f.path) }),
    },
    fileManager: {
      processFrontMatter: async (file, fn) => {
        processCalls += 1;
        fn(fmStore.get(file.path));
      },
    },
  };

  const projection = {
    mf_card_count: 2,
    mf_card_due: '2026-12-25',
    mf_card_lapses: 1,
    mf_is_leech: false,
    mf_card_reps: 6,
    mf_scheduler: 'builtin-fsrs',
  };

  // First sync writes via processFrontMatter and preserves existing fields (tags, mf_id)
  const res1 = await syncCardNoteProperties({ app, file: cardFile, projection });
  assert.equal(res1.ok, true);
  assert.equal(res1.written, true);
  assert.equal(processCalls, 1);
  assert.deepEqual(fmStore.get(cardFile.path).tags, ['math']);
  assert.equal(fmStore.get(cardFile.path).mf_id, NOTE_UUID);
  assert.equal(fmStore.get(cardFile.path).mf_card_due, '2026-12-25');

  // Second identical sync skips redundant processFrontMatter call
  const res2 = await syncCardNoteProperties({ app, file: cardFile, projection });
  assert.equal(res2.ok, true);
  assert.equal(res2.written, false);
  assert.equal(res2.skipped, true);
  assert.equal(processCalls, 1);

  // Refuses writing onto non-card (source/extract) notes
  const resTopic = await syncCardNoteProperties({ app, file: topicFile, projection });
  assert.equal(resTopic.ok, false);
  assert.equal(resTopic.code, 'E_NOT_CARD_NOTE');
  assert.equal(processCalls, 1);

  // Refuses smuggling any Topic scheduling field into projection patch
  for (const forbidden of ['mf_ideal_due', 'mf_interval_days', 'mf_revision', 'priority', 'mf_id']) {
    const bad = await syncCardNoteProperties({
      app,
      file: cardFile,
      projection: { ...projection, [forbidden]: 'tampered' },
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'E_FORBIDDEN_PROJECTION_FIELDS');
  }
  assert.equal(processCalls, 1);
  assert.equal(CARD_PROJECTION_FIELDS.length, 6);
  assert.ok(TOPIC_SCHEDULING_FIELDS.includes('mf_ideal_due'));

  // Batch sync respects bounded concurrency
  const batch = await syncCardNotesBatch({
    app,
    entries: [{ file: cardFile, projection: { ...projection, mf_card_reps: 7 } }],
    concurrency: 4,
  });
  assert.equal(batch.written, 1);
  assert.equal(batch.failed, 0);
  assert.equal(fmStore.get(cardFile.path).mf_card_reps, 7);
});

test('ExternalEditGuard accepts valid Properties/Bases edits and reports invalid edits without silently overwriting', () => {
  const listeners = new Map();
  let writeAttempts = 0;
  const app = {
    metadataCache: {
      on: (evt, fn) => { listeners.set(`meta:${evt}`, fn); return { evt }; },
      getFileCache: () => null,
    },
    vault: {
      on: (evt, fn) => { listeners.set(`vault:${evt}`, fn); return { evt }; },
      modify: () => { writeAttempts += 1; },
      process: () => { writeAttempts += 1; },
    },
    fileManager: {
      processFrontMatter: () => { writeAttempts += 1; },
    },
  };

  const diagEvents = [];
  const validEvents = [];
  const guard = createExternalEditGuard({
    app,
    modeProvider: () => 'unified',
    onDiagnostic: e => diagEvents.push(e),
    onValidEdit: e => validEvents.push(e),
  });
  guard.attach(null);

  const file = { path: 'Sources/Article.md', extension: 'md' };
  const initialFm = {
    type: 'source',
    status: 'active',
    priority: 50,
    a_factor: 1.5,
    mf_id: NOTE_UUID,
    mf_ideal_due: '2026-12-26',
    mf_interval_days: 3,
    mf_revision: 1,
    mf_scheduler_version: 1,
  };
  guard.seedSnapshot(file.path, initialFm);

  // 1. Legal external edit (user adjusts priority & tags in Bases) -> accepted cleanly
  const legalFm = { ...initialFm, priority: 15, tags: ['important'] };
  listeners.get('meta:changed')(file, '', { frontmatter: legalFm });
  assert.equal(validEvents.length, 1);
  assert.deepEqual(guard.getDiagnostics(file.path), []);

  // 2. Illegal external edit (out-of-range priority, bad date, mutated mf_id, bad a_factor, bad status)
  const illegalFm = {
    ...legalFm,
    priority: 999,
    a_factor: 0.5,
    status: 'bogus',
    mf_ideal_due: '2026-02-31',
    mf_id: 'not-a-uuid',
  };
  listeners.get('meta:changed')(file, '', { frontmatter: illegalFm });
  const diags = guard.getDiagnostics(file.path);
  const codes = diags.map(d => d.code);
  assert.ok(codes.includes('INVALID_PRIORITY'));
  assert.ok(codes.includes('INVALID_A_FACTOR'));
  assert.ok(codes.includes('INVALID_STATUS'));
  assert.ok(codes.includes('INVALID_IDEAL_DUE'));
  assert.ok(codes.includes('INVALID_UUID'));
  assert.ok(codes.includes('IMMUTABLE_FIELD_CHANGED'));
  assert.equal(writeAttempts, 0, 'ExternalEditGuard must NEVER silently overwrite user notes');

  // 3. Editing read-only Card projection field emits warning without mutating anything
  const cardReport = validateFrontmatterProperties(
    { type: 'card', status: 'active', mf_id: NOTE_UUID, mf_card_lapses: 0, mf_is_leech: false, mf_scheduler: 'builtin-fsrs' },
    { previousFm: { type: 'card', status: 'active', mf_id: NOTE_UUID, mf_card_lapses: 9, mf_is_leech: true, mf_scheduler: 'builtin-fsrs' } },
  );
  assert.equal(cardReport.ok, true);
  assert.ok(cardReport.diagnostics.some(d => d.code === 'READONLY_PROJECTION_EDITED' && d.field === 'mf_card_lapses'));

  // 4. Rename preserves diagnostics under new path; delete cleans up
  const renamed = { path: 'Sources/Article-Renamed.md', extension: 'md' };
  listeners.get('vault:rename')(renamed, file.path);
  assert.deepEqual(guard.getDiagnostics(file.path), []);
  assert.ok(guard.getDiagnostics(renamed.path).length > 0);

  listeners.get('vault:delete')(renamed);
  assert.deepEqual(guard.getDiagnostics(renamed.path), []);
});

test('obsidian-interop-wiring honors settings.cards.leech_threshold and never leaks suppression on UNCHANGED/failed syncs', async () => {
  const { attachObsidianInterop } = require('../src/integration/obsidian-interop-wiring.js');
  const listeners = new Map();
  const cardFile = { path: 'Cards/Synced.md', extension: 'md' };
  const topicFile = { path: 'Sources/Topic.md', extension: 'md' };
  let failProcess = false;

  const fmByPath = new Map([
    [cardFile.path, {
      type: 'card',
      status: 'active',
      priority: 50,
      mf_id: NOTE_UUID,
      mf_card_count: 1,
      mf_card_due: '2026-12-25',
      mf_card_lapses: 4,
      mf_is_leech: true,
      mf_card_reps: 5,
      mf_scheduler: 'builtin-fsrs',
    }],
    [topicFile.path, {
      type: 'source',
      status: 'active',
      priority: 30,
      mf_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    }],
  ]);

  const plugin = {
    settings: {
      cards: { engine: 'fsrs', leech_threshold: 4 },
      fsrs_store: {
        [`${NOTE_UUID}::c1`]: { state: 'review', due: '2026-12-25', reps: 5, lapses: 4 },
      },
    },
    _fsrsTodayIso: () => '2026-12-24',
    registerEvent: () => {},
    app: {
      metadataCache: {
        on: (evt, fn) => { listeners.set(`meta:${evt}`, fn); return { evt }; },
        getFileCache: f => ({ frontmatter: fmByPath.get(f?.path) }),
      },
      vault: {
        on: (evt, fn) => { listeners.set(`vault:${evt}`, fn); return { evt }; },
        getAbstractFileByPath: () => null,
      },
      fileManager: {
        processFrontMatter: async (file, fn) => {
          if (failProcess) throw new Error('disk write failed');
          fn(fmByPath.get(file.path));
        },
      },
      workspace: {},
    },
  };

  const wired = attachObsidianInterop(plugin, { obsidianModule: {} });
  wired.externalEditGuard.seedSnapshot(cardFile.path, fmByPath.get(cardFile.path));
  wired.externalEditGuard.seedSnapshot(topicFile.path, fmByPath.get(topicFile.path));

  // 1. Custom leech_threshold: 4 marks 4 lapses as leech -> matches existing FM -> UNCHANGED (no write)
  const unchangedRes = await plugin.syncCardNoteProjection(cardFile);
  assert.equal(unchangedRes.ok, true);
  assert.equal(unchangedRes.skipped, true);
  assert.equal(unchangedRes.code, 'UNCHANGED');
  assert.equal(unchangedRes.projection.mf_is_leech, true);

  // Immediately after UNCHANGED sync, invalid external edit MUST still trigger diagnostics (no leaked suppression!)
  listeners.get('meta:changed')(cardFile, '', {
    frontmatter: { ...fmByPath.get(cardFile.path), priority: 999, mf_id: 'corrupted-id' },
  });
  const cardCodes = plugin.getExternalEditDiagnostics(cardFile.path).map(d => d.code);
  assert.ok(cardCodes.includes('INVALID_PRIORITY'));
  assert.ok(cardCodes.includes('IMMUTABLE_FIELD_CHANGED'));

  // 2. Non-card refusal (E_NOT_CARD_NOTE) does not leak suppression either
  const refusedRes = await plugin.syncCardNoteProjection(topicFile);
  assert.equal(refusedRes.ok, false);
  assert.equal(refusedRes.code, 'E_NOT_CARD_NOTE');
  listeners.get('meta:changed')(topicFile, '', {
    frontmatter: { ...fmByPath.get(topicFile.path), priority: 0 },
  });
  assert.ok(plugin.getExternalEditDiagnostics(topicFile.path).some(d => d.code === 'INVALID_PRIORITY'));

  // 3. Thrown error during processFrontMatter restores snapshot and clears suppression
  failProcess = true;
  plugin.settings.fsrs_store[`${NOTE_UUID}::c1`].reps = 6;
  await assert.rejects(() => plugin.syncCardNoteProjection(cardFile), /disk write failed/);
  failProcess = false;
  wired.externalEditGuard.clearDiagnostics(cardFile.path);
  listeners.get('meta:changed')(cardFile, '', {
    frontmatter: { ...fmByPath.get(cardFile.path), priority: -5 },
  });
  assert.ok(plugin.getExternalEditDiagnostics(cardFile.path).some(d => d.code === 'INVALID_PRIORITY'));

  wired.dispose();
});

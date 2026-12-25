'use strict';

// V1 Step 4 — regression tests for MF-QA-05 and MF-QA-03.

const test = require('node:test');
const assert = require('node:assert/strict');
const dateCore = require('../date-core.js');
const fsrs = require('../src/fsrs/index.js');
const { attachObsidianInterop } = require('../src/integration/obsidian-interop-wiring.js');
const {
  createPlugin,
  makeFile,
  makeSettings,
  withFrozenDate,
  getNotices,
} = require('./helpers/obsidian-mock.js');

test('MF-QA-05: completing a reading consumes the session path, saves it, and survives reload', async t => {
  const frozen = withFrozenDate(t);
  const today = dateCore.formatDate(frozen, 'YYYY-MM-DD');
  const settings = makeSettings({}, today);
  const { plugin, app } = createPlugin({ settings, today });
  const file = makeFile(app, 'Sources/QA-05.md', {
    type: 'source',
    status: 'active',
    priority: 50,
    next_review: today,
    interval: 8,
    a_factor: 1.5,
    review_count: 0,
  }, '# QA-05\nbody');
  plugin.settings.session = {
    date: today,
    paths: [file.path],
    types: { [file.path]: 'source' },
    readPoints: { [file.path]: 12 },
  };
  plugin._activateReadingFile = async () => {};
  plugin._gradeTopic = async () => true;
  plugin._syncReadingSurface = () => {};
  const originalSave = plugin.saveSettings.bind(plugin);
  let saveCalls = 0;
  plugin.saveSettings = async () => { saveCalls += 1; return originalSave(); };

  await plugin._runReadingAction('grade', file);

  assert.ok(saveCalls >= 1, 'saveSettings must run inside the completion flow');
  assert.deepEqual(plugin.settings.session.paths, [], 'the completed source leaves settings.session.paths');
  assert.equal(plugin.settings.session.types[file.path], undefined);
  assert.equal(plugin.settings.session.readPoints[file.path], undefined);
  assert.match(getNotices(app).join('\n'), /今日队列已清空/);

  // The save is what makes the cleanup survive a reload: load the persisted
  // snapshot into a fresh plugin instance and verify the session is still empty.
  const persisted = JSON.parse(JSON.stringify(plugin.__data));
  assert.deepEqual(persisted.session.paths, []);
  assert.equal(persisted.session.date, today);
  const reloaded = createPlugin({ settings: persisted, today });
  assert.deepEqual(reloaded.plugin.settings.session.paths, []);
  assert.equal(reloaded.plugin.settings.session.date, today);
});

test('MF-QA-03: adding and deleting sub-cards recomputes all six card projections from live sub-cards only', async t => {
  const frozen = withFrozenDate(t);
  const today = dateCore.formatDate(frozen, 'YYYY-MM-DD');
  const settings = makeSettings({}, today);
  const { plugin, app } = createPlugin({ settings, today });
  attachObsidianInterop(plugin);
  plugin.settings.fsrs_store = plugin.settings.fsrs_store || {};
  plugin.settings.cards = { ...(plugin.settings.cards || {}), leech_threshold: 8 };

  const mfId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const file = makeFile(app, 'Cards/Projection.md', {
    type: 'card',
    status: 'active',
    mf_id: mfId,
  }, '{{c1::one}} {{c2::two}}');

  const liveIds = () => {
    const fm = app.metadataCache.getFileCache(file)?.frontmatter || {};
    return fsrs.parser.parseCardNoteWithDiagnostics(app.vault.readContent(file), { frontmatter: fm })
      .cards.map(card => card.subCardId);
  };
  const setState = (subId, patch) => {
    plugin.settings.fsrs_store[`${mfId}::${subId}`] = {
      state: 'review', due: '2026-12-01', stability: 5, difficulty: 5,
      elapsedDays: 1, scheduledDays: 1, reps: 1, lapses: 0, lastReview: today,
      ...patch,
    };
  };

  const ids0 = liveIds();
  assert.equal(ids0.length, 2);
  setState(ids0[0], { due: '2026-12-01', reps: 4, lapses: 1 });
  setState(ids0[1], { due: '2026-11-30', reps: 2, lapses: 0 });

  await plugin.syncCardNoteProjection(file);
  let fm = app.vault.readFm(file);
  assert.equal(fm.mf_card_count, 2);
  assert.equal(fm.mf_card_reps, 6);
  assert.equal(fm.mf_card_lapses, 1);
  assert.equal(fm.mf_card_due, '2026-11-30');
  assert.equal(fm.mf_is_leech, false);
  assert.equal(fm.mf_scheduler, 'builtin-fsrs');

  // Add a third cloze sub-card and give it an earlier due date / state.
  await app.vault.process(file, content => content.replace('{{c2::two}}', '{{c2::two}} {{c3::three}}'));
  const ids1 = liveIds();
  assert.equal(ids1.length, 3);
  setState(ids1[2], { due: '2026-11-25', reps: 5, lapses: 2 });
  await plugin.syncCardNoteProjection(file);
  fm = app.vault.readFm(file);
  assert.equal(fm.mf_card_count, 3);
  assert.equal(fm.mf_card_reps, 11);
  assert.equal(fm.mf_card_lapses, 3);
  assert.equal(fm.mf_card_due, '2026-11-25');
  assert.equal(fm.mf_scheduler, 'builtin-fsrs');

  // Delete the third cloze; its stale fsrs_store entry remains on purpose.
  const staleKey = `${mfId}::${ids1[2]}`;
  assert.ok(plugin.settings.fsrs_store[staleKey]);
  await app.vault.process(file, content => content.replace(' {{c3::three}}', ''));
  assert.equal(liveIds().length, 2);
  await plugin.syncCardNoteProjection(file);
  fm = app.vault.readFm(file);
  assert.ok(plugin.settings.fsrs_store[staleKey], 'stale state stays in the store — projection only must ignore it');
  assert.equal(fm.mf_card_count, 2);
  assert.equal(fm.mf_card_reps, 6);
  assert.equal(fm.mf_card_lapses, 1);
  assert.equal(fm.mf_card_due, '2026-11-30');
  assert.equal(fm.mf_scheduler, 'builtin-fsrs');
});

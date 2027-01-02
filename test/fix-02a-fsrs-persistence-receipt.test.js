'use strict';

// FIX-02A — Card review/forget/undo persistence receipt verification and
// read-back reconciliation when saveSettings returns unknown or throws.
// In-memory mocks only; zero writes to any real Vault.

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const { createPluginDataCoordinator } = require('../src/integration/plugin-data-coordinator.js');
const { createCardSchedulerRegistry } = require('../src/cards/index.js');
const { createPlugin, makeFile, makeSettings } = require('./helpers/obsidian-mock.js');

const ROOT = path.join(__dirname, '..');
const TODAY = '2026-12-31';

function makeClassList(initial = '') {
  const set = new Set(String(initial || '').split(/\s+/).filter(Boolean));
  return {
    add(...items) {
      for (const item of items) {
        for (const token of String(item || '').split(/\s+/).filter(Boolean)) set.add(token);
      }
    },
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
  const dataset = {};
  const node = {
    tagName: String(tag).toUpperCase(),
    children,
    dataset,
    style: {},
    textContent: '',
    hidden: false,
    disabled: false,
    classList,
    get className() { return classList.toString(); },
    set className(val) {
      for (const existing of classList.toArray()) classList.remove(existing);
      classList.add(val);
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    appendChild(c) { if (c) children.push(c); return c; },
    append(...items) { for (const c of items) if (c) children.push(c); },
    addClass(cls) { classList.add(cls); },
    empty() { children.length = 0; node.textContent = ''; },
    remove() {},
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatchEvent(ev = {}) {
      for (const fn of listeners.get(ev.type) || []) fn({ preventDefault() {}, stopPropagation() {}, ...ev });
    },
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

function createCoordinatedHarness({ initialStore = {}, saveImpl = null, loadImpl = null } = {}) {
  const settings = makeSettings({ fsrs_store: JSON.parse(JSON.stringify(initialStore)) }, TODAY);
  const { plugin, app } = createPlugin({ settings, today: TODAY });
  let disk = JSON.parse(JSON.stringify(settings));
  let saveCalls = 0;

  plugin.loadData = async () => {
    if (typeof loadImpl === 'function') return loadImpl(disk, saveCalls);
    return JSON.parse(JSON.stringify(disk));
  };
  plugin.saveData = async data => {
    saveCalls += 1;
    if (typeof saveImpl === 'function') {
      const outcome = await saveImpl(data, saveCalls, next => { disk = JSON.parse(JSON.stringify(next)); });
      if (outcome === 'handled') return;
    }
    disk = JSON.parse(JSON.stringify(data));
  };
  plugin.pluginData = createPluginDataCoordinator({
    plugin,
    notice: () => {},
  });

  const mfId = '11111111-1111-4111-8111-111111111111';
  const cardFile = makeFile(app, 'Cards/Test.md', { type: 'card', status: 'active', mf_id: mfId }, 'Q?\n?\nA.\n<!--mf-cid:aaaa1111-->\n');
  const cardId = `${mfId}::aaaa1111`;
  plugin.getIRRows = () => [{ tfile: cardFile, file: cardFile, fm: app.vault.readFm(cardFile) }];

  const registry = createCardSchedulerRegistry({ plugin });
  const scheduler = registry.getActive();
  const events = [];
  scheduler.onReviewEvent(evt => events.push(evt));

  return {
    plugin,
    app,
    scheduler,
    cardFile,
    cardId,
    events,
    getDisk: () => JSON.parse(JSON.stringify(disk)),
    getSaveCalls: () => saveCalls,
    setSaveImpl: fn => { saveImpl = fn; },
    setLoadImpl: fn => { loadImpl = fn; },
  };
}

test('FIX-02A repro 1: E_PERSIST_WRITE_UNKNOWN without disk write returns ok=false, keeps reps=0, emits 0 callbacks, and ReviewView stays put', async () => {
  const h = createCoordinatedHarness({
    saveImpl: async () => { throw new Error('disk full'); },
  });

  const res = await h.scheduler.review(h.cardId, 'good', { file: h.cardFile, dateIso: TODAY });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'failed');
  assert.equal(res.persisted, false);
  assert.equal(res.reconciled, true);
  assert.equal(h.scheduler.getCardState(h.cardId).reps, 0);
  assert.equal(h.plugin.settings.fsrs_store[h.cardId], undefined);
  assert.equal(h.getDisk().fsrs_store[h.cardId], undefined);
  assert.equal(h.events.length, 0, 'callback must not fire when write did not persist');

  // ReviewView must NOT consume session item or advance index
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: tag => makeFakeElement(tag), addEventListener() {}, removeEventListener() {}, querySelector: () => null };
  try {
    const notices = [];
    let consumed = 0;
    h.plugin.consumeSessionItem = async () => { consumed += 1; };
    const ReviewView = loadReviewView(h.cardFile.constructor, notices);
    const view = new ReviewView({}, h.plugin);
    view.app = h.app;
    await view.configure({ mode: 'cards', paths: [h.cardFile.path] });
    await view._revealCurrentAnswer();
    await view._gradeCurrentCard(3);
    assert.equal(consumed, 0);
    assert.equal(view.index, 0);
    assert.equal(view._lastCardReview, null);
    assert.ok(notices.length >= 1);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('FIX-02A: definite pre-write failure discards candidate cleanly without rollback write or callback', async () => {
  const h = createCoordinatedHarness({
    loadImpl: async () => { throw new Error('cannot read data.json'); },
  });

  const res = await h.scheduler.review(h.cardId, 'good', { file: h.cardFile, dateIso: TODAY });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'E_PERSIST_PREWRITE');
  assert.equal(res.persisted, false);
  assert.equal(res.uncertain, false);
  assert.equal(h.getSaveCalls(), 0);
  assert.equal(h.scheduler.getCardState(h.cardId).reps, 0);
  assert.equal(h.events.length, 0);
});

test('FIX-02A: unknown outcome where write actually landed on disk reconciles to applied and emits callback once', async () => {
  const h = createCoordinatedHarness({
    saveImpl: async (data, _call, writeDisk) => {
      writeDisk(data);
      throw new Error('post-write IO hiccup');
    },
  });

  const res = await h.scheduler.review(h.cardId, 'good', { file: h.cardFile, dateIso: TODAY });
  assert.equal(res.ok, true);
  assert.equal(res.reconciled, true);
  assert.equal(res.card.reps, 1);
  assert.equal(h.getDisk().fsrs_store[h.cardId].reps, 1);
  assert.equal(h.getSaveCalls(), 1, 'must NOT blindly write a rollback');
  assert.equal(h.events.length, 1);
});

test('FIX-02A: unknown outcome when read-back also fails stays uncertain, never rolls back, emits 0 callbacks, and keeps ReviewView on card', async () => {
  let failLoad = false;
  const h = createCoordinatedHarness({
    saveImpl: async () => {
      failLoad = true;
      throw new Error('write unknown');
    },
    loadImpl: async disk => {
      if (failLoad) throw new Error('read-back failed');
      return JSON.parse(JSON.stringify(disk));
    },
  });

  const res = await h.scheduler.review(h.cardId, 'good', { file: h.cardFile, dateIso: TODAY });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'uncertain');
  assert.equal(res.uncertain, true);
  assert.equal(h.getSaveCalls(), 1, 'must NOT issue a blind rollback save');
  assert.equal(h.events.length, 0);

  const prevDoc = globalThis.document;
  globalThis.document = { createElement: tag => makeFakeElement(tag), addEventListener() {}, removeEventListener() {}, querySelector: () => null };
  try {
    const notices = [];
    let consumed = 0;
    h.plugin.consumeSessionItem = async () => { consumed += 1; };
    const ReviewView = loadReviewView(h.cardFile.constructor, notices);
    const view = new ReviewView({}, h.plugin);
    view.app = h.app;
    await view.configure({ mode: 'cards', paths: [h.cardFile.path] });
    await view._revealCurrentAnswer();
    await view._gradeCurrentCard(3);
    assert.equal(consumed, 0);
    assert.equal(view.index, 0);
    assert.equal(view._lastCardReview, null);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('FIX-02A: forget and undoReview / plugin.undoCardReview enforce the same persistence receipt contract', async () => {
  const h = createCoordinatedHarness();
  const r1 = await h.scheduler.review(h.cardId, 'good', { file: h.cardFile, dateIso: TODAY });
  assert.equal(r1.ok, true);
  assert.equal(h.events.length, 1);

  // Fail forget save -> state stays at r1, 0 new callbacks
  h.setSaveImpl(async () => { throw new Error('forget save failed'); });
  const fFail = await h.scheduler.forget(h.cardId, { file: h.cardFile, dateIso: TODAY });
  assert.equal(fFail.ok, false);
  assert.equal(h.scheduler.getCardState(h.cardId).reps, 1);
  assert.equal(h.getDisk().fsrs_store[h.cardId].reps, 1);
  assert.equal(h.events.length, 1);

  // Fail undoReview save -> state stays at r1 and event is NOT marked undone
  const uFail = await h.scheduler.undoReview(r1.event.eventId);
  assert.equal(uFail.ok, false);
  assert.equal(h.scheduler.getCardState(h.cardId).reps, 1);

  // Also verify plugin.undoCardReview refuses to write undo JSONL when save fails
  const analytics = h.plugin.getAnalyticsService();
  await analytics.eventStore.append(r1.event);
  const uPluginFail = await h.plugin.undoCardReview(r1.event.eventId, { cardId: h.cardId, file: h.cardFile });
  assert.equal(uPluginFail.ok, false);
  const afterFail = await analytics.eventStore.query({ includeUndone: true, includeUndoEvents: true });
  assert.equal(afterFail.events.some(e => e.eventType === 'undo'), false, 'must NOT append undo log when restore failed');

  // Restore healthy disk and undo via plugin.undoCardReview -> succeeds cleanly
  h.setSaveImpl(null);
  const uOk = await h.plugin.undoCardReview(r1.event.eventId, { cardId: h.cardId, file: h.cardFile });
  assert.equal(uOk.ok, true);
  assert.equal(h.scheduler.getCardState(h.cardId).reps, 0);
  assert.equal(h.getDisk().fsrs_store[h.cardId], undefined);
  const afterOk = await analytics.eventStore.query({ includeUndone: true, includeUndoEvents: true });
  assert.equal(afterOk.events.some(e => e.eventType === 'undo' && e.targetEventId === r1.event.eventId), true);
});

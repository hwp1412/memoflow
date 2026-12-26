'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const quickAdmit = require('../src/data/quick-admit.js');
const { createPlugin, makeFile, makeSettings, getNotices } = require('./helpers/obsidian-mock.js');

const ROOT = path.join(__dirname, '..');
const SRC_MAIN = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
const SETTINGS_TAB = fs.readFileSync(path.join(ROOT, 'src', 'views', 'settings-tab.js'), 'utf8');

function pathsSettings(auto = 'Inbox/Reading') {
  return {
    auto_admit_inbox: auto,
    sources: 'Sources',
    extracts: 'Extracts',
    cards: 'Cards',
  };
}

function withManualWindow(t) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const previous = globalThis.window;
  let nextId = 1;
  const timers = new Map();
  globalThis.window = {
    setTimeout(fn, ms) { const id = nextId++; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  t.after(() => { if (had) globalThis.window = previous; else delete globalThis.window; });
  return timers;
}

async function settle() { await new Promise(resolve => setTimeout(resolve, 0)); await Promise.resolve(); }

test('auto-admit inbox path matching is empty-off, recursive, extension/hidden filtered, and avoids plugin dirs', () => {
  const off = { paths: pathsSettings('') };
  assert.equal(quickAdmit.isAutoAdmitInboxCandidate('Inbox/Reading/a.md', off), false, 'empty inbox disables matching');
  assert.equal(quickAdmit.isAutoAdmitInboxCandidate('Inbox/Reading/a.md', { paths: pathsSettings(' / ') }), false);

  const settings = { paths: pathsSettings(' /Inbox\\Reading/ ') };
  assert.equal(quickAdmit.isAutoAdmitInboxCandidate('Inbox/Reading/a.md', settings), true);
  assert.equal(quickAdmit.isAutoAdmitInboxCandidate('Inbox/Reading/sub/a.PDF', settings), true, 'subdirectory and uppercase extension');
  assert.equal(quickAdmit.isAutoAdmitInboxCandidate('Inbox/Reading2/a.md', settings), false, 'directory boundary');
  assert.equal(quickAdmit.isAutoAdmitInboxCandidate('Inbox/Reading/a.txt', settings), false);
  assert.equal(quickAdmit.isAutoAdmitInboxCandidate('Inbox/Reading/.observe.json', settings), false);
  assert.equal(quickAdmit.isAutoAdmitInboxCandidate('Inbox/Reading/.hidden/note.md', settings), false);
  assert.equal(quickAdmit.isAutoAdmitInboxCandidate('Inbox/Reading', settings), false);
  assert.equal(quickAdmit.isAutoAdmitInboxCandidate('Inbox\\Reading\\win.md', settings), true, 'backslash paths normalize');

  const overlap = { paths: {
    auto_admit_inbox: 'Inbox/Reading',
    sources: 'Inbox/Reading/Sources',
    extracts: 'Inbox/Reading/Extracts',
    cards: 'Inbox/Reading/Cards',
  } };
  assert.equal(quickAdmit.isAutoAdmitInboxCandidate('Inbox/Reading/Sources/generated.md', overlap), false);
  assert.equal(quickAdmit.isAutoAdmitInboxCandidate('Inbox/Reading/Extracts/generated.md', overlap), false);
  assert.equal(quickAdmit.isAutoAdmitInboxCandidate('Inbox/Reading/Cards/generated.md', overlap), false);
  assert.equal(quickAdmit.isAutoAdmitInboxCandidate('Inbox/Reading/clip.md', overlap), true);

  assert.equal(quickAdmit.isAdmittedMarkdownFrontmatter({ type: 'source' }), true);
  assert.equal(quickAdmit.isAdmittedMarkdownFrontmatter({ type: 'extract' }), true);
  assert.equal(quickAdmit.isAdmittedMarkdownFrontmatter({ type: 'card' }), true);
  assert.equal(quickAdmit.isAdmittedMarkdownFrontmatter({ mf_id: 'uuid' }), true);
  assert.equal(quickAdmit.isAdmittedMarkdownFrontmatter({ type: 'note' }), false);
  assert.equal(quickAdmit.isAdmittedMarkdownFrontmatter({ mf_id: '  ' }), false);
  assert.equal(quickAdmit.isAdmittedMarkdownFrontmatter(null), false);
});

test('auto-admit inbox debounces 1500ms, coalesces create/rename, skips until onLayoutReady, and unload clears timers', async t => {
  const timers = withManualWindow(t);
  const { plugin, app } = createPlugin({ settings: makeSettings() });
  plugin.settings.paths.auto_admit_inbox = 'Inbox/Reading';
  const file = makeFile(app, 'Inbox/Reading/Clipped.md', {}, '# clipped');
  const calls = [];
  plugin.quickAdmitFile = async f => { calls.push(f.path); return f; };

  plugin._autoAdmitInboxReady = false;
  assert.equal(plugin._scheduleAutoAdmitInbox(file), false, 'no auto-admit before layout ready');
  assert.equal(timers.size, 0);

  plugin._autoAdmitInboxReady = true;
  assert.equal(plugin._scheduleAutoAdmitInbox(file, 'Inbox/Reading/old-name.md'), true);
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].ms, 1500);
  assert.equal(plugin._scheduleAutoAdmitInbox(file), true, 'second event replaces the pending timer');
  assert.equal(timers.size, 1, 'debounce coalesces same-path events');
  assert.deepEqual(calls, []);

  const pending = [...timers.values()][0];
  timers.delete(pending.fn.__id || [...timers.keys()][0]);
  pending.fn();
  await settle();
  assert.deepEqual(calls, [file.path], 'the coalesced timer admits the file exactly once');

  const second = makeFile(app, 'Inbox/Reading/Second.md', {}, '# second');
  plugin._scheduleAutoAdmitInbox(second);
  assert.equal(timers.size, 1);
  await plugin.onunload();
  assert.equal(timers.size, 0, 'onunload clears every pending inbox timer');
  assert.equal(plugin._autoAdmitInboxReady, false);
  assert.deepEqual(calls, [file.path], 'cleared timer never admits after unload');

  assert.match(SRC_MAIN, /this\.app\.workspace\.onLayoutReady\(\(\) => \{\n\s*this\._autoAdmitInboxReady = true;/);
  assert.match(SRC_MAIN, /this\.app\.vault\.on\('create'[\s\S]{0,240}_scheduleAutoAdmitInbox\(file\)/);
  assert.match(SRC_MAIN, /this\.app\.vault\.on\('rename'[\s\S]{0,280}_scheduleAutoAdmitInbox\(file, oldPath\)/);
  assert.match(SETTINGS_TAB, /自动纳入收件箱目录/);
  assert.match(SETTINGS_TAB, /auto_admit_inbox/);
  assert.match(SETTINGS_TAB, /Inbox\/Reading/);
});

test('auto-admit inbox silently skips already admitted Markdown and PDF files (no repeat notice), then admits a fresh Markdown', async () => {
  const { plugin, app } = createPlugin({ settings: makeSettings() });
  plugin.settings.paths.auto_admit_inbox = 'Inbox/Reading';
  plugin._autoAdmitInboxReady = true;
  const calls = [];
  plugin.quickAdmitFile = async f => { calls.push(f.path); return f; };

  const typed = makeFile(app, 'Inbox/Reading/AlreadySource.md', { type: 'source' }, '# source');
  const withId = makeFile(app, 'Inbox/Reading/HasId.md', { mf_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }, '# id');
  const before = getNotices(app).length;
  assert.equal(await plugin._runAutoAdmitInboxFile(typed.path), false);
  assert.equal(await plugin._runAutoAdmitInboxFile(withId.path), false);
  assert.equal(calls.length, 0);
  assert.equal(getNotices(app).length, before, 'silent skip does not raise a repeat-admission notice');

  const pdf = makeFile(app, 'Inbox/Reading/Book.pdf', {}, null);
  plugin.getIRRows = () => [{ fm: { type: 'source', pdf_path: pdf.path }, tfile: { path: 'Sources/Book.md' } }];
  assert.equal(await plugin._runAutoAdmitInboxFile(pdf.path), false);
  assert.equal(calls.length, 0);
  assert.equal(getNotices(app).length, before, 'existing PDF source is silent too');

  const fresh = makeFile(app, 'Inbox/Reading/Fresh.md', {}, '# fresh');
  assert.equal(await plugin._runAutoAdmitInboxFile(fresh.path), true);
  assert.deepEqual(calls, [fresh.path]);
});

function pdfFlushHarness(t) {
  const frozen = withManualWindow(t);
  const settings = makeSettings({}, '2026-12-26');
  const { plugin, app } = createPlugin({ settings, today: '2026-12-26' });
  const fm = { type: 'source', status: 'active', priority: 50, read_point: 3, total_pages: 20, pdf_path: 'Books/Book.pdf' };
  const source = makeFile(app, 'Sources/Book.md', fm, '# Book');
  const pdf = makeFile(app, 'Books/Book.pdf', {}, null);
  const view = { file: pdf, viewer: { child: { pdfViewer: { currentPageNumber: 12 } } } };
  app.workspace.getLeavesOfType = type => (type === 'pdf' ? [{ view }] : []);
  plugin._activateReadingFile = async () => {};
  plugin._syncReadingSurface = () => {};
  plugin.consumeSessionItem = async () => {};
  plugin._nextSessionTarget = () => null;
  plugin._markCollectionViewsStale = () => {};
  plugin._flushDeferredCollectionRenders = () => {};
  return { plugin, app, source, fm, view, timers: frozen };
}

test('PDF skip flushes the current page immediately and cancels its pending 1200ms timer', async t => {
  const h = pdfFlushHarness(t);
  let readPointAtConsume = null;
  h.plugin.consumeSessionItem = async () => { readPointAtConsume = h.app.vault.readFm(h.source).read_point; };
  h.plugin._schedulePdfReadPointSave(h.source, 12);
  assert.equal(h.timers.size, 1);
  assert.equal(h.plugin._pdfPageSaveTimers.has(h.source.path), true);
  assert.equal(h.plugin._pdfPendingReadPoints.get(h.source.path), 12);

  await h.plugin._runReadingAction('skip', h.source);

  assert.equal(readPointAtConsume, 12, 'page was flushed before consumeSessionItem/advancing');
  assert.equal(h.app.vault.readFm(h.source).read_point, 12, 'current page is persisted before skipping away');
  assert.equal(h.plugin._pdfPageSaveTimers.has(h.source.path), false, 'pending debounce timer is cleared');
  assert.equal(h.plugin._pdfPendingReadPoints.has(h.source.path), false);
  assert.equal(h.timers.size, 0, 'the old 1200ms timer is cancelled, not fired later');
});

test('PDF complete/flush on grade also persists the current page before the grading flow continues', async t => {
  const h = pdfFlushHarness(t);
  let readPointAtGrade = null;
  h.plugin._gradeTopic = async () => { readPointAtGrade = h.app.vault.readFm(h.source).read_point; return true; };
  h.plugin._schedulePdfReadPointSave(h.source, 12);
  assert.equal(h.timers.size, 1);
  await h.plugin._runReadingAction('complete', h.source);
  assert.equal(readPointAtGrade, 12, 'page was flushed before grading started');
  assert.equal(h.app.vault.readFm(h.source).read_point, 12);
  assert.equal(h.plugin._pdfPageSaveTimers.has(h.source.path), false);
  assert.equal(h.timers.size, 0);
});

test('PDF flush also persists a current view page when no debounce timer is pending', async t => {
  const h = pdfFlushHarness(t);
  assert.equal(h.timers.size, 0);
  assert.equal(await h.plugin._flushPdfReadPointBeforeTransition(h.source), true);
  assert.equal(h.app.vault.readFm(h.source).read_point, 12);
  assert.equal(await h.plugin._flushPdfReadPointBeforeTransition(h.source), false, 'same page with no pending timer is a no-op');
});

test('onunload flushes a pending PDF page before clearing timers (read_point survives unload)', async t => {
  const h = pdfFlushHarness(t);
  h.plugin._schedulePdfReadPointSave(h.source, 12);
  assert.equal(h.timers.size, 1);
  await h.plugin.onunload();
  assert.equal(h.app.vault.readFm(h.source).read_point, 12);
  assert.equal(h.timers.size, 0);
  assert.equal(h.plugin._pdfPageSaveTimers.size, 0);
});

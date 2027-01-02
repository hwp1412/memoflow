'use strict';

// FIX-06: On startup (after onLayoutReady sets _autoAdmitInboxReady = true),
// perform a lightweight serial catch-up scan of paths.auto_admit_inbox so
// offline / externally placed .md and .pdf files are automatically admitted
// without re-admitting already admitted or ignored files, and without moving
// original files.

const test = require('node:test');
const assert = require('node:assert/strict');

const quickAdmit = require('../src/data/quick-admit.js');
const { createPlugin, makeFile, makeSettings } = require('./helpers/obsidian-mock.js');

function hookLayoutReady(app) {
  const cbs = [];
  app.workspace.onLayoutReady = fn => { cbs.push(fn); };
  return () => { for (const fn of cbs) fn(); };
}

test('FIX-06: startup scan admits only unadmitted .md and .pdf files, skips admitted/ignored, and never duplicates on restart', async () => {
  const { plugin, app } = createPlugin({
    settings: makeSettings({
      paths: {
        auto_admit_inbox: '01-Inbox',
        sources: 'Sources',
        extracts: 'Extracts',
        cards: 'Cards',
      },
    }),
  });
  const fireLayoutReady = hookLayoutReady(app);
  plugin.__data = JSON.parse(JSON.stringify(plugin.settings));

  // 1 unadmitted .md, 1 admitted .md, 1 ignored .md, 1 unadmitted .pdf, 1 admitted .pdf
  const freshMd = makeFile(app, '01-Inbox/Fresh.md', {}, '# Fresh article\n');
  const admittedMd = makeFile(app, '01-Inbox/Admitted.md', { type: 'source', mf_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }, '# Already source\n');
  const ignoredMd = makeFile(app, '01-Inbox/Ignored.md', { mf_extract_role: 'ignored' }, '# Ignored\n');
  const freshPdf = makeFile(app, '01-Inbox/NewPaper.pdf', {}, null);
  const admittedPdf = makeFile(app, '01-Inbox/OldBook.pdf', {}, null);
  makeFile(app, 'Sources/OldBook.md', { type: 'source', source_type: 'pdf', pdf_path: '01-Inbox/OldBook.pdf', status: 'active' }, '# Old Book\n');

  const admittedCalls = [];
  const admittedPaths = new Set();
  plugin.quickAdmitFile = async file => {
    admittedCalls.push(file.path);
    admittedPaths.add(file.path);
    if (file.extension === 'md') {
      await app.fileManager.processFrontMatter(file, fm => {
        fm.type = 'source';
        fm.mf_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      });
    } else if (file.extension === 'pdf') {
      makeFile(app, 'Sources/NewPaper.md', { type: 'source', source_type: 'pdf', pdf_path: file.path, status: 'active' }, '# New Paper\n');
    }
    return file;
  };
  plugin.getIRRows = () => {
    const rows = [];
    for (const entry of app.vault.entries.values()) {
      if (entry.file.extension === 'md' && entry.frontmatter?.type === 'source') {
        rows.push({ tfile: entry.file, fm: entry.frontmatter });
      }
    }
    return rows;
  };
  plugin.replayPendingCardEvents = async () => {};
  plugin._maybeAutoStartOnOpen = async () => {};
  plugin._syncReadingSurface = () => {};
  plugin._scheduleAllCardNoteProjection = () => {};
  plugin._scheduleStatusBarRefresh = () => {};
  plugin._identityBridge = { syncFromRows() {}, onMetadataChanged() {}, onDelete() {}, onRename() {} };
  plugin.registerMarkdownCodeBlockProcessor = () => {};
  plugin.registerMarkdownPostProcessor = () => {};
  plugin.registerObsidianProtocolHandler = () => {};
  plugin.addStatusBarItem = () => ({
    addClass() {}, setText() {}, setAttribute() {}, addEventListener() {}, createSpan() { return { addClass() {}, setText() {} }; },
  });
  plugin.registerDomEvent = () => {};

  // Simulate plugin onload -> onLayoutReady()
  await plugin.onload();
  fireLayoutReady();
  await plugin._autoAdmitInboxScanPromise;

  assert.deepEqual(admittedCalls.sort(), [freshMd.path, freshPdf.path].sort());
  // Original files remain at their exact paths (never moved).
  assert.ok(app.vault.getAbstractFileByPath(freshMd.path));
  assert.ok(app.vault.getAbstractFileByPath(freshPdf.path));
  assert.ok(app.vault.getAbstractFileByPath(admittedMd.path));
  assert.ok(app.vault.getAbstractFileByPath(ignoredMd.path));
  assert.ok(app.vault.getAbstractFileByPath(admittedPdf.path));

  // Second startup scan triggers 0 repeat admissions.
  const second = await plugin._scanAutoAdmitInboxOnStartup();
  assert.equal(second.admitted, 0);
  assert.equal(admittedCalls.length, 2);
});

test('FIX-06: empty auto_admit_inbox performs no scan; isAdmittedMarkdownFrontmatter recognizes ignored role', async () => {
  assert.equal(quickAdmit.isAdmittedMarkdownFrontmatter({ mf_extract_role: 'ignored' }), true);
  assert.equal(quickAdmit.isAdmittedMarkdownFrontmatter({ mf_extract_role: 'Ignored' }), true);

  const { plugin, app } = createPlugin({
    settings: makeSettings({ paths: { auto_admit_inbox: '' } }),
  });
  makeFile(app, '01-Inbox/Fresh.md', {}, '# Fresh\n');
  let calls = 0;
  plugin.quickAdmitFile = async () => { calls += 1; };
  plugin._autoAdmitInboxReady = true;
  const summary = await plugin._scanAutoAdmitInboxOnStartup();
  assert.deepEqual(summary, { scanned: 0, admitted: 0, skipped: 0 });
  assert.equal(calls, 0);
});

test('FIX-06: unload stops an in-progress startup catch-up scan cleanly', async () => {
  const { plugin, app } = createPlugin({
    settings: makeSettings({
      paths: {
        auto_admit_inbox: '01-Inbox',
        sources: 'Sources',
        extracts: 'Extracts',
        cards: 'Cards',
      },
    }),
  });
  makeFile(app, '01-Inbox/A.md', {}, '# A\n');
  makeFile(app, '01-Inbox/B.md', {}, '# B\n');
  const seen = [];
  plugin.quickAdmitFile = async file => {
    seen.push(file.path);
    // Simulate onunload occurring during first item admission.
    await plugin.onunload();
  };
  plugin._autoAdmitInboxReady = true;
  await plugin._scanAutoAdmitInboxOnStartup();
  assert.deepEqual(seen, ['01-Inbox/A.md']);
});

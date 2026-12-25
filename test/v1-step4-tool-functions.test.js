'use strict';

// V1 Step 4 — tool-function tests covering the Step 3 pure helpers.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  cleanPdfSelectionText,
  buildPdfPageBacklink,
  appendPdfPageBacklink,
} = require('../src/data/pdf-text-cleanup.js');
const priorityCore = require('../src/data/priority.js');
const markdownTemplates = require('../src/data/markdown-templates.js');
const ignoreAction = require('../src/supermemo/ignore-action.js');
const { createPlugin, makeFile, makeSettings } = require('./helpers/obsidian-mock.js');

test('PDF cleanup joins hard-wrapped paragraphs, repairs hyphenation, and appends one exact page backlink', () => {
  assert.equal(
    cleanPdfSelectionText('The algo-\nrithm merges\nhard breaks.\n\n第二段第一行\n第二段第二行。'),
    'The algorithm merges hard breaks.\n\n第二段第一行第二段第二行。',
  );
  assert.equal(cleanPdfSelectionText('Alpha\nbeta\n\ngamma\ndelta'), 'Alpha beta\n\ngamma delta');
  assert.equal(cleanPdfSelectionText('  first line\r\nsecond line  '), 'first line second line');
  assert.equal(cleanPdfSelectionText('first line\n- second item'), 'first line\n- second item');

  assert.equal(buildPdfPageBacklink('Books/原PDF.pdf', 7), '[[Books/原PDF.pdf#page=7]]');
  assert.equal(buildPdfPageBacklink('Books/原PDF.pdf', 0), '');
  assert.equal(buildPdfPageBacklink('', 7), '');
  const linked = appendPdfPageBacklink('QUOTE', { pdfPath: 'Books/原PDF.pdf', page: 7 });
  assert.equal(linked, 'QUOTE\n\n[[Books/原PDF.pdf#page=7]]');
  assert.equal(appendPdfPageBacklink(linked, { pdfPath: 'Books/原PDF.pdf', page: 7 }), linked);
  assert.equal(appendPdfPageBacklink('QUOTE', { pdfPath: null, page: 7 }), 'QUOTE');
});

test('MF-QA-07: invalid priority produces a structured warning without rewriting the stored value', () => {
  const nonNumeric = priorityCore.diagnosePriority('banana');
  assert.equal(nonNumeric.valid, false);
  assert.equal(nonNumeric.severity, 'warning');
  assert.equal(nonNumeric.code, 'E_PRIORITY_NOT_A_NUMBER');
  assert.match(nonNumeric.message, /已保留原值/);
  assert.equal(nonNumeric.normalized, 50);

  const outOfRange = priorityCore.diagnosePriority(101);
  assert.equal(outOfRange.valid, false);
  assert.equal(outOfRange.code, 'E_PRIORITY_OUT_OF_RANGE');
  assert.equal(priorityCore.diagnosePriority(0).code, 'E_PRIORITY_OUT_OF_RANGE');
  assert.equal(priorityCore.diagnosePriority('50').normalized, 50);
  assert.equal(priorityCore.diagnosePriority(undefined).valid, true);

  const settings = makeSettings({}, '2026-12-26');
  const { plugin, app } = createPlugin({ settings, today: '2026-12-26' });
  const file = makeFile(app, 'Sources/BadPriority.md', {
    type: 'source', status: 'active', priority: 'banana',
  }, '# BadPriority\nbody text');
  const before = app.vault.readContent(file);
  plugin._notePriorityDiagnostic(file);

  assert.equal(app.vault.readContent(file), before, 'the invalid stored priority must not be rewritten');
  assert.equal(app.vault.readFm(file).priority, 'banana');
  const diagnostics = plugin.getPriorityDiagnostics(file.path);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].code, 'E_PRIORITY_NOT_A_NUMBER');
  assert.equal(diagnostics[0].value, 'banana');
});

test('Markdown template merge replaces base variables, keeps custom properties, and protects required properties', () => {
  const base = [
    '---',
    'type: extract',
    'status: pending',
    'priority: 50',
    'next_review: 2026-12-30',
    'interval: 8',
    'a_factor: 2',
    'review_count: 0',
    'last_reviewed:',
    'source: "[[Source]]"',
    'mf_id: 11111111-1111-4111-8111-111111111111',
    'tags:',
    '  - ir/extract',
    '---',
    'BASE BODY',
  ].join('\n');
  const template = [
    '---',
    'priority: 99',
    'status: active',
    'mf_id: hacked',
    'author: Me',
    'title: "{{title}}"',
    '---',
    '# {{title}}',
    '{{content}}',
    'on {{date}} {{time}}',
  ].join('\n');

  const merged = markdownTemplates.mergeTemplateContent(template, base, {
    variables: { title: 'My Extract', content: 'QUOTED BODY', date: '2026-12-26', time: '09:30' },
  });
  assert.match(merged, /^---\n/);
  assert.match(merged, /priority: 50/);
  assert.doesNotMatch(merged, /priority: 99/);
  assert.match(merged, /mf_id: 11111111-1111-4111-8111-111111111111/);
  assert.doesNotMatch(merged, /mf_id: hacked/);
  assert.match(merged, /status: pending/);
  assert.match(merged, /author: Me/);
  assert.match(merged, /title: "My Extract"/);
  assert.match(merged, /# My Extract/);
  assert.match(merged, /QUOTED BODY/);
  assert.match(merged, /on 2026-12-26 09:30/);
  assert.doesNotMatch(merged, /BASE BODY/);

  // A template without frontmatter becomes the custom body while the base's
  // required properties are preserved. A frontmatter-only template keeps the
  // base body.
  const noFm = markdownTemplates.mergeTemplateContent('## Custom body', base, {});
  assert.match(noFm, /^---\ntype: extract/);
  assert.match(noFm, /## Custom body/);
  const fmOnly = markdownTemplates.mergeTemplateContent('---\nauthor: Me\n---\n', base, {});
  assert.match(fmOnly, /author: Me/);
  assert.match(fmOnly, /BASE BODY/);
  assert.equal(markdownTemplates.renderTemplateVariables('{{unknown}}', {}), '{{unknown}}');
});

test('Ignore and restore use mf_ignored_prev_status, preserve scheduling fields, and clear all ignore markers', () => {
  const original = {
    type: 'extract',
    status: 'pending',
    priority: 42,
    mf_interval_days: 9,
    a_factor: 2.1,
    review_count: 4,
    mf_extract_role: 'task',
    mf_id: '22222222-2222-4222-8222-222222222222',
  };
  const ignored = ignoreAction.planIgnoreExtract(original, { today: '2026-12-26', reason: 'covered' });
  assert.equal(ignored.ok, true);
  assert.equal(ignored.patch.status, 'dismissed');
  assert.equal(ignored.patch.mf_extract_role, 'ignored');
  assert.equal(ignored.patch.mf_ignored_prev_status, 'pending');
  assert.equal(ignored.patch.mf_ignored_prev_role, 'task');
  assert.equal(ignored.nextFm.priority, 42);
  assert.equal(ignored.nextFm.a_factor, 2.1);
  assert.equal(ignored.nextFm.mf_interval_days, 9);

  const restored = ignoreAction.planRestoreIgnored(ignored.nextFm);
  assert.equal(restored.ok, true);
  assert.equal(restored.patch.status, 'pending');
  assert.equal(restored.nextFm.mf_extract_role, 'task');
  for (const key of ['mf_ignored_at', 'mf_ignored_reason', 'mf_ignored_prev_status', 'mf_ignored_prev_role']) {
    assert.equal(Object.prototype.hasOwnProperty.call(restored.nextFm, key), false, `restore removes ${key}`);
  }
  assert.equal(restored.nextFm.priority, 42);
  assert.equal(restored.nextFm.a_factor, 2.1);
  assert.equal(restored.nextFm.mf_interval_days, 9);
  assert.equal(restored.nextFm.review_count, 4);

  // A legacy/partial ignored record without a saved status falls back to active.
  const legacyIgnored = { type: 'extract', status: 'dismissed', mf_extract_role: 'ignored' };
  assert.equal(ignoreAction.planRestoreIgnored(legacyIgnored).patch.status, 'active');
});

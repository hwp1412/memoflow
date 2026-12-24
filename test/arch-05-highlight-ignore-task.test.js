'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  BUILTIN_HIGHLIGHT_PRESETS,
  DEFAULT_HIGHLIGHT_STYLE_ID,
  validatePreset,
  listHighlightPresets,
  resolveHighlightPreset,
  wrapHighlightMarkup,
  stripHighlightMarkup,
  parseHighlightSpans,
  buildHighlightStyleCss,
  planIgnoreExtract,
  planRestoreIgnored,
  isIgnoredExtract,
  filterOutIgnored,
  listIgnoredExtracts,
  planTaskExtract,
  planPromoteToTask,
  planCompleteTask,
  planReopenTask,
  classifyTaskUrgency,
  excludeTaskExtracts,
  filterTaskExtracts,
  summarizeTaskChecklist,
  isTaskExtract,
} = require('../src/supermemo/index.js');

// --- Highlight Styles ---

test('highlight-styles provides built-in semantic presets and preserves ir-excerpt-text class', () => {
  const presets = listHighlightPresets();
  const ids = presets.map(p => p.id);
  assert.ok(ids.includes('keypoint'));
  assert.ok(ids.includes('question'));
  assert.ok(ids.includes('definition'));
  assert.ok(ids.includes('to-card'));
  assert.equal(BUILTIN_HIGHLIGHT_PRESETS.length >= 4, true);

  const wrapped = wrapHighlightMarkup('渐进阅读的核心是分批消化', 'to-card');
  assert.equal(wrapped.ok, true);
  assert.equal(wrapped.styleId, 'to-card');
  assert.equal(
    wrapped.markup,
    '<mark class="ir-excerpt-text mf-hl-to-card" data-mf-hl="to-card">渐进阅读的核心是分批消化</mark>',
  );
  assert.deepEqual(wrapped.frontmatterMeta, { mf_highlight_style: 'to-card' });
  assert.equal(stripHighlightMarkup(wrapped.markup), '渐进阅读的核心是分批消化');
});

test('highlight-styles parses spans by semantic style and rejects CSS injection colors', () => {
  const sample = [
    wrapHighlightMarkup('结论 A', 'keypoint').markup,
    ' 补充说明 ',
    wrapHighlightMarkup('待查证 B', 'question').markup,
    ' ',
    wrapHighlightMarkup('挖空候选 C', 'to-card').markup,
  ].join('');

  const all = parseHighlightSpans(sample);
  assert.equal(all.length, 3);
  assert.deepEqual(all.map(s => s.styleId), ['keypoint', 'question', 'to-card']);

  const onlyCards = parseHighlightSpans(sample, { styleId: 'to-card' });
  assert.equal(onlyCards.length, 1);
  assert.equal(onlyCards[0].text, '挖空候选 C');

  const badPreset = validatePreset({
    id: 'evil',
    label: 'Evil',
    lightBg: 'red; background-image: url(javascript:alert(1))',
  });
  assert.equal(badPreset.ok, false);
  assert.equal(badPreset.code, 'E_PRESET_COLOR_INVALID');

  const customPreset = {
    id: 'formula',
    label: '公式',
    lightBg: 'rgba(100, 149, 237, 0.25)',
    lightBorder: '#3b6fd8',
  };
  const css = buildHighlightStyleCss([customPreset], { scopeSelector: '.markdown-preview-view' });
  assert.ok(css.includes('--mf-hl-formula-bg: rgba(100, 149, 237, 0.25);'));
  assert.ok(css.includes('.markdown-preview-view mark.mf-hl-formula'));
  assert.ok(css.includes('.theme-dark'));
  assert.equal(resolveHighlightPreset('', []).id, DEFAULT_HIGHLIGHT_STYLE_ID);
});

// --- Ignore Action ---

test('ignore-action preserves content and scheduling fields, and restores reversibly', () => {
  const originalFm = {
    type: 'extract',
    status: 'active',
    priority: 30,
    mf_id: '11111111-1111-4111-8111-111111111111',
    mf_ideal_due: '2026-12-20',
    mf_not_before: '2026-12-22',
    mf_interval_days: 12,
    interval: 12,
    a_factor: 1.8,
    review_count: 4,
    last_reviewed: '2026-12-08',
  };

  const ignorePlan = planIgnoreExtract(originalFm, {
    today: '2026-12-25',
    reason: '暂时不需要复习，但保留原文参考',
    removeFromQueue: true,
  });
  assert.equal(ignorePlan.ok, true);
  assert.equal(ignorePlan.noop, false);
  assert.equal(ignorePlan.preservesBody, true);
  assert.equal(ignorePlan.nextFm.mf_extract_role, 'ignored');
  assert.equal(ignorePlan.nextFm.status, 'dismissed');
  assert.equal(ignorePlan.nextFm.mf_ignored_at, '2026-12-25');
  assert.equal(ignorePlan.nextFm.mf_ignored_prev_status, 'active');

  // Scheduling fields MUST NOT be polluted!
  assert.equal(ignorePlan.nextFm.mf_interval_days, 12);
  assert.equal(ignorePlan.nextFm.interval, 12);
  assert.equal(ignorePlan.nextFm.a_factor, 1.8);
  assert.equal(ignorePlan.nextFm.review_count, 4);
  assert.equal(ignorePlan.nextFm.last_reviewed, '2026-12-08');
  assert.equal(ignorePlan.nextFm.mf_ideal_due, '2026-12-20');
  assert.equal(ignorePlan.nextFm.mf_not_before, '2026-12-22');
  assert.equal(ignorePlan.nextFm.priority, 30);

  // Original input object must remain untouched (purity).
  assert.equal(originalFm.status, 'active');
  assert.equal(originalFm.mf_extract_role, undefined);

  // Re-ignoring is idempotent noop.
  const secondIgnore = planIgnoreExtract(ignorePlan.nextFm, { today: '2026-12-26' });
  assert.equal(secondIgnore.ok, true);
  assert.equal(secondIgnore.noop, true);

  // Full reversible restore!
  const restorePlan = planRestoreIgnored(ignorePlan.nextFm);
  assert.equal(restorePlan.ok, true);
  assert.equal(restorePlan.nextFm.status, 'active');
  assert.equal(restorePlan.nextFm.mf_extract_role, undefined);
  assert.equal(restorePlan.nextFm.mf_ignored_at, undefined);
  assert.equal(restorePlan.nextFm.mf_ignored_reason, undefined);
  assert.equal(restorePlan.nextFm.mf_ignored_prev_status, undefined);
  // Scheduling fields remain identical after round-trip.
  assert.deepEqual(restorePlan.nextFm, originalFm);
});

test('ignore-action restores prior extract role and filters lists cleanly', () => {
  const taskFm = { type: 'extract', status: 'active', mf_extract_role: 'task', priority: 20, review_count: 0 };
  const ignored = planIgnoreExtract(taskFm, { today: '2026-12-25', removeFromQueue: false });
  assert.equal(ignored.ok, true);
  assert.equal(ignored.nextFm.status, 'active');
  assert.equal(ignored.nextFm.mf_ignored_prev_role, 'task');

  const restored = planRestoreIgnored(ignored.nextFm);
  assert.equal(restored.ok, true);
  assert.equal(restored.nextFm.mf_extract_role, 'task');

  const rows = [
    { path: 'a.md', fm: { type: 'extract', status: 'active' } },
    { path: 'b.md', fm: ignored.nextFm },
  ];
  assert.equal(isIgnoredExtract(ignored.nextFm), true);
  assert.deepEqual(filterOutIgnored(rows).map(r => r.path), ['a.md']);
  assert.deepEqual(listIgnoredExtracts(rows).map(r => r.path), ['b.md']);
});

// --- Task Extract ---

test('task-extract plans, classifies urgency, filters, and isolates tasks from reading stream', () => {
  const plan = planTaskExtract({
    body: '核对论文附录 B 中的所有公式推导',
    sourceTitle: 'SuperMemo Paper',
    priority: 15,
    deadline: '2026-12-27',
    today: '2026-12-25',
    tags: ['math', 'research'],
    mfId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
    mfParentId: 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB',
    mfRootId: 'CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC',
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.frontmatter.mf_id, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  assert.equal(plan.frontmatter.mf_parent_id, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  assert.equal(plan.frontmatter.mf_root_id, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc');
  assert.equal(plan.frontmatter.mf_extract_role, 'task');
  assert.equal(plan.frontmatter.mf_task_deadline, '2026-12-27');
  assert.equal(plan.frontmatter.mf_task_status, 'open');
  assert.equal(plan.urgency.state, 'due_soon');
  assert.equal(plan.urgency.daysUntilDeadline, 2);
  assert.equal(isTaskExtract(plan.frontmatter), true);
  assert.ok(plan.content.includes('mf_extract_role: task'));
  assert.ok(plan.content.includes('mf_task_deadline: 2026-12-27'));

  // Invalid deadline rejected.
  const badDate = planTaskExtract({ body: 'bad', today: '2026-12-25', deadline: '2026-02-30' });
  assert.equal(badDate.ok, false);
  assert.equal(badDate.code, 'E_DEADLINE_INVALID');

  const overdueTask = {
    path: 'tasks/t1.md',
    fm: { type: 'extract', mf_extract_role: 'task', mf_task_status: 'open', mf_task_deadline: '2026-12-20', priority: 40, tags: ['research'] },
  };
  const todayTask = {
    path: 'tasks/t2.md',
    fm: { type: 'extract', mf_extract_role: 'task', mf_task_status: 'open', mf_task_deadline: '2026-12-25', priority: 10, tags: ['math'] },
  };
  const noDeadlineTask = {
    path: 'tasks/t3.md',
    fm: { type: 'extract', mf_extract_role: 'task', mf_task_status: 'open', mf_task_deadline: null, priority: 5, tags: ['research'] },
  };
  const normalExtract = {
    path: 'extracts/e1.md',
    fm: { type: 'extract', status: 'active', priority: 20 },
  };

  const all = [normalExtract, noDeadlineTask, todayTask, overdueTask];
  assert.deepEqual(excludeTaskExtracts(all).map(x => x.path), ['extracts/e1.md']);

  const openOrdered = filterTaskExtracts(all, { status: 'open', today: '2026-12-25' });
  assert.deepEqual(openOrdered.map(x => x.path), ['tasks/t1.md', 'tasks/t2.md', 'tasks/t3.md']);

  const onlyOverdue = filterTaskExtracts(all, { overdueOnly: true, today: '2026-12-25' });
  assert.deepEqual(onlyOverdue.map(x => x.path), ['tasks/t1.md']);

  const summary = summarizeTaskChecklist(all, '2026-12-25');
  assert.equal(summary.counts.open, 3);
  assert.equal(summary.counts.overdue, 1);
  assert.equal(summary.counts.dueToday, 1);
  assert.equal(summary.counts.noDeadline, 1);
});

test('task-extract promote, complete, and reopen never mutate reading review_count', () => {
  const existing = {
    type: 'extract',
    status: 'active',
    priority: 50,
    mf_interval_days: 6,
    a_factor: 1.8,
    review_count: 2,
  };
  const promoted = planPromoteToTask(existing, { deadline: '2026-12-30', priority: 20, today: '2026-12-25' });
  assert.equal(promoted.ok, true);
  assert.equal(promoted.nextFm.mf_extract_role, 'task');
  assert.equal(promoted.nextFm.review_count, 2);
  assert.equal(promoted.nextFm.mf_interval_days, 6);

  const completed = planCompleteTask(promoted.nextFm, { today: '2026-12-26' });
  assert.equal(completed.ok, true);
  assert.equal(completed.nextFm.mf_task_status, 'done');
  assert.equal(completed.nextFm.mf_task_completed_at, '2026-12-26');
  assert.equal(completed.nextFm.status, 'done');
  assert.equal(completed.nextFm.review_count, 2);
  assert.equal(classifyTaskUrgency(completed.nextFm, '2026-12-26').state, 'completed');

  const reopened = planReopenTask(completed.nextFm, { deadline: '2027-01-05' });
  assert.equal(reopened.ok, true);
  assert.equal(reopened.nextFm.mf_task_status, 'open');
  assert.equal(reopened.nextFm.status, 'active');
  assert.equal(reopened.nextFm.mf_task_deadline, '2027-01-05');
  assert.equal(reopened.nextFm.review_count, 2);
});

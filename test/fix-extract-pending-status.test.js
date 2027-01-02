'use strict';

// Regression test: Unified topic creation must write `status: active` instead of
// leaving the legacy draft's `status: pending` behind (which caused every newly
// created extract to be excluded from the Unified queue and dashboard as
// STATUS_UNSUPPORTED).

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildExtractContent } = require('../src/data/extract.js');
const {
  issueSyntheticCreationAuthorization,
  planTopicCreation,
  composeCreationContent,
  executeTopicCreation,
} = require('../src/integration/topic-creation-host.js');
const { projectTopic } = require('../src/integration/topic-projection.js');
const {
  buildUnifiedQueue,
  buildUnifiedDashboardModel,
} = require('../src/integration/unified-queue-source.js');
const { createPlugin, makeFile, makeSettings, withFrozenDate } = require('./helpers/obsidian-mock.js');
const { uuid } = require('./helpers/unified-fixtures.js');

test('composeCreationContent replaces legacy status: pending in-place with status: active', () => {
  const parentId = uuid(10);
  const draft = buildExtractContent({
    sourceTitle: '渐进阅读的认知架构',
    body: '这是一段摘录正文。',
    priority: 50,
    interval: 8,
    nextReview: '06-01-2027',
    dateAdded: '29-12-2026',
    page: 2,
    citation: '[[Book.pdf#page=2|渐进阅读的认知架构 · p.2]]',
  });
  assert.match(draft, /^status: pending$/m);

  const plan = planTopicCreation({
    requestId: 'extract:Extracts/2026-12-29 22-18-57.md',
    kind: 'extract',
    priority: 50,
    parentId,
    rootId: parentId,
    today: '2026-12-29',
  });
  const composed = composeCreationContent({
    content: draft,
    topic: plan.topic,
    nextReview: iso => {
      const [y, m, d] = iso.split('-');
      return `${d}-${m}-${y}`;
    },
  });

  assert.equal((composed.match(/^status:/gm) || []).length, 1);
  assert.match(composed, /^status: active$/m);
  assert.doesNotMatch(composed, /^status: pending$/m);
  assert.match(composed, /^mf_ideal_due: 2026-12-31$/m);
  assert.match(composed, /^mf_interval_days: 2$/m);
  assert.match(composed, /^interval: 2$/m);
  assert.match(composed, /^a_factor: 1\.8$/m);
  assert.match(composed, /^next_review: 31-12-2026$/m);
  assert.match(composed, /^page: 2$/m);
  assert.match(composed, /这是一段摘录正文。/);
});

test('composeCreationContent emits status: active when draft omits status line', () => {
  const draft = [
    '---',
    'type: extract',
    'source: "[[Root]]"',
    'priority: 50',
    '---',
    '',
    'body',
    '',
  ].join('\n');
  const parentId = uuid(11);
  const plan = planTopicCreation({
    requestId: 'extract:no-status',
    kind: 'extract',
    priority: 50,
    parentId,
    rootId: parentId,
    today: '2026-12-29',
  });
  const composed = composeCreationContent({
    content: draft,
    topic: plan.topic,
    nextReview: plan.topic.mf_ideal_due,
  });
  assert.equal((composed.match(/^status:/gm) || []).length, 1);
  assert.match(composed, /^status: active$/m);
});

test('composeCreationContent rejects duplicate status lines in draft frontmatter', () => {
  const draft = [
    '---',
    'type: extract',
    'status: pending',
    'status: active',
    'priority: 50',
    '---',
    '',
    'body',
    '',
  ].join('\n');
  const parentId = uuid(12);
  const plan = planTopicCreation({
    requestId: 'extract:dup-status',
    kind: 'extract',
    priority: 50,
    parentId,
    rootId: parentId,
    today: '2026-12-29',
  });
  assert.throws(
    () => composeCreationContent({ content: draft, topic: plan.topic, nextReview: plan.topic.mf_ideal_due }),
    error => error.code === 'E_FRONTMATTER_DUPLICATE_KEY',
  );
});

test('executeTopicCreation read-back rejects a persisted status mismatch', async () => {
  const files = new Map();
  const vault = {
    getAbstractFileByPath: p => (files.has(p) ? { path: p } : null),
    read: async f => files.get(f.path).replace('status: active', 'status: pending'),
    create: async (p, content) => { files.set(p, content); return { path: p }; },
  };
  const parentId = uuid(13);
  const plan = planTopicCreation({
    requestId: 'extract:readback-status',
    kind: 'extract',
    priority: 50,
    parentId,
    rootId: parentId,
    today: '2026-12-29',
  });
  const content = composeCreationContent({
    content: '---\ntype: extract\nstatus: pending\npriority: 50\n---\n\nbody\n',
    topic: plan.topic,
    nextReview: plan.topic.mf_ideal_due,
  });
  const outcome = await executeTopicCreation({
    plan,
    vault,
    path: 'Extracts/BadReadback.md',
    content,
    authorization: issueSyntheticCreationAuthorization(),
  });
  assert.equal(outcome.status, 'partial');
  assert.equal(outcome.verified, false);
  assert.equal(outcome.diagnostics[0].code, 'E_READBACK_MISMATCH');
  assert.equal(outcome.diagnostics[0].persistedStatus, 'pending');
  assert.equal(outcome.diagnostics[0].expectedStatus, 'active');
});

test('e2e: extract created on 2026-12-29 becomes overdue in Unified queue and dashboard on 2027-01-02', async t => {
  withFrozenDate(t, new Date('2026-12-29T14:18:57Z'));
  const settings = makeSettings({
    misc: { date_format: 'DD-MM-YYYY' },
  }, '2026-12-29');
  const { plugin, app } = createPlugin({ settings, today: '2026-12-29' });
  plugin.settings.mf_us1_mode = 'unified';
  plugin.__mfUs1CreationAuthorization = issueSyntheticCreationAuthorization();

  const parentId = uuid(20);
  const sourceFile = makeFile(app, 'Sources/Book.md', {
    type: 'source',
    status: 'active',
    priority: 50,
    mf_id: parentId,
    mf_root_id: parentId,
    mf_revision: 0,
    mf_scheduler_version: 1,
    mf_ideal_due: '2027-01-10',
    mf_not_before: 'null',
    mf_interval_days: 12,
    a_factor: 1.8,
    review_count: 0,
  }, '# Book\n');

  const draft = buildExtractContent({
    sourceTitle: 'Book',
    body: '渐进阅读可以严格界定为……',
    priority: 50,
    interval: 8,
    nextReview: '06-01-2027',
    dateAdded: '29-12-2026',
    page: 2,
    citation: '[[Book.pdf#page=2|Book · p.2]]',
  });
  const extractPath = 'Extracts/2026-12-29 22-18-57.md';
  const creation = await plugin._mfUs1CreateTopicFromHost({
    requestId: `extract:${extractPath}`,
    kind: 'extract',
    priority: 50,
    parentFile: sourceFile,
    path: extractPath,
    content: draft,
  });

  assert.equal(creation.handled, true);
  assert.equal(creation.outcome.status, 'applied');
  assert.equal(creation.outcome.verified, true);

  const createdFile = app.vault.getAbstractFileByPath(extractPath);
  const raw = app.vault.readContent(createdFile);
  assert.match(raw, /^status: active$/m);
  assert.doesNotMatch(raw, /^status: pending$/m);

  const fm = app.vault.readFm(createdFile);
  assert.equal(fm.status, 'active');
  assert.equal(fm.mf_ideal_due, '2026-12-31');

  const projected = projectTopic({ tfile: createdFile, fm }, { mode: 'unified' });
  assert.equal(projected.writable, true);
  assert.equal(projected.queueEligible, true);
  assert.deepEqual(projected.blockers, []);

  const rows = [{ tfile: createdFile, fm }];
  const queueResult = buildUnifiedQueue({ rows, mode: 'unified', today: '2027-01-02' });
  assert.equal(queueResult.queue.selected.length, 1);
  assert.equal(queueResult.queue.selected[0].path, extractPath);
  assert.ok(queueResult.queue.selected[0].overdueDays >= 2);

  const dashboard = buildUnifiedDashboardModel({ rows, mode: 'unified', today: '2027-01-02' });
  assert.equal(dashboard.queue.selected.length, 1);
  assert.ok(dashboard.model.topics.some(topic => topic.path === extractPath || topic.stableId === fm.mf_id));
  assert.ok((dashboard.model.counts?.overdue ?? 0) >= 1 || dashboard.queue.selected[0].overdueDays >= 2);
});

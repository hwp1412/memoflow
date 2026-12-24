'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const topicCore = require('../topic-core.js');
const {
  planWritingOutline,
  planDraftSection,
  planDraftIteration,
  compileWritingDraft,
  isWritingOutline,
  isWritingDraft,
  parseTopicItemRatio,
  normalizeTopicItemRatio,
  interleaveByRatio,
  describeTopicItemRatio,
} = require('../src/supermemo/index.js');

// --- Incremental Writing ---

test('incremental-writing creates outline and sections reusing standard MF-US-1 Topic metadata', () => {
  const plan = planWritingOutline({
    projectTitle: '增量写作方法论',
    thesis: '把长文拆解为可独立排期迭代的草稿块。',
    sections: [
      { title: '引言', body: '为什么线性写作容易卡壳。', stage: 'draft' },
      { title: '核心工作流', body: '拆分、排期、多轮修订与合稿。', stage: 'outline' },
    ],
    priority: 50,
    today: '2026-12-25',
    mfId: 'DDDDDDDD-DDDD-4DDD-8DDD-DDDDDDDDDDDD',
  });

  assert.equal(plan.ok, true);
  assert.equal(plan.outline.frontmatter.mf_id, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd');
  assert.equal(plan.sections[0].frontmatter.mf_parent_id, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd');
  assert.equal(plan.sections[0].frontmatter.mf_root_id, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd');
  assert.equal(isWritingOutline(plan.outline.frontmatter), true);
  assert.equal(plan.outline.frontmatter.type, 'source');
  assert.equal(plan.outline.frontmatter.mf_interval_days, 3); // MF-US-1 P50 source I0=3
  assert.equal(plan.outline.frontmatter.mf_ideal_due, '2026-12-28');
  assert.equal(plan.outline.frontmatter.a_factor, 1.5);

  assert.equal(plan.sections.length, 2);
  assert.equal(isWritingDraft(plan.sections[0].frontmatter), true);
  assert.equal(plan.sections[0].frontmatter.type, 'extract');
  assert.equal(plan.sections[0].frontmatter.mf_interval_days, 2); // MF-US-1 P50 extract I0=2
  assert.equal(plan.sections[0].frontmatter.mf_ideal_due, '2026-12-27');
  assert.equal(plan.sections[0].frontmatter.a_factor, 1.8);
  assert.equal(plan.sections[0].frontmatter.mf_writing_order, 1);
  assert.equal(plan.sections[1].frontmatter.mf_writing_order, 2);
});

test('incremental-writing records draft iterations without mutating scheduling fields and compiles ordered manuscript', () => {
  const sec2 = planDraftSection({
    projectTitle: '测试书稿',
    sectionTitle: '第二节',
    body: '<mark class="ir-excerpt-text mf-hl-keypoint" data-mf-hl="keypoint">关键论点</mark>内容。<!--ir-readpoint-->',
    order: 2,
    stage: 'draft',
    priority: 30,
    today: '2026-12-25',
  });
  const sec1 = planDraftSection({
    projectTitle: '测试书稿',
    sectionTitle: '第一节',
    body: '开篇背景介绍。',
    order: 1,
    stage: 'revise',
    priority: 30,
    today: '2026-12-25',
  });
  assert.equal(sec1.ok, true);
  assert.equal(sec2.ok, true);

  const iter = planDraftIteration(sec2.frontmatter, {
    today: '2026-12-27',
    nextStage: 'polish',
    wordCountDelta: 120,
    note: '补全了案例对比',
  });
  assert.equal(iter.ok, true);
  assert.equal(iter.nextFm.mf_writing_iteration, 1);
  assert.equal(iter.nextFm.mf_writing_stage, 'polish');
  assert.equal(iter.nextFm.mf_writing_last_iterated, '2026-12-27');
  assert.equal(iter.mutatesSchedulingFieldsDirectly, false);
  // Standard scheduling fields untouched by iteration metadata update.
  assert.equal(iter.nextFm.mf_interval_days, sec2.frontmatter.mf_interval_days);
  assert.equal(iter.nextFm.review_count, 0);
  assert.equal(iter.recommendedTopicEvent, 'ADVANCED');

  const compiled = compileWritingDraft(
    [
      { path: 'b.md', fm: iter.nextFm, content: sec2.content },
      { path: 'a.md', fm: sec1.frontmatter, content: sec1.content },
      { path: 'ignored.md', fm: { mf_extract_role: 'ignored', mf_writing_order: 3 }, content: '不应导出' },
    ],
    { projectTitle: '测试书稿', includeStageComments: true },
  );
  assert.equal(compiled.ok, true);
  assert.equal(compiled.sectionCount, 2);
  assert.ok(compiled.markdown.indexOf('## 第一节') < compiled.markdown.indexOf('## 第二节'));
  assert.equal(compiled.markdown.includes('<mark'), false);
  assert.equal(compiled.markdown.includes('ir-readpoint'), false);
  assert.equal(compiled.markdown.includes('不应导出'), false);
  assert.ok(compiled.markdown.includes('关键论点内容。'));
  assert.equal(compiled.stageBreakdown.revise, 1);
  assert.equal(compiled.stageBreakdown.polish, 1);
  assert.deepEqual(compiled.missingOrders, []);
});

// --- Topic / Item Ratio + topic-core.js 1:1 Regression ---

function makeMixedPool() {
  const item = (name, type, score) => ({ name, fm: { type }, score });
  return [
    item('t1', 'source', 10),
    item('t2', 'extract', 8),
    item('t3', 'source', 6),
    item('t4', 'extract', 4),
    item('c1', 'card', 9),
    item('c2', 'card', 7),
    item('c3', 'card', 5),
    item('c4', 'card', 3),
    item('c5', 'card', 1),
  ];
}

test('topic-core.js interleaveLearningItems keeps 100% 1:1 backward compatibility when options omitted or 1:1', () => {
  const pool = makeMixedPool();
  const score = x => x.score;

  const legacyDefault = topicCore.interleaveLearningItems(pool, score).map(x => x.name);
  const explicit1to1 = topicCore.interleaveLearningItems(pool, score, '1:1').map(x => x.name);
  const explicitObj = topicCore.interleaveLearningItems(pool, score, { topicRatio: 1, itemRatio: 1 }).map(x => x.name);

  assert.deepEqual(legacyDefault, ['t1', 'c1', 't2', 'c2', 't3', 'c3', 't4', 'c4', 'c5']);
  assert.deepEqual(explicit1to1, legacyDefault);
  assert.deepEqual(explicitObj, legacyDefault);

  // Also verify card-starts case when top card outscores top topic.
  const cardTopPool = [
    { name: 't1', fm: { type: 'source' }, score: 5 },
    { name: 't2', fm: { type: 'extract' }, score: 3 },
    { name: 'c1', fm: { type: 'card' }, score: 9 },
    { name: 'c2', fm: { type: 'card' }, score: 7 },
  ];
  assert.deepEqual(
    topicCore.interleaveLearningItems(cardTopPool, score).map(x => x.name),
    ['c1', 't1', 'c2', 't2'],
  );
  assert.deepEqual(
    topicCore.interleaveLearningItems(cardTopPool, score, { topicRatio: 1, itemRatio: 1 }).map(x => x.name),
    ['c1', 't1', 'c2', 't2'],
  );
});

test('topic-item-ratio supports 1:3, 2:1, topics-first, cards-first, custom ratio, and rejects invalid inputs', () => {
  const pool = makeMixedPool();
  const score = x => x.score;

  assert.deepEqual(
    topicCore.interleaveLearningItems(pool, score, '1:3').map(x => x.name),
    ['t1', 'c1', 'c2', 'c3', 't2', 'c4', 'c5', 't3', 't4'],
  );
  assert.deepEqual(
    topicCore.interleaveLearningItems(pool, score, '2:1').map(x => x.name),
    ['t1', 't2', 'c1', 't3', 't4', 'c2', 'c3', 'c4', 'c5'],
  );
  assert.deepEqual(
    topicCore.interleaveLearningItems(pool, score, 'topics-first').map(x => x.name),
    ['t1', 't2', 't3', 't4', 'c1', 'c2', 'c3', 'c4', 'c5'],
  );
  assert.deepEqual(
    topicCore.interleaveLearningItems(pool, score, 'cards-first').map(x => x.name),
    ['c1', 'c2', 'c3', 'c4', 'c5', 't1', 't2', 't3', 't4'],
  );
  assert.deepEqual(
    interleaveByRatio(pool, score, { topicRatio: 3, itemRatio: 2 }).map(x => x.name),
    ['t1', 't2', 't3', 'c1', 'c2', 't4', 'c3', 'c4', 'c5'],
  );

  assert.equal(parseTopicItemRatio('0:1').mode, 'cards-first');
  assert.equal(parseTopicItemRatio('2:0').mode, 'topics-first');
  assert.equal(normalizeTopicItemRatio('0:0').ok, false);
  assert.equal(normalizeTopicItemRatio('invalid-preset').ok, false);
  assert.equal(normalizeTopicItemRatio({ topicRatio: -1, itemRatio: 2 }).ok, false);
  assert.ok(describeTopicItemRatio('1:3').includes('1:3'));
});

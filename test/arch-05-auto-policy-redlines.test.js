'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  planAutoSort,
  planAutoPostpone,
  assertPolicyExecutionAllowed,
  IMMUTABLE_SCHEDULING_FIELDS,
} = require('../src/supermemo/index.js');

function makeTopic(idSuffix, overrides = {}) {
  return {
    mf_id: `00000000-0000-4000-8000-${String(idSuffix).padStart(12, '0')}`,
    type: 'extract',
    status: 'active',
    priority: 50,
    mf_ideal_due: '2026-12-20',
    mf_not_before: null,
    mf_interval_days: 8,
    a_factor: 1.8,
    review_count: 3,
    last_reviewed: '2026-12-12',
    mf_revision: 2,
    mf_scheduler_version: 1,
    estimated_minutes: 10,
    ...overrides,
  };
}

test('auto-sort produces read-only preview across strategies without mutating scheduling fields', () => {
  const topics = [
    makeTopic(1, { priority: 60, mf_ideal_due: '2026-12-01', estimated_minutes: 15 }),
    makeTopic(2, { priority: 15, mf_ideal_due: '2026-12-25', estimated_minutes: 5 }),
    makeTopic(3, { priority: 35, mf_ideal_due: '2026-12-18', estimated_minutes: 10 }),
  ];
  const snapshot = JSON.stringify(topics);

  const mfOrder = planAutoSort(topics, { today: '2026-12-25', mode: 'unified', strategy: 'mf-us-1' });
  assert.equal(mfOrder.ok, true);
  assert.equal(mfOrder.writesFrontmatter, false);
  assert.deepEqual(mfOrder.mutatedFields, []);
  assert.equal(mfOrder.requiresConfirmation, true);
  assert.equal(mfOrder.allowSilentExecution, false);
  // Topic 2 (P15) ranks first.
  assert.equal(mfOrder.ordered[0].stableId, topics[1].mf_id);

  const overdueFirst = planAutoSort(topics, { today: '2026-12-25', mode: 'unified', strategy: 'overdue-first' });
  assert.equal(overdueFirst.ok, true);
  // Topic 1 (overdue 24d) ranks first under overdue-first.
  assert.equal(overdueFirst.ordered[0].stableId, topics[0].mf_id);

  const quickWins = planAutoSort(topics, { today: '2026-12-25', mode: 'unified', strategy: 'quick-wins' });
  assert.equal(quickWins.ok, true);
  assert.equal(quickWins.ordered[0].stableId, topics[1].mf_id);

  // Input untouched.
  assert.equal(JSON.stringify(topics), snapshot);
});

test('MF-US-1 R4 REDLINE: silent auto-execution is strictly forbidden in Unified and Shadow modes', () => {
  const topics = [makeTopic(1), makeTopic(2), makeTopic(3), makeTopic(4)];

  const silentSortUnified = planAutoSort(topics, { today: '2026-12-25', mode: 'unified', executeSilently: true });
  assert.equal(silentSortUnified.ok, false);
  assert.equal(silentSortUnified.blocked, true);
  assert.equal(silentSortUnified.code, 'E_SILENT_EXECUTION_FORBIDDEN');

  const silentPostponeUnified = planAutoPostpone(topics, { today: '2026-12-25', mode: 'unified', executeSilently: true });
  assert.equal(silentPostponeUnified.ok, false);
  assert.equal(silentPostponeUnified.blocked, true);
  assert.equal(silentPostponeUnified.code, 'E_SILENT_EXECUTION_FORBIDDEN');

  const silentPostponeShadow = planAutoPostpone(topics, { today: '2026-12-25', mode: 'shadow', executeSilently: true });
  assert.equal(silentPostponeShadow.ok, false);
  assert.equal(silentPostponeShadow.code, 'E_SILENT_EXECUTION_FORBIDDEN');
});

test('MF-US-1 A7 REDLINE: auto-postpone ONLY proposes mf_not_before, protects high priority, never mutates interval/A-Factor/review_count', () => {
  const topics = [
    makeTopic(1, { priority: 10, estimated_minutes: 15, mf_interval_days: 5, a_factor: 1.5, review_count: 1 }),
    makeTopic(2, { priority: 25, estimated_minutes: 15, mf_interval_days: 10, a_factor: 1.8, review_count: 4 }),
    makeTopic(3, { priority: 55, estimated_minutes: 15, mf_interval_days: 14, a_factor: 2.0, review_count: 6 }),
    makeTopic(4, { priority: 75, estimated_minutes: 15, mf_interval_days: 20, a_factor: 2.2, review_count: 9 }),
  ];
  const beforeJson = JSON.stringify(topics);

  const plan = planAutoPostpone(topics, {
    today: '2026-12-25',
    mode: 'unified',
    windowDays: 7,
    dailyBudgetMinutes: 30,
    protectTopPriority: 20,
    batchId: 'batch-overload-01',
  });

  assert.equal(plan.ok, true);
  assert.equal(plan.triggered, true);
  assert.equal(plan.status, 'planned');
  assert.equal(plan.requiresConfirmation, true);
  assert.equal(plan.allowSilentExecution, false);
  assert.deepEqual(plan.mutatedFields, ['mf_not_before']);
  assert.deepEqual(plan.untouchedSchedulingFields, [...IMMUTABLE_SCHEDULING_FIELDS]);

  // P10 must be protected and never postponed.
  assert.deepEqual(plan.protectedItems.map(i => i.stableId), [topics[0].mf_id]);
  // P25 fits within today's 30m budget alongside P10.
  assert.deepEqual(plan.keptTodayItems.map(i => i.stableId), [topics[1].mf_id]);
  // P55 & P75 exceed today's budget and are proposed for tomorrow (2026-12-26) via mf_not_before.
  assert.equal(plan.postponedItems.length, 2);

  for (const item of plan.postponedItems) {
    assert.deepEqual(Object.keys(item.patch), ['mf_not_before']);
    assert.ok(item.notBeforeAfter >= '2026-12-26', 'must schedule starting tomorrow');
    assert.equal(item.preserved.mf_ideal_due, '2026-12-20');
    assert.equal(item.patch.mf_interval_days, undefined);
    assert.equal(item.patch.a_factor, undefined);
    assert.equal(item.patch.review_count, undefined);
    assert.equal(item.patch.mf_ideal_due, undefined);
  }

  // Undo baseline matches pre-operation state.
  assert.equal(plan.rollbackEntries.length, 2);
  assert.equal(plan.rollbackEntries[0].notBeforeBefore, null);
  assert.equal(plan.rollbackEntries[0].revisionBefore, 2);

  // Input objects untouched.
  assert.equal(JSON.stringify(topics), beforeJson);

  // Regression: forcePreview: true must produce the exact same allocation as forcePreview: false under overload.
  const forcedPlan = planAutoPostpone(topics, {
    today: '2026-12-25',
    mode: 'unified',
    windowDays: 7,
    dailyBudgetMinutes: 30,
    protectTopPriority: 20,
    batchId: 'batch-overload-01',
    forcePreview: true,
  });
  assert.equal(forcedPlan.ok, true);
  assert.deepEqual(forcedPlan.protectedItems, plan.protectedItems);
  assert.deepEqual(forcedPlan.keptTodayItems, plan.keptTodayItems);
  assert.deepEqual(forcedPlan.postponedItems, plan.postponedItems);
  assert.equal(forcedPlan.planHash, plan.planHash);
});

test('assertPolicyExecutionAllowed enforces confirmation, planHash match, Shadow block, and A7 field guard', () => {
  const topics = [
    makeTopic(1, { priority: 50, estimated_minutes: 20 }),
    makeTopic(2, { priority: 60, estimated_minutes: 20 }),
  ];
  const plan = planAutoPostpone(topics, {
    today: '2026-12-25',
    mode: 'unified',
    windowDays: 3,
    dailyBudgetMinutes: 20,
    batchId: 'b-confirm',
  });
  assert.equal(plan.ok, true);

  // Unconfirmed rejected.
  const noConfirm = assertPolicyExecutionAllowed(plan, { mode: 'unified', confirmed: false });
  assert.equal(noConfirm.ok, false);
  assert.equal(noConfirm.code, 'E_CONFIRMATION_REQUIRED');

  // Shadow mode rejected even if confirmed.
  const shadowBlocked = assertPolicyExecutionAllowed(plan, {
    mode: 'shadow',
    confirmed: true,
    confirmedPlanHash: plan.planHash,
  });
  assert.equal(shadowBlocked.ok, false);
  assert.equal(shadowBlocked.code, 'E_SHADOW_WRITE_FORBIDDEN');

  // Mismatched hash rejected.
  const hashMismatch = assertPolicyExecutionAllowed(plan, {
    mode: 'unified',
    confirmed: true,
    confirmedPlanHash: 'deadbeef',
  });
  assert.equal(hashMismatch.ok, false);
  assert.equal(hashMismatch.code, 'E_PLAN_HASH_MISMATCH');

  // Valid confirmation accepted.
  const allowed = assertPolicyExecutionAllowed(plan, {
    mode: 'unified',
    confirmed: true,
    confirmedPlanHash: plan.planHash,
    confirmedBatchId: 'b-confirm',
  });
  assert.equal(allowed.ok, true);

  // Tampered plan trying to mutate mf_interval_days is caught by defense-in-depth guard.
  const tampered = structuredClone(plan);
  tampered.postponedItems[0].patch.mf_interval_days = 99;
  const tamperedCheck = assertPolicyExecutionAllowed(tampered, {
    mode: 'unified',
    confirmed: true,
    confirmedPlanHash: plan.planHash,
  });
  assert.equal(tamperedCheck.ok, false);
  assert.equal(tamperedCheck.code, 'E_REDLINE_FIELD_VIOLATION');
});

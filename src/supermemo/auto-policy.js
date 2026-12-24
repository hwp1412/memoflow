'use strict';

// Controlled Auto-sort and Auto-postpone policy planner.
//
// HARD REDLINES (MF-US-1 SPEC A7 & R4):
//   1. Administrative postpone ONLY proposes `mf_not_before` updates starting
//      from tomorrow (never moves an existing `mf_not_before` earlier).
//   2. NEVER modifies `mf_interval_days`, `interval`, `a_factor`,
//      `review_count`, `last_reviewed`, or `mf_ideal_due`.
//   3. In `unified` mode (and by default), silent auto-execution is STRICTLY
//      FORBIDDEN (`allowSilentExecution: false`, `requiresConfirmation: true`).
//      Explicit preview + user confirmation is mandatory before any write.
//   4. In `shadow` mode, writes are strictly forbidden (`E_SHADOW_WRITE_FORBIDDEN`).

const { ALGORITHM_VERSION } = require('../scheduling/constants.js');
const { isValidDateString, addCalendarDays, compareDate, maxDate } = require('../scheduling/dates.js');
const { createQueueConfig } = require('../scheduling/queue-config.js');
const { selectDailyQueue, compareStableIds, resolveStableId } = require('../scheduling/queue.js');
const { MERCY_WINDOWS, effectiveDueOf, pickSlot } = require('../scheduling/mercy.js');
const { validateRevision } = require('../scheduling/schema.js');
const { hashObject } = require('../scheduling/migration-hash.js');

const ALLOWED_MODES = Object.freeze(['unified', 'shadow', 'legacy']);
const AUTO_SORT_STRATEGIES = Object.freeze(['mf-us-1', 'priority-first', 'overdue-first', 'quick-wins']);
const IMMUTABLE_SCHEDULING_FIELDS = Object.freeze([
  'mf_interval_days',
  'interval',
  'a_factor',
  'review_count',
  'last_reviewed',
  'mf_ideal_due',
]);

function normalizeMode(mode) {
  const clean = mode == null ? 'unified' : String(mode).trim().toLowerCase();
  if (!ALLOWED_MODES.includes(clean)) return null;
  return clean;
}

function compareByStrategy(left, right, strategy) {
  if (strategy === 'priority-first') {
    if (left.priority !== right.priority) return left.priority - right.priority;
    const dueDiff = compareDate(left.effectiveDue, right.effectiveDue);
    if (dueDiff !== 0) return dueDiff;
    return compareStableIds(left.stableId, right.stableId);
  }
  if (strategy === 'overdue-first') {
    if (left.overdueDays !== right.overdueDays) return right.overdueDays - left.overdueDays;
    if (left.priority !== right.priority) return left.priority - right.priority;
    return compareStableIds(left.stableId, right.stableId);
  }
  if (strategy === 'quick-wins') {
    if (left.estimatedMinutes !== right.estimatedMinutes) return left.estimatedMinutes - right.estimatedMinutes;
    if (left.effectivePriority !== right.effectivePriority) return left.effectivePriority - right.effectivePriority;
    if (left.priority !== right.priority) return left.priority - right.priority;
    return compareStableIds(left.stableId, right.stableId);
  }
  // Canonical MF-US-1 A6.2 order.
  if (left.effectivePriority !== right.effectivePriority) return left.effectivePriority - right.effectivePriority;
  if (left.priority !== right.priority) return left.priority - right.priority;
  const dueDiff = compareDate(left.effectiveDue, right.effectiveDue);
  if (dueDiff !== 0) return dueDiff;
  if (left.createdDate !== right.createdDate) {
    if (left.createdDate == null) return 1;
    if (right.createdDate == null) return -1;
    const createdDiff = compareDate(left.createdDate, right.createdDate);
    if (createdDiff !== 0) return createdDiff;
  }
  return compareStableIds(left.stableId, right.stableId);
}

function planAutoSort(
  topics,
  {
    today,
    mode = 'unified',
    strategy = 'mf-us-1',
    dailyBudgetMinutes = 30,
    executeSilently = false,
  } = {},
) {
  const normalizedMode = normalizeMode(mode);
  if (!normalizedMode) {
    return { ok: false, code: 'E_MODE_INVALID', message: `不支持的调度模式：${mode}` };
  }
  if (!isValidDateString(today)) {
    return { ok: false, code: 'E_TODAY_INVALID', message: 'today 必须为合法的 YYYY-MM-DD 本地日历日期。' };
  }
  if (!AUTO_SORT_STRATEGIES.includes(strategy)) {
    return {
      ok: false,
      code: 'E_STRATEGY_INVALID',
      message: `排序策略必须为 ${AUTO_SORT_STRATEGIES.join(' / ')} 之一。`,
    };
  }
  if (!Array.isArray(topics)) {
    return { ok: false, code: 'E_TOPICS_REQUIRED', message: 'planAutoSort 需要传入 topics 数组。' };
  }
  if (executeSilently && (normalizedMode === 'unified' || normalizedMode === 'shadow')) {
    return {
      ok: false,
      blocked: true,
      code: 'E_SILENT_EXECUTION_FORBIDDEN',
      mode: normalizedMode,
      message: `${normalizedMode} 模式下禁止静默自动执行 Auto-sort；必须先预览并由用户确认。`,
    };
  }

  let queueConfig;
  try {
    queueConfig = createQueueConfig({ dailyBudgetMinutes });
  } catch (error) {
    return { ok: false, code: error.code || 'E_CONFIG_INVALID', message: error.message };
  }

  const queueResult = selectDailyQueue(topics, queueConfig, today);
  const candidates = [...queueResult.selected, ...queueResult.deferredByBudget];

  const inputOrderIndex = new Map();
  topics.forEach((topic, idx) => {
    if (!topic || typeof topic !== 'object' || Array.isArray(topic)) return;
    try {
      const id = resolveStableId(topic);
      if (!inputOrderIndex.has(id)) inputOrderIndex.set(id, idx);
    } catch {
      // Invalid identities are already captured by selectDailyQueue.
    }
  });

  const beforeOrder = candidates
    .slice()
    .sort((a, b) => (inputOrderIndex.get(a.stableId) ?? 0) - (inputOrderIndex.get(b.stableId) ?? 0));
  const beforeRank = new Map(beforeOrder.map((entry, idx) => [entry.stableId, idx + 1]));

  const ordered = candidates.slice().sort((a, b) => compareByStrategy(a, b, strategy));
  const moves = ordered.map((entry, idx) => {
    const fromRank = beforeRank.get(entry.stableId) ?? (idx + 1);
    const toRank = idx + 1;
    return {
      stableId: entry.stableId,
      type: entry.type,
      priority: entry.priority,
      effectivePriority: entry.effectivePriority,
      idealDue: entry.idealDue,
      notBefore: entry.notBefore,
      effectiveDue: entry.effectiveDue,
      overdueDays: entry.overdueDays,
      estimatedMinutes: entry.estimatedMinutes,
      fromRank,
      toRank,
      moved: fromRank !== toRank,
    };
  });

  const planPayload = {
    kind: 'auto-sort',
    today,
    mode: normalizedMode,
    strategy,
    order: moves.map(m => m.stableId),
  };
  const planHash = hashObject(planPayload);

  return {
    ok: true,
    kind: 'auto-sort',
    algorithmVersion: ALGORITHM_VERSION,
    mode: normalizedMode,
    today,
    strategy,
    planHash,
    requiresConfirmation: true,
    allowSilentExecution: false,
    writesFrontmatter: false,
    mutatedFields: [],
    untouchedSchedulingFields: [...IMMUTABLE_SCHEDULING_FIELDS],
    ordered: moves,
    movedCount: moves.filter(m => m.moved).length,
    candidateCount: moves.length,
    excludedCount: queueResult.excluded.length,
    invalid: queueResult.invalid,
    explain: `Auto-sort 预览（策略 ${strategy}，模式 ${normalizedMode}）：共 ${moves.length} 个到期候选，${moves.filter(m => m.moved).length} 项顺位变化；不修改任何 Frontmatter 调度字段（interval/A-Factor/review_count 保持原样）。`,
  };
}

function planAutoPostpone(
  topics,
  {
    today,
    mode = 'unified',
    windowDays = 7,
    dailyBudgetMinutes = 30,
    maxOverdueCount = null,
    maxOverdueMinutes = null,
    protectTopPriority = 20,
    batchId = null,
    forcePreview = false,
    executeSilently = false,
  } = {},
) {
  const normalizedMode = normalizeMode(mode);
  if (!normalizedMode) {
    return { ok: false, code: 'E_MODE_INVALID', message: `不支持的调度模式：${mode}` };
  }
  if (!isValidDateString(today)) {
    return { ok: false, code: 'E_TODAY_INVALID', message: 'today 必须为合法的 YYYY-MM-DD 本地日历日期。' };
  }
  if (!Array.isArray(topics)) {
    return { ok: false, code: 'E_TOPICS_REQUIRED', message: 'planAutoPostpone 需要传入 topics 数组。' };
  }

  // R4 REDLINE: never allow silent auto-execution in unified or shadow mode.
  if (executeSilently && (normalizedMode === 'unified' || normalizedMode === 'shadow')) {
    return {
      ok: false,
      blocked: true,
      code: 'E_SILENT_EXECUTION_FORBIDDEN',
      mode: normalizedMode,
      message: `${normalizedMode} 模式下禁止静默自动执行 Auto-postpone（MF-US-1 R4 红线）；必须先预览并由用户确认。`,
    };
  }

  if (!MERCY_WINDOWS.includes(windowDays)) {
    return {
      ok: false,
      code: 'E_WINDOW_INVALID',
      message: `延期窗口 windowDays 必须为 ${MERCY_WINDOWS.join(' / ')} 天之一（SPEC A7.1）。`,
    };
  }

  const protectP = Number(protectTopPriority);
  if (!Number.isInteger(protectP) || protectP < 0 || protectP > 100) {
    return {
      ok: false,
      code: 'E_PROTECT_PRIORITY_INVALID',
      message: 'protectTopPriority 必须为 0–100 之间的整数。',
    };
  }

  const effectiveBatchId = batchId == null ? `auto-postpone-${today}` : String(batchId).trim();
  if (!effectiveBatchId || effectiveBatchId.length > 200) {
    return {
      ok: false,
      code: 'E_BATCH_ID_INVALID',
      message: 'batchId 必须为 1–200 字符的非空字符串。',
    };
  }

  let queueConfig;
  try {
    queueConfig = createQueueConfig({ dailyBudgetMinutes });
  } catch (error) {
    return { ok: false, code: error.code || 'E_CONFIG_INVALID', message: error.message };
  }

  const queueResult = selectDailyQueue(topics, queueConfig, today);
  const topicById = new Map();
  topics.forEach(topic => {
    if (!topic || typeof topic !== 'object' || Array.isArray(topic)) return;
    try {
      topicById.set(resolveStableId(topic), topic);
    } catch {
      // Reported in queueResult.invalid.
    }
  });

  const allCandidates = [...queueResult.selected, ...queueResult.deferredByBudget];
  const totalCandidateMinutes = allCandidates.reduce((sum, entry) => sum + entry.estimatedMinutes, 0);
  const countThreshold = maxOverdueCount == null ? null : Math.max(0, Math.floor(Number(maxOverdueCount)));
  const minutesThreshold = maxOverdueMinutes == null ? queueConfig.dailyBudgetMinutes : Math.max(1, Math.floor(Number(maxOverdueMinutes)));

  const exceededCount = countThreshold != null && allCandidates.length > countThreshold;
  const exceededMinutes = totalCandidateMinutes > minutesThreshold;
  const triggered = Boolean(forcePreview || exceededCount || exceededMinutes);

  if (!triggered || allCandidates.length === 0) {
    const noopHash = hashObject({ kind: 'auto-postpone', today, mode: normalizedMode, batchId: effectiveBatchId, items: [] });
    return {
      ok: true,
      kind: 'auto-postpone',
      status: 'noop',
      triggered: false,
      algorithmVersion: ALGORITHM_VERSION,
      mode: normalizedMode,
      today,
      batchId: effectiveBatchId,
      planHash: noopHash,
      windowDays,
      requiresConfirmation: true,
      allowSilentExecution: false,
      canApplyInMode: normalizedMode !== 'shadow',
      mutatedFields: ['mf_not_before'],
      untouchedSchedulingFields: [...IMMUTABLE_SCHEDULING_FIELDS],
      slots: [],
      protectedItems: [],
      postponedItems: [],
      keptTodayItems: allCandidates.map(e => ({ stableId: e.stableId, priority: e.priority, estimatedMinutes: e.estimatedMinutes })),
      rollbackEntries: [],
      invalid: queueResult.invalid,
      summary: {
        candidateCount: allCandidates.length,
        totalCandidateMinutes,
        protectedCount: 0,
        postponedCount: 0,
        keptTodayCount: allCandidates.length,
        overloadedSlotCount: 0,
      },
      explain: `Auto-postpone 预检（${today}）：当前候选 ${allCandidates.length} 项（预计 ${totalCandidateMinutes} 分钟），未超过阈值（预算 ${minutesThreshold} 分钟），无需行政延期。`,
    };
  }

  // Keep high-priority protected items and budget-fitting items for today;
  // only administratively postpone excess lower-priority items.
  const selectedIdSet = new Set(queueResult.selected.map(e => e.stableId));
  const protectedItems = [];
  const keptTodayItems = [];
  const toPostpone = [];
  const invalid = queueResult.invalid.slice();

  for (const entry of allCandidates) {
    const topic = topicById.get(entry.stableId);
    if (!topic) continue;
    try {
      validateRevision(topic.mf_revision ?? 0, 'mf_revision');
    } catch (error) {
      invalid.push({ index: -1, code: error.code, message: error.message, details: { stableId: entry.stableId } });
      continue;
    }

    if (entry.priority <= protectP) {
      protectedItems.push({
        stableId: entry.stableId,
        priority: entry.priority,
        idealDue: entry.idealDue,
        effectiveDue: entry.effectiveDue,
        estimatedMinutes: entry.estimatedMinutes,
        reason: 'PROTECTED_HIGH_PRIORITY',
      });
      continue;
    }

    const overCountExcess = countThreshold != null && (keptTodayItems.length + protectedItems.length) >= countThreshold;
    if (selectedIdSet.has(entry.stableId) && !overCountExcess && !forcePreview) {
      keptTodayItems.push({
        stableId: entry.stableId,
        priority: entry.priority,
        idealDue: entry.idealDue,
        effectiveDue: entry.effectiveDue,
        estimatedMinutes: entry.estimatedMinutes,
        reason: 'WITHIN_TODAY_BUDGET',
      });
    } else if (!selectedIdSet.has(entry.stableId) || overCountExcess || forcePreview) {
      // When forcePreview is true, still keep budget-selected items unless they exceed budget/count.
      if (selectedIdSet.has(entry.stableId) && !overCountExcess && totalCandidateMinutes <= minutesThreshold) {
        keptTodayItems.push({
          stableId: entry.stableId,
          priority: entry.priority,
          idealDue: entry.idealDue,
          effectiveDue: entry.effectiveDue,
          estimatedMinutes: entry.estimatedMinutes,
          reason: 'WITHIN_TODAY_BUDGET',
        });
      } else {
        toPostpone.push({ entry, topic });
      }
    }
  }

  // SPEC A7.2 step 1: sort by raw priority, ideal due, stableId.
  toPostpone.sort((left, right) => {
    if (left.entry.priority !== right.entry.priority) return left.entry.priority - right.entry.priority;
    const dueDiff = compareDate(left.entry.idealDue, right.entry.idealDue);
    if (dueDiff !== 0) return dueDiff;
    return compareStableIds(left.entry.stableId, right.entry.stableId);
  });

  // SPEC A7.2 step 2: W calendar slots starting TOMORROW.
  const slots = [];
  for (let offset = 1; offset <= windowDays; offset += 1) {
    slots.push({
      date: addCalendarDays(today, offset),
      budgetMinutes: queueConfig.dailyBudgetMinutes,
      plannedMinutes: 0,
      topicCount: 0,
      overloadMinutes: 0,
      overloaded: false,
    });
  }

  const postponedItems = [];
  const rollbackEntries = [];

  for (const { entry, topic } of toPostpone) {
    const oldNotBefore = topic.mf_not_before ?? null;
    const idealDue = topic.mf_ideal_due;
    const revisionBefore = Number.isSafeInteger(topic.mf_revision) ? topic.mf_revision : 0;

    // Never pull an existing future mf_not_before earlier.
    if (oldNotBefore != null && compareDate(oldNotBefore, today) > 0) {
      continue;
    }

    const picked = pickSlot(slots, entry.estimatedMinutes);
    const slot = picked.slot;
    slot.plannedMinutes += entry.estimatedMinutes;
    slot.topicCount += 1;

    const newNotBefore = oldNotBefore == null ? slot.date : maxDate(oldNotBefore, slot.date);
    const changed = newNotBefore !== oldNotBefore;
    const effectiveDueBefore = effectiveDueOf(idealDue, oldNotBefore);
    const effectiveDueAfter = effectiveDueOf(idealDue, newNotBefore);

    const patch = changed ? { mf_not_before: newNotBefore } : {};
    postponedItems.push({
      stableId: entry.stableId,
      type: entry.type,
      priority: entry.priority,
      idealDue,
      notBeforeBefore: oldNotBefore,
      notBeforeAfter: newNotBefore,
      effectiveDueBefore,
      effectiveDueAfter,
      estimatedMinutes: entry.estimatedMinutes,
      slotDate: slot.date,
      revisionBefore,
      revisionAfter: changed ? revisionBefore + 1 : revisionBefore,
      changed,
      overloaded: picked.overloaded,
      // Strict A7 invariant: ONLY mf_not_before may be written!
      patch,
      preserved: {
        mf_interval_days: topic.mf_interval_days,
        a_factor: topic.a_factor,
        review_count: topic.review_count,
        last_reviewed: topic.last_reviewed ?? null,
        mf_ideal_due: idealDue,
      },
    });

    if (changed) {
      rollbackEntries.push({
        stableId: entry.stableId,
        notBeforeBefore: oldNotBefore,
        revisionBefore,
        expectedRevisionAfter: revisionBefore + 1,
      });
    }
  }

  for (const slot of slots) {
    slot.overloadMinutes = Math.max(0, slot.plannedMinutes - slot.budgetMinutes);
    slot.overloaded = slot.overloadMinutes > 0;
  }
  for (const item of postponedItems) {
    const slot = slots.find(s => s.date === item.slotDate);
    item.overloaded = Boolean(slot && slot.overloaded);
  }

  const overloadedSlotCount = slots.filter(s => s.overloaded).length;
  const planHash = hashObject({
    kind: 'auto-postpone',
    today,
    mode: normalizedMode,
    batchId: effectiveBatchId,
    windowDays,
    items: postponedItems.map(i => ({
      stableId: i.stableId,
      notBeforeAfter: i.notBeforeAfter,
      revisionBefore: i.revisionBefore,
    })),
  });

  return {
    ok: true,
    kind: 'auto-postpone',
    status: postponedItems.length > 0 ? 'planned' : 'noop',
    triggered: true,
    algorithmVersion: ALGORITHM_VERSION,
    mode: normalizedMode,
    today,
    batchId: effectiveBatchId,
    planHash,
    windowDays,
    requiresConfirmation: true,
    allowSilentExecution: false,
    canApplyInMode: normalizedMode !== 'shadow',
    mutatedFields: ['mf_not_before'],
    untouchedSchedulingFields: [...IMMUTABLE_SCHEDULING_FIELDS],
    slots,
    protectedItems,
    keptTodayItems,
    postponedItems,
    rollbackEntries,
    invalid,
    summary: {
      candidateCount: allCandidates.length,
      totalCandidateMinutes,
      protectedCount: protectedItems.length,
      keptTodayCount: keptTodayItems.length,
      postponedCount: postponedItems.length,
      overloadedSlotCount,
      totalPlannedMinutes: slots.reduce((sum, s) => sum + s.plannedMinutes, 0),
      totalBudgetMinutes: slots.reduce((sum, s) => sum + s.budgetMinutes, 0),
    },
    explain: `Auto-postpone 行政延期预演（批次 ${effectiveBatchId}，窗口 ${windowDays} 天）：保护高优 ${protectedItems.length} 项、今日保留 ${keptTodayItems.length} 项、拟通过 mf_not_before 行政推迟 ${postponedItems.length} 项（超载槽 ${overloadedSlotCount} 天）；绝不修改 interval / A-Factor / review_count / mf_ideal_due；需用户确认后方可执行。`,
  };
}

function assertPolicyExecutionAllowed(
  plan,
  {
    mode = null,
    confirmed = false,
    confirmedPlanHash = null,
    confirmedBatchId = null,
  } = {},
) {
  if (!plan || typeof plan !== 'object' || !plan.ok) {
    return { ok: false, code: 'E_PLAN_INVALID', message: '无效的策略预演方案，拒绝执行。' };
  }
  const effectiveMode = normalizeMode(mode || plan.mode);
  if (!effectiveMode) {
    return { ok: false, code: 'E_MODE_INVALID', message: '无法识别当前调度模式，拒绝执行。' };
  }
  if (effectiveMode === 'shadow') {
    return {
      ok: false,
      code: 'E_SHADOW_WRITE_FORBIDDEN',
      message: 'Shadow 模式下禁止写回任何调度字段（SPEC A10.1）。',
    };
  }
  if (!confirmed) {
    return {
      ok: false,
      code: 'E_CONFIRMATION_REQUIRED',
      message: `${effectiveMode} 模式下必须经用户明确确认预览后才能执行（MF-US-1 R4 红线）。`,
    };
  }
  if (confirmedPlanHash != null && confirmedPlanHash !== plan.planHash) {
    return {
      ok: false,
      code: 'E_PLAN_HASH_MISMATCH',
      message: '确认摘要与当前预演方案不一致，请重新预览后确认。',
    };
  }
  if (plan.batchId && confirmedBatchId != null && confirmedBatchId !== plan.batchId) {
    return {
      ok: false,
      code: 'E_BATCH_ID_MISMATCH',
      message: '确认批次 ID 与当前预演方案不一致。',
    };
  }

  // Final defense-in-depth invariant check on every proposed patch.
  if (plan.kind === 'auto-postpone' && Array.isArray(plan.postponedItems)) {
    for (const item of plan.postponedItems) {
      const keys = Object.keys(item.patch || {});
      for (const key of keys) {
        if (key !== 'mf_not_before') {
          return {
            ok: false,
            code: 'E_REDLINE_FIELD_VIOLATION',
            message: `违反 MF-US-1 A7 红线：行政延期仅允许修改 mf_not_before，检测到非法字段 ${key}。`,
          };
        }
      }
    }
  }

  return { ok: true, mode: effectiveMode, planHash: plan.planHash, batchId: plan.batchId || null };
}

module.exports = {
  ALLOWED_MODES,
  AUTO_SORT_STRATEGIES,
  IMMUTABLE_SCHEDULING_FIELDS,
  planAutoSort,
  planAutoPostpone,
  assertPolicyExecutionAllowed,
};

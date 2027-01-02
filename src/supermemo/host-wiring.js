'use strict';

// Stage B host wiring contract & dependency-injected bridge for Wave 4 integration.
//
// Keeps `src/main.js` and `main.js` completely untouched during parallel Wave 1-3
// development. Once Agent 1 (`data-migrator`) and Agent 2 (`card-scheduler`) merge,
// Wave 4 binds real Obsidian/MemoFlow adapters into `createSuperMemoHostBridge(deps)`.

const highlightStyles = require('./highlight-styles.js');
const ignoreAction = require('./ignore-action.js');
const taskExtract = require('./task-extract.js');
const incrementalWriting = require('./incremental-writing.js');
const topicItemRatio = require('./topic-item-ratio.js');
const autoPolicy = require('./auto-policy.js');
const scheduleExtract = require('./schedule-extract.js');
const scheduleCloze = require('./schedule-cloze.js');

const WIRING_CONTRACT_VERSION = '1.0.0';

const STAGE_B_DEPENDENCIES = Object.freeze([
  Object.freeze({
    id: 'agent-1:identity-index',
    owner: '@data-migrator',
    branch: 'feat/arch-01-data-model-and-migration',
    methods: ['mintUuid', 'mintSubCardId', 'resolveIdByPath', 'register'],
    requiredBy: ['schedule-extract', 'schedule-cloze'],
  }),
  Object.freeze({
    id: 'agent-2:card-scheduler-registry',
    owner: '@card-scheduler',
    branch: 'feat/arch-02-card-scheduler-and-fsrs',
    methods: ['getActive', 'getActiveId'],
    requiredBy: ['schedule-cloze'],
  }),
  Object.freeze({
    id: 'wave-4:vault-atomic-writer',
    owner: '@coordinator',
    branch: 'wave-4-integration',
    methods: ['createNote', 'patchFrontmatter', 'applyMercyBatch'],
    requiredBy: ['ignore-action', 'task-extract', 'incremental-writing', 'auto-policy', 'schedule-extract', 'schedule-cloze'],
  }),
]);

function hasFn(obj, name) {
  return Boolean(obj && typeof obj[name] === 'function');
}

function createSuperMemoHostBridge(deps = {}) {
  const {
    identityIndex = null,
    schedulerRegistry = null,
    vaultWriter = null,
    getMode = () => 'unified',
    getToday = null,
    getSettings = () => ({}),
  } = deps || {};

  function resolveToday(explicitToday) {
    if (explicitToday) return explicitToday;
    if (typeof getToday === 'function') return getToday();
    return null;
  }

  function getWiringStatus() {
    const hasIdentity = Boolean(identityIndex && hasFn(identityIndex, 'mintUuid'));
    const hasSubCardMint = Boolean(identityIndex && hasFn(identityIndex, 'mintSubCardId'));
    const hasScheduler = Boolean(schedulerRegistry && hasFn(schedulerRegistry, 'getActive'));
    const hasNoteWriter = Boolean(vaultWriter && hasFn(vaultWriter, 'createNote'));
    const hasFmWriter = Boolean(vaultWriter && hasFn(vaultWriter, 'patchFrontmatter'));
    const hasBatchWriter = Boolean(vaultWriter && hasFn(vaultWriter, 'applyMercyBatch'));

    return {
      contractVersion: WIRING_CONTRACT_VERSION,
      capabilities: {
        highlightStyles: 'ready',
        topicItemRatio: 'ready',
        ignoreAction: hasFmWriter ? 'ready' : 'planner_only',
        taskExtract: hasNoteWriter ? 'ready' : 'planner_only',
        incrementalWriting: hasNoteWriter ? 'ready' : 'planner_only',
        autoPolicy: hasBatchWriter ? 'ready' : 'preview_only',
        scheduleExtract: hasIdentity && hasNoteWriter ? 'ready' : 'awaiting_dependency',
        scheduleCloze: hasIdentity && hasSubCardMint && hasScheduler && hasNoteWriter ? 'ready' : 'awaiting_dependency',
      },
      missingDependencies: [
        ...(!hasIdentity ? ['agent-1:identityIndex.mintUuid'] : []),
        ...(!hasSubCardMint ? ['agent-1:identityIndex.mintSubCardId'] : []),
        ...(!hasScheduler ? ['agent-2:schedulerRegistry.getActive'] : []),
        ...(!hasNoteWriter ? ['wave-4:vaultWriter.createNote'] : []),
        ...(!hasFmWriter ? ['wave-4:vaultWriter.patchFrontmatter'] : []),
        ...(!hasBatchWriter ? ['wave-4:vaultWriter.applyMercyBatch'] : []),
      ],
    };
  }

  async function executeScheduleExtract(input = {}) {
    const today = resolveToday(input.today);
    const mode = input.mode || getMode();
    let mfId = input.mfId || null;
    let mfParentId = input.mfParentId || null;
    let mfRootId = input.mfRootId || null;

    if (!mfId && identityIndex && hasFn(identityIndex, 'mintUuid')) {
      mfId = identityIndex.mintUuid();
    }
    if (!mfParentId && input.parentPath && identityIndex && hasFn(identityIndex, 'resolveIdByPath')) {
      mfParentId = identityIndex.resolveIdByPath(input.parentPath) || null;
    }
    if (!mfRootId && input.sourcePath && identityIndex && hasFn(identityIndex, 'resolveIdByPath')) {
      mfRootId = identityIndex.resolveIdByPath(input.sourcePath) || mfParentId;
    }

    const plan = scheduleExtract.planScheduledExtract({
      ...input,
      today,
      mode,
      mfId,
      mfParentId,
      mfRootId,
    });
    if (!plan.ok) return plan;

    if (!mfId || !vaultWriter || !hasFn(vaultWriter, 'createNote')) {
      return {
        ok: true,
        applied: false,
        code: 'AWAITING_DEPENDENCY',
        plan,
        missingDependencies: [
          ...(!mfId ? ['agent-1:identityIndex.mintUuid'] : []),
          ...(!vaultWriter || !hasFn(vaultWriter, 'createNote') ? ['wave-4:vaultWriter.createNote'] : []),
        ],
      };
    }

    const writeResult = await vaultWriter.createNote({
      title: input.title || null,
      folder: input.folder || null,
      content: plan.content,
      frontmatter: plan.frontmatter,
    });
    if (identityIndex && hasFn(identityIndex, 'register') && writeResult?.path) {
      identityIndex.register(mfId, writeResult.path);
    }
    return { ok: true, applied: true, plan, writeResult };
  }

  async function executeScheduleCloze(input = {}) {
    const today = resolveToday(input.today);
    const activeScheduler = schedulerRegistry && hasFn(schedulerRegistry, 'getActive')
      ? schedulerRegistry.getActive()
      : null;
    const schedulerId = input.schedulerId || activeScheduler?.id || 'builtin-fsrs';

    let noteMfId = input.noteMfId || null;
    let mfParentId = input.mfParentId || null;
    let mfRootId = input.mfRootId || null;
    if (!noteMfId && identityIndex && hasFn(identityIndex, 'mintUuid')) {
      noteMfId = identityIndex.mintUuid();
    }
    if (!mfParentId && input.parentPath && identityIndex && hasFn(identityIndex, 'resolveIdByPath')) {
      mfParentId = identityIndex.resolveIdByPath(input.parentPath) || null;
    }
    if (!mfRootId && input.sourcePath && identityIndex && hasFn(identityIndex, 'resolveIdByPath')) {
      mfRootId = identityIndex.resolveIdByPath(input.sourcePath) || mfParentId;
    }

    // Preliminary count so we can mint exact subCardIds if identityIndex is bound.
    let subCardIds = input.subCardIds || null;
    if (!subCardIds && identityIndex && hasFn(identityIndex, 'mintSubCardId')) {
      const probe = scheduleCloze.planScheduledCloze({
        ...input,
        today,
        schedulerId,
        noteMfId,
        mfParentId,
        mfRootId,
      });
      if (!probe.ok) return probe;
      subCardIds = Array.from({ length: probe.cardCount }, () => identityIndex.mintSubCardId());
    }

    const plan = scheduleCloze.planScheduledCloze({
      ...input,
      today,
      schedulerId,
      noteMfId,
      mfParentId,
      mfRootId,
      subCardIds,
    });
    if (!plan.ok) return plan;

    const canWriteNote = Boolean(vaultWriter && hasFn(vaultWriter, 'createNote'));
    const canSeedScheduler = Boolean(activeScheduler && hasFn(activeScheduler, 'seedInitialSchedule'));
    if (!noteMfId || plan.cardUids.length !== plan.cardCount || !canWriteNote) {
      return {
        ok: true,
        applied: false,
        code: 'AWAITING_DEPENDENCY',
        plan,
        missingDependencies: [
          ...(!noteMfId ? ['agent-1:identityIndex.mintUuid'] : []),
          ...(plan.cardUids.length !== plan.cardCount ? ['agent-1:identityIndex.mintSubCardId'] : []),
          ...(!activeScheduler ? ['agent-2:schedulerRegistry.getActive'] : []),
          ...(!canWriteNote ? ['wave-4:vaultWriter.createNote'] : []),
        ],
      };
    }

    const writeResult = await vaultWriter.createNote({
      title: input.title || null,
      folder: input.folder || null,
      content: plan.content,
      frontmatter: plan.frontmatter,
    });
    if (identityIndex && hasFn(identityIndex, 'register') && writeResult?.path) {
      identityIndex.register(noteMfId, writeResult.path);
    }

    let seedResult = null;
    if (canSeedScheduler) {
      seedResult = await activeScheduler.seedInitialSchedule(plan.schedulerSeedPlan, {
        filePath: writeResult?.path || null,
        today,
      });
    }

    return {
      ok: true,
      applied: true,
      schedulerSeeded: Boolean(canSeedScheduler),
      plan,
      writeResult,
      seedResult,
    };
  }

  async function applyConfirmedAutoPostpone(plan, confirmation = {}) {
    const mode = confirmation.mode || getMode();
    const guard = autoPolicy.assertPolicyExecutionAllowed(plan, { ...confirmation, mode });
    if (!guard.ok) return guard;
    if (confirmation.today != null && plan.today !== confirmation.today) {
      return {
        ok: false,
        applied: false,
        code: 'E_MERCY_PLAN_STALE',
        message: `自动过载延期预览已过期（预览日期 ${plan.today}，当前日期 ${confirmation.today}），请重建预览。`,
        guard,
      };
    }
    if (!vaultWriter || !hasFn(vaultWriter, 'applyMercyBatch')) {
      return {
        ok: true,
        applied: false,
        code: 'AWAITING_DEPENDENCY',
        guard,
        missingDependencies: ['wave-4:vaultWriter.applyMercyBatch'],
      };
    }
    const result = await vaultWriter.applyMercyBatch({
      batchId: plan.batchId,
      planHash: plan.planHash,
      today: plan.today,
      windowDays: plan.windowDays,
      mode,
      items: plan.postponedItems.filter(item => item.changed),
      rollbackEntries: plan.rollbackEntries,
    });
    if (result && result.ok === false) {
      return {
        ok: false,
        applied: false,
        code: result.code || result.reason || 'E_AUTO_POSTPONE_FAILED',
        message: result.message || '自动过载延期未能应用。',
        status: result.status || 'failed',
        hasConflicts: Boolean((result.conflictCount || result.counts?.conflict || 0) > 0),
        partial: result.status === 'partial',
        guard,
        result,
      };
    }
    const hasCount = result && typeof result.appliedCount === 'number';
    const applied = hasCount ? result.appliedCount > 0 : true;
    const conflictCount = result?.conflictCount ?? result?.counts?.conflict ?? 0;
    const uncertainCount = result?.uncertainCount ?? result?.counts?.uncertain ?? 0;
    return {
      ok: true,
      applied,
      status: result?.status || (applied ? 'applied' : 'failed'),
      hasConflicts: conflictCount > 0,
      hasUncertain: uncertainCount > 0,
      partial: result?.status === 'partial',
      guard,
      result,
    };
  }

  function interleaveWithSettingsRatio(items, score = () => 0, overrideOptions = undefined) {
    const settings = getSettings() || {};
    const ratioOption = overrideOptions !== undefined
      ? overrideOptions
      : (settings.queue?.topic_item_ratio ?? settings.topic_item_ratio ?? undefined);
    return topicItemRatio.interleaveByRatio(items, score, ratioOption);
  }

  return {
    contractVersion: WIRING_CONTRACT_VERSION,
    getWiringStatus,
    highlightStyles,
    ignoreAction,
    taskExtract,
    incrementalWriting,
    topicItemRatio,
    autoPolicy,
    interleaveWithSettingsRatio,
    executeScheduleExtract,
    executeScheduleCloze,
    applyConfirmedAutoPostpone,
  };
}

module.exports = {
  WIRING_CONTRACT_VERSION,
  STAGE_B_DEPENDENCIES,
  createSuperMemoHostBridge,
};

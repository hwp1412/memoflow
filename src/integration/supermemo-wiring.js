'use strict';

// Wave 4 Stage B host wiring for Agent 5 (SuperMemo advanced capabilities).
// Connects `createSuperMemoHostBridge` with Agent 1 (`EntityIdentityIndex`),
// Agent 2 (`CardScheduler` registry), and Obsidian's atomic vault / frontmatter APIs.
//
// Redlines enforced:
//   * MF-US-1 A7: Auto-postpone batch writes ONLY `mf_not_before` (administrative
//     postponement), never mutating `mf_ideal_due`, `mf_interval_days`, `mf_a_factor`,
//     or `mf_revision`.
//   * MF-US-1 R4: In `unified` / `shadow` mode, auto-policy is strictly preview-only
//     unless explicitly confirmed by the user with a matching `planHash`.
//   * Static gates: zero `.innerHTML`, zero `getFiles()`, zero `window.app`,
//     zero `this.app.plugins`, zero `getMarkdownFiles()`.

const { Notice } = require('obsidian');
const { createSuperMemoHostBridge } = require('../supermemo/host-wiring.js');
const {
  generateUuidV4,
  generateSubCardId,
  normalizeVaultPath,
} = require('../data/identity-index.js');

function sanitizeNoteFilename(raw, fallback = 'MemoFlow Note') {
  const clean = String(raw || '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 96);
  return clean || fallback;
}

async function ensureFolder(vault, folderPath) {
  const clean = normalizeVaultPath(folderPath);
  if (!clean || !vault) return '';
  if (typeof vault.getAbstractFileByPath === 'function' && vault.getAbstractFileByPath(clean)) {
    return clean;
  }
  const parts = clean.split('/').filter(Boolean);
  let current = '';
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    const existing = typeof vault.getAbstractFileByPath === 'function'
      ? vault.getAbstractFileByPath(current)
      : null;
    if (!existing && typeof vault.createFolder === 'function') {
      try {
        await vault.createFolder(current);
      } catch {
        // Folder may already exist in concurrent calls.
      }
    }
  }
  return clean;
}

function allocateUniqueNotePath(vault, folder, baseTitle) {
  const dir = normalizeVaultPath(folder);
  const safeBase = sanitizeNoteFilename(baseTitle);
  const candidate = (suffix = '') => {
    const fileName = `${safeBase}${suffix}.md`;
    return dir ? `${dir}/${fileName}` : fileName;
  };
  if (typeof vault?.getAbstractFileByPath !== 'function') return candidate('');
  if (!vault.getAbstractFileByPath(candidate(''))) return candidate('');
  for (let i = 2; i <= 500; i += 1) {
    const next = candidate(` (${i})`);
    if (!vault.getAbstractFileByPath(next)) return next;
  }
  return candidate(`-${generateSubCardId(null, 6)}`);
}

function createSuperMemoIdentityAdapter(plugin) {
  return {
    mintUuid: () => generateUuidV4(),
    mintSubCardId: () => generateSubCardId(),
    resolveIdByPath: rawPath => {
      const idx = plugin?.identityIndex;
      if (idx && typeof idx.getId === 'function') {
        const hit = idx.getId(rawPath);
        if (hit) return hit;
      }
      const norm = normalizeVaultPath(rawPath);
      const file = norm ? plugin?.app?.vault?.getAbstractFileByPath?.(norm) : null;
      const fmId = file ? plugin?.app?.metadataCache?.getFileCache?.(file)?.frontmatter?.mf_id : null;
      return typeof fmId === 'string' && fmId.trim() ? fmId.trim().toLowerCase() : null;
    },
    register: (id, filePath, meta = {}) => {
      if (plugin?.identityIndex && typeof plugin.identityIndex.register === 'function') {
        return plugin.identityIndex.register({
          id,
          path: filePath,
          type: meta.type || null,
          parentId: meta.parentId || null,
          rootId: meta.rootId || null,
        });
      }
      return { ok: true, id, path: filePath };
    },
  };
}

function createSuperMemoVaultWriter(plugin) {
  return {
    async createNote({ title = null, folder = null, content = '', frontmatter = null } = {}) {
      const vault = plugin?.app?.vault;
      if (!vault || typeof vault.create !== 'function') {
        throw new Error('Obsidian vault.create is unavailable');
      }
      const type = frontmatter?.type || 'extract';
      const defaultFolder = type === 'card'
        ? (typeof plugin?.cardsFolder === 'function' ? plugin.cardsFolder() : (plugin?.settings?.paths?.cards || 'Sources/Incremental Reading/Cards'))
        : (type === 'source'
          ? (typeof plugin?.sourcesFolder === 'function' ? plugin.sourcesFolder() : (plugin?.settings?.paths?.sources || 'Sources/Incremental Reading/Sources'))
          : (typeof plugin?.extractsFolder === 'function' ? plugin.extractsFolder() : (plugin?.settings?.paths?.extracts || 'Sources/Incremental Reading/Extracts')));
      const targetFolder = await ensureFolder(vault, folder || defaultFolder);
      const targetPath = allocateUniqueNotePath(vault, targetFolder, title || `MemoFlow ${type}`);
      const file = await vault.create(targetPath, String(content || ''));
      if (frontmatter?.mf_id && plugin?.identityIndex?.register) {
        plugin.identityIndex.register({
          id: frontmatter.mf_id,
          path: file?.path || targetPath,
          type,
          parentId: frontmatter.mf_parent_id ?? null,
          rootId: frontmatter.mf_root_id ?? null,
        });
      }
      if (typeof plugin?._invalidateIRCollection === 'function') {
        plugin._invalidateIRCollection(true);
      }
      return { ok: true, path: file?.path || targetPath, file };
    },

    async patchFrontmatter({ file = null, filePath = null, patch = {}, removeKeys = [] } = {}) {
      const targetFile = file
        || (filePath ? plugin?.app?.vault?.getAbstractFileByPath?.(normalizeVaultPath(filePath)) : null);
      if (!targetFile) {
        return { ok: false, code: 'E_FILE_NOT_FOUND', path: filePath || null };
      }
      if (!plugin?.app?.fileManager?.processFrontMatter) {
        throw new Error('Obsidian fileManager.processFrontMatter is unavailable');
      }
      await plugin.app.fileManager.processFrontMatter(targetFile, fm => {
        for (const [key, value] of Object.entries(patch || {})) {
          if (value === undefined) {
            delete fm[key];
          } else {
            fm[key] = value;
          }
        }
        for (const key of Array.isArray(removeKeys) ? removeKeys : []) {
          delete fm[key];
        }
      });
      if (typeof plugin?._invalidateIRCollection === 'function') {
        plugin._invalidateIRCollection(false);
      }
      return { ok: true, path: targetFile.path };
    },

    // MF-US-1 A7 compliant: administrative postponement writes ONLY `mf_not_before`
    // and never mutates `mf_ideal_due`, `mf_interval_days`, `mf_a_factor`, or `mf_revision`.
    async applyMercyBatch({ batchId, planHash, items = [], rollbackEntries = [] } = {}) {
      const applied = [];
      const skipped = [];
      const vault = plugin?.app?.vault;
      const fmApi = plugin?.app?.fileManager;
      if (!vault || !fmApi || typeof fmApi.processFrontMatter !== 'function') {
        throw new Error('Obsidian fileManager.processFrontMatter is unavailable');
      }

      for (const item of Array.isArray(items) ? items : []) {
        const targetPath = item.path
          || (item.stableId && plugin?.identityIndex?.getPath?.(item.stableId))
          || null;
        const file = targetPath ? vault.getAbstractFileByPath?.(normalizeVaultPath(targetPath)) : null;
        const nextNotBefore = item.notBeforeAfter || item.nextNotBefore || item.patch?.mf_not_before || null;
        if (!file || !nextNotBefore) {
          skipped.push({ stableId: item.stableId || null, path: targetPath, reason: 'FILE_OR_DATE_MISSING' });
          continue;
        }
        await fmApi.processFrontMatter(file, fm => {
          fm.mf_not_before = nextNotBefore;
        });
        applied.push({
          stableId: item.stableId || null,
          path: file.path,
          previousNotBefore: item.notBeforeBefore ?? item.previousNotBefore ?? null,
          nextNotBefore,
        });
      }

      if (applied.length > 0 && typeof plugin?._invalidateIRCollection === 'function') {
        plugin._invalidateIRCollection(false);
      }
      return {
        ok: true,
        batchId: batchId || null,
        planHash: planHash || null,
        appliedCount: applied.length,
        skippedCount: skipped.length,
        applied,
        skipped,
        rollbackEntries: Array.isArray(rollbackEntries) ? rollbackEntries : [],
      };
    },
  };
}

function attachSuperMemoWiring(plugin) {
  if (!plugin) return null;

  const identityAdapter = createSuperMemoIdentityAdapter(plugin);
  const vaultWriter = createSuperMemoVaultWriter(plugin);

  const bridge = createSuperMemoHostBridge({
    identityIndex: identityAdapter,
    schedulerRegistry: {
      getActive: () => plugin.getActiveCardScheduler?.() || null,
      getActiveId: () => plugin.getCardSchedulerRegistry?.().getActiveId?.() || 'builtin-fsrs',
    },
    vaultWriter,
    getMode: () => (typeof plugin._mfUs1EffectiveMode === 'function' ? plugin._mfUs1EffectiveMode() : 'unified'),
    getToday: () => (typeof plugin._fsrsTodayIso === 'function'
      ? plugin._fsrsTodayIso(new Date())
      : new Date().toISOString().slice(0, 10)),
    getSettings: () => plugin.settings || {},
  });

  plugin._superMemoBridge = bridge;
  plugin._superMemoVaultWriter = vaultWriter;
  plugin.getSuperMemoBridge = () => bridge;

  plugin.scheduleExtract = async (input = {}) => {
    const active = input.parentFile || plugin.app?.workspace?.getActiveFile?.() || null;
    const activeFm = active ? plugin.app?.metadataCache?.getFileCache?.(active)?.frontmatter : null;
    return bridge.executeScheduleExtract({
      parentPath: input.parentPath || active?.path || null,
      parentTitle: input.parentTitle || active?.basename || null,
      sourceTitle: input.sourceTitle || (activeFm?.source
        ? String(activeFm.source).replace(/^\[\[|\]\]$/g, '').split('|')[0]
        : active?.basename || null),
      ...input,
    });
  };

  plugin.scheduleCloze = async (input = {}) => {
    const active = input.parentFile || plugin.app?.workspace?.getActiveFile?.() || null;
    const activeFm = active ? plugin.app?.metadataCache?.getFileCache?.(active)?.frontmatter : null;
    const res = await bridge.executeScheduleCloze({
      parentPath: input.parentPath || active?.path || null,
      parentTitle: input.parentTitle || active?.basename || null,
      sourceTitle: input.sourceTitle || (activeFm?.source
        ? String(activeFm.source).replace(/^\[\[|\]\]$/g, '').split('|')[0]
        : active?.basename || null),
      deckTag: input.deckTag || plugin.settings?.spaced_repetition?.flashcardTag || 'flashcards/incremental-reading',
      ...input,
    });
    if (res?.ok && res.applied && res.writeResult?.file && typeof plugin.syncCardNoteProjection === 'function') {
      void Promise.resolve(plugin.syncCardNoteProjection(res.writeResult.file)).catch(() => {});
    }
    return res;
  };

  plugin.createTaskExtract = async (input = {}) => {
    const today = typeof plugin._fsrsTodayIso === 'function'
      ? plugin._fsrsTodayIso(new Date())
      : new Date().toISOString().slice(0, 10);
    const mfId = input.mfId || identityAdapter.mintUuid();
    const mfParentId = input.mfParentId || (input.parentPath ? identityAdapter.resolveIdByPath(input.parentPath) : null);
    const mfRootId = input.mfRootId || (input.sourcePath ? identityAdapter.resolveIdByPath(input.sourcePath) : mfParentId);
    const plan = bridge.taskExtract.planTaskExtract({
      ...input,
      today: input.today || today,
      mfId,
      mfParentId,
      mfRootId,
    });
    if (!plan.ok) return plan;
    const writeResult = await vaultWriter.createNote({
      title: input.title || 'Task Extract',
      folder: input.folder || null,
      content: plan.content,
      frontmatter: plan.frontmatter,
    });
    return { ok: true, applied: true, plan, writeResult };
  };

  plugin.ignoreTopicOrExtract = async ({ file = null, reason = '', today = null, removeFromQueue = true } = {}) => {
    const targetFile = file || plugin.app?.workspace?.getActiveFile?.() || null;
    if (!targetFile) return { ok: false, code: 'E_NO_ACTIVE_FILE', message: '没有当前活动笔记。' };
    const fm = plugin.app?.metadataCache?.getFileCache?.(targetFile)?.frontmatter || {};
    const effectiveToday = today || (typeof plugin._fsrsTodayIso === 'function' ? plugin._fsrsTodayIso(new Date()) : new Date().toISOString().slice(0, 10));
    const plan = bridge.ignoreAction.planIgnoreExtract(fm, {
      reason,
      today: effectiveToday,
      removeFromQueue,
    });
    if (!plan.ok) return plan;
    if (plan.noop) {
      return { ok: true, applied: false, noop: true, plan };
    }
    const writeResult = await vaultWriter.patchFrontmatter({
      file: targetFile,
      patch: plan.patch || {},
      removeKeys: plan.removeKeys || [],
    });
    return { ok: true, applied: true, plan, writeResult };
  };

  // Step 3.5: inverse of ignoreTopicOrExtract. Uses mf_ignored_prev_status to
  // restore the pre-ignore status and removes every ignore marker via the
  // existing pure planner (planRestoreIgnored).
  plugin.restoreIgnoredExtract = async ({ file = null, restoreStatus = null, restoreIdealDue = null } = {}) => {
    let targetFile = file || plugin.app?.workspace?.getActiveFile?.() || null;
    if (!targetFile) return { ok: false, code: 'E_NO_ACTIVE_FILE', message: '没有当前活动笔记。' };
    let fm = plugin.app?.metadataCache?.getFileCache?.(targetFile)?.frontmatter || {};
    if (!bridge.ignoreAction.isIgnoredExtract(fm)) {
      const rows = typeof plugin.getIRRows === 'function' ? plugin.getIRRows() : [];
      const ignored = rows.filter(row => bridge.ignoreAction.isIgnoredExtract(row?.fm));
      if (ignored.length === 1) {
        targetFile = ignored[0].tfile;
        fm = ignored[0].fm;
      } else if (ignored.length > 1) {
        return { ok: false, code: 'E_MULTIPLE_IGNORED', message: `有 ${ignored.length} 条已忽略摘录；请先打开要恢复的笔记，再运行本命令。` };
      } else {
        return { ok: false, code: 'E_NOT_IGNORED', message: '当前条目并非忽略状态，无法执行恢复。' };
      }
    }
    const plan = bridge.ignoreAction.planRestoreIgnored(fm, { restoreStatus, restoreIdealDue });
    if (!plan.ok) return plan;
    const writeResult = await vaultWriter.patchFrontmatter({
      file: targetFile,
      patch: plan.patch || {},
      removeKeys: plan.removeKeys || [],
    });
    if (typeof plugin._invalidateIRCollection === 'function') plugin._invalidateIRCollection(true);
    return { ok: true, applied: true, plan, writeResult };
  };

  plugin.formatHighlightWithStyle = (text, styleId = null) => {
    const resolvedStyleId = styleId || plugin.settings?.supermemo?.highlight_style || undefined;
    const customPresets = plugin.settings?.supermemo?.custom_highlight_presets || [];
    return bridge.highlightStyles.wrapHighlightMarkup(text, resolvedStyleId, { customPresets });
  };

  plugin.createIncrementalWritingDraft = async (input = {}) => {
    const today = typeof plugin._fsrsTodayIso === 'function'
      ? plugin._fsrsTodayIso(new Date())
      : new Date().toISOString().slice(0, 10);
    const mfId = input.mfId || identityAdapter.mintUuid();
    const mfParentId = input.mfParentId || (input.parentPath ? identityAdapter.resolveIdByPath(input.parentPath) : null);
    const mfRootId = input.mfRootId || (input.sourcePath ? identityAdapter.resolveIdByPath(input.sourcePath) : mfParentId);
    const isOutline = input.kind === 'outline';
    const plan = isOutline
      ? bridge.incrementalWriting.planWritingOutline({ ...input, today: input.today || today, mfId })
      : bridge.incrementalWriting.planDraftSection({ ...input, today: input.today || today, mfId, mfParentId, mfRootId });
    if (!plan.ok) return plan;
    const noteContent = isOutline ? plan.outline?.content : plan.content;
    const noteFrontmatter = isOutline ? plan.outline?.frontmatter : plan.frontmatter;
    const writeResult = await vaultWriter.createNote({
      title: input.title || input.projectTitle || 'Incremental Writing Draft',
      folder: input.folder || null,
      content: noteContent,
      frontmatter: noteFrontmatter,
    });
    return { ok: true, applied: true, plan, writeResult };
  };

  plugin.previewAutoOverloadPolicy = (options = {}) => {
    const mode = options.mode || (typeof plugin._mfUs1EffectiveMode === 'function' ? plugin._mfUs1EffectiveMode() : 'unified');
    const today = options.today || (typeof plugin._fsrsTodayIso === 'function' ? plugin._fsrsTodayIso(new Date()) : new Date().toISOString().slice(0, 10));
    const topics = Array.isArray(options.topics)
      ? options.topics
      : (Array.isArray(options.items) ? options.items : []);
    return bridge.autoPolicy.planAutoPostpone(topics, {
      today,
      mode,
      windowDays: options.windowDays ?? 7,
      dailyBudgetMinutes: options.dailyBudgetMinutes ?? plugin.settings?.queueConfig?.dailyBudgetMinutes ?? 30,
      maxOverdueCount: options.maxOverdueCount ?? null,
      maxOverdueMinutes: options.maxOverdueMinutes ?? null,
      protectTopPriority: options.protectTopPriority ?? 20,
      batchId: options.batchId ?? null,
      forcePreview: options.forcePreview !== false,
      executeSilently: Boolean(options.executeSilently),
    });
  };

  plugin.applyConfirmedAutoOverloadPolicy = async (plan, confirmation = {}) => (
    bridge.applyConfirmedAutoPostpone(plan, confirmation)
  );

  // Register lightweight SuperMemo commands when running inside Obsidian host.
  if (typeof plugin.addCommand === 'function') {
    plugin.addCommand({
      id: 'memoflow-ignore-topic',
      name: '忽略当前摘录（保留笔记、移出队列）',
      callback: async () => {
        const res = await plugin.ignoreTopicOrExtract();
        if (res?.ok) new Notice('已忽略当前摘录（已移出复习队列，笔记保留）。');
        else if (res?.message) new Notice(res.message);
      },
    });
    plugin.addCommand({
      id: 'memoflow-restore-ignored-extract',
      name: '恢复已忽略摘录',
      callback: async () => {
        const res = await plugin.restoreIgnoredExtract();
        if (res?.ok && res.applied) {
          new Notice(`已恢复已忽略摘录（status=${res.plan?.restoredStatus || 'active'}）。`);
        } else if (res?.message) {
          new Notice(res.message);
        }
      },
    });
    plugin.addCommand({
      id: 'memoflow-auto-policy-preview',
      name: '预览自动过载延期方案（Auto-policy，仅预览不静默执行）',
      callback: () => {
        if (typeof plugin.openOverloadDialog === 'function') {
          void plugin.openOverloadDialog();
        } else {
          new Notice('请通过过载处理对话框预览并确认延期方案。');
        }
      },
    });
  }

  return { bridge, vaultWriter, identityAdapter };
}

module.exports = {
  attachSuperMemoWiring,
  createSuperMemoIdentityAdapter,
  createSuperMemoVaultWriter,
};

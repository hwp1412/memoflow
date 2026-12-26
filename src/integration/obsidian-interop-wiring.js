'use strict';

// Thin glue layer encapsulating Obsidian Properties/Bases interop,
// SourceOpener, ExternalEditGuard, and optional BasesView registration.
// Keeps src/main.js edits minimal to avoid cross-branch merge conflicts.

const { createSourceOpener } = require('../sources/opener.js');
const { createDefaultSourceRegistry, locator: sourceLocator } = require('../sources/index.js');
const {
  collectCardStatesForNote,
  computeCardNoteProjection,
  projectionDiffers,
  syncCardNoteProperties,
  syncCardNotesBatch,
} = require('./properties-sync.js');
const { createExternalEditGuard } = require('./external-edit-guard.js');
const fsrs = require('../fsrs/index.js');
const { registerMemoFlowBasesView } = require('../views/bases-view.js');

function attachObsidianInterop(plugin, { obsidianModule = null, onExternalEditDiagnostic = null } = {}) {
  if (!plugin || !plugin.app) {
    return {
      sourceOpener: null,
      externalEditGuard: null,
      basesRegistration: { registered: false, degraded: true, reason: 'PLUGIN_APP_UNAVAILABLE' },
      dispose() {},
    };
  }

  const registry = typeof plugin._getSourceRegistry === 'function'
    ? plugin._getSourceRegistry()
    : createDefaultSourceRegistry();

  const sourceOpener = createSourceOpener({
    app: plugin.app,
    plugin,
    registry,
    identityIndex: plugin.identityIndex || null,
  });

  const externalEditGuard = createExternalEditGuard({
    app: plugin.app,
    modeProvider: () => (typeof plugin._mfUs1EffectiveMode === 'function' ? plugin._mfUs1EffectiveMode() : 'unified'),
    onDiagnostic: event => {
      if (typeof onExternalEditDiagnostic === 'function') {
        onExternalEditDiagnostic(event);
      }
    },
  });

  const detachGuard = externalEditGuard.attach(plugin);
  const basesRegistration = registerMemoFlowBasesView(plugin, { obsidianModule });

  plugin._sourceOpener = sourceOpener;
  plugin._externalEditGuard = externalEditGuard;
  plugin._basesRegistration = basesRegistration;

  plugin.getSourceOpener = () => sourceOpener;

  plugin.openSourceEntry = async (options = {}) => sourceOpener.open(options);

  plugin.openParentEntry = async (fileOrId, options = {}) => sourceOpener.openParentOf(fileOrId, options);

  plugin.openActiveSourceNoteShell = async () => {
    const active = plugin.app.workspace?.getActiveFile?.();
    if (!active) return sourceLocator.createOpenResult({ ok: false, code: 'NO_ACTIVE_FILE', message: '没有当前活动文件。' });
    return sourceOpener.open({ notePath: active.path, preferNoteShell: true });
  };

  plugin.syncCardNoteProjection = async (file, { cardStates = null, todayIso = null, dryRun = false } = {}) => {
    if (!file) return { ok: false, written: false, code: 'E_FILE_REQUIRED' };
    const fm = plugin.app.metadataCache?.getFileCache?.(file)?.frontmatter || {};
    if (fm?.mf_id && typeof plugin.identityIndex?.isDuplicateId === 'function' && plugin.identityIndex.isDuplicateId(fm.mf_id)) {
      return {
        ok: false,
        written: false,
        blocked: true,
        code: 'E_DUPLICATE_MF_ID',
        path: file.path,
        noteId: String(fm.mf_id).trim().toLowerCase(),
        paths: plugin.identityIndex.getDuplicatePaths(fm.mf_id),
      };
    }
    let states;
    if (Array.isArray(cardStates)) {
      states = cardStates;
    } else {
      // MF-QA-03: only aggregate the sub-cards that are STILL present in the
      // note body. Removed sub-cards may leave stale fsrs_store entries behind;
      // they must not keep the six card projections alive.
      let liveSubCardIds = null;
      if (typeof plugin.app.vault?.cachedRead === 'function') {
        try {
          const content = String(await plugin.app.vault.cachedRead(file) ?? '');
          const sep = plugin.settings?.spaced_repetition || {};
          const parsed = fsrs.parser.parseCardNoteWithDiagnostics(content, {
            singleLineCardSeparator: sep.singleLineCardSeparator || '::',
            singleLineReversedCardSeparator: sep.singleLineReversedCardSeparator || ':::',
            multilineCardSeparator: sep.multilineCardSeparator || '?',
            multilineReversedCardSeparator: sep.multilineReversedCardSeparator || '??',
            frontmatter: fm,
          });
          liveSubCardIds = [...new Set((parsed.cards || []).map(card => card.subCardId).filter(Boolean))];
        } catch (error) {
          console.warn('[MemoFlow] could not parse card sub-cards for projection', error);
          liveSubCardIds = null;
        }
      }
      if (Array.isArray(liveSubCardIds)) {
        states = liveSubCardIds.length
          ? collectCardStatesForNote({
            fsrsStore: plugin.settings?.fsrs_store || {},
            noteMfId: fm.mf_id || null,
            notePath: file.path,
            subCardIds: liveSubCardIds,
          })
          : [];
      } else {
        // No vault reader available (isolated unit harness): keep the legacy scan.
        states = collectCardStatesForNote({
          fsrsStore: plugin.settings?.fsrs_store || {},
          noteMfId: fm.mf_id || null,
          notePath: file.path,
        });
      }
    }
    const schedulerId = 'builtin-fsrs';
    const rawThreshold = plugin.settings?.cards?.leech_threshold ?? plugin.settings?.cards?.leechThreshold;
    const leechThreshold = Number(rawThreshold) || 8;
    const effectiveToday = todayIso || (typeof plugin._fsrsTodayIso === 'function' ? plugin._fsrsTodayIso() : null);
    const projection = computeCardNoteProjection({
      cardStates: states,
      todayIso: effectiveToday,
      schedulerId,
      leechThreshold,
    });

    const willAttemptWrite = !dryRun && (!fm.type || fm.type === 'card') && projectionDiffers(fm, projection);
    if (!willAttemptWrite) {
      return syncCardNoteProperties({ app: plugin.app, file, projection, dryRun });
    }

    const prevSnapshot = externalEditGuard.markInternalWrite(file.path, { ...fm, ...projection });
    try {
      const res = await syncCardNoteProperties({ app: plugin.app, file, projection, dryRun });
      if (!res?.written) {
        externalEditGuard.clearInternalWrite(file.path, prevSnapshot);
      }
      return res;
    } catch (error) {
      externalEditGuard.clearInternalWrite(file.path, prevSnapshot);
      throw error;
    }
  };

  plugin.syncCardNotesProjectionBatch = async (entries, options = {}) => syncCardNotesBatch({
    app: plugin.app,
    entries,
    ...options,
  });

  plugin.getExternalEditDiagnostics = (path = null) => (
    path == null ? externalEditGuard.listDiagnostics() : externalEditGuard.getDiagnostics(path)
  );

  return {
    sourceOpener,
    externalEditGuard,
    basesRegistration,
    dispose() {
      try { detachGuard?.(); } catch { /* ignore */ }
    },
  };
}

module.exports = {
  attachObsidianInterop,
};

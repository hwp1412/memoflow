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
    const states = Array.isArray(cardStates)
      ? cardStates
      : collectCardStatesForNote({
        fsrsStore: plugin.settings?.fsrs_store || {},
        noteMfId: fm.mf_id || null,
        notePath: file.path,
      });
    const schedulerId = plugin.settings?.cards?.engine === 'sr' ? 'spaced-repetition' : 'builtin-fsrs';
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

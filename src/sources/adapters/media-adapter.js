'use strict';

const { normalizeVaultPath, normalizeLocator, createOpenResult } = require('../locator.js');

const MEDIA_EXTENSIONS = new Set([
  'mp4', 'webm', 'mov', 'mkv', 'm4v',
  'mp3', 'm4a', 'wav', 'ogg', 'flac', 'opus', 'aac',
]);
const MEDIA_SOURCE_TYPES = new Set(['video', 'audio', 'youtube', 'media']);

function resolveMediaTarget(fm, ctx = {}) {
  if (!fm || typeof ctx.getVaultFile !== 'function') return null;
  for (const raw of [fm.video_path, fm.audio_path]) {
    const clean = normalizeVaultPath(raw, { normalizePath: ctx.normalizePath });
    if (!clean) continue;
    const file = ctx.getVaultFile(clean);
    if (file && MEDIA_EXTENSIONS.has(String(file.extension || '').toLowerCase())) return file;
  }
  return null;
}

function createMediaAdapter() {
  return {
    kind: 'media',
    label: '音视频',
    priority: 70,

    matchesFrontmatter(fm, ctx = {}) {
      if (!fm) return false;
      if (typeof ctx.getVaultFile === 'function' && ctx.requireTargetFile === true) {
        return Boolean(resolveMediaTarget(fm, ctx));
      }
      const sourceType = String(fm.source_type || '').trim().toLowerCase();
      if (MEDIA_SOURCE_TYPES.has(sourceType)) return true;
      if (fm.video_path || fm.audio_path || fm.video_url || fm.audio_url) return true;
      return fm.read_point_seconds != null;
    },

    matchesFile(file) {
      return MEDIA_EXTENSIONS.has(String(file?.extension || '').toLowerCase());
    },

    resolveTargetFile(fm, ctx = {}) {
      return resolveMediaTarget(fm, ctx);
    },

    async openSource(sourceFile, fm = null, ctx = {}) {
      const target = resolveMediaTarget(fm, ctx);
      const declaredPath = normalizeVaultPath(
        ctx.locator?.path || fm?.video_path || fm?.audio_path,
        { normalizePath: ctx.normalizePath },
      ) || null;
      const url = ctx.locator?.url || fm?.video_url || fm?.audio_url || null;
      const startSec = Number.isFinite(Number(ctx.locator?.startSec))
        ? Number(ctx.locator.startSec)
        : (Number.isFinite(Number(fm?.read_point_seconds)) ? Number(fm.read_point_seconds) : 0);
      const endSec = Number.isFinite(Number(ctx.locator?.endSec))
        ? Number(ctx.locator.endSec)
        : (Number.isFinite(Number(fm?.clip_end_seconds)) ? Number(fm.clip_end_seconds) : null);

      const loc = normalizeLocator({
        kind: 'media',
        path: target?.path || declaredPath,
        url,
        startSec,
        endSec,
        cueId: ctx.locator?.cueId || fm?.cue_id || null,
      }, { normalizePath: ctx.normalizePath });

      const workspace = ctx.app?.workspace || ctx.plugin?.app?.workspace;
      const newLeaf = ctx.openMode === 'tab' ? 'tab' : (ctx.openMode === 'split' ? 'split' : false);

      if (target && workspace && typeof workspace.getLeaf === 'function') {
        const leaf = workspace.getLeaf(newLeaf);
        await leaf.openFile(target);
        if (startSec > 0 && typeof leaf.setEphemeralState === 'function') {
          try { leaf.setEphemeralState({ time: startSec }); } catch { /* viewer may ignore */ }
        }
        return createOpenResult({
          ok: true,
          kind: 'media',
          mode: 'native-source',
          sourceId: fm?.mf_id || null,
          notePath: sourceFile?.path || null,
          targetPath: target.path,
          locator: loc,
          code: 'OK',
        });
      }

      if (declaredPath && !target && typeof ctx.getVaultFile === 'function') {
        return createOpenResult({
          ok: false,
          kind: 'media',
          mode: 'failed',
          sourceId: fm?.mf_id || null,
          notePath: sourceFile?.path || null,
          targetPath: declaredPath,
          locator: loc,
          code: 'TARGET_FILE_MISSING',
          message: '未找到 Vault 内音视频文件，请检查 video_path / audio_path。',
          diagnostics: [{
            code: 'TARGET_FILE_MISSING',
            field: fm?.video_path ? 'video_path' : 'audio_path',
            value: declaredPath,
            message: `Media target file missing in vault: ${declaredPath}`,
          }],
        });
      }

      // External URL media (e.g. YouTube) opens its Markdown source shell note
      // so the user can view timestamp notes & embedded link without network side-effects.
      if (typeof ctx.openMarkdownDefault === 'function' && sourceFile) {
        await ctx.openMarkdownDefault(sourceFile, fm);
        return createOpenResult({
          ok: true,
          kind: 'media',
          mode: url ? 'note-shell' : 'note-shell',
          sourceId: fm?.mf_id || null,
          notePath: sourceFile.path,
          targetPath: sourceFile.path,
          locator: loc,
          code: 'OK',
        });
      }

      if (workspace && typeof workspace.getLeaf === 'function' && sourceFile) {
        await workspace.getLeaf(newLeaf).openFile(sourceFile);
        return createOpenResult({
          ok: true,
          kind: 'media',
          mode: 'note-shell',
          sourceId: fm?.mf_id || null,
          notePath: sourceFile.path,
          targetPath: sourceFile.path,
          locator: loc,
          code: 'OK',
        });
      }

      return createOpenResult({
        ok: false,
        kind: 'media',
        mode: 'failed',
        sourceId: fm?.mf_id || null,
        notePath: sourceFile?.path || null,
        targetPath: declaredPath,
        locator: loc,
        code: 'OPEN_HANDLER_UNAVAILABLE',
        message: '缺少可用的音视频打开器。',
      });
    },

    readCurrentLocator(view, _sourceFile, fm, ctx = {}) {
      let startSec = Number(fm?.read_point_seconds) || 0;
      if (view && typeof view.getCurrentTime === 'function') {
        const t = Number(view.getCurrentTime());
        if (Number.isFinite(t) && t >= 0) startSec = t;
      } else if (view && Number.isFinite(Number(view.currentTime)) && Number(view.currentTime) >= 0) {
        startSec = Number(view.currentTime);
      }
      const path = normalizeVaultPath(fm?.video_path || fm?.audio_path, { normalizePath: ctx.normalizePath }) || null;
      return normalizeLocator({
        kind: 'media',
        path,
        url: fm?.video_url || fm?.audio_url || null,
        startSec,
        endSec: fm?.clip_end_seconds != null ? Number(fm.clip_end_seconds) : null,
        cueId: fm?.cue_id || null,
      }, { normalizePath: ctx.normalizePath });
    },

    async captureExtract(_view, sourceFile, _fm, ctx = {}) {
      if (ctx.plugin && typeof ctx.plugin.createTimestampExtract === 'function') {
        return ctx.plugin.createTimestampExtract({
          sourceFile,
          fromSelection: true,
          open: false,
        });
      }
      return null;
    },
  };
}

module.exports = { createMediaAdapter, MEDIA_EXTENSIONS };

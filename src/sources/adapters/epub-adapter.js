'use strict';

const { normalizeVaultPath, normalizeLocator, createOpenResult } = require('../locator.js');

function resolveEpubTarget(fm, ctx = {}) {
  if (!fm || typeof ctx.getVaultFile !== 'function') return null;
  for (const raw of [fm.epub_vault_path, fm.epub_path]) {
    const clean = normalizeVaultPath(raw, { normalizePath: ctx.normalizePath });
    if (!clean) continue;
    const file = ctx.getVaultFile(clean);
    if (file && String(file.extension || '').toLowerCase() === 'epub') return file;
  }
  return null;
}

function createEpubAdapter() {
  return {
    kind: 'epub',
    label: 'EPUB',
    priority: 90,

    matchesFrontmatter(fm, ctx = {}) {
      if (!fm) return false;
      if (typeof ctx.getVaultFile === 'function' && ctx.requireTargetFile === true) {
        return Boolean(resolveEpubTarget(fm, ctx));
      }
      if (typeof ctx.getVaultFile === 'function') {
        if (resolveEpubTarget(fm, ctx)) return true;
        return String(fm.source_type || '').toLowerCase() === 'epub'
          || Boolean(fm.epub_vault_path || fm.epub_path);
      }
      return String(fm.source_type || '').toLowerCase() === 'epub'
        || Boolean(fm.epub_vault_path || fm.epub_path);
    },

    matchesFile(file) {
      return String(file?.extension || '').toLowerCase() === 'epub';
    },

    resolveTargetFile(fm, ctx = {}) {
      return resolveEpubTarget(fm, ctx);
    },

    async openSource(sourceFile, fm = null, ctx = {}) {
      const target = resolveEpubTarget(fm, ctx);
      const declaredPath = normalizeVaultPath(
        ctx.locator?.path || fm?.epub_vault_path || fm?.epub_path,
        { normalizePath: ctx.normalizePath },
      ) || null;
      const loc = normalizeLocator({
        kind: 'epub',
        path: target?.path || declaredPath,
        cfi: ctx.locator?.cfi || fm?.epub_cfi || null,
        chapter: ctx.locator?.chapter != null
          ? String(ctx.locator.chapter)
          : (fm?.epub_chapter != null ? String(fm.epub_chapter) : (fm?.chapter || null)),
        quote: ctx.locator?.quote || fm?.epub_quote || null,
      }, { normalizePath: ctx.normalizePath });

      if (typeof ctx.getVaultFile === 'function' && !target) {
        return createOpenResult({
          ok: false,
          kind: 'epub',
          mode: 'failed',
          sourceId: fm?.mf_id || null,
          notePath: sourceFile?.path || null,
          targetPath: declaredPath,
          locator: loc,
          code: 'TARGET_FILE_MISSING',
          message: '未找到 Vault 内 EPUB 文件，请检查 epub_vault_path。',
          diagnostics: [{
            code: 'TARGET_FILE_MISSING',
            field: 'epub_vault_path',
            value: declaredPath,
            message: `EPUB target file missing in vault: ${declaredPath || '(empty)'}`,
          }],
        });
      }

      if (ctx.plugin && typeof ctx.plugin.openEpubForSource === 'function' && sourceFile) {
        await ctx.plugin.openEpubForSource(sourceFile, { locator: loc, openMode: ctx.openMode, focus: ctx.focus });
      } else {
        const workspace = ctx.app?.workspace || ctx.plugin?.app?.workspace;
        const newLeaf = ctx.openMode === 'tab' ? 'tab' : (ctx.openMode === 'split' ? 'split' : false);
        if (workspace && typeof workspace.getLeaf === 'function' && target) {
          await workspace.getLeaf(newLeaf).openFile(target);
        } else {
          return createOpenResult({
            ok: false,
            kind: 'epub',
            mode: 'failed',
            sourceId: fm?.mf_id || null,
            notePath: sourceFile?.path || null,
            targetPath: target?.path || declaredPath,
            locator: loc,
            code: 'OPEN_HANDLER_UNAVAILABLE',
            message: '缺少可用的 EPUB 阅读器入口。',
          });
        }
      }

      return createOpenResult({
        ok: true,
        kind: 'epub',
        mode: 'native-source',
        sourceId: fm?.mf_id || null,
        notePath: sourceFile?.path || null,
        targetPath: target?.path || declaredPath,
        locator: loc,
        code: 'OK',
      });
    },

    readCurrentLocator(view, _sourceFile, fm, ctx = {}) {
      if (view && typeof view.getCurrentLocator === 'function') {
        const loc = view.getCurrentLocator();
        if (loc) return normalizeLocator(loc, { normalizePath: ctx.normalizePath });
      }
      const path = normalizeVaultPath(fm?.epub_vault_path || fm?.epub_path, { normalizePath: ctx.normalizePath }) || null;
      return normalizeLocator({
        kind: 'epub',
        path,
        cfi: fm?.epub_cfi || null,
        chapter: fm?.epub_chapter != null ? String(fm.epub_chapter) : null,
      }, { normalizePath: ctx.normalizePath });
    },

    async captureExtract(view) {
      if (view && typeof view.extractSelection === 'function') {
        return view.extractSelection();
      }
      return null;
    },
  };
}

module.exports = { createEpubAdapter };

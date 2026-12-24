'use strict';

const pdfPage = require('../../data/pdf-page.js');
const { normalizeVaultPath, normalizeLocator, createOpenResult } = require('../locator.js');

function resolvePdfTarget(fm, ctx = {}) {
  if (!fm || typeof ctx.getVaultFile !== 'function') return null;
  for (const raw of [fm.pdf_vault_path, fm.pdf_path]) {
    const clean = normalizeVaultPath(raw, { normalizePath: ctx.normalizePath });
    if (!clean) continue;
    const file = ctx.getVaultFile(clean);
    if (file && String(file.extension || '').toLowerCase() === 'pdf') return file;
  }
  return null;
}

function createPdfAdapter() {
  return {
    kind: 'pdf',
    label: 'PDF',
    priority: 100,

    matchesFrontmatter(fm, ctx = {}) {
      if (!fm) return false;
      if (typeof ctx.getVaultFile === 'function' && ctx.requireTargetFile === true) {
        return Boolean(resolvePdfTarget(fm, ctx));
      }
      if (typeof ctx.getVaultFile === 'function') {
        if (resolvePdfTarget(fm, ctx)) return true;
        return String(fm.source_type || '').toLowerCase() === 'pdf'
          || Boolean(fm.pdf_vault_path || fm.pdf_path);
      }
      return String(fm.source_type || '').toLowerCase() === 'pdf'
        || Boolean(fm.pdf_vault_path || fm.pdf_path);
    },

    matchesFile(file) {
      return String(file?.extension || '').toLowerCase() === 'pdf';
    },

    resolveTargetFile(fm, ctx = {}) {
      return resolvePdfTarget(fm, ctx);
    },

    async openSource(sourceFile, fm = null, ctx = {}) {
      const target = resolvePdfTarget(fm, ctx);
      const declaredPath = normalizeVaultPath(
        ctx.locator?.path || fm?.pdf_vault_path || fm?.pdf_path,
        { normalizePath: ctx.normalizePath },
      ) || null;
      const page = Math.max(1, Number(ctx.locator?.page) || Number(fm?.read_point) || Number(fm?.page) || Number(fm?.page_start) || 1);
      const loc = normalizeLocator({
        kind: 'pdf',
        path: target?.path || declaredPath,
        page,
        selection: ctx.locator?.selection || fm?.pdf_selection || null,
        rects: ctx.locator?.rects || fm?.pdf_rects || null,
      }, { normalizePath: ctx.normalizePath });

      if (typeof ctx.getVaultFile === 'function' && !target) {
        return createOpenResult({
          ok: false,
          kind: 'pdf',
          mode: 'failed',
          sourceId: fm?.mf_id || null,
          notePath: sourceFile?.path || null,
          targetPath: declaredPath,
          locator: loc,
          code: 'TARGET_FILE_MISSING',
          message: '未找到 Vault 内 PDF 文件，请检查 pdf_vault_path。',
          diagnostics: [{
            code: 'TARGET_FILE_MISSING',
            field: 'pdf_vault_path',
            value: declaredPath,
            message: `PDF target file missing in vault: ${declaredPath || '(empty)'}`,
          }],
        });
      }

      const workspace = ctx.app?.workspace || ctx.plugin?.app?.workspace;
      const newLeaf = ctx.openMode === 'tab' ? 'tab' : (ctx.openMode === 'split' ? 'split' : false);

      const useExplicitLink = Boolean(
        (ctx.hasLocatorOverride || (ctx.openMode && ctx.openMode !== 'current'))
        && workspace
        && typeof workspace.openLinkText === 'function'
        && target,
      );

      if (useExplicitLink) {
        const selectionSuffix = loc?.selection ? `&selection=${loc.selection}` : '';
        await workspace.openLinkText(`${target.path}#page=${page}${selectionSuffix}`, sourceFile?.path || '', newLeaf);
      } else if (ctx.plugin && typeof ctx.plugin.openPdfForSource === 'function' && sourceFile) {
        await ctx.plugin.openPdfForSource(sourceFile, { page, openMode: ctx.openMode, focus: ctx.focus, locator: loc });
      } else if (workspace && typeof workspace.openLinkText === 'function' && target) {
        const selectionSuffix = loc?.selection ? `&selection=${loc.selection}` : '';
        await workspace.openLinkText(`${target.path}#page=${page}${selectionSuffix}`, sourceFile?.path || '', newLeaf);
      } else if (workspace && typeof workspace.getLeaf === 'function' && target) {
        const leaf = workspace.getLeaf(newLeaf);
        await leaf.openFile(target);
        if (typeof leaf.setEphemeralState === 'function') {
          try { leaf.setEphemeralState({ page }); } catch { /* viewer may ignore */ }
        }
      } else {
        return createOpenResult({
          ok: false,
          kind: 'pdf',
          mode: 'failed',
          sourceId: fm?.mf_id || null,
          notePath: sourceFile?.path || null,
          targetPath: target?.path || declaredPath,
          locator: loc,
          code: 'OPEN_HANDLER_UNAVAILABLE',
          message: '缺少可用的 PDF 打开器。',
        });
      }

      return createOpenResult({
        ok: true,
        kind: 'pdf',
        mode: 'native-source',
        sourceId: fm?.mf_id || null,
        notePath: sourceFile?.path || null,
        targetPath: target?.path || declaredPath,
        locator: loc,
        code: 'OK',
      });
    },

    readCurrentLocator(view, _sourceFile, fm, ctx = {}) {
      const page = pdfPage.currentPageNumber(view) || Number(fm?.read_point) || 1;
      const path = normalizeVaultPath(fm?.pdf_vault_path || fm?.pdf_path, { normalizePath: ctx.normalizePath }) || null;
      return normalizeLocator({ kind: 'pdf', path, page }, { normalizePath: ctx.normalizePath });
    },

    async captureExtract(view, sourceFile, _fm, ctx = {}) {
      if (ctx.plugin && typeof ctx.plugin.extractPdfSelection === 'function') {
        return ctx.plugin.extractPdfSelection(sourceFile, view);
      }
      return null;
    },
  };
}

module.exports = { createPdfAdapter };

'use strict';

const { normalizeVaultPath, normalizeLocator, createOpenResult } = require('../locator.js');

const HTML_EXTENSIONS = new Set(['html', 'htm']);

function resolveHtmlTarget(fm, ctx = {}) {
  if (!fm || typeof ctx.getVaultFile !== 'function') return null;
  for (const raw of [fm.html_vault_path, fm.html_path]) {
    const clean = normalizeVaultPath(raw, { normalizePath: ctx.normalizePath });
    if (!clean) continue;
    const file = ctx.getVaultFile(clean);
    if (file && HTML_EXTENSIONS.has(String(file.extension || '').toLowerCase())) return file;
  }
  return null;
}

function createHtmlAdapter() {
  return {
    kind: 'html',
    label: 'HTML',
    priority: 60,

    matchesFrontmatter(fm, ctx = {}) {
      if (!fm) return false;
      if (typeof ctx.getVaultFile === 'function' && ctx.requireTargetFile === true) {
        return Boolean(resolveHtmlTarget(fm, ctx));
      }
      return String(fm.source_type || '').trim().toLowerCase() === 'html'
        || Boolean(fm.html_vault_path || fm.html_path);
    },

    matchesFile(file) {
      return HTML_EXTENSIONS.has(String(file?.extension || '').toLowerCase());
    },

    resolveTargetFile(fm, ctx = {}) {
      return resolveHtmlTarget(fm, ctx);
    },

    async openSource(sourceFile, fm = null, ctx = {}) {
      const target = resolveHtmlTarget(fm, ctx);
      const declaredPath = normalizeVaultPath(
        ctx.locator?.path || fm?.html_vault_path || fm?.html_path,
        { normalizePath: ctx.normalizePath },
      ) || null;
      const loc = normalizeLocator({
        kind: 'html',
        path: target?.path || declaredPath,
        url: ctx.locator?.url || fm?.source_url || null,
        selector: ctx.locator?.selector || fm?.html_selector || null,
        quote: ctx.locator?.quote || null,
      }, { normalizePath: ctx.normalizePath });

      const workspace = ctx.app?.workspace || ctx.plugin?.app?.workspace;
      const newLeaf = ctx.openMode === 'tab' ? 'tab' : (ctx.openMode === 'split' ? 'split' : false);

      // If caller explicitly requests the raw .html attachment, open it when present.
      if (ctx.preferRawHtml === true) {
        if (!target) {
          return createOpenResult({
            ok: false,
            kind: 'html',
            mode: 'failed',
            sourceId: fm?.mf_id || null,
            notePath: sourceFile?.path || null,
            targetPath: declaredPath,
            locator: loc,
            code: 'TARGET_FILE_MISSING',
            message: '未找到 Vault 内原始 HTML 文件，请检查 html_vault_path。',
            diagnostics: [{
              code: 'TARGET_FILE_MISSING',
              field: 'html_vault_path',
              value: declaredPath,
              message: `HTML target file missing in vault: ${declaredPath || '(empty)'}`,
            }],
          });
        }
        if (workspace && typeof workspace.getLeaf === 'function') {
          await workspace.getLeaf(newLeaf).openFile(target);
          return createOpenResult({
            ok: true,
            kind: 'html',
            mode: 'native-source',
            sourceId: fm?.mf_id || null,
            notePath: sourceFile?.path || null,
            targetPath: target.path,
            locator: loc,
            code: 'OK',
          });
        }
      }

      // Default for offline HTML sources: open the clean Markdown reading note
      // (which contains the converted article body), preserving HTML locator metadata.
      if (typeof ctx.openMarkdownDefault === 'function' && sourceFile) {
        await ctx.openMarkdownDefault(sourceFile, fm);
        return createOpenResult({
          ok: true,
          kind: 'html',
          mode: 'note-shell',
          sourceId: fm?.mf_id || null,
          notePath: sourceFile.path,
          targetPath: target?.path || sourceFile.path,
          locator: loc,
          code: 'OK',
        });
      }

      if (workspace && typeof workspace.getLeaf === 'function' && sourceFile) {
        await workspace.getLeaf(newLeaf).openFile(sourceFile);
        return createOpenResult({
          ok: true,
          kind: 'html',
          mode: 'note-shell',
          sourceId: fm?.mf_id || null,
          notePath: sourceFile.path,
          targetPath: target?.path || sourceFile.path,
          locator: loc,
          code: 'OK',
        });
      }

      return createOpenResult({
        ok: false,
        kind: 'html',
        mode: 'failed',
        sourceId: fm?.mf_id || null,
        notePath: sourceFile?.path || null,
        targetPath: target?.path || declaredPath,
        locator: loc,
        code: 'OPEN_HANDLER_UNAVAILABLE',
        message: '缺少可用的 HTML 来源打开器。',
      });
    },

    readCurrentLocator(view, _sourceFile, fm, ctx = {}) {
      const path = normalizeVaultPath(fm?.html_vault_path || fm?.html_path, { normalizePath: ctx.normalizePath }) || null;
      const selector = view && typeof view.getCurrentSelector === 'function'
        ? view.getCurrentSelector()
        : (fm?.html_selector || null);
      return normalizeLocator({
        kind: 'html',
        path,
        url: fm?.source_url || null,
        selector,
        quote: null,
      }, { normalizePath: ctx.normalizePath });
    },

    async captureExtract(_view, sourceFile, _fm, ctx = {}) {
      if (ctx.plugin && typeof ctx.plugin.createTimestampExtract === 'function') {
        const silent = typeof ctx.plugin._isSilentExtractEnabled === 'function'
          ? ctx.plugin._isSilentExtractEnabled()
          : false;
        return ctx.plugin.createTimestampExtract({
          sourceFile,
          fromSelection: true,
          open: !silent,
        });
      }
      return null;
    },
  };
}

module.exports = { createHtmlAdapter, HTML_EXTENSIONS };

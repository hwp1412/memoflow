'use strict';

const { normalizeVaultPath, normalizeLocator, createOpenResult } = require('../locator.js');

function createMarkdownAdapter() {
  return {
    kind: 'md',
    label: 'Markdown',
    priority: 0,

    matchesFrontmatter(fm) {
      return Boolean(fm);
    },

    matchesFile(file) {
      return String(file?.extension || '').toLowerCase() === 'md';
    },

    resolveTargetFile(_fm, ctx = {}) {
      return ctx.sourceFile || null;
    },

    async openSource(sourceFile, fm = null, ctx = {}) {
      const line = Number(ctx.locator?.line) || Number(fm?.read_point_line) || null;
      const loc = normalizeLocator({ kind: 'md', line, quote: ctx.locator?.quote || null });
      const normalizedPath = sourceFile?.path
        ? normalizeVaultPath(sourceFile.path, { normalizePath: ctx.normalizePath })
        : null;

      if (!sourceFile) {
        return createOpenResult({
          ok: false,
          kind: 'md',
          mode: 'failed',
          sourceId: fm?.mf_id || null,
          notePath: null,
          targetPath: null,
          locator: loc,
          code: 'SOURCE_NOT_FOUND',
          message: '找不到对应的 Markdown 笔记。',
        });
      }

      if (typeof ctx.openMarkdownDefault === 'function') {
        await ctx.openMarkdownDefault(sourceFile, fm, { locator: loc, openMode: ctx.openMode, focus: ctx.focus });
      } else {
        const workspace = ctx.app?.workspace || ctx.plugin?.app?.workspace;
        if (!workspace || typeof workspace.getLeaf !== 'function') {
          return createOpenResult({
            ok: false,
            kind: 'md',
            mode: 'failed',
            sourceId: fm?.mf_id || null,
            notePath: normalizedPath,
            targetPath: normalizedPath,
            locator: loc,
            code: 'OPEN_HANDLER_UNAVAILABLE',
            message: '缺少可用的 Markdown 打开器。',
          });
        }
        const newLeaf = ctx.openMode === 'tab' ? 'tab' : (ctx.openMode === 'split' ? 'split' : false);
        const leaf = workspace.getLeaf(newLeaf);
        await leaf.openFile(sourceFile);
        if (ctx.focus !== false && typeof workspace.setActiveLeaf === 'function') {
          workspace.setActiveLeaf(leaf, { focus: true });
        }
        if (line && line > 0 && leaf?.view?.editor && typeof leaf.view.editor.setCursor === 'function') {
          const zeroLine = Math.max(0, Math.floor(line) - 1);
          leaf.view.editor.setCursor({ line: zeroLine, ch: 0 });
          leaf.view.editor.scrollIntoView?.({ from: { line: zeroLine, ch: 0 }, to: { line: zeroLine, ch: 0 } }, true);
        }
      }

      return createOpenResult({
        ok: true,
        kind: 'md',
        mode: ctx.preferNoteShell ? 'note-shell' : 'native-source',
        sourceId: fm?.mf_id || null,
        notePath: normalizedPath,
        targetPath: normalizedPath,
        locator: loc,
        code: 'OK',
      });
    },

    readCurrentLocator(view) {
      const cursor = view?.editor?.getCursor?.();
      const line = cursor && Number.isInteger(cursor.line) ? cursor.line + 1 : null;
      return normalizeLocator({ kind: 'md', line });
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

module.exports = { createMarkdownAdapter };

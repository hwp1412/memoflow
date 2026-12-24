'use strict';

const { cleanVaultPath, normalizeLocator } = require('../locator.js');

function resolveEpubTarget(fm, ctx = {}) {
  if (!fm || typeof ctx.getVaultFile !== 'function') return null;
  for (const raw of [fm.epub_vault_path, fm.epub_path]) {
    const clean = cleanVaultPath(raw);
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
      if (typeof ctx.getVaultFile === 'function') {
        return Boolean(resolveEpubTarget(fm, ctx));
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

    async openSource(sourceFile, _fm, ctx = {}) {
      if (ctx.plugin && typeof ctx.plugin.openEpubForSource === 'function') {
        await ctx.plugin.openEpubForSource(sourceFile);
      }
    },

    readCurrentLocator(view, _sourceFile, fm) {
      if (view && typeof view.getCurrentLocator === 'function') {
        const loc = view.getCurrentLocator();
        if (loc) return loc;
      }
      const path = cleanVaultPath(fm?.epub_vault_path || fm?.epub_path) || null;
      return normalizeLocator({
        kind: 'epub',
        path,
        cfi: fm?.epub_cfi || null,
        chapter: fm?.epub_chapter != null ? String(fm.epub_chapter) : null,
      });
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

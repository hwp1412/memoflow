'use strict';

const pdfPage = require('../../data/pdf-page.js');
const { cleanVaultPath, normalizeLocator } = require('../locator.js');

function resolvePdfTarget(fm, ctx = {}) {
  if (!fm || typeof ctx.getVaultFile !== 'function') return null;
  for (const raw of [fm.pdf_vault_path, fm.pdf_path]) {
    const clean = cleanVaultPath(raw);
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
      if (typeof ctx.getVaultFile === 'function') {
        return Boolean(resolvePdfTarget(fm, ctx));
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

    async openSource(sourceFile, _fm, ctx = {}) {
      if (ctx.plugin && typeof ctx.plugin.openPdfForSource === 'function') {
        await ctx.plugin.openPdfForSource(sourceFile);
      }
    },

    readCurrentLocator(view, _sourceFile, fm) {
      const page = pdfPage.currentPageNumber(view) || Number(fm?.read_point) || 1;
      const path = cleanVaultPath(fm?.pdf_vault_path || fm?.pdf_path) || null;
      return normalizeLocator({ kind: 'pdf', path, page });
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

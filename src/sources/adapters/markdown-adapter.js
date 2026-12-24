'use strict';

const { normalizeLocator } = require('../locator.js');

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

    async openSource(sourceFile, fm, ctx = {}) {
      if (typeof ctx.openMarkdownDefault === 'function') {
        return ctx.openMarkdownDefault(sourceFile, fm);
      }
      return null;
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

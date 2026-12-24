'use strict';

const locator = require('./locator.js');
const { SourceAdapterRegistry } = require('./adapter-registry.js');
const { createPdfAdapter } = require('./adapters/pdf-adapter.js');
const { createEpubAdapter } = require('./adapters/epub-adapter.js');
const { createMarkdownAdapter } = require('./adapters/markdown-adapter.js');

function createDefaultSourceRegistry() {
  const registry = new SourceAdapterRegistry();
  registry.register(createPdfAdapter());
  registry.register(createEpubAdapter());
  registry.register(createMarkdownAdapter());
  return registry;
}

module.exports = {
  locator,
  SourceAdapterRegistry,
  createPdfAdapter,
  createEpubAdapter,
  createMarkdownAdapter,
  createDefaultSourceRegistry,
};

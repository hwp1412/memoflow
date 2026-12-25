'use strict';

const locator = require('./locator.js');
const { SourceAdapterRegistry } = require('./adapter-registry.js');
const { createPdfAdapter } = require('./adapters/pdf-adapter.js');
const { createEpubAdapter } = require('./adapters/epub-adapter.js');
const { createMediaAdapter } = require('./adapters/media-adapter.js');
const { createHtmlAdapter } = require('./adapters/html-adapter.js');
const { createMarkdownAdapter } = require('./adapters/markdown-adapter.js');
const { SourceOpener, createSourceOpener } = require('./opener.js');

function createDefaultSourceRegistry() {
  const registry = new SourceAdapterRegistry();
  registry.register(createPdfAdapter());
  registry.register(createEpubAdapter());
  registry.register(createMediaAdapter());
  registry.register(createHtmlAdapter());
  registry.register(createMarkdownAdapter());
  return registry;
}

module.exports = {
  locator,
  SourceAdapterRegistry,
  createPdfAdapter,
  createEpubAdapter,
  createMediaAdapter,
  createHtmlAdapter,
  createMarkdownAdapter,
  createDefaultSourceRegistry,
  SourceOpener,
  createSourceOpener,
  createOpenResult: locator.createOpenResult,
};

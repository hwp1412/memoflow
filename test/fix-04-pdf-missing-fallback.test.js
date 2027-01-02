'use strict';

// FIX-04: When starting learning and the first queued source note's PDF target
// is missing (or adapter.openSource returns failure / empty), show a clear
// Notice naming the missing target path and fall back to opening the Markdown
// note shell via super._openLearningFile instead of stalling on a blank tab.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.resolve(__dirname, '..');

function loadMemoFlowPlugin(notices) {
  const mainPath = path.join(ROOT, 'src', 'main.js');
  const basePath = path.join(ROOT, 'main.js');
  const origLoad = Module._load;
  delete require.cache[mainPath];
  delete require.cache[basePath];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') {
      return {
        Platform: { isMobile: false, isDesktop: true, isMobileApp: false },
        Notice: class { constructor(msg) { notices.push(String(msg)); } },
        MarkdownView: class {},
        TFile: class { constructor(p) { this.path = p; } },
        Menu: class {},
        setIcon() {},
        ItemView: class { constructor(leaf) { this.leaf = leaf; } },
        Modal: class { constructor(app) { this.app = app; } },
        Plugin: class { constructor(app, manifest) { this.app = app; this.manifest = manifest; } },
        FuzzySuggestModal: class { constructor(app) { this.app = app; } },
        PluginSettingTab: class { constructor(app, plugin) { this.app = app; this.plugin = plugin; } },
        Setting: class { constructor() { return new Proxy(this, { get: (t, p) => (p in t ? t[p] : () => t) }); } },
        parseYaml: () => ({}),
      };
    }
    return origLoad.apply(this, arguments);
  };
  try {
    const MemoFlowPlugin = require(mainPath);
    const BasePlugin = require(basePath);
    return { MemoFlowPlugin, BasePlugin };
  } finally {
    Module._load = origLoad;
  }
}

function makeHarness(notices, openSourceImpl, fmOverrides = {}) {
  const { MemoFlowPlugin, BasePlugin } = loadMemoFlowPlugin(notices);
  const plugin = Object.create(MemoFlowPlugin.prototype);
  const file = { path: 'Sources/Book.md', extension: 'md', basename: 'Book' };
  const fm = {
    type: 'source',
    source_type: 'pdf',
    pdf_path: 'Attachments/Missing.pdf',
    status: 'active',
    ...fmOverrides,
  };
  const openedLeaf = { view: { file } };
  plugin.app = {
    metadataCache: { getFileCache: f => (f === file ? { frontmatter: fm } : null) },
    vault: { getAbstractFileByPath: () => null },
    workspace: {
      getLeavesOfType: type => (type === 'markdown' ? [openedLeaf] : []),
      setActiveLeaf() {},
      revealLeaf() {},
    },
  };
  plugin.settings = { paths: {} };
  plugin._sourceAdapterContext = () => ({ getVaultFile: () => null });
  plugin._getSourceRegistry = () => ({
    resolveForFrontmatter: () => ({
      kind: 'pdf',
      openSource: openSourceImpl,
    }),
  });
  return { plugin, file, BasePlugin };
}

test('FIX-04: missing PDF target emits Notice and falls back to super._openLearningFile', async () => {
  if (!global.window) {
    global.window = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id) };
  }
  const notices = [];
  const superCalls = [];
  const { plugin, file, BasePlugin } = makeHarness(notices, async () => ({
    ok: false,
    code: 'TARGET_FILE_MISSING',
    targetPath: 'Attachments/Missing.pdf',
    message: '未找到 Vault 内 PDF 文件',
  }));
  const origSuper = BasePlugin.prototype._openLearningFile;
  BasePlugin.prototype._openLearningFile = async function patched(f, type, line) {
    superCalls.push({ path: f.path, type, line });
    return 'shell-opened';
  };
  try {
    const res = await plugin._openLearningFile(file, 'source', 12);
    assert.equal(res, 'shell-opened');
    assert.equal(superCalls.length, 1);
    assert.deepEqual(superCalls[0], { path: 'Sources/Book.md', type: 'source', line: 12 });
    assert.equal(notices.length, 1);
    assert.match(notices[0], /Attachments\/Missing\.pdf/);
    assert.match(notices[0], /Markdown 笔记壳/);
  } finally {
    BasePlugin.prototype._openLearningFile = origSuper;
  }
});

test('FIX-04: null/undefined openSource result also falls back to Markdown shell', async () => {
  const notices = [];
  const superCalls = [];
  const { plugin, file, BasePlugin } = makeHarness(notices, async () => null);
  const origSuper = BasePlugin.prototype._openLearningFile;
  BasePlugin.prototype._openLearningFile = async function patched(f, type, line) {
    superCalls.push({ path: f.path, type, line });
    return 'shell-opened';
  };
  try {
    const res = await plugin._openLearningFile(file, 'source', 0);
    assert.equal(res, 'shell-opened');
    assert.equal(superCalls.length, 1);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /Attachments\/Missing\.pdf/);
  } finally {
    BasePlugin.prototype._openLearningFile = origSuper;
  }
});

test('FIX-04: successful PDF openSource does NOT fall back to Markdown shell or emit Notice', async () => {
  const notices = [];
  const superCalls = [];
  const { plugin, file, BasePlugin } = makeHarness(notices, async () => ({
    ok: true,
    mode: 'native-source',
    targetPath: 'Attachments/Book.pdf',
  }));
  const origSuper = BasePlugin.prototype._openLearningFile;
  BasePlugin.prototype._openLearningFile = async function patched(f) {
    superCalls.push(f.path);
  };
  try {
    const res = await plugin._openLearningFile(file, 'source', 5);
    assert.equal(res.ok, true);
    assert.equal(superCalls.length, 0);
    assert.equal(notices.length, 0);
  } finally {
    BasePlugin.prototype._openLearningFile = origSuper;
  }
});

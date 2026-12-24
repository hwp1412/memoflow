'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const vaultMigration = require('../src/data/vault-migration.js');
const mobile = require('../src/platform/mobile.js');

const ROOT = path.join(__dirname, '..');
const SRC_MAIN = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
const SETTINGS_SRC = fs.readFileSync(path.join(ROOT, 'src', 'views', 'settings-tab.js'), 'utf8');
const READING_CSS = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'reading-bar.css'), 'utf8');
const REVIEW_CSS = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'review.css'), 'utf8');

function legacySourceContent() {
  return [
    '---',
    'type: source',
    'status: active',
    'priority: 50',
    'interval: 6',
    'a_factor: 1.5',
    'review_count: 1',
    'next_review: 2026-12-30',
    'last_reviewed: 2026-12-24',
    '---',
    '',
    '这是原有的正文内容，迁移后必须完整保留。',
    '',
  ].join('\n');
}

function legacySourceFm() {
  return {
    type: 'source',
    status: 'active',
    priority: 50,
    interval: 6,
    a_factor: 1.5,
    review_count: 1,
    next_review: '2026-12-30',
    last_reviewed: '2026-12-24',
  };
}

test('vault-migration plans, backs up before writing, executes add-only, and rolls back safely', async () => {
  const filePath = 'Sources/LegacyBook.md';
  const original = legacySourceContent();
  const files = new Map([[filePath, original]]);
  const events = [];

  const preview = vaultMigration.planVaultMigration({
    snapshots: [{ path: filePath, basename: 'LegacyBook', content: original, frontmatter: legacySourceFm() }],
    dateFormat: 'YYYY-MM-DD',
  });
  assert.equal(preview.summary.total, 1);
  assert.equal(preview.executable.length, 1);
  assert.equal(preview.plan.writesPerformed, false);

  // If backup fails, ZERO Markdown files may be modified
  await assert.rejects(() => vaultMigration.executeControlledMigration({
    plan: preview.plan,
    batchId: 'fail-backup',
    readFile: async p => files.get(p),
    writeFile: async (p, c) => { events.push(`write:${p}`); files.set(p, c); },
    saveBackup: async () => { events.push('backup-fail'); throw new Error('disk full'); },
  }), /disk full/);
  assert.deepEqual(events, ['backup-fail']);
  assert.equal(files.get(filePath), original);

  // Successful migration saves backup BEFORE writing and preserves original body byte-for-byte
  const order = [];
  let savedBackup = null;
  const exec = await vaultMigration.executeControlledMigration({
    plan: preview.plan,
    batchId: 'mig-test-1',
    readFile: async p => files.get(p),
    writeFile: async (p, c) => { order.push('write'); files.set(p, c); },
    saveBackup: async b => { order.push('backup'); savedBackup = JSON.parse(JSON.stringify(b)); },
  });
  assert.equal(exec.ok, true);
  assert.equal(exec.applied, 1);
  assert.equal(order[0], 'backup');
  assert.equal(order[1], 'write');
  assert.ok(files.get(filePath).includes('mf_scheduler_version: 1'));
  assert.ok(files.get(filePath).includes('mf_ideal_due:'));
  assert.ok(files.get(filePath).includes('这是原有的正文内容，迁移后必须完整保留。'));

  // Rollback restores exact original content when untouched
  const rb1 = await vaultMigration.rollbackControlledMigration({
    backup: savedBackup,
    readFile: async p => files.get(p),
    writeFile: async (p, c) => files.set(p, c),
  });
  assert.equal(rb1.ok, true);
  assert.equal(rb1.restored, 1);
  assert.equal(rb1.conflicts, 0);
  assert.equal(files.get(filePath), original);

  // Rollback protects post-migration user edits instead of overwriting
  files.set(filePath, `${original}\n用户后来新增的笔记。`);
  const rb2 = await vaultMigration.rollbackControlledMigration({
    backup: savedBackup,
    readFile: async p => files.get(p),
    writeFile: async (p, c) => files.set(p, c),
  });
  assert.equal(rb2.restored, 0);
  assert.equal(rb2.conflicts, 1);
  assert.ok(files.get(filePath).includes('用户后来新增的笔记。'));
});

test('mobile helpers and responsive CSS rules cover narrow screens and touch targets', () => {
  assert.equal(mobile.isCompactViewport({ width: 390, isMobile: false }), true);
  assert.equal(mobile.isCompactViewport({ width: 1280, isMobile: false }), false);
  assert.equal(mobile.isCompactViewport({ width: 1280, isMobile: true }), true);
  assert.ok(mobile.formatMobilePdfTip({ hasVaultPath: true }).includes('Vault 内 PDF'));
  assert.ok(mobile.formatMobilePdfTip({ hasExternalPath: true }).includes('pdf_vault_path'));

  assert.match(READING_CSS, /@media \(pointer: coarse\)/);
  assert.match(READING_CSS, /\.mf-epub-select\s*\{[\s\S]*flex:\s*1 1 160px/);
  assert.match(REVIEW_CSS, /\.mf-rv-grade button\s*\{[\s\S]*min-height:\s*56px/);
  assert.match(REVIEW_CSS, /\.mf-rv-leech-banner\s*\{[\s\S]*flex-direction:\s*column/);
  assert.match(REVIEW_CSS, /\.mf-rv-btn\s*\{[\s\S]*min-height:\s*40px/);
});

test('src/main.js wires MigrationWizard preview, backup, execute, and rollback round-trip', async () => {
  assert.match(SRC_MAIN, /id: 'memoflow-migration-wizard'/);
  assert.match(SETTINGS_SRC, /打开迁移向导/);

  const stubObsidian = {
    Plugin: class {},
    ItemView: class { constructor(leaf) { this.leaf = leaf; this.contentEl = {}; } },
    Modal: class {},
    FuzzySuggestModal: class { setPlaceholder() {} },
    PluginSettingTab: class {},
    Setting: class {},
    TFile: class {},
    FileSystemAdapter: class {},
    Menu: class {},
    MarkdownView: class {},
    Notice: class {},
    parseYaml: () => ({}),
    Platform: { isMobile: false, isDesktop: true, isMobileApp: false },
  };

  const mainPath = path.join(ROOT, 'src', 'main.js');
  const origLoad = Module._load;
  delete require.cache[mainPath];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') return stubObsidian;
    return origLoad.apply(this, arguments);
  };

  try {
    const MemoFlowPlugin = require(mainPath);
    const plugin = Object.create(MemoFlowPlugin.prototype);
    const file = { path: 'Sources/LegacyBook.md', basename: 'LegacyBook', extension: 'md' };
    const original = legacySourceContent();
    const vaultFiles = new Map([[file.path, original]]);
    const adapterFiles = new Map();

    plugin.manifest = { id: 'memoflow' };
    plugin.settings = { misc: { date_format: 'YYYY-MM-DD' } };
    plugin.getIRRows = () => [{ tfile: file, fm: legacySourceFm() }];
    plugin._fileByPath = p => (p === file.path ? file : null);
    plugin._invalidateIRCollection = () => {};
    plugin.saveSettings = async () => {};
    plugin.app = {
      vault: {
        read: async f => vaultFiles.get(f.path),
        modify: async (f, content) => { vaultFiles.set(f.path, content); },
        adapter: {
          mkdir: async () => {},
          write: async (p, data) => { adapterFiles.set(p, data); },
          read: async p => adapterFiles.get(p),
        },
      },
    };

    const preview = await plugin.previewVaultMigration();
    assert.equal(preview.executable.length, 1);

    const exec = await plugin.executeVaultMigration(preview.plan);
    assert.equal(exec.applied, 1);
    assert.ok(plugin.settings.last_migration_backup_path);
    assert.ok(vaultFiles.get(file.path).includes('mf_scheduler_version: 1'));

    const rb = await plugin.rollbackLastVaultMigration();
    assert.equal(rb.restored, 1);
    assert.equal(rb.conflicts, 0);
    assert.equal(vaultFiles.get(file.path), original);
    assert.equal(plugin.settings.last_migration_backup_path, undefined);
  } finally {
    Module._load = origLoad;
    delete require.cache[mainPath];
  }
});

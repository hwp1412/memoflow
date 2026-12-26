'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const updater = require('../src/core/plugin-updater.js');
const ROOT = path.join(__dirname, '..');

function releasePayload(version = 'v1.0.4', { withStyles = true } = {}) {
  const assets = [
    { name: 'main.js', browser_download_url: 'https://example.invalid/main.js', size: 10 },
    { name: 'manifest.json', browser_download_url: 'https://example.invalid/manifest.json', size: 50 },
  ];
  if (withStyles) assets.push({ name: 'styles.css', browser_download_url: 'https://example.invalid/styles.css', size: 5 });
  return {
    tag_name: version,
    body: '## Changes\n- manual updater',
    html_url: 'https://github.com/hwp1412/memoflow/releases/tag/' + version,
    published_at: '2026-12-26T00:00:00Z',
    assets,
  };
}

function makeAdapter(initial = {}) {
  const files = new Map(Object.entries(initial));
  let failNextPath = null;
  const writes = [];
  const adapter = {
    async exists(path) { return files.has(path); },
    async read(path) {
      if (!files.has(path)) throw new Error('missing: ' + path);
      return files.get(path);
    },
    async write(path, data) {
      if (failNextPath === path) { failNextPath = null; throw new Error('disk full'); }
      files.set(path, data);
      writes.push(path);
    },
    async remove(path) { files.delete(path); },
    async mkdir(path) { if (!files.has(path)) files.set(path, '<dir>'); },
  };
  return { adapter, files, writes, failNext: path => { failNextPath = path; } };
}

function fileSet() {
  const pluginDir = '.obsidian/plugins/memoflow';
  return {
    pluginDir,
    mainOld: '/* old main */',
    manifestOld: JSON.stringify({ id: 'memoflow', version: '1.0.3' }),
    cssOld: '/* old styles */',
    files: {
      mainJs: '/* new main */',
      manifestJson: JSON.stringify({ id: 'memoflow', version: '1.0.4' }),
      stylesCss: '/* new styles */',
    },
  };
}

test('semver comparison accepts leading v, numeric segments, and release versions', () => {
  assert.equal(updater.compareVersions('v1.0.4', '1.0.4'), 0);
  assert.equal(updater.compareVersions('1.0.4', '1.0.3'), 1);
  assert.equal(updater.compareVersions('v1.0.3', 'v1.0.4'), -1);
  assert.equal(updater.compareVersions('1.0.10', '1.0.9'), 1);
  assert.equal(updater.compareVersions('2.0', '1.9.9'), 1);
  assert.equal(updater.compareVersions('1.0.4-beta.1', '1.0.4'), -1);
  assert.equal(updater.compareVersions('1.0.4-beta.2', '1.0.4-beta.1'), 1);
  assert.equal(updater.compareVersions('not-a-version', '1.0.4'), null);
  assert.equal(updater.normalizeVersion('v1.0.4'), '1.0.4');
  assert.equal(updater.normalizeVersion('1.0.4'), '1.0.4');
  assert.equal(updater.isNewerVersion('v1.0.4', '1.0.3'), true);
  assert.equal(updater.isNewerVersion('v1.0.4', '1.0.4'), false, 'equal version is not strictly newer');
  assert.equal(updater.isNewerVersion('1.0.3', '1.0.4'), false);
});

test('checkForUpdate reads the fixed GitHub latest-release API and compares against manifest.version', async () => {
  let requested = null;
  const request = async options => {
    requested = options;
    return { status: 200, json: releasePayload('v1.0.4') };
  };
  const result = await updater.checkForUpdate({ currentVersion: '1.0.3', request });
  assert.equal(result.state, 'update');
  assert.equal(result.currentVersion, '1.0.3');
  assert.equal(result.latestVersion, '1.0.4');
  assert.equal(result.release.assets.main.name, 'main.js');
  assert.match(requested.url, /^https:\/\/api\.github\.com\/repos\/hwp1412\/memoflow\/releases\/latest$/);
  assert.match(requested.headers.Accept, /github/);

  const same = await updater.checkForUpdate({ currentVersion: '1.0.4', request: async () => ({ status: 200, json: releasePayload('v1.0.4') }) });
  assert.equal(same.state, 'latest');
  const olderRemote = await updater.checkForUpdate({ currentVersion: '1.0.5', request: async () => ({ status: 200, json: releasePayload('v1.0.4') }) });
  assert.equal(olderRemote.state, 'latest');
  const noRelease = await updater.checkForUpdate({ currentVersion: '1.0.3', request: async () => ({ status: 404 }) });
  assert.equal(noRelease.state, 'no-release');
  const serverError = await updater.checkForUpdate({ currentVersion: '1.0.3', request: async () => ({ status: 500 }) });
  assert.equal(serverError.state, 'error');
  const offline = await updater.checkForUpdate({ currentVersion: '1.0.3', request: async () => { throw new Error('offline'); } });
  assert.equal(offline.state, 'error');
});

test('parseReleasePayload selects main.js, manifest.json and optional styles.css and reports missing required assets', () => {
  const parsed = updater.parseReleasePayload(releasePayload('v1.0.4'));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.version, '1.0.4');
  assert.equal(parsed.tagName, 'v1.0.4');
  assert.equal(parsed.notes, '## Changes\n- manual updater');
  assert.equal(parsed.assets.main.url, 'https://example.invalid/main.js');
  assert.equal(parsed.assets.styles.url, 'https://example.invalid/styles.css');
  assert.equal(updater.parseReleasePayload(releasePayload('v1.0.4', { withStyles: false })).assets.styles, null);

  const missing = updater.parseReleasePayload({ ...releasePayload(), assets: [{ name: 'styles.css', browser_download_url: 'https://example.invalid/styles.css' }] });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'E_RELEASE_ASSETS');
  assert.deepEqual(missing.missing, ['main.js', 'manifest.json']);
  assert.equal(updater.parseReleasePayload({ tag_name: 'bad' }).ok, false);
});

test('downloadReleaseFiles rejects empty files and invalid manifests before any install', async () => {
  const rel = updater.parseReleasePayload(releasePayload('v1.0.4'));
  const okRequest = async ({ url }) => ({
    status: 200,
    text: url.endsWith('main.js') ? '/* main */' : url.endsWith('manifest.json')
      ? JSON.stringify({ id: 'memoflow', version: '1.0.4' })
      : '/* css */',
  });
  const downloaded = await updater.downloadReleaseFiles(rel, { request: okRequest });
  assert.equal(downloaded.ok, true);
  assert.equal(downloaded.files.mainJs, '/* main */');
  assert.equal(downloaded.manifest.id, 'memoflow');

  const badManifest = await updater.downloadReleaseFiles(rel, { request: async ({ url }) => ({
    status: 200,
    text: url.endsWith('main.js') ? '/* main */' : url.endsWith('manifest.json') ? '{bad json' : '/* css */',
  }) });
  assert.equal(badManifest.ok, false);
  assert.equal(badManifest.code, 'E_MANIFEST_JSON');

  const wrongId = await updater.downloadReleaseFiles(rel, { request: async ({ url }) => ({
    status: 200,
    text: url.endsWith('main.js') ? '/* main */' : url.endsWith('manifest.json') ? JSON.stringify({ id: 'other' }) : '/* css */',
  }) });
  assert.equal(wrongId.ok, false);
  assert.equal(wrongId.code, 'E_MANIFEST_ID');

  const emptyMain = await updater.downloadReleaseFiles(rel, { request: async ({ url }) => ({
    status: 200,
    text: url.endsWith('main.js') ? '  ' : url.endsWith('manifest.json') ? JSON.stringify({ id: 'memoflow' }) : '/* css */',
  }) });
  assert.equal(emptyMain.ok, false);
  assert.equal(emptyMain.code, 'E_ASSET_EMPTY');
});

test('installReleaseFiles backs up existing plugin files before writing and installs the validated files', async () => {
  const set = fileSet();
  const dir = set.pluginDir;
  const { adapter, files } = makeAdapter({
    [dir + '/main.js']: set.mainOld,
    [dir + '/manifest.json']: set.manifestOld,
    [dir + '/styles.css']: set.cssOld,
    [dir + '/data.json']: '{"keep":true}',
  });
  const app = { vault: { adapter, configDir: '.obsidian' } };
  const manifest = { id: 'memoflow', version: '1.0.3', dir };
  const result = await updater.installReleaseFiles({ app, manifest, files: set.files });
  assert.equal(result.ok, true);
  assert.equal(result.installed, true);
  assert.equal(files.get(dir + '/main.js'), set.files.mainJs);
  assert.equal(files.get(dir + '/manifest.json'), set.files.manifestJson);
  assert.equal(files.get(dir + '/styles.css'), set.files.stylesCss);
  assert.equal(files.get(dir + '/data.json'), '{"keep":true}', 'data.json is never touched');
  assert.equal(files.get(dir + '/update-backup/main.js'), set.mainOld);
  assert.equal(files.get(dir + '/update-backup/manifest.json'), set.manifestOld);
  assert.equal(files.get(dir + '/update-backup/styles.css'), set.cssOld);
  assert.equal(JSON.parse(files.get(dir + '/update-backup/backup-meta.json')).fromVersion, '1.0.3');
  assert.equal(result.backupDir, dir + '/update-backup');
});

test('installReleaseFiles does not overwrite anything when validation fails', async () => {
  const set = fileSet();
  const dir = set.pluginDir;
  const { adapter, files, writes } = makeAdapter({
    [dir + '/main.js']: set.mainOld,
    [dir + '/manifest.json']: set.manifestOld,
    [dir + '/styles.css']: set.cssOld,
  });
  const app = { vault: { adapter, configDir: '.obsidian' } };
  const manifest = { id: 'memoflow', version: '1.0.3', dir };
  const result = await updater.installReleaseFiles({
    app, manifest,
    files: { ...set.files, manifestJson: JSON.stringify({ id: 'not-memoflow' }) },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'E_MANIFEST_ID');
  assert.equal(writes.length, 0, 'validation happens before backup/write');
  assert.equal(files.get(dir + '/main.js'), set.mainOld);
  assert.equal(files.get(dir + '/manifest.json'), set.manifestOld);
  assert.equal(files.get(dir + '/styles.css'), set.cssOld);
  assert.equal(files.has(dir + '/update-backup/main.js'), false);
});

test('installReleaseFiles rolls back when a write fails part-way (original files intact)', async () => {
  const set = fileSet();
  const dir = set.pluginDir;
  const { adapter, files, failNext } = makeAdapter({
    [dir + '/main.js']: set.mainOld,
    [dir + '/manifest.json']: set.manifestOld,
    [dir + '/styles.css']: set.cssOld,
  });
  failNext(dir + '/manifest.json');
  const app = { vault: { adapter, configDir: '.obsidian' } };
  const manifest = { id: 'memoflow', version: '1.0.3', dir };
  const result = await updater.installReleaseFiles({ app, manifest, files: set.files });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'E_UPDATE_WRITE_FAILED');
  assert.equal(result.rolledBack, true);
  assert.equal(files.get(dir + '/main.js'), set.mainOld, 'main.js must be restored after partial write');
  assert.equal(files.get(dir + '/manifest.json'), set.manifestOld, 'manifest.json stays old');
  assert.equal(files.get(dir + '/styles.css'), set.cssOld, 'styles.css stays old');
});

test('installReleaseFiles aborts without writing when the backup step fails', async () => {
  const set = fileSet();
  const dir = set.pluginDir;
  const { adapter, files, failNext, writes } = makeAdapter({
    [dir + '/main.js']: set.mainOld,
    [dir + '/manifest.json']: set.manifestOld,
    [dir + '/styles.css']: set.cssOld,
  });
  failNext(dir + '/update-backup/main.js');
  const app = { vault: { adapter, configDir: '.obsidian' } };
  const manifest = { id: 'memoflow', version: '1.0.3', dir };
  const result = await updater.installReleaseFiles({ app, manifest, files: set.files });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'E_UPDATE_BACKUP_FAILED');
  assert.equal(files.get(dir + '/main.js'), set.mainOld);
  assert.equal(files.get(dir + '/manifest.json'), set.manifestOld);
  assert.equal(files.get(dir + '/styles.css'), set.cssOld);
  assert.equal(writes.some(path => path === dir + '/main.js'), false);
});

test('manual update UI and tag-driven automatic release workflow are wired', () => {
  const settings = fs.readFileSync(path.join(ROOT, 'src', 'views', 'settings-tab.js'), 'utf8');
  const modal = fs.readFileSync(path.join(ROOT, 'src', 'views', 'plugin-update-modal.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'dashboard.css'), 'utf8');
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');

  assert.match(settings, /关于与维护/);
  assert.match(settings, /检查更新/);
  assert.match(settings, /已是最新版本/);
  assert.match(settings, /createPluginUpdater/);
  assert.match(settings, /onClick\(\(\) => \{ void this\._checkForPluginUpdate\(button\); \}\)/);
  assert.match(modal, /当前版本|mf-update-versions/);
  assert.match(modal, /取消/);
  assert.match(modal, /立即更新/);
  assert.match(modal, /Release 说明/);
  assert.match(css, /\.mf-update-modal \.mf-update-notes/);
  assert.match(css, /var\(--background-secondary\)/);

  assert.match(workflow, /v\*\.\*\.\*/);
  assert.match(workflow, /npm ci/);
  assert.match(workflow, /npm run verify:memoflow/);
  assert.match(workflow, /gh release create/);
  assert.doesNotMatch(workflow, /--draft/, 'tag push creates a published GitHub Release');
  for (const asset of ['main.js', 'manifest.json', 'styles.css']) {
    assert.ok(workflow.includes('dist/memoflow/' + asset), `release uploads ${asset}`);
  }
});

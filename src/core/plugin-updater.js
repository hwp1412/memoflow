'use strict';

// Manual MemoFlow plugin updater (self-contained for later removal if the
// plugin is ever published through an official distribution channel).
//
// Safety rules:
//   * Check only on an explicit user action — no startup/silent auto-update.
//   * Only the fixed GitHub repository/default branch releases are trusted.
//   * Validate every downloaded asset before touching an existing install.
//   * Back up the current plugin files under <plugin>/update-backup/ first.
//   * Roll the replaced files back if any write/readback fails.

const DEFAULT_REPOSITORY = 'hwp1412/memoflow';
const RELEASES_API_ROOT = 'https://api.github.com/repos';
const PLUGIN_ID = 'memoflow';
const REQUIRED_RELEASE_FILES = Object.freeze(['main.js', 'manifest.json']);
const OPTIONAL_RELEASE_FILES = Object.freeze(['styles.css']);
const BACKUP_DIR_NAME = 'update-backup';
const BACKUP_META_NAME = 'backup-meta.json';

function failure(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function releaseApiUrl(repository = DEFAULT_REPOSITORY) {
  return `${RELEASES_API_ROOT}/${repository}/releases/latest`;
}

// ---- Versions -------------------------------------------------------------

const SEMVER_RE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/i;

function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const match = SEMVER_RE.exec(value.trim());
  if (!match) return null;
  const core = [match[1], match[2], match[3]].map(part => Number(part || 0));
  const prerelease = match[4]
    ? match[4].split('.').map(part => (/^\d+$/.test(part) ? Number(part) : part))
    : null;
  return { core, prerelease };
}

function normalizeVersion(value) {
  const parsed = parseSemver(value);
  if (!parsed) return null;
  const base = parsed.core.join('.');
  return parsed.prerelease ? `${base}-${parsed.prerelease.join('.')}` : base;
}

// Semantic version comparison (accepts an optional leading v on either side).
// Returns -1, 0 or 1; invalid inputs return null.
function compareVersions(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1;
  }
  if (a.prerelease === null && b.prerelease === null) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i += 1) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNum = typeof x === 'number';
    const yNum = typeof y === 'number';
    if (xNum && yNum) return x > y ? 1 : -1;
    if (xNum !== yNum) return xNum ? -1 : 1;
    return String(x) > String(y) ? 1 : -1;
  }
  return 0;
}

function isNewerVersion(candidate, current) {
  return compareVersions(candidate, current) === 1;
}

// ---- Release API / payload ------------------------------------------------

function parseReleasePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return failure('E_RELEASE_INVALID', 'GitHub Release 响应格式无效。');
  }
  const tagName = typeof payload.tag_name === 'string' ? payload.tag_name.trim() : '';
  const version = normalizeVersion(tagName);
  if (!version) return failure('E_RELEASE_VERSION_INVALID', `无效的 Release 版本标记：${tagName || '(空)'}`);

  const assets = Array.isArray(payload.assets) ? payload.assets : [];
  const findAsset = name => assets.find(asset => asset && asset.name === name) || null;
  const toAsset = asset => {
    const url = asset && (asset.browser_download_url || asset.url);
    return typeof url === 'string' && url ? { name: asset.name, url, size: Number(asset.size) || 0 } : null;
  };

  const main = findAsset('main.js') ? toAsset(findAsset('main.js')) : null;
  const manifest = findAsset('manifest.json') ? toAsset(findAsset('manifest.json')) : null;
  const styles = findAsset('styles.css') ? toAsset(findAsset('styles.css')) : null;
  const missing = [];
  if (!main) missing.push('main.js');
  if (!manifest) missing.push('manifest.json');
  if (missing.length) {
    return failure('E_RELEASE_ASSETS', `Release 缺少必需附件：${missing.join('、')}`, { missing });
  }

  return {
    ok: true,
    version,
    tagName,
    notes: typeof payload.body === 'string' ? payload.body : '',
    htmlUrl: typeof payload.html_url === 'string' ? payload.html_url : '',
    assets: { main, manifest, styles },
    publishedAt: typeof payload.published_at === 'string' ? payload.published_at : null,
  };
}

function getObsidianRequestUrl() {
  const obsidian = require('obsidian');
  if (typeof obsidian.requestUrl !== 'function') throw new Error('Obsidian requestUrl 不可用');
  return obsidian.requestUrl;
}

async function fetchLatestRelease({ request = null, repository = DEFAULT_REPOSITORY } = {}) {
  const requestUrl = typeof request === 'function' ? request : getObsidianRequestUrl();
  let response;
  try {
    response = await requestUrl({
      url: releaseApiUrl(repository),
      method: 'GET',
      throw: false,
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'MemoFlow-Plugin-Updater',
      },
    });
  } catch (error) {
    return failure('E_RELEASE_REQUEST', `无法请求 GitHub Release：${(error && error.message) || error}`);
  }

  const status = Number(response && response.status);
  if (status === 404) return failure('E_NO_RELEASE', '尚未找到已发布的 MemoFlow Release。', { status });
  if (!Number.isFinite(status) || status < 200 || status >= 300) {
    return failure('E_RELEASE_REQUEST', `GitHub API 返回 HTTP ${Number.isFinite(status) ? status : '未知'}`,
      { status: Number.isFinite(status) ? status : null });
  }

  let payload = response.json;
  if (payload == null && typeof response.text === 'string' && response.text.trim()) {
    try { payload = JSON.parse(response.text); } catch (error) {
      return failure('E_RELEASE_INVALID', 'GitHub Release JSON 无法解析。');
    }
  }
  return parseReleasePayload(payload);
}

async function checkForUpdate({ currentVersion, request = null, repository = DEFAULT_REPOSITORY } = {}) {
  const current = normalizeVersion(currentVersion);
  if (!current) return { state: 'error', currentVersion: null, code: 'E_CURRENT_VERSION_INVALID', message: '当前 manifest.version 无效。' };
  const latest = await fetchLatestRelease({ request, repository });
  if (!latest.ok) {
    return {
      state: latest.code === 'E_NO_RELEASE' ? 'no-release' : 'error',
      currentVersion: current,
      code: latest.code,
      message: latest.message,
    };
  }
  return {
    state: compareVersions(latest.version, current) === 1 ? 'update' : 'latest',
    currentVersion: current,
    latestVersion: latest.version,
    release: latest,
  };
}

// ---- Asset download / validation ----------------------------------------

async function downloadTextAsset(url, request) {
  if (typeof request !== 'function') return failure('E_REQUEST_UNAVAILABLE', 'Obsidian requestUrl 不可用。');
  let response;
  try {
    response = await request({ url, method: 'GET', throw: false });
  } catch (error) {
    return failure('E_ASSET_DOWNLOAD', `下载附件失败：${(error && error.message) || error}`);
  }
  const status = Number(response && response.status);
  if (!Number.isFinite(status) || status < 200 || status >= 300) {
    return failure('E_ASSET_DOWNLOAD', `下载附件失败：HTTP ${Number.isFinite(status) ? status : '未知'}`);
  }
  let text = typeof response.text === 'string' ? response.text : null;
  if (text == null && response.arrayBuffer) {
    try { text = new TextDecoder('utf-8').decode(new Uint8Array(response.arrayBuffer)); } catch (error) { text = null; }
  }
  if (typeof text !== 'string' || !text.trim()) return failure('E_ASSET_EMPTY', '下载到的附件内容为空。');
  return { ok: true, text };
}

function validateReleaseContent({ mainJs, manifestJson, stylesCss = null } = {}) {
  if (typeof mainJs !== 'string' || !mainJs.trim()) {
    return failure('E_MAIN_EMPTY', 'main.js 附件为空，已中止更新。');
  }
  if (typeof manifestJson !== 'string' || !manifestJson.trim()) {
    return failure('E_MANIFEST_EMPTY', 'manifest.json 附件为空，已中止更新。');
  }
  let manifest;
  try { manifest = JSON.parse(manifestJson); } catch (error) {
    return failure('E_MANIFEST_JSON', 'manifest.json 不是合法 JSON，已中止更新。');
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || manifest.id !== PLUGIN_ID) {
    return failure('E_MANIFEST_ID', `manifest.id 必须为 ${PLUGIN_ID}，已中止更新。`);
  }
  if (stylesCss != null && (typeof stylesCss !== 'string' || !stylesCss.trim())) {
    return failure('E_STYLES_EMPTY', 'styles.css 附件为空，已中止更新。');
  }
  return { ok: true, manifest };
}

async function downloadReleaseFiles(release, { request = null } = {}) {
  if (!release || !release.assets || !release.assets.main || !release.assets.manifest) {
    return failure('E_RELEASE_ASSETS', 'Release 缺少 main.js 或 manifest.json。');
  }
  const requestUrl = typeof request === 'function' ? request : getObsidianRequestUrl();
  const wanted = [
    ['mainJs', release.assets.main],
    ['manifestJson', release.assets.manifest],
    ['stylesCss', release.assets.styles || null],
  ];
  const files = { mainJs: null, manifestJson: null, stylesCss: null };
  for (const [key, asset] of wanted) {
    if (!asset) continue;
    const downloaded = await downloadTextAsset(asset.url, requestUrl);
    if (!downloaded.ok) return failure(downloaded.code, `${asset.name || key}：${downloaded.message}`);
    files[key] = downloaded.text;
  }
  const validation = validateReleaseContent(files);
  if (!validation.ok) return validation;
  return { ok: true, files, manifest: validation.manifest };
}

// ---- Safe install / backup / rollback -----------------------------------

function normalizeAdapterDir(value) {
  return String(value == null ? '' : value).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function joinAdapterPath(...parts) {
  return parts.map(normalizeAdapterDir).filter(Boolean).join('/');
}

function resolvePluginDirectory(app, manifest) {
  const declared = manifest && typeof manifest.dir === 'string' ? normalizeAdapterDir(manifest.dir) : '';
  if (declared) return declared;
  const configDir = normalizeAdapterDir(app?.vault?.configDir || '.obsidian');
  return joinAdapterPath(configDir, 'plugins', (manifest && manifest.id) || PLUGIN_ID);
}

async function adapterExists(adapter, path) {
  if (typeof adapter.exists === 'function') {
    try { return Boolean(await adapter.exists(path)); } catch (error) { return false; }
  }
  try { return (await adapter.read(path)) != null; } catch (error) { return false; }
}

async function ensureAdapterDirectory(adapter, path) {
  if (await adapterExists(adapter, path)) return true;
  if (typeof adapter.mkdir !== 'function') return false;
  try { await adapter.mkdir(path); return true; } catch (error) {
    return adapterExists(adapter, path);
  }
}

async function installReleaseFiles({ app, manifest, files } = {}) {
  const validation = validateReleaseContent(files || {});
  if (!validation.ok) return validation;
  const adapter = app && app.vault && app.vault.adapter;
  if (!adapter || typeof adapter.write !== 'function' || typeof adapter.read !== 'function') {
    return failure('E_ADAPTER_UNAVAILABLE', '无法访问 Vault 适配器，已中止更新。');
  }

  const pluginDir = resolvePluginDirectory(app, manifest);
  const pluginFiles = ['main.js', 'manifest.json', 'styles.css'];
  const previous = {};
  for (const name of pluginFiles) {
    const path = joinAdapterPath(pluginDir, name);
    const exists = await adapterExists(adapter, path);
    if (!exists) { previous[name] = { exists: false, content: null }; continue; }
    try { previous[name] = { exists: true, content: await adapter.read(path) }; }
    catch (error) { return failure('E_UPDATE_READ_FAILED', `读取现有 ${name} 失败，已中止更新。`); }
  }

  const backupDir = joinAdapterPath(pluginDir, BACKUP_DIR_NAME);
  try {
    if (!(await ensureAdapterDirectory(adapter, backupDir))) throw new Error('无法创建 update-backup 目录');
    for (const name of pluginFiles) {
      if (previous[name].exists) await adapter.write(joinAdapterPath(backupDir, name), previous[name].content);
    }
    await adapter.write(joinAdapterPath(backupDir, BACKUP_META_NAME), JSON.stringify({
      backedUpAt: new Date().toISOString(),
      fromVersion: manifest && manifest.version ? manifest.version : null,
      files: pluginFiles.filter(name => previous[name].exists),
    }, null, 2));
  } catch (error) {
    return failure('E_UPDATE_BACKUP_FAILED', `备份旧插件文件失败，已中止更新：${(error && error.message) || error}`);
  }

  const targets = [['main.js', files.mainJs], ['manifest.json', files.manifestJson]];
  if (files.stylesCss != null) targets.push(['styles.css', files.stylesCss]);
  const attempted = [];
  try {
    for (const [name, content] of targets) {
      await adapter.write(joinAdapterPath(pluginDir, name), content);
      attempted.push(name);
    }
    for (const [name, content] of targets) {
      const readBack = await adapter.read(joinAdapterPath(pluginDir, name));
      if (readBack !== content) throw new Error(`${name} 回读校验不一致`);
    }
  } catch (error) {
    let rolledBack = true;
    for (const name of attempted.slice().reverse()) {
      try {
        const path = joinAdapterPath(pluginDir, name);
        if (previous[name].exists) await adapter.write(path, previous[name].content);
        else if (typeof adapter.remove === 'function') await adapter.remove(path);
      } catch (rollbackError) { rolledBack = false; }
    }
    return failure('E_UPDATE_WRITE_FAILED',
      `写入更新失败，${rolledBack ? '已回滚到更新前状态' : '回滚未完全成功'}：${(error && error.message) || error}`,
      { rolledBack });
  }

  return {
    ok: true,
    installed: true,
    backupDir,
    files: targets.map(([name]) => name),
  };
}

async function installUpdate({ app, manifest, release, request = null } = {}) {
  const downloaded = await downloadReleaseFiles(release, { request });
  if (!downloaded.ok) return downloaded;
  const installed = await installReleaseFiles({ app, manifest, files: downloaded.files });
  if (!installed.ok) return installed;
  return { ...installed, targetVersion: release.version };
}

async function tryReloadPlugin(app, pluginId = PLUGIN_ID) {
  const manager = app && app.plugins;
  if (!manager || typeof manager.disablePlugin !== 'function' || typeof manager.enablePlugin !== 'function') return false;
  try {
    await manager.disablePlugin(pluginId);
    await manager.enablePlugin(pluginId);
    return true;
  } catch (error) {
    console.error('[MemoFlow] plugin reload after update failed', error);
    return false;
  }
}

function createPluginUpdater({ app, manifest, request = null, repository = DEFAULT_REPOSITORY } = {}) {
  const currentVersion = manifest && typeof manifest.version === 'string' ? manifest.version : '0.0.0';
  const check = () => checkForUpdate({ currentVersion, request, repository });
  const update = release => installUpdate({ app, manifest, release, request });
  return {
    repository,
    apiUrl: releaseApiUrl(repository),
    currentVersion,
    checkForUpdate: check,
    installUpdate: update,
  };
}

module.exports = {
  DEFAULT_REPOSITORY,
  PLUGIN_ID,
  REQUIRED_RELEASE_FILES,
  OPTIONAL_RELEASE_FILES,
  BACKUP_DIR_NAME,
  releaseApiUrl,
  parseSemver,
  normalizeVersion,
  compareVersions,
  isNewerVersion,
  parseReleasePayload,
  fetchLatestRelease,
  checkForUpdate,
  downloadReleaseFiles,
  validateReleaseContent,
  installReleaseFiles,
  installUpdate,
  resolvePluginDirectory,
  tryReloadPlugin,
  createPluginUpdater,
};

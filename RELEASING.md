# MemoFlow 发布清单

MemoFlow 是独立 Obsidian 插件（id `memoflow`）。发布产物只有三个文件：`dist/memoflow/` 下的 `main.js`、`manifest.json`、`styles.css`。
官方 Community Plugins 渠道遵循 Obsidian 的更新规则；手动安装通过 [GitHub Releases](https://github.com/hwp1412/memoflow/releases) 下载对应版本的三件套。

## 发布前检查

1. 确认版本号一致：
   - 根目录 `manifest.json` → `version`
   - `package.json` → `version`
   - `versions.json` → 新增对应版本映射
   - `CHANGELOG.md` → 顶部新增该版本条目
2. 运行自动化校验：
   ```bash
   npm run verify:memoflow
   TZ=UTC npm test
   node scripts/build.mjs --dry-run
   ```
3. 确认正式构建（`dist/memoflow/`）：
   - 仅包含 `main.js`、`manifest.json`、`styles.css`；
   - 不含测试专用命令（`e2e-` 命令 id 为 0）；
   - `dist/memoflow/manifest.json` 的 `id` 为 `memoflow`，`version` 与准备发布的 tag 一致。
4. 在隔离测试 Vault 中安装正式构建，完成核心阅读/摘录/精简/制卡/SR 复习与回归验收。

## 创建 Release

1. 经项目所有者验收并合并到 `main` 后，从目标提交创建与 `manifest.json` 一致的 annotated tag：
   ```bash
   git tag -a 1.0.3 -m "MemoFlow 1.0.3"
   git push personal 1.0.3
   ```
2. 推送 tag（`1.0.4` 或 `v1.0.4` 均可）会触发 `.github/workflows/release.yml`，自动安装依赖、`npm run verify:memoflow` 构建并校验三件套，然后**自动创建 GitHub Release** 并上传 `dist/memoflow/{main.js,manifest.json,styles.css}`。
3. Release 说明由 GitHub 自动生成；如需补充 `CHANGELOG.md` 的已知限制，请在发布后编辑 Release Notes。
4. 不要用 `main` 分支未发布代码冒充正式版本；不要附带 `--e2e` 测试构建。

## 发布后核对

- 确认 Releases 页面可打开、三文件可下载、版本号与 tag 一致；
- 插件内「检查更新」在 API 正常时显示已是最新；API 限流（403）或网络失败时「打开发布页」可直达 Releases。

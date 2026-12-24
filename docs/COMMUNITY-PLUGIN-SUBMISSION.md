# Community Plugins 提交（备忘）

Agent 无法代提交到 `obsidian-releases`（需项目所有者 GitHub 账号操作）。步骤如下：

1. Fork <https://github.com/obsidianmd/obsidian-releases>
2. 在 `community-plugins.json` 末尾追加（与根目录 `manifest.json` 保持一致）：

```json
{
  "id": "memoflow",
  "name": "MemoFlow",
  "author": "三斤的多多 / DeepSeek",
  "description": "A paper-and-ink study console for incremental reading, priorities, and spaced repetition.",
  "repo": "hwp1412/memoflow"
}
```

3. 提交 PR（标题如 `Add MemoFlow`），等待官方审核。
4. 要求清单：
   - 公开仓库，根目录 `manifest.json` 与 `versions.json` 为 MemoFlow 自身信息且与最新 Release tag 一致；
   - Release 提供 `main.js`、`manifest.json`、`styles.css`；
   - 无闭源依赖，描述与 `README.md` 一致；
   - 提交前完成移动端验收（因 `isDesktopOnly: false`）并排查第三方插件私有接口调用风险。
5. 通过后插件会由 Obsidian 官方更新渠道分发；此前继续通过 GitHub Releases 分发。

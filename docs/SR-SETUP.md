# 闪卡调度引擎与 Spaced Repetition 兼容说明

MemoFlow 通过统一的 `CardScheduler` 抽象提供两种可选闪卡调度模式（可在 **设置 → MemoFlow → 闪卡复习引擎** 中切换），两者均与 **MF-US-1 Topic 阅读调度严格隔离**：

1. **默认模式：MemoFlow 内置 FSRS-5.1 引擎（`builtin-fsrs`，推荐）**
   - **零第三方插件依赖**：无需安装 Spaced Repetition 即可完成制卡、混合队列、卡片复习、同日短间隔（`w[17]`/`w[18]`）、学习/重学步骤（`learningSteps`/`relearningSteps`）、遗忘重置（`forget`）、单步撤销（`undoReview`）与 Leech 顽固错题回溯。
   - **稳定卡片身份**：卡片笔记写入小写 UUIDv4 `mf_id`，子卡通过轻量锚点 `<!--mf-cid:...-->` 映射为稳定主键 `${noteMfId}::${subCardId}`，重命名或移动卡片文件不丢复习进度。
   - **只读单向投影**：复习后异步经 `FileManager.processFrontMatter` 投影 6 个只读聚合 Properties（`mf_card_count`、`mf_card_due`、`mf_card_lapses`、`mf_is_leech`、`mf_card_reps`、`mf_scheduler`），绝不将 FSRS 内部 `stability`/`difficulty` 写回笔记，也不在日常扫描/复习中读取 `<!--SR:...-->` 注释。
   - **存量 SR 进度迁移**：在设置页或命令面板显式执行「导入已有 SR 卡片进度到内置 FSRS」，只读解析原有 `<!--SR:...-->` 注释并初始化 FSRS 状态，不改动原 Markdown 笔记。
   - **历史日志与统计**：卡片评分事件按月分片追加至 `.obsidian/plugins/memoflow/review-events/YYYY-MM.jsonl`（绝不膨胀 `data.json`），支持 True Retention / Accuracy、90/365 天热力图、7 日统一负荷预测与脱敏 JSON/CSV 导出。算法实现细节与已知差异见 [docs/FSRS-NOTES.md](FSRS-NOTES.md)。
2. **可选模式：Spaced Repetition 兼容模式（`spaced-repetition`）**
   - 若你已有大量通过 [Spaced Repetition](https://github.com/st3v3nmw/obsidian-spaced-repetition)（SR）管理的闪卡，可在设置中将「闪卡调度引擎」切为 **Spaced Repetition 插件（兼容模式）**，继续由 SR 负责卡片评分与 `<!--SR:...-->` 写回。

---

## SR 兼容模式版本说明

- 固定验证版本：`1.15.4`
- Min app：`1.2.8`
- 桌面 / 移动：`isDesktopOnly: false`
- 插件 ID：`obsidian-spaced-repetition`

## 测试 Vault 安装（仅 SR 兼容模式需要）

默认内置 FSRS-5.1 模式**不需要**安装 SR。如需验证 SR 兼容模式，在隔离测试 Vault `MemoFlow-Test` 中按如下步骤安装：

1. 从 SR 的 GitHub Release `1.15.4` 下载 `main.js`、`manifest.json`、`styles.css`。
2. 放到：
   ```
   MemoFlow-Test/.obsidian/plugins/obsidian-spaced-repetition/
   ```
3. 在 `MemoFlow-Test/.obsidian/community-plugins.json` 中同时保留：
   ```json
   ["memoflow", "obsidian-spaced-repetition"]
   ```
4. 打开测试 Vault，在第三方插件里确认两者都启用，并在 MemoFlow 设置中将闪卡调度引擎切换为「Spaced Repetition 插件（兼容模式）」。
5. MemoFlow 设置 → SR 插件依赖状态应显示「已检测到 Spaced Repetition 插件（兼容模式可用）」。

`scripts/seed-test-vault.mjs` 会保留已存在的 SR 插件目录，并自动把它写回 `community-plugins.json`；它不会下载或覆盖 SR 版本。

## 真实 Vault 安装（可选）

默认**不要**直接在日常真实 Vault 中试验未验证配置。确认需要使用 SR 兼容模式时：

1. 备份 `<vault>/.obsidian/plugins/` 与卡片笔记；
2. 在 Obsidian 社区插件市场搜索 **Spaced Repetition**，安装并启用；
3. 在 SR 设置里确认 flashcard tag。MemoFlow 默认使用：
   ```
   flashcards/incremental-reading
   ```
   如果 SR 没有把它识别成 deck，把该 tag 加到 SR 的 flashcard tags；
4. 打开 MemoFlow 设置 → 确认闪卡引擎与依赖状态；
5. 先在隔离测试 Vault 复习一张卡，再回真实库使用。

## Deck / tag 与卡片语法行为

- MemoFlow 生成的卡片带：
  ```yaml
  tags:
    - incremental-reading
    - ir/card
    - flashcards/incremental-reading
  ```
- SR 把 `flashcards/incremental-reading` 识别为 deck；实际 deck 名可能显示为 `incremental-reading`，这是 SR 的层级显示，不是 MemoFlow 漏写 tag。
- 两种引擎共享标准 Markdown 卡片语法：
  - 单行问答 / 双向：`问题 :: 答案`、`问题 ::: 答案`
  - 多行问答 / 双向：`问题 ? 答案`、`问题 ?? 答案`（分隔符可在 MemoFlow / SR 设置里调整）
  - 填空 Cloze：`==关键词==`、`{{c1::答案}}`、`{{c2::答案::提示}}`、`==1;;答案==`
  - 无法识别的正文不会被静默伪造成正面卡片，而是输出结构化解析诊断。
- SR 兼容模式下评分会在卡片正文写：
  ```html
  <!--SR:!2026-11-25,3,250-->
  ```
  内置 FSRS 模式下不会写入、也不会在日常复习中读取这条注释；仅在用户显式执行「导入已有 SR 卡片进度」时只读导入。

## 回滚与切换

- **切回内置 FSRS-5.1**：在设置中将「闪卡调度引擎」改回「MemoFlow 内置 FSRS（默认）」即可；如需继承 SR 已有间隔，点一次「立即导入」只读导入 `<!--SR:...-->`。
- **停用 SR 插件**：
  - 在**内置 FSRS-5.1 模式**下完全不受影响，卡片继续正常进入 Dashboard、混合队列与「卡片复习」。
  - 在**SR 兼容模式**下停用 SR，卡片恢复为普通 Markdown 笔记，复习入口会提示启用 SR 或切回内置 FSRS。
- **删除 SR 插件目录**：不会删除卡片笔记；SR 自身 `data.json` 删除会丢失 SR 侧历史，操作前请先备份。

## 统一学习外壳与 SR 内部接口（仅 SR 兼容模式）

在 SR 兼容模式下，统一学习外壳为了在同一个页面里完成卡片评分，会临时打开 SR 的 per-note 复习会话，隐藏其弹窗，然后调用 SR 的 `contentManager._processReview()`。这是对 SR `1.15.4` 内部的桥接：

- 已验证 SR `1.15.4`；
- SR 大版本升级后如果 `contentManager`/`_processReview` 改名，外壳会降级为「打开原笔记 / 用复习此卡」；
- 内置 FSRS-5.1 模式直接由 `BuiltInFsrsScheduler` 驱动，完全不依赖 SR 内部弹窗桥接。

## 已知边界

- **内置 FSRS-5.1 模式**：完整支持复习事件日志（分片 JSONL）、True Retention / Accuracy 统计、90/365 天热力图、7 日统一负荷预测、单步撤销与脱敏 JSON/CSV 导出；FSRS-5.1 与官方 FSRS-5 的具体实现差异记录在 [docs/FSRS-NOTES.md](FSRS-NOTES.md)。
- **SR 兼容模式**：由于 SR 插件未提供外部评分历史与撤销 API，SR 兼容模式下不支持跨重启卡片撤销，也不读取 SR 内部历史数据库。
- 实机桌面/移动端完整验收状态见 [docs/ARCH-INTEGRATION-ACCEPTANCE.md](ARCH-INTEGRATION-ACCEPTANCE.md)。

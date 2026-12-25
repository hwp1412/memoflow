# MemoFlow 架构集成隔离测试库实机验收清单

> 目标分支：`feat/arch-integration-all`
> 验收目标库：**仅限隔离测试库 `MemoFlow-Test`**（严禁对真实日常 Vault 执行写入或试验！）
> 状态说明：本清单所有实机验收项初始状态均为 **「待实机验收」**；未在真实 Obsidian 桌面端 / 移动端完成并记录实测证据前，不得宣称实机验收通过。

---

## 0. 实机验收前准备与安全隔离

1. **确认测试库隔离标记**：
   - 指定环境变量 `MF_TEST_VAULT` 指向独立的隔离测试库路径（如 `.../MemoFlow-Test`），且库内存在测试标记文件；
   - 执行只读校验与构建安装（确认不触碰任何日常 Vault）：
     ```bash
     npm run test-vault:check
     npm run check
     node scripts/build.mjs --install-test
     ```
2. **备份隔离测试库基线**（便于任意阶段一键还原）：
   ```bash
   npm run backup:test-vault
   npm run verify:test-vault-backup
   ```
3. **Obsidian 环境检查**：
   - 桌面端：Obsidian 1.9+（用于对比开启/关闭 Bases 核心插件）；
   - 移动端 / 窄屏：iPadOS / Android Obsidian ≥ 1.12.7（或桌面端窄屏辅助复核）；
   - 确认第三方插件中**仅启用 `memoflow`**（未同时启用上游 `incremental-reading-toolkit`）；验证「无 SR」场景时停用 `obsidian-spaced-repetition`。

---

## 1. 验收总表（全部初始为「待实机验收」）

| 编号 | 验收域 | 桌面端状态 | 移动端/窄屏状态 | 备注 / 实测记录 |
|---|---|---|---|---|
| AC-01 | 稳定 ID、重命名/移动保进度与删除孤儿清理 | 待实机验收 | 待实机验收 | |
| AC-02 | 无 SR 下内置 FSRS-5.1 进入混合队列与多入口一致（含大库无截断） | 待实机验收 | 待实机验收 | |
| AC-03 | FSRS-5.1 同日短间隔、评分撤销、分片 JSONL 日志与脱敏导出 | 待实机验收 | 待实机验收 | |
| AC-04 | `SourceOpener` 分离 PDF 原生阅读器与 Markdown 来源壳笔记 | 待实机验收 | 待实机验收 | |
| AC-05 | Properties 单向投影、Bases 5 份模板、Bases 视图启停降级与外部编辑保护 | 待实机验收 | 待实机验收 | |
| AC-06 | 受控迁移向导（预览 / 备份 / 原子写入 / 回滚 / 嵌套 YAML 保留） | 待实机验收 | 待实机验收 | |
| AC-07 | SuperMemo 高级能力（混排比例 / Schedule extract & cloze / Ignore / Task / Writing / Auto-policy） | 待实机验收 | 待实机验收 | |

---

## 2. 逐项可执行验收步骤

### AC-01：稳定 ID 与重命名 / 移动 / 删除孤儿清理

- **状态**：`待实机验收`（桌面端 / 移动端）
- **步骤**：
  1. 在 `MemoFlow-Test` 中打开一篇 Source 笔记，从摘录点击「制卡」，创建一张基础问答卡与一张双挖空 Cloze 卡（`{{c1::...}}` + `{{c2::...}}`）。
  2. 查看卡片 Markdown 源码与 Properties：确认包含小写 UUIDv4 `mf_id`、`mf_parent_id`、`mf_root_id` 及子卡锚点 `<!--mf-cid:...-->`，且**不含** `mf_revision` / `mf_ideal_due` / `mf_interval_days` / `mf_not_before` / `mf_scheduler_version`。
  3. 在卡片复习中对其中一张子卡评分「记得（Good）」，记录其 FSRS 间隔与 `reps=1`。
  4. 在 Obsidian 文件列表中将该卡片笔记**重命名并移动**至新子目录（如 `Cards/Moved/Renamed-Card.md`）。
  5. 重新打开总览与卡片复习，验证该卡原有复习进度完整保留（不会重置为新卡）。
  6. 新建一张临时测试卡并评分一次，随后删除该临时卡片文件，检查 `data.json` 中 `fsrs_store` 对应条目仅被标记 `orphanedAt` 而未引发报错；验证孤儿清理的 `dryRun` 预览与显式清理动作正常。
  7. 新建一张仅含普通段落、无合法问答/挖空分隔符的 `type: card` 笔记，确认其**不会被静默伪造成正面卡片进入到期队列**，而是记录解析诊断。

### AC-02：无 SR 下内置 FSRS-5.1 进入混合队列与多入口一致性（含 1,000+ 卡无截断）

- **状态**：`待实机验收`（桌面端 / 移动端）
- **步骤**：
  1. 确认 `obsidian-spaced-repetition` 已停用（或未安装），MemoFlow 设置 → 闪卡调度引擎为「MemoFlow 内置 FSRS（默认）」。
  2. 构建今日学习队列（Unified 模式），确认内置 FSRS 到期卡片与 Topic 一同进入混合队列，无「需要安装 SR」阻断提示。
  3. 核对以下 4 处到期卡片统计完全一致：
     - MemoFlow 总览台「卡片待复习」数字；
     - 今日混合队列中的卡片条目；
     - Session 快照中的卡片条目；
     - 命令「卡片复习」打开的卡片列表。
  4. （可选 SR 隔离对照）启用 SR 插件但保持 MemoFlow 引擎为「内置 FSRS」：新建带 `<!--SR:!2026-01-01,10,250-->` 注释的卡片，确认日常扫描/复习**不自动读取** SR 注释；仅在设置页点击「导入已有 SR 卡片进度」后才只读导入，且原笔记正文不被修改。
  5. 在隔离测试库生成 > 500 张（建议 1,000+ 张）卡片并刷新总览与「卡片复习」，确认到期计数等于真实总数（无 `.slice(0, 500)` 截断），界面切换保持流畅。

### AC-03：FSRS-5.1 同日复习、评分撤销、分片 JSONL 日志与脱敏导出

- **状态**：`待实机验收`（桌面端 / 移动端）
- **步骤**：
  1. 对一张新卡在卡片复习页点击「重来（Again）」，确认进入 `learning` 状态且 `lapses` 仍为 `0`（不虚增遗忘次数）；对一张已复习卡片执行同日再次评分，确认 `w[17]/w[18]` 短间隔生效。
  2. 在卡片复习页右上角点击「撤销上次评分」：
     - 确认界面回退至刚才那张卡片，FSRS 状态与卡片 Properties 聚合字段均恢复至评分前；
     - 再次尝试撤销同一事件应被拒绝（防重复撤销）。
  3. 检查 `.obsidian/plugins/memoflow/review-events/YYYY-MM.jsonl`：
     - 确认每次评分与撤销补偿事件均按月分片追加至 JSONL，且原事件已标记 `undoneByEventId`；
     - 打开 `.obsidian/plugins/memoflow/data.json`，确认其中**不包含**复习事件明细数组（不膨胀 `data.json`）。
  4. 打开 MemoFlow 总览台统计区：
     - 核对 True Retention、Accuracy、90/365 天热力图切换、7 日双日期负荷预测（理想到期 vs 行政延期）及 Leech 入口正常显示；
     - 点击 JSON / CSV 导出按钮，检查导出内容**不含笔记正文、不含 `[[wikilink]]`、不含本机绝对路径**。

### AC-04：`SourceOpener` 区分 PDF 原生阅读器与 Markdown 来源壳

- **状态**：`待实机验收`（桌面端 / 移动端）
- **步骤**：
  1. 在 `MemoFlow-Test` 中准备一篇带 `pdf_vault_path`、`mf_id` 与 `read_point` 的 PDF 来源笔记（以及一个常规 Markdown 来源笔记）。
  2. 在总览台点击该 PDF 来源条目（或开始今日学习轮到该 PDF 来源）：确认直接以 **Obsidian 原生 PDF 阅读器**打开 PDF 并跳至 `read_point` 页码，顶部出现 MemoFlow PDF 功能栏。
  3. 点击「打开笔记」或执行命令「打开当前来源的 Markdown 笔记壳」：确认打开的是对应的 Markdown 来源壳笔记而非 PDF 二进制文件。
  4. 将该 Markdown 来源壳笔记**重命名并移动到新子目录**，再从总览台或子摘录点击打开来源：确认经 `EntityIdentityIndex` 优先按 `mf_id` 准确打开目标，无路径失效报错。
  5. 在移动端 / 平板验证：Vault 内 PDF 正常按 `pdf_vault_path` 打开并跳转页码；Vault 外路径按预期提示移动端限制而不崩溃。

### AC-05：Properties 单向投影、Bases 模板、Bases 视图降级与外部非法编辑保护

- **状态**：`待实机验收`（桌面端 / 移动端）
- **步骤**：
  1. 卡片评分、遗忘、撤销完成后，检查该卡片笔记的 Obsidian Properties 面板：确认仅异步更新 6 个聚合投影字段（`mf_card_count`、`mf_card_due`、`mf_card_lapses`、`mf_is_leech`、`mf_card_reps`、`mf_scheduler`），UI 无卡顿，且不会写入 `stability`/`difficulty`。
  2. 在 Obsidian 设置 → 核心插件中**关闭 Bases**：重启或重载插件，确认 MemoFlow 零报错、控制台无未捕获异常、总览与复习全功能正常。
  3. **开启 Bases 核心插件**（Obsidian 1.9+）：将 `docs/bases/` 下的 5 份 `.base` 模板（`today-study.base`、`high-priority-sources.base`、`due-extracts.base`、`leech-cards.base`、`pdf-progress.base`）复制到测试库打开，核对筛选、分组、列字段均正常展示且无未知字段报错；如注册了自定义 `BasesView`，确认学习状态/到期原因/FSRS 摘要正常渲染且只读不直接覆写内部状态。
  4. **外部非法编辑保护**：在 Properties 或 Bases 表格中手工将合法字段（如 `priority: 30`）改合法值，确认接受；随后故意改写非法值（如 `priority: 999`、篡改不可变 `mf_id` 或只读 `mf_card_lapses`），确认插件仅产出结构化诊断告警，**绝不静默覆写用户文件**。

### AC-06：受控迁移向导（预览 / 备份 / 原子写入 / 回滚）

- **状态**：`待实机验收`（桌面端 / 移动端）
- **步骤**：
  1. 在 `MemoFlow-Test` 中放入若干旧格式 Topic 笔记与带标准缩进 YAML 列表（如多行 `tags:\n  - ...`）的旧卡片笔记。
  2. 执行命令「旧库迁移向导（预览 / 备份 / 回滚）」：
     - 先点击「预览」，核对受影响文件列表与诊断信息，确认预览阶段**零文件写入**；
     - 执行受控迁移，确认自动创建备份并经原子 `vault.process()` 补齐稳定 ID 与迁移字段，原有嵌套/缩进 YAML 列表完整保留、未被破坏；
     - 运行 `node scripts/e2e-audit.mjs` 对测试库做只读审计，确认合法卡片身份与投影字段全部通过（0 `CARD_MF_FIELDS` 误报）。
  3. 触发向导回滚：确认未发生外部冲突的文件恢复至迁移前内容；若某文件在迁移后被手工修改过，确认回滚检测到哈希冲突并安全跳过保护（不覆盖手工改动）。

### AC-07：SuperMemo 高级能力（混排比例、Schedule extract/cloze、Auto-policy 等）

- **状态**：`待实机验收`（桌面端 / 移动端）
- **步骤**：
  1. **Topic / 卡片混排比例**：在设置 → 队列 → 「阅读主题与卡片混排比例」中依次切换 `1:1`、`1:3`、`2:1`、`topics-first`、`cards-first`，重新构建今日学习队列，核对队列穿插顺序与配置一致。
  2. **Schedule extract / Schedule cloze**：创建带未来自定义首次到期日的摘录与挖空卡，确认新摘录带稳定 `mf_id`/`mf_parent_id`/`mf_root_id`，新挖空卡带 `<!--mf-cid:...-->` 并在到期日前不会提前出现在今日到期卡中，到期日当天准时到期。
  3. **Ignore / Task extract / Highlight styles / Incremental writing**：
     - 对某摘录执行「忽略当前摘录（保留笔记、移出队列）」，确认笔记正文保留、写入 `mf_extract_role: ignored`、移出队列，且重复执行不产生冗余写入；
     - 验证 Task extract（`mf_extract_role: task`）、语义高亮样式预设与 Incremental writing 大纲（落入 `Sources/`、`mf_extract_role: writing-outline`）及草稿节（`mf_extract_role: writing-draft`）均正常落盘并注册 `mf_id`。
  4. **受控 Auto-policy（MF-US-1 A7/R4）**：
     - 在 Unified 模式下构造超过每日预算的逾期 Topic 集合，执行「预览自动过载延期方案」；
     - 确认**仅展示预览、绝不静默修改任何文件**；
     - 用户明确确认后执行，检查被延期 Topic 的 Frontmatter：**仅更新 `mf_not_before`**，`mf_ideal_due`、`mf_interval_days`、`a_factor`、`mf_revision` 均保持原值不变。

---

## 3. 验收后清理与收尾

- 如需恢复隔离测试库至验收前状态：
  ```bash
  npm run restore:test-vault
  ```
- 将上述验收结果回填至本文件第 1 节总表（注明日期、Obsidian 版本、平台与是否发现问题），确认全部关键项通过后再由项目所有者决定是否进入合并与发布流程。

# SuperMemo 高级功能差距核查表（Arch-05）

> 基线提交：`dbb70bf` · 关联规范：[MF-US-1 规范](MF-US-1-SPEC.md) · [SuperMemo 对齐说明](SUPERMEMO-ALIGNMENT.md)
> 目的：核查仓库既有能力，严禁重复造轮子；明确划分「已完成」「独立高级模块（阶段 A）」与「依赖公共接口模块（阶段 B）」。

## 1. 核查结论总览

| 类别 | 能力项 | 仓库现状 | 对应源码 | 处置策略 |
|---|---|---|---|---|
| **已完成（禁止重写）** | Concept 继承（默认优先级 / 耗时 / 标签 / 子树队列） | 已实现 | `src/data/concept.js` | 保持不动，直接复用 |
| **已完成（禁止重写）** | 分支优先级重分布 & 组合筛选 | 已实现 | `src/data/batch-ops.js`、`src/views/spread-priority-modal.js` | 保持不动，直接复用 |
| **已完成（禁止重写）** | Neural Review（双链 + 父子 + 标签图谱队列） | 已实现 | `src/data/neural-review.js` | 保持不动，直接复用 |
| **已完成（禁止重写）** | 真实耗时中位数校准 | 已实现 | `src/data/duration-calibration.js` | 保持不动，直接复用 |
| **已完成（禁止重写）** | 静默摘录 & 原地一键挖空 | 已实现 | `src/data/quick-cloze.js`、`src/data/extract.js` | 保持不动，直接复用 |
| **已完成（禁止重写）** | PDF 区域截图 / 自动保存页码 / TOC 拆分 / 高亮 | 已实现 | `src/data/pdf-region.js`、`src/data/pdf-page.js`、`src/data/pdf-toc.js`、`src/data/pdf-highlight.js`、`src/views/pdf-toc-modal.js` | 保持不动，直接复用 |
| **已完成（禁止重写）** | 离线 EPUB 阅读器与章节拆分 | 已实现 | `src/data/epub-reader.js`、`src/views/epub-view.js` | 保持不动，直接复用 |
| **已完成（禁止重写）** | 离线 HTML 导入 & 统一 Source Locator | 已实现 | `src/data/html-import.js`、`src/sources/*` | 保持不动，直接复用 |
| **已完成（禁止重写）** | 内置 FSRS-5 闪卡引擎 & Leech 回溯父摘录 | 已实现 | `src/fsrs/fsrs-engine.js`、`src/fsrs/leech.js` | 保持不动（Agent 2 校准） |
| **已完成（禁止重写）** | 原位精简编辑与历史版本恢复 | 已实现 | `src/data/refine-editor.js`、`src/data/refine-history.js`、`src/data/refine-store.js` | 保持不动，直接复用 |
| **已完成（禁止重写）** | MF-US-1 统一阅读调度与可撤销 Mercy | 已实现 | `src/scheduling/*` | 严禁修改冻结公式 |
| **阶段 A（独立模块）** | 多色/语义摘录高亮样式预设（重点/疑问/定义/待制卡等） | **本次新增** | `src/supermemo/highlight-styles.js` | 零内核冲突，纯样式与标记生成/解析 |
| **阶段 A（独立模块）** | 显式 Ignore 操作（保留正文、可逆恢复、不污染调度） | **本次新增** | `src/supermemo/ignore-action.js` | 零内核冲突，写入 `mf_extract_role: 'ignored'` |
| **阶段 A（独立模块）** | Task extract（任务型摘录，含截止日与清单筛选） | **本次新增** | `src/supermemo/task-extract.js` | 零内核冲突，写入 `mf_extract_role: 'task'` |
| **阶段 A（独立模块）** | Incremental Writing 草稿块迭代与合并导出 | **本次新增** | `src/supermemo/incremental-writing.js` | 零内核冲突，复用标准 Topic 调度元数据 |
| **阶段 A（独立模块）** | Topic / Item 可配置混排比例（1:1 / 1:3 / 2:1 / topics-first / cards-first） | **本次新增** | `src/supermemo/topic-item-ratio.js`、`topic-core.js` | 1:1 默认 100% 向后兼容；`main.js` 同步延至 Wave 4 |
| **阶段 A（独立模块）** | 受控 Auto-sort / Auto-postpone 预览规划器 | **本次新增** | `src/supermemo/auto-policy.js` | 严格遵守 MF-US-1 A7 与 R4 红线，仅产出 `mf_not_before` 预演 |
| **阶段 B（依赖接口）** | Schedule extract（显式自定义首次日期/优先级创建摘录） | **纯规划器已就绪** | `src/supermemo/schedule-extract.js` | 待 Agent 1 稳定 ID 与原子写入器合入后接线 |
| **阶段 B（依赖接口）** | Schedule cloze（自定义初始到期日/优先级/标签挖空卡） | **纯规划器已就绪** | `src/supermemo/schedule-cloze.js` | 待 Agent 1 `cardUid` 与 Agent 2 `CardScheduler` 合入后接线 |
| **阶段 B（宿主接线）** | 统一宿主桥接层与依赖就绪检查 | **契约封装已就绪** | `src/supermemo/host-wiring.js`、`src/supermemo/index.js` | 待 Wave 1–3 合入后在 Wave 4 接入 `src/main.js` |

## 2. 红线与不变量核验

1. **MF-US-1 A7（行政过载隔离）**：`auto-policy.js` 仅通过 `mf_not_before` 提出行政延期预演，绝不修改 `mf_interval_days`、`interval`、`a_factor`、`review_count`、`last_reviewed`、`mf_ideal_due`，且绝不将已有更晚 `mf_not_before` 提前。
2. **R4（禁止静默自动执行）**：Unified 模式下强制要求用户预览并确认（`requiresConfirmation: true`，尝试 `executeSilently: true` 直接返回 `E_SILENT_EXECUTION_FORBIDDEN`）；Shadow 模式下禁止任何写入（`E_SHADOW_WRITE_FORBIDDEN`）。
3. **统一数据契约**：全部新模块严格沿用 MF-US-1 字段名与 `mf_extract_role` 区分角色，不造重复的 `mf_kind`/`mf_priority`/`mf_source_id`；`schedule-cloze.js` 严格对齐 `${noteMfId}::${subCardId}` 与 `<!--mf-cid:...-->` 锚点。
4. **范围边界**：SuperMemo 专有闭源功能（SM-18 专有算法、二进制集合库、SleepChart 睡眠节律）明确不在 MemoFlow 兼容宣称范围内。

## 3. 阶段 B 宿主接线清单（待 Wave 1–3 合入）

| 能力 | 依赖上游分支 | 所需公共接口 | Wave 4 接线点 |
|---|---|---|---|
| `Schedule extract` | `feat/arch-01-data-model-and-migration` | `EntityIdentityIndex`、稳定 `mf_id` 分配、原子 Frontmatter 写入 | `src/supermemo/host-wiring.js` → `src/main.js` 命令注册 |
| `Schedule cloze` | `feat/arch-01-data-model-and-migration` + `feat/arch-02-card-scheduler-and-fsrs` | `<!--mf-cid:...-->` 锚点、`${noteMfId}::${subCardId}`、`SchedulerRegistry.getActive()` | `src/supermemo/host-wiring.js` → `src/main.js` / `src/views/card-modal.js` |
| `Topic / Item 混排比例` | Wave 2 统一队列合入 | `settings.queue.topic_item_ratio` 读取与 `main.js` `interleaveLearningItems` 传参 | `main.js` `buildDuePool` + `topic-core-functions` 块同步 |
| `Auto-sort / Auto-postpone` | Wave 1–3 | `unified-mercy-writer.js` 确认后执行 + 撤销批次持久化 | `src/supermemo/host-wiring.js` → `src/views/overload-modal.js` |
| `Ignore / Task / Writing / Highlight` | 无内核阻塞 | `FileManager.processFrontMatter()` + UI 样式注入（`styles.css`） | `src/supermemo/host-wiring.js` → `src/main.js` 命令与设置页 |

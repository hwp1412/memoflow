# MemoFlow Properties 规范与 Obsidian Bases 互操作指南

> 适用范围：MemoFlow 1.x · Obsidian Markdown / Properties / Bases  
> 核心原则：**Bases 零硬依赖** — 未启用 Obsidian Bases 时 MemoFlow 100% 正常工作；Bases 是公开只读/受控视图层，绝不作为独立数据库镜像正文或内部 FSRS 状态。

## 1. 系统职责分工

| 系统 | 职责 |
|---|---|
| Obsidian Markdown | 知识正文、双链、摘录上下文与可迁移内容 |
| Obsidian Properties / Bases | 公开结构化字段的筛选、排序、分组与多视角管理 |
| MemoFlow | 增量阅读排期（MF-US-1）、卡片记忆调度（FSRS / SR）、来源打开与安全写入 |

## 2. Properties 读写规则

1. **读取**：始终走 `app.metadataCache.getFileCache(file)?.frontmatter`，不在界面渲染路径全库扫描文件正文。
2. **路径规范化**：所有 Vault 内路径（`pdf_vault_path`、`epub_vault_path`、`html_vault_path`、`video_path`、`audio_path` 等）在读取与写入前均通过 `obsidian.normalizePath()` 规范化。
3. **写入分层（严禁混写）**：
   - **MF-US-1 Topic 调度字段**（`mf_ideal_due`、`mf_not_before`、`mf_interval_days`、`mf_revision`、`mf_last_event_id`、`mf_scheduler_version`、`priority`、`a_factor`、`review_count`、`last_reviewed`、`status`、`next_review`）由 `src/integration/obsidian-process-storage.js` 通过原子 `Vault.process()` + SHA-256 / revision CAS 独占写入。
   - **Card 聚合投影字段**（`mf_card_count`、`mf_card_due`、`mf_card_lapses`、`mf_is_leech`、`mf_card_reps`、`mf_scheduler`）由 `src/integration/properties-sync.js` 严格通过 `FileManager.processFrontMatter()` 单向投影写入，**绝不手拼覆盖整段 YAML，也绝不反写 FSRS 真相**。
4. **字段命名唯一性**：复用既有 MF-US-1 与兼容字段，**不新增重复语义字段**（不使用 `mf_kind`、`mf_priority`、`mf_source_id`）。

## 3. 公开属性字典（Public Property Dictionary）

### 3.1 通用与身份字段（Source / Extract / Card）

| 属性名 | 类型 | 取值 / 格式 | 维护方 | 外部编辑规则 |
|---|---|---|---|---|
| `type` | string | `source` \| `extract` \| `card` | MemoFlow 创建 | 不建议修改；非法值触发 `INVALID_TYPE` |
| `status` | string | `active` \| `done` \| `dismissed`（旧库兼容 `inbox` \| `pending` \| `container`） | 用户 / MemoFlow | 合法枚举接受；非法值报 `INVALID_STATUS` 不覆写 |
| `priority` | integer | `1`–`100`（`1` 最重要） | 用户 / MemoFlow | 合法 1–100 整数接受；越界/非整数报 `INVALID_PRIORITY` |
| `mf_id` | string | 小写 UUIDv4（永久稳定身份） | MemoFlow 独占 | **不可变**；外部改写触发 `IMMUTABLE_FIELD_CHANGED` |
| `mf_parent_id` | string \| null | 直接父节点 UUIDv4 | MemoFlow 维护 | 需为合法 UUID 或 `null` |
| `mf_root_id` | string \| null | 根来源 UUIDv4 | MemoFlow 维护 | 需为合法 UUID 或 `null` |
| `source` | string | 根来源双链（如 `[[书籍名]]`） | MemoFlow 维护 | 兼容导航回退 |
| `parent` | string | 直接父节点双链 | MemoFlow 维护 | 兼容导航回退 |
| `date_added` | date string | `YYYY-MM-DD`（或 Vault 日期格式） | MemoFlow 创建 | 用于创建时间排序 |
| `tags` | list\<string\> | Obsidian 标准标签列表 | 用户自由编辑 | 100% 保留 |

### 3.2 阅读调度字段（Source / Extract · MF-US-1）

| 属性名 | 类型 | 取值 / 格式 | 维护方 | 说明 |
|---|---|---|---|---|
| `mf_scheduler_version` | integer | `1` | MemoFlow 独占 | MF-US-1 算法版本 |
| `mf_ideal_due` | date string | `YYYY-MM-DD` | MemoFlow 独占 | 理想到期日（不受行政延期影响） |
| `mf_not_before` | date string \| null | `YYYY-MM-DD` \| `null` | MemoFlow 独占 | 行政延期（Postpone / Mercy）最早可见日 |
| `mf_interval_days` | integer | `1`–`3650` | MemoFlow 独占 | 真实学习调度间隔（自然日） |
| `mf_last_event_id` | string \| null | UUIDv4 \| `null` | MemoFlow 独占 | 最后已处理事件幂等 ID |
| `mf_revision` | integer | `>= 0` | MemoFlow 独占 | 乐观并发版本号 |
| `a_factor` | number | `1.10`–`3.00` | MemoFlow / 高级用户 | 后续间隔增长倍率 |
| `review_count` | integer | `>= 0` | MemoFlow 独占 | 有效阅读评阅次数 |
| `last_reviewed` | date string \| null | `YYYY-MM-DD` \| `null` | MemoFlow 独占 | 最近有效评阅日期 |
| `next_review` | date string | 格式化日期 | MemoFlow 兼容投影 | `max(mf_ideal_due, mf_not_before)` 的兼容投影 |

### 3.3 来源定位字段（PDF / EPUB / Media / HTML / Markdown）

| 属性名 | 适用来源 | 类型 | 说明 |
|---|---|---|---|
| `source_type` | 全部 Source | string | `pdf` \| `epub` \| `video` \| `audio` \| `youtube` \| `media` \| `html` \| `md` |
| `pdf_vault_path` | PDF | string | Vault 内规范化 PDF 路径（推荐） |
| `pdf_path` | PDF | string | 兼容路径字段（Vault 相对路径优先） |
| `read_point` | PDF | integer (`>= 1`) | 当前阅读页码 |
| `total_pages` | PDF | integer (`>= 1`) | PDF 总页数 |
| `page` / `page_start` / `page_end` | PDF / Extract | integer | 摘录页码或章节页码范围 |
| `pdf_selection` / `pdf_rects` | PDF Extract | string | PDF 选区/高亮定位信息 |
| `epub_vault_path` / `epub_path` | EPUB | string | Vault 内规范化 EPUB 路径 |
| `epub_cfi` | EPUB | string | 章节块定位（如 `ch:2:b:5`） |
| `epub_chapter` / `chapter` | EPUB | integer / string | 当前章节序号或标题 |
| `epub_quote` | EPUB Extract | string | EPUB 摘录引用片段 |
| `video_path` / `audio_path` | Media | string | Vault 内规范化音视频路径 |
| `video_url` / `audio_url` | Media | string | 外部媒体链接 |
| `read_point_seconds` | Media | number (`>= 0`) | 当前播放秒数 |
| `clip_end_seconds` / `cue_id` | Media | number / string | 片段结束秒数与字幕 cue |
| `html_vault_path` / `html_path` | HTML | string | Vault 内离线 HTML 归档路径 |
| `source_url` / `html_selector` | HTML | string | 原始网页链接与选择器 |
| `read_point_line` | Markdown | integer (`>= 1`) | Markdown 当前阅读行号 |

### 3.4 Card 聚合投影字段（仅 `type: card`，单向只读投影）

一个卡片笔记可包含多张子卡片（通过稳定子卡 ID `${noteMfId}::${subCardId}` 存放在插件状态中）。MemoFlow 将单笔记内多张子卡片的聚合指标单向投影到 Properties，便于 Bases 筛选：

| 属性名 | 类型 | 含义 |
|---|---|---|
| `mf_card_count` | integer (`>= 0`) | 该卡片笔记包含的子卡片总数 |
| `mf_card_due` | date string \| null (`YYYY-MM-DD`) | 笔记内最早到期的子卡片日期（有新卡时为当日） |
| `mf_card_lapses` | integer (`>= 0`) | 笔记内所有子卡片累计遗忘次数（Lapses） |
| `mf_is_leech` | boolean | 是否存在达到 Leech 阈值的顽固错题子卡 |
| `mf_card_reps` | integer (`>= 0`) | 笔记内所有子卡片累计复习次数 |
| `mf_scheduler` | string | 当前卡片调度引擎：`builtin-fsrs` \| `spaced-repetition` |

## 4. Bases 筛选、排序与分组指南

### 4.1 常用筛选表达式

- **今日待阅读 Topic（Unified）**：
  `status == "active"` 且 `(type == "source" || type == "extract")` 且 `(mf_ideal_due <= today() && (!mf_not_before || mf_not_before <= today()))`
- **今日到期卡片**：
  `type == "card" && status == "active" && mf_card_due && mf_card_due <= today()`
- **高优先级来源**：
  `type == "source" && status == "active" && priority <= 30`
- **顽固错题（Leech）**：
  `type == "card" && (mf_is_leech == true || mf_card_lapses >= 8)`
- **PDF 书籍进度**：
  `type == "source" && (source_type == "pdf" || pdf_vault_path)`

### 4.2 推荐排序与分组

- **学习优先级排序**：先 `priority ASC`，再 `mf_ideal_due ASC`（卡片用 `mf_card_due ASC`）。
- **错题排查排序**：`mf_card_lapses DESC`，再 `mf_card_reps DESC`。
- **分组建议**：按 `source_type`、`status`、`source` 或 `mf_scheduler` 分组，避免按正文内容分组。

### 4.3 内置 5 份标准 `.base` 模板

位于 `docs/bases/` 目录，可直接复制到你的 Vault 中打开（Obsidian 1.9+ 启用 Bases 核心插件时生效；未启用时完全不影响 MemoFlow）：

1. [`docs/bases/today-study.base`](bases/today-study.base) — 今日学习总表（到期 Source / Extract / Card）
2. [`docs/bases/high-priority-sources.base`](bases/high-priority-sources.base) — 高优先级来源表（按 `source_type` 分组）
3. [`docs/bases/due-extracts.base`](bases/due-extracts.base) — 到期摘录表（含父子来源与间隔）
4. [`docs/bases/leech-cards.base`](bases/leech-cards.base) — 顽固错题卡片表（按 `mf_card_lapses` 降序）
5. [`docs/bases/pdf-progress.base`](bases/pdf-progress.base) — PDF 阅读进度表（含完成百分比公式）

## 5. 外部编辑保护规则（`ExternalEditGuard`）

用户在 Obsidian Properties 面板或 Bases 表格中直接修改属性时，`src/integration/external-edit-guard.js` 会实时校验：

1. **合法编辑直接接受**：例如把 `priority` 从 `50` 改为 `15`、把 `status` 改为 `done`、增删 `tags`，MemoFlow 会接受并在下次刷新队列时生效。
2. **非法编辑只报诊断，不静默覆写**：例如输入 `priority: 999`、`priority: "高"`、`a_factor: 0.5`、`mf_ideal_due: "2026-99-99"`、`status: "unknown"` 或篡改 `mf_id`，MemoFlow 记录结构化诊断并提醒用户修复，**绝不偷偷改回或覆盖文件**。
3. **只读投影防反写**：手工修改 `mf_card_count` / `mf_card_due` / `mf_card_lapses` / `mf_is_leech` / `mf_card_reps` / `mf_scheduler` 会产生 `READONLY_PROJECTION_EDITED` 警告，**绝不会修改底层 FSRS 状态**。
4. **PDF 与 Markdown 入口分离**：通过 `SourceOpener`，常规学习/点击 PDF 来源默认打开原生 PDF 阅读器并跳转页码（`preferNoteShell: false`）；如需编辑 Properties 或笔记正文，可显式选择「打开笔记壳」（`preferNoteShell: true`）。

## 6. Bases 第二阶段：可选 MemoFlow 专用视图

当 Obsidian 运行环境提供 Bases 视图注册 API（`BasesView` + `plugin.registerBasesView`）时，`src/views/bases-view.js` 会自动注册 `memoflow-study` 视图，展示：

- 学习状态（活跃 / 到期 / 延期 / 已完成 / Leech）
- 到期原因与队列来源（`mf-us-1-unified` / `legacy-ir` / `builtin-fsrs` / `spaced-repetition`）
- FSRS 指标（Difficulty D / Stability S / Retrievability R / 最近评分 / Leech）
- 来源与父子层级（`mf_id` / `mf_parent_id` / `mf_root_id`）

该视图坚持**只读展示 + 通过 MemoFlow 命令写入**，所有写入操作仍经由 MemoFlow 校验与受控存储通道执行；当 Bases 未启用或 API 不可用时，视图注册安全降级、零报错。

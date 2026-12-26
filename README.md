# MemoFlow

MemoFlow 是一个以 **SuperMemo 增量阅读工作流** 为目标、在 Obsidian 里运行的插件。它 fork 自 [Incremental Reading Toolkit 1.1.8](https://github.com/kja140/incremental-reading)（MIT），在其摘录、知识树与队列之上，用 **MF-US-1 统一阅读调度** 与 **内置 FSRS-5.1 闪卡引擎**（通过统一 `CardScheduler` 同时兼容可选 Spaced Repetition 模式）重建了阅读、制卡、复习与数据分析体验，并提供纸墨风的「今日学习」总览台。

> 当前版本 **1.1.0**。作者：**三斤的多多 / DeepSeek**。自动化构建、静态门禁与 1,300+ 单元/集成测试已通过；本次集成后的桌面端与移动端实机验收正在隔离测试库清单中推进（见 [docs/ARCH-INTEGRATION-ACCEPTANCE.md](docs/ARCH-INTEGRATION-ACCEPTANCE.md) 与下方「平台」）。

## 安装

1. 从 [GitHub Releases](https://github.com/hwp1412/memoflow/releases) 下载与版本对应的 `main.js`、`manifest.json`、`styles.css`；
2. 放入 Vault 的 `.obsidian/plugins/memoflow/`；
3. 在 Obsidian「第三方插件」中启用 MemoFlow。

更新时也可在设置 → 关于与维护中点击「检查更新」，手动检查并安装最新 GitHub Release（会先备份到插件目录 `update-backup/`，失败自动回滚；插件不会在启动时自动更新）。也可以下载三件套手动替换。

## 升级与旧 Vault

- **全新 Vault：** 默认使用 MF-US-1 统一阅读调度与内置 FSRS-5.1 闪卡引擎，零第三方插件依赖，启动即自动运行。
- **已有 Legacy/Shadow 偏好的 Vault：** 旧偏好会在加载时转换并保存为 MF-US-1；不会恢复旧算法。
- **旧格式 MemoFlow/Toolkit 数据与受控迁移：** 检测到旧格式 Topic 或旧路径卡片时，**绝不会静默转换或自动重排旧库**；提供「旧库迁移向导（预览 / 备份 / 回滚）」与原子 `vault.process()` 写入，支持为笔记/卡片补齐稳定 `mf_id` 与子卡锚点 `<!--mf-cid:...-->`、保留标准缩进 YAML 列表，并在失败或冲突时保护回滚。升级或迁移前请务必先备份 Vault。
- **既有 SR 闪卡数据：** 可默认在内置 FSRS-5.1 模式下显式执行「导入已有 SR 卡片进度到内置 FSRS」（只读解析 `<!--SR:...-->`，不修改原笔记），也可在设置中随时切回 **Spaced Repetition 兼容模式**。

> 上游 Incremental Reading Toolkit 1.1.8（MIT）的代码与版权署名保留。

![MemoFlow dashboard](preview/screenshots/light-1440.png)

## 现在能做什么

- 一屏看到今日待读、逾期、新素材、卡片数量与今日进度。
- 优先级队列：按紧急度 / 优先级 / 到期日排序，按阅读、摘录、卡片、逾期筛选。
- 知识树、未来 7 天负荷、学习节奏、最近摘录、阅读中的 PDF 来源。
- 一键「开始今日学习」按 session 打开实际内容、打开阅读队列/知识树、从剪贴板制卡、摘录选中文字。
- 示例数据模式；测试 Vault 与浏览器预览。
- **阅读中的操作条**：完成并下一项、跳过（保留在队列）、延后 1/3/7 天、移出队列；标题栏也有「MemoFlow 阅读操作」入口。
- **时间戳摘录**：从选中内容或剪贴板生成 `YYYY-MM-DD HH-mm-ss` 命名的摘录，底部自动带 `[[PDF#page=N]]` 来源链接。
- **完整中文界面**：设置页、命令、顶层菜单、阅读/评分提示、确认框、选择项、使用指南与正常流程 Notice 已中文化；A-Factor、FSRS、Spaced Repetition 等技术词保留。
- **稳定实体与卡片身份**：Source / Extract / Card 统一采用小写 UUIDv4 `mf_id`（及 `mf_parent_id` / `mf_root_id`），卡片子卡采用轻量锚点 `<!--mf-cid:...-->` 与稳定键 `${noteMfId}::${subCardId}`；由双向 `EntityIdentityIndex` 跟踪重命名/移动，保留全部 FSRS 复习进度，删除时仅标记孤儿而非静默销毁。
- **统一 `CardScheduler` 与内置 FSRS-5.1（零 SR 依赖）**：默认启用内置 FSRS-5.1 闪卡引擎（含 `w[17]`/`w[18]` 同日短间隔公式、学习/重学步骤、遗忘重置、Leech 顽固错题回溯父摘录、全量无 500 卡截断扫描），同时支持在设置中切回 Spaced Repetition 1.15.4 兼容模式。
- **复习事件日志、单步撤销与统计分析**：卡片评分/遗忘/撤销事件按月分片写入 `.obsidian/plugins/memoflow/review-events/YYYY-MM.jsonl`（绝不膨胀 `data.json`）；复习页支持「撤销上次评分」安全回滚状态与事件；总览台提供 True Retention / Accuracy、90/365 天热力图、7 日双日期负荷预测（区分理想到期与行政延期）、调度可解释性与脱敏 JSON/CSV 导出。
- **Obsidian Properties、Bases 与 `SourceOpener`**：卡片评分/遗忘/撤销后异步单向投影 6 个 Card 聚合字段（`mf_card_count`、`mf_card_due`、`mf_card_lapses`、`mf_is_leech`、`mf_card_reps`、`mf_scheduler`）；提供 5 份 `.base` 模板与特性检测版 `BasesView`（无 Bases 零报错静默降级）及外部非法编辑保护；统一 `SourceOpener` 优先按 `mf_id` 定位并严格分离「原生 PDF/EPUB 阅读器」与「Markdown 来源壳笔记」。
- **SuperMemo 高级工作流**：支持可配置 `Topic / 卡片` 混排比例（`1:1`、`1:3`、`2:1`、`topics-first`、`cards-first`）、`Schedule extract`、`Schedule cloze`、`Task extract`、可逆 `Ignore`、语义多色高亮预设、`Incremental writing`（大纲 + 草稿节迭代导出）及受控 `Auto-policy`（严格遵守 MF-US-1 A7/R4，Unified 模式仅预览不静默执行）。
- **开始学习 / 卡片复习**：「开始今日学习」按 session 打开实际内容；「卡片复习」集中复习全部到期问答/Cloze 卡片（内置 FSRS 直接渲染并支持撤销；SR 兼容模式复用 SR 会话）。
- **卡片闭环**：从当前摘录制作基础问答、双向或 C1/C2/C3 Cloze 卡片 → 内置 FSRS-5.1（或可选 SR）复习 → 自动记录日志与更新 Properties → 回到阅读条「下一项」。
- **C1/C2/C3 挖空**：制卡弹窗支持 `{{c1::答案}}`、`{{c2::答案::提示}}` 或 `==关键词==`，C1/C2/C3 会生成不同挖空卡；基础问答是独立卡片。
- **双向/图片/遮挡卡**：制卡弹窗支持双向问答；图片卡、图片遮挡沿用上游编辑器入口；无法识别的卡片语法会输出结构化解析诊断而非静默当正文。
- **优先级与阅读点**：阅读条显示 `P11` 和 `p.5 / 265`；点优先级可设置 / 快速提升，点页码打开 PDF 阅读点。
- **过载处理**：总览页「过载处理」用 Mercy / 受控 Auto-policy 预览并把逾期主题仅经 `mf_not_before` 摊平到未来 3 / 7 / 14 / 30 天（不污染真实间隔与 A-Factor，支持撤销）。
- **队列内优先级**：总览队列每行的 `P8` 可直接点开修改，保存后行内数字立即更新。
- **子集复习**：队列按类型/逾期/搜索/Concept 筛选后，点「复习筛选（N）」只把当前筛选结果组成 session。

![阅读操作条](preview/screenshots/reading-bar.png)

![中文设置页](preview/screenshots/settings-zh.png)

![中文来源提示](preview/screenshots/i18n-source.png)

![开始学习 · 原生 PDF](preview/screenshots/start-pdf.png)

![卡片复习](preview/screenshots/unified-review-card.png)

## 阅读中的操作条

从 PDF/笔记回到文件列表后打开，或在文件列表里打开当天 session 中的来源/摘录后，笔记顶部会出现：

`今日队列 · 2 / 7` · `摘录` · `完成并下一项` · `跳过` · `延后` · `移出队列`

- 摘录的「完成并下一项」= 标记 done + 从 session 移除 + 打开下一项；
- 来源的「评阅并下一项」= 走上游的页码/间隔评阅，再打开下一项；
- 「跳过」只前进，不标记，也不把它移出队列；
- 「延后」提供 +1 / +3 / +7 天，并自动进入下一项；
- 「移出队列」标记 dismissed 并前进；
- 阅读视图/实时预览都可用；标题栏的列表图标也打开同一组操作（含「仅标记完成」「打开 MemoFlow 总览」）。
- 卡片笔记会显示「下一项 / 复习此卡」；卡片评分由当前所选 `CardScheduler` 负责（默认内置 FSRS-5.1，或可选 Spaced Repetition 兼容模式）。

## 开始学习 / 卡片复习

两个入口，共用同一套纸墨设计：

- **开始今日学习**（或命令「开始学习」）：按今日 session（遵循可配置的 `Topic / 卡片` 混排比例）逐项打开**实际内容**。
  - PDF 来源：经 `SourceOpener`（`preferNoteShell: false`）用 **Obsidian 原生 PDF 阅读器**打开 `pdf_vault_path#page=read_point`；PDF 顶部有横向 MemoFlow 功能栏（阅读阶段：剪贴摘录 / 完成阅读 / 下一项 / 更多；制卡灰显）；如需查看来源笔记本身，可执行命令「打开当前来源的 Markdown 笔记壳」（`preferNoteShell: true`）；
  - Markdown 来源/摘录：打开笔记，顶部保留完整阅读条（制卡 / 完成并下一项 / 跳过 / 延后 / 移出）；
  - 问答卡片：打开卡片笔记；顶部只保留卡片动作，制卡/完成等主题按钮置灰；
- **卡片复习**（或命令「卡片复习」）：全量扫描今天到期的问答 / Cloze 卡片（无 500 卡截断），用统一卡片页复习。

- **默认内置 FSRS-5.1 模式**：卡片复习页直接完成出题、评分（重来/较难/记得/简单，含间隔预览）、单步「撤销上次评分」与 Leech 回溯父摘录，无需安装任何外部插件。
- **可选 Spaced Repetition 兼容模式**：在后台建立 SR 会话、隐藏其弹窗、调用 SR `1.15.4` 评分入口。一个卡片笔记里如果有 C1/C2/C3 多张卡，会按顺序逐张复习，再进入下一项。

## 闪卡引擎与卡片闭环（默认内置 FSRS-5.1 / 可选 SR 兼容）

MemoFlow 默认内置独立的 **FSRS-5.1** 闪卡引擎，并同时保留 [Spaced Repetition](https://github.com/st3v3nmw/obsidian-spaced-repetition)（SR `1.15.4`）兼容模式：

- 在来源/摘录的阅读条点「制卡」，或命令面板搜索「从当前摘录制卡」/「原地一键挖空制卡」；
- 支持单行/多行问答、双向问答与 `==关键词==` / `{{c1::...}}` 多挖空 Cloze；
- 新建卡片自动写入 `mf_id`、`mf_parent_id`、`mf_root_id`、子卡锚点 `<!--mf-cid:...-->`、`source` 链接与 `flashcards/incremental-reading` tag；
- 卡片阅读条显示「复习此卡 / 下一项」；总览页精确显示全量「卡片待复习」与留存率/热力图统计，并提供「卡片复习」入口；
- **不安装 SR 也可完整使用全部制卡、混合队列、FSRS 复习、撤销与统计能力**；如需迁移旧 SR 进度或切回 SR 兼容模式，见 [docs/SR-SETUP.md](docs/SR-SETUP.md) 与 [docs/FSRS-NOTES.md](docs/FSRS-NOTES.md)。

## 中文界面

- 设置 → MemoFlow：全部中文，包括阅读排程、队列、内联卡片、SR、知识树、路径、通用；
- 阅读提示：页码、Topic quality（保持/提前/推后）、优先级、延后、来源类型、总页数、制卡/遮挡等提示和按钮都是中文；
- 确认框、选择列表、使用指南已中文化；
- 命令面板：`构建今日学习队列`、`下一项`、`评阅当前阅读项`、`从选中内容摘录`、`从剪贴板制卡`、`采集或新建…`、`当前阅读项操作…`、`打开 MemoFlow 视图…`、`高级工具…`、`从当前摘录制卡`、`生成时间戳摘录`；
- 顶层操作菜单同样中文；命令 ID 不变，原快捷键继续有效；
- 构建时通过 `src/i18n/base-zh.json` + `src/i18n/base-zh.js` 只替换上游的用户可见字符串，调度逻辑保持不变；
- 仍保留英文的范围：开发者控制台的诊断/异常堆栈、第三方 Spaced Repetition 自身界面、Obsidian 核心 UI。

## C1/C2/C3 挖空

![C1/C2/C3 挖空编辑器](preview/screenshots/cloze-c1c2.png)

在摘录阅读条点「制卡」→ 选「Cloze 填空」：

- 可直接写 `{{c1::答案}}`、`{{c2::答案::提示}}`；
- 也可用 `==关键词==` 写单挖空；
- 弹窗提供 C1 / C2 / C3 插入按钮和「检测到 N 张挖空卡片」计数；
- 保存时转换成 SR 的 `==1;;答案==` / `==2;;答案;;提示==` 语法；
- C1/C2/C3 是同一篇卡片笔记里的不同卡，卡片复习会逐张出题；
- 同一段内容想要问答卡，再建一张「基础问答」卡即可（Anki 的 cloze 与 basic 也是两个 note 类型）。

## 剪贴摘录

### 剪贴摘录（当前主流程，平板也能用）

1. 在 Obsidian 原生 PDF 中选中文字并复制；
2. 点 PDF 功能栏「剪贴摘录」，或命令「从剪贴板生成摘录」；
3. 后台生成摘录，不打开新标签；
4. 弹出小确认：
   - **留在当前**：继续停在 PDF；
   - **在新标签页打开**：打开刚生成的摘录；
5. 页码优先级：剪贴板里的 `#page=` 链接 > 当前 PDF 页 > `read_point`；平板复制纯文字也能拿到当前页。

桌面和平板都用这一条，不依赖任何 PDF 高亮插件。

## 完整 SuperMemo 工作流（测试 Vault）

当前测试库已经按下面这条链路跑通：

1. **导入书籍**：设置 `MF_BOOK_PDF=/path/to/book.pdf` 后运行 `npm run seed:book`，会把测试 PDF 复制到隔离测试库并创建书籍来源；
2. **进入每日流**：ribbon 打开总览 → 开始今日学习；来源/摘录按优先级和到期日排进 session，PDF 来源直接用 Obsidian 原生阅读器打开；
3. **阅读并保留阅读点**：打开来源，顶部显示 `P11`、`p.5 / 265`；点「评阅并下一项」会问你读到的页码，写入 `read_point`，再打开下一项；
4. **摘录**：命令「生成时间戳摘录」或选中文字；新摘录带 `**来源**：[[...pdf#page=5|被讨厌的勇气 · p.5]]`；可打开原笔记继续处理；
5. **制卡**：在摘录阅读条或来源菜单点「制卡」，可选基础问答 / Cloze（C1/C2/C3）；卡片进入 SR deck；
6. **复习**：在开始学习或卡片复习里显示答案 → 评分；SR 写回 `<!--SR:...-->`；
7. **优先级**：点阅读条 `P11`，可设 P1–P100 或快速提升 5 / 15 / 30；
8. **过载**：总览页「过载处理」→ 选 Mercy 窗口，逾期主题被摊平，逾期数归零。

更细的复现步骤与预期结果见 [docs/WORKFLOW-TEST.md](docs/WORKFLOW-TEST.md)。

## 时间戳摘录

命令面板搜索「生成时间戳摘录（选中 / 剪贴板）」，或点总览页「快速开始 → 摘录选中 / 剪贴板」。

- 文件名：`2026-11-22 04-13-05.md`（可随时重命名；调度字段不受影响）；
- 内容：选中的文字或剪贴板文本；
- frontmatter：`source`、`page`、优先级、下次复习、interval、tag；
- 页脚：`**来源**：[[test/学会提问.pdf#page=96|学会提问 · p.96]]`，点击回到 PDF 对应页；
- 页码优先从剪贴板的 `#page=` 链接中解析，其次当前 PDF 页，最后回退到来源的 `read_point`。

> 上游原有的「Extract selection / Extract clipboard」命令仍然保留，只是仍使用 “来源名 - Extract N” 命名；新的时间戳入口是独立命令，不影响旧流程。

## 平台

| 平台 | 状态 |
|---|---|
| macOS | 已验收（桌面端） |
| Windows / Windows 平板 | 代码层无平台特定阻塞；需按 `docs/MOBILE-CHECKLIST.md` 在 Windows 实机验收 |
| iPadOS / Android | 插件可加载（`isDesktopOnly: false`）；页面、队列、知识树、摘要可触控使用 |
| 移动端 PDF | 仅 **Vault 内 PDF + 页码跳转**；Vault 外 PDF 会提示设置 `pdf_vault_path` |
| 移动端选区 | 不做字形级绑定；平板用「剪贴摘录」fallback，页码取当前 PDF 页，找不到再回退 read_point |

## 安装（测试 Vault）

```bash
# 在仓库根目录（先通过 MF_TEST_VAULT 指定隔离测试库路径）
node scripts/seed-test-vault.mjs
MF_BOOK_PDF=/path/to/sample.pdf node scripts/seed-book-workflow.mjs   # 可选：导入示例 PDF 来源
node scripts/build.mjs --install-test
```

然后用 Obsidian「打开文件夹作为 Vault」选择该隔离测试 Vault，在设置 → 第三方插件中启用 **MemoFlow** 与 **Spaced Repetition**。所有测试脚本都会校验测试库标记，绝不写入日常 Vault。

> ⚠️ 不要同时启用原来的 `incremental-reading-toolkit` 和 `memoflow`：两者注册的 Obsidian 视图类型是全局的，会冲突。测试 Vault 只启用 MemoFlow。

## 安装（已有 Vault）

1. 备份 `<vault>/.obsidian/plugins/incremental-reading-toolkit/`（如果已安装上游插件）。
2. 把 `dist/memoflow/` 里的 `main.js`、`manifest.json`、`styles.css` 复制到 `<vault>/.obsidian/plugins/memoflow/`。
3. 在 Obsidian 第三方插件中启用 **MemoFlow**；如果同时启用了上游插件，先停用它。
4. 手机/平板 Obsidian 版本需 ≥ 1.12.7；Vault 内 PDF 请给来源同时写 `pdf_vault_path`。

## 构建与验证

需要 Node ≥ 18。首次构建先安装依赖：

```bash
npm ci
npm run build:memoflow            # 构建 dist/memoflow
npm run preview:memoflow          # 构建浏览器预览 preview/app.js
npm run verify:memoflow           # 构建 + 产物校验 + 发布元数据校验 + 全量单元测试
TZ=UTC npm test                   # UTC 时区回归测试
```

构建产物 `dist/memoflow/{main.js,manifest.json,styles.css}` 由 esbuild 打包生成；根目录 `manifest.json` 是插件唯一权威清单。构建时由 esbuild 插件将上游用户可见字符串中文化（`src/i18n/base-zh.js`），并自动剥离测试专用 E2E 命令。

## 浏览器预览

先运行 `npm run preview:memoflow` 生成 `preview/app.js`，再用本地静态服务打开 `preview/index.html`：

```bash
python3 -m http.server 8080
# http://localhost:8080/preview/index.html
```

支持 `?theme=dark`、`?empty=1`、`?w=390`（固定宽度模拟手机）、`?bare=1`。

## 与上游及 SuperMemo 的关系

- 本项目 fork 自 [Incremental Reading Toolkit 1.1.8](https://github.com/kja140/incremental-reading)（MIT，commit `9875675ef419c280ed2bc894d0d6259bcc617c78`），[LICENSE](LICENSE) 完整保留 MIT 协议与上游版权声明。
- 本项目受 [SuperMemo 增量阅读](https://help.supermemo.org/wiki/Incremental_reading) 与 [Incremental Writing](https://github.com/bjsi/incremental-writing) 启发，属于面向 Obsidian 的独立实现，与 SuperMemo 官方无隶属关系。工作流对照见 [docs/SUPERMEMO-ALIGNMENT.md](docs/SUPERMEMO-ALIGNMENT.md)，MF-US-1 调度算法规范见 [docs/MF-US-1-SPEC.md](docs/MF-US-1-SPEC.md)。
- 更多用户手册与架构文档：
  - [使用指南](docs/USER-GUIDE.md)
  - [闪卡引擎与 Spaced Repetition 兼容说明](docs/SR-SETUP.md)
  - [内置 FSRS-5.1 算法说明与差异记录](docs/FSRS-NOTES.md)
  - [Obsidian Properties 与 Bases 互操作说明](docs/PROPERTIES-AND-BASES.md)
  - [SuperMemo 工作流对齐](docs/SUPERMEMO-ALIGNMENT.md)与[差距核查表](docs/SUPERMEMO-GAP-AUDIT.md)
  - [隔离测试库实机验收清单](docs/ARCH-INTEGRATION-ACCEPTANCE.md)
  - [移动端/多端验收清单](docs/MOBILE-CHECKLIST.md)
  - [更新日志](CHANGELOG.md)
  - [发布清单](RELEASING.md)

## License

Released under the [MIT License](LICENSE).

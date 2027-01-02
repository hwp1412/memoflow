# MemoFlow changelog

## 1.2.2 — 2027-01-02

### Changed
- 阅读调度 `ADVANCED` 提前推进公式升级为 **MF-1.0**（仅主方案 C1，不启用选项 B / Q，不新增持久化字段，不迁移历史笔记）：
  - `review_count === 0`、缺失 `last_reviewed` 或 `t >= I` 时沿用 `C(H(I × A))`。
  - `t === 0`（同日再次推进）返回 `C(I)`，不再连乘放大间隔。
  - `0 < t < I`（提前推进）返回 `C(I + floor(((a - b) × t) / b))`，将 `A` 转为精确十进制分数 `a / b` 后以 BigInt 整除，规避浮点误差。
  - 新写入的复习事件日志、解释器与导出器统一标记 `algorithmVersion: 'mf-1.0'` / `'MF-1.0'`（保留底层 `scheduler: 'mf-us-1'`、`mf_scheduler_version: 1` 及历史日志 `'mf-us-1'`）。

### Fixed
- 未来 `last_reviewed`（`t < 0`）按规范抛出 `E_FUTURE_LAST_REVIEWED`（预览安全返回 `null`）。
- 已有 `review_count > 0` 但缺失 `last_reviewed` 时回退到 v1 完整增长公式一次，并在 `explain.data.diagnostics` 记录 `W_MISSING_LAST_REVIEWED`。

---

## 1.2.1 — 2027-01-02

### Added
- 阅读条、PDF 操作条与统一复习页在「推进（`ADVANCED`）」旁新增「保持（`HOLD`）」与「近期再读（`SOON`，`min(I, 2)` 并提示间隔会缩短）」，附核心 `applyEvent` 下次到期日预览；「永久完成（`mark-done`）」单独隔开。
- 左侧 Ribbon 图标支持直接打开总控台面板（Dashboard）并提供右键快捷菜单。

### Changed
- 取消进入会话前按旧 `next_review` 紧急度公式的二次重排，保留核心队列顺序（SPEC A6.2 五键比较）与比例交错混排。
- 统一会话恢复、下一项、阅读条跳转与复习页渲染前的稳定 ID 解析与资格校验（`intent=daily | explicit`），跳过延期或失效项并提示原因，不重建全库。

### Fixed
- FIX-01：阅读条、PDF 与统一复习页统一复用共享评阅结果确认逻辑（`resolveGradeOutcome`），写入失败时不移除当前会话项。
- FIX-02A / FIX-02B：内置 FSRS-5 持久化回执校验与回读确认，补齐 `eventId` 幂等、按卡串行化与跨月 outbox 重放。
- FIX-03：Mercy / 过载延期强制快照校验、共享批提交与受保护撤销。
- FIX-04：PDF 目标缺失时回退到 Markdown 笔记壳。
- FIX-05：激活阻断项去重，忽略无 Frontmatter 的普通笔记。
- FIX-06：启动时补扫 `auto_admit_inbox` 离线新增文件。
- FIX-07：跨页 PDF 选区摘录过滤页眉页脚噪音。
- 修复 Unified 创建摘录时写入旧版 `status: pending` 的问题，统一持久化为 `status: active`。

---

## 1.2.0 — 2026-12-27

### Added
- 「自动纳入收件箱目录」：将 .md / .pdf 放进指定目录后静默加入学习队列，带 1500ms 防抖与重复纳管去重。
- 任意 Bases 视图「学习当前 Bases 视图」与四 Tab 的 `MemoFlow 总控台.base`。
- 双链跨书共振微条（原生 hover-link 预览）与「学习本页双链关联材料」反链开刷。
- 设置页「使用指南」与「快捷键设置」直达入口；重写使用指南，新增「前往配置快捷键」按钮。

### Changed
- 笔记顶部默认隐藏 mf_* 调度属性；阅读 / PDF 顶栏改为纯图标极简流。
- PDF 翻页、切换与卸载前即时保存 read_point，补齐 1.2s 防抖盲区。
- 移除摘录页黄色底色与左侧黄条，回归 Obsidian 原生纸面；PDF callout 改为中性边框。

---

## 1.1.0 — 2026-12-26

V1 正式版：完成一轮精简、缺陷修复与核心能力补齐。

### Added
- 手动检查并更新插件：设置 → 关于与维护 →「检查更新」，读取固定仓库 GitHub latest Release；校验 `main.js` / `manifest.json` / 可选 `styles.css`，更新前备份到 `update-backup/`，失败自动回滚，成功后尝试重载插件。
- PDF 选区摘录文本清洗（段内硬换行、英文连字符断词）与精准 `[[原PDF#page=N]]` 回链。
- 文件树右键与命令面板「加入 MemoFlow 学习队列」：PDF 自动生成来源壳，现成 Markdown 原地写入身份与调度属性。
- Source / Extract / Card 自定义 Markdown 模板，以及一键生成三个原生 Bases 预设视图。
- 「恢复已忽略摘录」命令；忽略状态可恢复原 status 并清理忽略标记。
- 标签驱动的自动发版工作流：构建、校验并自动创建 GitHub Release，附三件套产物。

### Changed
- 移除 EPUB / HTML 导入、Refine 历史、知识树、外部 Spaced Repetition 引擎等外围模块；内置 FSRS-5.1 成为唯一闪卡调度引擎。
- 精简 Dashboard 与命令面板，保留核心学习流。
- 修复完成阅读后 session.paths 残留、缺 PDF 提示误导、E_TOPIC_NOT_ACTIVE 误报、非法 priority 无诊断、子卡增删后六项卡片投影过期、制卡成功提示残留 Spaced Repetition 等问题。
- 设置页精简并新增「关于与维护」分区。

---

## 1.0.3 — 2026-12-01

### Fixed
- 「开始学习 / 下一项」遇到 PDF 来源时现在直接打开 **PDF 本身**（Obsidian 原生阅读器），不再打开插件的 Markdown 外壳笔记；阅读点页码会尽量恢复。
- PDF 阅读条上的「完成 / 下一项 / 剪贴摘录 / 制卡」等操作照常针对该来源生效。
- 评阅 PDF 主题时，「Page you stopped at」默认填当前原生 PDF 阅读器页码，评阅后回写到 `read_point`。

---

## 1.0.2 — 2026-11-28

### Added
- 学习面板：学习节奏与未来 7 天负荷合并为一块「学习节奏 × 负荷」看板。
- 知识树：保留原树视图，新增「✦ 星图看板」——深色星空、发光节点、按优先级/逾期着色，点击节点直接打开笔记。

### Fixed
- 阅读条「剪贴摘录」失败（提示 `eventId must be a UUID`）：时间戳摘录不再经过调度 Host，直接走创建向导 + MF-US-1 创建网关。
- 从 Extract 继续摘录时（多级摘录），新 Extract 的 `mf_parent_id` 现在指向**直接父 Extract**（不再被挂到根 Source），多级层级保持正确。
- Source / Extract 打开时都会显示阅读操作条（独立阅读），并新增「剪贴摘录」按钮，可直接在**当前 Extract** 下生成子摘录。
- 新建 PDF 来源时优先从附件文件夹选择 PDF（不再必须手写路径；取消后仍可手动输入其他路径）。
- 摘录/来源创建失败时显示明确错误（含原因，技术细节在控制台），不再静默失败。

---

## 1.0.1 — 2026-11-28

### Fixed
- 「新建来源 / 导入 PDF」在 Unified 模式下没有反应：创建动作不再经过没有 CREATE_SOURCE 路由的调度 Host，而是直接走创建向导 + MF-US-1 创建网关。
- 同样修复剪贴板 / 选区创建 Extract 的同类静默失败（CREATE_EXTRACT 不再经过调度 Host）。

### 发布产物
- `main.js` / `manifest.json` / `styles.css`（版本 1.0.1）

---

## 1.0.0 — 2026-11-27

### Added
- MF-US-1 统一调度：所有 Source/Extract 的评阅、延期、排期、优先级、Boost、Mercy、子树延期均走同一调度算法。
- 设置页「调度算法」选择器（当前唯一选项 MF-US-1，为未来算法预留扩展点）。
- 启动自动初始化 MF-US-1，无需人工激活或授权；重启后继续生效。
- 设置页「检查更新」：从 GitHub Releases 获取最新稳定版本，支持更新说明与打开发布页（API 受限时也可直接查看 Releases）。

### Changed
- 移除 Legacy / Shadow 调度模式与旧调度 Write 路径；旧的 `legacy`/`shadow` 偏好加载时自动转换为 MF-US-1，不再恢复旧算法。
- 失败时保持当前算法并阻止受影响写入，不静默切换算法。

### Known limitations
- 旧格式 MemoFlow/Toolkit Vault 暂不支持无缝迁移；检测到旧数据会明确提示并阻止受影响的 Unified 写入。
- 移动端/窄屏界面仍在校验中。

---

# Incremental Reading Toolkit changelog (upstream history)

## 1.1.8 — 2026-08-07

### Added
- Newly extracted source passages stay highlighted, and extract notes receive a matching configurable background accent in editing and reading views. The colour picker is under General settings.
- The Knowledge Tree now supports checkbox and Shift-click multi-selection with bulk **Done** and **Reset** actions, plus matching actions on individual rows.
- Cards can now be marked done. Completion clears future Toolkit scheduling, removes cards from the Spaced Repetition deck, and removes completed items from the active tree; resetting starts their scheduling over.

### Fixed
- Card completion now retires the deck tag stored on that card, even after the configured deck changes, and legacy migration preserves completed cards instead of reactivating them.
- Hidden completed parents no longer remain as visible tree rows; active descendants are promoted to the nearest visible level.
- Filtering or collapsing the tree now drops selections that are no longer visible before a bulk action can use them.

## 1.1.7 — 2026-07-19

### Changed
- Reduced the command palette from 38 Toolkit entries to 9. The daily loop is **Build today's session
  queue**, **Next element**, and **Grade current reading topic**; less frequent operations are grouped
  under **Capture or create…**, **Current element actions…**, **Open Toolkit view…**, and
  **Advanced tools…**. Global and per-note card review remain owned by Spaced Repetition.
- **Next element** now opens the saved note first and automatically starts per-note Spaced Repetition
  review for cards. A completed SR review removes the card note from the session automatically.

### Fixed
- Note switching no longer performs synchronous queue-timeline rendering or forced DOM visibility
  checks for stale dashboard, queue, and knowledge-tree views.
- Follow-up read-point/card-review actions run after the note paints, while Toolkit view refreshes remain
  suppressed through Spaced Repetition's leaf changes.
- Session consumption is persisted with a short debounce, preventing plugin-data writes from competing
  with grading and the next note open.

## 1.1.6 — 2026-07-13

### Changed
- Split **Grade and advance** into independent **Grade current element** and **Next element** commands.
- **Next element** now only opens the following path in the saved session queue. Queue calculation is
  handled explicitly by **Build today's session queue**, and direct navigation suppresses collection-view
  refreshes.
- Single-note Spaced Repetition reviews now close their review tab or modal when grading finishes and
  the dependency returns to its deck menu. Active multi-card reviews remain open.

### Fixed
- Spaced Repetition answer writes now invalidate cached due state without rebuilding the Reading Queue
  or analytics dashboard during grading. Hidden queue tabs also defer row rendering until visible.
- Collection create, delete, rename, and card-modify listeners now ignore files outside configured
  Toolkit folders.
- Starting a mixed session opens the first saved item even when that note was already active.
- Card queue entries can only be finished after a verified Spaced Repetition scheduling update, and
  completed reviews outside configured Toolkit folders can still close correctly.
- Building a session is the explicit refresh boundary for views left stale by lightweight grading.
- Overlapping **Next element** calls keep navigation refresh suppression active until every open finishes.
- Updated the documentation website to match the separate build, grade, and navigation commands.

## 1.1.5 — 2026-07-13

### Fixed
- Switching between notes no longer rebuilds the entire Reading Queue. Navigation refreshes only the
  active timeline, while queue rows and card due-state checks remain cached until relevant data changes.
- Hidden dashboard and knowledge-tree tabs defer metadata-driven rendering until they become visible.
- Queue, dashboard, tree, due-item, and subtree operations now share one cached collection index instead
  of repeatedly walking every toolkit folder and rereading the same metadata.
- Large queue sections render in batches, and body-only or unrelated vault edits no longer invalidate
  collection views and derived indexes.
- Grading advances immediately after updating the in-memory session, persists session state in the
  background, appends the review log asynchronously, completes topic scheduling with a single
  frontmatter write, and coalesces collection-view refreshes until the next learning item is open.

### Added
- Added a **Performance diagnostics** command that reports folder-scan, metadata, tree-index, and due-pool
  timings in a notice and the developer console.

## 1.1.4 — 2026-07-13

### Added
- Replaced the temporary **Stats** notice with a responsive analytics dashboard showing 14-day review
  activity, queue workload, collection mix, seven-day activity, and lifetime totals.
- Refreshed the project README with clearer workflows, feature and command tables, installation paths,
  and privacy documentation.

### Changed
- Dashboard, reading-queue, and knowledge-tree views now ignore body-only metadata updates instead of
  rebuilding the full collection while a note is being edited.
- Spaced Repetition card due checks now use bounded concurrent reads, speeding up dashboard and mixed
  session loading in larger collections.

## 1.1.3 — 2026-07-13

### Fixed
- Knowledge-tree branches can now be collapsed while completed items are hidden.
- Mixed sessions now read Spaced Repetition scheduling comments and include only cards that are new or
  actually due, while preserving card/topic interleaving.
- Inbox topics appear in the queue's New section, and asynchronous refreshes cannot overwrite newer
  queue results.
- **Import clipping** creates a unique destination on filename collisions instead of leaving a converted
  source outside the managed folder.
- **Split book** rejects empty, reversed, overlapping, unordered, and out-of-bounds chapter ranges.
- Cancelling extract creation stops the operation, and page, priority, interval, duration, and timestamp
  prompts now reject malformed or partially numeric values.
- Invalid inline-card regular expressions produce an actionable setup/export error instead of crashing.
- Daily and weekly review statistics include topics completed or dismissed during the measured period.

## 1.1.2 — 2026-07-13

### Fixed
- Knowledge-tree action buttons now stop drag/row events from swallowing clicks and remain visible.
- Reordering resolves nodes by full path, so duplicate basenames no longer target the wrong node.
- Boundary reorder actions show feedback instead of silently doing nothing.
- Opening a tree node keeps the tree open and reuses a dedicated content tab; extracts no longer invoke
  the source-only read-point command.

### Added
- Added an explicit **Move** action, a **Refresh** toolbar button, clickable type-summary filters, and
  keyboard navigation for opening and expanding tree rows.

## 1.1.1 — 2026-07-13

### Fixed
- After a Spaced Repetition card is answered, **Grade and advance** now consumes that card's daily
  session row and continues to the next card or reading topic instead of reopening the same review.
- Opening a card no longer removes it from the mixed session before it has been answered.
- Mixed-session state is now stored in plugin data, so advancing works even when the optional legacy
  Dashboard Markdown note is missing.
- Completed empty sessions remain complete instead of rebuilding and resurfacing answered cards.
- Cancelling topic grading no longer advances, and **Random due element** now launches card review
  through the same Spaced Repetition handoff as the main session.

## 1.1.0 — 2026-07-13

### Added
- Added a native main dashboard with due, overdue, reviewed, card, active-topic, session-order, and
  collection-health summaries.
- Added an integrated PDF reader for vault and external PDFs with page navigation and persisted read
  points, replacing the runtime dependency on Sioyek.
- Added knowledge-tree collection totals, type filtering, status badges, due-date tooltips, and an
  option to hide or show completed material.

### Changed
- Daily learning sessions now alternate reading topics and card notes whenever both are available.
  Spaced Repetition remains responsible for card grading and intervals.
- New PDF/book sources store `pdf_path`; existing `sioyek_path` fields remain readable for backward
  compatibility and require no migration.
- Removed the Sioyek shell launcher and all `child_process` usage. Release validation now rejects
  shell-execution imports so the plugin cannot regress to that permission.

## 1.0.4 — 2026-07-12

### Added
- Added an embedded quickstart, hotkey guide, daily workflow, and troubleshooting page available from
  the command palette and plugin settings.
- Added a direct manifest Help link to the repository README, avoiding the unavailable Community
  directory search while the plugin awaits listing approval.
- Added a setup check for the Spaced Repetition dependency, folder conflicts, scheduling bounds, card
  separators, and optional Sioyek configuration.

### Changed
- Reorganized settings around user workflows with clearer names and explanations, validated numeric
  controls, dependency status, wider text fields, and every plugin-managed folder/file path with a
  reset-to-default action.
- Added the knowledge-tree branch warning threshold to settings.

## 1.0.3 — 2026-07-12

### Added
- Added an easy user guide with a five-minute quickstart, recommended keybindings, everyday workflows,
  date-format guidance, and troubleshooting.
- Added `DD-MM-YYYY`, `MM-DD-YYYY`, and `YYYY-MM-DD` date conventions with migration of existing
  scheduling fields, checkpoints, dashboard metadata, and review-log entries.
- Added signed GitHub artifact attestations for release assets.

### Fixed
- Corrected invalid YAML emitted by extract, article-split, and book-split commands.
- Markdown read-point movement now counts as progress for the stall guard.
- Progress-aware scheduling uses the newly entered page or timestamp and respects chapter boundaries.
- Knowledge-tree duplicate basenames remain visible and cannot be selected as ambiguous parents.
- Due-date sorting now compares calendar dates instead of formatted strings.
- Vault enumeration is scoped to configured plugin folders.
- Connected the extract-bump setting, removed inactive auto-postpone controls, and made extract numbering
  resilient to deleted files.

## 1.0.2 — 2026-07-12

### Fixed
- Renamed the Community Plugins display name to **Incremental Reading Toolkit** because
  **Incremental Reading** is already published by another developer.

## 1.0.1 — 2026-07-12

### Fixed
- Changed the technical plugin ID to `incremental-reading-toolkit` because `incremental-reading` was
  already reserved in the Obsidian Community Plugins submission portal.
- Internal command dispatch now derives the command prefix from the manifest instead of hard-coding
  the plugin ID.

## 1.0.0 — 2026-07-12

### Changed
- **Renamed to Incremental Reading.** The release ID and folder name are now `incremental-reading`.
- Documented the project's inspiration from SuperMemo incremental reading and the Incremental Writing
  plugin, including a feature-by-feature alignment guide and the intentional scheduling differences.
- **Spaced Repetition powers card review.** Card review commands delegate to its Obsidian commands.
- New card notes use native Spaced Repetition markdown and the `#flashcards/incremental-reading` deck.
  Basic, bidirectional, cloze, image, inline-export, and image-occlusion paths are covered.
- Incremental Reading's queue and statistics now own sources/extracts only. Spaced Repetition owns all card
  scheduling, review history, and card statistics.
- Added **Migrate legacy cards to Spaced Repetition** for pre-0.4 card notes. Existing inline cards
  can be materialized with **Export inline cards to Spaced Repetition**.

### Fixed
- All editable source, extract, card, review-log, and Sioyek paths are now used at runtime. The
  unused daily-note setting was removed.
- Moving an extract or card to the knowledge-tree root now persists an explicit `tree_root: true`
  override instead of falling back to its `source` link.
- User-entered source titles and derived extract/card/chapter filenames are sanitized before vault
  creation. User-entered YAML string values are safely quoted.

## v0.3.0 — 2026-05-26

### New
- **Knowledge tree (SuperMemo "Contents window").** A navigable, editable hierarchy of every
  collection element, available as a main-pane tab (`Open knowledge tree`) and a sidebar dock
  (`Open knowledge tree (sidebar)`).
  - New `category` element type (`type: category`, files in `Categories/`) — container nodes that
    group material and are excluded from scheduling.
  - Tree edge = `parent` link, falling back to `source` for legacy extracts/cards (no migration).
  - Loose/uncategorized elements collect under a synthetic **Unfiled** node; dangling-parent
    elements show a ⚠ badge.
  - **Full editing:** create category, drag-drop reparent (cycle-guarded, cards rejected as drop
    targets), reorder siblings (`tree_order`, gap-spaced), rename (backlink-safe), dismiss.
  - Expand/collapse state persists to `data.json` (`tree.expanded`). Child-count badge warns above
    `tree.child_warn_threshold` (default 100).
- **Unit tests.** New `tree-core.js` (parent resolution, indexing, cycle detection, reorder math)
  with `node --test` coverage. Obsidian's plugin loader cannot resolve a relative `require`, so the
  tree logic is inlined into `main.js`; `test/inline-sync.test.js` enforces the inlined copy stays
  byte-identical to `tree-core.js`.

### Known limitations
- **Create-child-in-tree is deferred.** Categories are created in-tree; sources/extracts/cards are
  still created via the existing extract/flashcard/new-source commands, then placed by drag-drop.
- **Duplicate basenames collide.** The tree keys nodes by basename, so two IR files sharing a
  basename in different folders resolve to one node. Path-based resolution is a future follow-up.

## v0.2.1 — 2026-05-22

### Fixed
- **Sidebar queue order now matches the dashboard.** The sidebar reads `today_session_paths` from the dashboard frontmatter (or builds a fresh interleaved queue if no snapshot is present) and renders that as "Today's Session" — same order as the dashboard's "Today's Session" table. Items not in the session (overdue, new, active-no-due) appear in supplementary sections below.
- `fsrs.fuzz` toggle now applies ±5% jitter to the next interval.
- `queue.sidebar_enabled = false` now suppresses the sidebar (command shows a Notice and refuses to open).
- Inline-card review modal renders the card's own question/answer (or cloze-masked line) instead of the entire parent source body.
- Inline-card stable id no longer includes line number — edits to surrounding lines don't strand FSRS state.
- Sidebar `_render` is debounced (250 ms) on vault modify events to avoid thrash during heavy typing.

### Migration notes
- The inline-card id change (Patch 6 above) breaks existing inline-card FSRS state. The first `Seed inline cards` after the v0.2.1 upgrade may add duplicate entries with new ids; old entries with stale ids remain in frontmatter and can be cleaned up by hand. Future v0.2.2 will add a `prune-inline-cards` command.

### Bug-audit verification
v0.2.0's bug-audit commit (`779d8d7`) reported six items audited but only fixed `forget-card`. Re-confirming the other five as already-correct:
- `postpone-subtree`: traversal uses `walkSubtree` with a frontier queue, depth 6 — transitive extracts handled.
- `mercy`: spread weighted by `urgency` which dominates by priority — higher-priority items get smaller delays.
- `OcclusionModal`: `onClose` removes both stored `mousemove`/`mouseup` handlers.
- `gradeAndAdvance` on PDFs: `endSession` early-returns when the active file isn't markdown or fm isn't source/extract/card.
- `parseDMY` callers: every `new Date(...)` site uses no-arg or numeric input — no string from frontmatter bypasses regex validation.

## v0.2.0 — 2026-05-22

### New
- **Progress-aware A-Factor** for sources and extracts. The per-rep `a_factor` is recomputed from remaining pages or seconds, so long unfinished material stays in active rotation (small a_factor → short intervals) and short almost-done material exits quickly (large a_factor → growing intervals).
- **Stall guard**: interval cannot grow while `read_point` is unchanged between consecutive reps. Prevents books drifting into long intervals without progress.
- **FSRS-6 card scheduler**. Matches the canonical `open-spaced-repetition/ts-fsrs` v6 implementation: exponential initial difficulty `D0(G) = w4 - exp(w5*(G-1)) + 1`, linear-damped difficulty update with mean reversion toward `D0(Easy)`, personalized forgetting curve via `decay` (w20), independent hard (w15) and easy (w16) multipliers, same-day short-term stability path. 19-weight vector (w0..w18) replaces the old 17-weight FSRS-4.5 array.
- **Settings tab** covering Scheduling, FSRS, Queue, Inline cards, Paths, and Misc. All previously hard-coded constants are now editable from Obsidian's settings UI. Persists to `data.json` in the plugin directory.
- **Sidebar review queue** (`Open reading queue sidebar` command). Groups items into Overdue / Due Today / New / Active. Live filter input matches against tags or title substring. Configurable sort key (urgency / priority / due_date). Clicking a row opens the file and jumps to its read-point. Auto-refreshes on file modify + 30-second timer for midnight rollover.
- **Inline cards.** `Q:: ... ::A:: ...`, `{{c1::cloze}}`, and optional `==highlight==` forms parse out of source/extract bodies and surface in the sidebar's New / Due Today / Overdue sections. FSRS-6 state lives in the source file's `inline_cards[]` frontmatter array — no card files created. New `Seed inline cards from current file body` command scans the active file and appends new entries with `status: pending`. Click an inline card in the sidebar to grade it.
- **Timeline checkpoints.** New `Add timeline checkpoint` command (also accessible from an input box in the sidebar Timeline panel) appends to a `checkpoints[]` array in the source's frontmatter. Optional `Nd::` prefix overrides `next_review` to `today + N days`. Clicking a checkpoint in the sidebar scrolls the editor to the checkpoint's saved line.

### Changed
- Manifest version 0.1.2 → 0.2.0.
- `_bumpAFactor` no longer fires on postpone, advance, schedule-later, or schedule-earlier. The progress-aware recompute supersedes those signals. The extract-creation bump still fires (creating an extract is a discrete processing signal).
- `pickFromList` quality factors now read from settings (`quality_hold`, `quality_speed_up`, `quality_slow_down`) instead of hard-coded `[1.0, 0.95, 1.05]`.
- All A-Factor and FSRS helpers now take a context object (`ctx` for FSRS, `settings` for A-Factor) as first argument, so weight edits in the settings tab take effect on the next review without a plugin reload.

### Fixed
- `forget-card` now deletes the FSRS frontmatter fields (`stability`, `difficulty`, `last_grade`, `last_retrievability`, `review_count`) instead of setting them to `null`, and sets `next_review` based on the file's `priority` rather than always one day out.

### Known limitations
- Inline-card review modal currently displays the parent source body as the question/answer rather than the inline card's text. State persistence works correctly; UI follow-up planned for v0.2.1.
- Inline-card stable id includes line number, so editing surrounding lines strands existing FSRS state and re-seeding creates new entries. Follow-up: switch to literal-only hash or add a prune command.
- Sidebar does not auto-seed inline cards from source bodies on file modify (cost would be O(n) reads per render across 800+ sources). Use the `Seed inline cards from current file body` command per file.

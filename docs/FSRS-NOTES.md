# MemoFlow 内置 FSRS 实现说明（`fsrs-5.1`）

本文档准确记录 MemoFlow 内置卡片调度引擎（`src/fsrs/fsrs-engine.js`）与官方 FSRS-5 规范的对应关系、已知差异及设计边界，不做夸大宣称。

## 1. 算法版本与边界

- **算法版本标识**：`fsrs-5.1`（持久化在每张卡片状态的 `algorithmVersion` 字段中）。
- **适用范围**：仅用于 MemoFlow 记忆卡片（`type: card`，包括基础问答、双向卡片、Cloze 填空卡）。
- **严格隔离**：绝不修改或触碰 MF-US-1 阅读 Topic 调度模块（`src/scheduling/*`）及其公式参数。
- **双引擎隔离**：当用户选择内置 FSRS（`builtin-fsrs`）时，日常到期扫描与复习**绝不读取**卡片正文中的 `<!--SR:...-->` 注释；仅在用户主动触发「导入已有 SR 卡片进度」（`migrateFromLegacy`）时才只读解析 SR 注释。

## 2. 已严格对齐官方 FSRS-5 的部分

| 模块 | 公式 / 行为 | 说明 |
|---|---|---|
| 默认 19 维权重 `DEFAULT_W` | `w[0]..w[18]` | 采用 FSRS-5 官方默认 19 维参数向量 |
| 遗忘曲线 `forgettingCurve(t, S)` | `R(t, S) = (1 + (19/81) * t / S)^(-0.5)` | 标准幂律遗忘曲线（`DECAY = -0.5`） |
| 间隔反算 `nextInterval(S, R_d)` | `I = clamp(round(S / FACTOR * (R_d^(-2) - 1)), 1, maxInterval)` | 目标保留率限制在 `[0.70, 0.97]`，默认 `0.90` |
| 初始稳定度 `initStability(G)` | `S0(G) = max(0.1, w[G - 1])` | 对应 Again / Hard / Good / Easy |
| 初始难度 `initDifficulty(G)` | `D0(G) = clamp(w[4] - exp(w[5] * (G - 1)) + 1, 1, 10)` | FSRS-5 指数形式初始难度 |
| 后续难度 `nextDifficulty(D, G)` | `D' = D + (-w[6] * (G - 3)) * (10 - D) / 9`，再向 `D0(Easy)` 按 `w[7]` 均值回归 | 对齐 FSRS-5 阻尼与均值回归 |
| 复习成功稳定度 `nextRecallStability` | `S' = S * (exp(w[8]) * (11 - D) * S^(-w[9]) * (exp((1 - R) * w[10]) - 1) * hardPenalty * easyBonus + 1)` | 使用 `w[8]..w[10]`、`w[15]`、`w[16]` |
| 复习遗忘稳定度 `nextForgetStability` | `S' = min(S, w[11] * D^(-w[12]) * ((S + 1)^w[13] - 1) * exp((1 - R) * w[14]))` | 使用 `w[11]..w[14]`，不大于原稳定度 |
| **同日短间隔稳定度** `nextShortTermStability` | `S' = max(0.1, S * exp(w[17] * (G - 3 + w[18])))` | 正式启用 `w[17]`、`w[18]`，在非新卡且 `elapsedDays === 0` 时调用 |
| New 卡评 `AGAIN` | 状态进入 `learning`，**不增加 `lapses`** | 修正旧版将新卡误记为 `relearning` 且 `lapses + 1` 的缺陷 |

## 3. 与官方 Anki / py-fsrs / ts-fsrs 的已知差异

1. **默认按自然日粒度调度**：
   - 核心日期运算统一复用本地日历日 `YYYY-MM-DD`（`src/scheduling/dates.js`），避免夏令时与 `86400000ms` 漂移。
   - 默认 `learningSteps: []`、`relearningSteps: []`（纯按日模式）：新卡评 `AGAIN` 进入 `learning` 且 `scheduledDays = 1`（`lapses` 保持 `0`），不阻塞纯按日复习会话。
   - 若显式配置 `learningSteps`（如 `[1, 10]` 分钟）或 `relearningSteps`（如 `[10]` 分钟），引擎支持分钟级步进（`scheduledDays = 0`、`scheduledMinutes > 0`、`due = todayIso` 及可选 `dueAt` 时间戳），并在完成步进后毕业到 `review`。
2. **Relearning 阶段的 `lapses` 计数**：
   - `NEW` 与 `LEARNING` 评 `AGAIN` 绝不增加 `lapses`。
   - `REVIEW` 评 `AGAIN` 进入 `relearning` 并 `lapses += 1`；若在 `relearning` 期间再次评 `AGAIN`，继续 `lapses += 1` 以支撑 MemoFlow 的 Leech 顽固错题检测（官方 Anki 仅在 `REVIEW -> RELEARNING` 转换时加 1）。
3. **单调间隔约束与 `maxInterval` 边界**：
   - 在毕业后的日间隔上维持 `Hard <= Good < Easy`（当未触顶 `maxInterval` 时），并在单调修正和 Fuzz 之后严格钳制到 `[1, maxInterval]`，确保绝不超过 `maxInterval`。
4. **Fuzz（间隔抖动）默认关闭且可注入 RNG**：
   - 采用与 Anki 类似的分段线性抖动区间（仅对 `interval >= 3` 天生效）。
   - 默认 `enableFuzz: false` 以保证预览和测试完全确定；开启 `enableFuzz: true` 时可传入 `rng` 函数实现可复现测试。
5. **重置（`forgetCard` / `forget`）**：
   - 将卡片状态重置为 `new`（清空 `due`/`stability`/`difficulty`/`scheduledDays`/`lastReview`）；默认 `resetCount: true` 清零 `reps`/`lapses`，支持传 `{ resetCount: false }` 保留历史计数。
6. **无内置参数优化器**：
   - 当前不包含基于历史复习日志自动拟合个性化 19 维权重的 Optimizer；如需自定义参数，可通过 `config.weights` 传入长度 ≥ 19 的权重数组。

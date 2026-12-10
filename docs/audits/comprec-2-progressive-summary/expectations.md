# Contract Audit Expectations — `comprec-2-progressive-summary`

> **时序声明（ccv-core §6.2 严格合规）**：本 expectations 于 **Step 0（编码实现前，提交 `e223c331e5`）** 从冻结契约源独立抽取，并在 Round 1 审计修订 B3 后冻结于 `93b60e66b4`；所有“实现位置”与“Step 5 验证记录”均在 **Step 5 Round 2 独立盲审（`0 Critical / PASS`）完成后**回填签收。

**子计划**：`comprec-2-progressive-summary`（摘要输入超限的渐进分段恢复与失败回合治理）
**关联 Issue**：`Fixes #121`、`Fixes #84`（仅修 V1；V2 `packages/core/src/session/compaction.ts` 与本项目无关，零修改）
**契约 review 时间**：2026-12-08
**Step 0 完成时间**：2026-12-08（`e223c331e5`）
**Step 5 验证时间**：2026-12-09（Round 2 验收基线 `e63273e920`，`PASS`）

---

## 1. 契约源（多文档）

| # | 文件 / 来源 | 章节或声明 | 涵盖契约维度 |
| --- | --- | --- | --- |
| 1 | `docs/fixes/session-fix-compaction-progressive-recovery.md` | 第四部分（§4.0–§4.5）、第五部分、第六部分、第七部分、第八部分 | 架构、Schema、共享常量/枚举、P1–P9 流程、非平凡函数规约、不变量 I1–I6、PBT-1..PBT-6、性能与安全约束、禁区与文档同步清单 |
| 2 | `docs/design/compaction-recovery/subplans/comprec-2-progressive-summary.md` | 全文 | 子计划增量契约摘要与 V1 范围声明 |
| 3 | `https://github.com/lihaokun/opencode/issues/121` | 现象与预期、源码确认的控制流、仍待定位、回归与验收 5 条 | 失败回合 reasoning 治理、分档与分段恢复、晚到消息与重启断点、耗尽防重入、零内容诊断 |
| 4 | `https://github.com/lihaokun/opencode/issues/84` | Required behavior / acceptance criteria 1–6 | 有界渐进分段、单字段切分、断点持久与原子结算、不可用 provider 有界失败与恢复 |
| 5 | `docs/fixes/session-fix-summary-retained-count.md`（基线 `origin/dev` `ecd42ed064`） | 全文 | 既有 `Assistant.n` 原子保留条数、`protected_from`、`request_user_id`、`fixed_input_tokens` 与晚到输入投影契约（只读继承） |
| 6 | `docs/design/compaction-recovery/architecture.md` & `docs/audits/comprec-1-restoration/expectations.md`（基线 `origin/dev` `ecd42ed064`） | §1–§7 | 既有 `SessionRestoration` 仅在压缩结算后触发一次、预算封顶与去重契约（零破坏继承） |
| 7 | `AGENTS.md`（基线 `origin/dev`） | Schema/Client/SDK 生成规则、Style Guide、Testing、Type Checking | `packages/client` 与 `packages/sdk/js` 生成同步、代码风格、Effect service 绑定、禁用 `globalThis.*` mock、包目录运行 test/typecheck |

---

## 2. Schema 字段（机械化 — Effect Schema + Client / SDK 生成类型校验）

> 新增持久化字段挂在 `CompactionPart`（JSON 存储在 `part.data`，零 SQLite 迁移）。

| 字段名 | 类型 | 必选 | 来源（§:位置） | 实现位置 | 一致 |
| --- | --- | --- | --- | --- | --- |
| `CompactionPart.checkpoint` | `CompactionCheckpoint` | no (optional) | 修复方案 §4.1.1 | `packages/schema/src/v1/session.ts:225` | ✅ |
| `CompactionCheckpoint.head_end_message_id` | `MessageID` | yes | 修复方案 §4.1.1 | `packages/schema/src/v1/session.ts:196` | ✅ |
| `CompactionCheckpoint.last_message_id` | `MessageID` | yes | 修复方案 §4.1.1 | `packages/schema/src/v1/session.ts:197` | ✅ |
| `CompactionCheckpoint.last_char_offset` | `NonNegativeInt` | no (optional) | 修复方案 §4.1.1 | `packages/schema/src/v1/session.ts:198` | ✅ |
| `CompactionCheckpoint.summary` | `string` | yes | 修复方案 §4.1.1 | `packages/schema/src/v1/session.ts:199` | ✅ |
| `CompactionCheckpoint.chunks_completed` | `NonNegativeInt` | yes | 修复方案 §4.1.1 | `packages/schema/src/v1/session.ts:200` | ✅ |
| `CompactionCheckpoint.effective_budget` | `NonNegativeInt` | no (optional) | 修复方案 §4.1.1 | `packages/schema/src/v1/session.ts:201` | ✅ |
| `CompactionCheckpoint.updated` | `NonNegativeInt` | yes | 修复方案 §4.1.1 | `packages/schema/src/v1/session.ts:202` | ✅ |
| `CompactionPart.exhausted` | `CompactionExhausted` | no (optional) | 修复方案 §4.1.1 | `packages/schema/src/v1/session.ts:226` | ✅ |
| `CompactionExhausted.attempts` | `NonNegativeInt` | yes | 修复方案 §4.1.1 | `packages/schema/src/v1/session.ts:213` | ✅ |
| `CompactionExhausted.reason` | `Literal Union` (`COMPACTION_EXHAUSTED_REASONS`) | yes | 修复方案 §4.1.1 | `packages/schema/src/v1/session.ts:214` | ✅ |
| `CompactionExhausted.fingerprint` | `string` | yes | 修复方案 §4.1.1 | `packages/schema/src/v1/session.ts:215` | ✅ |
| `CompactionExhausted.message` | `string` | yes | 修复方案 §4.1.1 | `packages/schema/src/v1/session.ts:216` | ✅ |
| `CompactionExhausted.updated` | `NonNegativeInt` | yes | 修复方案 §4.1.1 | `packages/schema/src/v1/session.ts:217` | ✅ |

**机械化校验入口**：
- `packages/schema/src/v1/session.ts` Effect `Schema.decodeUnknownSync(CompactionPart)` 往返测试（`pbt-compaction-progressive.test.ts:361-382`）：✅ 通过。
- `cd packages/client && bun run generate && git diff --exit-code src/generated src/generated-effect`：✅ 零漂移（`ClientApi` 未引用 V1 `CompactionPart`）。
- `./packages/sdk/js/script/build.ts`（`build.ts:47-53` 生成 `./src/v2/gen`）：✅ `packages/sdk/js/src/v2/gen/types.gen.ts:621-647` 已同步生成 `CompactionCheckpoint`、`CompactionExhausted` 与 `CompactionPart.{checkpoint?, exhausted?}`。

---

## 3. 枚举值与共享常量（机械化 — 单源导出 + Import 检查）

| 枚举 / 常量集合 | 来源 | 共享常量名 | 预期值 | Import 路径 | 一致性验证 |
| --- | --- | --- | --- | --- | --- |
| 耗尽原因枚举 | 修复方案 §4.1.2 | `COMPACTION_EXHAUSTED_REASONS` | `["mandatory-overflow", "missing-anchor", "no-progress", "budget-unshrinkable", "chunk-limit"]` | `packages/opencode/src/session/summary-budget.ts:90`（直接复用 `CompactionExhaustedReason.literals`） | ✅ Schema 同源 + 单测通过 |
| 恢复模式枚举 | 修复方案 §4.1.2 | `COMPACTION_RECOVERY_MODES` | `["single-shot", "tail-shift", "progressive-chunked", "exhausted"]` | `packages/opencode/src/session/summary-budget.ts:91` | ✅ 单源 import |
| 尾部候选判定枚举 | 修复方案 §4.1.2 | `COMPACTION_CANDIDATE_VERDICTS` | `["selected", "below-target", "replay-over-cap", "no-shrink", "skipped-tail-disabled", "skipped-single-message"]` | `packages/opencode/src/session/summary-budget.ts:92-99` | ✅ 单源 import |
| 失败局部 text 上限 | 修复方案 §4.1.2 | `FAILED_ASSISTANT_TEXT_MAX_CHARS` | `2_000` | `packages/opencode/src/session/summary-budget.ts:100` | ✅ 单源 import + PBT-2 |
| 渐进分段安全系数 | 修复方案 §4.1.2 | `PROGRESSIVE_CHUNK_SAFETY_RATIO` | `0.85` | `packages/opencode/src/session/summary-budget.ts:101` | ✅ 单源 import |
| 未知窗口初始分段目标 | 修复方案 §4.1.2 | `UNKNOWN_BUDGET_INITIAL_CHUNK_TOKENS` | `16_384` | `packages/opencode/src/session/summary-budget.ts:102` | ✅ T7 通过 |
| 最小分段预算下限 | 修复方案 §4.1.2 | `MIN_CHUNK_BUDGET_TOKENS` | `256` | `packages/opencode/src/session/summary-budget.ts:103` | ✅ PBT-3 / PBT-4 |
| 最小新内容预算 | 修复方案 §4.1.2 | `MIN_CHUNK_CONTENT_TOKENS` | `128` | `packages/opencode/src/session/summary-budget.ts:104` | ✅ PBT-3 / 再浓缩单测 |
| 溢出收缩系数 | 修复方案 §4.1.2 | `CHUNK_SHRINK_FACTOR` | `0.5` | `packages/opencode/src/session/summary-budget.ts:105` | ✅ PBT-4 |
| 单游标最大连续收缩数 | 修复方案 §4.1.2 | `MAX_OVERFLOW_SHRINKS_PER_CHUNK` | `8` | `packages/opencode/src/session/summary-budget.ts:106` | ✅ T6 / PBT-4 |
| 单 marker 最大分段上限 | 修复方案 §4.1.2 | `MAX_TOTAL_CHUNKS_PER_MARKER` | `256` | `packages/opencode/src/session/summary-budget.ts:107` | ✅ T6 / PBT-4 |

---

## 4. 流程步骤（机械化 — `// # Step Pn:` 注释 grep）

| 设计步骤 | 必须包含的注释标号 | 来源 | 实现位置 | 验证 |
| --- | --- | --- | --- | --- |
| P1 上下文解析与 exhausted 指纹门禁 | `# Step P1:` | 修复方案 §4.2 / §4.4.6 | `packages/opencode/src/session/compaction.ts:519` | ✅ |
| P2 选初始 head 与校验/加载 checkpoint | `# Step P2:` | 修复方案 §4.2 / §4.4.6 | `packages/opencode/src/session/compaction.ts:660` | ✅ |
| P3 失败回合规则序列化与首发预检 | `# Step P3:` | 修复方案 §4.2 / §4.4.6 | `packages/opencode/src/session/compaction.ts:766` | ✅ |
| P4 单次快路径（`SessionProcessor`） | `# Step P4:` | 修复方案 §4.2 / §4.4.6 | `packages/opencode/src/session/compaction.ts:780` | ✅ |
| P5 有界尾部搬移恢复（5%–25% + 兜底 + 诊断） | `# Step P5:` | 修复方案 §4.2 / §4.4.6 | `packages/opencode/src/session/compaction.ts:788` | ✅ |
| P6 渐进分段折叠主循环（含单消息切分与再浓缩） | `# Step P6:` | 修复方案 §4.2 / §4.4.6 | `packages/opencode/src/session/compaction.ts:902` | ✅ |
| P7a 中间段纯 `llm.stream` 执行与落盘 checkpoint | `# Step P7a:` | 修复方案 §4.2 / §4.4.6 | `packages/opencode/src/session/compaction.ts:963` | ✅ |
| P7b 终段 `SessionProcessor` 原子结算 | `# Step P7b:` | 修复方案 §4.2 / §4.4.6 | `packages/opencode/src/session/compaction.ts:987` | ✅ |
| P8 清理 `checkpoint`/`exhausted` + 完成日志 + autocontinue + `Compacted` | `# Step P8:` | 修复方案 §4.2 / §4.4.6 | `packages/opencode/src/session/compaction.ts:1019` | ✅ |
| P9 有界耗尽落盘与结构化零内容诊断 | `# Step P9:` | 修复方案 §4.2 / §4.4.6 | `packages/opencode/src/session/compaction.ts:1102` | ✅ |

---

## 5. 行为契约（语义，人审）

| # | 行为契约 | 来源 | 验证依据（测试用例 / 审查项） | 一致 |
| --- | --- | --- | --- | --- |
| B1 | 失败 assistant（`MessageV2.assistantFailed(m)`，即非摘要、带 `error` 且非 `AbortedError`-visible）在摘要序列化中**省略全部 `reasoning`**、**保留全部 `tool` 调用与结果/错误**、局部 `text` 封顶 `FAILED_ASSISTANT_TEXT_MAX_CHARS`（UTF-16 安全且不输出空前缀行）；连续纯空/纯 reasoning 隐藏失败折叠为 1 行 | 修复方案 §4.4.1，#121-1/2 | T1/T2、代理对截断边界单测、PBT-2 | ✅（Round 3 复验通过） |
| B2 | 正常（无错）assistant 及可见 `AbortedError` assistant 的序列化行为保持不变 | 修复方案 §4.4.1 | T2、既有 `compaction.test.ts` | ✅ |
| B3 | 首次发送前先计算准备后 payload 估值 `originalSize`；以摘要模型物理输入上限 `hardLimit = model.limit.input \|\| model.limit.context` 做硬跳过预检：当 `hardLimit > 0 && originalSize > hardLimit` 时跳过必败首发请求直接进入恢复；当 `originalSize <= hardLimit` 或 `hardLimit <= 0` 时保留单次快路径（临界正常压缩一次完成，真溢出仍由 P4→P5→P6 兜底；Round-1 决策 C-1 修订） | 修复方案 §4.4.6 (P3/P4)，decisions.md C-1，#121-3 | T1、T3、T10（含 `prompt.test.ts` 6 项与 `session-prompt-overflow.test.ts` 2 项零修改全绿） | ✅ |
| B4 | 溢出识别：`packages/llm/src/provider-error.ts` 能识别含溢出上下文的 `at least [\d,]+ input tokens`，同时**绝不误判** `"must provide at least 1 input token"` 类非溢出错误；`providerGap` 不把 `at least N` 当精确缺口，仅通过 `providerInputFloor` 作为保守缺口下界 | 修复方案 §4.4.2，#121 仍待定位 | T8（`provider-error.test.ts`）、PBT-6 | ✅ |
| B5 | 尾部搬移（P5）优先保持既有 5%–25% 阶段行为（预检超窗来源仅对 `candidateSize <= summaryBudget` 候选发单次请求，且记录全部候选零内容诊断并显式检查 `cap > 0`）；若分档循环发出 0 次重试但存在 `cap` 内严格缩短候选且满足 `exactGap === undefined \|\| reduction >= exactGap`（预检来源另需 `<= summaryBudget`），先尝试最短候选 1 次；仍无法容纳或受 `tail_turns: 0` / 单消息超窗限制时记转段日志并自动转入 P6 渐进分段折叠 | 修复方案 §4.4.6 (P5/P6)，decisions.md R2-W-1，#121-3 | T3、T4、T10 | ✅ |
| B6 | 渐进分段每段均按准备后完整摘要请求（含系统提示、模板、`<prior-summary>`、插件变换与工具定义）计入预算（初始 `effectiveBudget` 受 `lastRejectedSize * CHUNK_SHRINK_FACTOR` 封顶）；单条消息超窗时按 UTF-16 安全边界切分并以 `last_char_offset` 推进（`planProgressiveChunk` 对脏偏移 `offset >= unit.text.length` 自动跳至下条）；滚动摘要自身超窗时在当前游标/预算下尝试再浓缩一次（仅在开销严格下降时更新 checkpoint，并在 P7a 游标推进后重置 `condensed = false`），失败则报 `budget-unshrinkable` | 修复方案 §4.4.3 / §4.4.4 / §4.4.6 (P6/P7a)，#84-1，#121-3 | T4、PBT-1、PBT-3、再浓缩与脏偏移单测 | ✅ |
| B7 | 未知模型窗口 (`limit.context === 0`) 首发溢出时，以 `UNKNOWN_BUDGET_INITIAL_CHUNK_TOKENS` 为初始预算进入渐进分段并按 `CHUNK_SHRINK_FACTOR` 自适应减半直至收敛或有界耗尽 | 修复方案 §4.1.2 / §4.4.6，#83/#84 | T7、PBT-4 | ✅ |
| B8 | 确定性耗尽（`mandatory-overflow` / `missing-anchor` / `no-progress` / `budget-unshrinkable` / `chunk-limit`）持久化 `CompactionPart.exhausted(fingerprint)`；同指纹下后续新消息或重启 **0 provider 调用**短路并报可操作诊断；切换更大窗口模型或变更配置后指纹变化，自动清除 `exhausted` 并恢复（非 `chunk-limit` 保留内容游标并清空过期 `effective_budget`） | 修复方案 §4.4.6 (P1/P9)，#121-5，#84-2/4 | T6、T7、PBT-5 | ✅ |
| B9 | 瞬时非溢出 provider 错误（如 503/超时/网络中断）、`runIntermediateChunk` 空摘要文本错误与用户中断（`Cause.Interrupt` 穿透不吞）均**不写 `exhausted`**、保留已有 `checkpoint`，待 provider 恢复或用户重试时直接从断点续传 | 修复方案 §4.1.1 / §4.4.5 / §4.4.6，#84-5 | T5、T6(b) | ✅ |
| B10 | `SessionCompaction.prune` 扫描遇失败摘要（`!finish \|\| error`）不提前中断，仅在成功结算摘要处停止 | 修复方案 §4.4.7，#83 | T7(c) | ✅ |
| B11 | **契约文档同步**：按修复方案第八部分同步更新 `docs/design/compaction-recovery/architecture.md`、`docs/fixes/session-fix-summary-overflow-tail.md` 并回填 `docs/fixes/session-fix-compaction-progressive-recovery.md` 第六/七/八部分 | 修复方案第八部分，ccv-core §7.1 | diff 核验 | ✅ |
| B12 | **失败回合留尾的工具结果 Replay 保留（PR #123 Review）**：`MessageV2.assistantVisible` 放行含已执行工具（`status === "completed" \|\| "error"`）的带错 assistant，`toModelMessagesEffect` 对此类 `assistantFailed` 回合仅投影 `tool` parts（含同条未完结工具的 interrupted 兜底）、严格省略 `reasoning`/`text`/`step-start`；无已执行工具的带错回合仍完全隐藏；`tail_turns: 1` 下失败回合留在尾部时，压缩后首条普通模型请求能看到已完成工具调用与唯一结果标记且不含失败 `reasoning` | 修复方案 §4.4.1、PR #123 comment | T11（`tail_turns: 1` 端到端）、`message-v2.test.ts`、PBT-2 | ✅（Round 3 复验通过，`70a686effb` / `040c1cca1b`） |

---

## 6. 时序 / 状态契约（人审）

| # | 时序 / 状态契约 | 来源 | 实现位置 | 验证 |
| --- | --- | --- | --- | --- |
| S1 | **中间段零结算隔离**：P7a 中间段通过纯 `llm.stream` 执行并只更新 `CompactionPart.checkpoint`，**绝不**写入任何 `summary: true` 的 assistant 行；若在任意中间段后崩溃/重启，`filterCompacted` 仍视 marker 为未结算且原历史完整 | 修复方案 §4.0 / §4.3 (I2) / §4.4.5 | `packages/opencode/src/session/compaction.ts:179-220, 963-984` | ✅ T5 |
| S2 | **终段原子结算**：仅在 `isFinal === true` 时经 `SessionProcessor` 写入 `msg.n + finish: "stop"` 一次，使 `SessionRestoration.apply` 在 `prompt.ts:1572` 恰好执行一次 | 修复方案 §4.3 (I2) / §4.4.6 (P7b/P8) | `packages/opencode/src/session/compaction.ts:986-990` | ✅ T5、T10 |
| S3 | **清理顺序安全**：仅在 `msg.finish = "stop"` 已落库成功之后（P8）才清空 `CompactionPart.checkpoint` 与 `exhausted`；即使清空前崩溃，marker 已由 `msg` 结算，不触发重入 | 修复方案 §4.1.1 / §4.4.6 (P8) | `packages/opencode/src/session/compaction.ts:1018-1029` | ✅ 人审 + T5 |
| S4 | **重启断点续传与晚到输入顺序**：marker 之后到达的新用户消息不进入 `history`、不计入 `msg.n`；重启后 `P2` 锁定 `checkpoint.head_end_message_id` 从 `(last_message_id, last_char_offset)` 续传，最终投影顺序恒为 `[marker, summary(n), ...retained_tail(原ID), ...late_users(原ID)]` | 修复方案 §4.4.6 (P2)，#121-4 | `packages/opencode/src/session/compaction.ts:678-710` | ✅ T5 |
| S5 | **脏 Checkpoint 降级安全**：若重启后 `checkpoint` 引用的 `head_end_message_id` / `last_message_id` 缺失、顺序非法、`summary.trim().length === 0`、`last_char_offset` 越界或切分 UTF-16 代理对、或尾部超 `cap`，记录告警日志、清理脏 checkpoint 并回退重算，绝不抛未捕获异常或静默丢历史 | 修复方案 §4.4.6 (P2) | `packages/opencode/src/session/compaction.ts:678-710` | ✅ T5 脏断点用例 |
| S6 | **Fork 状态一致性**：`Session.fork` 同步重映射 `checkpoint.head_end_message_id` 与 `checkpoint.last_message_id`（任一被截断不在 `idMap` 时清空 `checkpoint`），并始终清空 `exhausted` | 修复方案 §4.4.7 | `packages/opencode/src/session/session.ts:847-855` | ✅ T5/T6/T9 |
| S7 | **耗尽短路零 DB 膨胀**：同指纹 `exhausted` 再次进入时，新增 `0` 条 `summary: true` assistant 消息行（仅递增 `exhausted.attempts` 并发布可操作错误事件） | 修复方案 §4.4.6 (P1)，#121-5 | `packages/opencode/src/session/compaction.ts:575-589` | ✅ T6(a) |

---

## 7. 不变量契约（property-based — ccv-core §5.3 必选）

| PBT ID | 不变量陈述 | 来源 | 目标测试名 | 运行与结果（Step 5 独立复跑） |
| --- | --- | --- | --- | --- |
| **PBT-1** | 对任意 Unicode / 代理对 / 换行混合串与任意 `maxChars >= 1`，`splitOversizedText` 满足无损拼接 `parts.join("") === text`、无空片、片数有界、且零拆分 UTF-16 高低代理对（I3） | 修复方案 §4.3 (I3) / §6.2 | `PBT: splitOversizedText is lossless and UTF-16 surrogate-pair safe` | ✅ pass (`seed=121084, numRuns=200, 131ms`) |
| **PBT-2** | 对任意混合消息序列，`serializeUnits` 对原对象零变更、彻底排除隐藏失败 `reasoning` 哨兵、100% 保留全部隐藏失败 `tool` 调用、局部 `text` 不超上限、连续空失败恰折叠为 1 单元，且 `MessageV2.toModelMessagesEffect` 同步回放已执行 `completed`/`error` 工具并零泄漏失败 `reasoning`（I1 / G1 / B12） | 修复方案 §4.3 (I1) / §6.2 | `PBT: serializeUnits omits failed reasoning, preserves tools, and collapses empty failures` | ✅ pass (`seed=121084, numRuns=200, 224ms`) |
| **PBT-3** | 对任意消息序列（含单条超大单元）与有效预算，`planProgressiveChunk` 每次产出的准备后 payload 均 `<= effectiveBudget`、游标严格字典序递增、有限步覆盖全部单元无遗漏无重复（I4） | 修复方案 §4.3 (I4) / §6.2 | `PBT: planProgressiveChunk strictly advances within budget and covers all units` | ✅ pass (`seed=121084, numRuns=200, 227ms`) |
| **PBT-4** | 对任意隐藏模型真实上限 `trueLimit >= 0`（含 0 = 恒拒）、非零随机 `overhead` 与初始预算，自适应溢出收缩状态机必在 `<= MAX_TOTAL_CHUNKS_PER_MARKER * (MAX_OVERFLOW_SHRINKS_PER_CHUNK + 1)` 步内终止；窗口足够时必收敛成功，窗口不足时必以确定性耗尽停机（I4 / G2 / G4） | 修复方案 §4.3 (I4) / §6.2 | `PBT: adaptive overflow shrink always terminates and recovers whenever feasible` | ✅ pass (`seed=121084, numRuns=200, 71ms`) |
| **PBT-5** | `compactionFingerprint` 满足确定性（同入参等值）、全维度敏感性（任一关键配置/模型/预算/游标变化指纹必变）与晚到同模型消息无关性（I5） | 修复方案 §4.3 (I5) / §6.2 | `PBT: compactionFingerprint is deterministic and sensitive to model/budget/config changes` | ✅ pass (`seed=121084, numRuns=200, 19ms`) |
| **PBT-6** | `isContextOverflow` 与 `providerInputFloor` 对随机正整数溢出文案全命中且精确解析，对最小输入下限校验文案与限流排除词零误判，`providerGap` 不把纯 `at least N` 当精确缺口（G1 / G6） | 修复方案 §4.4.2 / §6.2 | `PBT: isContextOverflow and providerInputFloor distinguish overflow from minimum-input errors` | ✅ pass (`seed=121084, numRuns=200, 11ms`) |
| **既有保留** | 保留 `summary-recovery-budget.test.ts` 中既有 `recoveryBoundaries` 与 `pendingInputStart` 全部 PBT 不删除、不削弱 | 修复方案第五部分 | `summary-recovery-budget.test.ts` 全套通过 | ✅ 6/6 pass（零改动） |

---

## 8. 性能契约（机械化 — 单元测试时长与调用次数上限断言）

| 契约 | 来源 | 验证方式（单元测试断言） | 实测（Step 5 主 agent 复跑） |
| --- | --- | --- | --- |
| 100 轮各含 100 KB `reasoning`（合计 ~10 MB，模拟 #121 现场量级）的隐藏失败消息经 `serializeUnits` 序列化耗时 `< 500ms` | 修复方案 §4.4.7 / §1.2 | `expect(elapsedMs).toBeLessThan(500)` | `0.45ms` ✅ |
| 1 MB 含 Unicode 代理对的单字段经 `splitOversizedText(text, 4096)` 切分耗时 `< 200ms` | 修复方案 §4.4.7 / §4.4.3 | `expect(elapsedMs).toBeLessThan(200)` | `3.19ms` ✅ |
| 恒拒 provider 场景下，单次 `processCompaction` 调用数严格 `<= 1 + 5 + 1 + MAX_OVERFLOW_SHRINKS_PER_CHUNK + 2`（绝对有界），同指纹第 2 次调用 provider 次数严格 `=== 0` | 修复方案 §4.4.7 / §4.3 (I4/I5) | T6 调用次数精确断言（实测 `<= 15`，二次 `=== 0`） | ✅ |
| 新增完整 PBT 套件（6 项 PBT + 边界测试）总运行时长 `< 15s` | 修复方案 §4.4.7 / ccv-core §6.5 | `bun test test/session/pbt-compaction-progressive.test.ts` | `~0.75s`（全 10 测试 < 1.5s） ✅ |

---

## 9. 安全 / 副作用契约（机械化 + 人审）

| # | 契约 | 来源 | 验证方式（机械化 / 人审） | 一致 |
| --- | --- | --- | --- | --- |
| SEC-1 | **零修改保护文件与冻结测试禁区**：`packages/core/src/session/compaction.ts`、`packages/opencode/src/session/restoration.ts`、`packages/opencode/src/session/processor.ts`、`packages/opencode/src/session/prompt.ts`、`packages/opencode/test/session/prompt.test.ts`、`packages/opencode/test/server/session-prompt-overflow.test.ts`、`packages/core/migration/**` diff 严格为空；`packages/opencode/src/session/message-v2.ts` 仅允许定点修改 `assistantFailed`/`assistantVisible`/`toModelMessagesEffect`（`filterCompacted`/`isOriginal`/`latest` 零修改） | 修复方案 §7.2，decisions.md C-1 & PR #123 Addendum | **机械化 + diff 人审**：`git diff --quiet origin/dev -- <上述保护路径>` | ✅（Round 3 机械核验 exit 0） |
| SEC-2 | **原 DB 历史零破坏**：压缩成功、失败、中断或耗尽后，原始 `user`/`assistant` 消息与所有 `reasoning`/`file`/`tool` part 在 SQLite 中逐字节保持不变 | 修复方案 §4.3 (I1)，#121-2，#84-3 | **人审 + 自动化**：T1/T2/T5/T6 与 PBT-2 前后全等断言 | ✅ |
| SEC-3 | **诊断与错误零正文泄漏**：新增 `Effect.log*` 字段与 `CompactionExhausted.message` 仅记录 ID、枚举、数值与计数，严禁包含任何用户文本、工具输出或 assistant `reasoning` 原文 | 修复方案 §4.3 (I6)，#121 仍待定位 | **自动化 + 人审**：T6/T9 哨兵串 `DO_NOT_LOG_THIS` 零泄漏断言 | ✅ |
| SEC-4 | **无未授权模型回退**：不静默切换到未配置的外部模型/provider；仅使用当前用户/agent 显式指定的模型与配置（用户主动切换模型后通过指纹变化恢复） | 修复方案 §4.4.7 / #84-4 | **人审 + T6**：校验请求模型始终来自显式配置 | ✅ |
| SEC-5 | **代码风格与依赖方向合规**：无 `else`、无 `any`、无 star/aliased import、Effect generator 先绑定 Service 再调方法、测试禁用 `globalThis.*` mock；不反向引入 `core`/`server` 到 `client` | `AGENTS.md` | **机械化 + 人审**：正则扫描 0 违规 + 四包 `bun typecheck` 全过 | ✅ |

---

## 10. 跨实现一致性（机械化 + 边界声明）

| # | 一致性项 | 来源 | 验证方式 | 一致 |
| --- | --- | --- | --- | --- |
| C1 | `packages/schema/src/v1/session.ts` 的 `CompactionExhausted.reason` Literal 集合与 `packages/opencode/src/session/summary-budget.ts` 的 `COMPACTION_EXHAUSTED_REASONS` 逐元素完全一致 | 修复方案 §4.1.1 / §4.1.2 | 架构同源（直接引用 `CompactionExhaustedReason.literals`）+ 单测验证 | ✅ |
| C2 | `packages/schema` ↔ `packages/client` 与 `packages/sdk/js`（`src/v2/gen/types.gen.ts`）生成物一致性 | `AGENTS.md` | `cd packages/client && bun run generate && bun typecheck`（零漂移）+ `./packages/sdk/js/script/build.ts`（`src/v2/gen/types.gen.ts` 已同步） | ✅ |
| C3 | `isHiddenFailedAssistant` 与 `MessageV2.assistantFailed` 单源一致；普通 replay 与摘要路径对同一带错失败回合达成双口径对齐：均**省略失败 `reasoning`**、均**保留已执行 `tool` 调用与结果**（无论该回合落在摘要前缀还是保留尾部） | 修复方案 §4.4.1，#121，PR #123 comment | PBT-2 + T11 + `message-v2.test.ts` | ✅（Round 3 复验通过） |
| C4 | `runIntermediateChunk` 与 `SessionProcessor` 复用同一 `MessageV2.fromError` + `SessionV1.ContextOverflowError.isInstance` 溢出判定链路 | 修复方案 §4.4.5 | T6 / T8 + diff 人审 | ✅ |
| C5 | V2 `packages/core/src/session/compaction.ts` 非范围边界：本项目仅维护 V1，V2 保持零修改 | 修复方案 §4.0 / §7.2 | `git diff --quiet origin/dev..e63273e920 -- packages/core/src/session/compaction.ts` exit 0 | ✅ |

---

## 反向扩展声明

| 扩展项 | 类型 | 动机 | 向后兼容性 |
| --- | --- | --- | --- |
| `CompactionPart.checkpoint` & `CompactionPart.exhausted` 可选字段 | Schema 扩展 | 支持零 DB 迁移的跨重启断点续传（#84-3/#121-4）与跨轮次指纹耗尽短路（#121-5/#84-2） | 全 optional 字段；旧 DB 行无此字段自然解码为 `undefined`；旧版本读取器忽略 JSON 未知字段 |
| `SessionCompaction.prune` (`L476`) 跳过失败摘要 | 行为修正 | 修复 #83 指出的失败摘要意外阻断旧工具输出清理的边界缺陷 | 仅放行 `error` 或未 `finish` 的失败摘要，成功摘要边界不变 |
| 未知模型窗口 (`limit.context === 0`) 的溢出渐进分段支持 | 能力扩展 | 统一覆盖 #83/#84 中未配置 `limit` 时的超窗恢复，复用同一 P6 状态机零额外复杂度 | 仅在单次请求已遭 provider 溢出拒绝后生效，未溢出时与原行为 100% 相同 |

---

## Step 5 验证记录（2026-12-09 签收完成）

### 路径 A 自动检查结果（机械化，主 agent 在 `e63273e920` 独立复跑）
- [x] Schema / Client / SDK 同步校验：`cd packages/client && bun run generate && git diff --exit-code src/generated src/generated-effect`（零漂移）；`./packages/sdk/js/script/build.ts` 生成 `packages/sdk/js/src/v2/gen/types.gen.ts`（+20 行，含 `CompactionCheckpoint`/`CompactionExhausted`）。
- [x] 四包类型检查：`packages/schema`、`packages/llm`、`packages/client`、`packages/opencode` 各自 `bun typecheck`（`tsgo --noEmit`）全部 exit 0。
- [x] 流程注释 grep：`grep -nE "# Step P(1|2|3|4|5|6|7a|7b|8|9):" packages/opencode/src/session/compaction.ts` 确认 10 个步骤锚点齐全有序（L519/660/766/780/788/902/963/987/1019/1102）。
- [x] 共享常量单源与代码风格检查：全部常量/枚举单源从 `summary-budget.ts` 导入；源码 diff 中 `else`/`any`/star import/aliased import/嵌套 `yield*` 均为 0。
- [x] 零修改禁区与冻结测试检查：`git diff --quiet origin/dev..e63273e920 -- packages/core/src/session/compaction.ts packages/opencode/src/session/message-v2.ts packages/opencode/src/session/restoration.ts packages/opencode/src/session/processor.ts packages/opencode/src/session/prompt.ts packages/opencode/test/session/prompt.test.ts packages/opencode/test/server/session-prompt-overflow.test.ts packages/core/migration` exit 0。
- [x] 单元与 PBT 测试独立复跑：
  - `packages/llm`: `bun test` → **301 pass, 30 skip, 0 fail**（2.60s）
  - `packages/opencode`: `compaction.test.ts` → **115 pass, 1 skip, 0 fail**（690 expect(), 41.96s）
  - `packages/opencode`: `pbt-compaction-progressive.test.ts` + `summary-recovery-budget.test.ts` + `restoration.test.ts` + `pbt-render-materials.test.ts` + `test/server/session-prompt-overflow.test.ts` → **49 pass, 0 fail**（292,667 expect(), 18.45s；PBT `seed=121084, numRuns=200`；`serializeMs=0.45ms < 500ms`, `splitMs=3.19ms < 200ms`）
  - `packages/opencode`: 先前 6 项 `prompt.test.ts` 失败用例零修改复跑 → **6 pass, 0 fail**（13.82s）；Codex 完整 7 文件合跑 → **354 pass, 2 skip, 0 fail**。
- [x] 备注：本地仓库尚未接入统一 `scripts/contract_audit/` 驱动器，路径 A 通过上述显式机械命令逐项落实并留证。

### 路径 B Subagent 独立盲审结果
- [x] Round 1 独立盲审（`cfbbcd71`）发现 1 Critical（C-1 B3 预检阈值过严）+ 9 Warnings（含 W-2 `packages/sdk/js` 生成漏项）→ 主 agent 修订契约并派 Codex 完成 Round 2 返工。
- [x] Round 2 全新独立盲审（`7e2338e7`，未读前轮报告/决策/提交信息）产出完整报告，结论 **PASS：0 Critical / 5 Warnings / 48 Verified Expectations**，已追加至 `docs/audits/comprec-2-progressive-summary/audit-report.md`。
- [x] Round 1 与 Round 2 全部 ⚠️ 项处置决策已完整记录至 `docs/audits/comprec-2-progressive-summary/decisions.md`。

### §5.2 五维度兜底（主 agent 最终核验）
- [x] **一致性**：14 个 Schema 字段、11 项单源常量/枚举、10 个 `# Step Pn:` 锚点、B1–B11、S1–S7、6 项 PBT 与 SDK 生成物全部对齐契约。
- [x] **风格**：100% 遵守 `AGENTS.md`（无 `else`、无 `any`、无 star/aliased import、Effect Service 先绑定、零 `globalThis` mock）。
- [x] **正确性**：失败回合投影互补、物理窗口硬预检避免正常英文压缩误拆段、中间段零 `summary: true` 写入、UTF-16 代理对安全无损切分、严格字典序与有界收缩、fork/重启/中断边界全验证。
- [x] **性能**：10 MB 失败 reasoning 投影 `0.45ms`、1 MB Unicode 切分 `3.19ms`，无二次复杂度与失控重试。
- [x] **可维护性**：纯算法与常量单源集中于 `summary-budget.ts`，状态机步骤清晰可追踪，全部禁区模块零污染。


### Round 3 增补验收记录（PR #123 失败回合留尾回放，2026-12-09 签收完成）
- [x] **路径 A（机械化，主 agent 在 `040c1cca1b` 独立复跑）**：
  - `cd packages/opencode && bun typecheck` → exit 0。
  - 保护文件零差异检查（`packages/core/src/session/compaction.ts`、`restoration.ts`、`processor.ts`、`prompt.ts`、`prompt.test.ts`、`session-prompt-overflow.test.ts`、`packages/core/migration`）→ exit 0；`message-v2.ts` 仅修改 `abortedVisible`/`assistantFailed`/`assistantVisible`/`toModelMessagesEffect`，`filterCompacted`/`isOriginal`/`latest` 零改动；`git diff --check` 通过；`AGENTS.md` 风格扫描 0 违规。
  - `restoration.test.ts` → **24 pass, 0 fail**（370 expect()，3.14s，含 `retainedFileVersions` PBT seed `600806` 300 次）。
  - `pbt-compaction-progressive.test.ts` → **10 pass, 0 fail**（289,099 expect()，2.23s；`serializeMs=0.057ms`, `splitMs=7.57ms`）。
  - 完整 8 文件测试套件（`message-v2.test.ts` + `summary-recovery-budget.test.ts` + `compaction.test.ts` + `restoration.test.ts` + `pbt-render-materials.test.ts` + `pbt-compaction-progressive.test.ts` + `prompt.test.ts` + `test/server/session-prompt-overflow.test.ts`）→ **409 pass, 2 skip, 0 fail**（沙盒内 406 pass / 2 skip，另 3 项调用宿主 `ripgrep` 二进制的 `prompt.test.ts` 用例放行后 3/3 pass）。
- [x] **路径 B（Round 3 全新独立盲审 `27644a72`）**：结论 **PASS（0 Critical / 3 Warnings / 11 Verified）**，已追加至 `audit-report.md`，全部 3 项 Warning 处置记录在 `decisions.md`（R3-W-1 已同步回填修复方案 §6.1/§6.5/§7.1/§8）。

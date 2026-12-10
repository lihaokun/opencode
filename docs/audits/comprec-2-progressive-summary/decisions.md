# Decisions — `comprec-2-progressive-summary`

> **轮次**：Round 1 独立盲审处置记录（对应 [audit-report.md](audit-report.md)，2026-12-08）

## ❌ C-1 T10 既有回归失败：`prompt.test.ts` 6 项 + `session-prompt-overflow.test.ts` 2 项失败（P3 预检阈值过严）

- **subagent 报告**：`docs/audits/comprec-2-progressive-summary/audit-report.md` C-1
- **决策**：**修订契约（§8.3 先改文档）并交 Codex 按新契约改代码，零改动既有 8 个回归测试**（拒绝 `/tmp/comprec2-fixture-experiment/fixtures-only.patch`）
- **理由**：
  - 核查 [overflow.ts](../../../packages/opencode/src/session/overflow.ts#L10-L20)、[prompt.test.ts](../../../packages/opencode/test/session/prompt.test.ts#L495-L520) 与 [session-prompt-overflow.test.ts](../../../packages/opencode/test/server/session-prompt-overflow.test.ts#L105) 发现：`willOverflow` 按 `chars / 4` 对齐 `usable`（已扣除 `reserved` 20K–30K 或完整 `maxOutputTokens`）；Step P3 用保守 33% 的 `estimatePayload`（`chars / 3`）再次对齐 `usable`，双重扣减会把几乎所有正常英文主动压缩误判为“必败单请求”并强制拆成 2–3 段串行调用（延迟/成本翻倍、摘要连贯性下降），同时触发 6+2 个旧回归失败。
  - 将 P3 硬跳过门槛修订为摘要模型的**物理输入窗口上限** `hardLimit = model.limit.input || model.limit.context`（`hardLimit > 0 && original.size > hardLimit`），而 P5 分档与 P6 分段预算仍沿用 `budget = usable(...)` 与 `0.85 × usable`。如此：明显超窗（如 #121 3.4M vs 1M、T4/T5 的 2–5× 窗口）依然零浪费直接跳过首发；落在 `(usable, hardLimit]` 的临界正常压缩先尝试一次单请求（英文一次过，高密 CJK 若溢出则由 P4 → P5 → P6 无缝恢复）；全部 8 个既有测试零改动即可全绿。
- **行动**：
  1. 主 agent 同步修订 `docs/fixes/session-fix-compaction-progressive-recovery.md` 与 `docs/audits/comprec-2-progressive-summary/expectations.md`（B3）。
  2. 交 Codex 仅调整 P3 `preflight` 门槛为 `hardLimit = model.limit.input || model.limit.context`，重跑完整套件（含 `prompt.test.ts` 与 `session-prompt-overflow.test.ts`）确认 0 fail。

## ⚠️ W-1 `runIntermediateChunk` 仅白名单放行 `step-finish.reason === "stop" | "length"`

- **subagent 报告**：`docs/audits/comprec-2-progressive-summary/audit-report.md` W-1
- **决策**：**接受现行实现（经核实安全），文档化说明**
- **理由**：
  - 核对 [ids.ts](../../../packages/llm/src/schema/ids.ts#L39)：`FinishReason` 穷尽集合为 `"stop" | "length" | "tool-calls" | "content-filter" | "error" | "unknown"`。
  - 核对全部 5 个协议实现（`anthropic-messages.ts:559`、`bedrock-converse.ts:432`、`gemini.ts:364`、`openai-chat.ts:379`、`openai-responses.ts:525`）：`"end_turn"` / `"STOP"` / `"stop_sequence"` / `null` 均已归一化为 `"stop"`，`"max_tokens"` / `"MAX_TOKENS"` 均已归一化为 `"length"`。
  - 核对 `LLMEvent` 联合定义（`packages/llm/src/schema/events.ts:241`）：流错误已统一归约至 `provider-error` 或 `Stream.fail`，不存在独立 `event.type === "error"`；拒绝 `"unknown"` / `"error"` / `"content-filter"` / `"tool-calls"` 可防止截断的 SSE 断流被误当作完整中间摘要落盘。
- **行动**：保持现有判定不变，留档备查。

## ⚠️ W-2 `packages/client` 生成物零漂移与 `packages/sdk/js` 暴露 `CompactionPart`

- **subagent 报告**：`docs/audits/comprec-2-progressive-summary/audit-report.md` W-2
- **决策**：**交 Codex 补跑 `./packages/sdk/js/script/build.ts` 并确认生成物同步**
- **理由**：实查 `git grep CompactionPart packages/sdk/js/` 确认 [types.gen.ts](../../../packages/sdk/js/src/gen/types.gen.ts#L376) 与 [v2/gen/types.gen.ts](../../../packages/sdk/js/src/v2/gen/types.gen.ts#L621) 均导出 `CompactionPart`；按 `AGENTS.md` 第 1 条与修复方案 §4.1.1，需运行 `./packages/sdk/js/script/build.ts` 同步（如产生 diff 则一并提交），同时保留 `packages/client` `bun run generate` 零漂移实证。
- **行动**：纳入 Round-2 返工清单并同步写入 `expectations.md` §2 / §10。

## ⚠️ W-3 `compaction.test.ts:3641` 将既有测试 stub 改为 `llm(reply("summary"))`

- **subagent 报告**：`docs/audits/comprec-2-progressive-summary/audit-report.md` W-3
- **决策**：**接受偏离（经核实合理）**
- **理由**：查看 [compaction.test.ts](../../../packages/opencode/test/session/compaction.test.ts#L3640-L3690) 全文：该 PBT 测试模型 `context = 20_000, output = 4_000`，却构造了 `30_000 + 3 * (6000 + 6000 + 6000) = 84_000` 字符（~28,000 tokens > `20_000` 物理上下文窗口！）的旧历史，且原断言仅检验保留条数 `n` 与保留 ID 集合，并未假定单次请求；即使在修订后的 `hardLimit = 20_000` 下该用例也属于真实物理超窗，多段折叠合理需要多于 1 次摘要回复。
- **行动**：保持该改动不变。

## ⚠️ W-4 P5 全候选诊断日志缺失与显式 `cap > 0` 守卫

- **subagent 报告**：`docs/audits/comprec-2-progressive-summary/audit-report.md` W-4
- **决策**：**修代码对齐契约**
- **理由**：在 `recoveryBoundaries` 因全低于目标产出 0 项（典型 #121 现场）时，漏记前 `N-1` 个候选会削弱根因归因可观测性；`for` 循环补齐 `cap > 0` 可消除 `cap === 0 && replayCost === 0` 的极端越界。
- **行动**：交 Codex 在 Round-2 返工补齐循环结束后的剩余候选日志与 `cap > 0` 条件。

## ⚠️ W-5 缺少 `P5 → P6` 转段日志与 `P8` 完成诊断日志

- **subagent 报告**：`docs/audits/comprec-2-progressive-summary/audit-report.md` W-5
- **决策**：**修代码对齐契约**
- **理由**：修复方案 §4.4.6 明确约定两处零内容结构化日志，缺失会在 P6 首轮即触发 `budget-unshrinkable` 或 `chunk-limit` 时丢失转段上下文。
- **行动**：交 Codex 在 Round-2 返工补齐两处 `Effect.logInfo`（零正文内容）。

## ⚠️ W-6 `planProgressiveChunk` 缺失 §4.4.4 脏偏移防御跳转

- **subagent 报告**：`docs/audits/comprec-2-progressive-summary/audit-report.md` W-6
- **决策**：**修代码对齐契约**
- **理由**：导出的纯函数 `planProgressiveChunk` 应独立满足 §4.4.4 第 4 步规约（`offset >= unit.text.length` 视为该条已折完，跳转至 `(start + 1, 0)`），不依赖外层 P2 的调用方前置。
- **行动**：交 Codex 在 Round-2 返工补齐并加 1 条边界断言。

## ⚠️ W-7 `serializeMessage` 在 `remaining === 1` 遇代理对输出空前缀行

- **subagent 报告**：`docs/audits/comprec-2-progressive-summary/audit-report.md` W-7
- **决策**：**修代码对齐契约**
- **理由**：`truncateUtf16Safe("😀...", 1)` 返回 `""` 时返回 `[]` 而非 `"[Assistant]: "` 更严谨，且仅 1 行改动。
- **行动**：交 Codex 在 Round-2 返工修正，并补充单测覆盖。

## ⚠️ W-8 `P6` 的 `condensed` 标志在 `P7a` 推进游标后重置

- **subagent 报告**：`docs/audits/comprec-2-progressive-summary/audit-report.md` W-8
- **决策**：**双向同步（文档明确 + 代码在 `P7a` 成功后重置 `condensed = false`）**
- **理由**：在多段超长历史折叠中，游标每成功推进一段代表新事实进入滚动摘要；允许每个游标位置至多再浓缩 1 次不会破坏终止性（总成功段数仍受 `MAX_TOTAL_CHUNKS_PER_MARKER` 封顶），并避免长会话中后期误报 `budget-unshrinkable`。
- **行动**：同步写入修复方案 §4.4.6 与 `expectations.md` B6，交 Codex 在 `P7a` 推进后重置 `condensed = false`。

## ⚠️ W-9 PBT-3/PBT-4 断言精度、T1/T2 补充断言与 `yield *` 空格风格

- **subagent 报告**：`docs/audits/comprec-2-progressive-summary/audit-report.md` W-9
- **决策**：**修测试对齐契约**
- **理由**：PBT-3 补齐严格字典序合取、PBT-4 随机化非零 `overhead` 可提高独立预言强度；T1/T2 补断言空失败折叠行、压缩前主对话低于窗口及“主对话 replay 小、摘要缩减大”消息组可直接闭环 #121 验收第 1–2 条；清理 18 处 `yield *` 保持文件风格一致。
- **行动**：交 Codex 在 Round-2 返工一并完成。

## 📋 主 agent `expectations.md` 完整性修订（来自盲审对比节）

- **决策**：**补全 `expectations.md` 全部漏列项，并将 §8 性能阈值及无未授权回退显式回写权威修复方案**
- **行动**：本轮同步修订 `docs/fixes/session-fix-compaction-progressive-recovery.md` 与 `docs/audits/comprec-2-progressive-summary/expectations.md`，消除两者之间的所有错位与伪 expectations。


---

# Round 2 独立盲审处置记录（2026-12-09）

> 对应 [audit-report.md](audit-report.md) Round 2（**PASS：0 Critical / 5 Warnings / 48 Verified**，基线 `e63273e920`）。

## ⚠️ R2-W-1 P5 非预检 below-target 兜底未限制 `candidateSize <= summaryBudget`

- **subagent 报告**：`audit-report.md` Round 2 W-1
- **决策**：**改契约对齐代码（保留现行实现，同步修订 §4.4.6 措辞与 `expectations.md` B5 一致）**
- **理由**：当 `preflight === false`（即 `original.size ∈ (budget, hardLimit]`）且 P4 遭 provider 通用溢出拒绝且无 `exact` 缺口时，允许对最短 `cap` 合法候选做至多 1 次单次尝试可在真实窗口大于保守 `usable` 时单次成功，若仍拒绝则立即刷新 `lastRejectedSize` 并转入 P6；调用次数仍严格受 §8 上界约束。预检来源（`preflight === true`）仍严格要求 `prepared.size <= budget`。
- **行动**：同步修订 `docs/fixes/session-fix-compaction-progressive-recovery.md` §4.4.6 P5。

## ⚠️ R2-W-2 `compaction.test.ts` `prune` 用例 6 处 `yield*\n` 断行格式

- **subagent 报告**：`audit-report.md` Round 2 W-2
- **决策**：**接受偏离**
- **理由**：合法 TS 语法、通过 `bun typecheck` 与全部 115 项测试，无行为与维护风险，避免审计收尾后再改代码引发新一轮无效变动。

## ⚠️ R2-W-3 枚举位置元组解构与 P1/P5 日志缺 `markerID`

- **subagent 报告**：`audit-report.md` Round 2 W-3
- **决策**：**接受偏离（记录为可选后续微调项）**
- **理由**：严格满足 §3 单源导出与零重复定义；V1 压缩在单会话串行执行，P1/P5 日志均满足零正文安全且具备完整判定字段。

## ⚠️ R2-W-4 `docs/design/compaction-recovery/architecture.md` 对 P3 预检阈值措辞不精确

- **subagent 报告**：`audit-report.md` Round 2 W-4
- **决策**：**改文档对齐契约**
- **行动**：修订 `docs/design/compaction-recovery/architecture.md` 区分 P3 物理输入上限 `hardLimit` 与恢复阶段 `usable` 预算。

## ⚠️ R2-W-5 `expectations.md` 表格 `||` 转义与 SDK 路径说明

- **subagent 报告**：`audit-report.md` Round 2 W-5
- **决策**：**在 Step 5 回填 `expectations.md` 时一并修正**
- **理由**：核查 [build.ts](../../../packages/sdk/js/script/build.ts#L47-L53) 确认官方脚本仅生成 `packages/sdk/js/src/v2/gen`（`src/gen` 为冻结历史 v1 快照）；修正 B3/B10 `||` 表格转义并完成 Step 5 全部列回填。

## ✅ Round 2 盲审上下文补充核销（3/3）

1. **Path A 实际命令独立复跑**：主 agent 已在 `e63273e920` 独立复跑全部 4 包 `bun typecheck`、`packages/llm` 全套（301 pass / 30 skip / 0 fail）、`packages/client` `bun run generate`（零 diff）、`compaction.test.ts`（115 pass / 1 skip / 0 fail）、`pbt-compaction-progressive.test.ts` + `summary-recovery-budget.test.ts` + `restoration.test.ts` + `pbt-render-materials.test.ts` + `session-prompt-overflow.test.ts`（49 pass / 0 fail，292,667 expect()，含 `serializeMs: 0.45ms < 500ms` / `splitMs: 3.19ms < 200ms`）以及先前失败的 6 项 `prompt.test.ts`（6/6 pass，文件零修改）。
2. **SDK/Client 生成器核实**：[build.ts](../../../packages/sdk/js/script/build.ts#L47-L53) 确认仅输出 `./src/v2/gen`；`packages/client` `bun run generate` 实跑零 diff。
3. **`Effect.onExit` 核实**：[compaction.ts](../../../packages/opencode/src/session/compaction.ts#L999-L1016) 确认中断仅写 `msg.finish = "error"`，保留 `marker.checkpoint` 且不写 `marker.exhausted`。


---

# PR #123 Review 增补决策（2026-12-09，Round 3）

## 🔓 批准定点开放 `packages/opencode/src/session/message-v2.ts`（修复失败回合留尾时的工具结果黑洞）

- **来源**：[PR #123 Comment](https://github.com/lihaokun/opencode/pull/123#issuecomment-7543293814)（维护者明确确认按此方案推进）
- **决策**：解除 `packages/opencode/src/session/message-v2.ts` 的整文件零修改限制，**仅定点开放** `assistantFailed`、`assistantVisible` 与 `toModelMessagesEffect`；`filterCompacted` / `isOriginal` / `latest` 保持零修改。
- **理由**：
  - 当 `tail_turns: 1`（或默认尾部保留）将最近一轮含已完成 `tool` 调用的 `finish=length / OutputLengthError` assistant 留在尾部时，该工具结果既不在摘要中，又被原 `assistantVisible` 整条跳过，续行模型完全看不到已完成操作。
  - 在 `message-v2.ts` 中放行含已执行工具（`status: "completed" | "error"`）的带错 assistant，并在 `toModelMessagesEffect` 中对该类 `assistantFailed` 回合采用 tool-only 投影（仅输出 `tool` parts，严格省略 `reasoning`、`text`、`step-start`），同时 `compaction.ts` 的 `isHiddenFailedAssistant` 复用 `MessageV2.assistantFailed`，即可一次性消除压缩留尾与普通续行两处黑洞，且保持无工具失败回合（如 #121 的 95 轮纯 reasoning 失败回合、`message-v2.test.ts:1027`、`compaction.test.ts:3142`）100% 零回归。
- **行动**：先更新 `session-fix-compaction-progressive-recovery.md` 与 `expectations.md`（B1/B12/C3/SEC-1），交 Codex 实施 Round 3 增补与 T11 端到端回归，再由独立盲审复验后推送至 PR #123。


## ✅ 批准同步 `packages/opencode/test/session/restoration.test.ts` 过期 PBT 预言（`040c1cca1b`）

- **来源**：Round 3 全套测试暴露 1 项旧预期失败（`restoration.test.ts:1128` `retainedFileVersions` PBT，seed `600806`）；经维护者明确确认后纳入提交 `040c1cca1b`。
- **理由**：`restoration.ts:104-137` 通过 `MessageV2.assistantVisible` 判定模型在保留尾部中已经看到的完整 `read` 文件版本以避免重复恢复。在 B12 下，带 `status: "completed"` `read` 的失败 assistant 会由 `toModelMessagesEffect` 真实回放给续行模型，因此 `retainedFileVersions` 将其计入已保留版本是完全自洽的正确行为；旧分支 `read_hidden_error_assistant` 仅编码了改动前的旧语义。

## ⚠️ R3-W-1 `restoration.test.ts` 白名单与 §6.5 回填同步

- **subagent 报告**：`audit-report.md` Round 3 R3-W-1
- **决策**：**立即同步文档**
- **行动**：已将 `packages/opencode/test/session/restoration.test.ts` 补入 `docs/fixes/session-fix-compaction-progressive-recovery.md` §7.1 白名单，同步 §6.1 T10、§6.5 实测记录（409 pass / 2 skip / 0 fail）与 §8 文档清单。

## ⚠️ R3-W-2 `assistantVisible` 对 `msg.info.summary` 的防御性不对称提示

- **subagent 报告**：`audit-report.md` Round 3 R3-W-2
- **决策**：**接受现状（不改动已审核代码）**
- **理由**：生产路径不可达（`filterCompacted` 的 `visibleSummary` 已过滤带错摘要，且摘要调用显式传入 `tools: {}` 不产生工具 part），现有实现与 §4.4.1 契约逐字一致，无需为不可达合成边界引入未审计代码漂移。

## ⚠️ R3-W-3 PBT-2 草稿文本与 `assistantVisible` 额外断言建议

- **subagent 报告**：`audit-report.md` Round 3 R3-W-3
- **决策**：**接受现状**
- **理由**：失败回合草稿 `text`/`step-start` 省略与 `assistantVisible` 真值表已在 `packages/opencode/test/session/message-v2.test.ts:1076-1110` 确定性全覆盖，PBT-2 已同时检验 `serializeUnits` 与 `MessageV2.toModelMessagesEffect` 的核心不变量（seed `121084`、200 次全过）。

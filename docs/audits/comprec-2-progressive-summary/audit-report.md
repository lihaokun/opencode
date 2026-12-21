# Independent Contract Audit Report — `comprec-2-progressive-summary`

> **轮次**：Round 1（2026-12-08）
> **审核者**：Independent Subagent (`research`, `cfbbcd71-b8bd-4d92-bbb3-8a2f7acc5ff0`, 仅读冻结契约 + diff，零主 agent 偏置注入)
> **审核基线（冻结契约源）**：`e223c331e5`
> - `docs/fixes/session-fix-compaction-progressive-recovery.md`（第一至第八部分 + 附录 A）
> - `docs/design/compaction-recovery/subplans/comprec-2-progressive-summary.md`
> - `AGENTS.md`
> **被审实施范围**：`git diff e223c331e5..9cb2ea99a9`（仅审查 diff，未读取完整源码文件、commit message 或临时日志）
> **禁区校验基线**：`git diff --stat origin/dev..9cb2ea99a9`（零修改保护文件清单）

---

## 总体结论

**结论：⚠️ 有条件不通过（存在 1 项阻塞性 Critical 违例 + 9 项 Warning，其中 4 项需主 agent 补充上下文 / 路径 A 实测确认）。**

核心架构、Schema 定义、单源共享常量、`# Step P1:`–`# Step P9:` 状态机、隐藏失败回合投影、UTF-16 代理对安全切分、中间段零 `summary: true` 行隔离、`CompactionPart.{checkpoint,exhausted}` 持久化、`Session.fork` 重映射、`prune()` 边界修复、6 项必选 PBT、零正文泄漏与零修改禁区整体落地质量高且高度贴合契约。

但当前交付物存在 **1 项明确的 Critical 契约违例**：既有回归套件 `packages/opencode/test/session/prompt.test.ts` 中有 **6 项测试失败**（外加文档记录中提及的 2 项同形 HTTP 入口用例），直接违反 §6.1 T10（`prompt.test.ts` 全套零退化）与附录 A 第 3 条必跑命令全绿要求——根源在于 B3 发送前预检（`budget > 0 && original.size > budget`）与既有单请求大文本夹具冲突。该问题必须由主 agent 拍板（扩充白名单同步更新夹具，或调整 B3 预检阈值策略）并使必跑套件全绿后方可放行。

---

## ❌ Critical Issues

### C-1. T10 既有回归测试失败：`prompt.test.ts` 存在 6 项失败（B3 预检与既有单请求夹具冲突）

- **契约来源**：
  - `session-fix-compaction-progressive-recovery.md` §6.1 T10（`prompt.test.ts 全套零退化`）
  - 附录 A 第 3 条必跑验证命令：`cd packages/opencode && bun test test/session/summary-recovery-budget.test.ts test/session/compaction.test.ts test/session/restoration.test.ts test/session/pbt-render-materials.test.ts test/session/prompt.test.ts`
- **证据位置**：
  - `docs/fixes/session-fix-compaction-progressive-recovery.md` diff §6.1 T10 / §6.3（实施记录）：`344 pass、2 skip、6 fail（全部为下述旧 prompt 夹具）`；“其中五个使用 280,000 字符旧正文，另一个使用 120,000 字符旧正文。各自工作窗口也用于摘要；估算后的首次摘要已经超过该窗口，因此预检按契约跳过首发，原本期待单次摘要的脚本收到分段请求。另两个 HTTP 入口用例复用了同一形状。”
  - `packages/opencode/src/session/compaction.ts:766`：`const preflight = budget > 0 && original.size > budget`
- **问题分析**：
  1. 实施代码严格遵循了 B3（`summaryBudget > 0 && originalSize > summaryBudget` 跳过 P4），但导致必跑回归测试 `prompt.test.ts` 出现 6 个失败用例（且另有 2 个 HTTP 用例同形受影响），当前提交 `9cb2ea99a9` 无法通过契约验收红线。
  2. 此外存在潜在生产影响：本地 `estimatePayload` 按 `chars / 3` 保守估算，对英文等 ~4 chars/token 文本约有 25%–33% 过估，可能使原本单次可装下的请求被 B3 提前跳过 P4 并强制切分为多段（增加延迟、成本与滚动摘要有损度）。
- **处置建议**：主 agent 需在两条路径间明确决策并记录于 `decisions.md`：(a) 维持 B3 严格语义并书面批准修改 `prompt.test.ts` 及 2 个 HTTP 测试夹具，重跑全套至 0 fail；或 (b) 修订权威设计文档中 B3 预检条件，随后重跑全套验证。

---

## ⚠️ Warnings

### W-1. `runIntermediateChunk` 对 `step-finish.reason` 仅白名单放行 `"stop" | "length"` 且未处理潜在 `error` 流事件（高优先级）
- **位置**：`packages/opencode/src/session/compaction.ts:187-208`
- **现象**：
  - 第 189 行：`finished = event.reason === "stop" || event.reason === "length"`，第 208 行要求 `Exit.isSuccess(exit) && finished && text`。
  - 契约 §4.4.5 仅规定流正常结束且 `text.length > 0` 即成功（仅 `reason === "length"` 且空文本或一般空文本视为失败），未要求拒绝其他正常结束原因（如 Anthropic / 兼容网关可能返回的 `"end_turn"`、`"other"`、`"unknown"`——注意 `compaction.test.ts:852` 已有 `finish: "end_turn"`）。若 `LLMEvent` 的 `step-finish.reason` 存在上述取值，中间段会在已输出完整摘要时被误判为 `"Incomplete intermediate compaction summary"` 而中断恢复。
  - `Stream.runForEach` 仅处理 `text-delta`、`step-finish`、`provider-error` 三种事件，未处理潜在 `event.type === "error"`。
- **建议**：主 agent 核对 `LLMEvent` 联合类型定义；若 `step-finish.reason` 可为 `"end_turn"` / `"other"` / `"unknown"`，改为排黑名单（如拒绝 `"tool-calls"` / `"error"` / `"content-filter"`）或对齐 `SessionProcessor` 的结束语义，并确认流错误是否已全部归约至 `provider-error` / `Stream.fail`。

### W-2. `packages/client` 生成物零变动与 `packages/sdk/js` 暴露情况缺乏独立实证
- **位置**：`git diff --stat e223c331e5..9cb2ea99a9`（无 `packages/client/src/generated*` 与 `packages/sdk/js/*` 变动）
- **契约来源**：§4.1.1（变更 `packages/schema/src/v1/session.ts` 后须运行 `packages/client` `bun run generate`，并确认 `packages/sdk/js` 是否暴露 `CompactionPart` 而需运行 `./packages/sdk/js/script/build.ts`）、`AGENTS.md`
- **现象**：实施文档 §6.3 / §7.1 声称 `ClientApi` 未引用 V1 `CompactionPart` 故两目录零差异，且未提及 `packages/sdk/js` 核查结果。盲审视角不可轻信文档自述，需由路径 A 实际执行命令确认。

### W-3. 既有测试 `automatic compaction caps optional replay when there are no pending inputs` 的 LLM stub 被改为无限 fallback
- **位置**：`packages/opencode/test/session/compaction.test.ts:3641`
- **现象**：`- const stub = llm()` 改为 `+ const stub = llm(reply("summary"))`。
- **风险**：将有限队列 stub 改为无限 fallback 可能掩盖该既有测试因 B3 预检而由“单次摘要”静默变为“多段摘要”的行为漂移（与 C-1 同源）。因盲审不能读测试完整上下文，需主 agent 核查该测试原本断言的请求次数与改动合理性。

### W-4. `P5` 候选诊断日志漏记被 `recoveryBoundaries` 全量跳过的候选，且扫描循环未显式检查 `cap > 0`
- **位置**：`packages/opencode/src/session/compaction.ts:824-838, 868-880`
- **现象**：
  1. 当 `recoveryBoundaries` 因所有候选 `reduction < target` 而产出 0 项（典型 #121 `cap-below-target` 场景）时，`while (!step.done)` 循环执行 0 次，导致 `candidates[0..candidates.length - 2]` 从未输出 `summary recovery candidate` 诊断日志（仅 `candidates.at(-1)` 在第 880 行 `tryCandidate` 时记录）。契约 §4.4.6 P5 要求“记录每个候选的零内容诊断项”。
  2. 第 825 行 `for` 条件只判 `budget > 0`，未像契约 §4.4.6 P5（`summaryBudget > 0 && cap > 0`）那样显式判 `cap > 0`；极端情况下若 `cap === 0` 且某组 `replayCost === 0` 仍会被纳入候选。

### W-5. `P8` 缺少完成诊断日志，且 `P5 -> P6` 缺少显式转段日志
- **位置**：`packages/opencode/src/session/compaction.ts:888, 995-1003`
- **现象**：
  - 契约 §4.4.6 P8 明确要求 `输出完成诊断日志`，第 995–1003 行无 `Effect.logInfo`。
  - 契约 §4.4.6 P5 要求 `若全部未成功 → 记转段日志，进 # Step P6:`；当前仅在 P6 内部 `planProgressiveChunk` 返回 `"ready"` 后记录 `summary progressive chunk`，若进入 P6 后首轮即因 `budget-unshrinkable` 或已达 `chunk-limit` 退出，日志中看不到转段记录。

### W-6. `planProgressiveChunk` 未实现 §4.4.4 对脏偏移 `cursor.charOffset >= unit.text.length` 的防御跳转
- **位置**：`packages/opencode/src/session/summary-budget.ts:237-245`
- **现象**：契约 §4.4.4 第 4 步明确要求 `若 cursor.charOffset >= unit.text.length（防御脏偏移），视为该条已折完，跳转至 (cursor.unitIndex + 1, 0) 重新规划`。当前实现当传入 `offset >= unit.text.length` 时进入切分循环，`sliceEnd` 返回 `unit.text.length <= offset`，因 `end > offset` 为假且 `limit === 2` 返回 `{ status: "budget-unshrinkable" }`。虽 `compaction.ts` P2 校验拦住了外部脏偏移，但导出的纯函数自身偏离规约。

### W-7. `serializeMessage` 在多 `text` part 累计剩余 `remaining === 1` 且下一 part 以代理对开头时产出空前缀行
- **位置**：`packages/opencode/src/session/compaction.ts:112-115`
- **现象**：若隐藏失败 assistant 的第 1 个 `text` part 长 1999 字符（`remaining = 1`），第 2 个 `text` part 以 emoji 代理对（如 `"😀..."`）开头，`truncateUtf16Safe("😀...", 1)` 返回 `""`，第 115 行仍返回 `"[Assistant]: "`（空内容行）。建议改为 `text ? [\`[Assistant]: \${text}\`] : []`。另 `...[truncated]` 追加在整条 `lines` 末尾（工具调用之后）而非紧接被截断文本之后，属轻微格式偏差。

### W-8. `P6` 的 `condensed` 标志仅在溢出收缩时重置，未在 `P7a` 中间段成功后重置
- **位置**：`packages/opencode/src/session/compaction.ts:900, 910-926, 956, 972`
- **现象**：`condensed = false` 仅在第 972 行（`effectiveBudget` 收缩后）重置，未在第 956 行（`P7a` 推进游标后）重置。虽字面上贴合 §4.4.6 “本预算下尚未再浓缩过”的表述，但意味着同预算下跨多段长历史滚动摘要全局最多仅允许再浓缩 1 次；若后期新段再次把 `rollingSummary` 推高，会直接报 `budget-unshrinkable` 而不再尝试浓缩（在游标已推进的前提下按游标重置不会破坏终止性，因 `completed` 受 `MAX_TOTAL_CHUNKS_PER_MARKER` 封顶）。

### W-9. 测试细节偏弱与风格微瑕
- **位置与详情**：
  1. `packages/opencode/test/session/pbt-compaction-progressive.test.ts:205`（PBT-3）：断言 `plan.nextCursor.unitIndex > cursor.unitIndex || plan.nextCursor.charOffset > cursor.charOffset` 漏了 `plan.nextCursor.unitIndex === cursor.unitIndex &&` 约束（严格字典序需避免 `unitIndex` 倒退而 `charOffset` 变大的假真，虽然实现本身单调且拼接断言兜底）。
  2. `packages/opencode/test/session/pbt-compaction-progressive.test.ts:240`（PBT-4）：固定 `overhead = 0`，未按 §6.2 PBT-4 随机化非零 `overhead`（`MIN_CHUNK_BUDGET_TOKENS + overhead`）。
  3. `packages/opencode/test/session/compaction.test.ts:3831-3920`（T1/T2）：未在捕获摘要文本中断言空失败折叠行（仅由 PBT-2 覆盖），未断言压缩前 `MessageV2.toModelMessagesEffect` 主对话仍在窗口内（§1.4 第 3 步），亦未显式构造 §6.1 T2 提及的“主对话 replay 成本很小、摘要缩减量很大”消息组。
  4. `packages/opencode/test/session/compaction.test.ts`（diff 行 1226–1333、1409–1412）：出现 18 处带空格的 `yield *` 写法（语法合法，但与仓库其余代码的 `yield*` 风格不一致）。
  5. `packages/opencode/src/session/compaction.ts:782`：`if (!marker) return yield* exhaust(noProgress)` 在缺失 `CompactionPart` 时直接跳过 P5/P6；正常 V1 marker 恒含 `CompactionPart`，属防御性分支，记为观察项。

---

## ✅ Verified Expectations

以下契约项已逐条通过 diff（与零修改禁区命令）核实落地，共 **32 项**：

### §2 Schema 字段（`packages/schema/src/v1/session.ts:195-228`）
1. ✅ `CompactionPart.checkpoint`（optional `CompactionCheckpoint`）字段名、类型、可选性与契约 §4.1.1 逐字符一致。
2. ✅ `CompactionCheckpoint` 全部 7 个字段（`head_end_message_id: MessageID`、`last_message_id: MessageID`、`last_char_offset?: NonNegativeInt`、`summary: string`、`chunks_completed: NonNegativeInt`、`effective_budget?: NonNegativeInt`、`updated: NonNegativeInt`）逐字符一致。
3. ✅ `CompactionPart.exhausted`（optional `CompactionExhausted`）与 `CompactionExhausted` 全部 5 个字段（`attempts: NonNegativeInt`、`reason: CompactionExhaustedReason`、`fingerprint: string`、`message: string`、`updated: NonNegativeInt`）逐字符一致。
4. ✅ 旧版不含 `checkpoint`/`exhausted` 的 `CompactionPart` JSON 往返解码兼容性与非法 `reason` 拒绝测试落地（`pbt-compaction-progressive.test.ts:330-351`）。

### §3 枚举值与共享常量单源（`packages/opencode/src/session/summary-budget.ts:90-108`）
5. ✅ 全部 3 组枚举（`COMPACTION_EXHAUSTED_REASONS`、`COMPACTION_RECOVERY_MODES`、`COMPACTION_CANDIDATE_VERDICTS`）与 8 项阈值常量（`FAILED_ASSISTANT_TEXT_MAX_CHARS=2_000`、`PROGRESSIVE_CHUNK_SAFETY_RATIO=0.85`、`UNKNOWN_BUDGET_INITIAL_CHUNK_TOKENS=16_384`、`MIN_CHUNK_BUDGET_TOKENS=256`、`MIN_CHUNK_CONTENT_TOKENS=128`、`CHUNK_SHRINK_FACTOR=0.5`、`MAX_OVERFLOW_SHRINKS_PER_CHUNK=8`、`MAX_TOTAL_CHUNKS_PER_MARKER=256`）单源定义导出，数值与字符串逐字符一致。
6. ✅ `COMPACTION_EXHAUSTED_REASONS = CompactionExhaustedReason.literals` 直接复用 Schema 源定义（满足 C1 与单向依赖 Schema → Opencode）；经全 diff 扫描，`compaction.ts` 与测试全部从 `summary-budget.ts` 导入，无重复定义枚举数组或魔法数字。

### §4 流程步骤锚点（`packages/opencode/src/session/compaction.ts`）
7. ✅ 全部 10 个步骤注释锚点齐全且按逻辑顺序位于对应语义位置：`# Step P1:`（L519）、`# Step P2:`（L660）、`# Step P3:`（L764）、`# Step P4:`（L776）、`# Step P5:`（L784）、`# Step P6:`（L888）、`# Step P7a:`（L940）、`# Step P7b:`（L963）、`# Step P8:`（L995）、`# Step P9:`（L1070）。

### §5 行为契约（B1–B10）
8. ✅ **B1（隐藏失败回合投影）**：`isHiddenFailedAssistant`（`compaction.ts:82-86`）与 `MessageV2.assistantVisible` 严格互补（C3）；`serializeMessage` / `serializeUnits`（`compaction.ts:88-177`）省略全部 `reasoning`、保留全部 `tool` 调用（含 callID）及完成/错误结果、局部 `text` 封顶 `FAILED_ASSISTANT_TEXT_MAX_CHARS`、追加失败标记行并将连续纯空/纯 reasoning 隐藏失败折叠为单条 `O(1)` 单元（见 W-7 边缘小瑕）。
9. ✅ **B2（正常与可见 `AbortedError` assistant 行为不变）**：`compaction.ts:105-138` 保留既有文本、reasoning 与工具序列化逻辑不变。
10. ✅ **B3（首发预检逻辑）**：`compaction.ts:764-781` 计算 `original.size`，当 `budget > 0 && original.size > budget` 时跳过 P4 直进 P5，否则执行 P4 单次快路径。（注：与既有 `prompt.test.ts` 夹具的冲突单列为 C-1。）
11. ✅ **B4（溢出识别与下界感知）**：`packages/llm/src/provider-error.ts:33` 精确合入防误判正则，保留 `exclusions` 限流优先排除；`summary-budget.ts:110-114` 实现 `providerInputFloor`（校验 `Number.isSafeInteger(n) && n > 0`），`providerGap` 不将 `at least N` 误作精确缺口；`compaction.ts:799-801` 取 `exact ?? Math.max(calibratedInput(...) - budget, (floor ?? 0) - budget, 0)`。
12. ✅ **B5（P5 兼容 + below-target 兜底 + 降级 P6）**：`compaction.ts:840-885` 保留 `recoveryBoundaries` 阶段循环（预检来源附加 `prepared.size <= budget` 过滤），`sent === 0` 时对最短合法候选做 1 次兜底单次尝试，仍失败或受 `tail_turns: 0` / 单消息限制时无缝转入 P6；`compaction.test.ts` 验证 `recover`/`sample`/`foreign-sample`/`no-sample` 精确序列不变，且 `cap-below-target` / `retention-disabled` / `reject-again` 按新契约通过。
13. ✅ **B6（渐进分段 + UTF-16 安全单字段切分 + 再浓缩）**：`summary-budget.ts:142-248` 实现 `splitsPair`、`truncateUtf16Safe`、`sliceEnd`、`splitOversizedText`、`planProgressiveChunk`（每段经 `prepareChunk` 实测完整请求 `<= effectiveBudget`，单消息按 UTF-16 偏移续切）；`compaction.ts:909-929` 实现预算内滚动摘要再浓缩且仅在开销严格下降时采纳并更新 checkpoint（见 W-6、W-8）。
14. ✅ **B7（未知窗口 `limit.context === 0` 恢复）**：`compaction.ts:891-897` 以 `UNKNOWN_BUDGET_INITIAL_CHUNK_TOKENS`（并受 `lastRejectedSize * CHUNK_SHRINK_FACTOR` 封顶）启动并自适应减半，T7 单测验证通过。
15. ✅ **B8（确定性耗尽指纹门禁与换配解除）**：`summary-budget.ts:116-140` 实现决定性 `compactionFingerprint`；`compaction.ts:575-600, 1068-1081` 实现同指纹 0 调用短路 + 递增 `attempts`，换模型/改配自动清除 `exhausted`（保留游标并清除旧 `effective_budget`，对 `chunk-limit` 则清空旧断点以允许大窗口重新选区），T6 单测覆盖全路径。
16. ✅ **B9（瞬时错误与中断保留断点、不写 `exhausted`）**：`compaction.ts:206`（`Cause.hasInterruptsOnly` 重抛中断）、`942`（`chunk.status === "error"` 走 `fail` 不写 `exhausted`）、`965`（P7b 非溢出错误直接返回不写 `exhausted`）、`976-982`（`Effect.onExit` 结算未完成 `msg` 而不清断点不写 `exhausted`），T5/T6b 单测覆盖中断与 503 续传。
17. ✅ **B10（`prune()` 跨过失败与未完成摘要）**：`compaction.ts:476` 更新为 `msg.info.role === "assistant" && msg.info.summary && msg.info.finish && !msg.info.error`，T7(c) 验证覆盖 `finish: "error"` 与 `finish: undefined`。

### §6 时序 / 状态契约（S1–S7）
18. ✅ **S1（中间段零结算隔离）**：`runIntermediateChunk` 纯消费 `llm.stream`，不接触 `SessionProcessor` / `session.updateMessage`；T5 断言中间段后 DB 无任何 `summary: true` assistant 行。
19. ✅ **S2（终段原子结算与单次 Restoration）**：仅 `planned.isFinal === true` 进入 P7b 调用 `summarize` 提交 `msg.n + finish: "stop"`；T5 真实 HTTP prompt loop 测试验证 `summary && finish === "stop"` 恰 1 行且 `compaction_restoration` 恰 1 次。
20. ✅ **S3（清理顺序安全）**：仅在 P8（`summarize` 落库成功返回 `true` 之后）清空 `checkpoint` 与 `exhausted`（`compaction.ts:996`）。
21. ✅ **S4（重启断点续传与晚到消息顺序）**：P2 锁定 `head_end_message_id` 从 `(last_message_id, last_char_offset)` 续传，T5 验证不重跑已完成段且最终投影顺序 `[marker, summary(n), retained, late]` 精确保持。
22. ✅ **S5（脏 Checkpoint 降级安全）**：`compaction.ts:678-710` 全面校验 `end >= last >= 0`、`chunks_completed >= 1`、`effective_budget > 0`、`summary.trim()`、尾部轮次与 `replayCost <= cap`、`idx >= 0`、`offset` 合法范围与 `!splitsPair`；无效时记 warning、清空 `checkpoint` 并回退 `select(...)`，T5 脏断点用例验证通过。
23. ✅ **S6（`Session.fork` 状态一致性）**：`packages/opencode/src/session/session.ts:847-855` 清除 `exhausted`，通过 `idMap` 重映射 `checkpoint.{head_end_message_id,last_message_id}`，任一缺失时置 `undefined`；T5/T6/T9 覆盖正向重映射与截断清空。
24. ✅ **S7（耗尽短路零 DB 膨胀）**：`compaction.ts:576-589` 同指纹短路在创建 `msg` 之前直接返回 `"stop"`，新增 0 条 assistant 行、0 次 provider 调用，T6 单测断言通过。

### §7 不变量契约（PBT-1..PBT-6）
25. ✅ 6 项必选 PBT 全部落地于 `packages/opencode/test/session/pbt-compaction-progressive.test.ts`（`fast-check`、固定 `seed = 121084`、`numRuns = 200`、独立预言断言），覆盖 PBT-1 至 PBT-6（微瑕见 W-9）。原有 `summary-recovery-budget.test.ts` 未被删除或削弱。

### §8 性能契约
26. ✅ `pbt-compaction-progressive.test.ts:353-365` 落地 100 轮 × 100KB reasoning 序列化 `< 500ms` 与 1MB 含代理对切分 `< 200ms` 断言；`compaction.test.ts:4060-4065` 落地恒拒调用数 `<= 1 + 5 + MAX_OVERFLOW_SHRINKS_PER_CHUNK + 1` 与同指纹二次 `0` 调用断言。

### §9 安全 / 副作用契约（SEC-1..SEC-5）
27. ✅ **SEC-1 & C5（零修改禁区）**：`git diff --stat origin/dev..9cb2ea99a9 -- packages/core/src/session/compaction.ts packages/opencode/src/session/message-v2.ts packages/opencode/src/session/restoration.ts packages/opencode/src/session/processor.ts packages/opencode/src/session/prompt.ts packages/core/migration` 输出严格为空（0 改动）。
28. ✅ **SEC-2（原 DB 历史零破坏）**：`unitsFor` 使用 `structuredClone` 深拷贝，原消息与 parts 零修改；T1/T2 与 PBT-2 均做前后全等断言。
29. ✅ **SEC-3（零正文泄漏）**：逐行核查全部新增 `Effect.log*` 与 `CompactionExhausted.message`，仅含 ID、枚举、数值与计数，零用户正文/工具输出/reasoning 片段；T9(b) 哨兵断言通过。
30. ✅ **SEC-5（`AGENTS.md` 代码风格）**：经机械扫描全部新增 `.ts` 行：`else` = 0、`any` = 0、star import = 0、aliased import = 0、嵌套 `yield* (yield* ...)` = 0、`globalThis` mock = 0。

### §10 跨实现一致性与 §8 文档同步
31. ✅ **C4（中间段溢出分类一致性）**：`runIntermediateChunk` 与 `SessionProcessor` 共用 `MessageV2.fromError` + `SessionV1.ContextOverflowError.isInstance`（并前置 `isContextOverflowFailure`）。
32. ✅ **§8 文档同步**：`docs/design/compaction-recovery/architecture.md`、`docs/fixes/session-fix-summary-overflow-tail.md` 及 `docs/fixes/session-fix-compaction-progressive-recovery.md` §6/§7/§8 回填均已同步。

---

## 主 agent `expectations.md` 对比（独立抽检 vs 冻结版 `e223c331e5`）

独立从权威文档（`session-fix-compaction-progressive-recovery.md`、`comprec-2-progressive-summary.md`、`AGENTS.md`）抽取 10 节清单后，与主 agent 的 `docs/audits/comprec-2-progressive-summary/expectations.md`（仅对照“契约”列）比对结果如下：

### 1. 逐字符一致性（通过）
- ✅ **§2 Schema 字段（14 项）**：全部字段名、类型、必选性与修复方案 §4.1.1 **100% 逐字符一致**，无 typo。
- ✅ **§3 共享枚举与常量（11 项）**：全部符号名、字面量数组元素与数值与修复方案 §4.1.2 **100% 逐字符一致**，无 typo。
- ✅ **§4 流程步骤锚点（10 项）**：`# Step P1:` 至 `# Step P9:`（含 `P7a`/`P7b`）与修复方案 §4.2 / §4.4.6 **100% 逐字符一致**。

### 2. 主 agent 漏列的契约项（Critical in expectations completeness）
1. **[漏列 - B5 关键子契约]** 修复方案 §4.4.6 P5 明确规定：(a) 来自预检超限时仅对 `candidateSize <= summaryBudget` 的候选发单次请求；(b) 分档循环 0 次重试时，若存在满足条件的 `cap` 内严格缩短候选，须先尝试最短候选一次再转 P6。`expectations.md` §5 B5 完全漏列了这两条规则（幸而实施者直读修复方案并已落地）。
2. **[漏列 - §8 文档同步契约]** 修复方案第八部分（必填）要求同步更新 `architecture.md`、`session-fix-summary-overflow-tail.md` 与回填 `session-fix-compaction-progressive-recovery.md`，但 `expectations.md` §1–§10 未收入文档同步核查项。
3. **[漏列 - 函数级边界与兼容项]**
   - §4.4.5 `runIntermediateChunk` 的空文本错误判定与 `Cause.Interrupt` 穿透要求（未显式列入 §5/§6）；
   - §4.4.6 P2 脏 checkpoint 对 `summary.trim().length > 0`、`last_char_offset` 代理对合法性校验及告警日志（S5 仅列出 ID 存在、顺序与尾部超 `cap`）；
   - §4.4.6 P6 `effectiveBudget` 受 `lastRejectedSize * CHUNK_SHRINK_FACTOR` 封顶以及再浓缩仅在开销**严格下降**时持久化 `checkpoint`；
   - §5.3 保留原有 `summary-recovery-budget.test.ts` 中 `recoveryBoundaries` PBT 的要求（§7 未列）；
   - §4.1.1 确认 `packages/sdk/js` 是否暴露 `CompactionPart` 并需运行 `./packages/sdk/js/script/build.ts`（§2/§10 仅列 `packages/client`）；
   - §9 SEC-5 漏列 `AGENTS.md` 中 Effect generator 先绑定 Service 与测试禁用 `globalThis.*` mock 的规则；
   - §1 契约源表漏列子计划索引 `docs/design/compaction-recovery/subplans/comprec-2-progressive-summary.md`。

### 3. 主 agent 误增的“伪 expectations”（Warning）
1. **[误增 - §8 性能数值阈值]** `expectations.md` §8 新增了 4 项具体数值断言（`< 500ms`、`< 200ms`、`<= 1 + 5 + MAX_OVERFLOW_SHRINKS_PER_CHUNK + 1`、`< 15s`）并标注来源为修复方案 §1.2 / §4.4.1 / §4.4.3 / §4.3 / §4.4.6，但权威修复方案的这些章节**均未出现**上述具体数值阈值；且公式 `1 + 5 + MAX_OVERFLOW_SHRINKS_PER_CHUNK + 1` 严格上未计入 P5 below-target 兜底或 P6 再浓缩可能产生的额外 1 次调用。建议若作为硬性标准，应反向回写权威设计文档而非仅存于 `expectations.md`。
2. **[误增 - SEC-4]** `SEC-4`（无未授权模型回退）引用的 `#84-4` 为外部 Issue，在冻结修复方案 §4.4.6 (P1) 中并无对应显式条款（属于默认隐含前提）。

---

## 需主 agent 补充上下文

以下 4 项因盲审纪律限制（不得读取完整 `.ts` 文件或运行写操作）无法仅凭 diff 最终闭环，需主 agent 在 Step 5 路径 A / `decisions.md` 中补充核实：

1. **⚠️ `prompt.test.ts` 6 项失败用例与 2 项 HTTP 用例的具体夹具形状（对应 C-1）**：需主 agent 查看失败用例全文，确认它们是否确实仅因 B3 预检导致单请求假定失效，并在“更新夹具”与“调整 B3 预检策略”之间做出正式决议。
2. **⚠️ `LLMEvent` 中 `step-finish.reason` 联合类型与是否存在 `event.type === "error"`（对应 W-1）**：需主 agent 检查 `packages/opencode/src/session/llm.ts` 及 `packages/llm`，确认 `runIntermediateChunk` 的 `event.reason === "stop" || event.reason === "length"` 是否会误杀 Anthropic `"end_turn"` 或其他网关的 `"other"` / `"unknown"` 正常结束，以及所有流错误是否均已归约至 `provider-error` 或 `Stream.fail`。
3. **⚠️ `packages/client` 生成物零漂移与 `packages/sdk/js` 是否暴露 `CompactionPart`（对应 W-2）**：需主 agent 实跑 `cd packages/client && bun run generate && git diff --exit-code src/generated src/generated-effect`，并检查 `packages/sdk/js` 是否导出 `CompactionPart` 而需运行 `./packages/sdk/js/script/build.ts`。
4. **⚠️ `compaction.test.ts:3641` 既有测试改用 fallback `llm(reply("summary"))` 的原因（对应 W-3）**：需主 agent 查看 `"automatic compaction caps optional replay when there are no pending inputs"` 完整测试体，确认该改动未掩盖预期外的多次分段请求回归。


---

# Independent Contract Audit Report — `comprec-2-progressive-summary` (Round 2 Re-Audit)

> **轮次**：Round 2（2026-12-09，全新独立盲审）
> **审核者**：Independent Subagent (`research`, `7e2338e7-66f4-4039-9e92-a9ec986d24ee`, 仅读冻结契约 + diff，未读前轮审计报告/决策/提交信息/完整源码)
> **冻结契约基线**：`93b60e66b4`（`docs/fixes/session-fix-compaction-progressive-recovery.md`、`docs/design/compaction-recovery/subplans/comprec-2-progressive-summary.md`、`AGENTS.md`）
> **被审实现范围**：`origin/dev..e63273e920` 实施 diff + `93b60e66b4..e63273e920` 修复文档回填 diff

## 总体结论

**PASS（❌ 0 Critical / ⚠️ 5 Warnings / ✅ 48 Verified Expectations）**

当前最终实现（`e63273e920`）与冻结契约高度一致：
1. `CompactionPart.{checkpoint, exhausted}` 的 14 个 Schema 字段及 `packages/sdk/js/src/v2/gen/types.gen.ts` 生成类型逐字符一致；零 SQLite 迁移。
2. 全部 11 项共享枚举/常量在 `summary-budget.ts` 单源导出（`COMPACTION_EXHAUSTED_REASONS` 直接派生自 `CompactionExhaustedReason.literals` 保证 Schema 同源），无重复硬编码。
3. `# Step P1:` 至 `# Step P9:`（含 `P7a`/`P7b`）共 10 个步骤锚点齐全、顺序准确、状态转换完备。
4. B1–B11 行为契约与 S1–S7 状态/时序契约（含 B3 物理上限 `hardLimit = model.limit.input || model.limit.context`、P5 全候选诊断与 `cap > 0`、P6 转段与 P8 完成日志、`planProgressiveChunk` 脏偏移越过已完成单元、隐藏失败 1 码元代理对不产出空 `[Assistant]: ` 标签、`P7a` 重置 `condensed = false`、中间段零 `summary: true` 写入、同指纹耗尽 0 调用短路、瞬时失败/中断保留断点）全部落地。
5. 6 项必选 PBT（seed `121084`、`numRuns: 200`，独立预言；PBT-3 严格字典序、PBT-4 非零随机 overhead）与 T1–T10 覆盖完整；既有 `summary-recovery-budget.test.ts` 与全部 8 项零修改禁区/冻结测试路径 diff 严格为空。

## ❌ Critical Issues

无（0 项）。

## ⚠️ Warnings (Round 2)

1. **W-1**：P5 below-target 兜底在非预检路径未施加 `candidateSize <= summaryBudget`（与 `expectations.md` B5 一致，与 §4.4.6 原句轻微偏差；至多 1 次单次尝试，处于 §8 上界内）。
2. **W-2**：`compaction.test.ts` `prune` 用例 6 处 `yield*\n` 断行格式噪声（语法合法，无运行影响）。
3. **W-3**：共享枚举使用位置元组解构/下标索引；P1/P5 诊断日志未带 `markerID`（仍满足单源导入与零正文安全）。
4. **W-4**：`docs/design/compaction-recovery/architecture.md` 对 P3 预检阈值仍写“超过已知预算”而非物理输入上限 `hardLimit`。
5. **W-5**：`expectations.md` B3/B10 单元格内 `||` 未转义影响 Markdown 表格对齐，及几处细目简略。

## ✅ Verified Expectations (48/48)

- **§1–§2 Schema 与 SDK（6/6）**：V-01..V-06（`CompactionCheckpoint` 7 字段、`CompactionExhausted` 5 字段、`CompactionExhaustedReason` 5 枚举、`packages/sdk/js/src/v2/gen/types.gen.ts` 同步、零 DB 迁移）。
- **§3 共享枚举与常量单源（4 组 / 11 项）**：V-07..V-10。
- **§4 流程步骤锚点（10/10）**：V-11（`# Step P1:`–`# Step P9:` 含 `P7a`/`P7b`）。
- **§5 行为契约 B1–B11（11/11）**：V-12..V-22。
- **§6 时序与状态契约 S1–S7（7/7）**：V-23..V-29。
- **§7 6 项必选 PBT 与既有保留（7/7）**：V-30..V-36。
- **§8 性能契约（4/4）**：V-37..V-40。
- **§9–§10 安全、禁区、跨实现一致性与风格（8/8）**：V-41..V-48（零 `else` / `any` / star import / aliased import / 嵌套 `yield*` / `globalThis` mock，全部禁区与冻结测试零 diff）。

## ⚠️ 需主 agent 补充上下文（Round 2，已由主 agent Path A 核销）

1. 实际命令执行证据（见 `expectations.md` Step 5 路径 A 独立复跑记录）。
2. `./packages/sdk/js/script/build.ts` 仅生成 `./src/v2/gen`（`build.ts:47-53`）且 `packages/client` `bun run generate` 零漂移（已实核）。
3. `compaction.ts` `Effect.onExit`（L999–L1016）中断仅写 `msg.finish = "error"`、不清除 `checkpoint` 且不写 `exhausted`（已实核）。


---

# Independent Contract Audit Report — `comprec-2-progressive-summary` (Round 3 Re-Audit, PR #123 Follow-Up)

> **轮次**：Round 3（2026-12-09，全新独立盲审）
> **审核者**：Independent Subagent (`research`, `27644a72-1677-4858-bfb3-1d5463093aa4`, 仅读冻结契约 + Round 3 diff，未读前轮审计报告/决策/提交信息/完整源码)
> **冻结契约基线**：`29d8acc65f`（`docs/fixes/session-fix-compaction-progressive-recovery.md` §4.4.1 / §6.2 / §7.1–§7.2、`docs/audits/comprec-2-progressive-summary/expectations.md`、`AGENTS.md`）
> **被审实现范围**：`29d8acc65f..040c1cca1b`（PR #123 失败回合留尾工具回放 + `restoration.test.ts` PBT 预言同步）

## 总体结论

**PASS（❌ 0 Critical / ⚠️ 3 Warnings / ✅ 11 Verified）**

## ❌ Critical Issues

无（0 项）。

## ⚠️ Warnings (Round 3)

1. **R3-W-1（文档白名单与 §6.5 回填漂移）**：提交 `040c1cca1b` 同步了 `packages/opencode/test/session/restoration.test.ts:1128-1190`（不触犯 SEC-1 生产禁区且在 B12 下完全自洽），但提交当时 `docs/fixes/session-fix-compaction-progressive-recovery.md` 的 §6.1 T10、§6.5 与 §7.1 白名单尚未同步更新。
2. **R3-W-2（`msg.info.summary` 防御性不对称提示，可选加固）**：`assistantFailed` 检查 `!msg.info.summary`，`assistantVisible` 的已执行工具放行分支未重复检查 `!msg.info.summary`；生产路径不可达（`filterCompacted` 的 `visibleSummary` 过滤带错摘要，且摘要请求传入 `tools: {}`），实现与 §4.4.1 逐字一致。
3. **R3-W-3（PBT-2 可选增强提示）**：PBT-2 已完整验证 `serializeUnits` 与 `MessageV2.toModelMessagesEffect` 的失败 `reasoning` 零泄漏与 `completed`/`error` 工具结果回放，未在 PBT 内部重复断言草稿 `text` 省略与 `assistantVisible` 等价式（该语义已由 `message-v2.test.ts:1076-1108` 确定性覆盖）。

## ✅ Verified Checklist (11/11)

- **B1**（`compaction.ts:82` `isHiddenFailedAssistant = MessageV2.assistantFailed` 保持隐藏失败摘要投影完整）
- **B12**（`message-v2.ts:137-158, 277-390` `abortedVisible` / `assistantFailed` / `assistantVisible` / `toModelMessagesEffect` `toolOnly` 投影与无工具失败隐藏）
- **C3**（全仓仅 3 处生产引用：`compaction.ts:82`、`message-v2.ts:277-278`、`restoration.ts:107`，双口径一致）
- **SEC-1**（全部保护文件零 diff；`message-v2.ts` 仅改动指定函数，`filterCompacted`/`isOriginal`/`latest` 零修改）
- **SEC-2..SEC-5**（原 DB 行零变更、零正文日志泄漏、无未授权回退、依赖方向合规）
- **T11**（`compaction.test.ts:4457-4554` 真实 `TestLLMServer` + `httpApiLayer` 在 `tail_turns: 1` 下验证留尾 `n: 2`、摘要前缀隔离、首条普通请求含匹配 `call_t11_completed` + `T11_UNIQUE_RESULT` 且无 `T11_PRIVATE_REASONING`）
- **T1/T2 调整**（`compaction.test.ts:3873-3962` 按 B12 改用无工具局部文本失败组做低 replay/高 summary 缩减对照，未削弱覆盖）
- **`message-v2.test.ts`**（`L1047-1110` 覆盖 `OutputLengthError`/`APIError`、`completed`/`error`、sibling `pending`/`running` 中断占位与无工具/仅 pending 隐藏）
- **PBT-2**（`pbt-compaction-progressive.test.ts:104-189` 独立预言覆盖 `serializeUnits` 与 `MessageV2.toModelMessagesEffect`）
- **`restoration.test.ts` 预言同步**（`040c1cca1b` `L1128-1190` 与 `restoration.ts:104-137` 去重语义完全自洽，无掩盖缺陷）
- **`AGENTS.md` 风格**（新增生产与测试代码零 `else` / `any` / star import / aliased import / `let` / `globalThis` mock，Effect Service 规范绑定）

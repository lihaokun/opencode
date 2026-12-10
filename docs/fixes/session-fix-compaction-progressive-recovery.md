# 修正方案与子计划设计：摘要输入超限的渐进分段恢复与失败回合治理

> **子计划 ID**：`comprec-2-progressive-summary`（延续 feature `compaction-recovery` 前缀 `comprec-`，继 `comprec-1-restoration` 之后第 2 个子计划）
> **关联文档**：
> - 本文档：`docs/fixes/session-fix-compaction-progressive-recovery.md`
> - 子计划索引：[comprec-2-progressive-summary.md](../design/compaction-recovery/subplans/comprec-2-progressive-summary.md)
> - Step 0 契约审计清单：[expectations.md](../audits/comprec-2-progressive-summary/expectations.md)
> **关联 Issue**：`Fixes #121`，`Fixes #84`（按维护者决议：本项目仅维护 V1 会话引擎，V2 `packages/core/src/session/compaction.ts` 与本项目无关、不在修复范围内且保持零修改）
> **代码核对基线**：`origin/dev` (`0007397f88`，压缩相关文件与事故核对基线 `ecd42ed064` 完全一致)
> **工作流分类（ccv-core §7 & §2.3）**：
> - **类型 3（接口/架构 + 算法逻辑缺陷）**：触发 §7.1 完整 8 部分修正方案 + §4.2.1 架构正确性论证 + §4.3 细化与逐函数正确性论证 + §6 v2 契约对照审核（Step 0 `expectations.md` 先于编码）。
> - **触及 §7.1 反模式警示（连续 3 次同模块补丁）**：本模块此前已连续落地 3 轮补丁——(1) `session-fix-summary-overflow-tail.md`（5%–25% 分档尾部搬移）、(2) `session-fix-summary-retained-count.md`（`Assistant.n` 原子保留条数 + `protected_from`）、(3) `runtime-fix-pr60-audit-convergence.md`（恢复块 headroom 封顶）——全部停留在“单次摘要请求 + 至多 25% 尾部搬移”范式内。按 §7.1 纪律，必须停下重新做系统级根因分析，而非继续打第 4 个局部补丁。
> **状态**：Step 0 已确认落盘（分支 `compaction-progressive-recovery`），待执行 agent（Codex）按附录 A 实施 Step 1–3，随后由主 agent 启动 Step 5 路径 A + 路径 B 独立盲审验收。

---

## 第一部分：现象与复现

### 1.1 现场现象与影响范围

- **可见症状**（Issue #121）：一个已稳定运行约两周、此前已完成 47 次成功压缩的长会话，在约 37 小时内连续出现 95 个 `finish=length` 的普通 assistant 回合后突然永久失去续行能力。普通对话输入在此期间仅从 ~666K 温和增长至 ~718K，未触及 ~845K 触发线；但第 48 次压缩触发后，首次摘要请求被 provider 以 `at least 1048577 input tokens` 拒绝。同一压缩标记（marker）在随后的 13 小时内先后失败 **6 次**，期间发往 provider 的分档缩短重试请求为 **0 次**。每次失败本轮即退出；用户每发一条新消息，运行循环再次拾取同一个未结算 marker，重复失败。
- **同类共性症状**（Issue #84 / #83）：即使无 `finish=length` 失败回合，只要历史前缀在序列化后（例如大量工具入参、长用户文本、普通长 reasoning、模型窗口元数据缺失 `limit.context === 0` 或旧版本遗留超大历史）超过单次摘要窗口，单次请求与至多 25% 的尾部搬移在数学上都无法把前缀压进窗口；失败摘要不结算 marker，后续用户输入或 worker 通知反复重入同一失败路径。
- **触发条件**：任一满足——(a) 主对话 replay 跳过但摘要序列化读入大量失败 reasoning；(b) 摘要前缀序列化后 > 摘要模型可用窗口的 1.33×（即 25% 尾部搬移也无法覆盖）；(c) `tail_turns === 0` 或 `cap` 严格限制了可搬移轮次，使全部候选缩减量低于当前分档目标 `target`；(d) 单条消息或单个字段（user text / tool input / reasoning）本身超过摘要窗口。
- **频次**：满足上述任一条件时 **100% 必现**，且一旦进入即形成跨轮次的持久化死锁（liveness trap）。

### 1.2 事故时间线（来自 Issue #121，基线 `ecd42ed064`）

| 现场时间 | 观察结果 |
| --- | --- |
| 11-20 至 12-05 08:59 | 此前共 47 次压缩全部成功。 |
| 12-05 08:59 至 12-06 22:16 | 约 37 小时未触发压缩。期间出现 95 个 `finish=length` 普通 assistant 回合；普通对话输入从 ~666K 增至 ~718K；历史增量包含约 9.43 MB `reasoning`、3.37 MB 工具内容、0.47 MB 文本。 |
| 12-06 22:16 | 普通回合 `isOverflow` 计数达 848,920（超过 ~845K 可用预算），创建 compaction marker。 |
| 12-06 22:33 至 12-07 11:16 | 首次摘要被拒。同一 marker 累计失败 6 次，provider 均返回 `at least 1048577 input tokens`，期间分档缩短重试请求数 = **0**。 |

### 1.3 精确出错代码路径（基线 `origin/dev`）

1. **普通回合写入 `OutputLengthError`**：
   `packages/opencode/src/session/processor.ts:567-574` —— `value.reason === "length"` 时设置 `ctx.assistantMessage.error = new SessionV1.OutputLengthError({}).toObject()` 并落库（连同完整的 `reasoning` part）。
2. **主对话 replay 静默跳过该失败回合**：
   `packages/opencode/src/session/message-v2.ts:137-144` —— `MessageV2.assistantVisible(msg)` 仅允许无 `error` 的 assistant（或含非 reasoning 可见 part 的 `AbortedError`），因此 95 个 `OutputLengthError` 回合及其 9.43 MB `reasoning` 在主对话中被完全跳过，主对话 `willOverflow` / `isOverflow` 长期保持安全值。
3. **摘要路径将其全部重新拉回并原样序列化**：
   - `packages/opencode/src/session/compaction.ts:404` 调用 `history.filter(MessageV2.isOriginal)`。
   - `packages/opencode/src/session/message-v2.ts:555-557` —— `isOriginal` 仅排除 `summary: true` 的 assistant，保留所有带 `error` 的普通 assistant。
   - `packages/opencode/src/session/compaction.ts:54-93`（尤其 `L69`）—— `serialize()` 将 `part.type === "reasoning"` 无裁剪、无上限地全部拼进 `[Assistant reasoning]: ...`，单条请求体积瞬间膨胀至 ~3.4M+ tokens。
4. **首次发送前无摘要 payload 预检**：
   - `packages/opencode/src/session/compaction.ts:442-447` 的 `select()` 只约束保留尾部，不约束摘要前缀 `head`。
   - `packages/opencode/src/session/compaction.ts:528-530` 直接执行 `summarize(original)`，直到被拒后才在 `L538` 首次计算 `originalSize`。
5. **溢出恢复阶段 0 次重试即放弃**：
   - `packages/llm/src/provider-error.ts:4-33` 未包含 `at least [\d,]+ input tokens` 匹配规则（若 provider 仅返回该句而无其他前缀，`attempt.result` 甚至不会成为 `"compact"`）。
   - `packages/opencode/src/session/compaction.ts:531` 要求 `head.length > 1 && cfg.compaction?.tail_turns !== 0`，单条巨型消息或 `tail_turns: 0` 直接跳过整个恢复分支。
   - `packages/opencode/src/session/summary-budget.ts:47-65` 中 `providerGap` 无法解析 `at least 1048577`，回退 `calibratedInput(originalSize, baseline) - budget` → 超大缺口直接将 `firstStage` 顶满到 **25%**。
   - `packages/opencode/src/session/compaction.ts:569-597` 仅按整组 `turns(historyForSummary)` 搬移且在 `start === 0` 时 `break`；当 `retained <= cap` 内所有候选的实测 `reduction < cursor.value.target`（25% 门槛）时，`L589` `if (reduction < cursor.value.target) { cursor = plan.next(undefined); continue }` 将**全部候选直接跳过**，发出 **0 次**重试即退出循环。
6. **退出后同一 marker 被无限重拾**：
   - `packages/opencode/src/session/compaction.ts:621-632` 写入 `finish: "error"` 的失败 summary 并返回 `"stop"`。
   - `packages/opencode/src/session/prompt.ts:1581` 退出运行循环。
   - `packages/opencode/src/session/message-v2.ts:559-560, 635, 686-693` —— `filterCompacted` 通过 `visibleSummary` 隐藏失败 summary，`MessageV2.latest()` 因而始终把未结算的旧 marker 收入 `tasks`，每来一条新用户消息便重复执行完全相同的失败路径。

### 1.4 最小复现用例（作为第六部分回归测试母本）

使用真实 V1 SQLite 会话存储 + 小窗口脚本化 provider（例如 `context: 12_000, output: 2_000` → `usable = 10_000`，provider 在实际输入 > 10_000 token 时以 HTTP 400 返回 `Prompt exceeds max length: at least 10001 input tokens`，≤ 10_000 时正常返回摘要文本）：

1. 创建一个会话并完成第 1 次成功压缩（建立基线摘要）。
2. 交替插入 8 轮“短用户输入（~40 chars）+ `finish = "length"` 且 `error = OutputLengthError` 且含 24_000 chars `reasoning` 的 assistant”（总计 ~192K chars ≈ 64K tokens > 6× 窗口；其中第 3 轮同时包含一个已完成的 `tool` 调用与结果）。
3. 检查主对话 `MessageV2.toModelMessagesEffect`：8 个失败 assistant 全部被 `assistantVisible` 跳过，主对话 payload 仍远低于 10_000 tokens。
4. 创建 compaction marker 并执行 `SessionCompaction.process`；随后在 marker 后再插入新用户消息重复触发。
5. **额外最小反例 B（无失败回合、纯超大历史）**：插入 10 轮普通用户+正常助手（总 ~40K tokens > 4× 窗口），或 1 条 45K-char 单用户消息，配置 `tail_turns: 2` 或 `tail_turns: 0`，触发压缩。

### 1.5 预期行为 vs 实际行为

| 维度 | 当前实际行为（缺陷） | 修复后预期行为 |
| --- | --- | --- |
| 失败回合 `reasoning` | 95 轮失败 reasoning 原样序列化进摘要请求，输入膨胀数倍 | 隐藏失败回合省略 `reasoning`、保留全部 `tool` 调用与结果、封顶局部 `text` 并折叠连续空失败；原 DB 记录零破坏 |
| 摘要超窗 / 候选低于 25% 档位 / `tail_turns: 0` / 单字段超窗 | 盲发超大单次请求；0 次分档重试即写失败摘要退出 | 发送前预检；先在有界范围内尝试尾部搬移；单次装不下则自动切入**有界渐进分段折叠**（含单字段 UTF-16 安全切分与持久化 checkpoint），最终成功结算并续行 |
| 恢复中断 / 重启 / 晚到输入 | 无中间进度；重启从头失败 | 每完成一个中间段立即落盘 `CompactionPart.checkpoint`（绝不写 `summary: true, finish: "stop"`）；重启从断点续传；保留原文与晚到输入按原 ID 和顺序投影 |
| 持续不可恢复（provider 恒拒或必保区超窗） | 每次新用户消息重复拾取同一 marker 盲发相同超大请求（6 次/17 次） | 有界退避收缩后落盘 `CompactionPart.exhausted`（含环境指纹）；同指纹下新消息零 provider 调用短路并报可操作诊断；切换更大窗口模型或更新配置时指纹变化自动解除并恢复 |
| 诊断可观测性 | 无法从日志判断为何发出 0 次重试 | 输出结构化零内容诊断（预算、首发估值、缺口来源、各候选边界/verdict、分段进度、耗尽原因），绝不记录用户或 reasoning 正文 |

---

## 第二部分：根因分析（为何最近 PR 未能生效）

### 2.1 症状与根因区分

- **表层症状**：同一 marker 失败 6 次；日志里看不到分档重试请求；会话卡死。
- **真正根因（5 个串联结构性缺陷，任一未修都会导致同类死锁复发）**：

| # | 根因 | 为何上次 PR（#60）未能覆盖它 |
| --- | --- | --- |
| **R1** | **主对话与摘要路径对失败回合的投影不对称** | 上次 PR 未修改 `serialize()` 与 `isOriginal` 的边界。`OutputLengthError` 在主对话被 `assistantVisible` 隐藏，却在摘要路径把无结论的 9.43 MB `reasoning` 全量灌入，导致普通请求永不触发预警而摘要瞬间超窗 3–4 倍。 |
| **R2** | **“单次请求 + ≤25% 尾部搬移”存在数学不可达边界** | 上次 PR 的核心假设是“把至多 25% 的近期整组移入尾部即可让剩余前缀落入摘要窗口”。当 `headSize > 1.33 × summaryBudget`（如 3.4M vs 845K）、或 `tail_turns === 0`、或单条消息 > `summaryBudget` 时，**不存在任何合法单次请求解**。 |
| **R3** | **25% 档位悬崖 + 旧测试锁死了“不达标就 0 重试”** | 上次 PR 的 `recoveryBoundaries` 与 `compaction.ts:589`（及 `summary-recovery-budget.test.ts:101-137`、`compaction.test.ts:1134-1137` 的 `cap-below-target` / `retention-disabled`）显式规定：只要候选缩减量 `reduction < target`（超大缺口直接顶满 25%），就跳过 provider 调用直至退出。结果在缺口大但尾部受 `cap`/`tail_turns` 约束的现场，**0 次重试反而完全“符合”了旧代码和旧测试的预期**！ |
| **R4** | **缺少发送前摘要 payload 预检与 `at least N input tokens` 分类/下界感知** | `compaction.ts:528-530` 未先测 `originalSize <= summaryBudget`，直接盲发必然失败的超大请求；`provider-error.ts` 缺少对 `at least N input tokens` 溢出文案的兜底匹配；无结构化诊断日志，事后无法定位究竟哪一步挡住了迁移。 |
| **R5** | **失败耗尽状态未持久化，未结算 marker 构成跨轮次重入陷阱** | 上次 PR 明确将“跨进程/跨轮次失败尝试预算”排除在范围外（见 `session-fix-summary-overflow-tail.md` §5：“跨进程的失败尝试预算不在本次范围”）。结果 `filterCompacted` 隐藏失败摘要、`latest()` 持续重拾旧 marker，每条新消息都会把同一份已知必败请求再发一遍。 |

### 2.2 是否绕过根因？

**否。** 本方案在根因层面一次性消除全部 5 个缺陷（R1–R5），不使用临时 workaround，也不破坏原始会话存储或既有正常路径。

---

## 第三部分：参考实现对照（算法类 Bug 必做）

本修复对照三份权威参考实现，使用同一组 #121 构造输入（摘要窗口 845K，95 轮 `finish=length` 失败回合总计 3.4M 摘要 tokens，尾部 `cap = 211K`，单条超大字段 1.2M tokens）逐项核对执行差异：

| 对比维度 | 参考实现 A：前序方案 (`origin/dev` `ecd42ed064`, `session-fix-summary-overflow-tail.md`) | 参考实现 B：本库 V2 压缩 (`origin/dev` `packages/core/src/session/compaction.ts:52-258`) | 参考实现 C：ZCode 选区与压缩 (`zai-org/ZCode@fec975905a`, `compact.ts:335-371` & `compact-selection.ts:231-267`) | 本方案 (`comprec-2-progressive-summary`) |
| --- | --- | --- | --- | --- |
| 失败回合 `reasoning` | `serialize` 无条件写入全量 `reasoning` → 3.4M tokens | `L119` 同样无条件写入全量 `reasoning`（V2 不在本项目范围内，仅作参考对照） | 只对有效消息序列构造摘要，不把被隐藏的失败草稿全量回灌 | `isHiddenFailedAssistant` 省略 `reasoning`、保留全部 `tool`、封顶局部 `text`、折叠连续空失败 |
| 发送前预检 | 无，盲发 3.4M 请求 | `L217` `if (Token.estimate(summaryPrompt) > context - summaryOutput) return false`（仅放弃，不恢复） | 按实测基准 + 增量估算并按组覆盖缺口 | 预检 `originalSize > summaryBudget`；跳过必败首发，直接进入尾部搬移判定或渐进分段 |
| 多轮迭代折叠能力 | **无**（仅单次请求 + ≤25% 尾部搬移） | 已有 `buildPrompt({ previousSummary, context })` + `<prior-summary>` + `SUMMARY_UPDATE_INSTRUCTIONS` 语义，但未循环分段 | 单窗口内按组移动，不含单字段切分 | **复用 `buildPrompt` 滚动折叠契约**，逐段把 `head` 折叠为有界请求，单字段超窗按 UTF-16 安全边界切分 |
| 断点持久与原子结算 | 仅单次 `msg.n` 原子结算，无中间 checkpoint | 无持久化 checkpoint | 无中间 checkpoint | 中间段走纯 `llm.stream` + 落盘 `CompactionPart.checkpoint`（绝不写 `summary: true, finish: "stop"`）；终段走 `SessionProcessor` 原子写 `msg.n + finish: "stop"` |
| 重复失败防护 | 无持久化耗尽状态，每条新消息重发 | 返回 `false` 后由上层循环处理 | 无跨轮次持久化耗尽指纹 | 落盘 `CompactionPart.exhausted`（含环境指纹）；同指纹短路 0 调用，换模型/改配自动解除 |

**同输入逐步执行差异（确认根因）**：
- 输入：`summaryBudget = 845K`，`cap = 211K`，95 轮 `finish=length`（仅 `reasoning` 占 3.0M tokens，有效内容 400K tokens）+ 1 条 1.2M-token 普通用户消息。
- **参考 A (`origin/dev`)**：
  1. 组装 4.6M-token 单次请求 → 盲发 → 被拒 `at least 1048577 input tokens`。
  2. `gap` 回退本地校准 ~3.75M → `firstStage` 封顶 25% (`target = 211K`)。
  3. 搬移尾部受 `cap` / 整组 / `start === 0` 限制，全部候选被跳过或依然超窗 → 发出 0 次重试 → 写失败 summary 退出 → 下条消息重复第 1 步。
- **本方案**：
  1. `serializeMessages` 省略 95 轮失败 `reasoning`（保留工具调用并折叠空失败），总摘要输入从 4.6M 骤降至 1.6M（无 1.2M 单消息时仅 400K，单次即成功！）。
  2. 若仍有 1.2M 超大单消息：`originalSize (1.6M) > summaryBudget (845K)` 预检命中 → 跳过必败首发 → 进入渐进分段折叠（`effectiveBudget = floor(845K × 0.85) = 718K`）。
  3. 第 1–2 段对 1.2M 单消息按 UTF-16 安全边界切分并逐段折叠，每段完成即持久化 `CompactionPart.checkpoint`；第 3 段（终段）通过 `SessionProcessor` 原子落库 `msg.n` + `finish = "stop"`，清除 `checkpoint`，触发 `SessionRestoration.apply` 一次并续行。

差异点与第二部分根因 R1–R5 一一吻合。

---

## 第四部分：修复方案与子计划设计（`comprec-2-progressive-summary`）

### 4.0 剃刀原则与最小可信计算基（TCB）（ccv-core §1.1）

**剃刀选择与适用范围**：
- **为何不在 SQLite 新增表或列**：`CompactionPart` 已以 JSON 存储在 `part.data`，通过向 `packages/schema/src/v1/session.ts` 的 `CompactionPart` 追加两个可选字段 `checkpoint` 与 `exhausted`，实现零 DB 迁移、天然向后兼容（旧版本忽略未知键、旧数据解码自动为 `undefined`），且天然跟随 `Session.fork` 与消息生命周期。
- **为何中间段不复用 `SessionProcessor`**：`SessionProcessor.process()` 会向数据库写入 `summary: true` 且 `finish: "stop"` 的 assistant 行；若在第 1 段写入该行后进程崩溃，`MessageV2.filterCompacted` 会把残缺的第 1 段误判为“已完成的全量压缩结算”，永久静默截断第 2..m 段历史！因此中间段**必须**直接消费 `llm.stream(stream)`（零 `summary: true` 行写入），仅把滚动摘要落盘到 `CompactionPart.checkpoint`；只有**终段**（或单次快路径）才经 `SessionProcessor` 原子结算 `msg.n` + `finish: "stop"`。
- **为何以 `last_char_offset`（UTF-16 码元偏移）替代 `(part_index, part_total)` 作为单消息切分断点**：单消息在重试收缩时 `effectiveBudget` 会减半，依赖总片数 `part_total` 的索引会在收缩或重启后漂移；`last_char_offset` 直接锚定原序列化文本的 UTF-16 码元下标，在任意预算收缩或跨进程重启下都精确无损、无重叠、无遗漏。
- **范围边界（仅修 V1）**：按维护者明确决策，本次子计划仅覆盖本项目实际使用的 V1 会话引擎（`packages/opencode`）及其共享底层（`packages/llm/src/provider-error.ts`、`packages/schema/src/v1/session.ts`、`packages/client` 生成物）。V2（`packages/core/src/session/compaction.ts`）与本项目无关，保持零修改，不纳入后续跟踪。

**最小可信计算基（TCB）**：
每条交付保证明确列出可信组件与外部前提：
1. **数据无损与原子结算保证**：信任 SQLite 单行 `updatePart` / `updateMessage` 的持久性（已有 `Session.Service`），以及 `MessageV2.filterCompacted` 仅认 `summary && finish && !error` 的既有语义；**不**信任模型一定遵守 token 估算精度（任何低估都由 provider 溢出响应触发自适应减半兜底）。
2. **终止性与有界性保证**：完全由纯函数数学变体（lexicographic measure + 硬上限常量）保证，**不**依赖外部 provider 的理性或可用性——即使 provider 持续拒绝任意长度输入，也在有限步内收敛至 `exhausted`。
3. **无静默数据丢失保证**：信任 `MessageV2.isOriginal` 与 `Session.Service` 不会主动删除历史消息；本子计划只读历史消息并在视图/序列化层投影，对原消息与原 part 零破坏。

---

### 4.1 数据结构规约（ccv-core §3.1）

#### 4.1.1 跨模块共享 Schema 扩展（`packages/schema/src/v1/session.ts`）

> 变更后**必须**按 `AGENTS.md` 在 `packages/client` 执行 `bun run generate` 同步生成物（禁止手改 `src/generated` / `src/generated-effect`）；若 `packages/sdk/js` 暴露该类型，同步确认是否需运行 `./packages/sdk/js/script/build.ts`。

```text
数据结构：CompactionCheckpoint（嵌入 CompactionPart.checkpoint，可选）

字段：
  - head_end_message_id: MessageID — 锁定本次渐进折叠前缀 head 的最后一条原消息 ID（head[head.length - 1].info.id）
  - last_message_id: MessageID — 已完成（或部分完成）折叠的最近一条原消息 ID
  - last_char_offset: NonNegativeInt（可选）— 若 last_message_id 仅部分折叠，记录下一次续切起点的 UTF-16 码元下标；整条已折完时省略（undefined）
  - summary: string — 截至当前断点产出的滚动摘要正文（非空）
  - chunks_completed: NonNegativeInt — 已成功完成的中间段计数（>= 1）
  - effective_budget: NonNegativeInt（可选）— 最近一次成功/自适应收缩后的有效单段输入预算（tokens）
  - updated: NonNegativeInt — 落盘时间戳（epoch ms）

类型不变量（Type Invariants）：
  - chunks_completed >= 1 ∧ summary.trim().length > 0
  - 若 last_char_offset !== undefined，则 last_char_offset > 0 且 last_char_offset 不落在 UTF-16 高低代理对中间
  - 在对应 marker 的 historyForSummary 中，idx(last_message_id) <= idx(head_end_message_id)；且未达到 head 末尾（至少还剩一条未折消息或未折完后缀，因为终段不写 checkpoint 而直接原子结算 msg）

生命周期：
  - 创建：第 1 个中间段（!isFinalChunk）流式成功完成后由 SessionCompaction 写入 CompactionPart
  - 修改：后续每个中间段成功后原子覆写更新；若遇到滚动摘要再浓缩成功则更新 summary 与 updated
  - 删除/清理：终段成功结算 msg.finish = "stop" 后清空为 undefined；Session.fork 截断于断点之前时清空为 undefined；重启校验失效时清空并重算

跨模块共享性：跨模块共享
  - 生产者：packages/opencode/src/session/compaction.ts
  - 消费者：packages/opencode/src/session/compaction.ts（续传）、packages/opencode/src/session/session.ts（fork ID 重映射）、packages/client 生成类型
```

```text
数据结构：CompactionExhausted（嵌入 CompactionPart.exhausted，可选）

字段：
  - attempts: NonNegativeInt — 当前指纹下累计触发耗尽/短路的次数（>= 1）
  - reason: CompactionExhaustedReason — 共享枚举：
      "mandatory-overflow" | "missing-anchor" | "no-progress" | "budget-unshrinkable" | "chunk-limit"
  - fingerprint: string — 决定性的环境与配置指纹（覆盖 markerID、摘要模型与预算、主模型与可用窗口、tail 配置、当前 checkpoint 游标）
  - message: string — 面向用户的可操作诊断说明（严禁含用户正文或 reasoning 片段）
  - updated: NonNegativeInt — 落盘时间戳（epoch ms）

类型不变量（Type Invariants）：
  - attempts >= 1 ∧ fingerprint.length > 0 ∧ message.length > 0
  - 仅用于确定性输入/预算/无进展耗尽；严禁用于瞬时网络/5xx/用户中断（以保证服务恢复后自动续传）

生命周期：
  - 创建：本次压缩因上述 5 类原因之一耗尽退出时写入 CompactionPart（保留已有的 checkpoint）
  - 修改：同指纹再次进入时仅递增 attempts 与 updated 并短路（零 provider 调用）
  - 删除/清理：当新指纹与已存 fingerprint 不一致（如换用更大窗口模型、修改 compaction 模型/窗口配置）时清空；终段成功结算后清空；Session.fork 复制时清空

跨模块共享性：跨模块共享
  - 生产者：packages/opencode/src/session/compaction.ts
  - 消费者：packages/opencode/src/session/compaction.ts（短路与解除）、packages/opencode/src/session/session.ts（fork 清理）、packages/client 生成类型
```

#### 4.1.2 共享常量与枚举单源定义（`packages/opencode/src/session/summary-budget.ts`）

按 `ccv-core §6.4` 硬约束，下列枚举与常量**仅在 `packages/opencode/src/session/summary-budget.ts` 定义并导出**，所有实现与测试必须 `import` 引用，禁止重复硬编码：

| 导出符号 | 值 / 类型 | 语义 |
| --- | --- | --- |
| `COMPACTION_EXHAUSTED_REASONS` | `["mandatory-overflow", "missing-anchor", "no-progress", "budget-unshrinkable", "chunk-limit"] as const` | `CompactionExhausted.reason` 枚举集合（与 `packages/schema` 同步检查） |
| `COMPACTION_RECOVERY_MODES` | `["single-shot", "tail-shift", "progressive-chunked", "exhausted"] as const` | 诊断日志的恢复模式枚举 |
| `COMPACTION_CANDIDATE_VERDICTS` | `["selected", "below-target", "replay-over-cap", "no-shrink", "skipped-tail-disabled", "skipped-single-message"] as const` | 尾部搬移候选判定枚举 |
| `FAILED_ASSISTANT_TEXT_MAX_CHARS` | `2_000` | 隐藏失败 assistant 局部 `text` part 的最大保留 UTF-16 长度 |
| `PROGRESSIVE_CHUNK_SAFETY_RATIO` | `0.85` | 已知窗口时渐进分段的初始安全预算系数（预留 15% 应对 tokenizer 偏差） |
| `UNKNOWN_BUDGET_INITIAL_CHUNK_TOKENS` | `16_384` | `model.limit.context === 0`（窗口未知）且首发溢出时的初始分段目标 |
| `MIN_CHUNK_BUDGET_TOKENS` | `256` | 自适应减半的下限预算；再减无法满足时判定 `no-progress` |
| `MIN_CHUNK_CONTENT_TOKENS` | `128` | 扣除模板/系统/`<prior-summary>` 固定开销后，单段至少需容纳的新内容估算预算 |
| `CHUNK_SHRINK_FACTOR` | `0.5` | provider 溢出拒绝某段时的乘性减半系数 |
| `MAX_OVERFLOW_SHRINKS_PER_CHUNK` | `8` | 同一游标位置上允许连续因溢出收缩的最大次数 |
| `MAX_TOTAL_CHUNKS_PER_MARKER` | `256` | 单个 marker 累计允许的分段硬上限（防意外不收敛循环） |

---

### 4.2 核心流程（`# Step P1:` – `# Step P9:`）与接口规约（ccv-core §3.3）

```mermaid
flowchart TD
  P1["P1: 上下文解析与 exhausted 指纹门禁"] -->|"同指纹已耗尽 (0 provider 调用)"| STOP_SHORT["发可操作 Error 事件 -> return stop"]
  P1 -->|"room <= 0 或 anchor 缺失"| P9["P9: 写 exhausted + 失败 summary + Error -> stop"]
  P1 -->|"指纹变化 (清理旧 exhausted) 或正常进入"| P2["P2: 选初始 head / 校验并加载 checkpoint"]
  P2 -->|"存在有效 checkpoint"| P6["P6: 渐进分段折叠主循环"]
  P2 -->|"无 checkpoint"| P3["P3: 失败回合规则序列化 + 首发 payload 预检"]
  P3 -->|"hardLimit <= 0 或 originalSize <= hardLimit"| P4["P4: 单次快路径 (SessionProcessor)"]
  P3 -->|"hardLimit > 0 且 originalSize > hardLimit (跳过必败首发)"| P5["P5: 有界尾部搬移恢复 (5%-25% + 诊断)"]
  P4 -->|"成功"| P8["P8: 清理状态 + autocontinue + Compacted -> continue"]
  P4 -->|"非溢出错误"| STOP_ERR["保留状态 -> return stop"]
  P4 -->|"ContextOverflowError"| P5
  P5 -->|"某缩短候选成功"| P8
  P5 -->|"非溢出错误"| STOP_ERR
  P5 -->|"全部候选超限 / below-target / tail_turns=0 / 单消息超窗"| P6
  P6 -->|"非终段 (!isFinalChunk)"| P7A["P7a: 纯 llm.stream 执行中间段 -> 落盘 checkpoint"]
  P7A -->|"溢出 -> 减半收缩 (<=8次)"| P6
  P7A -->|"成功 -> 推进游标并写 checkpoint"| P6
  P7A -->|"瞬时非溢出错误 (保留 checkpoint, 不写 exhausted)"| STOP_ERR
  P6 -->|"终段 (isFinalChunk)"| P7B["P7b: SessionProcessor 原子结算 msg.n + finish=stop"]
  P7B -->|"溢出 -> 减半收缩拆分终段"| P6
  P7B -->|"成功"| P8
  P7B -->|"瞬时非溢出错误 (保留 checkpoint, 不写 exhausted)"| STOP_ERR
  P6 -->|"no-progress / budget-unshrinkable / chunk-limit"| P9
```

**接口规约（ccv-core §3.3）**：

1. **接口 `prompt.ts` → `SessionCompaction.process`**（对外签名保持零破坏）：
   - 输入：`{ parentID, messages, sessionID, auto, overflow? }`
   - 输出：`Effect.Effect<"continue" | "stop">`
   - 调用方责任：`parentID` 指向包含 `CompactionPart` 的用户消息；返回 `"continue"` 后调用 `SessionRestoration.apply` 恰一次（既有 `prompt.ts:1572` 不变）。
   - 被调用方责任：仅在完整历史（含最后一段）成功摘要后写入 `summary: true, finish: "stop", n` 并返回 `"continue"`；未结算或耗尽时绝不写 `finish: "stop"`；同指纹已耗尽时零 provider 调用直接返回 `"stop"`。

2. **接口 `SessionCompaction` → `summary-budget.ts`（纯算法子模块）**：
   - 输入：消息数组 / 文本 / 预算 / 游标 / 溢出错误文案。
   - 输出：确定性序列化文本、UTF-16 安全切片、缺口与下界估值、候选边界与诊断结构体、指纹字符串。
   - 协议约定：全部为**纯函数**（无 IO、无全局可变状态、可独立单元测试与 fast-check PBT）。

3. **接口 `SessionCompaction` → `LLM.Service`（中间段流式调用）**：
   - 输入：经 `llm.preparePayload` 准备好的 `LLM.StreamInput`（`tools: {}`，`messages: [user(chunkPrompt)]`）。
   - 输出：经 `runIntermediateChunk` 归约的判别联合：`{ status: "ok", text, usage } | { status: "overflow", error } | { status: "error", error }`。
   - 协议约定：消费 `llm.stream(stream)` 事件（`text-delta`、`step-finish`、`provider-error`、流错误）；通过与 `SessionProcessor` 相同的 `MessageV2.fromError` + `SessionV1.ContextOverflowError.isInstance` 分类溢出；**绝不**写 `SessionV1.Assistant` 消息行。

---

### 4.3 架构正确性论证（ccv-core §4.2.1）

**目标清单（来自 Issue #121 & #84）**：
- **G1 消除失败回合单边膨胀**：隐藏失败回合的 `reasoning` 不再膨胀摘要请求，同时无损保留原始记录与已执行工具调用/结果。
- **G2 任意有界输入尺寸可恢复**：只要模型/网关能接受至少 `MIN_CHUNK_BUDGET_TOKENS` 的有效摘要请求，无论历史多长、单个字段多大、`tail_turns` 是否为 0，都能在有限步骤内完成折叠并恢复会话续行。
- **G3 断点可续与原子结算**：中间段崩溃/中断/重启不丢已完成进度，且绝不把残缺中间段误结算为完整压缩边界；晚到用户消息与保留原文按原 ID 与顺序投影。
- **G4 不可恢复场景有界终止且禁重入**：持续拒绝或必保区超窗时在有限步内停机并持久化 `exhausted`；同环境下新消息/重启不再重发同一失败请求，切换更大模型/配置时自动解除恢复。
- **G5 可观测零泄漏诊断**：一次失败即可从结构化日志明确归因（预检、缺口来源、每个候选判定、分段进度、耗尽原因），且零正文泄漏。
- **G6 既有正常/轻度超窗契约零退化**：正常压缩、`recover`/`sample`/`foreign-sample`/`no-sample` 分档重试、`SessionRestoration` 触发与去重、`Session.fork` ID 一致性全部保持。

**goal → 模块映射**：
- G1 → `summary-budget.ts`（`isHiddenFailedAssistant` / `serializeMessages`）+ `compaction.ts`（`# Step P3:`）
- G2 → `packages/llm/src/provider-error.ts`（溢出分类）+ `summary-budget.ts`（`providerInputFloor` / `splitOversizedText` / `planProgressiveChunk`）+ `compaction.ts`（`# Step P3:`/`P5:`/`P6:`/`P7a:`/`P7b:`）
- G3 → `packages/schema/src/v1/session.ts`（`CompactionCheckpoint`）+ `compaction.ts`（`# Step P2:`/`P7a:`/`P7b:`/`P8:`）+ `session.ts`（`Session.fork` 映射）
- G4 → `packages/schema/src/v1/session.ts`（`CompactionExhausted`）+ `compaction.ts`（`# Step P1:`/`P9:`）+ `summary-budget.ts`（指纹构造与收缩上限常量）
- G5 → `compaction.ts`（全链路结构化日志字段，引用 `summary-budget.ts` 共享枚举）
- G6 → `compaction.ts`（`# Step P3:` 未超预检走 `P4:`；`# Step P5:` 先跑 `recoveryBoundaries` 再降级 `P6:`；`prune()` 跳过失败摘要）

**模块协作论证**：
- **G2 成立论证**：设有效历史前缀为有限序列 `head[0..H-1]`，每个元素序列化后为有限 UTF-16 串 `u_i`。若单次（`P4`）或尾部搬移（`P5`）均未成功，控制进入 `P6`。`P6` 中 `planProgressiveChunk` 保证每次仅在 `availableForContent >= MIN_CHUNK_CONTENT_TOKENS` 时切出非空切片（`Δ > 0`），并在 `preparePayload` 上实测 `<= effectiveBudget`。若 provider 接受，游标 `(msgIndex, charOffset)` 严格单调前进并落盘 checkpoint；若 provider 溢出拒绝，则 `effectiveBudget` 严格乘性减半（至多 `MAX_OVERFLOW_SHRINKS_PER_CHUNK` 次，下界 `MIN_CHUNK_BUDGET_TOKENS`）。因模型接受任意 `<= B_model`（且 `B_model >= MIN_CHUNK_BUDGET_TOKENS + overhead`）的请求，减半必在 `<= ceil(log2(initialBudget / B_model))` 步内落入可接受区间并推进游标，至多有限步到达终段并由 `P7b` 原子结算 ⇒ G2 成立。
- **G3 成立论证**：`P7a` 仅写 `CompactionPart.checkpoint` 不写 `summary: true` 行，`filterCompacted` 仅认 `summary && finish && !error` ⇒ 任意中间崩溃点重新投影时 marker 仍未结算，所有原始历史完好；下次进入 `P2` 校验 `checkpoint.head_end_message_id` 与 `last_message_id`/`last_char_offset` 后直接续传，直至 `P7b` 一次原子写入 `msg.n + finish: "stop"` ⇒ G3 成立。
- **G4 成立论证**：对任意持续拒绝的 provider，同一游标最多经历 `MAX_OVERFLOW_SHRINKS_PER_CHUNK` 次减半后触发 `no-progress` 进入 `P9`，落盘 `CompactionExhausted(fingerprint)`；同环境下后续消息/重启在 `P1` 命中同指纹直接返回 `"stop"`（0 provider 调用）；换模型/改配置改变 `fingerprint` 并在 `P1` 清理旧 `exhausted` ⇒ G4 成立。

**关键假设（显式声明）**：
- **H1（单行持久化原子性）**：`session.updatePart` 与 `session.updateMessage` 在 SQLite 上单行写入原子且持久（来源：已有 `Session.Service`）。
- **H2（同一会话串行压缩）**：V1 `SessionPrompt` 循环对同一 session 串行执行 `compaction.process`（来源：`prompt.ts` 现有锁/单循环约定）。
- **H3（溢出错误可识别）**：provider 对输入超限返回的错误文案满足 `packages/llm/src/provider-error.ts` 的 `isContextOverflow`（或 HTTP 400/413 无正文）。
- **H4（摘要输出有界性）**：正常工作的摘要模型在收到 `<template>` 指令后生成的单段摘要长度小于有效输入窗口，从而滚动折叠后仍保留 `>= MIN_CHUNK_CONTENT_TOKENS` 的新内容空间；若模型违反此假设导致摘要不断膨胀，由再浓缩一次 + `budget-unshrinkable` 显式停机兜底，不死循环。
- **H5（模型元数据可靠性）**：`model.limit.context > 0` 时作为初始上界参考，但**不**假定其与本地 `chars/3` 估算完全精确（低估由 provider 溢出 + `CHUNK_SHRINK_FACTOR` 自适应修正；`limit.context === 0` 时由 `UNKNOWN_BUDGET_INITIAL_CHUNK_TOKENS` 兜底）。
- **H6（原消息顺序与 ID 稳定性）**：marker 之前的 `historyForSummary` 在未结算期间不被修改或重排，从而 `checkpoint.head_end_message_id` 与 `last_message_id` 在重启后稳定对应同一前缀。

**模块级不变量（Multi-Module Invariants）与 Preservation 论证**：
- **I1（原历史零破坏）**：压缩全过程（无论成功、中断或耗尽）绝不删除或修改 `history` 中原始 user/assistant 消息及其 parts（`prune` 仅在显式开启时按既有规则标记 `time.compacted`，且不再被失败摘要截断）。
- **I2（结算原子性）**：`summary: true && finish === "stop" && !error` 的 assistant 记录仅在整段 `head`（含全部切片）折叠完毕的终段写入恰一次，且与正确 `msg.n = mandatory.length + historyForSummary.length - head.length` 同次落库。
- **I3（单消息切分无损且 UTF-16 安全）**：对任意非空字符串 `s` 和任意 `maxChars >= 2`，`splitOversizedText(s, maxChars)` 满足 `parts.join("") === s`，无空串，且任何切点都不拆分 UTF-16 代理对（`0xD800..0xDBFF` 后接 `0xDC00..0xDFFF`）。
- **I4（严格单调终止）**：渐进循环中，每次 provider 调用后要么 `(head.length - msgIndex, remainingChars)` 严格字典序减小，要么同一游标上的 `(effectiveBudget, MAX_OVERFLOW_SHRINKS_PER_CHUNK - shrinks)` 严格减小；总分段数受 `MAX_TOTAL_CHUNKS_PER_MARKER` 封顶。
- **I5（耗尽短路幂等与换配可恢复）**：当 `CompactionPart.exhausted.fingerprint === currentFingerprint` 时，`processCompaction` 发出 0 次 provider 请求、新增 0 条 assistant 记录并返回 `"stop"`；当且仅当指纹变化（模型/预算/配置变更）时清除 `exhausted` 并重入恢复。
- **I6（诊断零正文泄漏）**：本子计划新增的所有 `Effect.log*` 字段与 `CompactionExhausted.message` 仅包含 ID、枚举、数值、计数，绝不包含用户文本、工具输出或 assistant `reasoning` 原文。

*Preservation 论证*：I1 由只读 `history` 与 `structuredClone` 维持；I2 由 `P7a`（不接触 `SessionProcessor` 与 `msg`）与 `P7b`（仅 `isFinalChunk` 调 `summarize`）分离维持；I3 由纯函数 `splitOversizedText` 边界调整维持并由 PBT-2 验证；I4 由 `P6` 显式游标推进与减半守卫维持并由 PBT-3/4 验证；I5 由 `P1` 入口门禁与 `P9` 指纹落盘维持并由 PBT-5 验证；I6 由固定结构化字段白名单与测试断言维持。

---

### 4.4 非平凡函数细化设计与正确性论证（ccv-core §4.3.1 / §4.3.2 / §4.3.3）

> 复用点：复用 `@opencode-ai/core/session/compaction` 的 `buildPrompt`（已含 `<prior-summary>` 与 `SUMMARY_UPDATE_INSTRUCTIONS`）、`@opencode-ai/core/session/tool-result-projection` 的 `summarizeToolText`/`summarizeToolError`/`appendMissingOutputPaths`/`formatExitCodeLine`、`MessageV2.assistantVisible`/`isOriginal`/`fromError`、`SessionCompaction` 既有 `select`/`preparePayload`/`SessionProcessor`。
> 错误处理策略：溢出错误（`SessionV1.ContextOverflowError.isInstance`）转化为控制流状态（`"compact"` / `"overflow"`）驱动降级与收缩；非溢出错误保留既有 checkpoint、不写 `exhausted`、经 `Session.Event.Error` 报告后返回 `"stop"`；中断（`Cause.hasInterruptsOnly`）保留 checkpoint、结算当前 `msg` 为 aborted，不写 `exhausted`。

#### 4.4.1 `assistantFailed` / `assistantVisible` / `toModelMessagesEffect` & `serializeUnits`（`packages/opencode/src/session/message-v2.ts` & `packages/opencode/src/session/compaction.ts`）

> **PR #123 Review 补充（2026-12-09，经维护者确认开放 `message-v2.ts` 定点改动）**：当 `tail_turns >= 1`（或默认尾部保留）把最近一轮“含已完成工具调用、随后 `finish=length / OutputLengthError` 结束”的 assistant 留在尾部时，该工具结果既不进摘要前缀，又会被原 `assistantVisible` 整条跳过，导致续行模型看不到已完成工具结果而可能重复执行。须在 `message-v2.ts` 根治（不触碰 `filterCompacted`/`isOriginal`/`latest`）。

- **签名**：
  - `MessageV2.assistantFailed(msg: WithParts): boolean`（`packages/opencode/src/session/message-v2.ts`）：`msg.info.role === "assistant" && !msg.info.summary && Boolean(msg.info.error) && !abortedVisible(msg)`，其中 `abortedVisible(msg)` 为既有 `AbortedError && parts.some(p => p.type !== "step-start" && p.type !== "reasoning")` 判定。
  - `MessageV2.assistantVisible(msg: WithParts): boolean`（`packages/opencode/src/session/message-v2.ts`）：正常 assistant (`!error`)、或 `abortedVisible(msg)`、或含已执行工具证据的带错 assistant（`parts.some(p => p.type === "tool" && (p.state.status === "completed" || p.state.status === "error"))`）返回 `true`；其余（如纯 `reasoning`/残缺 `text` 的 `OutputLengthError` / `APIError`）保持返回 `false`。
  - `MessageV2.toModelMessagesEffect`（`packages/opencode/src/session/message-v2.ts`）：对满足 `assistantVisible(msg) && assistantFailed(msg)` 的带错 assistant（即含已执行工具的非 `AbortedError` 失败回合），进入 `toolOnly` 投影模式——**仅输出 `part.type === "tool"` parts**（含已完成结果/错误及同条未完结工具的 interrupted 兜底，防悬空 `tool_use`），**严格省略 `reasoning`、`text` 与 `step-start`**；正常 assistant 与 `abortedVisible` 行为 100% 不变。
  - `isHiddenFailedAssistant(message: SessionV1.WithParts): boolean`（`packages/opencode/src/session/compaction.ts`）：直接复用 `MessageV2.assistantFailed(message)`（单源判定；在摘要序列化中，无论带错失败回合是否含工具，仍一律省略其 `reasoning`、保留全部 `tool`、封顶局部 `text`）。
  - `serializeMessage(message: SessionV1.WithParts): { text: string; collapsedErrorName?: string }`
  - `serializeUnits(messages: readonly SessionV1.WithParts[]): SerializedUnit[]`（其中 `SerializedUnit = { messageID: MessageID; index: number; text: string }`）
- **调用关系**：callers: `prepare` / `planProgressiveChunk` / 尾部搬移减量估算 / `prompt.ts` 普通 replay / `restoration.ts` `retainedFileVersions`；callees: `MessageV2.assistantFailed`, `MessageV2.assistantVisible`, `truncateUtf16Safe`, `summarizeToolText`, `summarizeToolError`, `appendMissingOutputPaths`, `formatExitCodeLine`。
- **实现思路（满足 §4.3.1 6 条）**：
  1. 对 `user` 消息：与现行 `compaction.ts:55-65` 完全一致。
  2. 对 `assistant` 消息先判 `isHiddenFailedAssistant(message)`：
     - **分支 A（非隐藏失败 assistant）**：与现行 `compaction.ts:66-92` 完全一致（保留 text、reasoning、tool calls/results/errors）。
     - **分支 B（隐藏失败 assistant）**：
       - 提取 `errorName = message.info.error?.name ?? "UnknownError"`。
       - 遍历 `message.parts`：
         - `part.type === "reasoning"` → **跳过**（记录 `omittedReasoning = true`）。
         - `part.type === "tool"` → **完整按现行规则序列化**（call + completed output/attachments/outputPaths/exitCode 或 error）。
         - `part.type === "text"` 且非空 → 若累计已收集 text 长度达到 `FAILED_ASSISTANT_TEXT_MAX_CHARS`，截断并附加 `...[truncated]`（UTF-16 代理对安全）。
       - 若产出中**存在**至少一条 tool 或非空 text：在末尾附加标记行 `[Assistant attempt failed (${errorName}); reasoning omitted]`（若 `omittedReasoning` 为真，否则 `[Assistant attempt failed (${errorName})]`），返回 `{ text }`（不折叠）。
       - 若产出中**无** tool 且**无**非空 text（纯空或纯 reasoning 失败回合）：返回 `{ text: "", collapsedErrorName: errorName }`，交由 `serializeUnits` 折叠。
  3. `serializeUnits(messages)` 线性扫描 `messages`：
     - 维护连续纯空/纯 reasoning 失败缓冲 `run: { lastIndex: number; lastMessageID: MessageID; count: number; names: Set<string> }`。
     - 遇到正常非空消息或带 tool/text 的失败消息前，若 `run.count > 0`，先 flush 一条单位 `{ messageID: run.lastMessageID, index: run.lastIndex, text: "[${run.count} failed assistant attempt(s) (${[...run.names].join(\", \")}) omitted]" }` 并清空 `run`。
     - 扫描结束若 `run.count > 0`，flush 末尾折叠条。
- **循环刻画**：单次线性遍历有限数组 `messages` 及各消息有限 `parts`，终止显然；不变量：`output` 覆盖所有 `0..i-1` 的有效信息，且所有 `tool` part 均出现在 `output` 中。
- **正确性论证（§4.3.2）**：
  - 前置：`messages` 为按时间正序排列的 `SessionV1.WithParts[]`。
  - 论证：
    - 步骤 1：分支判定完备（`user` / 可见 `assistant` / 隐藏失败 `assistant` 互斥且穷尽）。
    - 步骤 2：隐藏失败分支跳过全部 `reasoning` part，故任意量级的失败 reasoning 对输出长度贡献恒为 `O(1)`；全部 `tool` part 走原分支，故工具调用与结果零丢失；`text` 总长被硬上限 `FAILED_ASSISTANT_TEXT_MAX_CHARS` 约束。
    - 步骤 3：连续 `k` 条无 tool/text 的隐藏失败消息被合并为单条 `O(1)` 摘要行，故 95 轮连续 `OutputLengthError` 只贡献 1 行而非 95 行。
  - 后置：输出长度不受隐藏失败 `reasoning` 影响；所有 tool 调用/结果完整保留；原 `messages` 零修改。
  - 副作用论证：纯函数，无任何外部写入或入参变更。

#### 4.4.2 `isContextOverflow` 补全 & `providerInputFloor`（`packages/llm/src/provider-error.ts` & `packages/opencode/src/session/summary-budget.ts`）

- **签名**：
  - `isContextOverflow(message: string): boolean`（`packages/llm/src/provider-error.ts`）
  - `providerInputFloor(message: string): number | undefined`（`packages/opencode/src/session/summary-budget.ts`）
- **实现思路**：
  1. 在 `packages/llm/src/provider-error.ts` 的 `patterns` 中新增防误判正则：
     `/(?:too (?:long|large|many)|exceed|max(?:imum)?|limit|overflow)[^\n]{0,200}\bat least [\d,]+ input tokens?\b|\bat least [\d,]+ input tokens?\b[^\n]{0,200}(?:too (?:long|large|many)|exceed|max(?:imum)?|limit|overflow)/i`
     （确保如 `"must provide at least 1 input token"` 这类下限校验错误**不会**误判为上下文溢出，而网关返回 `"Bad Request: request has at least 1048577 input tokens (max limit 1048576)"` 等必定命中）。
  2. 在 `packages/opencode/src/session/summary-budget.ts` 中新增 `providerInputFloor(message: string)`：
     - 匹配 `/\bat least\s+([\d,]+)\s+input\s+tokens?\b/i`。
     - 解析整数 `floor = Number(match[1].replaceAll(",", ""))`；仅当 `Number.isSafeInteger(floor) && floor > 0` 时返回 `floor`，否则返回 `undefined`。
     - **绝不**改动 `providerGap(message)` 把下界当精确缺口（严守 Issue #121 辨析）；在 `compaction.ts` 中当 `providerGap` 返回 `undefined` 时，仅取 `Math.max(calibratedInput(originalSize, baseline) - budget, floor !== undefined && floor > budget ? floor - budget : 0)` 作为保守缺口下界。
- **正确性论证（§4.3.2）**：
  - 前置：`message` 为字符串。
  - 论证：正则双侧均要求同时出现溢出语义词与 `at least N input tokens`，排除最小输入校验误报；`exclusions` 仍优先排除限流错误；`providerInputFloor` 校验 `Number.isSafeInteger(floor) && floor > 0` 后仅作下界比较，不会缩小校准缺口，也不会把下界误用为精确缺口。
  - 副作用论证：纯函数，无副作用。

#### 4.4.3 `splitOversizedText`（`packages/opencode/src/session/summary-budget.ts`）

- **签名**：`splitOversizedText(text: string, maxChars: number): string[]`
- **调用关系**：callers: `planProgressiveChunk`、PBT 测试；callees: 无。
- **实现思路（满足 §4.3.1 6 条）**：
  1. 防御性规范化 `limit = Math.max(2, Math.floor(maxChars))`（至少 2 个 UTF-16 码元，确保单个代理对也能独立成片）。
  2. 若 `text.length === 0`，返回 `[]`；若 `text.length <= limit`，返回 `[text]`。
  3. 循环：`cursor = 0`，当 `cursor < text.length`：
     - 若 `text.length - cursor <= limit`：推入 `text.slice(cursor)` 并 `break`。
     - 候选切点 `rawEnd = cursor + limit`。
     - 若 `rawEnd` 恰好落在代理对中间（即 `isHighSurrogate(text.charCodeAt(rawEnd - 1)) && isLowSurrogate(text.charCodeAt(rawEnd))`）：将 `hardEnd = rawEnd - 1`；若 `hardEnd <= cursor`（仅当 `limit === 2` 且起点就是代理对时不会发生，因 `rawEnd - 1 = cursor + 1`，但若 `limit < 2` 已被步骤 1 封底为 2；再加防御 `if (hardEnd <= cursor) hardEnd = Math.min(text.length, cursor + 2)`）。
     - 在尾部 20% 窗口 `[Math.max(cursor + 1, hardEnd - Math.floor(limit * 0.2)), hardEnd]` 内依次查找最后一个 `"\n\n"`、否则 `"\n"`、否则空白符（确保切点 `splitAt > cursor` 且不拆代理对）；找不到则取 `splitAt = hardEnd`。
     - 推入 `text.slice(cursor, splitAt)`，令 `cursor = splitAt`。
  4. 返回 `parts`。
- **循环刻画**：
  - 不变量：`parts.join("") === text.slice(0, cursor)` ∧ `0 <= cursor <= text.length` ∧ `parts` 中每项非空且长度 `<= limit`（仅当单个孤立代理对且 `limit < 2` 被防御提升至 2 时恒 `<= limit`）。
  - 终止性：每轮 `splitAt > cursor`（因 `limit >= 2` 且代理对调整后 `hardEnd >= cursor + 1`），`text.length - cursor` 每轮严格减少至少 1，必在有限步内到达 `text.length`。
- **正确性论证（§4.3.2）**：
  - 前置：`text` 为任意 JS 字符串，`maxChars` 为任意数值。
  - 论证：步骤 1 保证 `limit >= 2`；步骤 3 的代理对检查确保切点 `splitAt` 处绝不满足 `high(splitAt - 1) && low(splitAt)`；每轮推入连续相邻子串 `text.slice(cursor, splitAt)` 且无重叠无跳格，故拼接恒等于原串 `text`（不变量 I3 成立）。
  - 副作用论证：纯函数，无副作用。

#### 4.4.4 `planProgressiveChunk`（`packages/opencode/src/session/compaction.ts` / `summary-budget.ts`）

- **签名**：
  ```ts
  planProgressiveChunk(input: {
    units: readonly SerializedUnit[]
    cursor: { unitIndex: number; charOffset: number }
    rollingSummary: string | undefined
    effectiveBudget: number
    prepareChunk: (rollingSummary: string | undefined, context: readonly string[]) => Effect.Effect<{
      stream: LLM.StreamInput & { preparedPayload: LLMRequestPrep.PreparedPayload }
      size: number
    }>
  }): Effect.Effect<
    | {
        status: "ready"
        stream: LLM.StreamInput & { preparedPayload: LLMRequestPrep.PreparedPayload }
        size: number
        lastMessageID: MessageID
        nextCursor: { unitIndex: number; charOffset: number }
        isFinal: boolean
      }
    | { status: "budget-unshrinkable"; overheadSize: number }
  >
  ```
- **实现思路（满足 §4.3.1 6 条）**：
  1. 空集防御：若 `cursor.unitIndex >= units.length`，视为调用方前置违例防御，直接返回（主循环外层保证 `cursor.unitIndex < units.length`）。
  2. 测算固定开销：`overhead = (yield* prepareChunk(rollingSummary, [])).size`。
  3. 计算新内容可用预算 `contentBudget = effectiveBudget - overhead`。若 `contentBudget < MIN_CHUNK_CONTENT_TOKENS` → 返回 `{ status: "budget-unshrinkable", overheadSize: overhead }`（交由外层决定尝试一次滚动摘要再浓缩或终局退出）。
  4. **分支 A：已在单消息续切态（`cursor.charOffset > 0`）**：
     - 取出 `unit = units[cursor.unitIndex]!`；若 `cursor.charOffset >= unit.text.length`（防御脏偏移），视为该条已折完，跳转至 `(cursor.unitIndex + 1, 0)` 重新规划。
     - 估算初始切片字符上限 `maxChars = Math.max(16, Math.floor(contentBudget * 3 * 0.9))`（扣除续切标题开销），调用 `sliceNextPart(unit.text, cursor.charOffset, maxChars)`（内部复用 `splitOversizedText` 同源 UTF-16 安全逻辑）得到 `sliceEnd > cursor.charOffset`。
     - 用 `prepareChunk(rollingSummary, [formatContinuationPart(unit, cursor.charOffset, sliceEnd)])` 实测 `size`。
     - 若 `size > effectiveBudget`：按折半缩小 `maxChars`（循环至 `size <= effectiveBudget` 或 `sliceEnd <= cursor.charOffset + 2`）；若即使最小合法切片（`<= 2` 码元）仍 `> effectiveBudget` → 返回 `{ status: "budget-unshrinkable", overheadSize: overhead }`。
     - 计算 `nextCursor`：若 `sliceEnd >= unit.text.length` → `{ unitIndex: cursor.unitIndex + 1, charOffset: 0 }`；否则 `{ unitIndex: cursor.unitIndex, charOffset: sliceEnd }`。
     - `isFinal = nextCursor.unitIndex >= units.length && nextCursor.charOffset === 0`。返回 `{ status: "ready", ... }`。
  5. **分支 B：整条消息贪心打包（`cursor.charOffset === 0`）**：
     - 快速估算连续段上界 `end`：从 `cursor.unitIndex` 起累加 `Math.ceil((unit.text.length + 2) / 3)`，至少纳入 1 条，直到累加和超过 `contentBudget` 停止，得到 `end >= cursor.unitIndex + 1`。
     - 用 `prepareChunk(rollingSummary, units.slice(cursor.unitIndex, end).map((u) => u.text))` 实测 `size`。
     - 若 `size <= effectiveBudget`：
       - `nextCursor = { unitIndex: end, charOffset: 0 }`，`lastMessageID = units[end - 1]!.messageID`，`isFinal = end >= units.length`，返回 `{ status: "ready", ... }`。
     - 若 `size > effectiveBudget` 且 `end - cursor.unitIndex > 1`：
       - 二分查找 `[cursor.unitIndex + 1, end - 1]` 中最大的 `mid` 使 `prepareChunk(...).size <= effectiveBudget`。若找到，返回 `[cursor.unitIndex, mid)`。
     - 若即便单条消息 `units[cursor.unitIndex]` 实测仍 `> effectiveBudget`：
       - 转入 **分支 A** 的单消息切分逻辑（从 `charOffset = 0` 切第一片），保证单条巨型 user/tool/reasoning 也能拆成有界子片！
- **循环刻画**：
  - 贪心扫描循环：`end` 从 `cursor.unitIndex` 递增至至多 `units.length`，有限终止。
  - 二分收缩循环：区间长度每步减半，`<= ceil(log2(units.length))` 步终止。
  - 单消息 `maxChars` 折半循环：`maxChars` 每轮减半至下界 `2`，`<= ceil(log2(text.length))` 步终止。
- **正确性论证（§4.3.2）**：
  - 前置：`0 <= cursor.unitIndex < units.length`，`effectiveBudget >= MIN_CHUNK_BUDGET_TOKENS`。
  - 论证：所有成功返回 `"ready"` 的路径均经过 `prepareChunk` 实测 `size <= effectiveBudget`（含系统、模板、`<prior-summary>`、插件变换与工具定义），且 `nextCursor` 相对 `cursor` 严格递增（`nextCursor.unitIndex > cursor.unitIndex` 或同 `unitIndex` 下 `nextCursor.charOffset > cursor.charOffset`）；当且仅当固定开销或最小 2-char 切片也超窗时返回 `"budget-unshrinkable"`。
  - 后置：满足不变量 I3 与 I4。
  - 副作用论证：仅调用只读 `preparePayload`，无持久化副作用。

#### 4.4.5 `runIntermediateChunk`（`packages/opencode/src/session/compaction.ts`）

- **签名**：
  ```ts
  runIntermediateChunk(input: {
    stream: LLM.StreamInput
    model: Provider.Model
  }): Effect.Effect<
    | { status: "ok"; text: string; tokens: SessionV1.Assistant["tokens"]; cost: number }
    | { status: "overflow"; error: SessionV1.ContextOverflowError["data"] }
    | { status: "error"; error: SessionV1.Assistant["error"] }
  >
  ```
- **调用关系**：callers: `processCompaction` (`# Step P7a:`)；callees: `llm.stream`, `Stream.runForEach`, `MessageV2.fromError`, `SessionV1.ContextOverflowError.isInstance`, `Session.getUsage`。
- **实现思路（满足 §4.3.1 6 条）**：
  1. 消费 `llm.stream(input.stream)`：
     - `case "text-delta"`：拼接至 `chunks: string[]`。
     - `case "step-finish"`：经 `Session.getUsage` 记录 usage 与 cost；若 `value.reason === "length"` 且文本为空则视为截断失败，若文本非空允许保留（或记录警告）。
     - `case "provider-error"`：若 `value.classification === "context-overflow"` 直接转为 `ContextOverflowError`；否则抛出供 `catch` 经 `MessageV2.fromError` 统一分类。
  2. 在 `Effect.catch` 中调用 `const parsed = MessageV2.fromError(e, { providerID: input.model.providerID })`：
     - 若 `SessionV1.ContextOverflowError.isInstance(parsed)` → 返回 `{ status: "overflow", error: parsed.data }`。
     - 否则 → 返回 `{ status: "error", error: parsed }`。
     - 注意：**不吞 `Cause.Interrupt`**（使用 `Effect.catch` 只捕 typed failure，或对 `Exit` 检查 `Cause.hasInterruptsOnly` 后重抛中断），确保取消信号能立即穿透到外层 `Effect.onExit`！
  3. 流正常结束时：`const text = chunks.join("").trim()`；若 `text.length === 0`，返回 `{ status: "error", error: new NamedError.Unknown({ message: "Empty intermediate compaction summary" }).toObject() }`；否则返回 `{ status: "ok", text, tokens, cost }`。
- **退出覆盖**：四路全覆盖——正常非空文本 (`ok`)、空文本 (`error`)、溢出错误 (`overflow`)、非溢出错误 (`error`)，加上 Fiber 中断穿透。
- **正确性论证（§4.3.2）**：
  - 前置：`input.stream` 已通过 `llm.preparePayload` 准备且 `tools` 为空对象。
  - 论证：函数内不接触 `session.updateMessage` / `processors.create`，故对 DB 零 assistant 行写入（维护不变量 I2）；错误分类与 `SessionProcessor` 共用 `MessageV2.fromError` + `SessionV1.ContextOverflowError.isInstance`，保证主路径与中间段对所有 provider 溢出文案的判定 100% 一致。
  - 副作用论证：仅发起一次只读 LLM 流式请求，无 DB 写入、无事件发布。

#### 4.4.6 `processCompaction` 主状态机（`packages/opencode/src/session/compaction.ts`，标注 `# Step P1:` – `# Step P9:`）

- **完整步骤与分支覆盖**：
  - **`# Step P1: resolve-context-and-exhausted-guard`**：解析上下文、预算、计算 `fingerprint`。命中同指纹 `compactionPart.exhausted` → 递增 `attempts`（更新 part）、记零内容日志、发一次 `Session.Event.Error`、返回 `"stop"`（0 provider 调用、0 新 assistant 行）。指纹变化 → 清除 `compactionPart.exhausted`。`room <= 0 || (anchor && start < 0)` → 转 `# Step P9:`（`mandatory-overflow` / `missing-anchor`）。
  - **`# Step P2: select-initial-head-and-resume-checkpoint`**：若有 `compactionPart.checkpoint`，校验 `head_end_message_id` 与 `last_message_id` 在 `historyForSummary` 中的位置顺序、`summary.trim().length > 0` 及尾部 `replayCost <= cap`；有效则锁定 `head` 并构造 `resumeState` 直跳 `# Step P6:`；无效则记诊断告警并清除脏 checkpoint，再调用既有 `select(...)` 得初始 `head`。触发 `experimental.session.compacting`。
  - **`# Step P3: serialize-and-preflight`**：构造经 `serializeUnits` 投影的 `original = yield* prepare(head)` 并测算 `originalSize`。定义摘要模型的物理输入上限 `hardLimit = model.limit.input || model.limit.context`（不重复叠加 `usable()` 的主动触发预留余量与 `/3` 保守系数，避免把正常英文主动压缩误判为预检超窗并强行拆成多段）。若 `hardLimit > 0 && originalSize > hardLimit`：记预检超限日志，跳过 `# Step P4:`，置 `entryOverflow = { kind: "preflight", size: originalSize }` 直进 `# Step P5:`。否则进 `# Step P4:`（临界区间 `(summaryBudget, hardLimit]` 尝试单次快路径，若遇高密 tokenizer 真被 provider 溢出拒绝，仍由 `P4 -> P5 -> P6` 无缝兜底）。
  - **`# Step P4: single-shot-attempt`**：调用 `summarize(original)`。若 `continue && !msg.error` → `# Step P8:`；若非 `"compact"` → 返回 `"stop"`；若 `"compact"` → 置 `entryOverflow = { kind: "provider", size: originalSize, error: attempt.error }` 进 `# Step P5:`。
  - **`# Step P5: bounded-tail-shift-recovery`**：
    - 计算 `gap`（优先 `providerGap` 精确缺口；否则取 `calibratedInput(originalSize, baseline) - summaryBudget` 与 `providerInputFloor - summaryBudget` 之较大者）及 `gapSource`。
    - 当 `compactionPart && head.length > 1 && cfg.compaction?.tail_turns !== 0 && summaryBudget > 0 && cap > 0` 时，扫描 `turns(historyForSummary)` 构建 `candidates` 并记录每个候选的零内容诊断项（`start`, `retained`, `cap`, `estimatedReduction`, `verdict`）。
    - 先执行既有 `recoveryBoundaries(summaryBudget, gap, candidates)` 阶段循环（100% 兼容 `recover` / `sample` / `foreign-sample` / `no-sample`；若来自预检超限，仅对 `candidateSize <= summaryBudget` 的候选发起单次请求）。
    - 若分档循环发出 0 次重试但存在至少一个 `cap` 内严格缩短候选（`0 < reduction < target`，且 `exactGap === undefined || reduction >= exactGap` 且 `candidateSize < bestTriedSize`；预检超窗来源同时要求 `candidateSize <= summaryBudget`），尝试其中最短候选一次。
    - 若任一候选成功 → `# Step P8:`；若遇非溢出错误 → 返回 `"stop"`；若全部未成功 → 记转段日志，进 `# Step P6:`。
  - **`# Step P6: progressive-chunk-fold`**：
    - 锁定 `head`（沿用当前最短合法 `head`，使 `msg.n` 恒定）；对 `head` 执行一次克隆 + `"experimental.chat.messages.transform"` + `serializeUnits`，若 `units.length === 0` 且无 `rollingSummary`，直接走单次空历史总结或结束。
    - 初始化 `effectiveBudget`（若有 `resumeState?.effectiveBudget` 取较小值；若有 `lastRejectedSize` 则封顶 `Math.max(MIN_CHUNK_BUDGET_TOKENS, Math.floor(lastRejectedSize * CHUNK_SHRINK_FACTOR))`）。
    - 主循环（当 `cursor.unitIndex < units.length`）：
      - 调 `planProgressiveChunk`。若返回 `"budget-unshrinkable"`：若 `rollingSummary` 非空且当前游标与当前预算下尚未再浓缩过，调用 `runIntermediateChunk` 对 `rollingSummary` 做一次再浓缩；若成功且新开销严格下降则更新 `rollingSummary` 并持久化 checkpoint 后 `continue`；否则转 `# Step P9:` (`budget-unshrinkable`)。
      - 若 `!planned.isFinal` → 执行 **`# Step P7a: execute-intermediate-chunk-and-checkpoint`** (`runIntermediateChunk`)：
        - `ok`：更新 `rollingSummary`、`chunksCompleted++`、`cursor = planned.nextCursor`、`shrinks = 0`、`condensed = false`（允许后续新游标阶段再次触发至多一次再浓缩，总段数仍受 `MAX_TOTAL_CHUNKS_PER_MARKER` 封顶）；写 `CompactionPart.checkpoint`；若 `chunksCompleted >= MAX_TOTAL_CHUNKS_PER_MARKER && cursor.unitIndex < units.length` → `# Step P9:` (`chunk-limit`)。
        - `overflow`：检查 `shrinks + 1 > MAX_OVERFLOW_SHRINKS_PER_CHUNK` 或 `nextBudget < MIN_CHUNK_BUDGET_TOKENS` 或 `nextBudget >= effectiveBudget` → `# Step P9:` (`no-progress`)；否则 `shrinks++`、`effectiveBudget = nextBudget`，在原 `cursor` 重试。
        - `error`（非溢出瞬时失败）：保留已有 `checkpoint`、不写 `exhausted`、将当前 `msg` 结算为该错误、发 `Session.Event.Error` 并返回 `"stop"`。
      - 若 `planned.isFinal` → 执行 **`# Step P7b: execute-final-chunk-and-settle`**：
        - 调用 `summarize(planned.stream)`（`SessionProcessor` 原子写 `msg.n` + `finish = "stop"`）。
        - `continue && !msg.error` → 跳出循环进 `# Step P8:`。
        - `compact`（终段被拒）：按与 `P7a` 完全相同的溢出收缩与 `no-progress` 守卫缩小 `effectiveBudget`，下一轮将自动把原终段拆分成中间段 + 更小终段！
        - 其他非溢出错误 → 保留 `checkpoint`、不写 `exhausted`、返回 `"stop"`。
  - **`# Step P8: finalize-and-autocontinue`**：清空 `compactionPart.checkpoint` 与 `compactionPart.exhausted`；输出完成诊断日志；保持既有 `autocontinue` 与 `Event.Compacted` 发布逻辑；返回 `"continue"`。
  - **`# Step P9: bounded-exhaustion-and-diagnostics`**：落盘 `compactionPart.exhausted`（保留既有 `checkpoint`）；结算单条失败 `msg`（`finish: "error"`）；输出结构化零内容耗尽日志；发布一次 `Session.Event.Error`；返回 `"stop"`。
- **循环刻画与正确性论证（§4.3.2）**：
  - 前置：`parent` 是会话中的合法用户消息；依赖假设 H1–H6。
  - 论证：主循环状态由三元组 `V = (units.length - cursor.unitIndex, currentRemainingChars, shrinksRemaining)` 刻画：每次 `P7a`/`P7b` 成功严格减小 `(units.length - cursor.unitIndex, currentRemainingChars)`；每次溢出严格减小 `shrinksRemaining` 且受 `MAX_OVERFLOW_SHRINKS_PER_CHUNK`（8）限制；总成功段数受 `MAX_TOTAL_CHUNKS_PER_MARKER`（256）限制；每次再浓缩在当前 `effectiveBudget` 下至多 1 次 ⇒ 循环在至多 `256 × 9` 步内必然终止。终段仅在 `isFinal === true` 时走 `SessionProcessor` 结算 ⇒ I2 成立。`Effect.onExit` 仅在中断/异常时结算未完成 `msg` 而不清除 `checkpoint` 且不写 `exhausted` ⇒ G3 成立。
  - 副作用论证：仅写入当前 marker 的 `CompactionPart`（`checkpoint`/`exhausted`）、最多 1 条 `summary: true` assistant 消息（以及成功且 `auto: true` 时的 1 条 synthetic continue 消息）、发布事件和结构化日志；绝不修改历史原消息。

#### 4.4.7 `Session.fork` 映射与 `SessionCompaction.prune` 失败摘要边界

1. `packages/opencode/src/session/session.ts:847-852`：复制 `CompactionPart` 时，将 `checkpoint.head_end_message_id` 与 `checkpoint.last_message_id` 通过 `idMap` 重映射；任一缺失则将 `checkpoint` 置 `undefined`；并将 `exhausted` 置 `undefined`（允许新 fork 重新评估）。
2. `packages/opencode/src/session/compaction.ts:349`：`prune()` 扫描停止条件由 `if (msg.info.role === "assistant" && msg.info.summary) break loop` 改为 `if (msg.info.role === "assistant" && msg.info.summary && msg.info.finish && !msg.info.error) break loop`，防止失败摘要阻断工具输出清理（补齐 #83 遗留边界）。

- **模型授权约束（#84-4）**：全流程绝不静默切换到未配置的外部模型或 provider；仅使用当前用户/agent 显式指定的模型与配置（用户主动切换模型后通过指纹变化恢复）。
- **性能与有界上界约束**：100 轮各含 100 KB `reasoning`（~10 MB）的隐藏失败消息经 `serializeUnits` 耗时 `< 500ms`；1 MB 含 Unicode 代理对文本经 `splitOversizedText(text, 4096)` 耗时 `< 200ms`；恒拒 provider 下单次调用严格有界（无无限循环，同指纹二次进入严格 0 provider 调用）；6 项新增 PBT 总时长 `< 15s`。

#### 4.4.8 细化完整性自检 Checklist（ccv-core §4.3.3 §6）

- [x] 所有函数实现思路推导连续（P1 → P9 无跳步）
- [x] 所有 `if` / 分支（正常、预检超窗、尾部搬移、低于档位、渐进分段、单消息切分、再浓缩、溢出收缩、瞬时失败、中断、同指纹短路、换模型解除）全部覆盖
- [x] 所有退出点（`continue`、同指纹短路 `stop`、确定性耗尽 `stop`、瞬时失败 `stop`、中断 `onExit`）均刻画返回值与副作用
- [x] 所有 callee（`MessageV2.assistantVisible`/`fromError`, `buildPrompt`, `llm.preparePayload`/`stream`, `SessionProcessor.process`, `session.updatePart`/`updateMessage`）均显式引用其 pre / post
- [x] 所有循环均有显式终止性变体论证与硬上界
- [x] 所有上游假设（H1–H6）均显式声明

### 4.5 用第一部分最小复现用例走查修正后逻辑

- **反例 A（#121：8 轮 `finish=length` + 24K `reasoning` + 第 3 轮已完成 tool，窗口 10K）**：
  1. `P1` 放行，`P2` 无 checkpoint 选出初始 `head`。
  2. `P3` 调用 `serializeUnits`：8 轮失败 `reasoning`（192K chars）全部省略，第 3 轮 tool call + result 完整保留，其余 7 轮无 tool/text 的失败回合折叠为 2 段计数行；`originalSize` 落回 ~1.5K ≤ 10K。
  3. `P4` 单次请求直接成功，写 `msg.n` + `finish = "stop"`，`P8` 续行并保留第 3 轮工具事实；后续用户消息正常回答，0 次失败重试。
- **反例 B（纯超大历史 40K tokens 或 45K-char 单用户消息，窗口 10K，`tail_turns: 0` 或 `2`）**：
  1. `P3` 预检发现 `originalSize (~15K..40K) > 10K`，跳过必败首发。
  2. `P5` 在 `tail_turns: 0` 或 `cap-below-target` 下判定无可行单次解，记诊断日志并立即转入 `P6`（`effectiveBudget = 8_500`）。
  3. `P6` 将 40K 历史切为 ~5 段（或将 45K 单消息按 UTF-16 安全边界切为 2–3 片），第 1..k-1 段经 `P7a` 折叠并逐段持久化 `checkpoint`（无 `summary: true` 行写入）；若在第 2 段后模拟重启，重启后 `P2` 载入 `checkpoint` 直接从第 3 段继续；终段经 `P7b` 原子写 `msg.n + finish = "stop"`，`P8` 清理 `checkpoint` 并回答晚到用户消息。

---

## 第五部分：正确性论证（ccv-core §7.1 第五部分）

1. **根因消除**：
   - R1 由 `isHiddenFailedAssistant` + `serializeUnits` 在投影源头消除（失败 reasoning 贡献从无界降至 `O(1)`，且保留全部工具证据与原始 DB 记录）。
   - R2 & R3 由 `P3` 预检 + `P5` 候选兜底 + `P6/P7a/P7b` 有界渐进分段折叠与 UTF-16 安全单字段切分消除（不再受 ≤25% 单次搬移数学上限及 `tail_turns`/`cap-below-target` 悬崖阻断）。
   - R4 由 `provider-error.ts` 防误判溢出正则 + `providerInputFloor` 下界感知 + 结构化零内容诊断消除。
   - R5 由 `CompactionPart.exhausted` 指纹门禁消除（同环境 0 调用短路，换模型/改配自动解除）。
2. **不变量保持**：
   - 不变量 I1–I6 在架构层（§4.3）与函数层（§4.4.1–§4.4.7）均已建立完整保持论证，并将在第六部分由独立 PBT（§5.3）和端到端测试机械验证。
3. **无回归引入与显式契约升级声明**：
   - **完全向后兼容**：既有正常压缩、`compaction.test.ts:1059` 7-mode 矩阵中的 `recover` (`[15, 13, 12]`)、`sample` (`[15, 13]`)、`foreign-sample` (`[15, 14]`)、`no-sample` (`[15, 14]`)、既有 `Assistant.n` 投影、晚到消息顺序、`SessionRestoration` 单次注入与去重全部保持不变。
   - **已确认的既有行为契约升级（对应 Issue #121 末段明确指出的旧测试冲突）**：
     - `compaction.test.ts:1059` 中的 `cap-below-target`、`retention-disabled`、`reject-again` 此前显式断言“不达 25% 目标或禁用尾部保留时发出 0 次重试即放弃”。升级后，当 provider 接受更小分段时系统应**渐进恢复成功**，当 provider 持续拒绝任意长度时系统应**在有界自适应收缩后终止并持久化 `exhausted`**。
     - `summary-recovery-budget.test.ts:101-137` 的纯 `recoveryBoundaries` PBT 仍对 `recoveryBoundaries` 生成器自身成立（保留，不删！），同时新增渐进分块、单字段切分、失败回合序列化与耗尽指纹的独立 PBT 覆盖新契约。

---

## 第六部分：测试用例清单（ccv-core §5.3 三层测试 + §7.1 第六部分）

### 6.1 回归与功能/边缘测试用例清单

| 编号 | 类型 | 用例描述（对应 Issue #121 / #84 验收项） | 目标测试文件 | 状态（修复后回填） |
| --- | --- | --- | --- | --- |
| T1 | **回归（#121-1）** | 从 1 次成功摘要开始，交替生成短用户输入与含长 `reasoning` 的 `finish=length` (`OutputLengthError`) 回复，使主对话远低于触发线而旧路径摘要超窗数倍；触发压缩，断言捕获到的实际摘要请求省略了失败 reasoning、调用次数与保留边界正确、会话可继续回答新输入 | `packages/opencode/test/session/compaction.test.ts` | 已加并通过：T1/T2 failed length attempts keep tool facts, omit failed reasoning and preserve SQLite；真实 prompt 续行见 T5 |
| T2 | **回归（#121-2）** | 失败回合内含已完成的 `tool` call/result 与 error、以及超长局部 `text`；断言摘要请求保留全部 tool 调用与结果、局部 `text` 被安全截断、连续纯空/纯 reasoning 失败回合折叠为 1 行、原 DB `reasoning` 与消息行零修改；同时覆盖“主对话 replay 成本很小、摘要缩减量很大”的消息组 | `packages/opencode/test/session/compaction.test.ts` | 已加并通过：同 T1 的真实 processor/SQLite 反例；折叠、局部正文与工具归属另外由 PBT-2 覆盖 |
| T3 | **回归（#121-3a）** | 首发被拒后分别覆盖：(a) 可用候选缩减量刚低于当前分档目标（`cap-below-target`）；(b) `tail_turns: 0`（`retention-disabled`）；(c) 回合分组受 `preserve_recent_tokens` 限制；脚本化小窗口 provider 接受更短分段，断言系统采用并分段推进最终成功（包含模板/上次摘要/系统提示/工具开销计入） | `packages/opencode/test/session/compaction.test.ts` | 已加并通过：summary overflow advances by five-percent stages 七种模式；T3 one legal below-target candidate can settle without progressive folding |
| T4 | **回归（#121-3b / #84-1）** | 单个旧字段（大 user text / 大 tool input / 正常大 reasoning，且含多字节 Unicode 与 emoji 代理对）本身超过摘要窗口；断言按 UTF-16 安全边界无损切片并逐段折叠成功 | `packages/opencode/test/session/compaction.test.ts` | 已加并通过：T4 a single oversized {user,tool,reasoning} field survives progressive folding（三例） |
| T5 | **回归（#121-4 / #84-3）** | 分段压缩期间插入晚到用户消息，并在第 1 个中间段完成后模拟中断/重启（进程级重新调用 `process`）；断言：中断后 DB 中无 `summary: true, finish: "stop"` 行、`CompactionPart.checkpoint` 已落盘；重启后从断点续传不重跑已完成段；最终结算后保留原文与晚到输入按原 ID 与顺序投影，且能在原会话回答新输入（含 `SessionRestoration` 仅触发一次） | `packages/opencode/test/session/compaction.test.ts` | 已加并通过：T5/T6b/T9 checkpoint survives interruption, transient failure and fork before final settlement；T5 the real prompt loop restores and answers once after a multi-request summary；T5 dirty checkpoints restart from original content and fork drops excluded anchors |
| T6 | **回归（#121-5 / #84-2/5）** | (a) provider 持续返回 `ContextOverflowError` 且无法推进：断言在有限收缩次数内终止、持久化 `CompactionPart.exhausted`、不结算失败摘要；后续新用户消息或重启在同指纹下发出 **0 次** provider 请求且不新增失败 summary 行；切换更大窗口模型后指纹变化自动清除 `exhausted` 并成功恢复。(b) provider 瞬时 503/不可用：保留已有 `checkpoint`、不写 `exhausted`，provider 恢复后自动续传成功 | `packages/opencode/test/session/compaction.test.ts` | 已加并通过：T6/T9 exhausted markers short-circuit across arrivals and reopen on a budget change；T5/T6b/T9 的 503 分支；rolling summary gets one bounded recondensation 两例和 T6 a persisted chunk limit stops before another provider request |
| T7 | **新增（#83 / #84 边缘）** | (a) 未知模型窗口 (`limit.context === 0`) 首发溢出后自动按 `UNKNOWN_BUDGET_INITIAL_CHUNK_TOKENS` 渐进分段并自适应收缩恢复；(b) 首次用户输入本身超必保窗口 (`room <= 0`) 落盘 `exhausted(mandatory-overflow)` 并在后续消息短路；(c) `prune()` 跨过失败摘要继续清理旧工具输出 | `packages/opencode/test/session/compaction.test.ts` | 已加并通过：T7 unknown model limit probes once then recovers through smaller chunks；an over-budget required tool result fails without summarizing away the current turn；T7 prune crosses failed and unfinished summaries to compact old completed tool output |
| T8 | **新增（错误分类）** | `isContextOverflow` 正确识别 `at least 1048577 input tokens` 类溢出文案，同时**不误判** `"must contain at least 1 input token"` 等非溢出校验错误；`providerInputFloor` 正确解析正整数下界而 `providerGap` 不将其误作精确缺口 | `packages/llm/test/provider-error.test.ts` & `packages/opencode/test/session/summary-recovery-budget.test.ts` | 已加并通过：a gateway input floor needs overflow context and is never a rate-limit signal；PBT-6 |
| T9 | **新增（Fork & 诊断安全）** | (a) `Session.fork` 在 checkpoint 之后 fork 正确重映射 `head_end_message_id`/`last_message_id` 并清除 `exhausted`，在 checkpoint 之前截断 fork 安全清空 `checkpoint`；(b) 捕获压缩诊断日志与 `exhausted.message`，断言包含预算/游标/verdict/原因且**零包含**测试植入的敏感用户正文或 `reasoning` 哨兵串 | `packages/opencode/test/session/compaction.test.ts` | 已加并通过：T5/T6b/T9、T5 dirty checkpoints 和 T6/T9；含 marker remap、截断 fork、耗尽清理及记录日志哨兵检查 |
| T10 | **既有回归保护** | 既有 `recover`、`sample`、`foreign-sample`、`no-sample` 精确请求序列 `[15,13,12]`/`[15,13]`/`[15,14]`、`filterCompacted`、`restoration.test.ts`、`prompt.test.ts` 全套零退化 | 既有测试套件 | Round 2 已通过（`f0173f2fb1`）；Round 3 按 B12 同步 `restoration.test.ts` 1 处过时 PBT 预言（`040c1cca1b`），8 文件全套 **409 pass、2 skip、0 fail**（`prompt.test.ts` 与 HTTP 回归零修改全绿），见 §6.4 / §6.5 |
| T11 | **新增（PR #123 Review：`tail_turns: 1` 失败回合留尾）** | 设置 `tail_turns: 1`，较早一轮进摘要，最近一轮 assistant 含 `status: "completed"` 工具调用（写入唯一结果标记）与长失败 `reasoning`，并以 `finish=length / OutputLengthError` 结束；断言该轮留在尾部（`msg.n` 包含且未进入摘要前缀），捕获**压缩后的第一条普通模型请求**，断言其中包含已完成工具调用与唯一结果标记、同时严格不含失败 `reasoning`；同步在 `message-v2.test.ts` 与 PBT-2 覆盖 `toModelMessagesEffect` 的 tool-only 投影与纯失败回合隐藏性 | `packages/opencode/test/session/compaction.test.ts` & `packages/opencode/test/session/message-v2.test.ts` & `packages/opencode/test/session/pbt-compaction-progressive.test.ts` | 已加并通过：真实 HTTP 留尾回归修前失败、修后通过（`70a686effb`），主 agent 复跑与 Round 3 独立盲审均通过，见 §6.5 |

### 6.2 必选基于性质的测试（PBT，ccv-core §5.3 — 不可省略）

所有新增 PBT 均使用项目既有 `fast-check`（参考 `summary-recovery-budget.test.ts`），写入 `packages/opencode/test/session/summary-recovery-budget.test.ts`（或专用 `packages/opencode/test/session/pbt-compaction-progressive.test.ts`），**要求记录可重放命令与 seed**，且**测试期望值必须独立于被测实现的同一计算路径**：

| PBT ID | 对应不变量 | 量化输入域与生成约束 | 性质断言（独立预言） |
| --- | --- | --- | --- |
| **PBT-1** | **I3（UTF-16 安全无损切分）** | 任意混合 ASCII、中文、Emoji 代理对（`😀`、`👨‍👩‍👧‍👦`）、孤立高/低代理码元、换行符的随机字符串（长度 `0..20_000`），配随机 `maxChars ∈ [1, 4096]`（覆盖非法边界 `maxChars <= 1`） | `parts.join("") === text`；所有 `p ∈ parts` 非空；若 `text.length > 0` 则 `parts.length <= ceil(text.length / max(2, maxChars)) * 2 + 1`；每相邻两片 `parts[i]` 末尾与 `parts[i+1]` 开头不构成被拆开的合法 UTF-16 代理对；不丢失/不重排任意码元 |
| **PBT-2** | **I1 & G1（失败回合序列化边界）** | 随机消息序列（长度 `1..40`），混合 user、正常 assistant、隐藏失败 assistant（随机 `OutputLengthError`/`APIError`、随机 `0..50_000` char `reasoning`、随机 `0..5` 个 tool part、随机 `0..10_000` char `text`） | (a) 输入深拷贝前后逐字节全等（原对象零变更）；(b) 隐藏失败 assistant 的任意 `reasoning` 哨兵串永不出现在输出中；(c) 每个隐藏失败 assistant 的所有 `tool` 调用 ID/工具名均保留在输出中；(d) 任一隐藏失败 `text` 长度受 `FAILED_ASSISTANT_TEXT_MAX_CHARS` 封顶；(e) 连续 `k` 条无 tool/text 的隐藏失败消息恰产生 1 条折叠单元 |
| **PBT-3** | **I4（渐进规划单调性与预算上界）** | 随机 `units` 序列（长度 `1..30`，含单条远大于 `effectiveBudget` 的巨型单元）、随机 `overhead ∈ [0, 500]`、随机 `effectiveBudget ∈ [MIN_CHUNK_BUDGET_TOKENS, 4000]`，采用独立估算预言 | 每步返回 `"ready"` 时：(a) 实测准备后 payload `size <= effectiveBudget`；(b) `nextCursor` 严格大于 `cursor`（字典序）；(c) 从 `(0, 0)` 循环调用必在有限步内到达 `unitIndex === units.length` 或返回 `"budget-unshrinkable"`；(d) 拼接全部已喂入片段覆盖全部原 `units` 且无遗漏无重复 |
| **PBT-4** | **I4 & G2/G4（自适应溢出收缩终止性）** | 随机真实隐藏模型窗口 `trueLimit ∈ [0, 5000]`（含 `0` = 恒拒 provider）、随机初始预算 `initBudget ∈ [256, 20_000]`、随机总负载 `total ∈ [1, 50_000]`，模拟自适应收缩状态机 | (a) 状态机必在 `<= MAX_TOTAL_CHUNKS_PER_MARKER * (MAX_OVERFLOW_SHRINKS_PER_CHUNK + 1)` 步内终止；(b) 若 `trueLimit >= MIN_CHUNK_BUDGET_TOKENS + overhead` 且每片可缩，必成功收敛；(c) 若 `trueLimit < MIN_CHUNK_BUDGET_TOKENS + overhead`，必以 `no-progress` 或 `budget-unshrinkable` 有界停机，绝不死循环 |
| **PBT-5** | **I5（耗尽指纹确定性与敏感性）** | 随机两份环境配置元组 `(markerID, summaryModel, summaryBudget, primaryModel, usablePrimary, tailConfig, checkpointCursor)` | (a) 同输入多次计算指纹严格相等（确定性）；(b) 任意一个字段变化（例如切换更大窗口模型或更新 checkpoint 游标）时指纹严格不同；(c) 仅新增 marker 之后的普通同模型用户消息不改变指纹 |
| **PBT-6** | **G1/G6（`isContextOverflow` 与 `providerInputFloor` 精度）** | 随机正整数 `N ∈ [1, 10_000_000]`（含千分位逗号格式）分别嵌入溢出模板与非溢出下限校验模板（如 `"must provide at least N input tokens"`） | (a) 溢出模板恒被 `isContextOverflow` 判为 `true` 且 `providerInputFloor` 返回精确 `N`；(b) 非溢出最小长度校验模板恒被判为 `false`；(c) 限流排除词存在时恒返回 `false`；(d) `providerGap` 对纯 `at least N input tokens` 恒返回 `undefined` |

### 6.3 Round 1 实施记录（Step 1–3，修订 B3 之前）

代码与测试提交为 `41aac20100`、`0bedc994ee`，基线为 `e223c331e5`。已耗尽且环境指纹发生变化时，保留可续传的内容游标并重算旧物理预算。上一方案已经用完 256 段配额时，按新环境重新选区；同一指纹重入仍为零请求。重浓缩同样计入准备后的请求预算。

使用仓库指定的 Bun 1.4.4（`export PATH=/tmp/install-readme-runtime/bin:$PATH`），每个命令均在对应包目录执行：

| 包 | 实际命令 | 结果 |
| --- | --- | --- |
| schema | `bun typecheck` | 退出 0 |
| client | `bun run generate && bun typecheck` | 退出 0；两目录无生成差异。生成器编译 `ClientApi = makeDefaultApi(...)`；其接口未引用本次 V1 schema |
| llm | `bun typecheck && bun test` | 301 pass、30 skip、0 fail |
| opencode | `bun typecheck` | 退出 0 |
| opencode | `bun test test/session/pbt-compaction-progressive.test.ts` | 8 pass、0 fail，含六个必选 PBT；总耗时 2.69 s |
| opencode | `bun test test/session/summary-recovery-budget.test.ts test/session/compaction.test.ts test/session/restoration.test.ts test/session/pbt-render-materials.test.ts test/session/prompt.test.ts test/session/pbt-compaction-progressive.test.ts` | 344 pass、2 skip、6 fail（全部为下述旧 prompt 夹具），352 项 / 192.08 s |

六个 PBT 各自使用固定 seed `121084`、`numRuns: 200`。按 PBT-1 至 PBT-6 的独立单文件实测耗时分别为 112.65、242.18、167.32、55.15、14.99、9.78 ms。约 10 MB 隐藏 reasoning 的投影耗时 0.12 ms；1,048,576 UTF-16 码元切分加拼接耗时 3.22 ms。

T10 的六项既有单请求断言受 B3 的新预检影响。其中五个使用 280,000 字符旧正文，另一个使用 120,000 字符旧正文。各自工作窗口也用于摘要；估算后的首次摘要已经超过该窗口，因此预检按契约跳过首发，原本期待单次摘要的脚本收到分段请求。另两个 HTTP 入口用例复用了同一形状。在临时副本中，仅改变填充文本，使普通请求在 JSON 转义后溢出而摘要正文仍可一次装下；六个用例（87 项断言）和两个 HTTP 用例（28 项断言）分别全部通过。冻结白名单下未将这些测试副本写入仓库。实际脚本和输出见交接记录。

### 6.4 Round 2 返工与实测

基线 `93b60e66b4`，实施提交 `f0173f2fb1`。P3 在完整首发估值超过摘要模型物理输入上限时才跳过首发；进入恢复后，尾部候选与每段折叠继续按 `usable` 计费。上述 Round 1 的八个旧失败均使用仓库原测试输入和断言复验通过。

| 执行目录 | 实际命令（Bun 1.4.4） | 结果与实测耗时 |
| --- | --- | --- |
| 仓库根 | `./packages/sdk/js/script/build.ts` | 退出 0，0m9.292s；生成的 v2 JS SDK 类型中新增 checkpoint、exhausted |
| packages/client | `bun run generate && bun typecheck` | 退出 0，0m3.960s；两个生成目录零漂移 |
| packages/schema | `bun typecheck` | 退出 0，0m1.725s |
| packages/llm | `bun typecheck && bun test` | 301 pass、30 skip、0 fail；合计 0m3.945s |
| packages/opencode | `bun typecheck` | 退出 0，0m16.622s |
| packages/opencode | `bun test test/session/summary-recovery-budget.test.ts test/session/compaction.test.ts test/session/restoration.test.ts test/session/pbt-render-materials.test.ts test/session/prompt.test.ts test/server/session-prompt-overflow.test.ts test/session/pbt-compaction-progressive.test.ts` | 354 pass、2 skip、0 fail；166.64s |

六项 PBT 各运行 200 次，seed 为 `121084`。单独运行 `bun test test/session/pbt-compaction-progressive.test.ts` 得到 10 pass、0 fail，耗时 1.465 s。PBT-3 验证严格字典序。PBT-4 随机化正数固定开销，按隐藏窗口与「最小内容块 + 固定开销」独立判断能否接受；可成功样本的内容分组确保落在单 marker 段数上限内。巨型单单元另外由规划性质、T4 和持久段数上限回归覆盖。性能样本中，隐藏 reasoning 投影耗时 0.094 ms，Unicode 切分与拼接耗时 2.334 ms。

T1/T2 从真实模型投影验证 replay 在窗口内，并比较同一含工具事实的组在 replay 与摘要中的开销；同时检查六行单次折叠与一行两次连续折叠。T3 检查各候选只有一条判定记录以及最终成功计数。T6/T9 检查 P6 转段日志与零正文约束。再浓缩用例验证同预算下推进游标后仍可为新滚动摘要再浓缩一次。新增边界单测覆盖游标恰好到达/超过单元末尾和一个剩余 UTF-16 码元遇到代理对。

### 6.5 PR #123 失败回合留尾回放（Round 3）

基线 `29d8acc65f`，核心实施提交 `70a686effb`，过期 PBT 预言同步提交 `040c1cca1b`。T11 通过真实 HTTP 入口在 `tail_turns: 1` 下执行压缩与下一条普通请求。旧实现已生成摘要并保留最近 user、失败 assistant 的两个原 ID，但下一请求缺少已完成的调用。修复后摘要前缀只含较早历史，`n = 2`；首条普通请求中同一 `call_t11_completed` 对应 assistant 工具调用和含 `T11_UNIQUE_RESULT` 的 tool 响应，且不含失败 reasoning。

普通回放使用 `assistantVisible` 判断是否有可见证据，失败回合通过 `assistantFailed` 限定为仅回放工具。摘要复用相同失败谓词，仍保留有界局部正文。单测覆盖 OutputLengthError 和 APIError、completed/error 结果、同一回合中的 pending/running 中断占位以及缺少已执行工具时的空投影。T1/T2 的成本对照改用只有局部正文的失败组。PBT-2 使用 seed `121084`、200 次，按生成的错误类型和工具状态独立核对 `serializeUnits` 与 `MessageV2.toModelMessagesEffect` 结果及 reasoning 哨兵。

`restoration.test.ts` 中的 `retainedFileVersions` PBT（seed `600806`，300 次）原 `read_hidden_error_assistant` 分支按旧语义预期忽略带错 assistant 的已完成 `read`。在 B12 下该完整 `read` 结果真实回放给续行模型，由 `restoration.ts` 复用 `MessageV2.assistantVisible` 去重完全一致；经维护者批准后已于 `040c1cca1b` 同步该测试预言（`read_completed_on_failed_assistant`），原 seed 300 次全过。

在 `packages/opencode` 主 agent 独立复跑（`040c1cca1b`，Bun 1.4.5）：

| 实际命令 | 输出 |
| --- | --- |
| `bun typecheck` | 退出 0（`tsgo --noEmit`） |
| `bun test test/session/restoration.test.ts` | 24 pass、0 fail（370 expect()，3.14s，含 `retainedFileVersions` PBT seed `600806` 300 次） |
| `bun test test/session/pbt-compaction-progressive.test.ts` | 10 pass、0 fail（289,099 expect()，2.23s；`serializeMs: 0.057ms`、`splitMs: 7.57ms`） |
| `bun test test/session/message-v2.test.ts test/session/summary-recovery-budget.test.ts test/session/compaction.test.ts test/session/restoration.test.ts test/session/pbt-render-materials.test.ts test/session/pbt-compaction-progressive.test.ts test/session/prompt.test.ts test/server/session-prompt-overflow.test.ts` | **409 pass、2 skip、0 fail**（沙盒内 406 pass / 2 skip，另 3 项调用宿主 `ripgrep` 二进制的 `prompt.test.ts` 用例放行后 3/3 pass） |
| 禁区零差异 + `git diff --check` + Round 3 独立盲审（`27644a72`） | 全通过；盲审结论 **PASS（0 Critical / 3 Warnings / 11 Verified）** |

---

## 第七部分：代码更新清单（ccv-core §7.1 第七部分）

### 7.1 允许改动文件白名单（计划）

| 文件 | 函数 / 行号（基线 `origin/dev`） | 改动概述 | 状态（修复后回填） |
| --- | --- | --- | --- |
| `packages/schema/src/v1/session.ts` | `CompactionPart` (`L195-205`) | 新增 `CompactionCheckpoint`、`CompactionExhausted` schema 并在 `CompactionPart` 添加可选字段 `checkpoint`、`exhausted` | 已实施（41aac20100、0bedc994ee；见 §6 测试记录） |
| `packages/client/src/generated/**` & `packages/client/src/generated-effect/**` | 自动生成物 | 在 `packages/client` 运行 `bun run generate` 同步（严禁手改） | 已运行生成器并通过类型检查；当前 ClientApi 不引用 V1 CompactionPart，两目录零差异 |
| `packages/sdk/js/src/v2/gen/types.gen.ts` | legacy JS SDK 生成入口 | 通过官方脚本生成 CompactionCheckpoint、CompactionExhausted 以及两个可选字段 | Round 2 已生成（`f0173f2fb1`）；脚本只重新生成 `src/v2/gen`，对 `src/gen` 只运行格式化，后者零差异 |
| `packages/llm/src/provider-error.ts` | `patterns` (`L4-33`) | 新增防误判的 `at least [\d,]+ input tokens` 溢出匹配规则 | 已实施（41aac20100、0bedc994ee；见 §6 测试记录） |
| `packages/opencode/src/session/summary-budget.ts` | 全文件 (`L1-83`) | 导出共享枚举/常量表、`providerInputFloor`、`splitOversizedText`、`truncateUtf16Safe`、`compactionFingerprint` 及纯分块规划辅助函数；保留既有导出签名 | Round 2 已改，越过脏偏移指向的已完成单元，见 `f0173f2fb1` |
| `packages/opencode/src/session/compaction.ts` | `serialize` (`L54-93`), `prune` (`L349`), `processCompaction` (`L385-705`) | 实现 `isHiddenFailedAssistant`/`serializeUnits`、`prune` 跳过失败摘要、`runIntermediateChunk`、`planProgressiveChunk`、`# Step P1:`–`# Step P9:` 主控状态机与零内容结构化诊断日志 | Round 2 见 §6.4；Round 3 对齐失败判定与工具可见性，`70a686effb`，见 §6.5 |
| `packages/opencode/src/session/session.ts` | `fork` (`L847-852`) | 重映射 `CompactionPart.checkpoint.{head_end_message_id,last_message_id}`（截断缺失时清空），清空 `exhausted` | 已实施（41aac20100、0bedc994ee；见 §6 测试记录） |
| `packages/llm/test/provider-error.test.ts`（或现有错误测试） | 新增用例 | 覆盖 T8 溢出识别与非溢出防误判 | 已实施（41aac20100、0bedc994ee；见 §6 测试记录） |
| `packages/opencode/test/session/summary-recovery-budget.test.ts` &/或 `pbt-compaction-progressive.test.ts` | 新增 PBT-1..PBT-6 + T8 | 落实 §6.2 全部 6 项必选 PBT（保留原有 `recoveryBoundaries` PBT） | Round 2 见 §6.4；Round 3 对齐失败判定与工具可见性，`70a686effb`，见 §6.5 |
| `packages/opencode/src/session/message-v2.ts` | `assistantVisible` (`L137-144`), `toModelMessagesEffect` (`L259-388`) | PR #123 review 批准定点开放：新增 `assistantFailed` 单源谓词；`assistantVisible` 放行含已执行工具（`completed`/`error`）的带错 assistant；`toModelMessagesEffect` 对此类失败回合仅投影 `tool` parts（省略 `reasoning`/`text`/`step-start`）；`filterCompacted`/`isOriginal`/`latest` 零修改 | Round 3 已改并通过定向回归，`70a686effb`，见 §6.5 |
| `packages/opencode/test/session/message-v2.test.ts` | 新增用例 | 验证带错 assistant 含已完成/出错工具时仅投影工具调用与结果、省略失败 reasoning 与残缺 text，无工具或仅 pending 工具时仍完全隐藏 | Round 3 已改并通过定向回归，`70a686effb`，见 §6.5 |
| `packages/opencode/test/session/compaction.test.ts` | `L1059-1171` + 新增用例 | 升级 `cap-below-target`/`retention-disabled`/`reject-again` 契约断言，补齐 T1–T7、T9 及 T11（`tail_turns: 1` 失败回合留尾捕获压缩后首条普通模型请求）；调整 T1/T2 成本分离断言改用无工具失败回合组 | Round 3 已改并通过完整复验，`70a686effb`，见 §6.5 |
| `packages/opencode/test/session/restoration.test.ts` | `retainedFileVersions` PBT (`L1128-1190`) | 经维护者批准同步 B12 过期预言：将 `read_hidden_error_assistant` 更新为 `read_completed_on_failed_assistant`，与 `restoration.ts` 复用 `MessageV2.assistantVisible` 去重语义保持一致 | Round 3 已改并通过原 seed `600806` 300 次复验，`040c1cca1b`，见 §6.5 |

### 7.2 明确禁区（零修改保护文件，Step 5 路径 A 机械检查）

以下模块**严禁在本子计划中修改**（任何触碰视为契约违例，除非先走 §1.1 向主 agent 报告并获书面批准）：
- `packages/core/src/session/compaction.ts`（V2 压缩，与本项目无关，不在范围内）
- `packages/opencode/src/session/message-v2.ts` 中的 `filterCompacted` / `isOriginal` / `latest`（PR #123 review 仅定点放行 `assistantFailed` / `assistantVisible` / `toModelMessagesEffect`）
- `packages/opencode/src/session/restoration.ts`（`comprec-1-restoration` 已验收，不得回退或修改其去重/预算契约）
- `packages/opencode/src/session/processor.ts`（既有 `summaryOverflow` 回滚与 `OutputLengthError` 语义保持不动）
- `packages/opencode/src/session/prompt.ts`（既有 compaction task arm 与单次 `SessionRestoration.apply` 调用点保持不动）
- 任何 SQLite Drizzle 迁移文件（`packages/core/migration/**` 等——零 DB 迁移契约）

---

## 第八部分：文档更新清单（ccv-core §7.1 第八部分 — 必填）

本次修复涉及新 Schema 字段、共享枚举、新核心流程（`P1–P9`）与子计划 `expectations.md`，按 §7.1 规则**必须全部同步**：

| 文档路径 | 要改什么 | 状态（修复后回填） |
| --- | --- | --- |
| `docs/fixes/session-fix-compaction-progressive-recovery.md` | 落盘本文档；实施完成后回填第六/七/八部分实际测试名、命令输出、PBT seed 与 commit hash | Round 2 & Round 3 已完整回填 §6.4/§6.5、§7.1 与本清单并经独立复验签收 |
| `docs/design/compaction-recovery/subplans/comprec-2-progressive-summary.md` | 新建子计划细化索引（指向并摘要本文第四部分的数据结构、P1–P9 流程与论证） | Step 0 已落盘 |
| `docs/audits/comprec-2-progressive-summary/expectations.md` | Step 0 先行落盘 10 节契约清单；Step 5 回填实现位置与双验证结果 | Round 2 & Round 3 已全部回填签收 |
| `docs/audits/comprec-2-progressive-summary/audit-report.md` | Step 5 路径 B 独立盲审 subagent 产出（执行 agent 不写此文件） | Round 1 + Round 2（0 Critical PASS）+ Round 3（0 Critical PASS）已落盘 |
| `docs/audits/comprec-2-progressive-summary/decisions.md` | Step 5 主 agent 处置全部 ⚠️ 项记录 | Round 1 + Round 2 + Round 3 全部处置已落盘签收 |
| `docs/design/compaction-recovery/architecture.md` | 追加“渐进分段恢复扩展概述（子计划 `comprec-2-progressive-summary`）”小节，补充 `CompactionPart.{checkpoint,exhausted}` 与 `P1–P9` 跨子计划衔接点 | 已同步（与本文验收记录同一提交） |
| `docs/fixes/session-fix-summary-overflow-tail.md` | 顶部补充演进注释（遵循 §8.3 不删除历史文档，标注“后续渐进分段恢复与失败回合治理见 `session-fix-compaction-progressive-recovery.md`”） | 已同步（与本文验收记录同一提交） |

---

## 附录 A：给 Codex 的执行派工单与验收红线（ccv-core §1.3 Step 1）

> **致执行 Agent（Codex）**：本任务采用 `ccv-core` 契约驱动交付流程。你负责 **Step 1–3 实施与自测**；完成后主 agent 将启动 **Step 5 双验证（路径 A 机械检查 + 路径 B 独立盲审 subagent）** 逐条对照 `docs/audits/comprec-2-progressive-summary/expectations.md` 验收。

1. **开始前必读**：
   - 本文全部 8 部分（尤其第四部分 `§4.1`–`§4.4` 与第七部分禁区清单）。
   - 配套 `docs/audits/comprec-2-progressive-summary/expectations.md` 全部 10 节。
   - 仓库根目录 `AGENTS.md`（全部 TypeScript 风格规范与命令规范）。
2. **机械化实施硬约束（Step 5 路径 A 逐项核对）**：
   - **Schema 字段名 100% 精确一致**：`CompactionPart.checkpoint`（`head_end_message_id`, `last_message_id`, `last_char_offset?`, `summary`, `chunks_completed`, `effective_budget?`, `updated`）与 `CompactionPart.exhausted`（`attempts`, `reason`, `fingerprint`, `message`, `updated`）。
   - **共享常量单源引用**：所有枚举和阈值必须从 `packages/opencode/src/session/summary-budget.ts` 导入，严禁在 `compaction.ts` 或测试中重新定义魔法数字或字面量数组。
   - **流程步骤注释**：在 `packages/opencode/src/session/compaction.ts` 的对应位置必须完整标注 `// # Step P1:` 至 `// # Step P9:`（包含 `// # Step P7a:` 与 `// # Step P7b:`，确保 grep 校验全覆盖）。
   - **严守禁区**：零改动 §7.2 列出的全部受保护文件；如需修改任一受保护文件，必须先停止并说明理由上报主 agent。
   - **严守 `AGENTS.md` 代码风格**：不用 `else`（用早返回/三元）、优先 `const`、不用 `any`、禁用 star import 与 aliased import、Effect generator 中先绑定 Service 再调方法。
   - **必须重新生成客户端与 SDK 类型**：修改 `packages/schema/src/v1/session.ts` 后，必须在 `packages/client` 目录运行 `bun run generate` 并检查 legacy JS SDK（`./packages/sdk/js/script/build.ts`，因 `packages/sdk/js/src/gen/types.gen.ts` 与 `src/v2/gen/types.gen.ts` 均导出 `CompactionPart`），生成物纳入 diff（禁止手动编辑生成目录）。
3. **必跑验证命令（严禁在 repo 根目录直接跑 `bun test` 或 `tsc`）**：
   - `./packages/sdk/js/script/build.ts`
   - `cd packages/client && bun run generate && bun typecheck`
   - `cd packages/schema && bun typecheck`
   - `cd packages/llm && bun typecheck && bun test`
   - `cd packages/opencode && bun typecheck`
   - `cd packages/opencode && bun test test/session/summary-recovery-budget.test.ts test/session/compaction.test.ts test/session/restoration.test.ts test/session/pbt-render-materials.test.ts test/session/prompt.test.ts test/server/session-prompt-overflow.test.ts test/session/pbt-compaction-progressive.test.ts`（保留 seed 与耗时记录）
4. **交付证据清单**：
   - 修改文件列表与 `git diff --stat`（含零修改禁区自检 `git diff --quiet <protected-files>` 结果）。
   - 上述全部命令的真实执行结果（含通过数、PBT 运行次数与 seed、单测耗时）。
   - 任何遇到的设计疑点、边界取舍或未解问题（按 §1.1 诚实报告，禁止自行修改契约）。

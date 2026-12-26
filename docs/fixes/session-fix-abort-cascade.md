# 修正方案 — session：session.abort 级联取消全部子 agent job（esc 团灭后台子 agent）

> 对应 issue #87 第 1 点（lihaokun/opencode）。按 workflow §7.1 八部分组织；第一至五部分修复前完成，第六至八部分修复前列计划、修复后回填。

## 第一部分：现象与复现

### 现象

TUI 中主 agent 运行时按两次 esc（5 秒内）打断本轮 run，所有正在后台运行的子 agent **同时被取消**，而不是继续在后台运行。用户预期：esc 只打断主 agent 本轮，子 agent 的结果照常回填父会话。

### 最小复现用例

1. 主会话发起 prompt，模型回复中调用 `agent` 工具启动子 agent（delegation job 在后台跑）
2. 主 agent 继续跑（或 hang 在 LLM 流上）
3. 调 `POST /session/{parentID}/abort`（即 esc 两次的落点）

预期：父会话 runner 被取消、本轮 assistant 以 aborted 收尾；子 agent job `status === "running"` 不变，完成后经 `reportRunEnd` 通知父会话。
实际（修复前）：子 agent job 一并变为 `cancelled`，收尾通知变成取消路径。

### 出错代码路径

- `packages/tui/src/config/keybind.ts:97` — `escape` → `session.interrupt`
- `packages/tui/src/component/prompt/index.tsx:438-449` — 双击判定 → `sdk.client.session.abort`
- `packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts:246-249` — abort handler → `promptSvc.cancel(sessionID)`
- `packages/opencode/src/session/prompt.ts:175-178` — `SessionPrompt.cancel` → `state.cancel`
- `packages/opencode/src/session/run-state.ts:81-89` — **根因点**：`SessionRunState.cancel` 无条件先调 `cancelBackgroundJobs`
- `packages/opencode/src/session/run-state.ts:117-149` — `cancelBackgroundJobs` 沿 `metadata.parentSessionId` / `metadata.sessionId` **传递扩散**，取消整棵子树的 running job
- `packages/opencode/src/agent-management/lifecycle.ts:284-290` — delegation job 的 `id` 即子会话 id、`metadata.parentSessionId` 指向父会话，因此扩散必然命中全部子 agent

### 预期行为 vs 实际行为

- 预期：abort 语义 = 「停掉这个会话自己的当前 run」；子 agent 生命周期只由显式入口（`agent_stop` 工具、删除会话）管理
- 实际：abort 隐式承担了 `agent_stop` 的「停整棵子树」语义

## 第二部分：根因分析

**症状**：esc 后子 agent 全部消失。

**根因**：`SessionRunState.cancel` 把两种不同语义捆在一个入口里——

1. **abort 语义**（HTTP `session.abort`，esc）：只停该会话的 runner；
2. **teardown 语义**（`agent_stop`、删除会话）：停掉该会话及其后代的一切在跑工作。

`cancelBackgroundJobs` 的 transitive 扩散是给 teardown 语义写的，但 abort 路径复用了同一函数且无开关。子 agent 的 job fiber fork 在 `BackgroundJob` 的独立 scope 里（`packages/core/src/background-job.ts:162-177`），父 runner 的 `Fiber.interrupt` 本身**传不到**它——级联完全来自 `cancelBackgroundJobs` 这一步。把它从 abort 路径摘掉即恢复正确语义，父 runner 中断时 `agent` 工具 part 照常标 `Cancelled`（`prompt.ts:438-457` 的 `onInterrupt`），子 job 不受影响。

**对照（参考实现）**：`AgentLifecycle.stop`（`lifecycle.ts:401-465`）是仓库内「有意级联」的规范实现——它自己经 `tree.descendants` 枚举整棵子树、逐层显式 cancel。这说明级联应该由**调用方显式要求**，而不是 `cancel` 默认隐含。本修复消除根因（拆开两种语义），不是绕过。

**不是根因的候选**（已排除）：

- `Runner.cancel`（`effect/runner.ts:200-231`）只动本会话 fiber，无辜；
- `startDelegation` 的 `Effect.onInterrupt(() => ops.cancel(child))`（`lifecycle.ts:264`）只在 job fiber 自身被中断时触发，abort 不触碰 job fiber；
- TUI 双击判定（`prompt/index.tsx:444`）只是触发方式，改它治标。

## 第三部分：参考实现对照

同上：`AgentLifecycle.stop` 显式枚举 + 显式 cancel vs `SessionRunState.cancel` 隐式扩散。同一输入（对父会话发起停止）：

- `agent_stop`：枚举子树 → 逐成员 `runState.cancel(member)` → 每个成员自身的 job（`job.id === member` 或 `metadata.sessionId === member`）都被取消，后代因被枚举为成员同样被取消 → 整树停止，**不依赖 transitive 扩散**（扩散在逐成员 cancel 下是冗余覆盖）。
- abort（修复后）：只 `cancel(sessionID, { cascade: false })` → 只停 runner，job 不动。

差异点即根因：唯一的 transitive 扩散调用在 `run-state.ts:82`，且被 abort 共享。

## 第四部分：修复方案

修什么（三处，全部向后兼容的可选参数）：

1. `packages/opencode/src/session/run-state.ts` — `cancel(sessionID, options?: { cascade?: boolean })`：`cascade === false` 时跳过 `cancelBackgroundJobs`。**默认 `true`**（保持今天的行为，改动面最小）。
2. `packages/opencode/src/session/prompt.ts` — `SessionPrompt.Interface.cancel` 增加同样的可选参数并透传；`AgentPromptOps.cancel`（`lifecycle.ts` 消费的窄接口）不改，实现处照旧单参。
3. `packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts:247` — abort handler 显式传 `{ cascade: false }`。

为什么这样修：abort 的 HTTP 入口是「打断这个会话」的唯一语义来源；把级联开关放在 `SessionRunState.cancel` 上、由 teardown 类调用方（`agent_stop`、workspace warp）继续用默认级联，abort 单点关闭，两种语义各归各位。

各调用方修复后的行为：

| 调用方 | 传参 | 行为 |
|---|---|---|
| HTTP `session.abort`（esc / IDE abort） | `{ cascade: false }` | 只停本会话 runner（**本次修复**） |
| `AgentLifecycle.stop`（agent_stop 工具） | 不变（默认级联） | 逐成员 cancel + 扩散，整树停止 |
| `Session.remove` → `Session.cancelBackgroundJobs`（`session.ts:1042-1057`） | 不经过 runState | 删除时逐层递归取消，不变 |
| workspace warp（`control-plane/workspace.ts:584`） | 不变（默认级联） | 迁移时停本地在跑工作，不变 |

修改后的预期行为（用复现用例走一遍）：abort 后父 runner 中断、assistant message 记 `MessageAbortedError`；子 job `running` 不变；子完成后 `reportRunEnd` 发布 `Agent completed: …` 并唤醒父会话（#53 已打通的 parent wake 通道）。

### 修订（review 第二轮，rebase 到含 PR #60 的 dev）

合入前 maintainer 拍板：**`cascade: false` = 只中断本会话自己的 runner**——既不取消子 agent job，**也不取消本会话自己启动的后台 shell**（停子 agent 用 `agent_stop`，停后台 shell 用 `shell_kill`）。实现按 dev 上 `cancel` 的新结构（PR #60 合入后）重写，不是把旧行 `if (cascade !== false) cancelBackgroundJobs(...)` 塞回去：

- `cascade === false` → 直接 `stopRoot`（`existing.cancel`，无 runner 则 `status.set idle`）后返回；**完全跳过** `expandPersistedDescendants`、`cancelBackgroundJobsPass`、后代 runner 取消、`includeRoot` 防重唤醒循环。
- 默认路径（`agent_stop`、`Session.remove`、`DELETE /session/:id`、workspace warp）逐字不动，PR #60 的级联与 T10 replacement-run 契约完整保留。

**已被接受的后果（maintainer 语义的一部分，此处显式记录）**：abort 后仍存活的后台 shell 完成时，`ShellTool.backgroundRun` Step P7 经 `ops.deliverAsync` 投递 `[shell task finished] …` 到本会话 → `prompt()` 写一条 user 消息 → `loop()` → `ensureRunning` 的 `Idle` 分支 `startRun`——**刚被 esc 停掉的会话会在 shell 结束时自己再跑一轮**。这与子 agent 完成后 `reportRunEnd` 唤醒父会话是同一机制、同一语义（PR 描述与 devlog 第一轮本就写明「子完成后经既有通知唤醒父会话」）。此前该路径不可达，因为默认级联把 shell 一并杀掉、不再有完成通知；`shell.ts` 的 metadata 注释「a stopped session is never woken by the completion notification」对 abort 路径不再成立，已改为注明 abort 是例外。

**范围声明**：本修复只动 TUI/CLI 实际走过的 V1 链路（`SessionPrompt`）。`packages/core` 的 V2 `SessionRunner` 是平行 runtime，产品主路径零 V2 消费者（见 CLAUDE.md 已知限制），本issue 不涉 V2；若日后 app/serve 启用且发现同型级联，另行开单。

### 修订（review 第三轮，2026-12-21）：HTTP abort 默认 own-run-only，`?cascade=true` 显式级联；后台通知不结算活跃 revert

Maintainer 第三轮 review 的 P1-1 与 P1-4，核实后均成立：

**P1-1**：第二轮把 HTTP abort handler 写成无条件 `{ cascade: false }`，但 `cli/cmd/run.ts` 的 agent-wait 超时清理（`rootIdle && working.size > 0` 分支）与 `acp/service.ts` 的 `abortBackingSession`（`session/close`、`session/cancel`）都调用这个端点做 **teardown**——对已 idle 的根会话 abort 变成空操作，卡住的子 agent 永远泄漏。

修法（与 maintainer 建议一致）：`AbortQuery` 增 `cascade?: QueryBoolean`（wire 形式 `"true" | "false"`），handler 改为 `cancel(sessionID, { cascade: ctx.query.cascade === true })`——**默认 own-run-only**（TUI esc 的语义不变），teardown 调用方显式传 `cascade: "true"`：

| 调用方 | 传参 | 理由 |
|---|---|---|
| TUI esc（`prompt/index.tsx` 双击） | 不传 | 打断本会话本轮；子 agent / 后台 shell 存活，完成通知会唤醒本会话 |
| `cli/cmd/run.ts` agent-wait 超时清理 | `cascade: "true"` | 根已 idle、仅子 agent 在跑；不级联则子 agent 泄漏 |
| `acp/service.ts` `abortBackingSession` | `cascade: "true"` | `session/close` / `session/cancel` 是 teardown |
| TUI `/undo`（revert 前） | `cascade: "true"` | 用户在撤回整棵树的输出，先整树停 |

SDK（`packages/sdk/js` v2）经 `bun ./script/build.ts` 重新生成，`SessionAbortData.query` 带 `cascade?: "true" | "false"`。`packages/client` 从 `@opencode-ai/protocol/api` 生成、legacy `src/gen` 冻结，均不受影响。

HTTP 级回归（`test/server/session-actions.test.ts` "abort cascade"）：idle 根会话 + 子会话 + agent job 在跑；`POST /session/{root}/abort`（无参）→ job 仍 `running`；`?cascade=true` → job `cancelled`。falsify：把 handler 改回无条件 `false`，`?cascade=true` 用例 RED。`run.ts` 的卡死子 agent 用例保留，但 run-record 关闭不是判别性 oracle（进程退出 finalizer 同样关闭它），判别性断言在 HTTP 层。

**P1-4**：esc 留活的后台任务在用户 Revert 之后完成时，完成通知经 `prompt()` 入口 → `revert.cleanup(session)` 在**无任何用户输入**的情况下物理删除被撤回消息并清除 revert 标记——用户依赖 `/redo` 恢复的消息永久消失。

修法：`prompt()` / `deliverAsync` 增可选 `overRevert: "defer"`：会话有活跃 revert 时**跳过 cleanup、也跳过 loop**（只持久化通知消息，不触发模型请求）。`shell.ts` Step P7 与 `agent-management/lifecycle.ts` 的 `reportRunEnd` 两处后台通知投递都传 `overRevert: "defer"`；HTTP `promptAsync` 与 `agentMessage`（用户主动投递）不传，行为不变。被推迟的通知在用户下一次主动 prompt（或 `/redo` 后）时随 cleanup 一起被清掉——与被撤回的消息同一命运，这正是"撤回"的语义。

回归（`test/session/prompt.test.ts` "a deferred notice over an active revert neither cleans up nor runs"）：seed 两轮对话 → `revert.revert` → `deliverAsync(..., { overRevert: "defer" })` → 消息数 4→5、revert 标记仍在、`llm.calls === 0`；随后真实 `prompt.prompt` → 标记清除、被撤回的一对消息删除、`calls > 0`。falsify：去掉 `deferred` 分支，用例在「标记仍在」处 RED。

## 第五部分：正确性论证

1. **根因消除**：级联的唯一来源是 `run-state.ts:82` 的无条件 `cancelBackgroundJobs`；abort 路径跳过它后，扩散链不复存在。子 job 的取消只剩显式入口（`agent_stop` 逐成员、`remove` 逐层递归、job 自身完成/失败），语义各自成立。
2. **不变量保持**：
   - `SessionRunState.cancel` 的 post（runner 转 Idle、status 置 idle/继续清理）不受影响——跳过的只是前置的 job 扫描，`existing.cancel` 分支逐字未动。
   - `cancelBackgroundJobs` 本体保留且签名不变，teardown 调用方行为逐字节等价。
   - `BackgroundJob.cancel` 幂等（`background-job.ts:294`：非 running 直接返回快照），`agent_stop` 下「逐成员 cancel + 扩散重叠」的双重取消无副作用，维持现状。
   - abort 后父会话 `assertNotBusy` 恢复可用、可重新 prompt——runner 分支未动，天然保持。
3. **无回归引入**：依赖第六部分用例 (a)(b)(c)(d)；其中 (c) 直接锁定 `agent_stop` 整树停止的既有断言（`test/agent-management/lifecycle.test.ts` "cancels the whole subtree and reports every member" 继续绿），(d) 锁定 `remove` 级联。

修订（review 第二轮）：

1. **根因消除**：abort 路径现在在任何树遍历之前短路，没有任何 job/后代被触碰；级联的唯一入口是默认路径。
2. **不变量保持**：`stopRoot` 与默认路径首 pass 的 root 分支是同一个 Effect（`existing.cancel` / `status.set idle`），runner 转 Idle、`onInterrupt`、status 发布逐字等价；默认路径的 `Effect.all([stopRoot, stopTree(false)])` 与改前等价。
3. **无回归**：`lifecycle.test.ts` 32/32、`run-state.test.ts` 3/3（含 T10 replacement run）在 rebase 后的分支上全绿；新增用例同时放 agent 子 job 与 `type: "shell"` 自有 job，`cascade: false` 两者都 `running`、默认两者都 `cancelled`。

## 第六部分：测试用例清单（计划）

| 类型 | 用例描述 | 状态（修复后回填） |
|------|---------|------------------|
| 回归 | `test/session/prompt.test.ts` "cancel with cascade false leaves subagent and own shell jobs running"：agent 子 job + `type: "shell"` 自有 job 同时在跑；`cascade: false` → 两者仍 `running`，父会话 runner 已 idle | 已加（第二轮扩展为双 job） |
| 新增 | 同上但默认参（不传 options）→ 两个 job 都被 `cancelled`（级联默认保持，锁 teardown 语义不回退） | 已加（第二轮扩展为双 job） |
| 新增 | `lifecycle.stop` 整树级联负例：既有 "cancels the whole subtree" 断言不修改、保持绿 | 已复跑：rebase 后 32/32 绿 |
| 新增 | abort 后子 delegation 完成仍回填父会话（经 lifecycle.create 真实 delegation：abort 父 runner → 放行子 job → 父收到 `Agent completed` 通知消息） | 未加：第一轮以 tmux 真实模型端测覆盖（子跑满 120s 后结果回填父会话），进程内用例留待后续 |
| 回归（第三轮，HTTP） | `POST /session/{idle root}/abort` 无参 → 子 agent job 仍 `running`；`?cascade=true` → `cancelled` | 已加: `test/server/session-actions.test.ts` "abort cascade" 两用例 |
| 回归（第三轮，P1-4） | 活跃 revert 上的后台通知（`overRevert: "defer"`）：不 cleanup、不 run、标记保留；下一次真实 prompt 正常 cleanup + 运行 | 已加: `test/session/prompt.test.ts` "a deferred notice over an active revert neither cleans up nor runs" |

## 第七部分：代码更新清单（计划）

| 文件 | 函数 / 行号 | 改动概述 | 状态（修复后回填） |
|------|------------|---------|------------------|
| `packages/opencode/src/session/run-state.ts` | `cancel` | 第二轮按 dev 新结构重写：`stopRoot` 前置，`cascade === false` 时短路返回；默认路径不动；`CancelOptions` docstring 改为「只中断本会话 runner」并写明 shell 唤醒后果 | 已改 |
| `packages/opencode/src/session/prompt.ts` | `Interface.cancel` + `cancel` | 签名加可选参数并透传 | 已改 |
| `packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts` | `abort` | 第二轮：传 `{ cascade: false }`；第三轮：改为 `{ cascade: ctx.query.cascade === true }` + `AbortQuery.cascade` | 已改（第三轮） |
| `packages/opencode/src/server/routes/instance/httpapi/groups/session.ts` | `AbortQuery` | 第三轮：增 `cascade: Schema.optional(QueryBoolean)` | 已改（第三轮） |
| `packages/opencode/src/cli/cmd/run.ts` | agent-wait 超时清理 | 第三轮：`abort({ sessionID, cascade: "true" })` | 已改（第三轮） |
| `packages/opencode/src/acp/service.ts` | `abortBackingSession` | 第三轮：`cascade: "true"` | 已改（第三轮） |
| `packages/tui/src/routes/session/index.tsx` | `/undo` 命令 | 第三轮：revert 前 `abort({ cascade: "true" })` | 已改（第三轮） |
| `packages/sdk/js/src/v2/gen/{sdk,types}.gen.ts` | `session.abort` 参数 | 第三轮：重新生成，带 `cascade` | 已改（第三轮） |
| `packages/opencode/src/session/prompt.ts` | `prompt` / `deliverAsync` | 第三轮：`options.overRevert === "defer" && session.revert !== undefined` → 跳过 cleanup 与 loop；`reportRunEnd` 传 defer | 已改（第三轮） |
| `packages/opencode/src/agent-management/schema.ts` | `AgentPromptOps.deliverAsync` | 第三轮：options 类型增 `overRevert` | 已改（第三轮） |
| `packages/opencode/src/tool/shell.ts` | Step P7 `deliverAsync` | 第三轮：`{ identity: "current", overRevert: "defer" }` | 已改（第三轮） |
| `packages/opencode/test/session/prompt.test.ts` | 新用例 | 第六部分回归 + 默认级联两条，均含 shell job | 已改 |
| `packages/opencode/src/tool/shell.ts` | `backgroundRun` metadata 注释 | 「a stopped session is never woken」对 abort 路径不再成立，注明 abort 是例外 | 已改（第二轮） |

## 第八部分：文档更新清单（计划）

| 文档路径 | 要改什么 | 状态（修复后回填） |
|---------|---------|------------------|
| `docs/devlog/2026-10-28-tui-esc-exit-message-menu.md` | 三合一修复 devlog（含度量段） | 已加；第二轮追加「review 第二轮修订」节 |
| 无契约文档涉及 — `SessionRunState.cancel` / `SessionPrompt.cancel` 的旧签名行为（无条件级联）未见任何 design/spec 文档声明；新增可选参数为纯扩展。`bgshell-1` 子计划（PR #60）的 Step P9 注释描述的是默认路径，abort 的 `cascade: false` 是其显式例外，已在该子计划的 expectations 中核对不受影响。 | 已核对 |
| `docs/audits/bgshell-1-background-exec/expectations.md` P9 行 | 第三轮：TUI esc 改为「不传 cascade（默认 own-run-only）」；teardown 调用方（run.ts / ACP / `/undo`）显式 `?cascade=true`；后台通知 `overRevert: "defer"` 不结算活跃 revert | 待改（本轮文档 commit） |

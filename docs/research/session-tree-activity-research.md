# 调研报告 — 会话树静默判定与被动活跃计数（session-tree-activity）

> 状态：调研完成，基于奥卡姆剃刀原则确立最终推荐方案。
> 关联 Issue：`#128`（`fcode run` 在 Round 2+ `agent_send` 与根会话后台 `bash(run_in_background: true)` 时提前以退出码 `0` 退出）、`#129`（用服务端被动活跃计数事件 `session.tree.activity` 取代 `agent.delegation` 与客户端 `working`/`owed` 状态机）。
> 关联正交 Issue（明确不纳入本次改动）：`#130`（V1 并发消息/分片持久化与手动 compaction/ID 复用竞态）、`#131`（3 级嵌套 `hasLiveDescendant` 中间层汇报抑制）、`#132`（`InstanceStore`/`InstanceState` 跨目录与同实例自销毁上下文传播、`tools.ts` detached Promise 与 `SessionProcessor` 250ms 清理超时、MCP/Permission/Question 取消加固）。

## 1. 问题现象与现状根因

### 1.1 问题复现路径

1. **Round 2+ `agent_send` 提前退出（`#128` 场景 1）**：
   - `fcode run` 启动父会话 `P`，第 1 轮调用 `agent` 创建子代理 `C`；`C` 完成后汇报唤醒 `P`。
   - `P` 在第 2 轮通过 `agent_send`（`packages/opencode/src/agent-management/inbox.ts:119` → `SessionPrompt.deliverAsync`）向已存在的 `C` 发消息，随后 `P` 结束本轮并进入 `idle`。
   - 现状仅在 `AgentLifecycle.startDelegation` 发布一次 `agent.delegation { status: "started" }`，Round 2+ `agent_send` 不再发布 `started`，也不经由 `BackgroundJob.start`；此时 `P` 已 `idle`、`working` 为空、`owed` 为空，`fcode run` 在 `C` 尚未回复前提前以退出码 `0` 退出。
2. **根会话后台 `bash(run_in_background: true)` 提前退出（`#128` 场景 2）**：
   - `P` 直接调用 `bash(run_in_background: true)`（`packages/opencode/src/tool/shell.ts:745`），工具注册 `BackgroundJob`（`type: "shell"`）后立即返回，`P` 本轮随后进入 `idle`。
   - 后台 shell 不发布 `agent.delegation`，也不产生子会话；`fcode run` 看到 `P` 进入 `idle` 且 `working`/`owed` 均为空，在后台 shell 退出并把完成通知送达 `P` 之前提前以退出码 `0` 退出。
3. **跨目录 / 跨事件源观测失真（`#129`）**：
   - `fcode run` 订阅的是单实例 `/event` 流，且在客户端用 `working`/`owed` 集合猜测分布式交接窗口（子代理 `idle` → `reportRunEnd` → 父会话 `busy`；shell 退出 → `deliverAsync` → 会话 `busy`）。
   - 子会话运行在不同目录/工作区时，实例级 `/event` 不可见其 `session.status` 与权限请求；且 `/global/event` 依赖 `GlobalBus` 异步转发，与 `EventV2` 无统一 FIFO 顺序保证。

### 1.2 现有基础设施盘点

| 现有设施 | 位置 | 能力与约束 |
|---|---|---|
| `AgentTree` | `packages/opencode/src/agent-management/tree.ts:71,121` | 已明确文档化 `H2`：会话 `parentID` 创建即绑定且永不变更，父链无环有界。 |
| `EventV2` & `EventV2Bridge` | `packages/core/src/event.ts`, `packages/opencode/src/event-v2-bridge.ts` | 统一事件总线与持久化事件存储；现有 `notify` 经异步 `Effect` 监听转发至 `GlobalBus`，尚缺同步 FIFO 通道。 |
| `BackgroundJob` | `packages/core/src/background-job.ts`, `packages/opencode/src/background/job.ts` | 进程内非持久化任务注册表（`type: "agent" \| "shell"`），已承载子代理初始委派与后台 shell；`packages/opencode/src/background/job.ts` 用 `InstanceState` 按目录隔离。 |
| `Runner<A, E>` | `packages/opencode/src/effect/runner.ts` | 单会话并发状态机（`Idle` / `Running` / `Shell` / `ShellThenRun`），支持 `shouldReArm` 续跑与 `cancel`；每会话单例常驻（`#85`）。 |
| `SessionRunState` | `packages/opencode/src/session/run-state.ts` | 维护每目录 `Runner` 映射与树级 `cancel` 级联（依赖 `cancelBackgroundJobsPass` 与 SQLite `Session.children`）。 |
| `SessionPrompt` | `packages/opencode/src/session/prompt.ts` | `prompt` / `command` 受理用户输入，`deliverAsync` 异步投递，`reportRunEnd` 在子代理结束后向父会话投递结果；`tool/shell.ts` 与 `agent-management/inbox.ts` 均复用 `deliverAsync`。 |
| `RunCommand` | `packages/opencode/src/cli/cmd/run.ts` | 非交互（`fcode run`）与交互（`fcode --mini`，位于 `run/runtime.ts`）入口；非交互模式现用 `working`/`owed` + `agent.delegation` 判定退出。 |

## 2. 学术文献与外部实现对照

### 2.1 分布式终止检测理论与外部成熟实现对照

会话树静默判定本质上是**动态进程树的终止检测（Termination Detection）问题**：

- **学术理论**：
  - **Dijkstra–Scholten（1980, Diffusing Computations）**：以任务树的调用边计数，父节点仅在自身空闲且所有子任务确认返回后回收信用。
  - **Mattern（1989, Credit-Recovery / Four-Counter）**：每个活跃计算单元（运行中的执行体或飞行中的投递消息）持有严格正信用（等价于活跃计数 `+1`），产生后继单元时**先分配信用再释放自身信用**，单元物理退出后回收信用（`-1`）。全局信用归零（`active == 0`）当且仅当既无活跃计算单元也无飞行中消息。
- **成熟外部实现对照与局限**：
  - **Rust `tokio_util::task::TaskTracker` / Go `sync.WaitGroup`**：均采用“派生前先 `+1`、退出时 `-1`、归零唤醒等待者”的被动信用计数原语，与本方案的 `acquire`/`release` 语义高度同构；但二者仅维护单个扁平进程内计数器，缺少按持久化会话树 `rootID` 聚合归属、跨目录/工作区路由解析，以及与事件流（SSE）因果保序广播的能力。
  - **Python Trio Nursery（`trio.open_nursery`）与结构化并发作用域（Effect `Scope` / Kotlin `CoroutineScope`）**：以词法嵌套父子作用域保证“子任务先于父作用域退出”，天然适合单次同步调用树；但在本系统中，Round 2+ `agent_send`、跨目录 `deliverAsync` 投递与后台 `bash(run_in_background: true)` 的生命周期跨越多个独立 HTTP 请求与会话轮次，无法绑定到单一词法父作用域，强行嵌套会违背既有交互式会话模型与后台任务独立性。
  - **Erlang/OTP Supervisor 与进程 `monitor` 树**：以进程级监控消息追踪树内活体节点并支持跨进程死亡通知，但其前提是每个逻辑会话对应独立常驻 actor 进程邮箱；OpenCode 的会话树元数据持久化于 SQLite，执行体按目录按需调度于 Effect 纤维池，无法直接套用 OTP 进程模型。
  - **启示**：汲取 `TaskTracker`/`WaitGroup` 的零间隙被动引用计数原语与 Mattern 信用回收交接公理，将其按 SQLite 会话树 `rootID` 索引化并嫁接到既有 `EventV2` 同步 FIFO 通道，既获得结构化并发的零间隙静默语义，又适配跨轮次、跨目录的异步代理与后台 shell 模型。

### 2.2 候选方案对比

| 方案 | 原理 | 优点 | 缺陷与取舍 |
|---|---|---|---|
| **方案 1：继续修补 `agent.delegation` + `working`/`owed`** | 为 `agent_send` 和 `bash(run_in_background)` 各自补发开始/结束协议事件 | 局部改动小 | 每增加一类异步入口（新工具、重入续跑、嵌套汇报）就出现新的交接间隙；客户端继续复制服务端状态机，治标不治本。 |
| **方案 2：轮询服务端状态接口** | CLI 定时轮询会话状态 + 后台任务列表 | 无新事件类型 | 轮询间隙仍无法观测飞行中 `deliverAsync` 投递；额外 HTTP 压力与退出延迟；难以区分瞬态交接与真实静默。 |
| **方案 3：主动状态投影 + 异步重路由/反重挂/因果取消大引擎** | 在树活跃度服务中额外引入异步 `WorkspaceAdapterRuntime.target()` 解析、同步回放期 `parent_id` 动态变更迁移、12 原语因果取消队列 | 企图把 3 个正交子系统耦合进同一模块 | 复杂度爆炸（120+ 函数、18 张内部 Map），且与 `AgentTree` 既有 `H2` 前提和既有取消语义（`prompt.test.ts:5778-5815`）冲突，违背奥卡姆剃刀。 |
| **方案 4（推荐）：奥卡姆剃刀版被动信用计数 `SessionTreeActivity` + `session.tree.activity`** | 严格遵循 Dijkstra–Scholten / Mattern 信用回收 3 公理：仅在 4 类物理执行边界（S1a 受理、S1b Runner、S2 BackgroundJob、S3 Delivery）同步 `+1`/`-1` 并经 `EventV2` 同步 FIFO 广播全局 `session.tree.activity` | 数学自然、单一事实来源（4 张有界轻表、5 个核心函数）、零交接间隙、`tool/shell.ts` 与 `inbox.ts` 零修改、自然覆盖 Round 2+ `agent_send` 与根后台 `bash` | 依赖显式前提 `H_parent`（与 `AgentTree` H2 一致）、`H_local`（进程内）、`H_cancel`（既有取消语义），明确将正交问题留给 `#130/#131/#132`。 |

## 3. 推荐方案与目标清单

采用**方案 4（奥卡姆剃刀版 `SessionTreeActivity`）**，目标清单如下：

- **G1 消除交接间隙，修复 `#128`**：Round 2+ `agent_send`、根/子会话 `bash(run_in_background: true)`、多级嵌套子代理（`run-process.test.ts:1151-1190`）在整棵会话树真正静默（所有执行体与飞行中投递物理结束）前，`fcode run` 永不提前退出。
- **G2 服务端单一事实来源，完成 `#129`**：以单一 4 字段事件 `session.tree.activity { rootID, sessionID, active, messageID? }` 取代 `agent.delegation` 与客户端 `working`/`owed` 集合，并彻底移除 `AgentEvent`。
- **G3 跨目录/跨事件源因果保序**：通过 `EventV2` 同步 FIFO 通道与 `/global/event` 单流订阅，保证 `session.tree.activity`（含 `active === 0`）严格晚于此前输出、状态与错误事件到达 CLI，并支持跨目录子会话与权限/问题自动应答。
- **G4 最小改动面与零回归**：零改动 `tool/shell.ts`、`agent-management/inbox.ts`、`session/compaction.ts`、交互模式 `fcode --mini`；保留 `Runner`、`BackgroundJob`、`SessionPrompt` 与 `httpapi-instance-context` 全部既有契约与测试。

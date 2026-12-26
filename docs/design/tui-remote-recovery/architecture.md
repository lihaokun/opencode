# 架构设计 — 完整 TUI 的远程恢复

使用方式和故障处理见[弱网使用手册](../../fixes/tui-fix-remote-recovery.md)，逐函数规约见[详细设计](./detailed-design.md)。本文描述客户端对现有 V1 HTTP 接口的使用，不要求服务端保存事件游标。

## 1. 范围与目标

判断依据是传输方式：`SDKProvider` 没有 `events` 参数时为远程模式。`fcode attach` 和本机显式指定 `--port`、`--hostname` 或开启 mDNS 的完整 TUI 都使用 HTTP/SSE。普通 worker 注入 `events`；`--mini` 使用其他客户端。

| 目标 | 主责模块 | 协作模块与验收条件 |
| --- | --- | --- |
| G1 发现断流并重新订阅 | `context/event-stream.ts` | `context/sdk.tsx` 管理订阅生命周期；隧道仍监听但无事件时也能重连 |
| G2 补齐断线窗口 | `context/sync.tsx` | `context/recovery.ts` 独立重试读取；当前会话即使前后都空闲也要刷新，成功项不等待失败项 |
| G3 保护正在操作的请求 | `sync.mergeRequests` | `routes/session/index.tsx` 在根会话保留当前审批目标，答完再切换 |
| G4 保留输入并防止重复执行 | `prompt/delivery.ts` | `component/prompt/index.tsx` 门控提交，`sync` 观察收件证据；不确定时仅允许用户取回或丢弃记录 |
| G5 区分连通、同步和送达 | `app.tsx` | SDK、Sync、Delivery 分别发布状态；用户能看到失败项并主动重连 |

## 2. 关键假设

- **H1** `/global/event` 只推送在线事件，不重放。正常首帧是 `server.connected`，之后每 10 秒有心跳。见 [global.eventResponse](../../../packages/opencode/src/server/routes/instance/httpapi/handlers/global.ts)。本地端口可访问不能证明旧流仍然可用。
- **H2** 同一服务、工作区及会话下，列表和历史 GET 提供读取时的快照，彼此不构成原子事务。消息、部件、审批、提问有稳定的唯一 ID，单份列表中 ID 不重复；会话内消息按创建时间、ID 排序。实时事件按接收顺序处理，GET 可乱序返回。
- **H3** `prompt_async` 的 204 只表示已调度，不保证用户消息已经持久化。普通提示、shell、服务端命令可携带 `messageID` 作为用户消息 ID；`agentMessage` 不接受客户端消息 ID。shell、command 和 agent 的成功应答可作为收件证据。见 [session handlers](../../../packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts)。
- **H4** V1 写请求没有通用幂等键。消息 ID 用于查证，不能让重复执行命令变安全。超时、404、断流都不能证明没有执行。假定下层不会自行重放 POST。
- **H5** SDK 将取消信号传给网络读取，`throwOnError` 使失败进入拒绝路径；事件循环能调度定时器。自动恢复依赖服务最终可达、认证仍有效且在预算内有响应。暂不处理服务端返回互相矛盾的身份数据或永久分区下的最终一致性。

## 3. 共享数据结构

| 类型 / 字段 | 写入者 → 消费者 | 值域、身份和生命周期 |
| --- | --- | --- |
| `GlobalEvent { directory, workspace?, payload }` | SDK → Event → Sync | `payload` 为带类型的事件；按批次投递，`sync` 类型另有消费者，不作 V1 业务事件处理 |
| `connection()` | SDK → App、Prompt | HTTP 从 `connecting` 开始，收到事件变 `connected`，断流或替换订阅变 `reconnecting`；worker 初值为 `connected` |
| `RecoveryItem`、`RecoveryError` | Recovery ↔ Sync → App | 操作限于 `history/session/todos/diff/session list/status/permissions/questions`；错误 `message` 是操作名和有限原因，原始 `cause` 不进入底栏 |
| `recovery()`、`recoveryError()` | Sync → App | 初值 `idle`；每轮从 `syncing` 开始，可进入 `retrying`，全轮结算后 `idle` 或 `failed`；新轮清除旧原因，`idle` 时无错误原因 |
| `Message { id, sessionID, role, time, … }`、`Part { id, messageID, sessionID, … }` | SSE、历史 → Sync、Delivery、Session | 消息按会话分组，部件按消息分组；每会话保留最近 100 条消息。只有 `user` 消息可确认输入 |
| `PermissionRequest`、`QuestionRequest` | SSE、列表 → Sync → Session | 各自以 `id` 标识，按 `sessionID` 分组、组内 ID 升序；收到答复或问题被拒绝后移除 |
| `PromptInfo { input, parts, mode? }` | Prompt ↔ Route、History、Delivery | 原文、附件或粘贴占位信息及 `normal/shell` 模式；待确认副本独立于可编辑草稿 |
| `pending[sessionID]` | Delivery → Prompt、App | 空或 `{ id, kind, draft, state }`，`kind` 为 `prompt/command/shell/agent`；`sending → unknown`，确认或显式处理后移除。仅属当前进程；agent 的 `id` 只标识本地尝试 |

## 4. 核心流程与接口规约

### 4.1 从断流到可用快照

1. **SDK → EventStream**：挂载时传入客户端及 `receive(GlobalEvent)`、`disconnected()`，得到停止函数。订阅者独占超时、重试和清理。收到帧即通知连通，再经 SDK 批量投递；流结束、异常或静默超时触发断线通知。手动 `/reconnect` 先停止旧订阅，再立即发起新订阅。
2. **Event → Sync**：首次正常连接由 `bootstrap` 初始化。再次收到 `server.connected`，或远程首帧晚于初始加载阶段时，启动 `resync()`。重订阅和新一轮读取是两个时点：收到连接事件才替换旧恢复轮。
3. **Sync → Recovery**：每轮创建独立的 `signal`、变化集合和 `read(item, request, cancel?)`。调用方只传可重复的读取，`request` 必须使用传入的信号、错误策略和可选 fetch；返回解析后的结果或抛错。只有读取进入重试，写 store 和送达回调在成功之后执行一次。
4. **Sync → Store**：并行读取当前会话、会话列表、状态、审批、提问。单会话又并行取历史、详情、待办、差异。状态返回后刷新其他已加载且仍可能忙碌的会话，空闲会话下次访问再读。每项提交前检查轮次或会话跟踪器，并按实时变化合并。整轮结束前收到 `session.deleted`，撤销该会话的读取及失败提示，即使其读取已结束也不计入终态。仅切换视图不撤销。所有分支结算后发布终态，失败不回滚其他成功项。
5. **Store → Session**：审批和提问分别按请求 ID 选择快照或实时值，根视图聚合子树。原目标尚在则继续显示它，否则取下一条。审批的展示优先级高于提问。

### 4.2 从提交到核对

1. **Prompt → Delivery**：断线或本会话仍有待确认输入时，提示并保留草稿。新会话创建成功后再次检查内容、模式和连接；发生变化就带当前草稿跳转，交给新 Prompt 首次绑定，不发送消息。其余情况调用 `send(sessionID, kind, draft, submit)`，返回是否接纳；只有接纳才清空输入并记历史。
2. **Delivery → SDK**：先保存草稿副本和唯一尝试 ID，再调用一次 `submit(id)`。普通提示走 `prompt_async`；子 Agent 仅发送目标会话和内容。执行成功、收件确认和 HTTP 调度成功是不同事实（H3）。
3. **Sync → Delivery**：实时消息和有效历史调用 `observe(message)`；匹配会话、ID 和用户角色才解锁。写入失败或等待 15 秒后 `check(sessionID, id)` 按 ID 只读查询，命中则移除并通过 `sdk.reconnect()` 刷新；无法确认则标为 `unknown`。
4. **Prompt → Delivery**：`/recover` 经用户确认后再核对，仍未知且当前编辑器为空才填回草稿；`/dismiss` 经确认只移除本地记录。两条命令都受原会话、尝试 ID 和编辑器生命周期约束。
5. **App**：连接未就绪时优先显示连接状态；连通后按同步状态显示进度、可重试原因或手动重连提示。当前会话的送达提醒独占另一行，不能被同步状态覆盖。

## 5. HTTP/SSE 分布式契约

| 维度 | 约定 |
| --- | --- |
| 连接 | 一条长期 `/global/event` 响应，快照和提交是独立 HTTP 请求；退出取消客户端工作。关闭连接不等于撤销服务端任务 |
| 截止时间 | SSE 从建连起连续 60 秒无事件即取消；单次恢复读 30 秒，历史以收到响应及非空数据块刷新空闲计时；含等待在内整轮 5 分钟。远程建会话 30 秒、按 ID 核对 8 秒。15 秒触发核对并非取消写入；其他写入不另设本层连接或执行期限 |
| 重试与幂等 | SSE 禁用 SDK 内部重试，客户端从 1 秒指数退避到 30 秒，无抖动，收到事件复位，停止前不限次数。恢复 GET 失败后分别等 2/4/8 秒，最多 4 次尝试。送达 GET 单次，用户可再次核对。恢复机制不重试写入 |
| 交付与顺序 | 每次接纳至多发起一次提交，不承诺恰好执行一次。流内按接收顺序，跨连接可能丢事件；快照与流没有全序，以读取期间记录的实时变化优先 |
| 失败 | 假设服务可停机、网络可分区或缓慢。断线时允许继续编辑；部分读取失败保留旧值并提示，其他读取继续。写结果不可知时保留输入，由用户判断 |
| 状态与会话 | 重用服务地址、目录、认证和工作区，以会话 ID 重读，而非延续旧连接游标。重启客户端不恢复进程内的 pending |
| 背压与流控 | SSE 在约 16 ms 窗口内批处理，无应用层固定队列上限、丢帧策略或上游限速协议。历史使用流式转发，展示窗口 100 条；并行量随已加载的活跃会话增长。每会话最多接纳一条未确认输入，第二条直接拒绝 |

## 6. 跨模块不变量及正确性论证

| 不变量 | 如何维持 |
| --- | --- |
| I1 同一 SDK 至多一个有效远程订阅所有者 | SDK 先停后启；旧流检查取消信号，停止函数同时撤销待执行的重试 |
| I2 新轮使旧轮失去写权限 | `resync` 先取消旧控制器；各读取提交前查信号，单会话还比较跟踪器身份，旧轮不发布终态 |
| I3 受跟踪的实时变化不被晚到快照覆盖 | 事件先记变化键，状态按会话、消息和部件按 ID 选取实时值；实时删除对应缺席，列表变化则跳过过期列表 |
| I4 已答请求不因本轮快照复活 | 答复事件即使未找到请求也记 ID，合并时该 ID 只能来自当前集合 |
| I5 仍待答的当前审批不会被补回项抢占 | Session 在同类候选中优先按上次 ID 查找，只有该 ID 离开候选才换目标 |
| I6 写请求永不由恢复逻辑重放 | 重试仅包裹 GET；`send` 的后续路径只观察、查询、刷新或留待用户处理 |
| I7 每会话至多一条 pending，晚到回执不删新草稿 | `send` 同步占位，回调及 `remove` 复核 ID；恢复前再检查编辑器是否为空 |
| I8 失败、过期的快照不写入业务 store | 读取与提交分离；失败不进入成功回调，过期结果不通过提交检查，历史失败不标为已同步 |
| I9 底栏只展示操作及有界原因 | Recovery 只生成预定义原因或 HTTP 状态码；意外异常由 Sync 降级为 `refresh failed` |
| I10 worker 保持原传输及提交路径 | 注入事件源时不启动远程订阅、不显示远程底栏，不经远程送达锁，普通提示仍用 `prompt` |
| I11 有进展的慢历史不被空闲计时误杀 | 只有该响应自己的进展刷新定时器，SSE 不影响它；总期限独立有效 |

**组合论证**：H1 下只重连无法补历史。I1 使恢复后的连接重新提供实时增量；I2–I4、I8 使成功的快照只补齐未被更新的部分，I11 使慢速下载能在总预算内完成，因此 G1、G2 不依赖断线期间是否出现过忙碌状态。I4、I5 同时保护集合和用户正在操作的目标，满足 G3。H3、H4 下无法从网络失败推断服务端执行结果，I6、I7 将不确定性保留给用户，满足 G4。独立状态和 I9 使 G5 在部分失败时仍可用；I10 将远程策略限制在 HTTP 客户端。以上保证不包含恢复超过消息窗口的完整事件序列，也不保证永久断网时能最终确认送达。

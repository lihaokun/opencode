# 细化设计 — 完整 TUI 的远程恢复

## 1. 范围

对应[架构设计](./architecture.md)的 G1–G5。下文 H、I 编号分别引用其 §2 假设和 §6 不变量。范围是客户端订阅（§5.1）、限时恢复读（§5.2）、快照合并（§5.3）、送达核对（§5.4）和操作界面（§5.5）。顺序描述的是同一回调内的执行顺序，**每次 `await` 后其他回调都可能已经改变共享状态**。

## 2. 与已有代码的复用点

- `createOpencodeClient` 继承地址、目录、请求头和 fetch；`global.event` 提供异步迭代器。SDK 生成脚本和生成结果都处理 `reader.cancel()` 返回的拒绝，避免关闭流产生未处理的异常。
- 保留 `bootstrap` 的启动加载、`sessionListQuery` 的目录过滤、`useEvent` 的事件分发和 SDK 的批量刷新。恢复只读取可能错过的会话数据，不重新初始化整个界面。
- `AbortSignal.any` 合并取消来源，`scheduler.wait` 接受取消信号，`TransformStream` 透传响应体；定时器使用 Bun/Node 的 `refresh()`。
- Solid `createStore`、`produce`、`reconcile` 更新视图；`createMemo` 的入参是上一次计算值。复用 `Identifier.ascending`、`PromptInfo`、确认框、路由和 Prompt 的 `ref.set`，不新增持久化格式。

## 3. 错误处理策略

| 边界 | 错误及传播 |
| --- | --- |
| SSE | EOF、异常、静默取消汇入同一清理路径。SDK 可将网络或 HTTP 错误转为流结束；只有传到 `connect` 且连接未取消的异常才由 TUI 记日志。已停止的订阅不通知断线、不重试 |
| 恢复读取 | SDK 拒绝、无进展或非法历史响应转换为 `RecoveryError`。只重试尚有预算的读取，父级取消不再重试；总期限耗尽报告 `time limit` |
| 快照提交 | 独立 `then` 提交，`allSettled` 等待全部分支。过期轮静默返回；当前轮先检查仍有效的会话失败，再检查全局分支的拒绝。非预期原因统一显示 `refresh failed` |
| 提交与核对 | `session.create` 返回 `res.error` 时提示用户；若 Promise 直接拒绝，异常向调用方传播。已接纳的消息提交被拒绝时转 `check`；查询失败或身份不符只得出 `unknown`。不把查询失败交给恢复读重试，也不重放提交 |

## 4. 数据结构定义

共享状态及其消费者见[架构设计 §3](./architecture.md#3-共享数据结构)。以下是模块私有的协调状态；每个实例只由一个 JS 事件循环操作，无跨线程锁。

| 归属 | 字段 / 类型 | 身份、约束及寿命 |
| --- | --- | --- |
| EventStream | `stopped: boolean`、`connection: AbortController`、`delay: number`、`retry?: Timer` | 每个订阅闭包一份；停止不可逆。一次连接拥有一个静默定时器，重连等待与该连接读取不重叠 |
| Recovery | `Options { signal, throwOnError: true, fetch? }`、`failures: Map<symbol, string>` | `Options` 仅限单次读取；每个逻辑读有独立 symbol。耗尽项通过会话取消信号上的一次性监听关联到自己的键，保留到会话删除或整轮结束 |
| Sync | `repair?: { controller: AbortController, sessions: Map<sessionID, SessionRecovery> }` | 每轮独占。`SessionRecovery = { cancel: AbortController, failure?: { reason: unknown } }`，记录单会话取消句柄和结算失败；单次 `load` 结束后仍可失效 |
| Sync | `changes?: Set<string>` | 键为 `session`、会话 ID、`status:/todos:/diff:` 加会话 ID、请求 ID；各类业务 ID 有不同前缀。新轮替换，当前轮结算后停止收集 |
| Sync | `hydratingSessions: Map<sessionID, tracker>`、`syncingSessions: Map<sessionID, Promise<void>>` | `tracker = { messages: Set<id>, parts: Set<id> }`。每会话只认当前对象身份；删除会话或所属任务结束时移除 |
| Sync | `fullSyncedSessions: Set<sessionID>` | 成功提交历史后加入；删除会话、当前历史拒绝、非活跃会话失效时移出。表示可复用该窗口，不代表拥有完整历史 |
| Delivery | `timers: Map<messageID, Timer>` | 每次尝试至多一个 15 秒定时器；核对、移除或 SDK 退出时清理。`unknown` 不持有定时器 |

## 5. 模块细化

### 5.1 事件流与 SDK（G1）

#### 5.1.1 `subscribeRemote({ client, receive, disconnected, idleTimeout?, retryDelay? }) → stop`

- **前置 / 调用**：SDK `startSSE` 传入可取消的 `client.global.event`（H1、H5）及同步通知函数；同一所有者不再从外部启动第二个 `connect()`。
- **步骤**：立即异步 `connect`，同步返回停止函数。每次连接创建控制器，建连前启动 60 秒静默计时，调用 `global.event({ signal, sseMaxRetryAttempts: 0 })`。每帧先查取消；已取消则跳出，否则重置静默计时和退避，调用 `receive`。此处未传 `onSseError`，[SDK 流读取器](../../../packages/sdk/js/src/v2/gen/core/serverSentEvents.gen.ts) 捕获请求错误后可直接结束迭代，不保证抛错或留下日志。正常 EOF 和异常均在 `finally` 清计时、取消连接；未停止才通知断线并安排一次重试，下一次等待翻倍、封顶 30 秒。`stop` 先置停止标志，再清重试和取消当前连接。
- **正确性论证**：只有上一次连接结束才会安排下一次，取消后即使还有一帧也不交付。健康流和自动重试是常驻任务，单次迭代在新帧、EOF、异常或超时取消时推进；H5 下 `stop` 解除阻塞且禁止再调度。因此退出后无新通知，副作用仅为网络订阅、定时器、日志和两个回调（I1）。

#### 5.1.2 `SDKProvider.startSSE() → void`、`handleEvent(event)`、`flush()`

- **前置 / 调用**：挂载、`/reconnect` 或 Delivery 刷新调用 `startSSE`。注入 worker 事件源或 SDK 已销毁则返回；否则先调用旧 `stop` 并置 `reconnecting`，再保存 §5.1.1 的新停止函数。
- **步骤**：接收事件先置 `connected`。实验工作区开启且为连接帧时调用 `sync.start`，失败不阻塞投递。`handleEvent` 追加队列；已有定时器则返回，否则距上次刷新不足 16 ms 时延后刷新，其余立即刷新。`flush` 对空队列返回，对非空队列先换出有限批次，再按序 `batch` 通知订阅者。断线回调置 `reconnecting`。worker 挂载直接 `subscribe(handleEvent)`，订阅返回时若已卸载则立即退订。
- **正确性论证**：停止在新订阅前发生，故只有新所有者可继续收帧。每个批次及订阅者集合有限，投递不等待网络。卸载时取消 SDK、退订、清定时器和处理器；因此只改变连接状态、队列和订阅生命周期，保留原 worker 分支（I1、I10）。

### 5.2 有预算的只读重试（G2、G5）

#### 5.2.1 `createRecovery(input) → { signal, read }`、`read<T>(item, request, cancel?) → Promise<T>`

- **前置 / 调用**：每个 `resync` 新建一次，输入父信号、fetch 和状态回调。`load` 或 `resync` 传入遵守 `Options` 的只读操作，不把提交 store 的逻辑放入 `request`（H2、H5）。
- **步骤**：合并父信号与从创建起 5 分钟的截止信号；每个 `read` 分配独立键，再合并可选的会话取消信号。首次直接尝试，其后先按下标等待 2/4/8 秒。每次检查取消，再调 §5.2.2 `once`，成功原样返回。失败依次检查总期限、外部取消、错误类型和剩余次数：期限到抛有界错误，取消抛信号原因，不可重试或次数用尽抛原错，其余记录原因、通知 `onRetry` 并进入下次尝试。
- **并发与退出**：`clear` 只删除本次读取的键。成功或取消时在 `finally` 清理；耗尽时保留最后一次失败，并在可选的会话信号上注册一次性 `abort` 监听，允许读取结束后继续清理。每次移除都从剩余记录选取提示，只有没有重试或耗尽项时才退回 `syncing`。整轮信号已取消时不再通知，由新轮重新初始化。
- **正确性论证**：尝试下标单调增加且不超过延迟数组长度，等待和请求均受同一轮截止信号约束。键按调用而非操作名隔离，同名历史可独立结束。由 `once` 的后置条件，成功只交付一次结果，失败只抛一次终态错误；重试的副作用仅为 GET、计时及回调，故不重放写入或已成功的提交（I2、I6、I9）。

#### 5.2.2 `once<T>(item, request, lifetime) → Promise<T>`、`describe(error) → string`

- **前置 / 调用**：`read` 已确认本次尝试未取消。创建局部空闲控制器和 30 秒定时器，合并 `lifetime` 后以 `throwOnError: true` 调用 SDK；仅 `history` 注入 §5.2.3 的 fetch。
- **步骤**：等待完整解析后再检查合并信号，未取消才返回。显式 `RecoveryError` 透传；其余异常若空闲信号已触发则取 `idle timeout`，否则 `describe` 将语法错误、数字 HTTP 状态、其余错误分别映射到 `invalid JSON`、`HTTP n`、`request error`。包装时保留 `cause`，无论结果如何都清除定时器。父取消和总期限的优先级由 `read` 决定。
- **正确性论证**：返回前第二次检查排除了超时后仍成功解析的响应。计时器仅取消本次尝试，兄弟请求不持有该信号；原始响应体不拼入提示（I8、I9）。`describe` 为纯分类函数，无副作用。

#### 5.2.3 `progressFetch(fetcher, signal, progress) → typeof fetch`

- **前置 / 调用**：`once` 提供本次信号和刷新定时器的 `progress`。包装器保留 `preconnect`，请求透传参数并指定信号、关闭底层 fetch 的独立超时。
- **步骤与正确性论证**：无响应体或非成功状态直接返回交 SDK 处理；成功且有体时刷新一次，每个非空块再刷新一次，所有块原序入队并保留响应元信息。`pipeThrough` 接收同一取消信号，读到 EOF、异常或取消即结束；即使持续有数据也受总期限约束。因未复制流且没有引用 SSE 的回调，唯一额外副作用是本次计时刷新（I11）。

### 5.3 快照恢复与并发合并（G2、G3）

#### 5.3.1 `event.subscribe(handler)`、`touchMessage`、`touchPart`

- **前置 / 调用**：SDK 按 §5.1.2 投递，`useEvent` 过滤 `sync`。首次连接且仍处于启动加载时沿用 `bootstrap`；后续连接或已加载后的远程首帧触发 §5.3.2。实例销毁沿用原 `bootstrap`。
- **步骤**：审批和问题的新增、答复、拒绝先记请求 ID，再按有序位置插入、更新或删除；自动审批沿用原答复路径。会话更新标记列表及会话 ID，删除标记列表并取消、移除该会话跟踪器和缓存。状态、待办、diff 记各自的会话键。消息和部件更新、删除在对应跟踪器记 ID；能应用的增量也记部件 ID。用户消息更新交 §5.4.2 观察。无跟踪器时只走原实时处理；其他事件不参与此次合并。
- **正确性论证**：事件处理在一次同步回调内先记变化再返回，即使删除目标不存在也能留下缺席证据。`search` 在有序数组上每次缩小区间，有限步得到命中或插入点；列表保持有序。副作用限于标记、原业务状态、送达观察及上述启动/答复调用（I3、I4）。

#### 5.3.2 `resync() → Promise<void>`

- **前置 / 调用**：连接事件触发，工作区和路由可读。先中止上一轮，再分配 `repair`、§5.2.1 的恢复器和本轮 `changed` 集合，清原因、置 `syncing`。重试回调有原因时置 `retrying`，清空时置 `syncing`。
- **步骤**：并行启动以下分支，只有未取消的结果可提交：
  1. 可见会话存在且不是 `dummy` 时立即 `reload`；否则跳过。因为任务可能在间隙内完成，不能以当前 `idle` 作为跳过依据。
  2. `listSessions(signal)` 按当前目录或项目查询近 30 天会话，按 ID 排序；期间有会话更新或删除就跳过整表替换。
  3. `status` 先将本轮实时变化的状态填回响应，再合并。遍历已加载的其他会话：末条为用户、末条未完成或状态为 `busy/retry` 则并行 `reload`，其余清除已加载标志。等待所有补读结算，保留各自的失败原因。
  4. 权限和问题各自读取列表，交 §5.3.4 合并，独立更新对应集合。
- **`reload(id) → Promise<void>`**：对本轮选中的每个会话建立一条 `SessionRecovery`，将其取消信号交给 §5.3.3 的 `load`。成功则返回，拒绝则仅写入该条目的 `failure`。删除会话时先让跟踪器失效，再取消并移除该条目，既能清除底栏提示，也让已经结算或晚到的失败失去影响终态的途径。切换视图不删除条目。
- **退出与正确性论证**：`allSettled` 等有限分支和有限会话集合（同步遍历期间不会插入异步结果）。若本轮控制器已取消则立即返回，不清理新轮标记。否则停止收集，从仍在本轮会话表中的首个失败或全局分支首个拒绝取原因。无失败且未超时则在同一 `batch` 中清空错误并置 `idle`，其余按 §3 置错误和 `failed`。I2 由提交前的信号检查和结算时的所有权检查共同保证。只有当前轮写同步状态；各分支的业务副作用独立，某项失败不能清掉成功项（I3、I8）。

#### 5.3.3 `load(sessionID, refresh?) → Promise<void>`

- **前置 / 调用**：`session.sync` 对已加载会话直接返回，其余调用普通 `load`；`reload` 传入恢复器强制刷新。普通读若已在途就复用其 Promise，否则安装新 `tracker`。`current()` 当且仅当映射仍指向该对象且所属信号未取消。普通读用 SDK 信号，恢复读另传本轮的会话取消信号；即使旧普通读仍在传输，它也失去提交权。
- **步骤**：并行发起四项 GET。每项在读取结束后独立检查 `current()`：
  1. 历史取最近 100 条，恢复读遇非数组抛 `RecoveryError`；普通读无数据则跳过。逐条选取未触碰的快照消息、已触碰的当前消息，当前已删除则省略；补上只在实时集合中的变更项。按时间和 ID 排序，取最后 100 条。
  2. 对快照中仍可见的消息按相同规则选择部件；若快照文本或推理为空而本地已有非空内容，保留本地内容。清理被裁掉的部件并在同一次 `produce` 中提交窗口。随后才标记历史已加载，逐条调用 §5.4.2 `observe`。
  3. 会话详情用 `throwOnError`，若未被实时更新则按 ID 更新或有序插入。待办和 diff 在有数据且各自键未变时替换；过期结果一律跳过。
- **退出与正确性论证**：窗口、部件和当前列表均有限；每个 ID 选取实时或快照一方，实时删除不会从快照回填（I3）。四项 `allSettled` 后若身份已换则静默结束；否则历史拒绝清已加载标志，任一拒绝抛首个原因。`finally` 仅当前跟踪器可移除自己的两项映射。因此旧任务不能撤销新状态、触发送达确认或使新加载失败；副作用限于上述缓存、业务 store 和确认回调（I2、I8）。

#### 5.3.4 `mergeRequests<T>(snapshot: T[], current: Record<string, T[]>, changed: ReadonlySet<string>) → Record<string, T[]>`

- **前置 / 调用**：`resync` 分别传入同类请求的完整列表及当前分组，`T` 有 `id`、`sessionID`；H2 保证列表内 ID 唯一，§5.3.1 保证变化记录包含已答 ID。
- **步骤与正确性论证**：设 `S` 为快照、`C` 为当前值、`D` 为变化 ID 集。结果为 `S` 中 ID 不在 `D` 的项与 `C` 中 ID 在 `D` 的项的并集。两部分按 ID 互斥；已答项在 `D` 且不在 `C`，两边都不选。未变更的其他请求仍取自快照。对有限结果按 ID 升序排序后按会话分组，空集返回空对象；不改输入。故既不复活已答项也不丢掉同会话其他请求（I4）。

### 5.4 送达核对（G4）

#### 5.4.1 `createDelivery(client, signal, refresh)`、`send(sessionID, kind, draft, submit) → boolean`

- **前置 / 调用**：`SyncProvider` 提供 SDK 客户端、退出信号和 `sdk.reconnect`；Prompt 提供可复制草稿及返回 Promise 的单次 `submit`。已退出或本会话有 pending 则返回 `false`，不调用提交。
- **步骤**：生成唯一消息 ID，深拷贝去代理后的草稿，保存 `sending`，登记 15 秒核对定时器；调用一次 `submit(id)` 后返回 `true`。拒绝转 §5.4.2 `check`。成功时若已退出、为普通提示或原记录已被替换则返回；否则移除记录，shell/command 另触发刷新，agent 到此结束。退出信号清理有限的定时器集合。
- **正确性论证**：占位发生在调用写入前且无异步间隔，同会话第二次调用必看到占位。H3 表明普通 204 不能清除记录；其余成功只确认本次 ID。异步路径均不再调用 `submit`，副作用只有快照、计时、一次写入及条件性核对或刷新（I6、I7）。

#### 5.4.2 `check(sessionID, id) → Promise<void>`、`observe(message)`、`remove(sessionID, id)`

- **前置 / 调用**：定时器、写入拒绝或 `/recover` 可发起核对。若已退出或 ID 并非本会话当前项则返回；否则清理该定时器。agent 无可查询 ID，直接转未知。其他类型用 SDK 信号与 8 秒超时的并集执行一次 `session.message`，拒绝按无结果处理。
- **步骤**：读取后重新检查退出和原 ID。仅 `info.id === id` 且 `info.sessionID === sessionID` 且 `info.role === "user"` 时 `remove`、`refresh` 并返回；其余保留草稿、置 `unknown`。实时或历史 `observe` 忽略非用户消息，用户消息以自身会话和 ID 调 `remove`。`remove` 仅匹配才清定时器并删除对应项。
- **正确性论证**：`await` 两端检查同一尝试，期间被事件确认、被用户移除或被新记录替换均不能误改。H3、H4 下三项身份相等才构成正证据，404 或其他用户消息均不触发刷新。有限的一次 GET 不循环，副作用仅为定时器、pending 和命中后的重连（I6、I7）。

### 5.5 提交、审批与底栏（G3–G5）

#### 5.5.1 `Prompt.submitInner() → Promise<boolean>`、`Session.bind(ref)`

- **前置 / 调用**：`submit` 用 `submitting` 拦截重入，`finally` 释放。先同步编辑器文本，禁用、创建中、补全打开、空内容或没有 agent 时返回 `false`。退出指令直接退出。远程未连通、当前会话存在 `sending/unknown` 时分别提示并返回 `false`。缺模型或工作区不可用则沿用原提示或对话框。
- **步骤**：无会话时保存文本和模式，准备目标目录，准备未完成则返回。调用 `session.create`，远程叠加 30 秒期限。若返回 `res.error`，结束可能存在的迁移进度、显示错误并返回 `true`；若 Promise 拒绝（例如 HTTP 200 但 JSON 非法），异常经 `submitInner` 向上传播，`submit` 在 `finally` 释放重入锁，不经过上述提示分支。两条失败路径均未分派消息。成功后若编辑器已销毁则停止；若远程文本、模式或连通性已变，携当前 `PromptInfo` 导航，不提交消息。`Session.bind` 注册引用；只有首次取得有效引用且路由带稿时调用 `ref.set`。
- **分派**：展开粘贴并保留原草稿，按子 Agent、shell、已知服务端命令、普通提示的优先级构造一次请求。远程由 §5.4.1 接纳，worker 直接调用且将失败提示给用户。拒绝接纳则返回 `false`；接纳后记历史、清编辑器，必要时跳转新会话并返回 `true`。shell 在接纳后复位模式。
- **正确性论证**：门控早于消息请求，建会话后的复查覆盖等待窗口。带稿跳转在分派前返回，首次绑定也不调用提交；四个分支互斥，成功才清输入。因此除明确的建会话和用户提交外，提示、原有工作区处理、导航、历史及编辑器更新均不会额外发送消息（I6、I7、I10）。

#### 5.5.2 `resolveDelivery(restore: boolean) → Promise<void>`

- **前置 / 调用**：`/recover` 或 `/dismiss` 只对当前 `unknown` 启用；缺会话或状态已变则返回。捕获会话和 ID，`DialogConfirm.show` 未确认则保持原样。
- **步骤与正确性论证**：恢复先 `await check`，丢弃跳过核对。若已换会话或编辑器销毁则退出；原 ID 不再待确认只提示已解决。恢复且输入或附件非空时提示暂存，保留 pending。否则恢复用 `ref.set` 填回文本、附件、模式；两条成功路径都按原 ID 移除记录。每次异步返回后都以当前状态决定是否可改，故不会覆盖新草稿、重放写入或删除其他尝试（I6、I7）。

#### 5.5.3 `activeRequest<T>(list) → Accessor<T | undefined>`、App 底栏

- **前置 / 调用**：根会话拥有有限、无环的后代集合。Session 分别为权限和提问创建 memo。子视图返回 `undefined`；根视图展平各会话候选，在有限列表里按上一次 ID 查找，找不到取首项，空表为 `undefined`。
- **正确性论证**：补回更小 ID 不影响原 ID 命中；答复删除原项后才回退到新首项。以选中请求渲染审批，没审批时才显示提问，两者皆空才显示输入框。仅读取集合、更新显示目标，不发答复（I5）。
- **App**：非远程不显示状态。远程按当前会话独立显示 `sending/unknown`；连接行先判未连接，再判 `failed/retrying/syncing`，否则显示已连通。各分支仅消费架构 §3 的有界值；`/reconnect` 关闭对话框后委托 §5.1.2，不触碰草稿（I9、I10）。

## 6. 完整性自检 checklist

- [x] 推导连续：从订阅、恢复到确认标出每次状态提交及所有权检查。
- [x] 分支覆盖：含 worker、首连、取消、并行部分失败、空列表、agent 和核对不匹配。
- [x] 退出覆盖：区分成功、拒绝、过期丢弃、未知、停止和清理。
- [x] 调用契约：注明 SDK、流、定时器、Solid 及各节之间的输入和返回保证。
- [x] 循环终止：有限集合、重试上限、截止信号；常驻订阅以显式停止为退出条件。
- [x] 显式假设链：协议事实引用 H1–H5，逐函数给出保持 I1–I11 的依据。

# 开发日志 — TUI 三合一修复：esc 级联 / ctrl+c 双击退出 / 消息菜单（#87、#69）

> 日期：2026-10-28，后续 review 修复轮次追加至 2026-12-02，rebase 与 CI 归因记录追加至 2026-12-08。分支 `fix/tui-interrupt-exit-and-message-menu`；起始四个 commit（一份修正方案文档 + 三个修复各一个），之后每轮 review 修复与文档回填各追加 commit。
> 修正方案：`docs/fixes/session-fix-abort-cascade.md`、`docs/fixes/tui-fix-exit-confirm.md`、`docs/fixes/tui-fix-message-menu.md`（第六/七/八部分均已回填）。

## 做了什么

### 1. `session.abort` 不再级联取消子 agent（#87 第 1 点，commit `fix(session): abort no longer cascades to descendant subagent jobs`；分支两次 rebase 后哈希已改写，以标题为准）

- 根因：`SessionRunState.cancel` 无条件执行 `cancelBackgroundJobs`，其 transitive `parentSessionId` 扫描把整棵子树的 running job 取消；esc → `session.abort` 复用了这条 teardown 路径。
- 修复：`cancel` 加 `options?: { cascade?: boolean }`（**默认 true**，teardown 语义不变）；HTTP abort handler 单点传 `{ cascade: false }`。`agent_stop`、`Session.remove`、workspace warp 三个调用方不动。

### 2. ctrl+c 双击确认退出（#87 第 2 点，commit `fix(tui): app.exit requires a second press inside a 5s window`）

- 根因：`app.exit` 命令单步实现（run 即 `exit()`），空输入时一次按键即销毁 renderer。
- 修复：抽出 `util/confirm-exit.ts` 纯函数状态机（注入时钟、5 秒窗口、阈值 2，形状与 `session.interrupt` 双击一致）；首按 toast `Press ctrl+c again to exit`，窗口内二按才退出。ctrl+d、`<leader>q`、`/exit` 共享同一 run，keybind 定义零改动。
- **修订（review 后，见 fix 文档第四部分修订节）**：用户实测反馈 `/exit` 完整输入不存在误触可能，不应要求二次确认。门控从命令 run 移到 keymap binding 层——`gather("app_exit", ["app.exit"])` 逐 binding 覆盖 `cmd` 内联 `confirmExit` 状态机，只对真实按键（ctrl+c/ctrl+d/`<leader>q`）生效；命令入口（`/exit`、`/quit`、`/q`、palette、`tui.command.execute`）直接 `exit()`。新增按键级测试：`mockInput.pressKey` 双击驱动真实 keymap。

### 3. 消息菜单：左键不弹、右键开菜单、Revert 加确认（#69，commit `fix(tui): message menu needs right-click and confirms before revert`）

- 根因两层：`onMouseUp` 不区分鼠标键；菜单把破坏性的 Revert 排首位且无确认。
- 修复：`messageMouseAction` 纯函数决策器（左键 none / 右键有选中 copy / 右键无选中 menu）；菜单重排 Copy→Fork→Revert；Revert 经 `DialogConfirm`，文案含消息数（单复数）、`<leader>r`/`/redo` 恢复提示、超 7 天 snapshot 警告（口径引用 `Snapshot.prune = "7.days"`）。时间线（`<leader>g`）复用同一组件自动生效。

## 关键决策

- **cascade 默认 true 而非默认 false**：改动面最小——只有 abort 一个调用方需要新语义；反过来要让 `agent_stop`/warp 两处显式开启，且"默认停掉自己子孙"对删除类入口是更安全的缺省。
- **确认窗口取 5 秒**：与 esc interrupt 既有双击窗口一致，不引入第二个时序常量。
- **confirmExit 抽纯函数**：双击时序逻辑无法用渲染测试稳定断言边界（恰在 4999ms/5000ms），注入时钟后纯函数层可精确测试。

## 端到端验证（tmux + 真实模型）

启动：`bun --preload <…>/@opentui/solid/scripts/preload.js packages/opencode/src/index.ts`（从目标项目目录跑；`--preload` 必须显式传，因为主进程会加载 `@opencode-ai/tui/config` 的 `.tsx`，而 bunfig 的 preload 只在包目录内生效）。

- **esc 级联**：主 agent 跑长任务 + 子 agent `sleep 120`，双击 esc → 主 turn interrupted，子 agent 跑满 120 秒后结果照常回填父会话并被主 agent 消费（parent wake 通道一并验证）。
- **ctrl+c**：单按 toast 存活、过窗重 arm、双按退出，三时序均符合。
- **消息菜单**：时间线入口 → 菜单 Copy/Fork/Revert 默认 Copy；Revert 弹 Confirm（单数文案 + `<leader>r` 提示）；Cancel 分支 DB 消息数不变；Confirm 分支 DB `revert=1`，TUI 显示 "1 message reverted / ctrl+x r or /redo to restore"；左键单击消息无菜单。

**未端测到**：真实右键点击（pty 注入 SGR press/release 无法触发 opentui 的 `onMouseUp`，注入路径只对滚轮有效）；7 天 stale 警告文案（端测会话无旧消息）。两者分别由渲染测试与纯函数测试覆盖，建议合并后手测一次真实右键。

## 踩坑与经验

1. **lifecycle 测试 fixture 的隐性覆盖缺口**：把 `app.exit` 改成双击后，app 在两次按键之间存活，session 路由的 `session.get` 第一次真正打到 mock fetch——不认识 `/session/dummy`，报错 → navigate home → Session 卸载 → epilogue 被 `onCleanup` 清掉。表象是"epilogue 断言失败"，根因是 fixture 缺端点。修 fixture 不修产品。（已回填 fix 文档实施记录）
2. **渲染测试 stub SDK 的正确姿势**：`SDKProvider` 不传 `fetch` 会用全局 fetch 发真实请求，floating promise 静默失败——stub 必须经 `fetch` prop 注入，让组件走真实 hey-api client 路径，断言才落在真实调用链上。
3. **keymap 同键双发**：dialog.replace 发生在命令处理中间时，同一按键事件可能同时命中替换前后的两层 binding（渲染测试里表现为"确认框闪现即完成"）。分步操作（键间隔 >100ms）下行为正确；不是本次改动引入，但写同类"菜单项 → replace 确认框"交互时要把这个时序考虑进去。
4. **共享机 tmux 纪律**：只用自己创建的会话、`kill-session` 而非 `kill-server`（`kill-server` 会杀掉机器上所有人）。
5. **验证"没发生"要查持久层**：端测 Cancel 分支时 TUI 界面无变化不能证明没 revert（revert 请求可能已发但被 UI 吞掉）；直接查 SQLite（`session.revert` 字段 / message 计数）才是硬证据。
6. **按键级测试要喂饱启动语义（修订轮新增）**：用 `mockInput.pressKey` 驱动 base-mode binding 的测试，fixture 必须配置至少一个 provider——空 provider 集会让 app 在 sync complete 后自动弹 connect-provider 对话框（`sync.data.provider.length === 0` effect），对话框把 keymap 推入 `modal` 模式，base-mode binding 从此不匹配任何按键，表象是"按键没反应/测试超时"，真实原因是夹具没有还原真实启动状态。定位手段：`api.keymap.getData("opencode.mode")` 直接读当前模式。
7. **`@opentui/keymap` 的 binding `cmd` 是一等公民（修订轮新增）**：`Binding.cmd` 原生接受 handler 函数，`gather()` 返回的 binding 数组可以在注册前 `.map()` 覆盖 `cmd` 注入自定义行为，且用户 keybind override 照常生效。这给"同一命令、按键入口与命令入口不同行为"提供了官方挂钩点，不必为门控拆成两个命令。

## Review 第二轮修订（2026-12-02，rebase 到含 PR #60 的 dev）

Maintainer 第二轮 review 六条全部成立，另有两处 rebase 连带项。逐条：

1. **[P1] `cascade: false` 语义收口**：拍板为「只中断本会话自己的 runner」——不取消子 agent、**也不取消本会话自己启动的后台 shell**。dev 上 `cancel` 已被 PR #60 重写（persisted-descendant 遍历 + shell/agent 统一取消 + 后代 runner + `includeRoot` 防重唤醒循环），不能把旧行塞回去；改为在函数头提取 `stopRoot`，`cascade === false` 直接短路返回，默认路径逐字不动。补回归：agent 子 job + `type: "shell"` 自有 job 同时在跑，`cascade: false` 两者都 `running`、默认两者都 `cancelled`。
   - **显式接受的后果**：esc 后存活的后台 shell 完成时，Step P7 的 `deliverAsync` 会把 `[shell task finished]` 投回刚被 abort 的会话并 `startRun`——会话会在 shell 结束时自己再跑一轮。这与子 agent 完成后 `reportRunEnd` 唤醒父会话是同一机制；此前不可达只因默认级联把 shell 一并杀掉。`shell.ts` 的「a stopped session is never woken」注释对 abort 路径已失真，改为注明例外；`bgshell-1` expectations P9 行同步记录该例外。用户确认按 maintainer 语义做，PR 回复中把该后果写明。
2. **[P1] `<leader>q` toast 显示 `Press q again`**：`ctx.event` 只是尾键。maintainer 建议的 `formatKeyBindings([binding])` 直接用不了——`gather()` 返回的 `Binding` 没有 `sequence`，且逗号串在 `gather()` 层未拆分（拆分是 keymap 注册期 expander），直接解析会把整串当一个序列（探针实测渲染出 `ctrl+c , ctrl+d , ctrl+x q`）。修法：`gather()` 结果按逗号 `flatMap` 成每键一个 binding、各自闭包捕获 `key`，toast 用 `formatKeySequence(ctx.keymap.parseKeySequence(key), tuiConfig)`（经 live keymap 解析 `<leader>`，用户改 leader 键跟随）。新增按键级用例：真实 keymap 驱动 ctrl+x → q，断言 `Press ctrl+x q again to exit`。
3. **[P2] 双句号**：`${recover}.${staleLine}` → `${recover}${staleLine}`；纯函数 + 渲染各补 `not.toContain("..")`。
4. **[P2] 活跃 revert 下计数偏大**：`sync.data.message` 不过滤 reverted 消息，`all.length - index` 会把已隐藏尾部重复计入。改为按 `compareMessageToRevert(msg, session.revert) < 0` 过滤可见集再数。新增渲染用例：revert 在 msg_3、选 msg_2 → "2 messages"（非 "4"）。口径从「DB 删除集」改为「当前可见集」（用户拍板照 maintainer；两者各有依据，fix 文档记录了决策）。
5. **[P3] PR 标题去斜杠**：`fix(tui/session)` → `fix(tui)`。
6. **[P3] 卫生**：删 `ExitConfirmDecision` 未用的 `"reset"`；`import * as Selection` → `import { Selection }`。

### 踩坑与经验（第二轮）

1. **`@opentui/keymap` 的 `Binding` 形状要在源码里核，不能按直觉**：(a) `gather()` 返回的 binding 只有原始 `key`、没有已解析的 `sequence`，`formatCommandBindings` 对它输出空串；(b) `"a,b,c"` 的逗号拆分是**注册期** `commaBindingExpander` 做的，`gather()` 层仍是一个 binding；(c) binding `cmd` 内 `ctx.keymap.getPendingSequence()` 已是空（`sequence-clear` 先于 `runBinding` 的 observable 效果，实测为准）。三版 toast 文案都是靠临时 throw 帧文本探出来的，按"理应如此"写断言会全错。
2. **渲染测试 stub 缺字段会让整文件全红**：`revertedCount` 新读 `sync.session.get`，stub 只有 `data.*` → 13 个用例同时 TypeError。修 stub 不修产品（真实上下文里 `session` 恒存在，`?.` 只会把夹具缺口藏进产品代码）。
3. **`cascade: false` 跳过 `includeRoot` 循环的副作用要单独讲清**：reviewer 的措辞只覆盖"不取消"，没有覆盖"会被唤醒"。"不杀 X" 和 "X 完成后会不会唤醒会话"是两个不变量维度，拆开核实后再让用户拍板，不能默认 maintainer 两者都想过。
4. **`bun run typecheck` 走 turbo 缓存**：改 `app.tsx` 后首轮 28/30 cache hit，必须 `--force` 全量跑（CLAUDE.md 既有条目「本地 turbo typecheck 通过≠干净环境通过」同型）。
5. **unit CI 红不一定是本分支的**：第二轮推送后 6 个 unit shard 全红，10 个失败全是 `test/cli/acp/*` 与 `test/cli/run/run-process.test.ts` 的子进程超时（`Timed out waiting for ACP initialize`、`events == []`、`Gave up waiting for agents`），本地同分支对应文件全绿、`cli/cmd/run.ts` 与 `acp/` 对 dev 零 diff；真实根因是 issue #117（配置加载器对每个配置目录 forkDetach 的 `npm install` 在冷 npm 缓存上跑 audit 占满主线程），修复在 PR #118。处置：2026-12-08 再次 rebase 到含 #118 的 dev（`0007397f88`），让 CI 带上修复，而不是在本 PR 里调预算或改测试——rebase 后同一分支 10/10 绿（unit 六分片 3–19 分钟，e2e 两平台通过）。
6. **`packages/tui` 的测试不在 CI 里**：`turbo.json` 只给 opencode/core/app/ui/session-ui/function 定义了 test 任务，`bun turbo test --filter='!opencode' --dry` 的任务图里没有 tui；TUI 改动只能靠本地 `cd packages/tui && bun test` 背书（本轮 284：280 pass / 4 skip / 0 fail）。给 CI 接上 tui 是独立的基础设施改动。
7. **run-state 的两个时序用例在本机会抖**：`run-state.test.ts` 的 "publishes idle status before a queued writer…" 与 "re-arming runs the work twice…" 在纯 dev（无本 PR）上同样 1–3 次中超时，指纹是只有外层 5000ms 超时、没有内层 `Timed out waiting for`（#117 同型：主线程被占满、timer 迟到）；与本 PR 的 `cancel` 改动无关（用例不调 cancel），归因用「纯 dev 同样复现」而不是「重跑绿了」。

## Review 第三轮修订（2026-12-21，rebase 到含 #82 / #123 的 dev）

Maintainer 第三轮 review（6 P1 + 4 P2）逐条核实后全部成立，按用户拍板的决策实施：

1. **[P1-1] HTTP abort 无条件 `cascade: false` 破坏 teardown 调用方**：`fcode run` 的 agent-wait 超时清理与 ACP `session/close` / `session/cancel` 都靠这个端点停掉卡住的子 agent，对已 idle 的根会话变成空操作。修法：`AbortQuery` 增 `cascade?: "true" | "false"`，handler 改 `cancel(sessionID, { cascade: query.cascade === true })`——默认 own-run-only（TUI esc 不变），teardown 调用方（`run.ts`、`acp/service.ts`、TUI `/undo`）显式 `cascade: "true"`。SDK v2 重新生成；HTTP 级回归（idle 根 + 子会话 agent job：无参 → `running`，`?cascade=true` → `cancelled`），falsify 过。
2. **[P1-4] 后台完成通知结算活跃 revert**：esc 留活的后台 shell / 子 agent 在用户 revert 之后结束，通知经 `prompt()` 入口触发 `revert.cleanup()`，无声删掉被撤回消息、`/redo` 失效。修法：`prompt` / `deliverAsync` 增 `overRevert: "defer"`——活跃 revert 时只持久化通知、不 cleanup、不 run；`shell.ts` Step P7 与 `reportRunEnd` 传 defer，用户主动投递（HTTP `promptAsync` / `agentMessage`）不传。回归 + falsify 过。
3. **[P1-2] `app_exit` 内联 `cmd` 破坏 palette 脚注与 which-key 分组**：keymap 只把字符串 command 的 binding 关联到命令。修法：binding 恢复 `gather("app_exit", ["app.exit"])`，门控搬进 `app.exit` run，`ctx.event.name === "command"`（keymap 合成命令事件，无物理键同名）区分 programmatic dispatch 与按键；toast 键名取 `getCommandBindings({visibility:"registered"})` 中尾键匹配事件的序列。palette 脚注 / which-key 元数据 / 真实 ctrl+c 三个新用例，falsify 过。
4. **[P1-3] Confirm Revert 默认聚焦 confirm**：`DialogConfirm` 增 `initialActive`（默认 confirm），Revert 传 `"cancel"`——连按两次回车落在 Cancel。
5. **[P1-5] 时间线能选到隐藏消息并弹 "0 messages"**：`DialogTimeline` 按 revert 边界过滤；`DialogMessage` 对隐藏消息把 Revert `disabled`（`DialogSelect` 滤掉 disabled 项）。
6. **[P1-6] 测试卫生**：星号导入 → 解构动态 import；`await using tmpdir()`；`onCleanup(off)`；固定时间戳 `T0`。
7. **P2 四条**：先捕获 msg 再 `DialogConfirm.show`（`.then` 里读已销毁 memo）；`await` revert + 409 toast（不覆盖草稿）；`useCommandShortcut("session.redo")` 替代硬编码 `<leader>r`；右键 copy-on-down 上移到路由级 `onMouseDown`（行外按下、行内松开不再既复制又弹菜单）。另补真实 ctrl+c 按键用例（原用例按的是 ctrl+d）。

### 踩坑与经验（第三轮）

1. **改 HTTP handler 的调用面要枚举全部 SDK 调用方**：第二轮只看 TUI esc 一个消费者就把 handler 写成无条件 `cascade: false`，漏了 `run.ts` 与 ACP 两个 teardown 调用方——它们正是 PR #60 加级联时要保护的对象。改端点语义前 grep `client.session.abort(` 全集，按"这个调用方是打断还是 teardown"逐个归类。
2. **`@opentui/keymap` 的 binding→command 关联只认字符串 `cmd`**：`getRegisteredBindingsByCommand` / `collectCommandBindings` / `createActiveBinding` / `materializeActiveKey` 五处 `typeof binding.command !== "string"` 即跳过——palette 脚注、which-key 分组/标题都从这里读。要"按键入口与命令入口不同行为"，把判别放进命令 run（`ctx.event.name === "command"` 是 keymap 合成事件的固定名，物理键解析器不产生它），不要改 binding 的 `cmd` 类型。
3. **`createKeyMatcher(stroke)(event)` 可以直接拿 KeyEvent 匹配 KeySequencePart**：两者经同一个 `normalizeKeyStroke` → `key:<name>:<ctrl>:<shift>:<meta>:<super>:<hyper>` id。
4. **palette 渲染测试的焦点坑**：`DialogSelect` 的 filter `<input>` 在 `ref` 里 `setTimeout(focus, 1)`；`dispatchCommand` 后立刻 `typeText` 打进空气，要先轮询 `renderer.currentFocusedEditor`。
5. **`DialogSelect` 的 `disabled` 是过滤不是置灰**：被 disabled 的项不进列表。
6. **又踩了一次 `git checkout -- <file>` 做 falsify 还原**：未提交的 P1-2 改动被整体抹掉，靠 python 编辑脚本重做。falsify 用备份文件（`cp x /tmp/x && ... && cp /tmp/x x`），不用 git。
7. **falsify 的"连带 RED"要能解释**：把 binding 改内联后 toast 三用例也 RED（没人再跑门控）——每个 RED 都要能指到机制，否则分不清是用例有效还是夹具崩了。

## 度量

| 指标           | 数值                   |
| -------------- | ---------------------- |
| 新增代码行数   | 第一轮 945；第二轮 +~120（产品 ~60，测试 ~60）；另 docs ~90 行修订 |
| 修改代码行数   | 54 删除 / 复用行内改动 |
| 删除代码行数   | 54                     |
| 涉及文件数     | 16                     |
| 新增测试用例数 | 第一轮 18；第二轮 +3（leader q 按键级 1、活跃 revert 计数 1、双句号纯函数 1）+ 2 条既有用例扩展（cascade 双 job、stale 渲染补 `..` 断言），共 21 |
| 测试通过率     | 第一轮：tui 271/271。第二轮（rebase 后）：tui 284（280 pass / 4 skip / 0 fail）；opencode `prompt.test.ts` cascade 用例 2/2、`lifecycle.test.ts` 32/32、`run-state.test.ts` 3/3（全量文件存在与本改动无关的既有 flake，见下） |
| 发现 bug 数    | 2（fixture 缺端点、SDKProvider fetch 缺省发真实请求）——均为测试基建问题，非产品缺陷 |
| 修复 bug 数    | 2（测试基建）+ 第二轮 4（产品：leader-q toast、双句号、revert 计数、cascade 语义收口） |
| 迭代轮次       | 设计 1 轮；实现 3 轮；#69 渲染测试调试 2 轮；review 修复 4 轮（10-29 review、11-06 自审、12-02 第二轮 review、12-21 第三轮 review） |

第三轮增量（相对第二轮 head `ffbd9c27f6`）：

| 指标           | 数值                   |
| -------------- | ---------------------- |
| 新增代码行数   | 664（产品 300，测试 364；`git diff --numstat ed660824ae..<head>`，相对第二轮末 commit） |
| 修改代码行数   | 行内改动计入新增/删除两列 |
| 删除代码行数   | 225（产品 165，测试 60） |
| 涉及文件数     | 23（产品 16 含 SDK 生成 2，测试 5）+ docs 5 |
| 新增测试用例数 | +9（HTTP abort cascade 2、deferred notice 1、palette 1、which-key 1、ctrl+c 1、cancel-first 1、hidden-message 1、timeline 1）；另 3 条既有用例改语义（confirm 先右移、cancel 改 escape、ctrl+d 用例改名） |
| 测试通过率     | tui 全量 291/291（54 files）；opencode 定向：`session-actions` 4/4、`prompt` deferred notice 1/1 + cascade 2/2、`run-process`、`acp lifecycle`、`revert-compact`、`shell-background` 见下；`bun run typecheck` 30/30 |
| 发现 bug 数    | 10（review 指出的 6 P1 + 4 P2，全部核实成立）+ 2 处实施中自查（`useCommandShortcut` 在未注册 `session.redo` 的 harness 里为空串；`SessionRevertError` 联合的 `BadRequest` 无 `message` 字段） |
| 修复 bug 数    | 10 + 2 |
| 迭代轮次       | 第三轮：分析 1、实施 6 步（P1-1 → P1-4 → P1-2 → P1-3 → P1-5 → P1-6/P2）、文档 1 |

> flake 说明：`packages/opencode/test/session/prompt.test.ts` 全量跑在本机偶发 5s 超时（三轮分别 7/6/2 个），失败集合在干净 dev 基线（独立 worktree）同样出现且两轮间不重叠；所有失败用例在分支上隔离单测连跑 5 次全绿。判定为共享机负载型既有 flake，与本分支改动无关，未在本分支内修。

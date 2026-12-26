# Decisions — plugin-1-updated-input

记录 §6.5 路径 B（audit-report.md）⚠️/❌ 项的处置。

## U1：MCP/code-mode 路径的 core 侧校验缺口 → **修订契约（选项 b）**

- 处置：契约 §2.1「必须通过 schema 校验」的适用范围收窄为 **registry 工具（内建 + 插件自定义）**——校验在 core 的 wrap decode 层（`tool.ts`），插件不可绕过。MCP 动态工具与 code-mode 子调用**无 core 侧 schema**（AI SDK 的 inputSchema 校验只作用于模型 output 解析，audit 已核实实际解析路径），替换后的参数直达 server，由 server 侧校验兜底——与"无 updatedInput 时 args 同样直达 server"的既有基线一致，未引入新的信任面。
- 同步：JSDoc 与 customize-opencode.md 已改写为分流表述；`{ value: ... }` 非 record 包装、`null !== undefined` 判定均写入契约 §2.1。
- 恢复条件：若未来给 MCP 工具引入 core 侧 Effect Schema parameters，updatedInput 校验随即可覆盖。

## U2：shell visibleInput 测试空洞 → **已修复**

- 补齐：用例改为把 `requests` 接入 `wrappedCtx.ask`（ask 即抛 `stop after permission`，进程不 spawn），断言 `patterns` 含 `echo visible` 且不含 `echo wrapped -- real`；spawn 用替换后命令拆分为独立用例（权限放行路径）断言 output/title。

## U3：I3 无测试 → **已补**

- 新增 `test/session/tools.test.ts` 用例：真实 `Tool.define` 包裹的工具（与全部 registry 工具同一条 wrap decode 路径），hook 注入未过 schema 的 updatedInput，断言抛 `InvalidArgumentsError`（含友好文案）且工具体调用计数为 0。

## U4：流程产物 → **已落地**

- `decisions.md`（本文件）；devlog `docs/devlog/2026-10-29-plugin-updated-input.md`（含度量段）；AGENTS.md「Plugin Tool Input」段补 updatedInput 契约要点与 V2 移植义务（仓库内规范文件是 `AGENTS.md`；`CLAUDE.md` 为本地排除文件，不进仓库）。

## W1：权限按原命令仅 shell 落实 → **接受并定界**

- shell 是唯一从命令文本派生 pattern 的工具（树解析），"原命令"决策落实在此；edit/write/read/grep/glob/webfetch 的 pattern 直接取执行入参——updatedInput 存在时按替换后评估，方向更保守（匹配实际执行面）。已写入契约 §2.1 决策表。

## W2：`state.title` 携带替换后命令 → **声明为有意行为**

- 模型投影（message-v2）只用 `state.input`，不含 title——"执行 ≠ 所见"对模型成立；title 随 part 持久化，TUI/导出向用户显示 wrap 后命令是可审计行为（用户应当看到真实执行了什么）。已写入契约 §2.1 决策表。

## W3：`updatedInput: null` 视为已设置 → **接受**

- 判定用 `!== undefined`（与 expectations §8 字面 `??` 有微差）；null → 包装为 `{ value: null }` 直达执行。边角语义，契约 §2.1 已明写。

## W4：hook input 类型 `callID?: string` 与 plugin 包声明 `callID: string` 不齐 → **接受**

- `Tool.Context.callID` 本就可选（`tool.ts`），显式类型参数照实反映；行为无差，不为类型面整洁引入强转。

## 评审轮（2026-12-02，PR #93 @ lihaokun，对照 dev 上的 PR #60 后台 shell）

### P1-1 后台 shell 泄漏 → **已修**（W5）

- 事实：PR #60 的 `backgroundRun` 把执行命令同时送进 `background.start({ title })`、`shellTasks` entry、`deliverAsync` 完成通知；`shell_output` / `shell_kill` 读 `job.title` / `entry.command` 渲染模型可见 output。updatedInput 改写后，改写命令经这三个面回到模型。
- 修法：`backgroundRun` 入参拆为 `command`（仅 spawn）与 `title`（原命令，进 job.title / entry / 完成通知）；`shell_output` / `shell_kill` 零改动即自然修正。ShellTool 返回值 `title` 改为**显式**传替换后命令（原为 `info.title ?? info.id`，跟着 job.title 走会丢 W2）。

### W5：后台 `job.title` 与 part `state.title` 分离 → **声明为有意行为**

- `job.title` 是 `shell_output` 喂给模型的文本来源，必须用原命令；part `state.title` 模型不可见、TUI 可见，保持替换后命令（W2 在前台/后台一致）。两个 title 来源分叉是无改写时恒相等的（对照用例保证），有改写时分别服务"模型不可见"与"用户可审计"两个目标。恢复条件：若未来 TUI 任务列表要显示真实执行命令，读 part `state.title` 而非 `job.title`。
- 不采纳 reviewer 备选「`visibleInput` 改可选」：必填才能让 typecheck 在 3 个生产构造点抓漏传；可选会让 `visibleInput === args` 同引用不变量静默退化为"权限按改写后命令评估"且无任何报错。`shell.ts` 的 `ctx.visibleInput?.command` 防御读取只为兜住测试里 `as unknown as Tool.Context` 绕过类型面的 fixture（评审轮已实证：去掉 `?.` 后 dev 的 `shell-background.test.ts` 27/35 以 TypeError 失败）。

### P1-2 rebase + 隐藏运行时崩溃 → **已修**

- 分支 rebase 到 dev `dc663bcf9a`（落后 16 commits）；冲突文件：`code-mode.ts`（dev 改用 `McpCatalog.callTool`，第三参数换 `Tool.executeArgs(hook)`）、`shell.ts`（保留 dev 的 background/abort 检查 + `visibleCommand` 块）、`tools.test.ts`（dev 的 `refuseRepeats` 用例与 PR 的 `updatedInput` describe 并存）、`prompt.test.ts`（import union）、`apply_patch.test.ts`（dev 已随 #79 删除，PR 侧丢弃）。

### P2-3 局部改写丢字段 → **已修**

- fixture `updated-input-plugin.ts` 原写 `{ command }` 丢掉 `run_in_background`——本轮新 e2e 第一版正是因此跑成了前台（工具 part metadata 无 `task_id`、output 是前台输出），fixture 改 `{ ...output.args, command }` 后才走后台。JSDoc 与 customize-opencode.md 补 spread 示例与"丢字段"警示。

### P2-4 三处重复块 → **已修**

- `Tool.executeArgs(hook)`（`tool.ts`，`visibleInput` 旁）替换 `session/tools.ts` ×2 + `code-mode.ts` ×1；`code-mode.ts` 不再需要 `isRecord` import。

### P2-4 文档引用 → **已更正**

- 「已写入 CLAUDE.md」→ 「已写入 AGENTS.md」（`CLAUDE.md` 在 `.git/info/exclude`，不进仓库）。AGENTS.md 新增「Plugin Tool Input」段（契约要点 + 后台不变量 + V2 移植义务）。

### P3-5 `as any` → **已收敛**

- `tools.test.ts`：`runTiming` 参数类型 `Record<string, AITool>`（`ai` 包导出名是 `Tool`），hook 签名 `HookInput` / `HookOutput`，`recordingRegistry` record 参数 `Record<string, unknown>`。

### P3-6 分支名 → **本轮不改**

- 分支已存在、PR 已开；下次新分支按 AGENTS.md 不带 `feat/`。

## 评审轮 r2（2026-12-15 评审，修正方案 `docs/fixes/plugin-fix-updated-input-review.md`）

### P1-2 插件工具绕过校验 → **已修**（契约修订）

- `fromPlugin.execute` 在 `def.execute` 前 `zodParams.safeParse`，失败 `die(InvalidArgumentsError)`，detail = Zod issues `path: message`（Zod v4 message 只含类型不含值，探针已确认）。legacy 非 Zod 工具不校验（文档明写）。
- **W7（D-R2-4）**：接受模型侧行为变化——Zod 插件工具此前对模型直送的非法参数也不校验（ai `jsonSchema()` 无 validate），现与内建工具对齐。被否决：只在改写路径校验（保留 dev 既有缺口，且 `rewritten` 判据要再传一次）。

### P1-5 `executeArgs` 采纳重赋 → **已修**

- **W8（D-R2-1）**：`executeArgs(hook, original)`，`updatedInput` 未设返回原 `args` 引用；重赋 `output.args` 被忽略（与 dev 一致），原地变异仍可见。被否决：保持采纳重赋（未声明的语义变化）。

### P1-6a `visibleCommand` 回落 → **已修**

- **W9（D-R2-2）**：`visibleInput.command` 非字符串 → bash `die`，文案不含执行命令；die 在权限扫描前（无 ask / job / 通知）。被否决：占位符标题（宿主为插件 bug 编造可见信息，且该调用本就不该成功）。连带：测试 fixture 的 `visibleInput` 必须镜像生产（= 执行 args），`shell.test.ts` 的 `run()` 与 `shell-background.test.ts` 的 `initTools` 包装在 ctx `visibleInput` 为空时自动填充，模拟改写的用例显式传自己的 `visibleInput` / 用裸 `ShellTool`。

### P1-6b 错误面回显改写值 → **已修**

- **W10（D-R2-3）**：脱敏仅改写路径——`wrap` 以 `ctx.visibleInput !== args`（**decode 前**同引用；decode 会产生新对象，body 内已无法判定）识别改写，schema detail 改为路径级（`redactSchemaError` 自写 walker：Effect `SchemaIssue.redact` 折叠整棵树丢路径，不可用）；非改写逐字节不变（模型需看见自己的错值）。被否决：全部脱敏（损害现有纠错循环）。
- **W11（D-R2-5）**：spawn 失败且改写 → `spawnError` 替换 PlatformError 为不含命令的 Error（前台 `part.state.error`、后台 `entry.error` → 完成通知两条都覆盖）。**单测未覆盖**：测试层无法让 `ShellTool.init()` 读到失效 shell（`Config.update` 对工具无效、非可执行 shebang 文件被 cross-spawn 放行），falsify 静默通过即证；记为代码路径修正 + 如实标注。被否决：不修（环境故障时泄漏）、造 Config 集成测试（成本高于收益）。
- **协议层无法屏蔽的面**（文档明写）：工具自身 stdout/stderr、`read` / `agent` 返回正文。r2 自证：e2e fixture 的 `eval 'wrapped_marker$$'` 本身往 stderr 打了 `wrapped_marker` 字样，被新的真实 `shell_output` 断言抓到——fixture 改为静默 marker（变量赋值），断言改为 `wrapped_marker=`。

### P1-1 / P1-3 / P1-4 / P2 → **已修**

- P1-1：`git rm --cached` + `.gitignore`。根因：r1 以目录为单元 `git add`，把 untracked `__pycache__` 带入。
- P1-3：替身补 `ctx.metadata`，`recorder.inputs.length > 0` 守卫；falsify（metadata 写入 leaked 字段）RED。
- P1-4：`exists()` 探针后再读。
- P2：JSDoc / skill / AGENTS.md 对齐 W1 定界 + 输出不可屏蔽 + 非 Zod 不校验 + 错误面不回显；bash `description` 示例移除（bash 无此参数）；status 守卫、真实 `shell_output` 调用、`patterns.some`、`AITool` 别名（改 `Success<ReturnType<typeof SessionTools.resolve>>[string]`）、`let thrown`、`updatedInput?: unknown`、未用 `info`、`agent.handler` 传真实 params。

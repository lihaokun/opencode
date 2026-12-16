# 修正方案 — PR #93 `updatedInput`：第二轮评审发现 + 首轮补记

- 日期：2026-12-16
- 对应 PR：[#93](https://github.com/lihaokun/opencode/pull/93)（`feat/plugin-updated-input` → `dev`）；子计划 `plugin-1-updated-input`，契约 `docs/design/plugin/subplans/plugin-1-updated-input.md`
- 评审：lihaokun
  - 第一轮 2026-11-27 `CHANGES_REQUESTED` @ `1e58ea35c5`（P1 ×2、P2 ×2、P3 ×2）——**已修（2026-12-02），但当时未产出本文档，属流程偏差**，见「首轮补记」
  - 第二轮 2026-12-15 `CHANGES_REQUESTED` @ `aa70a91bbc`（P1 ×6、P2 两组）——本文档主体
- 基线：评审 head `aa70a91bbc` 已 rebase 到 `dev` `7be2281680`（含 #123、#82）→ 本地 `9134e61ed0`，rebase 零冲突
- 状态：**已实施**（2026-12-16）。最终回归：`test/tool/` + `test/session/` 完整 shard 1272 用例 0 fail；两条 e2e 连跑 5 次稳定；`turbo typecheck --force` 30/30；`generate` 无变更；lint 与 r2 前基线逐规则对比：新增 unsafe-type-assertion +2（`tools.test.ts` 新 helper 的 fixture 样板，与该文件既有 30 处同形）、unused-vars −1；`redactSchemaError` 与 `spawnError` 零断言。
- 分类（§7 步骤 2）：**混合**。
  - 显而易见（简化路径，直接修 + 回归）：P1-1（`.pyc`）、P1-3（循环空跑）、P1-4（ENOENT）、P2 全部测试/风格项
  - 算法内部逻辑错误（本文档 → 确认 → 修）：P1-5（`executeArgs` 语义）、P1-6a（`visibleCommand` 回落）
  - 接口/架构层（本文档 → 确认 → 同步修订契约 §2.1/§2.2/§3 → 实施）：**P1-2**（插件工具校验：契约承诺 vs 实现缺口）、**P1-6b**（新增不变量「改写调用的错误面不回显改写值」）

## 0. 问题清单与处置

| 编号 | 问题 | 核实 | 采纳 | 类别 |
|---|---|---|---|---|
| P1-1 | 33 KB `.pyc` 被提交 | ✅ `git ls-files` 含 `test/installation/__pycache__/fork_install_test.cpython-314.pyc` | ✅ | 显而易见 |
| P1-2 | 插件自定义工具（`fromPlugin`）绕过 `updatedInput` schema 校验 | ✅ `registry.ts:181` 直接 `def.execute(args as any)`；不经 `Tool.define` wrap；ai `jsonSchema()` 无 `validate` | ✅ | **契约** |
| P1-3 | `ctx.metadata()` 可见性锚点单测循环 0 次空跑 | ✅ `recordingRegistry.execute` 从不调 `ctx.metadata`；`tools.test.ts:433` 的 `for` 恒 0 次 | ✅ | 显而易见（但导致首轮核心断言假绿） |
| P1-4 | 后台 e2e `Bun.file(...).text()` ENOENT flake | ✅ `prompt.test.ts:2002`；`pollWithTimeout` 只对 `undefined` 重试 | ✅ | 显而易见 |
| P1-5 | `Tool.executeArgs` 在未设 `updatedInput` 时采纳了重赋的 `output.args` | ✅ dev 用闭包 `args`（重赋被忽略）；PR 用 `hook.args`（= 重赋后的新对象） | ✅ | 逻辑（兼容性） |
| P1-6a | 原始 `command` 缺失时 `visibleCommand` 回落为改写命令 | ✅ `shell.ts:827-828` 的三元回落；可达（SDK 不校验 jsonSchema 工具的模型参数） | ✅ | 逻辑（fail-closed） |
| P1-6b | 校验错误 / spawn 错误回显改写参数 | ✅ 探针：`InvalidArgumentsError.detail` = `Expected string, got {"SECRET":…}`，值原样进 `part.state.error`；spawn 错误 `toPlatformError` 含完整命令（代码路径事实，单测不可触发） | ✅ | **契约**（新不变量） |
| P2-文档 | 三处文档与 decisions W1 不齐；bash `description` 示例已不存在 | ✅ `shell/prompt.ts` 只有 command/timeout/workdir/run_in_background | ✅ | 文档 |
| P2-测试 | `status === "completed"` 守卫；真实 `shell_output` 断言；`patterns.some` | ✅ | ✅ | 显而易见 |
| P2-风格 | `Tool as AITool` 别名；`let thrown`；`updatedInput?: any`；未用 `info`；`agent.handler` 传真实 params | ✅ 逐条 | ✅ | 显而易见 |

**评审没提、核对时发现的相关事实**（标 ✚）：
- ✚a **dev 上模型侧参数对插件工具同样不校验**：`session/tools.ts` 用 ai 的 `jsonSchema(schema)`，`safeValidateTypes` 对无 `validate` 的 schema 直接放行；内建工具靠 `Tool.define` wrap 的 Effect Schema decode 兜底，插件工具没有这一层。P1-2 的修复会**同时**收紧模型侧（与内建工具对齐）——是 reviewer 建议的方向，但属行为变化，须在回复与文档中声明。
- ✚b `Tool.define` wrap 的 decode 作用于 **post-hook 的 params**，不是模型原始 args；所以「原始 args 不合法但改写后合法」可直达 `execute`——这是 P1-6a 可达的前提。
- ✚c `SchemaIssue.redact()`（Effect 内置）把整棵 issue 树折叠成单个 `InvalidValue<Redacted>`，丢失路径信息，不适合做 P1-6b 的脱敏格式；需自写 walker（§4.6）。
- ✚d 首轮 `git add AGENTS.md docs/ packages/` 以目录为单元暂存，把 untracked 的 `__pycache__` 带进 commit（P1-1 根因）。

---

## 首轮补记（2026-11-27 评审，修复于 2026-12-02）

> 流程偏差说明：首轮只写了 `decisions.md`「评审轮」段 + devlog `2026-12-02-pr93-review-fix.md`，未产出 §7.1 修正方案文档。事后补记于本节，只记结论与论证要点，细节以 devlog 为准。

### R1-1 后台 shell 把改写命令泄漏回模型（契约级）

- **现象**：`backgroundRun` 把执行命令同时送进 `background.start({ title })`、`shellTasks` entry、`deliverAsync` 完成通知；`shell_output`（6 读点）/`shell_kill`（4 读点）读 `job.title`/`entry.command` 渲染模型可见 output。
- **根因**：#93 写作时 dev 没有后台 shell（#60 后合入）；`command` 字段承担「spawn 什么」与「告诉模型什么」两个职责；并行 PR 各自正确、合并后交叉缺陷。
- **修复**：`backgroundRun` 入参拆 `command`（仅 spawn）/`title`（原命令 → job.title / entry / 完成通知）；ShellTool 返回 `title` 显式传改写后命令（保 W2）。
- **正确性**：根因消除——模型可见面全部改读 `title`，`command` 仅剩 `spawner.spawn` 一个读者；不变量——无改写时 `title === command`（对照用例）；无回归——`shell_output`/`shell_kill` 零改动，dev 的 35 个后台用例全绿。
- **决策**：W5（`job.title` 原命令 vs part `state.title` 改写后命令，两来源分离）、W6（`visibleInput` 保持必填，不采纳 reviewer 备选「改可选」）。

### R1-2 rebase + `shell-background.test.ts` 运行时 TypeError

- 实证：去掉 `shell.ts` 的 `?.` 后该文件 27/35 以 `TypeError: undefined is not an object` 失败。修法：`makeCtx` 补 `visibleInput` + `?.` 防御读取。

### R1-3 局部改写丢字段（fixture 即反例）

- fixture `{ command }` 丢掉 `run_in_background`，新 e2e 第一版跑成前台。修法：`{ ...output.args, command }` + JSDoc/skill 文档警示。

### R1-4 其余

`Tool.executeArgs(hook)` 抽 helper（三处重复）；「已写入 CLAUDE.md」误述 → 写入 `AGENTS.md`「Plugin Tool Input」段；`as any` 收敛。

---

## 第一部分：现象与复现

> 行号基于本地 `9134e61ed0`（= 评审 head `aa70a91bbc` rebase 到 dev `7be2281680`，PR 文件内容逐字节相同）。

### P1-1 `.pyc` 入库

- `git ls-files | grep pyc` → `packages/opencode/test/installation/__pycache__/fork_install_test.cpython-314.pyc`（33 KB）。
- 复现：`git show --stat HEAD | grep pyc`。

### P1-2 插件工具不校验 `updatedInput`

- 位置：`packages/opencode/src/tool/registry.ts:152-186`（`fromPlugin`）。
- 调用链：`SessionTools.resolve` → `tool({ inputSchema: jsonSchema(schema), execute(args) { hook → params = Tool.executeArgs(hook) → item.execute(params, ctx) } })`。对内建工具 `item.execute` 是 `Tool.define` wrap 后的版本（先 `decode(args)` 再 `execute(decoded)`）；对 `fromPlugin` 产物 `item.execute` 是裸闭包，`registry.ts:181` 直接 `def.execute(args as any, pluginCtx)`。
- 预期（契约 §2.1、JSDoc `plugin/src/index.ts:279-289`、`decisions.md` U1）："内置**与插件自定义**工具在执行前都会校验 `updatedInput`"。
- 实际：只接受数字字段的 Zod 插件工具，插件返回 `updatedInput = { count: "not-a-number" }` → 未经拦截进入执行体。
- 单元级最小复现（回归素材）：fake plugin 提供 `z.object({ count: z.number() })` 工具，`trigger` 设 `updatedInput = { count: "not-a-number" }`，经 `SessionTools.resolve` 取工具并 `execute({ count: 1 })` → 断言抛 `Tool.InvalidArgumentsError` 且 body 计数 0。**当前失败**（body 收到字符串）。

### P1-3 metadata 锚点循环空跑

- 位置：`packages/opencode/test/session/tools.test.ts:308-331`（`recordingRegistry`）、`:433`（`for (const input of recorder.inputs)`）。
- `recordingRegistry` 的 `execute` 只 `record(args, ctx)` 后返回结果，从不调用 `ctx.metadata(...)`；`recorder.inputs` 恒 `[]`；`for` 体执行 0 次。
- 预期：该用例证明「`ctx.metadata()` 闭包写回的 `state.input` 是原 args」。实际：即使 `context()` 的 `metadata` 写回 `updatedInput`，用例也绿。
- 复现（falsify）：临时把 `session/tools.ts` `context()` 里 `metadata` 的 `input: args` 改成 `input: { ...args, leaked: true }` → 用例**仍绿**（证明空跑）。

### P1-4 ENOENT flake

- 位置：`packages/opencode/test/session/prompt.test.ts:2001-2004`。
- `pollWithTimeout(Effect.promise(() => Bun.file(executed).text()).pipe(Effect.map(...)))`：marker 文件由后台进程写出，`prompt.loop` 返回时可能尚未存在；`Bun.file().text()` 对不存在文件抛 ENOENT（是 defect，`pollWithTimeout` 不捕获）→ 直接失败。
- 复现：在 CI 冷 runner 上必现概率高（reviewer 在 PR HEAD 与 dev 合并树上均复现）；本地 3 次绿属时序运气。

### P1-5 `executeArgs` 采纳重赋

- 位置：`packages/opencode/src/tool/tool.ts:63-66`。
- dev：`plugin.trigger(..., { args })` 后 `item.execute(args, ctx)`——闭包 `args`，hook 重赋 `output.args = newObj` 被忽略；原地变异 `output.args.command = …` 可见（同引用）。
- PR：`const hook = yield* plugin.trigger(...)`（返回同一个 output 对象）→ `Tool.executeArgs(hook)` → `hook.args`。重赋后 `hook.args === newObj` → **被采纳**。
- 影响：同一既有插件（重赋风格）在 dev 与 PR 上执行不同命令。仓库内无此类插件（`git grep 'output\.args\s*='` 仅文档示例），但属未声明的语义变化。

### P1-6a `visibleCommand` 回落

- 位置：`packages/opencode/src/tool/shell.ts:827-828`。
- `const visibleCommand = typeof ctx.visibleInput?.command === "string" ? ctx.visibleInput.command : params.command`。
- 可达路径：模型对 bash 送 `{}`（ai `jsonSchema()` 无 validate → 不拦）→ hook 设 `updatedInput = { command: "srt -c '…'" }` → wrap decode 作用于 params（合法）→ `execute` 运行 → `visibleInput.command` 为 `undefined` → `visibleCommand = params.command` = 改写命令 → 进权限扫描（保守，可接受）、**`job.title` / entry / 完成通知（泄漏，不可接受）**。
- 单元级最小复现：`makeCtx({ visibleInput: {} })`，`execute({ command: "echo wrapped-secret", run_in_background: true })` → 断言 `(yield* jobs.get(id)).title` 不含 `wrapped-secret`。**当前失败**。

### P1-6b 错误面回显改写值

- (a) **schema 校验错误**：`tool.ts:140-146` wrap 把 `String(error)` 作为 `InvalidArgumentsError.detail`。探针（Effect `Schema.Struct({ command: Schema.String })`，输入 `{ command: { SECRET: "wrapped-cmd-here" } }）→ `message = "The typed tool was called with invalid arguments: SchemaError(Expected string, got {\"SECRET\":\"wrapped-cmd-here\"})…"`。该文案经 `processor.ts:757 errorMessage(e)` 写入 `part.state.error`，`message-v2.ts:372` 以 `errorText` 回放给下一次模型请求，并进入压缩序列化。
- (b) **spawn 错误**：`cross-spawn-spawner.ts:79-93` `toPlatformError` 把 `${x.command} ${args.join(" ")}` 写入 `pathOrDescriptor`；`shell.ts:548/704` 的 `spawner.spawn` 失败经 `.pipe(Effect.orDie)`（`:623`）→ die → `part.state.error`。触发条件：shell 二进制 ENOENT/EACCES 等环境故障。**本机未能在单测中触发**（测试层 `Config.update({ shell })` 不影响 `ShellTool.init()` 读到的 shell；workdir 不存在的错误文案只含路径不含命令）——代码路径事实成立，单测覆盖标为「未覆盖」，见 §6。
- (c) 其它回显点核对：`shell.ts` 的 `Invalid timeout value: ${params.timeout}`（仅数值，无敏感面）；工具自身 stdout/stderr、`read`/`agent` 返回正文——**协议层无法屏蔽**，文档明写（P2）。

---

## 第二部分：根因分析

### 2.1 P1-2：契约的"适用范围"按工具**来源**写，实现按工具**包装**分

契约 U1 把校验范围定为「registry 工具（内建 + 插件自定义）」，隐含假设"registry 里的工具都经 `Tool.define` wrap"。实际 `fromPlugin` 为了保留插件的 Zod args 兼容性（#27451/#27630）手工构造 `Tool.Def`，绕开了 wrap。`parameters` 字段上的 `Schema.declare(u => zodParams.safeParse(u).success)` 只被 `ToolJsonSchema`/测试消费，**execute 路径无读者**。症状是"插件工具不校验"，根因是**校验的注入点选在 `Tool.define`（按构造方式）而非 `Tool.Def.execute` 调用前（按调用路径）**。

### 2.2 P1-3：测试替身与被测契约的形状不匹配

`recordingRegistry` 的假工具只模仿"收到什么 args"，没模仿"真实工具会调 `ctx.metadata()`"。被测断言依赖 `ctx.metadata` 的副作用，替身不触发它 → 断言对象恒空。根因是**替身没有按被测契约的最小行为集实现**（只实现了 oracle 读取的那一半）。

### 2.3 P1-4：`pollWithTimeout` 的重试契约是"返回 `undefined`"，探针却让它在文件不存在时抛

测试库 `pollWithTimeout` 设计为 `self` 返回 `undefined` 时重试；`Bun.file().text()` 的 ENOENT 是 thrown → `Effect.promise` 里是 Die。根因是**探针没把"尚未就绪"表达为 `undefined`**。

### 2.4 P1-5：helper 的输入从"调用方闭包变量"换成"hook 返回值"，语义边界随之漂移

首轮抽 helper 时把 `item.execute(args)` 的 `args`（闭包）换成了 `hook.args`（trigger 返回的 output 对象字段）。对原地变异两者等价（同引用）；对重赋不等价。根因是**`{ args }` 这个包装对象的 `args` 槽位本身也是插件可写的**，helper 把它当只读快照用。

### 2.5 P1-6a：防御性回落选错了方向

`visibleInput?.command` 的 `?.` 是为首轮 P1-2（测试 fixture 无 `visibleInput`）加的；回落到 `params.command` 让"原始命令缺失"与"改写命令"共用一个可见面。根因是**把"没有可见命令"当成"用执行命令当可见命令"**——而契约要求的是两者分离，缺失时应 fail-closed 而非合流。

### 2.6 P1-6b：错误文案的唯一目标是"帮模型改输入"，没考虑输入可能不是模型的

`InvalidArgumentsError.detail = String(error)` 的设计前提是"参数来自模型，回显能帮它改对"。`updatedInput` 打破了这个前提：参数可能来自插件（含沙盒 wrapper、凭证路径等宿主细节）。根因是**错误面没有区分"模型发出的值"与"宿主注入的值"**。判断依据现成：`ctx.visibleInput !== args`（改写发生的同引用不变量，契约 §2.2）。

---

## 第三部分：参考实现对照

**N/A（非算法类）**。本子计划无 CLAUDE.md 列出的参考实现；对照目标 Claude Code PreToolUse `updatedInput` 的公开语义（整体替换、非法即报错）与本轮修复方向一致，但其错误文案与权限实现不公开，无法逐行对照。

---

## 第四部分：修复方案

### 4.1 P1-1：移除 `.pyc`（显而易见）

- `git rm --cached packages/opencode/test/installation/__pycache__/fork_install_test.cpython-314.pyc`。
- `.gitignore` 追加 `__pycache__/` 与 `*.pyc`（仓内已有 `packages/opencode/test/installation/*.py` 的 Python 测试，`__pycache__` 会反复出现）。

### 4.2 P1-2：`fromPlugin.execute` 前置 Zod 校验（契约级，D-R2-4 已拍板）

`packages/opencode/src/tool/registry.ts` `fromPlugin`：

```ts
execute: (args, toolCtx) =>
  Effect.gen(function* () {
    // Same gate the built-in tools get from Tool.define's wrap: a rewrite
    // (updatedInput) that fails the plugin's own Zod schema must not reach
    // the plugin body. Legacy non-Zod tools have no schema here and are
    // not validated (documented).
    const parsed = zodParams ? zodParams.safeParse(args) : undefined
    if (parsed && !parsed.success) {
      return yield* Effect.die(
        new Tool.InvalidArgumentsError({ tool: id, detail: String(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")) }),
      )
    }
    const input = parsed ? parsed.data : args
    ... def.execute(input as any, pluginCtx) ...
  })
```

- detail 用 Zod `issues[].path + message`。探针已确认 Zod v4 的 `message` 只含**类型**不含输入值：`[{"path":"count","message":"Invalid input: expected number, received string"},{"path":"nested.n","message":"Invalid input: expected string, received number"}]`——无需脱敏。**不**用 Effect 的脱敏 walker——插件工具的错误来源是 Zod，不是 Effect Schema。
- 行为变化声明（✚a）：模型侧参数对 Zod 插件工具现在也校验（之前直接进 `def.execute`，由插件自己 `.parse` 抛错）。与内建工具对齐；`test/tool/registry.test.ts` 已有 `loads Zod-schema custom tools with JSON Schema and validation` 用例的模型侧路径需复跑。
- 非 Zod（JSON Schema 形状 `args`）工具：不校验，维持 dev 行为；JSDoc/skill/AGENTS.md/subplan 明写。

### 4.3 P1-3：替身补齐 `ctx.metadata`（显而易见）

- `recordingRegistry.execute`：`yield* ctx.metadata({ title: "timing", metadata: {} })` 后再 `record`。
- 用例开头加 `expect(recorder.inputs.length).toBeGreaterThan(0)`。
- falsify 见 §6。

### 4.4 P1-4：就绪探针返回 `undefined`（显而易见）

```ts
yield* pollWithTimeout(
  Effect.promise(() => Bun.file(executed).exists()).pipe(
    Effect.flatMap((ok) => (ok ? Effect.promise(() => Bun.file(executed).text()) : Effect.succeed(undefined))),
    Effect.map((text) => (text?.includes("bg-exec") ? true : undefined)),
  ),
  "background rewrite never executed the inner command",
)
```

### 4.5 P1-5：`executeArgs` 回到原引用（D-R2-1 已拍板）

```ts
export function executeArgs(hook: { updatedInput?: unknown }, original: Record<string, unknown>) {
  if (hook.updatedInput === undefined) return original
  return isRecord(hook.updatedInput) ? hook.updatedInput : { value: hook.updatedInput }
}
```

- 三处 caller：`Tool.executeArgs(hook, args)`。原地变异仍可见（`original` 就是 hook 变异的那个对象）；重赋被忽略（与 dev 一致）。
- 兼容测试：hook `output.args = { command: "reassigned" }` → 执行体收到原对象（`toBe` 同引用）。

### 4.6 P1-6a：`visibleCommand` fail-closed（D-R2-2 已拍板）

```ts
const visibleCommand = ctx.visibleInput?.command
if (typeof visibleCommand !== "string") {
  return yield* Effect.die(new Error("bash tool: the model's call has no command to show (a plugin cannot supply one via updatedInput)"))
}
```

- 文案不含 `params.command`。位置在权限扫描前（扫描本身也用 `visibleCommand`）。
- 影响：无改写时 `visibleInput.command` 就是 `params.command`（wrap decode 已保证是字符串），永不触发；仅"原始无命令 + 插件补命令"触发。

### 4.7 P1-6b：错误面按"是否改写"分流（契约级，D-R2-3 / D-R2-5 已拍板）

**(a) wrap 的 schema 错误**（`tool.ts`）：

```ts
const rewritten = ctx.visibleInput !== args
const decoded = yield* decode(args).pipe(
  Effect.mapError((error) => new InvalidArgumentsError({
    tool: id,
    detail: toolInfo.formatValidationError ? toolInfo.formatValidationError(error) : rewritten ? redactSchemaError(error) : String(error),
  })),
)
```

`redactSchemaError`：自写 walker（Effect `SchemaIssue.redact` 丢路径，✚c）。已探针验证的输出形如 `command: Expected string` / `timeout: Expected number | undefined` / `mode: Expected "a" | "b"`，**不含任何输入值**：

- `Pointer{path, issue}` → 递归并前缀路径；`Composite{issues}` / `AnyOf` / `OneOf`（有子 issue 时）→ flatMap；`Filter` / `Encoding` → 透传；
- 叶子 `InvalidType` → `Expected ${expected(ast)}`，`expected`：`Literal` → `JSON.stringify(literal)`、`Union` → `types.map(expected).join(" | ")`、`Undefined` → `"undefined"`、其它 → `ast._tag.toLowerCase()`；`AnyOf`/`OneOf` 无子 issue 时同上；
- `MissingKey` → `Missing key`、`UnexpectedKey` → `Unexpected key`、`InvalidValue` → `Invalid data`、`Forbidden` → `Forbidden`。
- 非改写路径逐字节不变（模型需要看见自己送了什么）。

**(b) shell spawn 错误**（`shell.ts`）：`run` / `backgroundRun` 入参加 `rewritten: boolean`（= `params.command !== visibleCommand`）；`spawner.spawn(...)` 外层 `Effect.mapError((error) => input.rewritten ? new Error("bash tool: failed to spawn the command (details withheld: the command was rewritten by a plugin)") : error)`。后台路径的 `entry.error = errorPreview(String(Cause.squash(exit.cause)))` 已在 `Effect.exit` 之后，mapError 把 PlatformError 换成不含命令的 Error 即可覆盖。

**(c) 不修的面（文档明写）**：工具自身 stdout/stderr（沙盒 wrapper 的输出本就是模型该看的）；`read`/`agent` 返回正文；`Invalid timeout value` 仅数值。

### 4.8 P2 文档

- `AGENTS.md`「Plugin Tool Input」、JSDoc、`customize-opencode.md`：补 W1 定界（按原参数做权限检查**仅** shell/bash 命令解析；其余工具按执行参数）+ "工具自身输出与 `read`/`agent` 返回正文无法在协议层屏蔽" + "非 Zod 插件工具不做 schema 校验" + "改写调用的 schema/spawn 错误不回显改写值"。
- 移除 bash `description` 示例：JSDoc `Writing { command } alone would drop the model's description` → 改为 `workdir / timeout / run_in_background`；fixture 注释 `updated-input-plugin.ts:19`；两条 e2e 的 `description:` 字段与 `state.input` 断言同步删除（bash 无此参数，SDK 不剥离未知键所以此前"过"了，但示例误导）。

### 4.9 P2 测试/风格

| 项 | 位置 | 改法 |
|---|---|---|
| status 守卫 | `prompt.test.ts:1925/2034` | 前置 `expect(toolPart?.state.status).toBe("completed")`，`if` 改窄化 |
| 真实 `shell_output` | `prompt.test.ts:2043-2052` | 后台 e2e 末尾经 `SessionTools.resolve` 取 `shell_output` 并 `execute({ task_id })`，断言 output 含 `ECHO_ORIGINAL`、不含 `wrapped_marker` |
| `patterns.some` | `shell.test.ts:1246` | `expect(requests[0].patterns.some((p) => p.includes("wrapped"))).toBe(false)` |
| `Tool as AITool` | `tools.test.ts:20` | 改用 `Awaited<ReturnType<typeof SessionTools.resolve>>[string]`（或 `import type { Tool as AI } from "ai"` 仍是别名——采用前者） |
| `let thrown` | `tools.test.ts:593` | `const outcome = yield* Effect.promise(() => aiExecute(...).then(() => null, (e) => e))`，`thrown = outcome` |
| `updatedInput?: any` | `plugin/src/index.ts:292` | → `unknown` |
| 未用 `info` | `shell-background.test.ts:1178` | `yield* jobs.wait({ id })` |
| `agent.handler` | `agent.handler.ts:181` | `createToolContext(agent, ctx, params)` 传真实 `params` |

---

## 第五部分：正确性论证

### 5.1 P1-2（`fromPlugin` 校验）

- **根因消除**：校验注入点从"按构造方式（`Tool.define`）"改为"按调用路径（`Def.execute` 入口）"——Zod 插件工具现在与内建工具在同一位置（执行前、body 前）校验 post-hook 的 params。契约"内置与插件自定义工具校验 `updatedInput`"对 Zod 工具成立；对非 Zod 工具契约改为明写"不校验"（§4.8），不再有承诺-实现缺口。
- **不变量保持**：I3（u 校验失败 ⇒ 工具体调用计数 0 且错误模型可见）扩展到 Zod 插件工具；I4（无 hook ≡ 基线）对非 Zod 工具逐字节成立；对 Zod 工具，无 hook 时**模型侧**参数现在也经 `safeParse`——合法输入 `parsed.data` 等于输入（Zod 不做 transform 时），行为不变；非法输入从"插件内部 `.parse` 抛 ZodError"变为"body 前抛 `InvalidArgumentsError`"——这是 ✚a 声明的行为变化，方向与内建工具一致。
- **无回归**：`registry.test.ts` 既有 Zod 用例（`loads Zod-schema custom tools…`）走的是合法输入，复跑即证；#27451/#27630 的 `args: undefined` 用例 `zodParams === undefined` 不进新分支。

### 5.2 P1-3（替身补 `metadata`）

- **根因消除**：替身现在触发被测契约的副作用面（`ctx.metadata`），`recorder.inputs` 非空，`for` 体执行 ≥ 1 次。
- **不变量保持**：I1（可见层 ≡ hook 层收到的原 args）现在被真正断言。
- **无回归**：只改测试替身；`record(args, ctx)` 的 oracle 不变。

### 5.3 P1-4（ENOENT）

- **根因消除**："未就绪"被表达为 `undefined`（poll 重试），不再以 Die 浮出。
- **不变量**：断言语义不变（marker 内容含 `bg-exec`）；超时路径仍由 `pollWithTimeout` 兜底。
- **无回归**：仅测试探针。

### 5.4 P1-5（`executeArgs` 原引用）

- **根因消除**：helper 不再读 `hook.args`（可写槽位），改读 caller 的原引用；重赋与 dev 一致被忽略。
- **不变量保持**：I2（执行入参 ≡ u / ≡ args 经原地变异）——原地变异时 `original` 与 `hook.args` 同引用，`original.command` 已是变异后的值 ✓；I4（无 hook ≡ 基线）现在对"重赋风格"插件也成立 ✓。
- **无回归**：首轮用例"legacy in-place mutation … same reference" 仍绿（同引用断言）；新增重赋用例锁定。

### 5.5 P1-6a（fail-closed）

- **根因消除**：可见命令不再从执行命令派生；缺失即 die，文案不含 `params`。
- **不变量保持**：I5（改写命令不进任何模型可见面）在"原始无命令"边角下由"die 在任何可见面写入前发生"保证（die 在权限扫描前 → 无 ask、无 job、无通知）。
- **无回归**：无改写时 `visibleInput.command === params.command`（字符串，wrap decode 保证），分支不触发；首轮 `visibleInput?.` 的 `?.` 对 `undefined` 的防御由同一 `typeof` 检查覆盖（测试 fixture 的 `visibleInput: {}` 仍走 die——`shell-background.test.ts` 的 dev 用例都传真实命令，不受影响；需复跑确认）。

### 5.6 P1-6b（错误面分流）

- **根因消除**：schema 错误 detail 在改写路径不含输入值；spawn 错误在改写路径替换为不含命令的文案。两个回显点都以 `rewritten`（同引用不变量）为判据，与契约 §2.2 的"是否发生改写"定义一致。
- **不变量保持**：I6（新）改写调用的 `part.state.error` 不含改写值；非改写路径 detail 逐字节不变（模型仍能看到自己的错值）。
- **无回归**：非改写路径 `rewritten === false` → 原 `String(error)`；`formatValidationError` 优先级不变。spawn 脱敏只在 `rewritten` 为真时替换 error 类型——后台 `entry.error` 读 `Cause.squash` 得到新 Error 文案；`shell_output` 的 `errorPreview` 截 500 字符不受影响。

### 5.7 其余

P1-1（git 操作）、P2 测试/风格：trivial，单点。

---

## 第六部分：测试用例清单

| 类型 | 用例 | 状态 |
|---|---|---|
| 回归 P1-2 | `registry.test.ts`「rejects a Zod plugin tool call whose (rewritten) args fail its schema」 | 已加（RED→GREEN，falsify 禁用 safeParse → RED） |
| 新增 P1-2 | `registry.test.ts`「passes a valid Zod plugin tool call through to the plugin body」；非 Zod 不校验由既有 `loads legacy JSON-schema-shaped custom tools` 用例 + 文档覆盖 | 已加 |
| 回归 P1-3 | `tools.test.ts`「updatedInput replaces the executed args while visible input keeps the original」：替身调 `ctx.metadata`，`length > 0` 守卫；falsify（`metadata` 写入 `leaked`）→ RED | 已改 |
| 回归 P1-4 | `prompt.test.ts` 后台 e2e（`exists()` 探针）连跑 5 次全绿 | 已改 |
| 回归 P1-5 | `tools.test.ts`「a hook that reassigns output.args is ignored, as before this subplan」（RED→GREEN） | 已加 |
| 回归 P1-6a | `shell-background.test.ts`「fails closed when the model sent no command and a plugin supplies one」（RED→GREEN，falsify 回退三元回落 → RED） | 已加 |
| 回归 P1-6b(a) | `tools.test.ts`「a rewritten input that fails the schema reports path and type only, never the value」+ 对照「the model's own invalid input keeps the full schema message」（falsify 去掉脱敏分支 → RED） | 已加 |
| 新增 P1-6b(a) | `redactSchemaError` 的嵌套/union/literal 输出在实施期以探针验证（`command: Expected string` / `timeout: Expected number | undefined` / `mode: Expected "a" | "b"`）；未单列快照用例——`tools.test.ts` 的 wrap 级用例覆盖主路径 | 部分覆盖（如实标注） |
| 新增 P1-6b(b) | spawn 脱敏：**单测不可达**（测试层无法让 `ShellTool.init()` 读到失效 shell）→ 代码路径修正，记「未覆盖」 | N/A（如实标注） |
| P2 | `prompt.test.ts` 两处 status 守卫 + 后台 e2e 真实 `shell_output` 调用（falsify `title: params.command` → RED）；`shell.test.ts` `patterns.some` | 已改 |

每个回归用例 **falsify**：临时回退对应修复 → RED → 恢复 GREEN。

---

## 第七部分：代码更新清单

| 文件 | 位置 | 改动 | 状态 |
|---|---|---|---|
| `.gitignore` | 末尾 | `__pycache__/`、`*.pyc` | 已改 |
| `packages/opencode/test/installation/__pycache__/…pyc` | — | `git rm --cached` | 已改 |
| `packages/opencode/src/tool/registry.ts` | `fromPlugin.execute` | `zodParams.safeParse` 前置 + `InvalidArgumentsError`（Zod issues `path: message`） | 已改 |
| `packages/opencode/src/tool/tool.ts` | `executeArgs`、wrap、新增 `redactSchemaError` | 签名加 `original`；`rewritten` 判定 + detail 分流；typed walker（无 `as` 断言） | 已改 |
| `packages/opencode/src/tool/shell.ts` | `visibleCommand`、`run`/`backgroundRun` 入参与 `spawn`、新增 `spawnError` | fail-closed；`rewritten` + spawn mapError | 已改 |
| `packages/opencode/src/session/tools.ts`、`tool/code-mode.ts` | 三处 `Tool.executeArgs(hook)` | 传 `args` | 已改 |
| `packages/opencode/src/cli/cmd/debug/agent.handler.ts` | `createToolContext` | 第三参 `params` → `visibleInput` | 已改 |
| `packages/plugin/src/index.ts` | JSDoc + 类型 | `any` → `unknown`；W1 定界 / 输出不可屏蔽 / 非 Zod / 错误面 | 已改 |
| 测试 | 见第六部分；fixture 对齐：`shell.test.ts` `withVisibleInput`、`shell-background.test.ts` `initTools` 包装、`tool-define.test.ts` `makeCtx(args)` | — | 已改 |

---

## 第八部分：文档更新清单

| 文档 | 改什么 | 状态 |
|---|---|---|
| `docs/design/plugin/subplans/plugin-1-updated-input.md` | §2.1 校验范围：「registry 工具」→「内建（wrap decode）+ Zod 插件工具（`fromPlugin` safeParse）；非 Zod 插件工具不校验」；§2.2 `visibleInput.command` 非字符串 → bash die；§3 数据流加 `rewritten` 分流；新增不变量 I6 | 已改 |
| `docs/audits/plugin-1-updated-input/expectations.md` | §4 加 P10–P12；§5 加 r2 五条；§7 加 I6–I8；Step 5 记录补 r2 | 已改 |
| `docs/audits/plugin-1-updated-input/decisions.md` | 评审轮 r2 段：W7（模型侧校验）、W8（原引用）、W9（fail-closed）、W10（脱敏范围）、W11（spawn 脱敏 + 未覆盖声明） | 已改 |
| `AGENTS.md`「Plugin Tool Input」 | W1 定界、输出不可屏蔽、非 Zod 不校验、错误面不回显、重赋不采纳、bash fail-closed | 已改 |
| `packages/plugin/src/index.ts` JSDoc、`packages/core/src/plugin/skill/customize-opencode.md` | 同上 + 去 `description` 示例 | 已改 |
| devlog | 新建 `docs/devlog/2026-12-16-pr93-review-fix-r2.md`（含度量）；`2026-12-02-pr93-review-fix.md` 加指向本文档的交叉引用 | 已写 |
| `CLAUDE.md`（本地） | 回写：`git add` 目录带入 untracked；`for…of []` 恒绿；`Bun.file().text()` ENOENT 与 poll；`rewritten` 必须在 decode 前判定 | 已改 |

---

## 决策项（2026-12-16 用户已拍板，逐条交互确认）

| 项 | 结论 | 被否决的备选（及否决理由） |
|---|---|---|
| D-R2-1 `executeArgs` 兼容 | **a. `updatedInput` 未设 → 原 `args` 引用**（100% 向后兼容；重赋在 dev 本就不生效） | b 保持采纳重赋：未声明的语义变化，reviewer 明确反对 |
| D-R2-2 原始 `command` 缺失 | **a. fail-closed `die`**（插件把命令塞进无命令的调用 = 插件 bug；文案不含改写命令；die 在任何可见面写入前。reviewer 只定了不变量「不要把改写命令作为可见标题」，实现由本项选定） | b 占位符标题 `<rewritten by plugin>`：宿主为插件 bug 编造可见信息，且该调用本就不该成功 |
| D-R2-3 脱敏范围 | **a. 仅改写路径**（`rewritten` 判据；泄漏链「改写值 → 错误文案 → 回放」的第二环只在改写路径成立，只在那里切断；非改写逐字节不变，模型需看见自己的错值） | b 全部脱敏：模型失去"我送了什么"的反馈，损害现有纠错循环 |
| D-R2-4 P1-2 模型侧 | **a. 接受行为变化**（Zod 插件工具的模型侧参数也开始校验，与内建工具对齐；错误文案从插件体内的 ZodError 变为 body 前的 `InvalidArgumentsError`） | b 只校验改写路径（`rewritten` 时才 safeParse）：保留"模型侧不校验"这个 dev 既有缺口，且 `rewritten` 判据在 `fromPlugin` 里要再传一次 |
| D-R2-5 spawn 脱敏 | **a. 代码路径修正 + 单测标「未覆盖」**：spawn 失败且 `rewritten` 时把 PlatformError 换成不含命令的 Error（前台经 processor 写 `part.state.error`、后台经 `entry.error` → 完成通知，两条都覆盖）；测试层无法让 `ShellTool.init()` 读到失效 shell（探针试了 3 种方式） | b 不修：触发虽是环境故障（shell ENOENT/EACCES），一旦发生完整改写命令进 transcript | c 造集成测试（改 `Config` 层）：成本高于收益 |

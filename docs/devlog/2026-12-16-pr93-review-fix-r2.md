# 2026-12-16 PR #93 第二轮评审修复 — updatedInput 的校验缺口与错误面泄漏

> 对应 reviewer（lihaokun，2026-12-15，`CHANGES_REQUESTED` @ `aa70a91bbc`）6 项 P1 + P2。
> 修正方案（§7.1 八部分 + 首轮补记 + 决策 D-R2-1～5）：`docs/fixes/plugin-fix-updated-input-review.md`。
> 首轮修复：`2026-12-02-pr93-review-fix.md`。

## 做了什么

### P1-1 `.pyc` 入库 → 移除

`git rm --cached` + `.gitignore`。根因是首轮 `git add AGENTS.md docs/ packages/` 以目录为单元暂存，把 untracked 的 `__pycache__` 带进了 commit。

### P1-2 插件 Zod 工具绕过校验 → 契约修订 + 实现

- 契约/JSDoc/skill 文档都承诺"内置**与插件自定义**工具校验 `updatedInput`"，但 `fromPlugin` 构造裸 `Tool.Def` 直接 `def.execute(args as any)`，不经 `Tool.define` wrap。核对时还发现 **dev 上模型侧参数对插件工具同样不校验**（ai `jsonSchema()` 无 `validate`）。
- 修法：`fromPlugin.execute` 在 body 前 `zodParams.safeParse`，失败 `die(InvalidArgumentsError)`，detail 用 Zod issues 的 `path: message`（探针确认 Zod v4 的 message 只含类型不含值）。legacy 非 Zod 工具不校验，文档明写。
- 决策 D-R2-4：接受模型侧行为变化（与内建工具对齐）。

### P1-3 metadata 锚点循环 0 次 → 替身补 `ctx.metadata`

首轮核心断言 `for (const input of recorder.inputs)` 因 `recordingRegistry.execute` 从不调 `ctx.metadata` 而恒空跑。替身补上调用 + `length > 0` 守卫。falsify：`metadata` 写入 `{ ...args, leaked: true }` → RED。

### P1-4 ENOENT flake → `exists()` 探针

`Bun.file().text()` 对不存在文件抛 ENOENT（Die），`pollWithTimeout` 只对 `undefined` 重试。先 `exists()` 再读。

### P1-5 `executeArgs` 采纳重赋 → 回原引用（D-R2-1）

`executeArgs(hook, original)`：`updatedInput` 未设返回原 `args` 引用，重赋 `output.args` 被忽略（与 dev 一致），原地变异仍可见。新增兼容用例。

### P1-6a `visibleCommand` 回落 → fail-closed（D-R2-2）

`visibleInput.command` 非字符串 → bash `die`，文案不含执行命令；无 ask / job / 通知 / 进程。可达前提是 SDK 不校验 jsonSchema 工具的模型参数。连带：测试 fixture 的 `visibleInput` 必须镜像生产（= 执行 args），`shell.test.ts` 的 `run()` 与 `shell-background.test.ts` 的 `initTools` 在 ctx `visibleInput` 为空时自动填充；模拟改写的用例显式传 `visibleInput` 或用裸 `ShellTool`。

### P1-6b 错误面回显改写值 → 仅改写路径脱敏（D-R2-3 / D-R2-5）

- `wrap` 在 **decode 前**以 `ctx.visibleInput !== args` 判定改写（decode 产生新对象，body 内已无法判定）；schema detail 改为路径级（自写 `redactSchemaError` walker：Effect `SchemaIssue.redact` 折叠整棵树丢路径，不可用）；非改写逐字节不变。
- `shell.ts` 的 `run` / `backgroundRun` 加 `rewritten` 入参，`spawnError` 在改写时把 PlatformError 换成不含命令的 Error。**单测未覆盖**：测试层无法让 `ShellTool.init()` 读到失效 shell（`Config.update` 对工具无效、坏 shebang 文件被 cross-spawn 放行），falsify 静默通过即证。
- **自证"工具输出不可屏蔽"**：新加的真实 `shell_output` 断言抓到了 fixture 自己的 `eval 'wrapped_marker$$'` 往 stderr 打的 marker 字样——fixture 改为静默 marker（变量赋值），断言改为 `wrapped_marker=`。

### P2 文档 / 测试 / 风格

JSDoc / skill / AGENTS.md 对齐 W1 定界（权限按原参数**仅** shell）、输出不可屏蔽、非 Zod 不校验、错误面不回显、重赋不采纳、bash fail-closed；bash `description` 示例移除；status 守卫、真实 `shell_output` 调用、`patterns.some`、`AITool` 别名（改 `Success<ReturnType<typeof SessionTools.resolve>>[string]`）、`let thrown`（改 `instanceof` 窄化）、`updatedInput?: unknown`、未用 `info`、`agent.handler` 传真实 params。

## 关键决策

| 项 | 结论 |
|---|---|
| D-R2-1 | `updatedInput` 未设 → 原 `args` 引用（100% 兼容） |
| D-R2-2 | 原始 `command` 缺失 → fail-closed `die` |
| D-R2-3 | 脱敏仅改写路径；非改写逐字节不变 |
| D-R2-4 | Zod 插件工具模型侧也校验（行为变化，与内建对齐） |
| D-R2-5 | spawn 脱敏修代码，单测标未覆盖 |

## 度量

| 指标 | 数值（相对 r2 前基线 `9134e61ed0`） |
|---|---|
| 新增代码行数 | +632（src +198 / test +338 / docs+AGENTS+.gitignore +96） |
| 删除代码行数 | −164 |
| 涉及文件数 | 21（src 6 + test 8 + docs 6 + .gitignore；另新建 fix 文档与本文） |
| 新增测试用例数 | 7（registry ×2、tools ×3、shell-background ×1、prompt e2e 的真实 `shell_output` 断言块） |
| 测试通过率 | `test/tool/` + `test/session/` 1272 用例 **0 fail**；两条 e2e 连跑 5 次稳定；typecheck --force 30/30；generate 无变更 |
| 发现 bug 数 | 7（P1 ×6 + ✚a 模型侧不校验） |
| 修复 bug 数 | 7（spawn 脱敏为代码路径修正，单测未覆盖） |
| 迭代轮次 | 实施前核实/探针 1 轮（Schema/Zod/Shell 若干探针）+ 实施 1 + lint 收敛 2（walker 去断言、测试 helper 合并）+ oracle 修正 2（fixture marker 噪声、`runTiming` 硬编码 timing） |

## 经验教训

- **`rewritten` 必须在 decode 前判定**：`Tool.define` wrap 对 args 做 Effect Schema decode 会产生新对象，工具 body 里 `ctx.visibleInput !== params` 恒为真——"是否改写"只能在 wrap 入口用同引用判定。
- **测试替身要实现被测契约的副作用面**：`recordingRegistry` 只模仿"收到什么 args"却不调 `ctx.metadata`，锚点断言的 `for…of []` 恒绿。任何 `for (const x of arr)` 断言前先 `expect(arr.length).toBeGreaterThan(0)`。
- **fixture 的 `visibleInput` 必须镜像生产**：生产里 `visibleInput === 执行 args`（同引用）；fixture 传 `{}` 会被 fail-closed 拦下，传另一个对象会被 wrap 误判为改写而脱敏。两个测试文件各加了一层"空则填充"包装。
- **fixture 自己的输出也是"工具输出不可屏蔽"的实例**：marker 命令往 stderr 打了 marker 名字，被新断言当成泄漏。fixture 的 wrapper 必须静默。
- **lint 逐规则对比要按文件归因**：总数差异里混着行号漂移；按 (file, rule) 计数再定位到行，才能区分"新增断言"与"既有断言换了行号"。
- **`git add <目录>` 会带入 untracked**：用 `git add -u` + 显式路径，或提交前 `git diff --cached --name-only` 核对。

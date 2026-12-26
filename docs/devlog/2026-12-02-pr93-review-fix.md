# 2026-12-02 PR #93 评审修复轮 — updatedInput × 后台 Shell

> 对应 reviewer（lihaokun，2026-11-27，`CHANGES_REQUESTED`）6 点意见的修复。
> 原始实现见 `2026-10-29-plugin-updated-input.md`；契约见
> `docs/design/plugin/subplans/plugin-1-updated-input.md`；处置见
> `docs/audits/plugin-1-updated-input/decisions.md`「评审轮」段。
> **流程补记（2026-12-16）**：本轮未产出 §7.1 修正方案文档，结论与论证已补入
> `docs/fixes/plugin-fix-updated-input-review.md`「首轮补记」；第二轮评审修复见
> `2026-12-16-pr93-review-fix-r2.md`。

## 做了什么

### P1-1 后台 shell 把改写命令泄漏回模型（PR #60 引入的交叉缺陷）

- **现象**：`backgroundRun` 把执行命令（updatedInput 改写后）同时送进
  `background.start({ title })`、`shellTasks` entry、`deliverAsync` 完成通知；
  `shell_output`（6 个读点）/ `shell_kill`（4 个读点）读 `job.title` / `entry.command`
  渲染模型可见 output。改写命令经这三个面直接进 transcript。
- **根因**：PR #93 写作时 dev 还没有后台 shell；#60 合入后 `backgroundRun` 的
  `command` 字段承担了"spawn 什么"和"告诉模型什么"两个职责，而 #93 的
  `visibleCommand` 只覆盖到前台 `run()` 与权限扫描。
- **修法**：`backgroundRun` 入参拆为 `command`（仅 spawn）与 `title`（原命令）。
  `job.title` / `entry.command` / 完成通知改读 `title`，`shell_output` /
  `shell_kill` **零改动**即自然修正。ShellTool 返回值 `title` 显式传替换后命令
  （原 `info.title ?? info.id` 跟着 job.title 走会丢 W2 的用户可审计语义）。

### P1-2 rebase + 隐藏运行时崩溃

- 分支落后 dev 16 commits、`mergeable: CONFLICTING`。rebase 后 5 个冲突文件手工并入
  （`code-mode.ts` 改用 dev 的 `McpCatalog.callTool`、`shell.ts` 保留 dev 的
  background/abort 检查、`tools.test.ts` 两侧用例并存、`prompt.test.ts` import union、
  `apply_patch.test.ts` 随 dev #79 删除）。
- reviewer 的「`shell-background.test.ts` 运行时 TypeError」已实证：去掉 `shell.ts`
  的 `?.` 后该文件 27/35 以 `TypeError: undefined is not an object (evaluating
  'ctx.visibleInput.command')` 失败；`makeCtx` 补 `visibleInput` + `?.` 防御读取后全绿。

### P2-3 局部改写丢字段

- fixture `updated-input-plugin.ts` 原写 `output.updatedInput = { command }`，丢掉模型的
  `run_in_background`——**本轮新 e2e 第一版正是因此跑成了前台**（工具 part metadata
  无 `task_id`、output 是前台输出、完成通知从未送达），fixture 改
  `{ ...output.args, command }` 后才走后台。JSDoc 与 `customize-opencode.md` 补 spread
  示例与"丢字段"警示。

### P2-4 helper + 文档引用

- `Tool.executeArgs(hook)`（`tool.ts`）替换 `session/tools.ts` ×2 + `code-mode.ts` ×1
  的 4 行 `let params` 块；`code-mode.ts` 不再需要 `isRecord` import。
- 「已写入 CLAUDE.md」为误述：仓库只跟踪 `AGENTS.md`（`CLAUDE.md` 在
  `.git/info/exclude`）。AGENTS.md 新增「Plugin Tool Input」段（契约要点 + 后台
  不变量 + `visibleInput` 必填理由 + V2 移植义务）。

### P3-5 `as any` 收敛

- `tools.test.ts`：`runTiming` 参数 `Record<string, AITool>`（`ai` 包导出名是 `Tool`，
  不是 `AITool`）、hook 签名 `HookInput` / `HookOutput`、record 参数 `Record<string, unknown>`。

## 关键决策

- **W5：后台 `job.title`（原命令）与 part `state.title`（替换后命令）分离。**
  `job.title` 是 `shell_output` 喂模型的文本源，必须原命令；`state.title` 模型不可见、
  TUI 可见，保持 W2。无改写时两者恒等（对照用例保证）。
- **`visibleInput` 保持必填，不采纳 reviewer 备选「改可选」。** 必填让 typecheck 在
  3 个生产构造点抓漏传；可选会让 `visibleInput === args` 同引用不变量静默退化。
  `?.` 防御读取只为兜住测试里 `as unknown as Tool.Context` 的 fixture。

## 度量

| 指标           | 数值（git diff --numstat，相对 rebase 后的 PR HEAD） |
| -------------- | ---- |
| 新增代码行数   | +339（src +48 / test +217 / docs+AGENTS.md +74） |
| 修改代码行数   | ~20（`shell.ts` 读点 `input.command` → `input.title`、`tools.ts` / `code-mode.ts` 替换块、JSDoc、fixture） |
| 删除代码行数   | -46 |
| 涉及文件数     | 13（src 5 + test 4 + docs 4；另新建本 devlog） |
| 新增测试用例数 | 3（后台单元 2：泄漏面 + 无改写对照；e2e 1） |
| 测试通过率     | 最终快照（fixture hash `bdf3477d…` 运行前后一致）：`test/tool/` + `test/session/` 完整 shard 1232 pass / 7 skip / 1 todo / **0 fail**；`prompt.test.ts` 192 pass 连跑 3 次稳定；`turbo typecheck --force` 30/30；`generate` 无变更 |
| 发现 bug 数    | 2（后台泄漏 P1-1；fixture 丢字段 P2-3——后者由新 e2e 当场抓住） |
| 修复 bug 数    | 2 |
| 迭代轮次       | 修复 1 + 测试 oracle 修正 3（receipt 本就不回显命令 / `shell_kill` output 不含命令只含 title / `Bun.file().remove` 不存在）+ falsify 2（单元 + e2e 均 RED 后恢复 GREEN） |

回归基线说明：`bun run lint` 1 error（`lsp/client.ts:7` 八进制字面量，dev 既存，不在本 PR diff）+ 5298 warnings，与本轮前相同。

## 经验教训

- **「命令」字段同时承担 spawn 与模型可见两个职责时，新增任何可见面都是泄漏点。**
  后台 shell 的 `job.title` / `entry.command` / 完成通知是 #60 加的，#93 的作者（我）
  写时 dev 上还没有——两条并行 PR 各自正确、合并后交叉缺陷。防御方法：改
  `shell.ts` 时 grep `command` 的每个读点问"这个面模型看得到吗"。
- **e2e 跑成前台的第一信号是工具 part metadata 没有 `task_id`。** 新 e2e 第一版
  "完成通知从未送达"耗时最多，根因却是 fixture 丢字段（P2-3 自己抓自己）。
  探针策略：先 dump session messages + part metadata，再怀疑产品代码。
- **oracle 要对齐实际渲染结构，不是对齐"理应如此"。** 后台 receipt（P5）设计上就
  不回显命令、`shell_kill` output 只含 id+status+buffer（命令在 title）——第一版
  oracle 对这两个面要求 `toContain("visible-bg")` 是错的，RED 信号是 oracle 的错
  不是产品的错。每个面先探针（临时 throw JSON）再写断言。
- **falsify 要覆盖每条新用例。** 单元（`title: params.command`）与 e2e（同）两处
  分别验证 RED，恢复后 GREEN；e2e 的 RED 输出 80KB（整个 replay body）——
  `expect(...).not.toContain` 失败时 bun 打印完整 received，断言前先 `.slice` 或
  只断言布尔。

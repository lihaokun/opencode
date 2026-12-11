# 开发日志 — 单测不再构建真实 TuiConfig layer（#119）

日期：2026-12-07
分支：`test/tui-no-real-tui-config-layer` → `dev`
关联：issue [#119](https://github.com/lihaokun/opencode/issues/119)；修正方案 `docs/fixes/tui-test-fix-real-tui-config-layer.md`；归因过程记在 `docs/devlog/2026-12-07-pr118-review-and-119.md`（PR #118）

## 做了什么

- `test/cli/run/runtime.test.ts`：`runInteractiveMode` 前 `spyOn(TuiConfig, "get")`——它是 shard 里唯一用**真实 cwd** 触发裸 `TuiConfig.get()` 的测试（栈探针定位），构建的真实 layer 会向 `<repo>/.opencode` 安装 SDK 并把 runtime 记忆化给整个 bun 进程。
- `plugin-add` ×2、`plugin-install` ×1、`plugin-toggle` ×1：`createTuiResolvedConfig({ plugin_origins: [] })`，`runtime.ts:1088` 的 `??` 分支不再触发。
- 新增源码契约测试 `test/cli/tui/tui-config-isolation.test.ts`：按行定界用例体（字符串感知的 tokenizer 在这些文件里会被带引号的正则字面量带偏），断言每个 `init()` 用例体带 `plugin_origins`/`mockTuiRuntime(`、每个 `runInteractive(Local)Mode(` 用例体带 `spyOn(TuiConfig, "get"`。
- 不采用 issue 建议的 preload 级 `spyOn`：`mock.restore()` 会把它一起还原（实测），给不了进程级保证。

## 验证

- 契约测试：三种突变各自 RED 并报出 file:line；还原 16 pass；**在 dev 的调用点上自身 RED**（4 个文件）。
- 三个 shard 全量 + 临时探针：裸访问器调用 4 → 0；`<repo>/.opencode` 不再是安装目标；1196 + 1266 + 1869 pass / 0 fail。
- `tsgo --noEmit` rc=0；prettier/oxlint 0 问题。

## 度量

| 指标           | 数值 |
| -------------- | ---- |
| 新增代码行数   | 4（runtime.test.ts）+ 4（三处 `plugin_origins`）+ 95（契约测试） |
| 修改代码行数   | 1（plugin-toggle 那行） |
| 删除代码行数   | 0 |
| 涉及文件数     | 5（测试）+ 2（文档） |
| 新增测试用例数 | 16（15 个按文件的契约用例 + 1 个非空断言） |
| 测试通过率     | 本机 shard 1/2/3：4331 pass / 0 fail |
| 发现 bug 数    | 1（真实 cwd 的裸 layer 构建）+ 2 个 issue 归因修正（调用点 4 非 10；preload spy 守卫不可靠） |
| 修复 bug 数    | 1 |
| 迭代轮次       | 归因 ~15 轮探针；实现 2 轮（契约测试 tokenizer 被正则字面量带偏 → 改按行定界；守卫匹配误用被 blank 的文本） |

## 经验教训

- **找"谁毒化了记忆化 runtime"要抓首个用真实 cwd 触发的人**，不是栈顶那个调用者；bun 一个 shard 一个进程，模块级记忆化的作用域是整个 shard。
- **源码契约测试不要做完整 tokenizer**：这些测试文件里有带引号的正则字面量（`/["']/`）、模板字符串嵌套，字符串感知的 blanking 会吃掉真实代码；按行定界 + 缩进判兄弟足够，且可读。
- **preload 级 `spyOn` 不是守卫**：任何 `mock.restore()` 都会还原它。
- 已同步回写本地 `CLAUDE.md`「已知限制与注意事项」。
